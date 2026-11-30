import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = await electronCheck(import.meta.url, "queued-executor-retry", 300_000,
  [["--queue"], ["--restart"]]);
const require = createRequire(import.meta.url);
const { app, BrowserWindow } = require("electron");
const { transformSync } = require("esbuild");
const restart = process.argv.includes("--restart");
const root = fileURLToPath(new URL("../", import.meta.url));
const cliPath = join(root, "src", "cli", "main.ts");
const project = join(scratch, "board");
const profile = join(scratch, "profile");
const statePath = join(scratch, "phase.json");
const node = process.env.TASKBOARD_CHECK_NODE;
const initialReason = "Initial fixture error: workspace routing discovery failed";
const stableFailure = "Repeated fixture error: workspace routing discovery failed";
const markerName = "unsaved-local-change.txt";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function cli(args, input) {
  const raw = execFileSync(node, [
    "--disable-warning=ExperimentalWarning", cliPath, "--project", project, "--json", ...args,
    ...(input === undefined ? [] : ["--stdin"]),
  ], { cwd: scratch, input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8",
    windowsHide: true, timeout: 20_000 });
  const result = JSON.parse(raw);
  assert.equal(result.ok, true, raw);
  return result.data;
}

function show(id) {
  return cli(["show", id, "--compact"]);
}

function ready(title) {
  const card = cli(["create"], plannedDraft({ title }));
  confirmFixtureDraft(project, card.id);
  return cli(["approve", card.id]);
}

function blocked(title, withSavedChat) {
  const card = ready(title);
  const started = cli(["start", card.id], { revision: card.revision }).task;
  const threadId = withSavedChat ? randomUUID() : undefined;
  if (threadId) cli(["update", card.id], { actor: "agent", codexThreadId: threadId });
  writeFileSync(join(started.git.worktree, markerName), title);
  cli(["block", card.id], { reason: initialReason, condition: "Retry launch.", retryExecutor: true });
  return { id: card.id, cwd: started.git.worktree, threadId, title };
}

const sourceFiles = [
  "scripts/check-queued-executor-retry.mjs", "scripts/electron-check.mjs",
  "src/cli/main.ts", "src/cli/worktree.ts", "src/desktop/board-runtime.ts",
  "src/desktop/main.ts", "src/desktop/renderer.js", "src/desktop/preload.cjs",
  "src/desktop/locales/en.json", "src/desktop/locales/ru.json",
];

function sourceSnapshot() {
  return {
    base: git(root, "rev-parse", "HEAD"),
    hashes: sourceFiles.map(path => {
      const sha256 = createHash("sha256").update(readFileSync(join(root, path))).digest("hex");
      return sha256 + "  " + path;
    }),
  };
}

function seed() {
  mkdirSync(project);
  git(project, "init", "--initial-branch=main");
  git(project, "config", "user.name", "Executor retry fixture");
  git(project, "config", "user.email", "fixture@example.invalid");
  git(project, "commit", "--allow-empty", "-m", "Initial fixture");
  cli(["init"]);
  cli(["settings"], { reviewMode: "human", autoMode: false, taskLimits: { executor: 1, reviewer: 1 } });
  return {
    snapshot: sourceSnapshot(),
    success: blocked("Повтор запуска после освобождения слота", true),
    stopped: blocked("Отмена ожидающего повтора", true),
    failure: blocked("Повтор запуска с устойчивой ошибкой", false),
    restored: blocked("Восстановление повтора после перезапуска", true),
  };
}

const state = restart ? JSON.parse(readFileSync(statePath, "utf8")) : seed();
const starts = [];
const executorSlots = new Set();
const { success, stopped, failure, restored } = state;
const cases = new Map([[success.id, success], [failure.id, failure], [restored.id, restored]]);

