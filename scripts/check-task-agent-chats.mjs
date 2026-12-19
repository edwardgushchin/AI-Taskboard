import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseRunEntries } from "../src/cli/tasks.ts";
import { readReviewerChatPage, withReviewerChat } from "../src/desktop/reviewer-chat.ts";
import { runActivity } from "../src/desktop/run-activity.ts";
import { readStageRunHistory, stageRunJournal } from "../src/desktop/stage-run-history.ts";
import { electronCheck, localizationFixture } from "./electron-check.mjs";

const { scratch, artifacts, keepArtifacts } = await electronCheck(import.meta.url, "task-agent-chats", 90_000);
const require = createRequire(import.meta.url);
const { app, BrowserWindow, nativeTheme } = require("electron");
const root = fileURLToPath(new URL("../", import.meta.url));
const project = join(scratch, "fixture");
const taskId = "T-0001";
const uuid = value => "00000000-0000-4000-8000-" + String(value).padStart(12, "0");
const at = minute => new Date(Date.UTC(2026, 10, 1, 8, minute)).toISOString();
const read = name => readFileSync(join(root, "src", "desktop", name), "utf8");
const session = uuid(10);
const retrySession = uuid(11);
const legacySession = uuid(12);
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ5sAAAAASUVORK5CYII=";
const longLine = "длиннаястрокабезпробелов".repeat(80);
const artifactPath = ".tasks/qa/Протокол проверки.md";
const stageOutputs = { "Итог": "Итог СПЕЦИАЛИСТ", "Протокол": artifactPath };
const rawStageResult = JSON.stringify({ outputs: stageOutputs }, null, 2);

function transcript(name, threadId, started, extras = {}) {
  const source = [
    { type: "userMessage", content: [{
      type: "text", text: `Задание ${name}${name === "СПЕЦИАЛИСТ" ? "\n\n" + longLine.slice(0, 335) : ""}`,
    }] },
    { type: "agentMessage", text: `Первый ответ ${name}`, phase: "commentary" },
    { type: "mcpToolCall", server: "fixture", tool: "sample",
      arguments: { scope: name, selectors: ["состав", "порядок"] },
      result: { text: `Результат инструмента ${name}`, checks: [1, 2, 3] } },
    { type: "commandExecution", command: `check ${name}`, aggregatedOutput: `Ошибка команды ${name}\n${longLine}`, exitCode: 2 },
    { type: "reasoning", summary: [`Сводка ${name}`, "Вторая строка сводки."] },
    { type: "plan", text: `План ${name}` },
    { type: "agentMessage", text: `Итог ${name}`, phase: "final_answer" },
  ];
  if (name === "СПЕЦИАЛИСТ") {
    source.splice(4, 0, { type: "imageView", path: "evidence.png" });
    source.at(-1).text = rawStageResult;
  }
  if (name === "ИСПОЛНИТЕЛЬ") {
    source[0].content[0].text += "\n\nПроверь команды и состояние сборки.".repeat(100);
    source[0].content.push({ type: "image", url: "data:image/png;base64," + pixel });
    const turn = uuid(20);
    source[2].turnId = turn;
    source.splice(3, 0,
      { ...source[2], tool: "second", arguments: { index: 2 } },
      { type: "reasoning", summary: [], turnId: turn },
      { type: "commandExecution", command: "npm test", aggregatedOutput: "Не найден пакет", exitCode: 1, turnId: turn },
      { type: "webSearch", query: "npm test", turnId: turn },
      { type: "agentMessage", text: "Проверю зависимости проекта.", phase: "commentary", turnId: turn },
      { ...source[2], tool: "dependencies" },
      { ...source[2], tool: "third", arguments: { index: 3 }, turnId: uuid(21) },
    );
  }
  if (name === "ПОМОЩНИК") {
    // Both records have the same text and phase, but each has its own provider ID.
    source.splice(2, 0, { ...source[1] });
  }
  const parsed = new Map();
  const entries = source.map((entry, index) => {
    const { turnId, ...payload } = entry;
    const item = runActivity(parsed, "item/completed", { item: { ...payload, id: `${name}-${index}` }, threadId, turnId },
      at(started + index), true);
    assert.ok(item, `Provider item ${name}/${index} was lost`);
    parsed.set(item.id, item);
    return { ...item, ...extras };
  });
  const error = runActivity(parsed, "error", { threadId, error: { message: `Ошибка провайдера ${name}` } },
    at(started + entries.length), true);
  assert.ok(error);
  return [...entries, { ...error, ...extras }];
}

const executor = transcript("ИСПОЛНИТЕЛЬ", uuid(1), 2, { stageSessionId: session });
const specialist = transcript("СПЕЦИАЛИСТ", uuid(2), 3, { stageSessionId: session, stageChild: true });
const auxiliary = transcript("ПОМОЩНИК", uuid(3), 4, { stageSessionId: session, stageChild: true });
const retry = transcript("ПОВТОР", uuid(1), 29, { stageSessionId: retrySession });
const specialistRetry = transcript("ПОВТОР СПЕЦИАЛИСТА", uuid(2), 22, { stageSessionId: session, stageChild: true });
delete specialistRetry[0].at;
const reviewer = transcript("РЕВЬЮЕР", uuid(4), 40);
reviewer[0].text = JSON.stringify({
  id: taskId,
  revision: 3,
  reviewMode: "reviewer",
  title: "Задание РЕВЬЮЕР",
  description: "Проверить вывод",
  criteria: ["Порядок", "Ошибки"],
  result: { summary: "Вывод обновлён", limitations: ["Только Windows"] },
});
const reviewAnswer = reviewer.find(item => item.phase === "final_answer");
reviewAnswer.text = JSON.stringify({
  summary: "Итог РЕВЬЮЕР",
  findings: ["Проверьте порядок"],
  evidence: [null, "Ошибка видна"],
  needsHuman: false,
});
const reviewTurn = uuid(13);
const nextReviewTurn = uuid(14);

function diffCall(id, providerTurnId, minute, failed = false, threadId = uuid(4)) {
  const payload = {
    id,
    type: "mcpToolCall",
    status: "completed",
    server: "ai_taskboard",
    tool: "task_review_diff",
    arguments: { paths: [`src/${id}.ts`] },
    result: failed ? { isError: true, message: "Файл изменился" } : { diff: `Полный результат ${id}` },
  };
  const item = runActivity(new Map(), "item/completed", { item: payload, threadId, turnId: providerTurnId }, at(minute), true);
  assert.ok(item);
  assert.equal(item.providerTurnId, providerTurnId);
  assert.equal(item.status, failed ? "failed" : "completed");
  return item;
}

