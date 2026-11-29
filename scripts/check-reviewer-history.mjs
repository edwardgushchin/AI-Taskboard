import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = electronCheck(import.meta.url, "reviewer-history", 150_000,
  [["--live"], ["--crash"], ["--restart"]]);
const require = createRequire(import.meta.url);
const { app, BrowserWindow } = require("electron");
const root = fileURLToPath(new URL("../", import.meta.url));
const phase = process.argv.at(-1);
const project = join(scratch, "board");
const profile = join(scratch, "profile");
const providerPath = join(scratch, "provider.cjs");
const streamPath = join(scratch, "stream.json");
const completedPath = join(scratch, "complete");
const crashPath = join(scratch, "crash.json");
const metricsPath = join(scratch, "live.json");
const id = "T-0001";
const title = "Проверка истории ревью";
const node = process.env.TASKBOARD_CHECK_NODE;
const notes = [];
const sha256 = value => createHash("sha256").update(value).digest("hex");

app.setPath("appData", scratch);
app.setPath("userData", profile);
app.disableHardwareAcceleration();
process.argv.push("--project", project);

function provider() {
  const { existsSync, readFileSync } = require("node:fs");
  const { createInterface } = require("node:readline");
  const [streamPath, completedPath, phase] = process.argv.slice(2);
  const threadId = phase === "--live" ? "10000000-0000-4000-8000-000000000001" : "10000000-0000-4000-8000-000000000002";
  const turnId = "review-turn";
  const send = value => console.log(JSON.stringify(value));
  const outgoing = (method, params) => send({ method, params: { threadId, turnId, ...params } });
  let timer;
  createInterface({ input: process.stdin }).on("line", line => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    if (method !== "turn/start") {
      send({ id, result: method === "thread/start" ? { thread: { id: threadId } } : {} });
      return;
    }
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    const { batch, ending } = JSON.parse(readFileSync(streamPath, "utf8"));
    for (const [method, payload] of batch) outgoing(method, payload);
    if (phase === "--live") {
      timer = setInterval(() => {
        if (!existsSync(completedPath)) return;
        clearInterval(timer);
        for (const [method, payload] of ending) outgoing(method, payload);
        outgoing("turn/completed", { turn: { id: turnId, status: "completed" } });
      }, 30);
    }
  }).on("close", () => clearInterval(timer));
}

function fixture() {
  const batch = [];
  const expected = [];
  const note = (id, text, phase = "commentary") => ({ id, type: "agentMessage", phase, text, status: "completed" });
  const command = (id, aggregatedOutput, status = "completed") => ({
    id, type: "commandExecution", command: "qa-check " + id, aggregatedOutput, status,
    ...(status === "completed" ? { exitCode: 0 } : {}),
  });
  const record = item => {
    batch.push([item.status === "completed" ? "item/completed" : "item/started", { item }]);
    expected.push({ id: item.id, text: item.text ??
      (item.aggregatedOutput + (item.status === "completed" ? "\nExit code: 0" : "")) });
  };
  record(note("first-note", "Начало длинного ревью. Сверяю исходные данные."));
  record(command("early-command", "Первый вывод", "inProgress"));
  for (let number = 1; number <= 48; number++) {
    const index = String(number).padStart(2, "0");
    record(command("command-" + index, ("Результат " + index + " со сверкой входных данных.\n").repeat(72)));
    if (number % 4 === 0) record(note("note-" + index, "Промежуточное сообщение " + index + "."));
  }
  const report = { summary: "Новая попытка завершена. Критерии проверены.", findings: [],
    evidence: ["Сохранён последний результат."], needsHuman: false, verifyRisk: false, ownerQuestion: null };
  const late = "Первый вывод\nЗапоздавший результат первой команды.";
  const last = note("final-result", JSON.stringify(report), "final_answer");
  return {
    batch, expected, late, report,
    ending: [
      ["item/commandExecution/outputDelta", { itemId: "early-command", delta: late.slice("Первый вывод".length) }],
      ["item/completed", { item: command("early-command", "Первый вывод") }],
      ["item/completed", { item: last }],
    ],
    final: { id: last.id, text: last.text },
  };
}

