// Real Electron, board storage, IPC and scheduler with deterministic provider boundaries.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { initializeBoard, locateBoard, onBoard, readBoardSettings } from "../src/cli/storage.ts";
import { registerRuntime, runtimeEntries } from "../src/desktop/board-runtime.ts";
import { boardTurnNeedsInterruptionNotice } from "../src/desktop/codex-chat.ts";
import { sendGoalMessage } from "../src/desktop/manager-history.ts";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const busyReserve = process.argv.includes("--reserve-busy-slots");
const draftReserve = process.argv.includes("--reserve-confirmation-only");
const dispatcherFixture = busyReserve || draftReserve;
const baseIndex = dispatcherFixture ? process.argv.indexOf("--base-ref") : -1;
const reserveBase = baseIndex < 0 ? undefined : process.argv[baseIndex + 1];
if (baseIndex >= 0) assert.match(reserveBase ?? "", /^[0-9a-f]{40}$/i, "Pass a full Git commit after --base-ref.");
const phases = reserveBase ? [[]] : [[], ["--restart"]];
const recoveryCases = ["waiting", "mismatch", "recover", "used"];
const recoveryCase = recoveryCases.find(name => process.argv.includes("--" + name));
if (busyReserve && !reserveBase) {
  phases.push(["--restart", "--retry-checked"]);
  for (const name of recoveryCases) {
    phases.push(["--restart", "--" + name]);
  }
}
const { scratch: runScratch, artifacts, keepArtifacts } = await electronCheck(
  import.meta.url, "iterative-goal", dispatcherFixture ? 300_000 : 150_000, phases,
);
const scratch = draftReserve ? join(runScratch, "reserve-confirmation") : runScratch;
const require = createRequire(import.meta.url);
const { app, BrowserWindow, dialog } = require("electron");
const { transformSync } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const project = join(scratch, "board");
const binding = join(project, ".tasks", "manager-dialog.json");
const iterationFile = join(project, ".tasks", "iterative-goal.json");
const launches = join(scratch, "launches.jsonl");
const failures = join(scratch, "start-failures.jsonl");
const executorLaunches = join(scratch, "executor-launches.jsonl");
const observations = join(scratch, "observations.md");
const profile = join(scratch, "profile");
const restarted = process.argv.includes("--restart");
const idsFile = join(scratch, "ids.json");
const objective = "Пополнить очередь экспериментальной доски";
const firstFinal = "Подготовил одну карточку. Следующий шаг — проверить зависимость.";
const checkpoint = "Проверка зависимости завершена. Для запуска нужно дождаться её результата.";
const secondFinal = "Пополнение пока невозможно. Следующая проверка — при изменении очереди.";
const completedReport = "Цель достигнута, очередь проверена.";
const goalQuestion = "Вопрос от карточки цели";
const ordinaryQuestion = "Вопрос от карточки вне цели";
const ownerInstruction = "Указание владельца активной цели";
const label = "Авторежим";
const hint = "Нужна активная цель";
const trigger = "#status-auto-mode";
const panel = "#auto-mode-panel";
const auto = "#auto-mode-switch";
const iterativeHint = "#iterative-goal-hint";
let ids;
let window;
let fixtureCli;
let busyLocation;
const releaseExecutors = [];

function cliReply(args, input) {
  const [command, ...positionals] = args.filter(arg => arg !== "--compact");
  try {
    const location = busyLocation ?? locateBoard(project, command === "init");
    if (busyReserve) {
      busyLocation = location;
    }
    const compact = args.includes("--compact");
    if (command === "init") return { ok: true, data: initializeBoard(location, () => null) };
    if (command === "start") return { ok: true, data: fixtureCli.startTask(location, positionals[0], input ?? {}, compact) };
    if (command === "settings" && input === undefined) return { ok: true, data: readBoardSettings(location) };
    if (command === "show") return { ok: true, data: onBoard(location, store => store.card(positionals[0])) };
    const data = onBoard(location, (store, lockWaitMs) => fixtureCli.run(
      store, command, positionals[0], positionals[1], input ?? {}, { compact }, lockWaitMs,
    ));
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: { code: error.code, message: error.message } };
  }
}

function cli(args, input) {
  const reply = cliReply(args, input);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
}

function createReady(title, fields = {}) {
  const draft = cli(["create"], plannedDraft({ title, tags: ["QA"], ...fields }));
  confirmFixtureDraft(project, draft.id);
  cli(["approve", draft.id]);
  return draft.id;
}

function createReserveDraft(title, fields = {}) {
  return cli(["create"], plannedDraft({ title, tags: ["QA"], actor: "manager", managerGoalId: ids.goal, ...fields })).id;
}

function replyToReserveDraft(id, text, fields) {
  const commands = ["chat", id];
  const draft = cli(commands, { text: "Проверь текущую формулировку.", model: "fixture", effort: "low" });
  const input = {
    text,
    actor: "agent",
    model: "fixture",
    effort: "low",
    replyTo: draft.history.length - 1,
    revision: draft.revision,
    ...fields,
  };
  return { task: cli(commands, input), input };
}

function confirmReserveDraft(id, repeat = false) {
  const { task, input } = replyToReserveDraft(id, "Черновик готов к утверждению.", {
    awaitingAnswer: false,
    confirmsDraft: true,
  });
  assert.equal(task.status, "draft");
  assert.equal(task.draftConfirmed, true);
  if (repeat) {
    assert.equal(cliReply(["chat", id], input).error?.code, "CHAT_CHANGED");
  }
}

function initializeDraftReserve() {
  ids.named = createReserveDraft("Черновик из следующего шага", { managerGoalId: undefined });
  ids.alternative = createReserveDraft("Независимая замена");
  ids.required = createReserveDraft("Обязательная карточка следующего шага");
  ids.rejected = createReserveDraft("Замена для обязательной карточки");
  writeGoal("active");
  cli(["settings"], { iterativeGoal: ids.goal });
  writeFileSync(iterationFile, JSON.stringify({
    goalId: ids.goal,
    questions: [],
    waitFor: "[2,[],[]]",
    freeExecutorSlots: 1,
    reserveAttempt: "retry-used",
    step: "Резерв 0 из 2. Утвердить #" + ids.named + " после подтверждения разбора.",
    lastRun: [{ kind: "reserve", ready: 0, target: 2, freeExecutorSlots: 1 }],
  }));
}

function occupyExecutor(id) {
  const release = registerRuntime(project, { kind: "slot", role: "executor", task: id });
  assert.ok(release);
  releaseExecutors.push(release);
}

globalThis.fixtureExecutor = async (cwd, id, _message, _recovery, revision, _continuation, scheduled,
  _override, _manual, autoMode) => {
  assert.equal(cwd, project);
  assert.equal(scheduled, false);
  assert.equal(autoMode, true);
  const previousLaunches = records(executorLaunches);
  appendFileSync(executorLaunches, JSON.stringify({ id, autoMode }) + "\n");
  assert.equal(id, ids.named, "Only the named card may reach execution with one free slot.");
  assert.deepEqual(previousLaunches, []);
  assert.equal(runtimeEntries(project).filter(entry => entry.kind === "slot" && entry.role === "executor").length, 0);
  cli(["start", id], { revision });
  occupyExecutor(id);
  return { ok: true };
};

function writeGoal(status) {
  writeFileSync(binding, JSON.stringify({
    provider: "codex",
    id: ids.thread,
    goalId: ids.goal,
    history: "local",
    goal: { objective, status },
  }));
}

function log(message) {
  console.log("PASS " + message);
  appendFileSync(observations, "- " + message + "\n");
}

function count() {
  return records(launches).length;
}

function records(path) {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
}