globalThis.retryFixtureProvider = async (_client, board, cwd, task, _activity, _usage, _signal, beforeTurn) => {
  assert.equal(board, project);
  const expected = cases.get(task.id);
  assert.ok(expected, "Unexpected launch " + task.id);
  assert.equal(cwd, expected.cwd);
  assert.equal(task.codexThreadId, expected.threadId);
  assert.equal(task.fullAccess, false);
  const slot = runtimeEntries(project).find(entry =>
    entry.kind === "slot" && entry.role === "executor" && entry.task === task.id);
  assert.ok(slot, "The executor owns a slot before opening its turn");
  executorSlots.add(slot.id);
  const change = join(cwd, markerName);
  assert.equal(readFileSync(change, "utf8"), expected.title);
  const threadId = task.codexThreadId ?? randomUUID();
  const pending = await beforeTurn(threadId, !task.codexThreadId);
  assert.ok(pending, "The deferred launch has a persisted turn request");
  pending.accepted(randomUUID());
  starts.push(task.id);
  if (task.id === failure.id) {
    return {
      threadId, interrupt() {},
      completion: Promise.resolve({ reason: stableFailure, routingDiscoveryFailure: true }),
    };
  }
  rmSync(change);
  const preview = cli(["preview", task.id, "--compact"]);
  cli(["submit", task.id, "--compact"], {
    token: preview.token, noChanges: true, summary: "Fixture executor finished.",
    checks: ["Confirmed the original worktree and draft file."],
  });
  return { threadId, interrupt() {}, completion: Promise.resolve() };
};

app.setPath("userData", profile);
app.setPath("appData", join(scratch, "app-data"));
app.disableHardwareAcceleration();
app.requestSingleInstanceLock = () => true;
process.argv.push("--project", project);
const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
const source = readFileSync(sourceUrl, "utf8")
  .replace("codexStatus, configuredCodex,", "codexStatus,")
  .replace("providerLimitSource, readCodexLimits,", "providerLimitSource,")
  .replace("missingCodexThread, startCodexRun,", "missingCodexThread,")
  .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
  .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href));
const entry = join(scratch, "queued-executor-retry-main.mjs");
writeFileSync(entry, transformSync(source + `
const configuredCodex = async () => ({});
const readCodexLimits = async () => ({ provider: "Codex", state: "unknown", windows: [] });
const startCodexRun = globalThis.retryFixtureProvider;
globalThis.retryFixture = { createWindow, reserveAgent };
`, { loader: "ts", format: "esm" }).code);

async function bounded(action, description, timeout = 40_000) {
  const controller = new AbortController();
  const expiry = delay(timeout, undefined, { signal: controller.signal }).then(() => {
    throw new Error("Timed out: " + description);
  });
  try {
    return await Promise.race([action(), expiry]);
  } finally {
    controller.abort();
  }
}

async function until(probe, description, timeout = 40_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await bounded(probe, description, deadline - Date.now());
    if (value) return value;
    await delay(80);
  }
  throw new Error("Timed out: " + description);
}

function evaluate(window, code, description = "renderer request") {
  return bounded(() => window.webContents.executeJavaScript(code), description);
}

function frame(window) {
  return evaluate(window, "window.taskboard?.bootstrap()");
}

function waiting(window, id) {
  return until(async () => (await frame(window))?.waitingTasks.includes(id), "waiting " + id);
}

function waitStatus(window, id, status) {
  return until(async () =>
    (await frame(window))?.board?.tasks.find(task => task.id === id)?.status === status, status + " " + id);
}

function openCard(window, id) {
  return evaluate(window, "showTask(" + JSON.stringify(id) + ")", "open " + id);
}

async function button(window, selector, labels) {
  return until(() => evaluate(window, `(() => {
    const control = document.querySelector(${JSON.stringify(selector)});
    if (!control?.checkVisibility() || control.disabled) return false;
    const labels = ${JSON.stringify(labels ?? [])};
    return !labels.length || labels.includes(control.innerText.trim());
  })()`), "visible action " + selector);
}

async function click(window, selector, labels) {
  await button(window, selector, labels);
  return evaluate(window, `(() => {
    const control = document.querySelector(${JSON.stringify(selector)});
    control.click();
  })()`, "click " + selector);
}

function requests(id) {
  return runtimeEntries(project).filter(entry => entry.kind === "queue" && entry.task === id);
}

function assertQueued(id, heldSlot) {
  assert.equal(show(id).status, "in_progress");
  assert.equal(requests(id).length, 1);
  assert.ok(runtimeEntries(project).some(entry => entry.id === heldSlot.id && entry.kind === "slot"));
  assert.ok(!starts.includes(id));
}