function seed() {
  const { initializeBoard, locateBoard } = require("../src/cli/storage.ts");
  const { createTask } = require("../src/cli/tasks.ts");
  const { record } = require("../src/cli/model.ts");
  mkdirSync(project);
  mkdirSync(profile);
  writeFileSync(join(profile, "appearance.json"), JSON.stringify({ language: "ru" }));
  const store = initializeBoard(locateBoard(project, true), store => store);
  const card = store.create(createTask(id, { title, criteria: ["Ранние события сохранены."] }));
  store.save(record(card, "submit", "agent", "review", "Сдача для проверки журнала."));
  const path = join(project, ".tasks", "reviewer-chat");
  mkdirSync(path);
  const timestamp = Date.now() - 1_000;
  const oldAt = new Date(timestamp).toISOString();
  const oldItems = [
    { id: "truncated", type: "truncated", title: "", text: "", status: "" },
    { id: "legacy-note", type: "agentMessage", title: "", text: "Сохранившееся сообщение прежнего ревью.",
      status: "completed", phase: "commentary", at: oldAt },
    { id: "legacy-result", type: "agentMessage", title: "", text: "Сохранившийся результат прежнего ревью.",
      status: "completed", phase: "final_answer", at: oldAt },
  ];
  writeFileSync(join(path, id + ".json"), JSON.stringify([
    { id: "legacy", at: oldAt, durationMs: 500, finishedAt: new Date(timestamp + 500).toISOString(), items: oldItems },
  ]));
  writeFileSync(providerPath, "(" + provider.toString() + ")();\n");
  writeFileSync(streamPath, JSON.stringify(fixture()));
}

async function waitFor(probe, label) {
  const started = performance.now();
  do {
    const value = await probe();
    if (value) return value;
    await delay(30);
  } while (performance.now() - started < 15_000);
  throw new Error("Не дождались: " + label);
}

async function runFixtureProvider(observer) {
  const { withReviewerChat } = require("../src/desktop/reviewer-chat.ts");
  const source = new URL("../src/desktop/codex-chat.ts", import.meta.url);
  const code = readFileSync(source, "utf8");
  const clientImport = "configuredCodex, executorFullAccess";
  assert.equal(code.split(clientImport).length, 2, "Подменяется только выбор исполняемого файла Codex.");
  const client = { path: node, args: [providerPath, streamPath, completedPath, phase] };
  const instrumented = code.replace(clientImport, "executorFullAccess")
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, source).href))
    .concat("\nconst configuredCodex = async () => (" + JSON.stringify(client) + ");\n");
  const entry = join(scratch, "fixture-codex-chat.mjs");
  writeFileSync(entry, require("esbuild").transformSync(instrumented, { loader: "ts", format: "esm" }).code);
  const { reviewWithCodex } = await import(pathToFileURL(entry).href);
  return withReviewerChat(project, id, observer, publish => reviewWithCodex(profile, project, undefined,
    "Проверь синтетическую сдачу", [], () => assert.fail("Провайдер запросил инструмент."),
    new AbortController().signal, async () => {}, undefined, publish), undefined, undefined, value => value);
}

const feed = "document.querySelector('#task-chat-work')";
const closeCard = "document.querySelector('#close-sheet').click()";
const selectWork = "document.querySelector('[aria-controls=task-chat-work]').click()";
const row = id => feed + ".querySelector('[data-item$=\":" + id + "\"]')";

