// Real hidden Electron and production IPC against an isolated fixture App Server.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readIterativeGoal, saveIterativeGoal } from "../src/desktop/iterative-goal.ts";
import { managerGoalState } from "../src/cli/manager-goal.ts";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";
import { saveManagerHistory } from "../src/desktop/manager-history.ts";
import { plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = await electronCheck(import.meta.url, "manager-goal-create", 240_000,
  [[], ["--restart"], ["--conflict"]]);
const { app, BrowserWindow } = await import("electron");
const require = createRequire(import.meta.url);
const { transformSync } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const project = join(scratch, "board");
const binding = join(project, ".tasks", "manager-dialog.json");
const chatBinding = join(project, ".tasks", "manager-conversation.json");
const observationsPath = join(project, ".tasks", "fixture-observations.json");
const goalsPath = join(project, ".tasks", "fixture-goals.json");
const thread = "00000000-0000-0000-0000-000000000001";
const dialogueThread = "00000000-0000-0000-0000-000000000002";
const previousGoalId = "00000000-0000-0000-0000-000000000010";
const objective = "Симуляционный пилот диспетчеризации";
const independent = { objective: "Независимый пилот Codex", status: "active" };
const restart = process.argv.includes("--restart");
const conflict = process.argv.includes("--conflict");
const reports = restart || conflict ? readJson(join(scratch, "checks.json")) : [];

function pass(text) {
  reports.push(text);
  console.log("PASS " + text);
}

function cli(args, input) {
  const reply = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE,
    ["--disable-warning=ExperimentalWarning", join(root, "src", "cli", "main.ts"), "--project", project,
      "--json", ...args, ...(input === undefined ? [] : ["--stdin"])],
    { input: input === undefined ? undefined : JSON.stringify(input), windowsHide: true }));
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
}