function failureRecords() {
  if (!existsSync(failures)) return [];
  return readFileSync(failures, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

function refuseOnce(reason) {
  if (failureRecords().some(entry => entry.reason === reason)) return false;
  appendFileSync(failures, JSON.stringify({ reason, at: Date.now() }) + "\n");
  return true;
}

async function until(test, description) {
  const deadline = Date.now() + (dispatcherFixture ? 75_000 : 25_000);
  while (Date.now() < deadline) {
    const value = await test();
    if (value) return value;
    await delay(40);
  }
  throw new Error("Timed out waiting for " + description);
}

async function settled(expected, description) {
  try {
    await until(() => {
      const managerBusy = runtimeEntries(project).some(entry => entry.task === "manager:context");
      if (managerBusy) return false;
      if (count() === expected) return true;
      if (dispatcherFixture && globalThis.fixtureQueueIdle(project)) globalThis.fixtureQueuePass(project);
      return false;
    }, description);
  } catch (error) {
    if (dispatcherFixture) {
      console.error("Expected attempts:", expected, "Actual:", count());
      console.error("Saved iteration:", readFileSync(iterationFile, "utf8"));
    }
    throw error;
  }
}

async function unchanged(expected, description) {
  if (dispatcherFixture) {
    for (let pass = 0; pass < 2; pass++) {
      await until(() => globalThis.fixtureQueueIdle(project), "idle automatic dispatcher");
      globalThis.fixtureQueuePass(project);
      await until(() => globalThis.fixtureQueueIdle(project) &&
        !runtimeEntries(project).some(entry => entry.task === "manager:context"), "completed automatic pass");
    }
  } else {
    await delay(2300);
  }
  assert.equal(count(), expected, description);
}

async function retried(expected, reason) {
  await until(() => failureRecords().some(entry => entry.reason === reason), reason);
  const failure = failureRecords().find(entry => entry.reason === reason);
  assert.equal(count(), expected - 1, "Failure must not start a turn.");
  await settled(expected, "retry after " + reason);
  const last = readFileSync(launches, "utf8").trim().split("\n").at(-1);
  assert.ok(JSON.parse(last).at - failure.at >= 4900, "Retry began before the provider cooldown.");
  assert.equal(failureRecords().filter(entry => entry.reason === reason).length, 1);
}

const evaluate = expression => window.webContents.executeJavaScript(expression);
const read = (selector, expression) => evaluate("document.querySelector(" + JSON.stringify(selector) + ")" + expression);

async function click(selector) {
  window.webContents.focus();
  const point = await until(() => evaluate(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    const bounds = target.getBoundingClientRect();
    const x = Math.round(bounds.x + bounds.width / 2);
    const y = Math.round(bounds.y + bounds.height / 2);
    return target.contains(document.elementFromPoint(x, y)) && { x, y };
  })()`), "click target " + selector);
  for (const type of ["mouseDown", "mouseUp"]) {
    window.webContents.sendInputEvent({ type, button: "left", clickCount: 1, ...point });
  }
}

async function key(selector, keyCode) {
  window.webContents.focus();
  await read(selector, ".focus()");
  const events = keyCode === "Escape" ? ["keyDown", "keyUp"] : ["keyDown", "char", "keyUp"];
  for (const type of events) window.webContents.sendInputEvent({ type, keyCode });
}

const panelOpen = () => read(panel, ".matches(':popover-open')");
const hintText = () => read(iterativeHint, ".textContent.trim()");

async function capture(name) {
  await until(() => read(".board-chat", "?.checkVisibility({ opacityProperty: true }) && getComputedStyle(document.querySelector('.board-chat')).opacity === '1'"),
    "goal activity has finished opening");
  await evaluate(`Array.from(document.querySelectorAll(".board-work-timeline *"))
    .findLast(entry => entry.textContent.trim() === ${JSON.stringify(firstFinal)})
    .scrollIntoView({ block: "center", behavior: "instant" })`);
  await evaluate("document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))");
  const image = await window.webContents.capturePage();
  assert.deepEqual(image.getSize(), { width: 1280, height: 900 });
  const bytes = image.toPNG();
  assert.ok(bytes.length < 4 * 1024 * 1024);
  writeFileSync(join(artifacts, name), bytes);
}

function loadFixtureCli() {
  const url = new URL("../src/cli/main.ts", import.meta.url);
  const source = readFileSync(url, "utf8");
  const entry = "void main().catch(fail);";
  assert.ok(source.includes(entry));
  const module = source.replace(entry, "")
    .replaceAll("import.meta.url", JSON.stringify(url.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, url).href))
    .concat("\nexport { run, startTask };\n");
  const path = join(scratch, "cli-under-test.mjs");
  writeFileSync(path, transformSync(module, { loader: "ts", format: "esm" }).code);
  fixtureCli = require(path);
}

function prepare() {
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  if (draftReserve && !restarted) mkdirSync(scratch);
  if (busyReserve && restarted) {
    fixtureCli = require(join(scratch, "cli-under-test.mjs"));
  } else {
    loadFixtureCli();
  }
  if (!restarted) {
    mkdirSync(project);
    cli(["init"], { git: false });
    cli(["settings"], { autoMode: false, reviewMode: "reviewer", taskLimits: { executor: draftReserve ? 1 : 2, reviewer: 2 } });
    cli(["tag", "ensure"], { name: "QA", color: "#5B8DEF" });
    const goal = randomUUID();
    ids = { thread: randomUUID(), goal };
    if (draftReserve) {
      initializeDraftReserve();
    } else {
      // Busy slots need real task starts, but no Git branches or worktrees.
      const directory = busyReserve ? { workingDirectory: project } : {};
      ids.dependency = createReady("Незавершённая зависимость", { ...directory, managerGoalId: goal, actor: "manager" });
      cli(["start", ids.dependency]);
      ids.ordinary = createReady("Карточка вне цели ожидает запуска", directory);
      cli(["start", ids.ordinary], { actor: "user", queueExecutor: true });
    }
    if (busyReserve) {
      ids.ready = [];
      ids.recurring = ["Первое", "Второе"].map(name => createReady(name + " расписание", { schedule: { everyMinutes: 1 } }));
      writeGoal("active");
      cli(["settings"], { iterativeGoal: goal });
      writeFileSync(iterationFile, JSON.stringify({ goalId: goal, questions: [], waitFor: "[4,[],[]]", freeExecutorSlots: 0 }));
    } else if (!draftReserve) {
      ids.ready = ["Первая", "Вторая", "Третья", "Четвёртая"].map(name => createReady(name + " готовая карточка"));
      ids.waiting = createReady("Карточка с зависимостью", { dependencies: [ids.dependency] });
      const held = createReady("Готовая карточка на удержании");
      cli(["auto-queue"], { revision: 0, hold: [held] });
    }
    writeFileSync(idsFile, JSON.stringify(ids));
    mkdirSync(profile);
    writeFileSync(join(profile, "appearance.json"), JSON.stringify({ language: "ru" }));
    symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"), "junction");
  } else {
    ids = JSON.parse(readFileSync(idsFile, "utf8"));
  }
  app.setPath("userData", profile);
  app.setPath("appData", join(scratch, "app-data"));
  app.commandLine.appendSwitch("force-device-scale-factor", "1");
  app.requestSingleInstanceLock = () => true;
  app.disableHardwareAcceleration();
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project] });
  app.on("web-contents-created", (_event, contents) => {
    contents.setBackgroundThrottling(false);
    contents.on("console-message", details => {
      if (details.level === "error") console.error(details.message);
    });
    contents.on("preload-error", (_event, path, error) => console.error(path, error));
  });

  const entry = join(scratch, "main-under-test.mjs");
  if (busyReserve && restarted) {
    require(entry);
    return;
  }
  const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
  const original = reserveBase
    ? execFileSync("git", ["show", reserveBase + ":src/desktop/main.ts"], { cwd: root, encoding: "utf8" })
    : readFileSync(sourceUrl, "utf8");
  let source = original
    .replace("readTaskRunHistory, replyToBoard, replyToTask, reviewWithCodex, updateBoardGoal", "readTaskRunHistory, replyToTask, reviewWithCodex")
    .replace("async function launchTask(", "async function originalLaunchTask(")
    .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href));
  assert.match(source, /async function originalLaunchTask\(/);
  assert.doesNotMatch(source, /readTaskRunHistory, replyToBoard,/);
  const cliImport = "import { callCli,";
  assert.ok(source.includes(cliImport));
  source = source.replace(cliImport, cliImport.replace("callCli,", "callCli as originalCallCli,"));
  if (dispatcherFixture) {
    const windowOptions = /(title: "AI Taskboard",\r?\n)(    \.\.\.\(customTitleBar)/;
    assert.match(source, windowOptions);
    source = source.replace(windowOptions, "$1    show: false,\n$2")
      .replace(/void recoverExecutorTempsOnStartup\(join\(app.getPath\("userData"\), "executor-temp-inventory.json"\)\);/, "");
  }
  if (busyReserve) {
    // This scenario exercises openProject and the scheduler without renderer polling.
    const navigation = "window.loadFile(fileURLToPath(html))";
    assert.ok(source.includes(navigation));
    source = source.replace(navigation, 'window.loadURL("about:blank")');
  }
  if (draftReserve) {
    const providerDispatch = "if (!quotaWait) scheduleDraftDiscussions();";
    assert.ok(source.includes(providerDispatch));
    // The test supplies draft dialogue replies through the CLI at controlled points.
    source = source.replace(providerDispatch, "");
  }
  const fixture = [
    "const callCli = async (project, args, input, options) => {",
    "  if (input === undefined && ['list', 'settings'].includes(args[0])) return globalThis.fixtureRead(args);",
    ...(draftReserve ? ['  if (args[0] === "approve") return globalThis.fixtureRead(args, input);'] : []),
    "  return originalCallCli(project, args, input, options);",
    "};",
    "const replyToBoard = (...args) => globalThis.fixtureManager(...args);",
    "const updateBoardGoal = (...args) => globalThis.fixtureControl(...args);",
    draftReserve
      ? "const launchTask = (...args) => globalThis.fixtureExecutor(...args);"
      : 'const launchTask = async () => cliFailure("EXECUTOR_LIMIT", "Execution held by QA fixture.");',
    source,
    'globalThis.fixtureGoal = project => broadcastBoardChat(project, "orchestrator-goal", {goal: readBoardThread(boardThreadPath(project)).goal});',
    "globalThis.fixtureOpen = (id, project) => openProject(windowStates.get(id).active, project);",
    "globalThis.fixtureChangeGoal = (project, kind) => changeBoardGoal(project, projectIdentity(project), { kind });",
    "globalThis.fixtureQueueIdle = project => !autoBoards.get(subscriptions.get(project))?.running;",
    "globalThis.fixtureQueuePass = project => scheduleAutoBoard(subscriptions.get(project));",
    "globalThis.fixtureAutoMode = project => Boolean(subscriptions.get(project)?.board.settings.autoMode);",
    'globalThis.fixtureExecutorSlots = project => agentSlots.entries(project).filter(entry => entry.kind === "slot" && entry.role === "executor").length;',
    "globalThis.fixtureNewWindow = () => createWindow().window;",
  ].join("\n");
  writeFileSync(entry, transformSync(fixture, { loader: "ts", format: "esm" }).code);
  require(entry);
}

globalThis.fixtureControl = async (_profile, cwd, thread, action) => {
  assert.equal(cwd, project);
  assert.equal(thread, ids.thread);
  if (action.kind === "clear") return null;
  if (dispatcherFixture && action.kind === "resume") return { objective, status: "active" };
  assert.equal(action.kind, "pause");
  return { objective, status: "paused" };
};

let nextReserveReport;

async function prepareBusyReserve(context, session, action) {
  const previousTurns = count();
  const reasons = context.reasons.filter(reason => reason.kind === "reserve");
  assert.equal(reasons.length, 1);
  assert.equal(context.target, previousTurns >= 9 ? 2 : 4);
  assert.equal(context.freeExecutorSlots, 0);
  assert.equal(context.ready, previousTurns === 2 ? 1 : 0);
  assert.equal(runtimeEntries(project).filter(entry => entry.task === "manager:context").length, 1);
  const paused = Promise.withResolvers();
  if (previousTurns === 0) {
    session.onGoalControl(async control => {
      assert.equal(control.kind, "pause");
      const goal = { objective, status: "paused" };
      session.onGoal(goal);
      paused.resolve(goal);
      return goal;
    });
  }
  session.onTurnStarting();
  appendFileSync(launches, JSON.stringify({ context, at: Date.now() }) + "\n");
  if (previousTurns === 0) {
    const goal = await paused.promise;
    if (boardTurnNeedsInterruptionNotice("interrupted", goal.status)) session.onTurnInterrupted();
    return { text: "", goalStatus: goal.status };
  }
  if ([3, 5, 6].includes(previousTurns)) {
    if (previousTurns === 3) {
      const report = await action("goal_report", { text: checkpoint });
      assert.equal(report.ok, true, JSON.stringify(report));
    }
    session.onTurnInterrupted();
    return { interrupted: true };
  }
  if (previousTurns === 4) throw new Error("Fixture: provider start response lost");
  let text = nextReserveReport;
  nextReserveReport = undefined;
  if (previousTurns === 9) {
    text = "Ждём решения владельца по T-0183.";
  } else if (previousTurns === 10) {
    text = "Проверил очередь. Не ждём ревью.";
  }
  if (text) {
    const report = await action("goal_report", { text });
    assert.equal(report.ok, true, JSON.stringify(report));
  }
  if (previousTurns >= 9 && previousTurns < 23) {
    return { text: "Ждём решения владельца по T-0183.", model: "QA fixture", goalStatus: "active" };
  }
  if (previousTurns === 7 || previousTurns === 8) {
    return { text: previousTurns === 7 ? firstFinal : checkpoint, model: "QA fixture", goalStatus: "active" };
  }
  assert.ok(previousTurns === 1 || previousTurns === 2, "Unexpected reserve attempt");
  const number = previousTurns === 1 ? 1 : 3;
  for (let index = 0; index < number; index++) {
    ids.ready.push(createReady("Независимая карточка " + (ids.ready.length + 1)));
  }
  writeFileSync(idsFile, JSON.stringify(ids));
  return { text: firstFinal, model: "QA fixture", goalStatus: "active" };
}

async function advanceDraftReserve(context, session, action) {
  const previous = count();
  appendFileSync(launches, JSON.stringify({ context, at: Date.now() }) + "\n");
  const expected = [
    { card: ids.named, reference: ids.named, ready: 0, freeExecutorSlots: 1 },
    { card: ids.alternative, reference: ids.named, ready: 0, freeExecutorSlots: 0 },
    { card: ids.required, reference: ids.required, ready: 1, freeExecutorSlots: 0 },
    { card: ids.required, reference: ids.required, ready: 1, freeExecutorSlots: 0 },
  ][previous];
  assert.ok(expected, "Unexpected reserve turn.");
  const { card, reference, ready, freeExecutorSlots } = expected;
  assert.match(context.nextStep, new RegExp(reference));
  assert.deepEqual(context.reasons, [{
    kind: "reserve",
    ready,
    target: 2,
    freeExecutorSlots,
    confirmedDrafts: [card],
  }]);
  assert.equal(runtimeEntries(project).filter(entry => entry.task === "manager:context").length, 1);
  session.onTurnStarting();
  if (previous < 2) {
    const draft = cli(["show", card, "--compact"]);
    const approval = await action("task_approve", { id: card, revision: draft.revision });
    assert.equal(approval.ok, true, JSON.stringify(approval));
    assert.equal(approval.data.status, "ready");
  }
  const step = previous === 0
    ? "Следующий шаг по #" + ids.named + " либо по независимой альтернативе."
    : "Для следующего шага обязательно дождаться #" + ids.required + ".";
  if (previous === 1) {
    const invalid = await action("goal_report", { text: "Некорректный ID.", requiredDraftId: ids.required + "x" });
    assert.equal(invalid.error?.code, "INVALID_INPUT");
    assert.equal(JSON.parse(readFileSync(iterationFile, "utf8")).requiredDraftId, undefined);
  }
  const report = await action("goal_report", {
    text: step,
    ...(previous >= 1 ? { requiredDraftId: ids.required } : {}),
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  session.onGoal({ objective, status: "active" });
  return { text: step, model: "QA fixture", goalStatus: "active" };
}

let ordinaryResumes = 0;
let ordinaryQuestions = 0;
async function fixtureManager(_profile, cwd, prompt, _images, action, _tools, instructions, _signal, session) {
  assert.equal(cwd, project);
  if (!session.iterativeGoal) {
    if (prompt.includes(ordinaryQuestion)) ordinaryQuestions++;
    if (session.resumeGoal) {
      assert.equal(session.id, ids.thread);
      ordinaryResumes++;
    }
    return { text: "Ответ проверочного провайдера", model: "QA fixture" };
  }
  assert.equal(session.id, ids.thread);
  assert.equal(session.iterativeGoal, true);
  assert.match(instructions, new RegExp(objective));
  assert.match(instructions, /next concrete step or waiting condition in the final answer/);
  assert.doesNotMatch(instructions, /Use goal_report with the next concrete step/);
  assert.ok(!prompt.includes(ordinaryQuestion));
  const context = JSON.parse(prompt.slice(prompt.indexOf("{")));
  if (busyReserve) return prepareBusyReserve(context, session, action);
  if (draftReserve) return advanceDraftReserve(context, session, action);
  const previousTurns = count();
  if (previousTurns === 0) {
    assert.equal(context.target, 4);
    assert.equal(context.ready, 3);
    assert.equal(context.freeExecutorSlots, 0);
  }
  if (count() === 0 && refuseOnce("prepare")) throw new Error("Fixture: failed to prepare provider before sending");
  if (previousTurns === 0) {
    assert.deepEqual(context.reasons.map(reason => reason.kind), ["reserve", "instructions"]);
  } else if (previousTurns === 1) {
    assert.deepEqual(context.reasons.map(reason => reason.kind), ["reserve"]);
    assert.equal(context.nextStep, firstFinal);
  } else if (previousTurns === 2) {
    assert.equal(context.nextStep, secondFinal);
  }
  assert.equal(typeof session.onTurnStarting, "function");
  assert.equal(typeof session.onTurnRejected, "function");
  if (count() === 2) assert.match(prompt, new RegExp(goalQuestion));
  session.onTurnStarting();
  if (count() === 2 && refuseOnce("rejected")) {
    session.onTurnRejected();
    throw new Error("Fixture: provider explicitly rejected starting the turn");
  }
  if (previousTurns === 3) {
    const inbox = await action("goal_inbox", {});
    assert.equal(inbox.ok, true, JSON.stringify(inbox));
    assert.ok(inbox.data.some(message => message.text === ownerInstruction));
  }
  assert.equal(runtimeEntries(project).filter(entry => entry.task === "manager:context").length, 1);
  appendFileSync(launches, JSON.stringify({ prompt, at: Date.now() }) + "\n");
  session.onGoalControl(async action => {
    assert.equal(action.kind, "complete");
    session.onGoal({ objective, status: "complete" });
  });
  session.onGoal({ objective, status: "active" });
  if (previousTurns === 0) {
    ids.refill = createReady("Карточка, подготовленная коротким ходом");
    writeFileSync(idsFile, JSON.stringify(ids));
    return { text: firstFinal, model: "QA fixture", goalStatus: "active" };
  }
  if (previousTurns === 1) {
    const report = await action("goal_report", { text: checkpoint });
    assert.equal(report.ok, true, JSON.stringify(report));
    await delay(10);
    return { text: secondFinal, model: "QA fixture", goalStatus: "active" };
  }
  if (previousTurns === 4) {
    const report = await action("goal_report", { text: completedReport, complete: true });
    assert.equal(report.ok, true, JSON.stringify(report));
    return { text: "Готово.", model: "QA fixture", goalStatus: "complete" };
  }
  return { text: "Ожидаю следующее изменение очереди.", model: "QA fixture", goalStatus: "active" };
}

globalThis.fixtureManager = async (...args) => {
  try {
    return await fixtureManager(...args);
  } catch (error) {
    if (dispatcherFixture && error.message !== "Fixture: provider start response lost") console.error(error);
    throw error;
  }
};
globalThis.fixtureRead = (args, input) => cliReply(args, input);

async function assertHistory(expected) {
  const reply = await evaluate(`window.taskboard.boardHistory(${JSON.stringify(project)}, null, "work")`);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  const events = reply.data.turns.flatMap(turn => turn.items.map(item => ({ ...item, lane: turn.lane, goalId: turn.goalId })));
  const selected = events.filter(item => expected.some(([text]) => text === item.text));
  assert.deepEqual(selected.map(({ text, lane, phase }) => ({ text, lane, phase })), expected.map(
    ([text, lane]) => ({ text, lane, phase: "final_answer" }),
  ));
  assert.ok(selected.every(item => item.goalId === ids.goal));
  assert.deepEqual(selected.map(item => item.at), selected.map(item => item.at).sort());
}

async function assertVisibleHistory(...entries) {
  const timeline = ".board-work:not([hidden]) .board-work-timeline";
  await until(async () => {
    const visible = await read(timeline, "?.innerText");
    return visible && entries.every(text => visible.includes(text));
  }, "goal activity renders saved entries");
  const visible = await read(timeline, ".innerText");
  for (const text of entries) assert.equal(visible.split(text).length - 1, 1);
  const positions = entries.map(text => visible.indexOf(text));
  assert.deepEqual(positions, positions.toSorted((a, b) => a - b));
}

function writeReport() {
  const paths = [
    "docs/reference/board.md",
    "scripts/check-iterative-goal.mjs", "scripts/electron-check.mjs", "src/cli/main.ts",
    "src/cli/manager-goal.ts", "src/desktop/auto-queue.ts", "src/desktop/codex-chat.ts",
    "src/desktop/index.html", "src/desktop/iterative-goal.ts", "src/desktop/locales/ru.json",
    "src/desktop/main.ts", "src/desktop/preload.cjs", "src/desktop/renderer.js", "src/desktop/styles.css",
  ];
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const hashes = bytes => paths.map(path => {
    const digest = createHash("sha256").update(bytes(path)).digest("hex");
    return `- \`${digest}\` \`${path}\``;
  });
  writeFileSync(join(artifacts, "goal-iteration-report.txt"), [
    "# Проверка итеративной цели",
    "",
    "Два процесса используют одну изолированную доску и профиль. Проверены реальный интерфейс Electron, IPC, команды CLI, хранилище и планировщик. Ответы модели детерминированы. Исполнительский запуск удерживается на границе диспетчера, чтобы проверять запас карточек без вызова внешнего провайдера.",
    "",
    "Профиль: " + [process.platform, process.arch, "Electron " + process.versions.electron,
      "Chromium " + process.versions.chrome, "Node " + process.versions.node].join(", ") +
      ". Viewport 1280×900, масштаб 100%, Chromium sandbox включён. Linux и macOS не запускались.",
    "",
    readFileSync(observations, "utf8").trimEnd(),
    "",
    "Команда",
    "",
    "```powershell",
    "node scripts/check-iterative-goal.mjs --artifacts .tasks/qa/T-0315",
    "```",
    "",
    "HEAD проверенной копии: " + revision + ". SHA-256 байтов checkout перед инструментированием:",
    "",
    ...hashes(path => readFileSync(join(root, path))),
    "",
    "SHA-256 исходных Git blobs (байты git cat-file blob HEAD:<path>):",
    "",
    ...hashes(path => execFileSync("git", ["cat-file", "blob", "HEAD:" + path], { cwd: root })),
    "",
  ].join("\n"), "utf8");
}

