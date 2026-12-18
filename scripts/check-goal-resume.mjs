// Exercise the real Electron windows and manager IPC with a deterministic provider.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { registerRuntime, runtimeEntries } from "../src/desktop/board-runtime.ts";
import { codexLimitSnapshot } from "../src/desktop/provider-limits.ts";
import { CodexQuotaExceeded } from "../src/desktop/codex-rpc.ts";
import { goalMessages, saveManagerHistory, sendGoalMessage } from "../src/desktop/manager-history.ts";
import { saveIterativeGoal } from "../src/desktop/iterative-goal.ts";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const historyOnly = process.argv.includes("--history-recovery-only");
const phases = historyOnly ? [[]] : [[], ["--restart"], ["--restart", "--retry-after-quit"]];
const { scratch, artifacts } = await electronCheck(import.meta.url, "goal-resume", 180_000, phases);
const { app, BrowserWindow, dialog, ipcMain } = await import("electron");
const require = createRequire(import.meta.url);
const { transformSync } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const project = join(scratch, "board");
const cliEntry = join(root, "src", "cli", "main.ts");
const binding = join(project, ".tasks", "manager-dialog.json");
const historyFolder = join(project, ".tasks", "manager-chat");
const retryReceipt = join(scratch, "rejected-legacy-resume.json");
const restart = process.argv.includes("--restart");
const retryAfterQuit = process.argv.includes("--retry-after-quit");
const seed = restart ? JSON.parse(readFileSync(binding)) : { id: randomUUID(), goalId: randomUUID() };
const thread = seed.id;
const objective = "Проверить продолжение сохранённой цели";
const queuedDraft = "Decline a competing draft goal";
const earlierActivity = "Сохранённая запись хода цели";
const instruction = "Проверь сохранённую очередь указаний";
const continuation = "Цель автоматически продолжилась";
const recoveredActivity = "Сохранённая цель продолжена в исходном чате";
const taskTitle = "Отдельная задача в работе";
const preStartFailure = "Fixture provider rejected continuation before creating providerTurn";
const reports = [];
const requests = [];
const startedTurns = [];
let chat;
let resumeFailure;
let rejectNextResumeForQuota = false;
let quotaRejectedResumes = 0;
let delayedReply;
let delayedReplyReached = false;
let delayedResumeReply;
let replaceBeforeResume;
let heldTurn;
let nextContinuation = false;
let latestTurn = () => undefined;
let trackProviderTurn = false;
const navigationEvents = new WeakMap();
let resumeStart;
let stageStart;
let stage;

globalThis.resumeStage = next => {
  if (resumeStart === undefined) return;
  const now = performance.now();
  console.log(`Manual resume +${Math.round(now - resumeStart)} ms: ${next}`);
  stageStart = now;
  stage = next;
};

function pass(result) {
  reports.push(result);
  console.log("PASS " + result);
}

function cli(args, input) {
  const reply = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE,
    ["--disable-warning=ExperimentalWarning", cliEntry, "--project", project, "--json", ...args],
    { input: input && JSON.stringify(input), windowsHide: true }));
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
}

function writeGoal(text, goalId = randomUUID(), resumeRunId) {
  writeFileSync(binding, JSON.stringify({
    provider: "codex", id: thread, history: "local", goalId, resumeRunId,
    goal: { objective: text, status: "active" },
  }));
}

function assertLegacyBinding(resumeRunId) {
  const saved = savedGoal();
  assert.equal(saved.id, thread);
  assert.equal(saved.goalId, seed.goalId);
  assert.equal(saved.goal.status, "active");
  assert.equal(Object.hasOwn(saved, "interruptedTurnId"), false);
  assert.equal(Object.hasOwn(saved, "budgetDeferred"), false);
  assert.equal(saved.resumeRunId, resumeRunId);
  assert.equal(readdirSync(historyFolder).some(file => file.endsWith(`-${resumeRunId}.json`)), false);
}

function seedLegacyBinding() {
  const turnId = randomUUID();
  saveManagerHistory(project, Date.now(), randomUUID(), {
    lane: "work",
    goalId: seed.goalId,
    outcome: { status: "interrupted" },
    items: [{
      id: randomUUID(),
      threadId: thread,
      providerTurnId: turnId,
      type: "commandExecution",
      title: "Предыдущая попытка",
      status: "completed",
    }],
  });
  const resumeRunId = randomUUID();
  writeGoal(objective, seed.goalId, resumeRunId);
  assertLegacyBinding(resumeRunId);
  return { id: turnId, status: "interrupted", completedAt: Date.now() / 1000 };
}

async function until(probe, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(40);
  }
  throw new Error("Timed out waiting for " + label);
}

const evaluate = (window, expression) => window.webContents.executeJavaScript(expression);
const api = (window, method, ...args) =>
  evaluate(window, "window.taskboard." + method + "(" + args.map(value => JSON.stringify(value)).join(",") + ")");
async function startCall(window, name, method, ...args) {
  const expression = "window.taskboard." + method + "(" + args.map(value => JSON.stringify(value)).join(",") + ")";
  await evaluate(window, "window[" + JSON.stringify(name) + "] = " + expression + "; undefined");
  return () => evaluate(window, "window[" + JSON.stringify(name) + "]");
}
const button = ".board-goal-actions > button:nth-child(3)";
const resumeEnabled = window => evaluate(window,
  "!!document.querySelector(" + JSON.stringify(button + ":enabled:not([hidden])") + ")");
const pending = window => evaluate(window, "!!document.querySelector('.board-goal-body > div[role=status]:not([hidden])')");
const history = (window, view = "chat") => api(window, "boardHistory", project, null, view);
const resumes = () => requests.filter(request => request.resume).length;
const clickResume = window => evaluate(window, "document.querySelector(" + JSON.stringify(button) + ").click()");
const goalError = window => evaluate(window, "document.querySelector('.board-goal-error:not(.board-goal-conflict)').textContent");
const observedGoalReplies = window => evaluate(window, "Number(document.documentElement.dataset.fixtureGoalReplies ?? 0)");
const savedGoal = () => JSON.parse(readFileSync(binding));

async function openGoal(window) {
  window.setContentSize(1440, 900);
  try {
    await until(async () => !window.webContents.isLoading() &&
      await evaluate(window, "!!document.querySelector('#board-draft textarea[name=request]')"), "board composer", 35_000);
  } catch (error) {
    const bounds = { windowId: window.id, loading: window.webContents.isLoading(), url: window.webContents.getURL() };
    const diagnostic = await Promise.race([
      evaluate(window, `(async () => {
        const frame = await window.taskboard?.bootstrap();
        return {
          readyState: document.readyState,
          composer: Boolean(document.querySelector("#board-draft")),
          body: document.body?.innerText.slice(0, 800),
          frame: frame && { loading: frame.loading, restoring: frame.restoring, hasBoard: Boolean(frame.board), error: frame.error },
        };
      })()`).catch(error => String(error)),
      delay(1_500, "renderer diagnostic timed out"),
    ]);
    throw new Error(`Board composer did not load: ${JSON.stringify({
      ...bounds,
      events: navigationEvents.get(window.webContents),
      processId: window.webContents.getOSProcessId(),
      diagnostic,
    })}`, { cause: error });
  }
  await evaluate(window, "document.querySelector('#board-draft textarea[name=request]').dispatchEvent(" +
    "new KeyboardEvent('keydown', {key:'Enter',bubbles:true}))");
  await until(async () =>
    await evaluate(window, "!!document.querySelector('.board-goal:not([hidden])')"), "visible goal");
  await evaluate(window, "document.querySelector('.board-goal').open = true");
  assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
  assert.equal(window.isVisible(), false);
  assert.equal(window.isFocusable(), false);
}

