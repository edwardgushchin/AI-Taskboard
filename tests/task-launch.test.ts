import localization from "../src/desktop/localization.cjs";
import { isManual } from "../src/cli/manual-board.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { reviewsAcceptanceRepair, TaskboardError, taskIdPattern, taskReviewMode, taskReviewModeVersion, usesIndependentReviewer } from "../src/cli/model.ts";
import type { RunActivity, Task } from "../src/cli/model.ts";
import { missingCodexThread, writeProbeTimeoutCode } from "../src/desktop/codex-run.ts";
import { CodexRpcRejection, dailyBudgetInterruption, ProjectClosed } from "../src/desktop/codex-rpc.ts";
import { createAgentSlots, parseAgentLimits } from "../src/desktop/agent-limits.ts";
import type { DeferredExecutor } from "../src/desktop/board-runtime.ts";
import { beginTurnRecovery, deferExecutor, forgetExecutor, linkQueuedExecutor, matchesQueuedExecutor, prepareQueuedTurn, queueExecutorWriterRetry,
  recordTurnRecoveryFailure, rememberExecutor, runtimeEntries, runtimeTransaction, settleCrashedExecutorTurn,
  turnRecoveryDue, turnRecoveryExhausted } from "../src/desktop/board-runtime.ts";
import { initializeBoard } from "../src/cli/storage.ts";
import { launchableTasks, needsExpertReassessment, nextReadyTask } from "../src/desktop/auto-queue.ts";
import { pendingReviewApprovals } from "../src/desktop/automation-delivery.ts";
import { routingRetryDelayMs } from "../src/desktop/codex-routing-retry.ts";

const source = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
const names = new Set(["launchTask", "recordRunFailure", "publishRunActivity", "notifyRunChange", "saveTaskTokenUsage",
  "beginOperation", "confirmProjectClose", "projectOperations", "closingProjects", "launchingTasks", "runningTasks", "runActivityByTask",
  "activeAgents", "chatRuns", "windowStates", "executorBusy", "reserveAgent", "scheduleAgentWork", "scheduleRecurringTasks",
  "queuedRecoveryDelay", "schedulingAgentWork", "taskRunLimit", "acceptanceWork", "continueAcceptance",
  "scheduleAutoBoard", "autoBoards", "autoBoardState", "planNoticeKey", "expertReassessmentRetryDelay",
  "nextDeferredExecutor", "launchDeferredExecutor", "discussionActivityByTask", "managerNoticeKey", "publishDiscussionActivity",
  "returnTaskToDraft", "returningDrafts", "reviewOperations", "managerReviewOperations", "taskOperations", "steeringOperations",
  "releaseBoardUsage", "boardUsage", "budgetPublications", "interruptedForLimit", "dailyBudgetFailure"]);
const lifecycle = parsed.statements.filter(node => {
  if (ts.isFunctionDeclaration(node)) return node.name && names.has(node.name.text);
  return ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration =>
    ts.isIdentifier(declaration.name) && names.has(declaration.name.text));
}).map(node => node.getText(parsed)).join("\n");
const failure = (code: string, message: string) => ({ ok: false, error: { code, message } });
const previousThread = "01234567-1234-5678-1234-123456789012";
const nextThread = "01234567-1234-5678-1234-123456789013";
const scratch = mkdtempSync(join(tmpdir(), "task-launch-"));
after(() => rmSync(scratch, { recursive: true }));
const tab = () => ({ window: { isDestroyed: () => false, webContents: {} } });

