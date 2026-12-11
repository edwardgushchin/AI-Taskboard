import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { release, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const base = process.argv[2];
assert.match(base ?? "", /^[0-9a-f]{40}$/i, "Supply the baseline commit SHA.");
const artifacts = resolve(process.argv[3] ?? join(root, ".tasks/qa"));
const electron = require("electron");
const dependencies = dirname(dirname(require.resolve("electron/package.json")));
const dependencyFiles = ["@types/node/package.json", "electron/package.json", "markdown-it/package.json"];
const dependencyDigests = () => Object.fromEntries(dependencyFiles.map(file =>
  [file, createHash("sha256").update(readFileSync(join(dependencies, file))).digest("hex")]));
const dependencyState = dependencyDigests();
const gitOptions = { encoding: "utf8", windowsHide: true };
const git = (cwd, ...args) => execFileSync("git", args, { ...gitOptions, cwd }).trim();
const revision = git(root, "rev-parse", "HEAD");
assert.equal(git(root, "status", "--porcelain"), "", "Run from a clean checkout.");
const execute = promisify(execFile);
mkdirSync(artifacts, { recursive: true });
const report = join(artifacts, "source-session-check.txt");
const protocol = join(artifacts, "source-session-run.txt");
writeFileSync(report, "");
writeFileSync(protocol, "");

function reportLine(line) {
  appendFileSync(report, line + "\n");
  console.log(line);
}

function record(value) {
  appendFileSync(protocol, JSON.stringify(value) + "\n");
}

async function until(label, condition, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const found = condition();
    if (found) return found;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error("Timed out: " + label);
}

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}

const revisionFile = "src/desktop/source-session-qa-revision.ts";
const localFile = "src/desktop/source-session-qa-local.ts";
const marker = text => 'export default ' + JSON.stringify(text) + ';\n';

function instrument(project) {
  const write = (path, content) => writeFileSync(join(project, path), content);
  write(revisionFile, marker("A"));
  write(localFile, marker("committed"));
  write("src/desktop/source-session-qa-log.ts", `
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { threadId } from "node:worker_threads";
import revision from "./source-session-qa-revision.ts";
import local from "./source-session-qa-local.ts";

export function log(role, url, extra = {}) {
  const control = process.env.TASKBOARD_SOURCE_CHECK;
  if (!control) return;
  const phase = readFileSync(join(control, "phase"), "utf8");
  appendFileSync(join(control, "events.jsonl"), JSON.stringify({
    time: Date.now(), role, phase, revision, local, pid: process.pid, threadId, url,
    electron: process.versions.electron, node: process.versions.node, ...extra,
  }) + "\\n");
}
`);
  write("src/desktop/source-session-qa-main.ts", `
import { app } from "electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { callCli } from "./cli.ts";
import { log } from "./source-session-qa-log.ts";
import { compactStageRunHistory } from "./stage-run-compaction.ts";

export function install(url) {
  const control = process.env.TASKBOARD_SOURCE_CHECK;
  if (!control) return;
  app.setPath("appData", join(control, "app-data"));
  app.on("browser-window-created", (_event, window) => {
    const fail = () => {
      log("visible-window", url);
      app.exit(1);
    };
    if (window.isVisible() || window.isFocused()) fail();
    window.on("show", fail);
    window.on("focus", fail);
  });
  log("boot", url);
  app.whenReady().then(() => {
    const request = join(control, "phase");
    let last = "";
    const timer = setInterval(async () => {
      const phase = readFileSync(request, "utf8");
      if (phase === last || phase === "waiting") return;
      last = phase;
      if (phase === "quit") {
        app.quit();
        return;
      }
      const project = process.env.TASKBOARD_SOURCE_PROBE_BOARD;
      const worker = await compactStageRunHistory(project);
      const cli = await callCli(project, ["--version"]);
      log("main", url, { worker, cli, metrics: app.getAppMetrics().map(({ pid, type, memory }) => ({
        pid, type, workingSetKiB: memory.workingSetSize, privateKiB: memory.privateBytes,
      })) });
    }, 50);
    app.once("quit", () => clearInterval(timer));
  });
}
`);
  const start = (path, prefix) => {
    const original = readFileSync(join(project, path), "utf8");
    const startOfCode = original.startsWith("#!") ? original.indexOf("\n") + 1 : 0;
    write(path, original.slice(0, startOfCode) + prefix + original.slice(startOfCode));
  };
  start("src/desktop/main.ts", 'import { install } from "./source-session-qa-main.ts";\ninstall(import.meta.url);\n');
  start("src/desktop/stage-run-compaction-worker.ts", 'import { log as logQa } from "./source-session-qa-log.ts";\nlogQa("worker", import.meta.url);\n');
  start("src/cli/main.ts", 'import { log as logQa } from "../desktop/source-session-qa-log.ts";\nlogQa("cli", import.meta.url);\n');
}

