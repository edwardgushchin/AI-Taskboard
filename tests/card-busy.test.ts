import assert from "node:assert/strict";
import childProcess, { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { callCli, entry, waitForBoard, withBoardRequest } from "../src/desktop/cli.ts";
import { initializeBoard, locateBoard, withLock } from "../src/cli/storage.ts";

const busy = { ok: false, error: { code: "BOARD_BUSY", message: "locked" } };

test("CLI approval and fallback reads respect the remaining SQLite lock budget", t => {
  const root = mkdtempSync(join(tmpdir(), "approval-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const location = locateBoard(root, true);
  initializeBoard(location, () => {});
  withLock(location.directory, () => {
    for (const action of ["approve", "show"]) {
      const result = childProcess.spawnSync(process.execPath, [
        entry, "--project", root, "--json", action, "T-0001",
      ], {
        windowsHide: true, timeout: 8000, encoding: "utf8",
        env: { ...process.env, AI_TASKBOARD_LOCK_DEADLINE: String(Date.now() + 1000) },
      });
      assert.ifError(result.error);
      assert.equal(JSON.parse(result.stdout).error.code, "BOARD_BUSY");
    }
  });
});

test("interactive retries keep the project and revision and only replay the locked step", async t => {
  const calls: string[] = [];
  const replies: unknown[] = [];
  const deadlines: string[] = [];
  let now = Date.now();
  let elapsed = 0;
  t.mock.method(Date, "now", () => now);
  const spawn = t.mock.method(childProcess, "spawn", (_cmd: string, args: string[], options: childProcess.SpawnOptions) => {
    const deadline = options.env?.AI_TASKBOARD_LOCK_DEADLINE;
    if (deadline) deadlines.push(deadline);
    now += elapsed;
    const child = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough() });
    queueMicrotask(() => {
      calls.push(args.slice(args.indexOf("--project")).join(" ") + " " + child.stdin.read());
      child.stdout.end(JSON.stringify(replies.shift()));
      child.emit("close", 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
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
  assert.deepEqual(deadlines, Array(4).fill(String(now + 15_000)));
  elapsed = 8000;
  const limit = String(now + 15_000);
  replies.push(busy, busy, ok);
  assert.deepEqual(await withBoardRequest(() => true, () =>
    callCli("original", ["approve", "T-0001"], { revision: 4 })), busy);
  assert.deepEqual(deadlines.slice(4), [limit, limit]);
  assert.deepEqual(replies.shift(), ok);
  replies.push(busy, busy, busy);
  assert.deepEqual(await withBoardRequest(() => true, () =>
    callCli("original", ["show"], undefined, { retryBusy: false })), busy);
  assert.equal(replies.length, 2);
  assert.deepEqual(await callCli("background", ["list"]), busy);
  assert.equal(replies.length, 0);
});

function approvalPanel() {
  const renderer = readFileSync(new URL("../src/desktop/renderer.js", import.meta.url), "utf8");
  // Stop at the handoff to the full card layout.
  const start = renderer.indexOf("const pendingApprovals");
  const code = renderer.slice(start, renderer.indexOf("  const scroll = refresh ?", start)) + "}";
  const task = { id: "T-0001", revision: 4 };
  const calls: string[] = [];
  const replies: unknown[] = [];
  const messages: string[] = [];
  const snapshots: unknown[] = [];
  const readStarted = Promise.withResolvers<void>();
  const control = { disabled: false };
  let retry: () => Promise<void>;
  const panel = {
    frame: { project: "original" }, taskSheetRequest: 1, sheet: { open: true }, sheetKind: "task", taskInSheet: task,
    api: {
      async command(action: string, id: string, input: unknown, project: string) {
        assert.equal(project, "original");
        assert.equal(id, task.id);
        assert.equal(JSON.stringify(input), action === "approve" ? '{"revision":4}' : undefined);
        calls.push(action);
        if (action === "show") readStarted.resolve();
        return replies.shift();
      },
    },
    setTimeout: queueMicrotask,
    byId: () => ({ before() {}, after() {}, remove() {} }),
    document: {},
    element(_tag: string, label: () => string, kind: string) {
      if (kind === "notice") messages.push(label());
      return { setAttribute() {}, remove() {} };
    },
    button(_label: unknown, click: typeof retry) {
      retry = click;
      return {};
    },
    t: (key: string) => key,
    boardError: (error: { code: string }) => error.code,
    notice(message: string) {
      if (message) messages.push(message);
    },
    syncTaskLane(snapshot: unknown) {
      snapshots.push(snapshot);
    },
  };
  const approve = runInNewContext(code + "\napproveFromSheet", panel);
  return {
    panel, control, calls, messages, replies, snapshots, readStarted: readStarted.promise,
    click: () => approve(task, control),
    retry: () => retry(),
  };
}

const approved = { ok: true, data: { revision: 5 } };

test("a transient read lock refreshes the approved card without another approval", async () => {
  const view = approvalPanel();
  const details = { revision: 5, history: [] };
  view.replies.push(approved, busy, busy, { ok: true, data: details });
  await view.click();
  assert.deepEqual(view.calls, ["approve", "show", "show", "show"]);
  assert.deepEqual(view.snapshots, [approved.data, details]);
  assert.deepEqual(view.messages, []);
});

test("approval is final even when all three details reads are busy", async () => {
  const view = approvalPanel();
  view.replies.push(approved, busy, busy, busy, busy, busy, busy);
  await Promise.all([view.click(), view.click()]);
  assert.deepEqual(view.calls, ["approve", "show", "show", "show"]);
  assert.match(view.messages[0], /task_approved.*BOARD_BUSY/);
  assert.equal(view.control.disabled, true);
  await view.click();
  await view.retry();
  assert.deepEqual(view.calls, ["approve", ...Array(6).fill("show")]);
});

test("busy approval allows a manual retry and a revision conflict stops it", async () => {
  const view = approvalPanel();
  view.replies.push(busy, { ok: false, error: { code: "REVISION_CONFLICT" } });
  await view.click();
  assert.equal(view.control.disabled, false);
  await view.click();
  assert.deepEqual(view.messages, ["BOARD_BUSY", "REVISION_CONFLICT"]);
  assert.deepEqual(view.calls, ["approve", "approve"]);
});

test("closing or replacing the panel discards late approval and details replies", async () => {
  for (const change of ["close", "card", "project"]) {
    for (const reading of [false, true]) {
      const view = approvalPanel();
      const gate = Promise.withResolvers<unknown>();
      if (reading) view.replies.push(approved);
      view.replies.push(gate.promise);
      const pending = view.click();
      if (reading) await view.readStarted;
      if (change === "close") view.panel.sheet.open = false;
      if (change === "card") view.panel.taskSheetRequest++;
      if (change === "project") view.panel.frame.project = "other";
      gate.resolve(reading ? busy : approved);
      await pending;
      assert.deepEqual(view.calls, reading ? ["approve", "show"] : ["approve"]);
      assert.deepEqual(view.messages, []);
    }
  }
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

test("IPC retries stay with the original tab and stop after close or sender destruction", async () => {
  const { stripTypeScriptTypes } = await import("node:module");
  const source = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
  const wrapper = source.slice(source.indexOf("const ipcMain:"), source.indexOf("const html ="));
  const command = source.slice(source.indexOf('ipcMain.handle("board:command"'),
    source.indexOf('ipcMain.handle("codex:executionModels"'));
  const original = { project: "original" };
  const other = { project: "other" };
  const owner = { active: original, tabs: [original, other] };
  let destroyed = false;
  const sender = { id: 1, isDestroyed: () => destroyed };
  let invoke!: (event: { sender: typeof sender }, action: string, id: string, input: unknown) => Promise<unknown>;
  const attempts: string[] = [];
  const conflict = { ok: false, error: { code: "REVISION_CONFLICT" } };
  const success = { ok: true };
  let final: typeof conflict | typeof success;
  runInNewContext(stripTypeScriptTypes(wrapper + command), {
    electronIpc: {
      handle(_channel: string, handler: typeof invoke) {
        invoke = handler;
      },
    },
    withBoardRequest,
    commands: new Map([["cancel", ["cancel"]]]),
    stateOf: () => owner.active,
    callCli(project: string, args: string[], input: { revision: number }) {
      return waitForBoard(project, () => {
        attempts.push([project, ...args, input.revision].join(" "));
        return attempts.length === 1 ? busy : final;
      }, reply => reply === busy);
    },
    windowStates: new Map([[sender.id, owner]]),
    projectClosing: () => false,
  });
  const expected = "original cancel T-0001 4";
  for (const scenario of ["switch", "conflict", "close", "reopen", "destroy"]) {
    destroyed = false;
    owner.active = original;
    owner.tabs = [original, other];
    attempts.length = 0;
    final = scenario === "conflict" ? conflict : success;
    const pending = invoke({ sender }, "cancel", "T-0001", { revision: 4 });
    await Promise.resolve();
    owner.active = other;
    if (scenario === "close" || scenario === "reopen") {
      owner.tabs.shift();
      if (scenario === "reopen") {
        owner.tabs.push({ ...original });
      }
    }
    destroyed = scenario === "destroy";
    let backgroundCalls = 0;
    await waitForBoard(original.project, () => ++backgroundCalls, count => count === 1);
    assert.equal(backgroundCalls, 1);
    const continued = scenario === "switch" || scenario === "conflict";
    assert.equal(await pending, continued ? final : busy, scenario);
    assert.deepEqual(attempts, continued ? [expected, expected] : [expected], scenario);
  }
});