function writeDraftReserveReport() {
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const paths = new Set([
    "docs/explanation/architecture.md", "docs/reference/board.md", "scripts/check-iterative-goal.mjs", "scripts/electron-check.mjs",
    "src/cli/main.ts", "src/cli/model.ts", "src/cli/tasks.ts", "src/cli/storage.ts", "src/cli/archive.ts",
    "src/desktop/main.ts", "src/desktop/board-runtime.ts", "src/desktop/board-actions.ts",
    "src/desktop/auto-queue.ts", "src/desktop/iterative-goal.ts", "tests/fixtures/planned-draft.ts",
  ]);
  const changed = execFileSync("git", ["diff", "--name-only", "HEAD", "--"], { cwd: root, encoding: "utf8" });
  for (const path of changed.trim().split(/\r?\n/)) {
    if (path && existsSync(join(root, path))) paths.add(path);
  }
  const hashes = [...paths].sort().map(path => {
    const digest = createHash("sha256").update(readFileSync(join(root, path))).digest("hex");
    return `- \`${digest}\` \`${path}\``;
  });
  writeFileSync(join(artifacts, "T-0547-reserve.md"), [
    "# Подтверждение черновика для резерва",
    "",
    "Скрытый стенд Electron использует обезличенный снимок с резервом 0 из 2 и исчерпанным повтором. " +
      "Проверены диспетчер, хранилище, CLI и два окна. Вызовы менеджера детерминированы, утверждение вызывает task_approve, " +
      "исполнительский стенд записывает выбранную диспетчером карточку и вызывает штатный CLI start без внешнего агента.",
    "При сверке Electron2D карточка уже была завершена, а следующий шаг изменился. " +
      "Стенд воспроизводит историческое состояние из T-0547 и форму сохранённого снимка резерва.",
    "",
    "Профиль " + [process.platform, process.arch, "Electron " + process.versions.electron,
      "Chromium " + process.versions.chrome, "Node " + process.versions.node].join(", ") + ". Chromium sandbox включён.",
    "",
    readFileSync(observations, "utf8").trimEnd(),
    "",
    "Команда",
    "",
    "```powershell",
    "node scripts/check-iterative-goal.mjs --reserve-confirmation-only --artifacts .tasks/qa",
    "```",
    "",
    "Git HEAD прогона " + revision + ". SHA-256 байтов рабочей копии до инструментирования, с текущими окончаниями строк.",
    "",
    ...hashes,
    "",
  ].join("\n"), "utf8");
}

