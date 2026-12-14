import { spawn } from "node:child_process";
import { once } from "node:events";
import { recoverExecutorTemps, recoverExecutorTempsOnStartup } from "../src/desktop/executor-temp.ts";
import assert from "node:assert/strict";
import { existsSync, renameSync, statSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { maintenanceProvider } from "./maintenance-provider.ts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ApplicationUsage } from "../src/desktop/application-usage.ts";
import { initializeBoard, locateBoard } from "../src/cli/storage.ts";
import { activeRunSummary, enableSharedRuns, trackActiveRun } from "../src/desktop/active-runs.ts";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";

test("maintenance owns the temporary files of its provider and child commands", {
  skip: process.platform !== "win32", timeout: 90_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-maintenance-test-"));
  const host = join(root, "temp");
  mkdirSync(host);
  writeFileSync(join(host, "sentinel"), "original");
  const previous = {
    GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES,
    TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR,
  };
  for (const key of ["TMP", "TEMP", "TMPDIR"]) process.env[key] = host;
  process.env.GIT_CEILING_DIRECTORIES = root;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const { replyToBoard, chatModels, readBoardHistory } = await maintenanceProvider(root);
  enableSharedRuns();

  function project(name: string) {
    const path = join(root, name);
    mkdirSync(path);
    initializeBoard(locateBoard(path, true, false, true), () => {});
    return path;
  }
  const times: Record<string, number> = {};
  async function turn(mode: string, name = mode, maintenance = true) {
    const cwd = project(name);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, t.signal]);
    const activity = () => activeRunSummary([{ path: cwd }]);
    let during: ReturnType<typeof activity> | undefined;
    let concurrent: ReturnType<typeof activity> | undefined;
    const started = performance.now();
    const result = replyToBoard(root, cwd, mode, [], async () => assert.fail("Unexpected tool"), [], "", signal, {
      maintenance, role: "reviewer", title: "Maintenance", mcpTools: [], save() {}, onActivity() {}, onWaiting() {},
      onControl() {
        times[name] = Math.round(performance.now() - started);
        during = activity();
        if (maintenance) {
          const finishReview = trackActiveRun(cwd, "reviewer");
          try {
            concurrent = activity();
          } finally {
            finishReview();
          }
        }
        if (mode === "cancel") controller.abort(new Error("fixture cancelled"));
      },
    });
    if (mode === "ok") {
      const answer = await result;
      assert.ok("text" in answer);
      assert.equal(answer.text, "done");
    } else {
      await assert.rejects(result, mode === "cancel" ? /fixture cancelled/ : /fixture failure/);
    }
    assert.equal(activity().total, 0);
    if (mode !== "error") {
      assert.equal(during?.total, 1);
      assert.deepEqual(during.boards[0].roles, maintenance
        ? { manager: 1, reviewer: 0, executor: 0 }
        : { manager: 0, reviewer: 1, executor: 0 });
      if (maintenance) {
        assert.equal(concurrent?.total, 2);
        assert.deepEqual(concurrent.boards[0].roles, { manager: 1, reviewer: 1, executor: 0 });
      }
    }
    const record = JSON.parse(readFileSync(join(cwd, "provider.json"), "utf8"));
    assert.equal(readFileSync(join(cwd, "child-temp"), "utf8"), record.temp);
    assert.equal(maintenance ? dirname(record.temp) : record.temp, host);
    assert.throws(() => process.kill(record.pid, 0), { code: "ESRCH" });
    return record.temp as string;
  }
  const results = await Promise.allSettled([turn("ok"), turn("cancel"), turn("error")]);
  const temps = results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  assert.equal(new Set(temps).size, 3);
  for (const name of ["ok", "cancel", "error"]) {
    assert.deepEqual(runtimeEntries(join(root, name)).filter(entry => entry.kind !== "defaults"), [], name);
  }
  const reads = [];
  for (let i = 0; i < 3; i++) {
    for (const isolated of i === 1 ? [true, false] : [false, true]) {
      const name = (isolated ? "isolated" : "inherited") + i;
      await turn("ok", name, isolated);
      const probe = join(host, "probe.bin");
      if (isolated) {
        assert.deepEqual(readdirSync(host), ["sentinel"]);
      } else {
        assert.equal(statSync(probe).size, 4096);
        rmSync(probe);
      }
      const cwd = project("read-" + name);
      const usage = new ApplicationUsage(cwd);
      const start = performance.now();
      usage.summary([]);
      const stats = performance.now();
      const record = join(cwd, "provider.json");
      assert.ok(!existsSync(record));
      assert.equal((await chatModels(root, cwd)).length, 1);
      const models = performance.now();
      assert.equal(JSON.parse(readFileSync(record, "utf8")).temp, host);
      rmSync(record);
      await readBoardHistory(root, cwd, "fixture");
      const history = performance.now();
      assert.equal(JSON.parse(readFileSync(record, "utf8")).temp, host);
      reads.push({ name, ms: [stats - start, models - stats, history - models].map(n => +n.toFixed(2)) });
    }
  }

  const cwd = project("crash");
  const helper = new URL("./maintenance-provider.ts", import.meta.url).href;
  const script = `
    import { maintenanceProvider } from ${JSON.stringify(helper)};
    const { replyToBoard } = await maintenanceProvider(process.cwd());
    await replyToBoard(process.cwd(), process.cwd(), "cancel", [], async () => {}, [], "",
      new AbortController().signal, {
        maintenance: true, role: "reviewer", title: "Maintenance", mcpTools: [],
        save() {}, onActivity() {}, onWaiting() {}, onControl() { process.send("ready"); }
      });
  `;
  const owner = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd, windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const ended = once(owner, "exit");
  let path: string;
  try {
    await Promise.race([
      once(owner, "message", { signal: t.signal }),
      ended.then(() => assert.fail("Owner exited before turn start")),
    ]);
    path = readFileSync(join(cwd, "child-temp"), "utf8");
    assert.equal(dirname(path), host);
    assert.deepEqual((await recoverExecutorTemps([host])).removed, []);
    assert.equal(statSync(join(path, "probe.bin")).size, 4096);
  } finally {
    owner.kill();
    await ended;
  }
  const { pid } = JSON.parse(readFileSync(join(cwd, "provider.json"), "utf8"));
  await t.waitFor(() => {
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.ok(readFileSync(path + ".owner")[512]);
  }, { timeout: 15000 });
  const original = join(host, "saved");
  renameSync(path, original);
  mkdirSync(path);
  writeFileSync(join(path, "foreign"), "keep");
  const unknown = join(host, "ai-taskboard-executor-temp-abcdef");
  mkdirSync(unknown);
  const report = join(root, "inventory.json");
  await recoverExecutorTempsOnStartup(report, [host]);
  assert.equal(readFileSync(join(path, "foreign"), "utf8"), "keep");
  assert.ok(existsSync(unknown));
  rmSync(path, { recursive: true });
  renameSync(original, path);
  await recoverExecutorTempsOnStartup(report, [host]);
  assert.deepEqual(JSON.parse(readFileSync(report, "utf8")).removed, [path]);
  assert.equal(readFileSync(join(cwd, "child-temp"), "utf8"), path);
  rmSync(unknown, { recursive: true });
  assert.deepEqual(readdirSync(host), ["sentinel"]);
  assert.equal(readFileSync(join(host, "sentinel"), "utf8"), "original");
  t.diagnostic(JSON.stringify({ turnStartedMs: times, reads, remainingOperationBytes: 0 }));
});
