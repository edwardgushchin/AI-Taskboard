import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { record } from "../src/cli/model.ts";
import { locateBoard, onBoard } from "../src/cli/storage.ts";
import { createTask } from "../src/cli/tasks.ts";
import { runtimeEntries, runtimeTransaction } from "../src/desktop/board-runtime.ts";
import { confirmExecutorTurn, findQueuedTurn } from "../src/desktop/codex-queued-turn.ts";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const quotaScenario = process.argv.includes("--quota");
const { scratch, artifacts } = await electronCheck(import.meta.url, "queued-executor-retry",
  process.argv.includes("--review-return") ? 540_000 : 300_000,
  quotaScenario ? [["--quota"]] : [["--queue"], ["--restart"]]);
const require = createRequire(import.meta.url);
const { app, BrowserWindow } = require("electron");
const { transformSync } = require("esbuild");
const restart = process.argv.includes("--restart");
const reviewReturn = process.argv.includes("--review-return");
const root = fileURLToPath(new URL("../", import.meta.url));
const cliPath = join(root, "src", "cli", "main.ts");
const project = join(scratch, "board");
const profile = join(scratch, "profile");
const statePath = join(scratch, "phase.json");
const node = process.env.TASKBOARD_CHECK_NODE;
const initialReason = "Initial fixture error: workspace routing discovery failed";
const stableFailure = "Repeated fixture error: workspace routing discovery failed";
const markerName = "unsaved-local-change.txt";
const feedback = "Проверь сохранение замечаний при восстановлении запуска.";
const unknownReason = "Ожидание подтверждения запуска: App Server разорвал соединение после отправки хода.";
const unavailableReason = "App Server не может прочитать историю прежнего хода.";
const missingOriginReason = "Codex did not return the original user message for the queued turn.";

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

function submit(id) {
  const preview = cli(["preview", id, "--compact"]);
  return cli(["submit", id, "--compact"], {
    token: preview.token, noChanges: true, summary: "Fixture executor finished.",
    checks: ["Confirmed the original worktree and draft file."],
  });
}

function reviewed(scenario, title) {
  return onBoard(locateBoard(project), store => {
    const id = store.allocateId();
    const fields = plannedDraft({ title });
    const draft = store.create({ ...createTask(id, fields), expertTeam: fields.expertTeam });
    const branch = "ai-taskboard/" + id;
    const cwd = join(project, ".worktrees", id);
    git(project, "worktree", "add", "-q", "-b", branch, cwd, "main");
    const threadId = randomUUID();
    const base = git(project, "rev-parse", "main");
    const approved = record({ ...draft, draftConfirmed: true }, "approve", "user", "ready");
    const started = record({
      ...approved, codexThreadId: threadId,
      git: { target: "refs/heads/main", branch: "refs/heads/" + branch, base, worktree: cwd },
    }, "start", "agent", "in_progress");
    store.save(record(started, "submit", "agent", "review"));
    writeFileSync(join(cwd, markerName), title);
    return { id, cwd, threadId, title, scenario, starts: [], observations: [] };
  });
}

function completeReturned(testCase) {
  onBoard(locateBoard(project), store => {
    const task = store.card(testCase.id);
    assert.equal(task.status, "in_progress");
    assert.equal(task.git.worktree, testCase.cwd);
    rmSync(join(testCase.cwd, markerName));
    store.save(record({ ...task, reviewReturn: undefined }, "submit", "agent", "review"));
  });
}

const sourceFiles = [
  "scripts/check-queued-executor-retry.mjs", "scripts/electron-check.mjs",
  "src/cli/main.ts", "src/cli/worktree.ts", "src/desktop/board-runtime.ts",
  "src/desktop/main.ts", "src/desktop/renderer.js", "src/desktop/preload.cjs",
  "src/desktop/locales/en.json", "src/desktop/locales/ru.json",
];

