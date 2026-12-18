import assert from "node:assert/strict";
import childProcess, { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { callCli, waitForBoard, withBoardRequest } from "../src/desktop/cli.ts";

const busy = { ok: false, error: { code: "BOARD_BUSY", message: "locked" } };

test("interactive retries keep the project and revision and only replay the locked step", async t => {
  const calls: string[] = [];
  const replies: unknown[] = [];
  const spawn = t.mock.method(childProcess, "spawn", (_cmd: string, args: string[]) => {
    const child = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough() });
    queueMicrotask(() => {
      calls.push(args.slice(args.indexOf("--project")).join(" ") + " " + child.stdin.read());
      child.stdout.end(JSON.stringify(replies.shift()));
      child.emit("close", 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const ok = { ok: true, data: {} };
  const conflict = { ok: false, error: { code: "REVISION_CONFLICT" } };
  for (const action of ["approve", "cancel", "update", "accept", "start", "comment", "settings"]) {
    let project = "original";
    const before = calls.length;
    replies.push(ok, busy, busy, busy, action === "update" ? conflict : ok);
    const result = await withBoardRequest(() => true, async () => {
      await callCli(project, ["show", "T-0001"]);
      const pending = callCli(project, [action, "T-0001"], { revision: 4 });
      project = "other";
      return pending;
    });
    assert.deepEqual(result, action === "update" ? conflict : ok);
    assert.equal(calls.length, before + 5);
    assert.deepEqual(calls.slice(before + 1), Array(4).fill(
      '--project original --json ' + action + ' T-0001 --stdin {"revision":4}'));
  }
  replies.push(busy, busy, busy);
  assert.deepEqual(await withBoardRequest(() => true, () =>
    callCli("original", ["show"], undefined, { retryBusy: false })), busy);
  assert.equal(replies.length, 2);
  assert.deepEqual(await callCli("background", ["list"]), busy);
  assert.equal(replies.length, 0);
});

test("closing during backoff and finishing a request release retries", async () => {
  for (let cycle = 0; cycle < 10; cycle++) {
    let active = true;
    let calls = 0;
    const result = withBoardRequest(() => active, () =>
      waitForBoard("original", () => { calls++; return busy; }, () => true));
    await Promise.resolve();
    active = false;
    assert.equal(await result, busy);
    assert.equal(calls, 1);
  }
  const gate = Promise.withResolvers<void>();
  let detached!: Promise<number>;
  await withBoardRequest(() => true, () => {
    detached = gate.promise.then(() => waitForBoard("original", () => 1, () => true));
  });
  gate.resolve();
  assert.equal(await detached, 1);
});

test("direct board locks retry only BOARD_BUSY", async () => {
  let attempts = 0;
  await assert.rejects(withBoardRequest(() => true, () => waitForBoard("original", () => {
    if (++attempts === 1) throw busy.error;
    throw new Error("conflict");
  })), /conflict/);
  assert.equal(attempts, 2);
});

test("double clicks coalesce per button and release after success or failure", async () => {
  const renderer = readFileSync(new URL("../src/desktop/renderer.js", import.meta.url), "utf8");
  const code = renderer.slice(renderer.indexOf("function protect("), renderer.indexOf("function button("));
  const errors: string[] = [];
  const protect = runInNewContext(code + "\nprotect", { notice: (message: string) => errors.push(message) });
  const event = { type: "click", currentTarget: {} };
  let calls = 0;
  const click = protect(async () => { if (++calls === 1) throw new Error("conflict"); });
  const other = protect(() => { calls++; });
  await Promise.all([click(event), click(event), other(event)]);
  assert.deepEqual(errors, ["conflict"]);
  assert.equal(calls, 2);
  await click(event);
  assert.equal(calls, 3);
});
