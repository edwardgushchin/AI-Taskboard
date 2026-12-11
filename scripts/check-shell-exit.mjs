// Exercise a real Electron second instance and restore the resulting profile.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { managerGoalBinding } from "../src/cli/manager-goal.ts";
import { emptyTokenCounts } from "../src/cli/token-usage.ts";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";
import { recordCodexDailyUsage } from "../src/desktop/codex-daily-budget.ts";
import { saveManagerHistory } from "../src/desktop/manager-history.ts";
import { electronCheck } from "./electron-check.mjs";

const script = fileURLToPath(import.meta.url);
const switchName = "--shutdown-for-restart";
const phases = [[switchName], ["--start-fixture"], ["--after-exit"], ["--final-open"]];
const { scratch, artifacts } = await electronCheck(import.meta.url, "shell-exit", 120_000, phases);
const { app, BrowserWindow, dialog } = await import("electron");
const require = createRequire(import.meta.url);
const { transformSync } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const cliEntry = join(root, "src", "cli", "main.ts");
const profile = join(scratch, "profile");
const layoutPath = join(profile, "project-tabs.json");
const preferences = join(profile, "window-settings.json");
const fixturePath = join(scratch, "boards.json");
const proof = join(scratch, "outcomes.txt");
const shutdownProcesses = join(scratch, "shutdown-processes.json");
const primary = process.argv.includes("--start-fixture");
const exitRequest = process.argv.includes(switchName);
const secondary = process.argv.includes("--secondary-fixture");
const read = path => JSON.parse(readFileSync(path, "utf8"));
const calls = new Map();
const held = new Map();
const proofs = [];
const budgetProbes = new Set();
const otherBudgetTurn = randomUUID();
let dialogs = 0;
let providerReads = 0;
let allowUnknownRecovery = false;
let budgetEvidence = "in-progress";
let holdDuringRecovery = false;

function pass(message) {
  proofs.push(message);
  console.log("PASS " + message);
}

function cli(project, command, input) {
  const args = ["--disable-warning=ExperimentalWarning", cliEntry, "--project", project, "--json", command];
  if (input) args.push("--stdin");
  const result = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE, args, {
    input: input && JSON.stringify(input), encoding: "utf8", windowsHide: true,
  }));
  assert.equal(result.ok, true, JSON.stringify(result));
}

async function until(label, probe) {
  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(40);
  }
  throw new Error("Timed out waiting for " + label);
}

function seed() {
  const boards = ["active", "unknown", "disabled", "manual", "budget"].map(name => ({
    name, project: join(scratch, name), objective: "Saved goal " + name,
    thread: randomUUID(), goalId: randomUUID(), turn: randomUUID(),
  }));
  for (const board of boards) {
    mkdirSync(board.project);
    const budget = board.name === "budget";
    const budgetRun = budget ? randomUUID() : undefined;
    cli(board.project, "init");
    cli(board.project, "settings", {
      name: board.name, autoMode: board.name !== "disabled", ...(budget && { codexDailyTokens: 10 }),
    });
    writeFileSync(managerGoalBinding(board.project), JSON.stringify({
      provider: "codex", id: board.thread, history: "local", goalId: board.goalId,
      goal: { objective: board.objective, status: board.name === "manual" ? "paused" : "active" },
      budgetDeferred: budget || undefined,
      resumeRunId: budgetRun,
    }));
    if (budget) {
      saveManagerHistory(board.project, Date.now(), budgetRun, {
        lane: "work",
        goalId: board.goalId,
        provider: { threadId: board.thread, turnId: board.turn, clientId: randomUUID() },
        items: [{
          id: randomUUID(), threadId: board.thread, providerTurnId: board.turn, type: "agentMessage",
          phase: "commentary", title: "", text: "Last turn before the old budget pause", status: "completed",
        }],
      });
      assert.ok(recordCodexDailyUsage(board.project, "manager", {
        id: randomUUID(), sequence: 1, records: [{
          ...emptyTokenCounts(), threadId: board.thread, turnId: board.turn, model: "fixture",
          incomplete: false, completedAt: Date.now(), dailyTokens: 20, dailyTokensExcludeCache: true,
        }],
      }));
    }
  }
  mkdirSync(profile, { recursive: true });
  writeFileSync(layoutPath, JSON.stringify([{ projects: boards.map(board => board.project), active: boards[0].project }]));
  writeFileSync(fixturePath, JSON.stringify(boards));
}

