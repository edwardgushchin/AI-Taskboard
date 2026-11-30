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

const { scratch, artifacts, keepArtifacts } = electronCheck(import.meta.url, "task-agent-chats", 90_000);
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
    { type: "mcpToolCall", server: "fixture", tool: "sample", result: { text: `Результат инструмента ${name}` } },
    { type: "commandExecution", command: `check ${name}`, aggregatedOutput: `Ошибка команды ${name}\n${longLine}`, exitCode: 2 },
    { type: "agentMessage", text: `Итог ${name}`, phase: "final_answer" },
  ];
  if (name === "СПЕЦИАЛИСТ") {
    source.splice(4, 0, { type: "imageView", path: "evidence.png" });
    source.at(-1).text = rawStageResult;
  }
  if (name === "ИСПОЛНИТЕЛЬ") {
    source[0].content.push({ type: "image", url: "data:image/png;base64," + pixel });
  }
  const parsed = new Map();
  return source.map((entry, index) => {
    const item = runActivity(parsed, "item/completed", { item: { ...entry, id: `${name}-${index}` }, threadId },
      at(started + index * 3), true);
    assert.ok(item, `Provider item ${name}/${index} was lost`);
    parsed.set(item.id, item);
    return { ...item, ...extras };
  });
}

const executor = transcript("ИСПОЛНИТЕЛЬ", uuid(1), 2, { stageSessionId: session });
const specialist = transcript("СПЕЦИАЛИСТ", uuid(2), 3, { stageSessionId: session, stageChild: true });
const auxiliary = transcript("ПОМОЩНИК", uuid(3), 4, { stageSessionId: session, stageChild: true });
const retry = transcript("ПОВТОР", uuid(1), 29, { stageSessionId: retrySession });
const reviewer = transcript("РЕВЬЮЕР", uuid(4), 40);
const stage = {
  key: "verify", expertId: "desktop-qa", title: "Оценка результата", inputs: [], criteria: [],
  outputs: Object.keys(stageOutputs), artifactOutputs: { "Протокол": "text" }, dependsOn: [],
};
const activeStage = {
  at: at(6), actor: "agent", action: "expert-stage",
  expertStageRun: { phase: "work", key: stage.key, state: "running", threadId: uuid(1), agentId: uuid(2), sessionId: session },
  expertStageStart: { expertName: "Специалист QA", stageTitle: stage.title,
    outputSchema: { names: Object.keys(stageOutputs), artifacts: ["Протокол"] } },
};
const card = {
  id: taskId, title: "Единый ход работы", description: "Проверка полного чата в карточке.",
  status: "in_progress", revision: 1, createdAt: at(0), updatedAt: at(40),
  tags: [], attachments: [], questions: [], criteria: [], subtasks: [], codexThreadId: uuid(1),
  expertTeam: { work: { lead: "cross-desktop-developer", stages: [stage] } },
  expertStageStatus: { work: [{ ...stage, state: "running" }] },
  history: [
    { at: at(0), actor: "agent", action: "start" },
    { at: at(1), actor: "agent", action: "run-log", runThreadId: uuid(5), durationMs: 3000,
      run: [{ id: "legacy", type: "agentMessage", title: "", text: "Доступный фрагмент старой попытки", status: "completed", at: at(1) }] },
    activeStage,
    { at: at(21), actor: "user", action: "chat", text: "Отдельный вопрос владельца" },
  ],
};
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
    show: true,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false },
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
  }
  async function publish(type, items) {
    await evaluate(`updateChat({ project: frame.project, id: card.id,
      type: ${JSON.stringify(type)}, items: ${JSON.stringify(items ?? [])}, runThreadId: ${JSON.stringify(uuid(1))} }); void 0`);
  }
  async function capture(name, width) {
    await settle();
    const image = await contents.capturePage();
    assert.deepEqual(image.getSize(), { width, height: 900 });
    const bytes = image.toPNG();
    assert.ok(bytes.length > 20_000 && bytes.length <= 4 * 1024 * 1024);
    writeFileSync(join(artifacts, name), bytes);
  }
  const tokens = name => [
    `Задание ${name}`, `Первый ответ ${name}`, `Результат инструмента ${name}`, `Ошибка команды ${name}`,
    ...(name === "СПЕЦИАЛИСТ" ? ["evidence.png"] : []), `Итог ${name}`,
  ];
  async function verifyBlocks(names, sample) {
    await evaluate(`window.checkedDetails = [...document.querySelectorAll("${work} .chat-run details")].filter(detail => !detail.open);
      checkedDetails.forEach(detail => { detail.open = true; }); void 0;`);
    await settle();
    const rows = await evaluate(`[...document.querySelectorAll("${work} > .chat-run:not([hidden])")].map(row => ({
      text: row.textContent, author: row.querySelector(".chat-author")?.textContent
    }))`);
    await evaluate("checkedDetails.forEach(detail => { detail.open = false; }); delete window.checkedDetails; void 0");
    let previousRow = -1;
    for (const name of names) {
      const markers = tokens(name);
      const matches = rows.flatMap(({ text }, index) => text.includes(markers[0]) ? [index] : []);
      assert.equal(matches.length, 1, `${sample}: prompt ${name} must appear once`);
      const [index] = matches;
      assert.ok(index > previousRow, `${sample}: chats must follow start time`);
      previousRow = index;
      const row = rows[index];
      assert.ok(row.author?.trim(), `${sample}: missing author for ${name}`);
      let prior = -1;
      for (const marker of markers) {
        const position = row.text.indexOf(marker);
        assert.ok(position > prior, `${sample}: ${name}, missing or out of order: ${marker}`);
        if (marker !== "evidence.png" && marker !== "Итог СПЕЦИАЛИСТ") {
          assert.equal(row.text.indexOf(marker, position + marker.length), -1, `${sample}: duplicate record ${marker}`);
        }
        assert.ok(rows.every((item, rowIndex) => rowIndex === index || !item.text.includes(marker)),
          `${sample}: mixed or duplicated item ${marker}`);
        prior = position;
      }
      (report.chats[sample] ??= []).push({ name, author: row.author, orderedSourceItems: markers });
    }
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
    await verifyBlocks(["ИСПОЛНИТЕЛЬ", "СПЕЦИАЛИСТ", "ПОМОЩНИК"], "live");
    const rawSelector = work + " .chat-stage-result .chat-stage-result-raw";
    assert.equal(await evaluate(inWork("Ожидается подтверждение результата")), true);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(rawSelector + " pre")}).textContent`), rawStageResult);
    assert.equal(await evaluate(`(() => {
      const log = document.querySelector("${work}");
      const plan = document.querySelector(".expert-team");
      return plan.getBoundingClientRect().right < log.getBoundingClientRect().left && log.scrollWidth <= log.clientWidth + 1;
    })()`), true);
    pass("Живые чаты исполнителя, этапа и помощника. Порядок записей сверён, повторная доставка не удвоила блок. План слева и диалог отдельно.");
    await evaluate(`(() => {
      const log = document.querySelector("${work}");
      const row = [...log.querySelectorAll(".chat-run")].find(node => node.textContent.includes("Задание ИСПОЛНИТЕЛЬ"));
      log.scrollTop += row.getBoundingClientRect().top - log.getBoundingClientRect().top;
      sheet.scrollTop = 0;
    })()`);
    await capture("live.png", 1440);

    journal.close();
    const persist = (run, runThreadId, minute) => ({
      at: at(minute), actor: "agent", action: "run-log", runThreadId, durationMs: 600_000, run: parseRunEntries(run),
    });
    card.status = "review";
    card.revision += 1;
    card.expertStageStatus.work[0].state = "done";
    card.history.push(
      { ...activeStage, at: at(20), expertStageRun: { ...activeStage.expertStageRun, state: "done", outputs: stageOutputs } },
      persist([...executor, ...specialist, ...auxiliary], uuid(1), 26),
      persist(retry, uuid(1), 43),
      { at: at(39), actor: "agent", action: "submit" },
    );
    for (let index = 0; index < 10; index++) {
      const item = { ...reviewer[1], id: "old-review-" + index, text: "Старый отчёт " + index };
      await withReviewerChat(project, taskId, () => {}, update => Promise.resolve(update([item])),
        undefined, card.history.length, undefined, Date.parse(at(41 + index)));
    }
    review = withReviewerChat(project, taskId, () => {}, async update => {
      update([...reviewer, reviewer[2]]);
      await new Promise(resolve => { finishReview = resolve; });
    }, undefined, card.history.length, undefined, Date.parse(at(52)));
    await syncSources();
    await evaluate(`window.card = ${JSON.stringify(card)}; frame.runActivity = {}; showTask(card.id)`);
    await wait(inWork("Итог РЕВЬЮЕР"), "Live reviewer");
    await verifyBlocks(["ИСПОЛНИТЕЛЬ", "СПЕЦИАЛИСТ", "ПОМОЩНИК", "ПОВТОР", "РЕВЬЮЕР"], "withReviewer");
    finishReview();
    await review;
    await syncSources();
    await publish("reviewer-chat");
    await settle();
    await evaluate('byId("close-sheet").click(); void 0');
    await settle();
    await evaluate("showTask(card.id)");
    await wait(inWork("Итог РЕВЬЮЕР"), "Saved reviewer");
    await verifyBlocks(["ИСПОЛНИТЕЛЬ", "СПЕЦИАЛИСТ", "ПОМОЩНИК", "ПОВТОР", "РЕВЬЮЕР"], "saved");
    assert.deepEqual(report.chats.saved, report.chats.withReviewer);
    for (const [index, liveChat] of report.chats.live.entries()) {
      const savedChat = report.chats.saved[index];
      assert.equal(savedChat.author.split(" · ")[0], liveChat.author.split(" · ")[0]);
      assert.deepEqual(savedChat.orderedSourceItems, liveChat.orderedSourceItems);
    }
    const structured = work + " .chat-stage-result-outputs";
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
    pass("Сохранённые чаты, повтор на той же ветке и журнал ревью. Состав, авторы и исходный порядок совпали после повторного открытия. У старой попытки есть предупреждение.");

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
    window.focus();
    contents.sendInputEvent({ type: "keyDown", keyCode: "Space" });
    contents.sendInputEvent({ type: "keyUp", keyCode: "Space" });
    await wait(`Boolean(document.activeElement.closest("details[open]"))`, "Keyboard details");
    const geometry = await evaluate(`(() => {
      const log = document.querySelector("${work}");
      return [innerWidth, log.clientWidth, log.scrollWidth];
    })()`);
    assert.equal(geometry[0], 900);
    assert.ok(geometry[2] <= geometry[1] + 1, `Horizontal overflow: ${geometry}`);
    for (const selector of [".chat-attachment[data-path]", '[data-actor="user"] .chat-attachment']) {
      await evaluate(`document.querySelector(${JSON.stringify(work + " " + selector)}).click()`);
      await wait('document.querySelector("dialog.image-preview[open] img")?.naturalWidth === 1', "Attachment preview");
      await evaluate('document.querySelector("dialog.image-preview[open]").close()');
      await wait('!document.querySelector("dialog.image-preview")', "Attachment closed");
    }
    await evaluate(`(() => {
      const log = document.querySelector("${work}");
      const row = [...log.querySelectorAll(".chat-run")].find(node => node.textContent.includes("Задание СПЕЦИАЛИСТ"));
      log.scrollTop += row.getBoundingClientRect().top - log.getBoundingClientRect().top;
      sheet.scrollTop = 0;
    })()`);
    pass("900 px. Горизонтальной прокрутки карточки нет. Техническое действие раскрывается клавишей Space, вложения из задания и действия открываются из ленты.");
    await capture("saved.png", 900);

    const anchor = `[...document.querySelectorAll("${work} .chat-run")].find(row => row.textContent.includes("Старый отчёт 4"))`;
    const measure = `${anchor}?.getBoundingClientRect().top - document.querySelector("${work}").getBoundingClientRect().top`;
    await evaluate(`${anchor}.scrollIntoView({ block: "start" })`);
    await settle();
    const before = await evaluate(measure);
    await evaluate(`[...document.querySelectorAll("${work} .task-work-controls button")].find(button => !button.hidden).click()`);
    await wait(inWork("Старый отчёт 0"), "Earlier reviews");
    const after = await evaluate(measure);
    assert.ok(Math.abs(before - after) < 4, `Pagination shifted anchor: ${before} to ${after}`);
    pass(`Подгрузка более раннего ревью сохранила якорь чтения. Смещение ${Math.abs(before - after)} px.`);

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
    report.environment = { os: process.platform, arch: process.arch, electron: process.versions.electron, node: process.versions.node };
    report.command = "node scripts/check-task-agent-chats.mjs --artifacts .tasks/qa/T-0415";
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
    report.scope = "Windows Electron с sandbox. Источник провайдера и IPC подменены управляемой фикстурой; хранилища SQLite и этапа реальные. Linux, macOS и внешний провайдер не запускались.";
    writeFileSync(join(artifacts, "report.json"), JSON.stringify(report, null, 2) + "\n");
    if (keepArtifacts) console.log("Saved live.png, saved.png, report.json");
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
