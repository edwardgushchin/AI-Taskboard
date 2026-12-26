import { plannedDraft } from "../tests/fixtures/planned-draft.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { electronCheck } from "./electron-check.mjs";

const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const baseline = "20db2f9a7745e068e4729c7197bca3ff307a9fc3";
const pilot = process.argv.includes("--pilot");
const closeOnly = process.argv.includes("--close-before-response");
const sampleOption = process.argv.indexOf("--sample");
const phases = [];
const watchCreate = process.argv.includes("--watch-create");
if (watchCreate) {
  phases.push(["current", "2", "0"]);
} else if (closeOnly) {
  phases.push(["current", "3", "0"]);
} else if (pilot) {
  phases.push(["current", "1", "0"]);
} else {
  for (let repeat = 0; repeat < 3; repeat++) {
    for (const count of [1, 3]) {
      const versions = repeat % 2 ? ["current", "base"] : ["base", "current"];
      for (const version of versions) phases.push([version, String(count), String(repeat)]);
    }
  }
}
const requested = process.argv.slice(sampleOption + 1, sampleOption + 4);
const selectedPhases = sampleOption === -1 ? phases : phases.filter(phase =>
  phase.every((value, index) => value === requested[index]));
assert.ok(selectedPhases.length, "Use --sample <base|current> <1|3> <0|1|2>.");
if (!process.versions.electron) process.env.TASKBOARD_RESTORE_FIXTURE_NODE = process.execPath;
const { scratch } = await electronCheck(import.meta.url, "window-restore", 240_000, selectedPhases);
const [version, count, repeat] = process.argv.slice(-3);
const require = createRequire(import.meta.url);
const { app, BrowserWindow } = require("electron");
const { transformSync } = require("esbuild");
const profile = join(scratch, `profile-${version}-${count}-${repeat}`);
const projects = Array.from({ length: Number(count) }, (_, index) => join(profile, `project-${index}`));
const selected = projects.at(-1);
const localTemp = join(profile, "Local", "Temp");
mkdirSync(localTemp, { recursive: true });
Object.assign(process.env, { TEMP: localTemp, TMP: localTemp, TMPDIR: localTemp, LOCALAPPDATA: dirname(localTemp) });
app.setPath("temp", localTemp);
symlinkSync(join(root, "node_modules"), join(profile, "node_modules"), process.platform === "win32" ? "junction" : "dir");
process.env.GIT_CEILING_DIRECTORIES = scratch;
app.setPath("userData", profile);
app.setPath("appData", profile);
app.disableHardwareAcceleration();
app.requestSingleInstanceLock = () => true;

