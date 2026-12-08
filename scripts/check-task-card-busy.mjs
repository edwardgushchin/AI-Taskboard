import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initializeBoard, locateBoard, onBoard } from "../src/cli/storage.ts";
import { backgroundTaskDetails } from "../src/desktop/task-details-background.ts";

const at = "2026-11-01T12:00:00.000Z";
const firstId = "T-0001";
const otherId = "T-0002";
const chat = { model: "gpt-board-test", effort: "low" };
const ownerText = "Ответ владельца после проверки";
const replyText = "Новый ответ агента сохранён";
const draftText = "Черновик следующего ответа";
const preexistingText = "Предыдущий ответ агента";
const waitingPng = "task-card-busy-waiting.png";
const loadedPng = "task-card-busy-loaded.png";

function board(root, title) {
  mkdirSync(root);
  const location = locateBoard(root, true);
  initializeBoard(location, store => {
    const description = Array.from({ length: 18 }, (_, index) =>
      `Пункт ${index + 1}. Проверить сохранение описания, диалога и черновика при обновлении.`).join("\n\n");
    const task = {
      id: firstId, title, description, criteria: ["Диалог обновляется после освобождения доски."],
      questions: [], tags: [], subtasks: [], attachments: [], status: "ready", priority: "normal",
      createdAt: at, updatedAt: at, summary: "", nextStep: "", revision: 1, history: [],
    };
    task.history = Array.from({ length: 18 }, (_, index) => ({
      at, actor: index % 2 ? "agent" : "user", action: "chat", chat,
      text: `${index % 2 ? preexistingText : "Предыдущая реплика владельца"} ${index + 1}`,
    }));
    store.create(task);
    store.create({ ...task, id: otherId, title: "Другая карточка", history: [] });
  });
  return location;
}

function holdBoard(location) {
  const lock = new DatabaseSync(join(location.directory, ".lock.sqlite"));
  try {
    lock.exec("PRAGMA journal_mode=MEMORY");
    lock.exec("BEGIN IMMEDIATE");
    return () => lock.close();
  } catch (error) {
    lock.close();
    throw error;
  }
}

