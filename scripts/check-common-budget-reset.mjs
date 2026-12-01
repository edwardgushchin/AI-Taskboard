import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { managerGoalBinding } from "../src/cli/manager-goal.ts";
import { emptyTokenCounts } from "../src/cli/token-usage.ts";
import { dailyWindow, recordCodexDailyUsage } from "../src/desktop/codex-daily-budget.ts";
import { readManagerHistory, saveManagerHistory } from "../src/desktop/manager-history.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch } = await electronCheck(import.meta.url, "common-budget-reset", 90_000);
const { app, BrowserWindow } = await import("electron");
const require = createRequire(import.meta.url);
const { transformSync } = require("esbuild");
const profile = join(scratch, "profile");
const config = join(profile, "codex-common-budget.json");
const cliEntry = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const previous = new Date(2026, 10, 29, 8).getTime();
const { resetsAt } = dailyWindow(previous);
const realNow = Date.now.bind(Date);
const boards = [
  { name: "Electron2D", resetTime: "07:30", tokens: 40 },
  { name: "StellarDown", resetTime: "11:15", tokens: 60 },
].map(board => ({
  ...board,
  project: join(scratch, board.name),
  objective: "Saved goal for " + board.name,
  history: "Saved work for " + board.name,
  thread: randomUUID(),
  goalId: randomUUID(),
}));
const resumes = new Map();
let startupError;
process.on("unhandledRejection", error => { startupError = error; });

function cli(project, ...args) {
  const input = typeof args.at(-1) === "object" ? JSON.stringify(args.pop()) : undefined;
  if (input) args.push("--stdin");
  const result = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE,
    ["--disable-warning=ExperimentalWarning", cliEntry, "--project", project, "--json", ...args],
    { input, encoding: "utf8", windowsHide: true }));
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

function prepareBoard(board) {
  const { project, name, objective, goalId, thread, tokens, resetTime, history } = board;
  mkdirSync(project);
  cli(project, "init", { git: true });
  cli(project, "settings", { name, autoMode: false, codexDailyTokens: 1_000, codexDailyResetTime: resetTime });
  writeFileSync(managerGoalBinding(project), JSON.stringify({
    provider: "codex", id: thread, history: "local", goalId,
    goal: { objective, status: "active" }, budgetDeferred: true,
  }));
  saveManagerHistory(project, previous, randomUUID(), {
    lane: "work", goalId,
    items: [{ id: randomUUID(), type: "agentMessage", title: "", text: history, status: "completed", phase: "final_answer" }],
  });
  assert.ok(recordCodexDailyUsage(project, "manager", {
    id: randomUUID(), sequence: 1,
    records: [{
      ...emptyTokenCounts(), threadId: thread, turnId: randomUUID(), model: "fixture",
      incomplete: false, completedAt: previous, dailyTokens: tokens, dailyTokensExcludeCache: true,
    }],
  }));
  board.journal = join(project, ".tasks", "codex-daily-usage", "2026-11-29.json");
  board.journalBefore = readFileSync(board.journal);
}

async function until(label, probe) {
  const deadline = realNow() + 25_000;
  while (realNow() < deadline) {
    if (startupError) throw startupError;
    const result = await probe();
    if (result) return result;
    await delay(50);
  }
  throw new Error("Timed out waiting for " + label);
}

const read = path => JSON.parse(readFileSync(path, "utf8"));

function loadDesktop(unrelatedThread) {
  const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
  const cliUrl = new URL("./cli.ts", sourceUrl);
  const cliProcess = join(scratch, "cli-under-test.mjs");
  const command = "const command = packaged ? bundled : process.execPath;";
  const cliSource = readFileSync(cliUrl, "utf8");
  assert.ok(cliSource.includes(command));
  // Use Node from the launcher for source CLI children in the hidden test profile.
  const cliFixture = cliSource
    .replace(command, "const command = packaged ? bundled : process.env.TASKBOARD_CHECK_NODE;")
    .replaceAll("import.meta.url", JSON.stringify(cliUrl.href));
  writeFileSync(cliProcess, transformSync(cliFixture, { loader: "ts", format: "esm" }).code);
  let source = readFileSync(sourceUrl, "utf8").replaceAll("\r\n", "\n");
  // This check drives the real main-process scheduler without loading the renderer or contacting Codex.
  for (const [before, after] of [
    ["readTaskRunHistory, replyToBoard, replyToTask", "readTaskRunHistory, replyToTask"],
    ["const window = new BrowserWindow({", "const window = new BrowserWindow({ show: false,"],
    ["contextIsolation: true, sandbox: true", "offscreen: true, contextIsolation: true, sandbox: true"],
    ["state.ready = window.loadFile(fileURLToPath(html)).then", "state.ready = Promise.resolve().then"],
    ['const client = await configuredCodex(profile);\n  if (!client) return false;\n  return await withAccountServer(client, rpc => discoverBudgetBoards',
      'return await globalThis.budgetDiscoveryFixture(rpc => discoverBudgetBoards'],
  ]) {
    assert.ok(source.includes(before), before);
    source = source.replace(before, after);
  }
  globalThis.budgetDiscoveryFixture = async discover => discover({
    request: async (method, { archived }) => {
      assert.equal(method, "thread/list");
      return { data: archived ? [] : [unrelatedThread, ...boards.map(board => ({
        id: board.thread, cwd: board.project, updatedAt: previous / 1000,
      }))] };
    },
  });
  globalThis.resumeFixture = async (_profile, project, _prompt, _images, _action, _tools, _instructions, _signal, session) => {
    const board = boards.find(item => item.project === project);
    assert.ok(board);
    assert.equal(session.id, board.thread);
    assert.equal(session.resumeGoal, true);
    resumes.set(project, (resumes.get(project) ?? 0) + 1);
    session.onGoal({ objective: board.objective, status: "active" });
    session.onTurnEnded();
    return { text: "Resumed " + board.name, model: "fixture" };
  };
  source = "const replyToBoard = (...args) => globalThis.resumeFixture(...args);\n" + source
    .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => {
      const dependency = path === "./cli.ts" ? pathToFileURL(cliProcess) : new URL(path, sourceUrl);
      return "from " + JSON.stringify(dependency.href);
    });
  source += "\nglobalThis.budgetApp = { commonCodexBalance, boardCodexBudget, subscriptions, windowStates };\n";
  const entry = join(scratch, "main-under-test.mjs");
  writeFileSync(entry, transformSync(source, { loader: "ts", format: "esm" }).code);
  require(entry);
}