function cli(project, args, input) {
  if (watchCreate && args[0] === "create") {
    input = plannedDraft({ ...input, workingDirectory: project });
  }
  const child = spawnSync(process.env.TASKBOARD_RESTORE_FIXTURE_NODE, [
    "--disable-warning=ExperimentalWarning", join(root, "src/cli/main.ts"), "--project", project, "--json", ...args, "--stdin",
  ], {
    env: process.env,
    encoding: "utf8", input: JSON.stringify(input), windowsHide: true,
  });
  assert.equal(child.status, 0, child.stdout || child.stderr || child.error?.message);
  const result = JSON.parse(child.stdout);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

let events = [];
let epoch = performance.now();
const watchPids = new Set();
channel("child_process").subscribe(({ process: child }) => {
  child.once("spawn", () => {
    if (!child.spawnargs.includes("watch") && !child.spawnargs.some(arg => basename(arg) === "board-watch-broker.ts")) return;
    watchPids.add(child.pid);
    child.once("exit", () => watchPids.delete(child.pid));
  });
});
let closeDuringHistory;
function mark(event, data) {
  events.push({ event, ms: Math.round((performance.now() - epoch) * 100) / 100, ...data });
}
globalThis.windowRestoreCheck = {
  mark,
  handleHistory(ipc, read) {
    ipc.handle("board:history", (event, ...args) => {
      if (closeDuringHistory?.sender !== event.sender || args[2] !== "live") return read(event, ...args);
      const probe = closeDuringHistory;
      closeDuringHistory = undefined;
      probe.window.destroy();
      const result = read(event, ...args);
      result.then(probe.resolve, probe.reject);
      return result;
    });
  },
  windowCreated(window) {
    assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
    for (const event of ["show", "focus"]) {
      window.on(event, () => assert.fail("Hidden window emitted " + event));
    }
    window.webContents.once("did-start-loading", () => mark("html-start"));
    window.webContents.once("did-finish-load", () => mark("html-finish"));
    window.webContents.on("did-fail-load", (_event, code, description, _url, mainFrame) => {
      if (mainFrame) mark("html-failed", { code, description });
    });
  },
};

function requiredReplace(source, from, to) {
  assert.ok(source.includes(from), from);
  return source.replace(from, to);
}

const bytes = version === "base"
  ? execFileSync("git", ["show", baseline + ":src/desktop/main.ts"], { cwd: root, windowsHide: true })
  : readFileSync(sourceUrl);
const hash = createHash("sha256").update(bytes).digest("hex");
let source = bytes.toString("utf8").replaceAll("\r\n", "\n");
if (version === "current") source = requiredReplace(source, 'ipcMain.handle("board:history",', 'check.handleHistory(ipcMain,');
source = requiredReplace(source, " callCli,", " callCli as realCallCli,");
source = requiredReplace(source, 'title: "AI Taskboard",\n    ...(customTitleBar', 'title: "AI Taskboard",\n    show: false,\n    ...(customTitleBar');
source = requiredReplace(source, "\n  const window = new BrowserWindow({\n    width: 1380", '\n  check.mark("window-start");\n  const window = new BrowserWindow({\n    width: 1380');
source = requiredReplace(source, '  window.webContents.zoomMode = "isolated";', `
  check.mark("window-created");
  check.windowCreated(window);
  window.webContents.zoomMode = "isolated";`);
source = `
  const check = globalThis.windowRestoreCheck;
  async function callCli(project, args, ...rest) {
    const initialList = args[0] === "list" && args[1] === "--compact";
    const tab = basename(project);
    if (initialList) check.mark("list-start", { tab });
    const reply = await realCallCli(project, args, ...rest);
    if (initialList) check.mark("list-finish", { tab, ok: reply.ok });
    return reply;
  }
` + source + "\nglobalThis.windowRestoreApi = { createWindow, activateTab, windowStates, subscriptions };";
source = source.replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
  .replace(/from "(\.\.?\/[^"\n]+)"/g, (_match, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href));
const entry = join(profile, "instrumented-main.mjs");

async function wait(predicate, description) {
  const deadline = performance.now() + 150_000;
  while (!await predicate()) {
    assert.ok(performance.now() < deadline, "Timed out: " + description);
    await delay(15);
  }
}

const visibleCard = watchCreate ? 'Boolean(document.querySelector(".lane[data-state=draft] .task-card"))'
  : 'Boolean(document.querySelector(".task-card")?.textContent.includes("Startup fixture"))';
async function measure(state, mode) {
  const { window } = state;
  await wait(() => {
    const failed = events.find(({ event }) => event === "html-failed");
    assert.equal(failed, undefined, "Main-frame navigation failed: " + JSON.stringify(events));
    return events.some(({ event }) => event === "html-finish");
  }, "HTML");
  await wait(() => window.webContents.executeJavaScript(visibleCard), "first rendered fixture card");
  mark("active-rendered", { tab: basename(state.active.project) });
  assert.equal(state.active.project, selected);
  assert.equal(window.isVisible(), false);
  assert.equal(window.isFocused(), false);
  await state.ready;
  await wait(() => watchPids.size > 0, "board watcher started");
  const lists = events.filter(({ event }) => event === "list-finish");
  assert.equal(lists.length, projects.length);
  assert.ok(lists.every(({ ok }) => ok));
  const htmlFinish = events.findIndex(({ event }) => event === "html-finish");
  const starts = events.flatMap(({ event, tab }, index) => event === "list-start" ? [{ index, tab }] : []);
  assert.equal(starts.length, projects.length);
  for (const { index, tab } of starts) {
    assert.equal(index < htmlFinish, version === "current" && tab === basename(selected));
  }
  console.log(JSON.stringify({ version, count: Number(count), repeat: Number(repeat), mode, events }));
}

