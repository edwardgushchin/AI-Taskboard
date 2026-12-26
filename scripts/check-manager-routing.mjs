import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readTask } from "../src/cli/archive.ts";
import { locateBoard, onBoard } from "../src/cli/storage.ts";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";
import { pendingManagerRoutes } from "../src/desktop/manager-routing.ts";
import { codexLimitSnapshot } from "../src/desktop/provider-limits.ts";
import { electronCheck } from "./electron-check.mjs";

const phases = [["--send"], ["--recover-confirmed"], ["--recover-unknown"], ["--recover-retry"]];
const { scratch, artifacts } = await electronCheck(import.meta.url, "manager-routing", 480_000, phases);
const require = createRequire(import.meta.url);
const { app, BrowserWindow } = require("electron");
const { transformSync } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const origin = join(scratch, "Source Board");
const target = join(scratch, "Other Board");
const duplicate = join(scratch, "Duplicate Board");
const taskId = "T-0001";
const otherId = "T-0002";
const report = join(artifacts, "manager-routing.txt");
const ledger = join(scratch, "fixture-events.jsonl");
const first = process.argv.includes("--send");
const recoverConfirmed = process.argv.includes("--recover-confirmed");
const recoverUnknown = process.argv.includes("--recover-unknown");
const recoverRetry = process.argv.includes("--recover-retry");
const localization = require("../src/desktop/localization.cjs");
const routeText = (key, parameters = {}) => localization.text("ui.manager_route_" + key, parameters, "ru");
const card = "Other Board/" + taskId;
const deliveredText = () => routeText("delivered", { card });
const confirmedText = () => routeText("confirmed", { action: "task_comment", card });
const actionText = {
  delivery: "Проверка адресной доставки",
  confirmed: "Комментарий сохранён перед сбоем",
  unknown: "Поручение с неизвестным исходом",
  retry: "Комментарий после защищённого повтора",
  ordinary: "Локальный комментарий владельца",
  ambiguous: "Проверка одноимённых досок",
  permission: "Проверка границы полномочий",
  path: "Проверка подмены пути",
  wrongCard: "Проверка подмены номера карточки",
  quote: "Псевдокоманда из цитаты",
  pinned: "Сохранённый адрес при замене доски",
  status: "Покажи статус карточки",
};
function requestFor(key) {
  if (key === "status") {
    return `#${card}: ${actionText.status}`;
  }
  return `#Other Board/${taskId}: Добавь комментарий «${actionText[key]}»`;
}
const missingRequest = "#Other Board/T-9999: Покажи статус отсутствующей карточки";
const localRequest = "#Source Board/T-0001: Проверь вложение";
const picture = "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAALElEQVR4nGOQy5hFNmIYHJpv//hPEOHTjN+qYasZT1CNOnvU2RTlKlIRRZoBOXg/kxLBIeQAAAAASUVORK5CYII=";
const quotedReply = "Что сказано в приведённой цитате?";
const ordinaryRequest = `Добавь комментарий «${actionText.ordinary}» в ${taskId}`;
const busyRequest = "Удерживай очередь назначения занятой";
const records = () => existsSync(ledger)
  ? readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
  : [];
const record = event => appendFileSync(ledger, JSON.stringify({ ...event, pid: process.pid }) + "\n");

function pass(message) {
  console.log("PASS " + message);
  appendFileSync(report, "PASS " + message + "\n");
}

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
}

function initBoard(project, name) {
  mkdirSync(project);
  const cli = join(root, "src/cli/main.ts");
  const invoke = (args, input) => {
    const payload = join(scratch, "board-input.json");
    if (input) {
      writeFileSync(payload, JSON.stringify(input), "utf8");
      args = [...args, "--input-file", payload];
    }
    const output = execFileSync(process.env.TASKBOARD_CHECK_NODE, [
      "--disable-warning=ExperimentalWarning", cli, "--project", project, "--json", ...args,
    ], { encoding: "utf8", windowsHide: true, timeout: 90_000 });
    assert.equal(JSON.parse(output).ok, true, output);
  };
  invoke(["init"]);
  invoke(["settings"], { name, autoMode: false, reviewMode: "human" });
  onBoard(locateBoard(project), store => {
    for (const id of [taskId, otherId]) {
      store.create(createTask(id, {
        title: `${project === origin ? "Исходная" : "Целевая"} карточка ${id}`,
        description: "Синтетическая карточка для скрытой проверки.",
        tags: ["проверка"],
      }));
    }
  });
}