async function run() {
  console.log("Проверка журнала ревью: " + phase);
  if (phase === "--live") seed();
  if (phase === "--crash") {
    const { readReviewerChat } = require("../src/desktop/reviewer-chat.ts");
    const { expected } = JSON.parse(readFileSync(streamPath, "utf8"));
    await runFixtureProvider(() => {
      const active = readReviewerChat(project, id).at(-1);
      if (active?.durationMs !== undefined || active?.items.length !== expected.length) return;
      assert.deepEqual(active.items.map(({ id, text }) => ({ id, text })), expected);
      writeFileSync(crashPath, JSON.stringify({ pid: process.pid, id: active.id }));
      process.exit(0); // Exit before withReviewerChat can finalize the unfinished attempt.
    });
    assert.fail("Провайдер завершился до аварийного выхода.");
  }
  require("../src/desktop/main.ts");
  const window = await waitFor(async () => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window?.webContents.isLoading()) return false;
    return window && await window.webContents.executeJavaScript(
      `typeof frame !== 'undefined' && frame.project === ${JSON.stringify(project)} &&
        Boolean(document.querySelector('.task-card'))`) && window;
  }, "открытие доски");
  const contents = window.webContents;
  contents.setBackgroundThrottling(false);
  if (window.isMaximized()) window.unmaximize();
  window.setContentSize(1320, 900);
  assert.deepEqual(window.getContentSize(), [1320, 900]);
  assert.equal(contents.getZoomFactor(), 1);
  const evaluate = script => contents.executeJavaScript(script);
  const closed = () => evaluate("!document.querySelector('#sheet').open && !document.querySelector('#sheet .task-chat')");
  const close = async () => {
    await evaluate(closeCard);
    await waitFor(closed, "панель закрыта");
  };
  const open = async () => {
    await waitFor(closed, "предыдущая панель закрыта");
    await evaluate("document.querySelector('.task-card').click()");
    await waitFor(async () => {
      const state = await evaluate(`({
        error: document.querySelector('#sheet-notice:not([hidden])')?.innerText,
        ready: Boolean(document.querySelector('#sheet[open] [aria-controls=task-chat-work]'))
      })`);
      assert.ok(!state.error, state.error);
      return state.ready;
    }, "открытие карточки");
    if (!await evaluate("Boolean(" + feed + "?.checkVisibility())")) await evaluate(selectWork);
    await waitFor(() => evaluate("Boolean(" + feed + "?.checkVisibility())"), "вкладка «Ход работы»");
  };
  const readAttempts = async () => {
    const response = await evaluate(`api.reviewerChat(${JSON.stringify(id)})`);
    assert.equal(response.ok, true, JSON.stringify(response.error));
    return response.data.attempts;
  };
  const stream = JSON.parse(readFileSync(streamPath, "utf8"));
  const streamBytes = Buffer.byteLength(JSON.stringify(stream.batch));
  assert.ok(streamBytes > 96_000);
  const expected = stream.expected;
  const updated = expected.map(item => item.id === "early-command"
    ? { ...item, text: stream.late + "\nExit code: 0" } : item);
  updated.push(stream.final);
  const compare = (attempt, items) => {
    assert.deepEqual(attempt.items.map(({ id, text }) => ({ id, text })), items);
  };
  const verifyRows = async (attempt, items) => {
    const saved = items.map(item => item.id);
    const idPrefix = JSON.stringify(":" + attempt.id + ":");
    const actual = await evaluate(`[...${feed}.querySelectorAll('[data-item]')]
      .filter(row => row.dataset.item.includes(${idPrefix}))
      .map(row => ({ id: row.dataset.item.split(':').at(-1), visible: row.checkVisibility() }))`);
    assert.deepEqual(actual, saved.map(id => ({ id, visible: true })));
  };
  await open();

  if (phase === "--live") {
    await evaluate("document.querySelector('[aria-controls=task-chat-dialogue]').click()");
    const running = runFixtureProvider(() => contents.send("chat:update", { project, id, type: "reviewer-chat" }));
    const failed = running.then(() => new Promise(() => {}));
    const active = await Promise.race([failed, waitFor(async () => (await readAttempts()).find(
      attempt => attempt.durationMs === undefined && attempt.items.length === expected.length,
    ), "провайдер прислал длинную пачку")]);
    const start = performance.now();
    await evaluate(selectWork);
    await waitFor(() => evaluate(`Boolean(${row("command-48")})`), "полная лента при открытии вкладки");
    const openedIn = Math.round(performance.now() - start);
    compare(active, expected);
    await verifyRows(active, expected);

    const earlier = await evaluate(`(() => {
      const panel = ${feed};
      const bounds = panel.getBoundingClientRect();
      return { x: Math.round((bounds.left + bounds.right) / 2), y: Math.round((bounds.top + bounds.bottom) / 2),
        scroll: panel.scrollTop, height: panel.scrollHeight };
    })()`);
    assert.ok(earlier.scroll > 0, "Длинная лента открывается у последних записей.");
    contents.debugger.attach();
    try {
      await contents.debugger.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseWheel", x: earlier.x, y: earlier.y, deltaX: 0, deltaY: -earlier.height,
      });
    } finally {
      contents.debugger.detach();
    }
    await waitFor(() => evaluate(`Math.abs(${feed}.scrollTop) < 5`), "прокрутка к началу без загрузки");
    await evaluate(`${row("early-command")}.scrollIntoView({ block: 'center' });
      ${row("early-command")}.querySelector('summary').click()`);
    assert.equal(await evaluate(`${row("early-command")}.querySelector('pre').checkVisibility()`), true);
    await waitFor(() => evaluate(`Math.abs(${row("early-command")}.getBoundingClientRect().top - ${feed}.getBoundingClientRect().top) < 350`),
      "первая команда в видимой области");
    const offset = () => evaluate(`${row("early-command")}.getBoundingClientRect().top - ${feed}.getBoundingClientRect().top`);
    const initialOffset = await offset();
    writeFileSync(completedPath, "");
    await running;
    const finished = await waitFor(async () => {
      if (await evaluate(`!${row("final-result")}`)) return false;
      return (await readAttempts()).find(attempt => attempt.id === active.id && attempt.durationMs !== undefined);
    }, "завершение той же попытки");
    compare(finished, updated);
    await verifyRows(finished, updated);
    assert.ok(Math.abs(await offset() - initialOffset) < 24, "Запоздавший результат сохраняет место чтения.");
    assert.match(await evaluate(`${row("early-command")}.innerText`), /Запоздавший результат первой команды/);
    assert.match(await evaluate(`${row("final-result")}.innerText`), /Новая попытка завершена/);
    await close();
    await open();
    await waitFor(async () => Math.abs(await offset() - initialOffset) < 24, "место чтения после повторного открытия");
    await verifyRows(finished, updated);
    assert.equal(await evaluate(`${row("first-note")}.checkVisibility()`), true);
    await evaluate(`if (!${row("early-command")}.open) ${row("early-command")}.querySelector('summary').click();
      ${feed}.scrollTop = 0`);
    await snapshot(contents);
    await close();
    writeFileSync(metricsPath, JSON.stringify({ openedIn, streamBytes, pid: process.pid, id: active.id }));
    return;
  }

  const { pid: crashPid, id: crashId } = JSON.parse(readFileSync(crashPath, "utf8"));
  const live = JSON.parse(readFileSync(metricsPath, "utf8"));
  assert.notEqual(process.pid, live.pid);
  assert.notEqual(process.pid, crashPid);
  const restarted = await waitFor(async () => {
    if (!await evaluate(`Boolean(${row("final-result")})`)) return false;
    const attempts = await readAttempts();
    return attempts.length === 3 && attempts;
  }, "три попытки после перезапуска");
  const [legacy, completed, interrupted] = restarted;
  assert.equal(legacy.id, "legacy");
  assert.equal(completed.id, live.id);
  assert.equal(interrupted.id, crashId);
  assert.equal(interrupted.interrupted, true);
  assert.equal(interrupted.durationMs, undefined);
  compare(completed, updated);
  await verifyRows(completed, updated);
  compare(interrupted, expected);
  await verifyRows(interrupted, expected);
  const text = await evaluate(feed + ".innerText");
  assert.match(text, /Часть событий.*утрачена/iu);
  assert.match(text, /Сохранившееся сообщение прежнего ревью/);
  assert.match(text, /Сохранившийся результат прежнего ревью/);
  assert.match(text, /Ревью прервано/);
  const legacyOffset = () => evaluate(`${row("legacy-note")}.getBoundingClientRect().top - ${feed}.getBoundingClientRect().top`);
  await evaluate(`${row("legacy-note")}.scrollIntoView({ block: 'start' })`);
  await waitFor(async () => Math.abs(await legacyOffset()) < 32, "позиция в прежней попытке");
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const offsetBeforeClose = await legacyOffset();
  await close();
  await open();
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const offsetAfterOpen = await legacyOffset();
  assert.ok(Math.abs(offsetAfterOpen - offsetBeforeClose) < 32,
    `Позиция прежней попытки до закрытия ${offsetBeforeClose} px, после открытия ${offsetAfterOpen} px.`);
  await close();
  console.log("После перезапуска сверены три попытки и место чтения.");

  const samples = [];
  contents.debugger.attach();
  try {
    for (let cycle = 1; cycle <= 9; cycle++) {
      const before = performance.now();
      await open();
      await waitFor(() => evaluate(`Boolean(${row("command-48")})`), "длинная лента открыта");
      const readyMs = Math.round(performance.now() - before);
      await evaluate(`(globalThis.reviewPanelRefs ??= []).push(new WeakRef(${feed}));
        if (${cycle} === 9) globalThis.retainedReviewPanelControl = ${feed};
        document.querySelector('[aria-controls=task-chat-dialogue]').click();
        ${selectWork};
        ${closeCard}`);
      await waitFor(closed, "панель закрыта");
      await delay(1500);
      await contents.debugger.sendCommand("HeapProfiler.collectGarbage");
      const heap = await contents.debugger.sendCommand("Runtime.getHeapUsage");
      const retained = await evaluate("reviewPanelRefs.flatMap((ref, index) => ref.deref() ? [index + 1] : [])");
      assert.deepEqual(retained, cycle === 9 ? [9] : [],
        `Цикл ${cycle}: сборщик освобождает закрытые панели, кроме удерживаемого контроля.`);
      const windows = BrowserWindow.getAllWindows();
      assert.deepEqual(windows, [window]);
      samples.push({ cycle, readyMs, usedHeapBytes: heap.usedSize, rendererPid: contents.getOSProcessId(), retained,
        processes: app.getAppMetrics().map(({ pid, type, memory }) => ({ pid, type, privateKiB: memory.privateBytes })) });
      console.log(`Цикл ${cycle}/9: лента готова за ${readyMs} мс, удержано панелей: ${retained.length}.`);
    }
    await evaluate("delete globalThis.retainedReviewPanelControl");
    await contents.debugger.sendCommand("HeapProfiler.collectGarbage");
    assert.deepEqual(await evaluate("reviewPanelRefs.filter(ref => ref.deref()).length"), 0);
  } finally {
    contents.debugger.detach();
  }
  notes.push(`Поток: ${live.streamBytes} байт входных уведомлений (без завершающей пачки), ${expected.length} живых записей, ${updated.length} завершённых.`);
  notes.push(`Активная лента: ${live.openedIn} мс от нажатия «Ход работы» до появления полной пачки. Проверены прокрутка колесом, раскрытие только первой команды, позднее обновление её вывода, позиция чтения и повторное открытие.`);
  notes.push(`Перезапуск: PID ${live.pid} (завершение), ${crashPid} (выход без финализации), ${process.pid} (чтение). Обе новые попытки сверены с источником по идентификаторам, тексту, порядку и отсутствию дублей.`);
  notes.push("Старый JSON: пояснение об утрате и обе сохранившиеся записи видны. Место чтения в прежней попытке восстановилось после закрытия и повторного открытия. Незавершённая попытка показана как прерванная.");
  notes.push("Освобождение памяти: 8 циклов закрытия с принудительной GC, включая два цикла прогрева. Девятый цикл удержан положительным контролем и освобождён после удаления ссылки. Окно и PID renderer сохранялись.");
  writeReport(samples);
}