function fixture(outcome: "busy" | "missing" | "failed" | "started" | "recovered" | "disconnect" | "closing" | "closing-on-retry" | "board-busy",
  activity?: RunActivity, shared = false) {
  const task: Task & { mergeRepair?: true } = { ...createTask("T-0001", { title: "Reviewed task" }), status: "review",
    codexThreadId: outcome === "board-busy" ? undefined : previousThread,
    git: { target: "refs/heads/main", base: "a".repeat(40), branch: "refs/heads/ai-taskboard/T-0001", worktree: "worktree" } };
  const calls: { args: string[]; input: any }[] = [];
  const launched: any[] = [];
  const closeDialogs: { message: string; detail: string }[] = [];
  const automationErrors: string[] = [];
  const access = { full: false };
  const subscriptions = new Map<string, any>();
  const savedSettings = new Map<string, Partial<import("../src/cli/model.ts").BoardSettings>>();
  const previousTurn = { status: "completed", completedAt: 1 as number | null, reads: 0 };
  const recovery = { reads: 0, verdict: "terminal", reason: "", writerBusy: false };
  const startupFailures: Error[] = [];
  type Completion = { reason: string; disconnected?: boolean; interrupted?: boolean; unconfirmed?: boolean } | undefined;
  const completion = Promise.withResolvers<Completion>();
  const retryCompletion = Promise.withResolvers<Completion>();
  const finalCompletion = Promise.withResolvers<Completion>();
  const completions = [completion, retryCompletion, finalCompletion];
  const registry = mkdtempSync(join(scratch, "registry-"));
  function location(project: string) {
    const root = join(registry, project);
    const directory = join(root, ".tasks");
    mkdirSync(directory, { recursive: true });
    if (shared) {
      if (!existsSync(join(directory, "board.json"))) initializeBoard({ root, directory, repository: null }, () => {});
    } else {
      writeFileSync(join(directory, "board.json"), "{}");
    }
    return root;
  }
  const backingSlots = createAgentSlots(shared);
  const slots = {
    ...backingSlots,
    remember: (project: string) => backingSlots.remember(shared ? location(project) : project),
    busy: (project: string, taskId: string) => backingSlots.busy(shared ? location(project) : project, taskId),
    available: (project: string, ...args: Parameters<typeof backingSlots.available> extends [string, ...infer Rest] ? Rest : never) =>
      backingSlots.available(shared ? location(project) : project, ...args),
    acquire: (project: string, ...args: Parameters<typeof backingSlots.acquire> extends [string, ...infer Rest] ? Rest : never) =>
      backingSlots.acquire(shared ? location(project) : project, ...args),
    entries: (project: string) => runtimeEntries(location(project)),
    defer: (project: string, id: string, pending?: DeferredExecutor, expectedRevision?: number) =>
      deferExecutor(location(project), id, pending, expectedRevision),
  };
  const runtime = runInNewContext(stripTypeScriptTypes(lifecycle) + "\n({launchTask, returnTaskToDraft, scheduleAgentWork, scheduleRecurringTasks, beginOperation, confirmProjectClose, closingProjects, projectOperations, runningTasks, activeAgents})", {
    applicationUpdates: { installing: false },
    quotaWait: undefined, quotaInterruption: new Error("Fixture quota pause"), refreshQuota: async () => [],
    CodexRpcRejection, ProjectClosed, TaskboardError, dailyBudgetInterruption, routingRetryDelayMs, writeProbeTimeoutCode,
    boardBudgetFailure: () => undefined, commonCodexBalance: () => undefined, saveDailyUsage: () => {},
    usageWriter: (_project: string, write: unknown) => write,
    AbortController, AbortSignal, wait, performance, setTimeout, clearTimeout, setImmediate, subscriptions, agentSlots: slots,
    isManual, runtimeLocation: (project: string) => project,
    readBoardSettings: (project: string) => savedSettings.get(project) ?? subscriptions.get(project)?.board.settings ?? {},
    scheduleMaintenance: async () => {}, scheduleAutoReview: () => {}, scheduleDraftDiscussions: () => {}, scheduleDraftDiscussionChecks: () => {},
    scheduleLimitChat: () => {},
    launchableTasks, needsExpertReassessment, nextReadyTask, pendingReviewApprovals,
    reviewsAcceptanceRepair, taskReviewMode, taskReviewModeVersion, usesIndependentReviewer,
    currentActiveGoal: () => undefined, backgroundManagerRequests: new Map(),
    boardGoalResumes: new Map(), rememberTaskCodexThread: () => {},
    projectIdentity: (project: string) => project, matchesQueuedExecutor,
    turnRecoveryDue, turnRecoveryExhausted,
    beginTurnRecovery: (project: string, ...args: Parameters<typeof beginTurnRecovery> extends [string, ...infer Rest] ? Rest : never) =>
      beginTurnRecovery(location(project), ...args),
    queueExecutorWriterRetry: (project: string, ...args: Parameters<typeof queueExecutorWriterRetry> extends [string, ...infer Rest] ? Rest : never) =>
      queueExecutorWriterRetry(location(project), ...args),
    recordTurnRecoveryFailure: (project: string, ...args: Parameters<typeof recordTurnRecoveryFailure> extends [string, ...infer Rest] ? Rest : never) =>
      recordTurnRecoveryFailure(location(project), ...args),
    settleCrashedExecutorTurn: (project: string, ...args: Parameters<typeof settleCrashedExecutorTurn> extends [string, ...infer Rest] ? Rest : never) =>
      settleCrashedExecutorTurn(location(project), ...args),
    rememberExecutor: (project: string, ...args: Parameters<typeof rememberExecutor> extends [string, ...infer Rest] ? Rest : never) =>
      rememberExecutor(location(project), ...args),
    forgetExecutor: (project: string, id: string) => forgetExecutor(location(project), id),
    prepareQueuedTurn: (project: string, ...args: [Task, string]) => prepareQueuedTurn(location(project), ...args),
    broadcastBoardChat: (_project: string, event: string, details: { error?: string }) => {
      if (event === "orchestrator-review-error" && details.error) automationErrors.push(details.error);
    }, boardRequests: new Map(), boardWorkRequests: new Map(),
    send: () => {},
    t: (key: string, parameters = {}) => localization.text(key, parameters, "en"), localization, cliFailure: failure, missingCodexThread,
    app: { getPath: () => "profile" }, dialog: { showMessageBox: async (_window: unknown, options: { message: string; detail: string }) => {
      closeDialogs.push(options);
      return { response: 1 };
    } },
    executorFullAccess: () => access.full, process: { platform: process.platform },
    configuredCodex: async () => ({}), runLog: (items: Map<string, unknown>) => [...items.values()], rm: async () => {},
    readLastTaskTurn: async (_profile: string, _project: string, threadId: string) => {
      assert.equal(threadId, previousThread);
      previousTurn.reads++;
      return previousTurn;
    },
    readExecutorRecovery: async (_profile: string, _project: string, reference: { threadId: string }) => {
      assert.equal(reference.threadId, previousThread);
      recovery.reads++;
      if (recovery.writerBusy) throw new CodexRpcRejection("thread " + previousThread + " already has an active writer");
      if (recovery.reason) throw new Error(recovery.reason);
      return recovery.verdict;
    },
    callCli: async (project: string, args: string[], input: any) => {
      if (args[0] === "list") {
        const board = subscriptions.get(project).board;
        return { ok: true, data: structuredClone({
          ...board,
          tasks: board.tasks.map((snapshot: Task) => snapshot.id === task.id ? { ...snapshot, ...task } : snapshot),
        }) };
      }
      calls.push({ args, input });
      if (args[0] === "request-changes") {
        if (input.revision !== task.revision) return failure("REVISION_CONFLICT", "The task changed.");
        task.status = "in_progress";
        task.history.push({ actor: "user", action: "request-changes", at: new Date().toISOString(), text: input.reason });
        task.revision++;
        task.reviewReturn = task.revision;
        deferExecutor(location(project), task.id, { revision: task.reviewReturn, reviewReturn: true });
      }
      if (args[0] === "resume") {
        if (input.revision !== task.revision) return failure("REVISION_CONFLICT", "The task changed.");
        task.status = "in_progress";
        task.blocked = undefined;
        task.revision++;
      }
      if (args[0] === "start") {
        if (input.revision !== task.revision) return failure("REVISION_CONFLICT", "The task changed.");
        if (input.scheduled) { task.status = "in_progress"; task.revision++; }
        if (input.resolveConflicts && task.status === "review") {
          task.status = task.acceptanceRepair ? "review" : "in_progress";
          if (task.acceptanceRepair) task.acceptanceRepair.phase = "running";
          task.revision++;
          task.mergeRepair = true;
        }
        const execution = task.execution ?? { provider: "codex", model: "executor-model", effort: "low" };
        const feedback = task.history.findLast(event => event.action === "request-changes")?.text;
        return { ok: true, data: { task: { ...structuredClone(task), execution, feedback }, worktree: task.git!.worktree } };
      }
      if (args[0] === "review") return { ok: true, data: { revision: task.revision, targetHead: task.acceptanceRepair?.targetHead } };
      if (args[0] === "accept") {
        if (input.revision !== task.revision) return failure("REVISION_CONFLICT", "Changed");
        if (input.repairFailure && task.acceptanceRepair) {
          task.acceptanceRepair.phase = "failed"; task.acceptanceRepair.reason = input.repairFailure; task.revision++;
        } else if (input.continueRepair && task.acceptanceRepair?.phase === "checking") {
          task.status = "done"; delete task.acceptanceRepair; task.revision++;
        }
      }
      if (args[0] === "block") {
        if (task.status !== "in_progress") return failure("INVALID_TRANSITION", "The task is no longer in progress.");
        if (input.revision !== undefined && input.revision !== task.revision) return failure("REVISION_CONFLICT", "The task changed.");
        task.status = "blocked"; task.blocked = input; task.revision++;
        forgetExecutor(location(project), task.id);
      }
      if (args[0] === "update") {
        if (outcome === "board-busy") return failure("BOARD_BUSY", "Another command is working on this board.");
        const updated = changeTask(task, "update", input);
        if (input.queuedExecutor) linkQueuedExecutor(location(project), task, updated);
        Object.assign(task, updated);
      }
      if (args[0] === "progress") Object.assign(task, changeTask(task, "progress", input));
      if (args[0] === "return-to-draft") Object.assign(task, changeTask(task, "return-to-draft", input));
      return { ok: true, data: structuredClone(task) };
    },
    startCodexRun: async (_client: unknown, _project: string, _cwd: string, snapshot: { codexThreadId?: string; fullAccess?: boolean },
      onActivity: (item: RunActivity) => void, _usage: unknown, signal: AbortSignal, beforeTurn?: (threadId: string) => Promise<void>) => {
      launched.push(snapshot);
      const launchNumber = launched.length;
      const failure = startupFailures.shift();
      if (failure) throw failure;
      if (outcome === "busy") throw Object.assign(new Error("thread " + previousThread + " already has an active writer"), { code: "CODEX_THREAD_BUSY" });
      if (outcome === "failed") throw new Error("Provider disconnected");
      if (outcome === "closing" || (outcome === "closing-on-retry" && launched.length === 2)) await new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      const threadId = outcome === "missing" ? nextThread : snapshot.codexThreadId ?? nextThread;
      await beforeTurn?.(threadId);
      if (activity && (!snapshot.fullAccess || activity.type !== "autoApprovalReview")) onActivity(activity);
      return { threadId, recovered: outcome === "recovered",
        completion: completions[launchNumber - 1]!.promise,
        steer: async () => {}, interrupt: async () => {} };
    },
  });
  return { runtime, task, calls, launched, previousTurn, recovery, startupFailures, location, completion, retryCompletion, finalCompletion,
    subscriptions, slots, savedSettings, access, closeDialogs, automationErrors };
}

