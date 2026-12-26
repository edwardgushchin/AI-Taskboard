import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch } = await electronCheck(import.meta.url, "cli-snapshot", 1_500_000);
const { app, BrowserWindow } = await import("electron");
const boards = ["first", "second"].map(name => join(scratch, name));
const source = join(scratch, "source");
const dependency = "src/cli/legacy-draft-discussion.ts";
const turns = [];
const sessions = new Map();

function git(...args) {
  return execFileSync("git", args, { cwd: source, encoding: "utf8", windowsHide: true }).trim();
}

async function until(probe, label, timeout = 600_000) {
  const end = Date.now() + timeout;
  while (!await probe()) {
    if (Date.now() > end) {
      throw new Error("Timeout: " + label + " " + JSON.stringify(turns));
    }
    await delay(250);
  }
}

function instrumentBroker() {
  const path = join(source, "src/desktop/board-watch-broker.ts");
  const broker = readFileSync(path, "utf8");
  assert.match(broker, /new Worker\(/);
  writeFileSync(path, `
import { appendFileSync } from "node:fs";
const workers = new Set();
process.on("message", data => {
  if (data.action === "fixture-disconnect") {
    for (const worker of workers) void worker.terminate();
  }
});
class ObservedWorker extends Worker {
  constructor(url, options) {
    super(url, options);
    workers.add(this);
    const record = event => appendFileSync(options.workerData.boardWatchProject + ".events", event + "\\n");
    record("launch");
    const ready = message => {
      if (message.snapshot && JSON.parse(message.snapshot).ok) {
        record("ready");
        this.off("message", ready);
      }
    };
    this.on("message", ready);
    this.once("exit", () => {
      workers.delete(this);
      record("exit");
    });
  }
}
` + broker.replace("new Worker(", "new ObservedWorker("));
}

function events(board) {
  return readFileSync(board + ".events", "utf8").trim().split("\n");
}

async function checkNotice(window, board) {
  const evaluate = code => window.webContents.executeJavaScript(code);
  await evaluate("window.taskboard.selectTab(" + JSON.stringify(board) + ")");
  await until(async () => {
    const notice = await evaluate(`(async () => {
      const frame = await window.taskboard.bootstrap();
      const element = document.querySelector("#notice-message");
      return { project: frame.project, code: frame.error?.code,
        text: element?.getClientRects().length ? element.innerText : "" };
    })()`);
    if (notice.project !== board || notice.code !== "CLI_UNAVAILABLE" ||
        !notice.text.includes("legacy-draft-discussion.ts")) {
      return false;
    }
    console.log(board, notice.code, notice.text);
    return true;
  }, "visible CLI error for " + board, 45_000);
}

async function checkParallelProfiles(source, boards, dependency, original) {
  const scratch = dirname(source);
  const rootDependencies = dirname(dirname(createRequire(import.meta.url).resolve("markdown-it/package.json")));
  const sourceDependencies = join(source, "node_modules");
  const sourceSkill = join(source, "src/experts/builtin/cross-desktop-developer/skills/workflow/SKILL.md");
  const originalSkill = fileURLToPath(new URL("../src/experts/builtin/cross-desktop-developer/skills/workflow/SKILL.md", import.meta.url));
  const savedSkill = readFileSync(originalSkill);
  writeFileSync(join(source, dependency), original);
  writeFileSync(join(source, "src/desktop/main.ts"), `
import { app, BrowserWindow } from "electron";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshotEndpoint } from "./cli-snapshot.ts";
app.disableHardwareAcceleration();
const control = process.env.TASKBOARD_PROFILE_CONTROL;
const id = process.env.TASKBOARD_PROFILE_ID;
const timer = setInterval(() => {
  if (existsSync(join(control, "stop-" + id))) {
    app.quit();
  }
}, 50);
app.once("quit", () => clearInterval(timer));
void app.whenReady().then(() => writeFileSync(join(control, "ready-" + id + ".json"), JSON.stringify({
  url: import.meta.url, snapshotEndpoint, windows: BrowserWindow.getAllWindows().length,
})));
`);
  symlinkSync(rootDependencies, sourceDependencies, "junction");
  const { executorPreload } = await import("../src/desktop/cli-preflight.ts");
  const profiles = ["first", "second"].map(id => {
    const env = {
      ...process.env,
      TASKBOARD_PROFILE_CONTROL: scratch, TASKBOARD_PROFILE_ID: id,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(process.execPath, [source, "--user-data-dir=" + join(scratch, "parallel-profile-" + id)], {
      cwd: scratch,
      env,
      windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    function collect(chunk) {
      output += chunk;
    }
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const exited = once(child, "exit");
    void exited.catch(() => {});
    return {
      id, child, exited,
      output: () => output,
      ready: join(scratch, "ready-" + id + ".json"),
      stop: join(scratch, "stop-" + id),
    };
  });
  async function stop(profile) {
    if (profile.child.exitCode !== null || profile.child.signalCode !== null) {
      return;
    }
    writeFileSync(profile.stop, "");
    const controller = new AbortController();
    try {
      await Promise.race([profile.exited, delay(30_000, undefined, { signal: controller.signal }).then(() => {
        throw new Error("Profile exit timeout " + profile.id + ": " + profile.output());
      })]);
    } catch (error) {
      if (process.platform === "win32") {
        execFileSync("taskkill", ["/PID", String(profile.child.pid), "/T", "/F"], { windowsHide: true });
      } else {
        profile.child.kill("SIGKILL");
      }
      await profile.exited;
      throw error;
    } finally {
      controller.abort();
    }
    const [code] = await profile.exited;
    assert.equal(code, 0, profile.output());
  }
  async function cli(profile, values, input) {
    const args = ["--disable-warning=ExperimentalWarning", "--import", executorPreload(profile.endpoint),
      profile.entry, "--project", boards[0], "--json", ...values, ...(input === undefined ? [] : ["--stdin"])];
    const pending = promisify(execFile)(process.env.TASKBOARD_CHECK_NODE, args, { windowsHide: true, timeout: 60_000 });
    pending.child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
    const result = JSON.parse((await pending).stdout);
    assert.ok(result.ok, JSON.stringify(result));
    return result.data;
  }
  try {
    for (const profile of profiles) {
      await until(() => {
        if (profile.child.exitCode !== null) {
          throw new Error(profile.output());
        }
        return existsSync(profile.ready);
      }, "parallel profile " + profile.id, 90_000);
      const ready = JSON.parse(readFileSync(profile.ready, "utf8"));
      assert.equal(ready.windows, 0);
      profile.root = dirname(dirname(dirname(fileURLToPath(ready.url))));
      profile.endpoint = ready.snapshotEndpoint;
      profile.entry = join(profile.root, "src/cli/main.ts");
      profile.dependencyLink = join(profile.root, "node_modules");
      profile.skill = join(profile.root, "src/experts/builtin/cross-desktop-developer/skills/workflow/SKILL.md");
      assert.deepEqual(readFileSync(profile.skill), savedSkill);
      assert.equal(lstatSync(profile.dependencyLink).isSymbolicLink(), true);
      profile.dependencyTarget = readlinkSync(profile.dependencyLink);
    }
    const [first, second] = profiles;
    assert.notEqual(first.root, second.root);
    writeFileSync(sourceSkill, "wrong version");
    unlinkSync(first.dependencyLink);
    rmSync(dirname(dirname(first.skill)), { recursive: true });
    const foreign = join(scratch, "foreign-skills");
    mkdirSync(foreign);
    symlinkSync(foreign, dirname(dirname(first.skill)), "junction");
    try {
      await assert.rejects(cli(first, ["show", "T-0001", "--compact"]), error => {
        const reply = JSON.parse(error.stdout);
        assert.equal(reply.error.code, "CLI_UNAVAILABLE");
        assert.match(reply.error.message, /Invalid CLI source directory/);
        return true;
      });
      assert.deepEqual(readdirSync(foreign), []);
    } finally {
      unlinkSync(dirname(dirname(first.skill)));
    }
    assert.equal(lstatSync(second.dependencyLink).isSymbolicLink(), true);
    assert.deepEqual(readFileSync(second.skill), savedSkill);
    assert.deepEqual(readFileSync(originalSkill), savedSkill);
    assert.equal((await cli(first, ["show", "T-0001", "--compact"])).id, "T-0001");
    const skill = await cli(first, ["expert-skill"], { expertId: "cross-desktop-developer", skillId: "workflow" });
    assert.equal(skill.content.includes("реализуй desktop сценарий"), true);
    assert.deepEqual(readFileSync(first.skill), savedSkill);
    assert.equal(lstatSync(first.dependencyLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(first.dependencyLink), first.dependencyTarget);
    assert.equal(lstatSync(second.dependencyLink).isSymbolicLink(), true);
    assert.deepEqual(readFileSync(second.skill), savedSkill);
    await stop(first);
    assert.equal(existsSync(first.root), false);
    assert.equal(existsSync(second.root), true);
    unlinkSync(second.skill);
    unlinkSync(second.dependencyLink);
    assert.equal((await cli(second, ["show", "T-0001", "--compact"])).id, "T-0001");
    assert.equal(readlinkSync(second.dependencyLink), second.dependencyTarget);
    assert.deepEqual(readFileSync(second.skill), savedSkill);
    const remainingSkill = await cli(second, ["expert-skill"], {
      expertId: "cross-desktop-developer",
      skillId: "workflow",
    });
    assert.equal(remainingSkill.directory, dirname(second.skill));
    assert.ok(remainingSkill.content.endsWith(savedSkill.toString("utf8")));
    console.log("remaining profile restored show T-0001 and loaded workflow from its own snapshot");
    await stop(second);
    assert.equal(existsSync(second.root), false);
    assert.equal(existsSync(join(rootDependencies, "markdown-it/package.json")), true);
    assert.deepEqual(readFileSync(originalSkill), savedSkill);
    console.log("parallel profiles stayed isolated; both snapshots were removed on quit");
  } finally {
    await Promise.allSettled(profiles.map(stop));
    if (existsSync(sourceDependencies)) {
      unlinkSync(sourceDependencies);
    }
  }
}

async function run() {
  process.env.TMP = process.env.TEMP = process.env.TMPDIR = scratch;
  mkdirSync(join(scratch, "profile"));
  app.setPath("userData", join(scratch, "profile"));
  app.requestSingleInstanceLock = () => true;
  app.disableHardwareAcceleration();
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  const root = fileURLToPath(new URL("../", import.meta.url));
  cpSync(join(root, "src"), join(source, "src"), { recursive: true });
  cpSync(join(root, "package.json"), join(source, "package.json"));
  const main = join(source, "src/desktop/main.ts");
  instrumentBroker();
  const archive = join(source, "src/desktop/codex-task-archive.ts");
  const archiveCode = readFileSync(archive, "utf8");
  assert.ok(archiveCode.includes("archive = archiveCodexThread"));
  writeFileSync(archive, archiveCode.replace("archive = archiveCodexThread", "archive = async () => true"));
  // Exercise the real queue and CLI with isolated provider sessions.
  const modified = readFileSync(main, "utf8")
    .replace("codexStatus, configuredCodex,", "codexStatus,")
    .replace("preflightTimeoutCode, startCodexRun,", "preflightTimeoutCode,")
    .replace("replyToTask, reviewWithCodex,", "replyToTask,")
    .replace("createWindow([process.argv[option + 1]])", "createWindow(globalThis.fixture.boards)");
  writeFileSync(main, modified + `
const configuredCodex = async () => ({});
const { startCodexRun, reviewWithCodex } = globalThis.fixture;
Object.assign(globalThis.fixture, { callCli, subscriptions, boardWatchProcess, url: import.meta.url });
`);
  git("init", "--quiet");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", dependency);
  git("commit", "-qm", "running");
  const running = git("rev-parse", "HEAD");
  for (const board of boards) {
    mkdirSync(board);
    writeFileSync(board + ".events", "");
    execFileSync(process.env.TASKBOARD_CHECK_NODE, [
      join(root, "src/cli/main.ts"), "--project", board, "--json", "init", "--stdin",
    ], { windowsHide: true, input: JSON.stringify({ git: false }) });
  }
  async function cli(board, args, input) {
    const reply = await globalThis.fixture.callCli(board, args, input);
    assert.ok(reply.ok, JSON.stringify(reply));
    return reply.data;
  }
  globalThis.fixture = {
    boards,
    async startCodexRun(_client, board, _cwd, task, _activity, _usage, _signal, beforeTurn) {
      console.log("executor", board, task.id);
      const threadId = randomUUID();
      const pending = await beforeTurn(threadId, false);
      pending?.accepted?.(randomUUID());
      turns.push([board, task.id, "executor"]);
      sessions.set(board + task.id, threadId);
      const completion = (async () => {
        const { token } = await cli(board, ["preview", task.id, "--compact"]);
        await cli(board, ["submit", task.id, "--compact"], {
          token, noChanges: true, summary: "Fixture completed.", checks: ["Checked the fixture."],
        });
      })();
      return { threadId, completion, interrupt: async () => {} };
    },
    async reviewWithCodex(_profile, board, _settings, _context, _tools, _call, _signal, _usage, id) {
      console.log("review", board, id);
      turns.push([board, id, "review"]);
      return { summary: "Verified.", findings: [], needsHuman: false, evidence: ["Fixture completed."] };
    },
  };
  app.getAppPath = () => source;
  process.argv.push("--project", boards[0]);
  await import("../src/desktop/bootstrap.ts");
  const { subscriptions, url, callCli, boardWatchProcess } = globalThis.fixture;
  await until(() => boards.every(board => subscriptions.has(board)), "open boards");
  await until(() => boards.every(board => events(board).includes("ready")), "first snapshots", 90_000);
  const file = fileURLToPath(new URL("../../" + dependency, url));
  const { taskboardCliLaunch } = await import(new URL("./codex.ts", url));
  const { bundled, entry } = await import(new URL("./cli.ts", url));
  const [command, ...prefix] = taskboardCliLaunch(bundled, entry);
  assert.ok(command && prefix.includes(entry));
  assert.ok(prefix.includes("--import") && prefix.indexOf("--import") < prefix.indexOf(entry));
  const preflight = fileURLToPath(new URL("./cli-preflight.ts", url));
  const skillFile = fileURLToPath(new URL("../../src/experts/builtin/cross-desktop-developer/skills/workflow/SKILL.md", url));
  const savedSkill = readFileSync(skillFile);
  const dependencyLink = fileURLToPath(new URL("../../node_modules", url));
  const dependencyTarget = readlinkSync(dependencyLink);
  const savedPreflight = readFileSync(preflight);
  assert.ok(savedPreflight.length > 0);
  function damagePreflight(damage) {
    if (damage === "deleted") {
      unlinkSync(preflight);
    } else {
      writeFileSync(preflight, "");
    }
  }
  async function executorShow(board, id, expectedExit = 0) {
    const args = [...prefix, "--project", board, "--json", "show", id, "--compact"];
    try {
      const result = await promisify(execFile)(command, args, { cwd: board, windowsHide: true, timeout: 60_000 });
      assert.equal(expectedExit, 0);
      return JSON.parse(result.stdout);
    } catch (error) {
      if (!error.stdout) {
        throw error;
      }
      assert.equal(error.code, expectedExit);
      return JSON.parse(error.stdout);
    }
  }
  let launched = 0;
  let closed = 0;
  subscribe("child_process", ({ process: child }) => {
    child.once("spawn", () => {
      if (child.spawnargs.includes(entry)) {
        launched++;
        child.once("close", () => {
          closed++;
        });
      }
    });
  });
  const original = readFileSync(file);
  const damageCases = ["deleted", "empty"];
  async function removeBeforeLaunch() {
    // Inject damage before the next launch, outside an in-flight import.
    await until(() => launched === closed, "previous CLI children to close");
    unlinkSync(file);
  }
  const files = () => readdirSync(join(file, "..")).sort();
  const baseline = files();
  const expected = [];
  for (const board of boards) {
    await cli(board, ["settings"], { autoMode: true, reviewMode: "reviewer" });
  }
  for (const cycle of [1, 2]) {
    const cards = await Promise.all(boards.map(async board => {
      const task = await cli(board, ["create"], plannedDraft({ title: "Cycle " + cycle }));
      confirmFixtureDraft(board, task.id);
      return task.id;
    }));
    if (cycle === 2) {
      writeFileSync(join(source, dependency), "throw Error('wrong version');");
      git("commit", "-qam", "different HEAD");
      assert.notEqual(git("rev-parse", "HEAD"), running);
    }
    for (const [index, board] of boards.entries()) {
      await removeBeforeLaunch();
      const damage = damageCases[cycle - 1];
      damagePreflight(damage);
      const reply = await executorShow(board, cards[index]);
      assert.ok(reply.ok, JSON.stringify(reply));
      assert.equal(reply.data.id, cards[index]);
      assert.deepEqual(readFileSync(file), original);
      assert.deepEqual(readFileSync(preflight), savedPreflight);
      console.log("executor restored both files", board, damage);
    }
    unlinkSync(skillFile);
    unlinkSync(dependencyLink);
    const recovered = await executorShow(boards[0], cards[0]);
    assert.ok(recovered.ok, JSON.stringify(recovered));
    assert.deepEqual(readFileSync(skillFile), savedSkill);
    assert.equal(lstatSync(dependencyLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(dependencyLink), dependencyTarget);
    if (cycle === 1) {
      const foreign = join(scratch, "foreign-dependencies");
      mkdirSync(foreign);
      unlinkSync(dependencyLink);
      symlinkSync(foreign, dependencyLink, "junction");
      const relinked = await executorShow(boards[0], cards[0]);
      assert.ok(relinked.ok, JSON.stringify(relinked));
      assert.equal(readlinkSync(dependencyLink), dependencyTarget);
      console.log("executor replaced a foreign dependency junction");
    }
    const skillProcess = promisify(execFile)(command, [...prefix, "--project", boards[0], "--json", "expert-skill", "--stdin"], {
      windowsHide: true, timeout: 60_000,
    });
    skillProcess.child.stdin.end(JSON.stringify({ expertId: "cross-desktop-developer", skillId: "workflow" }));
    const skill = await skillProcess;
    const skillReply = JSON.parse(skill.stdout);
    assert.ok(skillReply.ok, JSON.stringify(skillReply));
    assert.equal(skillReply.data.content.includes("реализуй desktop сценарий"), true);
    console.log("executor restored the expert skill and dependency junction");
    await removeBeforeLaunch();
    boardWatchProcess.child.send({ action: "fixture-disconnect" });
    await until(() => boards.every(board => events(board).length >= 2 + cycle * 3), "reconnect", 90_000);
    for (const board of boards) {
      assert.deepEqual(events(board).slice(-3), ["exit", "launch", "ready"]);
    }
    assert.deepEqual(readFileSync(file), original);
    const previousLaunches = launched;
    await removeBeforeLaunch();
    await Promise.all(boards.map(async (board, i) => {
      const id = cards[i];
      await cli(board, ["approve", id]);
      let previous;
      await until(() => {
        const card = subscriptions.get(board).board.tasks.find(t => t.id === id);
        if (card && previous !== card.status) {
          console.log(board, card.status, card.blocked);
          previous = card.status;
        }
        assert.notEqual(card?.status, "blocked");
        return card?.status === "done";
      }, board);
      const card = await cli(board, ["show", id, "--compact"]);
      assert.equal(card.status, "done");
      assert.ok(sessions.has(board + id));
      assert.equal(card.codexThreadId, sessions.get(board + id));
      expected.push([board, id, "executor"], [board, id, "review"]);
    }));
    assert.deepEqual(readFileSync(file), original);
    assert.deepEqual(files(), baseline);
    for (const board of boards) {
      const onBoard = turn => turn[0] === board;
      assert.deepEqual(turns.filter(onBoard), expected.filter(onBoard));
    }
    assert.ok(launched > previousLaunches);
    await until(() => launched === closed, "CLI children to close");
    console.log({ cycle, running, head: git("rev-parse", "HEAD"), turns: turns.length, launched, closed });
  }
  unlinkSync(file);
  mkdirSync(file);
  boardWatchProcess.child.send({ action: "fixture-disconnect" });
  const window = BrowserWindow.getAllWindows()[0];
  await until(() => boards.every(board => events(board).at(-1) === "exit"), "worker exit", 45_000);
  for (const board of boards) {
    await checkNotice(window, board);
    const reply = await executorShow(board, "T-0001", 1);
    assert.equal(reply.error.code, "CLI_UNAVAILABLE");
    assert.match(reply.error.message, /legacy-draft-discussion\.ts/);
    console.log("executor refused", board, reply.error.message);
  }
  for (const damage of damageCases) {
    damagePreflight(damage);
    for (const board of boards) {
      const reply = await executorShow(board, "T-0001", 1);
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, "CLI_UNAVAILABLE");
      assert.match(reply.error.message, /legacy-draft-discussion\.ts/);
      console.log("executor refused", board, damage, reply.error.message);
    }
  }
  await until(() => launched === closed, "CLI processes after refusal", 60_000);
  const beforeRefusal = launched;
  for (const board of boards) {
    const reply = await callCli(board, ["show", "T-0001"]);
    assert.equal(reply.error.code, "CLI_UNAVAILABLE");
    assert.match(reply.error.message, /legacy-draft-discussion\.ts/);
    console.log(reply.error.message);
  }
  for (const board of boards) {
    assert.deepEqual(events(board), Array(3).fill(["launch", "ready", "exit"]).flat());
    console.log(board, events(board));
  }
  assert.equal(launched, beforeRefusal);
  assert.equal(turns.length, 8);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  assert.equal(BrowserWindow.getAllWindows()[0].isVisible(), false);
  await checkParallelProfiles(source, boards, dependency, original);
}

run().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
