import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { codexLimitSnapshot } from "../src/desktop/provider-limits.ts";
import { electronCheck } from "./electron-check.mjs";

const restartOnly = process.argv.includes("--restart-only");
const { scratch, artifacts } = await electronCheck(import.meta.url, "manager-quota-queue",
  restartOnly ? 180_000 : 120_000, [["save"], ["resume"]]);
const saving = process.argv.at(-1) === "save";
const require = createRequire(import.meta.url);
const { app, BrowserWindow, dialog } = require("electron");
const { transformSync } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const project = join(scratch, "board");
const profile = join(scratch, "profile");
const receipt = join(scratch, "saved-message.json");
const report = join(artifacts, "manager-quota-queue.txt");
const pngName = "manager-quota-wait.png";
const picture = "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAALElEQVR4nGOQy5hFNmIYHJpv//hPEOHTjN+qYasZT1CNOnvU2RTlKlIRRZoBOXg/kxLBIeQAAAAASUVORK5CYII=";
const expectedImage = "data:image/png;base64," + picture;
const initialText = "Сообщение менеджеру с вложением";
const editedText = "Уточнённое сообщение с вложением";
const raceText = "Гонка перед началом ответа";
const tailText = "Следующее сообщение";
const activeText = "Исходный активный ответ";
const steerHeadText = "Первое сообщение в очереди";
const steerText = "Отправить сейчас с вложением";
const steerTailText = "Третье сообщение в очереди";
const failedText = "Окончательный отказ";
const refusal = "Fixture rejected the manager request";
const unacceptedActivity = "Fixture output from unconfirmed turn";
const quotaLabel = "Ожидает сброса лимита";
const restartDrafts = [initialText, "Вторая реплика в очереди", "Третья реплика в очереди"];
const calls = [];
const accepted = [];
const steerReplies = [];
const results = [];
let quota = saving ? 0 : undefined;
let rejectBeforeStart = true;
const resetsAt = Date.now() / 1000 + 3600;

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function cli(args, input) {
  const result = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE, [
    "--disable-warning=ExperimentalWarning", join(root, "src/cli/main.ts"), "--project", project, "--json",
    ...args, ...(input === undefined ? [] : ["--stdin"]),
  ], { cwd: scratch, encoding: "utf8", windowsHide: true, input: input === undefined ? undefined : JSON.stringify(input) }));
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

async function eventually(label, probe, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(80);
  }
  throw new Error("Timed out: " + label + "\nProvider: " + JSON.stringify({ calls, accepted }));
}

function pass(message) {
  results.push("PASS " + message);
  console.log(results.at(-1));
}

const render = (window, js) => window.webContents.executeJavaScript(js);
const boardFrame = window => render(window, "taskboard.bootstrap()");
const queue = async window => {
  const result = await render(window, "taskboard.boardQueue(" + JSON.stringify(project) + ", 'list')");
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
};
const dialogue = async window => {
  const result = await render(window, "taskboard.boardHistory(" + JSON.stringify(project) + ", null, 'chat')");
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data.turns;
};

async function openChat(window) {
  window.setSize(1440, 900);
  await eventually("board composer", async () => !window.webContents.isLoading() &&
    await render(window, "Boolean(document.querySelector('#board-draft textarea[name=request]'))"));
  await render(window, `document.querySelector('#board-draft textarea[name=request]').dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
  )`);
}

function submit(window, text, image = false) {
  return render(window, `(() => {
    const input = document.querySelector('#board-draft textarea[name=request]');
    if (${image}) {
      const picker = input.form.querySelector('input[type=file]');
      const files = new DataTransfer();
      const bytes = Uint8Array.from(atob(${JSON.stringify(picture)}), c => c.charCodeAt(0));
      files.items.add(new File([bytes], 'пример.png', { type: 'image/png' }));
      picker.files = files.files;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    }
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.form.requestSubmit();
  })()`);
}

function action(window, draft, label) {
  return render(window, `(() => {
    const row = [...document.querySelectorAll('.board-queued-row')].find(node =>
      node.querySelector('.board-queued-preview')?.textContent === ${JSON.stringify(draft)});
    const button = [...row.querySelectorAll('button')].find(node =>
      node.textContent === ${JSON.stringify(label)} || node.classList.contains(${JSON.stringify(label)}));
    if (!button) throw new Error('Queue action missing');
    button.click();
  })()`);
}