function sourceSnapshot() {
  const paths = sourceFiles.concat(reviewReturn ? [
    "src/desktop/codex-chat.ts", "src/desktop/codex-queued-turn.ts", "src/desktop/codex-run.ts",
  ] : []);
  return {
    base: git(root, "rev-parse", "HEAD"),
    hashes: paths.map(path => {
      const source = readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
      const sha256 = createHash("sha256").update(source).digest("hex");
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
  cli(["settings"], { reviewMode: "human", autoMode: quotaScenario, taskLimits: { executor: 1, reviewer: 1 } });
  if (quotaScenario) {
    const title = "Продолжить работу в новой сессии";
    const card = ready(title);
    const { id, git } = cli(["start", card.id], { revision: card.revision }).task;
    const previous = randomUUID();
    cli(["update", id], { actor: "agent", codexThreadId: previous });
    cli(["progress", id], { summary: "thread not loaded", nextStep: title });
    const { revision } = show(id);
    writeFileSync(join(git.worktree, markerName), title);
    runtimeTransaction(project, entries => {
      entries.push({
        id: randomUUID(), owner: 0, kind: "queue", task: id, revision,
        newThread: "missing", automaticContinuation: true, quotaPaused: true,
        continuation: { afterDisconnect: true },
      });
    });
    return { success: { id, title, cwd: git.worktree, previous, revision } };
  }
  if (reviewReturn) {
    return {
      snapshot: sourceSnapshot(),
      returned: [
        reviewed("late", "Доработка после позднего подтверждения"),
        reviewed("timeout", "Доработка после тайм-аута перед отправкой"),
        reviewed("empty", "Доработка после хода без выполнения"),
        reviewed("unavailable", "Доработка с недоступной историей"),
        reviewed("failure", "Доработка после окончательного отказа"),
        reviewed("paused", "Ручная остановка ожидающей доработки"),
        reviewed("busy-chat", "Доработка после освобождения чата"),
      ],
    };
  }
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
const cases = new Map((state.returned ?? [success, failure, restored]).filter(Boolean).map(testCase => [testCase.id, testCase]));

function fixtureHistory(testCase, phase, signal) {
  return async (method, params) => {
    signal?.throwIfAborted();
    assert.equal(params.threadId, testCase.threadId);
    if (phase === "history unavailable") throw new Error(unavailableReason);
    if (method === "thread/read" || method === "thread/resume") {
      return { thread: { id: testCase.threadId, status: { type: phase === "active" ? "active" : "idle" } } };
    }
    assert.equal(method, "thread/turns/list");
    const items = phase === "no items" ? [] : [{ type: "userMessage", clientId: testCase.starts[0].clientId }];
    return { data: phase === "missing" ? [] : [{
      id: testCase.starts[0].turnId, status: phase === "active" ? "inProgress" : "interrupted",
      completedAt: phase === "active" ? null : Date.now(), itemsView: "full", items,
    }] };
  };
}

globalThis.retryFixtureRecovery = async (_profile, board, reference, signal, observe, crashed, allowActive) => {
  assert.equal(board, project);
  assert.equal(allowActive, true);
  const testCase = state.returned.find(candidate => candidate.threadId === reference.threadId);
  assert.ok(testCase, "Unexpected recovery " + reference.threadId);
  assert.equal(reference.clientId, testCase.starts[0]?.clientId);
  let phase = restart ? "active" : "missing";
  if (testCase.scenario === "unavailable") phase = "history unavailable";
  if (testCase.scenario === "empty") {
    assert.equal(reference.turnId, testCase.starts[0].turnId);
    phase = testCase.fullHistory ? "complete" : "no items";
  }
  const verdict = await confirmExecutorTurn(fixtureHistory(testCase, phase, signal), reference, signal, observe, crashed, allowActive);
  console.log(testCase.scenario + ": confirmed " + verdict);
  return verdict;
};

async function launchReturned(testCase, task, pending, onTurnRequest, signal) {
  assert.equal(task.feedback, feedback);
  if (testCase.scenario === "failure") throw new Error(stableFailure);
  if (testCase.scenario === "timeout" && !testCase.timedOut) {
    testCase.timedOut = true;
    console.log("timeout: confirmed failure before dispatch");
    throw Object.assign(new Error("Codex did not start the task in time."), { code: "CODEX_START_TIMEOUT" });
  }
  if (testCase.scenario === "late" && restart) {
    const previous = await findQueuedTurn(fixtureHistory(testCase, "active", signal), task.codexThreadId, pending);
    assert.equal(previous.id, testCase.starts[0].turnId);
    assert.equal(previous.items[0].clientId, testCase.starts[0].clientId);
    onTurnRequest({ threadId: task.codexThreadId, clientId: pending.clientId, turnId: previous.id });
    pending.accepted(previous.id);
    testCase.observations.push(previous.id);
    const completion = new Promise(resolve => {
      testCase.finish = () => {
        completeReturned(testCase);
        resolve();
      };
    });
    return { threadId: task.codexThreadId, recovered: true, interrupt() {}, completion };
  }
  const reference = { clientId: pending.clientId, turnId: randomUUID() };
  testCase.starts.push(reference);
  console.log(testCase.scenario + ": dispatched request " + testCase.starts.length);
  onTurnRequest({ threadId: task.codexThreadId, clientId: reference.clientId });
  if (testCase.scenario === "empty" && testCase.starts.length === 1) {
    onTurnRequest({ threadId: task.codexThreadId, ...reference });
    pending.accepted(reference.turnId);
    throw Object.assign(new Error(unknownReason), { code: "CODEX_START_UNCONFIRMED" });
  }
  if (["late", "unavailable", "paused"].includes(testCase.scenario)) {
    throw Object.assign(new Error(unknownReason), { code: "CODEX_START_UNCONFIRMED" });
  }
  pending.accepted(reference.turnId);
  const completion = delay(0).then(() => completeReturned(testCase));
  return { threadId: task.codexThreadId, interrupt() {}, completion };
}

globalThis.retryFixtureProvider = async (_client, board, cwd, task, _activity, _usage, signal, beforeTurn,
  _profile, _thread, _mustUseThread, _steer, _linkBeforeTools, _recover, onTurnRequest) => {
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
  if (expected.scenario === "busy-chat") {
    assert.ok(task.requireIdleSavedChat);
    expected.chatChecks = (expected.chatChecks ?? 0) + 1;
    if (!expected.chatIdle) {
      throw Object.assign(new Error("The previous Codex turn is still active."), { code: "CODEX_THREAD_BUSY" });
    }
  }
  const threadId = task.codexThreadId ?? randomUUID();
  const pending = await beforeTurn(threadId, !task.codexThreadId);
  assert.ok(pending, "The deferred launch has a persisted turn request");
  if (reviewReturn) return launchReturned(expected, task, pending, onTurnRequest, signal);
  const turn = { threadId, clientId: pending.clientId };
  onTurnRequest(turn);
  onTurnRequest({ ...turn, turnId: randomUUID() });
  starts.push(task.id);
  if (task.id === failure?.id) {
    return {
      threadId, interrupt() {},
      completion: Promise.resolve({ reason: stableFailure, routingDiscoveryFailure: true }),
    };
  }
  rmSync(change);
  const result = submit(task.id);
  assert.equal(result.status, "review");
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
  .replace("missingCodexThread, preflightTimeoutCode, startCodexRun,", "missingCodexThread, preflightTimeoutCode,")
  .replace("readDraftDiscussion, readExecutorRecovery, readLastTaskTurn", "readDraftDiscussion, readLastTaskTurn")
  .replace('from "markdown-it"', "from " + JSON.stringify(import.meta.resolve("markdown-it")))
  .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
  .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href));
const entry = join(scratch, "queued-executor-retry-main.mjs");
writeFileSync(entry, transformSync(source + `
const configuredCodex = async () => ({});
async function readCodexLimits() {
  return {
    provider: "Codex", state: "ready", observedAt: Date.now(),
    windows: [{ name: "Codex", remaining: globalThis.executorLimit ? 0 : 80, resetsAt: globalThis.executorLimit }],
  };
}
const startCodexRun = globalThis.retryFixtureProvider;
const readExecutorRecovery = globalThis.retryFixtureRecovery;
globalThis.retryFixture = { createWindow, reserveAgent, refreshQuota, readProviderLimits };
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

function waitStatus(window, id, status, timeout) {
  return until(async () =>
    (await frame(window))?.board?.tasks.find(task => task.id === id)?.status === status, status + " " + id, timeout);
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
  await waitStatus(first, failure.id, "blocked", 90000).catch(async error => {
    const current = await frame(first);
    console.error(show(failure.id), requests(failure.id), starts, current.routingRetries);
    throw error;
  });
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
  await waitStatus(window, restored.id, "review", 90000).catch(async error => {
    const current = await frame(window);
    console.error(show(restored.id), requests(restored.id), starts, current.routingRetries);
    throw error;
  });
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
    "Git HEAD проверенной рабочей копии — " + state.snapshot.base + ". SHA-256 по UTF-8 с нормализованными LF:",
    "",
    ...state.snapshot.hashes.map(line => "    " + line),
    "",
  ];
  writeFileSync(join(artifacts, "queued-retry-report.md"), report.join("\n"));
  console.log("PASS restart ran the retained request exactly once with automation off");
}

async function run() {
  if (quotaScenario) {
    globalThis.executorLimit = Date.now() + 3600000;
  }
  require(entry);
  const window = await until(async () => {
    const [first] = BrowserWindow.getAllWindows();
    return first && (await frame(first))?.board && first;
  }, "first board window");
  window.setContentSize(1440, 900);
  window.webContents.setZoomFactor(1);
  window.webContents.setBackgroundThrottling(false);
  if (quotaScenario) {
    await checkQuota(window);
  } else if (reviewReturn) {
    await checkReviewReturn(window);
  } else if (restart) {
    await checkRestart(window);
  } else {
    await checkQueue(window);
  }
}

async function checkQuota(window) {
  await waiting(window, success.id);
  await until(() => evaluate(window, `(() => {
    const pause = document.querySelector(".task-card .task-budget-pause");
    return pause?.checkVisibility() && pause.title.includes(shortDate(${globalThis.executorLimit})) &&
      !pause.title.includes("thread not loaded") && pause.getAttribute("aria-label") === pause.title;
  })()`), "pause with reset time");
  assert.deepEqual(await evaluate(window, "[innerWidth, innerHeight]"), [1440, 900]);
  assert.equal(show(success.id).revision, success.revision);
  assert.equal(requests(success.id)[0].newThread, "missing");
  assert.deepEqual(starts, []);
  await window.webContents.capturePage();
  await delay(200);
  const image = await window.webContents.capturePage();
  assert.ok(!image.isEmpty());
  writeFileSync(join(artifacts, "executor-quota.png"), image.toPNG());
  globalThis.executorLimit = undefined;
  globalThis.retryFixture.readProviderLimits.invalidate();
  await globalThis.retryFixture.refreshQuota();
  await waitStatus(window, success.id, "review", 90000).catch(error => {
    console.error(show(success.id).blocked, requests(success.id), starts);
    throw error;
  });
  await assertExecutorsReleased();
  assert.deepEqual(starts, [success.id]);
  const result = show(success.id);
  assert.equal(result.git.worktree, success.cwd);
  assert.ok(result.codexThreadId && result.codexThreadId !== success.previous);
  console.log("PASS executor quota and fresh session in original worktree", image.getSize());
}

function savedReturn(testCase) {
  const card = cli(["show", testCase.id], { historyLimit: 20 });
  assert.equal(card.codexThreadId, testCase.threadId);
  assert.equal(card.git.worktree, testCase.cwd);
  assert.equal(card.history.filter(event => event.action === "request-changes" && event.text === feedback).length, 1);
  return card;
}

async function checkReviewReturn(first) {
  const [late, timeout, empty, unavailable, failure, paused, busyChat] = state.returned;
  const second = globalThis.retryFixture.createWindow([project], project).window;
  await until(async () => (await frame(second))?.board, "second board window");
  if (!restart) {
    const hold = await until(() => globalThis.retryFixture.reserveAgent(project, "executor", "fixture-occupied"),
      "hold one slot before review returns");
    returnForReview(late);
    returnForReview(paused);
    const returned = show(late.id);
    cli(["update", late.id], { revision: returned.revision, priority: "urgent" });
    assert.equal(show(late.id).reviewReturn, returned.reviewReturn);
    await openCard(second, paused.id);
    await click(second, "#task-stop-waiting");
    await until(() => requests(paused.id).length === 0, "manual stop cleared the queued launch");
    assert.equal(paused.starts.length, 0);
    hold();

    const waiting = async window => until(async () => {
      const reason = (await frame(window))?.routingRetries?.[late.id]?.reason;
      return reason && (reason.includes(unknownReason) || reason.includes("Codex has not confirmed the queued turn in history.")) && reason;
    }, "retained reason for unconfirmed launch", 120_000);
    try {
      await Promise.all([waiting(first), waiting(second)]);
    } catch (error) {
      const card = show(late.id);
      console.error("Review return at timeout", {
        status: card.status, blocked: card.blocked, starts: late.starts,
        requests: requests(late.id), retry: (await frame(first))?.routingRetries?.[late.id],
      });
      throw error;
    }
    await openCard(first, late.id);
    const reason = await waiting(first);
    const detail = reason.split("\n\n").at(-1);
    const label = await until(() => evaluate(first, `(() => {
      const label = document.querySelector("#task-agent-run");
      if (!label?.checkVisibility() || !label.innerText.includes(${JSON.stringify(detail)})) return null;
      return { text: label.innerText.trim(), width: innerWidth, height: innerHeight };
    })()`), "card reason visible");
    assert.equal(label.width, 1440);
    assert.equal(label.height, 900);
    await first.webContents.capturePage();
    const image = await first.webContents.capturePage();
    assert.equal(image.isEmpty(), false);
    assert.deepEqual(image.getSize(), { width: 1440, height: 900 });
    writeFileSync(join(artifacts, "review-return-waiting.png"), image.toPNG());
    state.viewport = label;
    const [request] = requests(late.id);
    assert.ok(request.reviewReturn);
    assert.equal(request.turnRequest.clientId, late.starts[0].clientId);
    assert.equal(savedReturn(late).status, "in_progress");
    assert.equal(late.starts.length, 1);
    runtimeTransaction(project, entries => {
      const queued = entries.find(entry => entry.kind === "queue" && entry.task === late.id);
      queued.turnRecovery.notBefore = Date.now() + 5_000;
    });
    writeFileSync(statePath, JSON.stringify(state));
    console.log("PASS retaining the request and its reason in two windows before restarting Electron");
    return;
  }

  await until(() => late.observations.length === 1, "observation of the original turn after restart", 120_000);
  assert.equal(late.observations[0], late.starts[0].turnId);
  assert.equal(late.starts.length, 1);
  assert.equal(savedReturn(late).status, "in_progress");
  await until(async () => (await frame(second))?.runningTasks.includes(late.id), "restored activity in second window");
  console.log("PASS observing the original turn in both windows after restart");
  for (const testCase of [failure, timeout, empty, unavailable, busyChat]) returnForReview(testCase);
  late.finish();

  const busyRequest = await until(() => requests(busyChat.id).find(entry => entry.writerRetryReason === "CODEX_THREAD_BUSY"),
    "active chat kept the review return waiting", 120_000);
  assert.ok(busyRequest.reviewReturn);
  assert.ok(busyRequest.writerRetryAt > 0);
  assert.equal(busyRequest.turnRequest, undefined);
  assert.equal(busyChat.starts.length, 0);
  await waitStatus(first, busyChat.id, "in_progress");
  busyChat.chatIdle = true;

  const unfinishedHistory = await until(() => requests(empty.id).find(entry =>
    entry.turnRecovery?.reason === missingOriginReason), "terminal turn with no items kept its request", 120_000);
  assert.ok(unfinishedHistory.reviewReturn);
  assert.deepEqual(unfinishedHistory.turnRequest, { threadId: empty.threadId, ...empty.starts[0] });
  assert.equal(empty.starts.length, 1);
  await waitStatus(first, empty.id, "in_progress");
  await until(async () => (await frame(first))?.routingRetries?.[empty.id]?.reason.includes(missingOriginReason),
    "card explains why the terminal turn is still waiting");
  empty.fullHistory = true;
  runtimeTransaction(project, entries => {
    const request = entries.find(entry => entry.kind === "queue" && entry.task === empty.id);
    assert.ok(request.turnRecovery);
    request.turnRecovery.notBefore = 0;
  });

  for (const [testCase, expected] of [[late, "review"], [timeout, "review"], [empty, "review"],
    [busyChat, "review"], [failure, "blocked"]]) {
    try {
      await waitStatus(first, testCase.id, expected, 240_000);
    } catch (error) {
      const card = show(testCase.id);
      console.error(testCase.scenario + " at timeout", {
        status: card.status, blocked: card.blocked, starts: testCase.starts, requests: requests(testCase.id),
        retry: (await frame(first))?.routingRetries?.[testCase.id],
      });
      throw error;
    }
  }
  await assertExecutorsReleased();
  console.log("PASS completed the confirmed retries and saved the permanent refusal");

  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.starts.length, 1);
  assert.ok(busyChat.chatChecks >= 2);
  assert.equal(busyChat.starts.length, 1);
  assert.equal(requests(busyChat.id).length, 0);
  assert.equal(empty.starts.length, 2);
  assert.notEqual(empty.starts[0].clientId, empty.starts[1].clientId);
  assert.equal(failure.starts.length, 0);
  assert.equal(savedReturn(failure).blocked.reason, stableFailure);
  for (const testCase of [late, timeout, empty, unavailable, paused, busyChat]) savedReturn(testCase);
  assert.equal(paused.starts.length, 0);
  assert.equal(requests(paused.id).length, 0);
  for (let attempt = 0; attempt < 4; attempt++) {
    const previous = await until(() => requests(unavailable.id).find(entry => entry.turnRecovery?.reason?.includes(unavailableReason)),
      "recorded unconfirmed outcome");
    if (previous.turnRecovery.attempts > 3) break;
    runtimeTransaction(project, entries => {
      const request = entries.find(entry => entry.kind === "queue" && entry.task === unavailable.id);
      request.turnRecovery.notBefore = 0;
    });
    await until(() => requests(unavailable.id).some(entry => entry.turnRecovery?.attempts > previous.turnRecovery.attempts),
      "retry persisted turn confirmation");
    await assertExecutorsReleased();
  }
  const unknown = await until(async () => {
    const activity = (await frame(first))?.routingRetries?.[unavailable.id];
    return activity?.exhausted && activity;
  }, "exhausted recovery in the card");
  assert.match(unknown.reason, new RegExp(unavailableReason));
  assert.equal(savedReturn(unavailable).status, "in_progress");
  assert.equal(unavailable.starts.length, 1);
  assert.equal(requests(unavailable.id)[0].turnRequest.clientId, unavailable.starts[0].clientId);
  assert.equal(late.starts.length, 1);
  assert.deepEqual(sourceSnapshot(), state.snapshot);
  const report = [
    "# Восстановление запуска после возврата с ревью",
    "",
    "Команда: node scripts/check-queued-executor-retry.mjs --review-return --artifacts .tasks/qa/T-0479",
    "",
    `${process.platform} ${process.arch} ${process.getSystemVersion()}; Electron ${process.versions.electron}; Chromium ${process.versions.chrome}; Node Electron ${process.versions.node}; Node хоста ${execFileSync(node, ["--version"], { encoding: "utf8", windowsHide: true }).trim()}.`,
    "",
    `- До перезапуска оба окна показали причину ожидания. Снимок ${state.viewport.width}×${state.viewport.height} PNG, масштаб 1. Причина в карточке: «${state.viewport.text}».`,
    `- После позднего подтверждения и перезапуска восстановлено наблюдение за ходом ${late.observations[0]}. Запрос ${late.starts[0].clientId} сервер получил один раз. Изменение приоритета сохранило возврат. Прежний ход завершён, карточка снова на ревью.`,
    "- Тайм-аут до отправки: один фактически отправленный ход.",
    `- Активный чат: карточка в работе, запрос на доработку в очереди, отправок нет. После перехода чата в idle: ${busyChat.starts.length} автоматическая отправка, выполнено ${busyChat.chatChecks} проверок состояния чата.`,
    `- Терминальный ход ${unfinishedHistory.turnRequest.turnId} с items: []: прежний clientId сохранён, повторной отправки нет. Причина: «${unfinishedHistory.turnRecovery.reason}». После получения исходного userMessage из полной истории без действий исполнителя выполнена одна новая отправка с другим clientId.`,
    `- История недоступна: ${unavailable.starts.length} отправленный ход, запрос остался на диске с прежним clientId и причиной «${unknown.reason}» после исчерпания проверок.`,
    "- Окончательный отказ записан в карточку. Другие карточки автоматически прошли очередь. Ручная остановка сняла ожидающий запуск до отправки. В каждом сценарии сохранены чат, замечания и worktree. Слоты освобождены.",
    "",
    "Главный процесс, IPC, renderer, CLI возврата и запуска, Git worktree и обработка истории работают штатно. Фикстура управляет RPC-историей, ответом запуска и лимитами. После выполнения фикстура сохраняет переход на ревью через хранилище доски. Ускорено ожидание повторных чтений при недоступной истории. Живой провайдер не подключался.",
    "",
    "Git HEAD проверенной рабочей копии — " + state.snapshot.base + ". SHA-256 по UTF-8 с нормализованными LF:",
    "",
    ...state.snapshot.hashes.map(line => "    " + line),
    "",
  ];
  writeFileSync(join(artifacts, "review-return-report.md"), report.join("\n"));
  console.log("PASS restored observation, definitive retry and failure, and retained unconfirmed outcome");
}

function returnForReview(testCase) {
  const current = show(testCase.id);
  const returned = cli(["request-changes", testCase.id, "--compact"], {
    revision: current.revision, actor: "user", reason: feedback,
  });
  assert.equal(returned.status, "in_progress");
  assert.equal(requests(testCase.id).length, 1);
}

run().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
