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

const { scratch } = await electronCheck(import.meta.url, "common-budget-reset", 120_000);
const { app } = await import("electron");
const require = createRequire(import.meta.url);
const { transformSync } = require("esbuild");
const profile = join(scratch, "profile");
const config = join(profile, "codex-common-budget.json");
const historyImportOnly = process.argv.includes("--history-import-only");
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
  turn: randomUUID(),
}));
const resumes = new Map();
const confirmedBudgetTurns = new Set();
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
  const { project, name, objective, goalId, thread, turn, tokens, resetTime, history } = board;
  const runId = randomUUID();
  mkdirSync(project);
  cli(project, "init", { git: true });
  cli(project, "settings", { name, autoMode: true, codexDailyTokens: 1_000, codexDailyResetTime: resetTime });
  writeFileSync(managerGoalBinding(project), JSON.stringify({
    provider: "codex", id: thread, history: "local", goalId,
    goal: { objective, status: "active" }, budgetDeferred: true, resumeRunId: runId,
    budgetCompletedTurnId: board === boards[0] ? turn : undefined,
  }));
  saveManagerHistory(project, previous, runId, {
    lane: "work", goalId,
    provider: { threadId: thread, turnId: turn, clientId: randomUUID() },
    items: [{
      id: randomUUID(), threadId: thread, providerTurnId: turn, type: "agentMessage",
      title: "", text: history, status: "completed", phase: "final_answer",
    }],
  });
  assert.ok(recordCodexDailyUsage(project, "manager", {
    id: randomUUID(), sequence: 1,
    records: [{
      ...emptyTokenCounts(), threadId: thread, turnId: turn, model: "fixture",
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
    .replace('"./cli-snapshot.ts"', JSON.stringify(new URL("./cli-snapshot.ts", cliUrl).href))
    .replaceAll("import.meta.url", JSON.stringify(cliUrl.href));
  writeFileSync(cliProcess, transformSync(cliFixture, { loader: "ts", format: "esm" }).code);
  let source = readFileSync(sourceUrl, "utf8").replaceAll("\r\n", "\n");
  globalThis.budgetQuotaFixture = () => ({
    provider: "Codex",
    state: "ready",
    observedAt: Date.now(),
    windows: [{ name: "Primary", remaining: Date.now() < resetsAt ? 0 : 75 }],
  });
  // Use the real renderer and scheduler, with no calls to the provider.
  for (const [before, after] of [
    ["readTaskRunHistory, replyToBoard, replyToTask", "readTaskRunHistory, replyToTask"],
    ["readLastTaskTurn,", ""],
    ['readCodexProviderLimits()', 'Promise.resolve(globalThis.budgetQuotaFixture())'],
    ['applicationUpdates.check(true)', 'Promise.resolve()'],
    ['const client = await configuredCodex(profile);\n  if (!client) return false;\n  return await withAccountServer(client, rpc => discoverBudgetBoards',
      'return await globalThis.budgetDiscoveryFixture(rpc => discoverBudgetBoards'],
  ]) {
    assert.ok(source.includes(before), before);
    source = source.replace(before, after);
  }
  globalThis.budgetDiscoveryFixture = async discover => discover({
    request: async (method, { archived }) => {
      assert.equal(method, "thread/list");
      return { data: archived ? [] : [unrelatedThread, ...(historyImportOnly ? [] : boards).map(board => ({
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
  globalThis.budgetTurnFixture = async (_profile, project, thread) => {
    const board = boards.find(item => item.project === project);
    if (board?.thread !== thread) return;
    confirmedBudgetTurns.add(project);
    return { id: board.turn, status: "completed", completedAt: previous / 1000 };
  };
  source = "const replyToBoard = (...args) => globalThis.resumeFixture(...args);\n" +
    "const readLastTaskTurn = (...args) => globalThis.budgetTurnFixture(...args);\n" + source
    .replace('"markdown-it"', JSON.stringify(import.meta.resolve("markdown-it")))
    .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => {
      const dependency = path === "./cli.ts" ? pathToFileURL(cliProcess) : new URL(path, sourceUrl);
      return "from " + JSON.stringify(dependency.href);
    });
  source += "\nglobalThis.budgetApp = { commonCodexBalance, boardCodexBudget, boardBudgetFailure, beginOperation, subscriptions, windowStates, updateQuota };\n";
  const entry = join(scratch, "main-under-test.mjs");
  writeFileSync(entry, transformSync(source, { loader: "ts", format: "esm" }).code);
  require(entry);
}

function inWindow(window, script) {
  return window.webContents.executeJavaScript(script);
}

async function setClock(windows, now) {
  for (const window of windows) {
    await inWindow(window, `Date.now = () => ${now}; undefined`);
  }
  Date.now = () => now;
  await inWindow(windows[0], "taskboard.providerLimits()");
}

async function expectGoalStatus(window, key) {
  await until("goal status " + key, () => inWindow(window, `(() => {
    const label = document.querySelector(".board-goal-status");
    const resume = document.querySelector(".board-goal-actions > button:nth-child(3)");
    return label?.textContent === globalThis.taskboardLocalization.text("${key}") &&
      resume?.hidden === ${key !== "ui.goal_awaiting_continuation_27d0b1c3"};
  })()`));
}

async function expectBudget(windows, scope, limit, remaining, resetsAt) {
  const label = scope === "common" ? "limits.common.remaining.other" : "limits.budget_remaining";
  await until(scope + " panel " + JSON.stringify({ limit, remaining, resetsAt }), async () => {
    for (const window of windows) {
      const matches = await inWindow(window, `(() => {
        const panel = document.querySelector("#provider-limits");
        if (!panel.matches(":popover-open")) throw new Error("Limits panel closed");
        const section = panel.querySelector("[data-${scope}-budget]");
        if (${limit ?? 0} === 0) return section === null;
        if (!section) return false;
        const meter = section.querySelector("meter");
        const localization = globalThis.taskboardLocalization;
        const format = new Intl.NumberFormat(localization.locale);
        const time = globalThis.providerLimitResetDuration(${resetsAt}, Date.now(), localization.locale);
        return meter.max === ${limit} && meter.value === ${remaining} &&
          section.querySelector(".limits-budget-remaining").textContent === localization.text("${label}", {
            remaining: format.format(${remaining}), limit: format.format(${limit}),
          }) && section.querySelector(".limits-reset").textContent === localization.text("limits.reset_countdown", { time });
      })()`);
      if (!matches) return false;
    }
    return true;
  });
}

async function setBoardSettings(window, settings) {
  const result = await inWindow(window,
    `window.taskboard.command("settings", undefined, ${JSON.stringify(settings)})`);
  assert.equal(result.ok, true, JSON.stringify(result));
}

async function setCommonLimit(window, value, ok = true) {
  const result = await inWindow(window, `window.taskboard.codexBudget(${JSON.stringify(value)})`);
  assert.equal(result.ok, ok, JSON.stringify(result));
  if (!ok) assert.equal(result.error.code, "INVALID_INPUT");
}

async function run() {
  mkdirSync(profile);
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  for (const board of boards) prepareBoard(board);
  const limit = historyImportOnly ? 125 : 100;
  writeFileSync(config, JSON.stringify({ limit, disabled: [], projects: [] }));
  const historyFile = join(scratch, "AI Taskboard", "recent-boards.json");
  const savedHistory = historyImportOnly ? [
    boards[0].project,
    ...Array.from({ length: 9 }, (_, index) => {
      const path = join(scratch, "Recent " + index);
      mkdirSync(path);
      return path;
    }),
    boards[1].project,
  ] : undefined;
  if (savedHistory) {
    mkdirSync(dirname(historyFile));
    writeFileSync(historyFile, JSON.stringify(savedHistory));
  }
  writeFileSync(join(profile, "project-tabs.json"), JSON.stringify(historyImportOnly
    ? [{ projects: [boards[0].project] }] : [
    { projects: [boards[0].project] },
    { projects: [boards[0].project] },
    { projects: [boards[1].project] },
  ]));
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
  Date.now = () => previous;
  loadDesktop({ id, path, cwd: scratch, updatedAt: previous / 1000 });
  const { commonCodexBalance: balance, boardCodexBudget, boardBudgetFailure, beginOperation,
    subscriptions, windowStates, updateQuota } = globalThis.budgetApp;
  if (savedHistory) {
    const window = await until("the restored board and completed history import", async () => {
      const [state] = windowStates.values();
      if (state?.active.project !== boards[0].project ||
          !state.active.board || state.window.webContents.isLoading() || !read(config).legacyImported) return;
      return await inWindow(state.window, "typeof frame !== 'undefined' && Boolean(frame.board)") && state.window;
    });
    const [visible, historyOnly] = boards;
    const expectedSpent = visible.tokens + historyOnly.tokens;
    const actual = balance();
    assert.equal(actual?.spent, expectedSpent);
    assert.equal(actual.remaining, limit - expectedSpent);
    assert.equal(subscriptions.has(historyOnly.project), false);
    const recent = await inWindow(window, "frame.recentBoards.map(board => board.path)");
    assert.deepEqual(recent, savedHistory.slice(0, 10));
    assert.deepEqual(read(historyFile), savedHistory);
    assert.equal(window.isVisible(), false);
    assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
    console.log("PASS completed import from full recent history: limit %d, visible board %d, history-only board %d, " +
      "expected remaining %d, actual %d", limit, visible.tokens, historyOnly.tokens, limit - expectedSpent, actual.remaining);
    return;
  }
  const windows = await until("three ready board windows", async () => {
    const states = [...windowStates.values()];
    if (states.length !== 3 || states.some(state => !state.active.board || state.window.webContents.isLoading())) return;
    for (const { window } of states) {
      if (!await inWindow(window, "typeof frame !== 'undefined' && Boolean(frame.board)")) return;
    }
    return states.map(({ window }) => window);
  });
  const windowsFor = project => windows.filter(window => windowStates.get(window.webContents.id).active.project === project);
  const [first, second] = boards;
  const localWindows = windowsFor(first.project);
  const otherWindows = windowsFor(second.project);
  assert.equal(localWindows.length, 2);
  assert.equal(otherWindows.length, 1);
  const [window] = localWindows;
  for (const hidden of windows) {
    assert.equal(hidden.isVisible(), false);
    assert.equal(hidden.webContents.getLastWebPreferences().sandbox, true);
    await inWindow(hidden, `Date.now = () => ${previous}; document.querySelector("#status-limits").click()`);
  }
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
  await expectBudget(windows, "common", 100, 0, resetsAt);
  await expectGoalStatus(window, "limits.common.exhausted");
  const firstReset = dailyWindow(previous, first.resetTime).resetsAt;
  const secondReset = dailyWindow(previous, second.resetTime).resetsAt;
  await expectBudget(localWindows, "board", 1_000, 960, firstReset);
  await expectBudget(otherWindows, "board", 1_000, 940, secondReset);

  updateQuota({ resetsAt: resetsAt + 60_000 });
  for (const value of ["12abc", "1e3", "0x10"]) await setCommonLimit(window, value, false);
  await expectBudget(windows, "common", 100, 0, resetsAt);
  await setCommonLimit(window, "125");
  await expectBudget(windows, "common", 125, 25, resetsAt);
  assert.equal(boardBudgetFailure(first.project), undefined);
  await setCommonLimit(window, "90");
  await expectBudget(windows, "common", 90, 0, resetsAt);
  assert.equal(boardBudgetFailure(first.project)?.error.code, "BOARD_CODEX_BUDGET");
  await setCommonLimit(window, "");
  await expectBudget(windows, "common");
  assert.equal(boardBudgetFailure(first.project), undefined);
  await setCommonLimit(window, "100");
  await expectBudget(windows, "common", 100, 0, resetsAt);
  assert.equal(resumes.size, 0, "account quota keeps deferred work waiting");
  updateQuota(undefined);
  console.log("PASS common increase, decrease, disable and restore in all three open panels; account quota still gates work");

  const operation = beginOperation(first.project, "local budget fixture", true);
  const directReply = beginOperation(first.project, "direct manager fixture", true, false);
  const otherOperation = beginOperation(second.project, "other board fixture", true);
  try {
    await setBoardSettings(window, { codexDailyTokens: 2_000 });
    await expectBudget(localWindows, "board", 2_000, 1_960, firstReset);
    await setBoardSettings(window, { codexDailyResetTime: "07:50" });
    await expectBudget(localWindows, "board", 2_000, 1_960, dailyWindow(previous, "07:50").resetsAt);
    await setBoardSettings(window, { codexDailyTokens: 30, codexDailyResetTime: first.resetTime });
    await expectBudget(localWindows, "board", 30, 0, firstReset);
    await expectBudget(otherWindows, "board", 1_000, 940, secondReset);
    await until("lowered local threshold paused the active budgeted operation", () => operation.controller.signal.aborted);
    assert.equal(directReply.controller.signal.aborted, false);
    assert.equal(otherOperation.controller.signal.aborted, false);
    await setBoardSettings(window, { codexDailyTokens: null });
    await expectBudget(localWindows, "board");
    await expectBudget(otherWindows, "board", 1_000, 940, secondReset);
    await setBoardSettings(window, { codexDailyTokens: 30 });
    await expectBudget(localWindows, "board", 30, 0, firstReset);
  } finally {
    operation.finish();
    directReply.finish();
    otherOperation.finish();
  }
  console.log("PASS board increase, decrease and disable in both attached windows; other board and direct manager reply unaffected");

  await setClock(windows, resetsAt);
  await until("available budget after the scheduled reset", () => {
    const current = balance();
    return current?.remaining === 100 && !current.reason;
  });
  assert.equal(balance().spent, 0);
  assert.equal(balance().resetsAt, dailyWindow(resetsAt).resetsAt);
  await expectBudget(windows, "common", 100, 100, dailyWindow(resetsAt).resetsAt);
  await expectBudget(localWindows, "board", 30, 0, firstReset);
  await expectBudget(otherWindows, "board", 1_000, 940, secondReset);
  await until("unpaused board resumed at the common reset", () => resumes.get(second.project));
  assert.equal(resumes.get(first.project), undefined, "local limit still gates work after the common reset");
  await expectGoalStatus(window, "limits.board.exhausted");
  console.log("PASS common budget available after 09:00: spent=0, remaining=100, next reset at local 09:00");
  cli(first.project, "auto-queue", { revision: 0, paused: true });
  cli(first.project, "settings", { autoMode: true });
  await until("manual pause received by the observer", () => {
    const { settings } = subscriptions.get(first.project).board;
    return settings.autoMode && settings.autoQueue?.paused;
  });
  await setClock(windows, firstReset);
  await expectBudget(localWindows, "board", 30, 30, dailyWindow(firstReset, first.resetTime).resetsAt);
  await expectBudget(otherWindows, "board", 1_000, 1_000, dailyWindow(firstReset, second.resetTime).resetsAt);
  assert.equal(resumes.get(first.project), undefined, "manual pause stays in effect past the local reset");
  assert.equal(read(managerGoalBinding(first.project)).budgetDeferred, true);
  cli(first.project, "auto-queue", { revision: 1, paused: false });
  console.log("PASS local reset updated remaining tokens and next reset in open panels");
  for (const board of boards) {
    await until(board.name + " goal recovery", () => {
      if (!resumes.get(board.project)) return false;
      const history = readManagerHistory(board.project, null, "work");
      return history.turns.some(turn => turn.items.some(item => item.text === "Resumed " + board.name));
    });
    await expectGoalStatus(board === first ? window : otherWindows[0], "ui.goal_awaiting_continuation_27d0b1c3");
    const saved = read(managerGoalBinding(board.project));
    assert.equal(saved.id, board.thread);
    assert.equal(saved.goalId, board.goalId);
    assert.deepEqual(saved.goal, { objective: board.objective, status: "active" });
    assert.equal(saved.budgetDeferred, undefined);
    assert.equal(saved.budgetCompletedTurnId, undefined);
    const { turns } = readManagerHistory(board.project, null, "work");
    assert.equal(turns.flatMap(turn => turn.items).filter(item => item.text === board.history).length, 1);
    const journalAfter = readFileSync(board.journal);
    assert.deepEqual(journalAfter, board.journalBefore);
    assert.equal(cli(board.project, "settings").codexDailyResetTime, board.resetTime);
    const { settings } = subscriptions.get(board.project).board;
    assert.equal(boardCodexBudget(board.project, settings).resetsAt, dailyWindow(Date.now(), board.resetTime).resetsAt);
    console.log("PASS " + board.name + ": same saved goal and thread, " + board.tokens +
      " historical tokens preserved, board reset still " + board.resetTime);
  }
  await delay(1_250);
  assert.deepEqual(boards.map(board => resumes.get(board.project)), [1, 1]);
  assert.deepEqual([...confirmedBudgetTurns], [second.project]);
  console.log("PASS both completed goal turns resumed once: one from a saved receipt and one after exact provider confirmation");
  for (const hidden of windows) assert.equal(hidden.isVisible(), false);
  console.log("PASS once per board, including after manual pause; hidden throughout; Electron " + process.versions.electron);
}

void run().then(() => {
  Date.now = realNow;
  app.quit();
}).catch(error => {
  Date.now = realNow;
  console.error(error);
  app.exit(1);
});
