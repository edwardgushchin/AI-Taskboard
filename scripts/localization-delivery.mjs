import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { serialize } from "node:v8";

const require = createRequire(import.meta.url);

export async function checkCatalogDelivery({ read, url, css, artifacts, board }) {
  const { BrowserWindow, ipcMain } = await import("electron");
  const language = require("../src/desktop/localization.cjs");
  const original = language.state();
  const windowStates = new Map();
  const tabs = ["Alpha", "Beta"].map(name => ({ path: "fixture " + name, name }));
  const message = "Choose a marker path and a wait of at most 60 seconds.";
  const frame = ({ project, board, quotaWait }) => ({
    project, board, tabs, quotaWait, runningTasks: [], theme: "dark",
    localization: language.state(),
  });

  // Exercise production comparison and delivery with just the board source replaced.
  const source = read("main.ts").match(/function send\(state: ProjectTab\): void \{[\s\S]*?\n\}/)[0];
  const send = new Function("windowStates", "frame", "serialize", "isDeepStrictEqual", "basename",
    "return " + source.replace("(state: ProjectTab): void", "(state)"))(
    windowStates, frame, serialize, isDeepStrictEqual, basename);
  const handlers = {
    "app:updateState": () => undefined,
    "board:bootstrap": event => frame(windowStates.get(event.sender.id).active),
    "board:history": () => ({ ok: true, data: { work: [], chat: [], turns: [] } }),
    "board:queue": () => ({ ok: true, data: [] }),
    "providers:commonBudget": () => ({ ok: false }),
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, handler);
  }

  board.settings.autoMode = true;
  board.tasks = board.tasks.slice(1);
  board.project = tabs[0].path;
  function open() {
    const window = new BrowserWindow({
      width: 1380, height: 900, show: false, useContentSize: true,
      webPreferences: {
        sandbox: true, contextIsolation: true, backgroundThrottling: false,
        preload: require.resolve("../src/desktop/preload.cjs"),
      },
    });
    const contents = window.webContents;
    const owner = { active: { window, project: board.project, board } };
    windowStates.set(contents.id, owner);
    contents.on("did-start-loading", () => {
      owner.lastFrame = undefined;
    });
    const evaluate = code => contents.executeJavaScript(code);
    const check = async code => assert.equal(await evaluate(code), true, code);

    async function load() {
      await window.loadURL(url);
      await contents.insertCSS(css);
      await evaluate(`
        const deliveries = [];
        window.taskboard.subscribe(({ localization }) => {
          deliveries.push(Number(!!localization.english) + Number(!!localization.messages));
        });
        ${readFileSync(require.resolve("markdown-it/browser"), "utf8")}
        ${read("image-preview.js")}
        ${read("source-files.cjs")}
        ${read("markdown.js")}
        ${read("chat.js")}
        ${read("localization.cjs").replace("let errorRules;", "let errorRules;\n  root.getRules = () => errorRules;")}
        ${read("renderer.js")}
        const stale = [];
        const remember = () => stale.push(...[localization.state().messages, localization.state().english,
          getRules()].map(value => new WeakRef(value)));
        initialBoard.then(() => document.fonts.ready).then(() => true)
      `);
      await check("localization.locale === '" + language.locale + "' && !!localization.state().messages");
      await deliver(2);
    }

    async function deliver(count) {
      const previous = await evaluate("deliveries.length");
      send(owner.active);
      assert.deepEqual(await evaluate("deliveries.slice(" + previous + ")"), count === null ? [] : [count]);
      await check(`localization.locale === "${language.locale}" &&
        localization.state().preference === "${language.state().preference}" &&
        Object.keys(localization.catalogs).length <= 2 && !!localization.catalogs.en`);
    }

    async function format(capture) {
      const expected = language.errorText(message);
      const actual = await evaluate(`
        notice(boardError({ message: ${JSON.stringify(message)} }));
        byId("notice-message").textContent
      `);
      assert.equal(actual, expected);
      await check("Array.isArray(getRules())");
      if (capture) {
        await contents.capturePage();
        await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
        // A hidden window can still return the previous compositor frame.
        await new Promise(resolve => setTimeout(resolve, 150));
        await check('!byId("notice").hidden && byId("notice-message").getBoundingClientRect().width > 0');
        const image = await contents.capturePage();
        writeFileSync(join(artifacts, "localization-index-" + capture + ".png"), image.toPNG());
      }
    }

    async function collect() {
      contents.debugger.attach();
      try {
        await contents.debugger.sendCommand("HeapProfiler.collectGarbage");
        await check("stale.every(ref => ref.deref() === undefined)");
      } finally {
        contents.debugger.detach();
      }
    }
    return { owner, load, deliver, check, evaluate, format, collect };
  }

  try {
    language.select("ru");
    const first = open();
    await first.load();
    await first.format();
    await first.evaluate("remember()");
    const task = { ...board.tasks[0], title: "Updated card", revision: 2 };
    first.owner.active.board = { ...board, tasks: [task] };
    await first.deliver(0);
    await first.check('document.querySelector(".task-card").textContent.includes("Updated card")');
    await first.deliver(null);
    language.select("system", ["ru-RU"]);
    await first.deliver(0);
    await first.format("before");
    await first.check(`stale[0].deref() === localization.state().messages &&
      stale[1].deref() === localization.state().english && stale[2].deref() === getRules()`);

    const second = open();
    await second.load();
    await second.format();
    await second.evaluate("remember()");
    language.select("en");
    for (const client of [first, second]) {
      await client.deliver(2);
      await client.format(client === first ? "after" : undefined);
      await client.check("getRules() !== stale[2].deref()");
      await client.collect();
    }
    for (const client of [first, second]) {
      await client.load();
      const active = client.owner.active;
      active.quotaWait = true;
      await client.deliver(0);
      await client.check('byId("status-auto-mode").title === t("autoMode.quota")');
      active.quotaWait = false;
      await client.deliver(0);
      await client.check('!byId("status-auto-mode").title');
      for (const { path } of [tabs[1], tabs[0]]) {
        client.owner.active = { ...active, project: path, board: { ...active.board, project: path } };
        await client.deliver(0);
        await client.check(`frame.project === "${path}" && frame.board.project === frame.project`);
      }
    }
    for (const locale of ["ru", "de", "ru", "en"]) {
      for (const client of [first, second]) {
        await client.format();
        await client.evaluate("remember()");
      }
      language.select(locale);
      for (const client of [first, second]) {
        await client.deliver(2);
        await client.format();
        await client.collect();
      }
    }
  } finally {
    language.select(original.preference, [original.locale]);
    for (const owner of windowStates.values()) {
      owner.active.window.destroy();
    }
    for (const channel of Object.keys(handlers)) {
      ipcMain.removeHandler(channel);
    }
  }
}
