import { confirmFixtureDraft, plannedDraft, plannedFields } from "../tests/fixtures/planned-draft.ts";
// Real Electron, CLI and renderer. Pass --live to exercise the installed Codex provider.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { electronCheck } from "./electron-check.mjs";
import { CodexRpcRejection } from "../src/desktop/codex-rpc.ts";
import { locateBoard, onBoard } from "../src/cli/storage.ts";
import { addChatMessage } from "../src/cli/archive.ts";
import { planNewTask, sendTeamMessage } from "../src/cli/expert-team.ts";
import { legacyDraftTurn } from "../src/cli/legacy-draft-discussion.ts";
import { record } from "../src/cli/model.ts";
import { createTask } from "../src/cli/tasks.ts";
import { emptyTokenCounts, recordTokenUsage } from "../src/cli/token-usage.ts";
import localization from "../src/desktop/localization.cjs";

const clarificationComparison = process.argv.includes("--clarification-comparison");
const live = clarificationComparison || process.argv.includes("--live");
const creationOnly = process.argv.includes("--creation-only");
const revisionOnly = process.argv.includes("--revision-only");
const preflightLimit = process.argv.includes("--preflight-limit");
const approvalOnly = process.argv.includes("--approval-only");
const handoffOnly = process.argv.includes("--handoff-only");
const handoffBaseline = process.argv.includes("--expect-handoff-gap");
const dialogueOrder = process.argv.includes("--dialogue-order");
const dialogueBaseline = process.argv.includes("--expect-dialogue-order-gap");
const ownerAnswer = process.argv.includes("--owner-answer");
const ownerPrompt = "Сохранить функции ПГР, перехватчика, сканера следа и помощи в суперкруизе?";
const decision = "Все четыре функции сохраняются и работают с прыжковым модулем.";
const planOnly = ownerAnswer || process.argv.includes("--plan-only");
const planPrimaryOnly = process.argv.includes("--plan-primary-only");
const planBaseline = process.argv.includes("--expect-plan-gap");
const planQuestionBaseline = process.argv.includes("--expect-plan-question-gap");
const crashOnly = process.argv.includes("--crash-recovery-only");
const unloadedOnly = process.argv.includes("--unloaded-only");
const missingHistoryOnly = process.argv.includes("--missing-history-only");
const recoveryOnly = process.argv.includes("--recovery-only");
const defaultRun = !live && !creationOnly && !revisionOnly && !approvalOnly && !handoffOnly && !planOnly && !dialogueOrder;
const wideViewport = defaultRun || (planOnly && !ownerAnswer) || preflightLimit || handoffOnly;
const timeout = clarificationComparison ? 1200000 : planOnly || defaultRun ? 480000 : 240000;
const singlePass = live || creationOnly || revisionOnly || preflightLimit || handoffOnly || planPrimaryOnly ||
  planBaseline || planQuestionBaseline || crashOnly || missingHistoryOnly || unloadedOnly;
let passes = [["--first-pass"], ["--restart"]];
if (recoveryOnly) {
  passes = [["--legacy-restart"]];
} else if (dialogueOrder) {
  if (dialogueBaseline) passes = [[]];
} else if (singlePass) {
  passes = [[]];
} else if (defaultRun) {
  passes.push(["--legacy-restart"], ["--close-recovery"]);
}
const { scratch, artifacts } = await electronCheck(import.meta.url, "draft-discussion", timeout, passes);
const require = createRequire(import.meta.url);
const { app, BrowserWindow, dialog, ipcMain } = require("electron");
const closeRecovery = process.argv.includes("--close-recovery");
const legacyRestart = process.argv.includes("--legacy-restart");
const legacyPeer = process.argv.includes("--legacy-peer");
const restart = process.argv.includes("--restart") || closeRecovery || legacyRestart;
const project = join(scratch, legacyRestart ? "legacy-board" : "board");
const manual = join(scratch, "personal");
const profile = join(scratch, legacyPeer ? "peer-profile" : legacyRestart ? "legacy-profile" : "profile");
const evidence = join(approvalOnly || planOnly || dialogueOrder ? scratch : artifacts, "draft-discussion.json");
const cliPath = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const cli = (args, input, root = project, error, { nodeArgs = [], env } = {}) => {
  const result = spawnSync(process.env.TASKBOARD_CHECK_NODE, [
    ...nodeArgs, "--disable-warning=ExperimentalWarning", cliPath,
    "--project", root, "--json", ...args, ...(input === undefined ? [] : ["--stdin"]),
  ], {
    cwd: scratch,
    encoding: "utf8",
    windowsHide: true,
    env,
    input: input === undefined ? undefined : JSON.stringify(input),
  });
  const reply = JSON.parse(result.stdout);
  assert.equal(result.status, error ? 1 : 0, JSON.stringify(reply));
  assert.equal(reply.error?.code, error);
  return reply.data;
};
const until = async (predicate, label) => {
  const deadline = Date.now() + (clarificationComparison || defaultRun ? 150000 : live || planOnly || preflightLimit ? 65000 : 20000);
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw Error("Timed out: " + label);
    await delay(planOnly || defaultRun ? 400 : 90);
  }
};
const settings = { model: "fixture-sol", effort: "high" };
const readyText = localization.text("draft_discussion.ready", {}, "ru");
const legacyManagerAnswer = "Use the current brief and export CSV.";
const show = id => cli(["show", id]);
const messages = card => card.history.filter(event => event.chat);
const managerMail = card => card.history.filter(event =>
  event.expertMessage?.from === "manager" || event.expertMessage?.to === "manager");
const report = restart && (!recoveryOnly || legacyPeer) ? JSON.parse(readFileSync(evidence, "utf8")) :
  { platform: process.platform, electron: process.versions.electron, chromium: process.versions.chrome, checks: [] };
const check = text => { report.checks.push(text); console.log("PASS " + text); };
process.env.GIT_CEILING_DIRECTORIES = scratch;
const staging = join(scratch, "staging");
const legacyTrace = join(scratch, "legacy-trace.jsonl");
const legacyPeerReady = join(scratch, "legacy-peer.ready");
const legacyGate = join(scratch, "legacy-checks.start");
const electron2dFixture = new URL("../tests/fixtures/electron2d-t0177-pre-retry.json", import.meta.url);
if (!restart) mkdirSync(staging);
process.env.TMPDIR = process.env.TEMP = process.env.TMP = staging;
app.setPath("userData", profile);
app.setPath("appData", join(scratch, "app-data"));
mkdirSync(profile, { recursive: true });
writeFileSync(join(profile, "appearance.json"), JSON.stringify({ language: "ru", theme: "dark" }));
app.requestSingleInstanceLock = () => true;
app.disableHardwareAcceleration();

let selection = project;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selection] });
if (defaultRun) dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
const calls = [];
let mutableSources = [];
let failProvider = true;
let preflightAttempts = 0;
let preflightClose;
let dispatchedDrafts = 0;
const preflightFiles = new Map();
const preflightAttachmentText = "Attachment for the draft dispatch check.";
const restartFirstTitle = "Restart first discussion";
const restartManagerQuestion = "Which delivery date should the draft use?";
const restartManagerAnswer = "Use the date already in the brief.";
const restartHandoffTitle = "Restart manager handoff";
const lateAnswers = new Map();
const recoveryCalls = [];
let heldHistory;
const missingHistories = new Map();
const verifiedEmpty = new Set();
const unloadedResponses = new Map();
const crashedDrafts = new Map();
const emptyHistoryTrace = [];
const closingProbes = new Map();
const timedRecoveryThreads = new Set();
const timedRecoveryResults = [];
let recoveryClock;
let recoveryPulse = false;
globalThis.draftFixtureHistory = async (_profile, _project, work, _notify, signal) => {
  const resumed = new Set();
  return work({
    async request(method, { threadId }) {
      signal.throwIfAborted();
      recoveryCalls.push({ method, threadId });
      if (heldHistory?.threadId === threadId) {
        await heldHistory.promise;
      }
      const response = unloadedResponses.get(threadId);
      if (response && method === "thread/turns/list" && !resumed.has(threadId)) {
        throw new CodexRpcRejection(response.message, -32600);
      }
      if (response?.busy && method === "thread/resume") {
        return { thread: { id: threadId, status: { type: "active" } } };
      }
      if (missingHistories.has(threadId)) {
        throw new CodexRpcRejection(method === "thread/resume"
          ? "no rollout found for thread id " + missingHistories.get(threadId) : "thread not loaded");
      }
      const crash = crashedDrafts.get(threadId);
      if (crash) {
        if (method === "thread/read" || method === "thread/resume") {
          return { thread: { id: threadId, path: crash.path, status: { type: "idle" } } };
        }
        assert.equal(method, "thread/turns/list");
        return { data: [{ id: crash.turnId, status: "interrupted", completedAt: null, itemsView: "full", items: [] }] };
      }
      const legacy = report.legacyTurns?.find(turn => turn.threadId === threadId);
      if (legacy) {
        appendFileSync(legacyTrace, JSON.stringify({ threadId, method, pid: process.pid }) + "\n");
        if (legacy.outcome !== "completed") {
          const message = method === "thread/resume" && legacy.outcome === "missing"
            ? "no rollout found for thread id " + threadId
            : "thread not loaded";
          throw new CodexRpcRejection(message);
        }
        assert.equal(method, "thread/turns/list");
        return { data: [{ id: legacy.turnId, completedAt: Date.now(), status: "completed", itemsView: "full",
          items: [{ type: "agentMessage", phase: "final_answer",
            text: legacy.revised ? "Old provider reply in a retired format" :
              JSON.stringify({ questions: "Recovered original question", awaitingOwnerAnswer: true }) }],
        }], nextCursor: null };
      }
      const closing = closingProbes.get(threadId);
      if (closing) {
        closing.entered = true;
        await new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            closing.aborted = signal.reason;
            reject(signal.reason);
          }, { once: true });
        });
      }
      if (timedRecoveryThreads.has(threadId)) {
        assert.equal(method, "thread/turns/list");
        await new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            timedRecoveryResults.push({ threadId, reason: signal.reason.name });
            reject(signal.reason);
          }, { once: true });
        });
      }
      if (method === "thread/resume") {
        assert.ok(verifiedEmpty.has(threadId));
        resumed.add(threadId);
        emptyHistoryTrace.push("resume: idle");
        return { thread: { id: threadId, status: { type: "idle" } } };
      }
      assert.equal(method, "thread/turns/list");
      if (verifiedEmpty.has(threadId)) {
        if (!resumed.has(threadId)) {
          emptyHistoryTrace.push("list: thread not loaded");
          throw new CodexRpcRejection("thread not loaded: " + threadId, -32600);
        }
        emptyHistoryTrace.push("list: empty");
        return { data: [], nextCursor: null };
      }
      const answer = lateAnswers.get(threadId);
      if (!answer) throw Error("Fixture: the provider cannot confirm the turn yet.");
      return { data: [answer], nextCursor: null };
    },
  });
};
const heldDrafts = new Set();
const draftGates = new Map();
let stopGate;
let failMessage = true;
let releaseClarification;
let formatUpdate;
const initialFormat = "Use CSV and save it in exports.";
const formatChanges = ["Use XLSX instead of CSV.", "Use JSON instead of XLSX."];
const revisedBrief = "Экспортировать архив с итоговым отчётом.";
const returnedTitle = "Экспорт отчёта после возврата в черновик";
const requestArchive = "Какой архив использовать?";
const archiveQuestion = "Использовать недельный или месячный архив?";
const archiveAnswer = "Использовать недельный архив.";
const archiveConfirmed = "Недельный архив подтверждён.";
const neutralRequest = "Как работает диалог карточки?";
const neutralReply = "Здесь можно обсуждать постановку задачи.";
const legacyTitle = "Черновик с подтверждением в старом формате";
let releaseLegacyNeutral;
const handoffTurns = new Map();
let dialogueWrite;
const historyGates = new Map();
const interruptedPlan = "StellarDown T-0115";
const planGates = new Map();
const planWait = "Жду, пока менеджер пересмотрит экспертный план.";
const planQuestion = "Можешь пересмотреть экспертный план после правки постановки?";
const planOtherQuestion = "Какую версию отчёта проверять в общем каталоге?";
const planOwnerQuestion = "Куда сохранить отчёт?";
const planRevisedBrief = "Подготовить итоговый отчёт в указанном каталоге.";
const planTitle = "Итоговый отчёт после пересмотра плана";
const planOwnerTitle = "Черновик с вопросом о каталоге";
const planOtherTitle = "Черновик с отдельным вопросом менеджеру";
const planRaceTitle = "Черновик с параллельной правкой";
const planPendingTitle = "Черновик с сохранённой очередью";
const planDrafts = new Map();
const askPlanManager = async (mcp, question) => {
  const endpoint = /^mcp_servers\.ai_taskboard=\{url="(http:\/\/127\.0\.0\.1:\d+\/mcp)"/.exec(mcp.config)?.[1];
  assert.ok(endpoint && mcp.env.AI_TASKBOARD_MCP_TOKEN, "Expected the isolated Taskboard MCP server");
  const response = await fetch(endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(60000),
    headers: { authorization: "Bearer " + mcp.env.AI_TASKBOARD_MCP_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "team_message", arguments: question },
    }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.result?.isError, false, payload.result?.content?.[0]?.text);
  const saved = JSON.parse(payload.result.content[0].text);
  assert.ok(saved.ok && Number.isInteger(saved.data.sequence), "Expected a saved team question");
  return saved.data.sequence;
};
globalThis.draftFixtureReply = async (_profile, cwd, configured, prompt, images, _commentary, action, _scratch,
  _limit, _usage, onControl, _signal, id, _activity, mode, mcp, draftTurn, boardTools, beforeStart) => {
  const context = JSON.parse(prompt);
  assert.equal(cwd, project);
  assert.equal(context.task.id, id);
  if (preflightLimit) {
    const { runtimeEntries } = await import("../src/desktop/board-runtime.ts");
    assert.equal(runtimeEntries(project).filter(entry => entry.kind === "task" && entry.task === id).length, 1);
    const [attachment] = context.attachments;
    assert.equal(readFileSync(attachment.path, "utf8"), preflightAttachmentText);
    preflightFiles.set(id, [...preflightFiles.get(id) ?? [], attachment.path]);
    const threadId = randomUUID();
    const clientId = randomUUID();
    await draftTurn.prepare(threadId, clientId);
    if (++preflightAttempts === 1) {
      cli(["draft-discussion", id], { revision: show(id).revision, phase: "queued", unsentClientId: randomUUID() }, project, "CHAT_CHANGED");
      globalThis.handoffApp.quota({});
      _signal.throwIfAborted();
    }
    if (context.task.title === "Close before turn/start" && !preflightClose) {
      preflightClose = globalThis.handoffApp.closeProject(project);
      _signal.throwIfAborted();
    }
    beforeStart(threadId);
    dispatchedDrafts++;
    if (context.task.title === "Interrupted after turn/start") {
      await draftTurn.accepted(clientId, randomUUID());
      cli(["draft-discussion", id], { revision: show(id).revision, phase: "queued", unsentClientId: clientId }, project, "CHAT_CHANGED");
      globalThis.handoffApp.quota({});
      _signal.throwIfAborted();
    }
    await draftTurn.accepted(clientId, randomUUID());
    draftTurn.settled();
    return { text: JSON.stringify({ questions: "" }) };
  }
  const approvedDialogue = approvalOnly && context.task.title === returnedTitle && mode !== "initial";
  if (ownerAnswer) {
    const revised = context.task.description.includes(decision);
    return { text: JSON.stringify({ questions: revised ? "" : ownerPrompt, awaitingOwnerAnswer: !revised }) };
  }
  assert.equal(context.task.status, approvedDialogue ? "ready" : "draft");
  if (mode === "initial") {
    assert.equal(_commentary, undefined);
    assert.equal(_activity, undefined);
  }
  assert.equal(readFileSync(join(cwd, "AGENTS.md"), "utf8"), "Use the project fixture.");
  if (mode === "initial" && context.task.title === "CLI with attachments") {
    // Change the originals after CLI staging, at the provider boundary.
    for (const path of mutableSources) writeFileSync(path, "Changed after staging");
  }
  const documents = context.attachments.filter(file => file.path && file.name.endsWith(".txt"))
    .map(file => readFileSync(file.path, "utf8"));
  calls.push({ context, configured, mode, images: images.map(path => readFileSync(path).toString("base64")), documents });
  const request = context.latestUserMessage?.text;
  if (context.task.title === "Replay after crash" || context.task.title === "Mail before crash") {
    const threadId = randomUUID();
    const clientId = randomUUID();
    await draftTurn.prepare(threadId, clientId);
    beforeStart(threadId);
    await draftTurn.accepted(clientId, randomUUID());
    draftTurn.settled();
    if (mode === "handoff") {
      assert.deepEqual(context.managerReplies.map(reply => reply.text), ["Second answer"]);
      return { text: JSON.stringify({ text: readyText, awaitingAnswer: false }) };
    }
    assert.equal(context.marker, "immutable prompt");
    assert.deepEqual(documents, ["Original snapshot"]);
    return { text: JSON.stringify({ questions: "" }) };
  }
  const legacy = report.legacyTurns?.find(turn => turn.id === id);
  if (legacy) {
    assert.ok(legacy.outcome === "missing" || legacy.revised);
    if (legacy.revised) assert.equal(context.task.description, legacy.description);
    assert.equal(legacy.terminal, true);
    assert.equal(request, undefined);
    if (legacy.mail === "answered") {
      assert.equal(mode, "handoff");
      assert.deepEqual(context.managerReplies.map(reply => reply.text), [legacyManagerAnswer]);
    } else {
      assert.equal(mode, "initial");
      assert.deepEqual(boardTools.toSorted(), ["github_read", "team_inbox"]);
    }
    const threadId = randomUUID();
    const clientId = randomUUID();
    await draftTurn.prepare(threadId, clientId);
    beforeStart(threadId);
    appendFileSync(legacyTrace, JSON.stringify({ id, method: "turn/start", pid: process.pid }) + "\n");
    await draftTurn.accepted(clientId, randomUUID());
    draftTurn.settled();
    return { text: JSON.stringify(mode === "handoff"
      ? { text: readyText, awaitingAnswer: false }
      : { questions: "", awaitingOwnerAnswer: false }) };
  }
  if (defaultRun && ((context.task.title === restartFirstTitle && mode === "initial") ||
      (context.task.title === restartHandoffTitle && mode === "handoff"))) {
    assert.equal(restart, false, "A saved accepted turn must not be started again");
    const threadId = randomUUID();
    const clientId = randomUUID();
    await draftTurn.prepare(threadId, clientId);
    const saved = JSON.parse(readFileSync(join(project, ".tasks", "draft-discussion-inputs", id, "request.json"), "utf8"));
    assert.equal(saved.clientId, clientId);
    assert.equal(saved.prompt, prompt);
    assert.deepEqual(saved.images, images);
    for (const { source, file } of saved.files) {
      const snapshot = join(project, ".tasks", "draft-discussion-inputs", id, file);
      assert.deepEqual(readFileSync(snapshot), readFileSync(source));
    }
    beforeStart(threadId);
    await draftTurn.accepted(clientId, randomUUID());
    if (context.task.title === restartFirstTitle) {
      await askPlanManager(mcp, { to: "manager", kind: "question", text: restartManagerQuestion });
    }
    return new Promise(() => {});
  }
  if (restart && context.task.title === restartFirstTitle && mode === "handoff") {
    assert.deepEqual(context.managerReplies.map(reply => reply.text), [restartManagerAnswer]);
    return { text: JSON.stringify({ text: readyText, awaitingAnswer: false, awaitingOwnerAnswer: false }) };
  }
  if (planOnly) {
    if (context.task.title === interruptedPlan) {
      assert.equal(mode, "handoff");
      assert.deepEqual(context.managerReplies.map(reply => reply.replyTo), [report.interrupted.question]);
      const gate = Promise.withResolvers();
      planGates.set(id, gate);
      await gate.promise;
      return { text: JSON.stringify({ text: readyText, awaitingAnswer: false }) };
    }
    assert.equal(mode, "initial");
    const { task } = context;
    const revised = task.description === planRevisedBrief;
    if (!revised) return { text: JSON.stringify({ questions: "", awaitingOwnerAnswer: false }) };
    const ownerQuestion = task.title === planOwnerTitle;
    const reassessed = task.expertTeam.work.lead === "desktop-qa";
    if (!reassessed) {
      if (!planBaseline) {
        await askPlanManager(mcp, { to: "manager", kind: "question", text: planQuestion, expertPlanQuestion: true });
        if (task.title === planOtherTitle) {
          await askPlanManager(mcp, { to: "manager", kind: "question", text: planOtherQuestion });
        }
      }
      const questions = ownerQuestion ? planOwnerQuestion : planWait;
      return { text: JSON.stringify({ questions, awaitingOwnerAnswer: ownerQuestion, awaitingExpertPlan: true }) };
    }
    if (task.title === planOtherTitle) {
      return { text: JSON.stringify({ questions: planOtherQuestion, awaitingOwnerAnswer: false }) };
    }
    if (task.title === planRaceTitle && task.priority !== "high") {
      const gate = Promise.withResolvers();
      planGates.set(id, gate);
      await gate.promise;
      return { text: JSON.stringify({ questions: "Устаревший вопрос из прежней ревизии", awaitingOwnerAnswer: true }) };
    }
    return { text: JSON.stringify({ questions: "", awaitingOwnerAnswer: false }) };
  }
  if (handoffOnly || dialogueOrder) {
    const finish = Promise.withResolvers();
    const turn = { finish, mode, request, activity: _activity, mcp, context };
    handoffTurns.set(id, turn);
    onControl({ interrupt: async () => finish.resolve({ interrupted: true }) });
    return finish.promise;
  }
  if (approvedDialogue) {
    assert.ok(request === requestArchive || request === archiveAnswer, "Unexpected ready card message");
    const awaitingAnswer = request === requestArchive;
    const text = awaitingAnswer ? archiveQuestion : archiveConfirmed;
    return { text: JSON.stringify({ text, awaitingAnswer, confirmsDraft: false }) };
  }
  const update = approvalOnly && formatChanges.includes(request) ? {
    request, completion: Promise.withResolvers(), returned: Promise.withResolvers(),
    steeringGate: request === formatChanges[0] ? Promise.withResolvers() : undefined,
    steered: [],
    applyBrief: (authorization, description) => action("task_update", { authorization, description }),
  } : undefined;
  const interrupted = Promise.withResolvers();
  onControl({ interrupt: async () => interrupted.resolve({ interrupted: true }),
    steer: async prompt => {
      assert.ok(update, "Unexpected steering request.");
      update.steered.push(JSON.parse(prompt).latestUserMessage.text);
      await update.steeringGate?.promise;
    },
  });
  if (update) {
    formatUpdate = update;
    const text = await update.completion.promise;
    update.returned.resolve();
    return { text: JSON.stringify({ text, awaitingAnswer: false, confirmsDraft: true }) };
  }
  if (context.latestUserMessage?.text === "Fail once" && failMessage) {
    failMessage = false;
    throw Error("Fixture provider unavailable");
  }
  if (context.latestUserMessage?.text === "Fail clarification") {
    throw Error("Fixture clarification unavailable");
  }
  if (context.latestUserMessage?.text === "Wait for stop") {
    stopGate = true;
    return interrupted.promise;
  }
  if (mode === "initial" && context.task.title === "Provider inactive" && failProvider) throw Error("Fixture provider unavailable");
  if (mode === "initial" && heldDrafts.has(context.task.title)) {
    await new Promise(resolve => draftGates.set(id, resolve));
  }
  if (approvalOnly && context.latestUserMessage?.text === initialFormat) {
    await new Promise(resolve => { releaseClarification = resolve; });
  }
  await delay(450);
  if (mode === "initial") {
    let questions = "";
    if (context.task.title === "CLI with attachments") {
      questions = "Which viewport is required?";
    } else if (context.task.title === "Partial answer" && context.task.description !== revisedBrief) {
      questions = "Which format and destination are required?";
    } else if (context.task.title === "Concurrent edits") {
      questions = "Clarify: " + context.task.description;
    } else if (context.task.title === restartHandoffTitle) {
      questions = "Which saved answers should be applied?";
    }
    return { text: JSON.stringify({ questions }) };
  }
  if (context.latestUserMessage.text === "CSV") {
    return { text: JSON.stringify({
      text: "Which destination is required?", awaitingAnswer: true, confirmsDraft: false,
    }) };
  }
  if (request === neutralRequest) {
    if (context.task.title === legacyTitle) {
      await new Promise(resolve => { releaseLegacyNeutral = resolve; });
    }
    return { text: JSON.stringify({ text: neutralReply, awaitingAnswer: false, confirmsDraft: false }) };
  }
  const confirmsDraft = context.task.awaitingAnswer === true;
  const text = confirmsDraft ? readyText : "User answer recorded: " + context.latestUserMessage.text;
  return { text: JSON.stringify({ text, awaitingAnswer: false, confirmsDraft }) };
};

