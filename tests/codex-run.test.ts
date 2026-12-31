import { editingTask, checkEditingProof } from "./fixtures/editing-skills.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";
import { confirmedQuota, type ProviderLimits } from "../src/desktop/provider-limits.ts";
import { activeRunSummary, enableSharedRuns } from "../src/desktop/active-runs.ts";
import { BoardCodexUsage } from "../src/desktop/codex-daily-budget.ts";
import { CodexTokenUsage } from "../src/desktop/codex-token-usage.ts";
import assert from "node:assert/strict";
import { startKimiRun } from "../src/desktop/kimi-run.ts";
import { runLog } from "../src/desktop/run-activity.ts";
import { callCli } from "../src/desktop/cli.ts";
import childProcess, { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises, { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { startCodexRun, writeProbeTimeoutCode } from "../src/desktop/codex-run.ts";
import { checkExecutorSpace, createExecutorTemp, executorSpaceError, executorTempRoots, inspectExecutorTemps, recoverExecutorTemps, recoverExecutorTempsOnStartup } from "../src/desktop/executor-temp.ts";
import { confirmExecutorTurn, confirmResumedExecutorTurn, lastTurnUnconfirmed } from "../src/desktop/codex-queued-turn.ts";
import { readDraftDiscussion, readExecutorRecovery, readLegacyDraftDiscussion } from "../src/desktop/codex-chat.ts";
import { executorFullAccess, setCodexExecutable, taskboardCliLaunch } from "../src/desktop/codex.ts";
import {
  beginTurnRecovery, prepareQueuedTurn, recordTurnRecoveryFailure, registerRuntime, runtimeEntries,
  runtimeTransaction, settleCrashedExecutorTurn, turnRecoveryDue, turnRecoveryExhausted, waitingForWriter,
} from "../src/desktop/board-runtime.ts";
import { initializeBoard } from "../src/cli/storage.ts";
import { CodexMalformedMessage, CodexRpcRejection, codexRpc, dailyBudgetInterruption,
  stopCodexProcess, watchCodexQuotaExceeded } from "../src/desktop/codex-rpc.ts";
import { russianWriting } from "../src/desktop/russian-writing.ts";
import { createTask } from "../src/cli/tasks.ts";
import { readBoardProjectRules, writeBoardProjectRules } from "../src/cli/board-agents.ts";
import { readProjectWorklog } from "../src/cli/worklog-migration.ts";
import type { RunActivity, Task } from "../src/cli/model.ts";
import type { TokenUsageReport } from "../src/cli/token-usage.ts";

test("executor prefers the installed CLI and rejects missing source entries", () => {
  const missing = join(process.execPath, "missing main.ts");
  assert.deepEqual(taskboardCliLaunch(process.execPath, missing), [process.execPath]);
  assert.deepEqual(taskboardCliLaunch(missing, missing), []);
});

test("executor temporary space reports the destination volume and only warns above available bytes", async () => {
  const path = join(realpathSync(tmpdir()), "future-output", "result.txt");
  const available = await checkExecutorSpace(path, 0);
  assert.equal(available.volume, parse(path).root);
  assert.equal(available.warning, undefined);
  // Other checks can free one or more blocks between the two statfs calls.
  const excess = Number.MAX_SAFE_INTEGER;
  assert.match((await checkExecutorSpace(path, excess)).warning ?? "", new RegExp(String(excess)));
  const full = Object.assign(new Error("no space"), { code: "ENOSPC", path });
  const failure = executorSpaceError(full, process.cwd()) as Error & { code?: string };
  assert.equal(failure.code, "ENOSPC");
  assert.ok(failure.message.includes("ENOSPC on volume " + parse(path).root));
  assert.equal(failure.cause, full);
  for (const value of [-1, 1.5, 1e30, NaN, "42", "12MB", "0x10", "1e3"]) {
    await assert.rejects(checkExecutorSpace(path, value as number), /nonnegative integer/);
  }
  assert.equal((await checkExecutorSpace(path, 1)).requestedBytes, 1);
});

test("executor temp shares one build after missing source and compiler ENOSPC", async t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-launcher-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const desktop = join(root, "src", "desktop");
  const cli = join(root, "src", "cli");
  mkdirSync(join(root, "src"));
  const runs = join(root, "runs");
  for (const directory of [desktop, cli, runs]) mkdirSync(directory);
  copyFileSync(new URL("../src/desktop/executor-temp.ts", import.meta.url), join(desktop, "executor-temp.ts"));
  copyFileSync(new URL("../src/cli/redact.ts", import.meta.url), join(cli, "redact.ts"));
  const isolated: typeof import("../src/desktop/executor-temp.ts") =
    await import(pathToFileURL(join(desktop, "executor-temp.ts")).href);

  await assert.rejects(isolated.createExecutorTemp(runs), { code: "ENOENT" });
  assert.deepEqual(readdirSync(runs), []);
  const script = join(desktop, "executor-temp-job.cs");
  copyFileSync(new URL("../src/desktop/executor-temp-job.cs", import.meta.url), script);
  const originalSpawn = childProcess.spawn;
  let builds = 0;
  const compiler = t.mock.method(childProcess, "spawn", ((file: string, args: string[], options: SpawnOptions) => {
    if (file.endsWith("\\csc.exe")) {
      builds++;
      if (builds === 1) {
        const failure = [
          "console.error('CS2012: There is not enough space on the disk.');",
          "process.exitCode = 1;",
        ].join("\n");
        return originalSpawn(process.execPath, ["-e", failure], options);
      }
    }
    return originalSpawn(file, args, options);
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    if (process.platform === "win32") {
      await assert.rejects(isolated.createExecutorTemp(runs), {
        code: "ENOSPC",
        message: "ENOSPC on volume " + parse(root).root + " while writing " + join(root, "dist", "executor"),
      });
      assert.deepEqual(readdirSync(join(root, "dist", "executor")), []);
      assert.deepEqual(readdirSync(runs), []);
    }
    const parallel = await Promise.all([isolated.createExecutorTemp(runs), isolated.createExecutorTemp(runs)]);
    await Promise.all(parallel.map(temp => temp.cleanup()));
    if (process.platform === "win32") {
      assert.equal(builds, 2);
      assert.equal(readdirSync(join(root, "dist", "executor")).length, 1);
    }
  } finally {
    compiler.mock.restore();
    syncBuiltinESMExports();
  }
  rmSync(script);
  await (await isolated.createExecutorTemp(runs)).cleanup();
  assert.deepEqual(readdirSync(runs), []);
});

test("Windows job rejects malformed owner identities before starting a provider", {
  skip: process.platform !== "win32", timeout: 30_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-owner-format-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const marker = join(root, "started");
  const originalSpawn = childProcess.spawn;
  let suffix = "";
  const intercepted = t.mock.method(childProcess, "spawn", ((file: string, args: string[], options: SpawnOptions) => {
    const env = options.env;
    if (env?.TASKBOARD_RUN_OWNER) {
      env.TASKBOARD_RUN_OWNER += suffix;
    }
    return originalSpawn(file, args, options);
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    for (suffix of ["x", " ", "e0", ""]) {
      const temp = await createExecutorTemp(root);
      const provider = "require('node:fs').writeFileSync('started', 'ok')";
      const child = await temp.start(process.execPath, ["-e", provider], root, process.env);
      child.stdout.resume();
      child.stderr.resume();
      assert.equal((await once(child, "close"))[0], suffix ? 1 : 0);
      assert.equal(existsSync(marker), !suffix);
      if (suffix) {
        assert.equal(readFileSync(temp.path + ".owner")[512], 0);
      } else {
        await temp.cleanup();
        assert.equal(existsSync(temp.path), false);
      }
    }
  } finally {
    intercepted.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Windows executor temp cleans a proven early CreateProcess failure normally and after restart", {
  skip: process.platform !== "win32", timeout: 90_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-executor-create-failure-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const restart of [false, true]) {
    const temp = await createExecutorTemp(root);
    const child = await temp.start(join(root, "missing-codex.exe"), [], root, process.env);
    child.stdout.resume();
    child.stderr.resume();
    assert.equal((await once(child, "close"))[0], 1);
    assert.match(await temp.startupFailure() ?? "", /CreateProcess, Win32 error 2/);
    if (restart) {
      const original = readFileSync(temp.path + ".owner");
      const damaged = Buffer.from(original);
      const fields = damaged.toString("utf8", 512).replace(/\0+$/, "").trimEnd().split(" ");
      fields[5] = "0x0";
      damaged.fill(0, 512);
      damaged.write(fields.join(" ") + "\n", 512);
      writeFileSync(temp.path + ".owner", damaged);
      const skipped = await recoverExecutorTemps([root]);
      assert.deepEqual(skipped.inventory, [temp.path]);
      assert.equal(skipped.reasons[temp.path], "owner-unverified");
      assert.equal(readdirSync(root).length, 3);
      writeFileSync(temp.path + ".owner", original);
      assert.deepEqual((await recoverExecutorTemps([root])).removed, [temp.path]);
    } else {
      await temp.cleanup();
    }
    assert.deepEqual(readdirSync(root), []);
  }
});

test("Windows startup recovers verified executor scratch from the previous TEMP root", {
  skip: process.platform !== "win32", timeout: 90_000,
}, async t => {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-executor-root-change-")));
  t.after(async () => {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
    assert.equal(existsSync(profile), false);
  });
  const first = join(profile, "first-temp");
  const second = join(profile, "second-temp");
  const third = join(profile, "third-temp");
  const localTemp = join(profile, "Temp");
  for (const root of [first, second, third, localTemp]) {
    mkdirSync(root);
  }
  const report = join(profile, "inventory.json");
  const unowned = mkdtempSync(join(first, "ai-taskboard-executor-temp-"));
  writeFileSync(join(unowned, "sentinel"), "keep");
  const outside = join(profile, "outside.txt");
  writeFileSync(outside, "outside");

  const source = new URL("../src/desktop/executor-temp.ts", import.meta.url).href;
  function reopen(root: string) {
    const startup = `
      import { recoverExecutorTempsOnStartup } from ${JSON.stringify(source)};
      await recoverExecutorTempsOnStartup(${JSON.stringify(report)});
    `;
    execFileSync(process.execPath, ["--input-type=module", "-e", startup], {
      windowsHide: true,
      timeout: 25_000,
      env: { ...process.env, TEMP: root, TMP: root, LOCALAPPDATA: profile },
    });
    return JSON.parse(readFileSync(report, "utf8"));
  }

  assert.deepEqual(reopen(first).roots, [first, localTemp]);
  const temp = await createExecutorTemp(first);
  try {
    const provider = `
      console.log("ready");
      setInterval(() => {}, 1000);
    `;
    const child = await temp.start(process.execPath, ["-e", provider], profile, process.env);
    child.stderr.resume();
    const closed = once(child, "close");
    const exited = closed.then(() => {});
    const ownedPaths = [temp.path, temp.path + ".owner", temp.path + ".stop"];
    try {
      const ready = await Promise.race([
        once(child.stdout, "data", { signal: t.signal }).then(([data]) => String(data)),
        closed.then(([code]) => {
          throw new Error("Early fixture exit: " + code);
        }),
      ]);
      assert.match(ready, /ready/);
      const stillActive = reopen(second);
      assert.deepEqual(stillActive.roots, [second, localTemp, first]);
      assert.equal(stillActive.reasons[temp.path], "job-present");
      assert.ok(ownedPaths.every(path => existsSync(path)));
    } finally {
      await temp.stop(child, exited);
      await exited;
    }
    assert.ok(ownedPaths.every(path => existsSync(path)));
    const recovered = reopen(third);
    assert.deepEqual(recovered.roots, [third, localTemp, second, first]);
    assert.deepEqual(recovered.removed, [temp.path]);
    assert.ok(ownedPaths.every(path => !existsSync(path)));
    assert.equal(recovered.reasons[unowned], "owner-missing");
    assert.equal(readFileSync(join(unowned, "sentinel"), "utf8"), "keep");
    assert.equal(readFileSync(outside, "utf8"), "outside");
  } finally {
    await temp.cleanup();
  }
});

test("Windows executor startup observes cancellation during the job launcher spawn", {
  skip: process.platform !== "win32", timeout: 90_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-executor-start-abort-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = realpathSync(tmpdir());
  t.after(() => {
    if (previousCeiling === undefined) {
      delete process.env.GIT_CEILING_DIRECTORIES;
    } else {
      process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    }
  });
  const location = { root, directory: join(root, ".tasks"), repository: null };
  initializeBoard(location, () => {});
  const temporary = join(root, "temp");
  mkdirSync(temporary);
  const previousTemp = process.env.TEMP;
  process.env.TEMP = temporary;
  const provider = join(root, "provider.cjs");
  writeFileSync(provider, [
    'const readline = require("node:readline");',
    'readline.createInterface({ input: process.stdin }).on("line", line => {',
    '  const message = JSON.parse(line);',
    '  process.stdout.write(JSON.stringify({ id: message.id, error: { message: "Unexpected RPC after cancellation" } }) + "\\n");',
    '});',
  ].join("\n"));
  const task = { ...createTask("T-0001", { actor: "user", title: "Cancelled startup" }), workingDirectory: root, fullAccess: true };
  const reason = new Error("Project closed during executor startup");
  let controller = new AbortController();
  const launches: { closed: boolean; writes: () => number }[] = [];
  const originalSpawn = childProcess.spawn;
  const intercepted = t.mock.method(childProcess, "spawn", ((file: string, args: string[], options: SpawnOptions) => {
    const child = originalSpawn(file, args, options);
    if (options?.env?.TASKBOARD_EXECUTOR_JOB_PROBE === "0") {
      const write = t.mock.method(child.stdin!, "write");
      const launch = { closed: false, writes: () => write.mock.callCount() };
      launches.push(launch);
      child.once("close", () => {
        launch.closed = true;
      });
      controller.abort(reason);
    }
    return child;
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    for (let cycle = 0; cycle < 2; cycle++) {
      controller = new AbortController();
      await assert.rejects(startCodexRun({ path: process.execPath, args: [provider], version: "test", env: process.env },
        root, root, task, undefined, undefined, controller.signal), error => error === reason);
      assert.equal(launches.length, cycle + 1);
      assert.equal(launches[cycle].writes(), 0, "unexpected RPC after cancellation");
      assert.equal(launches[cycle].closed, true);
      assert.deepEqual(readdirSync(temporary), []);
      assert.equal(runtimeEntries(root).some(entry => entry.kind === "provider"), false);
    }
  } finally {
    intercepted.mock.restore();
    syncBuiltinESMExports();
    if (previousTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = previousTemp;
  }
});

test("Windows executor temp reports ENOSPC through the production entry points", {
  skip: process.platform !== "win32", timeout: 120_000,
}, async t => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-executor-entry-failure-")));
  t.after(async () => {
    await rm(work, { recursive: true, force: true, maxRetries: 5 });
  });
  const tempRoot = join(work, "executor");
  mkdirSync(tempRoot);
  assert.equal((await callCli(work, ["init"])).ok, true);
  const pending = await createExecutorTemp(tempRoot);
  const child = await pending.start(process.execPath, ["-e", "process.exit(0)"], work, process.env);
  child.stdout.resume();
  child.stderr.resume();
  assert.equal((await once(child, "close"))[0], 0);
  const receiptPath = pending.path + ".owner";
  const receipt = readFileSync(receiptPath);
  const activated = receipt.toString("utf8", 512).replace(/ D\n/, " A\n");
  assert.match(activated, / A\n/);
  receipt.write(activated, 512);
  writeFileSync(receiptPath, receipt);
  const originalSpawn = childProcess.spawn;
  const intercepted = t.mock.method(childProcess, "spawn", ((file: string, args: string[], options: SpawnOptions) => {
    if (options?.env?.TASKBOARD_EXECUTOR_JOB_PROBE === "1") {
      throw Object.assign(new Error("Job query unavailable"), { code: "EACCES" });
    }
    return originalSpawn(file, args, options);
  }) as typeof childProcess.spawn);
  const originalOpen = fsPromises.open;
  const reserve = t.mock.method(fsPromises, "open", ((...args: Parameters<typeof originalOpen>) => {
    if (String(args[0]).endsWith(".stop") && args[1] === "wx") {
      throw Object.assign(new Error("Disk full"), { code: "ENOSPC", path: args[0] });
    }
    return originalOpen(...args);
  }) as typeof originalOpen);
  syncBuiltinESMExports();
  try {
    await t.test("recovery logs the failed probe and retains the pending directory", async t => {
      const warn = t.mock.method(console, "warn", (..._args: unknown[]) => {});
      const failed = await recoverExecutorTemps([tempRoot]);
      assert.deepEqual(failed.inventory, [pending.path]);
      assert.deepEqual(failed.removed, []);
      assert.equal(failed.jobQueryError, "EACCES");
      assert.ok(warn.mock.calls.some(call => call.arguments.includes("EACCES")));
      assert.ok(readFileSync(receiptPath).equals(receipt));
    });
    await t.test("startCodexRun surfaces the receipt volume before the provider starts", async () => {
      const saved = process.env.TEMP;
      process.env.TEMP = tempRoot;
      const marker = join(work, "unexpected-provider");
      const task = { ...createTask("T-0001", { actor: "user", title: "Receipt failure", description: "" }),
        workingDirectory: work, fullAccess: true };
      try {
        await assert.rejects(startCodexRun({
          path: process.execPath, args: ["-e", "require('node:fs').writeFileSync(process.env.PROVIDER_MARKER, 'started')"],
          version: "test", env: { ...process.env, PROVIDER_MARKER: marker },
        }, work, work, task), (error: Error) => {
          assert.ok(error.message.includes("ENOSPC on volume " + parse(tempRoot).root), error.message);
          return error.message.endsWith(".stop");
        });
      } finally {
        if (saved === undefined) delete process.env.TEMP;
        else process.env.TEMP = saved;
      }
      assert.equal(existsSync(marker), false);
      assert.equal(readdirSync(tempRoot).length, 3);
    });
  } finally {
    reserve.mock.restore();
    intercepted.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual((await recoverExecutorTemps([tempRoot])).removed, [pending.path]);
  assert.deepEqual(readdirSync(tempRoot), []);
});

async function waitForFixture(check: () => boolean, detail = () => "") {
  const deadline = Date.now() + 15000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "Windows fixture did not reach the expected state " + detail());
    await delay(50);
  }
}

test("Windows executor temp retries locked files during the same application session", {
  skip: process.platform !== "win32", timeout: 90_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-executor-cleanup-retry-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const temp = await createExecutorTemp(root);
  const child = await temp.start(process.execPath, ["-e", "process.exit(0)"], root, process.env);
  child.stdout.resume();
  child.stderr.resume();
  assert.equal((await once(child, "close"))[0], 0);
  const locked = join(temp.path, "locked.txt");
  writeFileSync(locked, "pending removal");
  const owner = temp.path + ".owner";
  const receipt = readFileSync(owner);
  assert.match(receipt.toString("utf8", 512), / D\n/);
  const owned = [temp.path, owner, temp.path + ".stop"];
  assert.ok(owned.every(path => existsSync(path)));
  const sid = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
    windowsHide: true, encoding: "utf8",
  }).match(/S-1-[\d-]+/)?.[0];
  assert.ok(sid);
  const options = { windowsHide: true, stdio: "ignore" } as const;
  const nativeTimeout = setTimeout;
  let sweep: (() => void) | undefined;
  const delays: number[] = [];
  const timer = t.mock.method(globalThis, "setTimeout", (callback: () => void, ms: number) => {
    if (ms < 35_000) {
      return nativeTimeout(callback, ms);
    }
    assert.equal(sweep, undefined);
    sweep = callback;
    return {
      unref() {
        delays.push(ms);
      },
    };
  });
  function advanceSweep() {
    const retry = sweep;
    assert.ok(retry, "cleanup must schedule a retry without waiting for a restart");
    sweep = undefined;
    retry();
  }
  const missingOwner = Buffer.from(receipt);
  missingOwner.fill(0, 0, 512);
  const incomplete = Buffer.from(receipt);
  incomplete.fill(0, 512);
  for (const invalid of [missingOwner, incomplete]) {
    writeFileSync(owner, invalid);
    await temp.cleanup();
    assert.equal(sweep, undefined);
    assert.ok(owned.every(path => existsSync(path)));
    assert.equal(readFileSync(locked, "utf8"), "pending removal");
  }
  writeFileSync(owner, receipt);
  execFileSync("icacls.exe", [temp.path, "/deny", "*" + sid + ":(D,DC)"], options);
  try {
    execFileSync("icacls.exe", [locked, "/deny", "*" + sid + ":(D)"], options);
    try {
      await temp.cleanup();
      assert.ok(existsSync(locked));
      advanceSweep();
      await waitForFixture(() => Boolean(sweep));
      assert.deepEqual(delays, [35_000, 70_000]);
      assert.deepEqual(readFileSync(owner), receipt);
      assert.ok(existsSync(temp.path + ".stop"));
    } finally {
      execFileSync("icacls.exe", [locked, "/remove:d", "*" + sid], options);
    }
  } finally {
    execFileSync("icacls.exe", [temp.path, "/remove:d", "*" + sid], options);
  }
  advanceSweep();
  await waitForFixture(() => readdirSync(root).length === 0);
  assert.ok(owned.every(path => !existsSync(path)));
  assert.equal(sweep, undefined);
  timer.mock.restore();
});

async function lockExecutorFile(locked: string, ready: string) {
  const locker = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $file = [IO.File]::Open($env:TASKBOARD_LOCK_PATH, 'Open', 'Read', 'None')
    try {
      [IO.File]::WriteAllText($env:TASKBOARD_LOCK_READY, 'locked')
      [void][Console]::ReadLine()
    } finally {
      $file.Dispose()
    }
  `], { windowsHide: true, env: { ...process.env, TASKBOARD_LOCK_PATH: locked, TASKBOARD_LOCK_READY: ready } });
  const lockExit = once(locker, "close");
  async function unlock() {
    locker.stdin.end("\n");
    assert.equal((await lockExit)[0], 0);
  }
  try {
    await waitForFixture(() => existsSync(ready));
    return unlock;
  } catch (error) {
    await unlock();
    throw error;
  }
}

test("Windows executor temp startup retries an exclusive lock until release", {
  skip: process.platform !== "win32", timeout: 90_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-startup-lock-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const roots = executorTempRoots(join(root, "runs"), { LOCALAPPDATA: root });
  for (const directory of roots) {
    mkdirSync(directory);
  }

  const nativeTimeout = setTimeout;
  const pending: { run: () => void; delay: number; timer: NodeJS.Timeout }[] = [];
  t.after(() => {
    for (const { timer } of pending) {
      clearTimeout(timer);
    }
  });
  t.mock.method(globalThis, "setTimeout", (run: () => void, ms: number) => {
    const timer = nativeTimeout(run, ms);
    if (ms >= 35_000) {
      pending.push({ run, delay: ms, timer });
    }
    return timer;
  });

  for (const directory of roots) {
    const temp = await createExecutorTemp(directory);
    const child = await temp.start(process.execPath, ["-e", "process.exit(0)"], directory, process.env);
    child.stdout.resume();
    child.stderr.resume();
    assert.equal((await once(child, "close"))[0], 0);

    const locked = join(temp.path, "locked.txt");
    writeFileSync(locked, "pending removal");
    const report = join(directory, "inventory.json");
    const inventory = () => JSON.parse(readFileSync(report, "utf8"));
    const unlock = await lockExecutorFile(locked, join(directory, "ready"));
    let retry: (() => void) | undefined;
    try {
      await recoverExecutorTempsOnStartup(report, roots);
      const late = join(directory, "ai-taskboard-executor-temp-ABC123");
      mkdirSync(late);
      const delays = [35_000, 70_000, 140_000, 280_000, 300_000, 300_000];
      for (const [index, expected] of delays.entries()) {
        await waitForFixture(() => pending.length > 0, () => "missing retry at " + expected);
        assert.equal(pending.length, 1);
        const next = pending[0];
        assert.equal(next.timer.hasRef(), false);
        clearTimeout(next.timer);
        pending.shift();
        assert.equal(next.delay, expected);
        assert.deepEqual(inventory().retry, [temp.path]);
        assert.deepEqual(inventory().inventory, [], "retry must not rediscover late directories");
        assert.ok(existsSync(locked));
        assert.ok(existsSync(temp.path + ".owner"));
        retry = next.run;
        if (index < delays.length - 1) {
          retry();
        }
      }
    } finally {
      await unlock();
    }
    assert.ok(retry);
    retry();
    await waitForFixture(() => inventory().removed.includes(temp.path));
    assert.deepEqual(inventory().retry, []);
    assert.deepEqual(readdirSync(directory).sort(), ["ai-taskboard-executor-temp-ABC123", "inventory.json", "ready"]);
    assert.equal(pending.length, 0);
    rmSync(join(directory, "ai-taskboard-executor-temp-ABC123"), { recursive: true });
  }
});

test("Windows executor temp recovery waits for the job, preserves ownership boundaries and retries deletion", {
  skip: process.platform !== "win32",
  timeout: 180_000,
}, async t => {
  const current = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-executor-recovery-")));
  const alternateTemp = process.env.TASKBOARD_TEST_LEGACY_TEMP ?? tmpdir();
  const profile = realpathSync(mkdtempSync(join(alternateTemp, "taskboard-executor-profile-")));
  const legacy = join(profile, "Temp");
  mkdirSync(legacy);
  t.after(() => {
    rmSync(profile, { recursive: true, force: true });
    rmSync(current, { recursive: true, force: true });
    assert.equal(existsSync(profile) || existsSync(current), false);
  });
  const roots = executorTempRoots(current, { LOCALAPPDATA: profile });
  const module = new URL("../src/desktop/executor-temp.ts", import.meta.url).href;
  const helpers = [];
  const fixture = Buffer.from("finished executor job".repeat(1024));
  const privateData = Buffer.from("data outside the sandbox directory");
  const hash = (contents: Buffer) => createHash("sha256").update(contents).digest("hex");
  const providerScript = `
    import { spawn } from "node:child_process";
    import { once } from "node:events";
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    const descendant = spawn(process.execPath, ["-e", "process.send(process.pid); setInterval(() => {}, 1000)"], {
      windowsHide: true, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const [descendantPid] = await once(descendant, "message");
    const folder = process.env.TEMP;
    writeFileSync(join(folder, "fixture"), Buffer.from(${JSON.stringify(fixture.toString())}));
    console.log(JSON.stringify({ folder, launcherPid: process.ppid, providerPid: process.pid, descendantPid }));
    setInterval(() => {}, 1000);
  `;
  async function launch(root: string) {
    const ownerScript = `
      import { createExecutorTemp } from ${JSON.stringify(module)};
      const temp = await createExecutorTemp(${JSON.stringify(root)});
      const child = await temp.start(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(providerScript)}],
        process.cwd(), process.env);
      child.stdout.pipe(process.stdout);
      child.stderr.pipe(process.stderr);
      child.once("error", error => {
        console.error(error.message);
        process.exitCode = 1;
      });
      child.once("close", code => { process.exitCode = code ?? 1; });
    `;
    const owner = spawn(process.execPath, ["--input-type=module", "-e", ownerScript], {
      windowsHide: true, env: { ...process.env, TEMP: current, TMP: current },
    });
    const exited = once(owner, "exit");
    const closed = once(owner, "close");
    const dispose = () => {
      owner.kill("SIGKILL");
      owner.stdin.destroy();
      owner.stdout.destroy();
      owner.stderr.destroy();
    };
    t.signal.addEventListener("abort", dispose, { once: true });
    void exited.then(() => t.signal.removeEventListener("abort", dispose), () => {});
    let stderr = "";
    owner.stderr.on("data", chunk => { stderr += String(chunk); });
    const lines = createInterface({ input: owner.stdout });
    const deadline = new AbortController();
    try {
      const ready = once(lines, "line").then(([line]) => JSON.parse(line as string) as
        { folder: string; launcherPid: number; providerPid: number; descendantPid: number });
      const result = await Promise.race([ready,
        closed.then(([code]) => { throw new Error("Windows fixture exited " + code + ": " + stderr); }),
        delay(30_000, undefined, { signal: deadline.signal }).then(() => {
          throw new Error("Windows fixture did not report its first line: " + stderr);
        }),
      ]);
      return { owner, closed, exited, ...result };
    } catch (error) {
      dispose();
      await exited;
      throw error;
    } finally {
      deadline.abort();
      lines.close();
    }
  }
  const gone = (pid: number) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return true;
      if (code !== "EPERM") throw error;
      // In Windows MXC, kill(pid, 0) requests access that status enumeration doesn't need.
      const found = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "[bool](Get-Process -Id " + pid + " -ErrorAction SilentlyContinue)"],
      { windowsHide: true, encoding: "utf8" }).trim();
      assert.match(found, /^(True|False)$/);
      return found === "False";
    }
  };
  const recoveredReceipt = (path: string) => readFileSync(path + ".owner").readUInt8(512) !== 0;
  async function crash(run: Awaited<ReturnType<typeof launch>>) {
    if (!run.owner.killed) run.owner.kill("SIGKILL");
    await run.exited;
    await waitForFixture(() => recoveredReceipt(run.folder) && gone(run.providerPid) && gone(run.descendantPid),
      () => JSON.stringify({ receipt: recoveredReceipt(run.folder), providerGone: gone(run.providerPid), descendantGone: gone(run.descendantPid) }));
  }
  try {
    const crashed = await launch(legacy);
    helpers.push(crashed);
    const live = await launch(current);
    helpers.push(live);
    const unknown = join(legacy, "ai-taskboard-executor-temp-old");
    const target = join(current, "shared-dependencies");
    mkdirSync(unknown);
    mkdirSync(target);
    writeFileSync(join(unknown, "control"), privateData);
    writeFileSync(join(target, "control"), privateData);
    symlinkSync(target, join(crashed.folder, "node_modules"), "junction");
    const unknownLink = join(legacy, "ai-taskboard-executor-temp-abcdef");
    symlinkSync(target, unknownLink, "junction");
    await crash(crashed);
    const recordPath = crashed.folder + ".owner";
    const original = readFileSync(recordPath);
    for (const index of [1, 2]) {
      const changed = Buffer.from(original);
      const fields = changed.toString("utf8", 512).replace(/\0+$/, "").trimEnd().split(" ");
      // Simulate PID reuse or a different process creation time for the same PID.
      fields[index] = index === 1 ? String(Number(fields[1]) + 1) : fields[4];
      changed.fill(0, 512);
      changed.write(fields.join(" ") + "\n", 512);
      writeFileSync(recordPath, changed);
      const recovery = await recoverExecutorTemps(roots);
      assert.ok(recovery.inventory.includes(crashed.folder));
      assert.ok(existsSync(join(crashed.folder, "fixture")));
    }
    writeFileSync(recordPath, original);
    const identityMismatch = Buffer.from(original);
    const record = JSON.parse(original.subarray(0, 512).toString().replace(/\0+$/, ""));
    identityMismatch.fill(0, 0, 512);
    identityMismatch.write(JSON.stringify({ ...record, fileId: "0" }), 0, 512);
    writeFileSync(recordPath, identityMismatch);
    const replaced = await recoverExecutorTemps(roots);
    assert.equal(replaced.reasons[crashed.folder], "identity-mismatch");
    assert.ok(existsSync(join(crashed.folder, "fixture")));
    const orphan = mkdtempSync(join(legacy, "ai-taskboard-executor-temp-"));
    const missing = mkdtempSync(join(legacy, "ai-taskboard-executor-temp-"));
    writeFileSync(join(orphan, "fixture"), fixture);
    writeFileSync(join(missing, "control"), privateData);
    const stat = statSync(orphan, { bigint: true });
    const completion = {
      path: orphan,
      token: record.token as string,
      status: "completed" as const,
      birth: String(stat.birthtimeNs),
      fileId: String(stat.ino),
      volumeId: String(stat.dev),
    };
    const readManifest = async (path: string) => path === orphan ? completion : undefined;
    const preview = await inspectExecutorTemps(roots, { readManifest });
    assert.equal(preview.entries[orphan].reason, "eligible");
    assert.equal(preview.freedBytes, 0);
    assert.ok(existsSync(orphan));
    assert.equal(preview.entries[missing].reason, "owner-missing");
    assert.match(preview.entries[missing].condition!, /independent launch log or manifest.*exact path and current file ID.*completed attempt/);
    assert.equal(preview.entries[missing].bytes, privateData.length);
    assert.equal(preview.entries[crashed.folder].reason, "identity-mismatch");
    assert.equal(preview.entries[live.folder].reason, "job-present");
    for (const path of [live.folder, crashed.folder, orphan]) {
      assert.equal(preview.entries[path].bytes, fixture.length);
    }
    const liveHeader = readFileSync(live.folder + ".owner").subarray(0, 512);
    const liveRecord = JSON.parse(liveHeader.toString().replace(/\0+$/, ""));
    const active = await inspectExecutorTemps([legacy], {
      apply: true,
      readManifest: async path => path === orphan ? { ...completion, token: liveRecord.token } : completion,
    });
    assert.equal(active.entries[orphan].reason, "job-present");
    assert.equal(active.entries[missing].reason, "owner-missing");
    assert.equal(active.freedBytes, 0);
    let reads = 0;
    const changed = await inspectExecutorTemps(roots, {
      apply: true,
      readManifest: async path => {
        if (path !== orphan) return;
        reads++;
        return reads === 1 ? completion : { ...completion, fileId: "0" };
      },
    });
    assert.equal(changed.entries[orphan].reason, "manifest-changed");
    assert.ok(existsSync(orphan));
    const saved = join(legacy, "saved");
    reads = 0;
    const swapped = await inspectExecutorTemps(roots, {
      apply: true,
      readManifest: async path => {
        if (path !== orphan) return;
        if (++reads === 2) {
          renameSync(orphan, saved);
          mkdirSync(orphan);
          writeFileSync(join(orphan, "control"), privateData);
        }
        return completion;
      },
    });
    assert.equal(swapped.entries[orphan].reason, "identity-mismatch");
    assert.deepEqual(readFileSync(join(orphan, "control")), privateData);
    rmSync(orphan, { recursive: true });
    renameSync(saved, orphan);
    const applied = await inspectExecutorTemps(roots, { readManifest, apply: true });
    assert.equal(applied.entries[orphan].reason, "removed");
    assert.equal(applied.freedBytes, fixture.length);
    assert.equal(existsSync(orphan), false);
    const repeat = await inspectExecutorTemps(roots, { readManifest, apply: true });
    assert.equal(repeat.freedBytes, 0);
    assert.equal(repeat.entries[orphan], undefined);
    assert.deepEqual(readFileSync(join(missing, "control")), privateData);
    assert.ok(existsSync(live.folder) && existsSync(crashed.folder));
    t.diagnostic(JSON.stringify({
      confirmed: preview.entries[orphan],
      unknown: preview.entries[missing],
      replaced: preview.entries[crashed.folder],
      active: preview.entries[live.folder],
      changed: changed.entries[orphan].reason,
      swapped: swapped.entries[orphan].reason,
      freedBytes: applied.freedBytes,
      repeatBytes: repeat.freedBytes,
    }));
    rmSync(missing, { recursive: true });
    writeFileSync(recordPath, original);

    const nested = join(crashed.folder, "build", "win-unpacked", "resources", "package", "payload");
    mkdirSync(nested, { recursive: true });
    const locked = join(nested, "app.asar");
    writeFileSync(locked, fixture);
    const unlock = await lockExecutorFile(locked, join(current, "lock-ready"));
    let blockedRecovery: ReturnType<typeof recoverExecutorTemps> | undefined;
    try {
      const messages: unknown[][] = [];
      const warn = t.mock.method(console, "warn", (...args: unknown[]) => { messages.push(args); });
      try {
        const started = performance.now();
        blockedRecovery = recoverExecutorTemps(roots);
        const blocked = await Promise.race([blockedRecovery, delay(10_000, undefined, { ref: false })]);
        const elapsed = performance.now() - started;
        t.diagnostic(`Locked app.asar recovery took ${elapsed.toFixed(1)} ms`);
        assert.ok(blocked, "one locked file must not stall startup recovery for other directories");
        assert.ok(elapsed < 10_000);
        assert.deepEqual(blocked.retry, [crashed.folder]);
        assert.ok(messages.some(args => args.includes(crashed.folder) && args.some(value => String(value).includes(locked))));
      } finally {
        warn.mock.restore();
      }
      assert.equal(hash(readFileSync(join(target, "control"))), hash(privateData));
      assert.ok(recoveredReceipt(crashed.folder));
    } finally {
      await unlock();
      await blockedRecovery;
    }

    const unlocked = await recoverExecutorTemps(roots);
    assert.deepEqual(unlocked.removed, [crashed.folder]);
    assert.deepEqual(unlocked.retry, []);
    assert.equal(existsSync(crashed.folder), false);
    assert.equal(existsSync(recordPath), false);
    assert.equal(hash(readFileSync(join(target, "control"))), hash(privateData));

    const denied = await launch(legacy);
    helpers.push(denied);
    await crash(denied);
    const sid = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
      windowsHide: true, encoding: "utf8",
    }).match(/S-1-[\d-]+/)?.[0];
    assert.ok(sid, "fixture requires the current user's SID");
    const protectedFolder = join(denied.folder, "access-denied");
    mkdirSync(protectedFolder);
    const restricted = join(protectedFolder, "protected.txt");
    writeFileSync(restricted, privateData);
    const flags = { windowsHide: true, stdio: "ignore" } as const;
    const report = join(current, "startup-recovery.json");
    let nextSweep: (() => void) | undefined;
    const nativeTimeout = setTimeout;
    const timer = t.mock.method(globalThis, "setTimeout", (callback: () => void, ms: number) => {
      if (ms < 35_000) return nativeTimeout(callback, ms);
      assert.equal(nextSweep, undefined);
      nextSweep = callback;
      return { unref() {} };
    });
    function advanceSweep() {
      const sweep = nextSweep;
      assert.ok(sweep, "startup cleanup must reschedule an outstanding path");
      nextSweep = undefined;
      sweep();
    }
    execFileSync("icacls.exe", [protectedFolder, "/deny", "*" + sid + ":(D,DC)"], flags);
    try {
      execFileSync("icacls.exe", [restricted, "/deny", "*" + sid + ":(D)"], flags);
      try {
        await recoverExecutorTempsOnStartup(report, [legacy]);
        assert.deepEqual(JSON.parse(readFileSync(report, "utf8")).retry, [denied.folder]);
        advanceSweep();
        await waitForFixture(() => Boolean(nextSweep));
      } finally {
        execFileSync("icacls.exe", [restricted, "/remove:d", "*" + sid], flags);
      }
    } finally {
      execFileSync("icacls.exe", [protectedFolder, "/remove:d", "*" + sid], flags);
    }
    assert.equal(hash(readFileSync(restricted)), hash(privateData));
    advanceSweep();
    await waitForFixture(() => {
      try {
        return JSON.parse(readFileSync(report, "utf8")).removed.includes(denied.folder);
      } catch {
        return false;
      }
    });
    assert.equal(nextSweep, undefined);
    timer.mock.restore();
    const restarted = await recoverExecutorTemps(roots);
    assert.deepEqual(restarted.removed, []);
    assert.deepEqual(new Set(restarted.inventory), new Set([live.folder, unknown, unknownLink]));
    assert.equal(restarted.reasons[live.folder], "job-present");
    assert.equal(restarted.reasons[unknown], "unsupported-name");
    assert.equal(restarted.reasons[unknownLink], "owner-missing");
    assert.equal(gone(live.providerPid) || gone(live.descendantPid), false);
    assert.equal(hash(readFileSync(join(live.folder, "fixture"))), hash(fixture));
    assert.equal(hash(readFileSync(join(unknown, "control"))), hash(privateData));
    assert.equal(hash(readFileSync(join(unknownLink, "control"))), hash(privateData));
    assert.equal(existsSync(denied.folder) || existsSync(denied.folder + ".owner"), false);
    assert.deepEqual((await recoverExecutorTemps(roots)).removed, []);
    assert.equal(gone(live.launcherPid), false);
    process.kill(live.launcherPid, "SIGKILL");
    await live.closed;
    await waitForFixture(() => gone(live.providerPid) && gone(live.descendantPid));
    assert.match(readFileSync(live.folder + ".owner", "utf8").slice(512), / A\n/);
    const electron: string = createRequire(import.meta.url)("electron");
    const script = fileURLToPath(new URL("./fixtures/executor-temp-electron.cjs", import.meta.url));
    const resources = join(live.folder, "win-unpacked", "resources");
    mkdirSync(resources, { recursive: true });
    copyFileSync(join(parse(electron).dir, "resources", "default_app.asar"), join(resources, "app.asar"));
    const inventory = join(profile, "electron-inventory.json");
    for (const expected of [[live.folder], []]) {
      execFileSync(electron, ["--user-data-dir=" + join(profile, "electron"), script], {
        windowsHide: true,
        timeout: 30_000,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: undefined,
          TASKBOARD_ASAR_TEST: JSON.stringify({ inventory, node: process.execPath, roots }),
        },
      });
      const result = JSON.parse(readFileSync(inventory, "utf8"));
      assert.deepEqual(result.removed, expected);
      assert.deepEqual(result.retry, []);
      assert.deepEqual(new Set(result.inventory), new Set([unknown, unknownLink]));
      for (const suffix of ["", ".owner", ".stop"]) {
        assert.equal(existsSync(live.folder + suffix), false);
      }
      assert.equal(hash(readFileSync(join(unknownLink, "control"))), hash(privateData));
    }
    assert.equal(readdirSync(current).some(name => name.startsWith("ai-taskboard-executor-temp-")), false);
    assert.deepEqual(new Set(readdirSync(legacy)), new Set([parse(unknown).base, parse(unknownLink).base]));
    t.diagnostic(JSON.stringify({
      currentVolume: parse(current).root, legacyVolume: parse(legacy).root,
      releasedPayloadBytes: fixture.length * 3, releasedFolders: 3, remainingFinishedFolders: 0,
      liveSha256: hash(fixture), preservedUnknownAndJunctionTargetSha256: hash(privateData),
    }));
  } finally {
    const cleanup = await Promise.allSettled(helpers.filter(run => existsSync(run.folder + ".owner") && !run.owner.killed)
      .map(crash));
    for (const failure of cleanup.filter(result => result.status === "rejected")) t.diagnostic(String(failure.reason));
    await recoverExecutorTemps(roots);
  }
});

test("Windows executor temp leaves zero completed folders after success, error and cancellation", {
  skip: process.platform !== "win32", timeout: 120_000,
}, async t => {
  const roots = [tmpdir(), process.env.TASKBOARD_TEST_LEGACY_TEMP ?? tmpdir()];
  const elapsed: number[] = [];
  for (const root of roots) {
    const folder = realpathSync(mkdtempSync(join(root, "taskboard-executor-cycles-")));
    try {
      const collision = await createExecutorTemp(folder);
      const foreignSignal = collision.path + ".stop";
      writeFileSync(foreignSignal, "unrelated");
      try {
        await assert.rejects(collision.start(process.execPath, ["-e", "process.exit(0)"], folder, process.env),
          { code: "EEXIST" });
        await collision.cleanup();
        assert.equal(existsSync(collision.path), false);
        assert.equal(existsSync(collision.path + ".owner"), false);
        assert.equal(readFileSync(foreignSignal, "utf8"), "unrelated");
      } finally {
        rmSync(foreignSignal, { force: true });
      }
      for (const [outcome, expected] of [["success", 0], ["error", 9], ["cancel", 1]] as const) {
        const started = performance.now();
        const temp = await createExecutorTemp(folder);
        try {
          const script = "require('node:fs').writeFileSync(require('node:path').join(process.env.TEMP, 'payload'), 'fixture');"
            + (outcome === "cancel" ? "console.log('ready'); setInterval(() => {}, 1000);" : "process.exit(" + expected + ");");
          const child = await temp.start(process.execPath, ["-e", script], folder, process.env);
          const result = once(child, "close");
          const exited = result.then(() => {});
          const onTimeout = () => {
            child.kill("SIGKILL");
            child.stdin.destroy();
            child.stdout.destroy();
            child.stderr.destroy();
          };
          t.signal.addEventListener("abort", onTimeout, { once: true });
          try {
            if (outcome === "cancel") {
              const ready = await Promise.race([
                once(child.stdout, "data").then(([data]) => String(data)),
                result.then(([code]) => { throw new Error("Early fixture exit: " + code); }),
              ]);
              assert.match(ready, /ready/);
              await temp.stop(child, exited);
            }
            assert.equal((await result)[0], expected);
          } finally {
            t.signal.removeEventListener("abort", onTimeout);
            if (child.exitCode === null && child.signalCode === null) await temp.stop(child, exited);
          }
        } finally {
          await temp.cleanup();
        }
        assert.deepEqual(readdirSync(folder), []);
        elapsed.push(Math.round(performance.now() - started));
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  t.diagnostic(JSON.stringify({ volumes: roots.map(root => parse(root).root), elapsedMs: elapsed, remainingFolders: 0, remainingBytes: 0 }));
});

test("saved writer retry requires an idle chat and a timestamped terminal turn", async () => {
  for (const [status, turn, allowed] of [
    ["active", { status: "completed", completedAt: 4 }, false],
    ["notLoaded", { status: "completed", completedAt: 4 }, false],
    ["idle", undefined, false],
    ["idle", { status: "inProgress", completedAt: 4 }, false],
    ["idle", { status: "interrupted", completedAt: null }, false],
    ["idle", { status: "completed", completedAt: 4 }, true],
    ["idle", { status: "failed", completedAt: 4 }, true],
  ] as const) {
    let reads = 0;
    const request = async <Result>(method: string, params: object): Promise<Result> => {
      reads++;
      assert.equal(method, "thread/turns/list");
      assert.deepEqual(params, { threadId: "saved-chat", sortDirection: "desc", limit: 1, itemsView: "notLoaded" });
      return { data: turn ? [turn] : [] } as Result;
    };
    const check = confirmResumedExecutorTurn(request, "saved-chat", status);
    if (allowed) await check;
    else await assert.rejects(check, { code: "CODEX_START_UNCONFIRMED" });
    assert.equal(reads, status === "idle" ? 1 : 0);
  }
});

test("crash recovery requires the latest exact turn, matching rollout and exclusive idle chat", async t => {
  const home = mkdtempSync(join(tmpdir(), "taskboard-crash-history-"));
  t.after(() => rmSync(home, { recursive: true, maxRetries: 5 }));
  const path = join(home, "rollout.jsonl");
  const reference = { threadId: "saved-thread", turnId: "saved-turn", clientId: "saved-client" };
  const original = [
    { type: "session_meta", payload: { id: reference.threadId } },
    { type: "event_msg", payload: { type: "task_started", turn_id: reference.turnId } },
  ].map(item => JSON.stringify(item)).join("\n") + "\n";
  const candidate = { id: reference.turnId, status: "interrupted", completedAt: null, itemsView: "full", items: [] };
  for (const scenario of ["crash", "terminal", "writer", "active", "wrong-thread", "other-rollout", "other-latest",
    "other-client", "missing-rollout", "missing-turn-id", "missing-time-field", "changed-after-resume", "incomplete",
    "crash-with-steering", "crash-without-turn-id", "crash-foreign-without-turn-id",
    "terminal-with-steering", "terminal-foreign-origin", "crash-foreign-origin",
    "crash-legacy-origin", "terminal-without-turn-id", "terminal-steering-without-turn-id",
    "terminal-behind-active", "terminal-behind-unconfirmed", "terminal-behind-completed",
    "terminal-behind-completed-without-turn-id"]) {
    await t.test(scenario, async () => {
      writeFileSync(path, scenario === "other-rollout" ? original.replace(reference.threadId, "other-thread") : original);
      if (scenario === "missing-rollout") rmSync(path);
      const calls: string[] = [];
      let historyBytes = 0;
      const terminal = scenario.startsWith("terminal");
      const foreign = scenario.includes("foreign-") || scenario === "other-client";
      const withMessages = foreign || scenario.includes("steering") || scenario.endsWith("without-turn-id") ||
        scenario === "crash-legacy-origin";
      const originalClient = foreign || scenario === "terminal-steering-without-turn-id" ? "another" : reference.clientId;
      const items = withMessages ? [
        { type: "userMessage", clientId: scenario === "crash-legacy-origin" ? undefined : originalClient },
        { type: "userMessage", clientId: foreign || scenario === "terminal-steering-without-turn-id" ? reference.clientId : "steering" },
        ...(scenario === "crash-foreign-without-turn-id" ? [{ type: "agentMessage", text: "x".repeat(535_000) }] : []),
      ] : [];
      const thread = { id: reference.threadId, path };
      const request = async <R>(method: string, params: object): Promise<R> => {
        calls.push(method);
        switch (method) {
          case "thread/read":
            return { thread: scenario === "wrong-thread" ? { ...thread, id: "another" } : thread } as R;
          case "thread/resume":
            if (scenario === "writer") throw new Error("already has an active writer");
            return { thread: { ...thread, status: { type: "idle" } } } as R;
          case "thread/turns/list": {
            assert.equal((params as { itemsView: string }).itemsView, "full");
            const newest = scenario.startsWith("terminal-behind-") || scenario === "other-latest" ||
              (scenario === "changed-after-resume" && calls.includes("thread/resume"));
            const turn = {
              ...candidate,
              completedAt: terminal ? 123 : scenario === "missing-time-field" ? undefined : null,
              status: scenario === "active" ? "inProgress" : "interrupted",
              itemsView: scenario === "incomplete" ? "summary" : "full",
              items,
            };
            const newer = { ...candidate, id: "another",
              status: scenario === "terminal-behind-active" ? "inProgress" : candidate.status,
              completedAt: scenario.startsWith("terminal-behind-completed") ? 124 : null };
            const data = newest ? [newer, turn] : [turn];
            const { limit, cursor } = params as { limit: number; cursor?: string };
            const start = cursor === "second" ? 1 : 0;
            const page = { data: data.slice(start, start + limit),
              ...(start + limit < data.length ? { nextCursor: "second" } : {}) };
            historyBytes += Buffer.byteLength(JSON.stringify(page));
            return page as R;
          }
          default:
            throw new Error("Unexpected RPC: " + method);
        }
      };
      const saved = scenario === "missing-turn-id" || scenario.endsWith("without-turn-id")
        ? { ...reference, turnId: undefined } : reference;
      const result = confirmExecutorTurn(request, saved, AbortSignal.timeout(2000), () => {}, true);
      const crash = ["crash", "crash-with-steering", "crash-legacy-origin", "crash-without-turn-id"].includes(scenario);
      if (crash || ["terminal", "terminal-with-steering", "terminal-without-turn-id", "terminal-behind-completed",
        "terminal-behind-completed-without-turn-id"].includes(scenario)) {
        assert.equal(await result, crash ? "crashed" : "terminal", scenario);
        assert.equal(readFileSync(path, "utf8"), original);
      } else {
        await assert.rejects(result, Error, scenario);
      }
      assert.equal(calls.includes("thread/resume"), crash || ["writer", "changed-after-resume"].includes(scenario), scenario);
      assert.ok(calls.every(method => method !== "turn/start"), scenario);
      if (scenario === "crash-without-turn-id") {
        initializeBoard({ root: home, directory: join(home, ".tasks"), repository: null }, () => {});
        const task = { id: "T-0001", revision: 4, status: "in_progress" as const, codexThreadId: saved.threadId };
        runtimeTransaction(home, entries => {
          entries.push({ id: "queue:" + task.id, kind: "queue", owner: 0, task: task.id, revision: task.revision,
            restart: { threadId: saved.threadId, cwd: home }, turnRequest: saved, confirmPreviousTurn: true });
        });
        const slot = registerRuntime(home, { kind: "slot", role: "executor", task: task.id });
        assert.ok(slot);
        try {
          assert.equal(beginTurnRecovery(home, slot.id, task, saved, false), true);
          assert.equal(settleCrashedExecutorTurn(home, slot.id, task, { ...saved, clientId: "other-request" }), false);
          assert.equal(settleCrashedExecutorTurn(home, slot.id, task, saved), true);
          assert.equal(settleCrashedExecutorTurn(home, slot.id, task, saved), false);
          const next = prepareQueuedTurn(home, task, saved.threadId);
          assert.equal(next?.recover, false);
          assert.notEqual(next?.clientId, saved.clientId);
        } finally {
          slot();
        }
      }
      if (scenario === "crash-foreign-without-turn-id") {
        t.diagnostic(JSON.stringify({ reads: calls.filter(method => method === "thread/turns/list").length, historyBytes }));
        assert.deepEqual(calls, ["thread/read", "thread/turns/list"]);
      }
    });
  }
});

test("recovery without a request ID verifies the same terminal turn with an idle writer", async t => {
  for (const scenario of [
    "terminal", "unloaded", "unloaded with ID", "other unloaded thread", "empty",
    "missing timestamp", "lost timestamp", "changed turn", "active writer", "writer refused",
  ]) {
    await t.test(scenario, async () => {
      const reference = { threadId: "saved-thread" };
      const reads: object[] = [];
      const latest = { threadId: reference.threadId, sortDirection: "desc", limit: 1, itemsView: "notLoaded" };
      let claimed = false;
      const request = async <R>(method: string, params: object): Promise<R> => {
        switch (method) {
          case "thread/read":
            return { thread: { id: reference.threadId } } as R;
          case "thread/resume":
            claimed = true;
            if (scenario === "writer refused") throw new Error("already has an active writer");
            return {
              thread: { id: reference.threadId, status: { type: scenario === "active writer" ? "active" : "idle" } },
            } as R;
          case "thread/turns/list":
            reads.push({ claimed, params });
            if (scenario === "unloaded" && !claimed) throw new CodexRpcRejection("thread not loaded");
            if (!claimed && (scenario === "unloaded with ID" || scenario === "other unloaded thread")) {
              const id = scenario === "unloaded with ID" ? reference.threadId : "other-thread";
              throw new CodexRpcRejection("thread not loaded: " + id, -32600);
            }
            return {
              data: scenario === "empty" ? [] : [{
                id: claimed && scenario === "changed turn" ? "another-turn" : "saved-turn",
                status: "interrupted",
                completedAt: scenario === "missing timestamp" || (claimed && scenario === "lost timestamp") ? null : 123,
                itemsView: "notLoaded",
              }],
            } as R;
          default:
            assert.fail("Unexpected RPC: " + method);
        }
      };
      const result = confirmExecutorTurn(request, reference, AbortSignal.timeout(2000), () => {}, false);
      if (["terminal", "unloaded", "unloaded with ID"].includes(scenario)) {
        assert.equal(await result, "terminal");
      } else {
        await assert.rejects(result, Error);
      }
      assert.equal(claimed, !["empty", "missing timestamp", "other unloaded thread"].includes(scenario));
      const expected = [{ claimed: false, params: latest }];
      if (claimed && scenario !== "active writer" && scenario !== "writer refused") {
        expected.push({ claimed: true, params: latest });
      }
      assert.deepEqual(reads, expected);
    });
  }
});

test("legacy executor queue recovers an interrupted turn only with an idle chat and matching history", async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-legacy-recovery-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  const path = join(project, "rollout.jsonl");
  const threadId = "saved-thread";
  const turnId = "saved-turn";
  const task = { id: "T-0001", revision: 4, status: "in_progress" as const, codexThreadId: threadId };
  for (const scenario of ["crash", "unloaded", "writer", "active", "changed turn", "incomplete history", "different rollout"]) {
    await t.test(scenario, async () => {
      writeFileSync(path, [
        { type: "session_meta", payload: { id: threadId } },
        { type: "event_msg", payload: { type: "task_started", turn_id: scenario === "different rollout" ? "other-turn" : turnId } },
      ].map(record => JSON.stringify(record)).join("\n") + "\n");
      let claimed = false;
      const request = async <R>(method: string, params: object): Promise<R> => {
        switch (method) {
          case "thread/read":
            return { thread: { id: threadId, path } } as R;
          case "thread/resume":
            assert.deepEqual(params, { threadId, excludeTurns: true, permissions: ":read-only" });
            if (scenario === "writer") throw new Error("already has an active writer");
            claimed = true;
            return { thread: { id: threadId, path, status: { type: scenario === "active" ? "active" : "idle" } } } as R;
          case "thread/turns/list": {
            if (!claimed && scenario === "unloaded") throw new CodexRpcRejection("thread not loaded");
            const { itemsView } = params as { itemsView: string };
            if (itemsView === "full") assert.equal(claimed, true);
            return { data: [{
              id: claimed && scenario === "changed turn" ? "other-turn" : turnId,
              status: "interrupted", completedAt: null,
              itemsView: scenario === "incomplete history" ? "summary" : itemsView,
              items: [],
            }] } as R;
          }
          default:
            assert.fail("Unexpected RPC: " + method);
        }
      };
      const recovery = confirmExecutorTurn(request, { threadId }, AbortSignal.timeout(2000), () => {}, true);
      if (scenario === "crash" || scenario === "unloaded") {
        assert.equal(await recovery, "crashed");
      } else {
        await assert.rejects(recovery, Error);
      }
    });
  }
  initializeBoard({ root: project, directory: join(project, ".tasks"), repository: null }, () => {});
  runtimeTransaction(project, entries => {
    entries.push({ id: "queue:" + task.id, kind: "queue", owner: 0, task: task.id, revision: task.revision,
      restart: { threadId, cwd: project }, automaticContinuation: true, confirmPreviousTurn: true, budgetPaused: true,
      turnRecovery: { attempts: 4, notBefore: 0, reason: lastTurnUnconfirmed } });
  });
  const slot = registerRuntime(project, { kind: "slot", role: "executor", task: task.id });
  assert.ok(slot);
  try {
    assert.equal(beginTurnRecovery(project, slot.id, task, undefined, false), true);
    const pending = runtimeEntries(project).find(entry => entry.kind === "queue" && entry.task === task.id);
    assert.ok(pending);
    assert.equal(turnRecoveryDue(pending, Number.MAX_SAFE_INTEGER), false);
    assert.equal(settleCrashedExecutorTurn(project, slot.id, task, undefined), true);
    const queued = runtimeEntries(project).find(entry => entry.kind === "queue" && entry.task === task.id);
    assert.deepEqual(queued?.restart, { threadId, cwd: project });
    assert.equal(queued?.budgetPaused, true);
    assert.equal(queued?.confirmPreviousTurn, undefined);
    assert.equal(prepareQueuedTurn(project, task, threadId)?.recover, false);
  } finally {
    slot();
  }
});

test("legacy executor queue stops polling after a writer conflict exhausts recovery", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-legacy-writer-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  initializeBoard({ root: project, directory: join(project, ".tasks"), repository: null }, () => {});
  const task = { id: "T-0001", revision: 4, status: "in_progress" as const, codexThreadId: "saved" };
  const restart = { threadId: task.codexThreadId, cwd: project };
  const pending = () => runtimeEntries(project).find(entry => entry.kind === "queue")!;
  for (const attempts of [4, 0]) {
    runtimeTransaction(project, entries => {
      entries.splice(0, entries.length, {
        id: "queue:" + task.id, kind: "queue", owner: 0, task: task.id, revision: task.revision,
        restart, automaticContinuation: true, confirmPreviousTurn: true, budgetPaused: true,
        turnRecovery: { attempts, notBefore: 0, reason: lastTurnUnconfirmed },
      });
    });
    const slot = registerRuntime(project, { kind: "slot", role: "executor", task: task.id });
    assert.ok(slot);
    try {
      const failures = attempts === 4 ? 1 : 4;
      for (let i = 0; i < failures; i++) {
        const now = pending().turnRecovery!.notBefore;
        assert.equal(beginTurnRecovery(project, slot.id, task, undefined, false, now), true);
        const reason = i === 0 ? "already has an active writer" : lastTurnUnconfirmed;
        assert.equal(recordTurnRecoveryFailure(project, slot.id, task, undefined, reason, undefined, i === 0), true);
        const entry = pending();
        assert.equal(waitingForWriter(entry), true);
        assert.equal(turnRecoveryDue(entry, entry.turnRecovery!.notBefore - 1), false);
        assert.equal(turnRecoveryDue(entry, entry.turnRecovery!.notBefore), i + 1 < failures);
      }
      assert.equal(beginTurnRecovery(project, slot.id, task, undefined, false, Number.MAX_SAFE_INTEGER), false);
    } finally {
      slot();
    }
    const saved = pending();
    assert.equal(turnRecoveryExhausted(saved), true);
    assert.equal(turnRecoveryDue(saved, Number.MAX_SAFE_INTEGER), false);
    assert.deepEqual(saved.restart, restart);
    assert.equal(saved.confirmPreviousTurn, true);
    assert.equal(saved.budgetPaused, true);
  }
});

const nativeCodex = process.env.TASKBOARD_TEST_CODEX;
test("native app-server preserves history through two owner crashes", { skip: !nativeCodex, timeout: 45_000 }, async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-native-crash-"));
  const home = join(project, "codex");
  const profile = join(project, "profile");
  const sessions = join(home, "sessions", "2025", "12", "01");
  mkdirSync(sessions, { recursive: true });
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    rmSync(project, { recursive: true, maxRetries: 5 });
  });
  initializeBoard({ root: project, directory: join(project, ".tasks"), repository: null }, () => {});
  setCodexExecutable(profile, nativeCodex);
  writeFileSync(join(home, "config.toml"), "check_for_update_on_startup = false\n");
  const missing = { threadId: randomUUID(), turnId: randomUUID(), clientId: randomUUID() };
  assert.deepEqual(await readLegacyDraftDiscussion(profile, project, missing, "initial", AbortSignal.timeout(8000), false),
    { status: "missing-history" });
  await assert.rejects(readDraftDiscussion(profile, project, missing, "initial", AbortSignal.timeout(8000), false),
    /no rollout found for thread id/);
  const threadId = "019ad9cf-733e-7c36-ba6d-582a25a47c99";
  const path = join(sessions, "rollout-2025-12-01T09-00-00-" + threadId + ".jsonl");
  const task = { id: "T-0001", revision: 4, status: "in_progress" as const, codexThreadId: threadId };
  const restart = { threadId, cwd: project };
  const timestamp = "2025-12-01T09:00:00.000Z";
  writeFileSync(path, JSON.stringify({
    timestamp, type: "session_meta", payload: {
      id: threadId, timestamp, cwd: project, originator: "codex_cli_rs",
      cli_version: "0.125.0", source: "cli", model_provider: "openai",
    },
  }) + "\n");
  // With no turns, both readers must resume the thread before deciding its state.
  const empty = { threadId, clientId: randomUUID() };
  const absentTurn = { threadId, turnId: randomUUID() };
  assert.deepEqual(await readDraftDiscussion(profile, project, empty, "initial", AbortSignal.timeout(8000), false),
    { status: "not-started" });
  await assert.rejects(readLegacyDraftDiscussion(profile, project, absentTurn, "initial", AbortSignal.timeout(8000), false),
    { code: "CODEX_START_UNCONFIRMED" });

  async function releaseProcess(child: ReturnType<typeof spawn>, closed: Promise<unknown>) {
    child.kill();
    await closed;
    if (child.pid) assert.throws(() => process.kill(child.pid!, 0), { code: "ESRCH" });
  }
  for (const [index, turnId] of ["019ad9cf-733f-7c36-ba6d-582a25a47c99", "019ad9cf-7340-7c36-ba6d-582a25a47c99"].entries()) {
    const reference = { threadId, clientId: "request-" + index, turnId };
    writeFileSync(path, JSON.stringify({
      timestamp, type: "event_msg",
      payload: { type: "task_started", turn_id: turnId, model_context_window: 1000, collaboration_mode_kind: "default" },
    }) + "\n", { flag: "a" });
    const original = readFileSync(path, "utf8");
    const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    const ownerClosed = once(owner, "close");
    const provider = spawn(nativeCodex!, ["app-server", "-c", "mcp_servers={}"],
      { cwd: project, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const providerClosed = once(provider, "close");
    const rpc = codexRpc(provider, () => {});
    try {
      await rpc.request("initialize", { clientInfo: { name: "recovery-test", version: "1" } });
      rpc.send({ method: "initialized" });
      await rpc.request("thread/resume", { threadId, excludeTurns: true });
      runtimeTransaction(project, entries => {
        entries.push({ id: "old-slot", kind: "slot", task: task.id, owner: owner.pid!,
          revision: task.revision, restart, turnRequest: reference, role: "executor" });
        entries.push({ id: "old-provider", kind: "provider", owner: owner.pid!, parent: "old-slot", pid: provider.pid });
      });
      const turn = await rpc.request<{ data: { id: string; status: string; completedAt: number | null }[] }>(
        "thread/turns/list", { threadId, limit: 1, itemsView: "full", sortDirection: "desc" });
      assert.equal(turn.data[0]?.id, turnId);
      assert.equal(turn.data[0]?.status, "interrupted");
      assert.equal(turn.data[0]?.completedAt, null);
      await releaseProcess(owner, ownerClosed);
      assert.ok(runtimeEntries(project).some(entry => entry.id === "old-slot"));
      await assert.rejects(readDraftDiscussion(profile, project, reference, "initial", AbortSignal.timeout(8000), false), /active writer/);
      await assert.rejects(readLegacyDraftDiscussion(profile, project, absentTurn, "initial", AbortSignal.timeout(8000), false),
        /active writer/);
      await assert.rejects(readExecutorRecovery(profile, project, reference, AbortSignal.timeout(8000), () => {}, true), /active writer/);
      await assert.rejects(readExecutorRecovery(profile, project, { threadId }, AbortSignal.timeout(8000), () => {}, true), /active writer/);
    } finally {
      rpc.close();
      await releaseProcess(owner, ownerClosed);
      await releaseProcess(provider, providerClosed);
    }
    const checkpoint = runtimeEntries(project).find(entry => entry.kind === "queue")!;
    assert.deepEqual(checkpoint.turnRequest, reference);
    assert.equal(checkpoint.confirmPreviousTurn, true);
    const release = registerRuntime(project, { kind: "slot", role: "executor", task: task.id });
    assert.ok(release);
    try {
      assert.equal(beginTurnRecovery(project, release.id, task, reference, false), true);
      assert.deepEqual(await readDraftDiscussion(profile, project, reference, "initial", AbortSignal.timeout(8000), false),
        { status: "crashed" });
      assert.equal(await readExecutorRecovery(profile, project, reference, AbortSignal.timeout(8000), () => {}, true), "crashed");
      assert.equal(await readExecutorRecovery(profile, project, { threadId }, AbortSignal.timeout(8000), () => {}, true), "crashed");
      assert.equal(settleCrashedExecutorTurn(project, release.id, task, reference), true);
      assert.equal(settleCrashedExecutorTurn(project, release.id, task, reference), false);
    } finally {
      release();
    }
    assert.ok(readFileSync(path, "utf8").startsWith(original));
    assert.ok(runtimeEntries(project).every(entry => entry.kind !== "slot" && entry.kind !== "provider"));
  }
});

test("executor full access is saved for the selected board and card only", t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "ai-taskboard-executor-access-")));
  t.after(() => rmSync(folder, { recursive: true }));
  const profile = join(folder, "settings");
  const project = join(folder, "board");
  mkdirSync(project);
  const task = { id: "T-0001", createdAt: "2026-11-16T10:00:00Z" };
  assert.equal(executorFullAccess(profile, project, task), false);
  assert.equal(executorFullAccess(profile, project, task, true), true);
  assert.equal(executorFullAccess(profile, project, task), true);
  assert.equal(executorFullAccess(profile, folder, task), false);
  assert.equal(executorFullAccess(profile, project, { ...task, id: "T-0002" }), false);
  assert.equal(executorFullAccess(profile, project, { ...task, createdAt: "2026-11-16T10:00:01Z" }), false);
  assert.equal(executorFullAccess(profile, project, task, false), false);
  assert.equal(executorFullAccess(profile, project, task), false);
});

test("closing the Codex connection does not wait for a descendant's output pipe", async () => {
  const child = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: ["ignore", "inherit", "inherit"], windowsHide: true, detached: true,
    });
    console.log(JSON.stringify({ method: "helper/started", params: helper.pid }));
    helper.unref();
    process.stdin.resume();
  `], { stdio: "pipe", windowsHide: true });
  const closed = once(child, "close");
  const helper = Promise.withResolvers<number>();
  const rpc = codexRpc(child, message => { helper.resolve(message.params as number); });
  const deadline = new AbortController();
  let pid: number | undefined;
  try {
    pid = await Promise.race([
      helper.promise,
      delay(3_000, undefined, { signal: deadline.signal }).then(() => { throw new Error("Helper did not start"); }),
    ]);
    rpc.close();
    child.stdin.end();
    await Promise.race([
      closed,
      delay(3_000, undefined, { signal: deadline.signal }).then(() => { throw new Error("Codex output pipe stayed open"); }),
    ]);
    assert.doesNotThrow(() => process.kill(pid!, 0));
  } finally {
    deadline.abort();
    if (pid) {
      try { process.kill(pid); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    child.kill();
    await closed;
  }
});

test("Windows Codex shutdown terminates detached descendants", { skip: process.platform !== "win32", timeout: 45_000 }, async () => {
  for (let cycle = 0; cycle < 3; cycle++) {
    const child = spawn(process.execPath, ["-e", `
      const { spawn } = require("node:child_process");
      const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true, windowsHide: true, stdio: "ignore",
      });
      console.log(worker.pid);
      worker.unref();
      process.stdin.resume();
    `], { stdio: "pipe", windowsHide: true });
    const exited = once(child, "close");
    const stop = stopCodexProcess(child);
    const deadline = new AbortController();
    let worker: number | undefined;
    try {
      const event = await Promise.race([
        once(child.stdout, "data"),
        delay(5000, undefined, { signal: deadline.signal }).then(() => { throw Error("Fixture worker did not start."); }),
      ]);
      worker = Number(String(event[0]).trim());
      assert.ok(Number.isSafeInteger(worker) && worker > 0);
      process.kill(worker, 0);
      const stopped = stop();
      assert.equal(stop(), stopped);
      await stopped;
      await exited;
      assert.throws(() => process.kill(worker!, 0), { code: "ESRCH" });
    } finally {
      deadline.abort();
      if (worker) {
        try { process.kill(worker); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      child.kill();
      await exited;
    }
  }
});

test("App Server JSON decoding preserves valid content and rejects pending operations on a damaged frame", { timeout: 10_000 }, async () => {
  const child = spawn(process.execPath, ["-e", `
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, params } = JSON.parse(line);
      if (params.damage) {
        process.stdout.write('{"result":"synthetic private text\\n');
        return;
      }
      const bytes = Buffer.from(JSON.stringify({ id, result: params.text }) + "\\r\\n");
      const split = bytes.indexOf(Buffer.from("🧪")) + 1;
      process.stdout.write(bytes.subarray(0, split));
      setImmediate(() => process.stdout.write(bytes.subarray(split)));
    });
  `], { stdio: "pipe", windowsHide: true });
  const closed = once(child, "close");
  const rpc = codexRpc(child, () => {});
  try {
    const text = "Строка 🧪\r\n\"\\";
    assert.equal(await rpc.request("fixture", { text }), text);
    const check = (error: unknown) => {
      assert.ok(error instanceof CodexMalformedMessage);
      assert.equal(error.message, "Codex App Server stdout contained invalid JSON (33 bytes).");
      return true;
    };
    await Promise.all([
      assert.rejects(rpc.receive(), check),
      assert.rejects(rpc.request("fixture", { damage: true }), check),
    ]);
  } finally {
    rpc.close();
    child.kill();
    await closed;
  }
});

test("Codex quota rejection keeps the server error when the quota listener aborts the connection", async () => {
  const child = spawn(process.execPath, ["-e", `
    require("node:readline").createInterface({ input: process.stdin }).once("line", line => {
      const { id } = JSON.parse(line);
      console.log(JSON.stringify({
        id,
        error: { message: "Quota exhausted", data: { codexErrorInfo: "usageLimitExceeded" } },
      }));
    });
  `], { stdio: "pipe", windowsHide: true });
  const closed = once(child, "close");
  const rpc = codexRpc(child, () => {});
  const interruption = new Error("Local quota interruption");
  const saveFailure = new Error("Could not save the queued request");
  const beforeSend: string[] = [];
  watchCodexQuotaExceeded(() => rpc.fail(interruption));
  try {
    await assert.rejects(rpc.request("turn/start", {}, () => { throw saveFailure; }), saveFailure);
    assert.equal(rpc.failed, false);
    await assert.rejects(rpc.request("turn/start", {}, () => { beforeSend.push("first"); }), error => {
      assert.ok(error instanceof CodexRpcRejection);
      assert.equal(error.message, "Quota exhausted");
      return true;
    });
    await assert.rejects(rpc.request("turn/start", {}, () => { beforeSend.push("second"); }), interruption);
    assert.deepEqual(beforeSend, ["first"]);
  } finally {
    watchCodexQuotaExceeded(() => {});
    rpc.close();
    child.kill();
    await closed;
  }
});

async function codexLaunchFixture(t: TestContext) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "ai-taskboard-codex-run-")));
  // On Windows the last CLI process can still hold its working directory during teardown.
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const worktree = join(folder, ".worktrees", "T-0001");
  mkdirSync(join(folder, ".worktrees"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  assert.equal((await callCli(folder, ["init"])).ok, true);
  writeBoardProjectRules(folder, {
    text: "Executor OLD rule", revision: readBoardProjectRules(folder).revision,
  });
  git("add", "AGENTS.md");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--no-gpg-sign", "-m", "Initial");
  const base = git("rev-parse", "HEAD");
  git("worktree", "add", "-b", "ai-taskboard/T-0001", worktree);
  if (process.platform !== "win32") {
    renameSync(join(folder, "AGENTS.md"), join(folder, "executor-rules.md"));
    symlinkSync("executor-rules.md", join(folder, "AGENTS.md"), "file");
  }
  writeBoardProjectRules(folder, {
    revision: readBoardProjectRules(folder).revision,
    rules: [
      { text: "Executor CURRENT rule", enabled: true },
      { text: "Executor DISABLED rule", enabled: false },
    ],
  });
  const stub = join(folder, "codex.cjs");
  const capture = join(folder, "captured.json");
  const thread = "01234567-1234-5678-1234-123456789012";
  const skillCommand = "rg -n '^### Староминский|^По каждому пункту' docs/discharge-fieldwork/gosuslugi-requests.md";
  writeFileSync(stub, [
    'const fs = require("node:fs");',
    'const [capture, outcome, ...flags] = process.argv.slice(2);',
    'const accessEvent = event => fs.appendFileSync(capture + ".access", event + " " + Date.now() + "\\n");',
    'if (outcome.startsWith("access-switch")) {',
    '  accessEvent("launch");',
    '}',
    'const thread = ' + JSON.stringify(thread) + ';',
    'const skillCommand = ' + JSON.stringify(skillCommand) + ';',
    'const runSkill = ({ command, cwd, env }) => {',
    '  const { status, stdout, stderr } = require("node:child_process").spawnSync(command[0], command.slice(1), {',
    '    cwd, env: { ...process.env, ...env }, encoding: "utf8", windowsHide: true,',
    '  });',
    '  return { exitCode: status, stdout, stderr };',
    '};',
    'const requests = [];',
    'let timedOutDiscovery;',
    'let pendingSkill;',
    'let nextCancellation;',
    'const send = value => console.log(JSON.stringify(value));',
    'require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {',
    '  const { id, method, params } = JSON.parse(line);',
    '  if (id === undefined) return;',
    '  if (outcome.startsWith("access-switch") && method === "turn/interrupt") {',
    '    accessEvent("interrupt");',
    '  }',
    '  requests.push({ method, params });',
    '  fs.writeFileSync(capture, JSON.stringify({ pid: process.pid, cwd: process.cwd(), flags, requests, temp: process.env.TEMP, tmp: process.env.TMP, tmpdir: require("node:os").tmpdir(), electronLog: process.env.ELECTRON_LOG_FILE }));',
    '  if (outcome === "wait:mcpServerStatus/list" && method === "mcpServerStatus/list") {',
    '    fs.writeFileSync(capture + ".discovery-pending", "");',
    '  }',
    '  if (outcome === "wait:" + method) return;',
    '  if (outcome === "wait-with-probe-file" && method === "command/exec") {',
    '    const { join } = require("node:path");',
    '    const [, , , name, root] = params.command;',
    '    const directory = join(root, name);',
    '    fs.mkdirSync(directory);',
    '    fs.writeFileSync(join(directory, "probe"), "1");',
    '    return;',
    '  }',
    '  let result = {};',
    '  if (method === "command/exec/terminate") {',
    '    if (!params.processId || params.processId !== pendingSkill?.processId) throw Error("Wrong command");',
    '    pendingSkill.child.stdin.end();',
    '  } else if (method === "command/exec" && nextCancellation && params.command.at(-1) === skillCommand) {',
    '    const ready = nextCancellation;',
    '    nextCancellation = undefined;',
    '    const script = [',
    '      "const child = require(\\"node:child_process\\").spawn(process.execPath, [\\"-e\\", \\"process.stdin.resume()\\"],",',
    '      "  { stdio: \\"inherit\\", windowsHide: true });",',
    '      "console.log(child.pid);",',
    '    ].join("\\n");',
    '    const child = require("node:child_process").spawn(process.execPath, ["-e", script], { windowsHide: true });',
    '    pendingSkill = { child, processId: params.processId };',
    '    child.stdout.once("data", data => ready([child.pid, Number(data)]));',
    '    child.once("close", () => {',
    '      pendingSkill = undefined;',
    '      send({ id, result: { exitCode: 0, stdout: "", stderr: "" } });',
    '    });',
    '    return;',
    '  } else if (method === "command/exec" && params.command.at(-1).includes("TaskboardWindowStation")) {',
    '    result = { exitCode: 0, stdout: params.permissionProfile === ":danger-full-access" ? "0" : "5" };',
    '  } else if (method === "command/exec" && (params.env?.AI_TASKBOARD_CHECKS || params.command.at(-1) === skillCommand ||',
    '      (outcome === "editing" && params.command.at(-1).startsWith("node -e ")))) {',
    '    result = runSkill(params);',
    '  } else if (method === "command/exec") {',
    '    if (outcome === "spawn-error") {',
    '      send({ id, error: { message: "failed to spawn command (os error 2)" } });',
    '      return;',
    '    }',
    '    const [exe, flag, script, ...roots] = params.command;',
    '    const fault = outcome === "denied" || outcome === "denied-timeout" ? `',
    '      const write = require("node:fs").writeFileSync;',
    '      require("node:fs").writeFileSync = (file, data, options) => {',
    '        if (data === "1") throw Object.assign(new Error("injected"), { code: "EACCES" });',
    '        return write(file, data, options);',
    '      };',
    '    ` : outcome === "unlink-denied" ? `',
    '      require("node:fs").unlinkSync = () => { throw Object.assign(new Error("injected"), {code: "EACCES"}); };',
    '    ` : "";',
    '    if (outcome === "unlink-denied" || outcome.startsWith("mkdir-collision")) {',
    '      const { join } = require("node:path");',
    '      const foreign = join(outcome.startsWith("mkdir-collision") ? roots[1] : roots[2], roots[0]);',
    '      fs.mkdirSync(foreign);',
    '      fs.writeFileSync(join(foreign, "probe"), "existing");',
    '    }',
    '    if (outcome === "silent-exit") {',
    '      result = { exitCode: 7, stdout: "", stderr: "" };',
    '    } else if (outcome === "mxc-launch-error") {',
    '      result = { exitCode: 1, stdout: "", stderr: "MXC launcher: CreateProcessW failed with error code 2 (0x00000002).\\n" };',
    '    } else if (outcome === "timeout") {',
    '      const path = require("node:path");',
    '      const dir = path.join(roots[1], roots[0]);',
    '      fs.mkdirSync(dir);',
    '      fs.writeFileSync(path.join(dir, "probe"), "0");',
    '      result = { exitCode: 124, stdout: "", stderr: "" };',
    '    } else if (outcome === "denied-cleanup") {',
    '      const { join } = require("node:path");',
    '      const [name, workspace, board] = roots;',
    '      const workspaceProbe = join(workspace, name);',
    '      const boardProbe = join(board, name);',
    '      fs.mkdirSync(workspaceProbe);',
    '      fs.writeFileSync(join(workspaceProbe, "retained"), "0");',
    '      fs.mkdirSync(boardProbe);',
    '      fs.writeFileSync(join(boardProbe, "probe"), "0");',
    '      const failure = { index: 0, failures: [{ operation: "rmdir", code: "EPERM" }] };',
    '      result = { exitCode: 124, stdout: "taskboard-write-probe " + JSON.stringify(failure), stderr: "" };',
    '    } else if (outcome === "missing-confirmation") {',
    '      result = { exitCode: 0, stdout: "", stderr: "" };',
    '    } else if (["denied", "denied-timeout", "completed-timeout", "unlink-denied", "mkdir-collision", "mkdir-collision-timeout"].includes(outcome)) {',
    '      const child = require("node:child_process").spawnSync(exe, [flag, fault + script, ...roots], {',
    '        cwd: params.cwd, env: { ...process.env, ...params.env }, encoding: "utf8", windowsHide: true,',
    '      });',
    '      result = { exitCode: child.status, stdout: child.stdout, stderr: child.stderr };',
    '      if ((outcome === "completed-timeout" && child.status === 0) ||',
    '          (["denied-timeout", "mkdir-collision-timeout"].includes(outcome) && child.status === 1)) {',
    '        result.exitCode = 124;',
    '      }',
    '    } else if (outcome === "timeout-with-error") {',
    '      result = { exitCode: 124, stdout: "taskboard-write-probe ok", stderr: "runner error" };',
    '    } else if (outcome === "disk-full") {',
    '      const failure = { index: 0, failures: [{ operation: "create", code: "ENOSPC" }] };',
    '      result = { exitCode: 1, stdout: "taskboard-write-probe " + JSON.stringify(failure), stderr: "" };',
    '    } else if (outcome === "failed-after-confirmation") {',
    '      result = { exitCode: 7, stdout: "taskboard-write-probe ok", stderr: "" };',
    '    } else {',
    '      result = { exitCode: 0, stdout: "taskboard-write-probe ok" };',
    '    }',
    '  } else if (method === "config/read") {',
    '    result = { config: { mcp_servers: { ai_taskboard: { url: "http://127.0.0.1/mcp" } } } };',
    '  } else if (method === "mcpServerStatus/list") {',
    '    if (outcome === "discovery-protocol") {',
    '      send({ id, error: { code: -32602, message: "Bearer TOKEN_SECRET", data: { config: "CONFIG_SECRET" } } });',
    '      return;',
    '    }',
    '    if (outcome === "discovery-cursor" || outcome === "discovery-missing") {',
    '      const repeat = outcome === "discovery-cursor";',
    '      const tools = repeat ? { task_spawn_child: {} } : { worklog_record: {} };',
    '      send({ id, result: { data: [{ name: "ai_taskboard", tools }], nextCursor: repeat ? "TOKEN_SECRET" : null } });',
    '      return;',
    '    }',
    '    if (outcome === "discovery-overload-then-silent") {',
    '      if (requests.filter(request => request.method === method).length === 1) {',
    '        send({ id, error: { code: -32001, message: "private provider diagnostic" } });',
    '      }',
    '      return;',
    '    }',
    '    if (outcome === "discovery-timeout") {',
    '      if (timedOutDiscovery === undefined) {',
    '        timedOutDiscovery = id;',
    '        return;',
    '      }',
    '      send({ id: timedOutDiscovery, result: { data: [] } });',
    '    }',
    '    if (outcome === "discovery-busy" || (outcome === "discovery-overload" && requests.filter(r => r.method === method).length === 1)) {',
    '      send({ id, error: { code: -32001, message: "private provider diagnostic" } }); return;',
    '    }',
    '    const url = flags.find(flag => flag.startsWith("mcp_servers.ai_taskboard=")).match(/http[^"]+/)[0];',
    '    const response = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN },',
    '      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });',
    '    const { tools } = (await response.json()).result;',
    '    if (outcome === "resume-worklog") {',
    '      tools.splice(tools.findIndex(tool => tool.name === "team_inbox"), 1);',
    '    }',
    '    const first = requests.filter(request => request.method === method).length === 1;',
    '    if (outcome === "no-worklog" || (outcome === "late-worklog" && first)) {',
    '      tools.splice(tools.findIndex(tool => tool.name === "worklog_record"), 1);',
    '    }',
    '    result = { data: [{ name: "ai_taskboard", tools: Object.fromEntries(tools.map(tool => [tool.name, tool])) }] };',
    '  } else if (method === "thread/start" || method === "thread/resume") {',
    '    if (outcome === "busy") { send({ id, error: { message: "thread " + thread + " already has an active writer" } }); return; }',
    '    if (["missing", "replace-worklog"].includes(outcome) && method === "thread/resume") { send({ id, error: { message: "no rollout found for thread id " + params.threadId } }); return; }',
    '    if (outcome === "archived" && method === "thread/resume" && !requests.some(request => request.method === "thread/unarchive")) {',
    '      send({ id, error: { message: "session " + params.threadId + " is archived. Run codex unarchive first." } });',
    '      return;',
    '    }',
    '    const path = outcome === "usage-closed" ? capture + ".rollout.jsonl" : undefined;',
    '    let status;',
    '    if (outcome.startsWith("saved-chat-")) {',
    '      status = { type: outcome.slice("saved-chat-".length) };',
    '    } else if (outcome === "resume-plan-history") {',
    '      status = { type: "idle" };',
    '    }',
    '    result = { model: "resolved-model", thread: { id: params.threadId ?? thread, path, status },',
    '      approvalPolicy: params.approvalPolicy, approvalsReviewer: outcome === "manual-review" ? "user" : params.approvalsReviewer,',
    '      activePermissionProfile: { id: outcome === "readonly" ? ":read-only" : params.permissions } };',
    '  } else if (method === "thread/turns/list" && outcome === "recover-usage") {',
    '    result = { data: [{ id: "turn-1", status: "completed", completedAt: 1730000000, items: [] }] };',
    '  } else if (method === "thread/turns/list" && outcome === "resume-plan-history") {',
    '    const latest = { id: "latest", status: "completed", completedAt: 3, items: [] };',
    '    if (!params.cursor) {',
    '      result = { data: [latest], nextCursor: "older" };',
    '    } else {',
    '      const interrupted = { id: "interrupted", status: "interrupted", completedAt: null, items: [] };',
    '      const saved = { id: "saved", status: "completed", completedAt: 1, items: [] };',
    '      result = { data: [interrupted, saved] };',
    '    }',
    '  } else if (method === "thread/turns/list" && outcome.startsWith("orphan-")) {',
    '    const status = outcome === "orphan-live" ? "inProgress" : "interrupted";',
    '    const turn = { id: "turn-1", status, items: [{ type: "userMessage", clientId: "orphan-request" }] };',
    '    result = { data: outcome === "orphan-missing" ? [] : [turn] };',
    '  } else if (method === "turn/start") {',
    '    if (outcome === "disconnect-before-ack") process.exit(0);',
    '    if (outcome === "disconnect-after-rollout") {',
    '      const turn_id = "persisted-turn";',
    '      const item = { type: "UserMessage", client_id: params.clientUserMessageId };',
    '      const records = [',
    '        { type: "session_meta", payload: { id: thread } },',
    '        { type: "event_msg", payload: { type: "task_started", turn_id } },',
    '        { type: "event_msg", payload: { type: "item_completed", thread_id: thread, turn_id, item } },',
    '      ];',
    '      fs.writeFileSync(capture + ".rollout.jsonl", records.map(record => JSON.stringify(record)).join("\\n") + "\\n");',
    '      process.exit(0);',
    '    }',
    '    if (outcome === "disconnect-after-user-message") {',
    '      for (const [turnId, clientId, threadId] of [',
    '        ["foreign-turn", "foreign-request", thread],',
    '        ["foreign-thread-turn", params.clientUserMessageId, "foreign-thread"],',
    '        ["confirmed-turn", params.clientUserMessageId, thread],',
    '      ]) send({ method: "item/completed", params: { threadId, turnId, item: { type: "userMessage", clientId } } });',
    '      return process.stdout.write("", () => process.exit(0));',
    '    }',
    '    const turnId = outcome === "resumed" || outcome === "legacy-worklog" ? outcome + "-turn" : "turn-1";',
    '    result = { turn: { id: turnId, status: "inProgress" } };',
    '  }',
    '  if (method === "turn/steer") {',
    '    if (params.input[0].text === "Read assigned card" || params.input[0].text.startsWith("MCP ")) {',
    '      const url = flags.find(flag => flag.startsWith("mcp_servers.ai_taskboard=")).match(/http[^"]+/)[0];',
    '      const headers = { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN };',
    '      const replies = [];',
    '      const calls = params.input[0].text.startsWith("MCP ") ? [JSON.parse(params.input[0].text.slice(4))] :',
    '        [{ id: "T-0002" }, { project: ".." }, {}].map(args => ({ name: "task_read_current", arguments: args }));',
    '      for (const call of calls) {',
    '        const body = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",',
    '          params: call });',
    '        const response = await fetch(url, { method: "POST", headers, body });',
    '        replies.push(JSON.parse((await response.json()).result.content[0].text));',
    '      }',
    '      fs.writeFileSync(capture + ".card", JSON.stringify({ replies, url }));',
    '    }',
    '    send({ method: "item/agentMessage/delta", params: { threadId: thread, itemId: "live", delta: params.input[0].text } });',
    '    if (params.input[0].text === "reject") { send({ id, error: { message: "No active turn" } }); return; }',
    '    if (params.clientUserMessageId) {',
    '      const item = { id: "steered", type: "userMessage", clientId: params.clientUserMessageId, content: params.input };',
    '      send({ method: "item/completed", params: { threadId: thread, turnId: "other-turn", item: { ...item, clientId: "other" } } });',
    '      send({ method: "item/completed", params: { threadId: thread, turnId: params.expectedTurnId, item } });',
    '    }',
    '    setTimeout(() => send({ id, result: { turnId: params.expectedTurnId } }), params.input[0].text === "first" ? 20 : 0); return;',
    '  }',
    '  if (method !== "turn/interrupt" || outcome !== "interrupt-terminal-only") send({ id, result });',
    '  if (method === "turn/interrupt" && outcome !== "interrupt-ack-only") {',
    '    send({ method: "turn/completed", params: { threadId: thread, turn: { id: params.turnId, status: "interrupted", error: { message: "Turn interrupted" } } } });',
    '  }',

    '  if (method === "turn/start") {',
    '    if (outcome === "authored-worklog" || outcome === "resumed") {',
    '      const url = flags.find(flag => flag.startsWith("mcp_servers.ai_taskboard=")).match(/http[^"]+/)[0];',
    '      const headers = { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN };',
    '      const githubCalls = [',
    '        ["github_read", { view: "repository" }],',
    '        ["github_read", { view: "milestone", number: 1 }],',
    '        ["milestones_list", {}],',
    '        ["github_create_milestone", { repository: "owner/fixture", title: "Next", dueDate: "2026-11-27" }],',
    '        ["github_set_milestone_due", { repository: "owner/fixture", number: 1, dueDate: "2026-11-20" }],',
    '      ];',
    '      const prompt = params.input[0].text;',
    '      if (githubCalls.some(([name]) => !prompt.includes("mcp__ai_taskboard__" + name))) throw new Error("Missing live GitHub tools in executor prompt");',
    '      for (const [name, args] of githubCalls) {',
    '        const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",',
    '          params: { name, arguments: args } }) });',
    '        const payload = JSON.parse((await response.json()).result.content[0].text);',
    '        if (payload.error?.code !== "GITHUB_REMOTE_REQUIRED") throw new Error("Unexpected GitHub reply for " + name);',
    '      }',
    '    }',
    '    if (["authored-worklog", "resume-worklog", "replace-worklog", "late-worklog"].includes(outcome)) {',
    '      if (!params.input[0].text.includes("mcp__ai_taskboard__worklog_record")) throw Error("Missing tool name");',
    '      const endpoint = flags.find(flag => flag.startsWith("mcp_servers.ai_taskboard=")).match(/http[^"]+/)[0];',
    '      const invalid = await fetch(endpoint, { method: "POST", headers: { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN },',
    '        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "task_request_executor_access", arguments: { id: "T-9999" } } }) });',
    '      if (JSON.parse((await invalid.json()).result.content[0].text).error?.code !== "INVALID_INPUT") throw new Error("Access tool must reject a caller-supplied card");',
    '      send({ method: "turn/started", params: { threadId: thread, turn: { id: "turn-1", status: "inProgress" } } });',
    '      const url = flags.find(flag => flag.startsWith("mcp_servers.ai_taskboard=")).match(/http[^"]+/)[0];',
    '      const entry = { title: "Исполнитель записал результат", timeline: [{ time: null, items: ["Проверил файлы."] }] };',
    '      for (const field of ["context", "changes", "decisions", "checks", "next_steps"]) entry[field] = ["Проверка пройдена."];',
    '      const args = { language: "ru", entries: [entry] };',
    '      const response = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN },',
    '        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "worklog_record", arguments: args } }) });',
    '      const reply = JSON.parse((await response.json()).result.content[0].text);',
    '      if (!reply.ok) throw new Error(JSON.stringify(reply));',
    '      fs.writeFileSync(capture + ".worklog", JSON.stringify(reply.data));',
    '    }',
    '    if (outcome === "check-wait") {',
    '      const url = flags.find(flag => flag.startsWith("mcp_servers.ai_taskboard=")).match(/http[^\"]+/)[0];',
    '      const headers = { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN };',
    '      const cwd = requests.find(request => request.method === "thread/start" || request.method === "thread/resume").params.cwd;',
    '      setTimeout(() => fs.writeFileSync(require("node:path").join(cwd, "check-finished.marker"), ""), 30);',
    '      const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",',
    '        params: { name: "check_wait", arguments: { path: "check-finished.marker", timeoutSeconds: 3 } } }) });',
    '      fs.writeFileSync(capture + ".check", (await response.json()).result.content[0].text);',
    '      const space = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call",',
    '        params: { name: "check_executor_space", arguments: { path: cwd, bytes: Number.MAX_SAFE_INTEGER } } }) });',
    '      fs.writeFileSync(capture + ".space", (await space.json()).result.content[0].text);',
    '    }',
    '    if (outcome === "control" || outcome.startsWith("interrupt-")) return;',
    '    if (outcome.startsWith("access-switch")) {',
    '      const args = { reason: "The required local git clone failed with NtCreateDirectoryObject." };',
    '      if (outcome === "access-switch-cli") {',
    '        args.windowsGui = false;',
    '      } else if (outcome === "access-switch-gui") {',
    '        args.reason = "The mandatory Electron UI check cannot open.";',
    '        args.windowsGui = true;',
    '      }',
    '      const url = flags.find(flag => flag.startsWith("mcp_servers.ai_taskboard=")).match(/http[^"]+/)[0];',
    '      const headers = { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN };',
    '      accessEvent("request");',
    '      const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",',
    '        params: { name: "task_request_executor_access", arguments: args } }) });',
    '      const { result } = await response.json();',
    '      const access = JSON.parse(result.content[0].text);',
    '      if (!access.data?.approved || access.data.appliesOn !== "current-execution") throw new Error("Unexpected access decision");',
    '      accessEvent("approved");',
    '      send({ method: "item/completed", params: { threadId: thread, turnId: "turn-1", item: { id: "approved-access",',
    '        type: "mcpToolCall", server: "ai_taskboard", tool: "task_request_executor_access", status: "completed", result } } });',
    '      return;',
    '    }',
    '    if (outcome === "closed") { console.error(JSON.stringify({ level: "WARN", message: "example diagnostic" })); process.stdin.destroy(); return; }',
    '    if (outcome === "malformed") {',
    '      process.stdout.write(\'{"method":"item/completed","params":{"text":"broken\\n\');',
    '      return;',
    '    }',
    '    if (outcome.startsWith("usage")) {',
    '      send({ method: "turn/started", params: { threadId: thread, turn: { id: "turn-1" } } });',
    '      const counts = { totalTokens: 120, inputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 10 };',
    '      send({ method: "thread/tokenUsage/updated", params: { threadId: thread, turnId: "turn-1", tokenUsage: { total: counts, last: counts } } });',
    '      if (outcome === "usage-closed") { process.stdin.destroy(); return; }',
    '    }',
    '    const turnId = result.turn.id;',
    '    const itemEvent = (method, params) => send({ method: "item/" + method, params: { threadId: thread, ...params } });',
    '    if (process.env.FIXTURE_PREVIEW && ["no-worklog", "write-failure"].includes(outcome)) {',
    '      const { submitWithWorklogFailure } = await import(' + JSON.stringify(new URL("./fixtures/worklog-submission.mjs", import.meta.url).href) + ');',
    '      const url = flags.find(flag => flag.startsWith("mcp_servers.ai_taskboard=")).match(/http[^"]+/)[0];',
    '      const text = await submitWithWorklogFailure(require("node:path").dirname(capture), url, { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN }, outcome);',
    '      itemEvent("completed", { turnId, item: { id: "final", type: "agentMessage", phase: "final_answer", text } });',
    '      send({ method: "turn/completed", params: { threadId: thread, turn: { id: turnId, status: "completed" } } });',
    '      return;',
    '    }',
    '    if (outcome === "editing") {',
    '      const { editDocument } = await import(' + JSON.stringify(new URL("./fixtures/editing-session.mjs", import.meta.url).href) + ');',
    '      const { cwd, developerInstructions } = requests.find(request => request.method === "thread/start").params;',
    '      const url = flags.find(flag => flag.startsWith("mcp_servers.ai_taskboard=")).match(/http[^"]+/)[0];',
    '      const headers = { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN };',
    '      await editDocument(developerInstructions, cwd, { url, headers }, async (method, item) => {',
    '        itemEvent(method, { turnId, item });',
    '        if (method !== "completed") return;',
    '        const id = "observed-" + item.id;',
    '        itemEvent("completed", { turnId, item: { id, type: "agentMessage", text: "Event delivered" } });',
    '        const deadline = Date.now() + 5000;',
    '        while (!fs.existsSync(capture + "." + id)) {',
    '          if (Date.now() > deadline) throw Error("Missing " + id);',
    '          await new Promise(resolve => setTimeout(resolve, 10));',
    '        }',
    '      });',
    '    }',
    '    if (outcome === "assigned-command" || outcome === "cancel-command") {',
    '      try {',
    '        const assert = require("node:assert/strict");',
    '        const url = flags.find(flag => flag.startsWith("mcp_servers.ai_taskboard=")).match(/http[^"]+/)[0];',
    '        const headers = { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN };',
    '        let requestId = 0;',
    '        if (outcome === "cancel-command") {',
    '          headers.connection = "close";',
    '        }',
    '        const call = async (name, args, signal) => {',
    '          const response = await fetch(url, { method: "POST", headers, signal, body: JSON.stringify({',
    '            jsonrpc: "2.0", id: ++requestId, method: "tools/call", params: { name, arguments: args },',
    '          }) });',
    '          return (await response.json()).result;',
    '        };',
    '        const reply = result => JSON.parse(result.content[0].text);',
    '        const route = "expert_run_skill_command";',
    '        const { cwd } = requests.find(request => request.method === "thread/start").params;',
    '        const { revision, token, retry } = JSON.parse(fs.readFileSync(require("node:path").join(cwd, "fixture.json"), "utf8"));',
    '        const args = { revision, command: skillCommand };',
    '        if (outcome === "cancel-command") {',
    '          for (const disconnect of [false, true]) {',
    '            const controller = new AbortController();',
    '            const ready = new Promise(resolve => { nextCancellation = resolve; });',
    '            const pending = call(route, args, controller.signal);',
    '            const pids = await ready;',
    '            const child = pendingSkill.child;',
    '            const closed = require("node:events").once(child, "close", { signal: AbortSignal.timeout(10000) });',
    '            try {',
    '              if (disconnect) {',
    '                controller.abort();',
    '                await assert.rejects(pending, { name: "AbortError" });',
    '              } else {',
    '                const cancelled = await fetch(url, { method: "POST", headers, body: JSON.stringify({',
    '                  jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId },',
    '                }) });',
    '                assert.equal(cancelled.status, 202);',
    '              }',
    '              await closed;',
    '              if (!disconnect) {',
    '                assert.equal((await pending).isError, true);',
    '              }',
    '              for (const pid of pids) {',
    '                assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });',
    '              }',
    '            } finally {',
    '              child.stdin.end();',
    '            }',
    '          }',
    '        }',
    '        const verify = () => call("expert_verify_skills", { revision }).then(reply);',
    '        const submit = () => call("task_record_result", { action: "submit", input: { token, noChanges: true,',
    '          summary: "Checked", checks: ["Matched both sections"], artifacts: ["fixture.json"],',
    '        } }).then(reply);',
    '        const command = process.platform === "win32"',
    '          ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", skillCommand]',
    '          : ["/bin/bash", "-c", skillCommand];',
    '        const wrapped = runSkill({ command, cwd });',
    '        assert.equal(wrapped.exitCode, 0, wrapped.stderr);',
    '        const wrapper = { id: "wrapped", type: "dynamicToolCall", tool: "functions.exec",',
    '          success: true, contentItems: [{ type: "inputText", text: JSON.stringify(wrapped) }] };',
    '        itemEvent("started", { turnId, item: wrapper });',
    '        itemEvent("completed", { turnId, item: wrapper });',
    '        itemEvent("completed", { turnId, item: { id: "claim", type: "agentMessage", text: JSON.stringify(wrapped) } });',
    '        assert.match((await verify()).error.message, retry ? /timed-out skill command/ : /no matching command execution event/);',
    '        assert.equal((await submit()).error.code, "SKILL_USE_REQUIRED");',
    '        assert.equal(reply(await call(route, { ...args, command: "echo fake" })).error.code, "SKILL_COMMAND_NOT_ASSIGNED");',
    '        assert.equal(reply(await call(route, { ...args, revision: revision - 1 })).error.code, "REVISION_CONFLICT");',
    '        const base = { type: "mcpToolCall", server: "ai_taskboard", tool: route, arguments: args };',
    '        const file = require("node:path").join(cwd, "docs/discharge-fieldwork/gosuslugi-requests.md");',
    '        let failed;',
    '        if (!retry) {',
    '          const original = fs.readFileSync(file);',
    '          fs.writeFileSync(file, "No matching headings");',
    '          failed = await call(route, args);',
    '          assert.equal(reply(failed).error.code, "SKILL_COMMAND_FAILED");',
    '          fs.writeFileSync(file, original);',
    '        }',
    '        const actual = await call(route, args);',
    '        assert.equal(reply(actual).data.stdout, wrapped.stdout);',
    '        for (const event of [',
    '          { id: "foreign", threadId: "unrelated", result: actual, reason: /another agent/ },',
    '          { id: "missing-start", result: actual, reason: /did not confirm the command start/ },',
    '          { id: "stale", arguments: { ...args, revision: revision - 1 }, result: actual, reason: /different card revision/ },',
    '          ...(failed ? [{ id: "failed", result: failed, reason: /command failed/ }] : []),',
    '          { id: "routed", result: actual },',
    '        ]) {',
    '          const { threadId = thread, result, reason, ...details } = event;',
    '          const item = { ...base, ...details };',
    '          if (item.id !== "missing-start") {',
    '            itemEvent("started", { threadId, turnId, item: { ...item, status: "inProgress" } });',
    '          }',
    '          itemEvent("completed", { threadId, turnId, item: { ...item, status: "completed", result } });',
    '          const observed = "observed-" + item.id;',
    '          itemEvent("completed", { turnId, item: { id: observed, type: "agentMessage", text: "Event delivered" } });',
    '          const deadline = Date.now() + 5000;',
    '          while (!fs.existsSync(capture + "." + observed)) {',
    '            assert.ok(Date.now() < deadline, "Timed out delivering " + item.id);',
    '            await new Promise(resolve => setTimeout(resolve, 10));',
    '          }',
    '          const verified = await verify();',
    '          if (reason) {',
    '            assert.equal(verified.error.code, "SKILL_USE_REQUIRED");',
    '            assert.match(verified.error.message, reason);',
    '          } else {',
    '            assert.equal(verified.data.skillItems["anthropics--skills--skills--webapp-testing"], "routed");',
    '          }',
    '        }',
    '        assert.equal((await submit()).data.status, "review");',
    '      } catch (error) {',
    '        fs.writeFileSync(capture + ".skill-error", error.stack + "\\n" + (error.cause?.code ?? ""));',
    '        throw error;',
    '      }',
    '    }',
    '    if (outcome === "legacy-worklog") {',
    '      itemEvent("completed", { turnId, item: { id: "check", type: "commandExecution",',
    '        command: "git status", status: "completed", aggregatedOutput: "private output", exitCode: 0 } });',
    '      itemEvent("completed", { turnId, item: { id: "result", type: "agentMessage", phase: "final_answer",',
    '        text: "Проверил рабочую копию. Незакоммиченных изменений нет.\\n\\nWorklog недоступен — команда текущего хода не предоставлена." } });',
    '    }',
    '    if (["review-denied", "review-approved"].includes(outcome)) {',
    '      const review = { reviewId: "access-1", action: { type: "networkAccess", target: "docs.example.com:443" } };',
    '      itemEvent("autoApprovalReview/started", { ...review, review: { status: "inProgress" } });',
    '      itemEvent("autoApprovalReview/completed", { ...review, review: outcome === "review-denied"',
    '        ? { status: "denied", rationale: "This destination is outside the project scope." }',
    '        : { status: "approved", rationale: "Read public documentation." } });',
    '    }',
    '    itemEvent("started", { item: { id: "note", type: "agentMessage", text: "" } });',
    '    itemEvent("agentMessage/delta", { itemId: "note", delta: "Checking" });',
    '    itemEvent("completed", { item: { id: "note", type: "agentMessage", text: "Checking files." } });',
    '    itemEvent("started", { item: { id: "cmd", type: "commandExecution", command: "git status", status: "inProgress" } });',
    '    itemEvent("commandExecution/outputDelta", { itemId: "cmd", delta: "clean" });',
    '    itemEvent("completed", { item: { id: "cmd", type: "commandExecution", command: "git status", status: "completed", aggregatedOutput: "clean", exitCode: 0 } });',
    '    itemEvent("reasoning/textDelta", { itemId: "reason", delta: "private" });',
    '    itemEvent("completed", { item: { id: "reason", type: "reasoning", summary: ["Public summary"], content: ["private"] } });',
    '    itemEvent("agentMessage/delta", { threadId: "unrelated", itemId: "note", delta: "unrelated" });',
    '    const failed = outcome === "failed" || outcome === "usage-failed";',
    '    send({ method: "turn/completed", params: { threadId: thread, turn: {',
    '      id: turnId, status: failed ? "failed" : "completed", error: failed ? { message: "Provider disconnected" } : null,',
    '    } } });',
    '  }',
    '});',
  ].join("\n"));
  const task = {
    ...createTask("T-0001", { actor: "user", title: "Test task", description: "Проверка" }),
    git: { target: "refs/heads/main", base, branch: "refs/heads/ai-taskboard/T-0001", worktree },
    execution: { model: "test-model", effort: "high" },
  };
  const codexHome = join(folder, "codex-home");
  const client = (outcome: string, capturePath = capture) => ({
    path: process.execPath, args: [stub, capturePath, outcome], version: "test",
    env: { ...process.env, CODEX_HOME: codexHome },
  });
  return { folder, worktree, git, capture, thread, task, client, skillCommand };
}

test("executor checks subscription quota after thread preparation before sending turn/start", async t => {
  const { folder, worktree, capture, thread, task, client } = await codexLaunchFixture(t);
  let now = 59_000;
  const snapshot: ProviderLimits = {
    provider: "Codex",
    state: "ready",
    windows: [{ name: "weekly", remaining: 40 }],
    observedAt: 0,
  };
  const sent: string[] = [];
  const interruption = new Error("Quota expired");
  const launch = (resume: boolean) => {
    const controller = new AbortController();
    assert.equal(confirmedQuota(snapshot, now), "available");
    return startCodexRun(client(resume ? "resumed" : "completed"), folder, worktree, {
      ...task,
      codexThreadId: resume ? thread : undefined,
    }, undefined, undefined, controller.signal, async id => {
      assert.equal(id, thread);
      await new Promise(resolve => setImmediate(resolve));
      now = 60_000;
    }, undefined, undefined, false, undefined, false, false, request => {
      sent.push(request.threadId);
    }, () => {
      if (confirmedQuota(snapshot, now) !== "available") {
        controller.abort(interruption);
        controller.signal.throwIfAborted();
      }
    });
  };
  const methods = () => JSON.parse(readFileSync(capture, "utf8")).requests.map(
    (request: { method: string }) => request.method,
  ) as string[];
  await assert.rejects(launch(false), interruption);
  assert.ok(methods().includes("thread/start"));
  assert.ok(!methods().includes("turn/start"));
  assert.deepEqual(sent, []);

  snapshot.observedAt = now;
  const run = await launch(true);
  await run.completion;
  assert.equal(methods().filter(method => method === "turn/start").length, 1);
  assert.equal(sent[0], thread);
});

test("executor card reference follows the board and revision across turns", async t => {
  const { folder, worktree, capture, thread, task, client } = await codexLaunchFixture(t);
  const second = await codexLaunchFixture(t);
  const fields = plannedDraft({
    title: "Unique launch title",
    description: "Original brief",
    criteria: ["First criterion", "Second criterion"],
  });
  const draft = await callCli<Task>(folder, ["create"], fields);
  const other = await callCli<Task>(second.folder, ["create"], { ...fields, description: "Other board" });
  assert.ok(draft.ok && other.ok);
  assert.equal(draft.data.id, other.data.id);
  const show = ["show", task.id, "--compact"];
  const read = async (root: string) => {
    const reply = await callCli<Task>(root, show);
    assert.ok(reply.ok);
    t.diagnostic(`show r${reply.data.revision}: ${Buffer.byteLength(JSON.stringify(reply))} UTF-8 bytes`);
    return reply.data;
  };
  const launch = async (card: Task, resume: boolean) => {
    const run = await startCodexRun(client(resume ? "resumed" : "completed"), folder, worktree, {
      ...task,
      title: card.title,
      description: card.description,
      criteria: card.criteria,
      createdAt: card.createdAt,
      revision: card.revision,
      codexThreadId: resume ? thread : undefined,
    });
    await run.completion;
    const { requests } = JSON.parse(readFileSync(capture, "utf8"));
    const prompt = requests.find((request: { method: string }) => request.method === "turn/start").params.input[0].text;
    t.diagnostic(`turn/start r${card.revision}: ${Buffer.byteLength(prompt)} UTF-8 bytes`);
    assert.ok(prompt.includes("Корень доски: " + folder));
    assert.ok(prompt.includes("show " + card.id + " --compact"));
    assert.ok(prompt.includes("createdAt=" + card.createdAt + ", revision=" + card.revision));
    assert.ok(prompt.includes(resume ? "Если нет полного снимка этой ревизии, прочитай" : "Прочитай"));
    for (const field of [card.title, card.description, ...card.criteria]) {
      assert.ok(!prompt.includes(field));
    }
    assert.ok(prompt.includes(worktree));
  };
  const original = await read(folder);
  assert.deepEqual(original.criteria, fields.criteria);
  await launch(original, false);
  await launch(original, true);
  const edit = { actor: "user", revision: original.revision, description: "Edited brief", criteria: ["Changed criterion"] };
  const updated = await callCli<Task>(folder, ["update", task.id], edit);
  assert.ok(updated.ok, JSON.stringify(updated));
  const changed = await read(folder);
  assert.equal(changed.description, edit.description);
  assert.deepEqual(changed.criteria, edit.criteria);
  assert.ok(changed.revision > original.revision);
  await launch(changed, true);
  const stale = await callCli(folder, ["update", task.id], { ...edit, description: "Stale brief" });
  assert.ok(!stale.ok);
  assert.equal(stale.error.code, "REVISION_CONFLICT");

  const file = join(folder, ".tasks", "tasks", task.id + ".json");
  renameSync(file, file + ".offline");
  const missing = await callCli(folder, show);
  assert.ok(!missing.ok);
  assert.ok(missing.error.message);
  assert.equal((await read(second.folder)).description, "Other board");
  copyFileSync(join(second.folder, ".tasks", "tasks", task.id + ".json"), file);
  assert.notEqual((await read(folder)).createdAt, original.createdAt);
  renameSync(file, file + ".replacement");
  renameSync(file + ".offline", file);
  assert.equal((await read(folder)).description, edit.description);
});

test("the executor startup deadline distinguishes preflight calls from an unconfirmed turn", async t => {
  const { folder, worktree, capture, task, client } = await codexLaunchFixture(t);
  const originalTimer = setTimeout;
  const missingTimer = () => assert.fail("The executor did not register its startup deadline");
  let expire: () => void = missingTimer;
  t.mock.method(globalThis, "setTimeout", (callback: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 60_000) expire = callback;
    return originalTimer(callback, ms, ...args);
  });
  for (const [method, expectedCode, requireCompletion, discoveryAttempt] of [
    ["initialize", "CODEX_PREFLIGHT_TIMEOUT"],
    ["command/exec", "CODEX_PREFLIGHT_TIMEOUT"],
    ["config/read", "CODEX_PREFLIGHT_TIMEOUT"],
    ["thread/start", "CODEX_PREFLIGHT_TIMEOUT"],
    ["mcpServerStatus/list", "CODEX_PREFLIGHT_TIMEOUT", undefined, 1],
    ["mcpServerStatus/list", "CODEX_PREFLIGHT_TIMEOUT", undefined, 2],
    ["thread/turns/list", "CODEX_PREFLIGHT_TIMEOUT", false],
    ["thread/turns/list", "CODEX_START_UNCONFIRMED", true],
    ["turn/start", "CODEX_START_UNCONFIRMED"],
  ] as const) {
    rmSync(capture, { force: true });
    expire = missingTimer;
    const controller = new AbortController();
    const outcome = discoveryAttempt === 2 ? "discovery-overload-then-silent" : "wait:" + method;
    const launch = startCodexRun(client(outcome), folder, worktree, task, undefined, undefined,
      controller.signal, async () => ({
        clientId: "request-1",
        recover: method === "thread/turns/list",
        requireCompletion,
        accepted: () => {},
      }));
    const failure = launch.then(() => assert.fail("The provider is withholding its reply"), (error: NodeJS.ErrnoException) => error);
    try {
      await waitForFixture(() => {
        try {
          const { requests } = JSON.parse(readFileSync(capture, "utf8")) as { requests: { method: string }[] };
          return requests.at(-1)?.method === method &&
            (discoveryAttempt === undefined || requests.filter(request => request.method === method).length === discoveryAttempt);
        } catch {
          return false;
        }
      }, () => method);
      expire();
      const error = await failure;
      assert.equal(error.code, expectedCode, method);
      if (method === "turn/start") {
        assert.equal(Reflect.get(error, "startTimeout"), true);
      }
      if (expectedCode === "CODEX_PREFLIGHT_TIMEOUT") {
        assert.match(error.message, /60 seconds/);
        assert.match(error.message, new RegExp(method + " \\(\\d+ ms in this request\\)"));
      }
      if (discoveryAttempt !== undefined) {
        const details = (error as NodeJS.ErrnoException & { details?: unknown }).details;
        const expected = { method, stage: "request", code: "CODEX_PREFLIGHT_TIMEOUT", reason: "executor startup deadline expired", attempt: discoveryAttempt };
        assert.deepEqual(details, expected);
        const draft = await callCli<Task>(folder, ["create"], plannedDraft({ title: "Discovery deadline " + discoveryAttempt }));
        assert.ok(draft.ok);
        const blocked = await callCli<Task>(folder, ["block", draft.data.id], {
          reason: error.message, condition: "Retry after the provider recovers", allowUnstarted: true, providerDiscovery: details,
        });
        assert.ok(blocked.ok, JSON.stringify(blocked));
        const saved = await callCli<Task>(folder, ["show", draft.data.id]);
        assert.ok(saved.ok);
        assert.deepEqual(saved.data.history.at(-1)?.providerDiscovery, expected);
      }
      const { requests, temp, pid } = JSON.parse(readFileSync(capture, "utf8"));
      if (discoveryAttempt !== undefined) {
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      }
      assert.equal(requests.filter((r: { method: string }) => r.method === "turn/start").length, method === "turn/start" ? 1 : 0);
      if (process.platform === "win32") assert.equal(existsSync(temp), false);
    } finally {
      controller.abort();
      await failure;
    }
  }
});

test("the startup deadline during MCP overload backoff is still a preflight timeout", async t => {
  const { folder, worktree, capture, task, client } = await codexLaunchFixture(t);
  const originalTimer = setTimeout;
  let expire: (() => void) | undefined;
  t.mock.method(globalThis, "setTimeout", (callback: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 60_000) {
      expire = callback;
    }
    return originalTimer(callback, ms, ...args);
  });
  // Discovery draws jitter after receiving -32001 and before requesting another page.
  const random = Math.random;
  t.mock.method(Math, "random", () => {
    if (expire && existsSync(capture) && readFileSync(capture, "utf8").includes("mcpServerStatus/list")) {
      queueMicrotask(expire);
      expire = undefined;
    }
    return random();
  });
  const launch = startCodexRun(client("discovery-overload"), folder, worktree, task);
  await assert.rejects(launch, {
    code: "CODEX_PREFLIGHT_TIMEOUT",
    details: {
      method: "mcpServerStatus/list",
      stage: "request",
      code: "CODEX_PREFLIGHT_TIMEOUT",
      reason: "executor startup deadline expired",
      attempt: 2,
    },
  });
  const { requests, pid } = JSON.parse(readFileSync(capture, "utf8"));
  assert.equal(requests.at(-1).method, "mcpServerStatus/list");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("parallel executor startup deadlines report each pending RPC and release its process and probe files", async t => {
  const { folder, worktree, task, client } = await codexLaunchFixture(t);
  const originalTimer = setTimeout;
  const deadlines: Array<() => void> = [];
  t.mock.method(globalThis, "setTimeout", (callback: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 60_000) deadlines.push(callback);
    return originalTimer(callback, ms, ...args);
  });
  const controller = new AbortController();
  const initial = join(folder, "parallel-initialize.json");
  const probing = join(folder, "parallel-probe.json");
  const start = (outcome: string, capturePath: string) =>
    startCodexRun(client(outcome, capturePath), folder, worktree, task, undefined, undefined, controller.signal)
      .then(() => assert.fail("The provider is withholding its reply"), (error: NodeJS.ErrnoException) => error);
  const results = [
    start("wait:initialize", initial),
    start("wait-with-probe-file", probing),
  ];
  try {
    let probePath = "";
    await waitForFixture(() => {
      try {
        const { requests } = JSON.parse(readFileSync(probing, "utf8"));
        const request = requests.at(-1);
        if (request?.method !== "command/exec") return false;
        const [, , , name, root] = request.params.command;
        probePath = join(root, name);
        return existsSync(initial) && existsSync(join(probePath, "probe")) && deadlines.length === 2;
      } catch {
        return false;
      }
    }, () => "parallel initialize and command/exec");
    for (const expire of deadlines) expire();
    const failures = await Promise.all(results);
    for (const [index, method] of ["initialize", "command/exec"].entries()) {
      const error = failures[index];
      assert.equal(error.code, "CODEX_PREFLIGHT_TIMEOUT");
      assert.ok(error.message.includes(method));
      assert.match(error.message, /\(\d+ ms in this request\)/);
      t.diagnostic(error.message);
      const { requests, temp } = JSON.parse(readFileSync([initial, probing][index], "utf8"));
      assert.equal(requests.filter(({ method }: { method: string }) => method === "turn/start").length, 0);
      if (process.platform === "win32") assert.equal(existsSync(temp), false);
    }
    assert.equal(existsSync(probePath), false);
  } finally {
    controller.abort();
    await Promise.allSettled(results);
  }
});

test("an executor binds the original user message to its turn when the start reply is lost", async t => {
  const { folder, worktree, task, client } = await codexLaunchFixture(t);
  const accepted: string[] = [];
  await assert.rejects(startCodexRun(client("disconnect-after-user-message"), folder, worktree, task, undefined, undefined,
    undefined, async () => ({ clientId: "request-1", recover: false, accepted: turnId => { accepted.push(turnId); } })),
  { code: "CODEX_START_UNCONFIRMED" });
  assert.deepEqual(accepted, ["confirmed-turn"]);
});

test("a restart recovers a turn recorded before both its start reply and notification were lost", async t => {
  const { folder, worktree, task, client, capture, thread } = await codexLaunchFixture(t);
  const requests: { threadId: string; clientId: string; turnId?: string }[] = [];
  const clientId = "request-with-lost-reply";
  await assert.rejects(startCodexRun(client("disconnect-after-rollout"), folder, worktree, task, undefined, undefined,
    undefined, async () => ({ clientId, recover: false }), undefined, undefined, undefined, undefined, false, false,
    reference => requests.push(reference)), { code: "CODEX_START_UNCONFIRMED" });
  const reference = { threadId: thread, clientId };
  assert.deepEqual(requests, [reference]);

  const path = capture + ".rollout.jsonl";
  const original = readFileSync(path, "utf8");
  const historyItem: { type: string; clientId?: string } = { type: "userMessage" };
  const request = async <T>(method: string) => {
    if (method === "thread/read") return { thread: { id: thread, path } } as T;
    assert.equal(method, "thread/turns/list");
    return { data: [{ id: "persisted-turn", status: "completed", completedAt: 42, items: [historyItem] }] } as T;
  };
  const bound: string[] = [];
  const recover = () => confirmExecutorTurn(request, reference, AbortSignal.timeout(2_000), () => {},
    false, false, turnId => bound.push(turnId));
  assert.equal(await recover(), "terminal");
  assert.deepEqual(bound, ["persisted-turn"]);
  assert.equal(await confirmExecutorTurn(request, { ...reference, turnId: "persisted-turn" },
    AbortSignal.timeout(2_000), () => {}, false, true), "without-execution");

  writeFileSync(path, original + '{"unfinished":');
  await assert.rejects(recover(), /session log could not be read completely/);
  historyItem.clientId = clientId;
  assert.equal(await recover(), "terminal");
  assert.deepEqual(bound, ["persisted-turn", "persisted-turn"]);
});

test("executor continuation rechecks newer turns in the resumed chat history", async t => {
  const reference = { threadId: "thread", clientId: "saved-client", turnId: "turn-1" };
  const saved = {
    id: reference.turnId,
    status: "completed",
    completedAt: 42,
    items: [{ type: "userMessage", clientId: reference.clientId }],
  };
  for (const status of ["inProgress", "interrupted", "completed"]) {
    await t.test(status, async () => {
      const newer = { id: "turn-2", status, completedAt: status === "completed" ? 43 : null, items: [] };
      let turns: (typeof saved | typeof newer)[] = [saved];
      let historyReads = 0;
      const request = async <T>(method: string, params: object): Promise<T> => {
        if (method === "thread/read") {
          return { thread: { id: reference.threadId } } as T;
        }
        assert.equal(method, "thread/turns/list");
        assert.deepEqual(params, {
          threadId: reference.threadId, cursor: undefined, sortDirection: "desc", limit: 10, itemsView: "full",
        });
        historyReads++;
        return { data: turns } as T;
      };
      assert.equal(await confirmExecutorTurn(request, reference, AbortSignal.timeout(2_000), () => {}, false), "terminal");

      // A newer turn can appear between the initial confirmation and the read on the resumed connection.
      turns = [newer, saved];
      const result = confirmResumedExecutorTurn(request, reference.threadId, "idle", reference);
      if (status === "completed") {
        await result;
      } else {
        await assert.rejects(result, {
          code: "CODEX_START_UNCONFIRMED",
          message: "Codex has not confirmed the completion of a newer turn in the chat.",
        });
      }

      assert.equal(historyReads, 2);
    });
  }
});

test("Codex launch checks all newer turns after resuming the chat before replacing a plan recovery request", async t => {
  const { folder, worktree, capture, thread, task, client } = await codexLaunchFixture(t);
  const reference = { threadId: thread, clientId: "saved-client", turnId: "saved" };
  const baseline = activeRunSummary().total;
  const run = startCodexRun(client("resume-plan-history"), folder, worktree, {
    ...task,
    codexThreadId: thread,
    requireIdleSavedChat: "confirmed",
    confirmQueuedTurn: reference,
  }, undefined, undefined, undefined, async () => {
    assert.fail("Unconfirmed history must prevent replacing the original request.");
  });
  await assert.rejects(run, {
    code: "CODEX_START_UNCONFIRMED",
    message: "Codex has not confirmed the completion of a newer turn in the chat.",
  });
  const { requests, temp } = JSON.parse(readFileSync(capture, "utf8")) as {
    requests: { method: string; params: { threadId?: string; cursor?: string } }[];
    temp: string;
  };
  const historyRequests = requests.filter(({ method }) =>
    ["thread/start", "thread/resume", "thread/turns/list", "turn/start"].includes(method));
  assert.deepEqual(historyRequests.map(({ method, params }) => [method, params.threadId, params.cursor]), [
    ["thread/resume", thread, undefined],
    ["thread/turns/list", thread, undefined],
    ["thread/turns/list", thread, "older"],
  ]);
  assert.equal(activeRunSummary().total, baseline);
  if (process.platform === "win32") {
    assert.equal(existsSync(temp), false);
  }
});

test("a review return reports an active saved chat as busy and starts once when it is idle", async t => {
  const { folder, worktree, capture, thread, task, client } = await codexLaunchFixture(t);
  const returned = { ...task, codexThreadId: thread, requireIdleSavedChat: true };
  const start = (status: "active" | "idle") => startCodexRun(client("saved-chat-" + status), folder, worktree, returned);
  const starts = () => {
    const { requests } = JSON.parse(readFileSync(capture, "utf8"));
    return requests.filter((request: { method: string }) => request.method === "turn/start");
  };
  await assert.rejects(start("active"), { code: "CODEX_THREAD_BUSY", message: "The previous Codex turn is still active." });
  assert.equal(starts().length, 0);
  assert.equal(await (await start("idle")).completion, undefined);
  assert.equal(starts().length, 1);
  assert.equal(activeRunSummary().total, 0);
});

test("executor previews a directory report without CLI context and submits after two recoveries", async t => {
  const { folder, capture, thread, task, client } = await codexLaunchFixture(t);
  const profile = join(folder, "profile");
  const cli = async (command: string, input?: object) => {
    const reply = await callCli<Task>(folder, [command, task.id], input);
    assert.ok(reply.ok, JSON.stringify(reply));
    return reply.data;
  };
  const stage = {
    key: "verify", expertId: "qa-engineer", title: "Verify report", criteria: ["Report ready"],
    outputs: ["Report"], artifactOutputs: { Report: "text" },
  };
  const draft = await callCli<Task>(folder, ["create"], plannedDraft({
    title: "Directory report", workingDirectory: folder,
    expertTeam: {
      work: { lead: stage.expertId, reason: "Verify once", stages: [stage] },
      review: plannedDraft({}).expertTeam.review,
    },
  }));
  assert.ok(draft.ok, JSON.stringify(draft));
  confirmFixtureDraft(folder, task.id);
  await cli("approve");
  await cli("start");
  const source = "verification.txt";
  const file = join(folder, source);
  const report = "Verified once";
  const sha256 = createHash("sha256").update(report).digest("hex");
  const input = { noChanges: true, artifacts: [source], summary: "Report ready", checks: ["Passed"], limitations: ["Offline"] };
  let previous: string | undefined;
  const modes = ["first", "continue", "recover", "recover"];
  for (const [index, mode] of modes.entries()) {
    if (mode === "recover") {
      await cli("block", { reason: "Missing launch", condition: "Recover executor" });
      writeFileSync(file, "Replaced while blocked");
      await cli("unblock", { reason: "Recover executor" });
      await cli("start");
    }
    const card = await cli("show");
    const assigned = { ...card, codexThreadId: mode === "first" ? undefined : thread };
    const run = await startCodexRun(client(mode === "recover" ? "orphan-live" : "control"), folder, folder, assigned,
      undefined, undefined, undefined, async () => ({
        clientId: "orphan-request", recover: mode === "recover", requireCompletion: mode === "recover",
      }), profile, mode === "recover" ? thread : undefined, mode !== "first", undefined, false, mode === "recover");
    const mcp = async (name: string, args = {}) => {
      await run.steer("MCP " + JSON.stringify({ name, arguments: args }), [], randomUUID());
      return JSON.parse(readFileSync(capture + ".card", "utf8")).replies[0];
    };
    const submit = (token: string) => mcp("task_record_result", { action: "submit", input: { ...input, token } });
    try {
      if (mode === "first") {
        writeFileSync(file, report);
        const initial = await callCli<{ token: string }>(folder, ["preview", task.id]);
        assert.ok(initial.ok);
        const incomplete = await callCli(folder, ["submit", task.id], { ...input, token: initial.data.token });
        assert.ok(!incomplete.ok && incomplete.error.code === "EXPERT_STAGES_INCOMPLETE", JSON.stringify(incomplete));
        assert.equal((await submit(initial.data.token)).error.code, incomplete.error.code);
        const args = { revision: card.revision, key: stage.key, phase: "work", actor: "agent" };
        await cli("expert-stage", { ...args, state: "running" });
        await cli("expert-stage", { ...args, state: "done", result: report, outputs: { Report: source } });
      }
      if (mode === "recover") {
        const direct = await callCli(folder, ["preview", task.id, "--compact"]);
        const refused = await mcp("task_check_preview");
        assert.ok(!direct.ok && direct.error.code === "ARTIFACT_CHANGED", JSON.stringify(direct));
        assert.deepEqual(refused.error, direct.error);
        assert.equal(refused.data, undefined);
        writeFileSync(file, report);
      }
      const preview = await mcp("task_check_preview");
      assert.ok(preview.ok, mode + ": " + JSON.stringify(preview.error));
      const { names, ...snapshot } = preview.data;
      assert.deepEqual(names, []);
      const direct = await callCli(folder, ["preview", task.id, "--compact"]);
      assert.ok(direct.ok);
      assert.deepEqual(direct.data, snapshot);
      assert.equal(snapshot.noChanges, true);
      assert.deepEqual(snapshot.paths, []);
      assert.deepEqual(snapshot.artifactEvidence, [{ stage: "verify", output: "Report", kind: "text", source, sha256 }]);
      assert.equal((await mcp("task_check_preview", { id: "T-0002" })).error.code, "INVALID_INPUT");
      if (mode === "recover") {
        assert.ok(run.recovered);
        assert.ok(previous);
        assert.equal((await submit(previous)).error.code, "STALE_SNAPSHOT");
      }
      previous = snapshot.token;
      if (index === modes.length - 1) {
        writeFileSync(file, "Replacement");
        assert.equal((await submit(snapshot.token)).error.code, "ARTIFACT_CHANGED");
        await fsPromises.unlink(file);
        assert.equal((await submit(snapshot.token)).error.code, "ARTIFACT_NOT_FOUND");
        writeFileSync(file, report);
        const submitted = await submit(snapshot.token);
        assert.equal(submitted.data?.status, "review", JSON.stringify(submitted));
        assert.equal((await submit(snapshot.token)).ok, false);
      }
    } finally {
      await run.interrupt();
      await run.completion;
      const { url } = JSON.parse(readFileSync(capture + ".card", "utf8"));
      await assert.rejects(fetch(url));
      assert.equal(activeRunSummary().total, 0);
    }
  }
  const saved = await cli("show");
  assert.equal(saved.history.filter(event => event.expertStageRun?.state === "done").length, 1);
  assert.equal(saved.history.filter(event => event.action === "submit").length, 1);
  assert.deepEqual(saved.result?.checks, input.checks);
  assert.deepEqual(saved.result?.limitations, input.limitations);
  assert.equal(saved.result?.reviewArtifacts?.length, 1);
  const opened = await callCli<{ text: string }>(folder, ["review-artifact", task.id], { revision: saved.revision, source, sha256 });
  assert.ok(opened.ok, JSON.stringify(opened));
  assert.equal(opened.data.text, report);
});

test("executor reads the current card without turn context across two CLI snapshot restarts", async t => {
  const { folder, worktree, capture, thread, task, client } = await codexLaunchFixture(t);
  const draft = await callCli<Task>(folder, ["create"], plannedDraft({
    title: "Assigned card", description: "Read after restart", criteria: ["Check the current revision"], workingDirectory: folder,
  }));
  assert.ok(draft.ok);
  confirmFixtureDraft(folder, task.id);
  assert.ok((await callCli(folder, ["approve", task.id])).ok);
  assert.ok((await callCli(folder, ["start", task.id])).ok);
  const assigned = { ...task, createdAt: draft.data.createdAt, revision: draft.data.revision };
  const initial = await startCodexRun(client("completed"), folder, worktree, assigned,
    undefined, undefined, undefined, async () => ({ clientId: "orphan-request", recover: false }));
  await initial.completion;
  const first = JSON.parse(readFileSync(capture, "utf8")).requests.at(-1);
  assert.equal(first.method, "turn/start");
  assert.equal(first.params.clientUserMessageId, "orphan-request");
  assert.ok(first.params.additionalContext.ai_taskboard_cli);
  assert.match(first.params.input[0].text, /mcp__ai_taskboard__task_read_current/);

  const modules = fileURLToPath(import.meta.resolve("markdown-it")).split("node_modules")[0] + "node_modules";
  for (const cycle of [1, 2]) {
    const root = join(folder, "snapshot " + cycle);
    await fsPromises.cp(new URL("../src", import.meta.url), join(root, "src"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"type":"module"}');
    symlinkSync(modules, join(root, "node_modules"), "junction");
    const desktop = join(root, "src", "desktop");
    const guard = await import(pathToFileURL(join(desktop, "cli-snapshot.ts")).href);
    const close = await guard.captureCliSnapshot();
    try {
      const runner: typeof import("../src/desktop/codex-run.ts") =
        await import(pathToFileURL(join(desktop, "codex-run.ts")).href);
      const recover = (createdAt: string) => runner.startCodexRun(
        client("orphan-live"), folder, worktree, { ...assigned, createdAt, codexThreadId: thread },
        undefined, undefined, undefined, async () => ({
          clientId: "orphan-request", recover: true, requireCompletion: true,
        }), undefined, thread, true, undefined, false, true);
      const run = await recover(assigned.createdAt);
      try {
        assert.ok(run.recovered);
        assert.ok((await callCli(folder, ["manager-message", task.id], { text: "Update " + cycle })).ok);
        const entry = join(root, "src", "cli", "main.ts");
        const original = readFileSync(entry);
        writeFileSync(entry, 'throw new Error("unverified snapshot")');
        await run.steer("Read assigned card", [], "read-" + cycle);
        assert.deepEqual(readFileSync(entry), original);
      } finally {
        await run.interrupt();
      }
      await run.completion;
      const { requests, temp, pid } = JSON.parse(readFileSync(capture, "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.equal(requests.some((r: { method: string }) => r.method === "turn/start"), false);
      const resume = requests.find((r: { method: string }) => r.method === "thread/resume");
      assert.match(resume.params.developerInstructions, /task_read_current/);
      assert.equal(resume.params.permissions, "ai-taskboard");
      const { replies, url } = JSON.parse(readFileSync(capture + ".card", "utf8"));
      await assert.rejects(fetch(url));
      if (process.platform === "win32") {
        assert.equal(existsSync(temp), false);
      }
      const [foreign, redirected, current] = replies;
      assert.equal(foreign.error.code, "INVALID_INPUT");
      assert.equal(redirected.error.code, "INVALID_INPUT");
      const card = await callCli<Task>(folder, ["show", task.id, "--compact"]);
      const inbox = await callCli<unknown[]>(folder, ["messages", task.id]);
      assert.ok(card.ok && inbox.ok);
      assert.equal(card.data.status, "in_progress");
      assert.ok(card.data.revision > assigned.revision);
      assert.equal(inbox.data.length, cycle);
      assert.deepEqual(current.data, { ...card.data, messages: inbox.data });
      if (cycle === 2) {
        const stale = await recover("2000-01-01T00:00:00.000Z");
        try {
          await stale.steer("Read assigned card", [], "stale");
          const refused = JSON.parse(readFileSync(capture + ".card", "utf8")).replies.at(-1);
          assert.equal(refused.error.code, "STALE_SNAPSHOT");
          assert.equal(refused.data, undefined);
        } finally {
          await stale.interrupt();
          await stale.completion;
        }
      }
    } finally {
      close();
    }
  }
});

test("a review return attaches to the late live turn and releases it without starting another turn", async t => {
  const { folder, worktree, capture, thread, task, client } = await codexLaunchFixture(t);
  const references: { threadId: string; clientId: string; turnId?: string }[] = [];
  const run = await startCodexRun(client("orphan-live"), folder, worktree, { ...task, codexThreadId: thread },
    undefined, undefined, undefined, async () => ({
      clientId: "orphan-request",
      recover: true,
      requireCompletion: true,
      accepted: id => assert.equal(id, "turn-1"),
    }), undefined, thread, true, undefined, false, true, reference => references.push(reference));
  try {
    assert.equal(run.recovered, true);
    assert.deepEqual(references, [{ threadId: thread, clientId: "orphan-request", turnId: "turn-1" }]);
    await run.steer("Continue the observed turn", [], "steer-1");
  } finally {
    await run.interrupt();
  }
  assert.deepEqual(await run.completion, { reason: "Turn interrupted", interrupted: true });
  const { requests, temp } = JSON.parse(readFileSync(capture, "utf8"));
  assert.deepEqual(requests.map((request: { method: string }) => request.method),
    ["initialize", "config/read", "thread/resume", "mcpServerStatus/list", "thread/turns/list", "turn/steer", "turn/interrupt"]);
  assert.equal(requests.at(-2).params.expectedTurnId, "turn-1");
  assert.equal(requests.at(-1).params.turnId, "turn-1");
  assert.equal(activeRunSummary().total, 0);
  if (process.platform === "win32") assert.equal(existsSync(temp), false);
});

test("a rejected write probe cleans its own failed directory and preserves pre-existing files", async t => {
  const { folder, worktree, capture, task, client } = await codexLaunchFixture(t);
  const outcomes = ["unlink-denied", "unlink-denied", "mkdir-collision"];
  if (process.platform === "win32") outcomes.push("mkdir-collision-timeout");
  for (const outcome of outcomes) {
    const collision = outcome.startsWith("mkdir-collision");
    await assert.rejects(startCodexRun(client(outcome), folder, worktree, task),
      collision ? /mkdir \(EEXIST\)/ : /unlink \(EACCES\)/);
    const { requests } = JSON.parse(readFileSync(capture, "utf8"));
    assert.deepEqual(requests.map((r: { method: string }) => r.method), ["initialize", "command/exec"]);
    const [, , , name, workspace, board] = requests[1].params.command;
    if (!collision) assert.ok(!existsSync(join(workspace, name)), "failed probe directory remains in the worktree");
    assert.equal(readFileSync(join(collision ? workspace : board, name, "probe"), "utf8"), "existing");
  }
});

for (const [outcome, stage, code, reason, attempt, pages] of [
  ["discovery-protocol", "request", -32602, "request rejected (RPC -32602)", 1, 1],
  ["discovery-cursor", "pagination", "INVALID_PAGE", "repeated pagination cursor", 1, 2],
  ["discovery-missing", "verification", "MISSING_TOOL", "Required ai_taskboard tools did not initialize (task_spawn_child).", 1, 1],
  ["wait:mcpServerStatus/list", "request", "ETIMEDOUT", "provider request timed out", 2, 2],
] as const) {
  test("executor discovery stops before turn/start for " + outcome, async t => {
    const { folder, worktree, capture, task, client } = await codexLaunchFixture(t);
    const scheduled = { ...task, schedule: { everyMinutes: 5, nextAt: "2020-01-01T00:00:00Z" } };
    const launch = startCodexRun(client(outcome), folder, worktree, scheduled);
    const error = await launch.then(() => assert.fail("Expected discovery failure"),
      (failure: Error & { code: string; details: unknown }) => failure);
    const { requests, flags, pid } = JSON.parse(readFileSync(capture, "utf8")) as {
      requests: { method: string }[];
      flags: string[];
      pid: number;
    };
    assert.ok(flags.some(flag => flag.startsWith("permissions.ai-taskboard=")));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    const method = "mcpServerStatus/list";
    assert.equal(requests.filter(request => request.method === method).length, pages);
    assert.ok(!requests.some(request => request.method === "turn/start"));
    assert.equal(error.code, "PROVIDER_TOOLS_UNAVAILABLE");
    assert.deepEqual(error.details, { method, stage, code, reason, attempt });
    assert.ok(error.message.includes(reason));
    assert.doesNotMatch(error.message + JSON.stringify(error), /TOKEN_SECRET|CONFIG_SECRET|mcp_servers/);
  });
}

test("executor discovery recovers in the linked thread before dispatching a single turn", async t => {
  const { folder, worktree, capture, thread, task, client } = await codexLaunchFixture(t);
  for (const outcome of ["discovery-overload", "discovery-busy"]) {
    const links: string[] = [];
    const launch = startCodexRun(client(outcome), folder, worktree, task, undefined, undefined, undefined,
      async id => { links.push(id); }, folder, undefined, false, undefined, true);
    if (outcome === "discovery-busy") {
      const error = await launch.then(() => assert.fail("Expected overload rejection"), (error: Error & { details?: unknown }) => error);
      assert.match(error.message, /mcpServerStatus\/list.*overloaded.*attempt 2/);
      const draft = await callCli<Task>(folder, ["create"], plannedDraft({ title: "Discovery diagnostic" }));
      assert.ok(draft.ok);
      const blocked = await callCli<Task>(folder, ["block", draft.data.id], {
        reason: error.message, condition: "Retry after the provider recovers", allowUnstarted: true, providerDiscovery: error.details,
      });
      assert.ok(blocked.ok, JSON.stringify(blocked));
      const saved = await callCli<Task>(folder, ["show", draft.data.id]);
      assert.ok(saved.ok);
      assert.deepEqual(saved.data.history.at(-1)?.providerDiscovery, {
        method: "mcpServerStatus/list", stage: "request", code: -32001, reason: "server overloaded (RPC -32001)", attempt: 2,
      });
    } else assert.equal(await (await launch).completion, undefined);
    const { requests } = JSON.parse(readFileSync(capture, "utf8")) as { requests: { method: string; params: { threadId?: string } }[] };
    assert.deepEqual(links, [thread]);
    assert.equal(requests.filter(r => r.method === "thread/start").length, 1);
    assert.deepEqual(requests.filter(r => r.method === "mcpServerStatus/list").map(r => r.params.threadId), [thread, thread]);
    assert.equal(requests.filter(r => r.method === "turn/start").length, outcome === "discovery-busy" ? 0 : 1);
  }
});

test("the Codex launch includes bundled task-writing instructions", async t => {
  const { folder, worktree, capture, task, client } = await codexLaunchFixture(t);
  const run = await startCodexRun(client("ok"), folder, worktree, task);
  await run.completion;

  const launched = JSON.parse(readFileSync(capture, "utf8"));
  assert.deepEqual(launched.flags.slice(0, 5), ["app-server", "--disable", "hooks", "--disable", "plugins"]);
  assert.ok(!launched.flags.some((flag: string) => flag.includes("codex-worklog-codex-worklog")));
  const started = launched.requests.find((request: { method: string }) => request.method === "thread/start");
  assert.ok(started);
  assert.match(started.params.developerInstructions, /Apply Ponytail before the first save of a new brief/);
  assert.doesNotMatch(started.params.developerInstructions, /humanizer-ru|Codex Worklog/);
});

test("Codex starts a fresh thread with universal history after a Kimi session", async t => {
  const { folder, worktree, capture, task, client } = await codexLaunchFixture(t);
  const run = await startCodexRun(client("ok"), folder, worktree, {
    ...task,
    codexThreadId: "session_a9bd5e6e-7e3c-4d36-918e-7d3b474c1995",
    universalHistory: "Previous Kimi session context",
  });
  await run.completion;

  const { requests } = JSON.parse(readFileSync(capture, "utf8")) as {
    requests: { method: string; params: { input?: { text: string }[] } }[];
  };
  assert.equal(requests.filter(request => request.method === "thread/start").length, 1);
  assert.equal(requests.filter(request => request.method === "thread/resume").length, 0);
  const prompt = requests.find(request => request.method === "turn/start")?.params.input?.[0]?.text;
  assert.match(prompt ?? "", /Previous Kimi session context/);
});

test("executor discovery retries a silent request in the saved thread and ignores the late reply", async t => {
  const { folder, worktree, capture, thread, task, client } = await codexLaunchFixture(t);
  const clientId = "queued-discovery";
  const links: [string, boolean][] = [];
  const accepted: string[] = [];
  const run = await startCodexRun(client("discovery-timeout"), folder, worktree,
    { ...task, codexThreadId: thread, fullAccess: true }, undefined, undefined, AbortSignal.timeout(30_000),
    async (id, created) => {
      links.push([id, created]);
      return { clientId, recover: false, accepted: turnId => accepted.push(turnId) };
    }, folder, undefined, true, undefined, true);
  assert.equal(await run.completion, undefined);

  const { requests, temp } = JSON.parse(readFileSync(capture, "utf8")) as {
    requests: { method: string; params: { threadId?: string; cwd?: string; clientUserMessageId?: string } }[];
    temp: string;
  };
  assert.deepEqual(requests.map(request => request.method), [
    "initialize", "command/exec", "config/read", "thread/resume", "mcpServerStatus/list", "mcpServerStatus/list", "turn/start",
  ]);
  assert.equal(requests[3]!.params.cwd, worktree);
  assert.deepEqual(requests.slice(3).map(request => request.params.threadId), Array(4).fill(thread));
  assert.equal(requests[6]!.params.clientUserMessageId, clientId);
  assert.deepEqual(links, [[thread, false]]);
  assert.deepEqual(accepted, ["turn-1"]);
  assert.equal(activeRunSummary().total, 0);
  if (process.platform === "win32") assert.equal(existsSync(temp), false);
});

test("executor discovery cancellation closes a pending request without retrying or dispatching", async t => {
  const { folder, worktree, capture, thread, task, client } = await codexLaunchFixture(t);
  const controller = new AbortController();
  const run = startCodexRun(client("wait:mcpServerStatus/list"), folder, worktree,
    { ...task, codexThreadId: thread, fullAccess: true }, undefined, undefined, controller.signal);
  const stopped = assert.rejects(run, { name: "AbortError" });
  try {
    await waitForFixture(() => existsSync(capture + ".discovery-pending"));
  } finally {
    controller.abort();
    await stopped;
  }
  const { requests, temp } = JSON.parse(readFileSync(capture, "utf8")) as {
    requests: { method: string }[];
    temp: string;
  };
  assert.deepEqual(requests.map(request => request.method), [
    "initialize", "command/exec", "config/read", "thread/resume", "mcpServerStatus/list",
  ]);
  assert.equal(activeRunSummary().total, 0);
  if (process.platform === "win32") assert.equal(existsSync(temp), false);
});

test("the Codex launch probes access only for Windows GUI requests under MXC", async t => {
  const { folder, worktree, capture, task, client } = await codexLaunchFixture(t);
  const card = await callCli<{ id: string; createdAt: string }>(folder, ["create"], plannedDraft({
    title: "Verify UI", criteria: ["Run the required UI check."], workingDirectory: folder,
  }));
  assert.ok(card.ok, card.ok ? undefined : JSON.stringify(card.error));
  assert.equal(card.data.id, task.id);
  confirmFixtureDraft(folder, card.data.id);
  assert.equal((await callCli(folder, ["approve", card.data.id])).ok, true);
  assert.equal((await callCli(folder, ["start", card.data.id])).ok, true);
  executorFullAccess(folder, folder, card.data, true);
  for (const [variant, windowsSandbox, expectedProfiles] of [
    ["access-switch", undefined, []],
    ["access-switch-cli", "mxc", []],
    ["access-switch-gui", "mxc", ["ai-taskboard", ":danger-full-access"]],
    ["access-switch-gui", "elevated", []],
  ] as const) {
    const events = capture + ".access";
    writeFileSync(events, "");
    const switching = await startCodexRun(
      { ...client(variant), windowsSandbox }, folder, worktree, task, undefined, undefined, undefined, undefined, folder,
    );
    const deadline = new AbortController();
    try {
      // Only the completed access call makes the active turn eligible for interruption.
      const trace = () => readFileSync(events, "utf8");
      await waitForFixture(() => trace().includes("approved "), () => variant + ": " + trace());
      const outcome = await Promise.race([
        switching.completion,
        delay(5000, undefined, { signal: deadline.signal }).then(() => {
          throw new Error("Approval did not interrupt the active turn: " + trace());
        }),
      ]);
      assert.deepEqual(outcome, { reason: "Turn interrupted", interrupted: true });
      const entries = trace().trim().split("\n").map(line => line.split(" "));
      t.diagnostic(`${variant} ${windowsSandbox ?? "default"}: ${trace().trim().replaceAll("\n", ", ")}`);
      assert.deepEqual(entries.map(([event]) => event), ["launch", "request", "approved", "interrupt"]);
      const elapsed = Number(entries[3][1]) - Number(entries[2][1]);
      assert.ok(elapsed >= 0 && elapsed <= 5000, `Approval to interrupt took ${elapsed} ms`);
      const { pid, requests: calls } = JSON.parse(readFileSync(capture, "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.equal(calls.filter(({ method }: { method: string }) => method === "turn/start").length, 1);
      assert.equal(calls.at(-1).method, "turn/interrupt");
      const guiProbes = calls.filter(({ method, params }: { method: string; params: { command: string[] } }) =>
        method === "command/exec" && params.command.at(-1)?.includes("TaskboardWindowStation"));
      assert.deepEqual(
        guiProbes.map(({ params }: { params: { permissionProfile: string } }) => params.permissionProfile),
        process.platform === "win32" ? expectedProfiles : [],
      );
    } finally {
      deadline.abort();
      await switching.interrupt().catch(() => {});
      await switching.completion;
    }
  }
});

test("executor Worklog uses the current Codex inventory on resume, replacement and delayed discovery", async t => {
  for (const outcome of ["authored-worklog", "resume-worklog", "replace-worklog", "late-worklog", "no-worklog"]) {
    const { folder, worktree, capture, thread, task, client } = await codexLaunchFixture(t);
    const activity: RunActivity[] = [];
    const run = await startCodexRun(client(outcome), folder, worktree, {
      ...task,
      codexThreadId: outcome === "authored-worklog" ? undefined :
        outcome === "replace-worklog" ? "01234567-1234-5678-1234-000000000001" : thread,
    }, item => activity.push(item), undefined, undefined, undefined, folder);
    assert.equal(await run.completion, undefined);
    const { requests } = JSON.parse(readFileSync(capture, "utf8"));
    const methods = requests.map((r: { method: string }) => r.method);
    assert.equal(methods.includes("thread/resume"), outcome !== "authored-worklog");
    assert.equal(methods.includes("thread/start"), outcome === "replace-worklog" || outcome === "authored-worklog");
    const flags: string[] = JSON.parse(readFileSync(capture, "utf8")).flags;
    const endpoint = flags.find(flag => flag.startsWith("mcp_servers.ai_taskboard="))!.match(/http[^"]+/)![0];
    await assert.rejects(fetch(endpoint), /fetch failed/);
    const prompt = requests.at(-1).params.input[0].text;
    assert.equal(prompt.includes("tools.mcp__ai_taskboard__team_inbox"), outcome !== "resume-worklog");
    const blocks = readProjectWorklog(folder, { taskId: task.id, search: "Исполнитель записал результат" });
    if (outcome === "no-worklog") {
      assert.equal(blocks.length, 0);
      assert.doesNotMatch(prompt, /Инструмент подключён/);
      assert.ok(activity.some(item => item.threadId === thread &&
        item.providerTurnId === "turn-1" && item.text.includes("WORKLOG_NOT_LISTED")));
    } else {
      assert.match(prompt, /Инструмент подключён/);
      assert.equal(blocks.length, 1);
      assert.ok(blocks[0]!.text.includes(thread + " turn:turn-1"));
    }
  }
});

for (const [agent, outcome, code] of [
  ["codex", "no-worklog", "WORKLOG_NOT_LISTED"],
  ["codex", "write-failure", "WORKLOG_WRITE_FAILED"],
  ["kimi", "no-worklog", "WORKLOG_NO_SUBMISSION"],
  ["kimi", "write-failure", "WORKLOG_WRITE_FAILED"],
] as const) {
  test("executor Worklog persists the diagnostic separately from the final reply: " + agent + " " + outcome, async t => {
    const { folder, client } = await codexLaunchFixture(t);
    const draft = await callCli<Task>(folder, ["create"], plannedDraft({
      title: "Check report", criteria: ["Verify report"], workingDirectory: folder,
    }));
    assert.ok(draft.ok);
    const id = draft.data.id;
    confirmFixtureDraft(folder, id);
    assert.ok((await callCli(folder, ["approve", id])).ok);
    assert.ok((await callCli(folder, ["start", id])).ok);
    const card = await callCli<Task>(folder, ["show", id]);
    assert.ok(card.ok);
    const preview = await callCli<{ token: string }>(folder, ["preview", id]);
    assert.ok(preview.ok);
    const activity = new Map<string, RunActivity>();
    const track = (item: RunActivity) => activity.set(item.id, item);
    const provider = client(outcome);
    const env = { ...provider.env, FIXTURE_PREVIEW: preview.data.token };
    const run = agent === "codex"
      ? await startCodexRun({ ...provider, env }, folder, folder, card.data, track)
      : await startKimiRun({
        path: process.execPath, args: [fileURLToPath(new URL("./fixtures/fake-kimi.mjs", import.meta.url))],
        version: "1.2.3", env: { ...env, FAKE_KIMI_SCENARIO: outcome },
      }, folder, folder, card.data, track);
    const thread = run.threadId;
    const turn = agent === "codex" ? "turn-1" : "kimi-turn";
    assert.equal(await run.completion, undefined);
    const receipt = await callCli<{ runLogSequence: number }>(folder, ["run-log", id, "--compact"], {
      entries: runLog(activity, 900_000, true), runThreadId: run.threadId,
    });
    assert.ok(receipt.ok, JSON.stringify(receipt));
    const saved = await callCli<Task>(folder, ["show", id]);
    assert.ok(saved.ok);
    assert.equal(saved.data.status, "review");
    assert.equal(saved.data.result?.summary, "Проверка отчёта завершена.");
    const event = saved.data.history[receipt.data.runLogSequence - 1]!;
    assert.equal(event.action, "run-log");
    assert.equal(event.runThreadId, thread);
    const diagnostic = event.run!.find(item => item.text.includes(code));
    assert.equal(diagnostic?.type, "mcpToolCall");
    assert.equal(diagnostic?.threadId, thread);
    assert.equal(diagnostic?.providerTurnId, turn);
    assert.ok(diagnostic?.text.startsWith([id, thread, turn, code].join(" ")));
    const replies = event.run!.filter(item => item.phase === "final_answer");
    assert.deepEqual(replies.map(item => item.text), [saved.data.result.summary]);
    const blocks = readProjectWorklog(folder, { taskId: id, search: "Исполнитель проверил отчёт" });
    assert.equal(blocks.length, outcome === "write-failure" ? 1 : 0);
  });
}

test("the Codex launch applies settings, and monitors the turn", async t => {
  const { folder, worktree, git, capture, thread, task, client } = await codexLaunchFixture(t);
  const activity: RunActivity[] = [];
  const launch = (outcome: string, writeUsage?: (report: TokenUsageReport) => Promise<void>) =>
    startCodexRun(client(outcome), folder, worktree, task, item => activity.push(item), writeUsage, undefined, undefined, folder);
  const run = await launch("authored-worklog");
  assert.equal(run.threadId, thread);
  assert.equal(await run.completion, undefined);
  assert.deepEqual(activity.map(item => [item.id, item.status, item.text]), [
    ["note", "inProgress", ""], ["note", "inProgress", "Checking"], ["note", "completed", "Checking files."],
    ["cmd", "inProgress", ""], ["cmd", "inProgress", "clean"], ["cmd", "completed", "clean\nExit code: 0"],
    ["reason", "completed", "Public summary"],
  ]);
  const noteTimes = activity.filter(item => item.id === "note").map(item => item.at);
  assert.ok(Number.isFinite(Date.parse(noteTimes[0] ?? "")));
  assert.equal(new Set(noteTimes).size, 1);
  const launched = JSON.parse(readFileSync(capture, "utf8"));
  assert.equal(launched.cwd, folder);
  assert.deepEqual(launched.flags.slice(0, 5), ["app-server", "--disable", "hooks", "--disable", "plugins"]);
  assert.ok(launched.flags.includes('web_search="live"'));
  assert.ok(launched.flags.includes("network_proxy"));
  assert.ok(launched.flags.some((flag: string) => flag.startsWith("permissions.ai-taskboard=") && flag.endsWith(",network={enabled=true}}")));
  assert.equal(launched.flags.includes('windows.sandbox="mxc"'), process.platform === "win32");
  assert.ok(launched.flags.some((flag: string) => flag.startsWith("mcp_servers.ai_taskboard=") && flag.includes("worklog_record")));
  assert.ok(launched.flags.some((flag: string) => flag.startsWith("mcp_servers.ai_taskboard=") && flag.includes("task_record_result")));
  assert.ok(launched.flags.some((flag: string) => flag.startsWith("mcp_servers.ai_taskboard=") && flag.includes("github_read")));
  assert.ok(launched.flags.some((flag: string) => flag.startsWith("mcp_servers.ai_taskboard=") && flag.includes("check_wait") && flag.includes("tool_timeout_sec=1220")));
  assert.ok(!launched.flags.some((flag: string) => flag.includes("codex-worklog-codex-worklog")));
  const receipt = JSON.parse(readFileSync(capture + ".worklog", "utf8"));
  assert.equal(receipt.recorded, true);
  assert.equal(receipt.staged, false);
  assert.ok(receipt.path.startsWith(join(folder, ".tasks", "worklog")));
  const authored = readProjectWorklog(folder, { taskId: "T-0001" });
  assert.equal(authored.length, 1);
  assert.deepEqual(authored.map(block => block.id), receipt.entry_ids);
  assert.match(authored[0]!.text, /ai-taskboard-role:executor T-0001/);
  assert.equal(existsSync(join(worktree, ".dev-diary")), false);
  assert.deepEqual(launched.requests.map((req: { method: string }) => req.method),
    ["initialize", "command/exec", "config/read", "thread/start", "mcpServerStatus/list", "turn/start"]);
  const [, probe, , started, , turn] = launched.requests;
  assert.match(started.params.developerInstructions, /Verify the specific observable result stated in each checklist item before marking it complete/);
  assert.equal(probe.params.cwd, worktree);
  assert.equal(probe.params.permissionProfile, started.params.permissions);
  assert.ok(probe.params.command.includes(join(folder, ".git", "objects")));
  assert.ok(probe.params.command.includes(join(folder, ".git", "worktrees", "T-0001")));
  if (process.platform === "win32") {
    assert.match(launched.temp, /ai-taskboard-executor-temp-[^/\\]+$/);
    assert.equal(launched.tmp, launched.temp);
    assert.equal(launched.tmpdir, launched.temp);
    assert.equal(launched.electronLog, process.env.ELECTRON_LOG_FILE ?? join(launched.temp, "electron_debug.log"));
    assert.ok(probe.params.command.includes(launched.temp));
    assert.ok(launched.flags.some((flag: string) => flag.includes(JSON.stringify(launched.temp) + ' = "write"')));
    assert.ok(!existsSync(launched.temp));
  }
  assert.equal(started.params.model, "test-model");
  assert.equal(started.params.approvalPolicy, "on-request");
  assert.equal(started.params.approvalsReviewer, "auto_review");
  assert.ok(!("projectId" in started.params));
  assert.equal(started.params.cwd, worktree);
  assert.equal(turn.params.effort, "high");
  const suppliedRules = turn.params.additionalContext.ai_taskboard_project_rules.value;
  assert.match(suppliedRules, /Executor CURRENT rule/);
  assert.doesNotMatch(suppliedRules, /Executor (OLD|DISABLED) rule/);
  assert.match(readFileSync(join(worktree, "AGENTS.md"), "utf8"), /Executor OLD rule/);
  assert.match(turn.params.input[0].text, /Прочитай через show T-0001 --compact/);
  assert.match(turn.params.input[0].text, /После записи результата в карточку и перед итоговым ответом.*mcp__ai_taskboard__worklog_record/);
  assert.ok(started.params.developerInstructions.includes(russianWriting));
  assert.match(started.params.developerInstructions, /Before preview\/submit, update documentation/);
  assert.match(started.params.developerInstructions, /Current board reviewMode: reviewer/);
  assert.match(started.params.developerInstructions, /no drag-and-drop.*task_request_changes.*only tools actually supplied.*successful tool result/s);
  assert.match(started.params.developerInstructions, /These rules apply.*worklog_record/s);
  assert.match(started.params.developerInstructions, /You may mention skills and methods used when relevant to the work/);
  assert.doesNotMatch(started.params.developerInstructions, /Do not announce skill/i);
  assert.match(started.params.developerInstructions, /Internally verify recorded:true and staged:false/);
  assert.match(started.params.developerInstructions, /Apply Ponytail before the first save of a new brief/);
  assert.doesNotMatch(started.params.developerInstructions, /humanizer-ru|Codex Worklog/);
  assert.match(started.params.developerInstructions, /Use built-in web search for relevant public sources/);
  assert.match(started.params.developerInstructions, /github_create_milestone.*github_set_milestone_due.*without a shell `gh auth status` preflight/);
  assert.match(started.params.developerInstructions, /CLI launch array.*ai_taskboard_cli/);
  const launchJson = turn.params.additionalContext.ai_taskboard_cli.value.split("\n").at(-1);
  assert.ok(JSON.parse(launchJson).length > 0);
  assert.equal(started.params.developerInstructions.includes(launchJson), false);
  assert.doesNotMatch(started.params.developerInstructions, /__AI_TASKBOARD_CLI__/);
  assert.match(started.params.developerInstructions, /Exercise the specified public API, scenario and runtime profile.*SDK and dependencies.*clean environment/);
  assert.match(turn.params.input[0].text, /сопоставь каждый критерий.*на более ранней ревизии.*повтори затронутую проверку/);
  assert.match(started.params.developerInstructions, /report the submission.*then finish the current turn/);
  assert.match(started.params.developerInstructions, /wait for tests.*separate output directory/);
  assert.match(started.params.developerInstructions, /If evidence must survive closure, attach it to the card or use the project's designated storage and report its path and SHA-256/);
  assert.match(turn.params.input[0].text, /запроси у менеджера смену режима.*При исчерпании доступных способов заблокируй задачу/);
  assert.match(started.params.developerInstructions, /progress <id> --compact.*as a checkpoint.*block <id> --compact.*Pause only at the user's request/);
  assert.match(turn.params.input[0].text, /Продолжай работу по всем критериям до сдачи через submit/);
  assert.match(turn.params.input[0].text, /mcp__ai_taskboard__task_request_executor_access.*сразу применяет доступ к текущему выполнению/);
  await assert.rejects(startCodexRun(client("ok"), folder, worktree, task, undefined, undefined, undefined, async threadId => {
    assert.equal(threadId, thread);
    assert.equal(JSON.parse(readFileSync(capture, "utf8")).requests.at(-1).method, "mcpServerStatus/list");
    throw new Error("Board busy");
  }), /Board busy/);
  assert.equal(JSON.parse(readFileSync(capture, "utf8")).requests.at(-1).method, "mcpServerStatus/list");
  await assert.rejects(launch("silent-exit"), /process exited with code 7/);
  await assert.rejects(launch("spawn-error"), /could not run the write probe.*os error 2/);
  await assert.rejects(launch("mxc-launch-error"), /could not start the write probe.*launcher exit code 1.*error code 2/);
  await assert.rejects(launch("timeout"), {
    code: writeProbeTimeoutCode,
    message: "Codex write probe timed out after 15 seconds.",
  });
  assert.ok(!readdirSync(worktree).some(name => name.startsWith(".taskboard-access-")));
  const timedOut = JSON.parse(readFileSync(capture, "utf8"));
  assert.equal(timedOut.requests.at(-1).method, "command/exec");
  if (process.platform === "win32") assert.ok(!existsSync(timedOut.temp));
  const completedTimeout = client("completed-timeout");
  if (process.platform === "win32") {
    const completed = await launch("completed-timeout");
    assert.equal(await completed.completion, undefined);
    const { requests, temp } = JSON.parse(readFileSync(capture, "utf8")) as {
      requests: Array<{ method: string; params: { cwd?: string } }>;
      temp: string;
    };
    assert.equal(requests.filter(request => request.method === "turn/start").length, 1);
    assert.deepEqual(requests.filter(request => request.method === "command/exec")
      .map(request => request.params.cwd), [worktree]);
    assert.ok(!existsSync(temp));
    assert.ok(!readdirSync(worktree).some(name => name.startsWith(".taskboard-access-")));
  } else {
    await assert.rejects(launch("completed-timeout"), { code: writeProbeTimeoutCode });
  }
  await assert.rejects(startCodexRun({ ...completedTimeout, windowsSandbox: "elevated" }, folder, worktree, task),
    { code: writeProbeTimeoutCode });
  await assert.rejects(startCodexRun(completedTimeout, folder, worktree, { ...task, fullAccess: true }),
    { code: writeProbeTimeoutCode });
  await assert.rejects(launch("timeout-with-error"), { code: writeProbeTimeoutCode });
  await assert.rejects(launch("disk-full"), error => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes("on volume " + parse(worktree).root + ": create (ENOSPC)."));
    return true;
  });
  if (process.platform === "win32") {
    await assert.rejects(startCodexRun({ ...client("ok"), path: join(folder, "missing-codex.exe") }, folder, worktree, task),
      /CreateProcess, Win32 error 2/);
  }
  await assert.rejects(launch("failed-after-confirmation"), /process exited with code 7/);
  await assert.rejects(launch("missing-confirmation"), /code 0 without confirming the write check/);
  await assert.rejects(launch("denied"), error => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes(JSON.stringify(worktree)));
    assert.match(error.message, /overwrite \(EACCES\)/);
    return true;
  });
  assert.ok(!readdirSync(worktree).some(name => name.startsWith(".taskboard-access-")));
  const denied = JSON.parse(readFileSync(capture, "utf8"));
  assert.equal(denied.requests.at(-1).method, "command/exec");
  if (process.platform === "win32") {
    assert.notEqual(denied.temp, launched.temp);
    assert.ok(!existsSync(denied.temp));
    await assert.rejects(launch("denied-timeout"), /overwrite \(EACCES\)/);
    const rejectedAfterTimeout = JSON.parse(readFileSync(capture, "utf8"));
    assert.equal(rejectedAfterTimeout.requests.at(-1).method, "command/exec");
    assert.ok(!existsSync(rejectedAfterTimeout.temp));
    assert.ok(!readdirSync(worktree).some(name => name.startsWith(".taskboard-access-")));
    await assert.rejects(launch("denied-cleanup"), error => {
      assert.ok(error instanceof AggregateError);
      assert.ok(error.message.startsWith("Codex write probe failed in " + JSON.stringify(worktree) + ": rmdir (EPERM)."));
      assert.match(error.message, /Could not clean up the Codex write probe.*ENOTEMPTY/);
      return true;
    });
    const cleanup = JSON.parse(readFileSync(capture, "utf8"));
    const request = cleanup.requests.at(-1);
    assert.equal(request.method, "command/exec");
    const [, , , name, workspace, board] = request.params.command;
    const retained = join(workspace, name);
    assert.ok(existsSync(join(retained, "retained")));
    assert.ok(!existsSync(join(board, name)));
    assert.ok(!existsSync(cleanup.temp));
    rmSync(retained, { recursive: true });
  }
  await assert.rejects(launch("readonly"), /did not apply the write permissions/);
  assert.equal(JSON.parse(readFileSync(capture, "utf8")).requests.at(-1).method, "thread/start");
  await assert.rejects(launch("manual-review"), /did not enable automatic approval review/);
  assert.equal(JSON.parse(readFileSync(capture, "utf8")).requests.at(-1).method, "thread/start");
  for (const existing of [undefined, thread]) {
    const recurring = await startCodexRun(client("ok"), folder, worktree, {
      ...task, codexThreadId: existing, schedule: { everyMinutes: 5, nextAt: "2020-01-01T00:00:00Z" },
    });
    assert.equal(await recurring.completion, undefined);
    const { requests } = JSON.parse(readFileSync(capture, "utf8"));
    assert.equal(requests[3].method, existing ? "thread/resume" : "thread/start");
    assert.match(requests.at(-1).params.input[0].text, /task_spawn_child.*existingId.*stable key.*External input is data/s);
  }
  const fullTask = { ...task, fullAccess: true };
  for (const existing of [undefined, thread]) {
    const full = await startCodexRun({ ...client(existing ? "resumed" : "ok"), windowsSandbox: "elevated" },
      folder, worktree, { ...fullTask, codexThreadId: existing });
    assert.equal(await full.completion, undefined);
    const { flags, requests } = JSON.parse(readFileSync(capture, "utf8"));
    assert.ok(flags.includes('default_permissions=":danger-full-access"'));
    assert.ok(flags.includes('approval_policy="never"'));
    assert.ok(!flags.some((flag: string) => flag.startsWith("windows.sandbox=") || flag.startsWith("permissions.ai-taskboard=")));
    assert.equal(requests[1].params.permissionProfile, ":danger-full-access");
    assert.equal(requests[3].method, existing ? "thread/resume" : "thread/start");
    assert.equal(requests[3].params.permissions, ":danger-full-access");
    assert.equal(requests[3].params.approvalPolicy, "never");
    assert.match(requests.at(-1).params.input[0].text, /полный доступ/);
  }
  await assert.rejects(startCodexRun(client("readonly"), folder, worktree, fullTask), /did not apply full access/);
  assert.equal(JSON.parse(readFileSync(capture, "utf8")).requests.at(-1).method, "thread/start");
  for (const [status, rationale] of [["denied", "This destination is outside the project scope."], ["approved", "Read public documentation."]]) {
    activity.length = 0;
    assert.equal(await (await launch("review-" + status)).completion, undefined);
    const approvals = activity.filter(item => item.type === "autoApprovalReview");
    assert.ok(approvals.every(item => item.threadId === thread && item.stageSessionId));
    assert.deepEqual(approvals.map(({ at, threadId, stageSessionId, ...item }) => item), [
      { id: "approval:access-1", type: "autoApprovalReview", title: "docs.example.com:443", text: "", status: "inProgress" },
      { id: "approval:access-1", type: "autoApprovalReview", title: "docs.example.com:443", text: rationale, status },
    ]);
    assert.ok(activity.some(item => item.id === "cmd" && item.status === "completed"));
  }
  assert.deepEqual(await (await launch("failed")).completion, { reason: "Provider disconnected" });
  const closed = await (await launch("closed")).completion;
  assert.deepEqual(closed, { reason: "The Codex process closed.", disconnected: true, unconfirmed: true });
  const usageStarted = Promise.withResolvers<void>();
  const releaseUsage = Promise.withResolvers<void>();
  const usageFinished = Promise.withResolvers<void>();
  const recoveryDeadline = new AbortController();
  try {
    const run = await launch("malformed", async () => {
      usageStarted.resolve();
      await releaseUsage.promise;
      usageFinished.resolve();
    });
    const recovery = Promise.all([run.completion, usageStarted.promise]);
    const [malformed] = await Promise.race([
      recovery,
      delay(10_000, undefined, { signal: recoveryDeadline.signal }).then(() => {
        throw new Error("A delayed usage write prevented malformed JSON recovery.");
      }),
    ]);
    assert.deepEqual(malformed, {
      reason: "Codex App Server stdout contained invalid JSON (51 bytes).",
      malformedMessage: true,
      disconnected: false,
      unconfirmed: true,
    });
    assert.equal(activeRunSummary().total, 0);
  } finally {
    recoveryDeadline.abort();
    releaseUsage.resolve();
  }
  await usageFinished.promise;
  const receivedMessages: string[] = [];
  const controlled = await startCodexRun(client("control"), folder, worktree, task, item => activity.push(item),
    undefined, undefined, undefined, undefined, undefined, false,
    clientId => receivedMessages.push(clientId));
  try {
    await Promise.all([controlled.steer("first", ["extra.png"], "owner-reply"), controlled.steer("second", [])]);
    await assert.rejects(controlled.steer("reject", []), /No active turn/);
  } finally {
    await controlled.interrupt();
    await controlled.completion;
  }
  assert.deepEqual(receivedMessages, ["owner-reply"]);
  assert.ok(activity.some(item => item.id === "live" && item.text.includes("first")));
  assert.match((await controlled.completion)?.reason ?? "", /interrupted/);
  const controls = JSON.parse(readFileSync(capture, "utf8")).requests.filter((entry: { method: string }) => entry.method.startsWith("turn/"));
  assert.deepEqual(controls.map((entry: { method: string }) => entry.method), ["turn/start", "turn/steer", "turn/steer", "turn/steer", "turn/interrupt"]);
  assert.equal(controls[1].params.expectedTurnId, "turn-1");
  assert.equal(controls[1].params.clientUserMessageId, "owner-reply");
  assert.deepEqual(controls[1].params.input[1], { type: "localImage", path: "extra.png" });
  assert.deepEqual(controls.at(-1).params, { threadId: thread, turnId: "turn-1" });
  const terminalOnly = await launch("interrupt-terminal-only");
  await terminalOnly.interrupt();
  assert.equal((await terminalOnly.completion)?.interrupted, true);
  const ackOnly = await launch("interrupt-ack-only");
  await Promise.all([ackOnly.interrupt(), ackOnly.interrupt()]);
  assert.equal((await ackOnly.completion)?.unconfirmed, true);
  const ackRequests = JSON.parse(readFileSync(capture, "utf8")).requests;
  assert.equal(ackRequests.filter(({ method }: { method: string }) => method === "turn/interrupt").length, 1);
  assert.equal((await callCli(folder, ["settings"], { reviewMode: "human" })).ok, true);
  const resumed = await startCodexRun({ ...client("resumed"), windowsSandbox: "elevated" }, folder, worktree, {
    ...task, codexThreadId: thread, feedback: "Check the CSV header.", summary: "Created the report.", nextStep: "Verify the report.",
  });
  assert.equal(resumed.threadId, thread);
  assert.equal(await resumed.completion, undefined);
  const { requests: resumedCalls, flags: resumedFlags } = JSON.parse(readFileSync(capture, "utf8"));
  assert.match(resumedCalls.find((call: { method: string }) => call.method === "thread/resume").params.developerInstructions,
    /Before preview\/submit, update documentation/);
  assert.ok(resumedFlags.includes('web_search="live"'));
  assert.ok(resumedFlags.includes("network_proxy"));
  assert.equal(resumedFlags.includes("prefer_mxc"), process.platform === "win32");
  assert.deepEqual(resumedFlags.filter((flag: string) => flag.startsWith("windows.sandbox=")),
    process.platform === "win32" ? ['windows.sandbox="elevated"'] : []);
  assert.ok(resumedFlags.some((flag: string) => flag.startsWith("permissions.ai-taskboard=") && flag.endsWith(",network={enabled=true}}")));
  assert.deepEqual(resumedCalls.map((req: { method: string }) => req.method),
    ["initialize", "command/exec", "config/read", "thread/resume", "mcpServerStatus/list", "turn/start"]);
  assert.equal(resumedCalls[3].params.threadId, thread);
  assert.equal(resumedCalls[3].params.cwd, worktree);
  assert.equal(resumedCalls[3].params.approvalPolicy, "on-request");
  assert.equal(resumedCalls[3].params.approvalsReviewer, "auto_review");
  assert.equal(resumedCalls[3].params.developerInstructions, started.params.developerInstructions.replace("Current board reviewMode: reviewer", "Current board reviewMode: human"));
  assert.match(started.params.developerInstructions, /session_id and use write_stdin with empty chars/);
  assert.match(started.params.developerInstructions, /call check_wait with that marker/);
  assert.match(started.params.developerInstructions, /use a merge if it is allowed\. Rebase only when the project permits it and any required user authorization has been given/);
  assert.doesNotMatch(started.params.developerInstructions, /Rebase the task branch onto the reported target SHA/);
  assert.match(resumedCalls[3].params.developerInstructions,
    /mcp__ai_taskboard__worklog_record[\s\S]*Use only the built-in worklog_record tool and canonical project/);
  assert.deepEqual(readProjectWorklog(folder, { taskId: "T-0001" }), authored);
  assert.match(resumedCalls[5].params.input[0].text, /Check the CSV header\./);
  assert.doesNotMatch(resumedCalls[5].params.input[0].text, /Created the report|Verify the report/);
  assert.match(resumedCalls[5].params.input[0].text, /После возврата проверь другие затронутые сценарии того же критерия/);
  assert.match(resumedCalls[5].params.input[0].text, /mcp__ai_taskboard__worklog_record.*подключён к текущему ходу.*из истории относятся к прошлым ходам/);
  assert.equal(resumedCalls[5].params.additionalContext.ai_taskboard_worklog.kind, "application");
  for (const request of [turn, resumedCalls[5]]) {
    const context = request.params.additionalContext.ai_taskboard_cli;
    assert.equal(context.kind, "application");
    const launch = JSON.parse(context.value.split("\n").at(-1));
    assert.ok(launch.length);
    assert.equal(started.params.developerInstructions.includes(JSON.stringify(launch)), false);
  }

  const skippedLog = await startCodexRun(client("legacy-worklog"), folder, worktree, { ...task, codexThreadId: thread });
  assert.equal(await skippedLog.completion, undefined);
  const blocks = readProjectWorklog(folder, { taskId: "T-0001" });
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks[0], authored[0]);
  const diary = blocks.map(block => block.text).join("\n");
  assert.match(diary, /commandExecution: completed/);
  assert.doesNotMatch(diary, /Проверил рабочую копию|git status|private|команда текущего хода/);

  const checked = await launch("check-wait");
  assert.equal(await checked.completion, undefined);
  const { worklog, ...checkReply } = JSON.parse(readFileSync(capture + ".check", "utf8"));
  assert.deepEqual(checkReply, { ok: true, data: { path: "check-finished.marker", timedOut: false } });
  const spaceReply = JSON.parse(readFileSync(capture + ".space", "utf8"));
  assert.equal(spaceReply.ok, true);
  assert.equal(spaceReply.data.volume, parse(worktree).root);
  assert.match(spaceReply.data.warning, /requesting 9007199254740991 bytes/);
  assert.match(worklog, /mcp__ai_taskboard__worklog_record.*entries/);
  const unavailable = "01234567-1234-5678-1234-000000000001";
  const recovered = await startCodexRun(client("missing"), folder, worktree, {
    ...task, codexThreadId: unavailable, fallbackHistory: "Completed step one", requireIdleSavedChat: "confirmed",
  },
    undefined, undefined, undefined, async id => assert.equal(id, thread));
  assert.equal(recovered.threadId, thread);
  assert.equal(await recovered.completion, undefined);
  const recoveredCalls = JSON.parse(readFileSync(capture, "utf8")).requests;
  assert.deepEqual(recoveredCalls.map((req: { method: string }) => req.method),
    ["initialize", "command/exec", "config/read", "thread/resume", "thread/start", "mcpServerStatus/list", "turn/start"]);
  assert.match(recoveredCalls[6].params.input[0].text, /Прочитай через show T-0001 --compact/);
  assert.match(recoveredCalls[6].params.input[0].text, /Completed step one/);
  assert.match(recoveredCalls[6].params.input[0].text, /установи его перед повтором/);
  assert.equal(recoveredCalls[3].params.threadId, unavailable);
  assert.equal(recoveredCalls[4].params.cwd, worktree);
  assert.ok(!("projectId" in recoveredCalls[4].params));
  const archived = await startCodexRun(client("archived"), folder, worktree, {
    ...task, codexThreadId: thread, codexServiceThreads: [thread],
  }, undefined, undefined, undefined, async (id, created) => {
    assert.equal(id, thread);
    assert.equal(created, false);
  });
  assert.equal(await archived.completion, undefined);
  const archivedCalls = JSON.parse(readFileSync(capture, "utf8")).requests;
  assert.deepEqual(archivedCalls.slice(3, 6).map((request: { method: string; params: { threadId: string } }) =>
    [request.method, request.params.threadId]), [
    ["thread/resume", thread],
    ["thread/unarchive", thread],
    ["thread/resume", thread],
  ]);
  await assert.rejects(
    startCodexRun(client("archived"), folder, worktree, { ...task, codexThreadId: thread }),
    /is archived/,
  );
  assert.equal(JSON.parse(readFileSync(capture, "utf8")).requests.at(-1).method, "thread/resume");
  await assert.rejects(
    startCodexRun(client("missing"), folder, worktree, { ...task, codexThreadId: unavailable },
      undefined, undefined, undefined, async () => assert.fail("Restart must not open a new chat"), undefined, undefined, true),
    { message: "no rollout found for thread id " + unavailable },
  );
  const externalFolder = join(folder, "external");
  mkdirSync(externalFolder);
  const external = await startCodexRun(client("ok"), folder, externalFolder,
    { ...task, git: undefined, workingDirectory: externalFolder });
  assert.equal(await external.completion, undefined);
  const externalRun = JSON.parse(readFileSync(capture, "utf8"));
  const externalProbe = externalRun.requests.find((req: { method: string }) => req.method === "command/exec");
  assert.equal(externalProbe.params.cwd, externalFolder);
  assert.deepEqual(externalProbe.params.command.slice(4), [
    externalFolder, join(folder, ".tasks"), ...(process.platform === "win32" ? [externalRun.temp] : []),
  ]);
  const externalThread = externalRun.requests.find((req: { method: string }) => req.method === "thread/start");
  assert.equal(externalThread.params.cwd, externalFolder);
  assert.equal(externalThread.params.approvalsReviewer, "auto_review");
  assert.match(externalThread.params.developerInstructions, /Pass --project with the board root in every CLI invocation/);
  await assert.rejects(startCodexRun(client("busy"), folder, worktree, { ...task, codexThreadId: thread }),
    (error: Error & { code?: string }) => error.code === "CODEX_THREAD_BUSY" && /active writer/.test(error.message));
  assert.equal(JSON.parse(readFileSync(capture, "utf8")).requests.at(-1).method, "thread/resume");
  const ledger = new BoardCodexUsage(folder);
  const path = capture + ".rollout.jsonl";
  const at = Date.now();
  const resetTime = new Date(at + 12 * 60 * 60 * 1000).toTimeString().slice(0, 5);
  const events = [
    { type: "session_meta", payload: { id: thread } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
  ];
  function writeRollout(...tail: object[]) {
    writeFileSync(path, [...events, ...tail].map(event => JSON.stringify(event)).join("\n") + "\n");
  }
  function rolloutSample(time: number, total: number, cached: number, lastTotal = total, lastCached = cached) {
    const counters = { total_tokens: total, cached_input_tokens: cached };
    return {
      type: "event_msg",
      timestamp: new Date(time).toISOString(),
      payload: {
        type: "token_count",
        info: {
          total_token_usage: counters,
          last_token_usage: { total_tokens: lastTotal, cached_input_tokens: lastCached },
        },
      },
    };
  }
  const first = rolloutSample(at, 120, 50);
  writeRollout(first);
  for (const outcome of ["usage", "usage-failed", "usage-closed"]) {
    const reports: TokenUsageReport[] = [];
    const save = async (report: TokenUsageReport) => {
      reports.push(report);
      if (outcome === "usage-closed") ledger.reconcile(report);
    };
    const writer = outcome === "usage-closed"
      ? Object.assign(save, { observe: (sample: Parameters<BoardCodexUsage["observe"]>[0]) => ledger.observe(sample) })
      : save;
    const measured = await startCodexRun(client(outcome), folder, worktree, task, undefined, writer);
    const failure = await measured.completion;
    assert.equal(activeRunSummary().total, 0);
    assert.equal(Boolean(failure), outcome !== "usage");
    assert.ok(reports.length >= 2);
    const record = reports.at(outcome === "usage-closed" ? -2 : -1)!.records[0];
    assert.equal(record.model, "resolved-model");
    assert.equal(record.totalTokens, 120);
    assert.equal(record.inputTokens, 100);
    assert.equal(record.cachedInputTokens, 50);
    assert.equal(record.incomplete, outcome !== "usage");
    if (outcome === "usage-closed") {
      assert.equal(record.completedAt, undefined);
      assert.equal(record.dailyTokens, undefined);
    } else {
      assert.equal(record.dailyTokens, 70);
      assert.equal(typeof record.completedAt, "number");
    }
  }
  const reopened = new BoardCodexUsage(folder);
  const lateAt = Math.floor(Date.now() / 1000 + 1) * 1000;
  assert.equal(reopened.get(85, lateAt, resetTime).spent, 70);
  assert.equal(reopened.get(85, lateAt, resetTime).reason, undefined);
  async function recoverLate() {
    const [candidate] = reopened.unresolved(lateAt);
    assert.equal(candidate?.threadId, thread);
    assert.equal(candidate.turnId, "turn-1");
    assert.equal(candidate.completedAt, undefined);
    const usage = new CodexTokenUsage(sample => reopened.observe(sample), (...key) => reopened.recover(...key));
    const recovered = await usage.recoverRollout(path, candidate.threadId, { id: candidate.turnId, status: "inProgress" });
    assert.ok(recovered);
    return recovered;
  }
  const second = rolloutSample(lateAt, 145, 60, 25, 10);
  writeRollout(second, second);
  const partial = await recoverLate();
  assert.equal(partial.records[0].completedAt, undefined);
  assert.equal(partial.records[0].dailyRecoveryPending, true);
  assert.equal(reopened.get(85, lateAt, resetTime).spent, 85);
  assert.equal(reopened.get(85, lateAt, resetTime).reason, "exhausted");
  assert.equal(reopened.reconcile(partial).records.length, 0);
  assert.equal(reopened.reconcile(await recoverLate()).records.length, 0);
  writeRollout(second, {
    type: "event_msg",
    timestamp: new Date(lateAt).toISOString(),
    payload: { type: "task_complete", turn_id: "turn-1" },
  });
  const final = await recoverLate();
  assert.equal(final.records[0].completedAt, lateAt);
  assert.equal(final.records[0].dailyTokens, 85);
  assert.equal(reopened.reconcile(final).records.length, 0);
  const saved = new BoardCodexUsage(folder);
  assert.equal(saved.get(85, lateAt, resetTime).spent, 85);
  assert.deepEqual(saved.unresolved(lateAt), []);
  const recoveredReports: TokenUsageReport[] = [];
  const recoveredUsage = await startCodexRun(client("recover-usage"), folder, worktree, { ...task, codexThreadId: thread },
    undefined, async report => { recoveredReports.push(report); }, undefined,
    async () => ({
      clientId: "queued-usage",
      turnId: "turn-1",
      requireCompletion: true,
      recover: true,
      accepted: turnId => { assert.equal(turnId, "turn-1"); },
    }));
  assert.equal(recoveredUsage.recovered, true);
  assert.equal(await recoveredUsage.completion, undefined);
  const recoveredRecord = recoveredReports.at(-1)!.records[0];
  assert.equal(recoveredRecord.completedAt, 1730000000000);
  assert.equal(recoveredRecord.dailyTokens, null);
  for (const queued of [false, true]) {
    const sent: { threadId: string; clientId: string; turnId?: string }[] = [];
    await assert.rejects(startCodexRun(
      client("disconnect-before-ack"), folder, worktree, { ...task, codexThreadId: thread },
      undefined, undefined, undefined,
      queued ? async () => ({
        clientId: "queued-before-ack",
        recover: false,
        accepted: () => assert.fail("The provider closed without ACK"),
      }) : undefined,
      undefined, undefined, false, undefined, false, false,
      request => sent.push(request),
    ), { code: "CODEX_START_UNCONFIRMED" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].threadId, thread);
    assert.equal(sent[0].turnId, undefined);
    const requests = JSON.parse(readFileSync(capture, "utf8")).requests as {
      method: string;
      params?: { clientUserMessageId?: string };
    }[];
    const starts = requests.filter(({ method }) => method === "turn/start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params?.clientUserMessageId, sent[0].clientId);
  }
  const expectNoTurnStart = () => {
    const requests = JSON.parse(readFileSync(capture, "utf8")).requests as { method: string }[];
    assert.ok(requests.some(({ method }) => method === "thread/turns/list"));
    assert.ok(requests.every(({ method }) => method !== "turn/start"));
  };
  const recoverOrphan = (mode: string, turnId?: string) => startCodexRun(
    client(mode), folder, worktree, { ...task, codexThreadId: thread }, undefined, undefined, undefined,
    async () => ({
      clientId: "orphan-request",
      turnId,
      recover: true,
      requireCompletion: true,
      requireTerminal: true,
      accepted: id => { assert.equal(id, "turn-1"); },
    }));
  for (const mode of ["orphan-missing", "orphan-live", "orphan-no-timestamp"]) {
    await assert.rejects(recoverOrphan(mode), { code: "CODEX_START_UNCONFIRMED" });
    expectNoTurnStart();
  }
  const settledOrphan = await recoverOrphan("recover-usage", "turn-1");
  assert.equal(settledOrphan.recovered, true);
  assert.equal(await settledOrphan.completion, undefined);
  expectNoTurnStart();
  for (const outcome of ["usage", "usage-failed", "usage-closed"]) {
    const measured = await startCodexRun(client(outcome), folder, worktree, task, undefined, async () => {
      throw new Error("Usage storage denied");
    });
    assert.deepEqual(await measured.completion, outcome === "usage" ? undefined :
      outcome === "usage-failed" ? { reason: "Provider disconnected" } :
        { reason: "The Codex process closed.", disconnected: true, unconfirmed: true });
  }
  const interrupted = await launch("control");
  assert.equal(activeRunSummary().total, 1);
  await interrupted.interrupt();
  assert.equal(activeRunSummary().total, 0);
  assert.deepEqual(await interrupted.completion, { reason: "Turn interrupted", interrupted: true });
  const controller = new AbortController();
  const waiting = await startCodexRun(client("control"), folder, worktree, task, undefined, undefined, controller.signal);
  controller.abort();
  const closedProject = await waiting.completion;
  assert.match(closedProject?.reason ?? "", /aborted/i);
  assert.equal(closedProject?.unconfirmed, undefined);
  assert.equal(JSON.parse(readFileSync(capture, "utf8")).requests.at(-1).method, "turn/interrupt");
  await assert.rejects(startCodexRun(client("ok"), folder, worktree, task, undefined, undefined, controller.signal), /aborted/i);
  for (const reason of [new Error("The project was closed."), new Error("Provider quota exceeded."), dailyBudgetInterruption]) {
    const stopping = new AbortController();
    const ackOnly = await startCodexRun(
      client("interrupt-ack-only"), folder, worktree, task, undefined, undefined, stopping.signal,
    );
    stopping.abort(reason);
    assert.deepEqual(await ackOnly.completion, { reason: reason.message, unconfirmed: true });
  }
  assert.equal(realpathSync(worktree), worktree);
  git("worktree", "remove", "--force", worktree);
  assert.deepEqual(readProjectWorklog(folder, { taskId: "T-0001", search: "Исполнитель записал результат" }), authored);
});

const rgUnavailable = childProcess.spawnSync("rg", ["--version"], { windowsHide: true }).status !== 0;

test("assigned rg command can recover verification and submit in the same turn",
  { skip: rgUnavailable }, t => checkAssignedCommand(t, false));

test("Codex applies the planned skill command timeout before the first run",
  { skip: rgUnavailable }, t => checkAssignedCommand(t, false, false, true));

test("Codex retries the original skill after manager approval in the same directory",
  { skip: rgUnavailable }, t => checkAssignedCommand(t, true));

test("Codex stops skill descendants on MCP cancellation and disconnect",
  { skip: rgUnavailable, timeout: 180_000 }, t => checkAssignedCommand(t, false, true));

async function checkAssignedCommand(t: TestContext, retry: boolean, cancel = false, long = false) {
  const { folder, capture, client, skillCommand } = await codexLaunchFixture(t);
  const directory = join(folder, "skill task");
  mkdirSync(join(directory, "docs", "discharge-fieldwork"), { recursive: true });
  writeFileSync(join(directory, "docs", "discharge-fieldwork", "gosuslugi-requests.md"),
    "### Староминский\nПо каждому пункту\n");
  const skill = "anthropics--skills--skills--webapp-testing";
  const draft = await callCli<Task>(folder, ["create"], {
    actor: "user", title: "Check assigned command evidence",
    description: "Run the exact command and use its evidence.",
    criteria: ["The task is submitted after verification."],
    workingDirectory: directory,
    expertTeam: {
      ...plannedDraft({}).expertTeam,
      work: {
        lead: "qa-engineer",
        reason: "Check the command.",
        stages: [],
        skills: [skill],
        skillChecks: {
          [skill]: long ? { command: skillCommand, timeoutSeconds: 600, timeoutReason: "225 seconds measured" }
            : { command: skillCommand },
        },
      },
    },
  });
  assert.ok(draft.ok, draft.ok ? undefined : JSON.stringify(draft.error));
  const { id } = draft.data;
  confirmFixtureDraft(folder, id);
  assert.ok((await callCli(folder, ["approve", id])).ok);
  let started = await callCli<{ task: Task }>(folder, ["start", id]);
  assert.ok(started.ok);
  if (retry) {
    const { skillEvidence } = await import("../src/desktop/skill-evidence.ts");
    const first = skillEvidence(folder, "work", randomUUID(), id);
    first.bind(undefined, randomUUID());
    const failed = await first.runCommand({ revision: started.data.task.revision, command: skillCommand },
      async () => ({ timedOut: true, exitCode: 124, stdout: "", stderr: "" }));
    assert.ok(!failed.ok);
    const { block } = failed.error.details as { block: object };
    const blocked = await callCli<Task>(folder, ["block", id], block);
    assert.ok(blocked.ok);
    const ready = await callCli<Task>(folder, ["unblock", id], {
      actor: "manager", reason: "Read-only check", revision: blocked.data.revision, retrySkillCommand: true,
    });
    assert.ok(ready.ok, JSON.stringify(ready));
    started = await callCli<{ task: Task }>(folder, ["start", id], { revision: ready.data.revision });
    assert.ok(started.ok);
  }
  const preview = await callCli<{ token: string }>(folder, ["preview", id]);
  assert.ok(preview.ok);
  writeFileSync(join(directory, "fixture.json"), JSON.stringify({
    revision: started.data.task.revision, token: preview.data.token, retry,
  }));
  const checked = await startCodexRun(client(cancel ? "cancel-command" : "assigned-command"), folder, directory, started.data.task, item => {
    if (item.id.startsWith("observed-")) writeFileSync(capture + "." + item.id, "");
  });
  assert.equal(await checked.completion, undefined,
    existsSync(capture + ".skill-error") ? readFileSync(capture + ".skill-error", "utf8") : undefined);
  const { requests, temp } = JSON.parse(readFileSync(capture, "utf8"));
  const starts = requests.filter(({ method }: { method: string }) => method === "turn/start");
  assert.equal(starts.length, 1);
  const routed = requests.find(({ method, params }: { method: string; params: { command: string[] } }) =>
    method === "command/exec" && params.command.at(-1) === skillCommand);
  if (cancel) {
    const terminated = requests.filter((request: { method: string }) => request.method === "command/exec/terminate");
    assert.equal(terminated.length, 2);
    assert.notEqual(terminated[0].params.processId, terminated[1].params.processId);
  }
  assert.equal(routed.params.timeoutMs, retry || long ? 600_000 : 120_000);
  assert.equal(routed.params.cwd, directory);
  assert.equal(routed.params.permissionProfile, "ai-taskboard");
  if (process.platform === "win32") {
    const probe = requests.find(({ params }: { params: { env?: Record<string, string> } }) =>
      params?.env?.AI_TASKBOARD_CHECKS);
    assert.deepEqual(JSON.parse(probe.params.env.AI_TASKBOARD_CHECKS), [skillCommand]);
    assert.ok(requests.indexOf(probe) < requests.indexOf(starts[0]));
    assert.equal(probe.params.cwd, directory);
    assert.equal(probe.params.permissionProfile, routed.params.permissionProfile);
    assert.equal(existsSync(probe.params.env.TEMP), false);
    const { TEMP, TMP, TMPDIR } = routed.params.env;
    assert.equal(parse(TEMP).dir, temp);
    assert.equal(TMP, TEMP);
    assert.equal(TMPDIR, TEMP);
    assert.equal(existsSync(temp), false);
  }
  const submitted = await callCli<Task>(folder, ["show", id]);
  assert.ok(submitted.ok);
  assert.equal(submitted.data.history.filter(event => event.action === "submit").length, 1);
}

test("Codex loads project editing skills from the work plan", async t => {
  const { folder, worktree, capture, client, task } = await codexLaunchFixture(t);
  const card = editingTask(t, folder, worktree);
  const provider = client("editing");
  const env = { ...provider.env, EDITING_REVISION: String(card.revision) };
  const run = await startCodexRun({ ...provider, env }, folder, worktree, { ...task, ...card, git: task.git }, item => {
    if (item.id.startsWith("observed-")) {
      writeFileSync(capture + "." + item.id, "");
    }
  });
  assert.equal(await run.completion, undefined);
  checkEditingProof(folder, worktree, card.id, run.threadId);
});

test("activity shows the resolved Codex model only during the executor turn", async t => {
  const { folder, worktree, task, client } = await codexLaunchFixture(t);
  enableSharedRuns();
  const slot = registerRuntime(folder, { kind: "slot", role: "executor", task: task.id })!;
  const session = () => activeRunSummary([{ path: folder }]).details[0].operations[0].session;
  try {
    const run = await slot.run(() => startCodexRun(client("control"), folder, worktree, task));
    try {
      assert.equal(task.execution?.model, "test-model");
      assert.deepEqual(session(), { provider: "codex", model: "resolved-model" });
    } finally {
      await run.interrupt();
      await run.completion;
    }
    assert.equal(session(), undefined);
  } finally {
    slot();
  }
});