function cardLink(id) {
  // Background updates can advance the draft revision while the board opens.
  const card = cli(["show", id, "--compact"]);
  return {
    id: card.id,
    title: card.title,
    goalThreadId: card.goalThreadId,
    managerGoalId: card.managerGoalId ?? null,
  };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function fixtureProvider() {
  const fs = require("node:fs");
  const readline = require("node:readline");
  const goalThread = "00000000-0000-0000-0000-000000000001";
  const chatThread = "00000000-0000-0000-0000-000000000002";
  const state = ".tasks/fixture-goals.json";
  const observationsPath = ".tasks/fixture-observations.json";
  const goals = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, "utf8")) : {};
  const observations = fs.existsSync(observationsPath) ? JSON.parse(fs.readFileSync(observationsPath, "utf8"))
    : { configs: [], createResults: [], goalSets: [] };
  const waiting = new Map();
  let sequence = 0;
  const send = message => console.log(JSON.stringify(message));
  const output = (id, result) => send({ id, result });
  const notify = (method, params) => send({ method, params });
  const saveObservations = () => fs.writeFileSync(observationsPath, JSON.stringify(observations));
  function callTool(id, name, args, threadId) {
    return new Promise(resolve => {
      waiting.set(id, resolve);
      send({ id, method: "item/tool/call", params: { threadId, callId: id, tool: name, arguments: args } });
    });
  }
  readline.createInterface({ input: process.stdin }).on("line", async line => {
    const { id, method, params, result } = JSON.parse(line);
    if (!method) {
      waiting.get(id)?.(result);
      return;
    }
    if (id === undefined) return;
    if (method === "initialize") {
      output(id, {});
    } else if (method === "model/list") {
      output(id, { data: [{ model: "gpt-6.2-sol", isDefault: true, defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }], nextCursor: null });
    } else if (method === "config/read") {
      output(id, { config: { model: "gpt-6.2-sol", model_reasoning_effort: "medium" } });
    } else if (method === "thread/start" || method === "thread/resume") {
      const threadId = params.threadId ?? chatThread;
      if (threadId === chatThread) {
        observations.configs.push({ method, featuresGoals: params.config?.["features.goals"] });
        saveObservations();
      }
      output(id, { thread: { id: threadId, name: "Fixture" }, model: params.model,
        activePermissionProfile: { id: params.permissions }, approvalPolicy: params.approvalPolicy,
        approvalsReviewer: params.approvalsReviewer });
    } else if (method === "thread/goal/get") {
      output(id, { goal: goals[params.threadId] ?? null });
    } else if (method === "thread/goal/set") {
      const goal = goals[params.threadId] = { ...goals[params.threadId],
        ...(params.objective !== undefined ? { objective: params.objective } : {}),
        ...(params.status !== undefined ? { status: params.status } : {}) };
      observations.goalSets.push({ threadId: params.threadId, goal });
      saveObservations();
      fs.writeFileSync(state, JSON.stringify(goals));
      output(id, { goal });
    } else if (method === "turn/start") {
      const threadId = params.threadId;
      const turn = { id: `fixture-turn-${++sequence}`, status: "inProgress" };
      output(id, { turn });
      const text = params.input[0].text;
      let answer = "Обычный ответ менеджера.";
      if (text === "Создай новую цель") {
        const read = await callTool(`read-${sequence}`, "goal_read", {}, threadId);
        const current = JSON.parse(read.contentItems[0].text).data;
        const created = await callTool(`create-${sequence}`, "goal_create", {
          objective: "Симуляционный пилот диспетчеризации", authorization: text,
        }, threadId);
        const after = await callTool("after", "goal_read", {}, threadId);
        const goalId = JSON.parse(after.contentItems[0].text).data.goalId;
        observations.goalSets = JSON.parse(fs.readFileSync(observationsPath)).goalSets;
        observations.createResults.push({ goalId, previousStatus: current.goal?.status, result: JSON.parse(created.contentItems[0].text) });
        saveObservations();
        answer = "Команда создания обработана через доску.";
      } else if (threadId === goalThread) {
        while (!fs.existsSync(".tasks/release")) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        answer = "Новая цель запущена.";
      }
      notify("item/completed", { threadId, turnId: turn.id,
        item: { id: `answer-${sequence}`, type: "agentMessage", phase: "final_answer", text: answer } });
      notify("turn/completed", { threadId, turn: { ...turn, status: "completed" } });
    } else if (method === "thread/read") {
      output(id, { thread: { id: params.threadId, model: "gpt-6.2-sol" } });
    } else if (method === "thread/items/list") {
      output(id, { data: [], nextCursor: null });
    } else {
      output(id, {});
    }
  });
}

function instrument(file, substitutions) {
  const url = new URL("../src/desktop/" + file + ".ts", import.meta.url);
  let source = readFileSync(url, "utf8").replaceAll("import.meta.url", JSON.stringify(url.href));
  for (const [from, to] of substitutions) {
    assert.ok(source.includes(from), from);
    source = source.replace(from, to);
  }
  source = source.replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, url).href));
  const output = join(scratch, file + ".mjs");
  writeFileSync(output, transformSync(source, { loader: "ts", format: "esm" }).code);
  return output;
}

