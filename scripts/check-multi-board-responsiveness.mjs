import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { app, BrowserWindow, ipcMain } from "electron";
import { registerRuntime, runtimeEntries } from "../src/desktop/board-runtime.ts";
import { saveManagerHistory } from "../src/desktop/manager-history.ts";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const mainUrl = new URL("../src/desktop/main.ts", import.meta.url);
const holdMs = 700;
const baseline = process.argv.includes("--baseline");

function cli(project, args, input) {
  const result = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE, [
    "--disable-warning=ExperimentalWarning", join(root, "src/cli/main.ts"), "--project", project,
    "--json", ...args, ...(input ? ["--stdin"] : []),
  ], { encoding: "utf8", windowsHide: true, input: input && JSON.stringify(input) }));
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

async function waitFor(predicate, label) {
  const deadline = performance.now() + 25_000;
  while (!await predicate()) {
    assert.ok(performance.now() < deadline, "Timed out: " + label);
    await delay(20);
  }
}

async function holdRuntime(project) {
  const worker = new Worker(
    "const { parentPort, workerData } = require('node:worker_threads');\n" +
    "const { DatabaseSync } = require('node:sqlite');\n" +
    "const db = new DatabaseSync(workerData.path);\n" +
    "db.exec('BEGIN IMMEDIATE');\n" +
    "parentPort.postMessage(Date.now());\n" +
    "setTimeout(() => { db.exec('ROLLBACK'); db.close(); parentPort.postMessage(Date.now()); }, workerData.holdMs);",
    { eval: true, workerData: { path: join(project, ".tasks", ".runtime.sqlite"), holdMs } },
  );
  try {
    const [lockedAt] = await once(worker, "message");
    const releasedAt = once(worker, "message").then(([at]) => at);
    return { worker, lockedAt, releasedAt };
  } catch (error) {
    await worker.terminate();
    throw error;
  }
}

function installMain(scratch, boards, snapshots, ipc, frames) {
  const { transformSync } = require("esbuild");
  symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"), "junction");
  app.setPath("userData", join(scratch, "profile"));
  app.setPath("appData", join(scratch, "app-data"));
  app.requestSingleInstanceLock = () => true;
  app.disableHardwareAcceleration();
  app.on("web-contents-created", (_event, contents) => contents.setBackgroundThrottling(false));
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, callback) => handle(channel, async (event, ...args) => {
    const start = Date.now();
    let result;
    try {
      result = await callback(event, ...args);
      return result;
    } finally {
      const operation = channel === "board:queue" ? args[1] : undefined;
      const error = result?.error ?? result?.data?.error;
      ipc.push({ channel: operation ? channel + ":" + operation : channel, start, end: Date.now(), error });
    }
  });
  globalThis.measureBoardFrame = (ms, delivered) => frames.push({ at: Date.now(), ms, delivered });
  globalThis.initialBoardSnapshot = project => ({ ok: true, data: snapshots.get(project) });
  globalThis.fixtureManagerReply = async (_profile, project, prompt, _images, _call, _tools, _instructions, _signal, options) => {
    assert.equal(project, boards[0]);
    if (globalThis.fixtureReview) {
      options.onControl({ steer: async () => {} }, "fixture");
      const stopped = once(_signal, "abort");
      globalThis.fixtureReview.resolve();
      await stopped;
      return { interrupted: true };
    }
    await delay(35);
    const thread = "a1111111-1111-4111-8111-111111111111";
    options.save(thread);
    options.onTurnAccepted(thread, "fixture-turn");
    await delay(75);
    return { text: "Fixture reply for " + prompt, model: "fixture" };
  };
  const source = readFileSync(mainUrl, "utf8")
    .replaceAll("import.meta.url", JSON.stringify(mainUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, mainUrl).href))
    .replace("const window = new BrowserWindow({", "const window = new BrowserWindow({ show: false, focusable: false,")
    .replace(/await callCli<Board>\(project, \[create \? "init" : "list", "--compact"\],\s*create \? \{ git: create !== "manual", boardType: create, provider \} : undefined\)/,
      "await globalThis.initialBoardSnapshot(project)")
    .replace("release.run(async () => dispatch(", "release.run(async () => globalThis.fixtureManagerReply(")
    .replace('return await read(app.getPath("userData"));', "return undefined;")
    .replace('await chatModels(app.getPath("userData"), project)', "[]")
    .replace("const pollUpdates = () => { void applicationUpdates.check(true); };", "const pollUpdates = () => {};")
    .replace("const next = frame(state);", "const started = performance.now(); const next = frame(state);")
    .replace("const changed = boardChanged || !owner.lastFrame?.equals(serialized);",
      "$& globalThis.measureBoardFrame(performance.now() - started, changed);");
  assert.ok(source.includes("show: false, focusable: false,"));
  assert.ok(source.includes("await globalThis.initialBoardSnapshot(project)"));
  assert.ok(source.includes("release.run(async () => globalThis.fixtureManagerReply("));
  assert.ok(!source.includes('return await read(app.getPath("userData"));'));
  assert.ok(source.includes("globalThis.measureBoardFrame(performance.now() - started"));
  mkdirSync(app.getPath("userData"), { recursive: true });
  writeFileSync(join(app.getPath("userData"), "project-tabs.json"), JSON.stringify([{ projects: boards, active: boards[0] }]));
  const entry = join(scratch, "main-under-test.mjs");
  const instrumented = source +
    "\nglobalThis.responsivenessCheck = { agentSlots, createWindow, windowStates, runBoardRequest, projectOperations };";
  writeFileSync(entry, transformSync(instrumented, { loader: "ts", format: "esm" }).code);
  require(entry);
}