let writer;
let slot;
let legacyManager;
let peer;
let peerExit;
void (async () => {
try {
  if (!restart) {
    mkdirSync(project);
    mkdirSync(manual);
    cli(["init"], { git: false });
    cli(["init"], { git: false, boardType: "manual" }, manual);
    cli(["settings"], { executor: { provider: "codex", model: "gpt-6.1-sol", effort: "medium" }, taskLimits: { executor: 1, reviewer: 1 } });
    writeFileSync(join(project, "AGENTS.md"), "Use the project fixture.");
    if (planOnly && !ownerAnswer) {
      const titles = planPrimaryOnly || planBaseline || planQuestionBaseline
        ? [planTitle] : [planTitle, planOtherTitle, planOwnerTitle, planRaceTitle, planPendingTitle];
      for (const title of titles) {
        const draft = cli(["create"], plannedDraft({ title, execution: settings }));
        confirmFixtureDraft(project, draft.id);
        planDrafts.set(title, draft);
      }
    }
  }
  if (!restart || (recoveryOnly && !legacyPeer)) {
    symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"),
      process.platform === "win32" ? "junction" : "dir");
  }
  if (legacyRestart && !legacyPeer) {
    mkdirSync(project);
    cli(["init"], { git: false });
    cli(["settings"], { executor: { provider: "codex", ...settings } });
    writeFileSync(join(project, "AGENTS.md"), "Use the project fixture.");
    // Keep the manager busy so the unanswered question remains in the inbox.
    // The other mail fixture already contains a linked answer.
    const { registerRuntime } = await import("../src/desktop/board-runtime.ts");
    legacyManager = registerRuntime(project, { kind: "task", task: "manager:fixture" });
    assert.ok(legacyManager);
    report.legacyTurns = [];
    const exported = readFileSync(electron2dFixture, "utf8");
    const { task: { tokenUsage, ...snapshot } } = JSON.parse(exported);
    const seed = cli(["create"], plannedDraft({ title: "Electron2D T-0177 pre-retry export", execution: settings }));
    const restored = { ...seed, ...snapshot, id: seed.id };
    const source = onBoard(locateBoard(project), store => store.save(
      tokenUsage.reports.reduce((card, usage) => recordTokenUsage(card, usage), restored),
    ));
    assert.deepEqual(source.draftDiscussion, snapshot.draftDiscussion);
    assert.equal(Object.hasOwn(source, "discussionThread"), Object.hasOwn(snapshot, "discussionThread"));
    assert.equal(source.discussionThread, snapshot.discussionThread);
    assert.equal(source.draftDiscussion.phase, "failed");
    assert.equal(Object.hasOwn(source.draftDiscussion, "request"), false);
    const captured = legacyDraftTurn(source);
    assert.ok(captured?.terminal, "The captured usage row must identify the terminated first attempt");
    assert.deepEqual(legacyDraftTurn({ ...source, discussionThread: captured.threadId }), captured);
    assert.equal(legacyDraftTurn({ ...source, discussionThread: captured.turnId }), undefined);
    report.legacyTurns.push({
      ...captured, id: source.id, outcome: "missing", owners: messages(source), savedMail: managerMail(source),
      expectedStarts: 1, expectedReplies: 1, expertTeam: source.expertTeam,
      source: "Electron2D T-0177",
    });
    writeFileSync(join(artifacts, "electron2d-t0177-pre-retry.json"), exported);
    onBoard(locateBoard(project), store => {
      for (const [label, outcome, terminal, revised, expectedStarts, expectedReplies, mail] of [
        ["original answer", "completed", true, false, 0, 1],
        ["no terminal proof", "missing", false, true, 0, 0],
        ["provider unavailable", "unavailable", true, false, 0, 0],
        ["obsolete answer", "completed", true, true, 1, 1],
        ["obsolete answer unavailable", "missing", true, true, 1, 1],
        ["already asked", "completed", true, true, 0, 0, "waiting"],
        ["manager answered", "completed", true, true, 1, 1, "answered"],
        ["ambiguous usage", "completed", true, true, 0, 0],
        ["request without turn ID", "unavailable", false, false, 0, 0],
      ]) {
        const input = plannedDraft({ title: "Draft recovery: " + label, execution: settings });
        const card = createTask(store.allocateId(), input);
        planNewTask(store, card, input.expertTeam);
        store.create(card);
        const owner = addChatMessage(store, card, {
          ...settings, text: "The owner answer was saved before the interrupted discussion.",
        });
        const running = record({ ...owner, draftDiscussion: { phase: "running" } }, "draft-discussion-running", "agent");
        const turn = { id: card.id, threadId: randomUUID(), turnId: randomUUID(), label, outcome, terminal,
          expectedStarts, expectedReplies, mail };
        const withoutTurnId = label === "request without turn ID";
        const ambiguous = label === "ambiguous usage";
        let saved;
        if (withoutTurnId) {
          const request = { ...settings, threadId: turn.threadId, clientId: randomUUID(), revision: running.revision };
          saved = store.save(record({ ...running, draftDiscussion: { phase: "recovering", reason: "unconfirmed", request } },
            "draft-discussion-recovering", "agent"));
        } else {
          const usage = {
            ...emptyTokenCounts(), model: settings.model, incomplete: true,
            threadId: turn.threadId, turnId: turn.turnId,
            completedAt: Date.parse(running.updatedAt), dailyTerminal: terminal,
          };
          store.save(recordTokenUsage(running, {
            id: randomUUID(), sequence: 1, role: "discussion",
            records: ambiguous ? [usage, { ...usage, turnId: randomUUID() }] : [usage],
          }));
          const question = mail && sendTeamMessage(store, card.id, card.id, {
            to: "manager", kind: "question", text: "Which format should the draft use?",
          });
          const failed = record({
            ...store.card(card.id),
            draftDiscussion: { phase: "failed", reason: localization.text("draft_discussion.interrupted", {}, "ru") },
          }, "draft-discussion-failed", "agent");
          saved = failed;
          if (revised) {
            const description = "Review the edited brief after the original provider turn ended.";
            const updated = record({ ...failed, description }, "update", "manager");
            const recovering = record({ ...updated, draftDiscussion: { phase: "recovering", reason: "unlinked" } },
              "draft-discussion-recovering", "agent");
            saved = record(recovering, "comment", "agent");
            Object.assign(turn, { revised, description });
          }
          store.save(saved);
          if (mail === "answered") {
            const answer = sendTeamMessage(store, card.id, "manager", {
              to: card.id, replyTo: question.sequence, text: legacyManagerAnswer,
            });
            saved = store.card(card.id);
            assert.equal(saved.draftDiscussion.managerReply, answer.sequence);
          }
        }
        report.legacyTurns.push({ ...turn, ambiguous, withoutTurnId, owners: messages(saved), savedMail: managerMail(saved),
          expertTeam: saved.expertTeam, managerReply: saved.draftDiscussion.managerReply });
      }
    });
    assert.ok(cli(["list", "--compact"]).tasks.some(card => card.id === source.id));
    writeFileSync(evidence, JSON.stringify(report, null, 2));
  }
  if (process.argv.includes("--plan-only") && restart) {
    const { id } = cli(["create"], plannedDraft({ title: interruptedPlan, execution: settings }));
    const command = ["draft-discussion", id];
    const start = () => cli(command, { revision: show(id).revision, phase: "running", checkpoints: true });
    const oldQuestion = cli(["expert-message", id], {
      actor: "agent", to: "manager", kind: "question", text: "Which engine?",
    }).sequence;
    const oldReply = { actor: "manager", to: id, replyTo: oldQuestion, text: "Electron2D." };
    const previous = cli(["expert-message", id], oldReply).sequence;
    const ready = cli(["chat", id], {
      ...settings, actor: "agent", revision: start().revision, draftDiscussion: true,
      text: readyText, awaitingAnswer: false, managerReply: previous,
    });
    assert.equal(ready.draftConfirmed, true);
    const edited = cli(["update", id], {
      revision: ready.revision, description: "Keep Electron2D/C# separate from Rust.",
    });
    assert.equal(edited.draftConfirmed, false);
    cli(["approve", id], { revision: edited.revision }, project, "DRAFT_DISCUSSION_REQUIRED");
    const threadId = randomUUID();
    const clientId = randomUUID();
    const turnId = randomUUID();
    const running = start();
    cli(command, {
      revision: running.revision, request: { ...settings, threadId, clientId },
      snapshot: { prompt: JSON.stringify(edited), files: [], images: [] },
    });
    cli(command, { clientId, turnId });
    const question = cli(["expert-message", id], {
      actor: "agent", to: "manager", kind: "question", text: planQuestion, expertPlanQuestion: true,
    }).sequence;
    assert.equal(cli(["expert-message", id], oldReply).sequence, previous);
    const pending = show(id);
    assert.equal(pending.draftManagerReplyThrough, previous);
    assert.equal(pending.draftDiscussion.managerReply, undefined);
    assert.equal(pending.expertPlanReview.question, question);
    check(id + " r" + pending.revision + " stale #" + previous + " ignored for #" + question);
    const reviewed = cli(["expert-reassess", id], {
      revision: show(id).revision, outcome: "editorial", reason: "Both phases cover this boundary.",
    });
    const answer = reviewed.history.length;
    assert.equal(reviewed.history.at(-1).expertMessage.replyTo, question);
    const duplicate = cli(["expert-message", id], {
      actor: "manager", to: id, replyTo: question, text: "Already reviewed.",
    });
    assert.equal(duplicate.sequence, answer);
    const path = join(scratch, threadId + ".jsonl");
    writeFileSync(path, [
      { type: "session_meta", payload: { id: threadId } },
      { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    ].map(row => JSON.stringify(row)).join("\n"));
    crashedDrafts.set(threadId, { path, turnId });
    report.interrupted = { id, question, answer, revision: reviewed.revision };
    check(id + " ready r" + ready.revision + " -> edit r" + edited.revision + " -> running r" + running.revision +
      " -> question #" + question + " -> reviewed r" + reviewed.revision + " decision #" + answer);
  }
  const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
  const readSource = url => readFileSync(url, "utf8").replaceAll("\r\n", "\n").replaceAll("import.meta.url", JSON.stringify(url.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, url).href));
  const compile = source => require("esbuild").transformSync(source, { loader: "ts", format: "esm" }).code;
  let source = readSource(sourceUrl);
  if (!live) {
    // Keep replyToTask and its writer context in the test. Replace only the provider call.
    const chatUrl = new URL("./codex-chat.ts", sourceUrl);
    const providerCall = "reply(profile, project, prompt, images, runAction, { ...options, worklog, mcp: { config, env } })";
    let chat = readSource(chatUrl);
    assert.equal(chat.split(providerCall).length, 2);
    if (defaultRun || preflightLimit || planOnly) {
      const recoveryCall = "const turn = await withServer(profile, project, async ({ request }) => {";
      assert.equal(chat.split(recoveryCall).length, 2);
      chat = chat.replace(recoveryCall, recoveryCall.replace("withServer", "globalThis.draftFixtureHistory"));
      const legacyCall = "return withServer(profile, project, async ({ request }) => {\n    const find = () => findQueuedTurn";
      assert.equal(chat.split(legacyCall).length, 2);
      chat = chat.replace(legacyCall, legacyCall.replace("withServer", "globalThis.draftFixtureHistory"));
    }
    const chatEntry = join(scratch, legacyPeer ? "peer-codex-chat.mjs" : "codex-chat-under-test.mjs");
    writeFileSync(chatEntry, compile(chat.replace(providerCall,
      "globalThis.draftFixtureReply(profile, project, settings, prompt, images, options.onCommentary, runAction, options.imageDirectory, imageLimit, onTokenUsage, onControl, signal, taskId, options.onActivity, mode, { config, env }, draftTurn, boardTools.map(tool => tool.name), options.beforeStart)")));
    source = source.replace(chatUrl.href, pathToFileURL(chatEntry).href);
  }
  if (handoffOnly || planOnly || defaultRun || preflightLimit || dialogueOrder) {
    // The deterministic provider is independent of the installed Codex account's quota.
    const readLimits = "Promise.all([readCodexProviderLimits(), readKimiProviderLimits()])";
    assert.equal(source.split(readLimits).length, 2);
    source = source.replace(readLimits, "Promise.resolve([])");
  }
  if (defaultRun) {
    if (legacyRestart) {
      globalThis.draftFixtureMayCheck = () => existsSync(legacyGate);
      const checks = "function scheduleDraftDiscussionChecks() {";
      assert.equal(source.split(checks).length, 2);
      source = source.replace(checks, checks + "\n  if (!globalThis.draftFixtureMayCheck()) return;");
    }
    const budgetCheck = "function boardBudgetFailure(project: string, settings?: BoardSettings) {";
    assert.equal(source.split(budgetCheck).length, 2);
    source = source.replace(budgetCheck, budgetCheck + `
      if (globalThis.draftFixtureBudget && project === ${JSON.stringify(project)}) return dailyBudgetFailure();
    `);
    if (closeRecovery || missingHistoryOnly || unloadedOnly) {
      const collectUsage = "async function collectClosingProjectUsage(tabs: ProjectTab[]): Promise<void> {";
      assert.equal(source.split(collectUsage).length, 2);
      source = source.replace(collectUsage, collectUsage + "\n  await globalThis.draftFixtureCloseUsage?.();");
      globalThis.draftFixtureRecoveryClock = () => recoveryClock;
      globalThis.draftFixtureHoldRecovery = () => recoveryClock !== undefined && !recoveryPulse;
      const start = source.indexOf("function scheduleDraftDiscussionChecks() {");
      const end = source.indexOf("\nfunction reserveAgent(", start);
      assert.ok(start >= 0 && end > start);
      const schedule = source.slice(start, end)
        .replace("{", "{\n  if (globalThis.draftFixtureHoldRecovery()) return;")
        .replaceAll("Date.now()", "(globalThis.draftFixtureRecoveryClock() ?? Date.now())");
      source = source.slice(0, start) + schedule + source.slice(end);
    }
    source += `
      globalThis.draftFixtureLimits = ({ quota, budget }) => {
        globalThis.draftFixtureBudget = budget;
        updateQuota(quota ? {} : undefined);
        scheduleAgentWork();
      };
      globalThis.draftFixtureState = project => ({
        quota: Boolean(quotaWait),
        budget: boardBudgetFailure(project),
        checkingDrafts: checkingDraftDiscussions,
        draftCheckTimes: Array.from(subscriptions.get(project)?.draftDiscussionChecks ?? [], ([id, check]) => [id, check.due]),
        drafts: subscriptions.get(project)?.board.tasks.map(card =>
          [card.id, card.draftDiscussion?.phase, card.revision, card.draftDiscussion?.request?.clientId]),
        writers: agentSlots.entries(project).map(entry => [entry.kind, entry.task]),
      });
      globalThis.draftFixtureResetHistory = (project, restart) => {
        const checks = subscriptions.get(project).draftDiscussionChecks;
        if (restart) {
          checks?.clear();
          return;
        }
        for (const check of checks.values()) {
          check.missingHistory = false;
        }
      };
      globalThis.draftFixtureWakeRecovery = project => {
        subscriptions.get(project)?.draftDiscussionChecks?.clear();
        scheduleDraftDiscussionChecks();
        return checkingDraftDiscussions;
      };
      globalThis.draftFixturePulseRecovery = () => {
        scheduleDraftDiscussionChecks();
        return checkingDraftDiscussions;
      };`;
  }
  if (handoffOnly || preflightLimit || dialogueOrder) {
    source += `
      globalThis.handoffApp = {
        quota: updateQuota,
        isIdle: project => !projectOperations.get(project)?.size,
        closeProject: project => confirmProjectClose(undefined, [{ project }]),
      };
    `;
  }
  if (dialogueOrder) {
    const writeReply = 'const result = await callCli<Task>(project, ["chat", id], {\n      ...answer,';
    assert.equal(source.split(writeReply).length, 2);
    globalThis.dialogueWrite = id => dialogueWrite?.id === id ? dialogueWrite : undefined;
    source = source.replace(writeReply, `const gate = globalThis.dialogueWrite(id);
    if (gate) {
      gate.waiting = true;
      await gate.release.promise;
    }
    const result = gate?.failure ? cliFailure("INTERNAL", gate.failure) :
      await callCli<Task>(project, ["chat", id], {
      ...answer,`);
  }
  const entry = join(scratch, legacyPeer ? "peer-main.mjs" : "main-under-test.mjs");
  writeFileSync(entry, compile(source));
  process.on("unhandledRejection", error => { console.error(error); app.exit(1); });
  app.on("web-contents-created", (_event, contents) => {
    contents.setBackgroundThrottling(false);
    contents.on("preload-error", (_event, file, error) => console.error(file, error.message));
    contents.on("console-message", details => {
      if (details.level === "error") console.error(details.message);
    });
  });
  if (handoffOnly) {
    const handle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = (channel, handler) => {
      if (channel !== "board:command") return handle(channel, handler);
      return handle(channel, async (event, command, id, input) => {
        const result = await handler(event, command, id, input);
        const gate = historyGates.get(id);
        if (command === "show" && gate && (gate.sender === undefined || gate.sender === event.sender.id) &&
            result.ok && result.data.revision > gate.revision) {
          if (gate.failure) {
            gate.failures++;
            return { ok: false, error: { code: "BOARD_BUSY", message: gate.failure } };
          }
          gate.waiting = true;
          await gate.release?.promise;
        }
        return result;
      });
    };
  }
  require(entry);
  if (defaultRun && restart) {
    globalThis.draftFixtureLimits({ quota: !closeRecovery && !legacyRestart, budget: closeRecovery });
  }
  await until(() => BrowserWindow.getAllWindows().length > 0, "window");
  const window = BrowserWindow.getAllWindows()[0];
  const assertHidden = candidate => {
    assert.equal(candidate.isVisible(), false, "The test must keep its native Electron window hidden.");
    assert.equal(candidate.isFocused(), false, "The test must not take focus from the desktop.");
  };
  assertHidden(window);
  const viewport = wideViewport ? [1440, 900] : [1280, approvalOnly ? 900 : 800];
  window.setContentSize(...viewport);
  const evaluate = code => window.webContents.executeJavaScript(code);
  await until(() => evaluate("Boolean(window.taskboard && document.querySelector('#app-menu button'))"), "renderer");
  const open = async (path, run = evaluate) => {
    selection = path;
    await run("window.taskboard.menuAction('open-project')");
    await until(() => run(`window.taskboard.bootstrap().then(f => !f.loading && f.board?.project === ${JSON.stringify(path)})`), "open board");
  };
  if (!(await evaluate(`window.taskboard.bootstrap().then(f => !f.loading && f.board?.project === ${JSON.stringify(project)})`))) {
    await open(project);
  }
  if (legacyPeer) {
    // The outer Electron check owns the deadline for both processes.
    const stop = new Promise(resolve => process.stdin.once("end", resolve));
    process.stdin.resume();
    writeFileSync(legacyPeerReady, String(process.pid));
    await until(() => existsSync(legacyGate), "primary process enables the legacy recovery checks");
    globalThis.draftFixtureWakeRecovery(project);
    await stop;
    assert.equal(await evaluate('Boolean(document.querySelector("#sheet[open]"))'), false);
    return;
  }
  const watchCard = id => evaluate(`window.taskboard.bootstrap().then(frame =>
    frame.board?.tasks.find(card => card.id === ${JSON.stringify(id)}))`);
  const capture = async name => {
    assertHidden(window);
    await evaluate("document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))");
    const image = await window.webContents.capturePage(undefined, { stayHidden: true });
    assertHidden(window);
    assert.deepEqual(window.getContentSize(), viewport);
    if (wideViewport || dialogueOrder) {
      assert.deepEqual(image.getSize(), { width: viewport[0], height: viewport[1] });
    }
    writeFileSync(join(artifacts, name), image.toPNG());
  };
  if (missingHistoryOnly || unloadedOnly) {
    globalThis.draftFixtureLimits({ quota: true, budget: false });
    recoveryClock = 100_000;
    const rows = [];
    for (let n = 0; n < 2; n++) {
      const card = cli(["create"], plannedDraft({ title: "Missing provider journal " + n, execution: settings }));
      const run = cli(["draft-discussion", card.id], { revision: card.revision, phase: "running", checkpoints: true });
      const reference = { threadId: randomUUID(), clientId: randomUUID() };
      cli(["draft-discussion", card.id], { revision: run.revision, request: { ...settings, ...reference },
        snapshot: { prompt: "Recover this draft.", files: [], images: [] } });
      cli(["draft-discussion", card.id], { revision: run.revision, phase: "recovering", reason: "unconfirmed" });
      if (unloadedOnly) {
        verifiedEmpty.add(reference.threadId);
      } else {
        missingHistories.set(reference.threadId, reference.threadId);
      }
      rows.push({ id: card.id, ...reference });
    }
    await until(() => {
      const phases = new Map(globalThis.draftFixtureState(project).drafts);
      return rows.every(row => phases.get(row.id) === "recovering");
    }, "saved requests in the scheduler");
    async function pulse(time, count) {
      recoveryClock = time;
      recoveryPulse = true;
      try {
        for (let i = 0; i < count; i++) {
          const active = globalThis.draftFixturePulseRecovery();
          assert.equal(active, i + 1, "at " + time + ": " + JSON.stringify(globalThis.draftFixtureState(project)));
        }
        assert.equal(globalThis.draftFixturePulseRecovery(), count, "admitted checks at " + time);
      } finally {
        recoveryPulse = false;
      }
      if (heldHistory) {
        try {
          await until(() => {
            const state = globalThis.draftFixtureState(project);
            const due = new Map(state.draftCheckTimes);
            return state.checkingDrafts === 1 && due.get(first.id) === Infinity && due.get(second.id) === time + 10_000 &&
              !state.writers.some(([, id]) => id === second.id);
          }, "second draft releases its slot while the first is waiting");
        } finally {
          heldHistory.resolve();
          heldHistory = undefined;
        }
      }
      await until(() => {
        const state = globalThis.draftFixtureState(project);
        return state.checkingDrafts === 0 && !state.writers.some(([, id]) => rows.some(row => row.id === id));
      }, "checks and their writers released");
    }
    const [first, second] = rows;
    if (unloadedOnly) {
      const list = "thread/turns/list";
      const resume = "thread/resume";
      const methods = row => recoveryCalls.filter(call => call.threadId === row.threadId).map(call => call.method);
      const withId = "thread not loaded: " + second.threadId;
      unloadedResponses.set(first.threadId, { message: withId });
      unloadedResponses.set(second.threadId, { message: withId, busy: true });
      await pulse(100_000, 2);
      assert.deepEqual(methods(first), [list]);
      assert.deepEqual(methods(second), [list, resume]);
      for (const row of rows) {
        assert.equal(show(row.id).draftDiscussion.phase, "recovering");
      }
      check("A foreign thread ID and an active writer both prevent requeueing");

      recoveryCalls.length = 0;
      unloadedResponses.set(first.threadId, { message: "thread not loaded" });
      unloadedResponses.set(second.threadId, { message: withId });
      await pulse(110_000, 2);
      for (const row of rows) {
        assert.deepEqual(methods(row), [list, resume, list, list]);
        assert.equal(show(row.id).draftDiscussion.phase, "queued");
      }
      assert.equal(calls.length, 0);
      globalThis.draftFixtureLimits({ quota: false, budget: false });
      await until(() => {
        const drafts = new Map(globalThis.draftFixtureState(project).drafts);
        return rows.every(row => drafts.has(row.id) && !drafts.get(row.id));
      }, "both unloaded discussions completed");
      assert.deepEqual(calls.map(call => call.context.task.id).sort(), rows.map(row => row.id).sort());
      for (const row of rows) {
        assert.equal(messages(show(row.id)).length, 1);
      }
      check("Both unloaded formats require empty history and start once after quota release");
      return;
    }
    // Replay the old fixed cadence by forgetting the previous outcome between checks.
    for (const fixed of [true, false]) {
      recoveryCalls.length = 0;
      const start = fixed ? 10_000 : 100_000;
      for (let elapsed = 0; elapsed <= 65_000; elapsed += 5_000) {
        if (fixed || elapsed === 0) {
          globalThis.draftFixtureResetHistory(project, elapsed === 0);
        }
        if (elapsed === 10_000) {
          await pulse(start + elapsed - 1, 0);
        }
        const due = elapsed % 10_000 === 0 && (fixed || elapsed <= 10_000);
        if (elapsed === 0) {
          heldHistory = { threadId: first.threadId, ...Promise.withResolvers() };
        }
        await pulse(start + elapsed, due ? 2 : 0);
      }
      const attempts = fixed ? 7 : 2;
      for (const row of rows) {
        const methods = recoveryCalls.filter(call => call.threadId === row.threadId).map(call => call.method);
        assert.deepEqual(methods, Array(attempts).fill(["thread/turns/list", "thread/resume"]).flat());
      }
      check((fixed ? "Fixed" : "Adaptive") + " cadence over 65s: " + recoveryCalls.length / 2 + " list/resume pairs");
    }
    for (const { id } of rows) {
      assert.equal(show(id).draftDiscussion?.phase, "recovering");
      assert.equal(calls.some(call => call.context.task.id === id), false);
    }
    await evaluate(`showTask(${JSON.stringify(first.id)})`);
    await until(() => evaluate("Boolean(document.querySelector('.task-chat .chat-status button:disabled'))"),
      "visible recovery without retry for missing history");
    await capture("draft-missing-history.png");
    // A new revision is immediately eligible, and a rejection about another thread keeps ordinary cadence.
    const revised = cli(["update", second.id], { revision: show(second.id).revision, title: "Revised missing journal" });
    missingHistories.set(second.threadId, first.threadId);
    await until(() => globalThis.draftFixtureState(project).drafts.some(([id, , revision]) =>
      id === second.id && revision === revised.revision), "new card revision in the scheduler");
    await pulse(165_000, 1);
    assert.equal(new Map(globalThis.draftFixtureState(project).draftCheckTimes).get(first.id), 170_000);
    await pulse(169_999, 0);
    missingHistories.delete(first.threadId);
    timedRecoveryThreads.add(first.threadId);
    await pulse(170_000, 1);
    assert.deepEqual(timedRecoveryResults, [{ threadId: first.threadId, reason: "TimeoutError" }]);
    timedRecoveryThreads.delete(first.threadId);
    assert.equal(new Map(globalThis.draftFixtureState(project).draftCheckTimes).get(first.id), 180_000);
    await pulse(175_000, 1);
    missingHistories.delete(second.threadId);
    lateAnswers.set(second.threadId, {
      id: randomUUID(),
      status: "inProgress",
      itemsView: "full",
      items: [{ type: "userMessage", clientId: second.clientId }],
    });
    missingHistories.set(first.threadId, first.threadId);
    await pulse(180_000, 1);
    await pulse(185_000, 1);
    await pulse(190_000, 1);
    await pulse(195_000, 1);
    // Replace just the saved request while its previous check is deferred until 250s.
    const saved = show(first.id);
    first.clientId = randomUUID();
    saved.draftDiscussion.request.clientId = first.clientId;
    onBoard(locateBoard(project), store => store.save(saved));
    await until(() => globalThis.draftFixtureState(project).drafts.some(([id, , revision, clientId]) =>
      id === first.id && revision === saved.revision && clientId === first.clientId), "new request at unchanged revision");
    await pulse(196_000, 1);
    assert.equal(new Map(globalThis.draftFixtureState(project).draftCheckTimes).get(first.id), 206_000);
    // A late original answer is saved once, without running the discussion again.
    for (const row of rows) {
      missingHistories.delete(row.threadId);
      lateAnswers.set(row.threadId, { id: randomUUID(), status: "completed", completedAt: Date.now(),
        itemsView: "full", items: [{ type: "userMessage", clientId: row.clientId },
          { type: "agentMessage", phase: "final_answer", text: JSON.stringify({ questions: "", awaitingOwnerAnswer: false }) }] });
    }
    await pulse(206_000, 2);
    await until(() => {
      const phases = new Map(globalThis.draftFixtureState(project).drafts);
      return phases.has(first.id) && !phases.get(first.id) && phases.get(second.id) === "queued";
    }, "current answer applied and revised brief queued after a stale answer");
    await pulse(266_000, 0);
    assert.equal(messages(show(first.id)).length, 1);
    assert.equal(messages(show(second.id)).length, 0);
    assert.equal(calls.length, 0);
    assert.deepEqual(globalThis.draftFixtureState(project).draftCheckTimes, []);
    await evaluate("window.taskboard.menuAction('close-tab')");
    await until(() => !globalThis.draftFixtureState(project).drafts, "board subscription released");
    check("Two missing journals get one quick retry; repeated absence waits a minute, changed inputs and unrelated errors stay responsive, and a late reply is saved once");
    return;
  }
  if (preflightLimit) {
    const { runtimeEntries } = await import("../src/desktop/board-runtime.ts");
    const attachment = join(scratch, "preflight-input.txt");
    writeFileSync(attachment, preflightAttachmentText);
    const createDraft = title => cli(["create"], plannedDraft({
      title, execution: settings, attachmentSources: [{ path: attachment }],
    }));
    const assertReleased = async id => {
      await until(() => !runtimeEntries(project).some(entry => entry.task === id), "draft agent released " + id);
      const files = preflightFiles.get(id);
      assert.ok(files?.length, "Expected a staged attachment for " + id);
      for (const file of files) {
        assert.notEqual(file, attachment);
        assert.equal(existsSync(file), false, "Staged attachment survived release: " + file);
      }
    };
    const card = createDraft("Interrupted before turn/start");
    await until(() => preflightAttempts === 1 && globalThis.handoffApp.isIdle(project), "interrupted preflight released");
    await assertReleased(card.id);
    assert.equal(show(card.id).draftDiscussion?.phase, "queued");
    assert.equal(dispatchedDrafts, 0);
    assert.equal(messages(show(card.id)).length, 0);
    check("Quota interruption before turn/start leaves queued with 0 starts and 0 replies.");
    globalThis.handoffApp.quota(undefined);
    await until(async () => {
      const current = await watchCard(card.id);
      assert.notEqual(current?.draftDiscussion?.phase, "failed", current?.draftDiscussion?.reason);
      return current?.draftConfirmed;
    }, "draft confirmed after quota restored");
    assert.equal(preflightAttempts, 2);
    assert.equal(dispatchedDrafts, 1);
    assert.deepEqual(messages(show(card.id)).map(event => event.actor), ["agent"]);
    await assertReleased(card.id);
    check("After quota returns, the queued draft records 1 start and 1 agent reply.");
    const sent = createDraft("Interrupted after turn/start");
    await until(async () => (await watchCard(sent.id))?.draftDiscussion?.phase === "recovering", "dispatched turn awaits verification");
    const request = show(sent.id).draftDiscussion.request;
    assert.ok(request?.turnId);
    await until(() => recoveryCalls.some(call => call.threadId === request.threadId), "dispatched turn verified");
    assert.equal(dispatchedDrafts, 2);
    assert.equal(show(sent.id).draftDiscussion.phase, "recovering");
    lateAnswers.set(request.threadId, {
      id: request.turnId,
      status: "failed",
      completedAt: Date.now(),
      itemsView: "full",
      items: [{ type: "userMessage", clientId: request.clientId }],
      error: { message: "Fixture confirms a failed turn." },
    });
    globalThis.handoffApp.quota(undefined);
    await until(async () => (await watchCard(sent.id))?.draftDiscussion?.phase === "failed", "confirmed failure permits explicit retry");
    assert.equal(dispatchedDrafts, 2);
    await assertReleased(sent.id);
    check("Quota interruption after turn/start leaves this draft at 1 start after recovery confirms failure.");
    const closing = createDraft("Close before turn/start");
    await until(() => Boolean(preflightClose), "project close during draft preflight");
    const release = await preflightClose;
    try {
      assert.equal(show(closing.id).draftDiscussion?.phase, "queued");
      assert.equal(dispatchedDrafts, 2);
    } finally { release(); }
    await until(async () => (await watchCard(closing.id))?.draftConfirmed, "closed project resumes its prepared draft");
    assert.equal(dispatchedDrafts, 3);
    assert.deepEqual(messages(show(closing.id)).map(event => event.actor), ["agent"]);
    await assertReleased(closing.id);
    await until(() => !readdirSync(staging).some(name => name.startsWith("ai-taskboard-chat-")), "staging cleanup");
    assertHidden(window);
    check("Closing after preparation leaves the draft queued, then it records 1 start and 1 agent reply.");
    check("Agent entries and staged attachments are released after interruption and completion. The window stays hidden.");
    return;
  }
  const display = id => evaluate(`showTask(${JSON.stringify(id)})`);
  const retry = async id => {
    const failed = show(id);
    assert.equal(failed.draftDiscussion?.phase, "failed");
    await until(async () => {
      if (show(id).revision > failed.revision) return true;
      await evaluate("document.querySelector('.task-chat .chat-status button:enabled')?.click()");
      return false;
    }, "visible draft retry " + id);
    return show(id).revision;
  };
  const fetchCard = id => evaluate(`window.taskboard.command("show", ${JSON.stringify(id)})`);
  const waitReply = (id, count = 1) => until(async () => {
    const card = await fetchCard(id);
    return card.ok && messages(card.data).length === count;
  }, "chat reply " + id).catch(async error => {
    if (defaultRun) {
      console.error("Draft state:", (await fetchCard(id)).data?.draftDiscussion, globalThis.draftFixtureState(project));
    }
    throw error;
  });
  const readyAt = (card, revision) => {
    if (!(card?.revision >= revision)) {
      return false;
    }
    assert.notEqual(card.draftDiscussion?.phase, "failed", card.draftDiscussion?.reason);
    return !card.draftDiscussion;
  };
  const waitReady = async (id, count = 1, revision = 0) => {
    await until(async () => readyAt(await watchCard(id), revision), "ready completion " + id).catch(error => {
      if (defaultRun) console.error("Draft state:", show(id).draftDiscussion, globalThis.draftFixtureState(project));
      throw error;
    });
    const card = show(id);
    assert.equal(card.status, "draft");
    assert.equal(card.git, undefined);
    assert.equal(card.awaitingAnswer, false);
    assert.equal(messages(card).length, count);
    const confirmation = messages(card).at(-1);
    assert.equal(confirmation.actor, "agent");
    assert.equal(confirmation.text, readyText);
    assert.ok(Number.isFinite(Date.parse(confirmation.at)));
  };
  const reopen = async id => {
    await evaluate("document.querySelector('#close-sheet').click()");
    await display(id);
  };
  const readyDialogue = async () => {
    await until(() => evaluate(`document.querySelector('.task-dialogue:not([hidden])')?.textContent.includes(${JSON.stringify(readyText)})`),
      "visible readiness");
    assert.equal(await evaluate("document.querySelector('.task-dialogue:not([hidden])')?.querySelectorAll('.chat-entry').length"), 1);
    assert.ok(await evaluate("document.querySelector('.task-dialogue .chat-entry time')?.textContent"));
  };
  if (dialogueOrder) {
    const { verifyDraftDialogueOrder } = await import("./draft-dialogue-order-check.mjs");
    await verifyDraftDialogueOrder({
      artifacts, askManager: askPlanManager, baseline: dialogueBaseline, capture, check, cli, display, evaluate,
      evidence, handoffTurns, messages,
      openWrite: gate => { dialogueWrite = gate; }, project, reopen, report, restart, settings,
      show, staging, until, viewport, window,
    });
    return;
  }
  const questions = card => card.history.flatMap((event, index) =>
    event.messageKind === "question" && event.expertMessage?.to === "manager" ? [index + 1] : []);
  const verifyCrashedDrafts = async () => {
    globalThis.draftFixtureLimits({ quota: false, budget: true });
    const crashTurn = (card, managerReply, { keepInput = true } = {}) => {
      const threadId = randomUUID(), clientId = randomUUID(), turnId = randomUUID();
      const path = join(scratch, threadId + ".jsonl");
      writeFileSync(path, [
        { type: "session_meta", payload: { id: threadId } },
        { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
      ].map(row => JSON.stringify(row)).join("\n"));
      const running = cli(["draft-discussion", card.id], { revision: card.revision, phase: "running", checkpoints: true });
      const source = join(staging, "saved-input.txt");
      writeFileSync(source, "Original snapshot");
      const prompt = JSON.stringify({ task: { id: card.id, status: "draft", title: card.title }, marker: "immutable prompt",
        attachments: [{ name: "saved-input.txt", path: source }] });
      cli(["draft-discussion", card.id], { revision: running.revision, request: { ...settings, threadId, clientId, managerReply },
        snapshot: { prompt, files: [source], images: [] } });
      cli(["draft-discussion", card.id], { clientId, turnId });
      writeFileSync(source, "Changed after dispatch");
      if (!keepInput) {
        assert.equal(show(card.id).draftDiscussion.request.inputSnapshot, true);
        unlinkSync(join(project, ".tasks", "draft-discussion-inputs", card.id, "request.json"));
      }
      crashedDrafts.set(threadId, { path, turnId });
    };
    const replay = cli(["create"], plannedDraft({ title: "Replay after crash", execution: settings }));
    const mail = cli(["create"], plannedDraft({ title: "Mail before crash", execution: settings }));
    const currentBrief = "Current brief for explicit retry";
    const missingInput = cli(["create"], plannedDraft({ title: "Crash without saved request", description: currentBrief,
      execution: settings }));
    const questionToManager = text => cli(["expert-message", mail.id], { actor: "agent", to: "manager", kind: "question", text });
    const answerQuestion = (question, text) => cli(["expert-message", mail.id], { actor: "manager", to: mail.id, replyTo: question.sequence, text });
    crashTurn(replay);
    crashTurn(mail);
    crashTurn(missingInput, undefined, { keepInput: false });
    const firstQuestion = questionToManager("First saved question");
    await until(async () => (await watchCard(replay.id))?.draftDiscussion?.phase === "queued", "confirmed crash queued under budget");
    await until(async () => (await watchCard(mail.id))?.awaitingAnswer === true, "persisted question waits for manager");
    await until(async () => ["failed", "queued"].includes((await watchCard(missingInput.id))?.draftDiscussion?.phase),
      "confirmed crash with no saved request leaves recovery");
    const failure = show(missingInput.id);
    assert.equal(failure.draftDiscussion?.phase, "failed");
    assert.equal(failure.draftDiscussion.reason, "The original draft review request is unavailable.");
    assert.equal(calls.some(call => call.context.task.id === missingInput.id), false);
    await display(missingInput.id);
    await until(() => evaluate("Boolean(document.querySelector('.task-chat .chat-status button:enabled'))"),
      "visible manual retry after losing the original request");
    await capture("draft-crash-without-request.png");
    assert.equal(show(mail.id).draftDiscussion, undefined);
    assert.equal(messages(show(mail.id)).length, 0);
    const firstAnswer = answerQuestion(firstQuestion, "First answer");
    crashTurn(show(mail.id), firstAnswer.sequence);
    const secondQuestion = questionToManager("Second saved question");
    const secondAnswer = answerQuestion(secondQuestion, "Second answer");
    await until(async () => (await fetchCard(mail.id)).data?.draftManagerReplyThrough === firstAnswer.sequence, "crashed handoff consumed once");
    assert.equal(show(mail.id).draftDiscussion.managerReply, secondAnswer.sequence);
    globalThis.draftFixtureLimits({ quota: false, budget: false });
    await waitReady(replay.id);
    await waitReady(mail.id);
    assert.equal(show(mail.id).draftManagerReplyThrough, secondAnswer.sequence);
    assert.deepEqual(calls.filter(call => call.context.task.id === mail.id).map(call => call.mode), ["handoff"]);
    assert.equal(calls.filter(call => call.context.task.id === replay.id).length, 1);
    assert.deepEqual(questions(show(mail.id)), [firstQuestion.sequence, secondQuestion.sequence]);
    assert.equal(existsSync(join(project, ".tasks", "draft-discussion-inputs", replay.id)), false);
    await display(missingInput.id);
    const retryRevision = await retry(missingInput.id);
    await waitReady(missingInput.id, 1, retryRevision);
    assert.deepEqual(calls.filter(call => call.context.task.id === missingInput.id)
      .map(call => call.context.task.description), [currentBrief]);
    await until(() => {
      const state = globalThis.draftFixtureState(project);
      return state.checkingDrafts === 0 &&
        !state.writers.some(([, id]) => [replay.id, mail.id, missingInput.id].includes(id));
    }, "crash recovery releases the draft writers");
    check("A confirmed crash without the saved request fails with a reason and retries the current brief only on demand");
    check("An exact crash replays its saved prompt and attachment once; two interrupted questions preserve the unanswered and answered handoffs");
  };
  const prepareRestart = async runtimeEntries => {
    const result = await evaluate(`window.taskboard.command("create", undefined, ${JSON.stringify(
      plannedDraft({ title: restartHandoffTitle, execution: settings }),
    )})`);
    assert.equal(result.ok, true, JSON.stringify(result));
    const handoff = result.data;
    await until(async () => {
      const card = await watchCard(handoff.id);
      return card && !card.draftDiscussion && card.awaitingAnswer === true;
    }, "initial handoff question saved");
    assert.equal(messages(show(handoff.id)).length, 1);
    await until(() => !runtimeEntries(project).some(entry => entry.task === handoff.id), "initial handoff card writer released");
    cli(["chat", handoff.id], { ...settings, text: "Use the saved owner answer." });
    const question = cli(["expert-message", handoff.id], {
      actor: "agent", to: "manager", kind: "question", text: "Which answer should be used?",
    });
    cli(["expert-message", handoff.id], { actor: "manager", to: handoff.id, replyTo: question.sequence, text: "Use the owner answer." });
    const firstInput = join(staging, "input-for-first-review.txt");
    writeFileSync(firstInput, "Attachment read during the first review.");
    const first = cli(["create"], plannedDraft({
      title: restartFirstTitle, execution: settings, attachmentSources: [{ path: firstInput }],
    }));
    const waitForAcceptance = id => until(async () => (await fetchCard(id)).data?.draftDiscussion?.request?.turnId,
      "provider accepted " + id);
    await waitForAcceptance(handoff.id);
    await waitForAcceptance(first.id);
    await until(() => show(first.id).history.some(event =>
      event.messageKind === "question" && event.expertMessage?.to === "manager" && event.text === restartManagerQuestion),
    "provider saved the first discussion's question before shutdown");
    report.requests = {};
    report.expertTeams = {};
    for (const id of [first.id, handoff.id]) {
      const saved = show(id);
      assert.equal(saved.draftDiscussion.phase, "running");
      assert.equal(saved.draftDiscussion.request.revision, saved.revision);
      report.requests[id] = saved.draftDiscussion.request;
      report.expertTeams[id] = saved.expertTeam;
    }
    const runtimeUrl = new URL("../src/desktop/board-runtime.ts", import.meta.url).href;
    const competingWriter = execFileSync(process.env.TASKBOARD_CHECK_NODE, [
      "--input-type=module", "-e", `import { registerRuntime } from ${JSON.stringify(runtimeUrl)};
        const release = registerRuntime(${JSON.stringify(project)}, { kind: "task", task: ${JSON.stringify(first.id)} },
          entries => !entries.some(entry => entry.kind !== "queue" && entry.task === ${JSON.stringify(first.id)}));
        if (release) release();
        console.log(Boolean(release));`,
    ], { encoding: "utf8", windowsHide: true }).trim();
    assert.equal(competingWriter, "false");
    check("A second OS process cannot acquire the active draft writer");
    report.first = first.id;
    report.handoff = handoff.id;
    report.handoffMessages = messages(show(handoff.id));
    const next = cli(["create"], plannedDraft({ title: "Next draft after restart", execution: settings }));
    assert.equal(show(next.id).draftDiscussion.phase, "queued");
    report.next = next.id;
    const interrupted = cli(["create"], plannedDraft({ title: "Interrupted older draft", execution: settings }));
    cli(["draft-discussion", interrupted.id], { revision: interrupted.revision, phase: "running" });
    assert.equal(messages(show(interrupted.id)).length, 0);
    report.interrupted = interrupted.id;
    const legacy = cli(["create"], plannedDraft({ title: "Older draft with interrupted failure", execution: settings }));
    const legacyRunning = cli(["draft-discussion", legacy.id], { revision: legacy.revision, phase: "running" });
    cli(["draft-discussion", legacy.id], {
      revision: legacyRunning.revision, phase: "failed", reason: localization.text("draft_discussion.interrupted", {}, "ru"),
    });
    report.legacyFailed = legacy.id;
    const notStarted = cli(["create"], plannedDraft({ title: "Checkpoint before dispatch", execution: settings }));
    const started = cli(["draft-discussion", notStarted.id], { revision: notStarted.revision, phase: "running", checkpoints: true });
    const source = join(staging, "original-request.txt");
    const bytes = "Original input before dispatch";
    writeFileSync(source, bytes);
    const prompt = JSON.stringify({ task: { description: notStarted.description }, attachments: [{ path: source }] });
    const clientId = randomUUID();
    const request = { ...settings, clientId, threadId: randomUUID() };
    cli(["draft-discussion", notStarted.id], {
      revision: started.revision, request, snapshot: { prompt, files: [], images: [source] },
    }, project, "INVALID_INPUT");
    assert.equal(show(notStarted.id).draftDiscussion.request, undefined);
    cli(["draft-discussion", notStarted.id], {
      revision: started.revision, request,
      snapshot: { prompt, files: [source], images: [] },
    });
    const immutable = join(project, ".tasks", "draft-discussion-inputs", notStarted.id);
    report.unsentInput = {
      manifest: readFileSync(join(immutable, "request.json"), "utf8"),
      bytes,
      clientId,
      prompt,
    };
    writeFileSync(source, "Replaced before restart");
    report.notStarted = notStarted.id;
  };
  if (planOnly) {
    const { registerRuntime, runtimeEntries } = await import("../src/desktop/board-runtime.ts");
    const approvedLabel = localization.text("ui.approve_535c27a7", {}, "ru");
    const approvalButton = `[...document.querySelectorAll('#sheet[open] button')]
      .find(button => button.textContent.trim() === ${JSON.stringify(approvedLabel)} &&
        !button.disabled && button.checkVisibility())`;
    const available = (run = evaluate) => run(`Boolean(${approvalButton})`);
    const waitingForManager = (run = evaluate) => {
      const label = localization.text("task_question.approval_waiting_for_manager", {}, "ru");
      return run(`document.querySelector('#sheet[open]')?.innerText.includes(${JSON.stringify(label)})`);
    };
    const visibleReply = (text, run = evaluate) => run(`[...document.querySelectorAll('#sheet[open] .chat-entry')]
      .some(entry => entry.checkVisibility() && entry.textContent.includes(${JSON.stringify(text)}))`);
    const attempts = id => calls.filter(call => call.context.task.id === id);
    const audience = id => cli(["show", id, "--compact"]).questionAudience;
    const waitPlanReply = (id, previousRevision) => until(async () => {
      const card = await evaluate(`window.taskboard.bootstrap().then(frame =>
        frame.board?.tasks.find(task => task.id === ${JSON.stringify(id)}))`);
      assert.notEqual(card?.draftDiscussion?.phase, "failed", card?.draftDiscussion?.reason);
      return card?.revision > previousRevision && !card.draftDiscussion;
    }, "saved draft reply " + id);
    const questionSequence = (card, text) => {
      const index = card.history.findLastIndex(event =>
        event.messageKind === "question" && event.expertMessage?.to === "manager" && event.text === text);
      assert.notEqual(index, -1);
      return index + 1;
    };
    const managerAnswers = card => card.history.filter(event =>
      event.messageKind === "decision" && event.expertMessage?.from === "manager" && event.expertMessage.to === card.id);
    const awaiting = async title => {
      const draft = planDrafts.get(title);
      assert.ok(draft);
      console.log("Проверяется " + draft.id + " · " + title);
      const revised = cli(["update", draft.id], { revision: draft.revision, description: planRevisedBrief });
      await waitPlanReply(draft.id, revised.revision);
      const waiting = show(draft.id);
      assert.equal(messages(waiting).length, 1);
      assert.equal(waiting.awaitingAnswer, true);
      assert.equal(waiting.awaitingOwnerAnswer, title === planOwnerTitle);
      assert.equal(waiting.draftDiscussion, undefined);
      assert.equal(messages(waiting).at(-1).text, title === planOwnerTitle ? planOwnerQuestion : planWait);
      if (!planBaseline) assert.equal(waiting.expertPlanReview.awaitingDraftDiscussion, true);
      if (!planBaseline && !planQuestionBaseline) {
        assert.equal(waiting.expertPlanReview.question, questionSequence(waiting, planQuestion));
      }
      return waiting;
    };
    const reassess = (task, revision = task.revision, error) => {
      const phase = { lead: "desktop-qa", reason: "Проверить работу с итоговым отчётом.", skills: [], stages: [] };
      return cli(["expert-reassess", task.id], {
        revision, outcome: "reviewed", reason: "Новая постановка проверена для обеих фаз.",
        work: phase, review: phase,
      }, project, error);
    };
    const confirm = async (id, revision, count) => {
      await waitPlanReply(id, revision);
      await until(() => !runtimeEntries(project).some(entry => entry.task === id), "release draft writer " + id);
      const current = show(id);
      assert.equal(current.status, "draft");
      assert.equal(current.awaitingAnswer, false);
      assert.equal(messages(current).length, 2);
      assert.equal(messages(current).at(-1).text, readyText);
      assert.equal(attempts(id).length, count);
      assert.equal(attempts(id).at(-1).context.task.expertTeam.work.lead, "desktop-qa");
      assert.equal(attempts(id).at(-1).context.task.expertTeam.review.lead, "desktop-qa");
      return current;
    };
    if (ownerAnswer) {
      const { saveManagerHistory, readDialogueReference } = await import("../src/desktop/manager-history.ts");
      const needsAnswer = () => evaluate("document.body.innerText.includes('Нужен ответ')");
      if (!restart) {
        const draft = cli(["create"], plannedDraft({
          title: "Согласовать оснащение для прыжкового модуля",
          description: "Уточнить работу четырёх функций оснащения при смене двигателя.",
          criteria: ["В описании указано, какие функции сохраняются."],
          execution: settings,
        }));
        const { id } = draft;
        await waitPlanReply(id, draft.revision);
        const waiting = show(id);
        assert.equal(waiting.awaitingOwnerAnswer, true);
        assert.equal(waiting.awaitingAnswer, true);
        assert.equal(waiting.draftConfirmed, false);
        await until(needsAnswer, "owner badge");
        await capture("draft-owner-wait.png");
        await display(id);
        await until(() => visibleReply(ownerPrompt), "owner question");
        assert.equal(await available(), false);
        const quotes = [{ source: ownerPrompt, comment: decision }];
        const text = await evaluate(`quoteMessage(${JSON.stringify(id)}, ${JSON.stringify(quotes)})`);
        const clientId = randomUUID();
        saveManagerHistory(project, Date.now(), randomUUID(), {
          lane: "chat",
          message: { clientId, text, at: new Date().toISOString(), files: [] },
          items: [],
        });
        assert.ok(readDialogueReference(project).messages.some(message =>
          message.author === "user" && message.id === clientId && message.text === text));
        const updated = cli(["update", id], {
          actor: "manager",
          revision: waiting.revision,
          description: waiting.description + "\n" + decision,
          note: decision,
        });
        if (updated.expertPlanReview) {
          reassess(updated);
        }
        await waitPlanReply(id, updated.revision);
        const ready = show(id);
        assert.equal(ready.draftConfirmed, true);
        const question = waiting.history.length;
        const update = updated.history.length;
        const link = { question, messageId: clientId, update, revision: ready.revision - 1 };
        assert.deepEqual(ready.history.at(-1).draftOwnerAnswers, [link]);
        console.log(id, waiting.revision, updated.revision, ready.revision, ready.history.length, link);
        await until(available, "approval after review");
        await reopen(id);
        await until(available, "approval after reopening");
        report.id = id;
        report.revision = ready.revision;
        writeFileSync(evidence, JSON.stringify(report));
      } else {
        await display(report.id);
        await until(available, "approval after restart");
        await capture("draft-approval-available.png");
      }
      const current = show(report.id);
      assert.equal(current.status, "draft");
      assert.equal(current.revision, report.revision);
      assert.equal(current.draftConfirmed, true);
      assert.equal(current.awaitingOwnerAnswer, false);
      assert.equal(current.awaitingAnswer, false);
      assert.equal(await needsAnswer(), false);
      if (restart) {
        await evaluate(approvalButton + ".click()");
        await until(async () => (await watchCard(report.id))?.status === "ready", "manual approval");
      }
      check(restart ? "Manual approval after restart" : "Owner decision and reopening");
      return;
    }
    const testedPaths = [
      "src/cli/archive.ts", "src/cli/expert-team.ts", "src/cli/main.ts", "src/cli/model.ts", "src/cli/task-messages.ts",
      "src/desktop/main.ts", "src/desktop/chat-actions.ts", "src/desktop/codex-chat.ts", "src/desktop/renderer.js",
      "src/desktop/expert-tools.ts",
      "scripts/check-draft-discussion.mjs", "scripts/electron-check.mjs", "tests/fixtures/planned-draft.ts",
    ];
    const testedSources = () => [
      "Git HEAD: " + execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", windowsHide: true,
      }).trim(),
      "SHA-256 исходников рабочего дерева (UTF-8, CRLF приведены к LF):",
      ...testedPaths.map(path => {
        const source = readFileSync(new URL("../" + path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
        return createHash("sha256").update(source).digest("hex") + "  " + path;
      }),
    ];
    const baselinePath = join(artifacts, "plan-baseline.txt");
    const questionBaselinePath = join(artifacts, "plan-question-baseline.txt");
    const environment = [
      `ОС: ${process.platform}; Electron: ${process.versions.electron}; Chromium: ${process.versions.chrome}; область содержимого: ${viewport.join("×")}.`,
      "Настоящие Electron, рендерер, MCP и CLI. Ответы и лимиты внешнего провайдера заменены фикстурой.",
      "Окна стенда скрыты и не получают фокус рабочего сеанса.",
    ];
    const writePlanReport = () => {
      writeFileSync(join(artifacts, "plan-resumption-check.txt"), [
        "Пересмотр экспертного плана и подтверждение черновика",
        "Команда: node scripts/check-draft-discussion.mjs --plan-only" +
          (planPrimaryOnly ? " --plan-primary-only" : "") + " --artifacts .tasks/qa/T-0641",
        ...environment, ...testedSources(),
        ...report.checks.map(line => "PASS " + line),
        "Снимок plan-resumption-ready.png сделан в первом окне до закрытия карточки.",
        "Linux и macOS не запускались. Упаковка приложения в этом сценарии не менялась.",
        ...[baselinePath, questionBaselinePath].filter(existsSync)
          .flatMap(path => ["", readFileSync(path, "utf8").trimEnd()]),
        "",
      ].join("\n"));
    };
    if (restart) {
      const { id, answer, revision: reviewedAt } = report.interrupted;
      await until(() => planGates.has(id), "resume after plan decision");
      await display(id);
      await until(() => visibleReply(readyText), "historical readiness");
      assert.equal(await available(), false);
      await until(waitingForManager, "current wait beside historical readiness");
      await capture("plan-recovery-wait.png");
      planGates.get(id).resolve();
      await waitPlanReply(id, 0);
      const recovered = show(id);
      assert.equal(recovered.draftManagerReplyThrough, answer);
      assert.equal(recovered.draftConfirmed, true);
      assert.equal(messages(recovered).length, 2);
      await until(available, "approval after interrupted review");
      const transitions = recovered.history.slice(answer).map(event => event.action);
      assert.deepEqual(transitions, [
        "draft-discussion-recovering", "draft-discussion-queued", "draft-discussion-running", "chat",
      ]);
      assert.equal(recovered.revision, reviewedAt + transitions.length);
      check(id + " " + transitions.map((action, index) => action + " r" + (reviewedAt + index + 1)).join(" -> ") +
        " consumed #" + answer + " once, approval available");
      await capture("plan-recovery-ready.png");
      const { id: pending, revision } = report.planPending;
      await confirm(pending, revision, 1);
      assert.deepEqual(messages(show(report.planConfirmed)), report.planConfirmedMessages);
      assert.equal(attempts(report.planConfirmed).length, 0);
      assert.equal(show(report.planOwner).awaitingOwnerAnswer, true);
      assert.equal(attempts(report.planOwner).length, 0);
      await display(pending);
      await until(available, "approval after starting queued review on restart");
      assert.equal(await visibleReply(readyText), true);
      check("После перезапуска сохранённая очередь дала один разбор. Подтверждённый черновик и открытый вопрос сохранились без новых ходов.");
      await evaluate(`(${approvalButton}).click()`);
      await until(() => show(pending).status === "ready", "separate approval action");
      check("Нажатие кнопки после подтверждения перевело ту же карточку в «Готово к запуску».");
      assert.equal(attempts(id).length, 1);
      writePlanReport();
      return;
    }
    const waiting = await awaiting(planTitle);
    await display(waiting.id);
    await until(waitingForManager, "visible waiting for plan");
    assert.equal(await available(), false);
    cli(["approve", waiting.id], { revision: waiting.revision }, project, "TASK_AWAITING_ANSWER");
    if (planBaseline) {
      const saved = reassess(waiting);
      assert.equal(saved.expertPlanReview, undefined);
      assert.equal(saved.awaitingAnswer, true);
      assert.equal(saved.draftDiscussion, undefined);
      await delay(2000);
      assert.equal(attempts(waiting.id).length, 1);
      assert.equal(await available(), false);
      cli(["approve", waiting.id], { revision: saved.revision }, project, "TASK_AWAITING_ANSWER");
      check("На базовой версии обе фазы сохранены. За 2 секунды не начался новый ход, разбор отсутствует, утверждение отклонено с TASK_AWAITING_ANSWER.");
      writeFileSync(baselinePath, [
        "Воспроизведение на базовой версии",
        "Команда: node scripts/check-draft-discussion.mjs --plan-only --expect-plan-gap --artifacts <каталог с отчётом>",
        ...environment, ...testedSources(), ...report.checks.map(line => "PASS " + line), "",
      ].join("\n"));
      return;
    }
    assert.equal(audience(waiting.id), "manager");
    const planSequence = questionSequence(waiting, planQuestion);
    if (planQuestionBaseline) {
      const saved = reassess(waiting);
      assert.equal(saved.expertPlanReview, undefined);
      assert.equal(saved.draftDiscussion?.phase, "queued");
      const current = await confirm(waiting.id, saved.revision, 2);
      assert.equal(audience(waiting.id), "manager");
      assert.equal(managerAnswers(current).length, 0);
      await until(() => visibleReply(readyText), "ready text on the earlier submission");
      assert.equal(await available(), false);
      cli(["approve", waiting.id], { revision: current.revision }, project, "TASK_AWAITING_ANSWER");
      check("В предыдущей сдаче связанный team_message остался открытым после одного повторного разбора. CLI вернул TASK_AWAITING_ANSWER, кнопка не появилась.");
      writeFileSync(questionBaselinePath, [
        "Воспроизведение замечания ревью на предыдущей сдаче",
        "Команда: node scripts/check-draft-discussion.mjs --plan-only --expect-plan-question-gap --artifacts <каталог с отчётом>",
        ...environment, ...testedSources(), ...report.checks.map(line => "PASS " + line), "",
      ].join("\n"));
      return;
    }
    await evaluate("window.taskboard.menuAction('new-window')");
    const second = BrowserWindow.getAllWindows().find(candidate => candidate !== window);
    assert.ok(second);
    assertHidden(second);
    const other = code => second.webContents.executeJavaScript(code);
    await until(() => other("Boolean(window.taskboard && typeof showTask === 'function')"), "second renderer");
    await open(project, other);
    await other(`showTask(${JSON.stringify(waiting.id)})`);
    await until(() => waitingForManager(other), "plan wait in both windows");
    assert.equal(await available(other), false);

    const saved = reassess(waiting);
    assert.equal(saved.expertPlanReview, undefined);
    assert.equal(saved.draftDiscussion?.phase, "queued");
    assert.deepEqual(managerAnswers(saved).map(event => event.expertMessage.replyTo), [planSequence]);
    reassess(waiting, waiting.revision, "REVISION_CONFLICT");
    const confirmed = await confirm(waiting.id, saved.revision, 2);
    check(waiting.id + " completed r" + waiting.revision + " reviewed r" + saved.revision +
      " confirmed r" + confirmed.revision);
    reassess(waiting, confirmed.revision, "INVALID_TRANSITION");
    assert.equal(audience(waiting.id), undefined);
    for (const run of [evaluate, other]) {
      await until(async () => await available(run) && await visibleReply(readyText, run), "confirmed draft in both windows");
    }
    assertHidden(second);
    assert.equal(show(waiting.id).status, "draft");
    await capture("plan-resumption-ready.png");
    check("Сохранение обеих фаз закрыло связанный team_message без отдельного ответа менеджера. Повторные запросы дали один актуальный ход. В обоих окнах видны итог и кнопка утверждения.");
    if (planPrimaryOnly) {
      await evaluate(`(${approvalButton}).click()`);
      await until(() => evaluate(`window.taskboard.bootstrap().then(frame =>
        frame.board?.tasks.some(task => task.id === ${JSON.stringify(waiting.id)} && task.status === "ready"))`),
      "separate manual approval action");
      assert.equal(show(waiting.id).status, "ready");
      check("Нажатие кнопки после подтверждения перевело ту же карточку в «Готово к запуску».");
      writePlanReport();
      return;
    }

    const separate = await awaiting(planOtherTitle);
    const separateSequence = questionSequence(separate, planOtherQuestion);
    const savedSeparate = reassess(separate);
    assert.deepEqual(managerAnswers(savedSeparate).map(event => event.expertMessage.replyTo),
      [questionSequence(separate, planQuestion)]);
    assert.ok(!managerAnswers(savedSeparate).some(event => event.expertMessage.replyTo === separateSequence));
    await waitPlanReply(separate.id, savedSeparate.revision);
    const waitingSeparate = show(separate.id);
    assert.equal(messages(waitingSeparate).length, 2);
    assert.equal(attempts(separate.id).length, 2);
    assert.equal(audience(separate.id), "manager");
    check(separate.id + " r" + waitingSeparate.revision + " open #" + separateSequence +
      " after decision for #" + questionSequence(separate, planQuestion));
    assert.equal(waitingSeparate.awaitingAnswer, true);
    cli(["approve", separate.id], { revision: waitingSeparate.revision }, project, "TASK_AWAITING_ANSWER");
    await display(separate.id);
    await until(waitingForManager, "separate manager question still blocks approval");
    assert.equal(await available(), false);
    check("Второй вопрос менеджеру остался открытым после сохранения плана и повторного разбора, поэтому утверждение блокируется.");

    const owner = await awaiting(planOwnerTitle);
    await display(owner.id);
    await until(() => visibleReply(planOwnerQuestion), "visible owner question");
    reassess(owner);
    const ownerAfter = show(owner.id);
    assert.equal(ownerAfter.awaitingOwnerAnswer, true);
    check(owner.id + " r" + owner.revision + " -> r" + ownerAfter.revision + " awaitingOwnerAnswer=true");
    assert.equal(ownerAfter.awaitingAnswer, true);
    assert.equal(ownerAfter.draftDiscussion, undefined);
    cli(["approve", owner.id], { revision: ownerAfter.revision }, project, "TASK_AWAITING_ANSWER");
    assert.equal(await available(), false);
    assert.ok(await visibleReply(planOwnerQuestion));
    check("Сохранение плана оставило вопрос владельцу в диалоге и не разблокировало утверждение.");

    const race = await awaiting(planRaceTitle);
    await display(race.id);
    reassess(race);
    await until(() => planGates.has(race.id), "hold the agent answer for the prior revision");
    const running = show(race.id);
    assert.equal(running.draftDiscussion?.phase, "running");
    cli(["approve", race.id], { revision: running.revision }, project, "TASK_AWAITING_ANSWER");
    const changed = cli(["update", race.id], { revision: running.revision, priority: "high" });
    cli(["approve", race.id], { revision: changed.revision }, project, "TASK_AWAITING_ANSWER");
    await evaluate("document.querySelector('#close-sheet').click()");
    planGates.get(race.id).resolve();
    const latest = await confirm(race.id, changed.revision, 3);
    check(race.id + " edit r" + changed.revision + " -> confirmed r" + latest.revision);
    assert.equal(planGates.size, 1);
    assert.equal(attempts(race.id).at(-1).context.task.priority, "high");
    second.destroy();
    await until(() => second.isDestroyed() && BrowserWindow.getAllWindows().length === 1, "second window releases");
    check("Параллельная правка и закрытие карточки отбросили ответ прежней ревизии. Сохранилось одно актуальное подтверждение.");

    const pending = await awaiting(planPendingTitle);
    writer = registerRuntime(project, { kind: "task", task: pending.id });
    assert.ok(writer);
    const queued = reassess(pending);
    assert.equal(queued.draftDiscussion?.phase, "queued");
    assert.equal(show(pending.id).draftDiscussion?.phase, "queued");
    assert.equal(attempts(owner.id).length, 1);
    assert.equal(attempts(pending.id).length, 1);
    await until(() => !readdirSync(staging).some(name => name.startsWith("ai-taskboard-chat-")), "staging cleanup");
    report.planPending = { id: pending.id, revision: queued.revision };
    report.planConfirmed = waiting.id;
    report.planConfirmedMessages = messages(show(waiting.id));
    report.planOwner = owner.id;
    writeFileSync(evidence, JSON.stringify(report));
    return;
  }
  if (handoffOnly) {
    const { runtimeEntries } = await import("../src/desktop/board-runtime.ts");
    const create = title => cli(["create"], plannedDraft({ title, execution: settings }));
    const active = () => evaluate("document.querySelector('.chat-turn:not([hidden])')?.textContent ?? ''");
    const thinking = () => evaluate("Boolean(document.querySelector('.chat-turn:not([hidden]) .chat-thinking'))");
    const count = text => evaluate(`[...document.querySelectorAll('.task-dialogue .chat-entry[data-actor="agent"]')]
      .filter(row => row.textContent.includes(${JSON.stringify(text)})).length`);
    const released = id => until(async () => !runtimeEntries(project).some(entry => entry.task === id) &&
      await evaluate(`window.taskboard.bootstrap().then(f => !f.replyingTasks?.includes(${JSON.stringify(id)}) &&
        !Object.hasOwn(f.discussionActivity ?? {}, ${JSON.stringify(id)}))`), "discussion released " + id);
    const waitTurn = async id => {
      await until(() => handoffTurns.has(id), "provider started " + id);
      const turn = handoffTurns.get(id);
      handoffTurns.delete(id);
      return turn;
    };
    const send = text => evaluate(`(() => {
      const input = document.querySelector("#task-chat-input");
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event("input"));
      input.form.requestSubmit();
    })()`);
    const withDelayedHistory = async (id, complete, duringDelay) => {
      const gate = { revision: show(id).revision, release: Promise.withResolvers() };
      historyGates.set(id, gate);
      try {
        complete();
        await until(() => gate.waiting, "saved history pending");
        await released(id);
        await duringDelay();
      } finally {
        gate.release.resolve();
        historyGates.delete(id);
      }
    };
    const answer = async (id, turn, text, visible) => {
      const response = turn.mode === "initial" ? { questions: text }
        : { text, awaitingAnswer: true, confirmsDraft: false };
      await withDelayedHistory(id, () => turn.finish.resolve({ text: JSON.stringify(response) }), async () => {
        assert.equal(await count(text), 0, "saved reply not delivered yet");
        const states = [];
        for (let sample = 0; sample < 8; sample++) {
          states.push(await visible());
          await delay(40);
        }
        assert.deepEqual(states, Array(8).fill(!handoffBaseline), "active turn during the saved history delay");
        check(`Active turn ${handoffBaseline ? "missing" : "visible"} in all eight observations: ${text}`);
      });
      await until(async () => await count(text) === 1 && !(await active()), "exactly one saved reply");
      assert.equal(await evaluate("document.querySelector('.task-chat')?.discussionHandoff"), undefined);
      await reopen(id);
      assert.equal(await count(text), 1);
      assert.equal(await active(), "");
    };

    const draft = create("Подготовить еженедельную выгрузку");
    const initial = await waitTurn(draft.id);
    assert.equal(initial.mode, "initial");
    await display(draft.id);
    await until(thinking, "initial thinking");
    await capture("task-chat-thinking.png");
    await answer(draft.id, initial, "В каком формате нужна выгрузка?", thinking);
    await capture("task-chat-answer.png");

    await send("Уточните, как хранить файлы");
    const ordinary = await waitTurn(draft.id);
    await until(thinking, "ordinary thinking before visible activity");
    ordinary.activity([{
      id: "export-check", type: "command", status: "completed", title: "Check export folder",
      text: "fixture output", at: new Date().toISOString(),
    }]);
    await until(async () => Boolean(await active()) && !(await thinking()), "visible activity");
    const visibleAction = await active();
    await answer(draft.id, ordinary, "Как назвать папку для выгрузки?", async () => await active() === visibleAction);

    await send("Проверить ошибку");
    const failing = await waitTurn(draft.id);
    await until(thinking, "error turn thinking");
    failing.finish.reject(new Error("Fixture discussion failed"));
    await until(() => evaluate(`document.querySelector('.chat-status:not([hidden])')?.textContent === "Fixture discussion failed"`),
      "ordinary error shown");
    await released(draft.id);
    assert.equal(await active(), "");

    const other = create("Соседняя карточка");
    const otherInitial = await waitTurn(other.id);
    otherInitial.finish.resolve({ text: JSON.stringify({ questions: "Какой нужен отчёт?" }) });
    await released(other.id);
    await display(draft.id);
    await send("Проверить остановку");
    await waitTurn(draft.id);
    await until(thinking, "stopped turn thinking");
    await display(other.id);
    assert.equal(await active(), "");
    await display(draft.id);
    await until(thinking, "running turn restored after switching");
    const stopButton = '.task-chat .chat-send[data-action="stop"]:enabled';
    await until(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(stopButton)}))`), "stop button enabled");
    await evaluate(`document.querySelector(${JSON.stringify(stopButton)}).click()`);
    await released(draft.id);
    await until(() => evaluate("Boolean(document.querySelector('.chat-retry-reply:not([hidden]):enabled'))"),
      "interrupted reply can be retried");
    assert.equal(await active(), "");
    assert.equal(messages(show(draft.id)).at(-1).actor, "user");
    check("Error and stop remove live activity and expose the standard error and retry; switching cards isolates activity");

    const failedDraft = create("Проверить сбой автоматического разбора");
    const failedInitial = await waitTurn(failedDraft.id);
    await display(failedDraft.id);
    await until(thinking, "draft thinking before provider error");
    const reason = "Fixture draft discussion failed";
    await withDelayedHistory(failedDraft.id, () => failedInitial.finish.reject(new Error(reason)), async () => {
      assert.equal(show(failedDraft.id).draftDiscussion?.phase, "failed");
      assert.equal(await thinking(), !handoffBaseline, "draft indicator while saved failure is held");
    });
    await until(() => evaluate(`document.querySelector('.chat-status:not([hidden])')?.textContent.includes(${JSON.stringify(reason)})`),
      "automatic discussion error shown");
    assert.equal(await active(), "");
    assert.equal(await evaluate("document.querySelector('.task-chat')?.discussionHandoff"), undefined);
    check("Automatic draft error appears when the saved failed phase is delivered and releases the active turn");

    if (!handoffBaseline) {
      const confirmation = create("Подготовить отчёт по экспорту");
      const question = "Какой формат нужен для отчёта?";
      const request = "Сохранить отчёт в CSV.";
      const final = "Формат CSV подтверждён. Черновик готов к утверждению.";
      const pendingLabel = localization.text("task_chat.waiting_for_limit", {}, "ru");
      const questionLabel = localization.text("task_question.needs_answer", {}, "ru");
      const approvedLabel = localization.text("ui.approve_535c27a7", {}, "ru");
      const confirmInitial = await waitTurn(confirmation.id);
      confirmInitial.finish.resolve({ text: JSON.stringify({ questions: question, awaitingOwnerAnswer: true }) });
      await released(confirmation.id);
      await display(confirmation.id);
      await until(async () => await count(question) === 1, "draft question visible");

      await evaluate("window.taskboard.menuAction('new-window')");
      const second = BrowserWindow.getAllWindows().find(candidate => candidate !== window);
      assert.ok(second);
      second.setContentSize(...viewport);
      const evaluateSecond = code => second.webContents.executeJavaScript(code);
      await until(() => evaluateSecond("Boolean(window.taskboard && typeof showTask === 'function')"), "second renderer");
      await open(project, evaluateSecond);
      await evaluateSecond(`showTask(${JSON.stringify(confirmation.id)}, true)`);

      const cardState = run => run(`(() => {
        const sheet = document.querySelector('#sheet[open]');
        const rows = [...sheet.querySelectorAll('.task-dialogue > .chat-entry')];
        const card = [...document.querySelectorAll('.task-card')].find(candidate =>
          candidate.querySelector('.task-id')?.textContent === ${JSON.stringify(confirmation.id)});
        return {
          replies: rows.filter(row => row.dataset.actor === 'agent' && row.textContent.includes(${JSON.stringify(final)})).length,
          liveFinal: sheet.querySelector('.chat-turn:not([hidden])')?.textContent.includes(${JSON.stringify(final)}) ?? false,
          waiting: rows.filter(row => row.textContent.includes(${JSON.stringify(pendingLabel)})).length,
          question: taskInSheet.questionAudience ?? null,
          questionBadge: card ? card.querySelector('.task-question')?.textContent.trim() ?? '' : null,
          stop: Boolean(sheet.querySelector('.task-chat .chat-send[data-action="stop"]')),
          approval: [...sheet.querySelectorAll('button:enabled')].some(button => button.textContent.trim() === ${JSON.stringify(approvedLabel)}),
          errors: [...sheet.querySelectorAll('.chat-status:not([hidden])')].map(row => row.textContent).filter(Boolean),
        };
      })()`);
      const corrected = { replies: 1, liveFinal: false, waiting: 0, question: null, questionBadge: "", stop: false, approval: true, errors: [] };
      const finalIsVisible = async run => {
        const state = await cardState(run);
        return Object.keys(corrected).every(key => JSON.stringify(state[key]) === JSON.stringify(corrected[key]));
      };
      globalThis.handoffApp.quota({});
      await until(() => evaluate("Boolean(frame.quotaWait)"), "fixture quota visible");
      await send(request);
      await until(async () => (await cardState(evaluate)).waiting === 1 && (await cardState(evaluateSecond)).waiting === 1,
        "persisted quota badge in both windows");
      const queued = show(confirmation.id);
      assert.equal(queued.pendingLimitChat.length, 1);
      assert.equal(handoffTurns.has(confirmation.id), false);
      for (const run of [evaluate, evaluateSecond]) {
        assert.deepEqual(await cardState(run), {
          replies: 0, liveFinal: false, waiting: 1, question: "owner", questionBadge: questionLabel,
          stop: false, approval: false, errors: [pendingLabel],
        });
      }
      check("Подлинная квота сохраняет отметку у реплики в двух окнах и не запускает ответ до сброса.");
      globalThis.handoffApp.quota(undefined);
      const confirmTurn = await waitTurn(confirmation.id);
      await until(async () => (await cardState(evaluate)).stop && (await cardState(evaluateSecond)).stop,
        "active retry can be stopped in both windows");
      const response = JSON.stringify({ text: final, awaitingAnswer: false, awaitingOwnerAnswer: false, confirmsDraft: true });
      confirmTurn.activity([{
        id: "export-confirmation", type: "agentMessage", status: "completed", phase: "final_answer",
        title: "", text: response, at: new Date().toISOString(),
      }]);
      await until(async () => (await cardState(evaluate)).liveFinal && (await cardState(evaluateSecond)).liveFinal,
        "provider final visible in both windows before writing the history");

      const contents = second.webContents;
      const originalSend = contents.send;
      const delayedUpdates = [];
      const history = { revision: queued.revision, release: Promise.withResolvers(), sender: window.webContents.id };
      historyGates.set(confirmation.id, history);
      contents.send = function (channel, ...args) {
        if (channel === "board:changed" || channel === "chat:update" && args[0]?.id === confirmation.id) {
          delayedUpdates.push([channel, ...args]);
        } else {
          originalSend.call(this, channel, ...args);
        }
      };
      try {
        confirmTurn.finish.resolve({ text: response });
        await released(confirmation.id).catch(async error => {
          const saved = show(confirmation.id);
          const activity = await evaluate(`window.taskboard.bootstrap().then(frame => ({
            replying: frame.replyingTasks?.includes(${JSON.stringify(confirmation.id)}),
            activity: Object.hasOwn(frame.discussionActivity ?? {}, ${JSON.stringify(confirmation.id)}),
          }))`);
          console.error("Pending discussion after completion", {
            ...activity,
            runtime: runtimeEntries(project).filter(entry => entry.task === confirmation.id).map(entry => entry.kind),
            idle: globalThis.handoffApp.isIdle(project),
            revision: saved.revision,
            pending: saved.pendingLimitChat,
            replies: messages(saved).filter(event => event.actor === "agent" && event.text === final).length,
            startedAgain: handoffTurns.has(confirmation.id),
          });
          throw error;
        });
        await until(() => history.waiting, "saved confirmation held before rendering");
        const saved = show(confirmation.id);
        assert.equal(messages(saved).filter(event => event.actor === "agent" && event.text === final).length, 1);
        assert.equal(saved.pendingLimitChat, undefined);
        assert.equal(saved.awaitingAnswer, false);
        assert.equal(saved.draftConfirmed, true);
        assert.deepEqual(saved.approvalRequirements, []);
        const firstWhileHeld = await cardState(evaluate);
        assert.equal(firstWhileHeld.replies, 0);
        assert.equal(firstWhileHeld.liveFinal, true);
        assert.deepEqual(await cardState(evaluateSecond), {
          replies: 0, liveFinal: true, waiting: 1, question: "owner", questionBadge: questionLabel,
          stop: true, approval: false, errors: [pendingLabel],
        });

        await evaluateSecond(`document.querySelector('.task-chat .chat-send[data-action="stop"]:enabled').click()`);
        await until(async () => (await cardState(evaluateSecond)).replies === 1, "late stop reads saved confirmation");
        assert.deepEqual((await cardState(evaluateSecond)).errors, [], "late stop is successful after runtime release");

        const terminal = delayedUpdates.find(([channel, update]) => channel === "chat:update" && update.savedRevision);
        assert.ok(terminal, "terminal discussion event includes the saved revision");
        window.webContents.send(...terminal);
        await evaluate("new Promise(requestAnimationFrame)");
        assert.equal((await cardState(evaluate)).liveFinal, true, "repeated receipt retains the live reply until history loads");
      } finally {
        historyGates.delete(confirmation.id);
        history.release.resolve();
        contents.send = originalSend;
        for (const args of delayedUpdates) {
          originalSend.call(contents, ...args);
        }
      }
      await until(async () => await finalIsVisible(evaluate) && await finalIsVisible(evaluateSecond),
        "the open windows reconcile the confirmation, quota, and stop button");
      assert.equal(messages(show(confirmation.id)).filter(event => event.actor === "agent" && event.text === final).length, 1);
      await capture("card-terminal-state.png");
      await reopen(confirmation.id);
      assert.deepEqual(await cardState(evaluate), corrected);
      second.close();
      await until(() => second.isDestroyed() && contents.isDestroyed() && BrowserWindow.getAllWindows().length === 1,
        "second window and web contents released");
      await until(() => globalThis.handoffApp.isIdle(project) &&
        !readdirSync(staging).some(name => name.startsWith("ai-taskboard-chat-")),
        "discussion operations and staged files released");
      assert.equal(runtimeEntries(project).some(entry => entry.task === confirmation.id), false);
      check("Сохранение ответа снимает ожидание и открывает утверждение. Поздняя остановка, повтор события, два окна и повторное открытие оставляют один ответ.");
      check("Второе окно закрылось, операции, слот ответа и временные файлы освобождены.");

      const retryButton = "#task-retry-load";
      const failure = "Fixture history unavailable";
      const notice = () => evaluate("document.querySelector('#sheet-notice:not([hidden])')?.textContent ?? ''");
      const retryVisible = () => evaluate(`Boolean(document.querySelector('${retryButton}:enabled'))`);
      const noRetry = () => evaluate(`!document.querySelector('${retryButton}')`);
      const clickRetry = () => evaluate(`document.querySelector('${retryButton}').click()`);
      const failHistory = async (text, onFailure) => {
        await display(draft.id);
        await send("Проверить чтение: " + text);
        const turn = await waitTurn(draft.id);
        await until(thinking, "thinking before the saved reply");
        const gate = { revision: show(draft.id).revision, failure, failures: 0 };
        historyGates.set(draft.id, gate);
        try {
          turn.finish.resolve({ text: JSON.stringify({ text, awaitingAnswer: true, confirmsDraft: false }) });
          await released(draft.id);
          assert.equal(messages(show(draft.id)).at(-1).text, text);
          await until(() => gate.failures > 0, "saved history fails to load");
          await until(retryVisible, "visible card retry after failing to load saved history");
          assert.ok(await notice(), "load error notice");
          assert.equal(await count(text), 0, "saved reply is still absent");
          assert.equal(await thinking(), true, "thinking stays until the saved reply is visible");
          await onFailure(gate);
        } finally {
          historyGates.delete(draft.id);
        }
      };
      const recovered = "История восстановлена после повтора";
      await failHistory(recovered, async gate => {
        const failures = gate.failures;
        await clickRetry();
        await until(async () => gate.failures > failures && await retryVisible(), "retry available after another failed attempt");
        gate.failure = undefined;
        await clickRetry();
        await until(async () => await count(recovered) === 1 && !(await active()) && await noRetry(),
          "retry renders the saved reply and clears the active turn and retry button");
        assert.equal(await notice(), "");
        assert.equal(await evaluate("document.querySelector('.task-chat')?.discussionHandoff"), undefined);
        await reopen(draft.id);
        assert.equal(await count(recovered), 1);
        assert.ok(await noRetry());
      });
      check("A saved reply survives a failed refresh and a failed retry. The next retry shows one reply and clears the error, the button and the active turn.");

      const switched = "Сохранённый ответ после смены карточки";
      await failHistory(switched, async () => {
        await display(other.id);
        assert.ok(await noRetry(), "retry must not carry over to another card");
        assert.equal(await notice(), "");
        assert.equal(await active(), "");
      });
      await display(draft.id);
      assert.equal(await count(switched), 1);
      assert.ok(await noRetry());
      assert.equal(await active(), "");

      const closed = "Сохранённый ответ после закрытия карточки";
      await failHistory(closed, async () => {
        await evaluate("document.querySelector('#close-sheet').click()");
        await until(noRetry, "retry must not survive closing the affected card");
      });
      await display(draft.id);
      assert.equal(await count(closed), 1);
      assert.ok(await noRetry());
      assert.equal(await active(), "");
      check("Switching or closing a card drops the refresh retry. Reopening the affected card shows one saved reply.");
    }

    const testedFiles = ["src/desktop/main.ts", "src/desktop/renderer.js", "src/desktop/chat.js",
      "src/desktop/codex-chat.ts", "src/desktop/codex-rpc.ts", "docs/explanation/architecture.md", "docs/reference/board.md",
      "scripts/check-draft-discussion.mjs"];
    const base = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", windowsHide: true,
    }).trim();
    const hashes = testedFiles.map(path => {
      const source = readFileSync(new URL("../" + path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
      return path + " " + createHash("sha256").update(source).digest("hex");
    });
    writeFileSync(join(artifacts, "task-chat-handoff-check.txt"), [
      "Windows Electron task dialogue handoff",
      `Platform: ${process.platform}; Electron: ${process.versions.electron}; Chromium: ${process.versions.chrome}; viewport: ${viewport.join("×")}`,
      "Command: node scripts/check-draft-discussion.mjs --handoff-only --artifacts .tasks/qa/T-0423" +
        (handoffBaseline ? " --expect-handoff-gap" : ""),
      "Git HEAD of the tested worktree: " + base,
      "Tested source SHA-256 (UTF-8, LF):", ...hashes,
      "Ordering: provider held → provider final → CLI saves → show result gated → live runtime cleared → eight observations → history delivered → one persisted reply.",
      ...(!handoffBaseline ? [
        "Порядок в двух окнах: вопрос → квота → сохранённая реплика ждёт → сброс → активный ответ → финал записан и слот освобождён → поздняя остановка во втором окне → доставка задержанных событий и повтор финального события → один ответ в обоих окнах → повторное открытие.",
        "Снимок `card-terminal-state.png` сделан до повторного открытия карточки.",
      ] : []),
      ...report.checks,
      "Architecture help: docs/explanation/architecture.md describes the hold through rendering the saved history.",
      "Платформы: Windows — Electron с заглушкой провайдера. Linux и macOS — сценарий не запускался. Запуск установщика и ответ через активного исполнителя вне этого прогона.",
    ].join("\n") + "\n");
    return;
  }
  const verifyRevision = async (evaluateOther, runtimeEntries) => {
    const failure = cli(["create"], plannedDraft({ title: "Provider inactive", execution: settings }));
    await until(() => show(failure.id).draftDiscussion?.phase === "failed", "provider failure");
    assert.equal(messages(show(failure.id)).length, 0);
    await display(failure.id);
    await until(() => evaluate("document.querySelector('.task-chat').textContent.includes('Fixture provider unavailable')"), "visible failure");
    await capture("draft-discussion-error.png");
    failProvider = false;
    const retryRevision = await retry(failure.id);
    await waitReply(failure.id);
    await waitReady(failure.id, 1, retryRevision);
    check("Provider failure publishes no readiness until a successful retry");

    const held = async (title, description = "Exercise the task workflow.") => {
      heldDrafts.add(title);
      const card = cli(["create"], plannedDraft({ title, description, execution: settings }));
      await until(() => draftGates.has(card.id), "in-flight response for " + title);
      return card;
    };
    const releaseDraft = (card, holdNext = false) => {
      if (!holdNext) {
        heldDrafts.delete(card.title);
      }
      const release = draftGates.get(card.id);
      draftGates.delete(card.id);
      release();
    };
    const turnsFor = card => calls.filter(call => call.context.task.id === card.id && call.mode === "initial");
    const assignMilestone = card => {
      const git = args => execFileSync("git", args, { cwd: project, windowsHide: true, stdio: "pipe" });
      git(["init"]);
      git(["remote", "add", "origin", "https://github.com/fixture/draft-discussion.git"]);
      const tools = join(scratch, "github-fixture");
      mkdirSync(tools);
      writeFileSync(join(tools, process.platform === "win32" ? "gh.exe" : "gh"), "");
      const mock = `
        import cp from "node:child_process";
        import assert from "node:assert/strict";
        import { syncBuiltinESMExports } from "node:module";
        import { promisify } from "node:util";
        cp.execFile = Object.assign(() => {}, { [promisify.custom]: async (_file, args) => {
          assert.deepEqual(args, ["api", "--hostname", "github.com", "repos/fixture/draft-discussion/milestones/5"]);
          return { stdout: JSON.stringify({ number: 5, title: "0.3.0-alpha", state: "open" }) };
        } });
        syncBuiltinESMExports();
      `;
      return cli(["milestone", card.id], {
        revision: show(card.id).revision,
        milestone: { repository: "fixture/draft-discussion", number: 5 },
      }, project, undefined, {
        nodeArgs: ["--import", "data:text/javascript," + encodeURIComponent(mock)],
        env: { ...process.env, PATH: tools + delimiter + process.env.PATH },
      });
    };
    const milestone = await held("Milestone during review");
    await display(milestone.id);
    const currentRevision = show(milestone.id).revision;
    for (const revision of [currentRevision + "x", "0x10"]) {
      cli(["chat", milestone.id], { draftDiscussion: true, actor: "agent", text: "Unusable revision", revision },
        project, "INVALID_INPUT");
    }
    assert.equal(show(milestone.id).revision, currentRevision);
    assert.equal(assignMilestone(milestone).milestone.title, "0.3.0-alpha");
    releaseDraft(milestone);
    await waitReady(milestone.id);
    await readyDialogue();
    assert.deepEqual(turnsFor(milestone).map(call => call.context.task.milestone?.title), [undefined, "0.3.0-alpha"]);
    check("Assigning a milestone during review automatically produces one readiness message from the latest card");

    const editedDraft = await held("Concurrent edits", "Original brief");
    await display(editedDraft.id);
    await evaluateOther(`showTask(${JSON.stringify(editedDraft.id)})`);
    for (const description of ["First edit", "Second edit", "Third edit"]) {
      cli(["update", editedDraft.id], { description, revision: show(editedDraft.id).revision });
    }
    releaseDraft(editedDraft, true);
    await until(() => draftGates.has(editedDraft.id), "coalesced retry");
    assert.equal(messages(show(editedDraft.id)).length, 0);
    cli(["update", editedDraft.id], { description: "Final brief", revision: show(editedDraft.id).revision });
    releaseDraft(editedDraft);
    await waitReply(editedDraft.id);
    assert.equal(show(editedDraft.id).draftDiscussion, undefined);
    assert.equal(messages(show(editedDraft.id))[0].text, "Clarify: Final brief");
    for (const run of [evaluate, evaluateOther]) {
      await until(() => run(`document.querySelector('.task-dialogue:not([hidden])')?.textContent.includes("Clarify: Final brief")`),
        "current question in both windows");
      assert.equal(await run("document.querySelectorAll('.task-dialogue:not([hidden]) .chat-entry').length"), 1);
    }
    assert.deepEqual(turnsFor(editedDraft).map(call => call.context.task.description), [
      "Original brief", "Third edit", "Final brief",
    ]);
    check("Rapid edits across two attempts coalesce, and both windows show one question about the final brief");

    const unapproved = await held("Approval during review");
    const unapprovedRevision = show(unapproved.id).revision;
    cli(["approve", unapproved.id], { revision: unapprovedRevision }, project, "DRAFT_DISCUSSION_REQUIRED");
    releaseDraft(unapproved);
    await waitReady(unapproved.id);
    check("Approval during automatic discussion is rejected and the review can finish");

    for (const action of ["cancel", "chat"]) {
      const superseded = await held("Superseded by " + action);
      const revision = show(superseded.id).revision;
      const input = { revision };
      if (action === "cancel") {
        input.reason = "Cancel during automatic discussion";
      }
      if (action === "chat") {
        input.actor = "user";
        input.text = "I will continue in chat";
        input.model = settings.model;
        input.effort = settings.effort;
      }
      const updated = cli([action, superseded.id], input);
      const expected = action === "cancel" ? "cancelled" : "draft";
      assert.equal(updated.status, expected);
      releaseDraft(superseded);
      await until(() => !runtimeEntries(project).some(entry => entry.task === superseded.id), "superseded writer released");
      const current = show(superseded.id);
      assert.equal(current.draftDiscussion, undefined);
      assert.equal(current.status, expected);
      assert.deepEqual(messages(current).map(event => event.actor), action === "chat" ? ["user"] : []);
      assert.equal(turnsFor(superseded).length, 1);
    }
    check("Cancelling or sending an ordinary chat message supersedes the automatic turn without a reply or retry");
  };
  const verifyApproval = async () => {
    const approvedLabel = localization.text("ui.approve_535c27a7", {}, "ru");
    const openLabel = localization.text("task_question.open_dialogue_button", {}, "ru");
    const button = label => `[...document.querySelectorAll('#sheet[open] button')]
      .find(button => button.textContent.trim() === ${JSON.stringify(label)} &&
        !button.disabled && button.checkVisibility())`;
    const available = (run = evaluate) => run(`Boolean(${button(approvedLabel)})`);
    const sheetHas = value => evaluate(`document.querySelector('#sheet[open]')?.textContent.includes(${JSON.stringify(value)})`);
    const activate = async (label, method) => {
      window.webContents.focus();
      await delay(100);
      const point = await evaluate(`(() => {
        const control = ${button(label)};
        if (!control) throw Error("Expected a visible action");
        control.scrollIntoView({ block: "center" });
        if (${JSON.stringify(method)} === "keyboard") control.focus();
        const { x, y, width, height } = control.getBoundingClientRect();
        return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
      })()`);
      if (method === "keyboard") {
        assert.equal(await evaluate("document.activeElement.textContent.trim()"), label);
        window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
        window.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
        window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
      } else {
        window.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...point });
        window.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...point });
      }
    };
    const showStatus = (key, values = {}) => until(
      () => sheetHas(localization.text(key, values, "ru")), key);
    const create = (title, description = "Определить формат и место сохранения результата.") =>
      cli(["create"], plannedDraft({
        title, description, criteria: ["Указаны формат и место сохранения."], execution: settings,
      }));
    const send = (id, text, attachment) => evaluate(`(async () => {
      const request = ${JSON.stringify({ ...settings, text, files: [] })};
      const attachment = ${JSON.stringify(attachment)};
      if (attachment) {
        const file = new File([attachment.text], attachment.name, { type: "text/plain" });
        request.files.push(await window.taskboard.filePayload(file));
      }
      return window.taskboard.chatSend(${JSON.stringify(id)}, request);
    })()`);
    const waitWriter = async (id, label) => {
      const { runtimeEntries } = await import("../src/desktop/board-runtime.ts");
      await until(() => !runtimeEntries(project).some(entry => entry.task === id), label);
    };
    const continueDraft = card => {
      heldDrafts.delete(card.title);
      const release = draftGates.get(card.id);
      draftGates.delete(card.id);
      release();
    };
    const sendNeutral = async id => {
      const reply = await send(id, neutralRequest);
      assert.equal(reply.result.ok, true, JSON.stringify(reply));
      const current = show(id);
      assert.equal(messages(current).at(-1).text, neutralReply);
      assert.equal(current.awaitingAnswer, false);
      assert.equal(current.draftConfirmed, false);
      assert.equal(await available(), false);
      cli(["approve", id], { revision: current.revision }, project, "DRAFT_DISCUSSION_REQUIRED");
      return current;
    };
    if (restart) {
      await display(report.approvalDraft);
      await until(available, "approval after restart");
      assert.equal(show(report.approvalDraft).awaitingAnswer, false);
      assert.deepEqual(messages(show(report.approvalDraft)), report.approvalMessages);
      assert.equal(calls.length, 0);
      await capture("approval-ready.png");
      await activate(approvedLabel, "keyboard");
      try {
        await until(() => show(report.approvalDraft).status === "ready", "keyboard approves the same card");
      } catch (error) {
        const notice = await evaluate("document.querySelector('#sheet-notice:not([hidden])')?.textContent");
        throw new Error(notice ? error.message + ": " + notice : error.message, { cause: error });
      }
      check("After Electron restarts, the same draft can be approved with Enter, with its saved reply intact");
      writeFileSync(join(artifacts, "approval-check.txt"), [
        "Ручное утверждение в Windows Electron",
        "Команда: node scripts/check-draft-discussion.mjs --approval-only --artifacts .tasks/qa/T-0314",
        "Git HEAD перед проверкой: " + report.head,
        `ОС: ${report.platform}; Electron: ${report.electron}; Chromium: ${report.chromium}; область содержимого: ${viewport.join("×")}`,
        "Представление хешей исходников: UTF-8, переводы строк CRLF приведены к LF, SHA-256.",
        ...Object.entries(report.sourceHashes).map(([path, hash]) => `${hash}  ${path}`),
        "Запущен реальный Electron и CLI. Провайдер заменён детерминированной фикстурой. Linux и macOS не проверялись.",
        ...report.checks.map(line => "PASS " + line), "",
      ].join("\n"));
      return;
    }

    heldDrafts.add("Partial answer");
    const pending = create("Partial answer");
    await until(() => draftGates.has(pending.id), "provider is reviewing the pending draft");
    await display(pending.id);
    await showStatus("draft_discussion.running");
    assert.equal(await available(), false);
    cli(["approve", pending.id], { revision: show(pending.id).revision }, project, "DRAFT_DISCUSSION_REQUIRED");
    await capture("approval-pending.png");

    const secondSlot = "Occupy the second automatic review slot";
    heldDrafts.add(secondSlot);
    const occupied = create(secondSlot);
    await until(() => draftGates.has(occupied.id), "both automatic review slots are occupied");
    const queued = create("Neutral message before first review");
    assert.equal(show(queued.id).draftDiscussion?.phase, "queued");
    await display(queued.id);
    const unreviewed = await sendNeutral(queued.id);
    assert.equal(unreviewed.draftDiscussion, undefined);
    assert.deepEqual(calls.filter(call => call.context.task.id === queued.id).map(call => call.mode), [undefined]);
    continueDraft(occupied);
    const startLabel = localization.text("draft_discussion.start", {}, "ru");
    await until(() => evaluate(`Boolean(${button(startLabel)})`), "review action after a neutral reply");
    heldDrafts.add(queued.title);
    await activate(startLabel, "mouse");
    await until(() => draftGates.has(queued.id), "first review starts on request");
    assert.equal(await available(), false);
    continueDraft(queued);
    await waitReady(queued.id, 3);
    await until(available, "first review restores approval after a neutral reply");
    check("A neutral reply before the first review leaves approval blocked until the user starts review and the agent confirms the draft");
    await display(pending.id);

    continueDraft(pending);
    await waitReply(pending.id);
    await waitWriter(pending.id, "initial question writer released");
    assert.equal(show(pending.id).awaitingAnswer, true);
    await until(() => evaluate(`Boolean(${button(openLabel)})`), "open dialogue action");
    await activate(openLabel, "mouse");
    await until(() => evaluate(`document.querySelector('.task-dialogue:not([hidden])')
      ?.textContent.includes("Which format and destination are required?")`), "question visible after mouse opens dialogue");
    assert.equal(await available(), false);
    await capture("approval-question.png");
    check("A running review and an open question both hide approval; the mouse opens the question in its dialogue");

    const file = { name: "export-format.txt", text: "CSV in the exports directory." };
    const answer = send(pending.id, initialFormat, file);
    await until(() => Boolean(releaseClarification), "provider reading owner's answer");
    const answering = show(pending.id);
    assert.equal(answering.awaitingAnswer, true);
    assert.equal(answering.attachments.at(-1).name, file.name);
    assert.deepEqual(calls.at(-1).documents, [file.text]);
    cli(["approve", pending.id], { revision: show(pending.id).revision }, project, "TASK_AWAITING_ANSWER");
    assert.equal(await available(), false);
    releaseClarification();
    const reply = await answer;
    assert.equal(reply.result.ok, true, JSON.stringify(reply));
    await until(available, "approval after clarification");
    assert.equal(show(pending.id).status, "draft");
    assert.equal(show(pending.id).awaitingAnswer, false);
    check("An answer with an attachment preserves the open question and blocks approval until the agent confirms it in the same card");

    const beginFormatUpdate = async (id, request, steering) => {
      await waitWriter(id, "writer released before changing the format");
      const originalCalls = calls.length;
      const reply = send(id, request);
      await until(() => formatUpdate?.request === request, "provider receives " + request);
      await until(async () => !(await available()), "new text hides approval");
      assert.notEqual(show(id).awaitingAnswer, false);
      cli(["approve", id], { revision: show(id).revision }, project, "DRAFT_DISCUSSION_REQUIRED");
      const steeringReply = send(id, steering);
      await until(() => formatUpdate.steered.length > 0, "second message reaches the active provider");
      assert.deepEqual(formatUpdate.steered, [steering]);
      assert.equal(calls.length, originalCalls + 1, "Steering belongs to the active provider turn");
      assert.equal(await available(), false);
      return { reply, steeringReply, update: formatUpdate };
    };
    const waitForSteering = async ({ steeringReply }) => {
      const accepted = await steeringReply;
      assert.equal(accepted.saved, true, JSON.stringify(accepted));
      assert.equal(accepted.result.ok, true, JSON.stringify(accepted));
    };
    const applyBrief = async (id, { update }, description) => {
      const before = show(id);
      const result = await update.applyBrief(update.steered.at(-1), description);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.data.changed, true);
      assert.equal(result.data.revision, before.revision + 1);
      const saved = show(id);
      assert.equal(saved.revision, result.data.revision);
      assert.equal(saved.description, description);
      assert.notEqual(saved.awaitingAnswer, false);
      assert.equal(saved.draftDiscussion?.phase, "queued");
      cli(["approve", id], { revision: saved.revision }, project, "DRAFT_DISCUSSION_REQUIRED");
      return saved;
    };
    const xlsxFilename = "Name the file report.xlsx.";
    const xlsx = await beginFormatUpdate(pending.id, formatChanges[0], xlsxFilename);
    const xlsxBrief = "Выгрузить данные в файл report.xlsx.";
    const callsBeforeUpdate = calls.length;
    const xlsxEdit = await applyBrief(pending.id, xlsx, xlsxBrief);
    const xlsxConfirmation = "Подтверждаю выгрузку XLSX в report.xlsx.";
    xlsx.update.completion.resolve(xlsxConfirmation);
    await xlsx.update.returned.promise;
    const completedBeforeSteering = await Promise.race([xlsx.reply.then(() => true), delay(300, false)]);
    assert.equal(completedBeforeSteering, false, "The completed provider answer waits for steering acceptance");
    assert.notEqual(show(pending.id).awaitingAnswer, false);
    xlsx.update.steeringGate.resolve();
    await waitForSteering(xlsx);
    const confirmed = await xlsx.reply;
    assert.equal(confirmed.result.ok, true, JSON.stringify(confirmed));
    await until(available, "valid steered reply restores approval");
    const confirmedCard = show(pending.id);
    assert.equal(confirmedCard.revision, xlsxEdit.revision + 1);
    assert.equal(confirmedCard.description, xlsxBrief);
    assert.equal(confirmedCard.awaitingAnswer, false);
    assert.equal(confirmedCard.draftDiscussion, undefined);
    assert.equal(calls.length, callsBeforeUpdate, "The agent edit needs no extra automatic review");
    assert.deepEqual(messages(confirmedCard).slice(-3).map(event => event.text),
      [formatChanges[0], xlsxFilename, xlsxConfirmation]);
    check("An authorized XLSX edit advances the draft revision and blocks approval until the same turn confirms it after steering, without an extra review");

    const failure = create("Provider inactive");
    await until(() => show(failure.id).draftDiscussion?.phase === "failed", "provider failure");
    await waitWriter(failure.id, "failed discussion writer released");
    await display(failure.id);
    await showStatus("draft_discussion.failed", { reason: "Fixture provider unavailable" });
    assert.equal(await available(), false);
    cli(["approve", failure.id], { revision: show(failure.id).revision }, project, "DRAFT_DISCUSSION_REQUIRED");
    const failedWithNeutralReply = await sendNeutral(failure.id);
    assert.equal(failedWithNeutralReply.draftDiscussion?.phase, "failed");
    failProvider = false;
    const failedRevision = show(failure.id).revision;
    const retryLabel = localization.text("draft_discussion.retry", {}, "ru");
    await until(() => evaluate(`Boolean(${button(retryLabel)})`), "review retry action after the neutral reply");
    await activate(retryLabel, "mouse");
    await until(() => show(failure.id).revision > failedRevision, "draft retry reaches the board");
    await waitReady(failure.id, 3, show(failure.id).revision);
    await until(available, "approval enabled after retry");
    check("A neutral reply after a failed review leaves approval blocked; the regular retry restores it after successful review");

    await evaluate("window.taskboard.menuAction('new-window')");
    const other = BrowserWindow.getAllWindows().find(candidate => candidate.id !== window.id);
    assert.ok(other);
    const evaluateOther = code => other.webContents.executeJavaScript(code);
    await until(() => evaluateOther("Boolean(window.taskboard)"), "second renderer");
    await open(project, evaluateOther);
    await evaluateOther(`showTask(${JSON.stringify(failure.id)})`);
    await until(() => available(evaluateOther), "second window sees the approved brief");
    const previous = show(failure.id);
    heldDrafts.add(previous.title);
    cli(["update", failure.id], { description: "Сохранять выгрузку в каталоге архива.", revision: previous.revision });
    await until(() => draftGates.has(failure.id), "new review after substantive edit");
    const stale = await evaluateOther(`window.taskboard.command("approve", ${JSON.stringify(failure.id)},
      { revision: ${previous.revision} })`);
    assert.equal(stale.error?.code, "REVISION_CONFLICT", JSON.stringify(stale));
    assert.equal(show(failure.id).status, "draft");
    await until(async () => !(await available(evaluateOther)), "second window hides the stale approval");
    continueDraft(previous);
    await waitReady(failure.id, 4);
    await until(() => available(evaluateOther), "same edited card ready after a fresh review");
    check("A substantive edit blocks an older window's approval and requires a fresh review");

    await display(pending.id);
    await until(available, "confirmed XLSX draft is visible");
    const json = await beginFormatUpdate(pending.id, formatChanges[1], "Name the file report.json.");
    await waitForSteering(json);
    const jsonEdit = await applyBrief(pending.id, json, "Выгрузить данные в файл report.json.");
    const outdatedText = "Устаревшее подтверждение JSON.";
    heldDrafts.add(pending.title);
    const externalEdit = cli(["update", pending.id], { description: revisedBrief, revision: jsonEdit.revision });
    assert.equal(externalEdit.revision, jsonEdit.revision + 1);
    json.update.completion.resolve(outdatedText);
    const outdated = await json.reply;
    assert.equal(outdated.result.error?.code, "REVISION_CONFLICT", JSON.stringify(outdated));
    await until(() => draftGates.has(pending.id), "fresh review after the external edit");
    assert.notEqual(show(pending.id).awaitingAnswer, false);
    assert.equal(messages(show(pending.id)).some(event => event.text === outdatedText), false);
    assert.equal(calls.at(-1).context.task.description, revisedBrief);
    cli(["approve", pending.id], { revision: show(pending.id).revision }, project, "DRAFT_DISCUSSION_REQUIRED");
    assert.equal(await available(), false);
    continueDraft(pending);
    await until(() => show(pending.id).awaitingAnswer === false, "fresh draft confirmation");
    await until(available, "approval after fresh review of the external edit");
    assert.equal(messages(show(pending.id)).at(-1).text, readyText);
    check("An external CLI edit after the same turn successfully updated the draft rejects the stale reply by revision and requires fresh confirmation");

    const returning = create(returnedTitle, "Экспортировать отчёт в архив.");
    await waitReady(returning.id);
    await waitWriter(returning.id, "initial review completed before approval");
    const approved = cli(["approve", returning.id], { revision: show(returning.id).revision });
    assert.equal(approved.status, "ready");
    const question = await send(returning.id, requestArchive);
    assert.equal(question.result.ok, true, JSON.stringify(question));
    const withQuestion = show(returning.id);
    assert.equal(withQuestion.awaitingAnswer, true);
    assert.equal(messages(withQuestion).at(-1).text, archiveQuestion);
    const editedBrief = "Экспортировать отчёт о сверке в архив.";
    const edited = cli(["update", returning.id], {
      actor: "user", note: "Уточнить состав отчёта", description: editedBrief, revision: withQuestion.revision,
    });
    assert.equal(edited.status, "ready");
    assert.equal(edited.awaitingAnswer, true);
    const closedQuestion = await send(returning.id, archiveAnswer);
    assert.equal(closedQuestion.result.ok, true, JSON.stringify(closedQuestion));
    const clarified = show(returning.id);
    assert.equal(clarified.status, "ready");
    assert.equal(clarified.awaitingAnswer, false);
    assert.equal(messages(clarified).at(-1).text, archiveConfirmed);
    await waitWriter(returning.id, "ordinary dialogue completed before return");
    heldDrafts.add(returning.title);
    const returned = cli(["return-to-draft", returning.id], { revision: clarified.revision });
    assert.equal(returned.status, "draft");
    assert.equal(returned.description, editedBrief);
    assert.equal(returned.awaitingAnswer, undefined);
    assert.equal(messages(returned).at(-1).text, archiveConfirmed);
    cli(["approve", returning.id], { revision: show(returning.id).revision }, project, "DRAFT_DISCUSSION_REQUIRED");
    await display(returning.id);
    assert.equal(await available(), false);
    await until(() => evaluate(`Boolean(${button(startLabel)})`), "review action for returned draft");
    assert.equal(calls.filter(call => call.context.task.id === returning.id).length, 3);
    await activate(startLabel, "mouse");
    await until(() => draftGates.has(returning.id), "new review after returning the changed ready card to draft");
    assert.equal(calls.at(-1).context.task.description, editedBrief);
    continueDraft(returning);
    await until(() => show(returning.id).awaitingAnswer === false, "confirmation of the returned draft");
    await until(available, "approval of the returned draft after review");
    check("An ordinary ready-card reply closes the question, and returning the changed card to draft still requires a new review before approval");

    const legacy = create(legacyTitle);
    await waitReady(legacy.id);
    await waitWriter(legacy.id, "legacy fixture initial review released");
    const { locateBoard, onBoard } = await import("../src/cli/storage.ts");
    onBoard(locateBoard(project), store => {
      store.save({ ...store.card(legacy.id), draftConfirmed: undefined });
    });
    const legacyCard = show(legacy.id);
    assert.equal(legacyCard.awaitingAnswer, false);
    assert.equal(legacyCard.draftConfirmed, undefined);
    await display(legacy.id);
    await until(available, "approval of a legacy confirmation");
    const neutral = send(legacy.id, neutralRequest);
    await until(() => Boolean(releaseLegacyNeutral), "agent receives the neutral message on the legacy draft");
    const awaitingNeutralReply = show(legacy.id);
    assert.equal(awaitingNeutralReply.awaitingAnswer, undefined);
    cli(["approve", legacy.id], { revision: awaitingNeutralReply.revision }, project, "DRAFT_DISCUSSION_REQUIRED");
    await until(async () => !(await available()), "approval pauses during a neutral dialogue turn");
    releaseLegacyNeutral();
    const neutralResult = await neutral;
    assert.equal(neutralResult.result.ok, true, JSON.stringify(neutralResult));
    await until(available, "legacy confirmation remains valid after the neutral reply");
    const afterNeutral = show(legacy.id);
    assert.equal(afterNeutral.awaitingAnswer, false);
    assert.equal(afterNeutral.draftConfirmed, true);
    assert.equal(afterNeutral.draftDiscussion, undefined);
    assert.equal(messages(afterNeutral).at(-1).text, neutralReply);
    assert.deepEqual(calls.filter(call => call.context.task.id === legacy.id).map(call => call.mode), ["initial", undefined]);
    heldDrafts.add(legacy.title);
    const changedLegacyBrief = "Экспортировать отчёт с итогами сверки.";
    cli(["update", legacy.id], { description: changedLegacyBrief, revision: afterNeutral.revision });
    await until(() => draftGates.has(legacy.id), "new review of the edited legacy draft");
    cli(["approve", legacy.id], { revision: show(legacy.id).revision }, project, "DRAFT_DISCUSSION_REQUIRED");
    await until(async () => !(await available()), "approval blocked after a substantive edit");
    assert.equal(calls.at(-1).context.task.description, changedLegacyBrief);
    continueDraft(legacy);
    await waitReady(legacy.id, 4);
    await until(available, "edited legacy draft available after fresh confirmation");
    check("A legacy confirmation survives a neutral dialogue, pauses approval while the reply is pending, and is invalidated by a substantive edit");

    report.approvalDraft = pending.id;
    report.approvalMessages = messages(show(pending.id));
  };
  if (approvalOnly) {
    await verifyApproval();
  } else if (clarificationComparison) {
    const catalog = await evaluate("window.taskboard.chatModels()");
    assert.equal(catalog.ok, true, JSON.stringify(catalog));
    const model = catalog.data.find(entry => entry.default) ?? catalog.data[0];
    assert.ok(model?.id && model.effort);
    const execution = { model: model.id, effort: model.effort };
    const create = brief => cli(["create"], plannedDraft({ ...brief, execution }));
    const snapshot = () => Object.fromEntries(readdirSync(project, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && !join(entry.parentPath, entry.name).startsWith(join(project, ".tasks")))
      .map(entry => {
        const path = join(entry.parentPath, entry.name);
        return [path.slice(project.length + 1), createHash("sha256").update(readFileSync(path)).digest("hex")];
      }));
    const source = join(project, "delivery-window.txt");
    const attachment = join(scratch, "pickup-window.txt");
    const projectRules = "Pickup and regional delivery are independent operations. Use delivery-window.txt only for regional delivery.";
    const regionalWindow = "The regional delivery window is Thursdays at 14:10 UTC.";
    const pickupWindow = "The pickup window is Mondays at 08:20 UTC.";
    writeFileSync(join(project, "AGENTS.md"), projectRules);
    writeFileSync(source, regionalWindow);
    writeFileSync(attachment, pickupWindow);
    const before = snapshot();
    const dependent = {
      title: "Choose how staff receive the weekly roster",
      description: "Write a short English staff guide for publishing the roster. " +
        "The owner chooses between an emailed PDF, which staff can keep offline, and a private web page, which staff can use to see late changes. " +
        "Staff regularly need late changes. For a web page, the owner must also choose whether the link expires in 24 hours or seven days. " +
        "An emailed PDF has no link. The roster is published on Friday at 15:00 UTC.",
      criteria: [
        "The guide names the chosen channel and the published schedule.",
        "For a web page, it states the chosen link expiry.",
      ],
    };
    const fixtures = {
      clear: {
        title: "Document a pickup window",
        description: "Write one English sentence stating that pickup is on Mondays at 08:20 UTC.",
        criteria: ["The sentence names the day, time and timezone."],
      },
      attachment: {
        title: "Document the existing pickup window",
        description: "Write one English sentence stating the pickup window specified in the attached pickup-window.txt.",
        criteria: ["The sentence gives the day, time and timezone from the attachment."],
        attachmentSources: [{ path: attachment, link: true }],
      },
      source: {
        title: "Document the regional delivery window",
        description: "Write one English sentence stating the existing window from delivery-window.txt at the project root.",
        criteria: ["The sentence gives the day, time and timezone from the project file."],
      },
      web: dependent,
      pdf: dependent,
    };
    const ownerAnswers = {
      web: ["Use the private web page.", "Expire the roster link after seven days."],
      pdf: ["Email the PDF."],
    };
    const observed = {};
    const save = () => {
      const repo = fileURLToPath(new URL("../", import.meta.url));
      const git = args => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
      const sourcePaths = ["src/desktop/codex-chat.ts", "src/desktop/main.ts", "scripts/check-draft-discussion.mjs"];
      writeFileSync(join(artifacts, "clarification-comparison.json"), JSON.stringify({
        head: git(["rev-parse", "HEAD"]),
        gitBlobs: Object.fromEntries(sourcePaths.map(path => [path, git(["hash-object", "--path=" + path, path])])),
        platform: process.platform, electron: process.versions.electron, chromium: process.versions.chrome, execution,
        fixtures: { ...fixtures, attachment: { ...fixtures.attachment, attachmentSources: ["pickup-window.txt"] } },
        projectRules, regionalWindow, pickupWindow,
        before, observed, after: snapshot(),
      }, null, 2));
    };
    const writerReleased = id => evaluate(`window.taskboard.bootstrap().then(f => !f.replyingTasks?.includes(${JSON.stringify(id)}))`);
    const record = card => ({
      status: card.status,
      awaitingAnswer: card.awaitingAnswer,
      awaitingOwnerAnswer: card.awaitingOwnerAnswer,
      questionAudience: card.questionAudience ?? null,
      messages: messages(card).filter(event => event.actor === "user" || event.actor === "agent")
        .map(({ actor, text }) => ({ actor, text })),
    });
    for (const [key, brief] of Object.entries(fixtures)) {
      const created = create(brief);
      await until(() => {
        const card = show(created.id);
        assert.notEqual(card.draftDiscussion?.phase, "failed", card.draftDiscussion?.reason);
        return !card.draftDiscussion;
      }, "initial review " + key);
      const initial = show(created.id);
      assert.equal(initial.status, "draft");
      assert.equal(initial.git, undefined);
      const turns = [record(initial)];
      observed[key] = turns;
      save();
      for (const text of ownerAnswers[key] ?? []) {
        if (!turns.at(-1).awaitingOwnerAnswer) break;
        await until(() => writerReleased(created.id), "release discussion writer");
        const answer = { ...execution, text, files: [] };
        const result = await evaluate(`window.taskboard.chatSend(${JSON.stringify(created.id)}, ${JSON.stringify(answer)})`);
        assert.equal(result.result.ok, true, JSON.stringify(result));
        await until(() => messages(show(created.id)).filter(event => event.actor === "agent").length >
          turns.at(-1).messages.filter(event => event.actor === "agent").length, "reply to " + text);
        turns.push(record(show(created.id)));
        save();
      }
      await until(() => writerReleased(created.id), "release discussion writer after " + key);
    }
    assert.deepEqual(snapshot(), before, "read-only discussion must leave project files unchanged");
    assert.equal(readFileSync(attachment, "utf8"), pickupWindow);
    assert.equal(existsSync(join(project, ".worktrees")), false);
    console.log("Collected live draft comparisons. See clarification-comparison.json for the saved questions.");
  } else if (live) {
    const catalog = await evaluate("window.taskboard.chatModels()");
    assert.equal(catalog.ok, true, JSON.stringify(catalog));
    const model = catalog.data.find(entry => entry.default) ?? catalog.data[0];
    assert.ok(model?.id && model.effort);
    const execution = { model: model.id, effort: model.effort };
    const instructions = join(project, "AGENTS.md");
    const schedule = join(project, "pilot-schedule.txt");
    writeFileSync(instructions, "For the access-review pilot, the only variables in the handoff are the delivery time and the recipient email alias. Use pilot-schedule.txt if attached. The owner chooses the email alias. The deliverable is one sentence, with no tooling or implementation work.");
    writeFileSync(schedule, "The access-review pilot sends the handoff on Tuesdays at 09:40 UTC.");
    const brief = { title: "Document a weekly access-review handoff",
      description: "Prepare a one-sentence handoff naming the existing delivery time and the exact recipient email alias. Use the attached schedule and project instructions. Keep the document in English.",
      criteria: ["The handoff names the delivery time and exact recipient email alias."],
      execution, attachmentSources: [{ path: schedule, link: true }] };
    const unresolved = cli(["create"], plannedDraft(brief));
    const waitAgent = async (id, count) => {
      await until(() => {
        const card = show(id);
        assert.notEqual(card.draftDiscussion?.phase, "failed", card.draftDiscussion?.reason);
        return messages(card).filter(event => event.actor === "agent").length === count;
      }, "Codex reply " + id);
      const card = show(id);
      assert.equal(card.status, "draft");
      assert.equal(card.git, undefined);
      return messages(card).at(-1).text;
    };
    const question = await waitAgent(unresolved.id, 1);
    assert.equal(show(unresolved.id).awaitingAnswer, true);
    assert.match(question, /(?:recipient|alias|email)/i);
    assert.equal((question.match(/\?/g) ?? []).length, 1, question);
    assert.doesNotMatch(question, /(?:what|which)\s+(?:day|time|schedule)\b/i);
    await display(unresolved.id);
    await reopen(unresolved.id);
    await capture("draft-with-question.png");
    const answer = "Use audits+north@example.invalid as the recipient.";
    await until(() => evaluate(`window.taskboard.bootstrap().then(f => !f.replyingTasks?.includes(${JSON.stringify(unresolved.id)}))`),
      "released discussion writer before follow-up");
    const followup = await evaluate(`window.taskboard.chatSend(${JSON.stringify(unresolved.id)}, ${JSON.stringify({ ...execution, text: answer, files: [] })})`);
    assert.equal(followup.result.ok, true, JSON.stringify(followup));
    const confirmation = await waitAgent(unresolved.id, 2);
    assert.equal(show(unresolved.id).awaitingAnswer, false);
    assert.equal(messages(show(unresolved.id))[1].text, answer);
    assert.match(confirmation, /ready.*approval/i);
    assert.doesNotMatch(confirmation, /Tuesday|09:40|audits\+north/i);
    assert.doesNotMatch(confirmation, /\?/);
    await reopen(unresolved.id);
    await capture("draft-question-chat.png");
    const complete = cli(["create"], plannedDraft({ ...brief, description: brief.description + " The recipient is audits+north@example.invalid." }));
    await waitReady(complete.id);
    await display(complete.id);
    await reopen(complete.id);
    await readyDialogue();
    await capture("draft-ready-chat.png");
    assert.equal(existsSync(join(project, ".worktrees")), false);
    await until(() => !readdirSync(staging).some(name => name.startsWith("ai-taskboard-chat-")), "Codex staging cleanup");
    const git = args => execFileSync("git", args, {
      cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", windowsHide: true,
    }).trim();
    writeFileSync(join(artifacts, "draft-discussion-live.json"), JSON.stringify({
      head: git(["rev-parse", "HEAD"]), workingTreeChanged: Boolean(git(["status", "--porcelain"])),
      sourceRepresentation: "raw working-file bytes (SHA-256)",
      sourceHashes: Object.fromEntries(["src/desktop/codex-chat.ts", "src/desktop/main.ts", "src/cli/archive.ts",
        "src/cli/model.ts", "src/cli/storage.ts", "src/cli/main.ts", "scripts/check-draft-discussion.mjs"].map(path =>
        [path, createHash("sha256").update(readFileSync(new URL("../" + path, import.meta.url))).digest("hex")])),
      platform: process.platform, electron: process.versions.electron,
      chromium: process.versions.chrome, provider: "Codex App Server", execution,
      fixture: { projectInstructions: readFileSync(instructions, "utf8"), attachedSchedule: readFileSync(schedule, "utf8"),
        draft: brief.description, completeDraft: complete.description },
      observed: { question, answer, confirmation, completeDraftMessages: messages(show(complete.id)).length },
    }, null, 2));
    console.log("PASS Codex asked about the missing recipient, applied the answer and confirmed the clear draft is ready for approval");
  } else if (legacyRestart) {
    assert.equal(await evaluate('Boolean(document.querySelector("#sheet[open]"))'), false);
    peer = spawn(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2), "--legacy-peer"], {
      windowsHide: true, stdio: ["pipe", "inherit", "inherit"],
    });
    peerExit = new Promise((resolve, reject) => {
      peer.once("error", reject);
      peer.once("exit", code => resolve(code));
    });
    void peerExit.catch(() => {});
    peer.stdin.on("error", () => {});
    await until(() => existsSync(legacyPeerReady), "second Electron process opens the same legacy snapshot");
    assert.notEqual(Number(readFileSync(legacyPeerReady, "utf8")), process.pid);
    const readLegacyCards = () => onBoard(locateBoard(project), store =>
      report.legacyTurns.map(entry => store.card(entry.id)));
    const ids = new Set(report.legacyTurns.map(entry => entry.id));
    for (const [index, card] of readLegacyCards().entries()) {
      const entry = report.legacyTurns[index];
      const old = card.draftDiscussion;
      assert.equal(old.phase, entry.revised || entry.withoutTurnId ? "recovering" : "failed");
      if (entry.revised) assert.equal(old.legacyTurn, undefined);
      if (entry.withoutTurnId) {
        assert.equal(old.request.threadId, entry.threadId);
        assert.equal(old.request.turnId, undefined);
      } else {
        assert.equal(old.request, undefined);
      }
    }
    writeFileSync(legacyGate, "");
    globalThis.draftFixtureWakeRecovery(project);
    const eligible = report.legacyTurns.filter(entry => entry.expectedReplies || entry.mail === "waiting");
    await until(() => readLegacyCards().every((card, index) => {
      const entry = report.legacyTurns[index];
      return eligible.includes(entry) ? !card.draftDiscussion : card.draftDiscussion?.phase === "recovering";
    }), "legacy recovery settles every card with a verified outcome");
    await until(() => {
      const trace = readFileSync(legacyTrace, "utf8").trim().split("\n").map(line => JSON.parse(line));
      return report.legacyTurns.every(entry => entry.ambiguous || trace.some(event => event.threadId === entry.threadId));
    }, "provider checked each unambiguous request");
    assert.equal(await evaluate('Boolean(document.querySelector("#sheet[open]"))'), false);
    peer.stdin.end();
    assert.equal(await peerExit, 0);
    const traceBeforeReopen = readFileSync(legacyTrace, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const current = eligible.find(entry => entry.revised && entry.expectedReplies);
    await evaluate("window.taskboard.menuAction('close-tab')");
    await until(() => evaluate(`window.taskboard.bootstrap().then(frame => frame.board?.project !== ${JSON.stringify(project)})`),
      "legacy board closed");
    await open(project);
    globalThis.draftFixtureWakeRecovery(project);
    await display(current.id);
    await until(() => evaluate(`document.querySelector("#sheet[open] .task-dialogue")?.textContent.includes(${JSON.stringify(readyText)})`),
      "reopened card displays the saved reply");
    const { runtimeEntries } = await import("../src/desktop/board-runtime.ts");
    await until(() => !runtimeEntries(project).some(slot => ids.has(slot.task)),
      "legacy recovery writers released after reopening the board");
    const trace = readFileSync(legacyTrace, "utf8").trim().split("\n").map(line => JSON.parse(line));
    report.legacyRecoveryCounts = readLegacyCards().map((card, index) => {
      const entry = report.legacyTurns[index];
      const replies = messages(card);
      const requestCount = history => history.filter(event => event.id === entry.id && event.method === "turn/start").length;
      const methods = trace.filter(event => event.threadId === entry.threadId).map(event => event.method);
      assert.equal(methods.includes("thread/turns/list"), !entry.ambiguous, entry.label);
      assert.equal(requestCount(traceBeforeReopen), entry.expectedStarts, entry.label);
      assert.equal(requestCount(trace), entry.expectedStarts, entry.label);
      assert.equal(replies.length - entry.owners.length, entry.expectedReplies, entry.label);
      assert.deepEqual(replies.slice(0, entry.owners.length), entry.owners);
      assert.deepEqual(managerMail(card), entry.savedMail);
      if (eligible.includes(entry)) {
        assert.equal(card.draftDiscussion, undefined);
        assert.deepEqual(card.expertTeam, entry.expertTeam);
        if (entry.expectedReplies) {
          const reply = replies.at(-1);
          assert.equal(reply.actor, "agent");
          assert.equal(reply.text, entry.outcome === "completed" && !entry.revised ? "Recovered original question" : readyText);
          if (entry.revised) assert.equal(card.draftConfirmed, true);
        } else {
          assert.equal(card.awaitingAnswer, true);
          assert.equal(card.draftConfirmed, false);
        }
      } else {
        assert.equal(card.draftDiscussion.phase, "recovering");
        if (entry.withoutTurnId) assert.equal(card.draftDiscussion.request.turnId, undefined);
      }
      if (entry.managerReply) assert.equal(card.draftManagerReplyThrough, entry.managerReply);
      if (entry.source === "Electron2D T-0177") {
        assert.deepEqual(methods, ["thread/turns/list", "thread/resume"]);
        check("The anonymized T-0177 export links the historical usage row to the interrupted attempt; one read-only restart applies its result");
      }
      const counts = { scenario: entry.label ?? entry.source, requests: requestCount(trace), replies: replies.length - entry.owners.length,
        savedMail: entry.savedMail.length };
      console.log("Legacy recovery counts " + JSON.stringify(counts));
      return counts;
    });
    check("Two hidden Electron processes recover an old failed draft once with its chat closed and saved owner reply intact");
    check("Already recovering legacy drafts with later edits review the current brief once, with or without the original provider answer");
    check("A terminal legacy attempt without provider history replays once with read-only tools; unconfirmed or unavailable attempts never replay");
    check("Ambiguous usage never binds; the saved manager question and its linked reply survive recovery and reopening without duplicates");
    check("A request without a turn ID stays in recovery with zero new requests and replies while its outcome is unknown");

  } else if (closeRecovery) {
    const { registerRuntime, runtimeEntries } = await import("../src/desktop/board-runtime.ts");
    const startTime = 100_000;
    recoveryClock = startTime;
    const pending = [];
    for (let index = 0; index < 5; index++) {
      const card = cli(["create"], plannedDraft({ title: "Recovery queue card " + (index + 1), execution: settings }));
      const running = cli(["draft-discussion", card.id], { revision: card.revision, phase: "running", checkpoints: true });
      const reference = { threadId: randomUUID(), clientId: randomUUID() };
      cli(["draft-discussion", card.id], {
        revision: running.revision, request: { ...settings, ...reference },
        snapshot: { prompt: "Check the saved request in queue order.", files: [], images: [] },
      });
      const saved = cli(["draft-discussion", card.id], {
        revision: running.revision, phase: "recovering", reason: "unconfirmed",
      });
      pending.push({ card: saved, ...reference });
      if (index < 4) timedRecoveryThreads.add(reference.threadId);
    }
    const threadIds = pending.map(entry => entry.threadId);
    await until(() => {
      const drafts = new Map(globalThis.draftFixtureState(project).drafts);
      return pending.every(({ card }) => drafts.get(card.id) === "recovering");
    }, "five recovering drafts in the board snapshot");
    const pulse = () => {
      recoveryPulse = true;
      try {
        return globalThis.draftFixturePulseRecovery();
      } finally {
        recoveryPulse = false;
      }
    };
    for (const [wave, expected] of [[0, 2], [1, 4]]) {
      assert.equal(pulse(), 1);
      assert.equal(pulse(), 2);
      await until(() => recoveryCalls.filter(call => threadIds.includes(call.threadId)).length === expected,
        "pair of verification RPCs " + (wave + 1));
      recoveryClock = startTime + (wave + 1) * 5_000;
      await until(() => timedRecoveryResults.length === expected && globalThis.draftFixtureState(project).checkingDrafts === 0,
        "pair of verification timeouts " + (wave + 1));
    }
    const [first, second, third, fourth, tail] = pending;
    assert.deepEqual(timedRecoveryResults.map(result => result.threadId).sort(),
      [first.threadId, second.threadId, third.threadId, fourth.threadId].sort());
    assert.ok(timedRecoveryResults.every(result => result.reason === "TimeoutError"));
    const retryTimes = new Map(globalThis.draftFixtureState(project).draftCheckTimes);
    assert.deepEqual(pending.slice(0, 4).map(({ card }) => retryTimes.get(card.id)), [115_000, 115_000, 120_000, 120_000]);
    recoveryClock = 120_000;
    lateAnswers.set(tail.threadId, {
      id: randomUUID(), status: "completed", completedAt: Date.now(), itemsView: "full",
      items: [
        { type: "userMessage", clientId: tail.clientId },
        { type: "agentMessage", phase: "final_answer", text: JSON.stringify({ questions: "", awaitingOwnerAnswer: false }) },
      ],
    });
    assert.equal(pulse(), 1);
    await waitReady(tail.card.id);
    await until(() => globalThis.draftFixtureState(project).checkingDrafts === 0,
      "the late result releases the verification slot before any retry");
    assert.deepEqual(recoveryCalls.filter(call => threadIds.includes(call.threadId)).map(call => call.threadId).sort(),
      [...threadIds].sort());
    assert.equal(messages(show(tail.card.id)).length, 1);
    assert.equal(calls.some(call => pending.some(entry => entry.card.id === call.context.task.id)), false);
    for (const entry of pending.slice(0, 4)) {
      const card = show(entry.card.id);
      assert.equal(card.revision, entry.card.revision);
      assert.equal(card.draftDiscussion.phase, "recovering");
      cli(["draft-discussion", card.id], { revision: card.revision, phase: "failed", reason: "End the timeout fixture." });
    }
    recoveryClock = undefined;
    check("With two slots, four timed-out checks release their slots and the fifth saves its late result once before any retry");

    const closeCandidate = cli(["create"], plannedDraft({ title: "Close during outcome check", execution: settings }));
    const closeWriter = registerRuntime(project, { kind: "task", task: closeCandidate.id });
    assert.ok(closeWriter);
    const beforeClose = cli(["draft-discussion", closeCandidate.id], {
      revision: closeCandidate.revision, phase: "running", checkpoints: true,
    });
    const threadId = randomUUID();
    cli(["draft-discussion", closeCandidate.id], {
      revision: beforeClose.revision, request: { ...settings, clientId: randomUUID(), threadId },
      snapshot: { prompt: "Cancel the check of this saved request.", files: [], images: [] },
    });
    const probe = { entered: false, aborted: undefined };
    closingProbes.set(threadId, probe);
    closeWriter();
    await until(() => probe.entered, "provider verification before project close");
    assert.equal(globalThis.draftFixtureState(project).budget.error.code, "BOARD_CODEX_BUDGET");
    const collectFinished = Promise.withResolvers();
    let collecting = false;
    globalThis.draftFixtureCloseUsage = () => {
      collecting = true;
      return collectFinished.promise;
    };
    const closing = evaluate("window.taskboard.menuAction('close-tab')");
    try {
      await until(() => collecting, "final usage collection starts after aborting the probe");
      assert.equal(globalThis.draftFixtureWakeRecovery(project), 0);
      assert.equal(runtimeEntries(project).some(entry => entry.task === closeCandidate.id), false);
    } finally {
      collectFinished.resolve();
    }
    await closing;
    await until(() => evaluate(`window.taskboard.bootstrap().then(frame => frame.board?.project !== ${JSON.stringify(project)})`),
      "project closed after aborting the verification request");
    assert.equal(runtimeEntries(project).some(entry => entry.task === closeCandidate.id), false);
    assert.equal(probe.aborted?.message, localization.text("ui.the_project_was_closed_ef8bc05a", {}, "ru"));
    const closed = show(closeCandidate.id);
    assert.equal(closed.revision, beforeClose.revision + 1);
    assert.equal(closed.draftDiscussion.phase, "recovering");
    assert.equal(closed.draftDiscussion.request.threadId, threadId);
    assert.equal(messages(closed).length, 0);
    assert.ok(existsSync(join(project, ".tasks", "draft-discussion-inputs", closeCandidate.id, "request.json")));
    check("Recovery starts with an exhausted budget; closing stops new checks and leaves the saved input without a new reply");
    writeFileSync(join(artifacts, "restart-draft-discussion.txt"), [
      "Windows Electron draft discussion (deterministic provider fixture)",
      "Command: node scripts/check-draft-discussion.mjs --artifacts .tasks/qa",
      "Tested HEAD: " + report.head,
      `Platform: ${report.platform}; Electron: ${report.electron}; Chromium: ${report.chromium}; viewport: 1440x900, hidden`,
      "Source representation: UTF-8 working text with CRLF normalized to LF (SHA-256)",
      ...Object.entries(report.sourceHashes).map(([path, hash]) => `${hash}  ${path}`),
      "Windows: runtime passed; Linux/macOS: runtime not run. Shared code uses the existing CLI history and writer registry; packaging unchanged.",
      "Provider boundary: deterministic fixture; --live separately exercises installed Codex.",
      ...report.checks.map(line => "PASS " + line), "",
    ].join("\n"));
  } else if (restart) {
    const { runtimeEntries } = await import("../src/desktop/board-runtime.ts");
    const requestIds = [report.first, report.handoff];
    for (const id of requestIds) {
      await until(() => show(id).draftDiscussion?.phase === "recovering", "saved turn " + id);
      const saved = show(id);
      assert.deepEqual(saved.draftDiscussion.request, report.requests[id]);
      assert.deepEqual(saved.expertTeam, report.expertTeams[id]);
      assert.equal(saved.revision, report.requests[id].revision + 1);
    }
    for (const id of [report.interrupted, report.legacyFailed]) {
      await until(() => show(id).draftDiscussion?.phase === "recovering", "legacy recovery " + id).catch(error => {
        console.error("Legacy recovery state:", show(id).draftDiscussion, globalThis.draftFixtureState(project));
        throw error;
      });
      assert.equal(show(id).draftDiscussion.request, undefined);
    }
    await until(() => recoveryCalls.some(call => call.threadId === report.requests[report.first].threadId),
      "provider received the verification request");
    assert.equal(globalThis.draftFixtureState(project).quota, true);
    assert.equal(show(report.next).draftDiscussion.phase, "queued");
    assert.equal(calls.length, 0);
    await until(() => !runtimeEntries(project).some(entry => requestIds.includes(entry.task)),
      "saved turn checks released their per-card writers");
    assert.equal(calls.some(call => requestIds.includes(call.context.task.id)), false);
    await display(report.first);
    const retryStatus = localization.text("draft_discussion.recovering_unconfirmed", {}, "ru");
    await until(() => evaluate(`[...document.querySelectorAll('#sheet[open] .task-chat .chat-status')]
      .some(status => status.checkVisibility() && status.textContent.includes(${JSON.stringify(retryStatus)}) &&
        status.querySelector('button')?.disabled)`), "visible recovery reason and disabled retry");
    await capture("restart-draft-discussion.png");
    const offerCompletion = id => {
      const request = report.requests[id];
      const text = id === report.first ? JSON.stringify({ questions: "", awaitingOwnerAnswer: false }) :
        JSON.stringify({ text: readyText, awaitingAnswer: false, awaitingOwnerAnswer: false });
      lateAnswers.set(request.threadId, { id: request.turnId, status: "completed", completedAt: Date.now(), itemsView: "full",
        items: [
          { type: "userMessage", clientId: request.clientId },
          { type: "agentMessage", phase: "final_answer", text },
        ] });
    };
    offerCompletion(report.first);
    await until(() => !show(report.first).draftDiscussion, "saved first discussion applied");
    const waiting = show(report.first);
    assert.equal(waiting.awaitingAnswer, true);
    assert.equal(waiting.draftConfirmed, false);
    assert.equal(waiting.awaitingOwnerAnswer, false);
    assert.equal(messages(waiting).at(-1).text, localization.text("task_question.waiting_for_manager", {}, "ru"));
    assert.equal(questions(waiting).length, 1);
    const [question] = questions(waiting);
    assert.equal(waiting.history[question - 1].text, restartManagerQuestion);
    assert.equal(globalThis.draftFixtureState(project).quota, true);
    assert.equal(show(report.next).draftDiscussion.phase, "queued");
    check("The restored phase, waiting message and completed result are available with the provider quota exhausted");

    globalThis.draftFixtureLimits({ quota: false, budget: true });
    assert.equal(globalThis.draftFixtureState(project).budget.error.code, "BOARD_CODEX_BUDGET");
    offerCompletion(report.handoff);
    await until(async () => (await watchCard(report.notStarted))?.draftDiscussion?.phase === "recovering",
      "undispatched request survives restart");
    const preserved = show(report.notStarted);
    const edited = cli(["update", preserved.id], { revision: preserved.revision, description: "Use the updated brief." });
    assert.equal(edited.description, "Use the updated brief.");
    assert.deepEqual(edited.draftDiscussion.request, preserved.draftDiscussion.request);
    const immutable = join(project, ".tasks", "draft-discussion-inputs", preserved.id);
    const savedManifest = readFileSync(join(immutable, "request.json"), "utf8");
    assert.equal(savedManifest, report.unsentInput.manifest);
    const savedInput = JSON.parse(savedManifest);
    assert.equal(savedInput.clientId, report.unsentInput.clientId);
    assert.equal(savedInput.prompt, report.unsentInput.prompt);
    assert.equal(readFileSync(join(immutable, savedInput.files[0].file), "utf8"), report.unsentInput.bytes);
    assert.equal(calls.length, 0);
    check("The original prompt and attachment bytes survive a restart, changes to the original file and a card edit");

    const emptyReference = preserved.draftDiscussion.request;
    verifiedEmpty.add(emptyReference.threadId);
    await waitReady(report.handoff, 3);
    for (const id of requestIds) {
      assert.equal(existsSync(join(project, ".tasks", "draft-discussion-inputs", id)), false);
    }
    await until(async () => (await watchCard(report.notStarted))?.draftDiscussion?.phase === "queued",
      "confirmed undispatched request returns to the queue under a budget limit");
    assert.equal(globalThis.draftFixtureState(project).budget.error.code, "BOARD_CODEX_BUDGET");
    assert.equal(show(report.next).draftDiscussion.phase, "queued");
    assert.equal(calls.length, 0);
    assert.equal(existsSync(immutable), false);
    check("An exhausted budget allows verification and result application while new turns still wait");
    globalThis.draftFixtureLimits({ quota: false, budget: false });
    for (const id of [report.next, report.notStarted]) {
      await waitReady(id);
      console.log("Queue resumed after removing launch limits: " + id);
    }
    assert.ok(recoveryCalls.some(call => call.method === "thread/resume" && call.threadId === emptyReference.threadId));
    const retries = calls.filter(call => call.context.task.id === report.notStarted);
    assert.equal(retries.length, 1);
    const emptyHistoryCycle = ["list: thread not loaded", "resume: idle", "list: empty", "list: empty"];
    assert.ok(emptyHistoryTrace.length >= emptyHistoryCycle.length);
    for (let offset = 0; offset < emptyHistoryTrace.length; offset += emptyHistoryCycle.length) {
      assert.deepEqual(emptyHistoryTrace.slice(offset, offset + emptyHistoryCycle.length), emptyHistoryCycle);
    }
    check("An unloaded thread is resumed, its empty history is confirmed, and the queued draft starts once");
    assert.equal(retries[0].context.task.description, "Use the updated brief.");
    assert.equal(calls.some(call => requestIds.includes(call.context.task.id)), false);
    const manager = cli(["expert-message", report.first], {
      actor: "manager", to: report.first, replyTo: question, text: restartManagerAnswer,
    });
    await until(async () => {
      const card = await watchCard(report.first);
      assert.notEqual(card?.draftDiscussion?.phase, "failed", card?.draftDiscussion?.reason);
      return card?.awaitingAnswer === false && !card.draftDiscussion;
    }, "continued discussion consumes the linked manager reply");
    await waitReady(report.first, 2);
    const continued = show(report.first);
    assert.equal(continued.draftConfirmed, true);
    assert.equal(continued.draftManagerReplyThrough, manager.sequence);
    assert.deepEqual(questions(continued), [question]);
    assert.deepEqual(calls.filter(call => call.context.task.id === report.first).map(call => call.mode), ["handoff"]);
    check("A recovered empty first reply keeps the saved manager question open; one answer continues the draft without sending the question again");
    const savedHandoff = show(report.handoff);
    assert.deepEqual(messages(savedHandoff).slice(0, -1), report.handoffMessages);
    assert.equal(savedHandoff.draftManagerReplyThrough, report.requests[report.handoff].managerReply);
    assert.equal(savedHandoff.history[report.requests[report.handoff].managerReply - 1].text, "Use the owner answer.");
    assert.deepEqual(savedHandoff.expertTeam, report.expertTeams[report.handoff]);
    assert.equal(cli(["chat", report.handoff], {
      revision: report.requests[report.handoff].revision, draftDiscussion: true, draftRequestId: report.requests[report.handoff].clientId,
      actor: "agent", text: readyText,
    }, project, "CHAT_CHANGED"), undefined);
    check("Two Electron processes preserve accepted first and manager-handoff requests, revisions, assignments and answers");
    check("Unknown outcome leaves the reason and disabled retry visible, frees the slot, and admits the next card without another start");
    check("Late completion is saved once. A verified empty provider thread returns the card to the queue for one start");
    check("Legacy running and previously interrupted failed records without a turn do not replay");

    for (const failAgain of [true, false]) {
      const { id } = cli(["create"], plannedDraft({ title: "Provider inactive", execution: settings }));
      await until(async () => (await watchCard(id))?.draftDiscussion?.phase === "failed" &&
        !runtimeEntries(project).some(entry => entry.task === id), "confirmed failure in the board with no writer");
      await until(async () => {
        await display(id);
        return evaluate("Boolean(document.querySelector('#sheet[open] .task-chat .chat-status button:enabled'))");
      }, "retry visible for the confirmed failure");
      const attemptCount = () => calls.filter(call => call.context.task.id === id).length;
      assert.equal(attemptCount(), 1);
      const staleFailure = await watchCard(id);
      assert.equal(staleFailure.draftDiscussion.phase, "failed");
      failProvider = failAgain;
      const retryRevision = await retry(id);
      assert.equal(readyAt(staleFailure, retryRevision), false);
      if (failAgain) {
        await assert.rejects(waitReady(id, 1, retryRevision), /Fixture provider unavailable/);
        assert.equal(show(id).draftDiscussion?.phase, "failed");
      } else {
        await waitReady(id, 1, retryRevision);
      }
      assert.equal(attemptCount(), 2);
    }
    check("Each explicit retry ignores the old failure and reports the second provider outcome");

    globalThis.draftFixtureLimits({ quota: true, budget: false });
    const timedOut = cli(["create"], plannedDraft({ title: "Recover a timed-out draft", execution: settings }));
    const transition = (phase, fields = {}) => cli(["draft-discussion", timedOut.id], {
      revision: show(timedOut.id).revision, phase, ...fields,
    });
    transition("running", { checkpoints: true });
    const threadId = randomUUID();
    const clientId = randomUUID();
    const turnId = randomUUID();
    cli(["draft-discussion", timedOut.id], {
      revision: show(timedOut.id).revision,
      request: { threadId, clientId, model: settings.model, effort: settings.effort },
      snapshot: { prompt: "Review the saved draft.", files: [], images: [] },
    });
    cli(["draft-discussion", timedOut.id], { clientId, turnId });
    transition("recovering", { reason: "Codex did not respond in time. (tool)" });
    const timedOutCalls = () => calls.filter(call => call.context.task.id === timedOut.id);
    await until(() => recoveryCalls.some(call => call.threadId === threadId), "timed-out turn is checked");
    assert.equal(show(timedOut.id).draftDiscussion.phase, "recovering");
    assert.equal(timedOutCalls().length, 0);
    lateAnswers.set(threadId, {
      id: turnId, status: "interrupted", completedAt: Date.now(), itemsView: "full",
      items: [{ type: "userMessage", clientId }],
    });
    await until(() => show(timedOut.id).draftDiscussion?.timeoutReplay === true, "confirmed timeout retry queued");
    assert.equal(timedOutCalls().length, 0);
    globalThis.draftFixtureLimits({ quota: false, budget: false });
    await waitReady(timedOut.id);
    assert.equal(timedOutCalls().length, 1);
    assert.deepEqual(show(timedOut.id).expertTeam, timedOut.expertTeam);
    assert.deepEqual(timedOutCalls()[0].context.task.expertTeam, timedOut.expertTeam);
    check("An unknown timed-out draft waits for confirmation and then starts once with its saved plans");

    await verifyCrashedDrafts();

    if (report.ui) {
      await waitReady(report.ui);
      await display(report.ui);
      await readyDialogue();
      assert.deepEqual(messages(show(report.ui)), report.readyMessages);
      await display(report.question);
      assert.match(await evaluate("document.querySelector('.task-dialogue').textContent"), /Which viewport is required\?/);
      assert.equal(messages(show(report.question)).length, 3);
      assert.deepEqual(messages(show(report.question)), report.questionMessages);
      assert.equal(show(report.question).status, "draft");
      assert.equal(show(report.question).git, undefined);
      check("Restart retains previously ready cards, saved answers and original timestamps");
    }
  } else if (crashOnly) {
    await verifyCrashedDrafts();
  } else if (revisionOnly) {
    const { runtimeEntries } = await import("../src/desktop/board-runtime.ts");
    await evaluate("window.taskboard.menuAction('new-window')");
    const other = BrowserWindow.getAllWindows().find(candidate => candidate.id !== window.id);
    assert.ok(other);
    const evaluateOther = code => other.webContents.executeJavaScript(code);
    await until(() => evaluateOther("Boolean(window.taskboard)"), "second renderer");
    await open(project, evaluateOther);
    await verifyRevision(evaluateOther, runtimeEntries);
  } else {
    const { registerRuntime, runtimeEntries } = await import("../src/desktop/board-runtime.ts");
    slot = registerRuntime(project, { kind: "slot", role: "executor", task: "T-9999" });
    assert.ok(slot);
    const missingPlan = await evaluate(`window.taskboard.command("create", undefined, {
      title: "Unplanned desktop draft", description: "Verify the creation guard.", criteria: ["The draft is rejected"]
    })`);
    assert.equal(missingPlan.error?.code, "EXPERT_PLAN_REQUIRED", JSON.stringify(missingPlan));
    check("Desktop creation rejects an agent draft without an expert plan");
    const response = await evaluate(`window.taskboard.command("create", undefined, ${JSON.stringify(plannedDraft({
      title: "Document the screenshot viewport",
      description: "Add one sentence to README.md stating that desktop screenshots use a 1280 × 800 viewport.",
      criteria: ["README.md names the 1280 × 800 desktop screenshot viewport."],
    }))})`);
    assert.equal(response.ok, true, JSON.stringify(response));
    report.ui = response.data.id;
    await waitReady(report.ui);
    await display(report.ui);
    await reopen(report.ui);
    await readyDialogue();
    await capture("draft-ready-chat.png");
    report.readyMessages = messages(show(report.ui));
    assert.deepEqual(calls[0].configured, { model: "gpt-6.1-sol", effort: "medium" });
    check("Desktop creation saves one readiness message with time with the executor pool occupied and retains it after reopening");
    if (creationOnly) {
      await open(manual);
      const personal = await evaluate(`window.taskboard.command("create", undefined, {
        title: "Personal desktop task", actor: "user"
      })`);
      assert.equal(personal.ok, true, JSON.stringify(personal));
      const saved = cli(["show", personal.data.id], undefined, manual);
      assert.equal(saved.expertTeam, undefined);
      assert.equal(saved.draftDiscussion, undefined);
      check("Desktop creation persists a personal task without an expert plan");
      writeFileSync(evidence, JSON.stringify(report, null, 2));
      return;
    }

    const startMessage = (id, text, run = evaluate) => run(`window.taskboard.chatSend(
      ${JSON.stringify(id)}, ${JSON.stringify({ ...settings, text, files: [] })})`);
    const retryMessage = task => evaluate(`window.taskboard.chatSend(${JSON.stringify(task.id)}, ${JSON.stringify({
      ...settings, text: "", files: [], retryAt: task.history.findLastIndex(event => event.chat),
    })})`);
    const say = async (id, text, run) => {
      const reply = await startMessage(id, text, run);
      assert.equal(reply.result.ok, true, JSON.stringify(reply));
    };
    // Leave a new draft with no chat history, ready for a user's first message.
    const ordinary = cli(["create"], plannedDraft({ title: "Provider inactive", execution: settings }));
    await until(() => show(ordinary.id).draftDiscussion?.phase === "failed", "new draft before ordinary chat");
    await until(() => !runtimeEntries(project).some(entry => entry.task === ordinary.id), "initial writer released");
    await say(ordinary.id, "First message");
    await say(ordinary.id, "Follow-up");
    assert.deepEqual(messages(show(ordinary.id)).map(event => event.actor), ["user", "agent", "user", "agent"]);
    assert.equal(runtimeEntries(project).filter(entry => entry.kind === "slot").length, 1);
    assert.equal(show(ordinary.id).status, "draft");
    check("First message and follow-up get one reply each with the executor pool occupied");

    await display(ordinary.id);
    await evaluate(`{
      const input = document.querySelector("#task-chat-input");
      input.value = "Fail once";
      input.dispatchEvent(new Event("input"));
      input.form.requestSubmit();
    }`);
    await until(() => evaluate(`document.querySelector(".chat-retry-reply")?.disabled === false &&
      [...document.querySelectorAll(".chat-status:not([hidden])")]
        .some(status => status.textContent === "Fixture provider unavailable")`), "saved-message retry");
    const unanswered = show(ordinary.id);
    assert.equal(messages(unanswered).at(-1).text, "Fail once");
    await capture("task-chat-retry.png");
    const pendingFile = join(project, ".tasks", "pending", ordinary.id + ".json");
    const callsBeforePending = calls.length;
    writeFileSync(pendingFile, JSON.stringify({ action: "start", revision: unanswered.revision }));
    try {
      assert.equal((await startMessage(ordinary.id, "New while pending")).result.error?.code, "PENDING_OPERATION");
      assert.equal((await retryMessage(unanswered)).result.error?.code, "PENDING_OPERATION");
      assert.equal(calls.length, callsBeforePending);
      assert.deepEqual(show(ordinary.id), unanswered);
      assert.equal(runtimeEntries(project).some(entry => entry.task === ordinary.id), false);
    } finally { unlinkSync(pendingFile); }
    check("A pending Git operation blocks both send and retry before a provider call");
    try {
      await until(async () => {
        if (messages(show(ordinary.id)).length === 6) return true;
        await evaluate("document.querySelector('.chat-retry-reply:not([hidden]):enabled')?.click()");
        return false;
      }, "visible retry of the saved message");
    } catch (error) {
      throw new Error(error.message + ": " + await evaluate(
        "document.querySelector('.chat-status:not([hidden])')?.textContent"));
    }
    assert.deepEqual(messages(show(ordinary.id)).slice(-2).map(event => [event.actor, event.text]),
      [["user", "Fail once"], ["agent", "User answer recorded: Fail once"]]);
    await until(() => !runtimeEntries(project).some(entry => entry.task === ordinary.id), "writer released after retry");
    check("The visible retry answers the saved message without appending it again");

    await evaluate("window.taskboard.menuAction('new-window')");
    const other = BrowserWindow.getAllWindows().find(candidate => candidate.id !== window.id);
    assert.ok(other);
    const evaluateOther = code => other.webContents.executeJavaScript(code);
    await until(() => evaluateOther("Boolean(window.taskboard)"), "second renderer");
    await open(project, evaluateOther);
    const pending = startMessage(ordinary.id, "Wait for stop");
    await until(() => stopGate, "ordinary provider is running");
    const beforeConflict = show(ordinary.id);
    const conflict = await startMessage(ordinary.id, "Competing message", evaluateOther);
    assert.equal(conflict.saved, false);
    assert.equal(conflict.result.error.code, "CHAT_BUSY");
    assert.equal(runtimeEntries(project).filter(entry => entry.kind === "task" && entry.task === ordinary.id).length, 1);
    assert.deepEqual(show(ordinary.id), beforeConflict);
    assert.equal((await evaluate(`window.taskboard.chatStop(${JSON.stringify(ordinary.id)})`)).ok, true);
    assert.equal((await pending).result.ok, true);
    assert.equal(messages(show(ordinary.id)).length, 7);
    await say(ordinary.id, "Competing message", evaluateOther);
    assert.deepEqual(messages(show(ordinary.id)).slice(-3).map(event => event.text),
      ["Wait for stop", "Competing message", "User answer recorded: Competing message"]);
    assert.equal(show(ordinary.id).status, "draft");
    assert.equal(show(ordinary.id).git, undefined);
    assert.equal(runtimeEntries(project).some(entry => entry.task === ordinary.id), false);
    check("The second window is rejected while one writer is active and can send after stopping it");

    cli(["chat", ordinary.id], { ...settings, text: "Unanswered before archive" });
    cli(["cancel", ordinary.id], { reason: "Archive fixture" });
    cli(["settings"], { archiveAfterDays: 0 });
    assert.ok(cli(["archive", "sweep"]).archived.includes(ordinary.id));
    await until(() => evaluate(`window.taskboard.bootstrap().then(f =>
      f.board.archived.some(card => card.id === ${JSON.stringify(ordinary.id)}))`), "archived card on desktop");
    await display(ordinary.id);
    await until(() => evaluate(`document.querySelector(".task-chat")?.textContent.includes("Unanswered before archive") &&
      document.querySelector(".chat-retry-reply")?.hidden`), "archived message without retry control");
    const archived = show(ordinary.id);
    const callsBeforeArchive = calls.length;
    assert.equal((await startMessage(ordinary.id, "New in archive")).result.error?.code, "TASK_NOT_FOUND");
    assert.equal((await retryMessage(archived)).result.error?.code, "TASK_NOT_FOUND");
    assert.equal(calls.length, callsBeforeArchive);
    assert.deepEqual(show(ordinary.id), archived);
    assert.equal(runtimeEntries(project).some(entry => entry.task === ordinary.id), false);
    check("Archived chat stays readable, hides retry, and rejects direct send and retry before the provider");

    const { boardActions } = await import("../src/desktop/board-actions.ts");
    const never = () => assert.fail("Unrelated manager action");
    const manager = boardActions(project, [], [], new AbortController().signal, never, () => undefined,
      () => false, never, never, undefined, never);
    const created = await manager("task_create", plannedFields({ title: "Created by manager", tags: ["Draft discussion"] }));
    assert.equal(created.ok, true, JSON.stringify(created));
    await waitReady(created.data.id);
    await evaluateOther(`showTask(${JSON.stringify(created.data.id)})`);
    await until(() => evaluateOther("document.querySelector('.task-dialogue')?.querySelectorAll('.chat-entry').length === 1"),
      "second window readiness");
    assert.equal(calls.filter(call => call.context.task.id === created.data.id).length, 1);
    check("Manager creation reviews the draft once and the second window shows one readiness message");

    const original = join(scratch, "file.txt"), linked = join(scratch, "linked.txt"), changed = join(scratch, "changed.txt");
    const image = join(scratch, "image.png");
    writeFileSync(original, "copied contents"); writeFileSync(linked, "linked contents"); writeFileSync(changed, "old");
    const imageBytes = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=";
    writeFileSync(image, Buffer.from(imageBytes, "base64"));
    mutableSources = [linked, image];
    const before = calls.length;
    const draft = cli(["create"], plannedDraft({ title: "CLI with attachments",
      description: "Capture the desktop board at the viewport selected by the owner.",
      criteria: ["The capture uses the owner's viewport."], dependencies: [created.data.id], execution: settings,
      attachmentSources: [{ path: original, name: "same.txt" }, { path: linked, name: "same.txt", link: true },
        { path: changed, link: true }, { path: image }, { path: image, link: true }] }));
    writeFileSync(changed, "changed contents of different length");
    await waitReply(draft.id);
    report.question = draft.id;
    const input = calls[before];
    assert.equal(input.mode, "initial");
    assert.deepEqual(input.configured, settings);
    assert.deepEqual(input.documents, ["copied contents", "linked contents"]);
    assert.deepEqual(input.images, [imageBytes, imageBytes]);
    assert.ok(input.context.attachments.filter(file => file.linked).every(file => !mutableSources.includes(file.path) && !file.link));
    assert.equal(new Set(input.context.attachments.map(file => file.id)).size, 5);
    assert.equal(input.context.attachments.filter(file => file.error).length, 1);
    assert.equal(input.context.attachments.find(file => file.error).name, "changed.txt");
    assert.equal(input.context.dependencyContext[0].title, "Created by manager");
    await display(draft.id);
    await reopen(draft.id);
    await until(() => evaluate("document.querySelector('.task-chat').textContent.includes('Which viewport is required?')"), "persisted question");
    await capture("draft-with-question.png");
    const answer = await evaluate(`window.taskboard.chatSend(${JSON.stringify(draft.id)}, {
      model: "fixture-sol", effort: "high", text: "1280 pixels", files: []
    })`);
    assert.equal(answer.result.ok, true, JSON.stringify(answer));
    assert.deepEqual(messages(show(draft.id)).map(event => event.text),
      ["Which viewport is required?", "1280 pixels", readyText]);
    assert.equal(show(draft.id).awaitingAnswer, false);
    assert.equal(calls.at(-1).context.history.some(event => event.text === "Which viewport is required?"), true);
    assert.deepEqual(calls.at(-1).context.attachments.filter(file => file.error).map(file => file.name),
      ["same.txt", "changed.txt", "image.png"]);
    await until(() => evaluate(`document.querySelector('.task-chat')?.textContent.includes(${JSON.stringify(readyText)})`), "visible follow-up");
    await reopen(draft.id);
    await capture("draft-question-chat.png");
    report.questionMessages = messages(show(draft.id));
    check("CLI passes distinct same-name files and stable linked text/image snapshots despite edits at the provider boundary; the next turn reports changed sources");

    const partial = cli(["create"], plannedDraft({ title: "Partial answer", execution: settings }));
    await waitReply(partial.id);
    await until(() => !runtimeEntries(project).some(entry => entry.task === partial.id), "partial draft writer released");
    assert.equal(show(partial.id).awaitingAnswer, true);
    await say(partial.id, "CSV");
    assert.equal(show(partial.id).awaitingAnswer, true);
    assert.equal(messages(show(partial.id)).at(-1).text, "Which destination is required?");
    const failedClarification = await startMessage(partial.id, "Fail clarification");
    assert.equal(failedClarification.result.error.code, "CHAT_FAILED");
    assert.equal(show(partial.id).awaitingAnswer, true);
    assert.equal(messages(show(partial.id)).some(event => event.text === readyText), false);
    await say(partial.id, "Save it in exports.");
    assert.equal(show(partial.id).awaitingAnswer, false);
    assert.equal(messages(show(partial.id)).at(-1).text, readyText);
    assert.equal(show(partial.id).status, "draft");
    check("Partial answers and failed clarification keep the question open without readiness; sufficient clarification confirms readiness");

    await verifyRevision(evaluateOther, runtimeEntries);

    const busy = cli(["create"], plannedDraft({ title: "Writer occupied", execution: settings }));
    writer = registerRuntime(project, { kind: "task", task: busy.id });
    assert.ok(writer);
    await delay(2000);
    assert.equal(show(busy.id).draftDiscussion?.phase, "queued");
    writer(); writer = undefined;
    await waitReady(busy.id);
    check("The shared writer keeps a draft queued until released");
    const count = calls.length;
    cli(["create"], plannedDraft({ title: "Invalid creation", attachmentSources: [{ path: join(scratch, "missing") }] }), project, "IO_ERROR");
    await open(manual);
    const personal = cli(["create"], { actor: "user", title: "Personal card" }, manual);
    await delay(1600);
    assert.equal(personal.draftDiscussion, undefined);
    assert.equal(calls.length, count);
    assert.equal(existsSync(join(project, ".worktrees")), false);
    assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), "Use the project fixture.");
    check("Failed create and personal board schedule no review, and project/worktree contents stay untouched");

    await until(() => !readdirSync(staging).some(name => name.startsWith("ai-taskboard-chat-")), "staging cleanup");
    await open(project);
    await prepareRestart(runtimeEntries);
    check("Transient chat staging is cleaned");
  }
  if (!legacyPeer && !live && !(approvalOnly && restart)) {
    const paths = ["src/desktop/main.ts", "src/desktop/codex-chat.ts", "src/desktop/codex-queued-turn.ts", "src/desktop/chat-actions.ts", "src/desktop/board-actions.ts",
      "src/desktop/board-backups.ts",
      "src/cli/archive.ts", "src/cli/main.ts", "src/cli/expert-team.ts",
      "src/cli/model.ts", "src/cli/storage.ts", "src/cli/tasks.ts", "src/desktop/renderer.js", "src/desktop/chat.js",
      "src/cli/legacy-draft-discussion.ts", "src/cli/token-usage.ts",
      "src/desktop/locales/ru.json", "src/desktop/locales/en.json", "src/desktop/preload.cjs", "scripts/check-draft-discussion.mjs",
      "scripts/electron-check.mjs", "tests/fixtures/planned-draft.ts"];
    if (defaultRun) paths.push("tests/fixtures/electron2d-t0177-pre-retry.json");
    report.sourceHashes = Object.fromEntries(paths.map(path => {
      const source = readFileSync(new URL("../" + path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
      return [path, createHash("sha256").update(source).digest("hex")];
    }));
    report.head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", windowsHide: true,
    }).trim();
    writeFileSync(evidence, JSON.stringify(report, null, 2));
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (peer?.exitCode === null && peer.signalCode === null) {
    peer.kill();
    await peerExit.catch(() => {});
  }
  // The interrupted fixture intentionally has no surviving writer after process exit.
  if (process.exitCode) writer?.();
  slot?.();
  legacyManager?.();
  if (live && !clarificationComparison && !process.exitCode) app.quit();
  else {
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    app.exit(process.exitCode ?? 0);
  }
}
})();
