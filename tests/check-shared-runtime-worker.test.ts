import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { connectSharedRuntimeWorker } from "../scripts/shared-runtime-worker.ts";

type SendCallback = (error: Error | null) => void;

class FixtureChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly sent: Array<{ message: Record<string, unknown>; callback: SendCallback }> = [];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  sendFailure?: Error;

  send(message: Record<string, unknown>, callback: SendCallback) {
    if (this.sendFailure) {
      throw this.sendFailure;
    }
    this.sent.push({ message, callback });
  }
}

function fixture() {
  const child = new FixtureChild();
  return { child, worker: connectSharedRuntimeWorker(child) };
}

function assertReleased(child: FixtureChild) {
  assert.deepEqual(child.eventNames(), []);
  assert.equal(child.stdout.listenerCount("data"), 0);
  assert.equal(child.stderr.listenerCount("data"), 0);
}

test("exit forwards the Windows crash code and both output streams to pending requests", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const clear = t.mock.method(globalThis, "clearTimeout");
  const { child, worker } = fixture();
  const first = worker.ask({ action: "ready" });
  const second = worker.ask({ action: "pending" });

  child.stdout.emit("data", "partial stdout\n");
  child.stderr.emit("data", "fatal stderr\n");
  child.emit("exit", 2147483651, null);
  // Assert cancellation before advancing the worker's deadline.
  assert.equal(clear.mock.callCount(), 2);
  await Promise.all([first, second].map(result => assert.rejects(
    result,
    /Worker exited \(exit code 2147483651\)\npartial stdout\nfatal stderr/,
  )));
  child.emit("close", 2147483651, null);
  assert.deepEqual(await worker.closed, [2147483651, null]);
  assertReleased(child);
});

for (const { name, code, signal, diagnostic } of [
  { name: "unknown status", code: null, signal: null, diagnostic: "" },
  { name: "known code", code: 0, signal: null, diagnostic: " (exit code 0)" },
  { name: "known signal", code: null, signal: "SIGTERM" as const, diagnostic: " (signal SIGTERM)" },
]) {
  test(`early disconnect rejects every request with ${name}; late exit keeps the first error`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const clear = t.mock.method(globalThis, "clearTimeout");
    const { child, worker } = fixture();
    const results = [worker.ask({ action: "first" }), worker.ask({ action: "second" })];
    const expected = `Worker IPC disconnected${diagnostic}\nbefore disconnect\n`;

    child.stdout.emit("data", "before disconnect\n");
    child.exitCode = code;
    child.signalCode = signal;
    child.emit("disconnect");
    assert.equal(clear.mock.callCount(), 2);
    const errors: Error[] = [];
    await Promise.all(results.map(result => assert.rejects(result, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, expected);
      errors.push(error);
      return true;
    })));

    child.stderr.emit("data", "after disconnect\n");
    child.emit("exit", 17, null);
    child.emit("message", { sequence: child.sent[0].message.sequence, data: true });
    child.sent[1].callback(new Error("late send failure"));
    child.emit("close", 17, null);
    t.mock.timers.tick(35_000);
    assert.deepEqual(await worker.closed, [17, null]);
    assert.equal(clear.mock.callCount(), 2);
    assert.equal(worker.logs, "before disconnect\nafter disconnect\n");
    await assert.rejects(worker.ask({ action: "after close" }), error => error === errors[0]);
    assert.equal(child.sent.length, 2);
    assertReleased(child);
  });
}

test("process error keeps its original cause and collected output", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const clear = t.mock.method(globalThis, "clearTimeout");
  const { child, worker } = fixture();
  const cause = new Error("launch denied");
  const response = worker.ask({ action: "ready" });
  child.stderr.emit("data", "startup diagnostics");
  child.emit("error", cause);
  assert.equal(clear.mock.callCount(), 1);
  await assert.rejects(response, { message: "Worker process error: launch denied\nstartup diagnostics", cause });
  child.emit("close", -1, null);
  await worker.closed;
  assertReleased(child);
});

test("real hidden spawn failure closes the pipes and does not leave an exit waiter", async () => {
  const child = spawn(process.execPath + ".missing", [], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  const worker = connectSharedRuntimeWorker(child);
  await assert.rejects(worker.ask({ action: "ready" }), /Worker process error: .*ENOENT/);
  await worker.closed;
  assert.equal(child.pid, undefined);
  assert.equal(child.stdout?.destroyed, true);
  assert.equal(child.stderr?.destroyed, true);
});

test("send failures affect only their request; replies can arrive out of order", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const clear = t.mock.method(globalThis, "clearTimeout");
  const { child, worker } = fixture();
  const first = worker.ask({ action: "first" });
  const failed = worker.ask({ action: "callback error" });
  child.sendFailure = new Error("invalid message");
  await assert.rejects(worker.ask({ action: "sync error" }), /IPC send failed: invalid message/);
  child.sendFailure = undefined;
  const last = worker.ask({ action: "last" });

  child.stderr.emit("data", "output");
  child.sent[1].callback(new Error("write failed"));
  child.emit("message", { sequence: child.sent[2].message.sequence, data: "last reply" });
  child.emit("message", { sequence: child.sent[0].message.sequence, data: "first reply" });
  await assert.rejects(failed, /IPC send failed: write failed\noutput/);
  assert.deepEqual(await Promise.all([first, last]), ["first reply", "last reply"]);
  assert.equal(clear.mock.callCount(), 4);
  child.emit("exit", 0, null);
  child.emit("close", 0, null);
  assert.deepEqual(await worker.closed, [0, null]);
  assertReleased(child);
});

test("live silent worker times out only the unanswered request and can still reply", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { child, worker } = fixture();
  const silent = worker.ask({ action: "silent" });
  const responsive = worker.ask({ action: "responsive" });
  child.emit("message", { sequence: child.sent[1].message.sequence, data: true });
  assert.equal(await responsive, true);

  t.mock.timers.tick(35_000);
  await assert.rejects(silent, /Worker timed out: {"action":"silent"}/);
  const exiting = worker.ask({ action: "exit" });
  child.emit("message", { sequence: child.sent[2].message.sequence, data: true });
  child.emit("exit", 0, null);
  child.emit("close", 0, null);
  assert.equal(await exiting, true);
  assert.deepEqual(await worker.closed, [0, null]);
  assertReleased(child);
});