test("manual boards reject direct launches and stale recurring schedules", async () => {
  const f = fixture("started");
  f.savedSettings.set("project", { boardType: "manual", autoMode: true });
  assert.equal((await f.runtime.launchTask("project", f.task.id)).error.code, "MANUAL_BOARD");
  f.task.status = "ready";
  f.task.schedule = { everyMinutes: 1, nextAt: new Date(0).toISOString() };
  f.subscriptions.set("project", { board: { project: "project", tasks: [f.task], settings: { boardType: "manual" } }, tabs: new Set([{}]) });
  f.runtime.scheduleRecurringTasks();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 0);
});

test("return to draft waits for the active executor to finish writing", async () => {
  const f = fixture("started");
  f.task.status = "in_progress";
  assert.equal((await f.runtime.launchTask("project", f.task.id)).ok, true);
  const key = "project\0" + f.task.id;
  const active = f.runtime.activeAgents.get(key);
  const interrupted = Promise.withResolvers<void>();
  const interrupt = active.control.interrupt;
  active.control.interrupt = async () => { await interrupt(); interrupted.resolve(); };
  const returned = f.runtime.returnTaskToDraft("project", f.task.id, f.task.revision, "user");
  await interrupted.promise;
  assert.ok(!f.calls.some(call => call.args[0] === "return-to-draft"));
  assert.equal((await f.runtime.launchTask("project", f.task.id)).error.code, "CHAT_BUSY");
  f.completion.resolve({ reason: "Stopped", interrupted: true });
  assert.equal((await returned).data.status, "draft");
  assert.ok(!f.calls.some(call => call.args[0] === "block"));
});

test("launch uses saved limits when the watch still has the previous value", async () => {
  for (const limit of [3, 1, 0]) {
    const f = fixture("started");
    f.task.status = "in_progress";
    f.subscriptions.set("project", { board: { project: "project", tasks: [f.task], settings: { taskLimits: { executor: 2 } } }, listeners: [], tabs: new Set() });
    const previousLimits = { executor: 2 };
    const releases = [f.slots.acquire("project", "executor", previousLimits)!, f.slots.acquire("project", "executor", previousLimits)!];
    f.savedSettings.set("project", { taskLimits: { executor: limit } });
    const result = await f.runtime.launchTask("project", f.task.id);
    assert.equal(result.ok, limit !== 1, JSON.stringify(result));
    assert.equal(f.launched.length, limit === 1 ? 0 : 1);
    f.task.status = "review";
    f.completion.resolve({ interrupted: true, reason: "Test completed." });
    await new Promise(resolve => setImmediate(resolve));
    for (const release of releases) release();
  }
});

test("merge conflict repair and its next turn use reviewer capacity while the executor pool is full", async () => {
  const f = fixture("disconnect");
  const taskLimits = { executor: 1, reviewer: 1 };
  f.savedSettings.set("project", { taskLimits });
  const executor = f.slots.acquire("project", "executor", taskLimits)!;
  const reviewer = f.slots.acquire("project", "reviewer", taskLimits)!;
  const repair = () => f.runtime.launchTask("project", f.task.id, undefined, false, f.task.revision, undefined, false, true);
  assert.equal((await repair()).error.code, "REVIEWER_LIMIT");
  assert.equal(f.task.status, "review");
  assert.equal(f.calls.some(call => call.args[0] === "start"), false);
  reviewer();
  assert.equal((await repair()).ok, true);
  assert.equal(f.slots.available("project", "reviewer", taskLimits), 0);
  assert.equal(f.slots.available("project", "executor", taskLimits), 0);
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  assert.equal(f.slots.available("project", "reviewer", taskLimits), 0);
  f.task.status = "review";
  f.retryCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.slots.available("project", "reviewer", taskLimits), 1);
  assert.equal(f.slots.available("project", "executor", taskLimits), 0);
  executor();
});

test("the scheduler launches a due approved card once, waits for an executor slot and returns it to ready", async () => {
  const f = fixture("started", { id: "result", type: "agentMessage", phase: "final_answer", status: "completed", title: "", text: "Готово" });
  const dueAt = new Date(2000, 0, 1, 9).toISOString();
  f.task.status = "ready";
  f.task.schedule = { time: "09:00", nextAt: dueAt };
  const snapshot = { ...structuredClone(f.task), expertWorkPlanned: true };
  const taskLimits = { executor: 1 };
  const tasks = [
    { ...snapshot, id: "T-0000", schedule: { ...snapshot.schedule, paused: true } },
    { ...snapshot, id: "T-0002", status: "draft" }, { ...snapshot, id: "T-0003", status: "blocked" },
    { ...snapshot, id: "T-0004", unfinishedDependencies: ["T-0002"] },
    { ...snapshot, id: "T-0005", schedule: { time: "09:00", nextAt: new Date(2100, 0, 1, 9).toISOString() } }, snapshot,
  ];
  f.subscriptions.set("project", { board: { project: "project", tasks, settings: { taskLimits } },
    listeners: [], tabs: new Set([tab(), tab()]) });
  const release = f.slots.acquire("project", "executor", taskLimits)!;
  f.runtime.scheduleRecurringTasks();
  assert.equal(f.calls.length, 0);
  f.subscriptions.set("other", { board: { project: "other", tasks, settings: {} },
    listeners: [], tabs: new Set([tab()]) });
  f.runtime.scheduleRecurringTasks();
  f.runtime.scheduleRecurringTasks();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls.filter(call => call.args[0] === "start").map(call => [call.args[1], call.input.scheduled]), [[f.task.id, true]]);
  assert.ok(f.runtime.runningTasks.has("other\0" + f.task.id));
  assert.equal(f.task.status, "in_progress");
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.task.status, "ready");
  assert.equal(f.task.summary, "Готово");
  assert.ok(Date.parse(f.task.schedule.nextAt) > Date.now());
  assert.equal(f.slots.available("other", "executor"), 3);
  release();
});

test("pausing while waiting for a slot prevents launch across windows; an active pass finishes paused", async () => {
  for (const rule of [{ everyMinutes: 1 }, { time: "09:00" }]) {
    const f = fixture("started", { id: "result", type: "agentMessage", phase: "final_answer", status: "completed", title: "", text: "Completed" });
    f.task.status = "ready";
    f.task.schedule = { ...rule, nextAt: "2000-01-01T00:00:00Z" };
    Object.assign(f.task, { expertWorkPlanned: true });
    const watch = { board: { project: "project", tasks: [f.task], settings: { taskLimits: { executor: 1 } } },
      listeners: [], tabs: new Set([tab(), tab()]) };
    f.subscriptions.set("project", watch);
    const release = f.slots.acquire("project", "executor", { executor: 1 })!;
    f.runtime.scheduleRecurringTasks();
    Object.assign(f.task, changeTask(f.task, "update", { schedulePaused: true }));
    release();
    f.runtime.scheduleRecurringTasks();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launched.length, 0);
    Object.assign(f.task, changeTask(f.task, "update", { schedulePaused: false }));
    f.task.schedule!.nextAt = "2000-01-01T00:00:00Z";
    f.runtime.scheduleRecurringTasks();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launched.length, 1);
    Object.assign(f.task, changeTask(f.task, "update", { schedulePaused: true }));
    assert.ok(f.runtime.runningTasks.has("project\0" + f.task.id));
    f.completion.resolve(undefined);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.task.status, "ready", JSON.stringify(f.task.blocked));
    assert.equal(f.task.schedule!.paused, true);
    f.runtime.scheduleRecurringTasks(Date.now() + 86400000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launched.length, 1);
  }
});