function task(project, id = taskId) {
  return onBoard(locateBoard(project), store => readTask(store, id));
}

function comments(project, id = taskId) {
  return task(project, id).history.filter(event => event.action === "comment").map(event => event.text);
}

async function eventually(probe, label, timeout = 90_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const result = await probe();
    if (result) {
      return result;
    }
    await delay(30);
  }
  throw new Error("Не дождались: " + label);
}

function evaluate(window, source) {
  return window.webContents.executeJavaScript(source);
}

async function ready(window, project) {
  try {
    await eventually(() => !window.webContents.isLoading() && evaluate(window, `
      frame.project === ${JSON.stringify(project)} && Boolean(document.querySelector("#board-draft textarea"))
    `), "загрузка доски " + project);
  } catch (error) {
    console.error(await evaluate(window, "document.body.innerText.slice(0, 500)"));
    throw error;
  }
}

async function submit(window, text) {
  await evaluate(window, `
    (() => {
      const input = document.querySelector("#board-draft textarea[name=request]");
      input.click();
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.form.querySelector(".chat-send").click();
    })()
  `);
}

function dialogue(window) {
  return evaluate(window, `(() => {
    const log = document.querySelector("#board-draft .board-chat-log");
    log.scrollTop = log.scrollHeight;
    return log.innerText;
  })()`);
}

function queue(window, project) {
  return evaluate(window, `window.taskboard.boardQueue(${JSON.stringify(project)}, "list")`)
    .then(result => {
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.data;
    });
}

function matchingProviderCalls(key) {
  return records().filter(event => event.type === "turn" && event.prompt === requestFor(key));
}

async function waitForReply(window, text) {
  try {
    await eventually(async () => (await dialogue(window)).includes(text), "ответ «" + text + "»");
  } catch (error) {
    console.error(await dialogue(window));
    throw error;
  }
}

async function waitForRouteResult(window, key, expected) {
  await eventually(async () => {
    const history = await dialogue(window);
    const request = history.lastIndexOf(actionText[key]);
    if (request < 0) {
      return false;
    }
    const delivered = history.indexOf(deliveredText(), request);
    return delivered >= 0 && history.includes(expected, delivered);
  }, "доставка и результат для «" + actionText[key] + "»");
}

async function capture(window, name, expected) {
  await evaluate(window, "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const visible = await dialogue(window);
  for (const text of expected) {
    assert.ok(visible.includes(text), visible);
  }
  const boards = await evaluate(window, `Array.from(
    document.querySelectorAll('#board-draft .board-chat-log a[data-task="T-0001"]'),
    link => link.dataset.taskBoard
  )`);
  assert.ok(boards.includes("Other Board"));
  if (name === "manager-route-delivered.png") {
    assert.deepEqual(boards, ["Other Board", "Other Board"]);
  }
  const image = await window.webContents.capturePage();
  assert.deepEqual(image.getSize(), { width: 1280, height: 900 });
  const png = image.toPNG();
  assert.ok(png.length <= 4 * 1024 * 1024);
  writeFileSync(join(artifacts, name), png);
  appendFileSync(report, `PNG 1280 × 900, SHA-256 ${name}: ${createHash("sha256").update(png).digest("hex")}\n`);
}

const replace = (source, before, after) => {
  assert.ok(source.includes(before), "Не найдена граница стенда: " + before);
  return source.replace(before, after);
};

function loadDesktop() {
  const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
  const routingUrl = new URL("./manager-routing.ts", sourceUrl);
  const absolutes = (source, url) => source.replaceAll("import.meta.url", JSON.stringify(url.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, url).href));
  const instrument = (script, source) => writeFileSync(script, transformSync(source, { loader: "ts", format: "esm" }).code);
  const routingEntry = join(scratch, "routing-receipts.mjs");
  const routeWriter = 'writeJson(routePath(project, "receipts", id), receipt);';
  const routing = replace(readFileSync(routingUrl, "utf8"), routeWriter, [
    'globalThis.routingBreakpoint("before", project, id, receipt);',
    routeWriter,
    'globalThis.routingBreakpoint("after", project, id, receipt);',
  ].join("\n"));
  instrument(routingEntry, absolutes(routing, routingUrl));
  const imports = 'readManagerTurn, readTaskRunHistory, replyToBoard, replyToTask';
  const limits = 'cachedProviderLimits("Codex", readCodexLimits)';
  let source = readFileSync(sourceUrl, "utf8");
  source = replace(source, imports, "readTaskRunHistory, replyToTask");
  source = replace(source, limits, 'cachedProviderLimits("Codex", globalThis.routingLimits)');
  source = replace(source, 'cachedProviderLimits("Kimi", readKimiLimits)', 'cachedProviderLimits("Kimi", async () => undefined)');
  source = replace(absolutes(source, sourceUrl), JSON.stringify(routingUrl.href), JSON.stringify(pathToFileURL(routingEntry).href));
  const entry = join(scratch, "routing-desktop.mjs");
  const input = `
    const replyToBoard = (...args) => globalThis.routingProvider(...args);
    const readManagerTurn = (...args) => globalThis.routingInspection(...args);
    ${source}
    globalThis.routingFixture = {
      async open(project) {
        const state = createWindow();
        await state.ready;
        await openProject(state.active, project);
        return state.window;
      },
      repeat: project => broadcastBoardChat(project, "orchestrator-queue"),
      close: window => window.destroy(),
      tabs: project => subscriptions.get(project)?.tabs.size ?? 0,
    };
  `;
  instrument(entry, input);
  require(entry);
}

