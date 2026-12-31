import { writeBlocker } from "../src/cli/write-plan.ts";
import { activeManagerGoal, managerGoalState } from "../src/cli/manager-goal.ts";
import localization from "../src/desktop/localization.cjs";
import { activeRunSummary } from "../src/desktop/active-runs.ts";
import { acceptanceActivity, duringAcceptance } from "../src/desktop/cli.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { initializeBoard, BoardStore } from "../src/cli/storage.ts";
import { readBoardProjectRules, writeBoardProjectRules } from "../src/cli/board-agents.ts";
import { readTask } from "../src/cli/archive.ts";
import { sendTeamMessage } from "../src/cli/expert-team.ts";
import { incompleteDraftReply } from "../src/cli/legacy-draft-discussion.ts";
import { draftManagerQuestion, draftManagerReply, linkedDraftManagerReply } from "../src/cli/task-messages.ts";
import { codexThreadPattern, record } from "../src/cli/model.ts";
import { callCli } from "../src/desktop/cli.ts";
import { CodexResponseTimeout, type replyToTask } from "../src/desktop/codex-chat.ts";
import { findQueuedTurn } from "../src/desktop/codex-queued-turn.ts";
import { stripTypeScriptTypes } from "node:module";
import { basename, extname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { serialize } from "node:v8";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { TaskboardError, reviewsAcceptanceRepair, taskReviewMode, taskReviewModeVersion, usesIndependentReviewer, type RunActivity } from "../src/cli/model.ts";
import { projectLabels } from "../src/desktop/project-tabs.ts";
import { createAgentSlots } from "../src/desktop/agent-limits.ts";
import type { RuntimeEntry } from "../src/desktop/board-runtime.ts";
import { matchesQueuedExecutor } from "../src/desktop/board-runtime.ts";
import { reviewModeConfirmation, reviewModeQuestion, taskChatActions } from "../src/desktop/chat-actions.ts";
import { CodexModelUnavailable, CodexQuotaExceeded, CodexRpcRejection, dailyBudgetInterruption, DesktopRestartInterruption, ProjectClosed } from "../src/desktop/codex-rpc.ts";
import { launchableTasks, needsExpertReassessment, nextReadyTask } from "../src/desktop/auto-queue.ts";
import { pendingReviewApprovals } from "../src/desktop/automation-delivery.ts";

const source = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
const names = new Set([
  "legacyInterruptedDiscussion", "savedDraftManagerQuestion", "draftDiscussionReplyText",
  "scheduleLimitChat", "limitChatRetries", "maxRestoredDraftDiscussions", "restoredLimitChats",
  "scheduleAgentWork", "schedulingAgentWork", "queuedRecoveryDelay", "projectClosing", "restartQuiescing",
  "activeAgents", "stopChat", "beginOperation", "projectOperations", "closingProjects", "frame", "send", "notifyRunChange", "sendChat", "saveTaskTokenUsage", "windowStates", "chatRuns", "replyingTasks",
  "launchingTasks", "runningTasks", "runActivityByTask", "imageExtensions", "imageTypes", "recentBoards", "russian", "theme",
  "discussionActivityByTask", "publishDiscussionActivity",
  "managerQuestion", "executorLimit",
  "returnTaskToDraft", "returningDrafts", "reviewOperations", "managerReviewOperations", "taskOperations", "steeringOperations",
  "releaseBoardUsage", "boardUsage", "budgetPublications", "interruptedForLimit", "dailyBudgetFailure",
  "reviewRetryFor", "reviewRetryBinding",
  "canScheduleAutoReview", "autoReviewTab", "availableReviewSlots", "readyReviews", "reviewAttempt",
  "scheduleAutoBoard", "autoBoards", "autoBoardState", "managerNoticeKey", "planNoticeKey",
  "expertReassessmentRetryDelay", "nextDeferredExecutor", "launchDeferredExecutor",
]);
// Exercise the main-process lifecycle without starting Electron or a real provider.
const activitySource = parsed.statements.filter(node => {
  if (ts.isFunctionDeclaration(node)) return node.name && names.has(node.name.text);
  return ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration =>
    ts.isIdentifier(declaration.name) && names.has(declaration.name.text));
}).map(node => node.getText(parsed)).join("\n");