const firstDiffGroup = [
  diffCall("diff-1", reviewTurn, 41),
  { ...reviewer.find(item => item.type === "reasoning"), id: "empty", text: " ", providerTurnId: reviewTurn },
  diffCall("diff-2", reviewTurn, 41, true),
];
const secondDiffGroup = [
  diffCall("diff-3", reviewTurn, 42),
  diffCall("diff-4", reviewTurn, 42),
];
const thirdDiffGroup = [
  diffCall("diff-5", nextReviewTurn, 42),
  diffCall("diff-6", nextReviewTurn, 42),
];
reviewer.splice(1, 1, ...firstDiffGroup, { ...reviewer[1], providerTurnId: reviewTurn },
  ...secondDiffGroup, ...thirdDiffGroup);
const stage = {
  key: "verify", expertId: "desktop-qa", title: "Оценка результата", inputs: [], criteria: [],
  outputs: Object.keys(stageOutputs), artifactOutputs: { "Протокол": "text" }, dependsOn: [],
};
const activeStage = {
  at: at(4), actor: "agent", action: "expert-stage",
  expertStageRun: { phase: "work", key: stage.key, state: "running", threadId: uuid(1), agentId: uuid(2), sessionId: session },
  expertStageStart: { expertName: "Специалист QA", stageTitle: stage.title,
    outputSchema: { names: Object.keys(stageOutputs), artifacts: ["Протокол"] } },
};
const activeRetry = { ...activeStage, at: at(23) };
const legacyStage = {
  ...activeStage, at: at(-5),
  expertStageRun: { ...activeStage.expertStageRun, agentId: uuid(6), sessionId: legacySession },
};
const legacyResult = "Архивный итог этапа сохранён в карточке.";
const legacyOutput = "Архивное подтверждение сохранено дословно.";
const legacyFinish = {
  ...legacyStage, at: at(-3),
  expertStageRun: { ...legacyStage.expertStageRun, state: "done", result: legacyResult, outputs: { "Итог": legacyOutput } },
};
const legacyItem = {
  id: "legacy", type: "agentMessage", title: "", text: "Доступный фрагмент старой попытки", status: "completed", at: at(1),
};
const card = {
  id: taskId, title: "Единый ход работы", description: "Проверка полного чата в карточке.",
  status: "in_progress", revision: 1, createdAt: at(0), updatedAt: at(40),
  tags: [], attachments: [], questions: [], criteria: [], subtasks: [], codexThreadId: uuid(1),
  expertTeam: { work: { lead: "cross-desktop-developer", stages: [stage] } },
  expertStageStatus: { work: [{ ...stage, state: "running" }] },
  history: [
    legacyStage,
    legacyFinish,
    { at: at(0), actor: "agent", action: "start" },
    { at: at(1), actor: "agent", action: "run-log", runThreadId: uuid(5), durationMs: 3000,
      run: [legacyItem] },
    activeStage,
    { at: at(21), actor: "user", action: "chat", text: "Отдельный вопрос владельца" },
  ],
};
const names = {
  specialist: "Специалист QA · Оценка результата",
  executor: "Исполнитель",
  auxiliary: "Агент",
  reviewer: "Ревьюер",
};
const issue = "Часть событий этой попытки недоступна. В журнале показаны сохранившиеся записи.";
const rowNumber = event => card.history.indexOf(event) + 1;
const report = { results: [], chats: {} };
function pass(result) {
  report.results.push(result);
  console.log("PASS " + result);
}

app.setPath("userData", join(scratch, "profile"));
app.disableHardwareAcceleration();
nativeTheme.themeSource = "light";

