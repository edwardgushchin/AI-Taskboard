import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { locateBoard, onBoard } from "../src/cli/storage.ts";
import { plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = await electronCheck(import.meta.url, "owner-question-relay", 120_000,
  [["--first-pass"], ["--restart"]]);
const restart = process.argv.includes("--restart");
const require = createRequire(import.meta.url);
const { app, BrowserWindow } = require("electron");
const { transformSync } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const project = join(scratch, "relay-board");
const profile = join(scratch, "profile");
const report = join(artifacts, "owner-question-relay.txt");
const legacy = "T-0001";
const multiple = "T-0002";
const legacyQuote = "Выбрать CSV для итогового отчёта?";
const newQuote = "Включить данные за ноябрь?";
const secondQuote = "В какую папку сохранить отчёт?";
const stage = "work:delivery";
const quotedReply = quote => ["Quote 1:", "```", quote, "```", "User comment:", "```", "Подтверждаю", "```"].join("\n");
const command = "node scripts/check-owner-question-relay.mjs --artifacts .tasks/qa";
const log = text => {
  console.log(text);
  appendFileSync(report, text + "\n");
};

function cli(args, input) {
  const flags = input === undefined ? [] : ["--stdin"];
  const result = execFileSync(process.env.TASKBOARD_CHECK_NODE, [
    "--disable-warning=ExperimentalWarning", join(root, "src", "cli", "main.ts"),
    "--project", project, "--json", ...args, ...flags,
  ], {
    cwd: project, windowsHide: true, encoding: "utf8",
    input: input === undefined ? undefined : JSON.stringify(input),
  });
  const reply = JSON.parse(result);
  assert.ok(reply.ok, JSON.stringify(reply));
  return reply.data;
}

const show = id => cli(["show", id, "--compact"]);

function assertQuestions(id, sequences) {
  const task = show(id);
  assert.deepEqual(task.openOwnerQuestionSequences, sequences);
  const compact = cli(["list", "--compact"]).tasks.find(task => task.id === id);
  const expected = sequences.length ? "owner" : undefined;
  assert.equal(task.questionAudience, expected);
  assert.equal(compact.questionAudience, expected);
}

function appendLegacy(id, events) {
  onBoard(locateBoard(project), store => {
    const task = store.card(id);
    const at = new Date().toISOString();
    store.save({
      ...task, revision: task.revision + 1, updatedAt: at,
      history: [...task.history, ...events.map(event => ({ at, ...event }))],
    });
  });
}

function question(id, text) {
  return cli(["expert-message", id], { actor: "agent", stage, to: "owner", kind: "question", text }).sequence;
}

function seed() {
  mkdirSync(project);
  mkdirSync(profile);
  writeFileSync(join(profile, "appearance.json"), JSON.stringify({ theme: "light", language: "ru" }));
  writeFileSync(join(profile, "codex.json"), JSON.stringify({ executable: join(scratch, "disabled-codex") }));
  cli(["init"], { git: false });
  cli(["settings"], { name: "Проверка передачи ответа", autoMode: false });
  const work = {
    lead: "qa-engineer", reason: "Проверка связи ответа", skills: [],
    stages: [{
      key: "delivery", expertId: "qa-engineer", title: "Подготовить отчёт",
      criteria: ["Формат отчёта согласован."], outputs: ["Отчёт"],
    }],
  };
  for (const [expected, title] of [[legacy, "Уточнить формат отчёта"], [multiple, "Согласовать состав отчёта"]]) {
    const draft = plannedDraft({ title });
    const { id } = cli(["create"], { ...draft, expertTeam: { ...draft.expertTeam, work } });
    assert.equal(id, expected);
    onBoard(locateBoard(project), store => {
      const task = store.card(id);
      store.save({ ...task, status: "in_progress", awaitingAnswer: false, awaitingOwnerAnswer: false });
    });
  }
  // Keep the legacy sequence numbers and intervening event types without copying production data.
  const prefix = Array.from({ length: 69 - show(legacy).historyLength }, () => ({ action: "update", actor: "user" }));
  appendLegacy(legacy, prefix);
  const legacyQuestion = question(legacy, "Уточним формат.\n\n" + legacyQuote + "\n\nОтвет нужен для подготовки результата.");
  assert.equal(legacyQuestion, 70);
  const text = quotedReply(legacyQuote);
  appendLegacy(legacy, [
    { action: "run-log", actor: "agent" },
    { action: "expert-skill", actor: "agent" },
    { action: "chat", actor: "user", text,
      chat: { model: "fixture", effort: "medium", requestId: "00000000-0000-4000-8000-000000000073", files: [] } },
    { action: "update", actor: "user", text, ownerBriefSource: 73 },
    { action: "coordination", actor: "manager", messageKind: "update", text: "Ответ владельца принят.",
      expertMessage: { from: "manager", to: "team" } },
  ]);
  assert.equal(show(legacy).historyLength, 75);
  symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"),
    process.platform === "win32" ? "junction" : "dir");
}