async function capture(window, name) {
  // The first capture wakes the compositor of a hidden window.
  await window.webContents.capturePage();
  await evaluate(window, `Promise.allSettled(
    document.querySelector(".board-chat").getAnimations({ subtree: true })
      .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map(animation => animation.finished)
  ).then(() => undefined)`);
  await evaluate(window, "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  await delay(150);
  const image = await window.webContents.capturePage();
  assert.deepEqual(image.getSize(), { width: 1440, height: 900 });
  const png = image.toPNG();
  assert.ok(png.length < 4 * 1024 * 1024);
  writeFileSync(join(artifacts, name), png);
}

function prepare() {
  if (!restart) {
    mkdirSync(project);
    cli(["init"]);
    cli(["settings", "--stdin"], { autoMode: false, reviewMode: "reviewer", taskLimits: { executor: 1, reviewer: 1 } });
    writeGoal(objective, seed.goalId);
    saveManagerHistory(project, Date.now() - 500, randomUUID(), {
      lane: "work",
      goalId: seed.goalId,
      items: [{ id: randomUUID(), type: "agentMessage", title: "", text: earlierActivity, status: "completed", phase: "final_answer" }],
    });
    sendGoalMessage(project, seed.goalId, instruction);
    mkdirSync(join(scratch, "profile"));
    writeFileSync(join(scratch, "profile", "appearance.json"), JSON.stringify({ language: "ru" }));
    symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"), "junction");
  }
  app.setPath("userData", join(scratch, "profile"));
  app.setPath("appData", join(scratch, "app-data"));
  app.disableHardwareAcceleration();
  // Keep hidden Windows renderers at normal priority during their first navigation.
  if (process.platform === "win32") {
    app.commandLine.appendSwitch("disable-renderer-backgrounding");
  }
  app.requestSingleInstanceLock = () => true;
  dialog.showMessageBox = async () => ({ response: 1 });
  app.on("web-contents-created", (_event, contents) => {
    contents.setBackgroundThrottling(false);
    const events = [];
    navigationEvents.set(contents, events);
    contents.on("did-start-loading", () => events.push("did-start-loading"));
    contents.on("did-finish-load", () => events.push("did-finish-load"));
    contents.on("did-fail-load", (_event, code, reason) => events.push({ code, reason }));
    contents.on("render-process-gone", (_event, details) => events.push(details));
  });
  if (!restart) process.argv.push("--project", project);
  // Hold settled IPC results after the main process has released the goal writer.
  const handle = ipcMain.handle;
  ipcMain.handle = function (channel, listener) {
    if (channel === "board:request") {
      const original = listener;
      listener = async (...args) => {
        const result = await original(...args);
        if (delayedReply && args[1] === queuedDraft && args[4] === true) {
          delayedReplyReached = true;
          await delayedReply.promise;
        }
        return result;
      };
    }
    if (channel === "board:goal") {
      const original = listener;
      listener = async (event, kind, ...args) => {
        if (kind === "resume" && replaceBeforeResume) {
          writeGoal(replaceBeforeResume);
          replaceBeforeResume = undefined;
        }
        const result = await original(event, kind, ...args);
        const pendingReply = delayedResumeReply;
        if (kind === "resume" && !result.ok && pendingReply && event.sender.id === pendingReply.sender) {
          pendingReply.received.resolve(result);
          await pendingReply.release.promise;
        }
        return result;
      };
    }
    return handle.call(this, channel, listener);
  };
  const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
  const preloadPath = join(scratch, "preload-under-test.cjs");
  const preload = readFileSync(new URL("../src/desktop/preload.cjs", import.meta.url), "utf8");
  const instrumentedPreload = preload.replace(
    'boardGoal: (kind, objective) => ipcRenderer.invoke("board:goal", kind, objective),',
    `boardGoal: async (kind, objective) => {
      const reply = await ipcRenderer.invoke("board:goal", kind, objective);
      if (kind === "resume") {
        const data = document.documentElement.dataset;
        data.fixtureGoalReplies = String(Number(data.fixtureGoalReplies ?? 0) + 1);
      }
      return reply;
    },`,
  );
  assert.notEqual(instrumentedPreload, preload);
  writeFileSync(preloadPath, instrumentedPreload);
  const mainSource = readFileSync(sourceUrl, "utf8");
  const providerRead = 'readCodexProviderLimits()';
  assert.ok(mainSource.includes(providerRead), "The quota fixture must replace the provider reader");
  let traced = mainSource;
  for (const [marker, name] of [
    ['ipcMain.handle("board:goal", async (event, kind: unknown, objective: unknown) => {', "board:goal"],
    ['const managerRun: ManagerRun =', "manager context"],
    ['const settings = goal === "resume"', "settings"],
    ['const settingsNotices = settingsDelivery(', "settings notices"],
    ['const attachments = await prepareBoardAttachments(', "attachments"],
    ['const primaryManager = settings.data.manager;', "provider discovery"],
    ['let managerAttempt = 0;', "model selection"],
    ['return await release.run(async () => dispatch(', "dispatch"],
  ]) {
    assert.equal(traced.split(marker).length, 2, marker);
    const mark = `\nglobalThis.resumeStage("${name}");\n`;
    traced = traced.replace(marker, marker.endsWith("{") ? marker + mark : mark + marker);
  }
  const source = traced
    .replace("boardGoalResumes.set(key, pending);", "$&\nglobalThis.claimFixtureWriter?.();")
    .replace("readDialogueGoal,", "")
    .replace("readLastTaskTurn,", "")
    .replace("const goalRecoveryRetryMs = 60_000", "const goalRecoveryRetryMs = 250")
    .replace("readTaskRunHistory, replyToBoard, replyToTask, reviewWithCodex, updateBoardGoal",
      "readTaskRunHistory, replyToTask, reviewWithCodex")
    .replace("width: 1380, height: 900,", "width: 1440, height: 900, show: false, focusable: false,")
    .replace('preload: fileURLToPath(new URL("./preload.cjs", import.meta.url))', "preload: " + JSON.stringify(preloadPath))
    .replace("watchCodexQuotaExceeded(() => {", "watchCodexQuotaExceeded(globalThis.rejectQuota = () => {")
    .replace(providerRead, "readFixtureCodexLimits()")
    .replace("readKimiProviderLimits()", "[]")
    .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href));
  globalThis.fixtureSnapshot = codexLimitSnapshot;
  const fixture = [
    "const readDialogueGoal = async () => undefined;",
    "const readLastTaskTurn = (...args) => globalThis.readFixtureGoalTurn(...args);",
    "const replyToBoard = (...args) => globalThis.goalFixture(...args);",
    "const updateBoardGoal = (...args) => globalThis.goalControl(...args);",
    "let fixtureQuotaBlocked = false;",
    `async function readFixtureCodexLimits() {
      if (fixtureQuotaBlocked === "offline") return [];
      const resetsAt = Math.floor(Date.now() / 1000) + 120;
      const snapshot = globalThis.fixtureSnapshot({
        rateLimits: {
          primary: { usedPercent: fixtureQuotaBlocked === true ? 100 : 25, resetsAt },
          secondary: {
            usedPercent: fixtureQuotaBlocked === "partial" ? null : fixtureUsed,
            windowDurationMins: 10080,
            resetsAt: resetsAt + 5 * 86400,
          },
        },
      });
      return { ...snapshot, resetObservationAccount: "fixture" };
    }`,
    "let fixtureUsed = 10;",
    source,
    "globalThis.openGoalWindow = project => createWindow([project]).window;",
    "globalThis.openBlankWindow = () => createWindow().window;",
    "globalThis.goalResources = project => ({ operations: projectOperations.get(project)?.size ?? 0, " +
      "watch: subscriptions.has(project), resume: boardGoalResumes.has(projectIdentity(project)) });",
    `globalThis.disablePacing = () => {
      quotaPlanSettings().enabled = false;
      publishQuotaPlan({ enabled: false }, "Codex");
    };
    globalThis.setPacing = async exhausted => {
      await quotaRefresh;
      quotaPlanSettings().enabled = true;
      if (exhausted) {
        await globalThis.setFixtureQuota(false);
        fixtureUsed = 90;
      } else {
        for (const day of Object.values(quotaPlanSettings().accounts)) {
          // A schedule change inside the simulated day would recalculate its end.
          day.endsAt = applicationQuotaSchedule().changedAt;
          day.startedAt = day.endsAt - 86_400_000;
        }
      }
      await globalThis.setFixtureQuota(false);
    };`,
    `globalThis.setFixtureQuota = async blocked => {
      await quotaRefresh;
      fixtureQuotaBlocked = blocked;
      readProviderLimits.invalidate();
      await refreshQuota();
    };`,
    'globalThis.publishFixtureGoal = project => broadcastBoardChat(project, "orchestrator-goal", { goal: readBoardThread(boardThreadPath(project)).goal });',
    'globalThis.publishFixtureQueue = project => broadcastBoardChat(project, "orchestrator-queue");',
  ].join("\n");
  const entry = join(scratch, "main-under-test.mjs");
  writeFileSync(entry, transformSync(fixture, { loader: "ts", format: "esm" }).code);
  require(entry);
}