app.whenReady().then(async () => {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    useContentSize: true,
    frame: false,
    show: false,
    focusable: false,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, offscreen: true },
  });
  const contents = window.webContents;
  contents.on("console-message", event => {
    if (event.level === "error") console.error(event.message);
  });
  const evaluate = expression => contents.executeJavaScript(expression);
  const work = "#task-chat-work";
  const directory = join(project, ".tasks");
  mkdirSync(directory, { recursive: true });
  const journal = stageRunJournal(project, taskId, "work", session);
  let finishReview;
  let review;
  const setupFiles = ["index.html", "themes.css", "styles.css", "vendor/codicons/codicon.css", "vendor/codicons/codicon.ttf",
    "image-preview.js", "keyboard-focus.js", "source-files.cjs", "markdown.js", "chat.js", "review-diff.js", "renderer.js",
    "localization.cjs", "locales/ru.json", "locales/en.json"];
  const settle = () => delay(80);
  const wait = async (expression, label) => {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await evaluate(expression)) return;
      await settle();
    }
    throw new Error(`${label}: ${await evaluate(`document.querySelector("${work}")?.innerText`)}`);
  };
  const inWork = label => `document.querySelector("${work}").textContent.includes(${JSON.stringify(label)})`;
  async function syncSources() {
    const latest = readReviewerChatPage(project, taskId);
    const pages = { latest };
    for (let cursor = latest.before; cursor;) {
      const page = readReviewerChatPage(project, taskId, cursor);
      pages[cursor] = page;
      cursor = page.before;
    }
    await evaluate(`window.stageHistory = ${JSON.stringify(readStageRunHistory(project, taskId))};
      window.reviewPages = ${JSON.stringify(pages)}; void 0;`);
    return pages;
  }
  async function publish(type, items) {
    await evaluate(`updateChat({ project: frame.project, id: card.id,
      type: ${JSON.stringify(type)}, items: ${JSON.stringify(items ?? [])}, runThreadId: ${JSON.stringify(uuid(1))} }); void 0`);
  }
  async function capture(name, width, height = 900) {
    await settle();
    const image = await contents.capturePage(undefined, { stayHidden: true });
    assert.deepEqual(image.getSize(), { width, height });
    const bytes = image.toPNG();
    assert.ok(bytes.length > 20_000 && bytes.length <= 4 * 1024 * 1024);
    writeFileSync(join(artifacts, name), bytes);
    return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  async function captureReviewGroup(name, width, sample, open) {
    await evaluate(`(() => {
      const log = document.querySelector("${work}");
      const group = log.querySelector(".chat-run[data-actor=reviewer] .chat-run-group");
      group.open = ${open};
      group.querySelector(":scope > summary").focus({ preventScroll: true });
      const row = group.closest(".chat-run");
      log.scrollTop += row.getBoundingClientRect().top - log.getBoundingClientRect().top;
      sheet.scrollTop = 0;
    })()`);
    const groupInView = await evaluate(`(() => {
      const log = document.querySelector("${work}");
      const group = log.querySelector(".chat-run[data-actor=reviewer] .chat-run-group");
      const bounds = group.getBoundingClientRect();
      const viewport = log.getBoundingClientRect();
      return group.open === ${open} && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
    })()`);
    assert.equal(groupInView, true, `${sample}: review group is visible in the requested state`);
    const file = await capture(name, width);
    (report.artifacts ??= {})[name] = { ...file, width, height: 900, sample, open };
  }
  function recordForDom(item, reviewId) {
    const message = ["userMessage", "agentMessage", "plan"].includes(item.type);
    const metadata = {
      id: (message ? "message:" : "item:") + (reviewId ? reviewId + ":" + item.threadId + ":" : "") + item.id,
      title: item.title,
      text: item.type === "reasoning" && !item.text ? "Нет вывода." : item.text,
      at: ["userMessage", "agentMessage"].includes(item.type) ? item.at ?? null : null,
      attachments: item.inputImages?.map((image, index) => image.path ?? `${index + 1}.png`) ??
        (item.type === "imageView" ? [JSON.parse(item.text).path] : []),
      state: message || item.type === "error" ? null : item.status,
    };
    return metadata;
  }
  function block(author, items, { incomplete = false, reviewId, fallback = [] } = {}) {
    const records = items.map(item => recordForDom(item, reviewId));
    if (incomplete) {
      records.unshift({ id: "item:incomplete-history", title: "", text: issue, at: null, attachments: [], state: null });
    }
    return { author, records, fallback };
  }
  async function verifyBlocks(expected, sample) {
    await evaluate(`window.checkedDetails = [...document.querySelectorAll("${work} .chat-run details")].filter(detail => !detail.open);
      checkedDetails.forEach(detail => { detail.open = true; }); void 0;`);
    await settle();
    const rows = await evaluate(`(() => {
      const paragraphs = node => [...node.querySelectorAll(":scope > p")].map(paragraph => paragraph.textContent).join("\\n\\n");
      function record(node) {
        const text = node.querySelector(".chat-stage-result-raw pre")?.textContent ??
          node.querySelector(".chat-run-output")?.textContent ??
          (node.matches(".chat-text") ? paragraphs(node) :
            node.querySelector(":scope > .chat-text") ? paragraphs(node.querySelector(":scope > .chat-text")) : node.textContent);
        const attachments = [...node.querySelectorAll(".chat-attachment")].map(button => button.dataset.path ?? button.textContent.trim());
        return {
          id: node.dataset.item,
          title: node.querySelector(":scope > .chat-run-command")?.textContent ?? "",
          text,
          at: node.querySelector(":scope > time")?.dateTime ?? null,
          attachments,
          state: node.dataset.state ?? null,
        };
      }
      return [...document.querySelectorAll("${work} > .chat-run:not([hidden])")].map(row => {
        const items = [...row.querySelectorAll(":scope > [data-item]")].flatMap(node =>
          node.matches(".chat-run-group") ? [...node.querySelectorAll(":scope > .chat-run-children > [data-item]")] : [node]);
        const stageFallback = items.filter(node => node.matches(".chat-stage-result-saved"));
        return {
          author: row.querySelector(":scope > .chat-author")?.textContent,
          records: items.filter(node => !stageFallback.includes(node)).map(record),
          fallback: stageFallback.flatMap(node => [...node.querySelectorAll("p, dt, dd")]
            .filter(part => !part.querySelector("p, dt, dd")).map(part => part.textContent)),
        };
      });
    })()`);
    await evaluate("checkedDetails.forEach(detail => { detail.open = false; }); delete window.checkedDetails; void 0");
    assert.deepEqual(rows.map(row => row.author), expected.map(row => row.author), `${sample}: exact author and chat order`);
    for (const [index, row] of rows.entries()) {
      const expectedRow = expected[index];
      assert.deepEqual(row.records.map(item => item.id), expectedRow.records.map(item => item.id),
        `${sample}: all record identities in ${row.author}`);
      for (const [position, item] of row.records.entries()) {
        assert.deepEqual(item, expectedRow.records[position], `${sample}: full content of ${item.id}`);
      }
      assert.deepEqual(row.fallback, expectedRow.fallback, `${sample}: archived result in ${row.author}`);
    }
    const summary = blocks => blocks.map(row => ({
      ...row,
      records: row.records.map(({ text, ...record }) => ({
        ...record, textLength: text.length, textSha256: createHash("sha256").update(text).digest("hex"),
      })),
    }));
    report.chats[sample] = { source: summary(expected), dom: summary(rows) };
  }
  async function verifyReviewDiffGroups(activeReview, oldReviews, sample) {
    const packets = await evaluate(`[...document.querySelectorAll("${work} .chat-review-packet")].map(node => ({
      visible: node.innerText,
      raw: node.querySelector("details:not([open]) pre").textContent,
    }))`);
    assert.deepEqual(packets.map(packet => packet.raw), [reviewer[0].text, reviewAnswer.text]);
    assert.match(packets[0].visible, /Проверить вывод.*Порядок.*Ошибки.*Только Windows/s);
    assert.match(packets[1].visible, /Итог РЕВЬЮЕР.*Проверьте порядок.*2\. Ошибка видна/s);
    const idFor = (item, attempt = activeReview) => recordForDom(item, attempt.id).id;
    const expected = [firstDiffGroup, secondDiffGroup, thirdDiffGroup].map(group => group.map(item => idFor(item)));
    const actual = await evaluate(`[...document.querySelectorAll("${work} > .chat-run[data-actor=reviewer] > .chat-run-group")].map(group => ({
      ids: [...group.querySelectorAll(":scope > .chat-run-children > [data-item]")].map(item => item.dataset.item),
      summary: group.querySelector(":scope > summary > .chat-run-label").textContent,
      state: group.dataset.state,
      status: group.querySelector(":scope > summary > .chat-run-state")?.textContent ?? "",
    }))`);
    assert.deepEqual(actual.map(group => group.ids), expected, `${sample}: diff groups respect message, turn and chat boundaries`);
    for (const [index, group] of actual.entries()) {
      assert.equal(group.summary, "2 действия · 2 вызова инструмента");
      assert.equal(group.state, index === 0 ? "failed" : "completed");
      assert.equal(group.status, index === 0 ? "Ошибок: 1" : "");
    }
    for (const attempt of oldReviews.slice(-2)) {
      const itemId = idFor(attempt.items[0], attempt);
      assert.equal(await evaluate(`[...document.querySelectorAll("${work} > .chat-run > [data-item]")]
        .some(node => node.dataset.item === ${JSON.stringify(itemId)} && node.matches(".chat-run-item"))`), true,
      `${sample}: same-turn calls across review chats stay independent`);
    }
    const firstSelector = work + " > .chat-run[data-actor=reviewer] > .chat-run-group";
    await evaluate(`document.querySelector("${firstSelector} > summary").click()`);
    assert.equal(await evaluate(`document.querySelector("${firstSelector}").open`), true);
    await evaluate(`document.querySelector("${firstSelector} > summary").click()`);
    assert.equal(await evaluate(`document.querySelector("${firstSelector}").open`), false);
    (report.diffGroups ??= {})[sample] = { sourceIds: expected, dom: actual };
  }
  const assignment = `${work} .chat-assignment[data-item="message:ИСПОЛНИТЕЛЬ-0"]`;
  const mixedGroup = `${work} .chat-run-group[data-item="group:ИСПОЛНИТЕЛЬ-2"]`;
  async function verifyExecutorToolGroup(sample) {
    const expected = executor.slice(2, 10).map(item => recordForDom(item).id);
    const actual = await evaluate(`(() => {
      const group = document.querySelector('${mixedGroup}');
      const prompt = document.querySelector('${assignment}');
      const message = group.nextElementSibling;
      return {
        ids: [...group.querySelectorAll(":scope > .chat-run-children > [data-item]")].map(node => node.dataset.item),
        following: [message, message.nextElementSibling, message.nextElementSibling.nextElementSibling].map(node => node.dataset.item),
        compact: !prompt.open && prompt.offsetHeight < 70 && !group.open && group.offsetHeight < 70,
        label: group.querySelector(".chat-run-label").textContent,
        error: group.querySelector(".chat-run-state").textContent,
      };
    })()`);
    assert.deepEqual(actual, {
      ids: expected.slice(0, 5),
      following: expected.slice(5),
      compact: true,
      label: "4 действия · 2 вызова инструмента · 1 команда · 1 поиск",
      error: "Ошибок: 1",
    }, `${sample}: adjacent executor calls group only within one turn`);
    (report.executorToolGroup ??= {})[sample] = actual;
  }
  async function toggleWithKeyboard(selector, keyCode, open) {
    await evaluate(`document.querySelector('${selector} > summary').focus({ preventScroll: true })`);
    contents.sendInputEvent({ type: "keyDown", keyCode });
    if (keyCode === "Enter") {
      contents.sendInputEvent({ type: "char", keyCode: "\r" });
    }
    contents.sendInputEvent({ type: "keyUp", keyCode });
    await wait(`document.querySelector('${selector}').open === ${open}`, selector);
  }
  async function verifyUndatedSpecialist() {
    const id = "T-0002";
    const child = uuid(25);
    const undatedSession = uuid(26);
    const first = {
      ...activeStage,
      expertStageRun: { ...activeStage.expertStageRun, agentId: child, sessionId: undatedSession },
    };
    const finish = { ...first, at: at(20), expertStageRun: { ...first.expertStageRun, state: "done" } };
    const second = { ...first, at: at(23) };
    const retryPrompt = "Повторное задание без даты";
    const parent = first.expertStageRun.threadId;
    const parentPrompt = runActivity(new Map(), "item/completed", {
      threadId: parent,
      item: {
        id: "parent-prompt",
        type: "userMessage",
        content: [{ type: "text", text: "Задание ведущему исполнителю" }],
      },
    }, at(2), true);
    const followup = runActivity(new Map(), "item/completed", {
      threadId: parent,
      item: {
        id: "retry-followup",
        type: "collabAgentToolCall",
        tool: "followupTask",
        status: "completed",
        receiverThreadIds: [child],
        prompt: retryPrompt,
      },
    }, at(22), true);
    assert.ok(parentPrompt && followup);
    const parentItems = [parentPrompt, followup].map(item => ({ ...item, stageSessionId: undatedSession }));
    const undatedCard = {
      ...card,
      id,
      status: "in_progress",
      expertStageStatus: { work: [{ ...stage, state: "running" }] },
      history: [first, finish, second],
    };
    const providerPage = [
      { id: "assignment-1", turnId: uuid(27), type: "userMessage", text: "Первое задание без даты" },
      { id: "before-error", turnId: uuid(27), type: "agentMessage", text: "Сообщение до отдельной ошибки" },
      { id: "after-error", turnId: uuid(27), type: "agentMessage", text: "Сообщение после отдельной ошибки" },
      { id: "clarification", turnId: uuid(28), type: "userMessage", text: "Уточнение первой попытки без даты" },
      { id: "clarification-answer", turnId: uuid(28), type: "agentMessage", text: "Ответ на уточнение первой попытки" },
      { id: "assignment-2", turnId: uuid(29), type: "userMessage", text: retryPrompt },
      { id: "retry-answer", turnId: uuid(29), type: "agentMessage", text: "Ответ повторной попытки без даты" },
    ];
    const entries = new Map();
    const asStageEntry = item => ({ ...item, id: child + ":" + item.id, stageChild: true, stageSessionId: undatedSession });
    const pageItems = providerPage.map(({ turnId, type, id: recordId, text }) => {
      const item = type === "userMessage"
        ? { id: recordId, type, content: [{ type: "text", text }] }
        : { id: recordId, type, text };
      const record = runActivity(entries, "item/completed", { item, threadId: child, turnId }, undefined, true);
      assert.ok(record);
      entries.set(record.id, record);
      return asStageEntry(record);
    });
    assert.ok(pageItems.every(item => !Object.hasOwn(item, "at")));
    const preceding = new Map(providerPage.slice(0, 2).map(({ id: recordId }) => [recordId, entries.get(recordId)]));
    const error = runActivity(
      preceding,
      "error",
      { threadId: child, error: { message: "Отдельная ошибка между сообщениями" } },
      undefined,
      true,
    );
    assert.ok(error);
    const firstAttempt = [...pageItems.slice(0, 2), asStageEntry(error), ...pageItems.slice(2, 5)];
    const secondAttempt = pageItems.slice(5);
    const expected = [
      block(names.specialist + " · #1", firstAttempt),
      block(names.specialist + " · #3", secondAttempt),
    ];
    const expectedRecords = [...firstAttempt, ...secondAttempt];
    const undatedJournal = stageRunJournal(project, id, "work", undatedSession);
    try {
      for (const record of expectedRecords) {
        undatedJournal.record(record);
      }
      undatedJournal.order(child, pageItems.map(item => item.id));
      const live = readStageRunHistory(project, id);
      assert.deepEqual(live.work, expectedRecords, "Live journal order matches provider items and local error arrival");
      await evaluate(`window.card = ${JSON.stringify(undatedCard)}; window.stageHistory = ${JSON.stringify(live)};
        window.reviewPages = { latest: { attempts: [], boundaries: [] } };
        frame.runActivity = {};
        chatDrafts.set(frame.project + "\\0" + card.id, { view: "work", text: "", files: [] });
        showTask(card.id);`);
      await publish("run", [...parentItems, ...live.work, secondAttempt[0]]);
      await wait(inWork("Ответ повторной попытки без даты"), "Live undated specialist retry");
      await verifyBlocks([block(names.executor, parentItems), ...expected], "undatedSpecialistLive");
    } finally {
      undatedJournal.close();
    }
    const saved = readStageRunHistory(project, id);
    assert.deepEqual(saved.work, expectedRecords, "Saved journal order matches source including the local error");
    const parentRun = {
      at: at(30), actor: "agent", action: "run-log", runThreadId: parent, run: parseRunEntries(parentItems),
    };
    const reopened = { ...undatedCard, history: [...undatedCard.history, parentRun] };
    await evaluate(`byId("close-sheet").click(); frame.runActivity = {};
      window.card = ${JSON.stringify(reopened)}; window.stageHistory = ${JSON.stringify(saved)}; showTask(card.id);`);
    await wait(inWork("Ответ повторной попытки без даты"), "Saved undated specialist retry");
    await verifyBlocks([block(names.executor + " · #4", parentItems), ...expected], "undatedSpecialistReopened");
    const liveBlocks = report.chats.undatedSpecialistLive.dom;
    const savedBlocks = report.chats.undatedSpecialistReopened.dom;
    assert.deepEqual(liveBlocks.slice(1), savedBlocks.slice(1));
    assert.deepEqual(liveBlocks[0].records, savedBlocks[0].records);
    pass("На полностью недатированной странице уточнение с ответом осталось в первой попытке. Вызов followupTask ведущего подтвердил начало второй. Состав и порядок записей, включая отдельную ошибку, совпали до и после переоткрытия.");

    const oldCard = { ...undatedCard, id: "T-0003" };
    await evaluate(`byId("close-sheet").click();
      window.card = ${JSON.stringify(oldCard)};
      chatDrafts.set(frame.project + "\\0" + card.id, { view: "work", text: "", files: [] });
      showTask(card.id);`);
    await wait(inWork("Ответ повторной попытки без даты"), "Undated specialist history without a parent followup");
    await verifyBlocks([
      block(names.auxiliary + " · " + child, expectedRecords, { incomplete: true }),
    ], "undatedSpecialistWithoutFollowup");
    pass("В старой истории без подтверждения границы все записи остались в одном блоке без номера попытки и с предупреждением о неполноте.");
  }
  try {
    const page = join(scratch, "fixture.html");
    const html = read("index.html").replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "").replace(/<link\b[^>]*>/g, "")
      .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "");
    writeFileSync(page, html);
    await window.loadFile(page);
    const font = read("vendor/codicons/codicon.css").replace("./codicon.ttf",
      "data:font/ttf;base64," + readFileSync(join(root, "src", "desktop", "vendor", "codicons", "codicon.ttf")).toString("base64"));
    await contents.insertCSS([read("themes.css"), font, read("styles.css")].join("\n"));
    await evaluate(`
      window.taskboard = {
        subscribe() {}, onChatUpdate() {}, onTheme() {}, bootstrap: () => new Promise(() => {}),
        chatModels: async () => ({ ok: true, data: [] }),
        taskLimits: async () => ({ ok: true, data: {} }),
        command: async (action, id) => action === "show" && id === card.id
          ? { ok: true, data: card } : { ok: true, data: [] },
        stageRunHistory: async () => ({ ok: true, data: stageHistory }),
        reviewerChat: async (_id, before) => ({ ok: true, data: reviewPages[before ?? "latest"] }),
        runImagePreview: async () => "data:image/png;base64,${pixel}",
        readMarkdown: async (id, href, source) => {
          window.openedArtifact = { id, href, source };
          return { ok: true, data: {
            name: "Протокол проверки.md", path: ${JSON.stringify(artifactPath)}, text: "Содержимое протокола.",
          } };
        },
      };
      ${readFileSync(require.resolve("markdown-it/browser"), "utf8")}
      ${["image-preview.js", "keyboard-focus.js", "source-files.cjs", "markdown.js", "chat.js", "review-diff.js"].map(read).join("\n")}
      ${localizationFixture()}
      ${read("renderer.js")}
      window.card = ${JSON.stringify(card)};
      frame = { project: ${JSON.stringify(project)}, board: { settings: { boardType: "agent", reviewMode: "reviewer" },
        tasks: [card], archived: [] } };
      chatDrafts.set(frame.project + "\\0" + card.id, { view: "work", text: "", files: [] });
      void 0;`);
    for (const entry of [...executor, ...specialist, ...auxiliary, specialist[2]]) journal.record(entry);
    await syncSources();
    await evaluate("showTask(card.id)");
    await publish("run", [...executor, ...specialist, ...auxiliary, specialist[2]]);
    await wait(inWork("Итог ПОМОЩНИК"), "Live helper");
    assert.equal(await evaluate('document.querySelectorAll("#task-side #task-chat-work").length'), 1);
    assert.equal(await evaluate('document.querySelectorAll("#sheet-body .expert-stage-log, #sheet-body .expert-stage-work").length'), 0);
    assert.equal(await evaluate('document.querySelectorAll("#sheet-body .expert-stage-row").length'), 1);
    assert.deepEqual(await evaluate('[...document.querySelectorAll("#task-side .board-chat-views button")].map(button => button.textContent)'),
      ["Диалог", "Ход работы"]);
    assert.equal(await evaluate(inWork("Отдельный вопрос владельца")), false);
    assert.equal(await evaluate('document.querySelector("#task-chat-dialogue").textContent.includes("Отдельный вопрос владельца")'), true);
    const legacyBlocks = [
      block(names.specialist + " · #" + rowNumber(legacyStage), [], {
        incomplete: true,
        fallback: [legacyResult, "Итог", legacyOutput],
      }),
      block(names.executor + " · #4", [legacyItem], { incomplete: true }),
    ];
    const initialBlocks = [
      block(names.executor, executor),
      block(names.specialist + " · #" + rowNumber(activeStage), specialist),
      block(names.auxiliary + " · " + uuid(3), auxiliary),
    ];
    await verifyBlocks([...legacyBlocks, ...initialBlocks], "live");
    await verifyExecutorToolGroup("live");
    const rawSelector = work + " .chat-stage-result .chat-stage-result-raw";
    assert.equal(await evaluate(inWork("Ожидается подтверждение результата")), true);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(rawSelector + " pre")}).textContent`), rawStageResult);
    assert.equal(await evaluate(`(() => {
      const log = document.querySelector("${work}");
      const plan = document.querySelector(".expert-team");
      return plan.getBoundingClientRect().right < log.getBoundingClientRect().left && log.scrollWidth <= log.clientWidth + 1;
    })()`), true);
    pass("Живые чаты исполнителя, этапа и помощника. Порядок записей сверён, повторная доставка не удвоила блок. План слева и диалог отдельно.");

    const persist = (run, runThreadId, minute) => ({
      at: at(minute), actor: "agent", action: "run-log", runThreadId, durationMs: 600_000, run: parseRunEntries(run),
    });
    const firstRun = persist([...executor, ...specialist, ...auxiliary, ...specialistRetry], uuid(1), 33);
    const retriedRun = persist(retry, uuid(1), 38);
    const finish = { ...activeStage, at: at(20), expertStageRun: { ...activeStage.expertStageRun, state: "done", outputs: stageOutputs } };
    for (const entry of [...specialistRetry, specialistRetry[2]]) journal.record(entry);
    card.revision += 1;
    card.history.push(finish, activeRetry);
    await syncSources();
    await evaluate(`window.card = ${JSON.stringify(card)}; showTask(card.id)`);
    await publish("run", [...executor, ...specialist, ...auxiliary, ...specialistRetry, specialistRetry[2]]);
    await wait(inWork("Итог ПОВТОР СПЕЦИАЛИСТА"), "Live repeat of the same specialist");
    const secondStageBlock = block(names.specialist + " · #" + rowNumber(activeRetry), specialistRetry);
    await verifyBlocks([...legacyBlocks, ...initialBlocks, secondStageBlock], "liveRetrySameSpecialist");
    pass("Повтор этапа с тем же ID специалиста и сеанса показан отдельным блоком. Оба задания и все записи остались в своих попытках.");
    journal.close();
    const stored = readStageRunHistory(project, taskId).work;
    assert.deepEqual(stored, [...executor, ...specialist, ...auxiliary, ...specialistRetry]);
    const recordKey = record => JSON.stringify([record.threadId, record.id]);
    const storedById = new Map(stored.map(record => [recordKey(record), record]));
    const fromStored = items => items.map(item => storedById.get(recordKey(item)));
    card.status = "review";
    card.revision += 1;
    card.expertStageStatus.work[0].state = "done";
    card.history.push(
      { ...activeRetry, at: at(32), expertStageRun: { ...activeRetry.expertStageRun, state: "done" } },
      firstRun,
      retriedRun,
      { at: at(39), actor: "agent", action: "submit" },
    );
    const oldReviewItems = [];
    for (let index = 0; index < 10; index++) {
      const earlierMessage = reviewer.find(item => item.type === "agentMessage" && item.phase === "commentary");
      const item = index < 8
        ? { ...earlierMessage, id: "old-review-" + index, text: "Старый отчёт " + index }
        : diffCall("isolated-diff-" + index, reviewTurn, 41 + index, false, uuid(15 + index));
      oldReviewItems.push(item);
      await withReviewerChat(project, taskId, () => {}, update => Promise.resolve(update([item])),
        undefined, card.history.length, undefined, Date.parse(at(41 + index)));
    }
    review = withReviewerChat(project, taskId, () => {}, async update => {
      update([...reviewer, reviewer[2]]);
      await new Promise(resolve => { finishReview = resolve; });
    }, undefined, card.history.length, undefined, Date.parse(at(52)));
    const livePages = await syncSources();
    const activeReview = livePages.latest.attempts.at(-1);
    assert.deepEqual(activeReview.items, reviewer);
    const reviewNumber = livePages.latest.boundaries.findIndex(attempt => attempt.id === activeReview.id) + 1;
    const oldReviews = livePages.latest.attempts.slice(0, -1);
    assert.deepEqual(oldReviews.flatMap(attempt => attempt.items), oldReviewItems.slice(1));
    const oldReviewBlocks = oldReviews.map((attempt, index) =>
      block(names.reviewer + " · #" + (index + 2), [oldReviewItems[index + 1]], { reviewId: attempt.id, incomplete: true }));
    const expectedSaved = [
      ...legacyBlocks,
      block(names.executor + " · #" + rowNumber(firstRun), fromStored(executor)),
      block(names.specialist + " · #" + rowNumber(activeStage), fromStored(specialist)),
      block(names.auxiliary + " · " + uuid(3), fromStored(auxiliary)),
      block(names.specialist + " · #" + rowNumber(activeRetry), fromStored(specialistRetry)),
      block(names.executor + " · #" + rowNumber(retriedRun), retriedRun.run),
      ...oldReviewBlocks,
      block(names.reviewer + " · #" + reviewNumber, reviewer, { reviewId: activeReview.id }),
    ];
    await evaluate(`window.card = ${JSON.stringify(card)}; frame.runActivity = {}; showTask(card.id)`);
    await wait(inWork("Итог РЕВЬЮЕР"), "Live reviewer");
    await verifyReviewDiffGroups(activeReview, oldReviews, "live");
    await verifyBlocks(expectedSaved, "withReviewer");
    await captureReviewGroup("live.png", 1440, "live", false);
    finishReview();
    await review;
    const savedPages = await syncSources();
    assert.deepEqual(savedPages.latest.attempts.at(-1).items, reviewer);
    await publish("reviewer-chat");
    await settle();
    await evaluate('byId("close-sheet").click(); void 0');
    await settle();
    await evaluate("showTask(card.id)");
    await wait(inWork("Итог РЕВЬЮЕР"), "Saved reviewer");
    await verifyReviewDiffGroups(activeReview, oldReviews, "reopened");
    await verifyExecutorToolGroup("reopened");
    assert.deepEqual(report.executorToolGroup.live, report.executorToolGroup.reopened);
    pass("Два вызова, команда с ошибкой и поиск сгруппированы до и после переоткрытия. Пустая запись не меняет счётчик. Реплика и другой ход разделяют действия.");
    const alignExecutor = () => evaluate(`document.querySelector('${assignment}').closest(".chat-run").scrollIntoView({ block: "start" })`);
    await alignExecutor();
    report.artifacts["collapsed.png"] = {
      ...await capture("collapsed.png", 1440),
      width: 1440, height: 900, sample: "reopened", open: false,
    };
    window.setContentSize(1024, 768);
    await settle();
    await toggleWithKeyboard(assignment, "Enter", true);
    assert.equal(await evaluate(`document.querySelector('${assignment} .chat-text').innerText`), executor[0].text);
    await toggleWithKeyboard(assignment, "Space", false);
    await toggleWithKeyboard(mixedGroup, "Space", true);
    const failedCommand = `${mixedGroup} [data-item="item:ИСПОЛНИТЕЛЬ-5"]`;
    await toggleWithKeyboard(failedCommand, "Enter", true);
    await alignExecutor();
    await settle();
    assert.equal(await evaluate(`document.querySelector('${failedCommand} .chat-run-output').innerText`), executor[5].text);
    assert.equal(await evaluate(`document.querySelector("${work}").scrollWidth <= document.querySelector("${work}").clientWidth + 1`), true);
    report.artifacts["expanded.png"] = {
      ...await capture("expanded.png", 1024, 768),
      width: 1024, height: 768, sample: "reopened", open: true,
    };
    pass("Enter и Space раскрыли задание, группу и результат команды. При 1024×768 нет горизонтальной прокрутки.");
    await verifyBlocks(expectedSaved, "saved");
    pass("Соседние вызовы просмотра diff объединены по ходу ревьюера, ошибка учтена. Сообщение, другой ход и отдельный чат разрывают группу. Раскрытие и сворачивание работают до и после переоткрытия.");
    assert.deepEqual(report.chats.saved, report.chats.withReviewer);
    for (const [index, liveChat] of report.chats.liveRetrySameSpecialist.dom.entries()) {
      const savedChat = report.chats.saved.dom[index];
      const identity = author => author.replace(/ · #\d+$/, "");
      assert.equal(identity(savedChat.author), identity(liveChat.author));
      assert.deepEqual(savedChat.records, liveChat.records);
    }
    const structured = work + " .chat-stage-result:not(.chat-stage-result-saved) .chat-stage-result-outputs";
    assert.equal(await evaluate(inWork("Ожидается подтверждение результата")), false);
    assert.equal(await evaluate(`document.querySelector("${structured}").textContent.includes("Итог СПЕЦИАЛИСТ")`), true);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(rawSelector + " pre")}).textContent`), rawStageResult);
    const rawDetails = `document.querySelector(${JSON.stringify(rawSelector)})`;
    await evaluate(`${rawDetails}.querySelector("summary").click()`);
    assert.equal(await evaluate(`${rawDetails}.open`), true);
    await evaluate(`${rawDetails}.querySelector("summary").click()`);
    await evaluate(`document.querySelector("${structured} a").click()`);
    await wait('document.querySelector("dialog.markdown-preview[open]")?.textContent.includes("Содержимое протокола.")',
      "Structured stage artifact preview");
    assert.deepEqual(await evaluate("({ id: openedArtifact.id, path: decodeURIComponent(openedArtifact.href) })"),
      { id: taskId, path: artifactPath });
    await evaluate('document.querySelector("dialog.markdown-preview[open]").close()');
    await wait('!document.querySelector("dialog.markdown-preview")', "Structured stage artifact preview closed");
    pass("Структурированный итог специалиста ждёт подтверждения, затем показывает значение и открывает файл с пробелом. Исходный JSON раскрывается отдельным действием.");
    assert.equal(await evaluate(inWork("Доступный фрагмент старой попытки")), true);
    assert.match(await evaluate(`document.querySelector("${work}").textContent`), /утрачен|неполна|превысил.*лимит|сохранившиеся/i);
    pass("Весь состав, авторство, идентификаторы и полное содержимое DOM сверены с журналами до и после переоткрытия. Старый этап показал уведомление о пробеле, сохранённый итог и выход.");

    window.setContentSize(900, 900);
    await settle();
    await evaluate(`(() => {
      const log = document.querySelector("${work}");
      const row = [...log.querySelectorAll(".chat-run")].find(node => node.textContent.includes("Задание СПЕЦИАЛИСТ"));
      const detail = row.querySelector(".chat-run-item");
      detail.closest(".chat-run-group")?.setAttribute("open", "");
      detail.querySelector("summary").scrollIntoView({ block: "center" });
      detail.querySelector("summary").focus({ preventScroll: true });
    })()`);
    contents.sendInputEvent({ type: "keyDown", keyCode: "Space" });
    contents.sendInputEvent({ type: "keyUp", keyCode: "Space" });
    await wait(`Boolean(document.activeElement.closest("details[open]"))`, "Keyboard details");
    assert.equal(window.isVisible(), false);
    assert.equal(window.isFocused(), false);
    const geometry = await evaluate(`(() => {
      const log = document.querySelector("${work}");
      const prompt = log.querySelector('[data-item="message:СПЕЦИАЛИСТ-0"] .chat-text');
      prompt.closest("details")?.setAttribute("open", "");
      const command = log.querySelector('[data-item="item:СПЕЦИАЛИСТ-3"]');
      command.open = true;
      command.renderOpenRunOutput?.();
      const output = command.querySelector(".chat-run-output");
      const dimensions = [log, prompt, output].map(node => ({ visible: node.clientWidth, full: node.scrollWidth }));
      command.open = false;
      return { window: innerWidth, dimensions };
    })()`);
    assert.equal(geometry.window, 900);
    for (const { visible, full } of geometry.dimensions) {
      assert.ok(visible > 0 && full <= visible + 1, `Horizontal overflow: ${JSON.stringify(geometry)}`);
    }
    for (const selector of [".chat-attachment[data-path]", '[data-actor="user"] .chat-attachment']) {
      await evaluate(`document.querySelector(${JSON.stringify(work + " " + selector)}).click()`);
      await wait('document.querySelector("dialog.image-preview[open] img")?.naturalWidth === 1', "Attachment preview");
      await evaluate('document.querySelector("dialog.image-preview[open]").close()');
      await wait('!document.querySelector("dialog.image-preview")', "Attachment closed");
    }
    pass("900 px. Горизонтальной прокрутки карточки нет. Техническое действие раскрывается клавишей Space, вложения из задания и действия открываются из ленты.");
    await captureReviewGroup("saved.png", 900, "reopened", true);

    const anchor = `[...document.querySelectorAll("${work} .chat-run")].find(row => row.textContent.includes("Старый отчёт 4"))`;
    const measure = `${anchor}?.getBoundingClientRect().top - document.querySelector("${work}").getBoundingClientRect().top`;
    await evaluate(`${anchor}.scrollIntoView({ block: "start" })`);
    await settle();
    const before = await evaluate(measure);
    await evaluate(`[...document.querySelectorAll("${work} .task-work-controls button")].find(button => !button.hidden).click()`);
    await wait(inWork("Старый отчёт 0"), "Earlier reviews");
    for (const selector of [mixedGroup, failedCommand]) {
      assert.equal(await evaluate(`document.querySelector('${selector}').open`), true);
    }
    const after = await evaluate(measure);
    assert.ok(Math.abs(before - after) < 4, `Pagination shifted anchor: ${before} to ${after}`);
    const olderReview = savedPages[savedPages.latest.before].attempts[0];
    assert.deepEqual(olderReview.items, [oldReviewItems[0]]);
    const allSavedBlocks = [...expectedSaved];
    allSavedBlocks.splice(allSavedBlocks.length - oldReviewBlocks.length - 1, 0,
      block(names.reviewer + " · #1", olderReview.items, { reviewId: olderReview.id, incomplete: true }));
    await verifyBlocks(allSavedBlocks, "savedAfterPagination");
    pass(`Подгрузка более раннего ревью сохранила раскрытие группы, команды и якорь чтения. Смещение ${Math.abs(before - after)} px.`);

    const rendererPid = contents.getOSProcessId();
    const samples = [];
    contents.debugger.attach("1.3");
    try {
      for (let cycle = 1; cycle <= 9; cycle++) {
        await evaluate(`(() => {
          const panel = document.querySelector("#task-side .task-chat");
          (window.closedChats ??= []).push(new WeakRef(panel));
          if (${cycle} === 9) window.retainedChatControl = panel;
          document.querySelector('[aria-controls=task-chat-dialogue]').click();
          document.querySelector('[aria-controls=task-chat-work]').click();
          byId("close-sheet").click();
        })()`);
        await wait('!document.querySelector("#task-side .task-chat")', `Close ${cycle}`);
        await delay(1500);
        await contents.debugger.sendCommand("HeapProfiler.collectGarbage");
        const held = await evaluate("closedChats.flatMap((ref, index) => ref.deref() ? [index + 1] : [])");
        assert.deepEqual(held, cycle === 9 ? [9] : [], `Cycle ${cycle} retained panels`);
        assert.deepEqual(BrowserWindow.getAllWindows(), [window]);
        assert.equal(contents.getOSProcessId(), rendererPid);
        samples.push({
          cycle, retained: held,
          rendererHeapBytes: (await contents.debugger.sendCommand("Runtime.getHeapUsage")).usedSize,
          processes: app.getAppMetrics().map(({ pid, type, memory }) => ({ pid, type, privateKiB: memory.privateBytes })),
        });
        if (cycle < 9) {
          await evaluate("showTask(card.id)");
          await wait(inWork("Итог РЕВЬЮЕР"), `Reopen ${cycle}`);
        }
      }
      await evaluate("delete window.retainedChatControl; void 0");
      await contents.debugger.sendCommand("HeapProfiler.collectGarbage");
      assert.deepEqual(await evaluate("closedChats.flatMap((ref, index) => ref.deref() ? [index + 1] : [])"), []);
    } finally {
      contents.debugger.detach();
    }
    report.memory = { rendererPid, samples };
    pass("Освобождение ресурсов. Восемь циклов с GC, одно окно и тот же renderer PID. Удержание положительного контроля обнаружено в девятом цикле и исчезло после удаления ссылки.");
    await verifyUndatedSpecialist();
    report.environment = { os: process.platform, arch: process.arch, electron: process.versions.electron, node: process.versions.node };
    report.command = "node scripts/check-task-agent-chats.mjs --artifacts .tasks/qa/feed";
    report.environment.launcherNode = execFileSync(process.env.TASKBOARD_CHECK_NODE, ["-p", "process.version"], { encoding: "utf8" }).trim();
    report.revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    report.representation = "SHA-256 файлов рабочего дерева; CRLF нормализован в LF для текстовых файлов";
    report.sources = Object.fromEntries([
      ...setupFiles.map(name => "src/desktop/" + name),
      "src/cli/model.ts", "src/cli/tasks.ts", "src/desktop/codex-chat.ts", "src/desktop/codex-run.ts",
      "src/desktop/expert-tools.ts", "src/desktop/main.ts", "src/desktop/reviewer-chat.ts",
      "src/desktop/run-activity.ts", "src/desktop/run-images.ts", "src/desktop/stage-run-history.ts",
      "scripts/electron-check.mjs", "scripts/check-task-agent-chats.mjs",
    ].map(path => {
      const bytes = readFileSync(join(root, path));
      const hash = createHash("sha256").update(path.endsWith(".ttf") ? bytes : bytes.toString("utf8").replaceAll("\r\n", "\n"));
      return [path, hash.digest("hex")];
    }));
    report.scope = "Windows Electron с sandbox. Управляемые записи провайдера, настоящий renderer, реальные хранилища SQLite и этапа. "
      + "Локальное изображение восстановленного запуска через штатный IPC проверяется отдельным сценарием. "
      + "Linux, macOS и внешний провайдер не запускались.";
    writeFileSync(join(artifacts, "report.json"), JSON.stringify(report, null, 2) + "\n");
    if (keepArtifacts) console.log("Saved live.png, saved.png, collapsed.png, expanded.png, report.json");
    window.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  } finally {
    finishReview?.();
    journal.close();
  }
});