test("each board has separate pools with per-role inheritance and unlimited overrides", () => {
  const slots = createAgentSlots();
  assert.deepEqual(slots.limits, { executor: 3, manager: 0, reviewer: 2 });
  assert.equal(parseAgentLimits({ executor: 1.5, manager: 1, reviewer: 1 }), undefined);
  assert.deepEqual(parseAgentLimits({ executor: 3, manager: -1, reviewer: 1 }), { executor: 3, manager: 0, reviewer: 1 });
  const manager = slots.acquire("one", "manager");
  const reviewer = slots.acquire("one", "reviewer");
  assert.ok(manager && reviewer);
  const secondManager = slots.acquire("one", "manager"); assert.ok(secondManager); secondManager();
  const secondReviewer = slots.acquire("one", "reviewer");
  assert.ok(secondReviewer);
  assert.equal(slots.acquire("one", "reviewer"), undefined);
  secondReviewer();
  assert.equal(slots.available("two", "manager"), Infinity);
  assert.equal(slots.available("two", "reviewer"), 2);
  assert.equal(slots.available("one", "executor", { manager: 0 }), 3);
  const extra = slots.acquire("one", "manager", { manager: 0 });
  assert.ok(extra);
  slots.configure({ executor: 2, manager: 1, reviewer: 2 });
  assert.equal(slots.available("one", "executor", { manager: 0 }), 2);
  assert.equal(slots.available("one", "reviewer", { reviewer: 1 }), 0);
  manager();
  manager();
  assert.equal(slots.available("one", "manager"), Infinity);
  extra();
  reviewer();
  assert.equal(slots.available("one", "manager"), Infinity);
  assert.equal(slots.available("one", "reviewer"), 2);
});

test("a full board preserves review feedback and another board can still launch", async () => {
  const f = fixture("started");
  f.task.status = "in_progress";
  const settings = { taskLimits: { executor: 1 } };
  f.subscriptions.set("full", { board: { project: "full", tasks: [f.task], settings }, listeners: [] });
  const release = f.slots.acquire("full", "executor", settings.taskLimits)!;
  assert.equal((await f.runtime.launchTask("full", f.task.id)).error.code, "EXECUTOR_LIMIT");
  assert.equal((await f.runtime.launchTask("other", f.task.id)).ok, true);
  f.task.status = "review";
  const returned = await f.runtime.launchTask("full", f.task.id, { input: { revision: f.task.revision, reason: "Fix the result." } });
  assert.equal(returned.ok, true);
  assert.equal(f.slots.entries("full").find(entry => entry.task === f.task.id)?.revision, f.task.revision);
  assert.equal(f.task.history.at(-1)?.text, "Fix the result.");
  assert.equal(f.launched.length, 1);
  Object.assign(f.task, changeTask(f.task, "update", {
    actor: "manager",
    note: "Clarified requirements.",
    description: "Updated while waiting.",
    criteria: ["Use the updated requirements."],
  }));
  f.runtime.scheduleAgentWork();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.slots.entries("full").filter(entry => entry.kind === "queue").length, 1);
  release();
  f.completion.resolve({ interrupted: true, reason: "Turn ended." });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  assert.equal(f.launched[1].description, "Updated while waiting.");
  assert.deepEqual(f.launched[1].criteria, ["Use the updated requirements."]);
  assert.equal(f.launched[1].feedback, "Fix the result.");
  assert.equal(f.slots.entries("full").length, 0);
  f.task.status = "review";
  f.retryCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.slots.available("full", "executor", settings.taskLimits), 1);
});

test("deferred executors wait for two occupied slots, follow limit changes and discard invalid requests", async () => {
  for (const action of ["release", "board-increase", "app-increase", "unlimited", "decrease", "cancel", "delete", "revision", "watch-lag"]) {
    const f = fixture("started");
    f.slots.configure({ executor: 2, manager: 1, reviewer: 1 });
    const settings: { taskLimits?: { executor: number } } = action === "app-increase" ? {} : { taskLimits: { executor: 2 } };
    const board = { project: "project", tasks: [f.task], settings };
    f.subscriptions.set("project", { board, listeners: [] });
    const first = f.slots.acquire("project", "executor", settings.taskLimits)!;
    const second = f.slots.acquire("project", "executor", settings.taskLimits)!;
    await f.runtime.launchTask("project", f.task.id, { input: { revision: f.task.revision, reason: "Fix" } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.slots.entries("project").length, 1, action);
    assert.equal(f.launched.length, 0, action);
    if (action === "release") first();
    if (action === "board-increase") settings.taskLimits!.executor = 3;
    if (action === "app-increase") f.slots.configure({ executor: 3, manager: 1, reviewer: 1 });
    if (action === "unlimited") settings.taskLimits!.executor = 0;
    if (action === "cancel") f.task.status = "cancelled";
    if (action === "delete") board.tasks = [];
    if (action === "revision") f.task.revision++;
    if (action === "watch-lag") board.tasks = [{ ...f.task, status: "review", revision: f.task.revision - 1 }];
    if (action === "decrease") { settings.taskLimits!.executor = 1; first(); }
    f.runtime.scheduleAgentWork();
    await new Promise(resolve => setImmediate(resolve));
    const waits = ["decrease", "revision", "watch-lag"].includes(action);
    const invalid = ["cancel", "delete"].includes(action);
    assert.equal(f.slots.entries("project").length, waits ? 1 : 0, action);
    assert.equal(f.launched.length, waits || invalid ? 0 : 1, action);
    if (waits) { board.tasks = [f.task]; first(); second(); f.runtime.scheduleAgentWork(); }
    await new Promise(resolve => setImmediate(resolve));
    if (waits) assert.equal(f.launched.length, 1, action);
    f.task.status = "review";
    f.completion.resolve(undefined);
    first(); second();
    await new Promise(resolve => setImmediate(resolve));
  }
});

test("an approved snapshot skips the redundant card read while the CLI checks the launch revision", async () => {
  const f = fixture("started");
  f.task.status = "ready";
  const snapshot = structuredClone(f.task);
  f.subscriptions.set("project", { board: { project: "project", tasks: [snapshot] }, listeners: [] });
  f.task.revision++;
  const stale = await f.runtime.launchTask("project", f.task.id, undefined, false, snapshot.revision);
  assert.equal(stale.error.code, "REVISION_CONFLICT");
  assert.deepEqual(f.calls.filter(call => call.args[0] !== "maintain").map(call => call.args[0]), ["start"]);
  assert.equal(f.launched.length, 0);
  f.calls.length = 0;
  snapshot.revision = f.task.revision;
  assert.equal((await f.runtime.launchTask("project", f.task.id, undefined, false, snapshot.revision)).ok, true);
  assert.deepEqual(f.calls.filter(call => call.args[0] !== "maintain").map(call => call.args[0]), ["start"]);
  f.task.status = "review";
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
});

test("ordinary executor checkpoints keep the task running in the same chat until submission", async () => {
  const f = fixture("started");
  f.task.status = "in_progress";
  const launched = await f.runtime.launchTask("project", f.task.id);
  assert.equal(launched.ok, true, JSON.stringify(launched.error));
  Object.assign(f.task, changeTask(f.task, "progress", { summary: "Implemented the queue.", nextStep: "Add review." }));
  assert.equal(f.task.status, "in_progress");
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  assert.equal(f.launched[1].nextStep, "Add review.");
  Object.assign(f.task, changeTask(f.task, "progress", { summary: "Added review.", nextStep: "Verify and submit." }));
  f.retryCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 3);
  assert.ok(f.launched.every(task => task.codexThreadId === previousThread && task.git.worktree === "worktree"));
  f.task.status = "review";
  f.finalCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 3);
  assert.equal(f.task.status, "review");
  assert.equal(f.runtime.projectOperations.size, 0);
});