globalThis.readFixtureGoalTurn = (_profile, cwd, id, signal) => {
  assert.equal(cwd, project);
  assert.equal(id, thread);
  return latestTurn(signal);
};

globalThis.goalFixture = async (_profile, cwd, prompt, _images, _action, _tools, _instructions, signal, session) => {
  globalThis.resumeStage("provider entry");
  resumeStart = undefined;
  assert.equal(cwd, project);
  const entries = runtimeEntries(project);
  const goal = session.goal || session.resumeGoal;
  if (goal) assert.equal(session.id, thread);
  else if (!session.id) session.save(randomUUID());
  const context = goal ? "manager:context" : "manager:dialogue";
  assert.equal(entries.filter(entry => entry.task === context).length, 1);
  if (session.resumeGoal && rejectNextResumeForQuota) {
    rejectNextResumeForQuota = false;
    quotaRejectedResumes++;
    await globalThis.setFixtureQuota(true);
    throw new CodexQuotaExceeded("Fixture provider rejected continuation before starting a turn");
  }
  requests.push({ prompt, resume: session.resumeGoal, slots: entries.filter(entry => entry.role === "reviewer").length });
  if (goal && !session.resumeGoal) {
    throw new Error("Fixture rejected the competing draft before changing the goal");
  }
  if (session.resumeGoal) {
    if (resumeFailure === "refused") throw new Error("Fixture provider refused continuation");
    if (resumeFailure === "interrupted") return { interrupted: true };
    if (resumeFailure === "before-provider-turn") throw new Error(preStartFailure);
    const turnId = heldTurn?.id ?? randomUUID();
    startedTurns.push({ id: turnId, threadId: session.id });
    if (trackProviderTurn) {
      latestTurn = () => ({ id: turnId, status: "inProgress" });
      session.onActivity([{
        id: randomUUID(),
        threadId: session.id,
        providerTurnId: turnId,
        type: "agentMessage",
        phase: "commentary",
        title: "",
        text: recoveredActivity,
        status: "completed",
      }]);
    }
    const active = { objective: savedGoal().goal.objective, status: "active" };
    session.onGoal(active);
    session.onGoalSet();
    if (heldTurn) {
      const turn = heldTurn;
      heldTurn = undefined;
      const close = () => {
        turn.abort = { type: signal.reason?.constructor.name, message: signal.reason?.message };
        turn.settled.resolve("interrupted");
      };
      signal.addEventListener("abort", close, { once: true });
      session.onGoalControl(async action => {
        assert.equal(action.kind, "pause");
        const paused = { ...active, status: "paused" };
        session.onGoal(paused);
        turn.settled.resolve("paused");
        return paused;
      });
      turn.running.resolve();
      try {
        const status = await turn.settled.promise;
        if (trackProviderTurn && status === "interrupted") {
          latestTurn = () => ({ id: turnId, status, completedAt: Date.now() / 1000 });
        }
        if (status === "interrupted" && turn.confirmed) {
          session.onCloseInterrupted(turn.id, "interrupted");
          session.onTurnEnded({ id: turn.id, status: "interrupted" });
        }
        if (status !== "completed") return { interrupted: true };
        session.onTurnEnded({ id: turn.id, status });
        assert.equal(session.finishGoalTurn(), Boolean(turn.boundary));
      } finally {
        signal.removeEventListener("abort", close);
      }
    }
    if (trackProviderTurn) {
      latestTurn = () => ({ id: turnId, status: "completed", completedAt: Date.now() / 1000 });
    }
    if (nextContinuation) {
      nextContinuation = false;
      return { text: continuation, model: "Fixture provider" };
    }
    return { text: "Goal resumed", model: "Fixture provider" };
  }
  if (prompt === "Hold the manager answer") await chat.promise;
  return { text: "Saved manager answer: " + prompt, model: "Fixture provider" };
};

globalThis.goalControl = async (_profile, cwd, id, action) => {
  assert.equal(cwd, project);
  assert.equal(id, thread);
  assert.equal(action.kind, "clear");
  return null;
};

async function holdChat(window) {
  chat = Promise.withResolvers();
  const count = requests.length;
  const reply = await startCall(window, "chatReply", "boardRequest", "Hold the manager answer");
  await until(() => requests.length > count && requests.at(-1)?.prompt === "Hold the manager answer", "chat writer");
  return { reply };
}

