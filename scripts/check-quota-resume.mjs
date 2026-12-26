import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { managerGoalBinding } from "../src/cli/manager-goal.ts";
import { emptyTokenCounts } from "../src/cli/token-usage.ts";
import { registerRuntime, runtimeEntries } from "../src/desktop/board-runtime.ts";
import { recordCodexDailyUsage } from "../src/desktop/codex-daily-budget.ts";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = await electronCheck(import.meta.url, "quota-resume", 240_000, [[], ["--restart"]]);
const require = createRequire(import.meta.url);
const { app, BrowserWindow } = require("electron");
const { transformSync } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const profile = join(scratch, "profile");
const restart = process.argv.includes("--restart");
const snapshot = join(scratch, "snapshot.json");
const read = path => JSON.parse(readFileSync(path, "utf8"));
const saved = restart ? read(snapshot) : { reports: [], resetsAt: Date.now() + 5 * 86_400_000 };
const projects = ["Board A", "Board B"].map(name => join(scratch, name));
const [first, second] = projects;
const calls = [];
const roles = ["executor", "goal", "reviewer"];
const windows = new Map();
const render = (project, code) => windows.get(project).webContents.executeJavaScript(code);
const frame = project => render(project, "taskboard.bootstrap()");
let remaining = restart ? 45 : 90;

function pass(message) {
  saved.reports.push(message);
  console.log("PASS", message);
}

async function until(label, probe) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) {
      return result;
    }
    await delay(100);
  }
  throw new Error("Timeout: " + label + " " + JSON.stringify(calls));
}

function cli(project, ...args) {
  const input = typeof args.at(-1) === "object" ? JSON.stringify(args.pop()) : undefined;
  if (input) {
    args.push("--stdin");
  }
  const result = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE,
    ["--disable-warning=ExperimentalWarning", join(root, "src/cli/main.ts"), "--project", project, "--json", ...args],
    { input, encoding: "utf8", windowsHide: true }));
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

function prepare(project) {
  mkdirSync(project);
  const git = (...args) => execFileSync("git", args, { cwd: project, windowsHide: true });
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("commit", "--allow-empty", "-m", "Fixture");
  cli(project, "init");
  cli(project, "settings", { autoMode: false, reviewMode: "reviewer-human", taskLimits: { executor: 1, reviewer: 1 } });
  for (const title of ["Автоматическое ревью", "Исполнитель"]) {
    const { id } = cli(project, "create", plannedDraft({ title }));
    confirmFixtureDraft(project, id);
    cli(project, "approve", id);
    if (title === "Автоматическое ревью") {
      cli(project, "start", id);
      const { token } = cli(project, "preview", id);
      cli(project, "submit", id, { token, noChanges: true, summary: "Fixture result", checks: ["Checked"] });
    }
  }
  writeFileSync(managerGoalBinding(project), JSON.stringify({
    provider: "codex", id: randomUUID(), history: "local", goalId: randomUUID(), interruptedTurnId: randomUUID(),
    goal: { objective: "Проверить продолжение цели", status: "active" },
  }));
  assert.ok(recordCodexDailyUsage(project, "manager", {
    id: randomUUID(), sequence: 1,
    records: [{
      ...emptyTokenCounts(), threadId: randomUUID(), turnId: randomUUID(), model: "fixture",
      incomplete: false, completedAt: Date.now(), dailyTokens: 10, dailyTokensExcludeCache: true,
    }],
  }));
}

function started(project, role, thread, cwd, signal) {
  const call = { project, role, thread, cwd, stopped: false };
  calls.push(call);
  const done = Promise.withResolvers();
  const interrupt = () => {
    call.stopped = true;
    done.resolve({ interrupted: true });
  };
  signal.addEventListener("abort", interrupt, { once: true });
  return { threadId: thread, completion: done.promise, interrupt };
}

