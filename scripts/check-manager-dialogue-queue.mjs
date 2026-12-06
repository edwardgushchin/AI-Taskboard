import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runtimeEntries, registerRuntime, runtimeTransaction } from "../src/desktop/board-runtime.ts";
import { CodexResponseTimeout } from "../src/desktop/codex-chat.ts";
import { CodexRpcRejection, turnControl } from "../src/desktop/codex-rpc.ts";
import { readManagerHistory, saveManagerHistory } from "../src/desktop/manager-history.ts";
import { codexLimitSnapshot } from "../src/desktop/provider-limits.ts";
import { electronCheck, focusNativeClipboardWindow, nativeClipboardCheck } from "./electron-check.mjs";
import { verifyQueuedAttachments } from "./check-manager-queued-attachments.mjs";

const nativeClipboard = nativeClipboardCheck();
const { scratch, artifacts } = await electronCheck(import.meta.url, "manager-dialogue-queue", 240_000, [[]], { nativeClipboard });
const require = createRequire(import.meta.url);
const { app, BrowserWindow, ipcMain } = require("electron");
const { transformSync } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const board = join(scratch, "dialogue-board");
const otherBoard = join(scratch, "other-board");
const report = [];
const requests = [];
const events = [];
const inspections = [];
const preparation = [];
const boardRequests = [];
const queueListCounts = new Map();
const time = () => performance.now();
const picture = "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAALElEQVR4nGOQy5hFNmIYHJpv//hPEOHTjN+qYasZT1CNOnvU2RTlKlIRRZoBOXg/kxLBIeQAAAAASUVORK5CYII=";
const screenshot = "manager-dialogue-queue.png";
const idleScreenshot = "manager-dialogue-idle.png";
const reportName = "manager-dialogue-queue.txt";
const initial = "Первый вопрос менеджеру";
const withImage = "Следующая реплика с изображением";
const middle = "Третья реплика по очереди";
const tail = "Четвёртая реплика по очереди";
const idle = "Вопрос в свободном диалоге";
const interrupted = "Реплика с изображением перед временным сбоем";
const recovered = "Ответ восстановлен из истории провайдера";
const fixtureThread = "10000000-0000-4000-8000-000000000041";
const goalThread = "10000000-0000-4000-8000-000000000042";
const goalPrompt = "Активная цель для проверки очереди";
const sendNowCheck = process.argv.includes("--send-now-turn-ended");
const attachmentsCheck = process.argv.includes("--queued-attachments");
const heldRequests = new Map();
const sendNowCaptures = new Map();
const screenshotHashes = new Map();
const evaluate = (window, source) => window.webContents.executeJavaScript(source);

function pass(message) {
  console.log("PASS " + message);
  report.push("PASS " + message);
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function setupBoard(project) {
  mkdirSync(project);
  git(project, "init", "--initial-branch=main");
  git(project, "-c", "user.name=Queue Fixture", "-c", "user.email=queue@example.invalid",
    "commit", "--allow-empty", "-m", "Queue fixture");
  const reply = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE, [
    "--disable-warning=ExperimentalWarning", join(root, "src/cli/main.ts"),
    "--project", project, "--json", "init",
  ], { encoding: "utf8", windowsHide: true }));
  assert.equal(reply.ok, true);
}

async function eventually(probe, label, timeout = 12_000) {
  const deadline = time() + timeout;
  while (time() < deadline) {
    const result = await probe();
    if (result) return result;
    await delay(20);
  }
  throw new Error("Не дождались: " + label);
}

async function ready(window, project = board) {
  await eventually(() => !window.webContents.isLoading() && evaluate(window, `
    frame.project === ${JSON.stringify(project)} && Boolean(document.querySelector("#board-draft textarea"))
  `), "редактор доски", 30_000);
}

async function submit(window, text, image, { enter = false, measure = false, staleRun = false } = {}) {
  return evaluate(window, `
    (() => {
      const input = document.querySelector("#board-draft textarea[name=request]");
      if (${JSON.stringify(staleRun)}) input.form.updateManagerRun(null);
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const picture = ${JSON.stringify(image ?? null)};
      if (picture) {
        const clipboardData = new DataTransfer();
        const bytes = Uint8Array.from(atob(picture), character => character.charCodeAt(0));
        clipboardData.items.add(new File([bytes], "queue-fixture.png", { type: "image/png" }));
        input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData }));
      }
      if (${JSON.stringify(measure)}) {
        input.form.updateManagerBusy(true);
        window.markIdleDialogueSubmit();
      }
      if (${JSON.stringify(enter)}) {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      } else {
        input.form.querySelector(".chat-send").click();
      }
    })()
  `);
}

async function observeIdleDialogue(window) {
  await evaluate(window, `
    (() => {
      const form = document.querySelector("#board-draft");
      const userRow = '.board-chat-log:not(.board-work) [data-actor="user"]';
      const evidence = { queuedRows: 0 };
      const matchingRows = () => [...form.querySelectorAll(userRow)]
        .filter(row => row.textContent.includes(${JSON.stringify(idle)}));
      const observer = new MutationObserver(records => {
        for (const record of records) {
          for (const added of record.addedNodes) {
            if (added.nodeType !== Node.ELEMENT_NODE) continue;
            if (added.matches(".board-queued-row") || added.querySelector(".board-queued-row")) {
              evidence.queuedRows++;
            }
          }
        }
        if (evidence.enteredFeed === undefined && matchingRows().length) {
          evidence.enteredFeed = performance.timeOrigin + performance.now();
        }
      });
      observer.observe(form, { childList: true, subtree: true });
      window.markIdleDialogueSubmit = () => {
        evidence.submittedAt = performance.timeOrigin + performance.now();
      };
      window.idleDialogueEvidence = () => {
        const rows = matchingRows();
        return {
          ...evidence,
          count: rows.length,
          visibleQueueRows: form.querySelectorAll(".board-queued-row").length,
          body: rows[0]?.textContent,
          imageWidth: rows[0]?.querySelector('img[alt="queue-fixture.png"]')?.naturalWidth,
        };
      };
      window.stopIdleDialogueObserver = () => observer.disconnect();
    })()
  `);
}

async function readIdleDialogue(window) {
  return evaluate(window, "window.idleDialogueEvidence()");
}

