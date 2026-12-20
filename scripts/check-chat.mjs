// Real Chromium checks for the chat renderer, without opening a board or contacting Codex.
// Optional: --references <task attachment directory> --artifacts <screenshot directory>
// For a dialogue round trip, use --dialogue-history <empty temp directory>, then repeat with --reopen-dialogue.
// Pass --large-dialogue-image to both invocations to include a 4 MiB attachment.
// Use --artifact-links to check submission and dialogue screenshots across an Electron restart.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { electronCheck, focusNativeClipboardWindow, localizationFixture, nativeClipboardCheck } from "./electron-check.mjs";

const script = fileURLToPath(import.meta.url);
const root = resolve(dirname(script), "..");
const noticesCheck = process.argv.includes("--manager-notices");
const phases = noticesCheck ? [[], ["--reopen-dialogue"]] : process.argv.includes("--artifact-links") ? [["--live-artifacts"], ["--reopen-artifacts"]] : [[]];
const nativeClipboard = nativeClipboardCheck();
const reviewerOutputProfile = process.argv.includes("--reviewer-output-profile");
const offscreen = !nativeClipboard && ["--manager-board-position", "--dialogue-parity", "--hex-colors-only", "--reviewer-output-profile"]
  .some(flag => process.argv.includes(flag));
if (nativeClipboard && !process.argv.includes("--hex-colors-only")) {
  throw new Error("Native clipboard mode requires --hex-colors-only.");
}
const { scratch, artifacts, keepArtifacts } = await electronCheck(import.meta.url, "chat", 150_000, phases, { nativeClipboard });
const { app, BrowserWindow, clipboard, nativeTheme, ipcMain } = await import("electron");
const option = name => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const profile = join(scratch, "profile");
mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.disableHardwareAcceleration();
const read = name => readFileSync(join(root, "src", "desktop", name), "utf8");
const references = option("--references");
const images = references ? readdirSync(references).filter(name => !name.startsWith(".")).map(name =>
  "data:image/png;base64," + readFileSync(join(references, name)).toString("base64")) :
  ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="];