async function until(probe, label) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw Error("Не дождались: " + label);
}

function launch() {
  app.setPath("userData", profile);
  app.requestSingleInstanceLock = () => true;
  app.disableHardwareAcceleration();
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  process.argv.push("--project", project);
  const main = new URL("../src/desktop/main.ts", import.meta.url);
  const source = readFileSync(main, "utf8").replaceAll("import.meta.url", JSON.stringify(main.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, main).href));
  const entry = join(scratch, "main-under-test.mjs");
  writeFileSync(entry, transformSync(source, { loader: "ts", format: "esm" }).code);
  require(entry);
}

async function run() {
  if (!restart) {
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", windowsHide: true }).trim();
    const files = [
      "scripts/check-owner-question-relay.mjs", "scripts/electron-check.mjs", "scripts/electron-check-windows.ps1",
      "src/cli/main.ts", "src/cli/task-messages.ts", "src/cli/expert-team.ts", "src/cli/model.ts", "src/cli/storage.ts",
      "src/desktop/expert-tools.ts", "src/desktop/main.ts", "src/desktop/chat.js", "src/desktop/renderer.js", "src/desktop/styles.css",
    ];
    writeFileSync(report, [
      "Команда: " + command,
      "HEAD проверенной рабочей копии: " + base,
      "SHA-256 (байты рабочей копии с её окончаниями строк):",
      ...files.map(file => createHash("sha256").update(readFileSync(join(root, file))).digest("hex") + "  " + file),
      "",
    ].join("\n"));
    seed();
  }
  log((restart ? "Перезапуск" : "Первый запуск") + `: ${process.platform} ${process.arch}; Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, Node ${process.versions.node}.`);
  launch();
  const window = await until(() => BrowserWindow.getAllWindows()[0], "окно Electron");
  window.setContentSize(1280, 800);
  window.webContents.setZoomFactor(1);
  assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
  assert.equal(window.isVisible(), false);
  assert.equal(window.isFocused(), false);
  const evaluate = code => window.webContents.executeJavaScript(code);
  const card = id => `[...document.querySelectorAll('.task-card')].find(
    card => card.querySelector('.task-id')?.textContent === '${id}')`;
  const lane = "document.querySelector('.lane[data-state=in_progress]')";
  const filter = `${lane}?.querySelector('.lane-answer-filter')`;
  const badge = id => `${card(id)}?.querySelector('.task-question')`;
  const waitBadge = (id, visible) => until(() => evaluate(`Boolean(${badge(id)}) === ${visible}`), id + " плашка " + visible);
  const inLane = id => until(() => evaluate(`Boolean(${card(id)}?.closest('.lane[data-state=in_progress]'))`), id + " в колонке «В работе»");
  const close = () => evaluate("document.querySelector('#close-sheet').click()");
  const open = async (id, text) => {
    await evaluate(`${card(id)}.click()`);
    await until(() => evaluate(`!document.querySelector('.task-dialogue')?.hidden &&
      document.querySelector('.task-dialogue')?.textContent.includes(${JSON.stringify(text)})`), "открытый диалог с вопросом");
  };
  const capture = async name => {
    await evaluate(`${lane}.scrollIntoView({ block: 'nearest', inline: 'nearest' })`);
    await evaluate("document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))");
    const image = await window.webContents.capturePage();
    assert.deepEqual(image.getSize(), { width: 1280, height: 800 });
    assert.ok(!image.isEmpty());
    writeFileSync(join(artifacts, name), image.toPNG());
  };
  await until(() => evaluate("window.taskboard?.bootstrap().then(frame => !frame.loading && Boolean(frame.board))"), "загруженная доска");
  await inLane(legacy);
  if (restart) {
    assertQuestions(legacy, []);
    await waitBadge(legacy, false);
    await inLane(multiple);
    assertQuestions(multiple, [Number(readFileSync(join(scratch, "second-question"), "utf8"))]);
    await waitBadge(multiple, true);
    await open(multiple, secondQuote);
    await close();
    await waitBadge(multiple, true);
    log("PASS новый процесс Electron прочитал сохранённую историю: первая карточка без плашки, у второй после открытия и закрытия диалога остался второй вопрос.");
    return;
  }

  assertQuestions(legacy, [70]);
  await waitBadge(legacy, true);
  await open(legacy, legacyQuote);
  await close();
  await waitBadge(legacy, true);
  await capture("owner-question-before.png");
  log("PASS T-0001 в первой позиции колонки «В работе»: цитата, принятая правка и чтение диалога оставили вопрос 70 открытым до передачи.");
  await evaluate(`${filter}.click()`);
  await inLane(legacy);
  await until(() => evaluate(`!${card(multiple)}`), "фильтр скрыл соседнюю карточку без вопросов");
  await open(legacy, legacyQuote);
  appendLegacy(legacy, [{
    action: "coordination", actor: "manager", messageKind: "decision", text: "Владелец подтвердил CSV.",
    expertMessage: { from: "manager", to: stage, replyTo: 70 },
  }]);
  const delivered = show(legacy);
  assert.equal(delivered.historyLength, 76);
  await until(() => evaluate(`window.taskboard.bootstrap().then(frame => frame.board?.tasks.find(
    task => task.id === '${legacy}')?.updatedAt === ${JSON.stringify(delivered.updatedAt)})`), "обновлённый снимок после события 76");
  const visibleAfterLegacyRelay = await evaluate(`({ card: Boolean(${card(legacy)}), badge: Boolean(${badge(legacy)}) })`);
  log("После записи 76: " + JSON.stringify({
    openQuestions: delivered.openOwnerQuestionSequences, ...visibleAfterLegacyRelay,
  }));
  assertQuestions(legacy, []);
  await until(() => evaluate(`!${card(legacy)}`), "связанный ответ исключил карточку из активного фильтра");
  assert.equal(await evaluate("document.querySelector('#sheet').open"), true);
  await close();
  await evaluate(`${filter}.click()`);
  await inLane(legacy);
  await waitBadge(legacy, false);
  await capture("owner-question-after.png");
  log("PASS событие 76 сняло плашку и исключило T-0001 из фильтра при открытом диалоге. После закрытия диалога карточка сохранилась в той же колонке без плашки.");
  await open(legacy, legacyQuote);
  assertQuestions(legacy, []);
  await close();
  await waitBadge(legacy, false);
  log("PASS при повторном открытии T-0001 цитата осталась в диалоге, а вопрос не открылся снова.");

  const first = question(multiple, newQuote);
  const second = question(multiple, secondQuote);
  const settings = { model: "fixture", effort: "medium" };
  cli(["chat", multiple], { ...settings, text: "Обычная реплика владельца." });
  assertQuestions(multiple, [second, first]);
  await waitBadge(multiple, true);
  await open(multiple, secondQuote);
  const saved = cli(["chat", multiple], { ...settings, text: quotedReply(newQuote) });
  assertQuestions(multiple, [second, first]);
  const request = {
    actor: "manager", to: stage, kind: "decision", replyTo: first,
    ownerAnswerSequence: saved.history.length, text: "Данные за ноябрь подтверждены.",
  };
  cli(["expert-message", multiple], request);
  assertQuestions(multiple, [second]);
  await close();
  await waitBadge(multiple, true);
  await evaluate(`${filter}.click()`);
  await inLane(multiple);
  await until(() => evaluate(`!${card(legacy)}`), "фильтр сохраняет только карточку со вторым вопросом");
  await evaluate(`${filter}.click()`);
  writeFileSync(join(scratch, "second-question"), String(second));
  log("PASS новая передача через expert-message закрыла первый вопрос. После закрытия диалога второй вопрос сохранил плашку и соответствие фильтру.");
}

function fail(error) {
  log("FAIL " + (error.stack ?? error));
  process.exitCode = 1;
}

function finish() {
  for (const window of BrowserWindow.getAllWindows()) {
    window.destroy();
  }
  app.exit(process.exitCode ?? 0);
}

process.on("unhandledRejection", error => {
  fail(error);
  finish();
});
void run().catch(fail).finally(finish);