async function paint(window) {
  await evaluate(window, "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
}

async function verifyIdleDialogue(sender, peer, accept, finish) {
  const windows = [sender, peer];
  await Promise.all(windows.map(observeIdleDialogue));
  try {
    await submit(sender, idle, picture, { enter: true, measure: true });
    const attempt = await eventually(() => requests.find(request => request.prompt === idle),
      "вход в тестовый провайдер перед подтверждением");
    assert.deepEqual(attempt.images, ["data:image/png;base64," + picture]);
    const dispatch = boardRequests.find(request => request.id === attempt.id && request.sender === sender.webContents.id);
    assert.ok(dispatch, "Окно отправителя сразу запрашивает допуск");
    assert.equal(dispatch.immediate, false);

    const listCount = queueListCounts.get(peer.webContents.id) ?? 0;
    globalThis.queueFixture.repeat(board, "orchestrator-queue", {});
    await eventually(() => queueListCounts.get(peer.webContents.id) > listCount,
      "ответ main на обновление очереди в соседнем окне до подтверждения");
    await Promise.all(windows.map(paint));
    for (const [index, window] of windows.entries()) {
      const state = await readIdleDialogue(window);
      const role = index === 0 ? "окно отправителя" : "соседнее окно";
      assert.equal(state.queuedRows, 0, role + ": строка очереди появилась до подтверждения провайдера");
      assert.equal(state.visibleQueueRows, 0, role + ": очередь видна до подтверждения провайдера");
      assert.equal(state.count, 0, role + ": реплика до подтверждения провайдера");
    }
    pass("До подтверждения провайдера в обоих окнах отсутствовали даже краткие строки очереди. Соседнее окно получило обновление очереди через IPC.");

    accept.resolve();
    const evidence = await Promise.all(windows.map(window => eventually(async () => {
      const state = await readIdleDialogue(window);
      return state.enteredFeed && state.imageWidth === 20 && state;
    }, "реплика с цитатой и PNG до ответа в окне " + window.id)));
    for (const state of evidence) {
      assert.equal(state.count, 1);
      assert.equal(state.queuedRows, 0);
      assert.equal(state.visibleQueueRows, 0);
      assert.match(state.body, /Следующая реплика с изображением/);
    }
    assert.equal(attempt.respondedAt, undefined);
    assert.equal(requests.filter(request => request.id === attempt.id).length, 1);
    await paint(sender);
    const image = await sender.webContents.capturePage();
    assert.deepEqual(image.getSize(), { width: 1440, height: 900 });
    const png = image.toPNG();
    writeFileSync(join(artifacts, idleScreenshot), png);
    screenshotHashes.set(idleScreenshot, createHash("sha256").update(png).digest("hex"));
    finish.resolve();

    await eventually(async () => !dialogueWriter() && !(await queue(sender)).length,
      "доставка новой реплики на свободном диалоге", 40_000);
    for (const window of windows) {
      const completed = await readIdleDialogue(window);
      assert.equal(completed.count, 1);
      assert.equal(completed.queuedRows, 0);
    }
    const saved = chatMessages().filter(message => message.clientId === attempt.id);
    assert.equal(saved.length, 1);
    assert.match(saved[0].text, /Quote 1:[\s\S]*Следующая реплика с изображением/);
    assert.deepEqual(saved[0].files, [{ name: "queue-fixture.png", url: "data:image/png;base64," + picture }]);
    const [sent, observed] = evidence;
    report.push("Отправка Enter при устаревшем индикаторе занятости без периодического опроса: " +
      "до запроса в main " + (performance.timeOrigin + dispatch.at - sent.submittedAt).toFixed(1) + " мс, " +
      "до вызова провайдера " + (attempt.startedAt - sent.submittedAt).toFixed(1) + " мс, " +
      "до ленты отправителя " + (sent.enteredFeed - sent.submittedAt).toFixed(1) + " мс, " +
      "до соседней ленты " + (observed.enteredFeed - sent.submittedAt).toFixed(1) + " мс. " +
      "Управляемая задержка подтверждения " + (attempt.acceptedAt - attempt.at).toFixed(1) + " мс, " +
      "управляемое время ответа после подтверждения " + (attempt.respondedAt - attempt.acceptedAt).toFixed(1) + " мс.");
    pass("В каждой ленте появилась одна полная реплика до ответа; запусков провайдера 1, строк ожидания 0, цитата и байты PNG сохранены.");
  } finally {
    accept.resolve();
    finish.resolve();
    await Promise.all(windows.map(window => evaluate(window, "window.stopIdleDialogueObserver()")));
  }
}

async function attachQuote(window, text) {
  const selected = await evaluate(window, `
    (() => {
      const source = [...document.querySelectorAll(
        ".board-chat-log:not(.board-work) :is(.chat-text, .chat-run-final, .board-manager-message)"
      )].find(node => node.textContent.trim() === ${JSON.stringify(text)});
      if (!source) return false;
      const range = document.createRange();
      range.selectNodeContents(source);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      source.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      return true;
    })()
  `);
  assert.ok(selected, "Ответ для цитаты отсутствует: " + text);
  const confirm = 'document.querySelector(".chat-quote-editor:popover-open button")';
  await eventually(() => evaluate(window, "Boolean(" + confirm + ")"), "подтверждение цитаты");
  await evaluate(window, confirm + ".click()");
}

async function queue(window) {
  const result = await evaluate(window, `window.taskboard.boardQueue(${JSON.stringify(board)}, "list")`);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

async function enqueueWithQuote(window, draft, quote) {
  const id = randomUUID();
  const result = await evaluate(window, `
    window.taskboard.boardQueue(${JSON.stringify(board)}, "add", ${JSON.stringify(id)}, ${JSON.stringify(draft)},
      false, [{
        name: "queue-fixture.png", type: "image/png",
        bytes: Uint8Array.from(atob(${JSON.stringify(picture)}), character => character.charCodeAt(0)).buffer,
      }], undefined, ${JSON.stringify(quote)})
  `);
  assert.equal(result.ok, true, JSON.stringify(result));
  return id;
}

async function captureSendNow(window, label) {
  await evaluate(window, "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const image = await window.webContents.capturePage();
  assert.deepEqual(image.getSize(), { width: 1440, height: 900 });
  const png = image.toPNG();
  const name = `manager-send-now-${label}.png`;
  writeFileSync(join(artifacts, name), png);
  sendNowCaptures.set(name, createHash("sha256").update(png).digest("hex"));
}

function chatMessages() {
  return readManagerHistory(board, null, "chat")?.turns.flatMap(turn => turn.messages) ?? [];
}

async function verifySendNow(window, second, scenario) {
  const activeDraft = `Предыдущий ход · ${scenario.subject}`;
  const olderDraft = `Первая в очереди · ${scenario.subject}`;
  const selectedDraft = `Проверь PNG · ${scenario.subject}`;
  const quote = "Цитата: учти цвет.";
  const quoteData = "Quote 1:\n```\n" + quote + "\n```";
  const opened = Promise.withResolvers();
  const enteredSteer = Promise.withResolvers();
  const handleSteer = Promise.withResolvers();
  const publishTerminal = Promise.withResolvers();
  const providerTurn = { id: randomUUID(), status: "inProgress", completedAt: undefined };
  const steers = [];
  const startIndex = requests.length;
  const ended = scenario.mode === "rejected";
  let selected;
  scenario.active = {
    draft: activeDraft,
    publishTerminal: publishTerminal.promise,
    onControl(session) {
      opened.resolve(session);
      return turnControl(async (method, params) => {
        enteredSteer.resolve();
        await handleSteer.promise;
        assert.equal(method, "turn/steer");
        assert.equal(params.threadId, fixtureThread);
        assert.equal(params.expectedTurnId, providerTurn.id);
        assert.equal(params.clientUserMessageId, selected);
        assert.equal(params.input[0]?.type, "text");
        const steer = {
          method,
          id: params.clientUserMessageId,
          prompt: params.input[0].text,
          images: params.input.slice(1),
          handledAt: time(),
          status: providerTurn.status,
        };
        steers.push(steer);
        if (providerTurn.status !== "inProgress") {
          steer.rejection = "No active turn.";
          throw new CodexRpcRejection(steer.rejection);
        }
        throw new Error("Fixture transport disconnected before settlement.");
      }, fixtureThread, providerTurn.id, true);
    },
  };
  try {
    await submit(window, activeDraft);
    const session = await eventually(async () => requests[startIndex]?.prompt === activeDraft && opened.promise,
      "активный ход " + scenario.label, 40_000);
    const active = requests[startIndex];
    await submit(second, olderDraft);
    const older = await eventually(async () => (await queue(window)).find(job => job.draft === olderDraft)?.id,
      "сохранение более ранней реплики");
    // The IPC add notifies other windows. The normal composer adds its own
    // row locally; refresh the seeding window because this add bypasses it.
    selected = await enqueueWithQuote(second, selectedDraft, quoteData);
    await evaluate(second, 'document.querySelector("#board-draft").refreshQueue()');
    assert.deepEqual((await queue(window)).map(job => job.id), [older, selected]);
    const click = `
      (() => {
        const row = [...document.querySelectorAll(".board-queued-row")]
          .find(node => node.textContent.includes(${JSON.stringify(selectedDraft)}));
        const action = [...(row?.querySelectorAll("button") ?? [])]
          .find(button => ["Отправить сейчас", "Send now"].includes(button.textContent.trim()));
        if (!action) return false;
        action.click();
        if (${!ended}) action.click();
        return true;
      })()
    `;
    await eventually(() => evaluate(window, click), "кнопка «Отправить сейчас» для второй реплики");
    await eventually(() => boardRequests.some(entry => entry.id === selected && entry.immediate),
      "вход ручной отправки из renderer в IPC");
    if (ended) {
      assert.equal(providerTurn.status, "inProgress");
      providerTurn.status = "completed";
      providerTurn.completedAt = time();
      assert.equal(steers.length, 0);
      for (const renderer of [window, second]) {
        assert.ok(await evaluate(renderer, `
          frame.managerRun?.phase === "running" &&
          document.querySelector("#board-draft .chat-thinking")?.getClientRects().length === 1
        `), "После завершения у провайдера окно " + renderer.id + " всё ещё показывает активный ход");
      }
      assert.ok(dialogueWriter(), "Приложение ещё удерживает писателя диалога");
    }
    await enteredSteer.promise;
    if (!ended) {
      const repeat = await evaluate(second, `
        window.taskboard.boardRequest(${JSON.stringify(selectedDraft)}, [], ${JSON.stringify(board)},
          false, true, ${JSON.stringify(selected)})
      `);
      assert.equal(repeat.error?.code, "CHAT_DELIVERY_PENDING");
    }
    handleSteer.resolve();
    const steer = await eventually(() => steers[0], "фикстура обработала turn/steer");
    assert.equal(steer.status, ended ? "completed" : "inProgress");
    assert.equal(JSON.parse(steer.prompt).latestUserMessage.quotedReferences, quoteData);
    assert.deepEqual(steer.images, [{ type: "image", url: "data:image/png;base64," + picture }]);

    const confirm = () => {
      const userMessage = {
        text: [selectedDraft, quoteData].join("\n\n"),
        files: [{ name: "queue-fixture.png", url: "data:image/png;base64," + picture }],
      };
      if (scenario.mode === "late-receipt") {
        session.onActivity([{
          id: selected, at: new Date().toISOString(), type: "userMessage", title: "",
          text: userMessage.text, status: "completed", userMessage,
        }]);
        session.onMessage(selected);
      } else {
        saveManagerHistory(board, Date.now(), randomUUID(), {
          lane: "chat", items: [], message: { ...userMessage, clientId: selected },
        });
        globalThis.queueFixture.repeat(board, "orchestrator-history", {});
      }
    };

    if (ended) {
      assert.equal(steer.rejection, "No active turn.");
      await eventually(async () => (await queue(window))[0]?.steerNext, "приоритет после подтверждённого отказа");
      assert.equal(requests.length - startIndex, 1);
      publishTerminal.resolve();
    } else {
      for (const renderer of [window, second]) {
        await eventually(() => evaluate(renderer, `
          [...document.querySelectorAll(".board-queued-row")].some(row =>
            row.textContent.includes(${JSON.stringify(selectedDraft)}) &&
            row.textContent.includes(${JSON.stringify(quote)}) &&
            /Ожидает подтверждения доставки|Waiting for delivery confirmation/.test(row.textContent) &&
            row.querySelector(".board-queued-thumbnail img")?.naturalWidth === 20)
        `), "статус, оригинальная цитата и PNG в очереди");
      }
      if (scenario.mode === "late-history") {
        publishTerminal.resolve();
        await releasedAfter(active);
        assert.equal(dialogueWriter(), undefined);
      }
      const stillQueued = await queue(second);
      assert.deepEqual(stillQueued.map(job => job.id), [older, selected]);
      assert.equal(stillQueued[1].steerPending, true);
      assert.equal(stillQueued[1].quotedReferences, quoteData);
      assert.deepEqual(Buffer.from(stillQueued[1].files[0].bytes), Buffer.from(picture, "base64"));
      assert.equal(chatMessages().filter(message => message.clientId === selected).length, 0);
      // Give both renderers a fresh queue/history signal after the empty query.
      globalThis.queueFixture.repeat(board, "orchestrator-queue", {});
      if (scenario.mode === "late-history") await captureSendNow(window, "waiting");
      assert.equal(requests.length - startIndex, 1);
      confirm();
      publishTerminal.resolve();
    }

    const expected = ended ? [active.id, selected, older] : [active.id, older];
    try {
      await eventually(async () => {
        const launched = requests.slice(startIndex).map(request => request.id);
        return launched.length >= expected.length && !dialogueWriter() && !(await queue(window)).length;
      }, "автоматическая доставка после " + scenario.label, 45_000);
    } catch (error) {
      const pending = (await queue(window)).map(({ id, draft, failed, inFlight, steerNext, steerPending }) => ({
        id, draft, failed, inFlight, steerNext, steerPending,
      }));
      const state = {
        pending,
        writer: dialogueWriter(),
        runs: requests.slice(startIndex).map(({ id, prompt }) => ({ id, prompt })),
        ipc: boardRequests.filter(request => [active.id, selected, older].includes(request.id)),
        events: events.filter(event => event.at >= active.at).slice(-12),
        frame: await evaluate(window, "({ busy: frame.managerBusy, run: frame.managerRun?.id })"),
        dialogue: await evaluate(window, 'document.querySelector("#board-draft").innerText.slice(-1200)'),
        preparation: preparationReport(selected, active.at),
      };
      const details = JSON.stringify(state);
      report.push(details);
      console.error(details);
      throw error;
    }
    assert.deepEqual(requests.slice(startIndex).map(request => request.id), expected);
    assert.equal(steers.length, 1);
    const selectedRequests = boardRequests.filter(request => request.id === selected && request.immediate);
    assert.deepEqual(selectedRequests.map(request => request.result),
      ended ? ["CHAT_TURN_ENDED"] : ["CHAT_DELIVERY_PENDING", "CHAT_DELIVERY_PENDING"]);
    const delivered = chatMessages().filter(message => [selected, older].includes(message.clientId));
    assert.deepEqual(delivered.map(message => message.clientId), [selected, older]);
    assert.equal(delivered[0].files.length, 1);
    assert.deepEqual(delivered[0].files[0], { name: "queue-fixture.png", url: "data:image/png;base64," + picture });
    assert.ok(delivered[0].text.includes(selectedDraft) && delivered[0].text.includes(quote));
    for (const renderer of [window, second]) {
      const present = `
        (() => {
          const composer = document.querySelector("#board-draft");
          const users = [...composer.querySelectorAll('.chat-entry[data-actor="user"]')];
          const delivered = users.filter(entry => entry.innerText.includes(${JSON.stringify(selectedDraft)}));
          return !composer.querySelector(".board-queued-row") && delivered.length === 1 &&
            delivered[0].innerText.includes(${JSON.stringify(quote)}) &&
            [...delivered[0].querySelectorAll("img")].some(image => image.naturalWidth === 20);
        })()
      `;
      await eventually(() => evaluate(renderer, present), "реплика с цитатой и PNG в истории окна " + renderer.id);
    }
    if (ended) {
      const released = await releasedAfter(active);
      const [selectedRun, olderRun] = requests.slice(startIndex + 1);
      const timeline = [
        ["Один клик → IPC «Отправить сейчас»", selectedRequests[0].at],
        ["Провайдер завершил ход, оба окна ещё показывают активный ход", providerTurn.completedAt],
        ["Провайдер обработал turn/steer и вернул No active turn.", steer.handledAt],
        ["Приложение освободило писателя", released.at],
        ["Старт выбранной реплики " + selectedRun.id, selectedRun.at],
        ["Старт ранее поставленной реплики " + olderRun.id, olderRun.at],
      ];
      assert.ok(timeline.every(([, at], index) => index === 0 || at > timeline[index - 1][1]),
        "Завершение хода предшествует обработке RPC, а высвобождение писателя — обоим запускам");
      report.push("Гонка по часам performance.now() процесса main:", ...timeline.map(([label, at]) =>
        `  +${(at - timeline[0][1]).toFixed(3)} мс · ${label}`));
      const selectedImage = `
        [...document.querySelectorAll('.chat-entry[data-actor="user"]')]
          .find(entry => entry.innerText.includes(${JSON.stringify(selectedDraft)}))
          ?.querySelector("img")
      `;
      await evaluate(window, `(${selectedImage})?.closest(".chat-entry").scrollIntoView({ block: "center" })`);
      await eventually(() => evaluate(window, `
        (() => {
          const image = ${selectedImage};
          if (!image) return false;
          const { left, top, width, height } = image.getBoundingClientRect();
          return image === document.elementFromPoint(left + width / 2, top + height / 2);
        })()
      `), "видимая миниатюра в доставленной реплике");
      await captureSendNow(window, "delivered");
    }
    const input = ended ? "Один клик в двух открытых окнах дал один steer" : "Повтор в двух окнах дал один steer";
    pass(`${scenario.label}. ${input}, новых запусков после освобождения ${expected.length - 1}, ` +
      `доставок выбранной реплики 1, второй 1. Порядок истории ${selected} → ${older}, очередь пуста, писатель освобождён.`);
  } finally {
    handleSteer.resolve();
    publishTerminal.resolve();
    scenario.active = undefined;
  }
}

function installFixture() {
  const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
  const original = readFileSync(sourceUrl, "utf8");
  const providerImport = "readManagerTurn, readTaskRunHistory, replyToBoard, replyToTask";
  const providerLimits = 'readCodexLimits(app.getPath("userData"))';
  const pollBody = /setInterval\(\(\) => \{\r?\n      updateCommonBudget\(\);\r?\n      retryBudgetImport\(\);/;
  const settingsRead = 'const settings = await callCli<BoardSettings>(board.project, ["settings"]);';
  const prepareAttachments = "const attachments = await prepareBoardAttachments(queued ? queuedFiles(queued) : files, scratch);";
  const requestEntry = "return runBoardRequest(event.sender, board, request, files, goal, immediate, messageId);";
  assert.ok(original.includes(providerImport) && original.includes(providerLimits) && pollBody.test(original),
    "Найдены подменяемые границы стенда");
  assert.ok(original.includes(settingsRead) && original.includes(prepareAttachments) && original.includes(requestEntry),
    "Найдены границы подготовки запроса");
  const handle = ipcMain.handle;
  ipcMain.handle = (channel, handler) => {
    if (channel === "menu:manager-edit") return handle.call(ipcMain, channel, () => true);
    if (channel !== "board:queue") return handle.call(ipcMain, channel, handler);
    return handle.call(ipcMain, channel, async (event, project, action, ...args) => {
      const result = await handler(event, project, action, ...args);
      if (project === board && action === "list") {
        const sender = event.sender.id;
        queueListCounts.set(sender, (queueListCounts.get(sender) ?? 0) + 1);
      }
      return result;
    });
  };
  const source = original
    .replace(providerImport, "readTaskRunHistory, replyToTask")
    .replace(providerLimits, "globalThis.queueProviderLimits()")
    .replace(pollBody, match => match.replace("updateCommonBudget();",
      "if (globalThis.suspendQueuePoll) return;\n      updateCommonBudget();"))
    .replace(settingsRead, [
      'globalThis.queuePreparation(queued?.id, "settings:start");',
      settingsRead,
      'globalThis.queuePreparation(queued?.id, "settings:end");',
    ].join("\n"))
    .replace(prepareAttachments, [
      'globalThis.queuePreparation(queued?.id, "attachments:start");',
      prepareAttachments,
      'globalThis.queuePreparation(queued?.id, "attachments:end");',
    ].join("\n"))
    .replace(requestEntry, [
      "const trace = { id: messageId, immediate, sender: event.sender.id };",
      "globalThis.queueRequestIpc(trace);",
      "const result = await runBoardRequest(event.sender, board, request, files, goal, immediate, messageId);",
      "trace.result = result.ok ? 'ok' : result.error.code;",
      "return result;",
    ].join("\n"))
    .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href));
  const instrumentation = `
    globalThis.queueFixture = {
      openWindow: project => createWindow([project]).window,
      openBoard: (window, project) => openProject(windowStates.get(window.webContents.id).active, project),
      refreshFrame: window => send(windowStates.get(window.webContents.id).active),
      observerCount: project => subscriptions.get(project)?.tabs.size ?? 0,
      repeat: (project, type, details) => broadcastBoardChat(project, type, details),
    };
  `;
  const entry = join(scratch, "main-under-test.mjs");
  const input = `
    const replyToBoard = (...args) => globalThis.queueProvider(...args);
    const readManagerTurn = (...args) => globalThis.inspectQueueProvider(...args);
    ${source}
    ${instrumentation}
  `;
  writeFileSync(entry, transformSync(input, { loader: "ts", format: "esm" }).code);
  try {
    require(entry);
  } finally {
    ipcMain.handle = handle;
  }
}

function dialogueWriter() {
  return runtimeEntries(board).find(entry => entry.task === "manager:dialogue");
}

function observeWindows() {
  app.on("web-contents-created", (_event, contents) => {
    contents.setBackgroundThrottling(false);
    const send = contents.send.bind(contents);
    contents.send = (channel, payload) => {
      if (payload?.project === board && (channel === "board:changed" ||
          (channel === "chat:update" && payload.type === "orchestrator-run" && payload.managerRun !== undefined))) {
        const at = time();
        const writer = payload.managerRun === null && dialogueWriter();
        events.push({
          channel, at, busy: payload.managerBusy, run: payload.managerRun,
          writer: writer?.id, claimedMessage: writer?.queuedMessageId,
        });
      }
      send(channel, payload);
    };
  });
}

async function releasedAfter(request) {
  return eventually(() => events.find(event => event.channel === "chat:update" &&
    event.at >= request.respondedAt && event.run === null && !event.writer),
  "снятие блокировки после ответа «" + request.prompt + "»");
}

function preparationReport(id, since) {
  return preparation
    .filter(step => step.id === id && step.at >= since)
    .map(step => step.phase + "=" + (step.at - since).toFixed(3) + " мс")
    .join(", ");
}

async function measureTransition(window, previous, job, position) {
  const released = await releasedAfter(previous);
  let admitted;
  try {
    admitted = await eventually(() => events.find(event => event.at >= released.at &&
      event.channel === "chat:update" && event.busy === true && event.claimedMessage === job.id),
    "автоматический захват диалога для «" + job.draft + "» при выключенном опросе", 2500);
  } catch (error) {
    report.push("После освобождения: managerBusy в событии = " + String(released.busy) +
      ", managerBusy в активном окне = " + await evaluate(window, "frame.managerBusy") +
      ", запуски = " + requests.length + ", ожидает = " + (await queue(window)).length + ".");
    throw error;
  }
  assert.equal(released.busy, false);
  let next;
  try {
    next = await eventually(() => requests.find(request => request.id === job.id),
      "поступление «" + job.draft + "» тестовому провайдеру", 40_000);
  } catch (error) {
    report.push("Запись " + job.id + " захвачена, входа провайдера нет. Подготовка после IPC: " +
      preparationReport(job.id, released.at));
    throw error;
  }
  assert.equal(next.goalRunning, true, "Цель оставалась активной при входе провайдера");
  const completed = await releasedAfter(next);
  assert.ok(next.at >= admitted.at);
  report.push([
    "Переход " + position + " к «" + job.draft + "».",
    "Предыдущий ответ готов " + previous.respondedAt.toFixed(3) + " мс, writer освобождён к IPC " + released.at.toFixed(3) + " мс.",
    "Захват следующей записи " + admitted.at.toFixed(3) + " мс, через " + (admitted.at - released.at).toFixed(3) + " мс после IPC.",
    "Подготовка после IPC: " + preparationReport(job.id, released.at) + ".",
    "Вход провайдера " + next.at.toFixed(3) + " мс (" + next.wall + "), через " + (next.at - released.at).toFixed(3) + " мс после IPC.",
    "Ответ готов через " + (next.respondedAt - next.at).toFixed(3) + " мс после входа провайдера.",
    "После этого ответа writer освобождён к IPC за " + (completed.at - next.at).toFixed(3) + " мс от входа провайдера.",
  ].join("\n"));
  return next;
}

async function verifyRecovery(window) {
  await submit(window, interrupted, picture);
  let saved;
  try {
    saved = await eventually(async () => {
      const [job] = await queue(window);
      return job?.draft === interrupted && job.recovery && job.retryAt > Date.now() && !job.inFlight && job;
    }, "сохранённая запись ожидания восстановления", 45_000);
  } catch (error) {
    const pending = await queue(window);
    report.push("Состояние после тайм-аута: " + JSON.stringify({
      started: requests.some(request => request.prompt === interrupted),
      inspections: inspections.length, writer: dialogueWriter()?.state,
      queue: pending.map(job => ({ draft: job.draft, failed: job.failed, recovery: job.recovery, retryAt: job.retryAt })),
    }));
    throw error;
  }
  assert.deepEqual(Buffer.from(saved.files[0].bytes), Buffer.from(picture, "base64"));
  assert.equal(inspections.length, 0);
  const attempt = requests.find(request => request.prompt === interrupted);
  assert.deepEqual(attempt.images, ["data:image/png;base64," + picture]);
  await eventually(async () => {
    if (dialogueWriter() || (await queue(window)).length) return false;
    return evaluate(window, `document.querySelector("#board-draft").innerText.includes(${JSON.stringify(recovered)})`);
  }, "восстановленный ответ и освобождение блокировки", 30_000);
  const history = readManagerHistory(board, null, "chat");
  const messages = history.turns.flatMap(turn => turn.messages).filter(message => message.clientId === attempt.id);
  assert.deepEqual(messages.map(message => [message.text, message.files[0].url]),
    [[interrupted, "data:image/png;base64," + picture]]);
  const answers = history.turns.flatMap(turn => turn.items)
    .filter(item => item.type === "agentMessage" && item.phase === "final_answer" && item.text === recovered);
  assert.equal(answers.length, 1);
  assert.deepEqual(inspections, [{ threadId: fixtureThread, turnId: "queue-recovery-turn", clientId: attempt.id }]);
  assert.equal(requests.filter(request => request.prompt === interrupted).length, 1);
  pass("Временный тайм-аут сохранил PNG и срок ожидания. После сверки истории видны одна исходная реплика и один ответ.");
}

async function traceNativeQueue(wide, firstAnswer, first) {
  const { clipboard, nativeImage } = require("electron");
  const evidence = {
    sourceCommit: "b1596f8132d816b110b525e6e3dd8553498d99ed",
    instrumentationCommit: git(root, "rev-parse", "HEAD"),
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    windows: release(),
    stages: {},
  };
  const measure = bytes => ({ bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  try {
    await focusNativeClipboardWindow(wide);
    await submit(wide, initial);
    await eventually(() => requests.some(request => request.prompt === initial), "контрольное занятие очереди");
    await evaluate(wide, "(" + function () {
      const input = document.querySelector("#board-draft textarea[name=request]");
      input.focus();
      input.addEventListener("paste", event => {
        const file = event.clipboardData.files[0];
        const measure = bytes => Array.from(new Uint8Array(bytes));
        window.queueTrace = {
          trusted: event.isTrusted,
          name: file?.name,
          type: file?.type,
          size: file?.size,
          transferTypes: Array.from(event.clipboardData.types),
        };
        if (!file) return;
        window.queueTraceSource = file.arrayBuffer().then(measure);
        window.queueTracePayload = window.taskboard.filePayload(file)
          .then(payload => ({ bytes: measure(payload.bytes), hasLink: Boolean(payload.link) }));
      }, { once: true, capture: true });
    }.toString() + ")()");
    const source = Buffer.from(picture, "base64");
    evidence.stages.fixture = measure(source);
    const image = nativeImage.createFromBuffer(source);
    assert.equal(image.isEmpty(), false);
    clipboard.writeImage(image);
    const snapshot = clipboard.readImage();
    assert.equal(snapshot.isEmpty(), false, "No image could be read from the Windows clipboard");
    const rawClipboard = execFileSync("python", ["-B", "-c", [
      "import ctypes as c",
      "u = c.windll.user32",
      "k = c.windll.kernel32",
      "u.GetClipboardData.restype = c.c_void_p",
      "k.GlobalLock.argtypes = [c.c_void_p]",
      "k.GlobalLock.restype = c.c_void_p",
      "k.GlobalSize.argtypes = [c.c_void_p]",
      "k.GlobalSize.restype = c.c_size_t",
      "k.GlobalUnlock.argtypes = [c.c_void_p]",
      "assert u.OpenClipboard(None)",
      "try:",
      "    handle = u.GetClipboardData(u.RegisterClipboardFormatW('PNG'))",
      "    if handle:",
      "        address = k.GlobalLock(handle)",
      "        try:",
      "            import sys",
      "            sys.stdout.buffer.write(c.string_at(address, k.GlobalSize(handle)))",
      "        finally:",
      "            k.GlobalUnlock(handle)",
      "finally:",
      "    u.CloseClipboard()",
    ].join("\n")], { windowsHide: true });
    let osPng = snapshot.toPNG();
    evidence.systemClipboardRepresentation = "Electron clipboard.readImage().toPNG()";
    if (rawClipboard.length) {
      let offset = 8;
      while (offset + 12 <= rawClipboard.length) {
        const kind = rawClipboard.toString("ascii", offset + 4, offset + 8);
        offset += rawClipboard.readUInt32BE(offset) + 12;
        if (kind === "IEND") {
          assert.ok(offset <= rawClipboard.length);
          osPng = rawClipboard.subarray(0, offset);
          evidence.systemClipboardRepresentation = "Win32 PNG format bytes through IEND";
          break;
        }
      }
    }
    evidence.clipboardFormats = clipboard.availableFormats();
    evidence.stages.systemClipboard = measure(osPng);
    evidence.clipboardBitmap = measure(snapshot.toBitmap());
    wide.webContents.paste();
    const capture = await eventually(() => evaluate(wide, "window.queueTrace ?? null"), "trusted native paste");
    evidence.paste = capture;
    assert.equal(capture.trusted, true);
    assert.equal(capture.type, "image/png");
    const traced = await evaluate(wide, "Promise.all([window.queueTraceSource, window.queueTracePayload])");
    const domPng = Buffer.from(traced[0]);
    evidence.stages.domFile = measure(domPng);
    evidence.domBitmap = measure(nativeImage.createFromBuffer(domPng).toBitmap());
    evidence.stages.filePayload = { ...measure(Buffer.from(traced[1].bytes)), hasLink: traced[1].hasLink };
    await evaluate(wide, 'document.querySelector("#board-draft textarea[name=request]").form.requestSubmit()');
    const job = await eventually(async () => (await queue(wide)).find(row => row.draft === "" && row.files.length),
      "saved native screenshot without text");
    const saved = JSON.parse(readFileSync(join(board, ".tasks", "manager-queue", job.id + ".json"), "utf8"));
    evidence.message = { id: job.id, text: saved.draft, file: saved.files[0].name };
    evidence.stages.queueJson = measure(Buffer.from(saved.files[0].bytes, "base64"));
    evidence.stages.queueIpc = measure(Buffer.from(job.files[0].bytes));
    firstAnswer.resolve();
    first.resolve();
    const delivered = await eventually(() => requests.find(request => request.id === job.id), "test provider request");
    const received = delivered.images[0];
    assert.match(received, /^data:image\/png;base64,/);
    evidence.stages.provider = measure(Buffer.from(received.split(",")[1], "base64"));
    const ordered = ["systemClipboard", "domFile", "filePayload", "queueJson", "queueIpc", "provider"];
    const firstMismatch = ordered.findIndex(key => evidence.stages[key].sha256 !== evidence.stages.systemClipboard.sha256);
    evidence.firstMismatch = firstMismatch < 0 ? null : [ordered[firstMismatch - 1], ordered[firstMismatch]];
    assert.equal(evidence.message.text, "");
    if (process.argv.includes("--require-matching-native")) {
      assert.deepEqual(evidence.domBitmap, evidence.clipboardBitmap);
      assert.ok(firstMismatch < 0 || (firstMismatch === 1 && ordered.slice(2).every(key => evidence.stages[key].sha256 === evidence.stages.domFile.sha256)));
    }
    await eventually(() => !dialogueWriter(), "test manager writer release");
  } catch (error) {
    evidence.error = error.message;
    throw error;
  } finally {
    firstAnswer.resolve();
    first.resolve();
    clipboard.clear();
    writeFileSync(join(artifacts, "queued-image-native-trace.json"), JSON.stringify(evidence, null, 2));
  }
}

async function run() {
  setupBoard(board);
  setupBoard(otherBoard);
  app.setPath("userData", join(scratch, "profile"));
  app.setPath("appData", join(scratch, "app-data"));
  app.disableHardwareAcceleration();
  app.requestSingleInstanceLock = () => true;
  process.argv.push("--project", board);
  symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"), "junction");
  const first = Promise.withResolvers();
  const firstAnswer = Promise.withResolvers();
  const finishGoal = Promise.withResolvers();
  const acceptIdle = Promise.withResolvers();
  const finishIdle = Promise.withResolvers();
  let goalProviderPending = false;
  let sendNowScenario;

  globalThis.queuePreparation = (id, phase) => preparation.push({ id, phase, at: time() });
  globalThis.queueRequestIpc = request => {
    request.at = time();
    boardRequests.push(request);
  };
  globalThis.queueProvider = async (_profile, _project, prompt, images, _action, _tools, _instructions, _signal, session) => {
    if (session.goal === goalPrompt) {
      session.save(goalThread);
      session.onGoalSet();
      session.onGoal({ objective: goalPrompt, status: "active" });
      goalProviderPending = true;
      await finishGoal.promise;
      goalProviderPending = false;
      session.onGoal({ objective: goalPrompt, status: "complete" });
      return { text: "Цель завершена", model: "Queue fixture" };
    }
    const request = {
      prompt, images, id: session.messageId, at: time(), wall: new Date().toISOString(),
      startedAt: performance.timeOrigin + time(),
      goalRunning: goalProviderPending && runtimeEntries(board)
        .some(entry => entry.task === "manager:context" && entry.state?.goalRunning),
    };
    requests.push(request);
    const attempt = sendNowScenario?.active;
    if (prompt === attempt?.draft) {
      session.onControl(attempt.onControl(session), "Queue fixture");
      session.onMessage(session.messageId);
      await attempt.publishTerminal;
      request.respondedAt = time();
      return { text: "Ответ: " + prompt, model: "Queue fixture" };
    }
    session.onControl({ interrupt() {} }, "Queue fixture");
    if (prompt === interrupted) {
      session.save(fixtureThread);
      session.onTurnAccepted(fixtureThread, "queue-recovery-turn");
      throw new CodexResponseTimeout();
    }
    if (prompt === idle) {
      await acceptIdle.promise;
      request.acceptedAt = time();
    }
    session.onMessage(session.messageId);
    const answer = "Ответ: " + prompt;
    const queueHold = heldRequests.get(prompt);
    if (queueHold) await queueHold.promise;
    if (prompt === initial) {
      await firstAnswer.promise;
      session.onActivity([{
        id: "queue-initial-answer", at: new Date().toISOString(), type: "agentMessage", title: "",
        phase: "final_answer", text: answer, status: "completed",
      }]);
      await first.promise;
    }
    if (prompt === idle) await finishIdle.promise;
    request.respondedAt = time();
    return { text: answer, model: "Queue fixture" };
  };
  globalThis.inspectQueueProvider = async (_profile, _project, reference) => {
    inspections.push(reference);
    return {
      status: "completed",
      items: [{ type: "agentMessage", phase: "final_answer", text: recovered }],
    };
  };
  globalThis.queueProviderLimits = async () => codexLimitSnapshot({
    rateLimits: {
      primary: { usedPercent: 52, windowDurationMins: 300, resetsAt: Date.now() / 1000 + 3600 },
      secondary: null,
    },
  });

  observeWindows();
  installFixture();
  const wide = await eventually(() => BrowserWindow.getAllWindows()[0], "первое окно");
  await ready(wide);
  wide.setContentSize(1440, 900);
  const second = globalThis.queueFixture.openWindow(board);
  await ready(second);
  second.setContentSize(1440, 900);
  globalThis.suspendQueuePoll = true;
  const baselineObservers = globalThis.queueFixture.observerCount(board);
  assert.equal(baselineObservers, 2);

  if (attachmentsCheck) {
    await verifyQueuedAttachments({
      wide, second, board, scratch, artifacts, root, picture, report, requests, heldRequests,
      evaluate, eventually, ready, queue, submit, pass, dialogueWriter, fixture: globalThis.queueFixture,
    });
    return;
  }

  if (nativeClipboard) return traceNativeQueue(wide, firstAnswer, first);
  if (sendNowCheck) {
    for (const window of [wide, second]) {
      await evaluate(window, 'document.querySelector("#board-draft textarea[name=request]").click()');
      await eventually(() => evaluate(window, 'document.querySelector("#board-draft").hasAttribute("data-open")'),
        "открытие диалога в окне " + window.id);
    }
    for (const [mode, label, subject] of [
      ["rejected", "Подтверждённый отказ завершённого хода", "отказ"],
      ["late-history", "Поздняя запись по ID", "запись"],
      ["late-receipt", "Позднее подтверждение провайдера", "подтверждение"],
    ]) {
      sendNowScenario = { mode, label, subject };
      await verifySendNow(wide, second, sendNowScenario);
    }
    second.close();
    await eventually(() => second.isDestroyed(), "закрытие второго окна", 25_000);
    assert.equal(globalThis.queueFixture.observerCount(board), baselineObservers - 1);
    assert.equal(runtimeEntries(board).filter(entry => entry.task?.startsWith("manager:")).length, 0);
    assert.equal(BrowserWindow.getAllWindows().length, 1);
    pass("Три цикла освободили диалог. Закрытое второе окно освободило свою подписку.");
    return;
  }

  const background = registerRuntime(board, { task: "manager:background", kind: "task" });
  assert.ok(background);
  let goalResult;
  const goalTurn = evaluate(wide,
    `window.taskboard.boardRequest(${JSON.stringify(goalPrompt)}, [], ${JSON.stringify(board)}, true)`)
    .then(result => { goalResult = result; }, error => { goalResult = { ok: false, error: error.message }; });
  try {
    await eventually(async () => {
      assert.equal(goalResult, undefined, JSON.stringify(goalResult));
      return goalProviderPending && await evaluate(wide, 'frame.managerWork?.lane === "work"');
    }, "активный ход цели в провайдере и в окне", 45_000);
    pass("Ход цели запущен через boardRequest, дошёл до провайдера и виден в frame.managerWork.");
    await submit(wide, initial);
    try {
      await eventually(() => requests[0]?.prompt === initial, "запуск на свободном диалоге", 40_000);
    } catch (error) {
      const waiting = await evaluate(wide, "frame.managerQuotaWaiting");
      const pending = await queue(wide);
      const writer = dialogueWriter();
      const summary = {
        waiting, requests: requests.map(request => request.prompt),
        pending: pending.map(job => ({ draft: job.draft, failed: job.failed, inFlight: job.inFlight })),
        writer: writer?.state,
      };
      report.push("Состояние первого запроса: " + JSON.stringify(summary));
      throw error;
    }
    assert.equal(requests[0].goalRunning, true);
    assert.ok(dialogueWriter());
    for (const window of [wide, second]) {
      globalThis.queueFixture.refreshFrame(window);
      await eventually(() => evaluate(window, "frame.managerBusy === true"), "доставка занятого состояния");
    }
    assert.ok(events.some(event => event.channel === "board:changed" && event.busy === true));
    pass("Новая реплика запустилась при свободном диалоге одновременно с работой цели и фонового менеджера.");

    const saved = [];
    const waitingDrafts = [withImage, middle, tail];
    for (const [window, draft, image] of [[wide, withImage, picture], [second, middle], [wide, tail]]) {
      await submit(window, draft, image);
      saved.push(await eventually(async () => (await queue(wide)).find(job => job.draft === draft),
        "сохранение реплики «" + draft + "»"));
    }
    assert.deepEqual((await queue(wide)).map(job => job.id), saved.map(job => job.id));
    assert.deepEqual(Buffer.from(saved[0].files[0].bytes), Buffer.from(picture, "base64"));
    await Promise.all([wide, second].map(window => eventually(() => evaluate(window, `
      (() => {
        const drafts = [...document.querySelectorAll("#board-draft .board-queued-preview")]
          .map(node => node.textContent);
        return JSON.stringify(drafts) === JSON.stringify(${JSON.stringify(waitingDrafts)});
      })()
    `), "порядок трёх записей в занятом окне " + window.id)));
    assert.equal(requests.length, 1);
    firstAnswer.resolve();
    wide.webContents.focus();
    await eventually(() => evaluate(wide, `
      (() => {
        const answer = Array.from(document.querySelectorAll(".board-manager-message, .chat-run-final"))
          .find(node => node.innerText.includes(${JSON.stringify("Ответ: " + initial)}));
        if (!answer) return false;
        for (let node = answer; node; node = node.parentElement) {
          if (Number(getComputedStyle(node).opacity) < 0.99) return false;
        }
        const bounds = answer.getBoundingClientRect();
        const onScreen = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
        return Boolean(answer.contains(onScreen)) &&
          document.querySelector(".board-queued-thumbnail img")?.naturalWidth === 20 &&
          document.querySelectorAll(".board-queued-row").length === 3;
      })()
    `), "три строки с миниатюрой под видимым предыдущим ответом");
    await evaluate(wide, "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const image = await wide.webContents.capturePage();
    assert.deepEqual(image.getSize(), { width: 1440, height: 900 });
    const png = image.toPNG();
    screenshotHashes.set(screenshot, createHash("sha256").update(png).digest("hex"));
    writeFileSync(join(artifacts, screenshot), png);
    pass("Пока диалог занят, в обоих окнах видны три ожидающие реплики в порядке подачи. Исходные байты PNG сохранены.");

    await globalThis.queueFixture.openBoard(second, otherBoard);
    await ready(second, otherBoard);
    first.resolve();
    report.push("Часы performance.now() процесса main. Периодический опрос runtime и очереди отключён на всём измерении.");
    let previous = requests[0];
    for (const [index, job] of saved.entries()) {
      previous = await measureTransition(wide, previous, job, index + 1);
    }
    assert.deepEqual(requests[1].images, ["data:image/png;base64," + picture]);
    const held = runtimeEntries(board);
    assert.ok(held.some(entry => entry.task === "manager:context" && entry.state?.goalRunning));
    assert.ok(held.some(entry => entry.id === background.id));
    pass("Три реплики стартовали по событиям освобождения диалога, пока цель и фоновый менеджер занимали свои контексты.");

    await eventually(async () => requests.length === 4 && !dialogueWriter() && !(await queue(wide)).length,
      "доставка всей очереди и освобождение блокировки");
    await globalThis.queueFixture.openBoard(second, board);
    await ready(second);
    for (let repeat = 0; repeat < 2; repeat++) {
      globalThis.queueFixture.repeat(board, "orchestrator-run", { managerBusy: false, managerRun: null });
      globalThis.queueFixture.repeat(board, "orchestrator-queue", {});
    }
    await eventually(() => evaluate(second, `
      !document.querySelector(".board-queued-row") && document.querySelector("#board-draft").innerText.includes("Ответ: " +
        ${JSON.stringify(withImage)})
    `), "сохранённый ответ в окне после переключения");
    await delay(250);
    assert.deepEqual(requests.map(request => request.prompt), [initial, withImage, middle, tail]);
    assert.deepEqual(requests.slice(1).map(request => request.id), saved.map(job => job.id));
    await attachQuote(second, "Ответ: " + withImage);
    await verifyIdleDialogue(second, wide, acceptIdle, finishIdle);
    assert.equal(new Set(requests.map(request => request.id)).size, 5);
    pass("Два окна, переключение досок и повторные сигналы не создали дублей; новый PNG также доставлен один раз.");
    await verifyRecovery(second);
    assert.deepEqual(requests.map(request => request.prompt), [initial, withImage, middle, tail, idle, interrupted]);
  } finally {
    firstAnswer.resolve();
    first.resolve();
    finishGoal.resolve();
    acceptIdle.resolve();
    finishIdle.resolve();
    background();
  }
  await goalTurn;
  assert.equal(goalResult?.ok, true, JSON.stringify(goalResult));
  const id = second.webContents.id;
  second.close();
  await eventually(() => second.isDestroyed(), "закрытие второго окна", 25_000);
  assert.ok(!BrowserWindow.getAllWindows().some(window => window.webContents.id === id));
  assert.equal(globalThis.queueFixture.observerCount(board), baselineObservers - 1);
  assert.equal(runtimeEntries(board).filter(entry => entry.task?.startsWith("manager:")).length, 0);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  pass("Ходы освободили блокировку диалога, закрытое окно освободило подписку, временные контексты сняты.");

  await verifyExternalWriterRelease(wide);
}

async function verifyExternalWriterRelease(window) {
  const writerId = "10000000-0000-4000-8000-000000000043";
  const draft = "Реплика после освобождения диалога другим процессом";
  const startedAt = Date.now();
  // Keep the writer attributed to the live Node process that launched Electron.
  const writer = { id: writerId, owner: process.ppid, kind: "task", task: "manager:dialogue", startedAt,
    state: { id: writerId, phase: "running", startedAt, lane: "chat" } };
  const releaseWriter = () => runtimeTransaction(board, entries => {
    const index = entries.findIndex(entry => entry.id === writerId);
    if (index >= 0) entries.splice(index, 1);
  });
  globalThis.suspendQueuePoll = false;
  runtimeTransaction(board, entries => {
    entries.push(writer);
  });
  try {
    await eventually(() => evaluate(window, `frame.managerBusy && frame.managerRun?.id === ${JSON.stringify(writerId)}`),
      "состояние внешнего писателя в окне");
    await submit(window, draft, undefined, { staleRun: true });
    const job = await eventually(async () => (await queue(window)).find(entry => entry.draft === draft),
      "сохранение реплики при занятом диалоге");
    await eventually(() => boardRequests.some(entry => entry.id === job.id && entry.result === "BOARD_REQUEST_IN_PROGRESS"),
      "отказ в захвате занятого диалога");
    await globalThis.queueFixture.openBoard(window, otherBoard);
    await ready(window, otherBoard);
    assert.ok(await evaluate(window, `boardViews.get(${JSON.stringify(board)})?.composer[0]` +
      ` && frame.activeAgents.details.some(board => board.path === ${JSON.stringify(board)} && board.managerBusy)`));
    assert.ok(!requests.some(request => request.id === job.id));
    releaseWriter();
    await eventually(() => requests.some(request => request.id === job.id),
      "запуск сохранённой реплики " + job.id + " на неактивной вкладке без возврата к ней", 60_000);
    await eventually(async () => !dialogueWriter() && !(await queue(window)).length,
      "сохранение ответа и освобождение диалога на неактивной вкладке");
    const messages = readManagerHistory(board, null, "chat").turns.flatMap(turn => turn.messages);
    assert.equal(messages.filter(message => message.clientId === job.id).length, 1);
    assert.equal(requests.filter(request => request.id === job.id).length, 1);
    pass("После отказа в захвате контекста реплика " + job.id + " запустилась один раз " +
      "на неактивной вкладке после освобождения внешнего писателя.");
  } finally {
    releaseWriter();
  }
}

function saveReport() {
  const files = ["src/desktop/main.ts", "src/desktop/agent-limits.ts", "src/desktop/renderer.js", "src/desktop/chat.js",
    "scripts/electron-check.mjs", "scripts/check-manager-dialogue-queue.mjs"];
  if (sendNowCheck) {
    files.push("src/desktop/codex-chat.ts", "src/desktop/codex-rpc.ts", "src/desktop/manager-history.ts",
      "src/desktop/preload.cjs", "src/desktop/locales/en.json", "src/desktop/locales/ru.json");
  }
  if (attachmentsCheck) {
    files.push("src/desktop/preload.cjs", "src/desktop/styles.css", "src/desktop/locales/en.json",
      "src/desktop/locales/ru.json", "src/desktop/attachment-scratch.ts", "src/cli/attachment-links.ts",
      "scripts/check-manager-queued-attachments.mjs", "docs/reference/agents.md", "docs/explanation/architecture.md");
  }
  const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
  const commit = git(root, "rev-parse", "HEAD");
  const changed = git(root, "status", "--porcelain", "--untracked-files=no");
  const hashes = files.map(file => {
    const checkout = readFileSync(join(root, file));
    const normal = Buffer.from(checkout.toString("utf8").replaceAll("\r\n", "\n"), "utf8");
    if (changed) {
      return `${file}: SHA-256 UTF-8 с LF ${sha256(normal)}; SHA-256 рабочей копии ${sha256(checkout)}`;
    }
    const blob = execFileSync("git", ["cat-file", "blob", commit + ":" + file], { cwd: root, windowsHide: true });
    assert.ok(checkout.equals(blob) || normal.equals(blob), "Расходятся байты вне CRLF: " + file);
    return `${file}: Git SHA-256 ${sha256(blob)}; рабочая копия SHA-256 ${sha256(checkout)}; ` +
      (checkout.equals(blob) ? "байты совпадают" : "рабочая копия CRLF → Git LF");
  });
  const head = [
    process.platform + " " + release() + " (" + process.arch + "), Electron " + process.versions.electron +
      ", Node " + process.versions.node,
    (changed ? "Git HEAD базовой рабочей копии: " : "Git HEAD проверенного клона: ") + commit,
    "Git tree: " + git(root, "rev-parse", "HEAD^{tree}"),
    "SHA-256 исходников и Windows checkout:",
    ...hashes,
    ...[...screenshotHashes].map(([name, hash]) => `SHA-256 снимка 1440×900 ${name}: ${hash}`),
    ...[...sendNowCaptures].map(([name, hash]) => `SHA-256 снимка 1440×900 ${name}: ${hash}`),
    "Команда: node scripts/check-manager-dialogue-queue.mjs" +
      (sendNowCheck ? " --send-now-turn-ended --artifacts .tasks/qa/T-0476" :
        attachmentsCheck ? " --queued-attachments --artifacts .tasks/qa/T-0474" : " --artifacts .tasks/qa/T-0520"),
    "",
  ];
  writeFileSync(join(artifacts, reportName), [...head, ...report, ""].join("\n"));
}

run().then(() => {
  saveReport();
  app.exit(0);
}, error => {
  console.error(error);
  report.push("FAIL " + error.message);
  saveReport();
  app.exit(1);
});