async function holdGoal(window, confirmed = true) {
  const turn = { id: randomUUID(), running: Promise.withResolvers(), settled: Promise.withResolvers(), confirmed };
  heldTurn = turn;
  await clickResume(window);
  await until(async () => {
    if (heldTurn) return false;
    await turn.running.promise;
    return (await history(window)).data.goalRunning;
  }, "live goal turn before closing");
  return turn;
}

async function closeGoalWindow(window) {
  const contents = window.webContents;
  window.close();
  try {
    await until(() => window.isDestroyed() && contents.isDestroyed(), "window and renderer disposal", 35_000);
  } catch (error) {
    throw new Error(`Goal window did not close: ${JSON.stringify({
      windowDestroyed: window.isDestroyed(),
      contentsDestroyed: contents.isDestroyed(),
      resources: globalThis.goalResources(project),
      interruptedTurnId: savedGoal().interruptedTurnId,
    })}`, { cause: error });
  }
  await until(() => !runtimeEntries(project).some(entry => entry.task === "manager:context"), "goal writer disposal");
  assert.deepEqual(globalThis.goalResources(project), { operations: 0, watch: false, resume: false });
}

async function reopenGoal() {
  const window = globalThis.openGoalWindow(project);
  await openGoal(window);
  return window;
}

async function preservedGoal(window) {
  const snapshot = (await history(window, "work")).data;
  assert.equal(snapshot.goalId, seed.goalId);
  assert.equal(snapshot.goal.objective, objective);
  assert.equal(savedGoal().id, thread);
  assert.equal(snapshot.turns.flatMap(turn => turn.items).filter(item => item.text === earlierActivity).length, 1);
  assert.equal(goalMessages(project, seed.goalId).filter(message => message.text === instruction && message.status === "pending").length, 1);
}

async function expectOneResume(window, initial, label) {
  try {
    await until(async () => resumes() === initial + 1 && !(await history(window)).data.goalResuming, label);
  } catch (error) {
    if (resumeStart !== undefined) {
      const now = performance.now();
      const timing = `${stage} for ${Math.round(now - stageStart)} ms, total ${Math.round(now - resumeStart)} ms`;
      throw new Error(`${label}: ${timing}, launches=${resumes() - initial}`, { cause: error });
    }
    const { goalRunning, goalResuming, goalResumeWaiting } = (await history(window)).data;
    const { board, managerQuotaWaiting } = await api(window, "bootstrap");
    throw new Error(`Goal resume did not settle: ${JSON.stringify({
      label,
      launches: resumes() - initial,
      goalRunning,
      goalResuming,
      goalResumeWaiting,
      autoMode: board?.settings.autoMode,
      managerQuotaWaiting,
      interruptedTurnId: savedGoal().interruptedTurnId,
      resources: globalThis.goalResources(project),
      runtime: runtimeEntries(project).filter(entry => entry.task === "manager:context"),
    })}`, { cause: error });
  }
  await delay(1_100);
  assert.equal(resumes(), initial + 1, label);
  assert.equal(savedGoal().interruptedTurnId, undefined);
  await preservedGoal(window);
}

async function verifyLegacyRecovery(window) {
  const sentinel = globalThis.openBlankWindow();
  await closeGoalWindow(window);
  const interrupted = seedLegacyBinding();
  const release = Promise.withResolvers();
  let reads = 0;
  let evidence = { id: interrupted.id, status: "inProgress" };
  latestTurn = async () => {
    if (++reads === 1) {
      await release.promise;
    }
    return evidence;
  };
  const before = resumes();
  const started = startedTurns.length;
  cli(["settings", "--stdin"], { autoMode: true });
  window = await reopenGoal();
  await until(() => reads > 0, "legacy provider query");
  const second = await reopenGoal();
  assert.equal(reads, 1);
  const reason = await until(async () => {
    const status = await evaluate(second, "document.querySelector('.board-goal-status').textContent");
    return /подтверждения от Codex/.test(status) && status;
  }, "visible reason for waiting for Codex");
  assert.equal(resumes(), before);
  assert.equal(startedTurns.length, started);
  await capture(second, "goal-legacy-waiting.png");
  release.resolve();
  await until(() => reads >= 2, "rechecking a turn without terminal evidence");
  assert.equal(resumes(), before);
  evidence = { id: interrupted.id, status: "interrupted", completedAt: null };
  const unfinished = reads;
  await until(() => reads > unfinished, "checking a live turn reported as interrupted by a separate App Server");
  assert.equal(resumes(), before);
  evidence = { id: randomUUID(), status: "interrupted", completedAt: Date.now() / 1000 };
  const earlier = reads;
  await until(() => reads > earlier, "checking an unrelated interruption");
  assert.equal(resumes(), before);
  assert.equal(startedTurns.length, started);
  trackProviderTurn = true;
  nextContinuation = true;
  const active = { id: randomUUID(), running: Promise.withResolvers(), settled: Promise.withResolvers() };
  heldTurn = active;
  evidence = interrupted;
  await until(async () => (await history(second)).data.goalRunning, "continued legacy goal running");
  await showWorkText(second, recoveredActivity);
  assert.equal(await evaluate(second, "document.querySelector('.board-goal').dataset.status"), "active");
  await capture(second, "goal-legacy-continued.png");
  active.settled.resolve("completed");
  await expectOneResume(second, before, "one recovery from independently confirmed interruption");
  assert.equal(startedTurns.length, started + 1);
  assert.equal(startedTurns.at(-1).threadId, thread);
  assert.ok(savedGoal().resumeRunId);
  second.close();
  await until(() => second.isDestroyed(), "second legacy recovery window released");
  await closeGoalWindow(window);
  window = await reopenGoal();
  await delay(2_200);
  assert.equal(resumes(), before + 1);
  assert.equal(startedTurns.length, started + 1);
  trackProviderTurn = false;
  latestTurn = () => undefined;
  pass(`Legacy fixture: active goal with a resumeRunId absent from local history, no interruptedTurnId or budgetDeferred, and a previous confirmed interruption of the same goal and chat. Visible wait reason: ${reason}.`);
  pass("Two windows shared one delayed provider lookup. Before confirmation (live, unfinished and unrelated reports): 0 attempts, 0 started turns. After exact confirmation: 1 attempt, 1 provider turn in the original chat, saved history and pending instruction. Reopening added 0 turns. Windows, writer and project operations were released.");
  sentinel.close();
  return window;
}

async function showContinuation(window) {
  const workHistory = (await history(window, "work")).data;
  assert.ok(workHistory.turns.some(turn => turn.items.some(item => item.text === continuation)),
    "The continued turn must be saved in the original goal history");
  await showWorkText(window, continuation);
}