test("the board follows up once when the executor exits without a changed checkpoint", async () => {
  const f = fixture("started");
  f.task.status = "in_progress";
  const launched = await f.runtime.launchTask("project", f.task.id);
  assert.equal(launched.ok, true, JSON.stringify(launched.error));
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  f.retryCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  assert.equal(f.task.status, "blocked");
  assert.match(f.task.blocked!.reason, /without submitting or changing the saved progress/);
});

test("a completed turn respects a blocker, an explicit stop and an access denial", async () => {
  for (const kind of ["blocker", "stop", "denied"]) {
    const f = fixture("started", kind === "denied" ? {
      id: "approval", type: "autoApprovalReview", status: "denied", title: "Access", text: "Denied",
    } : undefined);
    f.task.status = "in_progress";
    assert.equal((await f.runtime.launchTask("project", f.task.id)).ok, true);
    if (kind === "blocker") Object.assign(f.task, changeTask(f.task, "block", { reason: "Missing input", condition: "Supply input" }));
    if (kind === "stop") await f.runtime.activeAgents.get("project\0" + f.task.id).control.interrupt();
    f.completion.resolve(undefined);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launched.length, 1);
    assert.equal(f.task.status, "blocked");
    assert.match(f.task.blocked!.reason, kind === "blocker" ? /Missing input/ : kind === "stop" ? /The user stopped/ : /Access denied/);
  }
});

test("a manager grant continues a sandboxed executor with full access without blocking the card", async () => {
  const f = fixture("started", { id: "approval", type: "autoApprovalReview", status: "denied", title: "Sandbox access", text: "Denied" });
  f.task.status = "in_progress";
  assert.equal((await f.runtime.launchTask("project", f.task.id)).ok, true);
  assert.equal(f.launched[0].fullAccess, false);
  f.access.full = true;
  f.completion.resolve({ interrupted: true, reason: "The board interrupted the old turn." });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  assert.equal(f.launched[1].fullAccess, true);
  assert.equal(f.launched[1].codexThreadId, previousThread);
  assert.equal(f.launched[1].git.worktree, "worktree");
  assert.equal(f.task.status, "in_progress");
  assert.ok(f.calls.every(call => !call.input?.entries?.some((entry: RunActivity) => entry.id === "codex-interrupted")));
  f.task.status = "review";
  f.retryCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!f.calls.some(call => call.args[0] === "block"));
  assert.equal(f.task.status, "review");
});

test("automatic continuation waits for a slot if the board limit falls during work", async () => {
  const f = fixture("started");
  f.task.status = "in_progress";
  const settings = { taskLimits: { executor: 2 } };
  f.subscriptions.set("project", { board: { project: "project", tasks: [f.task], settings }, listeners: [] });
  const release = f.slots.acquire("project", "executor", settings.taskLimits)!;
  assert.equal((await f.runtime.launchTask("project", f.task.id)).ok, true);
  settings.taskLimits.executor = 1;
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 1);
  assert.equal(f.slots.entries("project").length, 1);
  release();
  f.runtime.scheduleAgentWork();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  f.retryCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  assert.equal(f.task.status, "blocked");
});

test("a recovered turn keeps its result without starting another turn", async () => {
  for (const outcome of [
    undefined,
    { interrupted: true, reason: "Interrupted by Codex" },
    { reason: "Provider turn failed" },
    { disconnected: true, reason: "Provider connection lost" },
  ]) {
    const f = fixture("recovered");
    f.task.status = "in_progress";
    f.subscriptions.set("project", { board: { project: "project", tasks: [f.task], settings: {} }, listeners: [] });
    f.slots.defer("project", f.task.id, { revision: f.task.revision });
    f.runtime.scheduleAgentWork();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launched.length, 1);
    f.access.full = true;
    f.completion.resolve(outcome);
    await new Promise(resolve => setImmediate(resolve));
    const reason = outcome?.interrupted ? undefined : outcome?.reason;
    assert.equal(f.task.status, reason ? "blocked" : "in_progress");
    assert.equal(f.task.blocked?.reason, reason);
    assert.equal(f.launched.length, 1);
    assert.equal(f.slots.entries("project").length, 0);
    assert.equal(f.runtime.activeAgents.size, 0);
  }
});

test("an explicit writer conflict keeps the original executor request eligible for another check", async () => {
  const f = fixture("started", undefined, true);
  const project = "project";
  const task = f.task;
  task.status = "in_progress";
  f.subscriptions.set(project, { board: { project, tasks: [task], settings: {} }, listeners: [] });
  f.slots.defer(project, task.id, { revision: task.revision, restart: { threadId: previousThread, cwd: "worktree" } });
  const previous = { threadId: previousThread, clientId: "saved-client", turnId: "saved-turn" };
  runtimeTransaction(f.location(project), entries => {
    const checkpoint = entries.find(entry => entry.kind === "queue")!;
    checkpoint.turnRequest = previous;
    checkpoint.confirmPreviousTurn = true;
  });
  const pending = () => f.slots.entries(project).find(entry => entry.kind === "queue")!;
  const makeDue = () => runtimeTransaction(f.location(project), entries => {
    entries.find(entry => entry.kind === "queue")!.turnRecovery!.notBefore = 0;
  });
  f.recovery.writerBusy = true;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) makeDue();
    f.runtime.scheduleAgentWork();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.recovery.reads, attempt + 1);
    assert.deepEqual(pending().turnRequest, previous);
    assert.equal(pending().restart?.cwd, "worktree");
    assert.equal(pending().turnRecovery?.writerBusy, true);
    assert.ok(pending().turnRecovery!.notBefore > Date.now());
    assert.equal(turnRecoveryDue(pending(), Date.now()), false);
    assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot"));
  }
  assert.equal(f.launched.length, 0);
  f.recovery.writerBusy = false;
  f.recovery.verdict = "crashed";
  makeDue();
  f.runtime.scheduleAgentWork();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.recovery.reads, 6);
  assert.equal(f.launched.length, 0);
  f.runtime.scheduleAgentWork();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 1);
  assert.equal(f.launched[0].codexThreadId, previousThread);
  task.status = "review";
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot" && entry.kind !== "queue"));
});