async function runDraftReserve() {
  assert.equal(window.isVisible(), false);
  if (restarted) {
    await unchanged(4, "restart preserves the reserve dispatch receipt");
    assert.equal(records(executorLaunches).length, 1);
    assert.equal(JSON.parse(readFileSync(iterationFile, "utf8")).requiredDraftId, ids.required);
    log("Перезапуск при незаполненном резерве и занятом слоте дал +0. Всего 4 хода цели, 1 выбор исполнителя.");

    cli(["settings"], { autoMode: false });
    createReady("Вторая готовая карточка для полного резерва");
    cli(["settings"], { autoMode: true });
    await until(() => globalThis.fixtureAutoMode(project), "dispatcher observes enabled autorun");
    await unchanged(4, "reserve is full before confirmation");
    reviseAndConfirmDraft(ids.required, "Проверить результат на заполненном резерве.");
    await unchanged(4, "reserve is full after confirmation");
    assert.equal(cli(["show", ids.required, "--compact"]).status, "draft");
    assert.equal(records(executorLaunches).length, 1);
    log("При полном резерве 2 из 2 подтверждение дало +0 ходов, занятый слот не получил второй запуск.");
    const reference = readFileSync(join(root, "docs/reference/board.md"), "utf8");
    assert.match(reference, /подтверждени[ея].{0,100}черновик/iu);
    assert.match(reference, /requiredDraftId/);
    assert.match(reference, /Повтор подтверждения той же редакции не запускает ещё один ход/);
    assert.match(reference, /подтверждение изменённого черновика снова даёт повод для запуска/);
    log("Справка описывает обязательную карточку через requiredDraftId и разницу между повтором прежнего и подтверждением изменённого брифа.");
    if (keepArtifacts) writeDraftReserveReport();
    return;
  }

  const secondWindow = globalThis.fixtureNewWindow();
  assert.equal(secondWindow.isVisible(), false);
  assert.equal(secondWindow.webContents.getLastWebPreferences().sandbox, true);
  await globalThis.fixtureOpen(secondWindow.webContents.id, project);

  const off = createReserveDraft("Подтверждение при выключенном авторежиме");
  confirmReserveDraft(off);
  await unchanged(0, "confirmation with autorun disabled");
  cli(["cancel", off], { reason: "Изолировать проверку выключенного авторежима." });
  writeGoal("paused");
  cli(["settings"], { autoMode: true });
  await until(() => globalThis.fixtureAutoMode(project), "dispatcher observes enabled autorun");
  const paused = createReserveDraft("Подтверждение во время ручной паузы");
  confirmReserveDraft(paused);
  await unchanged(0, "confirmation during goal pause");
  cli(["cancel", paused], { reason: "Изолировать проверку ручной паузы." });
  writeGoal("active");
  globalThis.fixtureGoal(project);
  log("Подтверждение при выключенном авторежиме и при явной паузе цели дало по 0 вызовов.");

  const owner = createReserveDraft("Черновик с открытым вопросом владельцу");
  const question = replyToReserveDraft(owner, "Какой вариант утвердить?", {
    awaitingAnswer: true,
    awaitingOwnerAnswer: true,
  });
  assert.equal(question.task.awaitingOwnerAnswer, true);
  const probe = registerRuntime(project, { kind: "slot", role: "executor", task: owner });
  assert.ok(probe);
  if (!reserveBase) {
    await until(() => globalThis.fixtureExecutorSlots(project) === 1, "dispatcher observes recovery probe");
    await unchanged(0, "recovery probe observed while holding the slot");
  }
  probe();
  assert.equal(runtimeEntries(project).some(entry => entry.kind === "executor-release"), false);
  await until(() => globalThis.fixtureExecutorSlots(project) === 0, "dispatcher observes the vacant slot");
  await unchanged(0, "owner question and transient recovery probe");
  const unrelated = createReserveDraft("Карточка вне цели", { managerGoalId: undefined });
  confirmReserveDraft(unrelated);
  await unchanged(0, "unrelated confirmation");
  log("Служебная проба без хода, открытый вопрос владельцу и подтверждение карточки вне цели дали 0 вызовов.");

  const named = cli(["show", ids.named, "--compact"]);
  assert.equal(named.managerGoalId, undefined);
  assert.equal(named.goalThreadId, undefined);
  confirmReserveDraft(ids.named, true);
  if (reserveBase) {
    await unchanged(0, "base misses both confirmation signals");
    assert.equal(count(), 1, "Base regression: the named confirmation must start one turn, observed zero.");
  }
  await settled(1, "named confirmation starts one turn");
  await until(() => {
    if (globalThis.fixtureQueueIdle(project)) globalThis.fixtureQueuePass(project);
    return records(executorLaunches).length === 1;
  }, "executor dispatcher selects the approved card");
  await until(() => globalThis.fixtureExecutorSlots(project) === 1, "dispatcher observes the occupied executor slot");
  await unchanged(1, "repeated confirmation and snapshot with two windows");
  assert.equal(cli(["show", ids.named, "--compact"]).status, "in_progress");
  log("Ссылка в следующем шаге дала +1 ход (reserve, confirmedDrafts) для черновика без привязки к цели при двух открытых окнах. " +
    "Штатное утверждение и доступный слот дали 1 выбор исполнителя. Повтор снимка дал +0.");

  confirmReserveDraft(ids.alternative);
  await settled(2, "eligible alternative starts one turn");
  await unchanged(2, "approved alternative and repeated snapshot cannot start another turn");
  assert.equal(cli(["show", ids.alternative, "--compact"]).status, "ready");
  assert.equal(records(executorLaunches).length, 1);
  log("Подтверждение альтернативы при резерве 0 из 2 дало +1 ход (reserve, confirmedDrafts). " +
    "Карточка утверждена, единственный слот занят, дополнительных выборов исполнителя и ходов цели 0.");

  assert.equal(JSON.parse(readFileSync(iterationFile, "utf8")).requiredDraftId, ids.required);
  confirmReserveDraft(ids.rejected);
  await unchanged(2, "alternative cannot replace required draft");
  assert.equal(cli(["show", ids.rejected, "--compact"]).status, "draft");
  log("Подтверждение альтернативы при обязательной карточке дало +0. Всего 2 хода цели.");
  log("Некорректный requiredDraftId отклонён без записи. Следующий вызов с допустимым ID сохранил условие.");

  confirmReserveDraft(ids.required, true);
  await settled(3, "required draft confirmation starts one turn");
  assert.equal(cli(["show", ids.required, "--compact"]).status, "draft");
  confirmReserveDraft(ids.required, true);
  await unchanged(3, "a fresh positive reply and a repeated signal for the same brief");
  log("Первое подтверждение обязательного черновика дало +1 ход. Повтор сигнала и новый положительный ответ по неизменному брифу дали +0.");

  await until(() => globalThis.fixtureQueueIdle(project), "idle dispatcher before changing the brief");
  reviseAndConfirmDraft(ids.required, "Проверить обновлённые условия карточки.");
  await settled(4, "updated brief confirmed between snapshots starts one new turn");
  await unchanged(4, "the updated briefing receipt is not repeated");
  assert.equal(cli(["show", ids.required, "--compact"]).status, "draft");
  log("Правка и повторное подтверждение того же неутверждённого черновика между снимками дали +1 ход. Повтор снимка дал +0.");
  secondWindow.destroy();
  await until(() => secondWindow.isDestroyed(), "second window disposed");
}