function rows(window) {
  return render(window, `[...document.querySelectorAll('.board-queued-row')].map(row => ({
    text: row.querySelector('.board-queued-preview')?.textContent,
    status: row.querySelector('.board-queued-status')?.innerText,
    image: Boolean(row.querySelector('.board-queued-thumbnail img')?.naturalWidth),
  }))`);
}

async function expectWaiting(windows, ...messages) {
  for (const window of windows) {
    await eventually("waiting rows: " + messages.join(", "), async () => {
      const saved = await rows(window);
      return saved.length === messages.length && saved.every(({ text, status }, index) =>
        text === messages[index] && status.includes(quotaLabel));
    });
  }
}

function monitorTurn(window) {
  return render(window, `(() => {
    const selector = '#board-draft .chat-thinking, #board-draft .board-queued-failed';
    window.quotaUnexpectedActivity = [];
    const inspect = node => {
      if (node instanceof Element && (node.matches(selector) || node.querySelector(selector))) {
        window.quotaUnexpectedActivity.push(node.textContent);
      }
    };
    window.quotaActivityObserver?.disconnect();
    window.quotaActivityObserver = new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) inspect(node);
      }
    });
    window.quotaActivityObserver.observe(document.querySelector('#board-draft'), { childList: true, subtree: true });
    for (const node of document.querySelectorAll(selector)) inspect(node);
  })()`);
}

async function expectQuiet(windows) {
  for (const window of windows) {
    const state = await render(window, `({
      premature: window.quotaUnexpectedActivity,
      error: document.querySelector('#board-draft .draft-progress:not([hidden])')?.innerText,
      retry: [...document.querySelectorAll('.board-queued-status button')].some(button => button.textContent === 'Повторить'),
    })`);
    assert.deepEqual(state.premature, []);
    assert.equal(state.error, undefined);
    assert.equal(state.retry, false);
    await render(window, "window.quotaActivityObserver.disconnect()");
  }
}

async function capture(window) {
  const client = window.webContents.debugger;
  client.attach("1.3");
  try {
    await client.sendCommand("Emulation.setDeviceMetricsOverride", {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await delay(200);
    const { data } = await client.sendCommand("Page.captureScreenshot", { format: "png", fromSurface: true });
    const png = Buffer.from(data, "base64");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1440, 900]);
    assert.ok(png.length < 4 * 1024 * 1024);
    writeFileSync(join(artifacts, pngName), png);
  } finally {
    client.detach();
  }
}

function configureApp() {
  if (saving) {
    mkdirSync(project);
    mkdirSync(profile);
    symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"),
      process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(profile, "appearance.json"), JSON.stringify({ language: "ru" }));
    git(project, "init", "--initial-branch=main");
    git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Fixture");
    cli(["init"]);
    cli(["settings"], { autoMode: false });
  }
  app.setPath("userData", profile);
  app.setPath("appData", scratch);
  app.disableHardwareAcceleration();
  app.requestSingleInstanceLock = () => true;
  dialog.showMessageBox = async () => ({ response: 1 });
  app.on("web-contents-created", (_event, contents) => {
    contents.setBackgroundThrottling(false);
    contents.on("console-message", details => {
      if (details.level === "error") console.error(details.message);
    });
  });
  process.argv.push("--project", project);
  process.env.GIT_CEILING_DIRECTORIES = scratch;
}