test("the dispatcher rechecks a legacy crash checkpoint before preparing exactly one continuation", async () => {
  const f = fixture("started", undefined, true);
  const project = "project";
  const task = f.task;
  task.status = "in_progress";
  f.subscriptions.set(project, { board: { project, tasks: [task], settings: {} }, listeners: [] });
  f.slots.defer(project, task.id, { revision: task.revision, restart: { threadId: previousThread, cwd: "worktree" } });
  const previous = { threadId: previousThread, clientId: "saved-client", turnId: "saved-turn" };
  runtimeTransaction(f.location(project), entries => {
    const checkpoint = entries.find(entry => entry.kind === "queue")!;
    checkpoint.turnRequest = previous;
    checkpoint.confirmPreviousTurn = true;
  });
  f.recovery.reason = "The previous writer could not be ruled out";
  const manualCheck = (manual: boolean | { recovery: string } = true) =>
    f.runtime.launchTask(project, task.id, undefined, false, undefined, undefined, false, false, false, false, manual);
  const unconfirmed = await manualCheck();
  assert.equal(unconfirmed.error.code, "CODEX_START_UNCONFIRMED");
  assert.equal(f.recovery.reads, 1);
  assert.equal(f.launched.length, 0);
  assert.ok(!f.calls.some(({ args }) => args[0] === "start"));
  const waiting = f.slots.entries(project).find(entry => entry.kind === "queue");
  assert.deepEqual(waiting?.turnRequest, previous);
  assert.equal(waiting?.turnRecovery?.reason, f.recovery.reason);
  assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot"));
  f.runtime.scheduleAgentWork();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.recovery.reads, 1);

  runtimeTransaction(f.location(project), entries => {
    entries.find(entry => entry.kind === "queue")!.turnRecovery!.attempts = 4;
  });
  f.recovery.reason = "";
  f.recovery.verdict = "crashed";
  const retry = { recovery: previous.clientId };
  const [first, concurrent] = await Promise.all([manualCheck(retry), manualCheck(retry)]);
  assert.equal(first.ok, true);
  assert.equal(concurrent.error.code, "LAUNCH_IN_PROGRESS");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.recovery.reads, 2);
  assert.equal(f.launched.length, 1);
  assert.equal(f.launched[0].codexThreadId, previousThread);
  assert.equal(f.calls.filter(({ args }) => args[0] === "start").length, 1);
  task.status = "review";
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot" && entry.kind !== "queue"));
  assert.equal(f.runtime.activeAgents.size, 0);
  task.status = "in_progress";
  assert.equal((await manualCheck(retry)).error.code, "INVALID_TRANSITION");
  assert.equal(f.launched.length, 1);
});

test("a delayed history recheck leaves an explicitly stopped executor blocked", async () => {
  const f = fixture("started", undefined, true);
  const task = f.task;
  task.status = "blocked";
  task.blocked = { reason: "Stopped", condition: "Resume explicitly", executorStopped: true };
  const before = structuredClone(task);

  const result = await f.runtime.launchTask("project", task.id, undefined, false, undefined, undefined,
    false, false, false, false, { recovery: "stale-client" });

  assert.equal(result.error?.code, "INVALID_TRANSITION");
  assert.deepEqual(task, before);
  assert.deepEqual(f.calls.map(({ args }) => args[0]), ["show"]);
  assert.equal(f.recovery.reads, 0);
  assert.equal(f.launched.length, 0);
  assert.ok(f.slots.entries("project").every(entry => entry.kind !== "slot" && entry.kind !== "queue"));

  const resumed = await f.runtime.launchTask("project", task.id, undefined, false, undefined, undefined,
    false, false, false, false, true);
  assert.equal(resumed.ok, true);
  assert.equal(task.status, "in_progress");
  assert.equal(f.calls.find(({ args }) => args[0] === "resume")?.input.queueExecutor, true);
});

test("an unconfirmed App Server disconnect blocks duplicate launches and releases the slot", async () => {
  const disconnected = { reason: "The Codex process closed.", disconnected: true, unconfirmed: true };
  const f = fixture("disconnect");
  f.task.status = "in_progress";
  assert.equal((await f.runtime.launchTask("project", f.task.id)).ok, true);
  f.completion.resolve(disconnected);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 1);
  assert.equal(f.task.status, "blocked");
  assert.equal(f.task.blocked?.unconfirmedTurn, true);
  assert.equal(f.task.codexThreadId, previousThread);
  assert.equal(f.task.git?.worktree, "worktree");
  assert.equal(f.slots.entries("project").length, 0);
  assert.equal((await f.runtime.launchTask("project", f.task.id)).error.code, "INVALID_TRANSITION");
  assert.equal(f.launched.length, 1);
  assert.equal(f.runtime.projectOperations.size, 0);
});

test("a busy board leaves the task resumable when it cannot link a new executor chat", async () => {
  const f = fixture("board-busy");
  f.task.status = "in_progress";
  const result = await f.runtime.launchTask("project", f.task.id);
  assert.equal(result.error.code, "BOARD_BUSY");
  assert.equal(f.task.status, "in_progress");
  assert.equal(f.task.codexThreadId, undefined);
  assert.equal(f.runtime.activeAgents.size, 0);
  assert.equal(f.runtime.projectOperations.size, 0);
  assert.ok(!f.calls.some(call => call.args[0] === "block"));
});