function fixture(options: {
  draft?: {
    reply: (...args: Parameters<typeof replyToTask>) => Promise<unknown>;
    read: Function;
  };
  discussion?: (settings: object, onControl: Function) => Promise<{ text: string }>;
  upload?: boolean;
  writeFailure?: boolean;
  attachmentFailure?: boolean;
  saveReplyFailure?: boolean;
  controlled?: boolean;
  steerFailure?: Error;
  stopFailure?: boolean;
  correction?: boolean;
  returnFailure?: boolean;
  manual?: boolean;
  beforeMessageWrite?: (text?: string) => Promise<void>;
} = {}) {
  const task = createTask("T-0001", { actor: "user", title: "Discussion" });
  task.status = "review";
  task.history.push({ at: new Date().toISOString(), actor: "user", action: "comment", text: "Discuss", chat: { model: "test", effort: "low", files: [] } });
  const response = Promise.withResolvers<{ text: string } | { interrupted: true }>();
  const delivered: string[] = [];
  const deliveredImages: string[][] = [];
  const removed: string[] = [];
  const created: string[] = [];
  const scheduled: boolean[] = [];
  const writes: { actor?: string; replyTo?: number }[] = [];
  const started = Promise.withResolvers<void>();
  let action: (name: string, args: unknown) => Promise<any>;
  let publish: (items: RunActivity[]) => void;
  const corrections: string[] = [];
  const slots = createAgentSlots();
  const claimedWriters = new Set<string>();
  const sharedRuns = new Map<string, RuntimeEntry[]>();
  const savedRuns = new Map<string, RuntimeEntry[]>();
  const subscriptions = new Map();
  const launches: number[] = [];
  const runtime = runInNewContext(stripTypeScriptTypes(activitySource.replace("function scheduleAgentWork() {", "function scheduleAgentWork() { if (!subscriptions.size) { noteSchedule(); return; }")) +
    `\n({ sendChat, stopChat, returnTaskToDraft, activeAgents, frame, windowStates, runningTasks, launchingTasks,
      notifyRunChange, chatRuns, replyingTasks, taskOperations, projectOperations, scheduleAgentWork, scheduleLimitChat, limitChatRetries })`, {
    process: { pid: process.pid },
    incompleteDraftReply, draftManagerQuestion, draftManagerReply, linkedDraftManagerReply, codexThreadPattern,
    taskAgentSettings: () => ({ model: "test", effort: "low" }),
    rememberTaskCodexThread: () => {},
    CodexResponseTimeout, readDraftDiscussion: options.draft?.read,
    currentActiveGoal: activeManagerGoal,
    readAutoBoardVersion: async () => undefined,
    currentManagerGoal: managerGoalState,
    reviewsAcceptanceRepair, taskReviewMode, taskReviewModeVersion, usesIndependentReviewer,
    reviewModeConfirmation, reviewModeQuestion,
    CodexQuotaExceeded, CodexRpcRejection, dailyBudgetInterruption, DesktopRestartInterruption, ProjectClosed, serialize, isDeepStrictEqual,
    taskQuotaProvider: () => "Codex",
    codexApiMode: true,
    quotaWait: undefined,
    quotaPlanStatus: { Codex: undefined, Kimi: undefined },
    quotaPlanPaused: () => false,
    managerQuotaPaused: () => false,
    quotaInterruption: new Error("Fixture quota pause"), refreshQuota: async () => [], quotaPlanSettings: () => ({ enabled: false }),
    boardCodexBudget: () => undefined, boardBudgetFailure: () => undefined, commonCodexBalance: () => undefined,
    saveDailyUsage: () => {},
    usageWriter: (_project: string, write: unknown) => write,
    clearTimeout,
    applicationUpdates: { installing: false },
    ownerNotifications: undefined, closeToTray: false,
    agentSlots: {
      ...slots,
      claim(project: string, task: string) {
        const key = project + "\0" + task;
        if (claimedWriters.has(key)) return;
        claimedWriters.add(key);
        return Object.assign(() => {
          claimedWriters.delete(key);
        }, { run: <T>(callback: () => T) => callback() });
      },
      entries: (project: string) => sharedRuns.get(project) ?? [],
    },
    acceptanceActivity,
    registerRuntime: () => () => {}, matchesQueuedExecutor, activeRunSummary, basename, extname, join, performance, projectLabels, AbortController, AbortSignal, wait, subscriptions,
    isManual: () => options.manual, runtimeLocation: (project: string) => project, readBoardSettings: () => ({}),
    runtimeEntries: (project: string) => savedRuns.get(project) ?? sharedRuns.get(project) ?? [],
    noteSchedule: () => scheduled.push(true), setImmediate: (callback: () => void) => callback(), reserveAgent: slots.acquire,
    scheduleAutoReview: () => {}, scheduleDraftDiscussions: () => {}, scheduleDraftDiscussionChecks: () => {},
    CodexModelUnavailable,
    writeBlocker, launchableTasks, needsExpertReassessment, nextReadyTask, pendingReviewApprovals,
    boardGoalResumes: new Map(),
    broadcastBoardChat: (_project: string, _type: string, { error }: { error: string }) => assert.fail(error),
    executorBusy: (project: string, id: string) => runtime.chatRuns.has(project + "\0" + id),
    launchTask: async () => {
      launches.push(task.revision);
      task.discussionReturn = undefined;
      return { ok: true };
    },
    boardRequests: new Map(), boardWorkRequests: new Map(), backgroundManagerRequests: new Map(), boardUnread: () => [], projectIdentity: (path: string) => path,
    app: { getPath: () => "profile" }, managerAccess: () => "auto",
    t: (key: string, parameters = {}) => localization.text(key, parameters, "en"), localization,
    createAttachmentScratch: async () => {
      const directory = created.length ? `scratch/chat-${created.length}` : "scratch/chat";
      created.push(directory);
      return directory;
    },
    removeAttachmentScratch: async (_profile: string, path: string) => { removed.push(path); },
    writeFile: async () => {},
    Buffer,
    cliFailure: (code: string, message: string) => ({ ok: false, error: { code, message } }),
    taskChatActions: (project: string, card: typeof task, text: string, changed: () => void, callback: any) =>
      taskChatActions(project, structuredClone(card), text, changed, callback),
    maxAttachmentBytes: 64 * 1024 * 1024,
    callCli: options.draft ? callCli : async (_project: string, args: string[], input: {
      provider?: "codex" | "kimi";
      actor?: string; text?: string; model?: string; effort?: string; replyTo?: number; revision?: number;
      reason?: string; unavailableAt?: number; retryAt?: number; attachmentSources?: { name: string }[]; file?: string;
    }) => {
      if (args[0] === "list") return { ok: true, data: subscriptions.get(_project).board };
      if (args[0] === "review") return { ok: true, data: { revision: task.revision, targetHead: null, settings: { reviewMode: "human" } } };
      if (args[0] === "request-changes") {
        if (options.returnFailure) return { ok: false, error: { code: "STORAGE_ERROR" } };
        if (input.revision !== task.revision) return { ok: false, error: { code: "REVISION_CONFLICT" } };
        corrections.push(input.reason!);
        task.status = "in_progress";
        task.revision++;
        task.discussionReturn = task.revision;
      }
      if (args[0] === "attachment") {
        if (!options.attachmentFailure && task.attachments.some(item => item.file === input.file)) {
          return { ok: true };
        }
        return { ok: false, error: { code: "ATTACHMENT_MISSING" } };
      }
      if (args[0] === "chat" && input.unavailableAt !== undefined) {
        task.unavailableChat = input.unavailableAt;
        task.unavailableChatReason = input.reason;
        return { ok: true, data: task };
      }
      if (args[0] === "chat" && input.retryAt !== undefined) {
        if (input.model && input.effort) {
          task.unavailableChat = undefined;
          task.unavailableChatReason = undefined;
          task.limitChatSettings = { index: input.retryAt, provider: input.provider, model: input.model, effort: input.effort };
        }
        return { ok: true, data: task };
      }
      if (args[0] === "chat" && (options.writeFailure || input?.actor === "agent" && options.saveReplyFailure)) {
        return { ok: false, error: { code: "STORAGE_ERROR" } };
      }
      if (args[0] === "chat") {
        if (options.correction) task.revision++;
        await options.beforeMessageWrite?.(input.text);
        writes.push(input);
        if (options.controlled) {
          const files = Array.from(input.attachmentSources ?? [], ({ name }) => {
            const file = `upload-${task.attachments.length}`;
            task.attachments.push({ file, name, bytes: 1, sha256: "0".repeat(64) });
            return file;
          });
          task.revision++;
          task.history.push({ at: new Date().toISOString(), actor: input.actor === "agent" ? "agent" : "user",
            action: "chat", text: input.text, chat: { provider: input.provider, model: input.model!, effort: input.effort!, files } });
        }
      }
      if (args[0] === "return-to-draft") {
        try { Object.assign(task, changeTask(task, args[0], input)); }
        catch (error) {
          if (!(error instanceof TaskboardError)) throw error;
          return { ok: false, error: { code: error.code, message: error.message } };
        }
      }
      return { ok: true, data: task };
    },
    replyToTask: options.draft?.reply ?? (async (...args: unknown[]) => {
      const settings = args[2] as { model: string };
      if (options.discussion) {
        return options.discussion(structuredClone(settings), args[10] as Function);
      }
      if (settings.model === "obsolete") {
        throw new CodexModelUnavailable("Unavailable model");
      }
      action = args[6] as typeof action;
      publish = args[13] as typeof publish;
      (args[10] as Function)({
        steer: async (prompt: string, images: string[]) => {
          if (options.steerFailure) throw options.steerFailure;
          deliveredImages.push([...images]);
          delivered.push(JSON.parse(prompt).latestUserMessage.text);
        },
        interrupt: async () => {
          if (options.stopFailure) throw new Error("Provider disconnected");
          response.resolve({ interrupted: true });
        },
      });
      started.resolve();
      return response.promise;
    }),
  });
  const windows = ["project-a", "project-a", "project-b"].map((project, index) => {
    const updates: string[][] = [];
    const running: string[][] = [];
    const discussion: unknown[] = [];
    const state = { project, board: { project, settings: {}, tasks: [task, { ...task, id: "T-0002" }] }, window: {
      isDestroyed: () => false, setTitle: () => {}, webContents: {
        id: index,
        isLoadingMainFrame: () => false,
        send: (channel: string, frame: { replyingTasks: string[]; runningTasks: string[]; items?: RunActivity[]; type?: string }) => {
          if (channel === "chat:update") {
            assert.equal(frame.type, "discussion");
            discussion.push(structuredClone(frame.items));
            return;
          }
          assert.equal(channel, "board:changed");
          updates.push(Array.from(frame.replyingTasks));
          running.push(Array.from(frame.runningTasks));
        },
      },
    } };
    runtime.windowStates.set(index, { window: state.window, tabs: [state], active: state });
    return { state, updates, discussion, running };
  });
  if (options.attachmentFailure) {
    task.attachments.push({ file: "missing", name: "missing.png", bytes: 1, sha256: "0".repeat(64) });
    task.history.at(-1)!.chat!.files = ["missing"];
  }
  const request = { model: "test", effort: "low", text: "Discuss",
    files: options.upload ? [{ name: "paste.png", type: "image/png", bytes: new Uint8Array([1]) }] : [] };
  const run = (retry = false) => runtime.sendChat("project-a", task.id,
    { ...request, ...(retry ? { retryAt: task.history.length - 1 } : {}) }, () => {});
  const active = (index = 0): string[] => Array.from(runtime.frame(windows[index].state).replyingTasks);
  return { task, runtime, sharedRuns, savedRuns, windows, run, active, request, response, delivered, writes, slots, claimedWriters, removed, scheduled, corrections,
    created, deliveredImages, action: (args: unknown, name = "task_request_changes") => action(name, args),
    publish: (items: RunActivity[]) => publish(items), started: started.promise, launches, subscriptions };
}

