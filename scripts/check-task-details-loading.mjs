import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { locateBoard, onBoard } from "../src/cli/storage.ts";
import { executorFullAccess } from "../src/desktop/codex.ts";
import { backgroundTaskDetails } from "../src/desktop/task-details-background.ts";
import { electronCheck } from "./electron-check.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = join(root, "src", "cli", "main.ts");
const require = createRequire(import.meta.url);
const exec = promisify(execFile);
const base = "20db2f9a7745e068e4729c7197bca3ff307a9fc3";
const sources = [
  "scripts/check-task-details-loading.mjs", "src/cli/main.ts", "src/cli/task-details.ts",
  "src/desktop/cli.ts", "src/desktop/main.ts", "src/desktop/preload.cjs", "src/desktop/renderer.js",
  "src/desktop/chat.js", "src/desktop/task-details-background.ts", "src/desktop/task-details-worker.ts",
];

function command(project, args) {
  return [
    "--disable-warning=ExperimentalWarning", entry, "--project", project, "--json", ...args,
  ];
}

function writeBoard(project, args, input) {
  const result = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE ?? process.execPath,
    command(project, [...args, "--stdin"]), {
      cwd: project, input: JSON.stringify(input), encoding: "utf8", windowsHide: true,
    }));
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}

function prepare(scratch) {
  const project = join(scratch, "board");
  mkdirSync(project);
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  writeBoard(project, ["init"], { git: false });
  writeBoard(project, ["settings"], { autoMode: false, reviewMode: "human" });
  const location = locateBoard(project);
  const cards = [8, 480].map((length, index) => {
    const title = index === 0 ? "Короткая карточка" : "Карточка с длинной историей";
    const description = "Описание карточки " + (index + 1);
    const criterion = "Критерий карточки " + (index + 1);
    const last = "Последнее сообщение " + (index + 1);
    const created = writeBoard(project, ["create"], plannedDraft({ title, description, criteria: [criterion] }));
    confirmFixtureDraft(project, created.id);
    writeBoard(project, ["approve", created.id], {});
    onBoard(location, store => {
      const task = store.card(created.id);
      for (let item = task.history.length; item < length; item++) {
        task.history.push({
          at: task.updatedAt, action: "chat", actor: "user",
          text: item === length - 1 ? last : `Сообщение ${item}. ${"Текст для проверки загрузки. ".repeat(10)}`,
        });
      }
      store.save(task);
    });
    return { ...created, length, title, description, criterion, last };
  });
  return { project, cards };
}

function report(samples) {
  return {
    base,
    node: process.version, electron: process.versions.electron,
    platform: process.platform, arch: process.arch,
    sourceHashFormat: "SHA-256 of checked-out file bytes",
    sources: Object.fromEntries(sources.map(path => [
      path, createHash("sha256").update(readFileSync(join(root, path))).digest("hex"),
    ])),
    samples,
  };
}

async function withBackgroundWriter(project, read) {
  const writer = new DatabaseSync(join(project, ".tasks", ".lock.sqlite"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    const release = delay(1800).then(() => writer.exec("ROLLBACK"));
    const [result] = await Promise.all([read(), release]);
    return result;
  } finally {
    writer.close();
  }
}

async function runWithoutElectron(scratch) {
  const { project, cards } = prepare(scratch);
  const samples = [];
  for (const card of cards) {
    const { id, length } = card;
    for (const scenario of ["first", "repeat", "repeat", "repeat", "writer"]) {
      const reads = [
        ["cli", async () => JSON.parse((await exec(process.execPath, command(project, ["show", id]), {
          cwd: project, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
        })).stdout)],
        ["worker", () => backgroundTaskDetails(project, id)],
      ];
      if (samples.length % 4) reads.reverse();
      const results = {};
      for (const [path, read] of reads) {
        const start = performance.now();
        const reply = scenario === "writer" ? await withBackgroundWriter(project, read) : await read();
        samples.push({ path, scenario, history: length, ms: Math.round(performance.now() - start) });
        assert.ok(reply.ok, JSON.stringify(reply));
        assert.equal(reply.data.history.length, length);
        results[path] = JSON.parse(JSON.stringify(reply.data));
      }
      assert.deepEqual(results.worker, results.cli);
    }
  }
  const missing = await backgroundTaskDetails(project, "T-9999");
  assert.equal(missing.error?.code, "TASK_NOT_FOUND");
  console.log(JSON.stringify(report(samples), null, 2));
}

async function until(probe, label) {
  const deadline = Date.now() + 100_000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await delay(25);
  }
  throw new Error("Timed out: " + label);
}