test("the board leaves submitted or explicitly stopped work alone after a disconnect", async () => {
  for (const stop of [false, true]) {
    const f = fixture("disconnect");
    f.task.status = "in_progress";
    assert.equal((await f.runtime.launchTask("project", f.task.id)).ok, true);
    if (stop) await f.runtime.activeAgents.get("project\0" + f.task.id).control.interrupt();
    else f.task.status = "review";
    f.completion.resolve({ reason: "The Codex process closed.", disconnected: true, unconfirmed: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launched.length, 1);
    assert.equal(f.task.status, stop ? "blocked" : "review");
    assert.equal(f.task.blocked?.unconfirmedTurn, stop ? true : undefined);
    assert.equal(f.runtime.projectOperations.size, 0);
  }
});

test("Codex interruptions stay resumable unless stopped on the board or access was denied", async () => {
  for (const outcome of ["interrupted", "stopped", "denied"]) {
    const f = fixture("started", outcome === "denied" ? {
      id: "access-denied", type: "autoApprovalReview", status: "denied", title: "Access", text: "Denied",
    } : undefined);
    f.task.status = "in_progress";
    assert.equal((await f.runtime.launchTask("project", f.task.id)).ok, true);
    if (outcome === "stopped") await f.runtime.activeAgents.get("project\0" + f.task.id).control.interrupt();
    f.completion.resolve({ reason: "Provider cancelled the turn.", interrupted: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launched.length, 1);
    assert.equal(f.task.codexThreadId, previousThread);
    assert.equal(f.task.status, outcome === "interrupted" ? "in_progress" : "blocked");
    if (outcome === "interrupted") {
      const journal = f.calls.find(call => call.args[0] === "run-log");
      assert.ok(journal?.input.entries.some((item: RunActivity) =>
        item.status === "interrupted" && item.text.includes("Provider cancelled the turn.")));
      assert.ok(!f.calls.some(call => call.args[0] === "block"));
    } else {
      assert.match(f.task.blocked!.reason, outcome === "stopped" ? /The user stopped/ : /Access denied by Auto-review/);
    }
    assert.equal(f.runtime.projectOperations.size, 0);
  }
});

test("closing a project leaves its tasks resumable during launch and execution", async () => {
  for (const outcome of ["closing", "started"] as const) {
    const f = fixture(outcome);
    f.task.status = "in_progress";
    const launch = f.runtime.launchTask("project", f.task.id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launched.length, 1);
    const closing = f.runtime.confirmProjectClose({ window: {} }, [{ project: "project" }]);
    await new Promise(resolve => setImmediate(resolve));
    f.completion.resolve({ reason: "The project was closed." });
    const release = await closing;
    assert.ok(release);
    assert.equal(f.runtime.closingProjects.get("project"), 1);
    release();
    assert.equal(f.runtime.closingProjects.size, 0);
    assert.equal((await launch).ok, outcome === "started");
    assert.equal(f.task.status, "in_progress");
    assert.equal(f.task.git?.worktree, "worktree");
    assert.ok(!f.calls.some(call => call.args[0] === "block"));
    const journal = f.calls.find(call => call.args[0] === "run-log");
    assert.ok(journal?.input.entries.some((item: { text: string }) => item.text === "The project was closed."));
    assert.equal(f.runtime.runningTasks.size, 0);
    assert.equal(f.runtime.projectOperations.size, 0);
  }
});

test("closing a project during continuation does not turn the aborted launch into a blocker", async () => {
  const f = fixture("closing-on-retry");
  f.task.status = "in_progress";
  assert.equal((await f.runtime.launchTask("project", f.task.id)).ok, true);
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  const release = await f.runtime.confirmProjectClose({ window: {} }, [{ project: "project" }]);
  assert.ok(release);
  release();
  assert.equal(f.runtime.closingProjects.size, 0);
  assert.equal(f.task.status, "in_progress");
  assert.equal(f.task.codexThreadId, previousThread);
  assert.ok(!f.calls.some(call => call.args[0] === "block"));
  assert.equal(f.runtime.projectOperations.size, 0);
});

test("closing identifies a maintenance operation even with no running executor", async () => {
  const f = fixture("started");
  assert.equal(f.runtime.runningTasks.size, 0);
  const operation = f.runtime.beginOperation("project", "Worktree cleanup · T-0090");
  operation.controller.signal.addEventListener("abort", operation.finish, { once: true });
  const release = await f.runtime.confirmProjectClose({ window: {} }, [{ project: "project" }]);
  assert.ok(release);
  release();
  assert.equal(f.runtime.closingProjects.size, 0);
  assert.equal(f.closeDialogs[0]?.detail, "project\nWorktree cleanup · T-0090");
  assert.match(f.closeDialogs[0]?.message ?? "", /operations in progress/);
  assert.equal(f.runtime.projectOperations.size, 0);
});

test("restart interrupts all projects without prompting and releases their closing guards", async () => {
  const f = fixture("started");
  const tabs = [{ project: "project" }, { project: "other" }, { project: "project" }];
  for (let cycle = 0; cycle < 3; cycle++) {
    const operations = ["project", "other", "background"].map(project => f.runtime.beginOperation(project, "Active agent"));
    for (const operation of operations) {
      operation.controller.signal.addEventListener("abort", () => {
        assert.equal(f.runtime.closingProjects.size, 3);
        operation.finish();
      }, { once: true });
    }
    const release = await f.runtime.confirmProjectClose(undefined, tabs);
    assert.ok(release);
    assert.ok(operations.every(operation => operation.controller.signal.aborted));
    assert.equal(f.closeDialogs.length, 0);
    assert.equal(f.runtime.projectOperations.size, 0);
    assert.equal(f.runtime.closingProjects.size, 3);
    release();
    assert.equal(f.runtime.closingProjects.size, 0);
  }
});

test("restart advances when an interrupted operation does not acknowledge cancellation", async () => {
  const f = fixture("started");
  for (let cycle = 0; cycle < 3; cycle++) {
    const stalled = f.runtime.beginOperation("background", "Unresponsive executor");
    const cooperative = f.runtime.beginOperation("project", "Responsive manager");
    cooperative.controller.signal.addEventListener("abort", cooperative.finish, { once: true });
    const fallback = setTimeout(stalled.finish, 150);
    try {
      const release = await f.runtime.confirmProjectClose(undefined, [{ project: "project" }], 10);
      assert.ok(stalled.controller.signal.aborted);
      assert.ok(cooperative.controller.signal.aborted);
      assert.ok(f.runtime.projectOperations.has("background"), "restart waited for the unresponsive operation");
      assert.equal(f.runtime.projectOperations.has("project"), false);
      assert.equal(f.runtime.closingProjects.size, 2);
      release();
    } finally {
      clearTimeout(fallback);
      stalled.finish();
    }
    assert.equal(f.closeDialogs.length, 0);
    assert.equal(f.runtime.projectOperations.size, 0);
    assert.equal(f.runtime.closingProjects.size, 0);
  }
});

test("the first writer refusal queues the same chat and only resumes after history is confirmed", async () => {
  const f = fixture("started", undefined, true);
  const project = "project";
  f.task.status = "in_progress";
  const settings = { autoMode: true, autoQueue: { paused: false, held: [] as string[], order: [], revision: 12 } };
  f.subscriptions.set(project, { board: { project, tasks: [f.task], settings }, listeners: [], tabs: [], reviewerRuns: new Map() });
  f.startupFailures.push(Object.assign(new Error("Chat has an active writer"), { code: "CODEX_THREAD_BUSY" }),
    Object.assign(new Error("Latest turn has no completion timestamp"), { code: "CODEX_START_UNCONFIRMED" }));
  const pending = () => f.slots.entries(project).find(entry => entry.kind === "queue");
  const makeDue = () => runtimeTransaction(f.location(project), entries => {
    entries.find(entry => entry.kind === "queue")!.writerRetryAt = 0;
  });
  const tick = async () => {
    f.runtime.scheduleAgentWork();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.automationErrors, []);
  };
  assert.equal((await f.runtime.launchTask(project, f.task.id)).ok, true);
  assert.equal(f.task.status, "in_progress");
  assert.deepEqual(pending()?.restart, { threadId: previousThread, cwd: "worktree" });
  assert.ok(pending()!.writerRetryAt! > Date.now());
  assert.equal(pending()?.turnRequest, undefined);
  makeDue();
  settings.autoQueue.held = [f.task.id];
  await tick();
  assert.equal(f.launched.length, 1);
  settings.autoQueue.held = [];
  settings.autoQueue.paused = true;
  await tick();
  assert.equal(f.launched.length, 1);
  settings.autoQueue.paused = false;
  await tick();
  assert.equal(f.launched.length, 2);
  assert.equal(f.launched[1].confirmLatestTurn, true);
  assert.equal(f.calls.findLast(call => call.args[0] === "start")?.input.autoQueueRevision, 12);
  assert.ok(pending()!.writerRetryAt! > Date.now());
  assert.equal(pending()?.turnRequest, undefined);
  makeDue();
  await tick();
  assert.equal(f.launched.length, 3);
  assert.equal(f.launched[2].codexThreadId, previousThread);
  assert.equal(f.launched[2].confirmLatestTurn, true);
  assert.equal(pending(), undefined);
  f.task.status = "review";
  f.finalCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runtime.activeAgents.size, 0);
});

test("saved review feedback survives a pending or failed follow-up launch", async () => {
  for (const outcome of ["busy", "failed"] as const) {
    const f = fixture(outcome, undefined, true);
    const result = await f.runtime.launchTask("project", f.task.id, { input: { revision: f.task.revision, reason: "Keep board images loaded" } });
    assert.equal(result.ok, true);
    assert.equal(result.data.status, outcome === "busy" ? "in_progress" : "blocked");
    assert.equal(result.data.revision, f.task.revision);
    assert.equal(f.task.history.at(-1)?.text, "Keep board images loaded");
    assert.equal(f.calls.filter(call => call.args[0] === "request-changes").length, 1);
    assert.equal(f.runtime.projectOperations.size, 0);
  }
});