async function run() {
  mkdirSync(profile);
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  for (const board of boards) prepareBoard(board);
  writeFileSync(config, JSON.stringify({ limit: 100, disabled: [], projects: [] }));
  writeFileSync(join(profile, "project-tabs.json"), JSON.stringify([{ projects: boards.map(board => board.project) }]));
  symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"),
    process.platform === "win32" ? "junction" : "dir");
  const id = randomUUID();
  const path = join(scratch, "unrelated.jsonl");
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id } }) + "\n" +
    '{"type":"event_msg","payload":{"text":"' + "x".repeat(2 * 1024 * 1024) + '"}}\n');
  app.setPath("userData", profile);
  app.setPath("appData", scratch);
  app.disableHardwareAcceleration();
  app.requestSingleInstanceLock = () => true;
  app.on("web-contents-created", (_event, contents) => {
    contents.setBackgroundThrottling(false);
    contents.on("console-message", details => {
      if (details.level === "error") console.error(details.message);
    });
  });
  const startedAt = realNow();
  Date.now = () => previous + (realNow() - startedAt);
  loadDesktop({ id, path, cwd: scratch, updatedAt: previous / 1000 });
  const window = await until("hidden board window", () => BrowserWindow.getAllWindows()[0]);
  assert.equal(window.isVisible(), false);
  assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
  const { commonCodexBalance: balance, boardCodexBudget, subscriptions, windowStates } = globalThis.budgetApp;
  await until("both board subscriptions", () => boards.every(board => subscriptions.get(board.project)?.tabs.size))
    .catch(error => {
      console.error("Board tabs:", windowStates.get(window.webContents.id)?.tabs.map(({ project, loading, error }) => ({
        project, loading, error,
      })));
      throw error;
    });
  await until("completed import and exhausted budget", () => {
    return balance()?.reason === "exhausted" && read(config).legacyImported;
  });
  assert.deepEqual(balance(), { limit: 100, spent: 100, remaining: 0, resetsAt, reason: "exhausted" });
  for (const { project, resetTime } of boards) {
    const { settings } = subscriptions.get(project).board;
    assert.equal(boardCodexBudget(project, settings).resetsAt, dailyWindow(previous, resetTime).resetsAt);
  }
  assert.equal(resumes.size, 0);
  console.log("PASS imported 100 tokens from both boards, despite clipped rollout, before reaching the reset");
  Date.now = () => resetsAt + (realNow() - startedAt);
  await until("available budget after the scheduled reset", () => {
    const current = balance();
    return current?.remaining === 100 && !current.reason;
  });
  assert.equal(balance().spent, 0);
  assert.equal(balance().resetsAt, dailyWindow(resetsAt).resetsAt);
  console.log("PASS common budget available after 09:00: spent=0, remaining=100, next reset at local 09:00");
  for (const board of boards) {
    await until(board.name + " goal recovery", () => {
      if (!resumes.get(board.project)) return false;
      const history = readManagerHistory(board.project, null, "work");
      return history.turns.some(turn => turn.items.some(item => item.text === "Resumed " + board.name));
    });
    const saved = read(managerGoalBinding(board.project));
    assert.equal(saved.id, board.thread);
    assert.equal(saved.goalId, board.goalId);
    assert.deepEqual(saved.goal, { objective: board.objective, status: "active" });
    assert.equal(saved.budgetDeferred, undefined);
    const { turns } = readManagerHistory(board.project, null, "work");
    assert.equal(turns.flatMap(turn => turn.items).filter(item => item.text === board.history).length, 1);
    const journalAfter = readFileSync(board.journal);
    assert.deepEqual(journalAfter, board.journalBefore);
    assert.equal(cli(board.project, "settings").codexDailyResetTime, board.resetTime);
    const { settings } = subscriptions.get(board.project).board;
    assert.equal(boardCodexBudget(board.project, settings).resetsAt, dailyWindow(resetsAt, board.resetTime).resetsAt);
    console.log("PASS " + board.name + ": same saved goal and thread, " + board.tokens +
      " historical tokens preserved, board reset still " + board.resetTime);
  }
  assert.deepEqual(boards.map(board => resumes.get(board.project)), [1, 1]);
  assert.equal(window.isVisible(), false);
  console.log("PASS once per board, hidden throughout; Electron " + process.versions.electron);
}

void run().then(() => {
  Date.now = realNow;
  app.quit();
}).catch(error => {
  Date.now = realNow;
  console.error(error);
  app.exit(1);
});
