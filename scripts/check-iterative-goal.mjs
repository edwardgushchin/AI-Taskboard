// Real Electron, board storage, IPC and scheduler with deterministic provider boundaries.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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
const baseIndex = busyReserve ? process.argv.indexOf("--base-ref") : -1;
const reserveBase = baseIndex < 0 ? undefined : process.argv[baseIndex + 1];
if (baseIndex >= 0) assert.match(reserveBase ?? "", /^[0-9a-f]{40}$/i, "Pass a full Git commit after --base-ref.");
const phases = reserveBase ? [[]] : [[], ["--restart"]];
if (busyReserve && !reserveBase) phases.push(["--restart", "--retry-checked"]);
const { scratch, artifacts, keepArtifacts } = await electronCheck(import.meta.url, "iterative-goal", busyReserve ? 300_000 : 120_000, phases);
const require = createRequire(import.meta.url);
const { app, BrowserWindow, dialog } = require("electron");
const { transformSync } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const project = join(scratch, "board");
const binding = join(project, ".tasks", "manager-dialog.json");
const iterationFile = join(project, ".tasks", "iterative-goal.json");
const launches = join(scratch, "launches.jsonl");
const failures = join(scratch, "start-failures.jsonl");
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
const releaseExecutors = [];

function cliReply(args, input) {
  if (fixtureCli) {
    const [command, ...positionals] = args.filter(arg => arg !== "--compact");
    try {
      const location = locateBoard(project, command === "init");
      const compact = args.includes("--compact");
      if (command === "init") return { ok: true, data: initializeBoard(location, () => null) };
      if (command === "start") return { ok: true, data: fixtureCli.startTask(location, positionals[0], input ?? {}, compact) };
      if (command === "settings" && input === undefined) return { ok: true, data: readBoardSettings(location) };
      const data = onBoard(location, (store, lockWaitMs) => fixtureCli.run(
        store, command, positionals[0], positionals[1], input ?? {}, { compact }, lockWaitMs,
      ));
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
  }
  const result = spawnSync(process.env.TASKBOARD_CHECK_NODE, [
    "--disable-warning=ExperimentalWarning", join(root, "src/cli/main.ts"), "--project", project, "--json",
    ...args, ...(input === undefined ? [] : ["--stdin"]),
  ], { cwd: scratch, input: input && JSON.stringify(input), encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  assert.ok(result.stdout, result.stderr);
  const reply = JSON.parse(result.stdout);
  assert.equal(result.status, reply.ok ? 0 : 1, result.stderr);
  return reply;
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
  return existsSync(launches) ? readFileSync(launches, "utf8").trim().split("\n").length : 0;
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
  const deadline = Date.now() + (busyReserve ? 75_000 : 25_000);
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
      if (busyReserve && globalThis.fixtureQueueIdle(project)) globalThis.fixtureQueuePass(project);
      return false;
    }, description);
  } catch (error) {
    if (busyReserve) {
      console.error("Expected attempts:", expected, "Actual:", count());
      console.error("Saved iteration:", readFileSync(iterationFile, "utf8"));
    }
    throw error;
  }
}