function installProvider() {
  const unblock = Promise.withResolvers();
  const local = Promise.withResolvers();
  globalThis.routingProvider = async (_profile, project, prompt, images, run, _tools, _instructions, signal, session) => {
    record({ type: "turn", project, prompt, id: session.messageId });
    session.onControl({ interrupt() {} }, "Routing fixture");
    session.onMessage(session.messageId);
    if (prompt === busyRequest) {
      await unblock.promise;
      return { text: "Очередь назначения освобождена", model: "Routing fixture" };
    }
    if (prompt === localRequest) {
      assert.equal(project, origin);
      assert.deepEqual(images, ["data:image/png;base64," + picture]);
      record({ type: "local-image" });
      await local.promise;
      return { text: "Локальное вложение получено", model: "Routing fixture" };
    }
    if (prompt === missingRequest) {
      assert.equal(project, target);
      const result = await run("task_show", { id: "T-9999" }, signal);
      assert.equal(result.ok, false);
      record({ type: "read-error", code: result.error.code });
      return { text: "Карточка недоступна", model: "Routing fixture" };
    }
    if (prompt === quotedReply || (prompt.includes(quotedReply) && prompt.includes(actionText.quote))) {
      return { text: "В цитате показан пример поручения", model: "Routing fixture" };
    }
    const cases = Object.keys(actionText).filter(key => requestFor(key) === prompt);
    const key = prompt === ordinaryRequest ? "ordinary" : cases[0];
    assert.ok(key, "Неожиданный запрос: " + prompt);
    assert.equal(project, key === "ordinary" ? origin : target);
    const revision = task(project).revision;
    if (key === "status" || key === "delivery") {
      const result = await run("task_show", { id: taskId }, signal);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.data.status, "draft");
      assert.equal(result.data.revision, revision);
      record({ type: "read", key, revision });
      if (key === "status") {
        return { text: "Карточка в черновиках", model: "Routing fixture" };
      }
    }
    const fields = { id: taskId, revision, text: actionText[key] };
    let name = "task_comment";
    if (key === "permission") {
      name = "task_accept";
    }
    if (key === "wrongCard") {
      fields.id = otherId;
    }
    if (key === "path") {
      fields.project = origin;
    }
    const result = await run(name, fields, signal);
    record({ type: "tool", key, name, ok: result.ok, error: result.error?.code });
    if (["wrongCard", "path", "permission"].includes(key)) {
      assert.equal(result.ok, false, JSON.stringify(result));
      return { text: "Изменение отклонено", model: "Routing fixture" };
    }
    assert.equal(result.ok, true, JSON.stringify(result));
    if (key === "delivery") {
      const repeat = await run(name, fields, signal);
      record({ type: "repeat", key, ok: repeat.ok });
      assert.deepEqual(comments(target), [actionText.delivery]);
    }
    return { text: "Операция подтверждена провайдером", model: "Routing fixture" };
  };
  globalThis.routingInspection = (_profile, _project, reference) => {
    record({ type: "inspection", reference });
    return { status: "unknown", items: [] };
  };
  globalThis.routingLimits = async () => codexLimitSnapshot({
    rateLimits: {
      primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: Date.now() / 1000 + 3600 },
      secondary: null,
    },
  });
  return { releaseTarget: unblock.resolve, releaseSource: local.resolve };
}