function loadFixture() {
  globalThis.managerQuotaFixture = {
    async limits() {
      if (quota === undefined) return { provider: "Codex", state: "error", windows: [] };
      return codexLimitSnapshot({ rateLimits: {
        primary: { usedPercent: 100 - quota, windowDurationMins: 300, resetsAt }, secondary: null,
      } });
    },
    async manager(_profile, _project, prompt, images, _action, _tools, _instructions, signal, session) {
      const id = session.messageId;
      if (!id) return { text: "Background fixture response" };
      calls.push({ id, prompt, images });
      if (prompt === raceText && rejectBeforeStart) {
        rejectBeforeStart = false;
        signal.throwIfAborted();
        session.onActivity([{
          id: "unconfirmed-item", at: new Date().toISOString(), type: "agentMessage",
          title: "", phase: "commentary", text: unacceptedActivity, status: "inProgress",
        }]);
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      if (prompt === failedText) throw new Error(refusal);
      const thread = "10000000-0000-0000-0000-000000000001";
      session.save(thread);
      session.onTurnAccepted(thread, "turn-" + id);
      accepted.push({ id, prompt, images });
      session.onMessage(id);
      if (prompt === activeText) {
        session.onControl({
          async interrupt() {},
          async steer(steerPrompt, steerImages, steerId) {
            if (steerId) {
              // Let the caller reach its receipt wait after this successful turn/steer response.
              setImmediate(() => steerReplies.push({ id: steerId, prompt: steerPrompt, images: steerImages }));
            }
          },
        }, "Fixture");
        signal.throwIfAborted();
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      return { text: "Получено: " + prompt, model: "Fixture" };
    },
  };
  const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
  const source = readFileSync(sourceUrl, "utf8")
    .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href))
    .replace("readCodexLimits(app.getPath(\"userData\"))", "globalThis.managerQuotaFixture.limits()")
    .replace("replyToBoard, replyToTask", "replyToBoard as unusedReplyToBoard, replyToTask");
  const windowSource = restartOnly ? source : source.replace("      contextIsolation: true, sandbox: true",
    "      offscreen: true, contextIsolation: true, sandbox: true");
  const exposed = `
    globalThis.managerQuotaApp = {
      createWindow,
      refresh: () => {
        readProviderLimits.invalidate();
        return refreshQuota();
      },
    };
  `;
  const entry = join(scratch, "manager-quota-main.mjs");
  writeFileSync(entry, transformSync("const replyToBoard = globalThis.managerQuotaFixture.manager;\n" + windowSource + exposed,
    { loader: "ts", format: "esm" }).code);
  require(entry);
}

async function verifySave(first, second) {
  const windows = [first, second];
  await globalThis.managerQuotaApp.refresh();
  await eventually("both windows show zero Codex quota", async () =>
    (await Promise.all(windows.map(window => render(window, "document.querySelector('#status-limits span').textContent"))))
      .every(label => label === "Лимиты закончились"));
  await Promise.all(windows.map(monitorTurn));
  await submit(first, initialText, true);
  await expectWaiting(windows, initialText);
  const [saved] = await queue(first);
  assert.equal(saved.draft, initialText);
  assert.deepEqual(Buffer.from(saved.files[0].bytes), Buffer.from(picture, "base64"));
  await eventually("attachment thumbnail", async () => (await rows(first))[0]?.image);
  if (restartOnly) {
    for (const [index, draft] of restartDrafts.entries()) {
      if (index === 0) continue;
      await submit(windows[index % windows.length], draft);
      await expectWaiting(windows, ...restartDrafts.slice(0, index + 1));
    }
    const pending = await queue(first);
    assert.deepEqual(pending.map(job => job.draft), restartDrafts);
    assert.ok(pending.every(job => !job.inFlight && !job.failed));
    assert.deepEqual(calls, []);
    await expectQuiet(windows);
    await capture(first);
    writeFileSync(receipt, JSON.stringify(queueEvidence(pending)));
    pass("Нулевая квота: три реплики с PNG в первом сообщении ждут в двух окнах. Запросов к провайдеру нет.");
    pass("ID до перезапуска, по порядку: " + pending.map(job => job.id).join(", "));
    return;
  }
  await action(first, initialText, "Отправить сейчас");
  await expectWaiting(windows, initialText);
  await delay(1200);
  assert.deepEqual(calls, []);
  assert.deepEqual((await queue(first)).map(job => job.id), [saved.id]);
  await capture(first);
  pass("Лимиты исчерпаны, одна запись с PNG и отметкой ожидания в двух окнах. «Отправить сейчас» сохраняет тот же ID. Снимок 1440×900.");

  await submit(first, "Удаляемая реплика");
  await expectWaiting(windows, initialText, "Удаляемая реплика");
  await action(second, "Удаляемая реплика", "board-queued-remove");
  await expectWaiting(windows, initialText);
  await action(second, initialText, "Изменить");
  await render(second, `(() => {
    const input = document.querySelector('.board-queued-edit');
    input.value = ${JSON.stringify(editedText)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.closest('.board-queued-row').querySelector('.board-queued-status button').click();
  })()`);
  await expectWaiting(windows, editedText);
  const [edited] = await queue(second);
  assert.equal(edited.id, saved.id);
  assert.equal(edited.created, saved.created);
  assert.deepEqual(edited.files, saved.files);
  await expectQuiet(windows);
  pass("Редактирование и удаление видны в обоих окнах. ID, время записи и байты вложения сохранены. Индикатора запуска, ошибки и повтора не было.");
  writeFileSync(receipt, JSON.stringify({ id: saved.id, created: saved.created }));
}