async function assertExecutorsReleased() {
  function isExecutorWork(entry) {
    return (entry.kind === "slot" || entry.kind === "turn") && entry.role === "executor" ||
      entry.kind === "provider" && executorSlots.has(entry.parent);
  }
  try {
    await until(() => !runtimeEntries(project).some(isExecutorWork), "executor slots released");
  } catch (error) {
    const entries = runtimeEntries(project).map(({ kind, role, task, parent }) => ({ kind, role, task, parent }));
    throw new Error(error.message + ". Board runtime: " + JSON.stringify(entries), { cause: error });
  }
}

async function capture(window) {
  const view = await until(() => evaluate(window, `(() => {
    const label = document.querySelector("#task-agent-run");
    if (!label?.checkVisibility()) return null;
    return { width: innerWidth, height: innerHeight, label: label.innerText.trim() };
  })()`), "visible slot state");
  assert.ok(["В очереди", "Waiting for an available executor"].includes(view.label), view.label);
  assert.equal(view.width, 1440);
  assert.equal(view.height, 900);
  await window.webContents.capturePage();
  await delay(200);
  const image = await window.webContents.capturePage();
  assert.equal(image.isEmpty(), false);
  writeFileSync(join(artifacts, "queued-retry-waiting.png"), image.toPNG());
  return { ...view, pixels: image.getSize(), zoom: window.webContents.getZoomFactor() };
}

const retryText = ["Повторить запуск", "Retry launch", "Retry executor launch"];

async function queueFromCard(window, testCase, slot) {
  console.log("QUEUE opening " + testCase.id);
  await openCard(window, testCase.id);
  console.log("QUEUE clicking Retry for " + testCase.id);
  await click(window, "#task-launch", retryText);
  await waiting(window, testCase.id);
  assertQueued(testCase.id, slot);
  console.log("QUEUE persisted " + testCase.id);
}

async function checkQueue(first) {
  const second = globalThis.retryFixture.createWindow([project], project).window;
  second.webContents.setBackgroundThrottling(false);
  await until(async () => (await frame(second))?.board, "second board window");
  const reserve = () => globalThis.retryFixture.reserveAgent(project, "executor", "fixture-occupied");
  const hold = await until(reserve, "single executor slot");
  console.log("QUEUE slot reserved; enabling automation");
  cli(["settings"], { autoMode: true });
  await until(async () => (await frame(first))?.board?.settings.autoMode, "automation enabled");
  await Promise.all([
    openCard(first, success.id), openCard(second, success.id),
  ]);
  await Promise.all([
    click(first, "#task-launch", retryText), click(second, "#task-launch", retryText),
  ]);
  await Promise.all([waiting(first, success.id), waiting(second, success.id)]);
  assertQueued(success.id, hold);
  await button(first, "#task-stop-waiting");
  state.viewport = await capture(first);
  console.log("PASS two windows saved one in-progress card and one queue receipt while the slot was occupied");

  console.log("QUEUE closing the first card");
  await click(first, "#close-sheet");
  await until(() => evaluate(first, "!document.querySelector('#close-sheet').closest('dialog').open"), "card closed");
  assertQueued(success.id, hold);
  console.log("QUEUE closed card still has one request");
  await queueFromCard(second, stopped, hold);
  console.log("QUEUE stopping " + stopped.id + " from the second window");
  await click(second, "#task-stop-waiting");
  await until(() => requests(stopped.id).length === 0, "cancelled queue entry");
  await queueFromCard(second, failure, hold);
  console.log("QUEUE releasing the held slot");
  hold();
  await waitStatus(first, success.id, "review");
  console.log("QUEUE successful retry submitted");
  await waitStatus(first, failure.id, "blocked");
  console.log("QUEUE repeated failure blocked");
  const failed = cli(["show", failure.id], { historyLimit: 30 });
  assert.match(failed.blocked.reason, /Repeated fixture error/);
  assert.equal(failed.blocked.retryExecutor, true);
  assert.ok(failed.history.some(event => event.action === "block" && event.text === initialReason));
  await delay(2_000);
  assert.deepEqual([...starts].sort(), [success.id, failure.id].sort());
  await assertExecutorsReleased();
  console.log("PASS closed card resumed after release; stopped card never started; stable error preserved both diagnostics");

  cli(["settings"], { autoMode: false });
  await until(async () => (await frame(first))?.board?.settings.autoMode === false, "automation disabled");
  state.untouched = ready("Готовая карточка при выключенном авторежиме").id;
  const leaving = await until(reserve, "reserve slot before restart");
  await queueFromCard(second, restored, leaving);
  await click(second, "#close-sheet");
  assertQueued(restored.id, leaving);
  assert.equal((await frame(first)).board.settings.autoMode, false);
  writeFileSync(statePath, JSON.stringify(state));
  console.log("QUEUE restored case is waiting on disk before Electron exits");
}