function setup() {
  if (!restart && !conflict) {
    mkdirSync(project);
    mkdirSync(join(scratch, "profile"));
    writeFileSync(join(scratch, "profile", "appearance.json"), JSON.stringify({ language: "ru" }));
    cli(["init"], { git: false });
    cli(["settings"], { autoMode: false });
    const previous = { objective: "Завершённый пилот", status: "complete" };
    writeFileSync(binding, JSON.stringify({ provider: "codex", id: thread, goalId: previousGoalId, history: "local", goal: previous }));
    writeFileSync(chatBinding, JSON.stringify({ provider: "codex", id: dialogueThread, history: "local" }));
    writeFileSync(observationsPath, JSON.stringify({ configs: [], createResults: [], goalSets: [] }));
    writeFileSync(goalsPath, JSON.stringify({ [thread]: previous }));
    saveManagerHistory(project, Date.now() - 1000, randomUUID(), { lane: "work", goalId: previousGoalId,
      items: [{ id: randomUUID(), type: "agentMessage", title: "", phase: "final_answer",
        text: "История завершённой цели", status: "completed" }] });
    const card = cli(["create"], { ...plannedDraft({ title: "Карточка независимой цели" }), tags: ["goal"], actor: "manager", goalThreadId: dialogueThread });
    writeFileSync(join(scratch, "card-id"), card.id);
    symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"), "junction");
  }
  app.setPath("userData", join(scratch, "profile"));
  app.setPath("appData", join(scratch, "app-data"));
  app.disableHardwareAcceleration();
  app.requestSingleInstanceLock = () => true;
  app.on("web-contents-created", (_event, contents) => contents.setBackgroundThrottling(false));
  if (!restart && !conflict) process.argv.push("--project", project);
  const provider = join(scratch, "provider.cjs");
  writeFileSync(provider, "(" + fixtureProvider.toString() + ")();\n");
  const command = { path: process.env.TASKBOARD_CHECK_NODE, args: [provider] };
  const chat = instrument("codex-chat", [
    ['import { configuredCodex, executorFullAccess, setTaskExecutorAccess } from "./codex.ts";',
      'import { executorFullAccess, setTaskExecutorAccess } from "./codex.ts";\nconst configuredCodex = async () => (' + JSON.stringify(command) + ");"],
    ['import { openComputerUse } from "./computer-use.ts";', "const openComputerUse = async () => undefined;"],
  ]);
  const main = instrument("main", [["from \"./codex-chat.ts\";", "from " + JSON.stringify(pathToFileURL(chat).href) + ";"]]);
  require(main);
}

async function until(probe, label, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(40);
  }
  throw new Error("Timed out waiting for " + label);
}