test("stale feedback fails before changing the task or starting a provider", async () => {
  const f = fixture("busy");
  const result = await f.runtime.launchTask("project", f.task.id, { input: { revision: -1, reason: "Feedback" } });
  assert.equal(result.error.code, "REVISION_CONFLICT");
  assert.equal(f.task.status, "review");
  assert.equal(f.launched.length, 0);
  assert.equal(f.runtime.projectOperations.size, 0);
});

test("explicit continuation uses a new chat and the same worktree, and records the previous chat ID", async () => {
  const f = fixture("started");
  f.task.status = "blocked";
  f.task.blocked = { reason: "already has an active writer", condition: "Continue in a new chat." };
  const result = await f.runtime.launchTask("project", f.task.id, undefined, "user");
  assert.equal(result.ok, true);
  assert.equal(f.launched[0].codexThreadId, undefined);
  assert.equal(f.launched[0].git.worktree, "worktree");
  assert.equal(f.launched[0].execution.model, "executor-model");
  assert.equal(f.launched[0].execution.effort, "low");
  assert.equal(f.task.codexThreadId, nextThread);
  assert.ok(f.task.history.at(-1)?.text?.includes(previousThread));
  f.task.status = "review";
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runtime.runningTasks.size, 0);
  assert.equal(f.runtime.projectOperations.size, 0);
});

test("new-chat launch rechecks task state after the confirmation dialog", async () => {
  const f = fixture("started");
  f.task.status = "in_progress";
  const result = await f.runtime.launchTask("project", f.task.id, undefined, "user");
  assert.equal(result.error.code, "INVALID_INPUT");
  assert.equal(f.launched.length, 0);
  assert.equal(f.task.codexThreadId, previousThread);
  assert.equal(f.runtime.projectOperations.size, 0);
});

test("the manager can replace a busy chat after its last turn ends", async () => {
  const f = fixture("started");
  f.task.status = "blocked";
  f.task.blocked = { reason: "already has an active writer", condition: "Continue in a new chat." };
  const revision = f.task.revision;
  const continueTask = (expectedRevision: number) =>
    f.runtime.launchTask("project", f.task.id, undefined, "manager", expectedRevision);
  assert.equal((await continueTask(revision + 1)).error.code, "REVISION_CONFLICT");
  assert.equal(f.previousTurn.reads, 0);
  f.previousTurn.status = "interrupted";
  f.previousTurn.completedAt = null;
  assert.equal((await continueTask(revision)).error.code, "CODEX_TURN_UNFINISHED");
  assert.equal(f.task.status, "blocked");
  assert.equal(f.task.revision, revision);
  assert.equal(f.task.codexThreadId, previousThread);
  assert.equal(f.launched.length, 0);
  f.previousTurn.status = "completed";
  f.previousTurn.completedAt = 2;
  assert.equal((await continueTask(revision)).ok, true);
  assert.equal(f.launched[0].codexThreadId, undefined);
  assert.equal(f.launched[0].git.worktree, "worktree");
  assert.equal(f.task.codexThreadId, nextThread);
  assert.match(f.task.history.at(-1)?.text ?? "", new RegExp("`" + previousThread + "`"));
  assert.doesNotMatch(f.task.history.at(-1)?.text ?? "", /codex:\/\//);
  f.task.status = "review";
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runtime.projectOperations.size, 0);
});

test("retrying a missing executor chat records the previous chat ID and keeps the worktree", async () => {
  const f = fixture("missing");
  f.task.status = "blocked";
  f.task.blocked = { reason: "no rollout found for thread id " + previousThread, condition: "Resume the task." };
  const revision = f.task.revision;
  assert.equal((await f.runtime.launchTask("project", f.task.id, undefined, false, revision - 1)).error.code, "REVISION_CONFLICT");
  assert.equal(f.task.status, "blocked");
  assert.equal(f.launched.length, 0);
  const result = await f.runtime.launchTask("project", f.task.id, undefined, false, revision);
  assert.equal(result.ok, true);
  assert.equal(result.data.status, "in_progress");
  assert.equal(f.launched[0].codexThreadId, previousThread);
  assert.equal(f.launched[0].git.worktree, "worktree");
  assert.equal(f.task.codexThreadId, nextThread);
  assert.match(f.task.history.at(-1)?.text ?? "", new RegExp("`" + previousThread + "`"));
  assert.doesNotMatch(f.task.history.at(-1)?.text ?? "", /codex:\/\//);
  f.task.status = "review";
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runtime.projectOperations.size, 0);
});

test("new-chat continuation requires an explicit confirmation and a matching blocked task", async () => {
  const handlerNode = parsed.statements.find(node => ts.isExpressionStatement(node) &&
    node.getText(parsed).startsWith('ipcMain.handle("board:launchTask",'))!;
  let handler: (...args: unknown[]) => Promise<any>;
  let response = 0;
  let launches = 0;
  const task = { status: "blocked", codexThreadId: previousThread, blocked: { reason: "already has an active writer" } };
  runInNewContext(stripTypeScriptTypes(handlerNode.getText(parsed)), {
    ipcMain: { handle: (_name: string, callback: typeof handler) => { handler = callback; } },
    stateOf: () => ({ project: "project", window: {} }), taskIdPattern, cliFailure: failure,
    t: (key: string, parameters = {}) => localization.text(key, parameters, "en"), localization, callCli: async () => ({ ok: true, data: task }),
    dialog: { showMessageBox: async (_window: unknown, options: { defaultId: number; cancelId: number }) => {
      assert.equal(options.defaultId, 0); assert.equal(options.cancelId, 0); return { response };
    } },
    launchTask: async (_project: string, _id: string, _request: unknown, newThread: string) => {
      assert.equal(newThread, "user"); launches++; return { ok: true };
    },
  });
  assert.equal((await handler!({}, "T-0001", { newThread: true })).ok, true);
  assert.equal(launches, 0);
  response = 1;
  assert.equal((await handler!({}, "T-0001", { newThread: true })).ok, true);
  assert.equal(launches, 1);
  task.status = "review";
  assert.equal((await handler!({}, "T-0001", { newThread: true })).error.code, "INVALID_INPUT");
  assert.equal(launches, 1);
});


test("restored acceptance completes checked results once and stops an orphaned repair", async () => {
  for (const phase of ["checking", "running"] as const) {
    const f = fixture("started");
    f.task.acceptanceRepair = { phase, targetHead: "a".repeat(40), attempts: 1, message: "fix: integrate result" };
    f.subscriptions.set("project", { board: { project: "project", tasks: [f.task], settings: { autoMode: false } }, listeners: [], tabs: new Set([1, 2]) });
    f.runtime.scheduleRecurringTasks(); f.runtime.scheduleRecurringTasks();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launched.length, 0);
    assert.equal(f.calls.filter(call => call.args[0] === "accept").length, 1);
    assert.equal(f.task.status, phase === "checking" ? "done" : "review");
    if (phase === "running") assert.equal(f.task.acceptanceRepair?.phase, "failed");
    f.runtime.scheduleRecurringTasks();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.filter(call => call.args[0] === "accept").length, 1);
  }
});


test("a pending acceptance cannot launch a separate executor or reviewer context", async () => {
  const f = fixture("started");
  f.task.acceptanceRepair = { phase: "queued", targetHead: "a".repeat(40), attempts: 0, message: "fix: integrate" };
  const result = await f.runtime.launchTask("project", f.task.id, undefined, false, f.task.revision, {}, false, true);
  assert.equal(result.error.code, "ACCEPTANCE_PENDING");
  assert.equal(f.launched.length, 0);
  assert.equal(f.calls.filter(call => call.args[0] === "start").length, 0);
});