function setupBoards(scratch) {
  const boards = ["north", "south", "west"].map(name => join(scratch, name));
  for (const [index, project] of boards.entries()) {
    mkdirSync(project);
    cli(project, ["init"], { git: false });
    cli(project, ["settings"], { autoMode: false });
    const card = cli(project, ["create"], plannedDraft({ title: "Responsiveness " + index, criteria: ["Checked"] }));
    confirmFixtureDraft(project, card.id);
    const approved = cli(project, ["approve", card.id], { revision: card.revision });
    cli(project, ["start", card.id], { revision: approved.revision });
    for (let entry = 0; entry < [24, 8, 11][index]; entry++) {
      registerRuntime(project, { kind: "slot", role: "executor", task: entry === 0 ? card.id : "fixture:" + entry });
    }
  }
  const chatProject = boards[0];
  for (const [index, label] of ["first saved message", "second saved message"].entries()) {
    saveManagerHistory(chatProject, Date.now() + index, "11111111-1111-4111-8111-11111111111" + index, {
      lane: "chat",
      items: [],
      message: { text: label, files: [] },
    });
  }
  const background = registerRuntime(boards[2], { kind: "task", task: "manager:background" });
  const snapshots = new Map(boards.map(project => [project, cli(project, ["list", "--compact"])]));
  return { boards, background, snapshots };
}

async function checkCancelledReview(window, board) {
  const { agentSlots, runBoardRequest, projectOperations } = globalThis.responsivenessCheck;
  const project = board.project;
  const activeTimers = new Set();
  const startTimer = globalThis.setTimeout;
  const stopTimer = globalThis.clearTimeout;
  const update = agentSlots.update;
  let schedulingUpdate = false;
  let createdTimers = 0;
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (!schedulingUpdate) return startTimer(callback, ms, ...args);
    const timer = startTimer((...values) => {
      activeTimers.delete(timer);
      callback(...values);
    }, ms, ...args);
    activeTimers.add(timer);
    createdTimers++;
    return timer;
  };
  globalThis.clearTimeout = timer => {
    activeTimers.delete(timer);
    stopTimer(timer);
  };
  agentSlots.update = (...args) => {
    schedulingUpdate = true;
    try {
      return update(...args);
    } finally {
      schedulingUpdate = false;
    }
  };
  globalThis.fixtureReview = Promise.withResolvers();
  const review = runBoardRequest(window.webContents, board, "Fixture review", [], false, false, undefined, ["T-0001"]);
  try {
    await Promise.race([
      globalThis.fixtureReview.promise,
      review.then(result => assert.fail("Review finished before starting: " + JSON.stringify(result))),
    ]);
    const [operation] = projectOperations.get(project);
    const lock = await holdRuntime(project);
    try {
      operation.controller.abort();
      await review;
      assert.equal(createdTimers, 1, "Clearing review activity under lock must exercise the retry");
      assert.equal(activeTimers.size, 0, "Review cancellation left a publication timer active");
      assert.ok(!runtimeEntries(project).some(entry => entry.task === "manager:background"));
      console.log("Cancelled active review while the runtime was locked: 1 retry timer created, 0 left.");
      return { createdTimers, remainingTimers: activeTimers.size };
    } finally {
      await lock.worker.terminate();
    }
  } finally {
    for (const timer of activeTimers) stopTimer(timer);
    globalThis.setTimeout = startTimer;
    globalThis.clearTimeout = stopTimer;
    agentSlots.update = update;
    delete globalThis.fixtureReview;
  }
}

