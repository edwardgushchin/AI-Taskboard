import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = join(root, "src", "cli", "main.ts");
const require = createRequire(import.meta.url);

function gitBlobSha256(path) {
  const run = (args, input) => execFileSync("git", args, {
    cwd: root, input, windowsHide: true, encoding: "utf8",
  }).trim();
  const expected = run(["hash-object", "--path=" + path, "--", path]);
  const checkout = readFileSync(join(root, path));
  const withoutCrlf = Buffer.from(checkout.toString("utf8").replaceAll("\r\n", "\n"), "utf8");
  const blob = [checkout, withoutCrlf].find(bytes => run(["hash-object", "--no-filters", "--stdin"], bytes) === expected);
  assert.ok(blob, "Cannot reproduce Git blob for " + path);
  return createHash("sha256").update(blob).digest("hex");
}

function command(project, args) {
  return [
    "--disable-warning=ExperimentalWarning", entry, "--project", project, "--json", ...args,
  ];
}

function writeBoard(project, args, input) {
  const result = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE ?? process.execPath,
    command(project, [...args, "--stdin"]), {
      cwd: project, input: JSON.stringify(input), encoding: "utf8", windowsHide: true,
    }));
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}

async function until(probe, label) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) {
      return result;
    }
    await delay(25);
  }
  throw new Error("Timed out: " + label);
}

const { scratch, artifacts } = await electronCheck(import.meta.url, "approval-sync", 90000);
const { app, BrowserWindow, dialog } = require("electron");