// Substitute only the provider boundary. Every new unbound session gets a different ID.
globalThis.fixture = {
  async limits() {
    if (remaining === null) {
      return [];
    }
    if (remaining === "error") {
      return { provider: "Codex", state: "error", windows: [] };
    }
    return {
      provider: "Codex", state: "ready", observedAt: Date.now(), resetObservationAccount: "fixture",
      windows: [{ name: "Codex", durationMins: 10080, remaining, resetsAt: saved.resetsAt }],
    };
  },
  async execute(_client, project, cwd, task, _activity, _usage, signal, beforeTurn, _profile, _recovering,
    _requireSaved, _onMessage, _linkEarly, _recoverTurn, onTurnRequest, checkTurnQuota) {
    const thread = task.codexThreadId ?? randomUUID();
    const queued = await beforeTurn(thread, !task.codexThreadId);
    const clientId = queued?.clientId ?? randomUUID();
    const turnId = randomUUID();
    checkTurnQuota();
    onTurnRequest({ threadId: thread, clientId });
    onTurnRequest({ threadId: thread, clientId, turnId });
    queued?.accepted?.(turnId);
    return started(project, "executor", thread, cwd, signal);
  },
  async review(_profile, project, _settings, _prompt, _tools, _call, signal, _usage, id, onActivity,
    _team, _target, _sequence, binding) {
    const thread = binding.id ?? randomUUID();
    if (!binding.id) {
      binding.save(thread);
    } else if (binding.turn) {
      await binding.beforeResumeInterrupted();
    }
    const clientId = randomUUID();
    binding.saveTurn({ clientId });
    binding.saveTurn({ clientId, turnId: randomUUID() });
    onActivity([{ id: randomUUID(), type: "agentMessage", status: "completed", title: "", text: "Review" }]);
    const cwd = cli(project, "show", id, "--compact").git.worktree;
    await started(project, "reviewer", thread, cwd, signal).completion;
    throw signal.reason;
  },
  async manager(_profile, project, _prompt, _images, _action, _tools, _instructions, signal, session) {
    if (!session.resumeGoal) {
      return { text: "Fixture" };
    }
    const turn = randomUUID();
    session.onActivity([{
      id: randomUUID(), threadId: session.id, providerTurnId: turn, type: "agentMessage",
      phase: "commentary", title: "", text: "Active goal", status: "completed",
    }]);
    session.onGoal(read(managerGoalBinding(project)).goal);
    session.onGoalSet();
    await started(project, "goal", session.id, project, signal).completion;
    session.onCloseInterrupted(turn, "interrupted");
    session.onTurnEnded({ id: turn, status: "interrupted" });
    return { interrupted: true };
  },
};

function loadDesktop() {
  const url = new URL("../src/desktop/main.ts", import.meta.url);
  let source = readFileSync(url, "utf8");
  for (const [before, after] of [
    ["readCodexProviderLimits(), readKimiProviderLimits()", "globalThis.fixture.limits(), []"],
    ["preflightTimeoutCode, startCodexRun", "preflightTimeoutCode"],
    ["codexStatus, configuredCodex,", "codexStatus,"],
    ["replyToBoard, replyToTask, reviewWithCodex,", "replyToTask,"],
    ["readLastTaskTurn,", ""],
    ["readDialogueGoal,", ""],
  ]) {
    assert.ok(source.includes(before), before);
    source = source.replace(before, after);
  }
  const entry = join(scratch, "main-under-test.mjs");
  source = source.replaceAll("import.meta.url", JSON.stringify(url.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, url).href));
  const fixture = `
    const configuredCodex = async () => ({});
    const readLastTaskTurn = async () => undefined;
    const readDialogueGoal = async () => undefined;
    const { execute: startCodexRun, review: reviewWithCodex, manager: replyToBoard } = globalThis.fixture;
    ${source}
    globalThis.desktop = {
      createWindow, scheduleAgentWork,
      operations: project => projectOperations.get(project)?.size ?? 0,
      async refresh() {
        await quotaRefresh;
        readProviderLimits.invalidate();
        await refreshQuota();
      },
      endDay() {
        for (const day of Object.values(quotaPlanSettings().accounts)) {
          day.endsAt = applicationQuotaSchedule().changedAt;
          day.startedAt = day.endsAt - 86_400_000;
        }
      },
    };
  `;
  writeFileSync(entry, transformSync(fixture, { loader: "ts", format: "esm" }).code);
  require(entry);
}

async function openBoards() {
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  if (!restart) {
    mkdirSync(profile);
    symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"),
      process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(profile, "appearance.json"), JSON.stringify({ language: "ru" }));
    for (const project of projects) {
      prepare(project);
    }
  }
  app.setPath("userData", profile);
  app.setPath("appData", scratch);
  app.disableHardwareAcceleration();
  app.requestSingleInstanceLock = () => true;
  process.argv.push("--project", first);
  loadDesktop();
  const firstWindow = await until("first board", () => BrowserWindow.getAllWindows()[0]);
  windows.set(first, firstWindow);
  windows.set(second, desktop.createWindow([second]).window);
  for (const [project, window] of windows) {
    assert.equal(window.isVisible(), false);
    assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
    await until(project, async () => !window.webContents.isLoading() &&
      await render(project, "typeof frame !== 'undefined' && frame.board?.project") === project);
  }
}

const checkbox = "byId('pause-running-codex')";
async function checkSettings() {
  await render(first, "byId('app-settings').click()");
  await render(first, "byId('app-settings-menu-item').click()");
  await until("settings", () => render(first, checkbox + "?.disabled === false"));
  assert.equal(await render(first, checkbox + ".checked"), restart);
  assert.equal(await render(first, "byId('codex-quota-plan').checked"), restart);
  assert.equal(await render(second, "taskboard.pauseRunningCodex()"), restart);
}

