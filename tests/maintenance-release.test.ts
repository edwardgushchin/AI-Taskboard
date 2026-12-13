import assert from "node:assert/strict";
import { fork, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

function releaseFixture(callCli: Maintain) {
  const warnings: unknown[] = [];
  const runtime = runInNewContext(releaseSource + `
    ({ reserveAgent, pending: () => typeof releaseMaintenance === "undefined" ? 0 : releaseMaintenance.size })
  `, {
    applicationUpdates: { installing: false },
    restartQuiescing: false,
    subscriptions: new Map(),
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

const flags = ["--disable-warning=ExperimentalWarning"];
const env = {
  ...process.env,
  GIT_CEILING_DIRECTORIES: realpathSync(tmpdir()),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
};

function initializeBoard(board: string) {
  const init = spawnSync(process.execPath, [...flags, cli, "--project", board, "--json", "init"], {
    cwd: board,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(init.status, 0, init.error?.message ?? (init.stdout || init.stderr));
}

function startMaintain(board: string, args: string[], hold: boolean) {
  const child = fork(cli, ["--project", board, "--json", ...args], {
    cwd: board,
    env,
    execArgv: hold ? [...flags, "--import", gate] : flags,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  const scanned = Promise.withResolvers<void>();
  if (hold) {
    child.once("message", () => scanned.resolve());
  }
  let output = "";
  child.stdout!.setEncoding("utf8").on("data", chunk => {
    output += chunk;
  });
  child.stderr!.resume();
  const closed = new Promise<{ code: number; signal: NodeJS.Signals | null; reply: CliReply }>((resolve, reject) => {
    let spawnError: Error | undefined;
    child.once("error", error => {
      spawnError = error;
    });
    child.once("close", (code, signal) => {
      try {
        assert.ifError(spawnError);
        assert.notEqual(code, null, "maintain exited without a status");
        resolve({ code: code!, signal, reply: JSON.parse(output) as CliReply });
      } catch (error) {
        reject(error);
      }
    });
  });
  return {
    child,
    closed,
    scanned: () => Promise.race([
      scanned.promise,
      closed.then(() => assert.fail("maintain exited before reaching the gate")),
    ]),
  };
}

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
  initializeBoard(board);

  let firstProcess: ReturnType<typeof startMaintain> | undefined;
  const durations: number[] = [];
  const replies: CliReply[] = [];
  let started = 0;
  let peak = 0;
  const f = releaseFixture((project, args) => {
    assert.equal(project, board);
    assert.equal(args.join(" "), "maintain");
    const first = ++started === 1;
    const start = performance.now();
    const process = startMaintain(board, args, first);
    if (first) {
      firstProcess = process;
    }
    const { child } = process;
    const closed = process.closed.then(({ reply }) => {
      replies.push(reply);
      return reply;
    }).finally(() => {
      children.delete(child);
      durations.push(Math.round(performance.now() - start));
    });
    children.set(child, closed.then(() => {}, () => {}));
    peak = Math.max(peak, children.size);
    return closed;
  });

  f.release(board);
  assert.equal(started, 1, "the first release requests maintenance synchronously");
  assert.ok(firstProcess);
  await firstProcess.scanned();
  const lateCleanup = join(board, ".codex-attachments");
  mkdirSync(lateCleanup);
  for (let release = 1; release < 20; release++) {
    f.release(board);
  }
  firstProcess.child.send("finish");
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

type Outcome = "CLI failure" | "exception" | "success";

for (const initial of ["CLI failure", "exception"] as const) {
  for (const deferred of ["CLI failure", "exception"] as const) {
    test(`release on two boards recovers from ${initial} followed by ${deferred}`, { timeout: 45_000 }, async t => {
      const root = mkdtempSync(join(tmpdir(), "maintenance-release-"));
      const boards = [join(root, "board-a"), join(root, "board-b")] as const;
      const [a, b] = boards;
      const children = new Map<string, ReturnType<typeof startMaintain>>();
      t.after(async () => {
        for (const { child } of children.values()) {
          child.kill();
        }
        await Promise.allSettled([...children.values()].map(process => process.closed));
        rmSync(root, { recursive: true });
      });

      for (const board of boards) {
        mkdirSync(board);
        initializeBoard(board);
      }

      const calls: string[] = [];
      const closes: { board: string; outcome: Outcome; pid: number; code: number }[] = [];
      const f = releaseFixture(async (project, args, input, options) => {
        assert.equal(args.join(" "), "maintain");
        assert.equal(input, undefined);
        assert.equal(options?.retryBusy, false);
        assert.ok(boards.some(board => board === project), "unexpected board");
        assert.ok(!children.has(project), "the previous process must close before another starts");
        const outcomes = [initial, deferred, "success"] as const;
        const outcome = outcomes[calls.filter(board => board === project).length];
        assert.ok(outcome, "unexpected maintenance retry");
        calls.push(project);

        const index = join(project, ".tasks", "board.json");
        const backup = index + ".saved";
        if (outcome === "CLI failure") {
          // Let the real maintain command produce a structured error on this temporary board.
          renameSync(index, backup);
        }
        try {
          if (outcome === "CLI failure") {
            // Keep the index path present so board discovery cannot fall back to an ancestor.
            writeFileSync(index, "{");
          }
          const process = startMaintain(project, args, true);
          children.set(project, process);
          const result = await process.closed;
          assert.equal(result.signal, null);
          assert.ok(process.child.pid, "maintain has a real PID");
          if (outcome === "CLI failure") {
            assert.equal(result.code, 1);
            assert.equal(result.reply.ok, false);
            if (!result.reply.ok) {
              assert.equal(result.reply.error.code, "CORRUPT_STORAGE");
            }
          } else {
            assert.equal(result.code, 0);
            assert.equal(result.reply.ok, true);
          }
          closes.push({ board: project === a ? "a" : "b", outcome, pid: process.child.pid, code: result.code });
          if (outcome === "exception") {
            throw new Error("Fixture exception after process close");
          }
          return result.reply;
        } finally {
          children.delete(project);
          if (outcome === "CLI failure") {
            rmSync(index);
            renameSync(backup, index);
          }
        }
      });

      async function finish(project: string) {
        const process = children.get(project);
        assert.ok(process);
        await process.scanned();
        process.child.send("finish");
        await process.closed;
        await nextTurn();
      }

      f.release(a);
      f.release(b);
      assert.deepEqual(calls, [a, b]);
      assert.equal(children.size, 2);
      assert.equal(f.pending(), 2);
      f.release(a.toUpperCase());
      f.release(a);
      f.release(b);
      f.release(b);
      assert.equal(calls.length, 2);
      await finish(a);
      assert.deepEqual(calls, [a, b, a]);
      await finish(b);
      assert.deepEqual(calls, [a, b, a, b]);
      await Promise.all(boards.map(finish));
      assert.equal(calls.length, 4);
      assert.equal(children.size, 0);
      assert.equal(f.pending(), 0);

      for (const board of boards) {
        mkdirSync(join(board, ".codex-attachments"));
        f.release(board);
      }
      assert.deepEqual(calls.slice(4), [a, b]);
      await Promise.all(boards.map(finish));
      assert.equal(calls.length, 6);
      assert.equal(children.size, 0);
      assert.equal(f.pending(), 0);
      for (const board of boards) {
        assert.equal(existsSync(join(board, ".codex-attachments")), false);
      }
      assert.equal(closes.length, 6);
      assert.equal(f.warnings.length, 4);
      t.diagnostic(JSON.stringify({ closes, processesAtEnd: children.size, schedulerEntriesAtEnd: f.pending() }));
    });
  }
}