async function openWindow(project) {
  const window = await globalThis.routingFixture.open(project);
  await ready(window, project);
  window.setContentSize(1280, 900);
  return window;
}

async function showDialogue(window) {
  await evaluate(window, 'document.querySelector("#board-draft textarea[name=request]").click()');
  await eventually(() => evaluate(window, 'document.querySelector("#board-draft").hasAttribute("data-open")'),
    "открытие истории исходного диалога");
}

function commentEvent(project, text) {
  return task(project).history.filter(event => event.action === "comment" && event.text === text);
}

async function exerciseDelivery(source, peer, destination, releaseTarget) {
  assert.deepEqual(comments(origin), []);
  assert.deepEqual(comments(target), []);
  assert.equal(task(origin).id, task(target).id);
  await submit(destination, busyRequest);
  await eventually(() => runtimeEntries(target).find(entry => entry.task === "manager:dialogue"),
    "активный ход назначения");
  await submit(source, requestFor("delivery"));
  const job = await eventually(async () => (await queue(destination, target)).find(job => job.draft === requestFor("delivery")),
    "сохранённое поручение за занятым целевым ходом");
  await Promise.all([source, peer].map(window => waitForReply(window, deliveredText())));
  globalThis.routingFixture.repeat(origin);
  globalThis.routingFixture.repeat(target);
  assert.equal((await queue(destination, target)).filter(entry => entry.id === job.id).length, 1);
  assert.equal(matchingProviderCalls("delivery").length, 0);
  assert.deepEqual(comments(target), []);
  pass("Занятый целевой менеджер удержал одно поручение в очереди после повторных уведомлений. Оба исходных окна показали доставку.");
  releaseTarget();
  await Promise.all([source, peer].map(window => waitForReply(window, confirmedText())));
  assert.deepEqual(comments(origin), []);
  assert.deepEqual(comments(target), [actionText.delivery]);
  assert.equal(commentEvent(target, actionText.delivery)[0].managerRequestId, job.id);
  const [turn, ...duplicateTurns] = matchingProviderCalls("delivery");
  assert.ok(turn);
  assert.deepEqual(duplicateTurns, []);
  assert.equal(turn.project, target);
  assert.equal(turn.id, job.id);
  assert.equal(records().filter(event => event.type === "read" && event.key === "delivery").length, 1);
  assert.equal(records().filter(event => event.type === "repeat" && event.key === "delivery").length, 1);
  await capture(source, "manager-route-delivered.png", [actionText.delivery, deliveredText(), confirmedText()]);
  pass("После снятия занятости целевой менеджер один раз получил исходный текст. Повтор вызова не дал второй записи. По T-0001 исходной доски записей 0, целевой — 1.");
  pass("Чтение task_show перед записью не завершило поручение досрочно. Исходный диалог подтвердил task_comment.");
}

async function exerciseReading(source) {
  const revision = task(target).revision;
  await submit(source, requestFor("status"));
  await waitForRouteResult(source, "status", routeText("read", { card, status: "draft", revision }));
  assert.equal(matchingProviderCalls("status").length, 1);
  await submit(source, missingRequest);
  const error = await eventually(() => records().find(event => event.type === "read-error"), "ошибка чтения");
  assert.equal(error.code, "TASK_NOT_FOUND");
  await waitForReply(source, error.code);
  assert.equal(task(target).revision, revision);
  pass("Исходный диалог показал статус draft и ревизию, а для отсутствующей T-9999 вернул TASK_NOT_FOUND. Карточка не менялась.");
}