async function snapshot(contents) {
  await delay(200);
  const capture = await contents.capturePage();
  assert.deepEqual(capture.getSize(), { width: 1320, height: 900 });
  const png = capture.toPNG();
  assert.ok(png.length > 10_000 && png.length <= 4 * 1024 * 1024);
  writeFileSync(join(artifacts, "review-history.png"), png);
}

function writeReport(samples) {
  const gitHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  const paths = [
    "scripts/check-reviewer-history.mjs", "scripts/electron-check.mjs", "src/desktop/main.ts", "src/desktop/codex-chat.ts",
    "src/desktop/run-activity.ts", "src/desktop/reviewer-chat.ts", "src/desktop/chat.js", "src/desktop/preload.cjs",
    "src/desktop/renderer.js", "src/desktop/styles.css", "src/desktop/locales/en.json", "src/desktop/locales/ru.json",
  ];
  const lines = [
    "T-0400. Длинный журнал ревью в Windows Electron.",
    "Команда: node scripts/check-reviewer-history.mjs --artifacts .tasks/qa",
    `Среда: ${process.platform} ${process.arch} ${release()}; Node ${process.versions.node}; Electron ${process.versions.electron}; Chromium ${process.versions.chrome}. Размер содержимого окна 1320 × 900, масштаб 100%.`,
    "Штатное приложение, IPC и временная доска. Вызван reviewWithCodex с заглушкой App Server. Заменяется только выбор исполняемого файла провайдера. Независимый реальный сетевой провайдер, Linux, macOS и упаковка не проверялись.",
    ...notes,
    ...samples.map(sample => JSON.stringify(sample)),
    `HEAD: ${gitHead}`,
    "SHA-256 исходников UTF-8 с LF, как в Git:",
    ...paths.map(path => sha256(readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n")) + "  " + path),
    sha256(readFileSync(join(artifacts, "review-history.png"))) + "  review-history.png (байты PNG)",
    "",
  ];
  writeFileSync(join(artifacts, "review-history.txt"), lines.join("\n"));
  console.log("PASS: длинная история ревью, перезапуск, утрата в старой попытке и освобождение панелей.");
}

run().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