async function runElectron(scratch, artifacts) {
  const { app, BrowserWindow, dialog, ipcMain } = require("electron");
  const { transformSync } = require("esbuild");
  let startupError;
  process.on("unhandledRejection", error => { startupError = error; });
  for (const name of ["appData", "userData"]) {
    const path = join(scratch, name);
    mkdirSync(path);
    app.setPath(name, path);
  }
  const profile = app.getPath("userData");
  writeFileSync(join(profile, "codex.json"), JSON.stringify({ executable: join(scratch, "disabled-codex.exe") }));
  app.requestSingleInstanceLock = () => true;
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("force-device-scale-factor", "1");
  app.on("web-contents-created", (_event, contents) => contents.setBackgroundThrottling(false));

  const { project, cards: [short, long] } = prepare(scratch);
  executorFullAccess(profile, project, long, true);
  const samples = [];
  let intercept;
  let lastReply;
  let settled = 0;
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, handler) => {
    if (channel !== "board:command") return register(channel, handler);
    register(channel, async (event, action, id, input) => {
      if (action !== "show") return handler(event, action, id, input);
      const start = performance.now();
      lastReply = { id, started: true };
      try {
        const read = () => handler(event, action, id, input);
        const reply = intercept ? await intercept(id, read) : await read();
        lastReply = { id, ipcHandlerMs: Math.round(performance.now() - start), reply };
        return reply;
      } finally {
        settled++;
      }
    });
  };
  const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
  const main = readFileSync(sourceUrl, "utf8");
  const windowOptions = "const window = new BrowserWindow({";
  const readRoute = "const result = input === undefined\n      ? await backgroundTaskDetails";
  const fallback = ".catch(() => callCli<Task>(project, [...args, id]))";
  let workerFallbacks = 0;
  globalThis.noteTaskDetailsFallback = () => { workerFallbacks++; };
  const preloadPath = 'fileURLToPath(new URL("./preload.cjs", import.meta.url))';
  const hiddenPreload = join(scratch, "hidden-preload.cjs");
  const preload = readFileSync(new URL("./preload.cjs", sourceUrl), "utf8");
  const originalCommand = 'command: (action, id, input) => ipcRenderer.invoke("board:command", action, id, input),';
  assert.ok(preload.includes(originalCommand));
  writeFileSync(hiddenPreload, preload.replace(originalCommand, `  command: async (action, id, input) => {
    if (action !== "show") return ipcRenderer.invoke("board:command", action, id, input);
    const start = performance.now();
    const result = await ipcRenderer.invoke("board:command", action, id, input);
    const end = performance.now();
    showTiming = { elapsed: end - start, receivedAt: performance.timeOrigin + end };
    return result;
  },`.trimStart()) + `
let showTiming;
contextBridge.exposeInMainWorld("taskDetailsTiming", () => showTiming);
`);
  const normalized = main.replaceAll("\r\n", "\n");
  assert.ok([windowOptions, readRoute, fallback, preloadPath].every(fragment => normalized.includes(fragment)));
  const source = normalized
    .replace(windowOptions, windowOptions + " show: false,")
    .replace(readRoute, readRoute.replace("input === undefined", "input === undefined && !globalThis.taskDetailsBaseline"))
    .replace(fallback, `.catch(() => {
      globalThis.noteTaskDetailsFallback();
      return callCli<Task>(project, [...args, id]);
    })`)
    .replace(preloadPath, JSON.stringify(hiddenPreload))
    .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href));
  const hiddenMain = join(scratch, "hidden-main.mjs");
  writeFileSync(hiddenMain, transformSync(source, { loader: "ts", format: "esm" }).code);
  await import(pathToFileURL(hiddenMain).href);
  const window = await until(() => {
    if (startupError) throw startupError;
    return BrowserWindow.getAllWindows()[0];
  }, "hidden desktop window");
  assert.equal(window.isVisible(), false);
  assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
  window.setContentSize(1440, 900);
  const evaluate = (fn, ...args) => window.webContents.executeJavaScript(
    `(${fn.toString()})(...${JSON.stringify(args)})`);
  await until(() => evaluate(() => Boolean(window.taskboard && typeof showTask === "function")), "desktop renderer");
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project] });
  await evaluate(() => window.taskboard.open());
  await until(() => evaluate(() => document.querySelectorAll(".task-card").length === 2), "fixture cards");

  const click = card => evaluate(title => {
    window.taskDetailsStarted = performance.now();
    [...document.querySelectorAll(".task-card")].find(node => node.textContent.includes(title)).click();
  }, card.title);
  const close = () => evaluate(() => document.querySelector("#close-sheet").click());
  const verify = card => until(() => evaluate(({ id, description, criterion, last }) => {
    const input = document.querySelector("#task-chat-input");
    if (!sheet.open || taskInSheet?.id !== id || !input || input.hidden || input.readOnly ||
        !input.getClientRects().length || !document.querySelector(".task-dialogue")?.textContent.includes(last) ||
        !document.querySelector(".task-chat .board-chat-views button") || !body.querySelector(".sheet-actions button") ||
        !body.textContent.includes(description) || !body.textContent.includes(criterion)) return false;
    const { elapsed, receivedAt } = window.taskDetailsTiming();
    return new Promise(resolvePaint => requestAnimationFrame(() => requestAnimationFrame(() => {
      const paint = performance.now();
      resolvePaint({
        clickToPaintMs: Math.round(paint - window.taskDetailsStarted),
        ipcRoundTripMs: Math.round(elapsed),
        renderAndFrameMs: Math.round(performance.timeOrigin + paint - receivedAt),
        revision: taskInSheet.revision, fullAccess: taskInSheet.executorFullAccess,
      });
    })));
  }, card), "details and enabled dialogue for " + card.id).catch(async error => {
    const state = await evaluate(() => ({
      open: sheet.open,
      task: taskInSheet?.id,
      history: taskInSheet?.history.length,
      body: body.textContent.slice(0, 300),
      side: document.querySelector("#task-side").textContent.slice(-350),
      input: Boolean(document.querySelector("#task-chat-input")?.getClientRects().length),
      actions: document.querySelectorAll(".sheet-actions button").length,
      tabs: document.querySelectorAll(".task-chat .board-chat-views button").length,
    }));
    console.error({ state, ipc: lastReply && { id: lastReply.id, error: lastReply.reply?.error } });
    throw error;
  });

  try {
    for (const [card, baseline] of [[short, true], [long, false], [short, false], [long, true]]) {
      globalThis.taskDetailsBaseline = baseline;
      for (const scenario of ["first", "repeat", "repeat", "repeat", "writer"]) {
        lastReply = undefined;
        const open = async () => {
          await click(card);
          return verify(card);
        };
        const result = scenario === "writer" ? await withBackgroundWriter(project, open) : await open();
        assert.equal(lastReply.id, card.id);
        assert.equal(lastReply.reply.data.history.length, card.length);
        assert.equal(result.fullAccess, card.id === long.id);
        samples.push({
          path: baseline ? "cli" : "worker", scenario, history: card.length, ...result,
          ipcHandlerMs: lastReply.ipcHandlerMs,
          ipcTransportMs: Math.max(0, result.ipcRoundTripMs - lastReply.ipcHandlerMs),
        });
        console.log(`${baseline ? "CLI" : "worker"} ${card.id} ${scenario}: ${result.clickToPaintMs} ms`);
        await close();
      }
    }
    globalThis.taskDetailsBaseline = false;

    let gate = Promise.withResolvers();
    intercept = async (id, read) => {
      const result = await read();
      if (id === short.id) await gate.promise;
      return result;
    };
    await click(short);
    await evaluate(id => { void showTask(id); }, long.id);
    await verify(long);
    const beforeSwitchReply = settled;
    gate.resolve();
    await until(() => settled > beforeSwitchReply, "late reply after switch");
    await verify(long);
    await close();

    gate = Promise.withResolvers();
    const beforeCloseReply = settled;
    await click(short);
    await close();
    gate.resolve();
    await until(() => settled > beforeCloseReply, "late reply after close");
    assert.equal(await evaluate(() => sheet.open || Boolean(taskInSheet)), false);

    intercept = (id, read) => id === short.id
      ? { ok: false, error: { code: "IO_ERROR", message: "Fixture read error" } } : read();
    await click(short);
    const retry = () => evaluate(() => [...body.querySelectorAll("button")]
      .find(button => /повтор|retry/i.test(button.textContent))?.textContent);
    const retryLabel = await until(retry, "retry button");
    intercept = undefined;
    await evaluate(label => [...body.querySelectorAll("button")].find(button => button.textContent === label).click(), retryLabel);
    await verify(short);
    const screenshot = await window.webContents.capturePage(undefined, { stayHidden: true });
    assert.deepEqual(screenshot.getSize(), { width: 1440, height: 900 });
    writeFileSync(join(artifacts, "task-details-dialogue.png"), screenshot.toPNG());
    await close();

    const oldRevision = lastReply.reply.data.revision;
    const stale = Promise.withResolvers();
    const replyReady = Promise.withResolvers();
    intercept = async (_id, read) => {
      const result = await read();
      replyReady.resolve();
      await stale.promise;
      return result;
    };
    await click(short);
    await replyReady.promise;
    short.description = "Описание после внешнего изменения";
    const updated = writeBoard(project, ["update", short.id], {
      revision: oldRevision, description: short.description, actor: "user", note: "Verify a newer revision.",
    });
    await until(() => evaluate((id, revision) => frame.board?.tasks.some(task =>
      task.id === id && task.revision === revision), short.id, updated.revision), "snapshot with newer revision");
    intercept = undefined;
    stale.resolve();
    assert.equal((await verify(short)).revision, updated.revision);
    await close();

    window.webContents.debugger.attach("1.3");
    for (let cycle = 0; cycle < 8; cycle++) {
      const card = cycle % 2 ? short : long;
      await click(card);
      await verify(card);
      await evaluate(() => {
        (window.taskDetailsPanels ??= []).push(new WeakRef(document.querySelector(".task-chat")));
      });
      await close();
      await until(() => evaluate(() => !document.querySelector(".task-chat") && !taskInSheet), "panel disposed");
    }
    await until(async () => {
      await window.webContents.debugger.sendCommand("HeapProfiler.collectGarbage");
      return evaluate(() => window.taskDetailsPanels.every(ref => !ref.deref()));
    }, "all eight closed panels collected");
    assert.equal(workerFallbacks, 0, "worker reads did not fall back to CLI");
    const result = {
      ...report(samples),
      checks: ["late switch reply", "late close reply", "fresh retry", "newer snapshot while loading",
        "eight collected panels", "1440×900 dialogue"],
    };
    writeFileSync(join(artifacts, "task-details-report.json"), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  } finally {
    BrowserWindow.getAllWindows().forEach(item => item.destroy());
  }
}

if (process.argv.includes("--cli-only")) {
  const scratch = mkdtempSync(join(tmpdir(), "ai-taskboard-task-details-"));
  try {
    await runWithoutElectron(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
} else {
  const { scratch, artifacts } = await electronCheck(import.meta.url, "task-details-loading", 720_000);
  const { app } = require("electron");
  void runElectron(scratch, artifacts).then(
    () => app.exit(0),
    error => {
      console.error(error);
      app.exit(1);
    },
  );
}