async function run() {
  const { transformSync } = require("esbuild");
  for (const name of ["appData", "userData"]) {
    const path = join(scratch, name);
    mkdirSync(path);
    app.setPath(name, path);
  }
  app.requestSingleInstanceLock = () => true;
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("force-device-scale-factor", "1");
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  const project = join(scratch, "board");
  const other = join(scratch, "other");
  for (const path of [project, other]) {
    mkdirSync(path);
    writeBoard(path, ["init"], { git: false });
    writeBoard(path, ["settings"], { autoMode: false, reviewMode: "human" });
  }
  const draft = writeBoard(project, ["create"], plannedDraft({
    title: "Проверить перенос карточки",
    description: "Проверка синхронизации колонок после утверждения.\n\n".repeat(45),
  }));
  const { id } = draft;
  const change = (action, task, input = {}) => writeBoard(project, [action, id], {
    revision: task.revision, ...input,
  });
  function discuss(task) {
    const running = change("draft-discussion", task, { phase: "running" });
    return change("chat", running, {
      actor: "agent", model: "fixture", effort: "low", text: "Задача готова к утверждению.",
      draftDiscussion: true, awaitingAnswer: false,
    });
  }

  // The second process owns draft discussion. Count executor calls before admission.
  globalThis.launches = 0;
  const url = new URL("../src/desktop/main.ts", import.meta.url);
  const source = readFileSync(url, "utf8")
    .replace('"markdown-it"', JSON.stringify(import.meta.resolve("markdown-it")))
    .replace("new BrowserWindow({", "new BrowserWindow({ show: false,")
    .replace("function scheduleDraftDiscussions() {", "function scheduleDraftDiscussions() { return;")
    .replace(/async function launchTask\([\s\S]*?Promise<CliReply<LaunchState[^\n]+\{/, "$& globalThis.launches++;")
    .replaceAll("import.meta.url", JSON.stringify(url.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, url).href));
  assert.ok(source.includes("globalThis.launches++"));
  const main = join(scratch, "hidden-main.mjs");
  const instrumented = source + "\nexport const watchCount = () => subscriptions.size;";
  writeFileSync(main, transformSync(instrumented, { loader: "ts", format: "esm" }).code);
  const { watchCount } = await import(pathToFileURL(main).href);
  const win = await until(() => BrowserWindow.getAllWindows()[0], "hidden window");
  const contents = win.webContents;
  assert.equal(contents.getLastWebPreferences().sandbox, true);
  win.setContentSize(1440, 900);
  const js = code => contents.executeJavaScript(code);
  await until(() => js("typeof showTask === 'function'"), "renderer");
  const open = async path => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    await js("window.taskboard.open()");
    await until(() => js("frame.board?.project === " + JSON.stringify(path)), "open board");
  };
  const results = [];
  async function check(status, label) {
    const actual = await js(`({
      status: taskInSheet?.status,
      lanes: [...document.querySelectorAll(".task-card")].map(node => node.closest(".lane").dataset.state),
      counts: ["draft","ready"].map(key => boardLanes.get(key).header.querySelector(".count").textContent)
    })`);
    console.log(label, JSON.stringify(actual));
    assert.deepEqual(actual, { status, lanes: [status], counts: status === "ready" ? ["0","1"] : ["1","0"] });
    results.push({ label, ...actual });
  }
  await open(project);
  const show = "showTask(" + JSON.stringify(id) + ", true)";
  await js(show);
  await check("draft", "initial");
  const confirmed = discuss(draft);
  const waitFor = task => until(() => js("taskInSheet?.revision === " + task.revision), task.status);
  await waitFor(confirmed);
  const inputState = `[document.activeElement.id, byId("task-chat-input").value,
    byId("task-chat-input").selectionStart, body.scrollTop]`;
  await js(`{
    const input = byId("task-chat-input");
    input.focus();
    input.value = "Черновик ответа";
    input.dispatchEvent(new Event("input"));
    input.setSelectionRange(4, 4);
    body.scrollTop = 77;
  }`);
  const before = await js(inputState);
  assert.deepEqual(before, ["task-chat-input", "Черновик ответа", 4, 77]);
  const ready = change("approve", confirmed);
  await waitFor(ready);
  await check("ready", "open dialog");
  assert.deepEqual(await js(inputState), before);
  await js("body.scrollTop = body.scrollHeight");
  await delay(400);
  writeFileSync(join(artifacts, "approval.png"), (await contents.capturePage()).toPNG());
  const returned = change("return-to-draft", ready);
  await waitFor(returned);
  await check("draft", "reverse");
  await js("sheet.close()");
  const next = discuss(change("update", returned, { title: "Повторная проверка" }));
  await until(() => js("frame.board.tasks[0].revision === " + next.revision), "second discussion");

  // Delay the watcher while show already sees the approved task.
  const send = contents.send.bind(contents);
  const queued = [];
  contents.send = (channel, ...args) => {
    if (channel === "board:changed") {
      queued.push(args);
    } else {
      send(channel, ...args);
    }
  };
  const stale = await js("frame");
  const approved = change("approve", next);
  await js(show);
  await check("ready", "show before watcher");
  send("board:changed", { ...stale, board: undefined, boardUnchanged: true });
  await check("ready", "activity only");
  await until(() => queued.some(([item]) => item.board?.tasks[0]?.revision === approved.revision), "watch");
  contents.send = send;
  for (const args of queued) {
    send("board:changed", ...args);
  }
  send("board:changed", { ...stale, lateFrame: true });
  await until(() => js("frame.lateFrame"), "late snapshot delivered");
  await check("ready", "late draft");
  await js("sheet.close()");
  await delay(400);
  writeFileSync(join(artifacts, "lanes.png"), (await contents.capturePage()).toPNG());
  const resources = () => ({
    windows: BrowserWindow.getAllWindows().length,
    renderers: app.getAppMetrics().filter(item => item.type === "Tab").length,
    watches: watchCount(),
  });
  const baseline = resources();
  const released = [];
  for (let cycle = 0; cycle < 2; cycle++) {
    await open(other);
    await until(() => watchCount() > baseline.watches, "second watcher");
    await js("window.taskboard.selectTab(" + JSON.stringify(project) + ")");
    await until(() => js("frame.board?.tasks.length === 1"), "return to tab");
    assert.equal(await js("frame.board.tasks[0].status"), "ready");
    await js(show);
    await check("ready", "tab restored");
    await js("sheet.close()");
    await js("window.taskboard.closeTab(" + JSON.stringify(other) + ")");
    await until(() => js("frame.tabs.length === 1 && ![...boardViews.values()].some(view => view.tasks)"), "tab released");
    await until(() => watchCount() === baseline.watches, "watcher released");
    released.push(resources());
    assert.deepEqual(released.at(-1), baseline);
  }
  assert.equal(globalThis.launches, 0);
  const paths = ["src/desktop/renderer.js", "scripts/check-approval-sync.mjs"];
  const report = {
    electron: process.versions.electron, platform: process.platform,
    gitBlobSha256: Object.fromEntries(paths.map(path => [path, gitBlobSha256(path)])),
    autoMode: false, launches: globalThis.launches, results, inputPreserved: true, baseline, released,
  };
  writeFileSync(join(artifacts, "approval.json"), JSON.stringify(report, null, 2));
}

void run().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