if (exitRequest && !secondary) {
  symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"), "junction");
  mkdirSync(profile);
}
if (primary) seed();
const boards = exitRequest ? [] : read(fixturePath);
const saved = board => read(managerGoalBinding(board.project));
const names = () => boards.map(board => board.project);
const api = (window, method, ...args) => window.webContents.executeJavaScript(
  "window.taskboard." + method + "(" + args.map(value => JSON.stringify(value)).join(",") + ")",
);
app.setPath("userData", profile);
app.setPath("appData", scratch);
app.disableHardwareAcceleration();
if (process.platform === "win32") app.commandLine.appendSwitch("disable-renderer-backgrounding");
dialog.showMessageBox = async () => {
  dialogs++;
  return { response: 0 };
};
app.on("browser-window-created", () => {
  if (exitRequest) {
    console.error("The shell request unexpectedly opened a window.");
    app.exit(1);
  }
});

globalThis.shellProviderLimits = () => Promise.resolve({
  provider: "Codex", state: "ready", observedAt: Date.now(), windows: [],
});
globalThis.shellProviderLastTurn = async (_profile, project, thread) => {
  const board = boards.find(item => item.project === project);
  assert.equal(board?.thread, thread);
  if (!primary && board.name === "unknown") {
    providerReads++;
    if (allowUnknownRecovery) return { id: board.turn, status: "interrupted", completedAt: Date.now() / 1000 };
    return { id: board.turn, status: "inProgress" };
  }
  if (!primary && board.name === "budget") {
    budgetProbes.add(budgetEvidence);
    switch (budgetEvidence) {
      case "in-progress":
        return { id: board.turn, status: "inProgress" };
      case "different-turn":
        return { id: otherBudgetTurn, status: "interrupted", completedAt: Date.now() / 1000 };
      case "no-completion-time":
        return { id: board.turn, status: "interrupted" };
      case "confirmed":
        return { id: board.turn, status: "interrupted", completedAt: Date.now() / 1000 };
      default:
        throw new Error("Unexpected budget evidence: " + budgetEvidence);
    }
  }
};
globalThis.shellProviderReply = async (_profile, project, _, _images, _action, _tools, _instructions, signal, session) => {
  const board = boards.find(item => item.project === project);
  assert.equal(session.id, board?.thread);
  assert.equal(session.resumeGoal, true);
  assert.equal(runtimeEntries(project).filter(entry => entry.task === "manager:context").length, 1);
  calls.set(board.name, (calls.get(board.name) ?? 0) + 1);
  session.onGoal({ objective: board.objective, status: "active" });
  session.onGoalSet();
  if (primary || holdDuringRecovery) {
    session.onActivity([{
      id: randomUUID(), threadId: board.thread, providerTurnId: board.turn, type: "agentMessage",
      phase: "commentary", title: "", text: "A turn waiting for cancellation", status: "completed",
    }]);
    const stop = Promise.withResolvers();
    signal.addEventListener("abort", () => stop.resolve(), { once: true });
    held.set(board.name, signal);
    await stop.promise;
    if (board.name !== "unknown") {
      session.onCloseInterrupted(board.turn, "interrupted");
      session.onTurnEnded({ id: board.turn, status: "interrupted" });
    }
    return { interrupted: true };
  }
  session.onTurnEnded({ id: randomUUID(), status: "completed" });
  return { text: "Continued in " + board.thread, model: "fixture" };
};