async function showWorkText(window, expected) {
  await until(() => evaluate(window, `(() => {
    const toggle = document.querySelector(".board-work-toggle");
    if (!toggle?.getClientRects().length) return false;
    if (toggle.getAttribute("aria-pressed") !== "true") {
      toggle.click();
      return false;
    }
    const work = document.querySelector(".board-work");
    const answer = [...work.querySelectorAll("p")].find(item => item.textContent.trim() === ${JSON.stringify(expected)});
    if (!answer?.getClientRects().length) return false;
    answer.scrollIntoView({ block: "nearest" });
    const view = work.getBoundingClientRect();
    const text = answer.getBoundingClientRect();
    return text.top >= view.top && text.bottom <= view.bottom;
  })()`), "automatically continued turn visible in the active goal history");
}

async function verifyLegacyGates(window) {
  const sentinel = globalThis.openBlankWindow();
  await closeGoalWindow(window);
  const interrupted = seedLegacyBinding();
  const before = resumes();
  let reads = 0;
  latestTurn = () => {
    reads++;
    return interrupted;
  };
  saveIterativeGoal(project, {
    goalId: seed.goalId,
    enabled: true,
    intervalMs: 60_000,
    nextAt: Date.now() + 60_000,
    questions: goalMessages(project, seed.goalId).map(message => message.id),
  });
  window = await reopenGoal();
  await until(async () => await evaluate(window, "document.querySelector('.board-goal-status').textContent") === "Цель ждёт работы",
    "iterative goal waits for its own condition");
  await globalThis.setFixtureQuota(true);
  const status = () => evaluate(window, "document.querySelector('.board-goal-status').textContent");
  await until(async () => await status() === "Ожидание квоты провайдера", "iterative quota wait");
  await globalThis.setFixtureQuota(false);
  await until(async () => await status() === "Цель ждёт работы", "iterative policy restored");
  await delay(1_100);
  assert.equal(reads, 0);
  assert.equal(resumes(), before);
  await closeGoalWindow(window);
  pass("An active iterative legacy goal waited for its configured condition. It issued zero interruption lookups and zero continuation attempts despite exact interruption evidence.");

  saveIterativeGoal(project, { goalId: seed.goalId, enabled: false, questions: [] });
  const newerRun = randomUUID();
  writeGoal(objective, seed.goalId, newerRun);
  saveManagerHistory(project, Date.now(), newerRun, {
    lane: "work",
    goalId: seed.goalId,
    provider: { threadId: thread, clientId: randomUUID(), turnId: randomUUID() },
    items: [],
  });
  window = await reopenGoal();
  await until(async () => /подтверждения от Codex/.test(await evaluate(window,
    "document.querySelector('.board-goal-status').textContent")), "waiting despite the older interrupted turn");
  await delay(1_100);
  assert.equal(resumes(), before);
  assert.equal(savedGoal().resumeRunId, newerRun);
  assert.equal(savedGoal().interruptedTurnId, undefined);
  latestTurn = () => undefined;
  sentinel.close();
  pass("A newer history entry with a provider turn and no visible items blocked the older confirmed interruption. It launched zero turns.");
  return window;
}

async function recoveryScenarios(initialWindow) {
  await expectOneResume(initialWindow, 0, "automatically rejoined the goal after application quit and restart");
  await showContinuation(initialWindow);
  await capture(initialWindow, "goal-after-restart.png");
  pass("#T-0468: On a new Electron process after app.quit(), auto mode resumes the goal with the saved interruption once. The binding, original history and pending instruction survive.");

  const sentinel = globalThis.openBlankWindow();
  let window = initialWindow;
  for (const automatic of [false, true]) {
    cli(["settings", "--stdin"], { autoMode: false });
    const interrupted = await holdGoal(window);
    await closeGoalWindow(window);
    assert.equal(savedGoal().interruptedTurnId, interrupted.id);
    window = await reopenGoal();
    const before = resumes();
    await delay(1_100);
    assert.equal(resumes(), before);
    assert.equal(await evaluate(window, "document.querySelector('.board-goal-status').textContent"), "Цель ждёт продолжения");
    await preservedGoal(window);
    if (automatic) {
      await globalThis.setFixtureQuota(true);
      const second = await reopenGoal();
      cli(["settings", "--stdin"], { autoMode: true });
      await until(() => evaluate(second, "window.taskboard.bootstrap().then(frame => frame.managerQuotaWaiting)"), "quota wait in renderer");
      await until(() => evaluate(second, "document.querySelector('#status-limits').classList.contains('quota-exhausted')"),
        "provider quota limit shown in the status bar");
      await delay(1_100);
      assert.equal(resumes(), before);
      assert.equal(savedGoal().interruptedTurnId, interrupted.id);
      // An already busy context prevents automatic recovery from being scheduled.
      // Compete after scheduling but before the actual writer claim.
      let writer;
      globalThis.claimFixtureWriter = () => {
        writer = registerRuntime(project, { kind: "task", task: "manager:context" });
        assert.ok(writer);
      };
      const rejectedBefore = quotaRejectedResumes;
      try {
        await globalThis.setFixtureQuota(false);
        await until(async () => await pending(window) && await pending(second), "context wait in both windows");
        assert.match(await evaluate(second, "document.querySelector('.board-goal-body > div[role=status]').textContent"),
          /освобождения контекста цели/);
        assert.equal(resumes(), before);
        rejectNextResumeForQuota = true;
      } finally {
        delete globalThis.claimFixtureWriter;
        writer?.();
      }
      await until(() => quotaRejectedResumes === rejectedBefore + 1 &&
        !runtimeEntries(project).some(entry => entry.task === "manager:context"), "provider quota rejection and writer release");
      for (const waitingWindow of [window, second]) {
        await until(() => evaluate(waitingWindow, "document.querySelector('#status-limits').classList.contains('quota-exhausted')"),
          "provider quota refusal shown in both windows");
      }
      assert.equal(resumes(), before, "A provider rejection isn't a started turn.");
      assert.equal(savedGoal().interruptedTurnId, interrupted.id, "A quota rejection preserves the interrupted turn.");
      await globalThis.setFixtureQuota(false);
      await expectOneResume(second, before, "one shared launch after provider quota rejection and reset");
      await preservedGoal(window);
      assert.equal(quotaRejectedResumes, rejectedBefore + 1);
      second.close();
      await until(() => second.isDestroyed(), "second recovered window closed");
      pass("Reopening with auto mode off launches zero turns. Turning it on waits for quota and context. The provider then rejects one recovery request before launch. The saved interruption survives, and quota reset starts exactly one turn across two windows with history and instructions preserved.");
    } else {
      const turnsBefore = startedTurns.length;
      resumeStart = performance.now();
      globalThis.resumeStage("click");
      await clickResume(window);
      await expectOneResume(window, before, "manual resume with auto mode off");
      assert.equal(startedTurns.length, turnsBefore + 1);
      assert.equal(startedTurns.at(-1).threadId, thread);
      assert.equal(cli(["settings"]).autoMode, false);
      pass("Closing and reopening a window with auto mode off launches zero turns. Clicking Resume launches one turn with history and instructions preserved.");
    }
  }

  const expectDeferred = async reason => {
    await until(async () => savedGoal().budgetDeferred && !(await history(window)).data.goalRunning &&
      await evaluate(window, "document.querySelector('.board-goal-status').textContent") === reason, reason);
    assert.equal(await resumeEnabled(window), false);
    assert.equal(savedGoal().id, thread);
    assert.equal(savedGoal().goalId, seed.goalId);
  };
  trackProviderTurn = true;
  const boundary = await holdGoal(window);
  boundary.boundary = true;
  await globalThis.setPacing(true);
  boundary.settled.resolve("completed");
  const beforeReset = resumes();
  await expectDeferred("Суточная доля недельной квоты Codex исчерпана. Автоматические запуски на паузе.");
  await closeGoalWindow(window);
  window = await reopenGoal();
  await expectDeferred("Суточная доля недельной квоты Codex исчерпана. Автоматические запуски на паузе.");
  await capture(window, "goal-daily-pause.png");
  await globalThis.setPacing(false);
  await expectOneResume(window, beforeReset, "daily allowance after reopening");
  assert.equal(savedGoal().budgetDeferred, undefined);
  await until(() => resumeEnabled(window), "daily wait cleared");
  pass("Completed native turn deferred at the daily allowance boundary. Reopening showed the reason without manual Resume. Available allowance started one turn.");

  globalThis.disablePacing();
  await holdGoal(window, false);
  const beforeQuota = resumes();
  globalThis.rejectQuota();
  await globalThis.setFixtureQuota("offline");
  await expectDeferred("Ожидание квоты провайдера");
  await capture(window, "goal-quota-pause.png");
  await globalThis.setFixtureQuota("partial");
  await delay(1100);
  assert.equal(resumes(), beforeQuota);
  rejectNextResumeForQuota = true;
  const rejected = quotaRejectedResumes;
  await globalThis.setFixtureQuota(false);
  await until(() => quotaRejectedResumes === rejected + 1, "explicit refusal after quota reset");
  await expectDeferred("Ожидание квоты провайдера");
  await Promise.all([globalThis.setFixtureQuota(false), globalThis.setFixtureQuota(false)]);
  await expectOneResume(window, beforeQuota, "one launch after quota refusal");
  trackProviderTurn = false;
  latestTurn = () => undefined;
  await until(() => resumeEnabled(window), "quota wait cleared");
  pass("Quota interrupted a live goal. Offline and incomplete responses left it waiting. An explicit refusal preserved the wait. Concurrent fresh responses launched one turn.");
  await holdGoal(window, false);
  await closeGoalWindow(window);
  assert.equal(savedGoal().interruptedTurnId, undefined);
  cli(["settings", "--stdin"], { autoMode: true });
  window = await reopenGoal();
  const beforeUnconfirmed = resumes();
  await delay(1_100);
  assert.equal(resumes(), beforeUnconfirmed);
  pass("An unconfirmed provider shutdown does not create a recovery receipt or launch a turn in auto mode.");

  window = await verifyLegacyRecovery(window);
  window = await verifyLegacyGates(window);

  await holdGoal(window);
  assert.equal((await api(window, "boardGoal", "pause")).ok, true);
  await until(async () => !(await history(window)).data.goalRunning, "paused turn released");
  const beforePause = resumes();
  await globalThis.setFixtureQuota(true);
  await globalThis.setFixtureQuota(false);
  await closeGoalWindow(window);
  window = await reopenGoal();
  await delay(1_100);
  assert.equal(resumes(), beforePause);
  assert.equal(savedGoal().goal.status, "paused");
  assert.equal(await evaluate(window, "document.querySelector('.board-goal').dataset.status"), "paused");
  await capture(window, "goal-manually-paused.png");
  for (const goal of [{ objective, status: "complete" }, null]) {
    await globalThis.setFixtureQuota(true);
    writeFileSync(binding, JSON.stringify({ ...savedGoal(), goal, budgetDeferred: true }));
    await globalThis.setFixtureQuota(false);
    await delay(1100);
    assert.deepEqual(savedGoal().goal, goal);
    assert.equal(resumes(), beforePause);
  }
  pass("Quota reset respected manual pause, completion and removal. The iterative goal returned to waiting for its condition.");
  pass("A deliberate pause survives window closure with auto mode on. Reopening launches zero turns and displays the paused goal.");

  cli(["settings", "--stdin"], { autoMode: false });
  await closeGoalWindow(window);
  writeGoal(objective, seed.goalId);
  requests.length = 0;
  const reopened = await reopenGoal();
  sentinel.close();
  return reopened;
}