const require = createRequire(import.meta.url);
const sourcePreload = join(scratch, "source-preload.cjs");
writeFileSync(sourcePreload, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('readSourceFixture', (id, link, source) => ipcRenderer.invoke('check:source', id, link, source));`);
writeFileSync(sourcePreload, "\ncontextBridge.exposeInMainWorld('readArtifactFixture', path => ipcRenderer.invoke('board:artifactPreview', path));", { flag: "a" });
if (reviewerOutputProfile) {
  writeFileSync(sourcePreload, "\ncontextBridge.exposeInMainWorld('readReviewerFixture', mode => ipcRenderer.invoke('board:reviewerChat', mode));", { flag: "a" });
}
ipcMain.handle("check:source", (_event, _id, link, source) => {
  // Run the production reader with Node's TypeScript support; Electron's loader differs.
  const result = spawnSync(process.env.TASKBOARD_CHECK_NODE, ["--input-type=module", "-e",
    `import { readMarkdownFile } from ${JSON.stringify(new URL("../src/desktop/markdown-files.ts", import.meta.url).href)};
try { console.log(JSON.stringify({ok:true,data:await readMarkdownFile(process.argv[1],process.argv[2],process.argv[3])})); }
catch { console.log(JSON.stringify({ok:false,error:{code:'MARKDOWN_UNAVAILABLE',message:'Не удалось открыть файл. Проверьте путь и права доступа.'}})); }`,
    root, link, ...(source ? [source] : [])], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
});
let window;
app.whenReady().then(async () => {
  const windowEvents = [];
  const observeWindow = win => {
    win.on("show", () => windowEvents.push("show"));
    win.on("focus", () => windowEvents.push("focus"));
    assert.equal(win.isVisible(), false);
    assert.equal(win.isFocused(), false);
  };
  if (!nativeClipboard) app.on("browser-window-created", (_event, win) => observeWindow(win));
  window = new BrowserWindow({
    width: 850, height: 960, show: false,
    webPreferences: {
      preload: sourcePreload,
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
      offscreen,
    },
  });
  const smoke = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  try {
    const page = join(scratch, "source-scripts.html");
    const paths = [require.resolve("markdown-it/browser"), ...["source-files.cjs", "markdown.js"].map(name => join(root, "src/desktop", name))];
    writeFileSync(page, paths.map(path => `<script src="${pathToFileURL(path).href}"></script>`).join("\n"));
    await smoke.loadFile(page);
    assert.equal(await smoke.webContents.executeJavaScript(`chatMarkdown.render('[styles.css](src/desktop/styles.css:582)')`),
      '<p><a href="src/desktop/styles.css:582">styles.css</a></p>\n');
  } finally { smoke.destroy(); }
  window.webContents.on("console-message", details => {
    if (details.level === "error") console.error(details.message + " (renderer line " + details.lineNumber + ")");
  });
  const html = read("index.html").replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "")
    .replace(/<link\b[^>]*>/g, "").replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "");
  // The production page uses a local file origin, including for crypto.randomUUID().
  const rendererPage = join(scratch, "chat-renderer.html");
  writeFileSync(rendererPage, html);
  await window.loadFile(rendererPage);
  const codicon = readFileSync(join(root, "src/desktop/vendor/codicons/codicon.ttf")).toString("base64");
  const iconStyles = read("vendor/codicons/codicon.css").replace("./codicon.ttf", "data:font/ttf;base64," + codicon);
  await window.webContents.insertCSS(read("themes.css") + "\n" + iconStyles + "\n" + read("styles.css"));
  await window.webContents.executeJavaScript(`
    window.testImages = ${JSON.stringify(images)};
    window.taskboard = {
      subscribe() {}, onChatUpdate() {}, onTheme() {}, bootstrap: () => new Promise(() => {}),
      chatModels: async () => ({ ok: true, data: [{ id: 'test', name: 'Codex', efforts: ['high'], effort: 'high' }] }),
      attachmentPreview: async (_task, file) => window.testImages[Number(file)],
      saveAttachment: async () => ({ ok: true })
    };
    ${readFileSync(require.resolve("markdown-it/browser"), "utf8")}
    ${read("image-preview.js")}
    ${read("keyboard-focus.js")}
    ${read("source-files.cjs")}
    ${read("markdown.js")}
    ${read("chat.js")}
    ${read("review-diff.js")}
    ${localizationFixture()}
    ${read("renderer.js")}
    void 0;
  `);
  const evaluate = async (code, userGesture = false) => {
    try { return await window.webContents.executeJavaScript(code + "\n//# sourceURL=check-chat-evaluate.js", userGesture); }
    catch (error) { throw new Error("Renderer check failed: " + code.trim().slice(0, 180), { cause: error }); }
  };
  const check = async (code, message) => assert.equal(await evaluate(code), true, message);
  const waitFor = (condition, label) => evaluate(`new Promise((resolve, reject) => {
    const deadline = performance.now() + 5000;
    const poll = () => {
      if (${condition}) resolve();
      else if (performance.now() >= deadline) reject(Error(${JSON.stringify(label)}));
      else requestAnimationFrame(poll);
    };
    poll();
  })`);
  const capture = async name => {
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    let image;
    try {
      image = await window.webContents.capturePage();
    } catch (cause) {
      throw new Error("Cannot capture " + name, { cause });
    }
    assert.ok(!image.isEmpty(), "Screenshot must contain pixels: " + name);
    writeFileSync(join(artifacts, name), image.toPNG());
  };
  const checkHiddenWindows = () => {
    assert.deepEqual(windowEvents, [], "hidden Electron checks never show or focus a native window");
    assert.equal(window.isVisible(), false);
    assert.equal(window.isFocused(), false);
    console.log("Electron " + process.versions.electron + ": no native window show or focus events");
  };
  if (reviewerOutputProfile) {
    const base = "eba5ef54ce5e4d03a4ed0500a653383105792408";
    const path = "src/desktop/reviewer-chat.ts";
    const git = (...args) => {
      const result = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const original = join(scratch, "baseline.ts");
    const storage = pathToFileURL(join(root, "src/cli/storage.ts")).href;
    writeFileSync(original, git("show", base + ":" + path).replace("../cli/storage.ts", storage));
    const variants = {
      baseline: await import(pathToFileURL(original).href),
      updated: await import(pathToFileURL(join(root, path)).href),
    };
    const id = "T-0042";
    const marker = "fixture-command";
    const at = "2026-12-02T17:53:41.000Z";
    const line = "2026-12-02 17:53:41 INFO runner processing build output; step=validate result=ok\n";
    const output = line.repeat(Math.ceil(58_000_000 / line.length)) + "\nExit code: 3";
    const report = {};
    ipcMain.handle("board:reviewerChat", (_event, mode) => ({
      ok: true,
      data: variants[mode].readReviewerChatPage(join(scratch, mode), id),
    }));
    for (const [mode, journal] of Object.entries(variants)) {
      const project = join(scratch, mode);
      mkdirSync(join(project, ".tasks"), { recursive: true });
      await journal.withReviewerChat(project, id, () => {}, async publish => {
        publish([{ id: "cmd", type: "commandExecution", title: marker, text: output, status: "failed", at }]);
      }, undefined, 1, undefined, Date.parse(at));
      report[mode] = {
        diskBytes: statSync(join(project, ".tasks", "reviewer-chat", id + ".sqlite")).size,
        samples: [],
      };
    }
    for (let sample = 0; sample < 9; sample++) {
      const order = sample % 2 ? ["updated", "baseline"] : ["baseline", "updated"];
      for (const mode of order) {
        const before = process.memoryUsage();
        const openMs = await evaluate(`(async () => {
          if (sheet.open) sheet.close();
          const id = ${JSON.stringify(id)};
          const at = ${JSON.stringify(at)};
          const task = {
            id, title: 'Reviewer output fixture', status: 'review', description: '',
            createdAt: at, updatedAt: at, revision: 1, tags: [], criteria: [], subtasks: [],
            questions: [], attachments: [],
            history: [{ action: 'submit', actor: 'agent', at, to: 'review' }],
          };
          frame = {
            project: ${JSON.stringify(mode + "-" + sample)},
            board: { tasks: [task], archived: [], settings: {} },
            replyingTasks: [], runningTasks: [],
          };
          api.command = async () => ({ ok: true, data: task });
          api.reviewerChat = async () => window.readReviewerFixture(${JSON.stringify(mode)});
          const start = performance.now();
          await showTask(id);
          byId('task-side').querySelector('[aria-controls="task-chat-work"]').click();
          const work = byId('task-chat-work');
          while (work.hidden || !work.textContent.includes(${JSON.stringify(marker)})) {
            if (performance.now() - start > 10000) {
              throw Error('Reviewer command did not reach the work feed.');
            }
            await new Promise(requestAnimationFrame);
          }
          if (!work.getBoundingClientRect().height) {
            throw Error('Work feed has no layout.');
          }
          return performance.now() - start;
        })()`);
        const after = process.memoryUsage();
        report[mode].samples.push({ openMs, mainHeapDelta: after.heapUsed - before.heapUsed, mainRssDelta: after.rss - before.rss });
      }
    }
    checkHiddenWindows();
    const paths = [path, "src/desktop/reviewer-chat-legacy.ts", "src/desktop/chat.js", "src/desktop/renderer.js", "scripts/check-chat.mjs"];
    writeFileSync(join(artifacts, "reviewer-output-profile.json"), JSON.stringify({
      base, electron: process.versions.electron, node: process.version, sqlite: process.versions.sqlite,
      os: process.platform, arch: process.arch, fixtureBytes: Buffer.byteLength(output),
      fixtureSha256: createHash("sha256").update(output).digest("hex"),
      hidden: true, gitBlobs: Object.fromEntries(paths.map(file => [file, git("hash-object", "--path=" + file, file)])),
      ...report,
    }, null, 2));
    return;
  }
  if (process.argv.includes("--manager-board-position")) {
    const settle = () => evaluate("new Promise(resolve => setTimeout(resolve, 120))");
    await evaluate(`
      const boardNames = ['Atlas', 'Orion'];
      const makeTurns = (prefix, count) => Array.from({ length: count }, (_, index) => ({
        messages: [{
          clientId: prefix + index,
          text: prefix + index + ' · Заметка о ходе работы над проектом',
          files: [],
          at: '2026-11-24T10:00:00Z',
        }],
        items: [],
      }));
      const recent = Object.fromEntries(boardNames.map(name => [name, makeTurns(name + ' · свежая реплика ', 30)]));
      const pageSize = 30;
      const latestPage = {};
      api.boardQueue = async () => ({ ok: true, data: [] });
      api.boardHistory = async (project, cursor, view) => {
        if (view === 'goal-availability') return { ok: true, data: true };
        if (view === 'live') return { ok: true, data: { work: [], chat: [] } };
        if (view === 'work') {
          const items = Array.from({ length: 30 }, (_, index) => ({
            id: 'goal-' + project + '-' + index,
            type: 'agentMessage',
            phase: 'final_answer',
            status: 'completed',
            text: 'Ход цели · ' + project + ' · событие ' + index,
            at: '2026-11-24T10:00:00Z',
          }));
          return { ok: true, data: { turns: [{ messages: [], items }], goalLogAvailable: true } };
        }
        const history = [
          ...makeTurns(project + ' · страница архива 2 · реплика ', pageSize),
          ...makeTurns(project + ' · страница архива 1 · реплика ', pageSize),
          ...recent[project],
        ];
        const endIndex = cursor ? history.findIndex(turn => turn.messages[0].clientId === cursor) : history.length;
        const startIndex = Math.max(0, endIndex - pageSize);
        const turns = history.slice(startIndex, endIndex);
        const nextCursor = startIndex > 0 ? turns[0].messages[0].clientId : null;
        if (!cursor) latestPage[project] = turns.map(turn => turn.messages[0].clientId);
        return { ok: true, data: { turns: structuredClone(turns), nextCursor } };
      };
      const tabs = boardNames.map(path => ({ path, name: path }));
      const board = { tasks: [], archived: [], settings: {} };
      const select = project => update({ project, board, tabs, managerUnread: [] });
      api.selectTab = select;
      const composer = () => byId('board-composer').firstChild;
      const feed = () => composer().querySelector('.board-chat-log:not(.board-work)');
      const goalFeed = () => composer().querySelector('.board-work');
      const input = () => composer().querySelector('.draft-input textarea');
      const jump = top => {
        feed().scrollTop = top;
        feed().dispatchEvent(new Event('scroll'));
      };
      const opening = async pinned => {
        const panel = composer();
        if (panel.hasAttribute('data-pinned') !== pinned) panel.querySelector('.board-chat-pin').click();
        await Promise.resolve();
        input().click();
      };
      const row = id => feed().querySelector('[data-chat-anchor="user:' + id + '"]');
      const offset = item => item.getBoundingClientRect().top - feed().getBoundingClientRect().top;
      const place = id => jump(feed().scrollTop + offset(row(id)) + 13);
      const end = () => feed().scrollHeight - feed().scrollTop - feed().clientHeight <= 1;
      const go = async project => {
        const tab = [...document.querySelectorAll('.project-tab-button')]
          .find(button => button.parentElement.dataset.project === project);
        tab.click();
        await Promise.resolve();
      };
      const unload = () => update({ project: 'Orion', board, tabs: tabs.slice(1), managerUnread: [] });
      const recorded = {};
      void 0;
    `);
    const results = [];
    for (const width of [1280, 800]) {
      window.setContentSize(width, 800);
      for (const pinned of [true, false]) {
        await evaluate(`(async () => {
          select('Atlas');
          await opening(${pinned});
          input().value = 'Черновик Atlas';
        })()`);
        await settle();
        const anchor = "Atlas · страница архива 1 · реплика 12";
        await evaluate(`
          if (!row(${JSON.stringify(anchor)})) feed().querySelector('.board-chat-older').click();
        `);
        await settle();
        await check(`Boolean(row(${JSON.stringify(anchor)}))`, `Atlas older page loaded at ${width}px, pinned=${pinned}`);
        const before = await evaluate(`place(${JSON.stringify(anchor)}); offset(row(${JSON.stringify(anchor)}))`);
        if (width === 1280 && pinned) await capture("board-position-before.png");

        await evaluate(`(async () => {
          await go('Orion');
          await opening(${pinned});
          input().value = 'Черновик Orion';
        })()`);
        await settle();
        await check("Boolean(row('Orion · свежая реплика 29'))", "Orion loads its own dialogue");
        const shiftedAnchor = "Orion · свежая реплика 4";
        const shiftedKey = JSON.stringify(shiftedAnchor);
        const previousOffset = await evaluate(`place(${shiftedKey}); offset(row(${shiftedKey}))`);
        await check("!row('Orion · страница архива 1 · реплика 29')", "Orion has not loaded older history");
        await evaluate(`(async () => {
          await go('Atlas');
          recent.Orion.push(...makeTurns('Orion · новые сообщения ', 12));
          await go('Orion');
        })()`);
        await settle();
        await check(`latestPage.Orion.length === pageSize && !latestPage.Orion.includes(${shiftedKey})`,
          "The newest page moved past the saved row and its visible neighbours");
        const restoredOffset = await evaluate(`row(${shiftedKey}) ? offset(row(${shiftedKey})) : null`);
        assert.ok(restoredOffset !== null && Math.abs(restoredOffset - previousOffset) <= 1,
          `Orion restores the row displaced by the page boundary: ${previousOffset} -> ${restoredOffset}`);
        await evaluate("feed().querySelector('.board-chat-older').click()");
        await settle();
        await check(`Boolean(row('Orion · страница архива 1 · реплика 29')) &&
          feed().querySelectorAll('[data-chat-anchor="user:Orion · свежая реплика 4"]').length === 1 &&
          Math.abs(offset(row(${shiftedKey})) - ${previousOffset}) <= 1`,
          "Loading older history from the retained page preserves the visible row without duplicating it");
        await evaluate("jump(feed().scrollHeight)");
        await settle();
        await check("end()", "leave Orion at the end");
        await check("Boolean(row('Orion · новые сообщения 11'))", "Orion refreshes the deferred page at the end");
        await evaluate("go('Atlas')");
        await settle();
        const after = await evaluate(`offset(row(${JSON.stringify(anchor)}))`);
        assert.ok(Math.abs(after - before) <= 1, `Atlas anchor at ${width}px, pinned=${pinned}: ${before} -> ${after}`);
        await check(`input().value === 'Черновик Atlas' && composer().hasAttribute('data-pinned') === ${pinned}`,
          "Atlas restores its draft and pin");
        if (width === 1280 && pinned) await capture("board-position-after.png");

        await evaluate(`
          composer().invalidateHistory();
          feed().querySelector('.board-chat-older').click();
        `);
        await settle();
        await check(`Boolean(row('Atlas · страница архива 2 · реплика 0')) &&
          Math.abs(offset(row(${JSON.stringify(anchor)})) - ${before}) <= 1`,
          "background invalidation and prepending an older page preserve the restored anchor");
        await evaluate("composer().querySelector('.board-work-toggle').click()");
        await settle();
        const goalTop = await evaluate(`
          goalFeed().scrollTop = 450;
          goalFeed().dispatchEvent(new Event('scroll'));
          goalFeed().scrollTop;
        `);
        assert.ok(goalTop > 0, "goal history has its own scroll position");
        await evaluate("go('Orion').then(() => go('Atlas'))");
        await settle();
        await check(`!goalFeed().hidden && Math.abs(goalFeed().scrollTop - ${goalTop}) <= 1`,
          "goal history restores independently after a project switch");
        await evaluate("composer().querySelector('.board-dialogue-toggle').click()");
        await settle();
        await check(`Math.abs(offset(row(${JSON.stringify(anchor)})) - ${before}) <= 1`,
          "dialogue preserves its position after reading goal history");
        await evaluate("feed().focus({ preventScroll: true })");
        window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Home" });
        window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Home" });
        await evaluate("new Promise(resolve => setTimeout(resolve, 400))");
        await evaluate(`
          recorded.top = feed().scrollTop;
          recent.Orion.push(...makeTurns('Orion · новая реплика ', 1));
          go('Orion');
        `);
        await settle();
        const latest = await evaluate(`({
          distance: feed().scrollHeight - feed().scrollTop - feed().clientHeight,
          delivered: Boolean(row('Orion · новая реплика 0')),
          draft: input().value,
        })`);
        assert.ok(latest.distance <= 1 && latest.delivered && latest.draft === "Черновик Orion",
          `Orion follows the new reply and retains its draft: ${JSON.stringify(latest)}`);
        await evaluate("go('Atlas')");
        await settle();
        const tops = await evaluate("[recorded.top, feed().scrollTop]");
        assert.deepEqual(tops, [0, 0], "Atlas restores the manually selected top");
        await evaluate("recorded.closed = composer(); go('Orion').then(unload)");
        await check("!recorded.closed.isConnected && !boardViews.has('Atlas')", "closing Atlas removes the cached composer");
        await evaluate(`
          recorded.closed = undefined;
          recent.Orion.length = pageSize;
          update({ project: 'Atlas', board, tabs: tabs.slice(0, 1), managerUnread: [] });
        `);
        results.push({
          width, height: 800, pinned, anchor, before, after,
          shiftedPage: { anchor: shiftedAnchor, before: previousOffset, after: restoredOffset },
        });
      }
    }
    const sources = ["src/desktop/renderer.js", "src/desktop/styles.css", "src/desktop/index.html", "scripts/check-chat.mjs"];
    const sha256 = Object.fromEntries(sources.map(path => [path, createHash("sha256").update(readFileSync(join(root, path))).digest("hex")]));
    writeFileSync(join(artifacts, "board-position-report.json"), JSON.stringify({
      versions: process.versions,
      platform: process.platform,
      results,
      sha256,
      representation: "worktree file bytes",
      command: "node scripts/check-chat.mjs --manager-board-position --artifacts .tasks/qa/T-0346",
      checks: [
        "Restored the same anchor in an older page across repeated project switches.",
        "Restored a row displaced from the latest page before any older page was loaded.",
        "Loaded older messages from the retained cursor without duplicating the visible row.",
        "Preserved the anchor through invalidation and prepending.",
        "Restored independent positions for Dialogue and Goal activity.",
        "Restored manual scroll to the top and the end with a new reply on a different board.",
        "Preserved both drafts and the pin state. Removed the cached composer on project close.",
      ],
    }, null, 2));
    console.log("Manager board position Chromium checks passed: " + results.length + " configurations");
    return;
  }

  if (process.argv.includes("--dialogue-parity")) {
    window.webContents.debugger.attach();
    await window.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    await window.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    }).catch(() => {});
    window.webContents.focus();
    window.setContentSize(1600, 900);
    await evaluate(`
      const sampleAt = '2026-11-19T17:20:00.000Z';
      const prompt = 'Сравни оформление на одинаковой переписке.';
      const answer = 'Проверил фон и **сообщения**. Цвет образца — #5879C2.';
      const dialogueCard = {
        id: 'T-0101', title: 'Сравнить оформление чатов', status: 'draft',
        createdAt: sampleAt, updatedAt: sampleAt, priority: 'normal', tags: [],
        description: 'Сверить оформление переписки в светлой и тёмной темах.',
        criteria: ['Сообщения и кнопки одинаково оформлены в обоих чатах.'],
        history: [
          { action: 'chat', actor: 'user', at: sampleAt, text: prompt },
          { action: 'chat', actor: 'agent', at: sampleAt, text: answer },
        ],
        questions: [], attachments: [], subtasks: [],
        execution: { model: 'test', effort: 'high' },
      };
      api.isWindows = ${process.platform === "win32"};
      frame = {
        project: 'dialogue-fixture', board: { tasks: [dialogueCard], archived: [], settings: {} },
        replyingTasks: [], runningTasks: [],
      };
      api.boardQueue = async () => ({ ok: true, data: [] });
      api.boardHistory = async () => ({
        ok: true, data: { nextCursor: null, turns: [{
          messages: [{ text: prompt, files: [], at: sampleAt }],
          items: [{
            id: 'example-answer', type: 'agentMessage', phase: 'final_answer',
            status: 'completed', text: answer, at: sampleAt,
          }],
        }] },
      });
      api.command = async (name, id) => ({
        ok: name === 'show' && id === dialogueCard.id, data: structuredClone(dialogueCard),
      });
      mountAppMenu();
      render();
      const manager = byId('board-composer').firstChild;
      manager.querySelector('.board-chat-pin').click();
      const managerInput = manager.querySelector('.draft-input textarea');
      managerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      const taskSide = byId('task-side');
      const styles = (node, keys) => {
        const style = getComputedStyle(node);
        return keys.map(key => style[key]);
      };
      const messages = log => [...log.querySelectorAll('.chat-entry[data-actor], .board-manager-message')]
        .filter(row => row.querySelector('time'))
        .map(row => {
          const text = row.querySelector('.chat-text');
          const time = row.querySelector('time');
          return {
            role: row.dataset.actor ?? 'agent',
            text: text.textContent.trimEnd(),
            time: [time.textContent, time.dateTime, time.title],
            bubble: styles(row, ['backgroundColor', 'borderRadius', 'padding', 'alignSelf', 'color']),
            textStyle: styles(text, ['fontSize', 'lineHeight', 'fontFamily']),
            timeStyle: styles(time, ['color', 'fontSize', 'textAlign', 'marginTop']),
          };
        });
      const control = (container, name) => container.querySelector('.chat-' + name);
      const controlStyles = node => ({
        box: styles(node, ['width', 'height', 'borderRadius', 'backgroundColor', 'borderColor', 'color']),
        glyph: node.querySelector('.codicon').className,
        font: styles(node.querySelector('.codicon'), ['fontFamily', 'fontSize']),
        label: node.getAttribute('aria-label'),
        disabled: node.disabled,
      });
      const enterText = (target, text) => {
        target.value = text;
        target.dispatchEvent(new Event('input', { bubbles: true }));
      };
      void 0;
    `);
    for (let attempt = 0; attempt < 50 && !await evaluate("manager.querySelectorAll('.board-chat time').length === 2"); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    const report = [];
    for (const theme of ["light", "dark"]) {
      nativeTheme.themeSource = theme;
      await evaluate(`
        if (sheet.open) sheet.close();
        applyTheme(${JSON.stringify(theme)});
        enterText(managerInput, 'Черновик для сравнения кнопок');
        void 0;
      `);
      await evaluate("document.fonts.ready.then(() => true)");
      await capture("manager-" + theme + ".png");
      const managerStyle = await evaluate(`
        ({
          background: getComputedStyle(manager.querySelector('.board-chat')).backgroundColor,
          messages: messages(manager.querySelector('.board-chat-log:not(.board-work)')),
          buttons: ['add', 'mic', 'send'].map(name => controlStyles(control(manager, name))),
        })
      `);
      await evaluate(`showTask(dialogueCard.id).then(() => {
        enterText(byId('task-chat-input'), 'Черновик для сравнения кнопок');
        return true;
      })`);
      await capture("card-" + theme + ".png");
      const cardStyle = await evaluate(`
        ({
          background: getComputedStyle(taskSide.querySelector('.task-chat')).backgroundColor,
          messages: messages(taskSide.querySelector('.task-dialogue')),
          buttons: ['add', 'mic', 'send'].map(name => controlStyles(control(taskSide, name))),
        })
      `);
      assert.equal(managerStyle.messages.length, 2);
      assert.deepEqual(cardStyle.messages, managerStyle.messages, theme + " messages");
      assert.equal(cardStyle.background, managerStyle.background, theme + " background");
      const visual = ({ box, glyph, font, disabled }) => ({ box, glyph, font, disabled });
      assert.deepEqual(cardStyle.buttons.map(visual), managerStyle.buttons.map(visual), theme + " action styles");
      assert.ok([...cardStyle.buttons, ...managerStyle.buttons].every(button => button.label), theme + " accessible names");
      await check(`byId('task-chat-input').rows === 2 && getComputedStyle(byId('task-chat-input')).resize === 'vertical' &&
        managerInput.rows === 1 && managerInput.closest('.board-draft-field') &&
        taskSide.querySelector('.chat-day')?.textContent.length > 0`, theme + " separate editors and card date separator");
      report.push((theme === "light" ? "Светлая тема" : "Тёмная тема") +
        ", 1600 × 900: совпали фон диалога, оформление двух сохранённых сообщений и времени, размеры, глифы и цвета трёх кнопок. Поля ввода сохранили свою компоновку.");
    }
    window.setContentSize(1000, 700);
    const selector = name => "#task-side .chat-" + name;
    const press = async (target, key) => {
      await check(`(() => {
        const button = document.querySelector(${JSON.stringify(target)});
        button.focus();
        const { left, right, top, bottom } = button.getBoundingClientRect();
        return document.activeElement === button && left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
      })()`, target + " is reachable in 1000 × 700");
      const input = {
        key: key === "Space" ? " " : "Enter",
        code: key,
        windowsVirtualKeyCode: key === "Space" ? 32 : 13,
      };
      await window.webContents.debugger.sendCommand("Input.dispatchKeyEvent", {
        ...input,
        type: "keyDown",
        text: key === "Space" ? " " : "\r",
      });
      await window.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { ...input, type: "keyUp" });
      await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    };
    await evaluate(`
      enterText(byId('task-chat-input'), '');
      window.pickerClicks = 0;
      window.sent = [];
      window.stopCalls = 0;
      const fileInput = taskSide.querySelector('input[type=file]');
      fileInput.addEventListener('click', event => {
        event.preventDefault();
        window.pickerClicks++;
        const files = new DataTransfer();
        files.items.add(new File(['fixture'], 'sample.txt', { type: 'text/plain' }));
        fileInput.files = files.files;
        fileInput.dispatchEvent(new Event('change'));
      });
      api.filePayload = async file => ({ name: file.name, contents: await file.text() });
      api.chatSend = async (_id, request) => {
        window.sent.push(request);
        frame.replyingTasks = [dialogueCard.id];
        dialogueCard.history.push({
          action: 'chat', actor: 'user', text: request.text, at: sampleAt,
        });
        return { saved: true, result: { ok: true } };
      };
      api.chatStop = async () => {
        window.stopCalls++;
        frame.replyingTasks = [];
        return { ok: true };
      };
      void 0;
    `);
    await check(`control(taskSide, 'send').disabled`, "empty card draft keeps send disabled");
    await press(selector("mic"), "Space");
    const dictation = await evaluate(`(() => {
      const hint = taskSide.querySelector('.chat-composer > p.chat-status[role=status]');
      return { active: document.activeElement.id, visible: !hint.hidden, text: hint.textContent };
    })()`);
    assert.deepEqual(dictation, {
      active: "task-chat-input",
      visible: true,
      text: await evaluate(`api.isWindows
        ? t('ui.press_win_h_to_start_windows_voice_typing_39244c53')
        : t('ui.start_system_dictation_while_this_field_is_focus_f77f00e3')`),
    }, "microphone focuses the input and shows the platform dictation hint");
    await press(selector("add"), "Enter");
    await check(`window.pickerClicks === 1 && taskSide.querySelector('.draft-attachments').textContent.includes('sample.txt') &&
      !control(taskSide, 'send').disabled`, "attachment alone enables sending");
    await evaluate("enterText(byId('task-chat-input'), 'Проверка отправки'); void 0");
    await press(selector("send"), "Enter");
    await check(`window.sent.length === 1 && window.sent[0].text === 'Проверка отправки' &&
      window.sent[0].files[0].name === 'sample.txt' && window.sent[0].files[0].contents === 'fixture' &&
      byId('task-chat-input').value === '' && !control(taskSide, 'send').disabled &&
      !!control(taskSide, 'send').querySelector('.codicon-stop-circle')`, "Enter sends text and attachment, then enables stop");
    await evaluate("api.boardHistory = async () => ({ ok: true, data: { dialogue: [] } }); void 0");
    await evaluate("manager.updateManagerRun({ id: 'active-fixture', phase: 'running' }); enterText(managerInput, ''); void 0");
    for (const theme of ["light", "dark"]) {
      const stopStyles = await evaluate(`
        applyTheme(${JSON.stringify(theme)});
        [taskSide, manager].map(container => {
          const { box, glyph, font, disabled } = controlStyles(control(container, 'send'));
          return { box, glyph, font, disabled };
        })
      `);
      assert.deepEqual(stopStyles[0], stopStyles[1], theme + " running stop style");
    }
    await evaluate("enterText(byId('task-chat-input'), 'Уточнение во время ответа'); void 0");
    await check(`!control(taskSide, 'send').disabled &&
      control(taskSide, 'send').dataset.action === 'send'`, "draft during a running reply switches to send");
    await evaluate("enterText(byId('task-chat-input'), ''); void 0");
    await check(`!control(taskSide, 'send').disabled &&
      control(taskSide, 'send').dataset.action === 'stop'`, "clearing the draft restores stop");
    await press(selector("send"), "Space");
    await check(`window.stopCalls === 1 && control(taskSide, 'send').disabled &&
      !!control(taskSide, 'send').querySelector('.codicon-arrow-up')`, "Space interrupts and restores disabled send");
    await press('#task-side [aria-controls="task-chat-work"]', "Enter");
    await check(`!byId('task-chat-work').hidden && byId('task-chat-dialogue').hidden &&
      taskSide.querySelector('.chat-composer').hidden`, "Work tab shows its own view");
    await check(`taskSide.querySelectorAll('.board-chat-views button').length === 2`, "Card has two chat tabs");
    await press('#task-side [aria-controls="task-chat-dialogue"]', "Enter");
    await check(`!byId('task-chat-dialogue').hidden && byId('task-chat-dialogue').textContent.includes(prompt) &&
      byId('task-chat-dialogue').textContent.includes('Проверка отправки') &&
      getComputedStyle(byId('task-chat-input')).resize === 'vertical'`, "Dialogue restores saved messages and its input");
    report.push("1000 × 700. Оформление активной кнопки остановки совпало в обеих темах. В тёмной теме Enter и пробел активировали кнопки. Проверены выбор вложения, отправка текста с файлом, переключение отправки и остановки при изменении черновика, фокус поля и подсказка диктовки, возврат к сохранённым сообщениям из вкладки «Ход работы».");
    window.setContentSize(1600, 900);
    for (const theme of ["light", "dark"]) {
      nativeTheme.themeSource = theme;
      await evaluate(`
        sheet.close();
        applyTheme('${theme}');
        dialogueCard.id = '${theme === "light" ? "T-0102" : "T-0103"}';
        dialogueCard.status = 'in_progress';
        dialogueCard.history.length = 2;
        dialogueCard.attachments = [{ file: 'notes', name: 'notes.txt', bytes: 8 }];
        dialogueCard.openOwnerQuestionSequences = [];
        showTask(dialogueCard.id, true);
      `);
      await evaluate(`
        dialogueCard.history.push(
          { action: 'comment', actor: 'manager', at: sampleAt, text: 'Откройте **отчёт** [здесь](docs/README.md).' },
          { action: 'request-changes', actor: 'reviewer', at: sampleAt, text: 'Уточните вывод.' },
          { action: 'chat', actor: 'agent', at: sampleAt, text: 'Добавить пример?', ownerQuestion: true,
            chat: { files: ['notes'] } }
        );
        dialogueCard.openOwnerQuestionSequences = [5];
        showTask(dialogueCard.id, true);
      `);
      for (const phase of ["new", "reopened"]) {
        if (phase === "reopened") {
          await evaluate(`
            sheet.close();
            showTask(dialogueCard.id, true);
          `);
        }
        await check(`(() => {
          const log = taskSide.querySelector('.task-dialogue');
          const rows = [...log.querySelectorAll('.chat-entry[data-actor]')];
          const [user, agent, managerRow, reviewer, question] = rows;
          const bubble = row => styles(row, ['alignSelf', 'backgroundColor', 'borderRadius', 'padding']).join('|');
          return rows.map(row => row.dataset.actor).join() === 'user,agent,manager,reviewer,agent' &&
            getComputedStyle(user).alignSelf === 'flex-end' && getComputedStyle(agent).alignSelf === 'flex-start' &&
            log.querySelector('.chat-day')?.innerText && managerRow.querySelector('strong')?.textContent === 'отчёт' &&
            managerRow.querySelector('a')?.getAttribute('href') === 'docs/README.md' &&
            reviewer.innerText.includes('Уточните вывод.') && question.querySelector('.chat-attachment')?.innerText.includes('notes.txt') &&
            rows.slice(1).every(row => {
              const author = row.querySelector('.chat-author');
              return bubble(row) === bubble(agent) && getComputedStyle(row).borderWidth === '0px' &&
                getComputedStyle(row.querySelector('.chat-text')).borderTopWidth === '0px' &&
                author.textContent && getComputedStyle(author).clipPath === 'inset(50%)' &&
                row.querySelector('time')?.dateTime === sampleAt;
            });
        })()`, theme + " " + phase + " card messages retain content and share incoming bubble styles");
      }
      await capture("questions-" + theme + ".png");
      await evaluate(`(() => {
        window.sent = [];
        const targetQuestion = taskSide.querySelector('.owner-question-select');
        targetQuestion.value = '5';
        targetQuestion.dispatchEvent(new Event('change'));
        enterText(byId('task-chat-input'), 'Да, добавьте.');
        control(taskSide, 'send').click();
      })()`);
      await check("window.sent.length === 1 && window.sent[0].ownerQuestionSequence === 5 && window.sent[0].text === 'Да, добавьте.'",
        theme + " sends the reply to the selected question");
      await evaluate("frame.replyingTasks = []");
    }
    report.push("В обеих темах проверены новые и повторно открытые сообщения трёх ролей, подписи авторов, дата, время, ссылка, вложение и ответ на выбранный вопрос.");
    report.push("Использованы обычные компоненты рендерера Electron, тестовые данные и заглушки выбора файла и провайдера. Системное распознавание речи, macOS и Linux не проверялись.");
    const git = args => spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).stdout.trim();
    const sources = ["src/desktop/styles.css", "src/desktop/themes.css", "src/desktop/chat.js",
      "src/desktop/renderer.js", "src/desktop/index.html", "scripts/check-chat.mjs"];
    writeFileSync(join(artifacts, "dialogue-parity.txt"), [
      "Команда:\nnode scripts/check-chat.mjs --dialogue-parity --artifacts .tasks/qa/dialogue",
      JSON.stringify({ platform: process.platform, electron: process.versions.electron, chromium: process.versions.chrome,
        node: spawnSync(process.env.TASKBOARD_CHECK_NODE, ["--version"], { encoding: "utf8", windowsHide: true }).stdout.trim() }),
      "Git HEAD: " + git(["rev-parse", "HEAD"]),
      "Дерево Git: " + git(["rev-parse", "HEAD^{tree}"]),
      "SHA-256 файлов в представлении рабочей копии (включая окончания строк):",
      ...sources.map(path => createHash("sha256").update(readFileSync(join(root, path))).digest("hex") + "  " + path),
      "Идентификаторы Git blob с применёнными фильтрами Git:",
      ...sources.map(path => git(["hash-object", "--path=" + path, path]) + "  " + path),
      ...report,
    ].join("\n") + "\n");
    console.log("Dialogue parity Chromium checks passed");
    return;
  }
  if (process.argv.includes("--hex-colors-only")) {
    window.webContents.focus();
    if (nativeClipboard) {
      await focusNativeClipboardWindow(window);
    } else {
      window.webContents.debugger.attach();
      await window.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    }
    const colors = ["#FFFFFF", "#0E0E11", "#131316", "#D0D273", "#9161D2", "#5dB08d"];
    const tick = "\x60";
    const sample = "Подойдёт " + colors[0] + "? Palette " + colors.slice(1).map(color => tick + color + tick).join(", ") +
      ".\n\n[#abcdef](https://example.com/#123456) https://example.com/#abcdef. Commit abc1234, " +
      "#123 #12345 #1234567 #12345678 #12345G #123456z.\n\n" + tick.repeat(3) + "text\n#123456\n" + tick.repeat(3);
    const prompt = "Подойдёт #A0b1C2? Или " + tick + "#123ABC" + tick + "?\n" +
      "https://example.com/?preview=#FFFFFF\n" + tick.repeat(3) + "css\n#FFFFFF\n" + tick.repeat(3) +
      "\n\n> ~~~css\n> #223344\n> ~~~\n\nЦвет после блока #aBcDeF.";
    await evaluate("const hexSample = " + JSON.stringify(sample) + "; const hexPrompt = " + JSON.stringify(prompt));
    await evaluate(`
      frame = { project: 'hex-fixture', russian: false };
      document.querySelector('#welcome').hidden = true;
      sheetKind = 'task';
      byId('sheet-title').textContent = 'HEX colors';
      const at = '2026-11-18T12:00:00Z';
      const reply = { id: 'palette', type: 'agentMessage', phase: 'final_answer', status: 'completed', text: hexSample, at };
      let managerSaved = false;
      let manager;
      api.boardQueue = async (_project, action) => ({ ok: true, data: action === 'list' ? [] : 'hex-queued' });
      api.boardRequest = async () => {
        manager.enableStop();
        await new Promise(resolve => setTimeout(resolve, 100));
        return { ok: true, data: { answer: hexSample, items: [reply] } };
      };
      api.boardHistory = async (_project, _cursor, view) => ({
        ok: true, data: view === 'live' ? { work: [], chat: [] } :
          { turns: managerSaved ? [{ messages: [{ text: hexPrompt, files: [], at }], items: [structuredClone(reply)] }] : [], nextCursor: null },
      });
      const openManager = () => {
        manager?.dispose();
        manager = draftComposer();
        body.replaceChildren(manager);
        manager.querySelector('.draft-input textarea').click();
        if (!manager.hasAttribute('data-pinned')) manager.querySelector('.board-chat-pin').click();
      };
      openManager();
      sheet.showModal();
      manager.querySelector('.draft-input textarea').value = hexPrompt;
      manager.dispatchEvent(new Event('submit', { cancelable: true }));
      void 0;
    `);
    const expectColors = async (selector, label) => {
      const query = JSON.stringify(selector + " .chat-hex-color");
      for (let attempt = 0; attempt < 50 && !await evaluate("!!document.querySelector(" + query + ")"); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const values = await evaluate("Array.from(document.querySelectorAll(" + query + "), node => node.textContent)");
      assert.deepEqual(values, colors, values.length ? label : label + ": " + await evaluate("body.textContent"));
    };
    const manager = ".board-chat-log:not(.board-work)";
    const plainMessage = ".board-chat-log [data-actor=user] .chat-text";
    const checkPlainMessage = async () => {
      const message = await evaluate("document.querySelector(" + JSON.stringify(plainMessage) + ").innerHTML");
      assert.deepEqual(await evaluate("Array.from(document.querySelectorAll(" + JSON.stringify(plainMessage + " .chat-hex-color") +
        "), node => node.textContent)"), ["#A0b1C2", "#123ABC", "#aBcDeF"], message);
      await check("document.querySelector(" + JSON.stringify(plainMessage) + ").textContent === hexPrompt", "manager prompt keeps its literal text");
      await check("!document.querySelector(" + JSON.stringify(plainMessage + " :is(a, pre, code)") + ")", "manager prompt retains plain formatting");
    };
    await expectColors(manager + " .chat-agent-text", "new manager reply");
    await checkPlainMessage();
    await evaluate("managerSaved = true; openManager(); void 0");
    await expectColors(manager + " .chat-agent-text", "reopened manager history");
    await checkPlainMessage();
    await evaluate(`
      manager.dispose();
      const hexCard = { id: 'T-0184', createdAt: at, status: 'review', questions: [], attachments: [], history: [] };
      hexCard.history.push({ action: 'run-log', actor: 'agent', at,
        run: [{ ...structuredClone(reply), phase: 'final_answer' }] });
      const openCard = () => {
        taskInSheet = structuredClone(hexCard);
        body.replaceChildren(taskChat(taskInSheet));
      };
      const showWork = () => body.querySelector('[aria-controls="task-chat-work"]').click();
      openCard();
      hexCard.history.push({ action: 'chat', actor: 'agent', at, text: hexSample, chat: { model: 'test', effort: 'high' } });
      openCard();
      void 0;
    `);
    await expectColors(".task-dialogue", "new card reply");
    await evaluate("sheet.close(); openCard(); sheet.showModal(); void 0");
    await expectColors(".task-dialogue", "reopened card dialogue");
    await evaluate("showWork(); void 0");
    await expectColors(".task-work", "card Work view");
    await evaluate("sheet.close(); openCard(); sheet.showModal(); showWork(); void 0");
    await expectColors(".task-work", "reopened card Work view");

    const report = [
      "Reproduce: node scripts/check-chat.mjs --hex-colors-only --artifacts .tasks/qa",
      JSON.stringify({ platform: process.platform, electron: process.versions.electron, chromium: process.versions.chrome }),
      "Manager dialogue, card dialogue and card Work view: exact six codes, new and reopened with IPC fixtures.",
      "A question mark stays outside the HEX swatch. Outgoing manager messages preserve literal URLs and code fences in live and saved views.",
    ];
    for (const theme of ["dark", "light"]) for (const width of [400, 1000]) {
      nativeTheme.themeSource = theme;
      window.setSize(width, 740);
      await evaluate("applyTheme(" + JSON.stringify(theme) + "); void 0");
      const layout = await evaluate(`(() => {
        const message = document.querySelector('.task-work .chat-text');
        const labels = [...message.querySelectorAll('.chat-hex-color')];
        const feed = document.querySelector('.task-work');
        return {
          lines: new Set(labels.map(label => label.getBoundingClientRect().top)).size,
          fits: feed.scrollWidth <= feed.clientWidth + 1,
          swatches: labels.map(label => {
            const style = getComputedStyle(label, '::after');
            return [style.backgroundColor, style.borderTopWidth, style.borderTopColor, style.width, style.height];
          }),
          links: [...message.querySelectorAll('a')].map(link => link.getAttribute('href')),
          hash: message.querySelector('.chat-digest')?.title,
          code: message.querySelector('pre code')?.textContent.trim(),
          inline: labels.slice(1).every(label => label.parentElement.matches('code')),
        };
      })()`);
      assert.ok(layout.fits && layout.inline);
      if (width === 400) assert.ok(layout.lines > 1, JSON.stringify(layout));
      assert.deepEqual(layout.links, ["https://example.com/#123456", "https://example.com/#abcdef"]);
      assert.equal(layout.hash, "abc1234");
      assert.equal(layout.code, "#123456");
      for (const [index, [fill, border, borderColor, w, h]] of layout.swatches.entries()) {
        const rgb = colors[index].slice(1).match(/../g).map(pair => parseInt(pair, 16));
        assert.equal(fill, "rgb(" + rgb.join(", ") + ")");
        assert.equal(border, "1px");
        assert.notEqual(borderColor, fill);
        assert.equal(w, h);
      }
      for (const index of [0, 5]) {
        await evaluate(`
          getSelection().selectAllChildren(document.querySelectorAll('.task-work .chat-hex-color')[${index}]);
          void 0;
        `);
        if (nativeClipboard) {
          await clipboard.writeText("clipboard sentinel");
          window.webContents.copy();
          let copied = await clipboard.readText();
          for (let attempt = 0; attempt < 20 && copied === "clipboard sentinel"; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 25));
            copied = await clipboard.readText();
          }
          assert.equal(copied, colors[index]);
          continue;
        }
        await evaluate(`
          window.copySelection = new Promise(resolve => {
            document.addEventListener('copy', event => {
              event.preventDefault();
              resolve(getSelection().toString());
            }, { once: true });
          });
          void 0;
        `);
        window.webContents.copy();
        const copied = await evaluate("Promise.race([copySelection, new Promise(resolve => setTimeout(resolve, 500))])");
        assert.equal(copied, colors[index]);
      }
      await evaluate("getSelection().removeAllRanges()");
      if (width === (theme === "dark" ? 1000 : 400)) await capture("hex-colors-" + theme + ".png");
      report.push(theme + " " + width + "px: wrapping, six RGB fills and borders, intact links/code/hash, exact clipboard text.");
    }
    writeFileSync(join(artifacts, "hex-colors-check.txt"), report.join("\n") + "\n");
    console.log(nativeClipboard ? "Chat HEX system clipboard checks passed" : "Chat HEX Chromium checks passed");
    return;
  }
  const dialogueFixture = noticesCheck ? join(scratch, "manager-notices") : option("--dialogue-history");
  if (process.argv.includes("--artifact-links")) {
    const project = join(scratch, "board with spaces");
    const reopening = process.argv.includes("--reopen-artifacts");
    const runNode = (code, args, input) => {
      const result = spawnSync(process.env.TASKBOARD_CHECK_NODE, ["--input-type=module", "-e", code, ...args], {
        input, encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    };
    const { work, dialogue } = runNode(`
      import { createHash } from 'node:crypto';
      import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { callCli } from ${JSON.stringify(new URL('../src/desktop/cli.ts', import.meta.url).href)};
      import { confirmFixtureDraft, plannedDraft } from ${JSON.stringify(new URL("../tests/fixtures/planned-draft.ts", import.meta.url).href)};
      import { readManagerDialogue, readManagerHistory, saveManagerHistory }
        from ${JSON.stringify(new URL('../src/desktop/manager-history.ts', import.meta.url).href)};
      const [root, reopen, source] = process.argv.slice(1);
      const cli = async (args, input) => {
        const result = await callCli(root, args, input);
        if (!result.ok) throw Error(JSON.stringify(result));
        return result.data;
      };
      let reply;
      if (reopen !== "true") {
        mkdirSync(root);
        await cli(['init']);
        const task = await cli(['create'], plannedDraft({ title: 'Artifact fixture', workingDirectory: root, criteria: ['Show the screenshot'] }));
        confirmFixtureDraft(root, task.id);
        await cli(['approve', task.id]);
        await cli(['start', task.id]);
        const name = 'manager work status.png';
        const bytes = source ? readFileSync(source) : readFileSync(0);
        const digest = createHash('sha256').update(bytes).digest('hex');
        writeFileSync(join(root, name), bytes);
        const path = join(root, '.tasks', 'artifacts', task.id, digest, name).replaceAll('\\\\', '/');
        const missing = path.replace(name, 'missing.png');
        writeFileSync(join(root, 'missing.png'), bytes);
        const outside = join(root, name).replaceAll('\\\\', '/');
        const report = label => 'Before [' + label + '](<' + path + '>) after. [Web](https://example.com/) ' +
          '[Missing](<' + missing + '>) [Outside](<' + outside + '>)';
        const submit = async (summary, artifacts) => {
          const preview = await cli(['preview', task.id]);
          await cli(['submit', task.id], { token: preview.token, noChanges: true, summary, artifacts,
            checks: ['Fixture screenshot saved'] });
        };
        await submit('First submission', [name]);
        await cli(['request-changes', task.id], { reason: 'Include the screenshot link' });
        await submit(report('Submission screenshot'), [name, 'missing.png']);
        unlinkSync(missing);
        const at = new Date().toISOString();
        reply = { id: 'artifact-reply', type: 'agentMessage', phase: 'final_answer', status: 'completed',
          text: report('Open screenshot'), title: '', at };
        saveManagerHistory(root, Date.parse(at), "a0000000-0000-4000-8000-000000000002",
          { lane: "work", items: [{ ...reply, text: report("Submission screenshot") }] });
        saveManagerHistory(root, Date.parse(at), 'a0000000-0000-4000-8000-000000000001',
          { lane: 'chat', message: { text: 'Show the screenshot', files: [], at }, items: [reply] });
      }
      const work = readManagerHistory(root, null, 'work').turns.flatMap(turn => turn.items);
      const dialogue = reply ? [reply] : (await readManagerDialogue(root, null)).turns.flatMap(turn => turn.items);
      console.log(JSON.stringify({ work, dialogue }));
    `, [project, String(reopening), option("--artifact-png") ?? ""], (await window.webContents.capturePage()).toPNG());
    ipcMain.handle("board:artifactPreview", (_event, path) => runNode(`
      import { BoardStore, locateBoard } from ${JSON.stringify(new URL('../src/cli/storage.ts', import.meta.url).href)};
      import { readSavedPng } from ${JSON.stringify(new URL('../src/cli/artifacts.ts', import.meta.url).href)};
      let image;
      try { image = readSavedPng(new BoardStore(locateBoard(process.argv[1])), process.argv[2]); }
      catch (error) { if (error.code !== 'ARTIFACT_NOT_FOUND') throw error; }
      console.log(JSON.stringify(image ? 'data:image/png;base64,' + image.base64 : null));
    `, [project, path]));
    await evaluate("api.artifactPreview = window.readArtifactFixture; frame = { russian: true }; sheet.showModal(); void 0");
    for (const [view, items, context, label] of [
      ["work", work, { managerWork: true }, "Submission screenshot"],
      ["dialogue", dialogue, { dialogue: true }, "Open screenshot"],
    ]) {
      const tile = "body.querySelector('.chat-artifact button')";
      const wait = condition => evaluate(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        function poll() {
          if (${condition}) resolve();
          else if (Date.now() > deadline) reject(new Error(${JSON.stringify(condition)}));
          else setTimeout(poll, 16);
        }
        poll();
      })`);
      await evaluate(`body.replaceChildren(); renderRunActivity(body, ${JSON.stringify(items)}, true,
        undefined, undefined, ${JSON.stringify(context)}); void 0`);
      await wait(`${tile}?.querySelector('img')?.naturalWidth > 0 &&
        [...body.querySelectorAll('.chat-artifact [role=status]')].filter(x => /Missing|Outside/.test(x.textContent)).length === 2`);
      await check(`body.textContent.includes('Before') && body.textContent.includes('after.') &&
        body.querySelector('a[href="https://example.com/"]')?.textContent === 'Web' &&
        ${tile}.querySelector('img').alt === ${JSON.stringify(label)}`, "report text, web link and image label");
      await evaluate(`${tile}.scrollIntoView({ block: 'center' }); void 0`);
      if (keepArtifacts) {
        await window.webContents.capturePage();
        await capture("artifact-" + view + (reopening ? "-reopened" : "-live") + ".png");
      }
      const point = await evaluate(`(() => { const r = ${tile}.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
      for (const type of ["mouseDown", "mouseUp"]) window.webContents.sendInputEvent({ type, ...point, button: "left", clickCount: 1 });
      const open = `document.querySelector('.image-preview[open] img')?.naturalWidth === ${tile}.querySelector('img').naturalWidth`;
      await wait(open);
      if (keepArtifacts && reopening && view === "work") await capture("artifact-full-preview.png");
      await evaluate(`document.querySelector('.image-preview').close(); ${tile}.focus(); void 0`);
      await check(`document.activeElement === ${tile}`, "thumbnail receives keyboard focus");
      window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
      window.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
      window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
      await wait(open);
      await evaluate("document.querySelector('.image-preview[open]').close(); void 0");
      console.log(`Artifact links passed: ${view}, ${reopening ? "restarted Electron" : "live submission or reply"}`);
    }
    return;
  }
  if (dialogueFixture) {
    if (noticesCheck) window.setContentSize(1280, 800);
    const reopening = process.argv.includes("--reopen-dialogue");
    const largeImage = process.argv.includes("--large-dialogue-image");
    const files = [];
    if (largeImage) {
      // Pad a decodable PNG to the exact input size under test.
      const bytes = Buffer.alloc(4 * 1024 * 1024);
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64").copy(bytes);
      files.push({ name: "large-image.png", url: "data:image/png;base64," + bytes.toString("base64") });
    }
    const start = Date.UTC(2026, 10, 18, 8);
    const answer = (id, text, offset) => ({
      id, text, at: new Date(start + offset).toISOString(), title: "", type: "agentMessage", status: "completed", phase: "final_answer",
    });
    const question = "current-question";
    const report = "Сборка прошла. Проверка доступа завершена.";
    const reply = answer("full-answer", "full-streamed-answer: " + report, 130);
    const partial = { ...answer("partial-answer", "partial-stream: T-0001 отме", 128), status: "inProgress" };
    const progress = { ...answer("progress", "Проверяю состояние карточки T-0001.", 127), phase: "commentary" };
    const blockReason = "Review «previous attempt» — cancelled.";
    const transitionResults = [
      ["cancel", "cancelled", "отменена"], ["start", "in_progress", "в работе"],
      ["block", "blocked", "заблокирована"], ["submit", "review", "сдана на проверку"],
      ["accept", "done", "завершена"], ["approve", "ready", "готова к работе"],
    ];
    const transitionTools = transitionResults.map(([action, status], index) => ({
      id: "transition-" + action, title: "ai_taskboard / task_" + action, type: "mcpToolCall", status: "completed",
      at: new Date(start + 100).toISOString(), completedAt: new Date(start + 105).toISOString(), text: "Saved tool output",
      taskChanges: [{ action, status, id: ["submit", "accept", "approve"].includes(action) ? "T-0004" : "T-" + String(index + 1).padStart(4, "0") }],
    }));
    const io = (project, action, input) => {
      const result = spawnSync(process.env.TASKBOARD_CHECK_NODE, ["--input-type=module", "-e", `
        import { randomUUID } from "node:crypto";
        import { mkdirSync, readFileSync } from "node:fs";
        import { join } from "node:path";
        import { initializeBoard } from ${JSON.stringify(new URL("../src/cli/storage.ts", import.meta.url).href)};
        import { createTask } from ${JSON.stringify(new URL("../src/cli/tasks.ts", import.meta.url).href)};
        import { callCli } from ${JSON.stringify(new URL("../src/desktop/cli.ts", import.meta.url).href)};
        import { confirmFixtureDraft, plannedDraft } from ${JSON.stringify(new URL("../tests/fixtures/planned-draft.ts", import.meta.url).href)};
        import { managerChatItems, readManagerHistory, syncTaskStatusNotices, managerUnread, readManagerDialogue, readManagerView, saveManagerHistory } from ${JSON.stringify(new URL("../src/desktop/manager-history.ts", import.meta.url).href)};
        const [project, action] = process.argv.slice(1);
        const input = JSON.parse(readFileSync(0, "utf8"));
        if (action === "seed") {
          const store = initializeBoard({ root: project, directory: join(project, ".tasks"), repository: null }, store => store);
          const task = createTask("T-0003", { actor: "user", title: "batch-cancel-2" });
          store.create({ ...task, status: "blocked", updatedAt: input.at, history: [...task.history, {
            action: "block", actor: "manager", from: "in_progress", to: "blocked", at: input.at, text: input.reason,
          }] });
        } else if (action === "late-transitions") {
          const cli = async (args, data) => {
            const result = await callCli(project, args, data);
            if (!result.ok) throw Error(JSON.stringify(result));
            return result.data;
          };
          await cli(["settings"], { reviewMode: "manager" });
          const card = await cli(["create"], plannedDraft({ title: "Проверка отчёта", criteria: ["Проверить доступ"], workingDirectory: project }));
          syncTaskStatusNotices(project);
          confirmFixtureDraft(project, card.id);
          await cli(["approve", card.id], { actor: "manager" });
          await cli(["start", card.id], { actor: "manager" });
          const preview = await cli(["preview", card.id]);
          await cli(["submit", card.id], { token: preview.token, noChanges: true, summary: input, checks: ["Сборка прошла"] });
          await cli(["accept", card.id], { actor: "manager", revision: (await cli(["show", card.id])).revision });
          if (!syncTaskStatusNotices(project)) throw Error("No late status records were delivered");
          const saved = await cli(["show", card.id]);
          const notices = readManagerHistory(project).turns.flatMap(turn => turn.items).filter(item => item.statusTransition?.task === card.id);
          console.log(JSON.stringify({ status: saved.status, result: saved.result, history: saved.history, notices, unread: managerUnread(project) }));
        } else if (action === "write") {
          mkdirSync(join(project, ".tasks"), { recursive: true });
          for (const { at, id, run } of input) saveManagerHistory(project, at, id ?? randomUUID(), run);
        } else if (action === "work") console.log(JSON.stringify(await readManagerView(project, input, "work", async () => ({
          turns: [{ messages: [], items: [${JSON.stringify({ ...transitionTools[0], id: "legacy-cancel",
            at: new Date(start - 20).toISOString(), completedAt: new Date(start - 10).toISOString() })}] }],
          nextCursor: null,
        }))));
        else if (action === "unread") console.log(JSON.stringify(managerUnread(project)));
        else if (action === "live") console.log(JSON.stringify(managerChatItems(input)));
        else console.log(JSON.stringify(await readManagerDialogue(project, input)));
      `, project, action], { input: JSON.stringify(input), encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout ? JSON.parse(result.stdout) : undefined;
    };
    for (const paused of [false, true]) {
      const project = join(dialogueFixture, paused ? "paused" : "no-goal");
      const goal = paused ? { objective: "Fixture objective", status: "paused" } : null;
      const chat = (text, offset, items, clientId) => ({
        lane: "chat", message: { text, clientId, at: new Date(start + offset).toISOString(), files: clientId ? files : [] }, items,
      });
      const runId = "a0000000-0000-4000-8000-000000000001";
      if (!reopening) io(project, "write", Array.from({ length: 22 }, (_, index) => ({
        at: start + index,
        run: chat("prior-question-" + index, index, [answer("prior-" + index, index === 0 ? reply.text : "prior-reply-" + index, index)]),
      })));
      const history = cursor => ({ ok: true, data: { ...io(project, "read", cursor), goal } });
      const olderPages = first => {
        const pages = {};
        for (let cursor = first.data.nextCursor; cursor;) {
          const page = pages[cursor] = history(cursor);
          cursor = page.data.nextCursor;
        }
        return pages;
      };
      const initial = history(null);
      await evaluate(`(async () => {
        window.dialogue = { initial: ${JSON.stringify(initial)}, ready: Promise.withResolvers(), finish: Promise.withResolvers() };
        // Only chat IPC is supplied, so skip the outer board refresh after a reply.
        dialogue.renderBoard = render;
        render = () => {};
        frame = { project: ${JSON.stringify(project)}, russian: true };
        const pages = ${JSON.stringify(olderPages(initial))};
        api.boardHistory = async (_project, cursor) => cursor ? pages[cursor] : dialogue.initial;
        api.boardQueue = async (_project, action) => ({ ok: true, data: action === 'list' ? [] : 'current-user' });
        api.boardRequest = () => { dialogue.ready.resolve(true); return dialogue.finish.promise; };
        dialogue.open = () => {
          byId('workspace').hidden = false;
          dialogue.manager = draftComposer();
          byId('board-composer').replaceChildren(dialogue.manager);
          dialogue.manager.querySelector('.draft-input textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
          dialogue.log = dialogue.manager.querySelector('.board-chat-log:not(.board-work)');
        };
        dialogue.open();
        if (${!reopening}) {
          dialogue.manager.querySelector('.draft-input textarea').value = '${question}';
          dialogue.manager.requestSubmit();
          await dialogue.ready.promise;
        }
        return true;
      })()`);
      if (!reopening) {
        io(project, "seed", { at: new Date(start + 103).toISOString(), reason: blockReason });
        await evaluate(`
          dialogue.leaks = [];
          dialogue.observer = new MutationObserver(records => {
            for (const { addedNodes } of records) for (const node of addedNodes) {
              if (node.textContent.includes('batch-cancel-')) dialogue.leaks.push(node.textContent);
            }
          });
          dialogue.observer.observe(dialogue.log, { childList: true, subtree: true });
        `);
        io(project, "write", [
          { at: start + 100, id: runId, run: chat(question, 100, [], "current-user") },
          ...Array.from({ length: 24 }, (_, index) => ({
            at: start + 101 + index, run: { lane: "notice", items: [
              answer("notice-" + index, "T-" + String(index + 1).padStart(4, "0") +
                " «batch-cancel-" + index + (index === 0 ? " Релиз «Клиент» — v2.1\nПроверка" : index === 1 ? "\r\nВторая строка запуска" : "") +
                "» — " + (transitionResults[index]?.[2] ?? "отменена") + (index === 2 ? ": " + blockReason : "."), 101 + index),
            ] },
          })),
        ]);
        assert.ok(!io(project, "unread", null).some(id => id.startsWith("notice-")));
        const stale = history(null);
        await evaluate(`(() => {
          dialogue.manager.updateActivity(${JSON.stringify(io(project, "live", [progress, partial]))});
          dialogue.stale = Promise.withResolvers();
          api.boardHistory = () => dialogue.stale.promise;
          dialogue.manager.invalidateHistory();
        })()`);
        await check(`dialogue.log.textContent.includes('partial-stream') && dialogue.log.textContent.includes('prior-reply-21')`, "stream coexists with previous history");
        const rawItems = [progress, partial, reply];
        const liveItems = io(project, "live", rawItems);
        await evaluate(`dialogue.manager.updateActivity(${JSON.stringify(liveItems)})`);
        await check(`!dialogue.log.textContent.includes('partial-stream') && dialogue.log.textContent.includes('full-streamed-answer')`,
          "a completed live answer supersedes the abandoned draft");
        io(project, "write", [{ at: start + 100, id: runId, run: chat(question, 100, [...transitionTools, ...rawItems], "current-user") }]);
        const completed = history(null);
        await evaluate(`(async () => {
          const pages = ${JSON.stringify(olderPages(completed))};
          api.boardHistory = async (_project, cursor) => cursor ? pages[cursor] : (${JSON.stringify(completed)});
          dialogue.finish.resolve({ ok: true, data: { items: ${JSON.stringify(liveItems)} } });
          await new Promise(resolve => requestAnimationFrame(resolve));
          dialogue.stale.resolve(${JSON.stringify(stale)});
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return true;
        })()`);
      }
      for (let open = 0; open < 2; open++) {
        const latest = history(null);
        assert.equal(latest.data.turns.some(turn => turn.items.some(item => item.id === "prior-21")), !largeImage);
        const pages = olderPages(latest);
        await evaluate(`(async () => {
          const pages = ${JSON.stringify(pages)};
          api.boardHistory = async (_project, cursor) => cursor ? pages[cursor] : (${JSON.stringify(latest)});
          if (${open === 1}) {
            dialogue.manager.closeChat();
            if (dialogue.manager.hasAttribute('data-open')) throw new Error('Dialogue did not close');
            dialogue.manager.dispose();
            dialogue.open();
          }
          await new Promise(resolve => requestAnimationFrame(resolve));
          const preview = dialogue.log.querySelector('.chat-attachments img');
          if (preview) {
            preview.loading = 'eager';
            await preview.decode();
          }
          return true;
        })()`);
        assert.deepEqual(await evaluate(`({
          answer: dialogue.log.textContent.includes('full-streamed-answer'),
          question: dialogue.log.textContent.includes('${question}'),
          image: dialogue.log.querySelector('.chat-attachments img')?.naturalWidth ?? 0,
          notices: dialogue.log.querySelectorAll('[data-message-id^="notice-"]').length,
          paused: dialogue.manager.textContent.includes('Fixture objective'),
        })`), { answer: true, question: true, image: largeImage ? 1 : 0, notices: 0, paused },
        "finished or reopened dialogue keeps the question and replies without status notices");
        await check(`!dialogue.log.textContent.includes('partial-stream') &&
          dialogue.log.querySelectorAll('[data-message-id="full-answer"]').length === 1 &&
          dialogue.log.querySelectorAll('[data-item="message:progress"]').length === 1`,
          "the finished or restored dialogue keeps one full answer and the standalone progress message");
        if (keepArtifacts && !paused && open === (reopening ? 1 : 0)) {
          const viewport = await evaluate(`document.fonts.ready.then(async () => {
            const progress = dialogue.log.querySelector('[data-item="message:progress"]');
            const work = progress.closest('details');
            if (work) work.open = true;
            const reply = dialogue.log.querySelector('[data-message-id="full-answer"]');
            await new Promise(resolve => setTimeout(resolve, 250));
            reply.scrollIntoView({ block: 'nearest', behavior: 'instant' });
            const log = dialogue.log.getBoundingClientRect();
            const bubble = reply.getBoundingClientRect();
            return { log: [log.top, log.bottom], reply: [bubble.top, bubble.bottom],
              mounted: reply.isConnected, open: dialogue.manager.hasAttribute('data-open'),
              hidden: [dialogue.log.hidden, byId('board-composer').hidden, byId('workspace').hidden] };
          })`);
          assert.ok(viewport.reply[1] > viewport.reply[0] && viewport.reply[0] >= viewport.log[0] - 1 &&
            viewport.reply[1] <= viewport.log[1] + 1, "Reply outside the screenshot viewport: " + JSON.stringify(viewport));
          await capture(reopening ? "manager-answer-restored.png" : "manager-answer-live.png");
        }
        await evaluate(`(async () => {
          for (let i = 0; i < ${Object.keys(pages).length}; i++) {
            const older = dialogue.log.querySelector('.board-chat-older');
            if (older.hidden) break;
            older.click();
            await new Promise(resolve => requestAnimationFrame(resolve));
          }
        })()`);
        assert.deepEqual(await evaluate(`[...dialogue.log.querySelectorAll('[data-message-id]')].map(node => node.dataset.messageId)`), [
          ...Array.from({ length: 22 }, (_, index) => "prior-" + index), "full-answer",
        ], "older and recent pages preserve saved order and have no missing or duplicate replies");
        await check(`['prior-0', 'full-answer'].every(id =>
          dialogue.log.querySelector('[data-message-id="' + id + '"]').textContent.includes('full-streamed-answer'))`,
          "identical replies to separate requests survive pagination");
      }
      if (!reopening) await check("dialogue.leaks.length === 0", "no status notice entered the live dialogue DOM");
      const loadWork = () => {
        const recent = io(project, "work", null);
        const pages = {};
        for (let cursor = recent.nextCursor; cursor;) {
          const page = pages[cursor] = io(project, "work", cursor);
          cursor = page.nextCursor;
        }
        return { recent, pages };
      };
      const setWork = ({ recent, pages }) => evaluate(`
        api.boardHistory = async (_project, cursor, view) => ({ ok: true, data: view === 'live'
          ? { work: [], chat: ${JSON.stringify(transitionTools)} } : cursor ? (${JSON.stringify(pages)})[cursor] : ${JSON.stringify(recent)} });
        new Promise(resolve => requestAnimationFrame(resolve))
      `);
      let work = loadWork();
      await setWork(work);
      await evaluate(`dialogue.manager.querySelector('.board-work-toggle').click();
        new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      const noTransitions = `(() => {
        const work = dialogue.manager.querySelector('.board-work');
        return !work.querySelector('[data-item^="final:notice-"], [data-item^="status:"]') &&
          !work.textContent.includes('batch-cancel-') && !work.textContent.includes('Проверка отчёта');
      })()`;
      await check(noTransitions, "open work hides stored notices and live tool fallback rows");
      if (!reopening && noticesCheck) {
        const late = io(project, "late-transitions", report);
        assert.equal(late.status, "done");
        assert.equal(late.result.summary, report);
        for (const state of ["ready", "review", "done"]) {
          assert.ok(late.history.some(event => event.to === state), state);
          assert.ok(late.notices.some(item => item.statusTransition.status === state), state);
        }
        assert.equal(late.notices.filter(item => item.text.endsWith(report)).length, 2);
        assert.ok(late.notices.every(item => !late.unread.includes(item.id)));
        work = loadWork();
        await setWork(work);
        await evaluate(`dialogue.manager.invalidateWork();
          new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
        await check(noTransitions, "late delivery leaves open work free of status messages");
      }
      await evaluate(`(async () => {
        for (let i = 0; i < ${Object.keys(work.pages).length}; i++) {
          const older = dialogue.manager.querySelector('.board-work .board-chat-older');
          if (older.hidden) break;
          older.click();
          await new Promise(resolve => requestAnimationFrame(resolve));
        }
      })()`);
      await check(noTransitions, "paginated work hides old notices and provider fallback rows");
      await check(`(() => {
        const tools = [...dialogue.manager.querySelectorAll('.board-work [data-item^="item:transition-"]')];
        return tools.length === 6 && tools.every(tool => tool.querySelector('summary') &&
          tool.querySelector('button[data-task]') && tool.textContent.includes('Saved tool output')) &&
          !!dialogue.manager.querySelector('.board-work [data-item="item:legacy-cancel"]');
      })()`, "live and stored work retain expandable tools and their results");
      if (noticesCheck && keepArtifacts && paused && reopening) {
        await evaluate(`document.fonts.ready.then(() => {
          const tool = dialogue.manager.querySelector('[data-item="item:transition-accept"]');
          tool.open = true;
          for (let node = tool.parentElement; node; node = node.parentElement) if (node.localName === 'details') node.open = true;
          tool.scrollIntoView({ block: 'end' });
        })`);
        await capture("manager-work.png");
      }
      const latest = history(null);
      await evaluate(`{
        const pages = ${JSON.stringify(olderPages(latest))};
        api.boardHistory = async (_project, cursor) => cursor ? pages[cursor] : (${JSON.stringify(latest)});
      }
        dialogue.manager.querySelector('.board-dialogue-toggle').click(); void 0`);
      if (noticesCheck) await check(`(() => {
        const replies = dialogue.log.querySelectorAll('[data-message-id="full-answer"]');
        return replies.length === 1 && replies[0].textContent.includes(${JSON.stringify(report)});
      })()`, "one substantive manager answer survives submission and acceptance");
      if (keepArtifacts && paused && reopening) {
        await evaluate(`document.fonts.ready.then(() => {
          dialogue.log.querySelector('[data-message-id="full-answer"]').scrollIntoView({ block: 'center' });
          return true;
        })`);
        await capture(noticesCheck ? "manager-dialog.png" : largeImage ? "dialogue-history-large-image-restart.png" : "dialogue-history-paused-restart.png");
      }
      await evaluate("dialogue.manager.dispose(); render = dialogue.renderBoard; void 0");
      console.log(`Dialogue history passed: ${paused ? "paused goal" : "no goal"}, ${reopening ? "restarted Electron" : "stream and reopened composer"}`);
    }
    if (noticesCheck && reopening) writeFileSync(join(artifacts, "manager-notices-check.txt"), [
      "T-0202 | Windows Electron " + process.versions.electron + " | " + process.arch + " | 1280×800",
      "Isolated Chromium renderer with real manager composer and history projection. Provider IPC uses a synthetic fixture.",
      "No goal and paused goal: live tools, actual CLI approval/submission/acceptance, late status delivery, repeated composer opening, Electron restart, and older provider history passed.",
      "One substantive manager answer retained. Approval, submission and acceptance notices and tool fallback rows are absent. Tools retain expandable details.",
      "Submission and acceptance notices carry the same report in raw history. Status records produce no unread entries. Card history retains transitions to ready, review and done.",
      "Reproduce: node scripts/check-chat.mjs --manager-notices --artifacts .tasks/qa",
    ].join("\n") + "\n");
    return;
  }
  if (process.argv.includes("--unicode-only")) {
    const fixture = spawnSync(process.env.TASKBOARD_CHECK_NODE, ["--input-type=module", "-e", `
      import { mkdirSync } from 'node:fs';
      import { callCli } from ${JSON.stringify(new URL('../src/desktop/cli.ts', import.meta.url).href)};
      import { confirmFixtureDraft, plannedDraft } from ${JSON.stringify(new URL("../tests/fixtures/planned-draft.ts", import.meta.url).href)};
      import { recordExecutorResult } from ${JSON.stringify(new URL('../src/desktop/executor-results.ts', import.meta.url).href)};
      import { hasGoalHistory, saveManagerHistory, readManagerHistory } from ${JSON.stringify(new URL('../src/desktop/manager-history.ts', import.meta.url).href)};
      const root = process.argv[1]; mkdirSync(root);
      const cli = async (args, input) => { const r = await callCli(root, args, input); if (!r.ok) throw Error(JSON.stringify(r)); return r.data; };
      await cli(['init']);
      const task = await cli(['create'], plannedDraft({ title: 'Unicode fixture', criteria: ['Exact text'], workingDirectory: root }));
      confirmFixtureDraft(root, task.id);
      await cli(['approve', task.id]);
      await cli(['start', task.id]);
      const sample = 'Результат: ёж, English; «готово» — да? C:\\\\Проект\\\\file.ts abc1234 ??? literal \\\\u041F';
      const preview = await cli(['preview', task.id]);
      const r = await recordExecutorResult(root, task.id, { action: 'submit', input: {
        token: preview.token, noChanges: true, summary: sample, checks: [sample], limitations: [sample] } });
      if (!r.ok) throw Error(JSON.stringify(r));
      const result = await cli(['show', task.id]);
      const runId = 'a0000000-0000-4000-8000-000000000001';
      const goalId = 'a0000000-0000-4000-8000-000000000002';
      saveManagerHistory(root, Date.now(), runId, {
        lane: 'work', goalId, items: [{
          id: 'unicode-reply', type: 'agentMessage', status: 'completed', phase: 'final_answer',
          title: '', text: result.result.summary,
        }],
      });
      console.log(JSON.stringify({
        sample, result: result.result,
        history: { ...readManagerHistory(root, null, 'work'), goalLogAvailable: hasGoalHistory(root) },
      }));
    `, join(scratch, "unicode-board")], { encoding: "utf8", windowsHide: true });
    assert.equal(fixture.status, 0, fixture.stderr);
    const unicodeData = JSON.parse(fixture.stdout);
    assert.equal(unicodeData.result.summary, unicodeData.sample);
    assert.deepEqual(unicodeData.result.checks, [unicodeData.sample]);
    assert.deepEqual(unicodeData.result.limitations, [unicodeData.sample]);
    assert.equal(unicodeData.history.goalLogAvailable, true);
    assert.equal(unicodeData.history.turns.flatMap(turn => turn.items)
      .find(item => item.id === "unicode-reply")?.text, unicodeData.sample);
    await evaluate(`
      frame = { project: 'fixture', russian: true };
      sheetKind = 'task';
      sheet.showModal();
      const unicodeHistory = ${JSON.stringify(unicodeData.history)};
      api.boardQueue = async () => ({ ok: true, data: [] });
      body.style.paddingTop = '410px';
      let unicodeManager;
      let unicodeReads = 0;
      let readsBeforeOpen;
      const unicodeToggle = () => unicodeManager.querySelector('.board-work-toggle');
      const unicodeMessage = () => unicodeManager.querySelector('.board-work [data-item="message:unicode-reply"] p');
      api.boardHistory = async (_project, _cursor, view) => {
        if (view === 'goal-availability') return { ok: true, data: unicodeHistory.goalLogAvailable };
        if (view === 'live') return { ok: true, data: { work: [], chat: [] } };
        if (view === 'work') {
          unicodeReads++;
          return { ok: true, data: structuredClone(unicodeHistory) };
        }
        return { ok: true, data: { turns: [] } };
      };
      void 0;
    `);
    for (const theme of ["light", "dark"]) {
      nativeTheme.themeSource = theme;
      for (const reopened of [false, true]) {
        await evaluate(`
          unicodeManager?.dispose();
          unicodeManager = draftComposer();
          body.replaceChildren(unicodeManager);
          if (!unicodeManager.hasAttribute('data-pinned')) {
            unicodeManager.querySelector('.board-chat-pin').click();
          }
          unicodeManager.revealPinned();
          unicodeManager.querySelector('.draft-input').click();
        `);
        await waitFor("!unicodeToggle().closest('[hidden]')", "saved goal journal is available");
        await evaluate(`
          readsBeforeOpen = unicodeReads;
          unicodeToggle().click();
        `);
        await waitFor("unicodeReads > readsBeforeOpen && unicodeMessage()?.getBoundingClientRect().height > 0",
          "opening the goal journal loads the saved Unicode answer");
        assert.equal(await evaluate("unicodeMessage().textContent"), unicodeData.sample);
        console.log(`Unicode work history ${theme}, reopened=${reopened}: exact text passed`);
      }
      await capture(`unicode-${theme}.png`);
    }
    await evaluate("unicodeManager.dispose()");
    checkHiddenWindows();
    console.log("Unicode Chromium checks passed");
    return;
  }
  await evaluate(`
    frame = { project: 'fixture', russian: true };
    sheetKind = 'task';
    const longCommand = '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "Get-Content -LiteralPath ' + 'very-long-path/'.repeat(100) + 'SKILL.md"';
    const action = (id, type, title = '', status = 'completed', text = 'Result') => ({ id, type, title, text, status,
      ...(type === 'agentMessage' ? { phase: 'commentary' } : {}) });
    const activity = [
      {
        ...action('intro', 'agentMessage', '', 'completed', 'Проверяю карточку и приложенные примеры. **Подробности действий** можно раскрыть.'),
        at: '2026-11-12T13:00:31Z',
      },
      action('cmd-1', 'commandExecution', longCommand),
      action('cmd-2', 'commandExecution', 'git status --short'),
      action('search', 'webSearch', 'Оформление чата'),
      action('message', 'agentMessage', '', 'completed', 'Сравнил варианты. Сохраняю полный текст команд в подробностях и проверяю просмотр изображений.'),
      action('image', 'imageView', 'reference.png'),
      action('note', 'agentMessage', '', 'completed', 'Ниже — ошибка и операция, которая ещё выполняется.'),
      action('failed', 'commandExecution', 'npm test', 'failed', 'Exit code: 1'),
      action('running', 'mcpToolCall', 'local / inspect', 'inProgress'),
      action('reason', 'reasoning', '', 'completed', 'Краткая сводка'),
      action('unknown', 'futureTool', '<script>alert(1)</script>', 'completed', '<img src=x onerror=alert(1)>'),
      action('error', 'error', '', 'failed', 'Provider disconnected'),
      action('truncated', 'truncated'),
      { ...action('final', 'agentMessage', '', 'completed', 'Готово. Весь ход работы доступен над этим итоговым ответом.'), phase: 'final_answer' }
    ];
    taskInSheet = { id: 'T-0032', createdAt: '2026-11-12T13:00:00Z', status: 'in_progress', questions: [],
      attachments: window.testImages.map((_, index) => ({ file: String(index), name: 'reference-' + index + '.png', bytes: 100 })),
      history: [
        { at: '2026-11-12T13:00:00Z', action: 'chat', actor: 'user', text: 'Сделай чат компактнее, как в этих примерах.', chat: { model: 'test', effort: 'high', files: window.testImages.map((_, index) => String(index)) } },
        { at: '2026-11-12T13:00:10Z', action: 'comment', actor: 'agent', text: 'Вызов ReadNodePath() в src/Core/Foo.cs:25 возвращает null. Можно повторить проверку без GPU?' },
        { at: '2026-11-12T13:00:20Z', action: 'comment', actor: 'manager', text: 'Да, сначала проверь **CPU**.\\n\\n### Дальше\\nСверь Node.IsReady.' },
        { at: '2026-11-12T13:00:30Z', action: 'request-changes', actor: 'manager', to: 'in_progress', text: 'Добавь независимый тест.' },
        { at: '2026-11-12T13:01:00Z', action: 'run-log', actor: 'agent', run: activity, durationMs: 433000 },
        { at: '2026-11-12T13:02:00Z', action: 'chat', actor: 'agent', text: 'Сообщения остаются легко читаемыми.\\n\\n- Действия объединены в группы.\\n- Изображения открываются в просмотре.', durationMs: 12000,
          chat: { model: 'test', effort: 'high', commentary: ['Проверяю оформление обсуждения.', 'Подготовил итоговый ответ.'] } }
      ] };
    document.querySelector('#welcome').hidden = true;
    body.replaceChildren(taskChat(taskInSheet));
    sheet.showModal();
    const taskDialogue = body.querySelector('.task-dialogue');
    const log = body.querySelector('.task-work');
    const showTaskChatView = view => body.querySelector('[aria-controls="task-chat-' + view + '"]').click();
    showTaskChatView('work');
  `);
  await evaluate(`
    const savedLog = log.querySelector('[data-chat-anchor="run:000000000005"]');
    const row = id => savedLog.querySelector('[data-item="item:' + id + '"]');
    const live = () => log.querySelector('.chat-run-live');
  `);
  if (process.argv.includes("--references-only")) {
    await evaluate(`
      const hash = 'bc68941b378733bf3fd03ef354fe2fa0d0539659';
      const checksum = 'a'.repeat(64);
      const tick = String.fromCharCode(96);
      const sample = 'T-0051 ' + tick + 'T-0051' + tick + ' · 0.3.0-alpha ' + tick + 'v0.3.0-alpha' + tick +
        ' · Commit ' + hash + '. File archive.zip: ' + hash + '\\n\\n[Existing T-0051](https://example.com)\\n\\n' +
        tick.repeat(3) + '\\nT-0051 0.3.0-alpha ' + hash + '\\n' + tick.repeat(3);
      body.replaceChildren();
      for (const [label, context] of [
        ['Manager live', { agent: true }], ['Manager saved', { agent: true }],
        ['Executor live', { agent: true, taskId: 'T-0063' }], ['Executor saved', { agent: true, taskId: 'T-0063' }],
        ['Manager to executor', { coordination: true }], ['Executor to manager', { coordination: true }],
        ['Reviewer to manager', { coordination: true }], ['Plain message', {}]
      ]) {
        const section = element('section');
        section.append(element('h3', label));
        if (context.agent || context.coordination) {
          const run = element('div', undefined, 'chat-run');
          const items = context.coordination ? [{ ...action('reference-message', 'mcpToolCall'), messagesOnly: true,
            messages: [{ id: 'T-0063', sequence: 1, actor: label.startsWith('Reviewer') ? 'reviewer' : label.startsWith('Manager') ? 'manager' : 'agent', text: sample }] }] :
            [{ ...action('reference-answer', 'agentMessage', '', label.endsWith('live') ? 'inProgress' : 'completed', sample), phase: 'final_answer' }];
          renderRunActivity(run, items, label.endsWith('saved'), undefined, context.taskId,
            label.startsWith('Manager') && !context.coordination ? { dialogue: true } : undefined);
          section.append(run);
        } else section.append(chatText(sample, context));
        body.append(section);
      }
    `);
    for (const theme of ['dark', 'light']) {
      nativeTheme.themeSource = theme;
      await check(`(async () => {
        await document.fonts.ready;
        const copied = [];
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => copied.push(value) } });
        try {
          for (const message of body.querySelectorAll('.chat-text')) {
            if (message.querySelectorAll('.chat-task-reference').length !== 2 ||
                message.querySelectorAll('.codicon-milestone').length !== 2 ||
                message.querySelector('a[href="https://example.com"]').textContent !== 'Existing T-0051' ||
                message.querySelector('pre code').textContent !== 'T-0051 0.3.0-alpha ' + hash + '\\n') return false;
            const digests = [...message.querySelectorAll('.chat-digest')];
            if (digests[0].textContent !== hash.slice(0, 7) || digests[0].title !== hash ||
                digests[1].textContent !== hash) return false;
            for (const control of message.querySelectorAll('.chat-digest, .chat-code-copy')) {
              const glyph = control.querySelector('.icon');
              if (getComputedStyle(glyph).fontSize !== getComputedStyle(control).fontSize) return false;
              control.click();
              await new Promise(resolve => setTimeout(resolve, 0));
              if (!glyph.matches('.codicon-check') || getComputedStyle(glyph).fontSize !== getComputedStyle(control).fontSize) return false;
            }
          }
          return copied.length === 24 && copied[0] === hash && copied[1] === hash;
        } finally { delete navigator.clipboard; }
      })()`, theme + ' references, versions, full copy, confirmation sizes, fences and existing links');
      await check(`(async () => {
        const contexts = [{}, { agent: true }, { coordination: true }];
        const copied = [];
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => copied.push(value) } });
        try {
          for (const context of contexts) for (const quoted of [false, true]) {
            const quote = value => quoted ? tick + value + tick : value;
            const cases = [
              ['Commit ' + quote(hash) + '. Файл archive.zip: ' + quote(checksum), [hash, checksum], [hash.slice(0, 7), checksum]],
              ['Commit ' + quote(hash) + ', archive.zip: ' + quote(checksum), [hash, checksum], [hash.slice(0, 7), checksum]],
              ['SHA-256 ' + quote(checksum) + '. Commit ' + quote(hash), [checksum, hash], [checksum, hash.slice(0, 7)]],
              ['SHA-1 ' + quote(hash) + ', Commit: ' + quote(checksum), [hash, checksum], [hash, checksum.slice(0, 7)]],
              ['Commit ' + quote(checksum) + '. checksum: ' + quote(hash), [checksum, hash], [checksum.slice(0, 7), hash]],
              ['Коммит: ' + quote(checksum) + '. Контрольная сумма: ' + quote(hash), [checksum, hash], [checksum.slice(0, 7), hash]],
              ['SHA-256 ' + quote(checksum) + '. ' + quote(hash), [checksum, hash], [checksum, hash.slice(0, 7)]],
              ['Commit завершён. Файл archive.zip: ' + quote(checksum), [checksum], [checksum]]
            ];
            for (const sum of [hash, checksum]) for (const file of [
              'Файл archive.zip:', 'File archive.zip:', 'archive.zip:',
              'Файл README:', 'File README:', '[archive.zip](https://example.com/archive.zip):'
            ]) {
              cases.push(
                [file + ' ' + quote(sum), [sum], [sum]],
                ['Commit ' + quote(hash) + '. ' + file + ' ' + quote(sum), [hash, sum], [hash.slice(0, 7), sum]],
                ['Commit ' + quote(hash) + ', ' + file + ' ' + quote(sum), [hash, sum], [hash.slice(0, 7), sum]],
                [file + ' ' + quote(sum) + '. Commit ' + quote(hash), [sum, hash], [sum, hash.slice(0, 7)]]
              );
            }
            for (const [text, full, visible] of cases) {
              const message = chatText(text, context);
              const digests = [...message.querySelectorAll('.chat-digest')];
              if (digests.length !== full.length || digests.some((button, i) => button.title !== full[i] || button.textContent !== visible[i])) return false;
              const offset = copied.length;
              for (const button of digests) button.click();
              await new Promise(resolve => setTimeout(resolve, 0));
              if (full.some((value, i) => copied[offset + i] !== value)) return false;
            }
          }
          return true;
        } finally { delete navigator.clipboard; }
      })()`, theme + ' hash labels apply only to the adjacent hash in mixed plain and inline paragraphs');
      // A hidden Electron window paints its updated surface on capture.
      await window.webContents.capturePage();
      await evaluate(`new Promise(resolve => setTimeout(resolve, 100))`);
      await capture('references-' + theme + '.png');
    }
    await check(`(async () => {
      const text = 'SHA-1 ' + tick + hash + tick + '\\n\\nCommit ' + tick + checksum + tick;
      const message = chatText(text);
      const buttons = [...message.querySelectorAll('.chat-digest')];
      if (buttons[0].textContent !== hash || buttons[1].textContent !== checksum.slice(0, 7) || buttons[1].title !== checksum) return false;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Denied'); } } });
      try {
        buttons[1].click();
        await new Promise(resolve => setTimeout(resolve, 0));
        return buttons[1].querySelector('.codicon-copy') && buttons[1].getAttribute('aria-label').includes('Не удалось');
      } finally { delete navigator.clipboard; }
    })().then(Boolean)`, 'SHA-1 stays exact, explicit SHA-256 commit shortens, clipboard rejection offers retry');
    await evaluate(`
      const taskBeforeNavigation = taskInSheet;
      const navigations = [];
      api.command = async (command, id) => {
        navigations.push([frame.project, command, id]);
        return { ok: true, data: { ...taskBeforeNavigation, id, history: [], attachments: [] } };
      };
      body.querySelector('.chat-task-reference').click();
    `);
    await check(`taskInSheet.id === 'T-0051' && navigations[0].join('/') === 'fixture/show/T-0051'`, 'mouse opens the task on the current board');
    await evaluate(`body.append(chatText('T-0052')); body.querySelector('.chat-task-reference').focus()`);
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    await check(`new Promise(resolve => setTimeout(() => resolve(taskInSheet.id === 'T-0052' && navigations.at(-1).join('/') === 'fixture/show/T-0052'), 100))`, 'Enter opens the task on the current board');
    await evaluate(`
      api.command = async () => ({ ok: false, error: { code: 'TASK_NOT_FOUND', message: 'Task T-9999 not found' } });
      body.append(chatText('T-9999')); body.querySelector('.chat-task-reference').click();
    `);
    await check(`!byId('sheet-notice').hidden && byId('sheet-notice').textContent.includes('T-9999') && body.textContent.includes('Повторить загрузку')`, 'missing task explains the error and offers retry');
    console.log('Chat reference Chromium checks passed');
    return;
  }
  if (process.argv.includes("--composer-only")) {
    await evaluate(`
      frame.board = { settings: { executor: { model: 'board', effort: 'high' } } };
      taskInSheet.execution = { model: 'task', effort: 'medium' };
      let chats = [];
      let modelLoads = 0;
      let pickerClicks = 0;
      let modelFailure = false;
      api.chatModels = async () => {
        modelLoads++;
        if (modelFailure) return { ok: false, error: { message: 'Провайдер недоступен' } };
        return { ok: true, data: [
          { id: 'task', effort: 'low' }, { id: 'preferred', effort: 'high', default: true },
        ] };
      };
      api.filePayload = async file => ({ name: file.name, type: file.type, bytes: await file.arrayBuffer() });
      api.chatSend = async (_id, request) => {
        chats.push(request);
        return { saved: true, result: { ok: true } };
      };
      showTask = async () => {
        const panel = taskChat(taskInSheet);
        body.replaceChildren(panel);
        panel.openDialogue();
      };
      const composerForm = () => body.querySelector('.chat-composer');
      const composerInput = () => byId('task-chat-input');
      const waitForSend = () => new Promise((resolve, reject) => {
        const until = Date.now() + 5000;
        const draft = chatDrafts.get(frame.project + String.fromCharCode(0) + taskInSheet.id);
        const poll = () => !draft.saving ? resolve() : Date.now() > until ?
          reject(new Error('Task chat did not finish sending')) : requestAnimationFrame(poll);
        poll();
      });
      const sendText = text => {
        composerInput().value = text;
        composerInput().dispatchEvent(new Event('input'));
        composerForm().requestSubmit();
        return waitForSend();
      };
      showTask();
    `);
    await check(`!composerForm().querySelector('select, .chat-context, .chat-selection') && !modelLoads &&
      !!composerForm().querySelector('.chat-controls').firstElementChild.querySelector('.codicon-add') &&
      !!composerForm().querySelector('.chat-mic .codicon-mic')`, "the composer has a plus and voice input with no model controls or eager model request");
    await evaluate(`
      const picker = composerForm().querySelector('input[type=file]');
      picker.click = () => { pickerClicks++; };
      composerForm().querySelector('.chat-add').click();
      const selection = new DataTransfer();
      selection.items.add(new File(['content'], 'notes.txt', { type: 'text/plain' }));
      picker.files = selection.files;
      picker.dispatchEvent(new Event('change'));
      composerForm().requestSubmit();
      waitForSend();
    `);
    await check(`pickerClicks === 1 && chats[0].files[0].name === 'notes.txt' && chats[0].text === '' &&
      chats[0].model === 'task' && chats[0].effort === 'medium' && modelLoads === 0`, "plus opens the picker and attachment-only messages use the task settings");
    await evaluate(`delete taskInSheet.execution; sendText('Настройки доски')`);
    await check(`chats[1].model === 'board' && chats[1].effort === 'high' && modelLoads === 0`, "the board executor settings are used when the card has no override");
    await evaluate(`taskInSheet.execution = { model: 'task' }; sendText('Уровень по умолчанию')`);
    await check(`chats[2].model === 'task' && chats[2].effort === 'low' && modelLoads === 1`, "a task model without an effort gets the model's default effort");
    await evaluate(`delete taskInSheet.execution; frame.board.settings.executor = null; sendText('Модель по умолчанию')`);
    await check(`chats[3].model === 'preferred' && chats[3].effort === 'high' && modelLoads === 1`, "the default model is used when no executor settings exist");
    await evaluate(`chatCatalog = undefined; modelFailure = true; sendText('Черновик останется')`);
    await check(`composerInput().value === 'Черновик останется' && chats.length === 4 &&
      composerForm().closest('.task-chat').querySelector('.chat-status').textContent.includes('Провайдер недоступен')`,
      "a catalog failure keeps the draft and shows the error");
    await evaluate(`modelFailure = false; composerForm().requestSubmit(); waitForSend()`);
    await check(`chats[4].text === 'Черновик останется' && composerInput().value === ''`, "sending again retries catalog loading and clears the saved draft");
    await evaluate(`new Promise(resolve => setTimeout(resolve, 100))`);
    await evaluate(`
      frame.runningTasks = [];
      frame.replyingTasks = [taskInSheet.id];
      frame.activeAgents = { total: 1, details: [{
        name: 'Fixture', managerBusy: false, executor: { used: 0 }, reviewer: { used: 0 },
        operations: [{ role: 'executor', kind: 'discussion', task: taskInSheet.id }],
      }] };
      showTask();
      composerInput().value = '';
      composerInput().dispatchEvent(new Event('input'));
      renderActiveAgents();
    `);
    await check(`!!composerForm().querySelector('.chat-send .codicon-stop-circle') &&
      byId('status-agents').querySelector('span').textContent === '1' &&
      byId('agent-activity-boards').textContent.includes('Обсуждение задачи · ' + taskInSheet.id) &&
      frame.runningTasks.length === 0`,
      "discussion has stop and a separate role in the total count without an executor");
    await evaluate(`new Promise(resolve => setTimeout(resolve, 200))`);
    window.setSize(850, 961);
    await capture('task-discussion.png');
    await evaluate(`
      frame.replyingTasks = [];
      frame.activeAgents = { total: 0, details: [] };
      taskInSheet.status = 'done';
      showTask();
      renderActiveAgents();
    `);
    await check(`!!composerForm() && !!composerForm().querySelector('.chat-send .codicon-arrow-up') &&
      byId('status-agents').querySelector('span').textContent === '0'`,
      "finished discussion clears the count and a completed card keeps its composer");
    await evaluate(`taskInSheet.status = 'cancelled'; showTask()`);
    await check(`!!composerForm() && !!composerForm().querySelector('.chat-send .codicon-arrow-up')`,
      "cancelled card keeps discussion available");
    console.log("Executor composer Chromium checks passed: 10");
    return;
  }
  await check(`savedLog?.matches('.chat-run:not([hidden])') && !savedLog.querySelector('.chat-work') &&
    savedLog.querySelector('.chat-author').textContent.includes('#5')`, "saved executor history opens as its own timeline");
  await check(`savedLog.lastElementChild.matches('[data-item="message:final"]') &&
    savedLog.lastElementChild.textContent.includes('Готово.')`, "final answer is visible after the saved actions");
  await check(`(() => {
    const comments = [...taskDialogue.querySelectorAll('.chat-entry[data-actor]')];
    const executor = comments.find(entry => entry.textContent.includes('ReadNodePath()'));
    const manager = comments.find(entry => entry.dataset.actor === 'manager');
    const feedback = log.querySelector('[data-chat-anchor="review-decision:000000000004"]');
    return executor?.textContent.includes('ReadNodePath()') &&
      manager?.querySelector('strong')?.textContent === 'CPU' &&
      manager.querySelector('h3')?.textContent === 'Дальше' &&
      manager.querySelector('code')?.textContent === 'Node.IsReady' &&
      executor.compareDocumentPosition(manager) === Node.DOCUMENT_POSITION_FOLLOWING &&
      feedback?.textContent.includes('независимый тест') &&
      feedback.compareDocumentPosition(savedLog) === Node.DOCUMENT_POSITION_FOLLOWING;
  })()`, "legacy comments stay in Dialogue and review feedback precedes saved executor work");
  await check(`(() => {
    const manager = element('div', undefined, 'chat-run');
    const question = { id: 'T-0005', sequence: 21, actor: 'agent', text: 'Можно повторить проверку без GPU?' };
    const decision = { id: 'T-0005', sequence: 22, actor: 'manager', text: 'Да, сначала проверь **CPU**. Сверь src/Core/Foo.cs:25 и Node.IsReady.' };
    const updates = [
      { ...action('inbox', 'mcpToolCall'), messages: [question], messagesOnly: true },
      action('callback', 'agentMessage', '', 'completed', 'Уточню условия проверки.'),
      { ...action('send', 'mcpToolCall'), messages: [decision], messagesOnly: true },
      { ...action('repeat', 'mcpToolCall'), messages: [question], messagesOnly: true },
      { ...action('final', 'agentMessage', '', 'completed', 'Условия переданы. Node.IsReady сверён.'), phase: 'final_answer' }
    ];
    renderRunActivity(manager, updates, true);
    const [inbound, work, outbound, final] = manager.children;
    log.append(manager);
    const styled = [inbound, outbound].every(entry => getComputedStyle(entry).borderTopLeftRadius === '10px');
    manager.remove();
    if (manager.children.length !== 4 || !inbound.querySelector('.chat-coordination-header').textContent.includes('Исполнитель → Менеджер') ||
        !work.matches('.chat-work:not([open])') || !outbound.querySelector('.chat-coordination-header').textContent.includes('Менеджер → Исполнитель') ||
        outbound.querySelector('button').textContent !== 'T-0005' || outbound.querySelector('strong').textContent !== 'CPU' ||
        !styled ||
        !outbound.querySelector('a[href="src/Core/Foo.cs:25"]') || !final.matches('.chat-run-final') ||
        final.querySelector('code')?.textContent !== 'Node.IsReady') return false;
    renderRunActivity(manager, updates, false, undefined, undefined, { seenMessages: new Set(['T-0005/21']) });
    return manager.querySelectorAll('.chat-coordination').length === 1;
  })()`, "manager chat shows both directions next to the folded work and suppresses duplicate inbox reads");
  await check(`(() => {
    const manager = element('div', undefined, 'chat-run');
    const returned = { id: 'T-0027', sequence: 44, actor: 'reviewer', kind: 'request-changes',
      text: '[P2] Критерий 1: Уточни правила записи.\\n\\n[P3] Критерий 2: Проверь null.' };
    renderRunActivity(manager, ['inbox', 'wait'].map(id => ({
      ...action(id, 'mcpToolCall'), messages: [returned], messagesOnly: true,
    })), true);
    const rows = manager.querySelectorAll(':scope > .chat-coordination');
    log.append(manager);
    const styled = rows.length === 1 && getComputedStyle(rows[0]).borderTopLeftRadius === '10px';
    manager.remove();
    return rows.length === 1 && rows[0].querySelector('.chat-coordination-header').textContent.includes('Ревьюер → Менеджер') &&
      rows[0].querySelector('.chat-review-status')?.textContent === 'Возврат на доработку' &&
      rows[0].querySelector('button').textContent === 'T-0027' &&
      styled &&
      rows[0].querySelectorAll('.chat-review-finding').length === 2 &&
      rows[0].querySelector('.chat-review-priority').textContent === 'P2' &&
      rows[0].querySelector('.chat-review-finding p').textContent === 'Уточни правила записи.';
  })()`, "manager chat shows the reviewer return and findings once");
  await check(`(async () => {
    const run = element('div', undefined, 'chat-run');
    const tick = String.fromCharCode(96);
    const command = "& 'C:\\\\Test folder\\\\run.ps1'";
    const text = 'Запуск из PowerShell: ' + tick + command + tick + '. Скрипт вызывает ' +
      tick + 'dotnet Test.dll' + tick + ' для проверки.';
    renderRunActivity(run, [{ ...action('inbox-command', 'mcpToolCall'), messagesOnly: true,
      messages: [{ id: 'T-0005', sequence: 31, actor: 'agent', text }] }]);
    const message = run.querySelector('.chat-coordination .chat-text');
    const pre = message.querySelector('pre');
    if (pre?.querySelector('code').textContent !== command || message.querySelectorAll('pre').length !== 1 ||
        message.querySelector('p:last-child code')?.textContent !== 'dotnet Test.dll') return false;
    const multiline = 'if ($true) {\\n  ' + command + '\\n}\\n';
    const sample = chatText(tick.repeat(3) + 'powershell\\n' + multiline + tick.repeat(3), {});
    const copied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => copied.push(value) } });
    try {
      const buttons = [message, sample].map(block => block.querySelector('.chat-code-copy'));
      buttons.forEach(button => button.click());
      await new Promise(resolve => setTimeout(resolve, 0));
      return copied.length === 2 && copied[0] === command && copied[1] === multiline &&
        buttons.every(button => button.getAttribute('aria-label').startsWith('Скопировано.'));
    } finally { delete navigator.clipboard; }
  })()`, "runnable coordination commands and fenced examples copy verbatim as separate blocks");
  await check(`(async () => {
    const commit = 'bc68941b378733bf3fd03ef354fe2fa0d0539659';
    const logHash = '0a6685dffa7687afd0ae7e3c5d08ffaae4e158000442cc388742397126fa26e2';
    const diaryHash = 'a7a8e84224e43cdda6b4501014c5661b867b7e5136ffc855816a0126379d5aaf';
    const path = '.tasks/qa/T-0045/main-bc68941b-gates.log';
    const text = 'На ' + commit + ' прошли Release и сверка API. SHA main совпал. Журнал ' + path +
      ', SHA-256 ' + logHash + '. Дневник T-0046 сохранён в 2026-11-15.md, SHA-256 ' + diaryHash + '.';
    const run = element('div', undefined, 'chat-run');
    renderRunActivity(run, [{ ...action('inbox-evidence', 'mcpToolCall'), messagesOnly: true,
      messages: [{ id: 'T-0045', sequence: 45, actor: 'agent', text }] }]);
    const body = run.querySelector('.chat-coordination .chat-text');
    const [summary, report, diary] = body.querySelectorAll(':scope > p');
    const digests = [...body.querySelectorAll('.chat-digest')];
    const expected = [commit, logHash, diaryHash];
    const logLink = report?.querySelector('a');
    if (!summary?.textContent.endsWith('SHA main совпал. ') ||
        logLink?.getAttribute('href') !== path || logLink.textContent !== 'main-bc68941b-gates.log' ||
        diary?.querySelector('a:not(.chat-task-reference)')?.textContent !== '2026-11-15.md' || digests.length !== 3 ||
        !digests.every((button, i) => button.title === expected[i] && button.textContent === (i === 0 ? expected[i].slice(0, 7) : expected[i]))) return false;
    const tick = String.fromCharCode(96);
    const fenced = chatText(tick.repeat(3) + '\\n' + logHash + '\\n' + tick.repeat(3), { coordination: true });
    if (fenced.querySelector('pre code')?.textContent !== logHash + '\\n' || fenced.querySelector('.chat-digest')) return false;
    if (chatText(text, {}).querySelectorAll('.chat-digest').length !== 3) return false;
    const copied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => copied.push(value) } });
    try {
      digests.forEach(button => button.click());
      await new Promise(resolve => setTimeout(resolve, 0));
      return copied.length === 3 && copied.every((value, i) => value === expected[i]) &&
        digests.every(button => button.querySelector('.codicon-check'));
    } finally { delete navigator.clipboard; }
  })()`, "coordination evidence separates the summary and reports, with links and full hashes on copy");
  await evaluate(`
    window.foldOpenedLinks = [];
    window.foldOriginalOpenLink = api.openLink;
    api.openLink = async href => { foldOpenedLinks.push(href); };
    window.foldFixture = chatText('Введение.\\n\\n### [**Технические** *детали*](https://example.com/report?a=1&b=2)\\n\\nТело.\\n\\n#### Вложенный раздел\\n\\nПродолжение.\\n\\n### Дальше\\n\\nСледующий раздел.', { agent: true });
    window.foldDialog = element('dialog');
    foldDialog.style.width = '600px';
    foldDialog.append(foldFixture);
    document.body.append(foldDialog);
    foldDialog.showModal();
    window.foldDetails = foldFixture.querySelector('details');
    window.foldSummary = foldDetails.querySelector('summary');
  `);
  await check(`foldSummary.querySelector('a')?.getAttribute('href') === 'https://example.com/report?a=1&b=2' &&
    !!foldSummary.querySelector('strong') && !!foldSummary.querySelector('em')`,
    "folded heading retains the full link and safe inline markup");
  await check(`!foldDetails.open && foldDetails.querySelector('.chat-report-body').textContent.includes('Продолжение.') &&
    foldDetails.nextElementSibling.textContent === 'Дальше' && !foldDetails.textContent.includes('Следующий раздел.')`,
    "folding retains nested content and stops before the next peer heading");
  const foldClick = async selector => {
    const point = await evaluate(`(() => { const el = ${selector}; el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
    window.webContents.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
    window.webContents.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 });
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  };
  await foldClick("foldSummary.querySelector('a')");
  await check(`foldOpenedLinks.length === 1 && foldOpenedLinks[0] === 'https://example.com/report?a=1&b=2' && !foldDetails.open`,
    "mouse activation opens the full URL through the shared handler without toggling details");
  await evaluate("foldSummary.querySelector('a').focus()");
  const foldKey = async keyCode => {
    window.webContents.sendInputEvent({ type: "keyDown", keyCode });
    window.webContents.sendInputEvent({ type: "char", keyCode: keyCode === "Enter" ? "\r" : " " });
    window.webContents.sendInputEvent({ type: "keyUp", keyCode });
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  };
  await foldKey("Enter");
  await check("foldOpenedLinks.length === 2 && !foldDetails.open", "Enter on the link opens its URL and leaves details closed");
  await evaluate("foldSummary.focus()");
  await foldKey("Enter");
  await check("foldDetails.open && document.activeElement === foldSummary", "Enter on summary expands native details");
  await foldKey("Space");
  await check("!foldDetails.open", "Space on summary collapses native details");
  await foldClick("foldSummary");
  await check("foldDetails.open", "mouse activation of summary expands native details");
  await check(`(() => {
    const tick = String.fromCharCode(96);
    const code = chatText('Введение.\\n\\n### Технические ' + tick + 'детали' + tick + '\\n\\nТело.', { agent: true });
    const bad = chatText('Введение.\\n\\n### [Технические детали](javascript:alert(1))\\n\\nТело.', { agent: true });
    const raw = chatText('Введение.\\n\\n### Технические детали\\n\\n<script>alert(1)</script>', { agent: true });
    const first = chatText('### Технические детали\\n\\nТело.', { agent: true });
    const empty = chatText('Введение.\\n\\n### Технические детали', { agent: true });
    return code.querySelector('summary code')?.textContent === 'детали' && !bad.querySelector('a') &&
      !raw.querySelector('script') && !first.querySelector('details') && !empty.querySelector('details');
  })()`, "inline code survives; URL and raw HTML restrictions and folding eligibility remain intact");
  await evaluate("foldDialog.close(); foldDialog.remove(); api.openLink = foldOriginalOpenLink");
  console.log("Folded heading link, markup, boundaries, mouse, keyboard and safety checks passed");
  await check(`(() => {
    const tick = String.fromCharCode(96);
    const text = 'Полный прогон остановился до проверки интерфейса из-за ошибки кодировки. Целевые проверки прошли.\\n\\n' +
      '### Технические детали\\n\\n' + tick.repeat(3) + 'text\\nSystem.ArgumentException: cp1251\\n' + tick.repeat(3) +
      '\\n\\nЖурнал .tasks/qa/T-0049/GREEN-full.log.\\n\\n### Дальше\\n\\nНазначить исполнителя на исправление кодировки.';
    const run = element('div', undefined, 'chat-run');
    const updates = [{ ...action('inbox-report', 'mcpToolCall'), messagesOnly: true,
      messages: [{ id: 'T-0049', sequence: 49, actor: 'agent', text }] }];
    renderRunActivity(run, updates);
    const body = run.querySelector('.chat-coordination .chat-text');
    const details = body.querySelector('details');
    if (!details || details.open || !body.firstElementChild.textContent.includes('Целевые проверки прошли') ||
        !details.nextElementSibling?.textContent.includes('Дальше')) return false;
    details.querySelector('summary').click();
    renderRunActivity(run, updates);
    return details.open && details.querySelector('pre code').textContent === 'System.ArgumentException: cp1251\\n' &&
      !!details.querySelector('.chat-code-copy') && !!details.querySelector('a[href=".tasks/qa/T-0049/GREEN-full.log"]') &&
      run.querySelector('.chat-report-details').open &&
      !chatText(text, { agent: true, source: 'report.md' }).querySelector('.chat-report-details');
  })()`, "coordination shows the outcome and next action with optional technical evidence");
  await check(`(() => {
    const manager = element('div', undefined, 'chat-run');
    const updates = [
      action('manager-note', 'agentMessage', '', 'completed', 'Проверяю задачу.'),
      { ...action('unblock', 'dynamicToolCall', 'task_unblock'),
        taskChanges: [{ id: 'T-0002', title: 'Удалить старый taskboard', action: 'unblock' }] },
      action('review', 'mcpToolCall', 'ai_taskboard / task_review'),
      { ...action('accept', 'mcpToolCall', 'ai_taskboard / task_accept'),
        taskChanges: [{ id: 'T-0002', title: 'Удалить старый taskboard', action: 'accept' }] },
      { ...action('start', 'mcpToolCall', 'ai_taskboard / task_start'),
        taskChanges: [{ id: 'T-0003', title: 'Следующая задача', action: 'start' }] },
      { ...action('manager-final', 'agentMessage', '', 'completed', 'Задача закрыта.'), phase: 'final_answer' }
    ];
    renderRunActivity(manager, updates);
    const statusRows = () => [...manager.querySelectorAll(':scope > .chat-run-item > summary')].map(row => row.textContent);
    if (!statusRows()[0]?.includes('Задача разблокирована T-0002') ||
        !statusRows()[2]?.includes('Задача принята T-0002')) return false;
    renderRunActivity(manager, updates, true);
    return !!manager.querySelector('.chat-work:not([open]) [data-item="item:review"]') &&
      statusRows()[1]?.includes('Задача принята T-0002') && statusRows()[2]?.includes('Задача запущена T-0003') &&
      manager.lastElementChild.matches('.chat-run-final');
  })()`, "confirmed status events stay visible and ordered even with the tool chronology collapsed");
  await check(`(() => { const times = [...taskDialogue.querySelectorAll('.chat-entry > time'), ...log.querySelectorAll('.chat-entry > time')];
    return times.length > 2 && times.every(time => time.dateTime && /^\\d{2}:\\d{2}$/.test(time.textContent) && time.title === time.getAttribute('aria-label')) && !!taskDialogue.querySelector('.chat-day');
  })()`, 'task messages use compact accessible times and preserve date dividers');
  await check(`!log.textContent.includes('Проверяю оформление обсуждения.')`, "separate discussion commentary stays out of executor work");
  await check(`getComputedStyle(log).backgroundColor !== getComputedStyle(body).backgroundColor`, "chat restores its distinct theme background");
  await check(`['cmd-1', 'cmd-2', 'search', 'image', 'failed', 'running']
    .every(id => row(id)?.matches('details:not([open])'))`, "saved operations have individual closed details");
  await check(`!row('cmd-1').querySelector('pre')`, "closed operations defer rendering long output");
  await evaluate(`row('cmd-1').querySelector('summary').click()`);
  await waitFor("row('cmd-1').querySelector('.chat-run-command')", "opening the saved command loads its details");
  await check(`row('cmd-1').querySelector('.chat-run-command').textContent === longCommand`, "full long command is retained");
  await check(`row('failed').dataset.state === 'failed' && row('running').dataset.state === 'running'`, "the timeline marks failed and running operations");
  await check(`!!row('image').querySelector('.codicon-files')`, "image operations have their own icon");
  await evaluate(`row('unknown').open = true`);
  await waitFor("row('unknown').querySelector('pre')", "opening the saved tool loads its output");
  await check(`row('unknown').querySelector('script') === null && row('unknown').querySelector('pre').textContent.includes('<script>')`,
    "tool payloads are rendered as text");
  await check(`row('error').textContent === 'Provider disconnected' && row('truncated').textContent.includes('журнал')`,
    "errors and truncation notices remain visible");
  await evaluate(`
    row('unknown').open = false;
    row('cmd-1').open = false;
    const showActions = () => {
      log.scrollTop += row('cmd-1').getBoundingClientRect().top - log.getBoundingClientRect().top - 12;
    };
  `);
  for (const theme of ["dark", "light"]) {
    nativeTheme.themeSource = theme;
    for (const width of [850, 390]) {
      window.setSize(width, 960);
      await evaluate(`showActions()`);
      await check(`log.scrollWidth <= log.clientWidth + 1 && body.scrollWidth <= body.clientWidth + 1`,
        `${theme} at ${width}px has no horizontal overflow`);
      await check(`!row('cmd-1').open && row('cmd-1').querySelector('summary').getBoundingClientRect().height <= ${width > 480 ? 34 : 64}`,
        `${theme} at ${width}px keeps command summaries compact`);
      await capture(`chat-${theme}-${width}.png`);
    }
  }
  window.setSize(850, 960);
  nativeTheme.themeSource = "dark";
  await evaluate(`
    row('cmd-1').open = true;
    showActions();
  `);
  await check(`log.scrollWidth <= log.clientWidth + 1 && row('cmd-1').querySelector('pre').scrollHeight > 0`,
    "expanded long commands stay inside the log");
  await capture("chat-expanded.png");
  // Open the actual attachment tile, using the existing viewer and supplied reference images.
  await evaluate(`showTaskChatView('dialogue'); taskDialogue.scrollTop = 0; taskDialogue.querySelector('.chat-attachment').click()`);
  await check(`document.querySelector('.image-preview').open`, "clicking an attachment opens image preview");
  await evaluate(`new Promise(resolve => { const poll = () => document.querySelector('.image-preview-stage img:not([hidden])') ? resolve() : requestAnimationFrame(poll); poll(); })`);
  await check(`document.querySelector('.image-preview-stage img').naturalWidth > 0 &&
    document.querySelector('.image-preview-stage img').src === window.testImages[0]`, "reference image decodes in the viewer");
  await capture("chat-image-preview.png");
  for (let index = 1; index < images.length; index++) {
    await evaluate(`document.querySelector('.image-preview').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    await evaluate(`new Promise(resolve => { const poll = () => document.querySelector('.image-preview-header strong').textContent === 'reference-${index}.png' ? resolve() : requestAnimationFrame(poll); poll(); })`);
    await check(`document.querySelector('.image-preview-stage img').src === window.testImages[${index}]`, "reference images can be navigated in order");
  }
  await evaluate(`
    document.querySelector('.image-preview').close();
    localization.select("en");
    refreshLocalizedBindings();
  `);
  await check(`savedLog.querySelector('.chat-author').textContent.includes('Executor')`, "English work author is available");
  await evaluate(`
    const discussionUpdate = { project: 'fixture', id: 'T-0032', type: 'discussion' };
    updateChat({ ...discussionUpdate, items: [
      action('discussion-intro', 'agentMessage', '', 'inProgress', 'Live discussion update'),
    ] });
    body.querySelector('.task-chat').updateDiscussion();
  `);
  await check(`taskDialogue.querySelector('.chat-turn').textContent.includes('Live discussion update') &&
    !log.textContent.includes('Live discussion update')`,
    "an independent pending discussion stays out of executor Work");
  await evaluate(`
    updateChat(discussionUpdate);
    body.querySelector('.task-chat').updateDiscussion();
    showTaskChatView('work');
    const liveComment = { ...activity[0], id: 'live-intro' };
    const liveCommand = { ...activity[1], id: 'live-command' };
    body.querySelector('.task-chat').updateRun([liveComment, liveCommand]);
    const liveCommandRow = () => live()?.querySelector('[data-item="item:live-command"]');
  `);
  await check(`Boolean(liveCommandRow())`, "live executor command appears in Work");
  await evaluate(`
    liveCommandRow().open = true;
    liveCommandRow().querySelector('summary').focus();
    body.querySelector('.task-chat').updateRun([liveComment, { ...liveCommand, text: 'Updated output' }]);
  `);
  await check(`!live().hidden && live().textContent.includes('Проверяю карточку') && liveCommandRow().open &&
    liveCommandRow().querySelector('.chat-run-output').textContent === 'Updated output' &&
    document.activeElement === liveCommandRow().querySelector('summary')`,
    "live updates retain disclosure, keyboard focus and fresh output");
  await evaluate(`
    updateChat({ project: 'fixture', id: 'T-0032', type: 'run', items: [] });
    body.replaceChildren(taskChat(structuredClone(taskInSheet)));
  `);
  await check(`(() => {
    const reopened = body.querySelector('[data-chat-anchor="run:000000000005"]');
    return Boolean(reopened?.querySelector('[data-item="item:cmd-1"]')) &&
      reopened.querySelector('[data-item="message:final"]')?.textContent.includes('Готово.') &&
      body.querySelector('.chat-run-live').hidden;
  })()`, "reopening preserves saved actions and final reply with an empty live log");
  console.log("T-0032 saved actions, final response, legacy comments, and reopening passed");

  // Native imageView results, including old saved JSON, use the same viewer as attachments.
  await evaluate(`
    const imageReads = [], imageSaves = [];
    localization.select("ru");
    api.runImagePreview = async (_task, path) => {
      imageReads.push(path);
      if (path === 'missing.png') return null;
      if (path === 'corrupt.png') return 'data:image/png;base64,bm90IGFuIGltYWdl';
      return window.testImages[Number(path.match(/viewed-(\\d+)/)[1])];
    };
    api.saveRunImage = async (_task, path) => { imageSaves.push(path); return { ok: true }; };
    const viewedImages = [...window.testImages.map((_, index) => 'viewed-' + index + '.png'), 'missing.png', 'corrupt.png']
      .map((path, index) => ({ id: 'view-' + index, type: 'imageView', title: '', status: 'completed',
        text: JSON.stringify({ path, startedAtMs: 1, completedAtMs: 1 }) }));
    taskInSheet.history = [{ at: '2026-11-12T15:00:00Z', actor: 'agent', action: 'run-log', run: viewedImages }];
    body.replaceChildren(taskChat(taskInSheet));
    showTaskChatView('work');
    const imageLog = body.querySelector('.task-work');
    const imageWork = imageLog.querySelector('.chat-run:not(.chat-run-live)');
    imageLog.scrollTop = 0;
  `);
  await waitFor(`imageWork.querySelectorAll('.has-preview img').length === window.testImages.length &&
    [...imageWork.querySelectorAll('.chat-attachment span')].filter(node => node.textContent.includes('недоступно')).length === 2`,
    "saved image thumbnails and unavailable states load");
  await check(`imageWork.querySelector('.chat-run-images img')?.naturalWidth > 0`,
    "saved image views show decoded thumbnails");
  await check(`imageWork.querySelectorAll('.chat-run-images').length === viewedImages.length`, "every viewed image has its own tile");
  await check(`imageWork.textContent.includes('Изображение недоступно: missing.png') && imageWork.textContent.includes('Изображение недоступно: corrupt.png')`, "missing and corrupt image files have readable fallbacks");
  for (const theme of ['dark', 'light']) {
    nativeTheme.themeSource = theme;
    for (const width of [850, 390]) {
      window.setSize(width, 960);
      await check(`imageLog.scrollWidth <= imageLog.clientWidth + 1 && body.scrollWidth <= body.clientWidth + 1`, `image thumbnails fit ${theme} at ${width}px`);
      await capture(`image-views-${theme}-${width}.png`);
    }
  }
  window.setSize(850, 960);
  nativeTheme.themeSource = 'dark';
  await evaluate(`imageWork.querySelector('.chat-attachment').click()`);
  await waitFor(`document.querySelector('.image-preview-stage img')?.naturalWidth > 0`, "saved image opens in the viewer");
  await check(`document.querySelector('.image-preview').open && document.querySelector('.image-preview-stage img').src === window.testImages[0]`, "clicking a viewed image opens the enlarged viewer");
  await capture('image-view-enlarged.png');
  await evaluate(`document.querySelector('[aria-label="Zoom in"], [aria-label="Увеличить"]').click()`);
  await check(`parseInt(document.querySelector('.image-preview-toolbar output').value) > 0`, "viewed images can be zoomed");
  for (let index = 1; index < images.length; index++) {
    await evaluate(`document.querySelector('.image-preview').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    await waitFor(`document.querySelector('.image-preview-header strong').textContent === 'viewed-${index}.png'`,
      `viewer advances to image ${index}`);
    await check(`document.querySelector('.image-preview-stage img').src === window.testImages[${index}]`, "all viewed images can be navigated in order");
  }
  await evaluate(`document.querySelector('.image-preview').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
  await waitFor(`document.querySelector('.image-preview-status').textContent.includes('missing.png')`,
    "viewer reports the missing next image");
  await check(`document.querySelector('.image-preview-stage img').src === window.testImages[${images.length - 1}]`, "an unavailable next view retains the current image");
  await evaluate(`[...document.querySelectorAll('.image-preview button')].find(node => ['Save', 'Сохранить'].includes(node.textContent)).click()`);
  await check(`imageSaves.at(-1) === 'viewed-${images.length - 1}.png'`, "saving targets the visible image");
  await evaluate(`document.querySelector('.image-preview').close();
    body.replaceChildren(taskChat(taskInSheet));
    const restoredImages = body.querySelector('.task-work .chat-run:not(.chat-run-live)');
    const liveImageItems = viewedImages.map(item => ({ ...item, id: 'live-' + item.id }));
    body.querySelector('.task-chat').updateRun(liveImageItems);
    const liveImages = body.querySelector('.chat-run-live');
  `);
  await check(`restoredImages.querySelectorAll('.chat-run-images').length === viewedImages.length &&
    liveImages.querySelectorAll('.chat-run-images').length === viewedImages.length`, "reopening and live updates both retain every viewed image");
  // Finish the initial lazy reads before counting reads caused by refreshing the live run.
  await evaluate(`
    const initialImageTiles = [...restoredImages.querySelectorAll('.chat-run-images .chat-attachment'),
      ...liveImages.querySelectorAll('.chat-run-images .chat-attachment')];
  `);
  for (let index = 0; index < 2 * (images.length + 2); index++) {
    await evaluate(`initialImageTiles[${index}].scrollIntoView({ block: 'nearest' })`);
    await waitFor(`initialImageTiles[${index}].classList.contains('has-preview') ||
      initialImageTiles[${index}].querySelector('span').textContent.startsWith(t('ui.image_unavailable_024abc1d'))`,
      "initial rendered image " + index + " finishes loading");
  }
  await evaluate(`
    const retainedImageTile = liveImages.querySelector('.chat-attachment');
    retainedImageTile.focus();
    const readsBeforeUpdate = imageReads.slice();
    body.querySelector('.task-chat').updateRun(liveImageItems.map(item => ({ ...item })));
  `);
  await check(`liveImages.querySelector('.chat-attachment') === retainedImageTile`, "stream updates retain image tiles");
  await check(`document.activeElement === retainedImageTile`, "stream updates retain image keyboard focus");
  await assert.deepEqual(await evaluate('imageReads'), await evaluate('readsBeforeUpdate'),
    "stream updates do not repeat image reads");

  await evaluate(`
    window.markdownReads = [];
    api.readMarkdown = async (id, link, source) => {
      markdownReads.push({ id, link, source });
      if (link.endsWith('/verification.txt')) return { ok: true, data: {
        name: 'verification.txt', path: 'G:/Projects/2026/Electron2D/.tasks/qa/T-0018/verification.txt',
        text: '**Итог**\\n<script>window.unsafe = true</script>' } };
      if (link.includes('missing.md')) return { ok: false, error: { code: 'MARKDOWN_UNAVAILABLE', message: 'Документ недоступен' } };
      if (link === 'next.md') return { ok: true, data: { name: 'next.md', path: 'G:/AI Taskboard/docs/next.md', text: '# Следующий документ' } };
      return { ok: true, data: { name: 'diagnostic report.md', path: 'G:/AI Taskboard/docs/diagnostic report.md',
        text: '# Диагностика\\n\\n**Файл открыт.**\\n\\n[Следующий](next.md)\\n\\n<script>window.unsafe = true</script>' } };
    };
    const mdLink = '[Подробная диагностика](<G:/Projects/2026/AI Taskboard/.tasks/worktrees/T-0051/docs/codex-project-placement.md>)';
    taskInSheet.history.push({ at: '2026-11-12T13:05:00Z', action: 'chat', actor: 'agent', text: mdLink,
      chat: { model: 'test', effort: 'high' } });
    body.replaceChildren();
    section('Описание', mdLink);
    body.append(taskChat(taskInSheet));
    showTaskChatView('dialogue');
    const descriptionLink = body.querySelector('.sheet-section a');
    const chatLink = [...body.querySelectorAll('.chat-entry a')].find(node => node.textContent === 'Подробная диагностика');
    const waitMarkdown = selector => new Promise((resolve, reject) => {
      const until = Date.now() + 5000;
      const poll = () => document.querySelector(selector) ? resolve() : Date.now() > until ? reject(new Error('Markdown preview timed out')) : requestAnimationFrame(poll);
      poll();
    });
  `);
  await check(`descriptionLink.textContent === 'Подробная диагностика' && chatLink.textContent === 'Подробная диагностика' && !descriptionLink.parentElement.textContent.includes('](')`, "description and agent chat show the caption without Markdown syntax");
  await capture("markdown-links.png");
  // User activation gives each nested native dialog its own close-request group.
  for (const origin of ["descriptionLink", "chatLink"]) {
    await evaluate(`${origin}.focus(); ${origin}.click(); waitMarkdown('.markdown-preview .chat-text h1')`, true);
    await check(`markdownReads.at(-1).id === taskInSheet.id && markdownReads.at(-1).link.includes('AI%20Taskboard') && document.querySelector('.markdown-preview .chat-text strong').textContent === 'Файл открыт.'`, "caption clicks route the encoded Windows path and task to the document reader");
    await check(`!window.unsafe && !document.querySelector('.markdown-preview script') && document.querySelector('.markdown-preview .chat-text').textContent.includes('<script>')`, "document HTML stays inert");
    if (origin === "descriptionLink") await capture("markdown-preview.png");
    await evaluate(`document.querySelector('.markdown-preview .chat-text a').focus(); document.querySelector('.markdown-preview .chat-text a').click(); waitMarkdown('.markdown-preview[aria-label="next.md"]')`, true);
    await check(`markdownReads.at(-1).source === 'G:/AI Taskboard/docs/diagnostic report.md' && document.querySelectorAll('.markdown-preview').length === 2`, "nested links use the current document path and retain its preview");
    if (!window.webContents.debugger.isAttached()) {
      window.webContents.debugger.attach("1.3");
      await window.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    }
    await window.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await window.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await evaluate(`new Promise((resolve, reject) => {
      const until = Date.now() + 5000;
      const poll = () => document.querySelectorAll('.markdown-preview').length === 1 ? resolve() : Date.now() > until ? reject(new Error('Escape left ' + document.querySelectorAll('.markdown-preview').length + ' previews')) : requestAnimationFrame(poll); poll();
    })`);
    await check(`document.querySelector('.markdown-preview').getAttribute('aria-label') === 'diagnostic report.md' && document.activeElement.textContent === 'Следующий'`, "Escape restores the previous preview and link focus");
    await evaluate(`document.querySelector('.markdown-preview .sheet-header button').click();
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    await check(`!document.querySelector('.markdown-preview') && sheet.open && document.activeElement === ${origin}`, "closing restores the task and originating link focus");
  }
  await evaluate(`body.append(chatText('[Недоступный файл](docs/missing.md)')); body.lastElementChild.querySelector('a').click(); waitMarkdown('.markdown-preview [role="status"]')`);
  await evaluate(`new Promise(resolve => { const poll = () => document.querySelector('.markdown-preview [role="status"]').textContent === 'Документ недоступен' ? resolve() : requestAnimationFrame(poll); poll(); })`);
  await check(`document.querySelector('.markdown-preview [role="status"]').textContent === 'Документ недоступен' && sheet.open`, "unavailable documents show an error and retain the task");
  await capture("markdown-unavailable.png");
  await evaluate(`document.querySelector('.markdown-preview').close()`);
  await evaluate(`
    body.append(chatText('[Отчёт](/G:/Projects/2026/Electron2D/.tasks/qa/T-0018/verification.txt)'));
    body.lastElementChild.querySelector('a').click();
    waitMarkdown('.markdown-preview pre');
  `);
  await check(`markdownReads.at(-1).link.startsWith('/G:/') && markdownReads.at(-1).id === taskInSheet.id &&
    document.querySelector('.markdown-preview pre').textContent.includes('**Итог**') &&
    !document.querySelector('.markdown-preview script') && !window.unsafe`,
    "Windows report links open in chat with literal text and inert HTML");
  await evaluate(`document.querySelector('.markdown-preview').close()`);

  // Exercise real filesystem reads after a DOM click, including live/saved manager renders.
  await evaluate(`
    const mockMarkdownReader = api.readMarkdown;
    api.readMarkdown = window.readSourceFixture;
    body.replaceChildren();
    const cssExample = '[styles.css](src/desktop/styles.css:582)';
    for (const saved of [false, true]) {
      const run = element('div', undefined, 'chat-run');
      renderRunActivity(run, [{ id: 'css-message', type: 'agentMessage', status: saved ? 'completed' : 'inProgress',
        phase: 'final_answer', text: cssExample }], saved, undefined, undefined, { dialogue: true });
      body.append(run);
    }
    for (const context of [{}, { agent: true }, { coordination: true }, { source: ${JSON.stringify(join(root, "README.md"))} }]) {
      body.append(chatText(cssExample, context));
    }
    const sourceOrigins = [...body.querySelectorAll('a')];
  `);
  assert.equal(await evaluate("sourceOrigins.length"), 6);
  for (let i = 0; i < 6; i++) {
    await evaluate(`sourceOrigins[${i}].focus(); sourceOrigins[${i}].click(); waitMarkdown('.markdown-preview .source-line')`, true);
    await check(`document.querySelector('.markdown-preview h2').textContent === 'styles.css:582' &&
      document.querySelector('.markdown-preview mark').textContent === document.querySelector('.markdown-preview pre').textContent.split('\\n')[581] &&
      !document.querySelector('.markdown-preview textarea, .markdown-preview [contenteditable], .markdown-preview script') &&
      sourceOrigins[${i}].textContent === 'styles.css'`, "CSS click reads the real file and selects line 582 as read-only text");
    if (i === 0) await capture("css-source-preview.png");
    await evaluate("document.querySelector('.markdown-preview').close(); new Promise(resolve => requestAnimationFrame(resolve))");
  }
  await evaluate(`body.append(chatText('[missing](src/desktop/missing.css:582)'));
    body.lastElementChild.querySelector('a').click();
    new Promise(resolve => { const poll = () => document.querySelector('.markdown-preview [role="status"]')?.textContent.includes('Проверьте путь') ? resolve() : requestAnimationFrame(poll); poll(); })`);
  await check(`document.querySelector('.markdown-preview [role="status"]').textContent.includes('права доступа')`, "missing CSS shows a readable error");
  await evaluate(`document.querySelector('.markdown-preview').close(); api.readMarkdown = mockMarkdownReader; void 0;`);
  console.log("Source links Chromium checks passed: native scripts, six CSS surfaces, real reader, line 582, missing file; task/hash regressions passed");
  if (process.argv.includes("--source-links-only")) return;

  await evaluate(`
    sheetKind = 'task';
    frame.runningTasks = [];
    frame.runActivity = {};
    taskInSheet.history = [];
    taskInSheet.attachments = [];
    chatDrafts.clear();
    window.sentMessages = [];
    window.pendingReplies = [];
    window.stopCalls = 0;
    const originalShowTask = showTask;
    const composerPanel = byId('task-side');
    composerPanel.hidden = false;
    showTask = async () => {
      composerPanel.replaceChildren(taskChat(taskInSheet));
    };
    api.chatSend = async (_id, request) => {
      window.sentMessages.push(request.text);
      taskInSheet.history.push({ at: new Date().toISOString(), action: 'chat', actor: 'user', text: request.text,
        chat: { model: request.model, effort: request.effort, files: [], requestId: request.requestId } });
      updateChat({ project: 'fixture', id: taskInSheet.id, type: 'saved', requestId: request.requestId });
      if (window.sentMessages.length === 1) return new Promise(resolve => window.pendingReplies.push(resolve));
      return { saved: true, result: { ok: true, data: taskInSheet } };
    };
    api.chatStop = async () => {
      window.stopCalls++;
      window.pendingReplies.splice(0).forEach(resolve => resolve({ saved: true, result: { ok: true, data: taskInSheet } }));
      return { ok: true };
    };
    composerPanel.replaceChildren(taskChat(taskInSheet));
    window.typeMessage = text => {
      const input = composerPanel.querySelector('#task-chat-input');
      input.value = text;
      input.dispatchEvent(new Event('input'));
    };
    void 0;
  `);
  await check(`!!composerPanel.querySelector('.chat-send .codicon-arrow-up') && composerPanel.querySelector('.chat-send').disabled && !composerPanel.querySelector('.chat-send').textContent`, "idle composer uses an accessible send arrow");
  await evaluate(`window.typeMessage('Первое сообщение'); composerPanel.querySelector('.chat-composer').requestSubmit()`);
  await check(`composerPanel.querySelector('.chat-log').textContent.includes('Первое сообщение') && !!composerPanel.querySelector('.chat-send .codicon-stop-circle') && !composerPanel.querySelector('.chat-send').disabled`, "saved message is visible and empty input switches to stop before the reply");
  await capture('chat-stop-thinking.png');
  await evaluate(`window.typeMessage('Новые данные во время размышления')`);
  await check(`!!composerPanel.querySelector('.chat-send .codicon-arrow-up') && !composerPanel.querySelector('.chat-send').disabled`, "typing during a reply switches stop to enabled send");
  await capture('chat-play-steering.png');
  await evaluate(`composerPanel.querySelector('#task-chat-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await check(`window.sentMessages.length === 2 && window.pendingReplies.length === 1 && composerPanel.querySelector('.chat-log').textContent.includes('Новые данные во время размышления') && composerPanel.querySelector('#task-chat-input').value === '' && !!composerPanel.querySelector('.chat-send .codicon-stop-circle')`, "Enter sends new input immediately, shows it, and leaves the first reply running");
  await capture('chat-steering-saved.png');
  await evaluate(`composerPanel.querySelector('.chat-send').click()`);
  await check(`window.stopCalls === 1 && !!composerPanel.querySelector('.chat-send .codicon-arrow-up') && composerPanel.querySelector('.chat-send').disabled`, "stop interrupts the running reply and resets the composer");
  await evaluate(`
    frame.runningTasks = ['T-0032'];
    composerPanel.querySelector('.task-chat').syncAgentState();
  `);
  await check(`!!composerPanel.querySelector('.chat-send .codicon-stop-circle') && !composerPanel.querySelector('.chat-send').disabled`, "activity from another window enables stop without a local pending reply");
  await evaluate(`window.typeMessage('Сохранить черновик'); frame.runningTasks = []; composerPanel.querySelector('.task-chat').syncAgentState()`);
  await check(`composerPanel.querySelector('#task-chat-input').value === 'Сохранить черновик' && !!composerPanel.querySelector('.chat-send .codicon-arrow-up')`, "completion retains a new draft");
  await evaluate(`api.chatSend = async () => ({ saved: false, result: { ok: false, error: { message: 'Write failed' } } }); composerPanel.querySelector('.chat-composer').requestSubmit()`);
  await check(`composerPanel.querySelector('#task-chat-input').value === 'Сохранить черновик' && composerPanel.querySelector('.chat-status').textContent.includes('Write failed')`, "a save failure retains the draft and displays the error");
  await evaluate(`
    sheet.close();
    showTask = originalShowTask;
    localization.select("ru");
    const reviewFiles = ['bin/verification.json', 'qa/build.log', 'bin/build.log', 'bin/build.log', 'bin/check.ps1',
      'bin/hashes.sha256', 'bin/' + 'a'.repeat(300) + '.bin'].map((source, index) => ({
        source, sha256: String(index).repeat(64),
      }));
    const taskWorktree = 'G:/Projects/2026/Electron2D/.tasks/worktrees/T-0008';
    const submittedCommit = 'a'.repeat(40);
    const acceptedCommit = 'b'.repeat(40);
    const reviewTask = { ...taskInSheet, id: 'T-0008', revision: 2, criteria: ['Пакет собран.'], artifacts: reviewFiles };
    const savedCommand = 'git diff --check; rg -n --glob **/bin/**/*.xml needle . - pass; no matches';
    const reportedResult = { summary: 'Пакет собран.', checks: [
      'dotnet build Electron2D.csproj -c Release - pass; 0 warnings, 0 errors',
      savedCommand,
      'Проверка экспорта — не пройдена; файл отсутствует.\\nКоманда: npm run export',
      'Проверка Windows — пропущена; доступна только сборка Linux.',
      'Проверен состав пакета вручную.',
    ], limitations: ['Приёмка macOS не выполнялась.'], artifactEvidence: [
      { stage: 'verify', output: 'Проверка сборки', kind: 'text', ...reviewFiles[3] },
    ] };
    api.command = async () => ({ ok: true, data: { revision: 2, target: 'main', mode: 'merge', submitted: '1234567890123',
      targetHead: '1234567890123', message: 'feat: add package', diff: '', result: reportedResult } });
    showReview(reviewTask).then(() => true);
  `);
  assert.deepEqual(await evaluate(`(() => {
    const checks = body.querySelector('.task-checks');
    const rows = [...checks.querySelectorAll('.task-check')];
    const initiallyClosed = !rows[1].open;
    rows[1].querySelector('summary').click();
    return { length: rows.length, build: rows[0].querySelector('.task-check-name').textContent,
      result: rows[0].querySelector('.task-check-status').textContent,
      note: rows[0].querySelector('.task-check-detail').textContent,
      command: rows[1].querySelector('pre').textContent === savedCommand,
      initiallyClosed, opened: rows[1].open && rows[1].querySelector('pre').getBoundingClientRect().height > 0,
      exportCommand: rows[2].querySelector('pre').textContent,
      failure: rows[2].querySelector('.task-check-status').dataset.outcome,
      skipped: rows[3].querySelector('.task-check-status').dataset.outcome,
      manual: rows[4].textContent.trim(), manualStatus: !!rows[4].querySelector('.task-check-status'),
      beforeForm: checks.compareDocumentPosition(body.querySelector('form')) === Node.DOCUMENT_POSITION_FOLLOWING };
  })()`), { length: 5, build: 'Сборка · Release', result: 'Пройдено', note: '0 warnings, 0 errors',
    command: true, initiallyClosed: true, opened: true, exportCommand: 'npm run export', failure: 'failed',
    skipped: 'skipped', manual: 'Проверен состав пакета вручную.', manualStatus: false, beforeForm: true },
  "review explains checks, preserves exact commands behind disclosures and shows explicit failures and skipped results");
  await check(`(() => {
    const files = body.querySelector('#task-review-files');
    const summary = files.querySelector('summary');
    return !files.open && summary.textContent.includes('Материалы проверки') && summary.textContent.includes('7 файлов') &&
      files.compareDocumentPosition(body.querySelector('form')) === Node.DOCUMENT_POSITION_FOLLOWING;
  })()`, "review offers a collapsed count of files before the acceptance form");
  await check(`[...body.querySelectorAll('.task-review-file')].filter(file =>
    file.textContent.includes('Проверка сборки')).map(file => file.title).join('') ===
    reviewFiles[3].source + '\\nSHA-256 ' + reviewFiles[3].sha256`,
  "review labels the exact version of a required stage artifact");
  await evaluate(`
    api.command = async () => ({ ok: true, data: { revision: 2, noChanges: true, result: reportedResult } });
    showReview(reviewTask).then(() => true);
  `);
  await check(`body.querySelectorAll('.task-check').length === 5 && !!body.querySelector('#task-review-files') &&
    body.textContent.includes('Сдано без изменений в Git.')`, "review without a Git diff shows both checks and review materials");
  await evaluate(`
    const sourceTask = { ...reviewTask, title: 'Собрать пакет', status: 'done', priority: 'normal',
      updatedAt: '2026-11-12T13:00:00Z', tags: [], subtasks: [], history: [], attachments: [],
      git: { target: 'refs/heads/main', worktree: taskWorktree, submission: { sha: submittedCommit }, accepted: acceptedCommit },
    };
    api.command = async () => ({ ok: true, data: sourceTask });
    const revealedFiles = [];
    api.revealArtifact = async (...args) => {
      revealedFiles.push(args);
      return { ok: revealedFiles.length === 1, error: { code: 'ARTIFACT_UNAVAILABLE' } };
    };
    showTask(sourceTask.id).then(() => true);
  `);
  assert.deepEqual(await evaluate(`(() => {
    const files = body.querySelector('#task-review-files');
    const git = body.querySelector('#task-git');
    return { filesOpen: files.open, gitOpen: git.open, branch: git.querySelector('.task-details-hint').textContent,
      showsOnlySummary: files.offsetHeight <= files.querySelector('summary').offsetHeight + 2 };
  })()`), { filesOpen: false, gitOpen: false, branch: "main", showsOnlySummary: true },
  "task card leaves files and Git details collapsed");
  await evaluate(`body.querySelector('#task-review-files summary').click(); body.querySelector('#task-git summary').click()`);
  assert.deepEqual(await evaluate(`[...body.querySelectorAll('#task-review-files h3')].map(item => item.textContent)`),
    ["Отчёты и документы", "Журналы", "Скрипты", "Контрольные суммы", "Другие файлы"]);
  assert.deepEqual(await evaluate(`[...body.querySelectorAll('#task-git :is(dt, dd)')].map(item => item.textContent)`),
    ["Целевая ветка", "refs/heads/main", "Рабочая копия задачи", "G:/Projects/2026/Electron2D/.tasks/worktrees/T-0008",
      "Сданный коммит", "a".repeat(40), "Коммит приёмки", "b".repeat(40)]);
  await check(`(() => {
    const entries = [...body.querySelectorAll('#task-review-files button')];
    return entries[0].querySelector('.task-review-file-name').textContent === 'verification.json' &&
      entries[0].title.startsWith('bin/verification.json') &&
      entries[1].querySelector('small').textContent === 'qa/' &&
      entries[2].querySelector('small').textContent === 'bin/ · ' + '2'.repeat(12) &&
      entries.at(-1).scrollWidth <= entries.at(-1).clientWidth + 1;
  })()`, "review files use short names, distinguish duplicates and wrap a long name");
  await evaluate(`body.querySelectorAll('#task-review-files button')[2].click(); body.querySelectorAll('#task-review-files button')[3].click()`);
  assert.deepEqual(await evaluate(`revealedFiles`),
    [["T-0008", "bin/build.log", "2".repeat(64)], ["T-0008", "bin/build.log", "3".repeat(64)]]);
  await check(`byId('sheet-notice').textContent === 'Этот файл проверки больше недоступен.'`, "a removed review file shows a localized error");
  await evaluate(`showTask(sourceTask.id).then(() => true)`);
  await check(`body.querySelector('#task-review-files').open && body.querySelector('#task-git').open`, "opened details remain open on refresh");
  await evaluate(`
    api.command = async () => ({ ok: true, data: { ...sourceTask, artifacts: [], git: undefined } });
    showTask(sourceTask.id).then(() => true);
  `);
  await check(`!body.querySelector('.task-details')`, "task card omits empty sections");
  await evaluate(`
    const previewTask = { ...sourceTask, id: 'T-0018', title: 'Карточка с большой историей', description: 'Описание из снимка' };
    frame.board = { tasks: [previewTask], archived: [], settings: {} };
    let taskRead = Promise.withResolvers();
    api.command = () => taskRead.promise;
    let pendingTask = showTask(previewTask.id);
    void 0;
  `);
  await check(`sheet.open && byId('sheet-title').textContent.includes('Карточка с большой историей') &&
    body.textContent.includes('Описание из снимка') && body.querySelector('[role=status]') &&
    !body.querySelector('button') && !body.querySelector('.task-chat')`, "task title and preview appear while the details request is pending");
  await evaluate(`taskRead.resolve({ ok: false, error: { message: 'Read failed' } }); pendingTask.then(() => true)`);
  await check(`sheet.open && byId('sheet-notice').textContent === 'Read failed' &&
    body.querySelector('button').textContent === 'Повторить загрузку'`, "a failed details request can be retried from the open preview");
  await evaluate(`
    taskRead = Promise.withResolvers();
    const retry = body.querySelector('button');
    retry.click();
    Promise.resolve().then(() => {
      taskRead.resolve({ ok: true, data: { ...previewTask, description: 'Актуальное описание' } });
    });
  `);
  await check(`body.textContent.includes('Актуальное описание') && !body.textContent.includes('Описание из снимка') &&
    !!byId('task-side').querySelector('.task-chat')`, "fresh task details replace the preview when retry completes");
  await evaluate(`
    taskRead = Promise.withResolvers();
    pendingTask = showTask(sourceTask.id);
    sheet.close();
    taskRead.resolve({ ok: true, data: sourceTask });
    pendingTask.then(() => true);
  `);
  await check(`!sheet.open`, "closing while details are loading does not reopen the card");
  await evaluate(`
    const closedTask = { ...sourceTask, artifacts: [], codexThreadId: '01234567-1234-5678-1234-123456789012',
      questions: ['Уточнение к задаче'], history: [
        { action: 'request-changes', actor: 'manager', at: new Date(Date.parse(sourceTask.updatedAt) - 9000).toISOString(), text: 'Перед запуском' },
        { action: 'run-log', actor: 'agent', at: sourceTask.updatedAt, durationMs: 8500 },
        { action: 'request-changes', actor: 'manager', at: sourceTask.updatedAt, text: 'После запуска' },
      ],
    };
    let historyCalls = 0;
    api.taskRunHistory = async id => {
      if (id !== closedTask.id || ++historyCalls === 1) return { ok: false, error: { message: 'Codex unavailable' } };
      return { ok: true, data: { 1: [
        action('history-reason', 'reasoning', '', 'completed', 'Сверка проекта'),
        action('history-command', 'commandExecution', 'git status', 'completed', 'Clean'),
      ] } };
    };
    api.command = async () => ({ ok: true, data: closedTask });
    showTask(closedTask.id).then(() => true);
  `);
  await check(`historyCalls === 0 && !byId('task-side').querySelector('[data-item="item:history-command"]')`,
    "a completed card reads Codex history only on request");
  await evaluate(`const historyChat = byId('task-side'); historyChat.querySelector('[aria-controls="task-chat-work"]').click();`);
  await evaluate(`
    const restoreRun = historyChat.querySelector('.task-work-controls:not([hidden]) > button:not([hidden])');
    const restoreStatus = restoreRun.parentElement.querySelector('[role=status]');
    restoreRun.click();
    void 0;
  `);
  await check(`historyCalls === 1 && !restoreRun.disabled && restoreStatus.textContent.includes('Codex unavailable')`,
    "a history failure leaves the load action available");
  await evaluate(`restoreRun.click(); void 0`);
  await check(`(() => {
    const log = historyChat.querySelector('.task-work');
    const entries = [...log.querySelectorAll('.chat-event[data-actor="manager"]')];
    const run = log.querySelector('[data-chat-anchor="run:000000000002"]');
    return historyCalls === 2 && !restoreRun.isConnected && Boolean(run) &&
      entries[0].compareDocumentPosition(run) === Node.DOCUMENT_POSITION_FOLLOWING &&
      run.compareDocumentPosition(entries[1]) === Node.DOCUMENT_POSITION_FOLLOWING &&
      run.querySelector('[data-item="item:history-reason"]')?.querySelector('.chat-run-label') &&
      run.querySelector('[data-item="item:history-command"] > summary').textContent.includes('git status');
  })()`, "restored commands and summaries appear between earlier and later review feedback");
  await evaluate(`
    byId('close-sheet').click();
    showTask(closedTask.id).then(() => true);
  `);
  await check(`historyCalls === 2 && !byId('task-chat-work').hidden &&
    !!byId('task-chat-work').querySelector('[data-item="item:history-command"]')`,
    "reopening the card keeps restored history without another Codex request");
  await evaluate(`
    const restoredCommand = byId('task-chat-work').querySelector('[data-item="item:history-command"]');
    restoredCommand.querySelector('summary').click();
  `);
  await waitFor("restoredCommand.querySelector('.chat-run-output')?.textContent === 'Clean'",
    "the reopened timeline retains the original command output");
  await evaluate(`
    const turn = Promise.withResolvers();
    const ready = Promise.withResolvers();
    let stopCallsForManager = 0;
    api.boardHistory = async () => ({ ok: true, data: { turns: [] } });
    api.boardQueue = async (_project, action) => ({ ok: true, data: action === 'list' ? [] : 'request' });
    api.boardRequest = (_text, _files, _project, _goal, _steer, id) => {
      manager.acceptDialogue(id);
      manager.enableStop();
      ready.resolve(true);
      return turn.promise;
    };
    api.stopOrchestrator = async () => {
      stopCallsForManager++;
      turn.resolve({ ok: true, data: {} });
      return { ok: true };
    };
    const manager = draftComposer();
    sheet.close();
    const workspaceWasHidden = byId('workspace').hidden;
    byId('workspace').hidden = false;
    byId('board-composer').replaceChildren(manager);
    const actionButton = manager.querySelector('.draft-send');
    manager.querySelector('.draft-input textarea').value = 'Проверь доску';
    manager.requestSubmit();
    Promise.all([ready.promise, document.fonts.load('22px codicon', String.fromCharCode(0xeba5))]).then(() => true);
  `);
  assert.deepEqual(await evaluate(`(async () => {
    const panel = manager.querySelector('.board-chat');
    const pin = panel.querySelector('.board-chat-pin');
    const bounds = panel.querySelector('.board-chat-bar').getBoundingClientRect();
    const button = pin.getBoundingClientRect();
    const resize = panel.querySelector('.board-chat-resize').getBoundingClientRect();
    const tabs = panel.querySelector('.board-chat-views').getBoundingClientRect();
    pin.click();
    await Promise.resolve();
    manager.closeChat();
    const pinned = manager.hasAttribute('data-pinned') && manager.hasAttribute('data-open') && pin.getAttribute('aria-pressed') === 'true';
    pin.click();
    await Promise.resolve();
    return { inside: button.width > 0 && button.height > 0 && button.left >= bounds.left && button.right <= bounds.right &&
        button.top >= bounds.top && button.bottom <= bounds.bottom,
      separate: tabs.right <= resize.left && resize.right <= button.left && button.left > (bounds.left + bounds.right) / 2,
      centered: Math.abs((resize.left + resize.right - bounds.left - bounds.right) / 2) < .1,
      pinned, unpinned: pin.getAttribute('aria-pressed') === 'false' };
  })()`), { inside: true, separate: true, centered: true, pinned: true, unpinned: true },
  "manager pin sits in the top corner and remains separate from the centered resize handle");
  await check(`(() => {
    const status = manager.querySelector('.chat-thinking > span');
    const update = (type, { title = '', text = '', status = 'inProgress' } = {}) =>
      manager.updateActivity([{ id: 'live', type, title, text, status }]);
    if (status.textContent !== 'Думаю…') return false;
    update('reasoning', { text: '**Проверяю карточку**\\n\\n## Сверяю критерии' });
    if (status.textContent !== 'Сверяю критерии' || manager.querySelector('[data-item="item:live"]')) return false;
    const command = '"C:' + String.fromCharCode(92, 92) + 'bin' + String.fromCharCode(92, 92) + 'pwsh.exe" -Command "git status --short"';
    update('commandExecution', { title: command });
    if (status.textContent !== 'Выполняется git status --short' || !status.querySelector('.codicon-terminal')) return false;
    const animation = status.getAnimations()[0];
    update('commandExecution', { title: command, text: 'Строка вывода' });
    if (!animation || status.getAnimations()[0] !== animation) return false;
    update('mcpToolCall', { title: 'ai_taskboard / task_review' });
    if (status.textContent !== 'Вызов инструмента ai_taskboard / task_review' || status.querySelector('.codicon-terminal')) return false;
    update('webSearch', { title: 'Chromium CSS' });
    if (status.textContent !== 'Поиск в интернете · Chromium CSS') return false;
    manager.setWaiting(true);
    update('commandExecution', { title: command });
    if (status.textContent !== 'Жду освобождения чата Codex…') return false;
    manager.setWaiting(false);
    manager.enableStop();
    update('commandExecution', { title: command, status: 'completed' });
    return status.textContent === 'Думаю…' && !status.querySelector('.codicon-terminal');
  })()`, "manager status follows the current heading, readable command, tool and search without restarting on output");
  nativeTheme.themeSource = "dark";
  await waitFor(`getComputedStyle(actionButton).backgroundColor === 'rgb(191, 189, 182)'`,
    "the dark stop button finishes its color transition");
  assert.deepEqual(await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    const button = actionButton.getBoundingClientRect();
    const glyph = actionButton.querySelector('.codicon-stop-circle');
    const bounds = glyph?.getBoundingClientRect();
    const style = getComputedStyle(actionButton);
    resolve({ enabled: !actionButton.disabled, label: actionButton.getAttribute('aria-label'),
      width: button.width, height: button.height, radius: style.borderRadius, fill: style.backgroundColor, ink: style.color,
      glyph: bounds && [bounds.width, bounds.height, bounds.left - button.left, bounds.top - button.top],
      usesFont: !!glyph && getComputedStyle(glyph, '::before').content.includes(String.fromCharCode(0xeba5)),
    });
  })))`), { enabled: true, label: "Остановить ответ", width: 28, height: 28, radius: "50%",
    fill: "rgb(191, 189, 182)", ink: "rgb(38, 42, 48)", glyph: [22, 22, 3, 3], usesFont: true },
  "manager stop uses a filled circle and a centered Codicons glyph");
  await capture("manager-stop-dark.png");
  nativeTheme.themeSource = "light";
  await waitFor(`getComputedStyle(actionButton).backgroundColor === 'rgb(61, 61, 58)' &&
    getComputedStyle(actionButton).color === 'rgb(255, 255, 255)'`,
    "manager stop has an inverted high-contrast light theme");
  await evaluate(`actionButton.click(); turn.promise.then(() => new Promise(resolve => requestAnimationFrame(() => resolve(true))))`);
  await check(`stopCallsForManager === 1 && actionButton.matches('[data-action="send"]') && !!actionButton.querySelector('.codicon-arrow-up')`,
    "the same manager button stops the reply and returns to send");
  await evaluate(`manager.dispose(); byId('board-composer').replaceChildren();
    byId('workspace').hidden = workspaceWasHidden; sheet.showModal()`);
  // Use the production projection, also asserted at all request exits by the
  // orchestrator test. Observe added nodes, including ones removed before paint.
  const projection = spawnSync(process.env.TASKBOARD_CHECK_NODE, ['--input-type=module', '-e', `
    import { managerChatItems } from ${JSON.stringify(new URL('../src/desktop/manager-history.ts', import.meta.url).href)};
    const raw = ['manager_inbox', 'task_wait', 'task_message'].map((tool, index) => ({
      id: tool, type: 'mcpToolCall', title: 'ai_taskboard / ' + tool, text: 'PRIVATE RESULT', status: 'completed',
      messagesOnly: tool !== 'task_wait', messages: [{ id: 'T-0072', sequence: index + 1,
        actor: ['agent', 'reviewer', 'manager'][index], text: 'PRIVATE MESSAGE' }]
    }));
    console.log(JSON.stringify({ raw, chat: managerChatItems(raw) }));
  `], { encoding: 'utf8', windowsHide: true });
  assert.equal(projection.status, 0, projection.stderr);
  await evaluate(`
    const routed = ${projection.stdout};
    let finishCoordination = Promise.withResolvers();
    const coordinationReady = Promise.withResolvers();
    let savedCoordination = false;
    api.boardRequest = (_text, _files, _project, _goal, _steer, id) => {
      coordinationManager.acceptDialogue(id);
      coordinationManager.enableStop();
      coordinationReady.resolve();
      return finishCoordination.promise;
    };
    api.boardHistory = async (_project, _cursor, view) => {
      if (view === 'goal-availability') return { ok: true, data: true };
      if (view === 'live') return { ok: true, data: { work: routed.raw, chat: [], dialogue: [] } };
      const turns = view === 'work' && savedCoordination ? [{ messages: [], items: routed.raw }] : [];
      return { ok: true, data: { turns, nextCursor: null, goalLogAvailable: true } };
    };
    const coordinationManager = draftComposer();
    body.replaceChildren(coordinationManager);
    byId('sheet-title').textContent = 'T-0072 · Переписка агентов';
    // The task-sheet fixture needs room above the composer for its popup panel.
    body.style.paddingTop = '410px';
    coordinationManager.querySelector('.board-chat-pin').click();
    const dialogue = coordinationManager.querySelector('.board-chat-log:not(.board-work)');
    let leaks = [];
    const observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.nodeType === 1 && (node.matches('.chat-coordination') || node.querySelector('.chat-coordination') ||
            node.textContent.includes('PRIVATE'))) leaks.push(node.textContent);
      }
    });
    observer.observe(dialogue, { childList: true, subtree: true });
    coordinationManager.querySelector('.draft-input textarea').value = 'Проверь сообщения агентов';
    coordinationManager.dispatchEvent(new Event('submit', { cancelable: true }));
    Promise.race([coordinationReady.promise, new Promise((_, reject) => setTimeout(() =>
      reject(new Error('Coordination request did not start: ' + coordinationManager.textContent)), 5000))]).then(() => true);
  `);
  for (const completed of [false, true]) {
    await evaluate(`coordinationManager.updateActivity(routed.chat); void 0`);
    await check(`leaks.length === 0`, 'streamed coordination never inserts dialogue DOM nodes');
    if (completed) await evaluate(`finishCoordination.resolve({ ok: true, data: {
      answer: 'Сообщения агентов доступны в ходе работы.', items: [...routed.chat,
        { ...action('public', 'agentMessage', '', 'completed', 'Сообщения агентов доступны в ходе работы.'), phase: 'final_answer' }]
    } }); finishCoordination.promise.then(() => new Promise(resolve => requestAnimationFrame(() => resolve(true))))`);
  }
  await check(`leaks.length === 0 && dialogue.textContent.includes('Сообщения агентов доступны')`,
    'completed reply preserves public text without intermediate coordination insertions');
  await capture('coordination-dialogue.png');
  await evaluate(`coordinationManager.querySelector('.board-work-toggle').click(); void 0`);
  await check(`coordinationManager.querySelector('.board-work').querySelectorAll('.chat-coordination').length === 3 && leaks.length === 0`,
    'all three directions remain in live work without leaking into dialogue');
  await evaluate(`savedCoordination = true; coordinationManager.invalidateWork(); void 0`);
  await check(`coordinationManager.querySelector('.board-work').querySelectorAll('.chat-coordination').length === 3`,
    'saved work replaces live work without duplicates');
  await capture('coordination-work.png');
  await evaluate(`coordinationManager.querySelector('.board-dialogue-toggle').click(); void 0`);
  await check(`leaks.length === 0 && dialogue.textContent.includes('Сообщения агентов доступны')`,
    'switching back preserves dialogue and never inserts coordination');
  await evaluate(`
    const lateWork = Promise.withResolvers();
    let lateRequested = false;
    api.boardHistory = async (project, _cursor, view) => {
      if (project === 'fixture' && view === 'work') {
        lateRequested = true;
        return lateWork.promise;
      }
      if (view === 'goal-availability') return { ok: true, data: false };
      if (view === 'live') return { ok: true, data: { work: [], chat: [], dialogue: [] } };
      return { ok: true, data: { turns: [] } };
    };
    coordinationManager.querySelector('.board-work-toggle').click();
    void 0;
  `);
  await waitFor("lateRequested", "the original board starts reading its goal history before disposal");
  await evaluate(`
    coordinationManager.dispose();
    frame.project = 'other-fixture';
    const otherManager = draftComposer();
    body.replaceChildren(otherManager);
    const lateItem = action('late-private', 'agentMessage', '', 'completed', 'PRIVATE LATE HISTORY');
    lateWork.resolve({ ok: true, data: { turns: [{ messages: [], items: [lateItem] }], nextCursor: null } });
    lateWork.promise.then(() => new Promise(resolve => requestAnimationFrame(() => resolve(true))));
  `);
  assert.deepEqual(await evaluate(`({
    changedDisposedComposer: coordinationManager.textContent.includes('PRIVATE LATE HISTORY'),
    changedOtherBoard: otherManager.textContent.includes('PRIVATE') || Boolean(otherManager.querySelector('[data-coordination-key]')),
    leakedIntoDialogue: leaks.length,
  })`), { changedDisposedComposer: false, changedOtherBoard: false, leakedIntoDialogue: 0 },
  "late goal history stays out of the disposed composer, other board and Dialogue");
  await evaluate(`observer.disconnect(); otherManager.dispose()`);
  // Exercise reasons through the same live/history composer paths as real task actions.
  await evaluate(`
    frame.project = 'fixture';
    const reasonActions = ['unblock', 'approve', 'start', 'block', 'request_changes', 'accept', 'cancel', 'comment', 'update'];
    const reasonItems = reasonActions.map((name, index) => ({
      ...action('reason-' + name, 'mcpToolCall', 'ai_taskboard / task_' + name),
      taskChanges: [{ id: 'T-0078', action: name, reason: name + ': Пояснение менеджера.\\nВторая строка с подробностями действия и дальнейшей проверки.' }]
    }));
    const publicReply = { ...action('reason-final', 'agentMessage', '', 'completed', 'Пояснения сохранены.'), phase: 'final_answer' };
    const reasonFinish = Promise.withResolvers();
    const reasonReady = Promise.withResolvers();
    let reasonsSaved = false;
    api.boardRequest = (_text, _files, _project, _goal, _steer, id) => {
      reasonManager.acceptDialogue(id);
      reasonManager.enableStop();
      reasonReady.resolve();
      return reasonFinish.promise;
    };
    api.boardHistory = async (_project, _cursor, view) => {
      if (view === 'goal-availability') return { ok: true, data: true };
      if (view === 'live') return { ok: true, data: { work: reasonItems, chat: [], dialogue: [] } };
      const turns = reasonsSaved ? [{ messages: [], items: [...reasonItems, publicReply] }] : [];
      return { ok: true, data: { turns, nextCursor: null, goalLogAvailable: true } };
    };
    const reasonManager = draftComposer();
    body.replaceChildren(reasonManager);
    byId('sheet-title').textContent = 'T-0080 · Пояснения менеджера';
    reasonManager.querySelector('.board-chat-pin').click();
    let reasonLog = reasonManager.querySelector('.board-chat-log:not(.board-work)');
    const bareReasons = [];
    const reasonObserver = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        const notes = [...node.querySelectorAll('[data-item^="reason:"]'), ...(node.matches('[data-item^="reason:"]') ? [node] : [])];
        for (const note of notes) bareReasons.push(note.textContent);
      }
    });
    reasonObserver.observe(reasonLog, { childList: true, subtree: true });
    reasonManager.querySelector('.draft-input textarea').value = 'Проверь пояснения действий';
    reasonManager.dispatchEvent(new Event('submit', { cancelable: true }));
    reasonReady.promise.then(() => true);
  `);
  const reasonsIntact = `reasonLog.querySelectorAll('[data-item^="reason:"]').length === 0 && bareReasons.length === 0`;
  await evaluate(`reasonManager.updateActivity(reasonItems); void 0`);
  await check(reasonsIntact, 'audit reasons never appear during live updates');
  await evaluate(`reasonManager.updateActivity(reasonItems); void 0`);
  await check(reasonsIntact, 'repeated live updates keep audit reasons hidden');
  await evaluate(`reasonFinish.resolve({ ok: true, data: { answer: publicReply.text, items: [...reasonItems, publicReply] } });
    reasonFinish.promise.then(() => new Promise(resolve => requestAnimationFrame(() => resolve(true))))`);
  await check(reasonsIntact, 'completion keeps audit reasons hidden');
  await evaluate(`reasonManager.querySelector('.board-work-toggle').click(); void 0`);
  await check(`reasonManager.querySelector('.board-work').checkVisibility() &&
    !!reasonManager.querySelector('.board-work .chat-run-item') &&
    !reasonManager.querySelector('.board-work .board-manager-message') &&
    reasonManager.querySelectorAll('.board-work p[data-item^="reason:"]').length === 0`, 'work view keeps audit reasons within tool details');
  await evaluate(`reasonManager.querySelector('.board-dialogue-toggle').click(); void 0`);
  await check(reasonsIntact, 'switching views preserves the dialogue reasons');
  await evaluate(`reasonObserver.disconnect(); reasonManager.dispose(); reasonsSaved = true;
    const restoredReasons = draftComposer(); body.replaceChildren(restoredReasons);
    restoredReasons.querySelector('.board-chat-pin').click();
    restoredReasons.querySelector('.draft-input textarea').focus();
    reasonLog = restoredReasons.querySelector('.board-chat-log:not(.board-work)');
    reasonObserver.observe(reasonLog, { childList: true, subtree: true });
    new Promise(resolve => setTimeout(() => resolve(true), 250));`);
  await evaluate(`restoredReasons.invalidateHistory(); new Promise(resolve => setTimeout(() => resolve(true), 250));`);
  await check(reasonsIntact, 'history reload restores each reason once without intermediate bare text');
  await check(`reasonItems.every(item => !!reasonLog.querySelector('[data-item="item:' + item.id + '"]')) &&
    !!reasonLog.querySelector('.chat-work') && reasonLog.textContent.includes(publicReply.text)`,
    'history retains action details, folded work and the real manager reply');
  for (const width of [850, 480]) {
    window.setSize(width, 960);
    for (const theme of ['light', 'dark']) {
      nativeTheme.themeSource = theme;
      await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      await check(reasonsIntact, 'audit reasons remain hidden at ' + width + ' / ' + theme);
      await evaluate(`reasonLog.scrollTop = 0`);
      await capture('reasons-' + width + '-' + theme + '.png');
    }
  }
  await evaluate(`reasonObserver.disconnect(); restoredReasons.dispose()`);

  // Timestamp delivery, streaming, persisted pages and layout use production renderers.
  await evaluate(`
    const stamp = '2026-11-14T21:59:00.000Z';
    const timedReply = { id: 'timed-answer', type: 'agentMessage', phase: 'final_answer', title: '', text: 'Ответ с сохранённым временем', status: 'inProgress', at: stamp };
    const timedReady = Promise.withResolvers(), timedFinish = Promise.withResolvers();
    let timedSaved = false;
    api.boardHistory = async (_project, cursor, view) => {
      if (view === 'goal-availability') return { ok: true, data: false };
      if (view === 'live') return { ok: true, data: { dialogue: [] } };
      const older = cursor === 'older-timed';
      const turns = timedSaved ? [{
        messages: [{
          clientId: older ? 'timed-older-request' : 'timed-request',
          text: older ? 'Старое сообщение' : 'Новый запрос',
          files: [],
          at: stamp,
        }],
        items: [{ ...timedReply, id: older ? 'timed-older-answer' : timedReply.id, status: 'completed' }],
        durationMs: 62000,
      }] : [];
      return { ok: true, data: { turns, nextCursor: timedSaved && !older ? 'older-timed' : null } };
    };
    api.boardRequest = (_text, _files, _project, _goal, _steer, id) => {
      timedManager.acceptDialogue(id);
      timedReady.resolve();
      return timedFinish.promise;
    };
    frame.managerUnread = ['timed-answer'];
    byId('sheet-title').textContent = 'T-0067 · Время сообщений';
    const timedManager = draftComposer(); body.replaceChildren(timedManager);
    timedManager.querySelector('.board-chat-pin').click();
    timedManager.querySelector('.draft-input textarea').value = 'Новый запрос';
    timedManager.dispatchEvent(new Event('submit', { cancelable: true }));
    Promise.race([timedReady.promise.then(() => true), new Promise((_, reject) => setTimeout(() => reject(new Error("Timed request did not start")), 4000))]);
  `);
  await evaluate(`timedManager.setMessageTime(stamp); timedManager.updateActivity([timedReply]); void 0`);
  const validTimes = `(() => {
    const times = [...timedManager.querySelectorAll('.board-chat-log:not(.board-work) time.chat-time')];
    const expected = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(stamp));
    return times.length >= 2 && times.every(time => time.dateTime === stamp && time.textContent === expected &&
      time.title.includes('2026') && time.getAttribute('aria-label') === time.title);
  })()`;
  await check(validTimes, 'user delivery and streamed answer show local HH:MM with full accessible dates');
  await evaluate(`timedManager.updateActivity([{ ...timedReply, text: timedReply.text + ' дополнен' }]); void 0`);
  await check(validTimes, 'stream updates preserve the timestamp');
  await evaluate(`timedFinish.resolve({ ok: true, data: { items: [{ ...timedReply, status: 'completed' }] } });
    timedFinish.promise.then(() => new Promise(resolve => requestAnimationFrame(() => resolve(true))))`);
  await check(validTimes, 'stream completion preserves the timestamp');
  await evaluate(`timedSaved = true; timedManager.invalidateHistory(); new Promise(resolve => setTimeout(() => resolve(true), 250))`);
  await check(validTimes, 'history reload preserves timestamps');
  await check(`timedManager.querySelector('.board-chat-unread')?.nextElementSibling?.dataset.messageId === 'timed-answer'`, 'unread divider remains before the incoming reply');
  await evaluate(`timedManager.querySelector('.board-chat-log:not(.board-work) .board-chat-older').click()`);
  await waitFor("timedManager.querySelector('[data-message-id=\"timed-older-answer\"]')", "the earlier dialogue page loads");
  await check(validTimes, 'older history preserves timestamps');
  await check(`(() => {
    const log = timedManager.querySelector('.board-chat-log:not(.board-work)');
    const ids = [...log.querySelectorAll('[data-message-id]')].map(row => row.dataset.messageId);
    return log.querySelectorAll('time').length === 4 && log.textContent.includes('Старое сообщение') &&
      ids.join() === 'timed-older-answer,timed-answer';
  })()`, 'older messages are prepended in order');
  await check(`(() => { const entry = element('div'); for (const at of [undefined, null, '', 'invalid']) appendChatTime(entry, at); return !entry.children.length; })()`,
    'missing and invalid legacy times never receive a fabricated timestamp');
  for (const width of [850, 480]) {
    window.setSize(width, 960);
    for (const theme of ['light', 'dark']) {
      nativeTheme.themeSource = theme;
      await check(`(() => { const log = timedManager.querySelector('.board-chat-log:not(.board-work)');
        return [...log.querySelectorAll('time')].every(time => /^\\d{2}:\\d{2}$/.test(time.textContent) && time.getBoundingClientRect().height > 0) && log.scrollWidth <= log.clientWidth;
      })()`, 'timestamp layout at ' + width + ' / ' + theme);
      await capture('timestamps-' + width + '-' + theme + '.png');
    }
  }
  await evaluate(`timedManager.dispose()`);
  await evaluate(`
    const coordinationTimes = element('div', undefined, 'chat-run');
    body.replaceChildren(coordinationTimes);
    const timedCoordination = ['agent', 'manager'].map((actor, index) => ({
      ...action('coordination-time-' + index, 'mcpToolCall'), messagesOnly: true,
      messages: [{ id: 'T-0117', sequence: index + 1, actor, at: stamp, text: 'Проверьте результат в карточке задачи.' }]
    }));
    timedCoordination.push({ ...action('legacy-time', 'mcpToolCall'), messagesOnly: true,
      messages: [{ id: 'T-0117', sequence: 3, actor: 'manager', text: 'Старая запись без времени.' }] });
    renderRunActivity(coordinationTimes, timedCoordination, true);
  `);
  const coordinationTimeCheck = `(() => {
    const rows = [...coordinationTimes.querySelectorAll('.chat-coordination')];
    const expected = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(stamp));
    return rows.length === 3 && !rows[2].querySelector('time') && rows.slice(0, 2).every(row => {
      const time = row.querySelector('time'), style = getComputedStyle(row);
      const box = time.getBoundingClientRect(), content = row.querySelector('.chat-text').getBoundingClientRect();
      return time.dateTime === stamp && time.textContent === expected && box.height > 0 && box.top >= content.bottom &&
        style.borderInlineStartColor === style.borderInlineEndColor && style.borderInlineStartWidth === '1px' &&
        row.querySelector('button').textContent === 'T-0117' && row.scrollWidth <= row.clientWidth;
    });
  })()`;
  await check(coordinationTimeCheck, 'both coordination directions retain source times and ordinary borders');
  await evaluate(`renderRunActivity(coordinationTimes, JSON.parse(JSON.stringify(timedCoordination)), false); void 0`);
  await check(coordinationTimeCheck, 'saved coordination reload retains times and leaves legacy entries untimed');
  for (const width of [850, 480]) {
    window.setSize(width, 960);
    for (const theme of ['light', 'dark']) {
      nativeTheme.themeSource = theme;
      await check(coordinationTimeCheck, 'coordination time layout at ' + width + ' / ' + theme);
      await capture('coordination-times-' + width + '-' + theme + '.png');
    }
  }

  // Ordinary executor messages use the same renderer live, saved and reopened.
  await evaluate(`
    const executorAt = '2026-11-14T21:59:00.000Z';
    const executorItem = { id: 'executor-message', type: 'agentMessage', phase: 'commentary', title: '', text: 'Проверяю время исполнителя', status: 'inProgress', at: executorAt };
    sheetKind = 'task';
    if (!sheet.open) sheet.showModal();
    taskInSheet = { id: 'T-0067', createdAt: executorAt, status: 'in_progress', questions: [], attachments: [], history: [] };
    byId('sheet-title').textContent = 'T-0067 · Время исполнителя';
    body.replaceChildren(taskChat(taskInSheet));
    showTaskChatView('work');
    body.querySelector('.task-chat').updateRun([executorItem]);
  `);
  await check(`body.querySelector('[data-item="message:executor-message"] time')?.dateTime === executorAt`, 'ordinary executor commentary has time during streaming without dialogue context');
  await capture('executor-live.png');
  await evaluate(`
    executorItem.status = 'completed';
    taskInSheet.history = [{ action: 'run-log', actor: 'agent', at: '2026-11-14T22:05:00.000Z', durationMs: 360000,
      run: [executorItem, { ...executorItem, id: 'executor-final', phase: 'final_answer', text: 'Время исполнителя сохранено' }] }];
    body.replaceChildren(taskChat(JSON.parse(JSON.stringify(taskInSheet))));
  `);
  await check(`[...body.querySelectorAll('time')].length === 2 && [...body.querySelectorAll('time')].every(time => time.dateTime === executorAt)`, 'executor completion and reopening preserve first-event time in commentary and final answer');
  for (const width of [850, 480]) {
    window.setSize(width, 960);
    for (const theme of ['light', 'dark']) {
      nativeTheme.themeSource = theme;
      await capture('executor-reopened-' + width + '-' + theme + '.png');
    }
  }

  // Reproduce the two incident timelines and a review that starts after the journal is saved.
  await evaluate("var beforeHandoffCommand = api.command");
  const captureHandoff = async name => {
    await evaluate(`
      byId('task-chat-work').scrollTop = 0;
    `);
    await capture(name);
  };
  for (const [index, times] of [
    ['10:20:00', '10:25:00', '10:29:57.639', '10:29:59', '10:30:34.597'],
    ['11:48:00', '11:52:00', '12:03:28.406', '12:03:30', '12:04:19.149'],
    ['11:48:00', '11:52:00', '12:03:28.406', '12:04:20', '12:04:19.149'],
  ].entries()) {
    await evaluate("var handoffTimes = " + JSON.stringify(times.map(time => '2026-11-18T' + time + 'Z')));
    await evaluate(`
      var [firstAt, secondAt, submissionAt, reviewAt, savedAt] = handoffTimes;
      var handoffItems = [
        ['early', firstAt, 'First executor message', 'commentary'],
        ['later', secondAt, 'Second executor message', 'commentary'],
        ['final', savedAt, 'Final executor response', 'final_answer'],
      ].map(([id, at, text, phase]) => ({
        id: 'handoff-executor-' + id, at, text, phase, type: 'agentMessage', title: '', status: 'completed',
      }));
      var handoff = { ...taskInSheet, id: 'T-008' + ${index}, title: 'Переход к ревью', status: 'review', tags: [], criteria: [], subtasks: [], questions: [], history: [
        { action: 'submit', actor: 'agent', at: submissionAt, to: 'review' },
      ], codexThreadId: '01234567-1234-5678-1234-123456789012' };
      var attempt = { id: 'handoff-review', at: reviewAt, items: [{
        id: 'handoff-prep', type: 'agentMessage', phase: 'commentary', title: '',
        text: 'Reviewer preparation', status: 'completed', at: reviewAt,
      }] };
      api.reviewerChat = async () => ({ ok: true, data: { attempts: [attempt], boundaries: [attempt] } });
      api.taskRunHistory = async () => ({ ok: true, data: { 1: handoffItems } });
      var historyRead;
      api.command = (action, id, ...args) => action === 'show' && id === handoff.id
        ? historyRead ?? Promise.resolve({ ok: true, data: structuredClone(handoff) })
        : beforeHandoffCommand(action, id, ...args);
      var mountHandoff = async () => {
        await showTask(handoff.id);
        byId('task-side').querySelector('[aria-controls="task-chat-work"]').click();
        await new Promise(resolve => setTimeout(resolve, 350));
      };
      var handoffOrder = () => {
        const feed = byId('task-chat-work');
        const rows = [...feed.querySelectorAll('[data-item^="message:handoff-executor-"]')];
        return Boolean(feed.querySelector('.chat-event')) && feed.textContent.includes('Reviewer preparation') &&
          rows.length === handoffItems.length && rows.every((row, index) =>
            row.dataset.item.endsWith(handoffItems[index].id) && row.querySelector('time').dateTime === handoffItems[index].at);
      };
      var handoffUpdate = (items, savedRun) => updateChat({
        project: frame.project, id: handoff.id, type: 'run', items, savedRun, runThreadId: handoff.codexThreadId,
      });
      mountHandoff().then(() => handoffUpdate(handoffItems));
    `);
    await check("handoffOrder()", "live executor response stays ordered during review: " + times[2]);
    await evaluate(`
      var waitingForHistory = Promise.withResolvers();
      historyRead = waitingForHistory.promise;
      var refreshingHandoff = showTask(handoff.id);
      handoffUpdate([], { sequence: 2, items: handoffItems, durationMs: 947258, threadId: handoff.codexThreadId });
    `);
    await check("taskInSheet.history.length === 1 && handoffOrder()",
      "the save receipt keeps one executor answer visible while the card waits for history: " + times[2]);
    if (keepArtifacts && times[3] === '12:03:30') await captureHandoff('handoff-active-review.png');
    await evaluate(`
      var savedRun = { action: 'run-log', actor: 'agent', at: savedAt, durationMs: 947258, run: handoffItems };
      handoff.history.push(savedRun);
      historyRead = undefined;
      waitingForHistory.resolve({ ok: true, data: structuredClone(handoff) });
      refreshingHandoff.then(() => new Promise(resolve => setTimeout(resolve, 350)));
    `);
    await check("taskInSheet.history.length === 2 && !byId('task-chat-work').querySelector('.chat-run-live').textContent && handoffOrder()",
      "the refreshed history replaces the pending copy: " + times[2]);
    await evaluate(`
      attempt.durationMs = 80000;
      delete savedRun.run;
      mountHandoff().then(() => byId('task-chat-work')
        .querySelector('.task-work-controls:not([hidden]) > button:not([hidden])').click());
    `);
    await check("handoffOrder()", "restored executor log stays ordered during review: " + times[2]);
    if (keepArtifacts && times[3] === '12:03:30') await captureHandoff('handoff-restored.png');
  }
  await evaluate("api.command = beforeHandoffCommand; byId('task-side').replaceChildren(); byId('task-side').hidden = true");

  // Work pagination uses the same IPC path for local and provider cursors.
  for (const prefix of ['local:', 'provider-cursor-']) {
    await evaluate(`
      var workCalls = [];
      var workFailure = false;
      var workDelay;
      var workRow = id => ({ messages: [], items: [action(id, 'agentMessage', '', 'completed', id)] });
      api.boardHistory = async (_project, cursor, view) => {
        if (view !== 'work') return { ok: true, data: view === 'live' ? { work: [], chat: [] } : { turns: [] } };
        workCalls.push(cursor);
        if (workDelay) return workDelay.promise;
        if (workFailure) return { ok: false, error: { code: 'BOARD_HISTORY_FAILED', message: 'History unavailable' } };
        const pages = {
          recent: { turns: [], nextCursor: '${prefix}1' },
          '${prefix}1': { turns: [], nextCursor: '${prefix}2' },
          '${prefix}2': { turns: Array.from({ length: 30 }, (_, i) => workRow('recent-work-' + i)), nextCursor: '${prefix}3' },
          '${prefix}3': { turns: [], nextCursor: '${prefix}4' },
          '${prefix}4': { turns: [workRow('older-work'), workRow('recent-work-0')], nextCursor: null }
        };
        return { ok: true, data: pages[cursor ?? 'recent'] };
      };
      frame.runningTasks = []; frame.replyingTasks = []; frame.reviewingTasks = {};
      var workManager = draftComposer(); body.replaceChildren(workManager);
      workManager.updateGoal({ objective: 'Сохранённая цель', status: 'paused' }, false);
      if (!workManager.hasAttribute('data-pinned')) workManager.querySelector('.board-chat-pin').click();
      workManager.querySelector('.board-work-toggle').click();
      new Promise(resolve => setTimeout(resolve, 150));
    `);
    await check(`workCalls.length === 3 && workManager.querySelector('.board-work').textContent.includes('recent-work-29')`, 'work skips initial empty pages: ' + prefix);
    await evaluate(`
      var workLog = workManager.querySelector('.board-work');
      workLog.scrollTop = 100;
      var workAnchor = [...workLog.querySelectorAll('[data-item^="message:"]')]
        .find(row => row.getBoundingClientRect().top >= workLog.getBoundingClientRect().top);
      var workAnchorId = workAnchor.dataset.item;
      var workOffset = workAnchor.getBoundingClientRect().top - workLog.getBoundingClientRect().top;
      workFailure = true;
      workLog.querySelector('.board-chat-older').click();
      new Promise(resolve => setTimeout(resolve, 100));
    `);
    await check(`workManager.querySelector('.board-work-error [role="alert"]').textContent.includes('History unavailable') &&
      workManager.querySelector('.board-work-retry').checkVisibility() &&
      !workManager.querySelector('.board-work-retry').disabled`, 'work error permits retry');
    await evaluate(`
      workFailure = false;
      workManager.querySelector('.board-work-retry').click();
      new Promise(resolve => setTimeout(resolve, 100));
    `);
    const workResult = await evaluate(`({ older: workLog.textContent.includes('older-work'), hidden: workLog.querySelector('.board-chat-older').hidden,
      count: workLog.querySelectorAll('[data-item^="message:"]').length,
      offset: workLog.querySelector('[data-item="' + workAnchorId + '"]').getBoundingClientRect().top -
        workLog.getBoundingClientRect().top - workOffset,
      calls: workCalls })`);
    assert.ok(workResult.older && workResult.hidden && workResult.count === 31 && Math.abs(workResult.offset) <= 1,
      'older work preserves anchor, deduplicates items and reaches end: ' + JSON.stringify(workResult));
    await check(`workLog.querySelector('[data-item^="message:"]').dataset.item === 'message:older-work' &&
      workManager.querySelector('.board-goal-status').textContent === 'Цель на паузе'`, 'older work precedes recent work with paused goal');
    if (prefix === 'local:') await capture('work-pagination.png');
    await evaluate(`
      workLog.scrollTop = workLog.scrollHeight;
      workLog.dispatchEvent(new Event('scroll'));
      workDelay = Promise.withResolvers(); var workCallsBefore = workCalls.length; workManager.invalidateWork();
      workManager.querySelector('.board-dialogue-toggle').click();
      workDelay.resolve({ ok: true, data: { turns: [workRow('PRIVATE-LATE')], nextCursor: null } });
      new Promise(resolve => setTimeout(resolve, 100));
    `);
    await check(`workCalls.length > workCallsBefore && !workManager.querySelector('.board-chat-log:not(.board-work)').textContent.includes('PRIVATE-LATE')`, 'tab switch during work load cannot leak into dialogue');
    await evaluate(`workDelay = undefined; workManager.dispose();`);
  }
  await evaluate(`
    workCalls = [];
    var initialWorkFailure = true;
    api.boardHistory = async (_project, cursor, view) => {
      if (view !== 'work') return { ok: true, data: { turns: [], work: [], chat: [] } };
      if (initialWorkFailure) return { ok: false, error: { code: 'BOARD_HISTORY_FAILED', message: 'Initial history failure' } };
      workCalls.push(cursor);
      return { ok: true, data: { turns: [], nextCursor: cursor === 'cycle-a' ? 'cycle-b' : 'cycle-a' } };
    };
    var cycleManager = draftComposer(); body.replaceChildren(cycleManager);
    cycleManager.updateGoal({ objective: 'Сохранённая цель', status: 'paused' }, false);
    cycleManager.querySelector('.board-work-toggle').click();
    new Promise(resolve => setTimeout(resolve, 100));
  `);
  await check(`cycleManager.querySelector('.board-work-error [role="alert"]').textContent.includes('Initial history failure') &&
    cycleManager.querySelector('.board-work-retry').checkVisibility()`, 'first work history error exposes retry');
  await evaluate(`
    initialWorkFailure = false;
    cycleManager.querySelector('.board-work-retry').click();
    new Promise(resolve => setTimeout(resolve, 100));
  `);
  await check(`workCalls.length === 3 && cycleManager.querySelector('.board-work .board-chat-older').hidden`, 'cursor cycle terminates empty history');
  await evaluate(`cycleManager.dispose()`);

  // Measure a real visible anchor while a timestamped, overflowing chat prepends a page.
  const scrollResults = [];
  for (const width of [850, 480]) {
    window.setSize(width, 960);
    for (const theme of ['light', 'dark']) {
      nativeTheme.themeSource = theme;
      await evaluate(`
        frame.managerUnread = [];
        var scrollCalls = [];
        var olderScroll = Promise.withResolvers();
        var scrollRows = (prefix, count) => Array.from({ length: count }, (_, i) => ({
          messages: [{ clientId: prefix + i, text: prefix + ' Сообщение ' + i + ' с сохранённым временем', files: [], at: stamp }], items: []
        }));
        api.boardHistory = async (_project, cursor) => { scrollCalls.push(cursor ?? 'recent'); return cursor ? olderScroll.promise : { ok: true, data: { turns: scrollRows('current-', 30), nextCursor: 'scroll-older' } }; };
        var scrollManager = draftComposer(); body.replaceChildren(scrollManager);
        if (!scrollManager.hasAttribute('data-pinned')) scrollManager.querySelector('.board-chat-pin').click();
        scrollManager.revealPinned();
        var scrollLog = scrollManager.querySelector('.board-chat-log:not(.board-work)');
      `);
      await waitFor(`scrollLog.querySelectorAll('time').length === 30 &&
        !scrollLog.querySelector('.board-chat-older').disabled`, "the recent dialogue page is ready");
      await evaluate(`document.fonts.ready.then(() =>
        new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))`);
      await evaluate(`
        scrollLog.scrollTop = 200;
      `);
      await evaluate(`new Promise(resolve => requestAnimationFrame(resolve))`);
      await evaluate(`
        var anchor = [...scrollLog.querySelectorAll('[data-chat-anchor]')].find(row => row.getBoundingClientRect().top >= scrollLog.getBoundingClientRect().top);
        if (!anchor) throw new Error('No visible scroll anchor: ' + JSON.stringify({ rows: scrollLog.querySelectorAll('[data-chat-anchor]').length, height: scrollLog.clientHeight, text: scrollManager.textContent.slice(-1000) }));
        var anchorBefore = anchor.getBoundingClientRect().top - scrollLog.getBoundingClientRect().top;
        var heightBefore = scrollLog.scrollHeight;
        scrollLog.querySelector('.board-chat-older').click();
      `);
      await waitFor("scrollCalls.includes('scroll-older')", "the earlier dialogue page was requested");
      await evaluate(`
        olderScroll.resolve({ ok: true, data: { turns: scrollRows('older-', 30), nextCursor: null } });
        void 0;
      `);
      await waitFor("scrollLog.querySelectorAll('time').length === 60",
        "prepending the earlier dialogue page renders all timestamped rows");
      const result = await evaluate(`({ before: anchorBefore, after: anchor.getBoundingClientRect().top - scrollLog.getBoundingClientRect().top,
        heightBefore, heightAfter: scrollLog.scrollHeight, clientHeight: scrollLog.clientHeight,
        times: scrollLog.querySelectorAll('time').length, anchor: anchor.dataset.chatAnchor })`);
      assert.ok(result.heightBefore > result.clientHeight, 'chat overflows before prepend');
      assert.ok(result.heightAfter > result.heightBefore && result.times === 60,
        'older timestamped page loaded: ' + JSON.stringify(result));
      assert.ok(Math.abs(result.after - result.before) <= 1, 'visible message stays within 1 px after prepend: ' + JSON.stringify(result));
      scrollResults.push({ width, theme, ...result });
      await capture('scroll-' + width + '-' + theme + '.png');
      await evaluate(`scrollManager.dispose()`);
    }
  }
  writeFileSync(join(artifacts, 'scroll-results.json'), JSON.stringify(scrollResults, null, 2));
  checkHiddenWindows();
  console.log("Chat Chromium checks passed");
  if (keepArtifacts) console.log("Screenshots: " + artifacts);
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  window?.destroy();
  app.exit(process.exitCode ?? 0);
});