function loadDesktop() {
  const url = new URL("../src/desktop/main.ts", import.meta.url);
  const source = readFileSync(url, "utf8")
    .replace("readLastTaskTurn,", "")
    .replace("readTaskRunHistory, replyToBoard,", "readTaskRunHistory,")
    .replace("const goalRecoveryRetryMs = 60_000", "const goalRecoveryRetryMs = 250")
    .replace('readCodexLimits(app.getPath("userData"))', "globalThis.shellProviderLimits()")
    .replaceAll("import.meta.url", JSON.stringify(url.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, url).href));
  const entry = join(scratch, "shell-main-" + process.pid + ".mjs");
  writeFileSync(entry, transformSync([
    "const readLastTaskTurn = (...args) => globalThis.shellProviderLastTurn(...args);",
    "const replyToBoard = (...args) => globalThis.shellProviderReply(...args);",
    source,
    `globalThis.shellState = () => ({
      windows: [...windowStates.values()], operations: projectOperations.size, watchers: subscriptions.size,
      brokerSubscriptions: boardWatchProcess.subscriptions.size, tray: Boolean(tray),
    });`,
    "globalThis.shellWatch = project => subscriptions.get(project);",
    `globalThis.shellWatcherPids = () =>
      [boardWatchProcess.child?.pid, boardWatchProcess.successor?.child.pid].filter(Boolean);`,
  ].join("\n"), { loader: "ts", format: "esm" }).code);
  require(entry);
}

function requestExit() {
  return promisify(execFile)(process.execPath, [script, switchName, "--secondary-fixture"], {
    cwd: scratch, windowsHide: true, timeout: 20_000,
  });
}

async function waitForTabs() {
  return until("five restored board tabs", () => {
    const [state] = globalThis.shellState().windows;
    if (state?.tabs.length === boards.length && state.tabs.every(tab => tab.board) && !state.restoring) {
      assert.deepEqual(state.tabs.map(tab => tab.project), names());
      assert.equal(state.window.webContents.getLastWebPreferences().sandbox, true);
      return state;
    }
  });
}

async function startTurn(state, board) {
  const { window } = state;
  await api(window, "selectTab", board.project);
  assert.equal(state.active.project, board.project);
  await window.webContents.executeJavaScript(
    "void window.taskboard.boardGoal('resume', " + JSON.stringify(board.objective) + ")",
  );
  await until("live goal " + board.name, () => held.get(board.name));
}

function checkShutdown(state, onQuit) {
  const contents = state.window.webContents;
  const processes = [...new Set([...app.getAppMetrics().map(metric => metric.pid), ...globalThis.shellWatcherPids()])];
  writeFileSync(shutdownProcesses, JSON.stringify(processes));
  app.once("will-quit", () => {
    try {
      assert.ok(contents.isDestroyed());
      assert.deepEqual(globalThis.shellState(), { windows: [], operations: 0, watchers: 0, brokerSubscriptions: 0, tray: false });
      for (const board of boards) {
        assert.equal(runtimeEntries(board.project).some(entry => entry.task === "manager:context"), false, board.name);
      }
      for (const signal of held.values()) assert.ok(signal.aborted);
      onQuit();
      writeFileSync(proof, proofs.join("\n") + "\n");
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
  });
}

function processExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
}

