import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { electronCheck } from "./electron-check.mjs";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";

const { scratch, artifacts } = await electronCheck(import.meta.url, "executor-budget", 210_000);
const require = createRequire(import.meta.url);
const { app, BrowserWindow, dialog } = require("electron");
const { transformSync } = require("esbuild");
const { runtimeEntries } = require("../src/desktop/board-runtime.ts");
const { dailyWindow } = require("../src/desktop/codex-daily-budget.ts");
const { executorExpertTools } = require("../src/desktop/expert-tools.ts");
const root = fileURLToPath(new URL("../", import.meta.url));
const node = process.env.TASKBOARD_CHECK_NODE;
const project = join(scratch, "board");
const anotherProject = join(scratch, "another-board");
const profile = join(scratch, "profile");
const directory = join(scratch, "provider");
const threadId = "01900000-0000-7000-8000-000000000001";
const ledgerPath = join(directory, "events.jsonl");
const title = "Исполнитель · остановка по суточному бюджету";

function providerMain() {
  const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
  const { createInterface } = require("node:readline");
  const { execFileSync } = require("node:child_process");
  const { join } = require("node:path");
  const [directory, threadId, tools] = process.argv.slice(2);
  const rollout = join(directory, "rollout.jsonl");
  const ledger = join(directory, "events.jsonl");
  const turnId = "01900000-0000-7000-8000-" + String(process.pid).padStart(12, "0");
  let cwd;
  const write = (path, value) => appendFileSync(path, JSON.stringify(value) + "\n");
  const send = value => process.stdout.write(JSON.stringify(value) + "\n");
  const event = (type, fields) => write(rollout, {
    type: "event_msg", timestamp: new Date().toISOString(), payload: { type, ...fields },
  });
  const marker = label => join(directory, process.pid + "-" + label);
  const trace = (type, data = {}) => write(ledger, { type, pid: process.pid, turnId, ...data });
  const notify = (method, params) => send({ method, params: { threadId, ...params } });
  const counts = (totalTokens, lastTokens) => {
    const tokens = count => ({
      totalTokens: count, inputTokens: count, cachedInputTokens: 0,
      cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0,
    });
    notify("thread/tokenUsage/updated", { turnId, tokenUsage: { total: tokens(totalTokens), last: tokens(lastTokens) } });
    event("token_count", { info: {
      total_token_usage: { total_tokens: totalTokens, input_tokens: totalTokens, cached_input_tokens: 0, output_tokens: 0 },
      last_token_usage: { total_tokens: lastTokens, input_tokens: lastTokens, cached_input_tokens: 0, output_tokens: 0 },
    } });
    trace("spend", { totalTokens });
  };
  const requests = createInterface({ input: process.stdin });
  requests.on("line", line => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    trace("request", { method });
    let result = {};
    switch (method) {
      case "command/exec": {
        const [file, ...args] = params.command;
        const stdout = execFileSync(file, args, {
          cwd: params.cwd, env: { ...process.env, ...params.env }, encoding: "utf8", windowsHide: true,
        });
        result = { exitCode: 0, stdout, stderr: "" };
        break;
      }
      case "config/read":
        result = { config: { mcp_servers: { ai_taskboard: {} } } };
        break;
      case "mcpServerStatus/list":
        result = { data: [{ name: "ai_taskboard", tools: JSON.parse(tools) }] };
        break;
      case "thread/start":
      case "thread/resume":
        cwd = params.cwd;
        result = {
          thread: { id: params.threadId ?? threadId, path: rollout }, model: "fixture",
          approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer,
          activePermissionProfile: { id: params.permissions },
        };
        if (!existsSync(rollout)) write(rollout, { type: "session_meta", payload: { id: threadId } });
        break;
      case "thread/turns/list":
        result = { data: [{ id: turnId, status: "inProgress", items: [] }] };
        break;
      case "turn/start":
        trace("start", { cwd, threadId, temp: process.env.TEMP });
        event("task_started", { turn_id: turnId });
        result = { turn: { id: turnId, status: "inProgress" } };
        break;
      case "turn/interrupt":
        trace("interrupt", { requested: params.turnId, at: Date.now() });
        break;
    }
    send({ id, result });
    if (method !== "turn/start") return;
    notify("turn/started", { turn: result.turn });
    const item = { id: "run-note-" + turnId, type: "agentMessage", phase: "commentary" };
    notify("item/started", { turnId, item: { ...item, text: "" } });
    notify("item/completed", { turnId, item: { ...item, text: "Запись тестового хода " + turnId } });
    let spent = 0;
    let wrongTurn = false;
    let stopped = false;
    setInterval(() => {
      const spendPath = marker("spend");
      const next = existsSync(spendPath) ? Number(readFileSync(spendPath, "utf8")) : 0;
      if (next > spent) {
        counts(next, next - spent);
        spent = next;
      }
      if (!wrongTurn && existsSync(marker("other"))) {
        wrongTurn = true;
        event("turn_aborted", { turn_id: "01900000-0000-7000-8001-000000000002", reason: "interrupted" });
        trace("other");
      }
      const end = marker("end");
      if (stopped || !existsSync(end)) return;
      stopped = true;
      const mode = readFileSync(end, "utf8");
      event("turn_aborted", { turn_id: turnId, reason: "interrupted" });
      trace("end", { mode });
      if (mode === "rpc") {
        const turn = { id: turnId, status: "interrupted", completedAt: Date.now() / 1000 };
        notify("turn/completed", { turn });
        notify("turn/completed", { turn });
      }
    }, 30).unref();
  });
}