async function exercisePinnedAddress(source, destination, releaseSource) {
  const attach = draft => evaluate(source, `window.taskboard.boardQueue(
    ${JSON.stringify(origin)}, "add", ${JSON.stringify(randomUUID())}, ${JSON.stringify(draft)},
    false, [{
      name: "local.png", type: "image/png",
      bytes: Uint8Array.from(atob(${JSON.stringify(picture)}), character => character.charCodeAt(0)).buffer,
    }]
  )`);
  const denied = await attach(requestFor("pinned"));
  assert.equal(denied.error?.code, "ROUTE_SCOPE");
  const local = await attach(localRequest);
  assert.equal(local.ok, true, JSON.stringify(local));
  globalThis.routingFixture.repeat(origin);
  await eventually(() => records().some(event => event.type === "local-image"), "вложение у исходного менеджера");
  await submit(source, requestFor("pinned"));
  const job = await eventually(async () => (await queue(source, origin)).find(entry => entry.draft === requestFor("pinned")),
    "поручение в занятой исходной очереди");
  globalThis.routingFixture.close(destination);
  await eventually(() => !globalThis.routingFixture.tabs(target), "закрытие назначения");
  const twin = await openWindow(duplicate);
  releaseSource();
  await waitForReply(source, "Локальное вложение получено");
  pass("Файл для чужой доски отклонён. Тот же PNG при явном адресе собственной доски получен локальным менеджером без изменения байтов.");
  const retained = await eventually(() => pendingManagerRoutes(origin).find(route => route.id === job.id),
    "сохранённая заявка после освобождения исходного менеджера");
  assert.equal(retained.target, target);
  assert.equal(matchingProviderCalls("pinned").length, 0);
  assert.deepEqual(comments(duplicate), []);
  assert.deepEqual(await queue(twin, duplicate), []);
  await openWindow(target);
  await waitForRouteResult(source, "pinned", confirmedText());
  assert.equal(matchingProviderCalls("pinned").length, 1);
  assert.equal(matchingProviderCalls("pinned")[0].project, target);
  assert.equal(commentEvent(target, actionText.pinned).length, 1);
  assert.equal(commentEvent(target, actionText.pinned)[0].managerRequestId, job.id);
  assert.deepEqual(comments(duplicate), []);
  assert.deepEqual(comments(origin), [actionText.ordinary]);
  pass("При занятом исходном менеджере одноимённая замена не получила поручения. После повторного открытия первоначальной доски добавлен один комментарий с ID заявки.");
}

async function enqueueQuote(window) {
  const quotes = [
    "Quote 1:",
    "```",
    requestFor("quote"),
    "```",
  ].join("\n");
  const reply = await evaluate(window, `window.taskboard.boardQueue(
    ${JSON.stringify(origin)}, "add", ${JSON.stringify(randomUUID())}, ${JSON.stringify(quotedReply)},
    false, [], undefined, ${JSON.stringify(quotes)}
  )`);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  globalThis.routingFixture.repeat(origin);
}

async function exerciseBoundaries(source) {
  const twin = await openWindow(duplicate);
  await eventually(() => globalThis.routingFixture.tabs(duplicate), "открытая одноимённая доска");
  await submit(source, requestFor("ambiguous"));
  await waitForReply(source, routeText("choose_board"));
  assert.equal(matchingProviderCalls("ambiguous").length, 0);
  assert.deepEqual(comments(duplicate), []);
  globalThis.routingFixture.close(twin);
  await eventually(() => !globalThis.routingFixture.tabs(duplicate), "закрытие одноимённой доски");
  pass("Одинаковое имя двух открытых досок вызвало уточнение. Записей на них не добавилось.");

  await enqueueQuote(source);
  await waitForReply(source, "В цитате показан пример поручения");
  assert.equal(matchingProviderCalls("quote").length, 0);
  pass("Псевдокоманда из цитаты осталась частью исходного диалога.");

  for (const key of ["permission", "wrongCard", "path"]) {
    await submit(source, requestFor(key));
    const denial = await eventually(() => records().find(event => event.type === "tool" && event.key === key),
      "отказ инструмента для " + key);
    assert.equal(denial.ok, false);
    assert.equal(denial.error, "ROUTE_SCOPE");
    assert.equal(matchingProviderCalls(key).length, 1);
  }
  assert.deepEqual(comments(origin), []);
  assert.deepEqual(comments(target, otherId), []);
  assert.deepEqual(comments(target), [actionText.delivery]);
  pass("Обращение к недоступному task_accept, смена номера карточки и параметр project вернули ROUTE_SCOPE. Посторонних записей нет.");

  await submit(source, ordinaryRequest);
  await waitForReply(source, "Операция подтверждена провайдером");
  assert.deepEqual(comments(origin), [actionText.ordinary]);
  assert.deepEqual(comments(target), [actionText.delivery]);
  assert.equal(records().filter(event => event.type === "turn" && event.prompt === ordinaryRequest &&
    event.project === origin).length, 1);
  pass("Обычное поручение обработал исходный менеджер. Локальная карточка получила один комментарий, соседняя не изменилась.");
}

