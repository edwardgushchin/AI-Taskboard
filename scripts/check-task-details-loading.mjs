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
const series = [
  { path: "cli", history: 8 },
  { path: "worker", history: 480 },
  { path: "worker", history: 8 },
  { path: "cli", history: 480 },
];

function gitBlobSha256(path) {
  const run = (args, input) => execFileSync("git", args, {
    cwd: root, input, windowsHide: true, encoding: "utf8",
  }).trim();
  const expected = run(["hash-object", "--path=" + path, "--", path]);
  const checkout = readFileSync(join(root, path));
  const withoutCrlf = Buffer.from(checkout.toString("utf8").replaceAll("\r\n", "\n"), "utf8");
  const blob = [checkout, withoutCrlf].find(bytes => run(["hash-object", "--no-filters", "--stdin"], bytes) === expected);
  assert.ok(blob, "Cannot reproduce Git blob for " + path);
  return createHash("sha256").update(blob).digest("hex");
}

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
    rawGitBlobSha256: Object.fromEntries(["src/cli/main.ts", "src/desktop/main.ts", "src/desktop/renderer.js"]
      .map(path => [path, gitBlobSha256(path)])),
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

async function runElectron(runDirectory, artifacts, seriesIndex) {
  const scratch = join(runDirectory, "series-" + seriesIndex);
  mkdirSync(scratch);
  const plan = series[seriesIndex];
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
    const card = plan.history === short.length ? short : long;
    globalThis.taskDetailsBaseline = plan.path === "cli";
    for (const scenario of ["cold", "repeat", "repeat", "repeat", "writer"]) {
      if (scenario === "cold") {
        assert.equal(settled, 0);
        assert.equal(lastReply, undefined);
      }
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
        ...plan, scenario, ...result,
        ipcHandlerMs: lastReply.ipcHandlerMs,
        ipcTransportMs: Math.max(0, result.ipcRoundTripMs - lastReply.ipcHandlerMs),
      });
      console.log(`${plan.path} ${card.id} ${scenario}: ${result.clickToPaintMs} ms`);
      await close();
    }
    assert.equal(workerFallbacks, 0, "worker reads did not fall back to CLI");
    writeFileSync(join(scratch, "samples.json"), JSON.stringify({
      seriesIndex, profile: "series-" + seriesIndex, mainPid: process.pid,
      rendererPid: window.webContents.getOSProcessId(), plan, samples,
    }));
    if (seriesIndex !== series.length - 1) return;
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

    const originalTag = "Архивная исходная метка";
    const revisedTag = "Архивная новая метка";
    const archived = writeBoard(project, ["create"], plannedDraft({ title: "Архивная карточка", tags: [originalTag] }));
    writeBoard(project, ["cancel", archived.id], { reason: "Archive fixture." });
    writeBoard(project, ["archive", "cancelled"], {});
    const waitForTag = tag => until(() => evaluate((id, expected) =>
      frame.board?.archived.some(item => item.id === id && item.tags?.includes(expected)), archived.id, tag),
    "archive snapshot with " + tag);
    const verifyArchive = async (fresh, previous, expected) => {
      await until(() => evaluate(({ id, revision, history, fresh, previous }) => {
        const tags = document.querySelector("#task-sheet-tags")?.textContent;
        return taskInSheet?.id === id && taskInSheet.revision === revision &&
          taskInSheet.history.length === history && tags?.includes(fresh) && !tags.includes(previous);
      }, { id: archived.id, revision: expected.revision, history: expected.history.length, fresh, previous }),
      "archived details, history and visible tag");
    };
    await waitForTag(originalTag);
    const archiveGate = Promise.withResolvers();
    const oldArchive = Promise.withResolvers();
    intercept = async (_id, read) => {
      const result = await read();
      oldArchive.resolve(result.data);
      await archiveGate.promise;
      return result;
    };
    await evaluate(id => { void showTask(id); }, archived.id);
    const beforeEdit = await oldArchive.promise;
    assert.deepEqual(beforeEdit.tags, [originalTag]);
    assert.equal(await evaluate(() => taskInSheet), undefined);
    const edited = writeBoard(project, ["tag", "assign", archived.id], {
      revision: beforeEdit.revision, tags: [revisedTag],
    });
    await waitForTag(revisedTag);
    intercept = undefined;
    archiveGate.resolve();
    await verifyArchive(revisedTag, originalTag, edited);
    await close();
    const restored = writeBoard(project, ["tag", "assign", archived.id], {
      revision: edited.revision, tags: [originalTag],
    });
    await waitForTag(originalTag);
    await evaluate(id => { void showTask(id); }, archived.id);
    await verifyArchive(originalTag, revisedTag, restored);
    await close();

    window.webContents.debugger.attach("1.3");
    const retainedCycles = async () => {
      await window.webContents.debugger.sendCommand("HeapProfiler.collectGarbage");
      return evaluate(() => window.taskDetailsPanels.flatMap((ref, index) => ref.deref() ? [index + 1] : []));
    };
    const memory = [];
    for (const retain of [false, true]) {
      await evaluate(() => {
        window.taskDetailsPanels = [];
        window.memoryControl = [];
      });
      for (let cycle = 0; cycle < 8; cycle++) {
        const card = cycle % 2 ? short : long;
        await click(card);
        await verify(card);
        await evaluate(retain => {
          const panel = document.querySelector(".task-chat");
          window.taskDetailsPanels.push(new WeakRef(panel));
          if (retain) window.memoryControl.push(panel);
        }, retain);
        await close();
        await until(() => evaluate(() => !document.querySelector(".task-chat") && !taskInSheet), "panel disposed");
      }
      if (!retain) await until(async () => !(await retainedCycles()).length, "all eight closed panels collected");
      const retained = await retainedCycles();
      assert.deepEqual(retained, retain ? [1, 2, 3, 4, 5, 6, 7, 8] : []);
      memory.push({ mode: retain ? "positive-control" : "normal", cycles: 8, retained });
    }
    await evaluate(() => { window.memoryControl = []; });
    await until(async () => !(await retainedCycles()).length, "positive control released");
    memory[1].retainedAfterRelease = await retainedCycles();
    assert.equal(workerFallbacks, 0, "worker reads did not fall back to CLI");
    const sessions = series.map((_, index) =>
      JSON.parse(readFileSync(join(runDirectory, "series-" + index, "samples.json"), "utf8")));
    assert.equal(new Set(sessions.map(session => session.mainPid)).size, series.length);
    const result = {
      ...report(sessions.flatMap(session => session.samples)),
      sessions: sessions.map(({ samples: _, ...session }) => session),
      memory,
      checks: ["late switch reply", "late close reply", "fresh retry", "newer snapshot while loading",
        "late archived reply after tag edit and tag restoration", "eight collected panels",
        "eight intentionally retained panels detected and released", "1440×900 dialogue"],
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
  const phases = series.map((_, index) => ["--series", String(index)]);
  const { scratch, artifacts } = await electronCheck(import.meta.url, "task-details-loading", 720_000, phases);
  const seriesIndex = Number(process.argv[process.argv.indexOf("--series") + 1]);
  const { app } = require("electron");
  void runElectron(scratch, artifacts, seriesIndex).then(
    () => app.exit(0),
    error => {
      console.error(error);
      app.exit(1);
    },
  );
}