async function toggle(value) {
  await render(first, checkbox + ".click()");
  await until("pauseRunning=" + value, () => render(first, "!" + checkbox + ".disabled"));
  assert.equal(await render(first, checkbox + ".checked"), value);
  assert.equal(await render(second, "taskboard.pauseRunningCodex()"), value);
}

async function pacing(value) {
  assert.equal(await render(second, `taskboard.setQuotaPlan('Codex', ${value})`), true);
  await until("pacing switch synced from second board", async () =>
    await render(first, "byId('codex-quota-plan').checked") === value);
  for (const project of projects) {
    await until("shared pacing", async () => Boolean((await frame(project)).quotaPlan?.enabled) === value);
  }
}

async function capture() {
  const client = windows.get(first).webContents.debugger;
  client.attach("1.3");
  try {
    await client.sendCommand("Emulation.setDeviceMetricsOverride", {
      width: 1280, height: 800, deviceScaleFactor: 1, mobile: false,
    });
    await render(first, checkbox + ".scrollIntoView({ block: 'center' })");
    await render(first, "document.fonts.ready.then(() => true)");
    await delay(200);
    const { data } = await client.sendCommand("Page.captureScreenshot", { format: "png", fromSurface: true });
    const png = Buffer.from(data, "base64");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1280, 800]);
    assert.ok(png.length > 10_000 && png.length <= 4 * 1024 * 1024);
    writeFileSync(join(artifacts, "quota-settings.png"), png);
  } finally {
    client.detach();
  }
}

const starts = project => calls.filter(call => call.project === project);
async function running(project, count) {
  await until("all roles in " + project, () => starts(project).length >= count * 3);
  const live = starts(project).filter(call => !call.stopped);
  assert.deepEqual(live.map(call => call.role).sort(), roles);
  assert.equal(starts(project).length, count * 3);
  for (const call of live) {
    assert.ok(call.thread && call.cwd);
    if (!restart) {
      continue;
    }
    const initial = saved.initial.find(item => item.project === project && item.role === call.role);
    assert.deepEqual({ ...call, stopped: true }, initial);
    assert.equal(readFileSync(join(call.cwd, "fixture.txt"), "utf8"), call.thread);
  }
}

async function stopped() {
  for (const project of projects) {
    await until("released slots and goal context", () =>
      starts(project).every(call => call.stopped) && desktop.operations(project) === 0 &&
      !runtimeEntries(project).some(entry => entry.kind === "slot" || entry.task === "manager:context"));
    assert.ok(read(managerGoalBinding(project)).interruptedTurnId);
    assert.equal((await frame(project)).quotaPlan.reason, "exhausted");
  }
}

async function refresh(value) {
  remaining = value;
  await desktop.refresh();
}

async function pause() {
  for (const project of projects) {
    const result = await render(project, "taskboard.launchTask('T-0002', {})");
    assert.ok(result.ok, JSON.stringify(result));
    cli(project, "settings", { autoMode: true });
  }
  for (const project of projects) {
    await running(project, 1);
  }
  await checkSettings();
  await refresh(null);
  await toggle(true);
  await pacing(true);
  assert.equal((await frame(first)).quotaPlan.reason, "waiting");
  for (const project of projects) {
    await running(project, 1);
  }
  pass("Default off. Enabled while awaiting the first pacing snapshot: all six turns remained active.");
  await toggle(false);
  await refresh(90);
  await until("available share", async () => (await frame(first)).quotaPlan?.remaining > 0);
  await refresh(45);
  for (const project of projects) {
    assert.equal((await frame(project)).quotaPlan.reason, "exhausted");
    await running(project, 1);
  }
  pass("Switch off: both boards reached zero daily allowance at 45% account balance. All six turns remained active.");
  await refresh("error");
  await toggle(true);
  assert.equal((await frame(first)).quotaPlan.reason, "waiting");
  await capture();
  for (const project of projects) {
    await running(project, 1);
  }
  pass("Read failure while enabled: no interruption. Switch shared by both boards, captured with pacing enabled.");
  await refresh(45);
  await desktop.refresh();
  await stopped();
  assert.equal(calls.length, 6);
  for (const call of calls) {
    writeFileSync(join(call.cwd, "fixture.txt"), call.thread);
  }
  pass("Confirmed exhaustion: six interruptions, no live operation, slot or goal context after repeated updates.");
  writeFileSync(snapshot, JSON.stringify({ ...saved, initial: calls }));
}

async function manual(paused) {
  const { settings } = (await frame(second)).board;
  cli(second, "auto-queue", { revision: settings.autoQueue?.revision ?? 0, paused });
  await until("manual pause " + paused, async () => (await frame(second)).board.settings.autoQueue?.paused === paused);
}