function queueEvidence(jobs) {
  return jobs.map(({ id, draft, created, files }) => ({
    id,
    draft,
    created,
    files: files.map(({ name, type, bytes }) => ({ name, type, bytes: Buffer.from(bytes).toString("base64") })),
  }));
}

async function verifyRestart(windows, saved) {
  const [first, second] = windows;
  await globalThis.managerQuotaApp.refresh();
  await expectWaiting(windows, ...restartDrafts);
  for (const window of windows) {
    assert.equal((await boardFrame(window)).managerQuotaWaiting, true);
    assert.deepEqual(queueEvidence(await queue(window)), saved);
  }
  assert.deepEqual(calls, []);
  pass("После выхода и нового запуска Electron источник квоты недоступен. Оба окна сохраняют ожидание, порядок, ID, время записи и исходные байты PNG.");

  quota = 60;
  await globalThis.managerQuotaApp.refresh();
  await eventually("ordered delivery after quota reset", async () =>
    accepted.length === saved.length && (await queue(first)).length === 0 && (await queue(second)).length === 0,
  90_000);
  await eventually("both windows idle", async () =>
    (await Promise.all(windows.map(boardFrame))).every(({ managerRun, managerBusy }) => !managerRun && !managerBusy));
  const expectedIds = saved.map(({ id }) => id);
  assert.deepEqual(calls.map(({ id }) => id), expectedIds);
  assert.deepEqual(accepted.map(({ id }) => id), expectedIds);
  assert.deepEqual(accepted.map(({ prompt }) => prompt), restartDrafts);
  assert.deepEqual(accepted.map(({ images }) => images), [[expectedImage], [], []]);
  pass("После подтверждения 60% тестовый провайдер получил три записи ровно по одному разу, в исходном порядке. PNG совпал побайтно, диалог свободен.");
  pass("ID на входе провайдера: " + calls.map(job => job.id).join(", "));
  pass("SHA-256 принятых байтов PNG: " + createHash("sha256").update(Buffer.from(picture, "base64")).digest("hex"));
}