async function cycle(name, source, pinned) {
  const scratch = mkdtempSync(join(tmpdir(), "ai-taskboard-source-check-"));
  const project = join(scratch, "clone");
  const profile = join(scratch, "profile");
  const probeBoard = join(scratch, "probe-board");
  const phaseFile = join(scratch, "phase");
  const releaseMerge = join(project, ".git", "qa-release");
  const events = join(scratch, "events.jsonl");
  const desktopLog = join(scratch, "electron.log");
  const pids = new Set();
  let accepting;
  let exit;
  const sizes = [];
  const starts = [];
  const transcripts = () => existsSync(events) ? readFileSync(events, "utf8").trimEnd().split("\n").filter(Boolean).map(JSON.parse) : [];

  const args = (cwd, values, input) => [join(project, "src/cli/main.ts"), "--project", cwd,
    "--json", ...values, ...(input === undefined ? [] : ["--stdin"])];
  const decode = stdout => {
    const reply = JSON.parse(stdout);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.data;
  };
  const cli = (cwd, values, input) => decode(execFileSync(process.execPath, args(cwd, values, input), {
    encoding: "utf8", windowsHide: true, input: input === undefined ? undefined : JSON.stringify(input),
  }));
  const snapshotOf = log => dirname(dirname(dirname(fileURLToPath(log.url))));
  const snapshots = () => readdirSync(scratch).filter(entry => entry.startsWith("ai-taskboard-source-")).sort();

  async function probe(phase, boot, expected) {
    writeFileSync(phaseFile, phase);
    const main = await until(phase, () => transcripts().find(event => event.role === "main" && event.phase === phase));
    const records = transcripts().filter(event => event.phase === phase && ["main", "worker", "cli"].includes(event.role));
    assert.deepEqual(records.map(event => event.role), ["worker", "cli", "main"]);
    assert.equal(main.pid, boot.pid);
    assert.equal(main.worker, true);
    assert.equal(main.cli.ok, true);
    assert.equal(records[0].pid, main.pid);
    assert.ok(records[0].threadId > 0);
    assert.notEqual(records[1].pid, main.pid);
    await until("CLI child exited", () => !running(records[1].pid));
    for (const event of records) {
      const sourceRoot = snapshotOf(event);
      assert.equal(sourceRoot, snapshotOf(boot));
      assert.deepEqual([event.revision, event.local], event.role === "main" ? expected.main : expected.children);
    }
    record({ name, type: "phase", phase, liveSnapshotDirs: snapshots() });
  }

  async function measureBoot(boot, index, since) {
    pids.add(boot.pid);
    await until("restart endpoint", () => existsSync(join(profile, "desktop-control", "restart.json")));
    const startupMs = Date.now() - since;
    const directory = snapshotOf(boot);
    const live = snapshots();
    assert.deepEqual(live, pinned ? [basename(directory)] : []);
    const bytes = pinned ? readdirSync(join(directory, "src"), { recursive: true, withFileTypes: true })
      .filter(file => file.isFile()).reduce((sum, file) => sum + statSync(join(file.parentPath, file.name)).size, 0) +
      statSync(join(directory, "package.json")).size : 0;
    sizes.push(bytes);
    starts.push(startupMs);
    record({ name, type: "startup", index, bytes, startupMs, live, directory });
  }

  try {
    git(scratch, "clone", "--quiet", "--no-hardlinks", "--shared", "--no-checkout", root, project);
    git(project, "config", "core.longpaths", "true");
    git(project, "switch", "--quiet", "-C", "main", source);
    assert.equal(git(project, "status", "--porcelain"), "");
    git(project, "config", "user.name", "Source Session Check");
    git(project, "config", "user.email", "source-session@example.invalid");
    git(project, "config", "commit.gpgSign", "false");
    git(project, "config", "core.hooksPath", ".git/hooks");
    symlinkSync(dependencies, join(project, "node_modules"), "junction");
    mkdirSync(probeBoard);
    mkdirSync(profile);
    mkdirSync(join(scratch, "app-data"));
    instrument(project);

    cli(project, ["init"]);
    cli(project, ["settings"], { autoMode: false, reviewMode: "human", integrationMode: "merge" });
    git(project, "add", "src", "AGENTS.md");
    git(project, "commit", "-qm", "test: mark revision A");
    const fixtureA = git(project, "rev-parse", "HEAD");

    const { id } = cli(project, ["create"], plannedDraft({ title: "Source session fixture" }));
    confirmFixtureDraft(project, id);
    cli(project, ["approve", id]);
    const { worktree } = cli(project, ["start", id]);
    writeFileSync(join(worktree, revisionFile), marker("B"));
    const { token } = cli(worktree, ["preview", id]);
    const task = cli(worktree, ["submit", id], {
      token, message: "test: mark revision B", summary: "Changed the fixture version", checks: ["Version B"],
    });
    writeFileSync(join(project, localFile), marker("local"));
    git(project, "add", localFile);
    assert.equal(git(project, "status", "--porcelain"), "M  " + localFile);
    const acceptance = cli(project, ["review", id]);
    assert.deepEqual(acceptance.localChanges.paths, [localFile]);
    assert.ok(acceptance.localChanges.token);
    record({ name, type: "fixture", source, fixtureA, fixtureB: task.git.submission.sha, board: project, profile, probeBoard });

    const hook = join(project, ".git", "hooks", "post-merge");
    writeFileSync(hook, "#!/bin/sh\n: > .git/qa-during\ni=0\nwhile test ! -f .git/qa-release; do\n" +
      "  test \"$i\" -lt 600 || exit 1\n  sleep 0.1\n  i=$((i+1))\ndone\n", { mode: 0o755 });
    writeFileSync(phaseFile, "waiting");
    const env = {
      ...process.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch,
      APPDATA: join(scratch, "app-data"), LOCALAPPDATA: join(scratch, "app-data"),
      TASKBOARD_CHECK_WINDOW_MODE: "hidden", TASKBOARD_SOURCE_CHECK: scratch, TASKBOARD_SOURCE_PROBE_BOARD: probeBoard,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const output = openSync(desktopLog, "w");
    const started = Date.now();
    try {
      const child = spawn(electron, [project, "--user-data-dir=" + profile], {
        env, cwd: tmpdir(), windowsHide: true, stdio: ["ignore", output, output],
      });
      if (child.pid) pids.add(child.pid);
      exit = once(child, "exit");
      void exit.catch(() => {});
    } finally {
      closeSync(output);
    }
    const first = await until("first Electron source boot", () => transcripts().find(event => event.role === "boot"), 90_000);
    await measureBoot(first, 1, started);
    const old = ["A", "local"];
    await probe("before", first, { main: old, children: old });

    const acceptanceInput = { revision: task.revision, targetHead: fixtureA };
    accepting = execute(process.execPath, args(project, ["accept", id], acceptanceInput),
      { encoding: "utf8", windowsHide: true, timeout: 240_000 });
    // execFile's promise exposes the process, whose stdin carries the JSON for --stdin.
    accepting.child.stdin.end(JSON.stringify(acceptanceInput));
    let earlyAcceptance;
    void accepting.then(({ stdout }) => { earlyAcceptance = { stdout }; }, error => { earlyAcceptance = { error }; });
    await until("Git post-merge before local restore", () => {
      if (existsSync(join(project, ".git", "qa-during"))) return true;
      if (earlyAcceptance?.error) throw earlyAcceptance.error;
      assert.equal(earlyAcceptance, undefined, "Acceptance exited before post-merge: " + earlyAcceptance?.stdout);
      return false;
    }, 180_000);
    assert.equal(readFileSync(join(project, revisionFile), "utf8").trim(), marker("B").trim());
    assert.equal(readFileSync(join(project, localFile), "utf8").trim(), marker("committed").trim());
    record({ name, type: "disk", phase: "during", revision: "B", local: "committed" });
    await probe("during", first, { main: old, children: pinned ? old : ["B", "committed"] });
    writeFileSync(releaseMerge, "");
    const accepted = decode((await accepting).stdout);
    assert.equal(accepted.status, "done");
    assert.equal(accepted.localChangesWarning, undefined);
    assert.equal(readFileSync(join(project, localFile), "utf8").trim(), marker("local").trim());
    assert.equal(git(project, "status", "--porcelain"), "M  " + localFile);
    assert.equal(git(project, "rev-parse", "HEAD^2"), task.git.submission.sha);
    record({ name, type: "disk", phase: "after", accepted: accepted.git.accepted, revision: "B", local: "local" });
    const next = ["B", "local"];
    await probe("after", first, { main: old, children: pinned ? old : next });

    writeFileSync(phaseFile, "waiting");
    const restartAt = Date.now();
    const restart = decode((await execute(process.execPath, args(project, ["restart", "--profile", profile]), {
      encoding: "utf8", windowsHide: true, timeout: 75_000,
    })).stdout);
    const second = await until("new Electron process", () => transcripts().find(event => event.role === "boot" && event.pid !== first.pid));
    assert.equal(restart.pid, second.pid);
    assert.deepEqual(await exit, [0, null]);
    assert.equal(running(first.pid), false);
    if (pinned) {
      assert.notEqual(snapshotOf(second), snapshotOf(first));
      await until("first snapshot released", () => !existsSync(snapshotOf(first)));
    }
    assert.deepEqual(dependencyDigests(), dependencyState);
    record({ name, type: "released", pid: first.pid, reason: "restart", live: snapshots(), dependencyState });
    await measureBoot(second, 2, restartAt);
    await probe("restarted", second, { main: next, children: next });
    writeFileSync(phaseFile, "quit");
    await until("second Electron process exited", () => !running(second.pid));
    await until("second snapshot released", () => snapshots().length === 0);
    const temporary = readdirSync(probeBoard, { recursive: true }).filter(path => path.endsWith(".tmp"));
    assert.deepEqual(temporary, []);
    assert.ok(transcripts().every(event => event.role !== "visible-window"));
    assert.deepEqual(dependencyDigests(), dependencyState);
    record({ name, type: "released", pid: second.pid, reason: "quit", live: snapshots(), temporary, dependencyState });
    reportLine(name + ": startup and restart (ms) " + starts.join(", ") +
      "; snapshot logical bytes " + sizes.join(", ") + "; leftover snapshots and probe .tmp files 0.");
  } catch (error) {
    record({ name, type: "fixture-error", message: String(error.stack ?? error), stderr: error.stderr, stdout: error.stdout });
    throw error;
  } finally {
    if (existsSync(join(project, ".git"))) writeFileSync(releaseMerge, "");
    await accepting?.catch(error => record({ name, type: "accept-error", message: error.message, stdout: error.stdout }));
    if (existsSync(phaseFile)) writeFileSync(phaseFile, "quit");
    for (const event of transcripts()) {
      record({ name, ...event });
      if (event.role === "boot") pids.add(event.pid);
    }
    for (const pid of pids) {
      if (!running(pid)) continue;
      if (await until("briefly wait for graceful quit", () => !running(pid), 3_000).catch(() => false)) continue;
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
      else process.kill(pid, "SIGKILL");
      await until("failed fixture stopped", () => !running(pid));
    }
    if (existsSync(desktopLog)) record({ name, type: "electron-output", output: readFileSync(desktopLog, "utf8") });
    const dependencyLink = join(project, "node_modules");
    if (existsSync(dependencyLink)) unlinkSync(dependencyLink);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    assert.equal(existsSync(scratch), false);
    record({ name, type: "fixture-cleaned" });
  }
}

try {
  reportLine("Clean source checkout " + revision + "; comparison " + base + ".");
  reportLine(`${process.platform} ${process.arch} ${release()}; launcher Node ${process.versions.node}. Runtime versions in protocol.`);
  await cycle("current-1", revision, true);
  await cycle("baseline", base, false);
  await cycle("current-2", revision, true);
  assert.equal(git(root, "status", "--porcelain"), "");
  reportLine("PASS: the baseline reproduces mixed versions during acceptance. Two current cycles keep all three processes on the startup version, preserve indexed local edits, restart on the accepted version and release both snapshots. No queue was enabled.");
} catch (error) {
  reportLine(String(error.stack ?? error));
  process.exitCode = 1;
}
