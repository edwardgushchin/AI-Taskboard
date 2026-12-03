import assert from "node:assert/strict";
import { fork, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import type { CliReply } from "../src/desktop/cli.ts";

const main = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
const declarations = main.match(
  /^(?:(?:async )?function (?:reserveAgent|scheduleReleaseMaintenance)\([\s\S]*?^\}|const releaseMaintenance = [^\r\n]+)$/gm,
) ?? [];
const releaseSource = stripTypeScriptTypes(declarations.join("\n"), { mode: "strip" });
type Maintain = (project: string, args: string[], input?: unknown, options?: { retryBusy: boolean }) => Promise<CliReply>;
const success = { ok: true, data: {} } as const;
const failure = { ok: false, error: { code: "BOARD_BUSY", message: "Fixture CLI failure" } } as const;

function releaseFixture(callCli: Maintain) {
  const warnings: unknown[] = [];
  const runtime = runInNewContext(releaseSource + `
    ({ reserveAgent, pending: () => typeof releaseMaintenance === "undefined" ? 0 : releaseMaintenance.size })
  `, {
    applicationUpdates: { installing: false },
    quotaWait: undefined,
    boardBudgetFailure: () => undefined,
    agentSlots: { remember() {}, acquire: () => () => {} },
    runtimeLocation: (project: string) => project,
    readBoardSettings: () => ({ taskLimits: {} }),
    projectIdentity: (project: string) => project.toLowerCase(),
    scheduleAgentWork() {},
    callCli,
    console: { warn: (...args: unknown[]) => warnings.push(args) },
  }) as { reserveAgent: (project: string, role: string) => () => void; pending: () => number };
  return {
    release(project: string) {
      runtime.reserveAgent(project, "executor")();
    },
    pending: runtime.pending,
    warnings,
  };
}

const cli = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
// Hold the first CLI alive after it has finished scanning and emitted its reply.
const gate = "data:text/javascript," + encodeURIComponent(`
  process.once("beforeExit", () => {
    process.once("message", () => process.disconnect());
    process.send("scanned");
  });
`);

test("20 slot releases coalesce while the first real maintain process is held open", { timeout: 45_000 }, async t => {
  const board = mkdtempSync(join(tmpdir(), "maintenance-release-"));
  const children = new Map<ChildProcess, Promise<void>>();
  t.after(async () => {
    for (const child of children.keys()) {
      child.kill();
    }
    await Promise.all(children.values());
    rmSync(board, { recursive: true });
  });
  const flags = ["--disable-warning=ExperimentalWarning"];
  const boardArgs = [cli, "--project", board, "--json"];
  const env = {
    ...process.env,
    GIT_CEILING_DIRECTORIES: realpathSync(tmpdir()),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  const init = spawnSync(process.execPath, [...flags, ...boardArgs, "init"], {
    cwd: board,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(init.status, 0, init.error?.message ?? (init.stdout || init.stderr));

  const scanned = Promise.withResolvers<ChildProcess>();
  const durations: number[] = [];
  const replies: CliReply[] = [];
  let started = 0;
  let peak = 0;
  const f = releaseFixture((project, args) => {
    assert.equal(project, board);
    assert.equal(args.join(" "), "maintain");
    const first = ++started === 1;
    const start = performance.now();
    const child = fork(cli, [...boardArgs.slice(1), ...args], {
      cwd: board,
      env,
      execArgv: first ? [...flags, "--import", gate] : flags,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    if (first) {
      child.once("message", () => scanned.resolve(child));
    }
    let output = "";
    child.stdout!.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.stderr!.resume();
    const reply = Promise.withResolvers<CliReply>();
    child.once("error", reply.reject);
    const closed = new Promise<void>(resolve => {
      child.once("close", () => {
        children.delete(child);
        durations.push(Math.round(performance.now() - start));
        if (first) {
          scanned.reject(new Error("The first maintain exited before reaching the gate"));
        }
        try {
          const result = JSON.parse(output) as CliReply;
          replies.push(result);
          reply.resolve(result);
        } catch (error) {
          reply.reject(error);
        } finally {
          resolve();
        }
      });
    });
    children.set(child, closed);
    peak = Math.max(peak, children.size);
    return reply.promise;
  });

  f.release(board);
  assert.equal(started, 1, "the first release requests maintenance synchronously");
  const first = await scanned.promise;
  const lateCleanup = join(board, ".codex-attachments");
  mkdirSync(lateCleanup);
  for (let release = 1; release < 20; release++) {
    f.release(board);
  }
  first.send("finish");
  while (children.size) {
    await Promise.all(children.values());
    await nextTurn();
  }
  const cleaned = !existsSync(lateCleanup);
  durations.sort((left, right) => left - right);
  t.diagnostic(JSON.stringify({ started, peak, cleaned, activeAtEnd: children.size, durationMs: durations }));
  assert.deepEqual({ started, peak, cleaned }, { started: 2, peak: 1, cleaned: true });
  assert.equal(replies.filter(reply => reply.ok).length, 2);
  assert.equal(f.pending(), 0);
  assert.equal(f.warnings.length, 0);
});

for (const initial of ["CLI failure", "exception"] as const) {
  for (const deferred of ["CLI failure", "exception"] as const) {
    test(`release on two boards recovers from ${initial} followed by ${deferred}`, async () => {
      const passes = new Map<string, ReturnType<typeof Promise.withResolvers<CliReply>>>();
      const calls: string[] = [];
      const f = releaseFixture((project, args, input, options) => {
        assert.equal(args.join(" "), "maintain");
        assert.equal(input, undefined);
        assert.equal(options?.retryBusy, false);
        const key = project.toLowerCase();
        assert.ok(!passes.has(key), "at most one active pass per board");
        calls.push(key);
        const pass = Promise.withResolvers<CliReply>();
        passes.set(key, pass);
        return pass.promise.finally(() => { passes.delete(key); });
      });
      function finish(project: string, result: "CLI failure" | "exception" | "success") {
        const pass = passes.get(project);
        assert.ok(pass);
        if (result === "exception") {
          pass.reject(new Error("Fixture exception"));
          return;
        }
        pass.resolve(result === "success" ? success : failure);
      }

      for (let cycle = 0; cycle < 2; cycle++) {
        calls.length = 0;
        f.release("board-a");
        f.release("board-b");
        assert.deepEqual(calls, ["board-a", "board-b"]);
        assert.equal(f.pending(), 2);
        f.release("BOARD-A");
        f.release("board-a");
        f.release("board-b");
        f.release("board-b");
        assert.equal(calls.length, 2);
        finish("board-a", initial);
        await nextTurn();
        assert.deepEqual(calls, ["board-a", "board-b", "board-a"]);
        finish("board-b", initial);
        await nextTurn();
        assert.deepEqual(calls, ["board-a", "board-b", "board-a", "board-b"]);
        finish("board-a", deferred);
        finish("board-b", deferred);
        await nextTurn();
        assert.equal(calls.length, 4);
        assert.equal(passes.size, 0);
        assert.equal(f.pending(), 0);
        f.release("board-a");
        f.release("board-b");
        assert.deepEqual(calls.slice(4), ["board-a", "board-b"]);
        finish("board-a", "success");
        finish("board-b", "success");
        await nextTurn();
        assert.equal(calls.length, 6);
        assert.equal(passes.size, 0);
        assert.equal(f.pending(), 0);
      }
      assert.equal(f.warnings.length, 8);
    });
  }
}