async function unchanged(expected, description) {
  if (busyReserve) {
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
  if (busyReserve) loadFixtureCli();
  if (!restarted) {
    mkdirSync(project);
    cli(["init"], { git: false });
    cli(["settings"], { autoMode: false, reviewMode: "reviewer", taskLimits: { executor: 2, reviewer: 2 } });
    cli(["tag", "ensure"], { name: "QA", color: "#5B8DEF" });
    const goal = randomUUID();
    const dependency = createReady("Незавершённая зависимость", { managerGoalId: goal, actor: "manager" });
    cli(["start", dependency]);
    const ordinary = createReady("Карточка вне цели ожидает запуска");
    cli(["start", ordinary], { actor: "user", queueExecutor: true });
    ids = { thread: randomUUID(), goal, dependency, ordinary };
    if (busyReserve) {
      ids.ready = [];
      ids.recurring = ["Первое", "Второе"].map(name => createReady(name + " расписание", { schedule: { everyMinutes: 1 } }));
      writeGoal("active");
      cli(["settings"], { iterativeGoal: goal });
      writeFileSync(iterationFile, JSON.stringify({ goalId: goal, questions: [], waitFor: "[4,[],[]]", freeExecutorSlots: 0 }));
    } else {
      ids.ready = ["Первая", "Вторая", "Третья", "Четвёртая"].map(name => createReady(name + " готовая карточка"));
      ids.waiting = createReady("Карточка с зависимостью", { dependencies: [dependency] });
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
  if (busyReserve) {
    const windowOptions = /(title: "AI Taskboard",\r?\n)(    \.\.\.\(customTitleBar)/;
    const cliImport = "import { callCli,";
    assert.match(source, windowOptions);
    assert.ok(source.includes(cliImport));
    source = source.replace(windowOptions, "$1    show: false,\n$2")
      .replace(cliImport, cliImport.replace("callCli,", "callCli as originalCallCli,"))
      .replace(/void recoverExecutorTempsOnStartup\(join\(app.getPath\("userData"\), "executor-temp-inventory.json"\)\);/, "");
  }
  const fixture = [
    ...(busyReserve ? [
      "const callCli = async (project, args, input, options) => {",
      "  if (input === undefined && ['list', 'settings'].includes(args[0])) return globalThis.fixtureRead(args);",
      "  return originalCallCli(project, args, input, options);",
      "};",
    ] : []),
    "const replyToBoard = (...args) => globalThis.fixtureManager(...args);",
    "const updateBoardGoal = (...args) => globalThis.fixtureControl(...args);",
    'const launchTask = async () => cliFailure("EXECUTOR_LIMIT", "Execution held by QA fixture.");',
    source,
    'globalThis.fixtureGoal = project => broadcastBoardChat(project, "orchestrator-goal", {goal: readBoardThread(boardThreadPath(project)).goal});',
    "globalThis.fixtureOpen = (id, project) => openProject(windowStates.get(id).active, project);",
    "globalThis.fixtureChangeGoal = (project, kind) => changeBoardGoal(project, projectIdentity(project), { kind });",
    "globalThis.fixtureQueueIdle = project => !autoBoards.get(subscriptions.get(project))?.running;",
    "globalThis.fixtureQueuePass = project => scheduleAutoBoard(subscriptions.get(project));",
  ].join("\n");
  const entry = join(scratch, "main-under-test.mjs");
  writeFileSync(entry, transformSync(fixture, { loader: "ts", format: "esm" }).code);
  require(entry);
}

globalThis.fixtureControl = async (_profile, cwd, thread, action) => {
  assert.equal(cwd, project);
  assert.equal(thread, ids.thread);
  if (action.kind === "clear") return null;
  if (busyReserve && action.kind === "resume") return { objective, status: "active" };
  assert.equal(action.kind, "pause");
  return { objective, status: "paused" };
};

async function prepareBusyReserve(context, session, action) {
  const previousTurns = count();
  const reasons = context.reasons.filter(reason => reason.kind === "reserve");
  assert.equal(reasons.length, 1);
  assert.equal(context.target, 4);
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
    if (busyReserve && error.message !== "Fixture: provider start response lost") console.error(error);
    throw error;
  }
};
globalThis.fixtureRead = args => cliReply(args);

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

async function runBusyReserve() {
  assert.equal(window.isVisible(), false);
  if (restarted && !process.argv.includes("--retry-checked")) {
    await unchanged(5, "restart keeps the receipt for unknown delivery");
    log("Перезапуск с двумя занятыми слотами сохранил защиту от дублей. Вызовов +0, всего 5.");
    createReady("Третья зависимая карточка", { dependencies: [ids.ordinary] });
    await settled(7, "a confirmed interruption can retry only once");
    await unchanged(7, "retry was exhausted");
    log("После нового снимка два подтверждённых прерывания дали исходный вызов и один повтор, всего 7.");
    return;
  }
  if (restarted) {
    await unchanged(7, "restart keeps the used retry");
    log("Второй перезапуск сохранил исчерпанную попытку. Вызовов +0, всего 7.");
    createReady("Четвёртая зависимая карточка", { dependencies: [ids.ordinary] });
    await settled(9, "a finished turn without a checkpoint retries the unchanged deficit once");
    await unchanged(9, "a second finished turn cannot start an endless planning cycle");
    const finalState = JSON.parse(readFileSync(iterationFile, "utf8"));
    assert.equal(finalState.reserveAttempt, "retry-used");
    assert.equal(finalState.step, checkpoint);
    log("Два завершённых ответа без изменения резерва дали один повтор и сохранили последний отчёт. Всего 9 вызовов.");
    if (!keepArtifacts) return;
    const paths = [
      "docs/reference/board.md", "scripts/check-iterative-goal.mjs", "scripts/electron-check.mjs",
      "src/cli/main.ts", "src/cli/storage.ts", "src/desktop/main.ts", "src/desktop/codex-chat.ts",
      "src/desktop/iterative-goal.ts", "src/desktop/auto-queue.ts", "src/desktop/board-runtime.ts",
      "tests/board-orchestrator.test.ts", "tests/fixtures/planned-draft.ts",
    ];
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const hashes = paths.map(path => {
      const options = { cwd: root, encoding: "utf8" };
      const blob = execFileSync("git", ["rev-parse", "HEAD:" + path], options).trim();
      const checkout = execFileSync("git", ["hash-object", "--path=" + path, "--", path], options).trim();
      assert.equal(checkout, blob, path + " must match its committed Git blob");
      const digest = createHash("sha256").update(execFileSync("git", ["cat-file", "blob", blob], { cwd: root })).digest("hex");
      return digest + "  " + path;
    });
    writeFileSync(join(artifacts, "goal-reserve-busy-slots.txt"), [
      "Резерв цели при занятых слотах", "",
      [process.platform, process.arch, "Electron " + process.versions.electron, "Node " + process.versions.node].join(", "),
      "Скрытое окно, Chromium sandbox включён. Linux и macOS не запускались.",
      "Команда: node scripts/check-iterative-goal.mjs --reserve-busy-slots --artifacts .tasks/qa",
      "Команда для исходного сценария: node scripts/check-iterative-goal.mjs --reserve-busy-slots --base-ref <базовый SHA>",
      "", readFileSync(observations, "utf8").trimEnd(), "",
      "Git HEAD прогона: " + base + ". SHA-256 сырых Git blobs до инструментирования (git cat-file blob HEAD:<path>):",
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
  for (const task of [ids.dependency, ids.ordinary]) {
    const release = registerRuntime(project, { kind: "slot", role: "executor", task });
    assert.ok(release);
    releaseExecutors.push(release);
  }
  await app.whenReady();
  window = await until(() => BrowserWindow.getAllWindows()[0], "startup window");
  if (busyReserve) {
    assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
    await globalThis.fixtureOpen(window.webContents.id, project);
    return runBusyReserve();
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
  assert.equal(await evaluate("document.querySelectorAll('#auto-mode-panel input').length"), 1);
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
  log("Мышь и Enter открывают панель с одним тумблером. Escape закрывает панель.");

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