const size = 700;

function seed(project) {
  const directory = join(project, ".tasks");
  const index = join(directory, "board.json");
  const board = JSON.parse(readFileSync(index, "utf8"));
  const task = JSON.parse(readFileSync(join(directory, board.tasks["T-0001"]), "utf8"));
  for (let i = 2; i <= size; i++) {
    const id = "T-" + String(i).padStart(4, "0");
    board.tasks[id] = "tasks/" + id + ".json";
    writeFileSync(join(directory, board.tasks[id]), JSON.stringify({ ...task, id }));
  }
  board.nextId = size + 1;
  writeFileSync(index, JSON.stringify(board));
}

async function measureCreate(state, busy) {
  const api = globalThis.windowRestoreApi;
  await wait(() => projects.every(project => api.subscriptions.get(project)?.snapshotRevision), "both watchers");
  const background = projects[0];
  const { locateBoard, onBoard, withLock } = await import("../src/cli/storage.ts");
  const { record } = await import("../src/cli/model.ts");
  const title = busy ? "After lock" : "Single write";
  const total = size + (busy ? 2 : 1);
  const dom = (expected, excluded) => state.window.webContents.executeJavaScript(`(() => {
    const lane = document.querySelector(".lane[data-state=draft]");
    const cards = [...lane.querySelectorAll(".task-card")];
    return lane.querySelector(".count").textContent === "${total}" &&
      cards.filter(card => card.textContent.includes("${expected}")).length === 1 &&
      cards.every(card => !card.textContent.includes("${excluded}"));
  })()`);
  cli(selected, ["create"], { actor: "user", title });
  const start = performance.now();
  const watch = api.subscriptions.get(selected);
  let receivedMs;
  const received = board => {
    if (board.tasks.length === total && receivedMs === undefined) {
      receivedMs = Math.round(performance.now() - start);
    }
  };
  watch.listeners.add(received);
  if (busy) {
    withLock(join(selected, ".tasks"), waitMs => {
      // Keep the lock duration independent of Electron's event loop.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      console.log(JSON.stringify({ waitMs, elapsedMs: Math.round(performance.now() - start) }));
    });
  }
  try {
    await wait(() => dom(title, "Background"), title);
  } finally {
    watch.listeners.delete(received);
  }
  assert.ok(receivedMs !== undefined);
  const ms = Math.round(performance.now() - start);
  console.log(JSON.stringify({ title, total, receivedMs, ms }));

  const other = "Background " + total;
  const card = cli(background, ["create"], { actor: "user", title: other });
  onBoard(locateBoard(background), store => {
    const task = store.card(card.id);
    const milestone = { repository: "owner/example", number: 5, title: "Release" };
    store.save(record({ ...task, milestone }, "milestone", "user", task.status, milestone.title));
  });
  const current = () => api.subscriptions.get(background).board.tasks.filter(task => task.id === card.id);
  await wait(() => current()[0]?.milestone?.number === 5, "background milestone");
  assert.equal(await dom(title, "Background"), true);
  api.activateTab(state, state.tabs[0]);
  await wait(() => dom(other, title), "background card and count");
  await delay(1600);
  assert.equal(current().length, 1);
  assert.equal(current()[0].revision, card.revision + 1);
  assert.equal(await dom(other, title), true);
  if (!busy) {
    assert.ok(ms < 1000, title + " took " + ms + " ms");
  }
}