function reviseAndConfirmDraft(id, title) {
  const draft = cli(["show", id, "--compact"]);
  const changed = cli(["update", id], { revision: draft.revision, subtasks: [{ title }] });
  assert.equal(changed.draftConfirmed, false);
  confirmReserveDraft(id);
}

function readIteration() {
  return JSON.parse(readFileSync(iterationFile, "utf8"));
}

function prepareLegacyReceipt() {
  const snapshot = join(scratch, "completed.json");
  if (recoveryCase === "mismatch") {
    writeFileSync(snapshot, JSON.stringify(readIteration()));
  }
  const state = JSON.parse(readFileSync(snapshot, "utf8"));
  const history = join(project, ".tasks", "manager-chat", state.reserveTurn.file);
  const run = JSON.parse(readFileSync(history, "utf8"));
  const final = run.items.findLast(item => item.phase === "final_answer");
  assert.equal(final.status, "completed");
  assert.equal(final.text, state.step);
  assert.equal(state.reserveTurn.completed, true);
  delete state.reserveTurn;
  state.reserveAttempt = "started";
  if (recoveryCase === "mismatch") {
    state.lastRun.find(item => item.kind === "reserve").ready = 1;
  }
  writeFileSync(iterationFile, JSON.stringify(state));
  const time = new Date(final.at);
  utimesSync(iterationFile, time, time);
}