function cli(args, input, board = project) {
  const reply = JSON.parse(execFileSync(node, [join(root, "src/cli/main.ts"), "--project", board, "--json",
    ...args, ...(input === undefined ? [] : ["--stdin"]),
  ], { cwd: board, encoding: "utf8", input: JSON.stringify(input), windowsHide: true }));
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
}

const events = () => existsSync(ledgerPath)
  ? readFileSync(ledgerPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const send = (turn, label, value = "") => writeFileSync(join(directory, turn.pid + "-" + label), String(value));
const starts = () => events().filter(entry => entry.type === "start");

async function until(label, probe, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(80);
  }
  throw new Error(label + " · " + JSON.stringify(events()));
}

async function capture(window, name) {
  const debug = window.webContents.debugger;
  debug.attach("1.3");
  try {
    await debug.sendCommand("Emulation.setDeviceMetricsOverride", {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await delay(250);
    const { data } = await debug.sendCommand("Page.captureScreenshot", { format: "png", fromSurface: true });
    const png = Buffer.from(data, "base64");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1440, 900]);
    assert.ok(png.length > 10_000 && png.length <= 4 * 1024 * 1024);
    writeFileSync(join(artifacts, name), png);
  } finally {
    debug.detach();
  }
}

async function run() {
  for (const path of [project, anotherProject, profile, directory]) mkdirSync(path);
  symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"),
    process.platform === "win32" ? "junction" : "dir");
  const stub = join(directory, "server.cjs");
  writeFileSync(stub, "(" + providerMain + ")();\n");
  writeFileSync(join(profile, "appearance.json"), JSON.stringify({ language: "ru" }));
  app.setPath("userData", profile);
  app.setPath("appData", scratch);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("lang", "ru");
  app.requestSingleInstanceLock = () => true;
  dialog.showMessageBox = async () => ({ response: 1 });
  app.on("web-contents-created", (_event, contents) => {
    contents.setBackgroundThrottling(false);
    contents.on("console-message", details => {
      if (details.level === "error") console.error(details.message);
    });
  });
  process.argv.push("--project", project);
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  Object.assign(process.env, { TEMP: scratch, TMP: scratch, TMPDIR: scratch });
  const git = (...args) => execFileSync("git", args, { cwd: project, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "--no-gpg-sign", "-m", "Fixture");
  cli(["init"]);
  cli(["settings"], { autoMode: false, reviewMode: "human", codexDailyTokens: 100, taskLimits: { executor: 1, reviewer: 1 } });
  git("-C", anotherProject, "init", "-b", "main");
  cli(["init"], undefined, anotherProject);
  cli(["settings"], { name: "Вторая доска", autoMode: true }, anotherProject);
  const { id } = cli(["create"], plannedDraft({ title }));
  confirmFixtureDraft(project, id);
  cli(["approve", id]);
  for (const title of ["Первая зависимая задача", "Вторая зависимая задача"]) {
    const { id: dependent } = cli(["create"], plannedDraft({ title, dependencies: [id] }));
    confirmFixtureDraft(project, dependent);
    cli(["approve", dependent]);
  }
  const stats = {
    gate: Promise.withResolvers(),
    blocked: false,
    armed: false,
    async wait(report) {
      if (!stats.armed || !report.records.some(row => row.dailyTerminal)) return;
      stats.blocked = true;
      await stats.gate.promise;
    },
  };
  const heldRunLogs = new Map();
  globalThis.budgetFixture = {
    stats,
    quota: { remaining: 60, resetsAt: Date.now() + 4 * 86_400_000 },
    async callCli(realCallCli, board, args, input, ...rest) {
      const heldItem = board === project && args[0] === "run-log" && args[1] === id
        ? input?.entries?.find(item => heldRunLogs.has(item.id)) : undefined;
      const held = heldItem && heldRunLogs.get(heldItem.id);
      if (!held) return realCallCli(board, args, input, ...rest);
      held.blocked = true;
      await held.gate.promise;
      const result = await realCallCli(board, args, input, ...rest);
      held.completed.resolve(result);
      return result;
    },
    config: async () => ({
      path: node, args: [stub, directory, threadId, JSON.stringify(Object.fromEntries([
        "task_record_result", ...executorExpertTools.map(tool => tool.name),
      ].map(name => [name, {}])))], version: "fixture", windowsSandbox: "mxc",
      env: { ...process.env, CODEX_HOME: join(scratch, "codex-home") },
    }),
  };
  const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
  let source = readFileSync(sourceUrl, "utf8");
  const replace = (pattern, value) => {
    assert.ok(source.includes(pattern), "Missing Electron fixture anchor: " + pattern);
    source = source.replace(pattern, value);
  };
  replace("codexStatus, configuredCodex,", "codexStatus, configuredCodex as unusedConfiguredCodex,");
  replace('import { callCli, cliFailure } from "./cli.ts";',
    'import { callCli as realCallCli, cliFailure } from "./cli.ts";');
  replace('cachedProviderLimits("Kimi", readKimiLimits)', 'cachedProviderLimits("Kimi", async () => undefined)');
  replace('cachedProviderLimits("Codex", readCodexLimits)', `cachedProviderLimits("Codex", async () => ({
    provider: "Codex", state: "ready", observedAt: Date.now(), resetObservationAccount: "fixture-account",
    windows: [{ name: "Codex", durationMins: 10080, ...globalThis.budgetFixture.quota }],
  }))`);
  replace("      contextIsolation: true, sandbox: true", "      offscreen: true, contextIsolation: true, sandbox: true");
  replace("    await tokenUsageQueue().enqueue(project, id, { ...report, role });",
    "    await globalThis.budgetFixture.stats.wait(report);\n    await tokenUsageQueue().enqueue(project, id, { ...report, role });");
  source = source.replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href))
    + "\nconst configuredCodex = globalThis.budgetFixture.config;\n"
    + "const callCli = (...args) => globalThis.budgetFixture.callCli(realCallCli, ...args);\n"
    + "globalThis.budgetApp = { executorBusy, taskOperations, activeAgents, runningTasks, launchingTasks, boardActions, openProject, windowStates };\n";
  const entry = join(scratch, "budget-main.mjs");
  writeFileSync(entry, transformSync(source, { loader: "ts", format: "esm" }).code);
  require(entry);

  const window = await until("board loaded", async () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window && !window.webContents.isLoading()
        && await window.webContents.executeJavaScript("Boolean(window.taskboard && typeof frame !== 'undefined' && frame.board)")) return window;
  }).catch(async error => {
    for (const window of BrowserWindow.getAllWindows()) {
      console.error(window.webContents.getURL(), await window.webContents.executeJavaScript("document.body.innerText.slice(0, 500)"));
    }
    throw error;
  });
  window.setContentSize(1440, 900);
  const render = script => window.webContents.executeJavaScript(script);
  const frame = () => render("taskboard.bootstrap()");
  const reset = () => render("taskboard.resetBoardBudget(" + JSON.stringify(project) + ")");
  const launch = () => render("taskboard.launchTask(" + JSON.stringify(id) + ")");
  const mode = () => render(`(() => {
    const button = document.querySelector("#status-auto-mode");
    const icon = button.querySelector("i");
    return {
      enabled: button.dataset.enabled === "true",
      disabled: button.disabled,
      glyph: icon.classList.item(2),
      animation: getComputedStyle(icon).animationName,
      background: getComputedStyle(button).backgroundColor,
    };
  })()`);
  const openLimits = () => render(`document.querySelector("#provider-limits").showPopover()`);
  const closeLimits = () => render(`document.querySelector("#provider-limits").hidePopover()`);
  const budgetPanel = () => render(`(() => {
    const section = document.querySelector("#provider-limits [data-board-budget]");
    return section && {
      remaining: section.querySelector("meter").value,
      text: section.innerText,
      countdown: section.querySelector(".limits-reset")?.innerText,
    };
  })()`);
  const card = () => render(`(() => {
    const node = [...document.querySelectorAll(".task-card")].find(card => card.innerText.includes(${JSON.stringify(title)}));
    return node && {
      spinner: node.querySelector(".agent-spinner")?.getAttribute("aria-label"),
      budgetPause: Boolean(node.querySelector(".task-card-footer .codicon-debug-pause")),
      text: node.innerText,
    };
  })()`);
  const show = () => cli(["show", id]);
  const activityId = turn => "run-note-" + turn.turnId;
  const activityText = turn => "Запись тестового хода " + turn.turnId;
  const holdRunLog = turn => {
    const held = { gate: Promise.withResolvers(), completed: Promise.withResolvers(), blocked: false };
    heldRunLogs.set(activityId(turn), held);
    return held;
  };
  const savedActivity = turn => show().history.filter(event =>
    event.action === "run-log" && event.run?.some(item => item.id === activityId(turn)));
  const liveActivity = async turn => (await frame()).runActivity[id]?.some(item => item.id === activityId(turn));
  const visibleActivity = async turn => render(`(() => {
    const work = document.querySelector("#task-chat-work");
    return Boolean(work && !work.hidden && work.textContent.includes(${JSON.stringify(activityText(turn))}));
  })()`);
  const key = project + "\0" + id;
  const queue = () => runtimeEntries(project);
  const appState = globalThis.budgetApp;
  const signal = new AbortController().signal;
  const dispatch = appState.boardActions(project, [], [], signal, () => assert.fail("Unexpected launch"),
    () => undefined, task => appState.executorBusy(project, task), () => assert.fail("Unexpected observation"),
    () => assert.fail("Unexpected notification"), undefined, () => signal);
  const queueRunning = async () => {
    const output = await dispatch("board_auto_queue", {});
    assert.equal(output.ok, true, JSON.stringify(output));
    return output.data.tasks.find(task => task.id === id)?.running;
  };
  const live = async () => {
    const view = await frame();
    assert.equal(globalThis.budgetApp.executorBusy(project, id), true);
    assert.equal(queue().filter(row => row.kind === "slot" && row.task === id).length, 1);
    assert.ok(view.runningTasks.includes(id));
    assert.match((await card())?.spinner ?? "", /работает/i);
    assert.equal(await queueRunning(), true);
  };
  const stopped = async (turn, timeout) => {
    await until("settled turn " + turn.pid, () => !globalThis.budgetApp.executorBusy(project, id), timeout);
    assert.equal(appState.taskOperations.has(key), false);
    assert.equal(appState.activeAgents.has(key), false);
    assert.equal(appState.runningTasks.has(key), false);
    assert.equal(appState.launchingTasks.has(key), false);
    assert.equal(queue().some(row => row.kind === "slot" || row.kind === "turn" || row.kind === "provider" && row.pid === turn.pid), false);
    assert.throws(() => process.kill(turn.pid, 0), { code: "ESRCH" });
    if (process.platform === "win32") assert.equal(existsSync(turn.temp), false);
  };
  const resumed = async expected => {
    const turn = await until("automatic resume " + expected, () => starts()[expected - 1]);
    await until("resumed card activity", async () => (await card())?.spinner);
    await live();
    assert.equal((await card()).budgetPause, false);
    assert.equal(turn.cwd, worktree);
    assert.equal(turn.threadId, threadId);
    await delay(1700);
    assert.equal(starts().length, expected);
    return turn;
  };
  const exhaust = async turn => {
    send(turn, "spend", 110);
    await until("budget exhaustion requests interruption", () =>
      events().some(entry => entry.pid === turn.pid && entry.type === "interrupt" && entry.requested === turn.turnId));
  };
  const waiting = async (turn, expected) => {
    await until("card continuation after budget stop", async () =>
      (await frame()).budgetPausedTasks?.includes(id) && (await card())?.budgetPause);
    assert.equal((await card()).spinner, undefined);
    assert.equal((await frame()).runningTasks.includes(id), false);
    assert.equal(await queueRunning(), false);
    assert.ok(queue().some(row => row.kind === "queue" && row.task === id));
    assert.equal((await launch()).error?.code, "BOARD_CODEX_BUDGET");
    await delay(1700);
    assert.equal(starts().length, expected);
    assert.equal(show().codexThreadId, threadId);
    assert.equal(show().git.worktree, worktree);
    assert.equal(readFileSync(join(worktree, "saved.txt"), "utf8"), "Preserved work");
    assert.deepEqual(show().history.slice(0, history.length), history);
    assert.equal(events().filter(entry => entry.pid === turn.pid && entry.type === "interrupt").length, 1);
  };

  const result = await launch();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.notEqual(result.data?.status, "blocked", JSON.stringify({ result, events: events() }));
  const first = await until("first turn", () => starts()[0]);
  const firstRunLog = holdRunLog(first);
  const worktree = show().git.worktree;
  const history = show().history;
  writeFileSync(join(worktree, "saved.txt"), "Preserved work");
  send(first, "spend", 40);
  await until("below-budget confirmed spend", async () => (await frame()).dailyBudget?.spent === 40);
  await live();
  assert.equal((await mode()).glyph, "codicon-play");
  cli(["settings"], { autoMode: true });
  await until("enabled auto-mode spins", async () => (await mode()).animation === "agent-spin");
  await render(`Promise.allSettled(document.querySelector("#status-auto-mode").getAnimations().map(animation => animation.finished))`);
  const activeMode = await mode();
  assert.equal(activeMode.glyph, "codicon-sync");
  await capture(window, "executor-active.png");
  await exhaust(first);
  await live();
  send(first, "end", "rpc");
  await until("first run-log write held", () => firstRunLog.blocked);
  await stopped(first, 8000).catch(error => {
    throw new Error("The first turn kept its slot while the run-log write was held.", { cause: error });
  });
  await waiting(first, 1);
  assert.equal(savedActivity(first).length, 0);
  const paused = await mode();
  assert.deepEqual(paused, { ...activeMode, glyph: "codicon-debug-pause", animation: "none" });
  assert.equal((await frame()).board.settings.autoMode, true);
  assert.equal((await frame()).quotaWait, undefined);
  await render(`document.querySelector("#status-auto-mode").click()`);
  await until("auto-mode switch can be used during the pause", () => render(`(() => {
    const toggle = document.querySelector("#auto-mode-switch");
    return document.querySelector("#auto-mode-panel").matches(":popover-open") && toggle.checked && !toggle.disabled;
  })()`));
  await render(`document.querySelector("#auto-mode-switch").click()`);
  await until("switch turns off paused auto-mode", async () =>
    !(await frame()).board.settings.autoMode && (await mode()).glyph === "codicon-play");
  await until("switch re-enabled after saving", () => render(`!document.querySelector("#auto-mode-switch").disabled`));
  await render(`document.querySelector("#auto-mode-switch").click()`);
  await until("switch returns to the paused enabled state", async () =>
    (await frame()).board.settings.autoMode && (await mode()).glyph === "codicon-debug-pause");
  await render(`document.querySelector("#auto-mode-panel").hidePopover()`);
  await until("positive account quota still displayed", () =>
    render(`document.querySelector("#status-limits span").textContent.endsWith(" 60%")`));
  assert.deepEqual(await render(`(() => {
    const cards = [...document.querySelectorAll(".task-card")];
    return {
      dependencies: cards.filter(card => card.querySelector(".dependency-warning")).length,
      repeatedBudget: cards.filter(card => card.querySelector(".task-run-status")?.textContent.includes("бюджет")).length,
    };
  })()`), { dependencies: 2, repeatedBudget: 0 });
  await capture(window, "executor-budget-wait.png");
  await openLimits();
  const exhausted = await budgetPanel();
  assert.equal(exhausted.remaining, 0);
  assert.match(exhausted.text, /Дневной бюджет Codex исчерпан/);
  assert.match(exhausted.countdown, /^Сброс через /);
  const owner = appState.windowStates.get(window.webContents.id);
  await appState.openProject(owner.active, anotherProject);
  await until("other board shows normal enabled auto-mode", async () =>
    (await frame()).project === anotherProject && (await mode()).animation === "agent-spin");
  assert.equal((await frame()).dailyBudget, undefined);
  assert.equal((await budgetPanel()), null);
  await render(`taskboard.selectTab(${JSON.stringify(project)})`);
  await until("local pause returns when switching back", async () => (await mode()).glyph === "codicon-debug-pause");
  if (!await render(`document.querySelector("#provider-limits").matches(":popover-open")`)) await openLimits();
  await capture(window, "executor-budget-limits.png");
  await closeLimits();
  assert.equal(await reset(), true);
  console.log("PASS budget pause, manual auto-mode toggle, both tabs and Limits before reset");

  const second = await resumed(2);
  assert.deepEqual(await mode(), activeMode);
  console.log("PASS initial budget reset resumes the original executor and restores the spinning icon");
  await until("second run has its own live activity", () => liveActivity(second));
  await render("showTask(" + JSON.stringify(id) + ")");
  await render('document.querySelector(\'#task-side button[aria-controls="task-chat-work"]\')?.click()');
  await until("second run displayed in the work log", () => visibleActivity(second));
  assert.equal(savedActivity(first).length, 0);
  firstRunLog.gate.resolve();
  const saved = await firstRunLog.completed.promise;
  assert.ok(saved.ok && saved.data.runLogSequence, JSON.stringify(saved));
  await until("first entry displayed in the work log", () => visibleActivity(first));
  const [firstEntry, duplicate] = savedActivity(first);
  assert.equal(duplicate, undefined);
  assert.equal(firstEntry.runThreadId, threadId);
  assert.equal(firstEntry.run.find(item => item.id === activityId(first)).text, activityText(first));
  assert.ok(await liveActivity(second));
  assert.ok(await visibleActivity(second));
  assert.equal(starts().length, 2);
  console.log("PASS the resumed work log shows both runs");
  await exhaust(second);
  send(second, "other");
  await until("foreign terminal event recorded", () => events().some(entry => entry.pid === second.pid && entry.type === "other"));
  await delay(1200);
  assert.equal(appState.executorBusy(project, id), true);
  assert.match((await card())?.spinner ?? "", /работает/i);
  send(second, "end", "lost");
  const interrupt = events().find(entry => entry.pid === second.pid && entry.type === "interrupt");
  await stopped(second, Math.max(100, 4500 - (Date.now() - interrupt.at)));
  const recoveredIn = Date.now() - interrupt.at;
  assert.ok(recoveredIn < 4500, "Rollout recovery must precede the 5 s watchdog");
  await waiting(second, 2);
  assert.equal(await reset(), true);
  console.log("PASS lost terminal event recovery and second budget reset");

  const third = await resumed(3);
  await exhaust(third);
  assert.equal(await reset(), true);
  await live();
  assert.equal(starts().length, 3);
  send(third, "end", "lost");
  const fourth = await resumed(4);
  assert.equal(queue().some(row => row.kind === "provider" && row.pid === third.pid), false);
  assert.throws(() => process.kill(third.pid, 0), { code: "ESRCH" });
  if (process.platform === "win32") assert.equal(existsSync(third.temp), false);
  stats.armed = true;
  const fourthRunLog = holdRunLog(fourth);
  await exhaust(fourth);
  send(fourth, "end", "rpc");
  await until("terminal usage writer held", () => stats.blocked);
  await until("fourth run-log write held", () => fourthRunLog.blocked);
  await stopped(fourth);
  await waiting(fourth, 4);
  console.log("PASS repeated stop frees the slot while statistics and run log writes are delayed");
  stats.gate.resolve();
  assert.equal(savedActivity(fourth).length, 0);

  const beforeCancel = show();
  const cancelled = cli(["cancel", id], { revision: beforeCancel.revision, reason: "Отмена во время ожидания бюджета" });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.revision, beforeCancel.revision + 1);
  assert.equal(cancelled.history.at(-1)?.action, "cancel");
  await until("cancelled card rendered", async () => (await frame()).board.tasks.some(task =>
    task.id === id && task.status === "cancelled"));
  assert.equal(appState.executorBusy(project, id), false);
  assert.equal(queue().some(row => row.task === id), false);

  fourthRunLog.gate.resolve();
  const savedAfterCancel = await fourthRunLog.completed.promise;
  assert.ok(savedAfterCancel.ok && savedAfterCancel.data.runLogSequence,
    "Confirmed run-log was not saved after cancellation: " + JSON.stringify(savedAfterCancel));
  assert.equal(await reset(), true);
  await until("budget reset on board", async () => !(await frame()).dailyBudget?.reason);
  await delay(1700);
  const sealed = show();
  assert.equal(sealed.status, "cancelled");
  assert.equal(sealed.revision, cancelled.revision);
  assert.equal(sealed.closedAt, cancelled.closedAt);
  assert.deepEqual(sealed.history.slice(0, cancelled.history.length), cancelled.history);
  assert.equal(sealed.history.at(-1)?.action, "run-log");
  const [lastEntry, duplicateLastEntry] = savedActivity(fourth);
  assert.equal(duplicateLastEntry, undefined);
  assert.equal(lastEntry.runThreadId, threadId);
  assert.equal(lastEntry.run.find(item => item.id === activityId(fourth)).text, activityText(fourth));
  assert.equal(starts().length, 4);
  assert.equal(appState.executorBusy(project, id), false);
  assert.equal(queue().some(row => row.task === id), false);
  assert.equal(events().filter(entry => entry.type === "interrupt").length, 4);

  assert.deepEqual(await render('taskboard.defaultBoardBudget("250")'), { ok: true, data: 250 });
  assert.equal((await frame()).dailyBudget.limit, 100);
  await render(`taskboard.selectTab(${JSON.stringify(anotherProject)})`);
  await until("second project inherits the persisted default", async () =>
    (await frame()).project === anotherProject && (await frame()).dailyBudget?.limit === 250);
  assert.deepEqual(await render('taskboard.defaultBoardBudget()'), { ok: true, data: 250 });
  assert.deepEqual(await render('taskboard.defaultBoardBudget("")'), { ok: true, data: null });
  await until("clearing the default removes the inherited budget", async () => !(await frame()).dailyBudget);
  console.log("PASS application token default applies only to projects without an explicit value");

  assert.equal(await render("taskboard.setQuotaPlan('Codex', true)"), true);
  await until("shared percentage-point allowance", async () => (await frame()).quotaPlan?.remaining > 0);
  const allowance = (await frame()).quotaPlan.allowance;
  await render(`taskboard.selectTab(${JSON.stringify(project)})`);
  await until("first tab shares the account allowance", async () =>
    (await frame()).project === project && (await frame()).quotaPlan?.allowance === allowance);
  assert.equal(await render("taskboard.setQuotaPlan('Codex', false)"), true);
  globalThis.budgetFixture.quota.remaining = 30;
  assert.equal(await render("taskboard.setQuotaPlan('Codex', true)"), true);
  await until("external spend exhausts the same daily allowance", async () =>
    (await frame()).quotaPlan?.reason === "exhausted" && (await mode()).glyph === "codicon-debug-pause");
  assert.equal((await frame()).quotaPlan.allowance, allowance);
  assert.equal((await frame()).quotaWait, undefined);
  const savedPlan = JSON.parse(readFileSync(join(profile, "codex-quota-plan.json"), "utf8"));
  assert.equal(savedPlan.accounts["fixture-account"].openingBalance, 60);
  assert.equal(savedPlan.accounts["fixture-account"].lowestBalance, 30);
  await render(`taskboard.selectTab(${JSON.stringify(anotherProject)})`);
  await until("second tab shows the same pause", async () =>
    (await frame()).project === anotherProject && (await mode()).glyph === "codicon-debug-pause");
  cli(["settings"], { codexDailyResetTime: "23:45" }, anotherProject);
  assert.equal(await render("taskboard.quotaResetTime()"), "09:00");
  assert.equal(await render("taskboard.quotaResetTime('24:00')"), false);
  assert.equal(await render("taskboard.quotaResetTime('23:45')"), true);
  const samePlan = async () => {
    const { quotaPlan } = await frame();
    return quotaPlan?.reason === "exhausted" && quotaPlan.allowance === allowance &&
      quotaPlan.nextAt === dailyWindow(quotaPlan.observedAt, "23:45").resetsAt;
  };
  await until("changing the application reset preserves the pause", samePlan);
  await render(`taskboard.selectTab(${JSON.stringify(project)})`);
  await until("both boards share the new reset and pause", async () =>
    (await frame()).project === project && await samePlan());
  assert.equal(await render("taskboard.setQuotaPlan('Codex', false)"), true);
  await until("disabling pacing resumes admission", async () => (await mode()).animation === "agent-spin");
  assert.equal(starts().length, 4);
  console.log("PASS quota pacing shares the account allowance across boards and reset time edits");

  const files = [
    "scripts/check-executor-budget.mjs", "scripts/electron-check.mjs", "src/desktop/main.ts",
    "src/desktop/codex-run.ts", "src/desktop/codex-rpc.ts", "src/desktop/codex-token-usage.ts",
    "src/desktop/codex-daily-budget.ts", "src/desktop/board-runtime.ts", "src/desktop/renderer.js",
    "src/desktop/board-actions.ts", "src/desktop/preload.cjs", "src/desktop/chat.js", "src/desktop/index.html",
    "src/desktop/provider-limits.js", "src/desktop/codex-quota-plan.ts", "src/desktop/styles.css",
    "src/desktop/locales/en.json", "src/desktop/locales/ru.json",
    "src/cli/main.ts", "src/cli/tasks.ts",
  ];
  const hashes = files.map(file =>
    createHash("sha256").update(readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n")).digest("hex") + "  " + file);
  const results = [
    "Проверка очереди исполнителя и суточного бюджета — пройдена.",
    "Команда: node scripts/check-executor-budget.mjs --artifacts .tasks/qa/T-0380",
    "Среда: " + process.platform + " " + release() + " " + process.arch + ", Electron " + process.versions.electron
      + ", Node " + execFileSync(node, ["--version"], { encoding: "utf8" }).trim(),
    "Git HEAD: " + execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
      + ". Проверены исходники рабочей копии с SHA-256 ниже.",
    "",
    "1. При подтверждённых 40 из 100 токенов ход активен, значок виден и занят один слот.",
    "2. При 110 токенах приложение запрашивает остановку. Двойное turn/completed завершает ход один раз: running=false, слот свободен, карточка показывает значок паузы, пока запись журнала удерживается. После запуска в том же чате отметка исчезает. В четвёртом цикле те же признаки проверены при удержанной записи статистики.",
    "3. При потерянном уведомлении запись чужого хода сохраняет активность. Запись turn_aborted для точного хода завершает его, снимает активность и возвращает карточку в ожидающую очередь за " + recoveredIn + " мс от запроса прерывания, до тайм-аута 5 с.",
    "4. Оба сброса после остановки и сброс ещё активного хода возобновляют работу ровно по одному разу. Сохраняются история, чат, рабочая копия и её содержимое.",
    "5. Четыре цикла завершили PID, очистили временную папку провайдера и освободили управление и слот. Всего четыре запуска и четыре запроса прерывания.",
    "6. На первой доске при остатке квоты 60% видна неподвижная подсвеченная пауза. Во второй вкладке значок вращается. Возврат в первую вкладку возвращает паузу, сброс бюджета возвращает вращение. Переключатель во время паузы сохраняет оба положения, выключенному режиму соответствует значок запуска. Две карточки сохраняют предупреждения о зависимостях без строк о бюджете. «Лимиты» показывают причину паузы, нулевой остаток бюджета и известное время до сброса. Снимки записаны в 1440×900.",
    "7. Первый run-log оставался в ожидании после сброса и одиночного возобновления. После освобождения записи история сохранила первый журнал один раз. В открытом журнале карточки одновременно видны старая запись и активность нового хода в прежнем чате.",
    "8. После подтверждённой остановки четвёртого хода CLI отменил карточку при задержанной записи run-log. После отмены журнал сохранился один раз с прежним ID чата. Статус, ревизия и время закрытия отменённой карточки сохранились. После сброса бюджетного ограничения пятый ход не запустился и карточка не вернулась в очередь.",
    "",
    "Стенд подменяет App Server и ответ о внешней квоте. Очередь, обработка суточного расхода, история, runtime и renderer работают по штатным путям. Отдельный отчёт incident.md содержит диагностику реального инцидента.",
    "",
    "SHA-256 исходников рабочей копии, UTF-8 с LF:",
    ...hashes,
  ];
  writeFileSync(join(artifacts, "executor-budget-check.txt"), results.join("\n") + "\n", "utf8");
  console.log(results.slice(0, 13).join("\n"));
}

void run().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