async function run() {
  for (const project of projects) {
    mkdirSync(project, { recursive: true });
    cli(project, ["init"], { git: false, boardType: watchCreate ? "agent" : "manual" });
    cli(project, ["create"], { actor: "user", title: "Startup fixture" });
    if (watchCreate) {
      seed(project);
    }
  }
  writeFileSync(join(profile, "project-tabs.json"), JSON.stringify([{ projects, active: selected }]));
  writeFileSync(entry, transformSync(source, { loader: "ts", format: "esm" }).code);
  const cliSha256 = createHash("sha256").update(readFileSync(join(root, "src/cli/main.ts"))).digest("hex");
  console.log(JSON.stringify({ version, count, repeat, base: watchCreate ? undefined : baseline, mainSha256: hash, cliSha256,
    bytes: version === "base" ? "Git blob" : "working-tree file",
    electron: process.versions.electron, node: process.versions.node, platform: process.platform, arch: process.arch, os: release() }));
  epoch = performance.now();
  await import(pathToFileURL(entry).href);
  await app.whenReady();
  app.removeAllListeners("window-all-closed");
  const api = globalThis.windowRestoreApi;
  const cycles = !pilot && Number(count) === 3 && Number(repeat) === 0 ? 8 : 2;
  async function releaseWindow(state, switchTab, early = false) {
    const pid = state.window.webContents.getOSProcessId();
    if (switchTab && projects.length > 1) {
      api.activateTab(state, state.tabs[0]);
      assert.equal(state.active.project, projects[0]);
      api.activateTab(state, state.tabs.at(-1));
      assert.equal(state.active.project, selected);
    }
    if (!early && version === "current") {
      const sender = state.window.webContents;
      // A background tab in this window also retains its own history.
      const readHistory = `window.taskboard.boardHistory(${JSON.stringify(projects[0])}, null, "live")`;
      assert.equal((await sender.executeJavaScript(readHistory)).ok, true);
      const closed = Promise.withResolvers();
      closeDuringHistory = { resolve: closed.resolve, reject: closed.reject, sender, window: state.window };
      // The renderer can disappear after sending its IPC and before the read starts.
      void sender.executeJavaScript("void " + readHistory).catch(error => {
        if (closeDuringHistory?.sender === sender) closed.reject(error);
      });
      assert.equal((await closed.promise).error?.code, "BOARD_NOT_FOUND");
    } else {
      state.window.destroy();
    }
    if (early) await state.ready;
    await wait(() => !api.subscriptions.size && !watchPids.size &&
      app.getAppMetrics().every(metric => metric.pid !== pid && metric.type !== "Tab"), "window, renderer and watcher release");
    assert.equal(api.windowStates.size, 0);
    assert.equal(BrowserWindow.getAllWindows().length, 0);
    if (cycles === 8) await delay(1500);
    return app.getAppMetrics().map(({ pid, type, memory }) => ({ pid, type, privateBytesKiB: memory.privateBytes }));
  }
  const first = [...api.windowStates.values()][0];
  if (closeOnly) {
    const released = releaseWindow(first, false, true);
    mark("window-closed");
    await released;
    const closedAt = events.findIndex(({ event }) => event === "window-closed");
    const late = events.slice(closedAt + 1).filter(({ event, ok }) => event === "list-finish" && ok);
    assert.deepEqual(late.map(({ tab }) => tab), [basename(selected)]);
    assert.equal(events.filter(({ event }) => event === "list-start").length, 1);
    console.log(JSON.stringify({ version, count: Number(count), mode: "close-before-response", events }));
    return;
  }
  await measure(first, "cold");
  if (watchCreate) {
    await measureCreate(first, false);
  }
  const memory = [await releaseWindow(first, false)];
  for (let cycle = 1; cycle < cycles; cycle++) {
    epoch = performance.now();
    events = [];
    const state = api.createWindow(projects, selected);
    await measure(state, cycle === 1 ? "reopen" : "release-" + cycle);
    if (watchCreate) {
      await measureCreate(state, true);
    }
    memory.push(await releaseWindow(state, true));
  }
  console.log(JSON.stringify({
    version, count: Number(count), repeat: Number(repeat), releasedCycles: cycles,
    windows: 0, renderers: 0, subscriptions: 0, watcherPids: 0, memory,
  }));
}

void run().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