test("owner selection reaches sendChat and a CLI answer closes the selected option on refresh", async t => {
  const root = mkdtempSync(join(tmpdir(), "owner-dialogue-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0917";
  store.create({ ...createTask(id, { actor: "user", title: "Report" }), status: "in_progress" });
  const ask = { to: "owner", kind: "question", text: "Proceed?" };
  const first = sendTeamMessage(store, id, id, ask).sequence;
  const second = sendTeamMessage(store, id, "reviewer", ask).sequence;
  async function cli<T>(args: string[], input?: object) {
    const result = await callCli<T>(root, args, input);
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    return result.data;
  }
  const show = () => cli<ReturnType<typeof readTask> & { openOwnerQuestionSequences: number[] }>(["show", id]);
  const queue = () => cli<{ paused: boolean; revision: number }>(["auto-queue"]);
  await cli(["auto-queue"], { revision: (await queue()).revision, paused: true });
  const { runtime } = fixture({ draft: {
    reply: async () => ({ interrupted: true }),
    read: assert.fail,
  } });
  const chat = readFileSync(new URL("../src/desktop/chat.js", import.meta.url), "utf8");
  const part = (start: string, end: string) => {
    const at = chat.indexOf(start);
    const until = chat.indexOf(end, at);
    assert.ok(at >= 0 && until > at, start);
    return chat.slice(at, until);
  };
  const renderer = [
    part("function matchesTaskChatDraft", "let lastTaskReview"),
    part("const outgoing = draft.outgoing", "const savedRuns = draft.savedRuns"),
    part("const openOwnerQuestions =", ";") + ";",
    part("const canAnswer =", "composer.append(quoteDraft.root, pendingFiles"),
    part("function working()", "area.syncAgentState = sync"),
    part("async function submit(retryAt, message)", 'input.addEventListener("input"'),
    "sync(); ({ submit, outgoing })",
  ].join("\n");
  const draft = { text: "Yes", files: [], error: "" };
  const deliveries: string[] = [];
  function render(task: Awaited<ReturnType<typeof show>>) {
    let change: () => void = assert.fail;
    const options: { value: string; disabled?: boolean }[] = [];
    const target = {
      value: "", style: {}, setAttribute() {},
      addEventListener(name: string, listener: () => void) {
        assert.equal(name, "change");
        change = listener;
      },
      add: (option: { value: string }) => options.push(option),
    };
    const send = { disabled: false };
    const panel = runInNewContext(renderer, {
      task, draft, project: root, frame: { project: root, quotaWait: true }, crypto: { randomUUID },
      quotes: [], quoteMessage: (text: string) => text, sheet: { open: false },
      send, input: {}, attach: {}, microphone: {}, feedback: {}, retryReply: {}, lastMessage: task.history.at(-1),
      pendingFiles: { querySelectorAll: () => [] }, quoteDraft: { sync() {} },
      syncChatActionIcon() {}, controlLabelForIcon() {}, area: { refreshOutgoing() {} },
      composer: { append() {} }, element: () => target, t: String,
      Option: class {
        value: string;
        constructor(_label: string, value: string) {
          this.value = value;
        }
      },
      discussionSettings: () => ({ model: "test", effort: "low" }),
      boardError: (error: { code: string }) => error.code,
      api: {
        async chatSend(card: string, request: object) {
          const response = await runtime.sendChat(root, card, request, () => {});
          if (!response.saved) {
            return response;
          }
          deliveries.push(card);
          throw new Error("Lost receipt");
        },
      },
    });
    return {
      ...panel, send, target, options,
      select(sequence: number) {
        target.value = String(sequence);
        change();
      },
    };
  }

  const initial = render(await show());
  initial.select(first);
  await cli(["block", id], { reason: "Decision", condition: "Answer" });
  await initial.submit();
  const blocked = await show();
  assert.deepEqual(blocked.openOwnerQuestionSequences, [second, first]);
  assert.equal(initial.outgoing.values().next().value.error, "REVISION_CONFLICT");
  const retry = render(blocked);
  assert.equal(retry.target.value, String(first));
  assert.equal(draft.text, "Yes");
  await retry.submit();
  assert.deepEqual(deliveries, [id]);
  assert.equal(draft.error, "Lost receipt");
  const saved = await show();
  assert.equal(saved.history.length, blocked.history.length + 1);
  assert.equal(saved.history.at(-1)?.expertMessage?.replyTo, first);
  assert.equal(saved.history.at(-1)?.expertMessage?.to, id);
  assert.deepEqual(saved.openOwnerQuestionSequences, [second]);
  const refreshed = render(saved);
  assert.equal(refreshed.outgoing.size, 0);
  assert.equal(draft.text, "");
  assert.equal(draft.error, "");
  draft.text = "Another decision";
  refreshed.select(second);
  assert.equal(refreshed.send.disabled, false);
  await cli(["chat", id], {
    actor: "user", model: "test", effort: "low", text: "Confirmed",
    revision: saved.revision, ownerQuestionSequence: second,
  });
  const answered = await show();
  assert.equal(answered.history.at(-1)?.expertMessage?.to, "reviewer");
  assert.deepEqual(answered.openOwnerQuestionSequences, []);
  const closed = render(answered);
  assert.equal(closed.target.value, String(second));
  assert.equal(closed.options.find((option: { value: string }) => option.value === String(second))?.disabled, true);
  assert.equal(closed.send.disabled, true);
  await closed.submit();
  assert.equal(draft.text, "Another decision");
  assert.equal((await show()).history.length, answered.history.length);
  assert.equal(answered.status, "blocked");
  assert.equal((await queue()).paused, true);
});

test("T-0218 sendChat retries an invalid draft handoff with saved mail and steers only new events", async t => {
  const root = mkdtempSync(join(tmpdir(), "draft-handoff-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0218";
  const threadId = randomUUID();
  const turnId = randomUUID();
  const read = () => readTask(new BoardStore(location), id);
  const draft = createTask(id, { actor: "user", title: "Publication" });
  draft.history.push({ actor: "agent", action: "comment", text: "Already discussed", at: new Date().toISOString() });
  const milestone = { repository: "owner/example", number: 2, title: "0.2.0-alpha" };
  store.create({ ...draft, milestone, draftDiscussion: { phase: "running" }, awaitingAnswer: true });
  const release = store.create({
    ...createTask("T-0219", { actor: "user", title: "Release" }), milestone, dependencies: [id],
  });
  writeBoardProjectRules(root, {
    revision: readBoardProjectRules(root).revision,
    text: `До приёмки ${release.id} добавляй каждое новое исправление ${milestone.title} в её зависимости.`,
  });
  const question = sendTeamMessage(store, id, id, { to: "manager", kind: "question", text: "Which format?" });
  const waiting = read();
  store.save({ ...waiting, draftDiscussion: undefined, draftThread: { id: threadId, through: waiting.history.length } });
  const answer = { to: id, text: "Use CSV.", replyTo: question.sequence };
  sendTeamMessage(store, id, "manager", answer);
  sendTeamMessage(store, id, "manager", answer);

  // Run the production turn lookup against a provider with one completed turn.
  const chat = readFileSync(new URL("../src/desktop/codex-chat.ts", import.meta.url), "utf8");
  const functions = ts.createSourceFile("codex-chat.ts", chat, ts.ScriptTarget.Latest, true).statements
    .filter(node => ts.isFunctionDeclaration(node) && node.name &&
      ["readDraftDiscussion", "draftDiscussionOutcome", "parseTaskDiscussion"].includes(node.name.text))
    .map(node => node.getText().replace(/^export /, "")).join("\n");
  const clientId = randomUUID();
  const completed = {
    id: turnId, status: "completed", completedAt: 1,
    items: [
      { type: "userMessage", clientId },
      { type: "agentMessage", text: JSON.stringify({ text: " ", awaitingAnswer: false }) },
    ],
  };
  const recover = runInNewContext(stripTypeScriptTypes(functions) + "\nreadDraftDiscussion", {
    AbortSignal, findQueuedTurn,
    withServer: (_profile: string, _root: string, run: Function) => run({
      async request(method: string, params: { threadId: string }) {
        assert.equal(params.threadId, threadId);
        if (method === "thread/resume") {
          return { thread: { id: threadId, status: { type: "idle" } } };
        }
        assert.equal(method, "thread/turns/list");
        return { data: [completed] };
      },
    }),
  });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const prompts: string[] = [];
  const steered: string[] = [];
  const f = fixture({ draft: {
    read: recover,
    async reply(...args) {
      const prompt = args[3];
      const binding = args[22];
      assert.equal(binding?.id, threadId);
      prompts.push(prompt);
      const checkpoint = args[20];
      if (checkpoint) {
        assert.equal(args[21], prompts.length === 2);
        await checkpoint.prepare(threadId, prompts.length <= 2 ? completed.items[0].clientId! : randomUUID());
        args[18]!(threadId);
        throw new Error("Connection lost");
      }
      args[10]!({
        async steer(text) {
          steered.push(text);
        },
        async interrupt() {},
      });
      args[19]!.accepted(threadId, randomUUID());
      started.resolve();
      await finish.promise;
      return { text: "Confirmed.", awaitingAnswer: false, confirmsDraft: true };
    },
  } });
  const send = async (phase?: string, text = "Keep the scope") => {
    const { result } = await f.runtime.sendChat(root, id, { ...f.request, text }, () => {}, phase);
    if (phase === "queued") {
      assert.equal(result.error?.code, "CHAT_FAILED");
      assert.match(result.error.message, /^(Error: )?Connection lost$/);
    } else if (!result.ok) {
      assert.fail(JSON.stringify(result.error));
    }
    return result;
  };
  assert.equal(read().draftDiscussion?.phase, "queued");
  await send("queued");
  assert.equal(read().draftDiscussion?.phase, "recovering");
  assert.equal(JSON.parse(prompts[0]).managerReplies.length, 1);
  assert.deepEqual(JSON.parse(prompts[0]).releaseDependency, {
    release: release.id, revision: release.revision, dependsOn: id,
  });
  assert.doesNotMatch(prompts[0], /Already discussed/);
  await send("recovering");
  assert.equal(read().draftDiscussion?.phase, "queued");
  assert.equal(read().draftDiscussion?.readOnlyReplay, true);
  assert.equal(read().draftConfirmed, false);
  assert.equal(f.runtime.activeAgents.size, 0);
  assert.equal(f.claimedWriters.size, 0);

  const queued = read();
  new BoardStore(location).save({ ...release, revision: release.revision + 1, dependencies: [] });
  new BoardStore(location).save(changeTask(queued, "update", {
    revision: queued.revision, actor: "manager", title: "Updated publication",
  }));
  completed.id = randomUUID();
  completed.items[0].clientId = randomUUID();
  completed.items[1].text = JSON.stringify({ text: "Ready.", awaitingAnswer: false });
  await send("queued");
  assert.match(prompts[1], /Updated publication/);
  assert.equal(JSON.parse(prompts[1]).releaseDependency, undefined);
  assert.deepEqual(JSON.parse(prompts[1]).managerReplies, JSON.parse(prompts[0]).managerReplies);
  await send("recovering");
  assert.equal(read().draftThread?.turnId, completed.id);
  assert.equal(read().draftConfirmed, true);
  assert.equal(read().status, "draft");

  // Another dispatch breaks before reaching Codex. Its predecessor is still the tip.
  new BoardStore(location).save({ ...read(), draftConfirmed: false, draftDiscussion: { phase: "queued" } });
  await send("queued");
  await send("recovering");
  assert.equal(read().draftDiscussion?.phase, "queued");
  assert.equal(read().history.filter(event => event.text === "Ready.").length, 1);
  const owner = send();
  await Promise.race([started.promise, owner]);
  new BoardStore(location).save(record(read(), "comment", "user", "draft", "New context"));
  await send(undefined, "Also keep the header");
  await send(undefined, "Use UTF-8");
  finish.resolve();
  await owner;
  assert.deepEqual(steered.map(text => JSON.parse(text).latestUserMessage.text), ["Also keep the header", "Use UTF-8"]);
  assert.deepEqual(JSON.parse(steered[0]).history.map((event: { text: string }) => event.text), ["New context"]);
  assert.deepEqual(JSON.parse(steered[1]).history, []);
  assert.equal([...prompts, ...steered].join("").split("Use CSV.").length, 3);
  assert.equal(read().history.filter(event => event.text === "Which format?").length, 1);
  assert.equal(f.runtime.activeAgents.size, 0);
  assert.equal(f.claimedWriters.size, 0);
});

test("review discussion retries the original model and effort after a provider failure", async () => {
  const kimi = { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" } as const;
  const codex = { provider: "codex", model: "gpt-6.1-sol", effort: "low" } as const;
  const alias = { ...kimi, model: "custom-alias" };
  for (const selected of [kimi, codex, alias]) {
    const attempts: object[] = [];
    const f = fixture({
      controlled: true,
      async discussion(settings) {
        attempts.push(settings);
        if (attempts.length === 1) {
          throw new Error(selected.provider + " unavailable");
        }
        return { text: "Ответ" };
      },
    });
    f.task.agents = { executor: selected, reviewer: codex };
    // Older user entries lack a provider. Custom aliases need the stored binding.
    Object.assign(f.request, { model: selected.model, effort: selected.effort });
    if (selected === alias) {
      Object.assign(f.request, { provider: selected.provider });
    }
    const failed = await f.run();
    assert.equal(failed.saved, true);
    assert.ok(failed.result.error.message.endsWith(selected.provider + " unavailable"));
    const index = f.task.history.length - 1;
    const original = structuredClone(f.task.history[index]);
    assert.equal(original.text, "Discuss");
    f.task.agents.executor = selected === codex ? kimi : codex;
    Object.assign(f.request, f.task.agents.executor);
    assert.equal((await f.run(true)).result.ok, true);
    assert.deepEqual(attempts, [selected, selected]);
    assert.deepEqual(f.task.history[index], original);
    assert.equal(f.writes.length, 2);
    assert.equal(f.writes[1].replyTo, index);
    assert.equal(f.task.history.at(-1)?.text, "Ответ");
    assert.equal(f.runtime.activeAgents.size, 0);
    assert.equal(f.claimedWriters.size, 0);
  }
});

test("review correction hands off after the last chat write and respects occupied executor slots", async () => {
  for (const occupied of [false, true]) {
    const f = fixture({ correction: true });
    f.slots.configure({ executor: 1, reviewer: 1, manager: 0 });
    const release = occupied ? f.slots.acquire("project-a", "executor") : undefined;
    const pending = f.run();
    await f.started;
    f.subscriptions.set("project-a", { board: f.windows[0].state.board, listeners: [], tabs: new Set() });
    const reason = "Включить решётку в гиперссылку вместе с номером задачи.";
    const [result, duplicate] = await Promise.all([f.action({ reason }), f.action({ reason })]);
    assert.equal(result.ok, true);
    assert.equal(result.data.executorState, "waiting_for_discussion");
    assert.equal(result.data.feedback, reason);
    assert.equal(duplicate.error.code, "REVISION_CONFLICT");
    assert.equal(f.task.status, "in_progress");
    assert.equal(f.task.discussionReturn, result.data.revision);
    assert.equal(f.runtime.chatRuns.size, 1);
    f.runtime.scheduleAgentWork();
    assert.deepEqual(f.launches, []);
    assert.equal((await f.action({ reason })).error.code, "INVALID_TRANSITION");
    f.response.resolve({ text: "Возвращено, исполнитель ожидает завершения диалога." });
    assert.equal((await pending).result.ok, true);
    assert.deepEqual(f.corrections, [reason]);
    assert.equal(f.runtime.chatRuns.size, 0);
    await wait(0);
    assert.deepEqual(Array.from(f.runtime.frame(f.windows[0].state).waitingTasks), occupied ? [f.task.id] : []);
    assert.equal(f.slots.available("project-a", "executor"), occupied ? 0 : 1);
    assert.deepEqual(f.launches, occupied ? [] : [f.task.revision]);
    release?.();
    f.runtime.scheduleAgentWork();
    f.runtime.scheduleAgentWork();
    await wait(0);
    assert.deepEqual(f.launches, [f.task.revision]);
  }
});

test("correction rejects foreign cards, stale revisions, unavailable actions and failed operations", async () => {
  for (const failure of ["foreign", "stale", "storage", "accept", "status", "manual"]) {
    const f = fixture({ correction: true, returnFailure: failure === "storage", manual: failure === "manual" });
    if (failure === "status") f.task.status = "in_progress";
    const pending = f.run();
    await f.started;
    if (failure === "stale") f.task.revision++;
    const result = await f.action({ reason: "Fix the link", ...(failure === "foreign" ? { id: "T-9999" } : {}) },
      failure === "accept" ? "task_accept" : "task_request_changes");
    assert.equal(result.ok, false);
    assert.equal(f.corrections.length, 0);
    f.response.resolve({ text: "Возврат не выполнен." });
    await pending;
    assert.equal(f.task.discussionReturn, undefined);
  }
});

test("a confirmed correction survives reply-storage failure and a resumed discussion cannot repeat it", async () => {
  const f = fixture({ correction: true, saveReplyFailure: true });
  const pending = f.run();
  await f.started;
  assert.equal((await f.action({ reason: "Решётка должна быть частью гиперссылки" })).ok, true);
  f.response.resolve({ text: "Возвращено" });
  assert.equal((await pending).result.ok, false);
  assert.equal(f.task.discussionReturn, f.task.revision);
  const resumed = taskChatActions("project-a", structuredClone(f.task), "Повтори", () => {}, async () => {
    throw new Error("A completed return must not be dispatched twice");
  });
  assert.equal((await resumed("task_request_changes", { reason: "Решётка должна быть частью гиперссылки" }) as any).error.code, "INVALID_TRANSITION");
  assert.equal(f.corrections.length, 1);
});

test("a dependency pause keeps controls busy until release and ignores late local slots", () => {
  const f = fixture();
  const project = "project-a";
  const key = project + "\0" + f.task.id;
  const slot: RuntimeEntry = { id: "first", kind: "slot", role: "executor", owner: process.pid, task: f.task.id };
  const publish = (expected: string[]) => {
    f.runtime.notifyRunChange(project);
    for (const window of f.windows.slice(0, 2)) {
      assert.deepEqual(window.running.at(-1), expected);
    }
  };
  f.task.status = "in_progress";
  f.runtime.launchingTasks.add(key);
  f.sharedRuns.set(project, [slot]);
  publish([f.task.id]);
  f.runtime.runningTasks.add(key);
  Object.assign(f.task, changeTask(f.task, "pause", {
    revision: f.task.revision, dependencies: ["T-0002"], reason: "Wait for acceptance",
  }));
  assert.equal(f.task.status, "ready");
  publish([f.task.id]);
  f.runtime.runningTasks.delete(key);
  f.runtime.launchingTasks.delete(key);
  publish([]);
  f.sharedRuns.set(project, []);
  publish([]);
  f.sharedRuns.set(project, [slot]);
  publish([]);
  assert.deepEqual(f.task.dependencies, ["T-0002"]);

  const { state } = f.windows[0];
  f.subscriptions.set(project, { board: state.board, tabs: new Set(), listeners: [] });
  f.savedRuns.set(project, [slot]);
  assert.deepEqual(Array.from(f.runtime.frame(state).runningTasks), []);
  f.subscriptions.delete(project);
  f.task.status = "in_progress";
  f.sharedRuns.set(project, []);
  f.runtime.runningTasks.add(key);
  publish([f.task.id]);
  f.runtime.runningTasks.delete(key);
  publish([]);
  f.sharedRuns.set(project, [{ ...slot, id: "remote", owner: process.pid + 1 }]);
  publish([f.task.id]);
  f.task.status = "review";
  f.sharedRuns.set(project, [slot, { ...slot, id: "review", role: "reviewer", task: "review:" + f.task.id }]);
  assert.equal(f.runtime.frame(state).reviewingTasks[f.task.id], "reviewer");
});

test("acceptance hourglass survives a new subscription only on the accepting board", async () => {
  const f = fixture();
  const status = (index: number) => f.runtime.frame(f.windows[index].state).reviewingTasks[f.task.id];
  await duringAcceptance("project-a", f.task.id, async () => {
    assert.equal(status(0), "accepting");
    f.subscriptions.set("project-a", {
      board: f.windows[0].state.board,
      tabs: new Set(),
      listeners: [],
    });
    assert.equal(status(1), "accepting");
    assert.equal(status(2), undefined);
  });
  assert.equal(status(0), undefined);
});

test("opening frames share the saved queue until the first worker update", () => {
  const f = fixture();
  f.task.status = "in_progress";
  const watch = { board: f.windows[0].state.board, tabs: new Set(), listeners: [] };
  f.subscriptions.set("project-a", watch);
  f.savedRuns.set("project-a", [{
    id: "queue:" + f.task.id, owner: 0, kind: "queue", task: f.task.id, revision: f.task.revision,
  }]);
  const waiting = (index: number) => Array.from(f.runtime.frame(f.windows[index].state).waitingTasks);
  assert.deepEqual(waiting(0), [f.task.id]);
  f.savedRuns.clear();
  assert.deepEqual(waiting(1), [f.task.id]);
  assert.deepEqual(waiting(2), []);
  Object.assign(watch, { runtime: [], openingRuntime: undefined });
  assert.deepEqual(waiting(0), []);
});

test("confirmed queue snapshots agree across board windows and exclude interrupted or stale tasks", () => {
  const f = fixture();
  f.task.status = "in_progress";
  f.task.codexThreadId = "interrupted-thread";
  const waiting = (index: number) => Array.from(f.runtime.frame(f.windows[index].state).waitingTasks);
  assert.deepEqual(waiting(0), []);
  f.sharedRuns.set("project-a", [{ id: "queue:" + f.task.id, owner: 0, kind: "queue", task: f.task.id, revision: f.task.revision }]);
  assert.deepEqual(waiting(0), [f.task.id]);
  assert.deepEqual(waiting(1), [f.task.id]);
  assert.deepEqual(waiting(2), []);
  f.runtime.runningTasks.add("project-a\0T-0001");
  assert.deepEqual(waiting(0), []);
  f.runtime.runningTasks.clear();
  f.task.revision++;
  assert.deepEqual(waiting(0), []);
  f.sharedRuns.get("project-a")![0].linkedThread = { revision: f.task.revision, codexThreadId: "new-thread" };
  assert.deepEqual(waiting(0), []);
  f.task.codexThreadId = "new-thread";
  assert.deepEqual(waiting(0), [f.task.id]);
  f.task.revision--;
  f.task.status = "blocked";
  assert.deepEqual(waiting(1), []);
  f.sharedRuns.clear();
  assert.deepEqual(waiting(0), []);
});

test("chat replies publish discussion activity in every window of their board", async () => {
  const f = fixture();
  assert.deepEqual(f.active(), []);
  const pending = f.run();
  await f.started;
  assert.deepEqual(f.active(), ["T-0001"]);
  assert.deepEqual(f.active(1), ["T-0001"]);
  assert.deepEqual(f.active(2), []);
  assert.deepEqual(f.windows.map(window => window.updates), [[["T-0001"]], [["T-0001"]], []]);
  const tool: RunActivity = { id: "call", type: "dynamicToolCall", title: "task_update", text: "{}", status: "inProgress" };
  f.publish([tool]);
  assert.deepEqual(f.windows.map(window => window.discussion), [[[], [tool]], [[], [tool]], []]);
  assert.deepEqual(Array.from(f.runtime.frame(f.windows[1].state).discussionActivity["T-0001"]), [tool]);
  assert.equal((await f.run(true)).result.error.code, "CHAT_BUSY");
  assert.deepEqual(f.active(), ["T-0001"]);
  f.response.resolve({ text: "Reply" });
  assert.equal((await pending).result.ok, true);
  assert.deepEqual(f.active(), []);
  assert.deepEqual(f.windows[1].updates, [["T-0001"], []]);
  assert.deepEqual(f.windows[1].discussion, [[], [tool], undefined]);
  assert.equal(f.runtime.frame(f.windows[1].state).discussionActivity["T-0001"], undefined);
});

test("text-only discussions and steering do not create staging directories", async () => {
  await Promise.all(Array.from({ length: 3 }, async () => {
    const f = fixture({ controlled: true });
    const reply = f.run();
    await f.started;
    assert.equal((await f.runtime.sendChat("project-a", f.task.id, { ...f.request, text: "More detail" }, () => {})).result.ok, true);
    f.response.resolve({ text: "Done" });
    assert.equal((await reply).result.ok, true);
    assert.deepEqual(f.created, []);
    assert.deepEqual(f.removed, []);
    assert.equal(f.runtime.activeAgents.size, 0);
    assert.equal(f.runtime.projectOperations.size, 0);
  }));
});

test("a failed retry clears chat activity while a concurrent board run stays active", async () => {
  const f = fixture();
  const pending = f.run(true);
  await f.started;
  assert.deepEqual(f.active(), ["T-0001"]);
  f.runtime.runningTasks.add("project-a\0T-0001");
  f.response.reject(new Error("Provider disconnected"));
  const reply = await pending;
  assert.equal(reply.result.error.code, "CHAT_FAILED");
  assert.deepEqual(f.active(), []);
  assert.deepEqual(Array.from(f.runtime.frame(f.windows[0].state).runningTasks), ["T-0001"]);
  f.runtime.runningTasks.clear();
  assert.deepEqual(f.active(), []);
});

test("provider and reply-storage errors remove the activity indicator", async () => {
  for (const saveReplyFailure of [false, true]) {
    const f = fixture({ saveReplyFailure, upload: true });
    const pending = f.run();
    await f.started;
    if (saveReplyFailure) f.response.resolve({ text: "Reply" });
    else f.response.reject(new Error("Provider disconnected"));
    assert.equal((await pending).result.ok, false);
    assert.deepEqual(f.active(), []);
    assert.equal(f.runtime.chatRuns.size, 0);
    assert.equal(f.runtime.activeAgents.size, 0);
    assert.deepEqual(f.removed, ["scratch/chat"]);
    assert.deepEqual(f.windows[0].updates, [["T-0001"], []]);
    assert.deepEqual(f.windows[0].discussion, [[], undefined]);
  }
});

test("message-write and attachment failures never leave chat activity behind", async () => {
  for (const options of [{ writeFailure: true }, { attachmentFailure: true }]) {
    const f = fixture(options);
    assert.equal((await f.run()).result.ok, false);
    assert.deepEqual(f.active(), []);
    assert.deepEqual(f.windows[0].updates.at(-1) ?? [], []);
  }
});

test("a second message reaches the in-flight reply before it completes and becomes its reply target", async () => {
  const f = fixture({ controlled: true });
  const pending = f.run();
  await f.started;
  assert.equal((await f.run()).result.ok, true);
  assert.deepEqual(f.delivered, ["Discuss"]);
  assert.equal(f.writes.filter(write => write.actor !== "agent").length, 2);
  assert.deepEqual(f.active(), ["T-0001"]);
  f.response.resolve({ text: "Reply with the new input" });
  assert.equal((await pending).result.ok, true);
  assert.equal(f.writes.at(-1)?.replyTo, 3);
  assert.deepEqual(f.active(), []);
});

test("stop interrupts the discussion without saving a completed reply", async () => {
  const f = fixture({ controlled: true, upload: true });
  const project = "project-a";
  const key = project + "\0" + f.task.id;
  const pending = f.run();
  await f.started;
  const operation = f.runtime.taskOperations.get(key);
  assert.ok(operation);
  assert.equal(f.runtime.projectOperations.get(project)?.has(operation), true);
  assert.equal(f.claimedWriters.has(key), true);

  assert.equal((await f.runtime.stopChat(project, f.task.id)).ok, true);
  assert.equal((await pending).result.ok, true);
  assert.equal(f.runtime.taskOperations.has(key), false);
  assert.equal(f.runtime.projectOperations.has(project), false);
  assert.equal(f.claimedWriters.has(key), false);
  assert.equal(f.writes.filter(write => write.actor === "agent").length, 0);
  const writeCount = f.writes.length;
  const noOp = await f.runtime.stopChat(project, f.task.id);
  assert.equal(noOp.ok, true);
  assert.equal(noOp.data, null);
  assert.equal(f.writes.length, writeCount);
  assert.deepEqual(f.active(), []);
  assert.equal(f.runtime.chatRuns.size, 0);
  assert.equal(f.runtime.replyingTasks.size, 0);
  assert.equal(f.runtime.activeAgents.size, 0);
  assert.deepEqual(f.removed, ["scratch/chat"]);
});

test("return waits for an already dispatched chat write and preserves its newer revision", async () => {
  const writing = Promise.withResolvers<void>();
  const finishWrite = Promise.withResolvers<void>();
  const f = fixture({ controlled: true, async beforeMessageWrite(text) {
    if (text !== "Already dispatched") return;
    writing.resolve();
    await finishWrite.promise;
  } });
  const original = f.run();
  await f.started;
  const steering = f.runtime.sendChat("project-a", f.task.id, { ...f.request, text: "Already dispatched" }, () => {});
  await writing.promise;
  const returned = f.runtime.returnTaskToDraft("project-a", f.task.id, f.task.revision, "user");
  await Promise.race([original, returned.then(() => assert.fail("Return finished with a write in flight"))]);
  assert.equal(f.task.status, "review");
  finishWrite.resolve();
  assert.equal((await steering).saved, true);
  assert.equal((await returned).error.code, "REVISION_CONFLICT");
  assert.equal(f.task.history.at(-1)?.text, "Already dispatched");
  assert.equal((await f.runtime.returnTaskToDraft("project-a", f.task.id, f.task.revision, "user")).data.status, "draft");
  assert.deepEqual(f.delivered, []);
});

test("a delivery rejection keeps the saved user message and does not start another reply", async () => {
  const f = fixture({ controlled: true, steerFailure: new Error("Turn already ended"), stopFailure: true });
  const pending = f.run();
  await f.started;
  const reply = await f.run();
  assert.equal(reply.saved, true);
  assert.equal(reply.result.error.code, "CHAT_FAILED");
  assert.equal(f.task.history.at(-1)?.actor, "user");
  assert.deepEqual(f.delivered, []);
  assert.equal((await f.runtime.stopChat("project-a", "T-0001")).error.code, "CHAT_STOP_FAILED");
  assert.deepEqual(f.active(), ["T-0001"]);
  f.response.resolve({ text: "Original reply" });
  await pending;
});

test("a confirmed steering refusal releases only that upload before the active reply ends", async () => {
  for (const deliveryError of [new CodexRpcRejection("Refused"), new Error("Connection lost"), undefined]) {
    const f = fixture({ controlled: true, steerFailure: deliveryError, upload: true });
    const pending = f.runtime.sendChat("project-a", f.task.id, { ...f.request, text: "Original" }, () => {});
    const refused = deliveryError instanceof CodexRpcRejection;
    try {
      await f.started;
      const reply = await f.run();
      assert.equal(reply.saved, true);
      if (deliveryError) {
        assert.equal(reply.result.error.code, "CHAT_FAILED");
        assert.deepEqual(f.delivered, []);
      } else {
        assert.equal(reply.result.ok, true);
        assert.deepEqual(f.delivered, ["Discuss"]);
        assert.deepEqual(f.deliveredImages, [[join("scratch/chat-1", "attachment-1.png")]]);
      }
      assert.deepEqual(f.created, ["scratch/chat", "scratch/chat-1"]);
      assert.deepEqual(f.active(), ["T-0001"]);
      assert.deepEqual(f.removed, refused ? ["scratch/chat-1"] : []);
    } finally {
      f.response.resolve({ text: "Original reply" });
      await pending;
    }
    const message = f.task.history.findLast(event => event.actor === "user");
    assert.equal(message?.text, "Discuss");
    assert.deepEqual(message?.chat?.files, ["upload-1"]);
    assert.deepEqual(f.removed.slice().sort(), f.created);
    assert.equal(f.runtime.activeAgents.size, 0);
    assert.equal(f.runtime.chatRuns.size, 0);
    assert.equal(f.runtime.projectOperations.size, 0);
  }
});

test("messages and stop target a board execution in the same project and task", async () => {
  const f = fixture({ controlled: true });
  const occupied = Array.from({ length: 3 }, () => f.slots.acquire("project-a", "executor"));
  let interrupted = false;
  f.runtime.runningTasks.add("project-a\0T-0001");
  f.runtime.activeAgents.set("project-a\0T-0001", { directories: new Set(), control: {
    steer: async (prompt: string) => f.delivered.push(JSON.parse(prompt).latestUserMessage.text),
    interrupt: async () => { interrupted = true; },
  } });
  const reply = await f.run();
  assert.equal(reply.result.ok, true, JSON.stringify(reply.result));
  assert.deepEqual(f.delivered, ["Discuss"]);
  assert.deepEqual(f.active(), []);
  assert.deepEqual(Array.from(f.runtime.frame(f.windows[0].state).runningTasks), ["T-0001"]);
  const noOp = await f.runtime.stopChat("project-b", "T-0001");
  assert.equal(noOp.ok, true);
  assert.equal(noOp.data, null);
  assert.equal(interrupted, false);
  assert.deepEqual(Array.from(f.runtime.frame(f.windows[0].state).runningTasks), ["T-0001"]);
  assert.equal((await f.runtime.stopChat("project-a", "T-0001")).ok, true);
  assert.equal(interrupted, true);
  for (const release of occupied) release?.();
});

test("a task being launched never starts a competing chat provider", async () => {
  const f = fixture();
  f.runtime.launchingTasks.add("project-a\0T-0001");
  const reply = await f.run();
  assert.equal(reply.saved, false);
  assert.equal(reply.result.error.code, "CHAT_BUSY");
  assert.equal(f.writes.length, 0);
});

test("discussions bypass work and review task limits and run independently", async () => {
  const f = fixture();
  const limits = { executor: 1, reviewer: 1 };
  const occupied = [
    f.slots.acquire("project-a", "executor", limits)!,
    f.slots.acquire("project-a", "reviewer", limits)!,
  ];
  const first = f.run();
  await f.started;
  const second = f.runtime.sendChat("project-a", "T-0002", f.request, () => {});
  for (let i = 0; i < 100 && !f.runtime.activeAgents.has("project-a\0T-0002"); i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.active().sort(), ["T-0001", "T-0002"]);
  assert.deepEqual(Array.from(f.runtime.frame(f.windows[0].state).runningTasks), []);
  assert.equal(f.slots.available("project-a", "executor", limits), 0);
  occupied[0]();
  assert.equal(f.slots.available("project-a", "executor", limits), 1);
  const executor = f.slots.acquire("project-a", "executor", limits);
  assert.ok(executor);
  f.response.resolve({ text: "Reply" });
  assert.equal((await first).result.ok, true);
  assert.equal((await second).result.ok, true);
  assert.equal(f.runtime.activeAgents.size, 0);
  assert.equal(f.runtime.chatRuns.size, 0);
  assert.equal(f.runtime.replyingTasks.size, 0);
  assert.equal(f.scheduled.length, 2);
  executor();
  for (const release of occupied.slice(1)) release();
});

test("discussion ignores status and unfinished dependencies and never starts execution", async () => {
  for (const status of ["draft", "ready", "in_progress", "blocked", "review", "done", "cancelled"] as const) {
    const f = fixture();
    f.task.status = status;
    f.task.dependencies = ["T-9999"];
    const pending = f.run();
    await f.started;
    assert.equal(f.slots.available("project-a", "executor", { executor: 1 }), 1);
    assert.deepEqual(Array.from(f.runtime.frame(f.windows[0].state).runningTasks), []);
    f.response.resolve({ text: "Reply" });
    assert.equal((await pending).result.ok, true);
    assert.equal(f.task.status, status);
    assert.equal(f.runtime.chatRuns.size, 0);
  }
});

test("queued Kimi startup failures stop polling and allow manual retry of the original message", async () => {
  const original = { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" } as const;
  const replacement = { provider: "kimi", model: "custom-alias", effort: "low" } as const;
  const apiFailure = "Kimi API model rejected";
  for (const reason of ["Choose the Kimi executable", "Kimi model unavailable", "Kimi thinking high unavailable", apiFailure]) {
    const attempts: object[] = [];
    const f = fixture({
      controlled: true,
      async discussion(settings, onControl) {
        attempts.push(settings);
        if (attempts.length === 1) {
          if (reason === apiFailure) {
            onControl({});
          }
          throw new Error(reason);
        }
        return { text: "Recovered" };
      },
    });
    const index = f.task.history.length - 1;
    const message = f.task.history[index];
    message.action = "chat";
    Object.assign(message.chat!, original);
    f.task.pendingLimitChat = [index];
    const history = structuredClone(f.task.history);
    const board = { project: "project-a", settings: {}, tasks: [f.task] };
    f.runtime.scheduleLimitChat({ board });
    await wait(0);
    assert.equal(f.task.unavailableChat, index);
    assert.ok(f.task.unavailableChatReason?.endsWith(reason));
    assert.deepEqual(f.task.history, history);
    f.runtime.limitChatRetries.clear();
    f.runtime.scheduleLimitChat({ board });
    assert.equal(f.runtime.limitChatRetries.size, 0);
    const retry = await f.runtime.sendChat(board.project, f.task.id, {
      ...f.request, ...replacement, retryAt: index, replaceSettings: true, text: "",
    }, () => {});
    assert.equal(retry.result.ok, true);
    assert.deepEqual(attempts, [original, replacement]);
    assert.equal(f.task.unavailableChatReason, undefined);
    assert.deepEqual(f.task.history.slice(0, -1), history);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].replyTo, index);
    assert.equal(f.runtime.chatRuns.size, 0);
  }
});

test("a saved unavailable model stops automatic retries until the owner retries with current settings", async () => {
  const f = fixture();
  const index = f.task.history.length - 1;
  f.task.pendingLimitChat = [index];
  f.task.history[index].chat!.model = "obsolete";
  const history = structuredClone(f.task.history);
  const failed = await f.runtime.sendChat("project-a", f.task.id,
    { ...f.request, model: "", effort: "", retryAt: index }, () => {});
  assert.equal(failed.result.ok, false);
  assert.equal(f.task.unavailableChat, index);
  assert.deepEqual(f.task.history, history);
  assert.equal(f.runtime.chatRuns.size, 0);
  const board = { project: "project-a", settings: {}, tasks: [f.task] };
  for (let pass = 0; pass < 3; pass++) {
    f.runtime.scheduleLimitChat({ board });
    assert.equal(f.runtime.limitChatRetries.size, 0);
    assert.equal(f.runtime.chatRuns.size, 0);
  }
  const retry = f.runtime.sendChat("project-a", f.task.id,
    { ...f.request, replaceSettings: true, retryAt: index }, () => {});
  f.response.resolve({ text: "Recovered" });
  assert.equal((await retry).result.ok, true);
  assert.equal(f.writes.at(-1)?.replyTo, index);
  assert.equal(f.runtime.chatRuns.size, 0);
});