async function run() {
  nextContinuation = restart;
  if (retryAfterQuit) {
    const receipt = JSON.parse(readFileSync(retryReceipt));
    assert.notEqual(process.pid, receipt.pid);
    assertLegacyBinding(receipt.resumeRunId);
    latestTurn = () => receipt.interrupted;
    trackProviderTurn = true;
    reports.push(...receipt.reports);
  }
  prepare();
  let wide = await until(() => BrowserWindow.getAllWindows()[0], "first window");
  await openGoal(wide);
  if (retryAfterQuit) {
    await expectOneResume(wide, 0, "retry after rejection and Electron process exit");
    assert.equal(startedTurns.length, 1);
    assert.equal(startedTurns[0].threadId, thread);
    await showContinuation(wide);
    const sentinel = globalThis.openBlankWindow();
    await closeGoalWindow(wide);
    pass("After process exit, normal opening retried the rejected legacy resume: 1 attempt, 1 new provider turn in the original chat. History, pending instruction and resource disposal were verified.");
    cli(["settings", "--stdin"], { autoMode: false });
    trackProviderTurn = false;
    latestTurn = () => undefined;
    writeGoal(objective, seed.goalId);
    requests.length = 0;
    wide = await reopenGoal();
    sentinel.close();
  }
  if (historyOnly) {
    wide = await verifyLegacyRecovery(wide);
    const sentinel = globalThis.openBlankWindow();
    await closeGoalWindow(wide);
    sentinel.close();
    writeFileSync(join(artifacts, "goal-history-recovery.txt"), reports.join("\n") + "\n");
    return;
  }
  if (!restart) {
    assert.equal((await history(wide)).data.goalId, seed.goalId);
    const interrupted = await holdGoal(wide);
    cli(["settings", "--stdin"], { autoMode: true });
    app.once("will-quit", () => {
      try {
        const binding = savedGoal();
        assert.equal(binding.interruptedTurnId, interrupted.id, JSON.stringify({
          goalStatus: binding.goal?.status,
          abort: interrupted.abort,
          resources: globalThis.goalResources(project),
        }));
        assert.equal(runtimeEntries(project).some(entry => entry.task === "manager:context"), false);
      } catch (error) {
        console.error(error);
        app.exit(1);
      }
    });
    app.quit();
    return new Promise(() => {});
  }
  if (!retryAfterQuit) {
    wide = await recoveryScenarios(wide);
    await rejectLegacyAndQuit(wide);
    return;
  }
  const { id } = cli(["create", "--stdin"], plannedDraft({ title: taskTitle }));
  confirmFixtureDraft(project, id);
  cli(["approve", id]);
  cli(["start", id]);
  const before = await history(wide, "work");
  assert.deepEqual(before.data.goal, { objective, status: "active" });
  assert.equal(before.data.goalId, seed.goalId);
  assert.match(JSON.stringify(before.data.turns.flatMap(turn => turn.items)), new RegExp(earlierActivity));
  assert.equal(await evaluate(wide, "document.querySelector('.board-goal').dataset.status"), "idle");
  assert.equal(await evaluate(wide, "document.querySelector('.board-goal-status').textContent"), "Цель ждёт продолжения");
  assert.equal(await resumeEnabled(wide), true);
  await evaluate(wide, "document.querySelector('.board-work-toggle').click()");
  await until(() => evaluate(wide, "document.querySelector('.board-work').innerText.includes(" + JSON.stringify(earlierActivity) + ")"),
    "restored activity in the goal tab");
  await capture(wide, "goal-after-reopen.png");

  delayedReply = Promise.withResolvers();
  const queued = await api(wide, "boardQueue", project, "add", randomUUID(), queuedDraft, true, []);
  assert.equal(queued.ok, true);
  globalThis.publishFixtureQueue(project);
  try {
    await until(() => delayedReplyReached, "settled goal request blocked at IPC delivery");
    assert.equal(runtimeEntries(project).some(entry => entry.task === "manager:context"), false);
    assert.equal(await evaluate(wide, "document.querySelector('.board-goal').dataset.status"), "idle");
    assert.equal(await pending(wide), false);
    assert.equal(await resumeEnabled(wide), true, "A settled draft request still blocks Resume in the reopened renderer");
    await clickResume(wide);
    await until(async () => resumes() === 1 && !(await history(wide)).data.goalResuming, "saved goal resumed before delayed reply");
    const after = await history(wide, "work");
    assert.equal(after.data.goalId, seed.goalId);
    assert.deepEqual(after.data.goal, before.data.goal);
    assert.equal(after.data.turns.flatMap(turn => turn.items).filter(item => item.text === earlierActivity).length, 1);
    const previousReplies = before.data.turns.flatMap(turn => turn.items).filter(item => item.text === "Goal resumed").length;
    const latestReplies = after.data.turns.flatMap(turn => turn.items).filter(item => item.text === "Goal resumed").length;
    assert.equal(latestReplies, previousReplies + 1);
    const inbox = goalMessages(project, seed.goalId);
    assert.equal(inbox.filter(message => message.text === instruction && message.status === "pending").length, 1);
    pass("One click resumes the saved goal while an earlier draft IPC reply is still in flight and its writer is already free. Objective, goal ID, original history and pending instruction survive.");
  } finally {
    delayedReply.resolve();
  }
  await api(wide, "boardQueue", project, "remove", queued.data);

  const other = globalThis.openGoalWindow(project);
  await openGoal(other);

  const slot = registerRuntime(project, { kind: "slot", role: "reviewer", task: "maintenance:fixture" });
  const maintenance = registerRuntime(project, {
    kind: "task", task: "manager:background",
    state: { id: randomUUID(), startedAt: Date.now(), lane: "maintenance", phase: "running" },
  });
  const task = cli(["list"]).tasks.find(task => task.title === taskTitle);
  assert.equal(task.status, "in_progress");
  const executor = registerRuntime(project, { kind: "slot", role: "executor", task: task.id });
  assert.ok(slot && maintenance && executor);
  try {
    await until(async () => await evaluate(wide,
      "window.taskboard.bootstrap().then(frame => frame.managerWork?.lane === 'maintenance')"), "maintenance status");
    await evaluate(wide, "document.querySelector('.board-work-toggle').click()");
    await until(() => evaluate(wide, "!!document.querySelector('.board-work-toggle.working')"), "rendered maintenance activity");
    assert.equal(await resumeEnabled(wide), true);
    await clickResume(wide);
    await until(async () => resumes() === 2 && !(await history(wide)).data.goalResuming, "resume during maintenance");
    assert.equal(resumes(), 2);
    assert.equal(requests.at(-1).slots, 1);
    assert.equal(cli(["settings"]).autoMode, false);
    pass("The goal resumes with automatic mode off while maintenance holds the sole reviewer slot and a card in progress occupies the sole executor slot.");
  } finally {
    executor();
    maintenance();
    slot();
  }

  writeGoal(objective);
  globalThis.publishFixtureGoal(project);
  await evaluate(wide, "document.querySelector('.board-dialogue-toggle').click()");
  const first = await holdChat(wide);
  assert.equal(await resumeEnabled(wide), true);
  assert.equal(await resumeEnabled(other), true);
  await clickResume(wide);
  await until(async () => resumes() === 3 && !(await history(other)).data.goalResuming, "resume beside dialogue");
  assert.equal((await api(other, "boardRequest", "Competing request")).error.code, "BOARD_REQUEST_IN_PROGRESS");
  assert.equal(resumes(), 3);
  assert.equal((await history(other)).data.turns.some(turn => turn.items.some(item => item.text.includes("Saved manager answer: Hold"))), false);
  chat.resolve();
  assert.equal((await first.reply()).ok, true);
  assert.match(JSON.stringify((await history(other)).data.turns), /Saved manager answer: Hold the manager answer/);
  pass("The goal resumes in its own saved context while the ordinary answer is held; a second dialogue writer is rejected and the ordinary answer is saved after release.");

  for (const kind of ["replace", "clear"]) {
    writeGoal(objective);
    const held = await holdChat(wide);
    if (kind === "replace") {
      writeGoal("Replacement goal");
      assert.equal((await api(other, "boardGoal", "resume", objective)).ok, false);
    } else {
      assert.equal((await api(other, "boardGoal", "clear")).ok, true);
      assert.equal(JSON.parse(readFileSync(binding)).goal, null);
    }
    chat.resolve();
    assert.equal((await held.reply()).ok, true);
    assert.equal(resumes(), 3);
  }
  pass("A replaced objective cannot be resumed by an obsolete request; clearing the goal proceeds while the dialogue is held.");

  writeGoal(objective);
  globalThis.publishFixtureGoal(project);
  await until(() => resumeEnabled(wide), "available action after resetting the fixture goal");
  const writer = registerRuntime(project, { kind: "task", task: "manager:context" });
  assert.ok(writer);
  try {
    await clickResume(wide);
    const duplicate = await api(other, "boardGoal", "resume", objective);
    assert.equal(duplicate.ok, true);
    await until(async () => await pending(wide) && await pending(other), "waiting reason in both windows");
    for (const window of [wide, other]) {
      assert.equal(await resumeEnabled(window), false);
      assert.match(await evaluate(window, "document.querySelector('.board-goal-body > div[role=status]').textContent"), /освобождения контекста цели/);
    }
    assert.equal(resumes(), 3);
  } finally {
    writer();
  }
  await until(async () => resumes() === 4 && await resumeEnabled(wide) && await resumeEnabled(other), "one resume after writer release");
  pass("A held goal-context writer yields a specific waiting reason in both windows. Two requests result in one provider launch after release.");

  const cancelWriter = registerRuntime(project, { kind: "task", task: "manager:context" });
  assert.ok(cancelWriter);
  try {
    const cancelled = await startCall(wide, "cancelledResume", "boardGoal", "resume", objective);
    await until(() => pending(other), "request waiting in the other window");
    writeGoal("Replacement while resume waits");
    globalThis.publishFixtureGoal(project);
    cancelWriter();
    await cancelled();
    await until(async () => await resumeEnabled(wide) && await resumeEnabled(other), "superseded request released");
    assert.equal(resumes(), 4);
  } finally {
    cancelWriter();
  }
  pass("Replacing the goal while its writer is held prevents the old request from launching when the writer is released.");

  for (const [failure, message] of [
    ["refused", "Fixture provider refused continuation"],
    ["interrupted", "Ответ остановлен."],
  ]) {
    const before = resumes();
    writeGoal(objective);
    globalThis.publishFixtureGoal(project);
    await until(() => resumeEnabled(wide), "available action before " + failure);
    const originalReplyCount = await observedGoalReplies(wide);
    const reply = { sender: wide.webContents.id, received: Promise.withResolvers(), release: Promise.withResolvers() };
    delayedResumeReply = reply;
    resumeFailure = failure;
    try {
      await clickResume(wide);
      for (const window of [wide, other]) {
        await until(async () => (await goalError(window)).includes(message), failure + " reason");
        assert.equal(await resumeEnabled(window), true, "Shared " + failure + " notification must unlock Resume before the initiating IPC reply");
      }
      const response = await reply.received.promise;
      assert.match(response.error.message, new RegExp(message));
      assert.equal(await observedGoalReplies(wide), originalReplyCount);
      assert.equal(resumes(), before + 1);

      resumeFailure = undefined;
      const retriesSettled = await observedGoalReplies(other);
      await clickResume(other);
      await until(async () => await observedGoalReplies(other) === retriesSettled + 1 && resumes() === before + 2 &&
        await resumeEnabled(wide) && await resumeEnabled(other), "retry settled in the other window");
      for (const window of [wide, other]) {
        assert.equal(await goalError(window), "");
      }
    } finally {
      delayedResumeReply = undefined;
      reply.release.resolve();
    }
    await until(async () => await observedGoalReplies(wide) === originalReplyCount + 1, "old IPC failure delivered to the first renderer");
    await until(async () => {
      for (const window of [wide, other]) {
        assert.equal(await goalError(window), "", "A stale IPC failure must not restore an old error");
        if (!await resumeEnabled(window)) return false;
      }
      return true;
    }, "Resume still available after the delayed reply");
    assert.equal(resumes(), before + 2);
    pass("Provider " + failure + ": both windows show the reason and unlock before individual IPC delivery. The second window retries once successfully; the late first reply never restores the error or starts another turn.");
  }

  const beforeRejection = resumes();
  replaceBeforeResume = "Replacement before resume validation";
  await clickResume(wide);
  await until(async () => (await goalError(wide)).includes("Сохранённой цели нет."), "rejection before any shared resume notification");
  assert.equal(await goalError(other), "");
  assert.equal(await resumeEnabled(wide), true);
  assert.equal(resumes(), beforeRejection);
  pass("A request for an obsolete objective shows a local error and unlocks Resume even when no shared resume notification was published.");

  const sentinel = globalThis.openBlankWindow();
  other.close();
  await until(() => other.isDestroyed(), "second window closed after the delayed reply checks");
  await closeGoalWindow(wide);
  sentinel.close();
  writeReport();
}