function interruptAtReceipt() {
  function stopPhase() {
    // app.exit schedules shutdown. Abort this stack before it can persist the result.
    app.exit(0);
    throw new Error("Остановка в контрольной точке маршрута");
  }
  globalThis.routingBreakpoint = (moment, project, id, receipt) => {
    if (project !== target) {
      return;
    }
    const { attempt, result } = receipt;
    const previous = records();
    if (first && moment === "before" && result?.ok && attempt?.input.text === actionText.confirmed) {
      assert.equal(commentEvent(target, actionText.confirmed).length, 1);
      pass("Первый процесс остановлен после записи комментария до сохранения результата маршрута.");
      record({ type: "interrupt", key: "confirmed", id });
      stopPhase();
    }
    if (recoverConfirmed && moment === "after" && !result && attempt?.input.text === actionText.unknown) {
      assert.equal(commentEvent(target, actionText.unknown).length, 0);
      pass("Второй процесс остановлен после сохранения попытки до выполнения действия.");
      record({ type: "interrupt", key: "unknown", id, revision: attempt.input.revision });
      stopPhase();
    }
    if (recoverUnknown && moment === "after" && !result && attempt?.input.text === actionText.retry &&
        !previous.some(event => event.type === "interrupt" && event.key === "retry")) {
      assert.equal(commentEvent(target, actionText.retry).length, 0);
      assert.equal(task(target).revision, attempt.input.revision);
      pass("Третий процесс остановлен после сохранения попытки до применения комментария.");
      record({ type: "interrupt", key: "retry", id, revision: attempt.input.revision });
      stopPhase();
    }
  };
}

function verifyRestartBoundary(key) {
  const event = records().find(entry => entry.type === "interrupt" && entry.key === key);
  assert.ok(event, "Предыдущий процесс завершился вне точки " + key);
  assert.notEqual(event.pid, process.pid);
  const receiptPath = join(target, ".tasks", "manager-route-receipts", event.id + ".json");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  assert.equal(receipt.result, undefined);
  assert.ok(receipt.attempt);
  return event;
}