async function runBusyReserve() {
  assert.equal(window.isVisible(), false);
  if (recoveryCase === "waiting") {
    await unchanged(10, "current wait survives restart");
    log("После открытия с явным ожиданием +0, всего 10.");
    createReady("Новая зависимость после отчёта", { dependencies: [ids.ordinary] });
    await settled(12, "old wait and progress report allow one retry");
    await unchanged(12, "no third attempt");
    assert.equal(readIteration().reserveAttempt, "retry-used");
    log("Новый снимок, старый отчёт об ожидании, текущий отчёт о ходе работы и причина только в финале дали +2, всего 12.");
    return;
  }
  if (recoveryCase === "mismatch") {
    await unchanged(12, "inapplicable saved reason");
    log("После открытия started с неприменимым снимком +0, всего 12.");
    return;
  }
  if (recoveryCase === "recover") {
    await settled(13, "completed legacy started retries on open");
    await unchanged(13, "legacy started cannot loop");
    assert.equal(readIteration().reserveAttempt, "retry-used");
    log("После открытия прежнего started с подтверждённым финалом при резерве 0 из 2 без нового события +1, всего 13. Повторная сверка +0.");
    return;
  }
  if (restarted && !recoveryCase && !process.argv.includes("--retry-checked")) {
    await unchanged(5, "restart keeps the receipt for unknown delivery");
    log("Перезапуск с двумя занятыми слотами сохранил защиту от дублей. Вызовов +0, всего 5.");
    createReady("Третья зависимая карточка", { dependencies: [ids.ordinary] });
    await settled(7, "a confirmed interruption can retry only once");
    await unchanged(7, "retry was exhausted");
    log("После нового снимка два подтверждённых прерывания дали исходный вызов и один повтор, всего 7.");
    return;
  }
  if (restarted && !recoveryCase) {
    await unchanged(7, "restart keeps the used retry");
    log("Второй перезапуск сохранил исчерпанную попытку. Вызовов +0, всего 7.");
    createReady("Четвёртая зависимая карточка", { dependencies: [ids.ordinary] });
    await settled(9, "a finished turn without a checkpoint retries the unchanged deficit once");
    await unchanged(9, "a second finished turn cannot start an endless planning cycle");
    const finalState = JSON.parse(readFileSync(iterationFile, "utf8"));
    assert.equal(finalState.reserveAttempt, "retry-used");
    assert.equal(finalState.step, checkpoint);
    log("Два завершённых ответа без изменения резерва дали один повтор и сохранили последний отчёт. Всего 9 вызовов.");
    finalState.rules = [{ kind: "reserve", scope: "board", threshold: "fixed", value: 2 }];
    writeFileSync(iterationFile, JSON.stringify(finalState));
    await settled(10, "explicit current dependency blocks retry");
    await unchanged(10, "reported dependency");
    assert.equal(readIteration().reserveTurn.waiting, true);
    assert.equal(readIteration().reserveAttempt, "started");
    log("Два занятых слота, резерв 0 из 2. Текущий goal_report о решении владельца по T-0183 сохранил ожидание, повторов 0, всего 10.");
    return;
  }
  if (recoveryCase === "used") {
    await unchanged(13, "used retry survives another restart");
    log("Повторное открытие retry-used +0, всего 13.");
    const reports = [
      { text: "Ждём завершения CI для ветки main", waiting: true },
      { text: "T-0183 больше не заблокирована", waiting: false },
      { text: "T-0183 больше не заблокирована, но ждём CI.", waiting: true },
      { text: "Ожидание: нет", waiting: false },
      { text: "Waiting for: none", waiting: false },
      { text: "Ожидание: решения владельца по T-0183", waiting: true },
      { text: "Waiting for: CI on main", waiting: true },
    ];
    for (const { text, waiting } of reports) {
      const before = count();
      nextReserveReport = text;
      createReady("Проверить отчёт «" + text + "»", { dependencies: [ids.ordinary] });
      const expected = before + (waiting ? 1 : 2);
      await settled(expected, text);
      await unchanged(expected, text);
      assert.equal(nextReserveReport, undefined);
      const state = readIteration();
      assert.equal(state.reserveAttempt, waiting ? "started" : "retry-used", text);
      assert.equal(Boolean(state.reserveTurn.waiting), waiting, text);
      log("«" + text + "» — повторов " + (count() - before - 1) + ", всего " + count() + ".");
    }
    if (!keepArtifacts) return;
    const paths = [
      "docs/reference/board.md", "docs/explanation/architecture.md", "scripts/check-iterative-goal.mjs", "scripts/electron-check.mjs",
      "src/cli/main.ts", "src/cli/storage.ts", "src/desktop/main.ts", "src/desktop/codex-chat.ts",
      "src/desktop/iterative-goal.ts", "src/desktop/auto-queue.ts", "src/desktop/board-runtime.ts",
      "tests/board-orchestrator.test.ts", "tests/fixtures/planned-draft.ts",
    ];
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const hashes = paths.map(path => {
      const source = readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
      const digest = createHash("sha256").update(source).digest("hex");
      return digest + "  " + path;
    });
    writeFileSync(join(artifacts, "goal-reserve-busy-slots.txt"), [
      "Резерв цели при занятых слотах", "",
      [process.platform, process.arch, "Electron " + process.versions.electron, "Node " + process.versions.node].join(", "),
      "Скрытое окно с about:blank, Chromium sandbox включён. Штатное открытие через openProject. Linux и macOS не запускались.",
      "Команда: node scripts/check-iterative-goal.mjs --reserve-busy-slots --artifacts .tasks/qa",
      "Временная доска, провайдер заменён тестовым. Для восстановления Electron2D сохраняются .tasks/iterative-goal.json и .tasks/manager-chat/ исходного проекта.",
      "", readFileSync(observations, "utf8").trimEnd(), "",
      "База рабочего дерева: " + base + ". SHA-256 исходников UTF-8 с LF до инструментирования:",
      ...hashes, "",
    ].join("\n"), "utf8");
    return;
  }

  const original = JSON.parse(readFileSync(iterationFile, "utf8"));
  assert.equal(original.waitFor, "[4,[],[]]");
  assert.equal(original.freeExecutorSlots, 0);
  const board = cli(["list", "--compact"]);
  assert.deepEqual(board.tasks.filter(task => task.status === "ready").map(task => task.id).sort(), ids.recurring.toSorted());
  assert.ok(board.tasks.filter(task => ids.recurring.includes(task.id)).every(task => task.schedule));
  await unchanged(0, "autorun disabled");
  writeGoal("paused");
  cli(["settings"], { autoMode: true });
  await unchanged(0, "goal manually paused");
  writeGoal("active");
  globalThis.fixtureGoal(project);
  if (reserveBase) {
    await unchanged(0, "base reproduces the missed reserve");
    log("База " + reserveBase + ": при waitFor [4,[],[]] и двух занятых слотах вызовов 0, запас не пополнен.");
    return;
  }

  await until(() => count() === 1, "first reserve turn started");
  const pause = await globalThis.fixtureChangeGoal(project, "pause");
  assert.equal(pause.ok, true, JSON.stringify(pause));
  assert.equal(pause.data.status, "paused");
  await settled(1, "interrupted reserve turn released its context");
  await unchanged(1, "paused after the first reserve turn");
  const pausedState = JSON.parse(readFileSync(iterationFile, "utf8"));
  assert.equal(pausedState.waitFor, original.waitFor);
  assert.equal(pausedState.reserveAttempt, "retry-pending");
  const resume = await globalThis.fixtureChangeGoal(project, "resume");
  assert.equal(resume.ok, true, JSON.stringify(resume));
  assert.equal(resume.data.status, "active");
  await settled(3, "retry after manual pause and replenishment to threshold");
  await unchanged(3, "at threshold");
  assert.equal(ids.ready.length, 4);
  const replenished = cli(["list", "--compact"]).tasks.filter(task => task.status === "ready" && !task.schedule);
  assert.deepEqual(replenished.map(task => task.id).sort(), ids.ready.toSorted());
  assert.equal(runtimeEntries(project).filter(entry => entry.kind === "slot" && entry.role === "executor").length, 2);
  log("Выключенный авторежим и пауза перед первым ходом дали по 0 вызовов. Ручная пауза во время первого хода прервала подготовку и дала +0 вызовов до возобновления. На том же снимке состоялась одна попытка, затем запас вырос до 4 при двух занятых слотах. Всего 3 вызова.");

  cli(["settings"], { autoMode: false });
  for (const id of ids.ready) cli(["cancel", id], { reason: "Проверить блокировку пополнения." });
  const held = createReady("Удержанная карточка");
  const queue = cli(["auto-queue"]);
  cli(["auto-queue"], { revision: queue.revision, hold: [held] });
  createReady("Зависимая карточка", { dependencies: [ids.dependency] });
  cli(["settings"], { autoMode: true });
  await settled(4, "dependency checkpoint");
  await unchanged(4, "reported dependency keeps the receipt");
  log("Две периодические, одна удержанная и одна зависимая карточки дали запас 0. После сохранённого отчёта о зависимости и прерывания вызовов +0, всего 4.");

  createReady("Другая зависимая карточка", { dependencies: [ids.ordinary] });
  await settled(5, "unknown delivery");
  await unchanged(5, "unknown delivery keeps the receipt");
  log("Изменился состав зависимых карточек. Потеря ответа на отправку дала +0 повторов, всего 5.");
}