async function rejectLegacyAndQuit(window) {
  const sentinel = globalThis.openBlankWindow();
  await closeGoalWindow(window);
  const interrupted = seedLegacyBinding();
  latestTurn = () => interrupted;
  resumeFailure = "before-provider-turn";
  const attemptsBefore = resumes();
  const turnsBefore = startedTurns.length;
  cli(["settings", "--stdin"], { autoMode: true });
  window = await reopenGoal();
  await until(async () => (await goalError(window)).includes(preStartFailure), "visible provider rejection before turn creation");
  await delay(1_100);
  assert.equal(resumes(), attemptsBefore + 1);
  assert.equal(startedTurns.length, turnsBefore);
  const { resumeRunId } = savedGoal();
  assert.ok(resumeRunId);
  assertLegacyBinding(resumeRunId);
  pass("First process rejected the automatic legacy resume before providerTurn: 1 attempt, 0 started turns. The new resumeRunId had no entry in local history and the original chat remained bound.");
  writeFileSync(retryReceipt, JSON.stringify({ interrupted, resumeRunId, pid: process.pid, reports }));
  sentinel.close();
  await until(() => sentinel.isDestroyed(), "fixture sentinel closed before app.quit()");
  app.once("will-quit", () => {
    try {
      assertLegacyBinding(resumeRunId);
      assert.equal(runtimeEntries(project).some(entry => entry.task === "manager:context"), false);
      assert.deepEqual(globalThis.goalResources(project), { operations: 0, watch: false, resume: false });
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
  });
  app.quit();
  return new Promise(() => {});
}

function writeReport() {
  const paths = ["src/desktop/main.ts", "src/desktop/codex-chat.ts", "src/desktop/codex-rpc.ts",
    "src/desktop/provider-limits.ts", "src/desktop/codex-quota-plan.ts",
    "src/desktop/chat.js", "src/desktop/renderer.js", "src/desktop/manager-history.ts", "src/desktop/goal-history-worker.ts",
    "src/desktop/goal-history-background.ts", "src/desktop/locales/ru.json",
    "src/desktop/locales/en.json", "src/desktop/preload.cjs", "src/desktop/iterative-goal.ts",
    "scripts/check-goal-resume.mjs", "scripts/electron-check.mjs", "scripts/electron-check-windows.ps1"];
  const hashes = paths.map(path => createHash("sha256").update(readFileSync(join(root, path))).digest("hex") + "  " + path);
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  writeFileSync(join(artifacts, "goal-resume-after-reopen.txt"), [
    "Command: node scripts/check-goal-resume.mjs --artifacts .tasks/qa",
    "Git HEAD at test time: " + revision,
    "Tested worktree bytes (SHA-256, before Electron fixture provider substitution):",
    ...hashes,
    "Runtime: " + [process.platform, process.arch, "Electron " + process.versions.electron,
      "Chromium " + process.versions.chrome, "Node " + process.versions.node].join(", "),
    "Hidden sandboxed 1440x900 Electron viewports and three consecutive Electron processes sharing an isolated fixture board/profile.",
    "Platform coverage: Windows Electron exercised. Linux and macOS were not run. Packaging is outside the changed workflow.",
    "Historical StellarDown data were unavailable. This run used synthetic data only.",
    "Provider turn results, quota, and runtime slots are deterministic fixtures. The app, shutdown, renderer, persistence, and writer arbitration are exercised directly.",
    "Repeated window closure asserts BrowserWindow and WebContents destruction, unsubscribe, and disposal of the goal writer and project operations.",
    "The fixture delays only delivering the settled draft IPC result back to the renderer; the main process has released the goal writer before checking Resume.",
    ...reports,
  ].join("\n") + "\n");
}

void run().then(() => {
  app.exit(0);
}, error => {
  console.error(error);
  app.exit(1);
});