async function run() {
  setup();
  const window = await until(() => BrowserWindow.getAllWindows()[0], "board window");
  window.setContentSize(1280, 800);
  const evaluate = code => window.webContents.executeJavaScript(code);
  const api = (method, ...args) => evaluate("window.taskboard." + method + "(" + args.map(arg => JSON.stringify(arg)).join(",") + ")");
  await until(() => evaluate("!!document.querySelector('#board-draft textarea[name=request]')"), "composer");
  await evaluate("document.querySelector('#board-draft textarea[name=request]').dispatchEvent(" +
    "new KeyboardEvent('keydown', {key:'Enter',bubbles:true}))");
  const send = async text => {
    await evaluate(`{
      const input = document.querySelector('#board-draft textarea[name=request]');
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.form.querySelector('.draft-send').click();
    }`);
    await until(() => evaluate("document.querySelector('#board-draft textarea[name=request]').value === ''"), "sent draft");
  };
  const capture = async name => {
    await window.webContents.capturePage();
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    await delay(150);
    const image = await window.webContents.capturePage();
    assert.deepEqual(image.getSize(), { width: 1280, height: 800 });
    const png = image.toPNG();
    assert.ok(png.length < 4 * 1024 * 1024);
    writeFileSync(join(artifacts, name), png);
  };
  assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
  assert.equal(window.isVisible(), false);
  assert.equal(window.isFocusable(), false);

  if (!restart && !conflict) {
    await send("Создай новую цель");
    await until(() => readJson(observationsPath).createResults.length === 1, "goal_create result");
    const observation = readJson(observationsPath).createResults[0];
    assert.equal(observation.previousStatus, "complete");
    assert.equal(observation.result.ok, true, JSON.stringify(observation));
    const saved = readJson(binding);
    await until(() => evaluate("document.querySelector('.board-goal').dataset.goalId === " +
      JSON.stringify(saved.goalId)), "new goal panel ID");
    assert.equal(await evaluate("document.querySelector('.board-goal-title').textContent"), objective);
    assert.equal(observation.goalId, saved.goalId);
    const race = await api("boardRequest", "Вторая цель", [], project, true);
    assert.equal(race.error?.code, "BOARD_REQUEST_IN_PROGRESS", JSON.stringify(race));
    saveIterativeGoal(project, { ...readIterativeGoal(project, saved.goalId), enabled: true });
    writeFileSync(join(project, ".tasks", "release"), "");
    pass("Параллельная постановка из интерфейса отклонена. ID goal_read до перезапуска " + observation.goalId);
    assert.equal(saved.goal.objective, objective);
    assert.equal(saved.goal.status, "active");
    assert.equal(saved.goalId, observation.result.data.goalId);
    assert.notEqual(saved.goalId, previousGoalId);
    assert.equal(readJson(goalsPath)[thread].objective, objective);
    assert.equal(readJson(goalsPath)[dialogueThread], undefined);
    assert.equal(managerGoalState(project)?.iterativeGoalId, saved.goalId);
    assert.match(JSON.stringify((await api("boardHistory", project, null, "work")).data.turns), /История завершённой цели/);
    pass("Завершённая цель заменена штатной новой; её история сохранена, независимой цели в диалоге нет.");
  } else if (restart) {
    await until(() => evaluate("document.querySelector('.board-goal-title')?.textContent === " + JSON.stringify(objective)), "restored goal");
    const before = readJson(binding);
    const history = await api("boardHistory", project, null, "chat");
    const panelId = await evaluate("document.querySelector('.board-goal').dataset.goalId");
    assert.equal(panelId, before.goalId);
    assert.equal(history.data.goalId, before.goalId);
    assert.deepEqual(history.data.goal, before.goal);
    assert.equal(managerGoalState(project)?.iterativeGoalId, before.goalId);
    await evaluate("document.querySelector('.board-goal').open = true");
    await capture("goal-after-restart.png");
    await send("Создай новую цель");
    await until(() => readJson(observationsPath).createResults.length === 2, "repeated goal_create result");
    const observations = readJson(observationsPath);
    assert.equal(observations.createResults[1].result.error.code, "GOAL_ALREADY_ACTIVE");
    assert.equal(observations.createResults[1].goalId, before.goalId);
    pass("ID панели " + panelId + ", goal_read " + observations.createResults[1].goalId +
      ", диспетчера " + managerGoalState(project).iterativeGoalId);
    assert.equal(observations.goalSets.length, 1);
    assert.deepEqual(readJson(binding), before);
    assert.ok(observations.configs.length >= 2);
    assert.ok(observations.configs.every(entry => entry.featuresGoals === false));
    pass("Повторная команда не создала цель; плашка, goal_read и диспетчер сохранили один ID после перезапуска.");
    pass("Все запуски обычного диалога передали features.goals=false.");

    writeFileSync(chatBinding, JSON.stringify({ ...readJson(chatBinding), goalConflict: undefined, goalChecked: undefined }));
    const goals = readJson(goalsPath);
    goals[dialogueThread] = independent;
    writeFileSync(goalsPath, JSON.stringify(goals));
    const cardId = readFileSync(join(scratch, "card-id"), "utf8");
    await writersReleased();
    const linked = cli(["create"], { ...plannedDraft({ title: "Задача основной цели" }),
      tags: ["goal"], actor: "manager", managerGoalId: before.goalId, goalThreadId: thread });
    const snapshot = async view => (await api("boardHistory", project, null, view)).data.turns;
    writeFileSync(join(scratch, "conflict-seed.json"), JSON.stringify({
      work: await snapshot("work"),
      chat: await snapshot("chat"),
      linked: cardLink(linked.id),
      card: cardLink(cardId),
      goalId: before.goalId,
      goal: before.goal,
    }));
  } else {
    await until(() => evaluate("!document.querySelector('.board-goal-conflict').hidden && " +
      "document.querySelector('.board-goal-conflict').textContent.includes(" + JSON.stringify(independent.objective) + ")"),
    "visible independent goal conflict");
    const saved = readJson(binding);
    const dialogue = readJson(chatBinding);
    const seed = readJson(join(scratch, "conflict-seed.json"));
    assert.equal(saved.goalId, seed.goalId);
    assert.deepEqual(saved.goal, seed.goal);
    assert.deepEqual(dialogue.goalConflict.goal, independent);
    assert.equal(managerGoalState(project)?.iterativeGoalId, seed.goalId);
    assert.deepEqual(readJson(goalsPath)[dialogueThread], independent);
    assert.deepEqual(cardLink(seed.card.id), seed.card);
    const history = await api("boardHistory", project, null, "chat");
    assert.deepEqual(history.data.goalConflict, independent);
    assert.deepEqual(JSON.parse(JSON.stringify(history.data.turns)), seed.chat);
    const work = (await api("boardHistory", project, null, "work")).data.turns;
    assert.deepEqual(JSON.parse(JSON.stringify(work)), seed.work);
    assert.equal(seed.card.goalThreadId, dialogueThread);
    assert.equal(seed.linked.managerGoalId, saved.goalId);
    assert.equal(seed.linked.goalThreadId, thread);
    assert.deepEqual(cardLink(seed.linked.id), seed.linked);
    assert.match(JSON.stringify(history.data.turns), /Создай новую цель/);
    assert.ok(await evaluate("document.querySelector('.board-goal-conflict').getBoundingClientRect().height > 0"));
    await capture("goal-conflict.png");
    pass("При открытии виден конфликт. Тексты и статусы обеих целей, обе истории и связи двух карточек сохранены.");
  }

  writeFileSync(join(scratch, "checks.json"), JSON.stringify(reports));
  const sourcePaths = ["src/desktop/main.ts", "src/desktop/codex-chat.ts", "src/desktop/manager-request-context.ts",
    "src/desktop/renderer.js", "src/desktop/chat.js", "scripts/check-manager-goal-create.mjs"];
  const testedSource = Object.fromEntries(sourcePaths.map(path => {
    const bytes = readFileSync(join(root, path));
    const lf = bytes.toString("utf8").replaceAll("\r\n", "\n");
    return [path, {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      representation: "worktree bytes",
      lfSha256: createHash("sha256").update(lf, "utf8").digest("hex"),
      lfRepresentation: "UTF-8, CRLF to LF only",
    }];
  }));
  writeFileSync(join(artifacts, "report.json"), JSON.stringify({
    scenario: "T-0630",
    electron: process.versions.electron,
    node: process.versions.node,
    platform: process.platform,
    architecture: process.arch,
    window: { width: 1280, height: 800, hidden: true, focused: false, sandbox: true },
    matrix: { Windows: "PASS", Linux: "NOT_RUN", macOS: "NOT_RUN" },
    checks: reports,
    testedSource,
  }, null, 2));
  writeFileSync(join(artifacts, "report.md"), [
    "# Проверка T-0630", "",
    "Скрытый Electron 1280×800, изолированные доска, профиль и App Server. Рабочие доски и аккаунт Codex не использовались.", "",
    ...reports.map(text => "- PASS: " + text), "",
    "| Windows | Linux | macOS |", "| --- | --- | --- |", "| PASS | Не запускалось | Не запускалось |", "",
    "В `report.json` поле `sha256` относится к байтам рабочей копии. Для сравнения с содержимым Git используйте `lfSha256` после замены CRLF на LF.", "",
  ].join("\n"));
}

async function writersReleased() {
  await until(() => !runtimeEntries(project).some(entry =>
    entry.task === "manager:context" || entry.task === "manager:dialogue"), "manager writers released");
}

void run().then(writersReleased).then(() => {
  app.exit(0);
}).catch(error => {
  console.error(error.stdout?.toString() ?? error);
  app.exit(1);
});