async function run() {
  prepare();
  if (recoveryCase === "mismatch" || recoveryCase === "recover") {
    prepareLegacyReceipt();
  }
  const occupied = draftReserve ? (restarted ? [ids.named] : []) : [ids.dependency, ids.ordinary];
  for (const task of occupied) occupyExecutor(task);
  await app.whenReady();
  window = await until(() => BrowserWindow.getAllWindows()[0], "startup window");
  if (dispatcherFixture) {
    assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
    await globalThis.fixtureOpen(window.webContents.id, project);
    return draftReserve ? runDraftReserve() : runBusyReserve();
  }
  window.setContentSize(1280, 900);
  window.webContents.focus();
  try {
    await until(async () => !window.webContents.isLoading() && await evaluate("Boolean(window.taskboard)"), "renderer bridge");
    await evaluate("window.taskboard.menuAction('open-project')");
    await until(async () => !window.webContents.isLoading() && await evaluate(
      "Boolean(window.taskboard && document.querySelector('#status-auto-mode:not([hidden])'))"), "autorun button");
  } catch (error) {
    console.error(await evaluate(`window.taskboard.bootstrap().then(frame => ({
      board: Boolean(frame.board), error: frame.error, loading: frame.loading,
      button: document.querySelector('#status-auto-mode')?.outerHTML
    }))`));
    throw error;
  }
  assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
  assert.equal(window.webContents.getZoomFactor(), 1);
  assert.equal(await evaluate("devicePixelRatio"), 1);

  if (restarted) {
    // Allow a pending retry to fire if a successful launch was not persisted.
    await delay(6200);
    assert.equal(count(), 4, "Restart must not retry handled triggers.");
    assert.deepEqual(failureRecords().map(entry => entry.reason), ["prepare", "rejected"]);
    await assertHistory([[firstFinal, "work"], [checkpoint, "notice"], [secondFinal, "work"]]);
    log("Реальный перезапуск при сохранённых условии, вопросе и указании: +0 запусков, всего 4.");
    await click("#board-draft textarea[name=request]");
    await until(async () => await read(".board-goal-status", "?.textContent") === "Цель ждёт работы",
      "visible waiting status");
    await evaluate(`document.querySelector('.board-work-toggle[aria-pressed="false"]')?.click()`);
    await assertVisibleHistory(firstFinal, checkpoint, secondFinal);
    await capture("goal-iteration-final.png");
    await read(".board-goal", ".open = true");
    const pause = ".board-goal-actions > button:nth-child(2)";
    await until(() => read(pause, ".checkVisibility() && !document.querySelector(" + JSON.stringify(pause) + ").disabled"),
      "pause action between turns");
    await read(pause, ".click()");
    await until(() => JSON.parse(readFileSync(binding, "utf8")).goal.status === "paused", "manual pause saved");
    await click(trigger);
    await until(async () => (await hintText()).includes("ручной паузе"), "manual pause visible");
    assert.equal(cliReply(["settings"], { iterativeGoal: ids.goal }).error.code, "ACTIVE_GOAL_REQUIRED");
    cli(["message", ids.dependency], { text: "Вопрос на паузе", kind: "question" });
    await unchanged(4, "paused goal");
    log("При ручной паузе новый вопрос дал +0 итеративных запусков. Повтор сохранения отклонён.");
    writeGoal("active");
    globalThis.fixtureGoal(project);
    await settled(5, "complete through goal_report");
    assert.equal(JSON.parse(readFileSync(binding, "utf8")).goal.status, "complete");
    await assertHistory([[firstFinal, "work"], [checkpoint, "notice"], [secondFinal, "work"], [completedReport, "notice"]]);
    await assertVisibleHistory(firstFinal, checkpoint, secondFinal, completedReport);
    await until(async () => await hintText() === hint, "completion restores the hint");
    assert.equal(cliReply(["settings"], { iterativeGoal: ids.goal }).error.code, "ACTIVE_GOAL_REQUIRED");
    await unchanged(5, "completed goal");
    writeGoal("paused");
    globalThis.fixtureGoal(project);
    await until(async () => (await hintText()).includes("ручной паузе"), "restored paused goal");
    assert.equal((await evaluate('window.taskboard.boardGoal("clear")')).ok, true);
    assert.equal(JSON.parse(readFileSync(binding, "utf8")).goal, null);
    await until(async () => await hintText() === hint, "clearing a paused goal restores the hint");
    await unchanged(5, "cleared goal");
    log("Ход после паузы завершил цель через goal_report с complete: true. Записи сохранились в хронологическом порядке. Завершение и снятие вернули подсказку, +0 запусков.");
    cli(["settings"], { iterativeGoal: false, autoMode: false });
    writeGoal("active");
    globalThis.fixtureGoal(project);
    const resumed = await evaluate(`window.taskboard.boardGoal("resume", ${JSON.stringify(objective)})`);
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(ordinaryResumes, 1);
    assert.equal(cli(["auto-queue"]).held.length, 1);
    await assertHistory([[firstFinal, "work"], [checkpoint, "notice"], [secondFinal, "work"], [completedReport, "notice"]]);
    log("После выключения выполняется обычное ручное продолжение в том же чате. Журнал и удержание карточки сохранились.");
    const reference = readFileSync(join(root, "docs/reference/board.md"), "utf8");
    assert.match(reference, /итог и следующий шаг или условие ожидания в финальном ответе/);
    assert.match(reference, /Для отдельного промежуточного результата или решения менеджер может вызвать `goal_report`/);
    assert.match(reference, /завершает её через `goal_report` с `complete: true`/);
    log("Справка docs/reference/board.md сверена: обычный итог и следующий шаг в финале, отдельный промежуточный отчёт, завершение всей цели через complete: true.");
    writeReport();
    return;
  }

  await click(trigger);
  await until(panelOpen, "popover opened using mouse");
  assert.equal(await read(trigger, ".innerText.trim()"), label);
  assert.equal(await read(auto, ".checked"), false);
  assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#auto-mode-panel input'), input => input.id)"),
    ["auto-mode-switch", "auto-queue-pause-switch"]);
  assert.equal(await hintText(), hint);
  const buttonBounds = await read(trigger, ".getBoundingClientRect().toJSON()");
  const panelBounds = await read(panel, ".getBoundingClientRect().toJSON()");
  assert.ok(buttonBounds.top - panelBounds.bottom >= 0 && buttonBounds.top - panelBounds.bottom <= 12);
  assert.ok(panelBounds.left <= buttonBounds.left && panelBounds.right >= buttonBounds.left);
  await key(auto, "Escape");
  await until(async () => !await panelOpen(), "Escape closes the panel");
  await key(trigger, "Return");
  await until(panelOpen, "keyboard opens the panel");
  assert.equal(await read(auto, ".checked"), false);
  log("Мышь и Enter открывают панель с переключателями авторежима и паузы очереди. Escape закрывает панель.");

  await click(auto);
  await until(() => read(auto, ".checked"), "ordinary autorun enabled");
  assert.equal(cli(["settings"]).autoMode, true);
  assert.equal(await read(trigger, ".innerText.trim()"), label);
  writeGoal("active");
  cli(["settings"], { iterativeGoal: ids.goal });
  globalThis.fixtureGoal(project);
  await until(async () => (await read("#iterative-goal-rule", ".textContent")).includes("Пополнение очереди"), "legacy queue rule visible");
  await unchanged(0, "sufficient stock");
  log("Для сохранённой настройки без интервала действует пополнение очереди. Два слота, четыре готовые карточки и две в работе, одна ожидает запуска: 0 итераций.");
  cli(["cancel", ids.ready[1]], { reason: "Создать нехватку готовых карточек." });
  await until(() => failureRecords().some(entry => entry.reason === "prepare"), "first provider preparation failed");
  sendGoalMessage(project, ids.goal, "Подготовь следующую карточку и проверь зависимость.");
  await retried(1, "prepare");
  log("Дефицит: ошибка подготовки провайдера до отправки, 0 ходов. Через пять секунд состоялся один повтор с запуском.");
  const pending = cli(["list", "--compact"]).tasks;
  assert.equal(pending.find(task => task.id === ids.refill).status, "ready");
  await assertHistory([[firstFinal, "work"]]);
  await click("#board-draft textarea[name=request]");
  await click(".board-work-toggle");
  await assertVisibleHistory(firstFinal);
  await unchanged(1, "after replenishment");
  log("Итерация запустилась по reserve и instructions при целевом запасе 4, готовых 3 и свободных слотах 0. Финал без goal_report появился в «Ходе цели» один раз, контекст освободился.");
  cli(["cancel", ids.refill], { reason: "Проверить сохранение условия ожидания." });
  await settled(2, "no further work to prepare");
  await assertHistory([[firstFinal, "work"], [checkpoint, "notice"], [secondFinal, "work"]]);
  await assertVisibleHistory(firstFinal, checkpoint, secondFinal);
  cli(["progress", ids.dependency], { summary: "Обычный прогресс", nextStep: "Продолжить" });
  await unchanged(2, "repeated events and unchanged dependency");
  log("Следующая нехватка запустила ход с контекстом первого финала. Самостоятельный промежуточный отчёт появился перед отличающимся финалом. Обычный прогресс зависимости и повторные события дали +0 запусков.");
  cli(["message", ids.dependency], { kind: "question", text: goalQuestion });
  await retried(3, "rejected");
  log("Вопрос по карточке цели: провайдер явно отклонил отправку хода, 0 запусков. Через пять секунд состоялся один повтор с запуском.");
  await unchanged(3, "question remains unread");
  log("Вопрос от карточки цели: +1 ход. Вопрос оставлен непрочитанным, следующие проходы дали +0.");
  cli(["message", ids.ordinary], { kind: "question", text: ordinaryQuestion });
  await until(() => ordinaryQuestions === 1, "question outside the goal reaches the ordinary manager");
  await unchanged(3, "ordinary question didn't trigger the iterative goal");
  log("Вопрос от карточки вне цели: +1 вызов обычного менеджера, +0 итеративных ходов.");
  sendGoalMessage(project, ids.goal, ownerInstruction);
  await settled(4, "owner instruction");
  await unchanged(4, "owner instruction remains pending");
  log("Указание владельца: +1 ход, текст доступен через goal_inbox, повторное событие дало +0.");
}

void run().finally(() => {
  for (const release of releaseExecutors) release();
}).then(
  () => app.exit(0),
  error => {
    console.error(error);
    if (busyReserve) {
      appendFileSync(join(artifacts, "goal-reserve-failure.txt"), String(error.stack ?? error) + "\n");
    }
    app.exit(1);
  },
);