async function checkRestart(window) {
  console.log("RESTART waiting for the retained request to submit");
  await waitStatus(window, restored.id, "review");
  await assertExecutorsReleased();
  await delay(2_000);
  assert.deepEqual(starts, [restored.id]);
  assert.equal(requests(restored.id).length, 0);
  assert.equal((await frame(window)).board.settings.autoMode, false);
  assert.equal(show(state.untouched).status, "ready");
  assert.deepEqual(sourceSnapshot(), state.snapshot, "Sources changed during the verification run");
  const { width, height, label, pixels, zoom } = state.viewport;
  const report = [
    "# Ручной повтор запуска в очереди Windows Electron",
    "",
    "Команда: node scripts/check-queued-executor-retry.mjs --artifacts .tasks/qa",
    "",
    `${process.platform} ${process.arch} ${process.getSystemVersion()}; Electron ${process.versions.electron}; Chromium ${process.versions.chrome}; Node Electron ${process.versions.node}; Node хоста ${execFileSync(node, ["--version"], { encoding: "utf8", windowsHide: true }).trim()}.`,
    "",
    "- При лимите 1 клики «Повторить запуск» в двух одновременно открытых окнах дали один запрос. До освобождения слота CLI прочитал сохранённый статус «В работе», а оба окна показали ожидание.",
    `- В карточке видны «${label}» и кнопка остановки. Снимок ${width}×${height} CSS, ${pixels.width}×${pixels.height} PNG, масштаб ${zoom}.`,
    "- Закрытие карточки сохранило запрос. После освобождения слота исполнитель с включённым авторежимом получил тот же чат и worktree, прочитал незакоммиченный файл и сдал карточку ровно один раз.",
    "- Остановка ожидающего повтора во втором окне сняла запрос. После освобождения слота эта карточка не запустилась.",
    "- Устойчивый сбой заблокировал карточку после одного ручного повтора. Карточка показывает новое сообщение и разрешает повтор, исходная причина осталась в истории блокировки.",
    "- После выхода Electron с занятым слотом новое приложение с прежним профилем выполнило и сдало ожидающую карточку ровно один раз. Сохранены чат, рабочая копия и ограниченные права. Другая готовая карточка осталась готовой. Слоты освобождены.",
    "",
    "Главный процесс Electron, IPC, renderer, CLI, Git worktree и очередь работают штатно. Фикстура заменяет запуск Codex и чтение лимитов провайдера. Живой Codex, Linux, macOS и установщики не проверялись.",
    "",
    "Git HEAD проверенной рабочей копии — " + state.snapshot.base + ". SHA-256 по байтам файлов рабочей копии:",
    "",
    ...state.snapshot.hashes.map(line => "    " + line),
    "",
  ];
  writeFileSync(join(artifacts, "queued-retry-report.md"), report.join("\n"));
  console.log("PASS restart ran the retained request exactly once with automation off");
}

async function run() {
  require(entry);
  const window = await until(async () => {
    const [first] = BrowserWindow.getAllWindows();
    return first && (await frame(first))?.board && first;
  }, "first board window");
  window.setContentSize(1440, 900);
  window.webContents.setZoomFactor(1);
  window.webContents.setBackgroundThrottling(false);
  if (restart) {
    await checkRestart(window);
  } else {
    await checkQueue(window);
  }
}

run().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