export async function checkTaskCardBusy({ window, evaluate, check, capture, scratch, artifacts, keepArtifacts, root }) {
  window.setContentSize(1382, 901);
  const first = board(join(scratch, "first board"), "Проверка обновления карточки");
  const second = board(join(scratch, "second board"), "Карточка на второй доске");
  const sources = sourceSnapshot(root);
  const report = [
    `Среда: ${process.platform}/${process.arch} ${release()}, Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, Node ${process.versions.node}`,
    "Команда: node scripts/check-board.mjs --task-card-busy --artifacts .tasks/qa",
    "Стенд: скрытое окно 1382 × 901, временные доски с пробелом в пути, штатный поток чтения и блокировка SQLite.",
    "Стенд передаёт запросы renderer штатному потоку чтения. Снимки доски и доставка ответа агента управляются тестом.",
  ];
  const assertUi = async (expression, message) => {
    await check(expression, message);
    report.push("Пройдено — " + message);
  };
  const wait = predicate => evaluate(`waitFor(() => ${predicate}).then(() => settle())`);
  const snapshot = (location) => onBoard(location, store => {
    const data = store.snapshot();
    data.tasks = data.tasks.map(({ history, ...task }) => ({ ...task, historyLength: history.length }));
    return data;
  });
  const pushBoard = location => evaluate(`
    fixture.board = ${JSON.stringify(snapshot(location))};
    fixture.project = fixture.board.project;
    push();
    settle();
  `);
  await evaluate(`
    crypto.randomUUID ??= () => ${JSON.stringify(randomUUID())};
    const outgoingShow = [];
    const showResolvers = new Map();
    let showCount = 0;
    api.command = (action, id) => {
      if (action !== "show") throw new Error("Unexpected command " + action);
      return new Promise(resolve => {
        const request = ++showCount;
        outgoingShow.push({ request, project: frame.project, id });
        showResolvers.set(request, resolve);
      });
    };
    let savedSend;
    api.chatSend = (id, input) => new Promise(resolve => {
      savedSend = { id, input, resolve };
    });
    const pending = () => byId("task-details-loading");
    const retry = () => byId("task-retry-load");
    const dialogue = () => byId("task-chat-dialogue");
    const draftInput = () => byId("task-chat-input");
    const enterChat = text => {
      draftInput().value = text;
      draftInput().dispatchEvent(new Event("input", { bubbles: true }));
    };
    void 0;
  `);
  const read = async (location, id, expected) => {
    await wait("outgoingShow.length > 0");
    const request = await evaluate("outgoingShow.shift()");
    assert.equal(request.project, location.root);
    assert.equal(request.id, id);
    const result = await backgroundTaskDetails(request.project, request.id);
    assert.equal(result.ok ? "ok" : result.error.code, expected);
    return () => evaluate(`
      showResolvers.get(${request.request})(${JSON.stringify(result)});
      showResolvers.delete(${request.request});
      settle();
    `);
  };
  const reply = async (...args) => {
    const deliver = await read(...args);
    await deliver();
  };
  const takePicture = async name => {
    if (!keepArtifacts) return;
    await capture(name);
    const png = readFileSync(join(artifacts, name));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1382, 901], name);
    report.push(`Снимок ${name}, 1382 × 901, SHA-256 ${sha256(png)}`);
  };

  await pushBoard(first);
  let unlock = holdBoard(first);
  try {
    await evaluate(`findCard('${firstId}').click(); settle()`);
    await reply(first, firstId, "BOARD_BUSY");
    await assertUi(`sheet.open && pending()?.getAttribute("role") === "status" &&
      body.textContent.includes("Диалог обновляется после освобождения доски.") && !retry()`,
    "При первом открытии после BOARD_BUSY доступны критерии и состояние ожидания.");
  } finally {
    unlock();
  }
  await reply(first, firstId, "ok");
  await assertUi(`showCount === 2 && !pending() && dialogue()?.textContent.includes(${JSON.stringify(preexistingText)})`,
    "После освобождения первая карточка и история открылись автоматически. 2 чтения, 1 повтор.");

  await evaluate(`
    enterChat(${JSON.stringify(ownerText)});
    draftInput().closest("form").requestSubmit();
    void 0;
  `);
  await wait("savedSend");
  const sent = await evaluate("({ id: savedSend.id, input: savedSend.input })");
  assert.equal(sent.id, firstId);
  assert.equal(sent.input.text, ownerText);
  onBoard(first, store => {
    const task = store.card(firstId);
    task.history.push(
      { at, actor: "user", action: "chat", text: ownerText, chat: { ...chat, requestId: sent.input.requestId } },
      { at, actor: "agent", action: "chat", text: replyText, chat },
    );
    task.revision++;
    store.save(task);
  });
  unlock = holdBoard(first);
  try {
    await evaluate(`savedSend.resolve({ saved: true, result: { ok: true } }); void 0`);
    await reply(first, firstId, "BOARD_BUSY");
    await evaluate(`
      enterChat(${JSON.stringify(draftText)});
      draftInput().focus({ preventScroll: true });
      draftInput().setSelectionRange(2, 8);
      body.scrollTop = 20;
      const previousDialogue = dialogue();
      previousDialogue.scrollTop = 90;
      settle();
    `);
    await assertUi(`innerWidth === 1382 && innerHeight === 901 && pending()?.checkVisibility() && !retry() &&
      dialogue() === previousDialogue && dialogue().checkVisibility() && dialogue().scrollTop === 90 &&
      body.scrollTop === 20 && draftInput().value === ${JSON.stringify(draftText)} &&
      dialogue().textContent.includes(${JSON.stringify(preexistingText)}) &&
      !dialogue().textContent.includes(${JSON.stringify(replyText)})`,
    "После ответа прежний диалог, черновик и обе позиции прокрутки доступны во время ожидания.");
    await takePicture(waitingPng);
  } finally {
    unlock();
  }
  await reply(first, firstId, "ok");
  await assertUi(`showCount === 4 && !pending() && !retry() && taskInSheet.revision === 2 &&
    dialogue().textContent.includes(${JSON.stringify(ownerText)}) &&
    dialogue().textContent.includes(${JSON.stringify(replyText)}) && dialogue().scrollTop === 90 &&
    body.scrollTop === 20 && draftInput().value === ${JSON.stringify(draftText)} &&
    document.activeElement === draftInput() && draftInput().selectionStart === 2 && draftInput().selectionEnd === 8`,
  "Новый ответ появился без клика. Черновик, его выделение, фокус и прокрутка сохранились. 2 чтения, 1 повтор.");
  await evaluate(`dialogue().scrollTop = dialogue().scrollHeight; settle()`);
  await takePicture(loadedPng);

  onBoard(first, store => {
    const task = store.card(firstId);
    task.revision++;
    store.save(task);
  });
  const latestBoard = snapshot(first);
  unlock = holdBoard(first);
  try {
    await evaluate(`void showTask('${firstId}')`);
    for (let attempt = 0; attempt < 3; attempt++) {
      await reply(first, firstId, "BOARD_BUSY");
    }
    await assertUi(`showCount === 7 && !pending() && retry()?.checkVisibility() &&
      sheet.textContent.includes("BOARD_BUSY") && draftInput().value === ${JSON.stringify(draftText)} &&
      dialogue().textContent.includes(${JSON.stringify(replyText)})`,
    "Постоянная блокировка останавливает чтение на 3 попытках. Код и действие видны, диалог сохранён.");
    await evaluate(`
      fixture.board = ${JSON.stringify(latestBoard)};
      push();
      push();
      settle();
    `);
    await assertUi(`showCount === 7 && !pending() && retry()?.checkVisibility()`,
      "Повторная публикация снимка с новой ревизией оставляет действие и не запускает новые попытки.");
  } finally {
    unlock();
  }
  await evaluate(`retry().click(); void 0`);
  await reply(first, firstId, "ok");
  await assertUi(`showCount === 8 && !pending() && !retry() && taskInSheet.revision === 3`,
    "Одно ручное действие после освобождения возвращает карточку в обычное состояние.");

  await evaluate(`void showTask('${firstId}')`);
  const deliverAfterClose = await read(first, firstId, "ok");
  await evaluate("byId('close-sheet').click(); settle()");
  await deliverAfterClose();
  await assertUi(`!sheet.open && !sheetKind && !pending() && !retry()`,
    "Ответ после закрытия не открывает панель заново и не оставляет элементы состояния.");

  await evaluate(`findCard('${firstId}').click(); void 0`);
  const deliverAfterCardSwitch = await read(first, firstId, "ok");
  await evaluate(`void showTask('${otherId}')`);
  await reply(first, otherId, "ok");
  await deliverAfterCardSwitch();
  await assertUi(`taskInSheet.id === '${otherId}' && dialogue().textContent.trim() === ""`,
    "Запоздалые детали одной карточки не заменяют открытую другую карточку.");

  await evaluate(`void showTask('${firstId}')`);
  const deliverAfterBoardSwitch = await read(first, firstId, "ok");
  await pushBoard(second);
  await evaluate(`findCard('${firstId}').click(); void 0`);
  await reply(second, firstId, "ok");
  await deliverAfterBoardSwitch();
  await assertUi(`taskInSheet.id === '${firstId}' && taskInSheet.title === "Карточка на второй доске"`,
    "Запоздалые детали с первой доски не заменяют одноимённый ID на второй.");

  await pushBoard(first);
  await evaluate(`findCard('${firstId}').click(); void 0`);
  const deliverStaleRevision = await read(first, firstId, "ok");
  onBoard(first, store => {
    const task = store.card(firstId);
    task.revision++;
    task.title = "Новая ревизия карточки";
    store.save(task);
  });
  await pushBoard(first);
  await deliverStaleRevision();
  await assertUi(`taskInSheet?.revision !== 3 && !dialogue()?.textContent.includes(${JSON.stringify(replyText)})`,
    "Известная новая ревизия не даёт устаревшему результату открыть детали.");
  await reply(first, firstId, "ok");
  await assertUi(`taskInSheet.revision === 4 && taskInSheet.title === "Новая ревизия карточки" && !pending()`,
    "Для новой ревизии автоматически показаны актуальные детали.");
  await evaluate("byId('close-sheet').click(); settle()");
  await assertUi("!sheet.open && !pending() && !retry() && showResolvers.size === 0 && outgoingShow.length === 0",
    "После повторных открытий и закрытий панель очищена, очередь чтения пуста.");
  assert.equal(window.isVisible(), false);
  assert.equal(window.isFocused(), false);
  assert.deepEqual(sourceSnapshot(root), sources, "Checked source files changed while the scenario ran");
  report.push("Проверена ОС " + process.platform + ". Для других ОС отдельный прогон не выполнялся.",
    "Сценарий не меняет упаковку и не запускает провайдера.",
    "Git HEAD: " + sources.revision, "SHA-256 сырых байтов файлов рабочей копии:",
    ...sources.hashes);
  if (keepArtifacts) writeFileSync(join(artifacts, "task-card-busy-check.txt"), report.join("\n") + "\n");
  console.log(report.slice(0, -sources.hashes.length - 2).join("\n"));
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sourceSnapshot(root) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trimEnd();
  const revision = git("rev-parse", "HEAD");
  const files = [
    "scripts/check-board.mjs", "scripts/check-task-card-busy.mjs", "scripts/electron-check.mjs",
    "src/cli/main.ts", "src/cli/saved-changes.ts", "src/cli/storage.ts", "src/cli/task-details.ts",
    "src/desktop/chat.js", "src/desktop/index.html",
    "src/desktop/main.ts", "src/desktop/renderer.js", "src/desktop/styles.css",
    "src/desktop/task-details-background.ts", "src/desktop/task-details-worker.ts",
  ];
  return { revision, hashes: files.map(file => `${sha256(readFileSync(join(root, file)))}  ${file}`) };
}