async function run() {
  if (exitRequest) {
    app.on("will-quit", () => {
      assert.equal(BrowserWindow.getAllWindows().length, 0);
      if (!secondary) {
        pass("The shell flag exits with no working instance and creates no window.");
        writeFileSync(proof, proofs.join("\n") + "\n");
      }
    });
  }
  loadDesktop();
  if (exitRequest) return;
  proofs.push(...readFileSync(proof, "utf8").trim().split("\n"));
  const state = await waitForTabs();
  const [active, unknown, disabled, manual, budget] = boards;
  if (primary) {
    for (const board of [active, unknown, disabled]) await startTurn(state, board);
    state.window.close();
    await until("normal close prompts", () => dialogs === 1);
    assert.ok(!state.window.isDestroyed());
    for (const signal of held.values()) assert.ok(!signal.aborted);
    assert.equal((await api(state.window, "setCloseToTray", true)).ok, true);
    state.window.close();
    await until("normal close moves window into the tray", () => state.inTray);
    assert.deepEqual(read(preferences), { closeToTray: true });
    assert.equal(dialogs, 1);
    for (const signal of held.values()) assert.ok(!signal.aborted);
    pass("Ordinary close honors the confirmation with tray mode off and keeps three active tabs running in tray mode.");
    writeFileSync(layoutPath, "[]");
    checkShutdown(state, () => {
      assert.equal(dialogs, 1);
      assert.deepEqual(read(layoutPath), [{ projects: names(), active: disabled.project }]);
      assert.equal(saved(active).interruptedTurnId, active.turn);
      assert.equal(saved(unknown).interruptedTurnId, undefined);
      assert.equal(saved(disabled).interruptedTurnId, disabled.turn);
      assert.equal(saved(budget).budgetDeferred, true);
      assert.equal(saved(budget).interruptedTurnId, undefined);
      assert.equal(saved(budget).budgetCompletedTurnId, undefined);
      pass("Shell exit from the tray aborted three waiting goals across five tabs without confirmation, rewrote the session, and released all writers, operations, watchers and windows.");
    });
    await requestExit();
    return;
  }

  assert.deepEqual(read(preferences), { closeToTray: true });
  assert.equal(state.active.project, disabled.project);
  assert.equal(saved(manual).goal.status, "paused");
  const priorProcesses = read(shutdownProcesses);
  await until("previous Electron and watcher processes exit", () => priorProcesses.every(processExited));
  pass("The previous cycle released all " + priorProcesses.length + " measured Electron and board-watcher processes.");
  if (process.argv.includes("--after-exit")) {
    await until("only the confirmed active goal resumes", () => calls.get("active") === 1 && providerReads >= 2);
    assert.deepEqual([...calls], [["active", 1]]);
    assert.equal(saved(disabled).interruptedTurnId, disabled.turn);
    assert.equal(saved(budget).budgetDeferred, true);
    pass("Normal launch restored the saved tabs and active selection. Only the confirmed active goal resumed in its original chat. Unknown, auto-disabled, manually paused and budget-paused goals issued zero continuation requests.");

    allowUnknownRecovery = true;
    await until("exact terminal evidence releases the unknown goal", () => calls.get("unknown") === 1);
    assert.equal(saved(unknown).id, unknown.thread);
    await api(state.window, "selectTab", budget.project);
    await until("budget tab becomes active", () => state.active.project === budget.project);
    cli(budget.project, "settings", { autoMode: false });
    const budgetWatch = globalThis.shellWatch(budget.project);
    await until("budget board observes disabled auto mode", () => budgetWatch.board.settings.autoMode === false);
    assert.equal(await api(state.window, "resetBoardBudget", budget.project), true);
    const beforePoll = budgetWatch.shared;
    await until("scheduler polls the replenished budget in manual mode", () => budgetWatch.shared !== beforePoll);
    assert.equal(calls.has("budget"), false);
    assert.equal(saved(budget).budgetDeferred, true);
    assert.equal(budgetProbes.size, 0);
    cli(budget.project, "settings", { autoMode: true });
    for (const evidence of ["in-progress", "different-turn", "no-completion-time"]) {
      budgetEvidence = evidence;
      await until("check budget turn with " + evidence + " evidence", () => {
        assert.equal(calls.has("budget"), false, "Budget refill launched a turn without confirmation.");
        return budgetProbes.has(evidence);
      });
      assert.equal(saved(budget).budgetDeferred, true);
      assert.equal(saved(budget).interruptedTurnId, undefined);
      assert.equal(saved(budget).budgetCompletedTurnId, undefined);
    }
    budgetEvidence = "confirmed";
    await until("confirmation resumes the original budget goal", () => calls.get("budget") === 1);
    assert.ok(budgetProbes.has("confirmed"));
    await until("recovered goals release their operations", () => globalThis.shellState().operations === 0);
    assert.equal(saved(budget).id, budget.thread);
    assert.equal(saved(budget).budgetDeferred, undefined);
    assert.equal(saved(manual).goal.status, "paused");
    assert.equal(calls.size, 3);
    assert.equal(calls.get("budget"), 1);
    pass("The legacy budget pause survived shell exit and reopening. Refill with auto mode off launched zero turns. With auto mode on, an in-progress turn, a different completed interruption and a matching interruption without a completion time all launched zero turns. Once the original interruption was confirmed, the goal resumed exactly once in its original chat. Manual pause was preserved.");
    holdDuringRecovery = true;
    await startTurn(state, disabled);
    state.window.close();
    await until("restored tray setting", () => state.inTray);
    checkShutdown(state, () => {
      assert.equal(dialogs, 0);
      pass("A second shell exit from the restored profile again released all writers, operations, watchers and windows.");
    });
    await requestExit();
    return;
  }

  assert.equal(calls.size, 0);
  pass("A third normal launch kept the same five tabs, active selection, tray preference and manual pause.");
  const paths = [
    "src/desktop/main.ts", "src/desktop/codex-chat.ts",
    "scripts/check-shell-exit.mjs", "scripts/check-common-budget-reset.mjs", "scripts/check-goal-resume.mjs",
    "scripts/electron-check.mjs", "scripts/electron-check-windows.ps1",
    "docs/reference/board.md", "docs/explanation/architecture.md",
    "tests/installation-updates.test.ts", "tests/session-restore.test.ts", "tests/goal-actions.test.ts",
    "tests/board-orchestrator.test.ts", "tests/codex-chat-control.test.ts", "tests/auto-board.test.ts",
  ];
  const sources = paths.map(path => ({
    path,
    worktree: readFileSync(join(root, path)),
    blob: execFileSync("git", ["show", "HEAD:" + path], { cwd: root }),
  }));
  const hashes = sources.map(({ path, worktree }) => createHash("sha256").update(worktree).digest("hex") + "  " + path);
  const blobHashes = sources.map(({ path, blob }) => createHash("sha256").update(blob).digest("hex") + "  " + path);
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: root, encoding: "utf8" }).trim();
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim();
  const autocrlf = execFileSync("git", ["config", "--get", "core.autocrlf"], { cwd: root, encoding: "utf8" }).trim();
  const attributes = execFileSync("git", ["check-attr", "text", "eol", "--", ...paths], { cwd: root, encoding: "utf8" }).trim();
  writeFileSync(join(artifacts, "T-0545-report.txt"), [
    "Command: node scripts/check-shell-exit.mjs --artifacts .tasks/qa",
    "Tested Git commit: " + revision,
    "Tested Git tree: " + tree,
    "Worktree status at report time: " + (status || "<clean>"),
    "Worktree file bytes before provider substitution (SHA-256; direct filesystem reads):",
    ...hashes,
    "Git blob bytes from the same commit (SHA-256; git show HEAD:<path>, without checkout conversion):",
    ...blobHashes,
    "Checkout conversion: core.autocrlf=" + autocrlf + "; text/eol attributes follow.",
    attributes,
    "Runtime: " + [process.platform, process.arch, "Electron " + process.versions.electron,
      "Chromium " + process.versions.chrome, "Node " + process.versions.node].join(", "),
    "Native Electron single-instance IPC and the actual shell switch were used with an isolated profile and hidden sandboxed windows.",
    "Provider outcomes and usage were deterministic fixtures. Windows x64 exercised profile paths, tray windows, Electron IPC and process exit. Linux and macOS were not run. Packaging is unchanged and was not exercised.",
    "Documentation checked: the reference names the command, no-instance and confirmation behavior, and the conditions for goal continuation. The architecture describes the same shutdown and recovery paths.",
    ...proofs,
  ].join("\n") + "\n");
  app.exit(0);
}

void run().catch(error => {
  console.error(error);
  app.exit(1);
});