async function verifyResume(first, second) {
  const windows = [first, second];
  const saved = JSON.parse(readFileSync(receipt, "utf8"));
  assert.equal((await boardFrame(first)).board.settings.autoMode, false);
  if (restartOnly) {
    await verifyRestart(windows, saved);
    return;
  }
  await expectWaiting(windows, editedText);
  assert.deepEqual(calls, []);
  const [restored] = await queue(first);
  assert.equal(restored.id, saved.id);
  assert.equal(restored.created, saved.created);
  assert.deepEqual(Buffer.from(restored.files[0].bytes), Buffer.from(picture, "base64"));
  quota = 60;
  await globalThis.managerQuotaApp.refresh();
  await eventually("automatic delivery after restart", async () =>
    accepted.some(entry => entry.id === saved.id) && (await queue(first)).length === 0);
  await eventually("idle manager restored in both windows", async () =>
    (await Promise.all(windows.map(boardFrame))).every(({ managerRun, managerBusy }) => !managerRun && !managerBusy));
  assert.deepEqual(calls.map(call => call.id), [saved.id]);
  assert.deepEqual(accepted[0].images, [expectedImage]);
  pass("После перезапуска с выключенным авторежимом и недоступным источником квоты запись осталась ждать. Подтверждённый сброс запустил ровно одну отправку исходного ID с PNG.");

  cli(["settings"], { autoMode: true });
  await eventually("auto mode enabled", async () => (await boardFrame(first)).board.settings.autoMode);
  await Promise.all(windows.map(monitorTurn));
  await submit(first, raceText, true);
  const attempt = await eventually("selected message reaches provider before acceptance", () => calls.find(call => call.prompt === raceText));
  const before = await queue(second);
  assert.equal(before[0].id, attempt.id);
  assert.equal(before[0].inFlight, true);
  await submit(second, tailText);
  const withTail = await eventually("tail saved behind the selected message", async () => {
    const jobs = await queue(first);
    if (jobs.length === 2) return jobs;
  });
  quota = 0;
  await globalThis.managerQuotaApp.refresh();
  await expectWaiting(windows, raceText, tailText);
  const deferred = await eventually("released writer retains queue records", async () => {
    const jobs = await queue(first);
    if (jobs.length === 2 && jobs.every(job => !job.inFlight)) return jobs;
  });
  assert.deepEqual(deferred, withTail.map(job => ({ ...job, inFlight: false })));
  await delay(1200);
  assert.equal(calls.filter(call => call.id === attempt.id).length, 1);
  assert.equal(accepted.some(call => call.id === attempt.id), false);
  const savedDialogue = JSON.stringify(await dialogue(first));
  assert.ok(savedDialogue.includes(editedText));
  assert.ok(!savedDialogue.includes(attempt.id));
  assert.ok(!savedDialogue.includes(unacceptedActivity));
  await expectQuiet(windows);
  pass("Квота исчерпана между выбором и подтверждением запуска при включённом авторежиме. Обе записи, их порядок, ID, время и PNG сохранены. До сброса нет повторной попытки и видимого хода.");
  pass("Неподтверждённая попытка не записана в историю диалога, даже если Codex успел передать промежуточное событие.");

  quota = 60;
  await globalThis.managerQuotaApp.refresh();
  await eventually("automatic ordered delivery after the second reset", async () =>
    accepted.length === 3 && (await queue(first)).length === 0 && (await queue(second)).length === 0);
  assert.deepEqual(accepted.map(call => call.id), [saved.id, ...deferred.map(job => job.id)]);
  assert.deepEqual(accepted[1].images, [expectedImage]);
  assert.equal(calls.filter(call => call.id === attempt.id).length, 2);
  assert.equal(calls.filter(call => call.id === deferred[1].id).length, 1);
  pass("После сброса при включённом авторежиме оба сообщения приняты по одному разу в исходном порядке. Первая попытка гонки не была принята.");

  await verifySteering(first, second);

  await submit(first, failedText);
  await eventually("permanent refusal in both windows", async () =>
    (await Promise.all(windows.map(rows))).every(jobs =>
      jobs.length === 1 && jobs[0].text === failedText && /Не отправлено.*Повторить/s.test(jobs[0].status)));
  const [failed] = await queue(first);
  assert.equal(failed.failed, true);
  assert.equal(accepted.some(entry => entry.id === failed.id), false);
  pass("Фактический окончательный отказ сохраняется как «Не отправлено» с кнопкой «Повторить» в обоих окнах.");
}