async function tokens(limited) {
  const input = JSON.stringify({ codexDailyTokens: limited ? 5 : null });
  const result = await render(second, `taskboard.command("settings", undefined, ${input})`);
  assert.ok(result.ok, JSON.stringify(result));
  await until("local budget", async () => ((await frame(second)).dailyBudget?.reason === "exhausted") === limited);
}

async function resume(label, count, release) {
  await manual(true);
  const before = starts(second).length;
  const startedAt = Date.now();
  await release();
  await running(first, count);
  const elapsed = Date.now() - startedAt;
  assert.equal(starts(second).length, before, "manual pause");
  assert.equal((await frame(second)).board.settings.autoQueue.paused, true);
  await tokens(true);
  await manual(false);
  await delay(700);
  assert.equal(starts(second).length, before, "token budget");
  const releaseSlots = [
    registerRuntime(second, { kind: "slot", role: "executor" }),
    registerRuntime(second, { kind: "slot", role: "reviewer" }),
    registerRuntime(second, { kind: "task", task: "manager:context" }),
  ];
  try {
    await tokens(false);
    desktop.scheduleAgentWork();
    await delay(900);
    assert.equal(starts(second).length, before, "slots and goal writer");
  } finally {
    for (const free of releaseSlots) {
      free();
    }
  }
  desktop.scheduleAgentWork();
  await running(second, count);
  await Promise.all([desktop.refresh(), desktop.refresh()]);
  await delay(700);
  for (const project of projects) {
    await running(project, count);
  }
  pass(`${label}: A resumed all roles in ${elapsed} ms. B held all three separately by manual pause, tokens and slots/context. ` +
    "One continuation per role on each board, same thread, working directory and file. No duplicates after repeated refresh.");
}

async function resumeAll() {
  await checkSettings();
  await stopped();
  assert.equal(calls.length, 0);
  pass("Fresh Electron process: switch on, both boards remained paused with zero starts.");
  await resume("Allowance restored", 1, async () => {
    desktop.endDay();
    await refresh(90);
    assert.ok((await frame(first)).quotaPlan.remaining > 0);
  });
  await refresh(45);
  await stopped();
  await resume("Pause switch off", 2, () => toggle(false));
  assert.equal((await frame(first)).quotaPlan.reason, "exhausted");
  await toggle(true);
  await stopped();
  await resume("Pacing off", 3, () => pacing(false));
  pass("Three pause cycles released all project operations, task slots and goal contexts on both boards.");
  assert.equal(await render(second, "taskboard.pauseRunningCodex()"), true);
  await toggle(false);
  await refresh(0);
  await until("provider refusal", () => calls.every(call => call.stopped));
  assert.ok((await frame(first)).quotaWait);
  pass("Both switches off: hard provider exhaustion still interrupted all six active turns.");
}

function report() {
  const files = [
    "scripts/check-quota-resume.mjs", "scripts/electron-check.mjs", "scripts/electron-check-windows.ps1",
    "src/desktop/main.ts", "src/desktop/renderer.js", "src/desktop/preload.cjs", "src/desktop/board-runtime.ts",
    "src/desktop/codex-quota-plan.ts", "src/desktop/codex-daily-budget.ts", "src/desktop/provider-limits.ts",
    "src/cli/manager-goal.ts", "src/desktop/codex-run.ts",
    ...["de", "en", "es", "fr", "it", "ja", "nl", "pl", "pt", "ru"].map(code => `src/desktop/locales/${code}.json`),
  ];
  const hashes = files.map(file => {
    const text = readFileSync(join(root, file), "utf8").replace(/\r\n/g, "\n");
    return createHash("sha256").update(text).digest("hex") + "  " + file;
  });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  writeFileSync(join(artifacts, "quota-resume.txt"), [
    "Base HEAD: " + head,
    "Command: node scripts/check-quota-resume.mjs --artifacts .tasks/qa",
    `${process.platform} ${process.arch}, Electron ${process.versions.electron}, Node ${process.versions.node}, 1280×800 1x.`,
    "Two hidden sandboxed windows, temporary Git paths with spaces, isolated profile. Real IPC, CLI and scheduler.",
    "Controlled Codex turns, quota snapshots, day boundary and slot contention. Roles: executor, automatic reviewer, native goal.",
    "No installer, update, elevated permission or other scale checks. No runs on other operating systems.",
    ...saved.reports, "SHA-256 of tested UTF-8 text normalized to LF:", ...hashes, "",
  ].join("\n"));
}

async function run() {
  await openBoards();
  if (restart) {
    await resumeAll();
    report();
  } else {
    await pause();
  }
  app.exit(0);
}

void run().catch(error => {
  console.error(error);
  for (const project of windows.keys()) {
    console.error(project, cli(project, "show", "T-0002", "--compact").blocked, desktop.operations(project));
  }
  app.exit(1);
});