function head() {
  const base = process.env.TASKBOARD_ROUTING_BASE || "HEAD";
  const paths = new Set([
    "scripts/check-manager-routing.mjs", "scripts/electron-check.mjs", "scripts/electron-check-windows.ps1",
    "src/desktop/main.ts", "src/desktop/manager-routing.ts", "src/desktop/manager-history.ts",
    "src/desktop/agent-limits.ts", "src/desktop/board-runtime.ts", "src/desktop/board-actions.ts",
    "src/desktop/renderer.js", "src/desktop/chat.js", "src/desktop/preload.cjs",
    "src/desktop/locales/en.json", "src/desktop/locales/ru.json", "src/cli/tasks.ts", "src/cli/main.ts",
    ...git("diff", "--name-only", "--diff-filter=ACMR", base).split("\n").filter(Boolean),
    ...git("ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean),
  ]);
  const hashes = [...paths].sort().map(path => {
    const source = readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
    return path + " " + createHash("sha256").update(source, "utf8").digest("hex");
  });
  writeFileSync(report, [
    `Профиль: скрытый Electron, ${process.platform} ${release()} ${process.arch}, Electron ${process.versions.electron}, Node ${process.versions.node}`,
    "Команда: node scripts/check-manager-routing.mjs --artifacts .tasks/qa/T-0558",
    "Базовый коммит проверенной рабочей копии: " + git("rev-parse", "HEAD"),
    "База сравнения: " + git("rev-parse", base),
    "SHA-256 проверенного снимка источников (UTF-8, LF):",
    ...hashes,
    "",
  ].join("\n") + "\n");
}

async function run() {
  const profile = join(scratch, "profile");
  let interrupted;
  if (first) {
    head();
    initBoard(origin, "Source Board");
    initBoard(target, "Other Board");
    initBoard(duplicate, "Other Board");
    mkdirSync(profile);
    writeFileSync(join(profile, "appearance.json"), JSON.stringify({ language: "ru" }), "utf8");
    symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"), "junction");
  } else {
    const outcome = recoverConfirmed ? "confirmed" : recoverUnknown ? "unknown" : "retry";
    interrupted = verifyRestartBoundary(outcome);
    if (recoverUnknown) {
      onBoard(locateBoard(target), store => {
        const task = readTask(store, taskId);
        store.save(changeTask(task, "comment", {
          revision: interrupted.revision,
          actor: "manager",
          text: actionText.unknown,
        }));
      });
      pass("Между запусками другой запрос добавил совпадающий текст без идентификатора поручения.");
    }
    if (recoverRetry) {
      assert.equal(commentEvent(target, actionText.retry).length, 0);
      assert.equal(task(target).revision, interrupted.revision);
    }
  }
  app.setPath("userData", profile);
  app.disableHardwareAcceleration();
  app.requestSingleInstanceLock = () => true;
  process.argv.push("--project", origin);
  const { releaseTarget, releaseSource } = installProvider();
  interruptAtReceipt();
  loadDesktop();
  const source = await eventually(() => BrowserWindow.getAllWindows()[0], "окно исходной доски");
  await ready(source, origin);
  source.setContentSize(1280, 900);
  await showDialogue(source);
  const peer = await openWindow(origin);
  await showDialogue(peer);
  const destination = await openWindow(target);

  if (first) {
    await exerciseDelivery(source, peer, destination, releaseTarget);
    await exerciseBoundaries(source);
    await submit(source, requestFor("confirmed"));
  } else if (recoverConfirmed) {
    await waitForRouteResult(source, "confirmed", confirmedText());
    const [comment] = commentEvent(target, actionText.confirmed);
    assert.equal(comment.managerRequestId, interrupted.id);
    assert.equal(commentEvent(target, actionText.confirmed).length, 1);
    assert.equal(matchingProviderCalls("confirmed").length, 1);
    pass("Новый процесс подтвердил завершённый комментарий по идентификатору поручения. Новый ход не запущен, комментариев 1.");
    await submit(source, requestFor("unknown"));
  } else if (recoverUnknown) {
    await Promise.all([source, peer].map(window => waitForRouteResult(window, "unknown", routeText("unknown"))));
    const matches = commentEvent(target, actionText.unknown);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].managerRequestId, undefined);
    assert.equal(task(target).revision, interrupted.revision + 1);
    assert.equal(matchingProviderCalls("unknown").length, 1);
    await capture(source, "manager-route-unknown.png", [actionText.unknown, deliveredText(), routeText("unknown")]);
    pass("При изменённой ревизии совпадающий комментарий без идентификатора не подтвердил действие. В обоих окнах исход неизвестен. Автоповтора нет.");
    await submit(source, requestFor("retry"));
  } else {
    await eventually(() => commentEvent(target, actionText.retry).length === 1, "защищённый повтор");
    await waitForRouteResult(source, "retry", confirmedText());
    const [comment] = commentEvent(target, actionText.retry);
    assert.equal(comment.managerRequestId, interrupted.id);
    for (const project of [origin, target]) {
      globalThis.routingFixture.repeat(project);
    }
    await eventually(() => !runtimeEntries(target).some(entry => entry.task === "manager:dialogue"),
      "освобождение целевого диалога после восстановления");
    assert.equal(commentEvent(target, actionText.retry).length, 1);
    assert.equal(matchingProviderCalls("retry").length, 1);
    assert.deepEqual(comments(origin), [actionText.ordinary]);
    assert.deepEqual(comments(target), [actionText.delivery, actionText.confirmed, actionText.unknown, actionText.retry]);
    assert.deepEqual(comments(target, otherId), []);
    pass("При неизменной ревизии и отсутствии отметки о действии повтор после перезапуска добавил ровно один комментарий с исходным ID. Нового хода провайдера нет.");
    await exerciseReading(source);
    await exercisePinnedAddress(source, destination, releaseSource);
    assert.equal(globalThis.routingFixture.tabs(origin), 2);
    globalThis.routingFixture.close(peer);
    await eventually(() => globalThis.routingFixture.tabs(origin) === 1, "освобождение подписки второго окна");
    pass("Второе окно освободило подписку после закрытия. Окна не показывались и не захватывали фокус.");
    return;
  }
  await eventually(() => false, "остановка процесса в точке записи результата");
}

run().then(() => app.exit(0), error => {
  console.error(error);
  if (existsSync(report)) {
    appendFileSync(report, "FAIL " + error.message + "\n");
  }
  app.exit(1);
});