async function verifySteering(first, second) {
  const windows = [first, second];
  await submit(first, activeText);
  const activeTurn = await eventually("provider accepted the original dialogue", () =>
    accepted.find(entry => entry.prompt === activeText));
  await eventually("active original dialogue in the steering window", async () =>
    (await boardFrame(second)).managerRun?.phase === "running" &&
    await render(second, "Boolean(document.querySelector('#board-draft .chat-thinking'))"));

  await submit(first, steerHeadText);
  await eventually("head before steering", async () => (await queue(first)).length === 1);
  await submit(second, steerText, true);
  await eventually("middle message before steering", async () => (await queue(first)).length === 2);
  await submit(first, steerTailText);
  await eventually("three queued rows in the steering window", async () => (await rows(second)).length === 3);
  const pending = await queue(first);
  assert.deepEqual(pending.map(job => job.draft), [steerHeadText, steerText, steerTailText]);
  const [, selected] = pending;
  assert.deepEqual(Buffer.from(selected.files[0].bytes), Buffer.from(picture, "base64"));

  await action(second, steerText, "Отправить сейчас");
  const steerReply = await eventually("turn/steer replied before the delivery receipt", () => steerReplies[0]);
  assert.equal(steerReply.id, selected.id);
  assert.equal(JSON.parse(steerReply.prompt).latestUserMessage.text, steerText);
  assert.deepEqual(steerReply.images, [expectedImage]);
  assert.equal((await queue(first))[1].inFlight, true);
  assert.ok(!JSON.stringify(await dialogue(second)).includes(selected.id));

  quota = 0;
  await globalThis.managerQuotaApp.refresh();
  await expectWaiting(windows, steerHeadText, steerText, steerTailText);
  const restored = await eventually("steering and dialogue claims released", async () => {
    const jobs = await queue(first);
    if (jobs.length === 3 && jobs.every(job => !job.inFlight) && !(await boardFrame(first)).managerBusy) {
      return jobs;
    }
  });
  assert.deepEqual(restored, pending);
  const steeringError = await render(second, `({
    error: document.querySelector('#board-draft .draft-progress:not([hidden])')?.innerText,
    failed: Boolean(document.querySelector('#board-draft .board-queued-failed')),
  })`);
  assert.equal(steeringError.error, undefined, "Quota during receipt wait in the steering window must stay quiet");
  assert.equal(steeringError.failed, false);
  assert.ok(!JSON.stringify(await dialogue(second)).includes(selected.id));
  assert.equal(steerReplies.length, 1);
  const acceptedBeforeReset = accepted.length;
  assert.equal(accepted.filter(entry => entry.id === activeTurn.id).length, 1);
  assert.ok(pending.every(job => !calls.some(call => call.id === job.id)));
  pass("После успешного ответа turn/steer квота исчерпалась до onMessage. В двух окнах запись осталась второй с тем же ID и PNG. В окне отправки нет ошибки, в истории нет неподтверждённой реплики.");

  quota = 60;
  await globalThis.managerQuotaApp.refresh();
  await eventually("the three steering-race records are delivered after quota recovery", async () =>
    accepted.length === acceptedBeforeReset + pending.length &&
    (await queue(first)).length === 0 && (await queue(second)).length === 0);
  assert.deepEqual(accepted.slice(acceptedBeforeReset).map(entry => entry.id), pending.map(job => job.id));
  assert.deepEqual(accepted.find(entry => entry.id === selected.id).images, [expectedImage]);
  assert.equal(calls.filter(call => call.id === selected.id).length, 1);
  assert.equal(accepted.filter(entry => entry.id === selected.id).length, 1);
  assert.equal(accepted.filter(entry => entry.id === activeTurn.id).length, 1);
  assert.equal(steerReplies.length, 1);
  pass("После сброса три записи приняты по одному разу в исходном порядке. Вложение сохранилось, принятый исходный ход не отправлен повторно.");
}

async function run() {
  configureApp();
  loadFixture();
  const first = await eventually("first Electron window", () => BrowserWindow.getAllWindows()[0]);
  await openChat(first);
  const second = globalThis.managerQuotaApp.createWindow([project]).window;
  await openChat(second);
  assert.equal(first.webContents.getLastWebPreferences().sandbox, true);
  assert.equal(first.webContents.getLastWebPreferences().contextIsolation, true);
  if (saving) await verifySave(first, second);
  else await verifyResume(first, second);

  const files = [
    "src/desktop/main.ts", "src/desktop/renderer.js", "src/desktop/chat.js",
    "scripts/check-manager-quota-queue.mjs", "scripts/electron-check.mjs",
  ];
  const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
  const head = git(root, "rev-parse", "HEAD");
  const sourceHashes = files.map(path => {
    const checkedOut = readFileSync(join(root, path));
    if (!restartOnly) return sha256(checkedOut) + "  " + path;
    const committed = execFileSync("git", ["cat-file", "blob", head + ":" + path], { cwd: root, windowsHide: true });
    const normalized = Buffer.from(checkedOut.toString("utf8").replaceAll("\r\n", "\n"));
    assert.ok(checkedOut.equals(committed) || normalized.equals(committed), "Checkout differs from Git blob: " + path);
    return sha256(committed) + "  " + path + "  (checkout SHA-256: " + sha256(checkedOut) + ")";
  });
  const header = [
    `Windows Electron ${process.versions.electron}, Node ${process.versions.node}, ${process.platform}/${process.arch}`,
    "Command: node scripts/check-manager-quota-queue.mjs" + (restartOnly ? " --restart-only" : "") + " --artifacts .tasks/qa",
    "Git HEAD: " + head,
    restartOnly ? "SHA-256 (Git blob bytes; verified checkout after CRLF to LF):" : "SHA-256 (working-tree file bytes):",
    ...sourceHashes,
    "SHA-256 (captured PNG): " + sha256(readFileSync(join(artifacts, pngName))),
    "",
  ].join("\n");
  const previous = saving ? header : readFileSync(report, "utf8");
  assert.ok(previous.startsWith(header), "Both Electron processes must test the same sources");
  writeFileSync(report, previous + results.join("\n") + "\n");
}

run().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