export async function checkMultiBoardResponsiveness({ scratch, artifacts }) {
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  const { boards, background, snapshots } = setupBoards(scratch);
  const [north, south, west] = boards;
  const ipc = [];
  const frames = [];
  installMain(scratch, boards, snapshots, ipc, frames);
  try {
    await waitFor(() => BrowserWindow.getAllWindows().length === 1, "restored window");
    const window = BrowserWindow.getAllWindows()[0];
    const { agentSlots, createWindow, windowStates } = globalThis.responsivenessCheck;
    await windowStates.get(window.webContents.id).ready;
    const evaluate = source => window.webContents.executeJavaScript(source);
    try {
      await waitFor(() => evaluate("window.taskboard && typeof frame !== 'undefined' && frame.board && " +
        "!frame.loading && document.querySelectorAll('.project-tab-button').length === 3"), "three loaded tabs in the renderer");
    } catch (error) {
      console.error("Startup state:", await evaluate("typeof frame === 'undefined' ? document.readyState : " +
        "({ project: frame.project, hasBoard: Boolean(frame.board), error: frame.error, loading: frame.loading, " +
        "tabs: frame.tabs?.length, visibleTabButtons: document.querySelectorAll('.project-tab-button').length })"));
      throw error;
    }
    assert.equal(window.isVisible(), false);
    assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
    const reviewCancellation = baseline ? undefined : await checkCancelledReview(window, snapshots.get(north));
    if (process.argv.includes("--review-cancel-only")) return;
    const tab = project => "Array.from(document.querySelectorAll('.project-tab')).find(node => " +
      "node.dataset.project === " + JSON.stringify(project) + ").querySelector('.project-tab-button')";
    const metrics = [];
    let sequence = 0;
    const action = async (name, run, when, channel, secondaryChannel, alongside) => {
      const lock = await holdRuntime(west);
      const firstIpc = ipc.length;
      const sentAt = lock.lockedAt + 200;
      sequence += 2;
      const items = [{ id: "activity-" + sequence, type: "agentMessage", status: "completed", text: name }];
      const state = { id: "fixture-manager", lane: "maintenance", phase: "running", startedAt: lock.lockedAt,
        live: { sequence, items } };
      try {
        const browser = evaluate("(async () => {\n" +
          "await new Promise(resolve => setTimeout(resolve, Math.max(0, " + sentAt + " - Date.now())));\n" +
          "const start = Date.now();\n" +
          "const begin = performance.now();\n" +
          "await (async () => { " + run + " })();\n" +
          "const dispatched = performance.now() - begin;\n" +
          "const deadline = performance.now() + 10000;\n" +
          "while (!(" + when + ")) {\n" +
          "  if (performance.now() > deadline) throw Error('DOM condition: ' + " + JSON.stringify(when) + ");\n" +
          "  await new Promise(resolve => setTimeout(resolve, 10));\n" +
          "}\n" +
          "const ready = Date.now();\n" +
          "await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));\n" +
          "return { start, dispatched, ready, paint: Date.now() };\n" +
          "})()");
        let publishAt;
        let publishReturned;
        const publish = delay(45).then(() => {
          publishAt = Date.now();
          agentSlots.update(west, "manager:background", { ...state, live: { sequence: sequence - 1, items: [] } }, background.id);
          agentSlots.update(west, "manager:background", state, background.id);
          publishReturned = Date.now();
        });
        const concurrent = alongside ? delay(200).then(alongside) : undefined;
        const [renderer, releasedAt] = await Promise.all([browser, lock.releasedAt, publish, concurrent]);
        const calls = ipc.slice(firstIpc);
        const request = channel && calls.find(call => call.channel === channel && call.start >= renderer.start - 5);
        const secondary = secondaryChannel && calls.find(call => call.channel === secondaryChannel && call.start >= renderer.start - 5);
        assert.ok(!channel || request, "Missing IPC for " + name);
        assert.ok(!secondaryChannel || secondary, "Missing second IPC for " + name);
        const windowFrames = frames.filter(frame => frame.at >= publishAt && frame.at <= renderer.paint);
        const { user, system } = process.cpuUsage();
        metrics.push({ name, lockHeldMs: releasedAt - lock.lockedAt,
          mainPublishCallMs: publishReturned - publishAt, issuedWhilePublishing: renderer.start >= publishAt,
          ipcStartedWhileLocked: request ? request.start < releasedAt : null,
          ipcWaitMs: request ? Math.max(0, request.start - renderer.start) : null, ipcHandlerMs: request ? request.end - request.start : null,
          secondaryHandlerMs: secondary ? secondary.end - secondary.start : null,
          rendererDispatchMs: +renderer.dispatched.toFixed(2), rendererReadyMs: renderer.ready - renderer.start,
          rendererPaintMs: renderer.paint - renderer.start, frameCount: windowFrames.length,
          frameDeliveryCount: windowFrames.filter(frame => frame.delivered).length,
          frameBuildAndCompareMs: +windowFrames.reduce((total, frame) => total + frame.ms, 0).toFixed(2),
          mainCpuMsSinceStart: (user + system) / 1000, mainRssMiB: Math.round(process.memoryUsage.rss() / 1048576) });
        assert.ok(renderer.start < releasedAt && renderer.start >= publishAt, "Renderer did not issue the action during contention: " + name);
        await waitFor(() => runtimeEntries(west).find(entry => entry.id === background.id)?.state?.live?.sequence === sequence,
          "live publication after release");
      } catch (error) {
        console.error(name, ipc.slice(firstIpc).filter(call => call.channel.startsWith("board:") && call.error));
        throw error;
      } finally {
        await lock.worker.terminate();
      }
    };

    for (let cycle = 0; cycle < 3; cycle++) {
      await action("tab switch", tab(south) + ".click();", "frame.project === " + JSON.stringify(south), "board:selectTab");
      await action("tab switch back", tab(north) + ".click();", "frame.project === " + JSON.stringify(north), "board:selectTab");
      await action("board settings modal", "boardSettings();", "sheet.open");
      await evaluate("sheet.close()");
      await action("card details", "document.querySelector('.task-card').click();", "sheet.open && taskInSheet?.id === 'T-0001'", "board:command");
      await action("IPC on an open card", "await window.taskboard.bootstrap();", "sheet.open && taskInSheet?.id === 'T-0001'", "board:bootstrap");
      await action("task chat", "await showTask('T-0001', true);",
        "Boolean(document.querySelector('#task-chat-input')?.checkVisibility())", "board:command");
      await action("task run history", "const result = await window.taskboard.taskRunHistory('T-0001');\n" +
        "if (!result.ok) throw Error(JSON.stringify(result));", "sheet.open", "board:taskRunHistory");
      await action("chat input", "const input = document.querySelector('#task-chat-input');\n" +
        "input.focus(); input.value = 'retained draft'; input.setSelectionRange(2, 5);\n" +
        "input.dispatchEvent(new Event('input', { bubbles: true }));",
      "document.activeElement.id === 'task-chat-input' && document.activeElement.value === 'retained draft'");
      const slot = registerRuntime(north, { kind: "task", task: "T-0001" });
      await waitFor(() => evaluate("frame.replyingTasks.includes('T-0001')"), "new task activity");
      slot();
      await waitFor(() => evaluate("!frame.replyingTasks.includes('T-0001')"), "removed task activity");
      assert.equal(await evaluate("document.activeElement.id === 'task-chat-input' && " +
        "document.activeElement.value === 'retained draft' && document.activeElement.selectionStart === 2 && " +
        "document.activeElement.selectionEnd === 5"), true);
      await evaluate("sheet.close()");
      await action("manager chat", "document.querySelector('.draft-input textarea').click();",
        "document.querySelector('.board-chat-log')?.textContent.includes('second saved message') && " +
        "getComputedStyle(document.querySelector('.board-chat')).visibility === 'visible'");
      await action("saved manager history", "const result = await window.taskboard.boardHistory(frame.project, null, 'chat');\n" +
        "if (!result.ok || !result.data.turns.length) throw Error(JSON.stringify(result));",
        "document.querySelector('.board-chat-log').textContent.includes('second saved message')", "board:history");
      assert.equal(await evaluate("(() => { const text = document.querySelector('.board-chat-log').textContent; " +
        "return text.includes('first saved message') && text.indexOf('first saved message') < text.indexOf('second saved message'); })()"), true);
      const message = "queued message " + cycle;
      await action("send confirmation", "const input = document.querySelector('.draft-input textarea');\n" +
        "input.value = " + JSON.stringify(message) + "; input.dispatchEvent(new Event('input', { bubbles: true }));\n" +
        "input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));",
        "document.querySelector('.draft-input textarea').value === '' && " +
        "document.querySelector('.board-chat-log').textContent.includes(" + JSON.stringify("Fixture reply for " + message) + ")",
      "board:queue:add-direct", "board:request");
      const history = await evaluate("window.taskboard.boardHistory(" + JSON.stringify(north) + ", null, 'chat')");
      assert.equal(history.data.turns.flatMap(turn => turn.messages).filter(saved => saved.text === message).length, 1);
      await evaluate("document.querySelector('.lane-title').click()");
    }
    const probe = metrics.filter(sample => sample.name === "IPC on an open card");
    assert.ok(probe.every(sample => sample.ipcStartedWhileLocked === !baseline), JSON.stringify(probe));
    const secondState = createWindow([south]);
    await secondState.ready;
    const second = secondState.window;
    assert.equal(second.isVisible(), false);
    await action("close inactive tab", "await window.taskboard.closeTab(" + JSON.stringify(south) + ");",
      "document.querySelectorAll('.project-tab').length === 2", "board:closeTab", undefined, async () => {
        const closed = once(second, "closed");
        second.close();
        await closed;
      });
    assert.equal(BrowserWindow.getAllWindows().length, 1);
    assert.equal(await evaluate("frame.project"), north);

    const files = ["scripts/check-board.mjs", "scripts/check-multi-board-responsiveness.mjs",
      "src/desktop/main.ts", "src/desktop/agent-limits.ts", "src/desktop/board-runtime.ts", "src/cli/storage.ts",
      "src/desktop/renderer.js", "src/desktop/chat.js", "src/desktop/preload.cjs"];
    const hashes = Object.fromEntries(files.map(path => [path,
      createHash("sha256").update(readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n")).digest("hex")]));
    const version = execFileSync(process.env.TASKBOARD_CHECK_NODE, ["--version"], { encoding: "utf8", windowsHide: true }).trim();
    const report = { baseline, version, electron: process.versions.electron, chromium: process.versions.chrome,
      platform: process.platform + "/" + process.arch, holdMs, hashRepresentation: "UTF-8 source with LF",
      hashes, metrics, reviewCancellation };
    writeFileSync(join(artifacts, baseline ? "multi-board-before.json" : "multi-board-after.json"), JSON.stringify(report, null, 2) + "\n");
    console.log("Hidden three-board checks passed (" + metrics.length + " actions); independent IPC wait (ms): " +
      probe.map(sample => sample.ipcWaitMs).join(", "));
  } finally {
    background();
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
  }
}
