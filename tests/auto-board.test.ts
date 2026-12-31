import { writeBlocker } from "../src/cli/write-plan.ts";
import { fixture as integration, skip } from "./fixtures/integration.ts";
import { isManual } from "../src/cli/manual-board.ts";
import { mergeDeferred } from "../src/cli/merge-waits.ts";
import { autoQueuePaused } from "../src/cli/auto-queue.ts";
import localization from "../src/desktop/localization.cjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createAgentSlots } from "../src/desktop/agent-limits.ts";
import { confirmedQuota, providerLimitSource, type ProviderLimits } from "../src/desktop/provider-limits.ts";
import { planAccountQuota, quotaViewPaused, quotaViewState } from "../src/desktop/codex-quota-plan.ts";
import { isDeepStrictEqual } from "node:util";
import { availableRoleModel } from "../src/desktop/agent-settings.ts";
import { hasDispatchPlan, launchableTasks, needsExpertReassessment, nextReadyTask } from "../src/desktop/auto-queue.ts";
import { isManualExecutorRequest, matchesQueuedExecutor, turnRecoveryDue, turnRecoveryExhausted, waitingForWriter, type RuntimeEntry } from "../src/desktop/board-runtime.ts";
import { boardDecisions, goalCardQuestions, reserveWhileWaiting, pendingGoalInstructions, executorSnapshot, intervalDeadline, iterativeEnabled, type IterativeGoalState } from "../src/desktop/iterative-goal.ts";
import { confirmExecutorTurn } from "../src/desktop/codex-queued-turn.ts";
import { CodexRpcRejection } from "../src/desktop/codex-rpc.ts";
import { pendingReviewApprovals } from "../src/desktop/automation-delivery.ts";
import { reviewsAcceptanceRepair, taskAgentSettings, taskReviewMode, taskReviewModeVersion, usesIndependentReviewer } from "../src/cli/model.ts";
import { reviewSkillActionIssue } from "../src/cli/expert-team.ts";
import { DatabaseSync } from "node:sqlite";
import { LaunchWaits } from "../src/desktop/launch-waits.ts";
import { recordAcceptancePhase, recordProvider } from "../src/cli/timeline.ts";
import { initializeBoard, locateBoard, writeJson } from "../src/cli/storage.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";

const source = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
const dispatcherFunctions = ["managerQuotaPaused", "autoBoardState", "scheduleAutoBoard", "scheduleAgentWork", "taskQuotaProvider", "deferredExecutorGate", "nextDeferredExecutor",
  "launchDeferredExecutor", "resumeWaitingBoardGoal", "scheduleRecurringTasks", "autoBoardIdleUntil"];
const dispatcherState = ["autoBoards", "managerNoticeKey", "planNoticeKey", "expertReassessmentRetryDelay",
  "boardBusyReviewDelay", "projectClosing", "restartQuiescing"];
const code = parsed.statements.filter(node => ts.isFunctionDeclaration(node) &&
  dispatcherFunctions.includes(node.name?.text ?? "") ||
  ts.isVariableStatement(node) && node.declarationList.declarations.some(d => ts.isIdentifier(d.name) &&
    dispatcherState.includes(d.name.text)))
  .map(node => node.getText(parsed)).join("\n");

const quotaCode = parsed.statements.filter(node => ts.isFunctionDeclaration(node) &&
  ["quotaPlanPaused", "refreshQuota", "updateQuota", "updateQuotaPlan", "publishQuotaPlan", "applyRunningTurnPolicy"].includes(node.name?.text ?? ""))
  .map(node => node.getText(parsed)).join("\n");

function fixture(mode = "human", readVersion?: () => Promise<string | undefined>, quota?: {
  now: number;
  read: () => Promise<ProviderLimits>;
  api?: boolean;
  pacing?: boolean;
}) {
  const board: any = { project: "project", settings: { autoMode: true, reviewMode: mode, taskLimits: { executor: 1, reviewer: 1 } },
    tasks: [], managerInbox: [] };
  const watch: any = { board, tabs: new Set([{ window: { isDestroyed: () => false, webContents: {} } },
    { window: { isDestroyed: () => false, webContents: {} } }]), reviewerRuns: new Map() };
  const subscriptions = new Map([[board.project, watch]]);
  const boards = new Map([[board.project, board]]);
  const versions = new Map<string, string>();
  const versionChecks: string[] = [];
  const reads: string[] = [];
  let reconciliationTime: number | undefined;
  let iterativeGoal: IterativeGoalState | undefined;
  class FixtureDate extends Date {
    static now() {
      return quota?.now ?? reconciliationTime ?? Date.now();
    }
  }
  const slots = createAgentSlots();
  const queued: RuntimeEntry[] = [];
  const managers = new Map<string, any>(), dialogues = new Map<string, any>();
  const busy = new Map<string, () => void>();
  const launches: string[] = [], accepted: string[] = [], reviews: string[] = [], notices: any[] = [], calls: string[][] = [], errors: string[] = [];
  let afterLaunch: (() => void) | undefined, beforeAccept: ((id: string) => string | void) | undefined;
  let afterReviewRead: ((id: string) => string | void) | undefined, launchError: string | undefined;
  let reviewerReadRetryAt: number | undefined;
  let noticeError: string | undefined, blockError: string | undefined;
  const launchRequests: string[] = [];
  const blockReasons: string[] = [];
  let milestonesError: string | undefined, listError: string | undefined;
  let budgetFailure: string | undefined;
  let quotaPlanWaiting: boolean | "Codex" | "Kimi" = false;
  let exhausted = false;
  let recoveredProvider: string | undefined;
  let fallbackChain: { provider: string; model: string; effort: string }[] = [];
  const fail = (code: string) => ({ ok: false, error: { code, message: code } });
  const goalStarts: string[] = [];
  const plans: Record<string, unknown> = {
    Codex: { enabled: quota?.pacing, accounts: {} },
    Kimi: { enabled: false },
  };
  const polling = quota && {
    readProviderLimits: providerLimitSource(quota.read, FixtureDate.now),
    codexAuthMode: () => quota.api ? "api" : "profile",
    codexApiMode: undefined,
    confirmedQuota,
    quotaViewPaused,
    quotaViewState,
    planAccountQuota,
    isDeepStrictEqual,
    quotaRefresh: undefined,
    quotaRejectionRevision: 0,
    quotaPlanStatus: {},
    savedQuotaPlans: plans,
    quotaPlanSettings: (provider = "Codex") => plans[provider],
    applicationQuotaSchedule: () => ({ time: "00:00", changedAt: 0 }),
    quotaPlanFiles: { Codex: () => "plan" },
    writeJson: () => {},
    ownerNotificationStore: () => ({ observeReset: () => undefined }),
    quotaFile: () => "quota",
    rmSync: () => {},
    projectOperations: new Map(),
    publishProviderLimits: () => {},
    scheduleLimitChat: () => {},
    scheduleAutoReview: () => {},
    scheduleDraftDiscussions: () => {},
    console,
  };
  const runtime = runInNewContext(stripTypeScriptTypes(code + (quota ? "\n" + quotaCode : "")) +
    "\n({scheduleAutoBoard, scheduleAgentWork, scheduleRecurringTasks, resumeWaitingBoardGoal, autoBoards, pauseQuota: () => { quotaWait = true; }, " +
    "quotaPaused: () => Boolean(quotaWait), beginRestart: () => { restartQuiescing = true; }})", {
    Date: FixtureDate,
    quitPending: false,
    boardGoalClears: new Map(),
    windowStates: new Map(),
    boardThreadPath: () => "binding",
    readBoardThread: () => {
      if (iterativeGoal) {
        return undefined;
      }
      return { budgetDeferred: true, budgetCompletedTurnId: "confirmed", goal: { status: "active", objective: "Continue" } };
    },
    iterativeEnabled,
    readIterativeGoal: () => iterativeGoal ?? { enabled: false },
    resumeBoardGoal: (_sender: unknown, _board: unknown, objective: string) => {
      goalStarts.push(objective);
      managers.set("project", {});
    },
    quotaWait: undefined,
    quotaPlanSettings: (provider = "Codex") => ({
      enabled: quotaPlanWaiting === true || quotaPlanWaiting === provider || recoveredProvider === provider,
    }),
    quotaPlanPaused: (_now: number, provider = "Codex") => quotaPlanWaiting === true || quotaPlanWaiting === provider,
    quotaPlanStatus: new Proxy({}, { get(_target, provider) {
      const fresh = { enabled: true, observedAt: Date.now(), nextAt: Date.now() + 60_000 };
      if (provider === recoveredProvider) return fresh;
      if (exhausted) return { ...fresh, reason: "exhausted" };
    } }),
    app: { getPath: () => "/tmp" },
    roleModelChain: () => fallbackChain,
    latestProviderLimits: [],
    availableRoleModel,
    boardBudgetFailure: () => budgetFailure ? fail("BOARD_CODEX_BUDGET") : undefined,
    applicationUpdates: { installing: false },
    schedulingAgentWork: false,
    setImmediate,
    refreshQuota: async () => {},
    scheduleDraftDiscussionChecks: () => {},
    scheduleLimitChat: () => assert.fail("limit chat dispatch while quota is paused"),
    reviewTaskPaused: () => Boolean(budgetFailure || quotaPlanWaiting === true || exhausted || runtime.quotaPaused()),
    scheduleAutoReview: () => assert.fail("automatic review dispatch while quota is paused"),
    scheduleDraftDiscussions: () => assert.fail("draft discussion dispatch while quota is paused"),
    restoreMissingExecutorContinuations: () => {},
    subscriptions, closingProjects: new Set(), boardWorkRequests: managers, boardRequests: dialogues,
    scheduleMaintenance: async () => {},
    readAutoBoardVersion: async (project: string) => {
      versionChecks.push(project);
      if (readVersion) return readVersion();
      return versions.get(project);
    },
    backgroundManagerRequests: new Map(), boardGoalResumes: new Map(), chatRuns: new Set(),
    mergeDeferred,
    isManual, autoQueuePaused, writeBlocker, launchableTasks, needsExpertReassessment, nextReadyTask, pendingReviewApprovals,
    taskReviewMode, taskReviewModeVersion, reviewsAcceptanceRepair, usesIndependentReviewer,
    taskAgentSettings, reviewSkillActionIssue,
    currentActiveGoal: () => iterativeGoal?.goalId,
    goalMessages: () => [],
    intervalDeadline,
    hasDispatchPlan, boardDecisions, goalCardQuestions, reserveWhileWaiting, pendingGoalInstructions, executorSnapshot, runtimeEntries: () => queued,
    agentSlots: { ...slots, entries: () => queued, defer: (_: string, id: string) => {
      const index = queued.findIndex(entry => entry.task === id);
      if (index >= 0) queued.splice(index, 1);
    } },
    notifyRunChange: () => {},
    recordReviewReturnFailure: (_: string, task: RuntimeEntry & { id: string }, failure: RuntimeEntry["reviewReturnFailure"]) => {
      const entry = queued.find(entry => entry.task === task.id && entry.reviewReturn);
      assert.ok(entry);
      entry.reviewReturnFailure = failure;
      return true;
    },
    isManualExecutorRequest, matchesQueuedExecutor, turnRecoveryDue, turnRecoveryExhausted, waitingForWriter,
    queuedRecoveryDelay: new Set(), projectIdentity: (path: string) => path,
    executorBusy: (_: string, id: string) => busy.has(id), t: (key: string) => localization.text(key, {}, "en"),
    broadcastBoardChat: (_: string, __: string, value: any) => errors.push(value.error),
    reserveAgent: (_: string, role: "reviewer", _task: string, _revision: number | undefined, review: { id: string; mode: string }) =>
      !board.settings.autoMode || taskReviewMode(board.tasks.find((task: any) => task.id === review.id), board.settings) !== review.mode
        ? undefined : slots.acquire("project", role, board.settings.taskLimits),
    publishReviewActivity: () => {},
    recordAcceptancePhase: (_project: string, task: { id: string; revision: number }, result: "deferred", reason: string) => {
      if (watch.timelineRoot) {
        recordAcceptancePhase(watch.timelineRoot, task, result, reason);
      }
    },
    reviewSubmission: async (_: unknown, id: string, _retryLimit: number, _mode: string,
      onReadBusy?: (retryAfter: number) => void) => {
      reviews.push(id);
      if (reviewerReadRetryAt !== undefined) {
        onReadBusy?.(reviewerReadRetryAt);
        return;
      }
      const task = board.tasks.find((task: any) => task.id === id);
      if (!task.needsHuman) task.approvalTarget = task.reviewApprovalTargetHead = task.reviewTargetHead ?? "target";
    },
    runBoardRequest: async (...args: any[]) => {
      notices.push(args);
      if (noticeError) {
        const error = noticeError;
        noticeError = undefined;
        return fail(error);
      }
      return { ok: true, data: {} };
    },
    callCli: async (project: string, args: string[], input: any, options?: { retryBusy?: boolean }) => {
      calls.push([...args]);
      const board = boards.get(project)!;
      if (watch.runCli) {
        return watch.runCli(args, input);
      }
      const task = board.tasks.find((task: any) => task.id === args[1]);
      if (args[0] === "list") {
        reads.push(project);
        if (listError) { const error = listError; listError = undefined; return fail(error); }
        for (const task of board.tasks) task.unfinishedDependencies = (task.dependencies ?? []).filter((id: string) =>
          board.tasks.find((task: any) => task.id === id)?.status !== "done");
        return { ok: true, data: structuredClone(board) };
      }
      if (args[0] === "auto-queue" && input.checkPublications) {
        return { ok: true, data: board.settings.autoQueue };
      }
      if (args[0] === "milestones") {
        if (milestonesError) return fail(milestonesError);
        return { ok: true, data: { repository: "owner/repo", milestones: [{ number: 1, due_on: "2026-11-20T00:00:00Z" }] } };
      }
      if (args[0] === "review") {
        const error = afterReviewRead?.(task.id);
        if (error === "BOARD_BUSY") {
          assert.equal(options?.retryBusy, false);
        }
        if (error === "INVALID_TRANSITION") {
          return {
            ok: false,
            error: { code: error, message: error, details: { id: task.id, status: task.status } },
          };
        }
        if (error) return fail(error);
        return { ok: true, data: { revision: task.revision, targetHead: task.reviewTargetHead ?? "target", stale: task.reviewStale === true,
        reviewMode: taskReviewMode(task, board.settings), reviewModeVersion: taskReviewModeVersion(task, board.settings),
        reviewerApproval: { targetHead: task.approvalTarget ?? "target" } } };
      }
      if (args[0] === "accept") {
        const error = beforeAccept?.(task.id);
        if (error) return fail(error);
        if (!board.settings.autoMode || board.settings.reviewMode !== "reviewer") return fail("AUTO_MODE_DISABLED");
        assert.equal(input.actor, "manager");
        assert.equal(input.autoMode, true);
        assert.equal(input.revision, task.revision);
        assert.equal(input.targetHead, task.reviewTargetHead ?? "target");
        assert.equal(input.reviewModeVersion, taskReviewModeVersion(task, board.settings));
        accepted.push(task.id); task.status = "done";
      }
      if (args[0] === "block") {
        blockReasons.push(input.reason);
        if (blockError) { const error = blockError; blockError = undefined; return fail(error); }
        task.status = "blocked";
        board.managerInbox.push({ id: task.id, sequence: 1, kind: "block", blocked: { reason: input.reason, condition: input.condition } });
      }
      return { ok: true, data: task };
    },
    launchTask: async (_: string, id: string, ...args: any[]) => {
      launchRequests.push(id);
      if (args[10] === undefined && args[11] === undefined) {
        assert.equal(args[7], Boolean(board.settings.autoMode));
      } else {
        assert.equal(args[7], false);
      }
      if (launchError) { const error = launchError; launchError = undefined; return fail(error); }
      const task = board.tasks.find((task: any) => task.id === id);
      const release = slots.acquire("project", task.mergeRepair ? "reviewer" : "executor", board.settings.taskLimits);
      assert.ok(release, "dispatch exceeded its role limit");
      busy.set(id, release); launches.push(id);
      task.status = "in_progress";
      const pending = queued.findIndex(entry => entry.task === id);
      if (pending >= 0) queued.splice(pending, 1);
      afterLaunch?.();
      return { ok: true, data: {} };
    },
    ...polling,
  });
  const settle = async () => {
    for (let i = 0; i < (watch.integration ? 360 : 100); i++) {
      if (watch.integration) await new Promise(resolve => setTimeout(resolve, 500));
      else if (readVersion) await new Promise(resolve => setTimeout(resolve, 5));
      else await new Promise(resolve => setImmediate(resolve));
      if ([...subscriptions.values()].every(watch => !runtime.autoBoards.get(watch)?.running)) return;
    }
    throw new Error("Dispatcher did not settle");
  };
  const tick = async (now = Date.now(), throughScheduler = false) => {
    if (throughScheduler) {
      runtime.scheduleAgentWork();
    } else {
      runtime.scheduleAutoBoard(watch, now);
      runtime.scheduleAutoBoard(watch, now);
    }
    await settle();
  };
  const add = (id: string, fields: any = {}) => board.tasks.push({
    id, status: "ready", priority: "normal", revision: 1, expertWorkPlanned: true, expertReviewPlanned: true, ...fields,
  });
  const finish = (id: string) => {
    busy.get(id)?.(); busy.delete(id);
    const task = board.tasks.find((task: any) => task.id === id);
    task.status = "review"; task.revision++; task.reviewApproved = mode === "reviewer";
  };
  return { board, watch, slots, queued, launches, accepted, reviews, notices, calls, errors, tick, add, finish, managers, dialogues,
    reads, versionChecks, versions, settle,
    notify: () => runtime.scheduleAutoBoard(watch, Date.now()),
    setIterativeGoal: (state: IterativeGoalState) => {
      iterativeGoal = state;
      watch.runtime = [];
    },
    addBoard: (project: string, autoMode: boolean) => {
      const other = { ...structuredClone(board), project };
      other.settings.autoMode = autoMode;
      boards.set(project, other);
      subscriptions.set(project, { ...watch, board: other, reviewerRuns: new Map() });
    },
    reconcile: async (now: number) => {
      reconciliationTime = now;
      try {
        runtime.scheduleRecurringTasks(now);
        for (const watch of subscriptions.values()) runtime.scheduleAutoBoard(watch, now);
        await settle();
      } finally {
        reconciliationTime = undefined;
      }
    },
    goalStarts,
    resumeGoal: () => runtime.resumeWaitingBoardGoal(watch, false),
    launchRequests, blockReasons, beginRestart: () => runtime.beginRestart(),
    failBlock: (code: string) => { blockError = code; },
    failNotice: (code: string) => { noticeError = code; },
    failList: (code: string) => { listError = code; },
    setMilestonesError: (code?: string) => { milestonesError = code; },
    expireMilestones: () => { runtime.autoBoards.get(watch).milestonesAt = 0; },
    integrationAttempts: () => runtime.autoBoards.get(watch)?.integrations.size ?? 0,
    launchAttempts: () => runtime.autoBoards.get(watch)?.launches.size ?? 0,
    waitForBudget: (value: boolean) => { budgetFailure = value ? "exhausted" : undefined; },
    waitForQuotaPlan: (value: boolean | "Codex" | "Kimi") => { quotaPlanWaiting = value; },
    recoverPlan: (provider: string) => {
      recoveredProvider = provider;
      quotaPlanWaiting = provider === "Kimi" ? "Codex" : "Kimi";
    },
    exhaustPlan: () => {
      exhausted = true;
    },
    setModelChain: (chain: { provider: string; model: string; effort: string }[]) => { fallbackChain = chain; },
    setLimit: (limit: "exhausted" | "accounting" | "quota") => {
      if (limit === "quota") {
        runtime.pauseQuota();
      } else {
        budgetFailure = limit;
      }
    },
    afterLaunch: (callback: () => void) => { afterLaunch = callback; },
    beforeAccept: (callback: (id: string) => string | void) => { beforeAccept = callback; },
    afterReviewRead: (callback: (id: string) => string | void) => { afterReviewRead = callback; },
    retryReviewerReadAt: (time?: number) => { reviewerReadRetryAt = time; },
    failLaunch: (code: string) => { launchError = code; } };
}

test("three synchronized idle boards only check their versions on six recurring ticks", async () => {
  const f = fixture();
  f.addBoard("second", true);
  f.addBoard("third", true);
  f.addBoard("disabled", false);
  const active = ["project", "second", "third"];
  for (const project of active) f.versions.set(project, "initial");

  const start = Date.now();
  await f.reconcile(start);
  assert.deepEqual(f.reads, active);
  f.reads.length = 0;
  f.versionChecks.length = 0;

  for (let tick = 1; tick <= 6; tick++) {
    await f.reconcile(start + tick * 10_000);
  }
  assert.deepEqual(f.reads, []);
  assert.equal(f.versionChecks.length, 18);
  for (const project of active) {
    assert.equal(f.versionChecks.filter(checked => checked === project).length, 6);
  }
  assert.deepEqual(f.errors, []);
});

test("the next recurring tick detects an atomic card edit missed by the subscription", async () => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-auto-board-"));
  try {
    const versionSource = parsed.statements.find(node => ts.isFunctionDeclaration(node) &&
      node.name?.text === "readAutoBoardVersion");
    assert.ok(versionSource);
    const readVersion = runInNewContext(stripTypeScriptTypes(versionSource.getText(parsed)) +
      "\nreadAutoBoardVersion", { lstat, join });
    const folder = join(project, ".tasks");
    const card = join(folder, "tasks", "T-0001.json");
    mkdirSync(join(folder, "tasks"), { recursive: true });
    writeJson(join(folder, "board.json"), { tasks: { "T-0001": "tasks/T-0001.json" } });
    writeJson(card, { status: "draft" });
    const f = fixture("human", () => readVersion(project));
    f.add("T-0001", { status: "draft" });
    f.watch.board = structuredClone(f.board);
    const start = Date.now();
    await f.reconcile(start);
    assert.deepEqual(f.reads, ["project"]);

    writeJson(card, { status: "ready" });
    f.board.tasks[0].status = "ready";
    f.board.tasks[0].revision++;
    assert.equal(f.watch.board.tasks[0].status, "draft");
    await f.reconcile(start + 10_000);
    assert.deepEqual(f.launches, ["T-0001"]);
    assert.equal(f.calls[1][0], "list");
    await f.reconcile(start + 20_000);
    assert.deepEqual(f.launchRequests, ["T-0001"]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("an unchanged board resynchronizes when its subscription reconnects", async () => {
  const f = fixture();
  f.versions.set("project", "same");
  const start = Date.now();
  await f.reconcile(start);
  await f.reconcile(start + 10_000);
  assert.deepEqual(f.reads, ["project"]);

  f.watch.unavailable = true;
  await f.reconcile(start + 20_000);
  assert.deepEqual(f.reads, ["project"]);
  f.watch.unavailable = false;
  f.watch.snapshotRevision = 1;
  await f.tick(start + 20_000);
  await f.reconcile(start + 30_000);
  assert.deepEqual(f.reads, ["project", "project"]);
});

test("a known future schedule wakes the idle board at its deadline", async () => {
  const f = fixture();
  f.versions.set("project", "same");
  const start = Date.now();
  const due = start + 20_000;
  f.add("T-0001", { schedule: { nextAt: new Date(due).toISOString() } });
  await f.reconcile(start);
  await f.reconcile(start + 10_000);
  assert.deepEqual(f.reads, ["project"]);
  await f.reconcile(due);
  assert.equal(f.reads[1], "project");
  assert.deepEqual(f.launchRequests, ["T-0001"]);
});

test("the iterative goal wakes an idle board without a card write or duplicate turn", async () => {
  const f = fixture();
  f.versions.set("project", "same");
  const start = Date.now();
  await f.reconcile(start);
  await f.reconcile(start + 10_000);
  assert.deepEqual(f.reads, ["project"]);

  f.setIterativeGoal({ goalId: "goal", enabled: true, questions: [], intervalMs: 20_000, nextAt: start + 20_000 });
  await f.reconcile(start + 20_000);
  assert.deepEqual(f.reads, ["project", "project"]);
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0][4], "iterate");
});

for (const code of ["BOARD_BUSY", "BOARD_CORRUPT"]) {
  test("the iterative goal retains the event after " + code, async () => {
    const f = fixture();
    const start = Date.now();
    f.setIterativeGoal({ goalId: "goal", enabled: true, questions: [], intervalMs: 20_000, nextAt: start });
    f.failList(code);
    await f.reconcile(start);
    assert.deepEqual(f.errors, [code]);
    assert.equal(f.reads.length, 1);
    assert.equal(f.notices.length, 0);
    await f.reconcile(start + 1);
    assert.equal(f.notices.length, 1);
    assert.equal(f.notices[0][4], "iterate");
  });
}

test("a busy board snapshot defers dispatch without reporting a review failure", async () => {
  const f = fixture();
  f.versions.set("project", "idle");
  await f.tick();
  f.calls.length = 0;
  f.add("T-0001");
  f.versions.set("project", "changed");
  f.failList("BOARD_BUSY");
  await f.tick();
  assert.deepEqual(f.calls, [["list", "--compact"]]);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.launchRequests, []);

  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0001"]);
  assert.deepEqual(f.launches, ["T-0001"]);
  assert.deepEqual(f.errors, []);
});

test("incompatible review data prevents repeated integration reads for an approved submission", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", reviewApproved: true, approvalTarget: "old-target" });
  f.watch.reviewAdmissionError = "Invalid token usage for T-0001.";
  await f.tick();
  await f.tick();
  assert.equal(f.calls.some(([command]) => command === "review"), false);
  assert.deepEqual(f.reviews, []);
  assert.deepEqual(f.accepted, []);
});

test("a busy board snapshot defers automatic re-review until a fresh pass", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", reviewApproved: true, approvalTarget: "old-target" });
  f.failList("BOARD_BUSY");
  await f.tick();
  assert.deepEqual(f.calls, [["list", "--compact"]]);
  assert.deepEqual(f.reviews, []);
  assert.deepEqual(f.accepted, []);
  assert.deepEqual(f.errors, []);

  await f.tick();
  assert.deepEqual(f.reviews, ["T-0001"]);
  assert.deepEqual(f.errors, []);
});

test("a non-busy board snapshot failure is visible and prevents dispatch", async () => {
  const f = fixture();
  f.add("T-0001");
  f.failList("BOARD_CORRUPT");
  await f.tick();
  assert.deepEqual(f.calls, [["list", "--compact"]]);
  assert.deepEqual(f.launchRequests, []);
  assert.deepEqual(f.errors, ["BOARD_CORRUPT"]);
});

test("review-return-launch-recovery preserves a failed return while the board cannot record it", async () => {
  const f = fixture();
  f.add("T-0001", { status: "in_progress", revision: 3, reviewReturn: 1 });
  f.add("T-0002");
  f.queued.push({
    id: "queue:T-0001", owner: 0, kind: "queue", task: "T-0001", revision: 1, reviewReturn: true,
  });
  f.failLaunch("CODEX_LAUNCH_FAILED");
  await f.tick();
  assert.equal(f.queued[0]?.task, "T-0001", "the dispatcher must retain the return for recovery");
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.launches, ["T-0002"]);
  f.failBlock("BOARD_BUSY");
  await f.tick();
  assert.equal(f.queued[0]?.reviewReturnFailure?.reason, "CODEX_LAUNCH_FAILED");
  assert.equal(f.board.tasks[0].status, "in_progress");
  f.board.tasks[0].revision++;
  await f.tick();
  assert.equal(f.board.tasks[0].status, "blocked");
  assert.deepEqual(f.blockReasons, ["CODEX_LAUNCH_FAILED", "CODEX_LAUNCH_FAILED"]);
  assert.deepEqual(f.launchRequests, ["T-0001", "T-0002"]);
});

test("review-return-launch-recovery retries a busy launch after the operator resumes the queue", async () => {
  const f = fixture();
  f.add("T-0001", { status: "in_progress", reviewReturn: 1 });
  f.queued.push({
    id: "queue:T-0001", owner: 0, kind: "queue", task: "T-0001", revision: 1, reviewReturn: true,
  });
  f.failLaunch("BOARD_BUSY");
  await f.tick();
  f.board.settings.autoQueue = { paused: true, held: [], order: [], revision: 1 };
  f.board.tasks[0].revision++;
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0001"]);
  f.board.settings.autoQueue = { paused: false, held: [], order: [], revision: 2 };
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0001", "T-0001"]);
  assert.deepEqual(f.launches, ["T-0001"]);
  assert.deepEqual(f.errors, []);
});

test("review-return-launch-recovery requires evidence for the same request before starting again", async () => {
  const reference = { threadId: "thread", clientId: "original-request" };
  const original = {
    id: "original-turn", status: "inProgress", completedAt: null as number | null,
    items: [{ type: "userMessage", clientId: reference.clientId }],
  };
  let turns: object[] = [];
  let loaded = false;
  const request = async <T>(method: string, params: object) => {
    if (method === "thread/read") {
      return { thread: { id: reference.threadId } } as T;
    }
    if (method === "thread/resume") {
      assert.deepEqual(params, { threadId: reference.threadId, excludeTurns: true, permissions: ":read-only" });
      loaded = true;
      return { thread: { id: reference.threadId } } as T;
    }
    assert.equal(method, "thread/turns/list");
    assert.equal((params as { itemsView: string }).itemsView, "full");
    if (!loaded) throw new CodexRpcRejection("thread not loaded: " + reference.threadId);
    return { data: turns } as T;
  };
  const confirm = (turnId?: string) =>
    confirmExecutorTurn(request, { ...reference, turnId }, AbortSignal.timeout(2_000), () => {}, false, true);
  await assert.rejects(confirm(), /Delivery is unknown/);
  turns = [original];
  assert.equal(await confirm(), "active");
  assert.equal(await confirm(original.id), "active");
  await assert.rejects(confirm("other-turn"), /has not confirmed the queued turn in history/);
  original.status = "interrupted";
  await assert.rejects(confirm(), /has not confirmed the queued turn's completion/);
  original.completedAt = 42;
  turns = [{ ...original, items: [] }];
  await assert.rejects(confirm(original.id), /did not return the original user message/);
  turns = [{ ...original, items: [{ type: "userMessage" }] }];
  await assert.rejects(confirm(original.id), /did not return the original user message/);
  turns = [original];
  assert.equal(await confirm(), "without-execution");
  assert.equal(await confirm(original.id), "without-execution");
  original.items.push({ type: "commandExecution", clientId: "" });
  assert.equal(await confirm(), "terminal");
});

test("executor recovery distinguishes an absent request from an unfinished newer turn", async () => {
  const reference = { threadId: "thread", clientId: "queued-request" };
  const foreign = {
    id: "foreign-turn", status: "interrupted", completedAt: 42 as number | null,
    items: [{ type: "userMessage", clientId: "another-request" }],
  };
  const request = async <T>(method: string) => {
    if (method === "thread/read") return { thread: { id: reference.threadId } } as T;
    assert.equal(method, "thread/turns/list");
    return { data: [foreign] } as T;
  };
  const confirm = () => confirmExecutorTurn(request, reference, AbortSignal.timeout(2_000), () => {}, false);
  await assert.rejects(confirm(), /Delivery is unknown/);
  foreign.completedAt = null;
  await assert.rejects(confirm(), /has not confirmed the completion of a newer turn/);
});

test("a local question leaves independent work runnable under the executor and reviewer limits", async () => {
  const f = fixture();
  const limits = { executor: 4, reviewer: 1 };
  f.board.settings.taskLimits = limits;
  const releaseReviewer = f.slots.acquire("project", "reviewer", limits)!;
  const releaseExecutor = f.slots.acquire("project", "executor", limits)!;
  f.add("T-0001", { priority: "urgent", questionAudience: "owner" });
  f.add("T-0002", { dependencies: ["T-0001"] });
  f.add("T-0003");
  f.add("T-0004", { priority: "urgent" });
  f.add("T-0005");
  f.add("T-0006", { mergeRepair: true });
  f.board.settings.autoQueue = { paused: true, held: [], order: [], revision: 1 };
  await f.tick();
  assert.deepEqual(f.launches, []);
  f.board.settings.autoQueue = { paused: false, held: [], order: [], revision: 2 };
  await f.tick();
  assert.deepEqual(f.launches, ["T-0004", "T-0003", "T-0005"]);
  assert.equal(f.slots.available("project", "executor", limits), 0);
  const waiting = f.board.tasks[0];
  waiting.questionAudience = "manager";
  waiting.revision++;
  await f.tick();
  assert.equal(f.launches.length, 3);
  releaseExecutor();
  await f.tick();
  assert.equal(f.launches.length, 3);
  delete waiting.questionAudience;
  waiting.revision++;
  await f.tick();
  await f.tick();
  assert.deepEqual(f.launches, ["T-0004", "T-0003", "T-0005", "T-0001"]);
  releaseReviewer();
  await f.tick();
  assert.equal(f.launches.at(-1), "T-0006");
  assert.deepEqual(f.errors, []);
  for (const id of f.launches) {
    f.finish(id);
  }
});

test("a free executor slot goes to the eligible urgent card across ready and persisted starts", async () => {
  for (const urgentReturn of [false, true]) {
    const f = fixture();
    const occupied = f.slots.acquire("project", "executor", f.board.settings.taskLimits)!;
    f.add("T-0001", { status: "in_progress", reviewReturn: 1 });
    f.queued.push({ id: "queue:T-0001", owner: 0, kind: "queue", task: "T-0001", revision: 1, reviewReturn: true });
    f.add("T-0002", { dueDate: "2026-01-01", priority: urgentReturn ? "normal" : "urgent" });
    await f.tick();
    assert.deepEqual(f.launches, []);
    if (urgentReturn) {
      f.board.tasks[0].priority = "urgent";
      f.board.tasks[0].revision++;
    }
    occupied();
    await f.tick();
    assert.deepEqual(f.launches, [urgentReturn ? "T-0001" : "T-0002"]);
  }
});

test("a late write conflict skips only that launch in the current pass", async () => {
  const f = fixture();
  f.add("T-0431", { priority: "urgent" });
  f.add("T-0432");
  f.failLaunch("WRITE_AREA_BUSY");
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0431", "T-0432"]);
  assert.deepEqual(f.launches, ["T-0432"]);
  assert.equal(f.board.tasks[0].status, "ready");
  f.finish("T-0432");
  await f.tick();
  assert.deepEqual(f.launches, ["T-0432", "T-0431"]);
  f.finish("T-0431");
  assert.deepEqual(f.errors, []);
});

test("an overlapping restart leaves capacity for independent work until the plan changes", async () => {
  const f = fixture();
  const writePlan = { target: "refs/heads/main", files: [{ path: "visual/render.rs", area: "commands" }] };
  f.add("T-0428", { status: "in_progress", writePlan });
  f.add("T-0431", { status: "in_progress", priority: "urgent", writePlan });
  f.queued.push({ id: "restart", kind: "queue", task: "T-0431", owner: 0, revision: 1, resumeOnReopen: true });
  f.add("T-0432");
  await f.tick();
  assert.deepEqual(f.launches, ["T-0432"]);
  f.finish("T-0432");
  f.board.tasks[0].writePlan = undefined;
  f.board.tasks[0].revision++;
  await f.tick();
  assert.deepEqual(f.launches, ["T-0432", "T-0431"]);
  f.finish("T-0431");
  await f.tick();
  assert.deepEqual(f.errors, []);
});

test("the executor active before reopening resumes ahead of older pending requests", async () => {
  const f = fixture();
  f.add("T-0001", { status: "in_progress", priority: "urgent" });
  f.add("T-0002", { status: "in_progress" });
  f.queued.push(
    { id: "queue:T-0001", kind: "queue", task: "T-0001", owner: 0, revision: 1 },
    { id: "queue:T-0002", kind: "queue", task: "T-0002", owner: 0, revision: 1, resumeOnReopen: true },
  );
  await f.tick();
  assert.deepEqual(f.launches, ["T-0002"]);
  f.finish("T-0002");
  await f.tick();
  assert.deepEqual(f.launches, ["T-0002", "T-0001"]);
});

for (const code of ["BOARD_BUSY", "REVISION_CONFLICT"]) {
  test("two reopened executors keep their slots through " + code, async () => {
    const f = fixture();
    f.board.settings.taskLimits.executor = 2;
    for (const id of ["T-0001", "T-0002"]) {
      f.add(id, { status: "in_progress", codexThreadId: id, revision: 33 });
      f.queued.push({
        id, owner: 0, kind: "queue", task: id, revision: 32, resumeOnReopen: true,
        restart: { threadId: id, cwd: id },
      });
    }
    f.add("T-0003", { status: "in_progress", reviewReturn: 1 });
    f.queued.push({ id: "return", owner: 0, kind: "queue", task: "T-0003", revision: 1, reviewReturn: true });
    f.add("T-0004", { priority: "urgent" });
    f.waitForQuotaPlan(true);
    await f.tick();
    assert.deepEqual(f.launchRequests, []);
    f.waitForQuotaPlan(false);
    f.failLaunch(code);
    await f.tick();
    assert.deepEqual(f.launchRequests, ["T-0001", "T-0002"]);
    assert.deepEqual(f.launches, ["T-0002"]);
    f.board.tasks[0].revision++;
    await f.tick();
    await f.tick();
    assert.deepEqual(f.launches, ["T-0002", "T-0001"]);
    assert.equal(f.board.tasks[3].status, "ready");
    f.finish("T-0002");
    await f.tick();
    assert.deepEqual(f.launches, ["T-0002", "T-0001", "T-0004"]);
    f.finish("T-0001");
    await f.tick();
    assert.deepEqual(f.launches, ["T-0002", "T-0001", "T-0004", "T-0003"]);
  });
}

test("recovery waiting for another writer leaves the executor slot free", async () => {
  const f = fixture();
  f.add("T-0001", { status: "in_progress", codexThreadId: "chat" });
  f.queued.push({
    id: "restart", owner: 0, kind: "queue", task: "T-0001", revision: 1, resumeOnReopen: true,
    confirmPreviousTurn: true, turnRequest: { threadId: "chat", clientId: "client", turnId: "turn" },
    restart: { threadId: "chat", cwd: "worktree" },
    turnRecovery: { attempts: 1, notBefore: Date.now() + 60_000, writerBusy: true },
  });
  f.add("T-0002");
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0002"]);
  assert.equal(f.queued[0].task, "T-0001");
});

test("only pending recovery reserves capacity and exhaustion leaves the reason visible", async () => {
  const f = fixture();
  f.board.settings.taskLimits.executor = 2;
  f.add("T-0001", { status: "in_progress", codexThreadId: "chat" });
  const recovery = { attempts: 1, notBefore: Date.now() + 60_000, reason: "History unavailable" };
  f.queued.push({
    id: "restart", owner: 0, kind: "queue", task: "T-0001", revision: 1, resumeOnReopen: true,
    confirmPreviousTurn: true, turnRequest: { threadId: "chat", clientId: "client", turnId: "turn" },
    restart: { threadId: "chat", cwd: "worktree" }, turnRecovery: recovery,
  });
  f.add("T-0002");
  f.add("T-0003");
  await f.tick();
  assert.deepEqual(f.launches, ["T-0002"]);
  recovery.attempts = 4;
  await f.tick();
  assert.deepEqual(f.launches, ["T-0002", "T-0003"]);
  assert.equal(f.queued[0].turnRecovery?.reason, "History unavailable");
});

test("a long deferred queue skips newer revisions and preserves urgent priority and FIFO order", async () => {
  const f = fixture();
  f.board.settings.autoMode = false;
  for (let i = 1; i <= 12; i++) {
    const id = "T-" + String(i).padStart(4, "0");
    f.add(id, { status: "in_progress", reviewReturn: 1, priority: i === 1 || i === 10 ? "urgent" : "normal" });
    f.queued.push({ id: "queue:" + id, owner: 0, kind: "queue", task: id, revision: i === 1 ? 2 : 1, reviewReturn: true });
  }
  await f.tick();
  assert.deepEqual(f.launches, ["T-0010"]);
  f.finish("T-0010");
  await f.tick();
  assert.deepEqual(f.launches, ["T-0010", "T-0002"]);
});

test("auto mode off preserves a queued urgent return ahead of a due recurring launch", async () => {
  const f = fixture();
  f.board.settings.autoMode = false;
  f.add("T-0001", { status: "in_progress", priority: "urgent", reviewReturn: 1 });
  f.queued.push({ id: "queue:T-0001", owner: 0, kind: "queue", task: "T-0001", revision: 1, reviewReturn: true });
  f.add("T-0002", { schedule: { everyMinutes: 60, nextAt: "2026-01-01T00:00:00Z" } });
  f.add("T-0003", { priority: "urgent" });
  await f.tick();
  assert.deepEqual(f.launches, ["T-0001"]);
  f.finish("T-0001");
  await f.tick();
  assert.deepEqual(f.launches, ["T-0001", "T-0002"]);
});

test("the daily budget defers dispatch until the next eligible scheduler pass", async () => {
  const first = fixture();
  const second = fixture();
  first.add("T-0001");
  second.add("T-0002");
  first.waitForBudget(true);
  await Promise.all([first.tick(), second.tick()]);
  assert.deepEqual(first.launches, []);
  assert.deepEqual(second.launches, ["T-0002"]);
  first.waitForBudget(false);
  await first.tick();
  await first.tick();
  assert.deepEqual(first.launches, ["T-0001"]);
});

function quotaBoard(provider = "Codex", pacing = false, api = false) {
  const started = new Date(2026, 11, 4, 12).getTime();
  const reads: number[] = [];
  let pending = Promise.withResolvers<ProviderLimits>();
  const clock = {
    now: started, pacing, api,
    read() {
      reads.push(clock.now - started);
      return pending.promise;
    },
  };
  const f = fixture("reviewer", undefined, clock);
  f.addBoard("second", true);
  const poll = async (elapsed: number) => {
    clock.now = started + elapsed;
    await f.tick(clock.now, true);
  };
  const reply = async (week = 80, short = 90, fields: Partial<ProviderLimits> = {}) => {
    pending.resolve({
      provider, state: "ready", observedAt: clock.now, resetObservationAccount: "shared",
      windows: [
        { name: provider, durationMins: 10080, remaining: week, resetsAt: started + 604_800_000 },
        { name: provider, durationMins: 300, remaining: short, resetsAt: clock.now + 18_000_000 },
      ],
      ...fields,
    });
    pending = Promise.withResolvers<ProviderLimits>();
    await new Promise(resolve => setImmediate(resolve));
    await f.settle();
  };
  return { ...f, reads, poll, reply };
}

test("closed limits panel: first poll waits for a complete subscription snapshot and respects the board budget", async () => {
  for (const pacing of [false, true]) {
    const f = quotaBoard("Codex", pacing);
    f.add("T-0001", { status: "review", reviewApproved: true });
    f.add("T-0002");
    await f.poll(0);
    assert.deepEqual(f.accepted, ["T-0001"]);
    assert.deepEqual(f.launchRequests, []);
    await f.reply(0, 0, { state: "error", windows: [] });
    await f.poll(5000);
    await f.reply(80, 90, { incomplete: true });
    await f.poll(60000);
    assert.deepEqual(f.launchRequests, []);
    f.waitForBudget(pacing);
    await f.poll(65000);
    await f.reply();
    if (pacing) {
      assert.deepEqual(f.launchRequests, []);
      f.waitForBudget(false);
      await f.poll(66000);
    }
    assert.deepEqual(f.launchRequests, ["T-0002"]);
    assert.deepEqual(f.reads, [0, 5000, 65000]);
  }
});

test("closed limits panel: shared minute poll blocks dispatch at 60 seconds until all windows recover", async () => {
  for (const provider of ["Codex", "Kimi"]) {
    const f = quotaBoard(provider);
    const execution = { provider: provider.toLowerCase() };
    f.add("T-0001", { execution });
    await f.poll(0);
    await f.reply(0, 0, { state: "error", windows: [] });
    await f.poll(5000);
    assert.deepEqual(f.launchRequests, []);
    await f.reply();
    assert.deepEqual(f.launchRequests, ["T-0001"]);
    f.finish("T-0001");
    f.add("T-0002", { execution });
    await f.poll(64000);
    assert.deepEqual(f.launchRequests, ["T-0001", "T-0002"]);
    f.finish("T-0002");
    f.add("T-0003", { execution });
    await f.poll(65000);
    await f.poll(66000);
    assert.deepEqual(f.launchRequests, ["T-0001", "T-0002"]);
    await f.reply(0, 0, { state: "error", windows: [] });
    await f.poll(71000);
    await f.reply(0, 70);
    await f.poll(131000);
    await f.reply(40, 0);
    await f.poll(191000);
    assert.deepEqual(f.launchRequests, ["T-0001", "T-0002"]);
    await f.reply(40, 50);
    assert.deepEqual(f.launchRequests, ["T-0001", "T-0002", "T-0003"]);
    assert.deepEqual(f.reads, [0, 5000, 65000, 71000, 131000, 191000]);
  }
});

test("closed limits panel: external spending consumes the daily allowance while API mode bypasses subscription checks", async () => {
  const f = quotaBoard("Codex", true);
  await f.poll(0);
  await f.reply();
  f.add("T-0001");
  await f.poll(60000);
  assert.deepEqual(f.launchRequests, []);
  await f.reply(50, 80);
  await f.poll(61000);
  assert.deepEqual(f.launchRequests, []);
  await f.poll(86_400_000);
  await f.reply(50, 80);
  assert.deepEqual(f.launchRequests, ["T-0001"]);
  const api = quotaBoard("Codex", true, true);
  api.add("T-0002");
  await api.poll(0);
  assert.deepEqual(api.launchRequests, ["T-0002"]);
  await api.reply(0, 0, { state: "error", windows: [] });
});

test("quota pacing pauses new work across boards but allows approved local acceptance", async () => {
  const first = fixture("reviewer");
  const second = fixture();
  first.add("T-0001", { status: "review", reviewApproved: true });
  first.add("T-0002");
  second.add("T-0003");
  first.waitForQuotaPlan(true);
  second.waitForQuotaPlan(true);
  await Promise.all([first.tick(), second.tick()]);
  assert.deepEqual(first.accepted, ["T-0001"]);
  assert.deepEqual(first.launches, []);
  assert.deepEqual(second.launches, []);
  assert.deepEqual(second.calls, []);
  first.waitForQuotaPlan(false);
  second.waitForQuotaPlan(false);
  await Promise.all([first.tick(), second.tick()]);
  assert.deepEqual(first.launches, ["T-0002"]);
  assert.deepEqual(second.launches, ["T-0003"]);
});

test("Kimi and Codex pacing pause only their own executor launches", async () => {
  const f = fixture();
  f.add("T-0001", { execution: { provider: "kimi" } });
  f.add("T-0002");
  f.waitForQuotaPlan("Codex");
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0001"]);
  f.finish("T-0001");
  f.waitForQuotaPlan("Kimi");
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0001", "T-0002"]);
});

test("Codex quota exhaustion still allows Kimi executor dispatch", async () => {
  const f = fixture();
  f.add("T-0001", { execution: { provider: "kimi" } });
  f.add("T-0002");
  f.setLimit("quota");
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0001"]);
  f.finish("T-0001");
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0001"]);
});

test("each primary waits for quota data and dispatches once on recovery", async () => {
  for (const provider of ["Kimi", "Codex"] as const) {
    const f = fixture();
    f.add("T-0001", { execution: { provider: provider.toLowerCase() } });
    f.setModelChain([{ provider: provider === "Kimi" ? "codex" : "kimi", model: "backup", effort: "high" }]);
    f.waitForQuotaPlan(provider);
    await f.tick();
    await f.tick();
    assert.deepEqual(f.launchRequests, []);
    f.waitForQuotaPlan(false);
    await f.tick();
    await f.tick();
    assert.deepEqual(f.launchRequests, ["T-0001"]);
  }
});

test("Kimi daily plan exhaustion dispatches the Codex fallback", async () => {
  const f = fixture();
  f.add("T-0001", { execution: { provider: "kimi" } });
  f.setModelChain([{ provider: "codex", model: "gpt-6.2-sol", effort: "medium" }]);
  f.waitForQuotaPlan("Kimi");
  await f.tick();
  await f.tick();
  assert.deepEqual(f.launchRequests, []);
  f.exhaustPlan();
  await f.tick();
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0001"]);
});

for (const recovered of ["Kimi", "Codex"] as const) {
  const other = recovered === "Kimi" ? "Codex" : "Kimi";
  for (const path of ["inbox", "goal"]) {
    for (const outcome of ["waiting", "exhausted", "fallback"]) {
      test(`${path} dispatches once after ${recovered} recovers with ${other} ${outcome}`, async () => {
        const f = fixture();
        const model = (name: string) => ({ provider: name.toLowerCase(), model: name, effort: "medium" });
        f.board.settings.manager = model(outcome === "fallback" ? other : recovered);
        f.setModelChain([model(outcome === "fallback" ? recovered : other)]);
        f.board.managerInbox.push({ id: "T-0001", sequence: 1, kind: "question" });
        const tick = path === "inbox" ? f.tick : f.resumeGoal;
        const starts = path === "inbox" ? f.notices : f.goalStarts;
        f.waitForQuotaPlan(true);
        await tick();
        await tick();
        assert.equal(starts.length, 0);
        f.recoverPlan(recovered);
        if (outcome === "fallback") {
          await tick();
          assert.equal(starts.length, 0);
        }
        if (outcome !== "waiting") {
          f.exhaustPlan();
        }
        await tick();
        await tick();
        assert.equal(starts.length, 1);
      });
    }
  }
}

test("a budget-deferred native goal requires confirmation, auto mode, budget and a free context", () => {
  const settings = { autoMode: false, autoQueue: { paused: true } };
  const watch = {
    board: { project: "project", settings },
    tabs: new Set([{ window: { isDestroyed: () => false, webContents: {} } }]),
  };
  const goal = { status: "active", objective: "Plan a release" };
  const resumes = new Map<string, boolean>();
  const launched: string[] = [];
  let budgetWaiting = true;
  let deferred = true;
  let completedTurnId: string | undefined;
  let reconciliations = 0;
  const resume = runInNewContext(stripTypeScriptTypes(code) + "\nresumeWaitingBoardGoal", {
    applicationUpdates: { installing: false },
    quitPending: false,
    windowStates: new Map(),
    quotaWait: undefined,
    quotaPlanSettings: () => ({ enabled: false }),
    quotaPlanPaused: () => false,
    closingProjects: new Set(),
    isManual: () => false,
    projectIdentity: (project: string) => project,
    boardWorkRequests: new Map(),
    boardGoalResumes: resumes,
    boardGoalClears: new Map(),
    boardThreadPath: () => "binding",
    taskAgentSettings,
    roleModelChain: () => [],
    app: { getPath: () => "profile" },
    quotaPlanStatus: {},
    latestProviderLimits: [],
    availableRoleModel,
    readBoardThread: () => ({ budgetDeferred: deferred, budgetCompletedTurnId: completedTurnId, goal }),
    boardBudgetFailure: () => budgetWaiting ? {} : undefined,
    iterativeEnabled: () => false,
    readIterativeGoal: () => undefined,
    reconcileGoalTurn() { reconciliations++; },
    resumeBoardGoal: (_sender: unknown, _board: unknown, objective: string, automatic: string) => {
      assert.equal(automatic, "budget");
      launched.push(objective);
      resumes.set("project", true);
    },
  });
  resume(watch, false);
  budgetWaiting = false;
  resume(watch, false);
  settings.autoMode = true;
  resume(watch, false);
  settings.autoQueue.paused = false;
  goal.status = "paused";
  resume(watch, false);
  goal.status = "active";
  resume(watch, true);
  assert.deepEqual(launched, []);
  assert.equal(reconciliations, 0);
  resume(watch, false);
  assert.equal(reconciliations, 1);
  assert.deepEqual(launched, []);
  completedTurnId = "confirmed-turn";
  resume(watch, false);
  resume(watch, false);
  resumes.clear();
  deferred = false;
  completedTurnId = undefined;
  resume(watch, false);
  assert.deepEqual(launched, ["Plan a release"]);
});

test("acknowledged approval wakes one manager after dialogue release and retries a refused start", async () => {
  const f = fixture("reviewer");
  f.board.settings.autoMode = false;
  f.add("T-0001", { status: "review", reviewApproved: true });
  f.add("T-0002");
  f.board.managerInbox.push({ id: "T-0001", sequence: 7, kind: "review-approve" });
  f.dialogues.set("project", {});
  await f.tick(100);
  assert.equal(f.notices.length, 0);
  f.board.managerInbox = [];
  f.dialogues.clear();
  f.failNotice("BOARD_BUSY");
  await f.tick(200);
  await f.tick(300);
  assert.equal(f.notices.length, 1);
  await f.tick(30_200);
  assert.equal(f.notices.length, 2);
  assert.equal(f.notices[1][4], false);
  assert.deepEqual(f.notices[1].at(-1).map(({ id }: { id: string }) => id), ["T-0001"]);
  assert.deepEqual(f.launches, []);
  assert.deepEqual(f.errors, []);

  f.board.tasks[0].status = "done";
  await f.tick(60_200);
  assert.equal(f.notices.length, 2);
});

test("untried approvals get a turn even when four failed approvals become retryable", async () => {
  const f = fixture("reviewer");
  f.board.settings.autoMode = false;
  const first = ["T-0001", "T-0002", "T-0003", "T-0004"];
  for (const [index, id] of [...first, "T-0005"].entries()) {
    f.add(id, { status: "review", reviewApproved: true });
    f.board.managerInbox.push({ id, sequence: index + 1, kind: "review-approve" });
  }
  const batch = (index: number) => f.notices[index].at(-1).map(({ id }: { id: string }) => id);

  await f.tick(100);
  assert.deepEqual(batch(0), first);
  // The first batch remains in review, and its manager turn outlasts the retry delay.
  await f.tick(30_101);
  assert.deepEqual(batch(1), ["T-0005", ...first.slice(0, 3)]);
  f.board.tasks[4].status = "done";
  await f.tick(30_102);
  assert.deepEqual(batch(2), ["T-0004"]);
  assert.deepEqual(f.launches, []);
});

test("approved cards in human acceptance modes stay out of the background turn", async () => {
  for (const mode of ["human", "reviewer-human"]) {
    const f = fixture(mode);
    f.board.settings.autoMode = false;
    f.add("T-0001", { status: "review", reviewApproved: true });
    f.board.managerInbox.push({ id: "T-0001", sequence: 2, kind: "review-approve" });
    await f.tick();
    assert.equal(f.notices.length, 0, mode);
  }
});

test("a single schedule stays visible without auto mode until it is due", async t => {
  const project = mkdtempSync(join(tmpdir(), "schedule-"));
  t.after(() => rmSync(project, { recursive: true }));
  mkdirSync(join(project, ".tasks"));
  const f = fixture("human");
  f.board.settings.autoMode = false;
  f.watch.launchWaits = new LaunchWaits(project);
  const id = "T-0499";
  const schedule = { paused: false, nextAt: new Date(Date.now() + 60_000).toISOString() };
  f.add(id, { schedule });
  for (const reason of ["scheduled", "schedule-paused", "scheduled"]) {
    schedule.paused = reason === "schedule-paused";
    await f.tick();
    const entry = f.watch.launchWaits.current.get(id);
    assert.equal(entry?.reason, reason);
    assert.ok(entry.at);
    await f.tick();
    assert.equal(f.watch.launchWaits.current.get(id)?.at, entry.at);
    assert.deepEqual(f.launchRequests, []);
  }
  schedule.nextAt = new Date(0).toISOString();
  await f.tick();
  assert.deepEqual(f.launchRequests, [id]);
  f.finish(id);
  assert.equal(f.watch.launchWaits.current.size, 0);
  const db = new DatabaseSync(join(project, ".tasks", "timeline.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT reason, result FROM events WHERE event='dispatch' ORDER BY seq").all();
    assert.deepEqual(rows.map(row => row.reason ?? row.result),
      ["scheduled", "schedule-paused", "scheduled", "eligible", "left"]);
  } finally {
    db.close();
  }
});

function recordTestLaunch(f: ReturnType<typeof fixture>, project: string, id: string) {
  const shared = createAgentSlots(true);
  shared.remember(project);
  f.afterLaunch(() => {
    const slot = shared.acquire(project, "executor", undefined, id);
    assert.ok(slot?.id);
    try {
      recordProvider(project, id, slot.id, "completed");
    } finally {
      slot();
    }
  });
}

test("executor pass records the last dependency before launching during a review read", async t => {
  const project = mkdtempSync(join(tmpdir(), "executor-pass-"));
  t.after(() => rmSync(project, { recursive: true }));
  initializeBoard(locateBoard(project, true), () => {});
  const f = fixture("reviewer");
  f.watch.launchWaits = new LaunchWaits(project);
  const id = "T-0499";
  f.add(id, { dependencies: ["T-0507"], unfinishedDependencies: ["T-0507"] });
  f.add("T-0507", { status: "review" });
  f.add("T-0508", { status: "review", reviewApproved: true });
  recordTestLaunch(f, project, id);
  const review = Promise.withResolvers<void>();
  f.watch.runCli = async ([command]: string[]) => {
    if (command === "list") {
      return { ok: true, data: structuredClone(f.board) };
    }
    assert.equal(command, "review");
    f.watch.runCli = undefined;
    await review.promise;
    return { ok: false, error: { code: "BOARD_BUSY" } };
  };
  f.notify();
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(f.watch.launchWaits.current.get(id)?.reason, "dependencies");
    f.board.tasks[1].status = "done";
    f.notify();
    f.notify();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.launchRequests, [id]);
    const db = new DatabaseSync(join(project, ".tasks", "timeline.sqlite"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT event, result, attempt FROM events WHERE task=? ORDER BY seq").all(id);
      assert.deepEqual(rows.map(row => row.event + "/" + row.result),
        [
          "dependencies/waiting", "dispatch/waiting", "dependencies/satisfied", "dispatch/eligible",
          "request/received", "admission/granted", "provider/completed", "release/released", "retry/none", "dispatch/left",
        ]);
      const attempt = rows.slice(4, 8);
      assert.ok(attempt[0].attempt);
      assert.ok(attempt.every(row => row.attempt === attempt[0].attempt));
    } finally {
      db.close();
    }
  } finally {
    review.resolve();
    await f.settle();
  }
  assert.deepEqual(f.launchRequests, [id]);
  f.finish(id);
});

test("five dependencies, queue controls and capacity precede a single launch request", async t => {
  const project = mkdtempSync(join(tmpdir(), "dispatch-"));
  t.after(() => rmSync(project, { recursive: true }));
  mkdirSync(join(project, ".tasks"));
  const f = fixture("human");
  const id = "T-0499";
  const dependencies = ["T-0503", "T-0504", "T-0505", "T-0506", "T-0507"];
  f.add(id, { dependencies });
  for (const dependency of dependencies) {
    f.add(dependency, { status: "review", reviewApproved: true });
  }
  const task = f.board.tasks[0];
  const reopen = () => {
    f.watch.launchWaits = new LaunchWaits(project);
  };
  reopen();
  const wait = async (reason: string) => {
    await f.tick();
    const entry = f.watch.launchWaits.current.get(id);
    assert.equal(entry?.reason, reason);
    assert.deepEqual(f.launchRequests, []);
    return entry.at;
  };
  for (const dependency of f.board.tasks.slice(1)) {
    await wait("dependencies");
    dependency.status = "done";
  }
  const queue = f.board.settings.autoQueue = { paused: true, held: [id], order: [], revision: 1 };
  const paused = await wait("queue-paused");
  reopen();
  assert.equal(await wait("queue-paused"), paused);
  queue.paused = false;
  const held = await wait("held");
  assert.ok(held > paused);
  queue.held = [];
  task.questionAudience = "owner";
  await wait("owner");
  delete task.questionAudience;
  task.schedule = { paused: true, nextAt: new Date(Date.now() + 60_000).toISOString() };
  await wait("schedule-paused");
  task.schedule.paused = false;
  await wait("scheduled");
  delete task.schedule;
  task.expertWorkPlanned = false;
  await wait("expert-plan");
  task.expertWorkPlanned = true;
  f.waitForQuotaPlan(true);
  await wait("quota");
  f.waitForQuotaPlan(false);
  f.add("T-0508", { priority: "urgent" });
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0508"]);
  assert.equal(f.watch.launchWaits.current.get(id)?.reason, "executor-busy");
  f.finish("T-0508");
  await f.tick();
  reopen();
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0508", id]);
  assert.equal(f.watch.launchWaits.current.size, 0);
  f.finish(id);
  const db = new DatabaseSync(join(project, ".tasks", "timeline.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT * FROM events WHERE task=? ORDER BY seq").all(id);
    assert.equal(rows.filter(row => row.event === "dependencies" && row.result === "satisfied").length, 1);
    assert.equal(rows.find(row => row.reason === "held")?.at, held);
    assert.deepEqual(rows.filter(row => row.event === "dispatch").map(row => row.reason ?? row.result),
      ["dependencies", "queue-paused", "held", "owner", "schedule-paused", "scheduled", "expert-plan",
        "quota", "eligible", "executor-busy", "eligible", "left"]);
    assert.ok(!rows.some(row => row.event === "provider"), "status alone does not confirm a turn");
  } finally {
    db.close();
  }
});

test("automatic cycles share slots across windows and release dependencies only after acceptance in each mode", async () => {
  for (const mode of ["human", "reviewer"]) {
    const f = fixture(mode);
    f.add("T-0002", { dependencies: ["T-0001"] }); f.add("T-0001");
    await f.tick(); assert.deepEqual(f.launches, ["T-0001"]);
    f.finish("T-0001"); await f.tick();
    if (mode === "human") {
      assert.deepEqual(f.accepted, []); assert.deepEqual(f.launches, ["T-0001"]);
      f.board.tasks.find((task: any) => task.id === "T-0001").status = "done";
      await f.tick();
    } else assert.deepEqual(f.accepted, ["T-0001"]);
    assert.deepEqual(f.launches, ["T-0001", "T-0002"]);
  }
});

test("off and lowered limits apply before the next decision without interrupting an active executor", async () => {
  for (const disable of [false, true]) {
    const f = fixture(); f.board.settings.taskLimits.executor = 2;
    f.add("T-0001"); f.add("T-0002");
    f.afterLaunch(() => { if (disable) f.board.settings.autoMode = false; else f.board.settings.taskLimits.executor = 1; });
    await f.tick(); assert.deepEqual(f.launches, ["T-0001"]);
    assert.equal(f.board.tasks[0].status, "in_progress");
  }
});

test("automatic planning requests missing plans once and dispatches already planned work within the limit", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { priority: "high", expertWorkPlanned: false, expertReviewPlanned: false });
  f.add("T-0002", { expertWorkPlanned: true, expertReviewPlanned: true });
  f.add("T-0003", { status: "draft" });
  await f.tick();
  assert.deepEqual(f.launches, ["T-0002"]);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0][2], /T-0001/);
  assert.doesNotMatch(f.notices[0][2], /T-0003/);
  await f.tick();
  assert.equal(f.notices.length, 1);
  Object.assign(f.board.tasks[0], { expertWorkPlanned: true, expertReviewPlanned: true, revision: 2 });
  await f.tick();
  assert.deepEqual(f.launches, ["T-0002"]);
  f.finish("T-0002");
  await f.tick();
  assert.deepEqual(f.launches, ["T-0002", "T-0001"]);
});

test("automatic dispatch preserves the assigned work of an older expert stage", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { expertStage: { parentId: "T-0002" }, expertReviewPlanned: false });
  await f.tick();
  assert.deepEqual(f.launches, ["T-0001"]);
  assert.deepEqual(f.notices, []);
});

test("missing plans reach the manager for due schedules and reviews independently of automatic dispatch", async () => {
  for (const autoMode of [false, true]) {
    const f = fixture("reviewer-human");
    Object.assign(f.board.settings, { autoMode, reviewModeVersion: 2, requireExpertPlans: false });
    const overdue = { everyMinutes: 60, nextAt: "2000-01-01T00:00:00Z" };
    const repair = { phase: "checking", reviewModeVersion: 2 };
    f.add("T-0001", { schedule: overdue, expertWorkPlanned: false, expertReviewPlanned: false });
    f.add("T-0002", { status: "review", expertReviewPlanned: false });
    f.add("T-0003", { status: "review", expertReviewPlanned: false, acceptanceRepair: repair });
    f.add("T-0004", { schedule: { ...overdue, paused: true }, expertWorkPlanned: false });
    f.add("T-0005", { status: "review", expertReviewPlanned: false, acceptanceRepair: { ...repair, reviewModeVersion: 1 } });
    f.add("T-0006", { status: "review", expertReviewPlanned: false, acceptanceRepair: { ...repair, phase: "running" } });
    f.add("T-0007", { status: "review", expertReviewPlanned: false, acceptanceRepair: repair, reviewPending: true });
    f.add("T-0008", { status: "review", expertReviewPlanned: false, reviewApproved: true });
    await f.tick();
    await f.tick();
    assert.deepEqual(f.errors, []);
    assert.equal(f.notices.length, 1);
    assert.deepEqual(f.notices[0][2].match(/T-\d+/g), ["T-0001", "T-0002", "T-0003"]);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.reviews, []);
    f.board.tasks[0].expertWorkPlanned = true;
    f.board.tasks[0].revision++;
    await f.tick();
    assert.deepEqual(f.launches, ["T-0001"]);
  }
});

test("a legacy approval that becomes stale cannot launch an unplanned reviewer", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", expertReviewPlanned: false, reviewApproved: true, approvalTarget: "old-target" });
  await f.tick();
  assert.deepEqual(f.reviews, []);
  assert.deepEqual(f.accepted, []);
  f.board.tasks[0].reviewApproved = false;
  await f.tick();
  assert.match(f.notices[0][2], /T-0001/);
});

test("with automatic dispatch off, a legacy reviewer submission requests a plan but ready work waits", async () => {
  const f = fixture("human");
  f.board.settings.autoMode = false;
  f.add("T-0001", {
    status: "review", expertReviewPlanned: false, reviewModeOverride: { mode: "reviewer", version: 1 },
  });
  f.add("T-0002", { status: "review", expertReviewPlanned: false });
  f.add("T-0003", { expertWorkPlanned: false });
  await f.tick();
  await f.tick();
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.launches, []);
  assert.equal(f.notices.length, 1);
  assert.deepEqual(f.notices[0][2].match(/T-\d+/g), ["T-0001"]);
});

test("an explicitly requested child gets a plan even with automatic dispatch off", async () => {
  const f = fixture();
  f.board.settings.autoMode = false;
  f.add("T-0001", { launchRequested: true, expertWorkPlanned: false });
  f.add("T-0002");
  await f.tick();
  assert.deepEqual(f.launches, []);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0][2], /T-0001/);
  assert.doesNotMatch(f.notices[0][2], /T-0002/);
  Object.assign(f.board.tasks[0], { expertWorkPlanned: true, revision: 2 });
  await f.tick();
  assert.deepEqual(f.launches, ["T-0001"]);
});

test("mergeRepair cleared after feedback leaves one executor launch subject to pause, quota and slots", async () => {
  const f = fixture("reviewer");
  const id = "T-0001";
  f.add(id, { status: "in_progress", revision: 18, reviewReturn: 18 });
  f.queued.push({ id: "queue:" + id, owner: 0, kind: "queue", task: id, revision: 18, reviewReturn: true });
  const reviewer = f.slots.acquire("project", "reviewer", f.board.settings.taskLimits)!;
  f.board.settings.autoQueue = { paused: true, held: [], order: [], revision: 1 };
  await f.tick();
  f.board.settings.autoQueue = { paused: false, held: [], order: [], revision: 2 };
  f.waitForQuotaPlan(true);
  await f.tick();
  f.waitForQuotaPlan(false);
  const executor = f.slots.acquire("project", "executor", f.board.settings.taskLimits)!;
  await f.tick();
  assert.deepEqual(f.launchRequests, []);
  executor();
  await f.tick();
  await f.tick();
  assert.deepEqual(f.launchRequests, [id]);
  assert.deepEqual(f.launches, [id]);
  assert.deepEqual(f.queued, []);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.reviews, []);
  reviewer();
  f.finish(id);
});

test("mergeRepair resumes a paused repair when only reviewer capacity is available", async () => {
  const f = fixture();
  f.add("T-0001");
  await f.tick();
  f.add("T-0002");
  f.add("T-0003", { mergeRepair: true });
  const reviewer = f.slots.acquire("project", "reviewer", f.board.settings.taskLimits)!;
  await f.tick();
  assert.deepEqual(f.launches, ["T-0001"]);
  reviewer();
  await f.tick();
  assert.deepEqual(f.launches, ["T-0001", "T-0003"]);
  f.finish("T-0003");
  f.finish("T-0001");
});

for (const [mode, change] of [
  ["disabled", "removed"],
  ["disabled", "revised"],
  ["disabled", "started"],
  ["paused", "removed"],
  ["paused", "revised"],
  ["paused", "started"],
]) {
  test(`launch keys follow fresh snapshots while dispatch is ${mode}: ${change}`, async () => {
    const f = fixture();
    f.add("T-0001");
    const [task] = f.board.tasks;
    // Simulate a successful launch whose transition is not visible yet.
    f.afterLaunch(() => {
      task.status = "ready";
    });
    await f.tick();
    f.finish(task.id);
    task.status = "ready";
    task.revision = 1;
    await f.tick();
    assert.deepEqual(f.launches, [task.id]);
    assert.equal(f.launchAttempts(), 1);

    if (mode === "disabled") {
      f.board.settings.autoMode = false;
    } else {
      f.setLimit("exhausted");
    }
    f.watch.snapshotRevision = 1;
    await f.tick();
    assert.equal(f.launchAttempts(), 1);
    const reads = f.reads.length;
    await f.tick();
    assert.equal(f.reads.length, reads);

    if (change === "removed") {
      f.board.tasks.pop();
    } else if (change === "revised") {
      task.revision++;
    } else {
      task.status = "in_progress";
    }
    f.watch.snapshotRevision++;
    f.failList("BOARD_BUSY");
    await f.tick();
    assert.equal(f.launchAttempts(), 1);
    await f.tick();
    assert.equal(f.launchAttempts(), 0);
    assert.deepEqual(f.launches, [task.id]);
  });
}

test("automatic dispatch releases launch keys after each completed lifecycle", async () => {
  const f = fixture();
  f.add("T-0001");
  const [task] = f.board.tasks;
  for (let i = 0; i < 3; i++) {
    task.status = "ready";
    task.revision++;
    await f.tick();
    await f.tick();
    assert.equal(f.launches.length, i + 1);
    assert.equal(f.launchAttempts(), 0);
    f.finish(task.id);
  }
});

test("launch errors notify the manager once and independent work keeps moving", async () => {
  const f = fixture(); f.add("T-0001"); f.add("T-0002"); f.failLaunch("CODEX_UNAVAILABLE");
  await f.tick(); await f.tick();
  assert.equal(f.board.tasks[0].status, "blocked"); assert.deepEqual(f.launches, ["T-0002"]);
  assert.equal(f.notices.length, 1);
  assert.deepEqual(structuredClone(f.notices[0].at(-1)), { reason: "automation", tasks: ["T-0001"] });
  assert.match(f.notices[0][2], /CODEX_UNAVAILABLE/);
});

test("a pending launch failure is discarded when the card revision changes", async () => {
  const f = fixture();
  f.add("T-0001");
  f.failLaunch("CODEX_UNAVAILABLE");
  f.failBlock("BOARD_BUSY");
  await f.tick();
  f.board.tasks[0].revision++;
  await f.tick();
  assert.equal(f.calls.filter(([action]) => action === "block").length, 1);
  assert.deepEqual(f.launchRequests, ["T-0001", "T-0001"]);
  assert.equal(f.board.tasks[0].status, "in_progress");
});

test("a busy board retries recording the original launch failure without launching again", async () => {
  const f = fixture();
  f.add("T-0001");
  f.failLaunch("CODEX_UNAVAILABLE");
  f.failBlock("BOARD_BUSY");
  await f.tick();
  assert.equal(f.board.tasks[0].status, "ready");
  assert.equal(f.calls.filter(([action]) => action === "block").length, 1);

  const release = f.slots.acquire("project", "executor", f.board.settings.taskLimits);
  assert.ok(release);
  await f.tick();
  release();
  assert.equal(f.board.tasks[0].status, "blocked");
  assert.equal(f.calls.filter(([action]) => action === "block").length, 2);
  assert.deepEqual(f.launchRequests, ["T-0001"]);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0][2], /CODEX_UNAVAILABLE/);
});

test("an active goal shares automatic dispatch, integration and exception delivery", async () => {
  const f = fixture("reviewer");
  const events: any[] = [];
  f.managers.set("project", { goalRunning: true, automationEvent: (event: any) => events.push(event) });
  f.add("T-0001"); f.add("T-0002", { dependencies: ["T-0001"] });
  await f.tick();
  assert.deepEqual(f.launches, ["T-0001"]);
  f.finish("T-0001");
  await f.tick();
  assert.deepEqual(f.accepted, ["T-0001"]);
  assert.deepEqual(f.launches, ["T-0001", "T-0002"]);
  f.finish("T-0002");
  f.add("T-0003", { status: "ready", launchRequested: true });
  f.failLaunch("CODEX_UNAVAILABLE");
  await f.tick();
  assert.equal(events.length, 1);
  assert.match(events[0].error, /CODEX_UNAVAILABLE/);
  assert.equal(f.notices.length, 0, "the goal handles exceptions in its existing context");
});

test("reopening a board checks publication and resumes once through the normal slot", async () => {
  const f = fixture();
  const id = "T-0558";
  f.add(id, { dependencies: ["T-0722"] });
  f.add("T-0722", { status: "done" });
  f.board.settings.autoQueue = {
    revision: 1, paused: false, order: [], held: [id],
    conditions: [{ id, publication: { repository: "owner/repo", tag: "v0.2.0-alpha" } }],
  };
  const now = Date.now();
  await f.tick(now);
  await f.tick(now + 100);
  assert.equal(f.calls.filter(args => args[0] === "auto-queue").length, 1);
  assert.deepEqual(f.launches, []);
  await f.tick(now + 60_001);
  assert.equal(f.calls.filter(args => args[0] === "auto-queue").length, 2);
  f.board.settings.autoQueue = { revision: 2, paused: false, order: [], held: [] };
  await f.tick();
  await f.tick();
  assert.deepEqual(f.launches, [id]);
  f.finish(id);
});

test("manager queue edits take effect between automatic launches and preserve role limits", async () => {
  const f = fixture();
  f.board.settings.taskLimits.executor = 2;
  f.board.settings.autoQueue = { revision: 1, paused: false, order: ["T-0003", "T-0002"], held: ["T-0002"] };
  f.add("T-0001"); f.add("T-0002"); f.add("T-0003");
  f.afterLaunch(() => { f.board.settings.autoQueue = { revision: 2, paused: true, order: [], held: ["T-0002"] }; });
  await f.tick();
  assert.deepEqual(f.launches, ["T-0003"]);
  assert.equal(f.board.tasks[2].status, "in_progress");
  f.afterLaunch(() => {});
  f.board.settings.autoQueue.paused = false;
  await f.tick();
  assert.deepEqual(f.launches, ["T-0003", "T-0001"]);
  f.finish("T-0003");
  f.board.settings.autoQueue.held = [];
  await f.tick();
  assert.deepEqual(f.launches, ["T-0003", "T-0001", "T-0002"]);
});

test("a stale dispatch revision retries the changed queue without blocking a task", async () => {
  const f = fixture();
  f.add("T-0001"); f.add("T-0002");
  f.failLaunch("AUTO_QUEUE_CHANGED");
  await f.tick();
  assert.deepEqual(f.launches, []);
  assert.equal(f.board.tasks[0].status, "ready");
  assert.deepEqual(f.notices, []);
  f.board.settings.autoQueue = { revision: 1, paused: false, order: ["T-0002"], held: [] };
  await f.tick();
  assert.deepEqual(f.launches, ["T-0002"]);
});

test("queue pause and holds defer reviewer-mode integration until release", async () => {
  const f = fixture("reviewer");
  f.board.settings.autoQueue = { revision: 1, paused: true, order: [], held: [] };
  f.add("T-0001", { status: "review", reviewApproved: true });
  f.add("T-0002");
  await f.tick();
  assert.deepEqual(f.accepted, []);
  assert.deepEqual(f.launches, []);
  f.board.settings.autoQueue.paused = false;
  f.board.settings.autoQueue.held = ["T-0001"];
  await f.tick();
  assert.deepEqual(f.accepted, []);
  f.board.settings.autoQueue.held = [];
  await f.tick();
  assert.deepEqual(f.accepted, ["T-0001"]);
  assert.deepEqual(f.launches, ["T-0002"]);
});

for (const limit of ["exhausted", "accounting", "quota", "during-review"] as const) {
  test("local acceptance while provider turns are paused: " + limit, async () => {
    const f = fixture("reviewer");
    f.add("T-0001", { status: "review", reviewApproved: true, approvalTarget: "old-target" });
    f.add("T-0002", { status: "review", reviewApproved: true });
    f.add("T-0003", {
      status: "review",
      reviewApproved: true,
      reviewModeOverride: { mode: "reviewer-human", version: 1 },
    });
    f.add("T-0004", { status: "review" });
    f.add("T-0005", { priority: "urgent" });
    f.board.managerInbox.push({ id: "T-0005", kind: "question", sequence: 1 });
    if (limit === "during-review") {
      f.afterReviewRead(() => f.setLimit("quota"));
    } else {
      f.setLimit(limit);
    }

    if (limit === "quota") {
      f.watch.unavailable = true;
      await f.tick();
      await f.tick(undefined, true);
      assert.deepEqual(f.calls, []);
      f.watch.unavailable = false;
    }
    await f.tick(undefined, limit === "quota");

    assert.deepEqual(f.accepted, ["T-0002"]);
    assert.deepEqual(f.calls.filter(([command]) => command === "accept"),
      [["accept", "T-0002", "--compact"]]);
    assert.ok(f.calls.some(([command, id]) => command === "review" && id === "T-0002"));
    assert.deepEqual(f.board.tasks.map((task: any) => task.status), ["review", "done", "review", "review", "ready"]);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.reviews, []);
    assert.deepEqual(f.notices, []);
    assert.deepEqual(f.errors, []);
  });
}

for (const pause of ["daily budget", "quota pacing"]) {
  test("a stale approval is checked once per paused target and reconsidered after resuming: " + pause, async () => {
    const f = fixture("reviewer");
    f.add("T-0001", { status: "review", reviewApproved: true, approvalTarget: "old-target", reviewTargetHead: "target" });
    const setPaused = pause === "daily budget" ? f.waitForBudget : f.waitForQuotaPlan;
    setPaused(true);
    const reviewReads = () => f.calls.filter(([command]) => command === "review").length;
    await f.tick();
    const firstPassCalls = f.calls.length;
    await f.tick();
    assert.equal(f.calls.length, firstPassCalls);
    assert.equal(reviewReads(), 1);
    assert.deepEqual(f.reviews, []);
    assert.deepEqual(f.accepted, []);

    f.board.tasks[0].reviewTargetHead = "new-target";
    await f.tick();
    await f.tick();
    assert.equal(reviewReads(), 2);
    assert.deepEqual(f.reviews, []);
    assert.deepEqual(f.accepted, []);

    f.board.tasks[0].revision++;
    await f.tick();
    await f.tick();
    assert.equal(reviewReads(), 3);
    assert.deepEqual(f.reviews, []);

    setPaused(false);
    await f.tick();
    assert.deepEqual(f.reviews, ["T-0001"]);
    assert.deepEqual(f.accepted, ["T-0001"]);
  });
}

for (const stop of ["restart", "unavailable board"]) {
  test("paused local acceptance stops between cards on " + stop, async () => {
    const f = fixture("reviewer");
    f.add("T-0001", { status: "review", reviewApproved: true });
    f.add("T-0002", { status: "review", reviewApproved: true });
    f.waitForBudget(true);
    f.beforeAccept(() => {
      if (stop === "restart") {
        f.beginRestart();
      } else {
        f.watch.unavailable = true;
      }
    });

    await f.tick();

    assert.deepEqual(f.accepted, ["T-0001"]);
    assert.deepEqual(f.calls.map(([command]) => command), ["list", "review", "accept"]);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.reviews, []);
    assert.deepEqual(f.notices, []);
  });
}

test("automatic acceptance rechecks the approved target when it returns during a pause", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", {
    status: "review",
    reviewApproved: true,
    approvalTarget: "target-a",
    reviewApprovalTargetHead: "target-a",
    reviewTargetHead: "target-a",
  });
  const [task] = f.board.tasks;
  f.waitForBudget(true);
  f.afterReviewRead(() => {
    task.reviewTargetHead = "target-b";
    f.afterReviewRead(() => {});
    // Restore A after review captures B, before the dispatcher reads the board again.
    queueMicrotask(() => {
      task.reviewTargetHead = "target-a";
    });
  });

  await f.tick();
  assert.deepEqual(f.accepted, []);
  await f.tick();

  assert.equal(f.calls.filter(([command]) => command === "review").length, 2);
  assert.deepEqual(f.accepted, ["T-0001"]);
  assert.deepEqual(f.reviews, []);
  assert.deepEqual(f.launches, []);
  assert.deepEqual(f.notices, []);
});

test("automatic acceptance keeps a persistent refusal only until revision change or review exit", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", reviewApproved: true });
  const [task] = f.board.tasks;
  f.beforeAccept(() => "MERGE_CONFLICT");
  const now = Date.now();
  for (let cycle = 0; cycle < 8; cycle++) {
    task.revision++;
    const start = now + cycle * 120_000;
    await f.tick(start);
    await f.tick(start + 60_000);
    assert.equal(f.calls.filter(([command]) => command === "accept").length, cycle + 1);
    assert.equal(f.integrationAttempts(), 1);
    assert.equal(f.watch.integrationErrors.size, 1);
    assert.equal(f.watch.integrationErrors.get(task.id).revision, task.revision);
  }

  task.status = "in_progress";
  f.board.settings.autoMode = false;
  f.watch.snapshotRevision = 1;
  await f.tick(now + 960_000);
  assert.equal(f.watch.integrationErrors.size, 0);
  assert.equal(f.integrationAttempts(), 0);
});

test("paused cleanup retries a busy list and preserves current refusals without polling", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", reviewApproved: true });
  f.add("T-0002", { status: "review", reviewApproved: true });
  f.beforeAccept(() => "MERGE_CONFLICT");
  await f.tick();
  assert.equal(f.integrationAttempts(), 2);

  f.setLimit("exhausted");
  f.board.tasks[0].status = "done";
  f.watch.snapshotRevision = 1;
  f.failList("BOARD_BUSY");
  const previousCalls = f.calls.length;
  await f.tick();
  assert.equal(f.integrationAttempts(), 2);
  await f.tick();
  assert.equal(f.integrationAttempts(), 1);
  await f.tick();
  assert.deepEqual(f.calls.slice(previousCalls), [["list", "--compact"], ["list", "--compact"]]);
});

test("successful acceptance releases the attempt even when the next list is busy", async () => {
  const f = fixture("reviewer");
  f.beforeAccept(() => f.failList("BOARD_BUSY"));
  for (let cycle = 1; cycle <= 8; cycle++) {
    f.add("T-000" + cycle, { status: "review", reviewApproved: true });
    await f.tick();
    assert.equal(f.accepted.length, cycle);
    assert.equal(f.integrationAttempts(), 0);
  }
});

test("automatic acceptance retains only attempts for current review snapshots", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", reviewApproved: true });
  const [task] = f.board.tasks;
  f.beforeAccept(() => "STALE_SUBMISSION");
  await f.tick();
  await f.tick();
  assert.equal(f.calls.filter(([command]) => command === "accept").length, 1);
  assert.equal(f.integrationAttempts(), 1);

  for (let i = 0; i < 3; i++) {
    task.revision++;
    await f.tick();
    assert.equal(f.calls.filter(([command]) => command === "accept").length, i + 2);
    assert.equal(f.integrationAttempts(), 1);
  }

  task.revision++;
  f.beforeAccept(() => {});
  await f.tick();
  assert.deepEqual(f.accepted, ["T-0001"]);
  assert.equal(f.integrationAttempts(), 0);
});

test("a busy review read during a quota pause defers only the affected card", async () => {
  const f = fixture("reviewer");
  f.waitForQuotaPlan(true);
  f.add("T-0001", { status: "review", reviewApproved: true });
  f.add("T-0002", { status: "review", reviewApproved: true });
  f.add("T-0003", { status: "review", reviewApproved: true });
  const [failedTask, busyTask] = f.board.tasks;
  const revision = busyTask.revision;
  f.afterReviewRead(id => {
    if (id === failedTask.id) {
      return "GIT_ERROR";
    }
    if (id === busyTask.id) {
      return "BOARD_BUSY";
    }
  });
  const reviewReads = () => f.calls.filter(([command]) => command === "review").map(([, id]) => id);

  const started = Date.now();
  await f.tick(started);

  assert.deepEqual(f.accepted, ["T-0003"]);
  assert.equal(busyTask.status, "review");
  assert.deepEqual(reviewReads(), ["T-0001", "T-0002", "T-0003"]);
  assert.deepEqual(f.calls.map(([command]) => command), [
    "list", "review", "list", "review", "list", "review", "accept", "list",
  ]);
  assert.deepEqual(f.errors, ["review T-0001: GIT_ERROR"]);

  f.afterReviewRead(() => {});
  await f.tick(started + 999);

  assert.deepEqual(f.accepted, ["T-0003"]);
  assert.deepEqual(reviewReads(), ["T-0001", "T-0002", "T-0003"]);

  await f.tick(Date.now() + 1_000);

  assert.equal(busyTask.revision, revision);
  assert.equal(failedTask.status, "review");
  assert.deepEqual(f.accepted, ["T-0003", "T-0002"]);
  assert.deepEqual(reviewReads(), ["T-0001", "T-0002", "T-0003", "T-0002"]);
  assert.deepEqual(f.errors, ["review T-0001: GIT_ERROR"]);
});

test("a card leaving review during the read does not delay acceptance of another card", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", reviewApproved: true });
  f.add("T-0002", { status: "review", reviewApproved: true });
  const [changedTask] = f.board.tasks;
  f.afterReviewRead(id => {
    if (id === changedTask.id) {
      changedTask.status = "in_progress";
      changedTask.revision++;
      return "INVALID_TRANSITION";
    }
  });

  await f.tick();

  assert.equal(changedTask.status, "in_progress");
  assert.deepEqual(f.calls.filter(([command]) => command === "accept"), [["accept", "T-0002", "--compact"]]);
  assert.deepEqual(f.accepted, ["T-0002"]);
  assert.deepEqual(f.errors, []);
});

test("last dependency completed during a stale read wakes the dispatcher without a timer", async () => {
  const f = fixture();
  f.add("T-0499", { dependencies: ["T-0507"], unfinishedDependencies: ["T-0507"] });
  f.add("T-0507", { status: "review" });
  f.watch.runCli = () => {
    const stale = structuredClone(f.board);
    f.board.tasks[1].status = "done";
    f.watch.snapshotRevision = 1;
    f.watch.runCli = undefined;
    return { ok: true, data: stale };
  };
  await f.tick();
  assert.deepEqual(f.launchRequests, ["T-0499"]);
  f.finish("T-0499");
});

test("approval arriving during the final stale list wakes acceptance without another tick", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", reviewApproved: false });
  f.watch.runCli = () => {
    const stale = structuredClone(f.board);
    f.board.tasks[0].reviewApproved = true;
    f.watch.snapshotRevision = 1;
    f.watch.runCli = undefined;
    return { ok: true, data: stale };
  };
  await f.tick();
  assert.deepEqual(f.accepted, ["T-0001"]);
  assert.deepEqual(f.notices, []);
});

for (const delay of [0, 2000]) {
  test("approval timeline with merge delay " + delay, { skip }, async t => {
    const { setup, project, env, git, cli, invoke, rule, disposed } = integration(t, true);
    const { id, submit } = await setup();
    await rule(120);
    const { revision } = await submit();
    const dependent = await cli(["create"], plannedDraft({ title: "Publish", dependencies: [id] }));
    confirmFixtureDraft(project, dependent.id);
    await cli(["approve", dependent.id]);
    await cli(["auto-queue"], { revision: 1, paused: false, release: [id] });
    const f = fixture("reviewer");
    f.watch.integration = true;
    f.watch.launchWaits = new LaunchWaits(project);
    recordTestLaunch(f, project, dependent.id);
    const mark = (phase: string) => t.diagnostic(new Date().toISOString() + " " + phase);
    const beforeApproval = await cli(["list", "--compact"]);
    Object.assign(f.board, { settings: beforeApproval.settings, tasks: beforeApproval.tasks });
    f.managers.set("project", {});
    await f.tick();
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.accepted, []);
    f.managers.delete("project");
    mark("manager finished");
    const targetHead = git("rev-parse", "HEAD");
    const approval = { revision, targetHead, summary: "Verified", evidence: ["Checked task result"] };
    await cli(["review-approve", id], approval);
    mark("approved r" + revision);
    await cli(["review-approve", id], approval);
    const snapshot = await cli(["list", "--compact"]);
    Object.assign(f.board, { settings: snapshot.settings, tasks: snapshot.tasks });
    assert.deepEqual(snapshot.tasks.find((task: { id: string }) => task.id === dependent.id).unfinishedDependencies, [id]);
    // Delay the actual analyzer spawn only inside the disposable CLI process.
    const probe = `
      import { channel } from "node:diagnostics_channel";
      let delayed = false;
      channel("child_process").subscribe(({ process: child }) => {
        child.once("spawn", () => {
          if (!delayed && child.spawnargs.includes("--lang")) {
            delayed = true;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delay});
          }
        });
      });
    `;
    f.watch.runCli = async (args: string[], input: unknown) => {
      mark(args[0]);
      if (args[0] === "accept") {
        Object.assign(env, { NODE_OPTIONS: "--import=data:text/javascript;base64," + Buffer.from(probe).toString("base64") });
      }
      return invoke(args, input);
    };
    await f.tick();
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.notices, []);
    assert.deepEqual(f.launches, [dependent.id]);
    mark("dependent dispatched");
    const released = await cli(["timeline", dependent.id]);
    const decisions = released.events.filter((row: { event: string }) =>
      row.event === "dependencies" || row.event === "dispatch");
    assert.deepEqual(decisions.slice(0, 4).map((row: { result: string }) => row.result),
      ["waiting", "waiting", "satisfied", "eligible"]);
    assert.equal(f.calls.filter(([name]) => name === "accept").length, 1);
    const attempt = released.events.filter((row: { event: string }) =>
      ["request", "admission", "provider", "release"].includes(row.event));
    assert.deepEqual(attempt.map((row: { result: string }) => row.result),
      ["received", "granted", "completed", "released"]);
    assert.ok(attempt[0].attempt && attempt.every((row: { attempt: string }) => row.attempt === attempt[0].attempt));
    const result = await cli(["show", id]);
    assert.equal(result.status, "done");
    assert.equal(git("rev-list", "--first-parent", "--count", targetHead + "..HEAD"), "1");
    assert.equal(result.history.filter((item: { action: string }) => item.action === "review-approve").length, 1);
    const timeline = await cli(["timeline", id]);
    for (const event of timeline.events) {
      if (["acceptance", "review-approve", "check", "accept"].includes(event.event)) {
        t.diagnostic([event.at, event.event, event.result, event.reason].join(" "));
      }
    }
    const stages = timeline.events.filter((event: { event: string }) => event.event === "acceptance");
    assert.deepEqual(stages.map((event: { result: string }) => event.result),
      ["queued", "started", "checking", "checks-passed", "merging", "accepted"]);
    assert.ok(stages.at(-1).at <= decisions[2].at && decisions[2].at <= attempt[0].at);
    assert.ok(stages.every((event: { reason: string }) => event.reason.startsWith("r" + revision)));
    assert.ok(Date.parse(stages[3].at) - Date.parse(stages[2].at) >= delay);
    disposed(1);
  });
}

test("automatic acceptance rechecks a restored submission without changing its revision", async () => {
  for (const staleAtReview of [true, false]) {
    const f = fixture("reviewer");
    f.add("T-0001", { status: "review", reviewApproved: true, reviewStale: staleAtReview });
    const [task] = f.board.tasks;
    let staleAtAccept = !staleAtReview;
    f.beforeAccept(() => staleAtAccept ? "STALE_SUBMISSION" : undefined);
    const now = Date.now();
    await f.tick(now);
    await f.tick(now + 1000);
    assert.deepEqual(f.accepted, []);
    assert.equal(f.calls.filter(([command]) => command === "review").length, 1);
    await f.tick(now + 60_000);
    assert.deepEqual(f.accepted, []);
    assert.equal(f.calls.filter(([command]) => command === "review").length, 2);
    assert.equal(f.errors.length, 1);

    task.reviewStale = false;
    staleAtAccept = false;
    await f.tick(now + 120_000);
    assert.equal(task.revision, 1);
    assert.deepEqual(f.accepted, ["T-0001"]);
    assert.equal(f.calls.filter(([command]) => command === "review").length, 3);
    assert.equal(f.integrationAttempts(), 0);
  }
});

test("a busy review read preserves the stale submission notice", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", reviewApproved: true, reviewStale: true });
  const now = Date.now();
  await f.tick(now);
  assert.equal(f.errors.length, 1);

  f.afterReviewRead(() => "BOARD_BUSY");
  await f.tick(now + 60_000);
  f.afterReviewRead(() => {});
  await f.tick(now + 61_000);

  assert.equal(f.calls.filter(([command]) => command === "review").length, 3);
  assert.equal(f.errors.length, 1);
});

for (const staleAt of ["review", "accept"] as const) {
  test("automatic acceptance rechecks a restored Git worktree after stale " + staleAt, async t => {
    const root = mkdtempSync(join(tmpdir(), "ai-taskboard-auto-accept-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const entry = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
    const env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    };
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8", windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const call = (args: string[], input?: unknown) => {
      const command = ["--disable-warning=ExperimentalWarning", entry, "--project", root, "--json", ...args];
      if (input !== undefined) {
        command.push("--stdin");
      }
      const result = spawnSync(process.execPath, command, {
        env, encoding: "utf8", input: input === undefined ? undefined : JSON.stringify(input), windowsHide: true,
      });
      assert.ok(result.stdout, result.stderr);
      const payload = JSON.parse(result.stdout);
      assert.equal(result.status, payload.ok ? 0 : 1, result.stdout);
      return payload;
    };
    const cli = (args: string[], input?: unknown) => {
      const result = call(args, input);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.data;
    };

    git("init", "-b", "main");
    git("config", "user.name", "Taskboard Tests");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(root, "source.txt"), "baseline\n");
    git("add", "source.txt");
    git("commit", "-m", "chore: initialize test repository");
    const targetHead = git("rev-parse", "HEAD");
    cli(["init"]);
    cli(["settings"], { autoMode: true, reviewMode: "reviewer" });
    const { id } = cli(["create"], plannedDraft({ title: "Deliver a Git change" }));
    confirmFixtureDraft(root, id);
    cli(["approve", id]);
    const { worktree } = cli(["start", id]);
    const submittedFile = join(worktree, "source.txt");
    writeFileSync(submittedFile, "submitted\n");
    const { token } = cli(["preview", id]);
    const { revision } = cli(["submit", id], {
      token, message: "fix: deliver change", summary: "Delivered", checks: ["Read the result"],
    });
    cli(["review-approve", id], { revision, targetHead, summary: "Reviewed", evidence: ["Read the change"] });

    let busy = staleAt === "review";
    let injectEdit = true;
    const reviewResults: boolean[] = [];
    const acceptResults: string[] = [];
    const f = fixture("reviewer");
    f.watch.timelineRoot = root;
    f.watch.runCli = (args: string[], input: unknown) => {
      const [command] = args;
      if (busy && command === "review") {
        busy = false;
        return { ok: false, error: { code: "BOARD_BUSY", message: "Board locked" } };
      }
      if (injectEdit && command === staleAt) {
        writeFileSync(submittedFile, "unsubmitted edit\n");
        injectEdit = false;
      }
      const result = call(args, input);
      if (command === "review") {
        reviewResults.push(result.data.stale);
      }
      if (command === "accept") {
        assert.equal((input as { revision: number }).revision, revision);
        acceptResults.push(result.ok ? "accepted" : result.error.code);
      }
      return result;
    };
    const snapshot = cli(["list", "--compact"]);
    Object.assign(f.board, { settings: snapshot.settings, tasks: snapshot.tasks });

    const phases = () => cli(["timeline", id]).events.filter(
      (event: { event: string }) => event.event === "acceptance");
    if (busy) {
      await f.tick();
      const deferred = phases().at(-1);
      assert.equal(deferred.result, "deferred");
      assert.equal(deferred.reason, "r" + revision + " BOARD_BUSY retry review after lock release");
      assert.deepEqual(acceptResults, []);
      t.diagnostic(deferred.at + " " + deferred.result + " " + deferred.reason);
    }
    const now = Date.now() + 1000;
    await f.tick(now);
    const stale = phases().at(-1);
    assert.equal(stale.result, "deferred");
    assert.equal(stale.reason, "r" + revision + " STALE_SUBMISSION restore submission for retry");
    t.diagnostic(stale.at + " " + stale.result + " " + stale.reason);
    assert.deepEqual(reviewResults, [staleAt === "review"]);
    assert.deepEqual(acceptResults, staleAt === "accept" ? ["STALE_SUBMISSION"] : []);
    const waiting = cli(["show", id, "--compact"]);
    assert.equal(waiting.status, "review");
    assert.equal(waiting.revision, revision);
    assert.equal(git("rev-parse", "HEAD"), targetHead);
    assert.equal(readFileSync(submittedFile, "utf8"), "unsubmitted edit\n");

    await f.tick(now + 29_999);
    assert.equal(reviewResults.length, 1);
    const retry = Date.now() + 30_000;
    await f.tick(retry);
    const listed = () => cli(["list", "--compact"]).tasks.find((task: { id: string }) => task.id === id);
    const changed = listed();
    assert.equal(changed.status, "review");
    assert.equal(changed.revision, revision);
    assert.equal(changed.reviewApproved, false);
    assert.equal(readFileSync(submittedFile, "utf8"), "unsubmitted edit\n");
    assert.deepEqual(acceptResults, staleAt === "accept" ? ["STALE_SUBMISSION"] : []);
    assert.equal(reviewResults.length, 1);
    assert.equal(f.errors.length, 1);

    git("-C", worktree, "restore", "--", "source.txt");
    const restored = listed();
    assert.equal(restored.revision, revision);
    assert.equal(restored.reviewApproved, true);
    await f.tick(retry + 30_000);
    assert.deepEqual(reviewResults, [staleAt === "review", false]);
    assert.deepEqual(acceptResults, staleAt === "accept" ? ["STALE_SUBMISSION", "accepted"] : ["accepted"]);
    assert.deepEqual(f.reviews, []);
    assert.equal(f.errors.length, 1);
    assert.equal(cli(["show", id, "--compact"]).status, "done");
    assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "submitted\n");
    assert.equal(f.integrationAttempts(), 0);
    const events = phases();
    assert.equal(events.at(-1).result, "accepted");
    assert.equal(events.filter((event: { result: string }) => event.result === "deferred").length,
      staleAt === "review" ? 2 : 1);
  });
}

test("a moving target defers the affected acceptance without delaying other cards", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", reviewApproved: true });
  f.add("T-0002", { status: "review", reviewApproved: true });
  let moved = false;
  f.beforeAccept(id => {
    if (id !== "T-0001" || moved) return;
    moved = true;
    f.board.tasks[0].approvalTarget = f.board.tasks[0].reviewApprovalTargetHead = "old-target";
    return "TARGET_CHANGED";
  });
  await f.tick();
  assert.deepEqual(f.accepted, ["T-0002"]);
  assert.deepEqual(f.reviews, []);
  assert.equal(f.calls.filter(([command, id]) => command === "review" && id === "T-0001").length, 1);

  await f.tick();
  await f.tick();
  assert.deepEqual(f.reviews, ["T-0001"]);
  assert.deepEqual(f.accepted, ["T-0002", "T-0001"]);
  assert.deepEqual(f.errors, []);
});

test("a review-mode change during integration leaves the submission for the human", async () => {
  const f = fixture("reviewer"); f.add("T-0001", { status: "review", reviewApproved: true });
  f.beforeAccept(() => { f.board.settings.reviewMode = "human"; });
  await f.tick(); assert.deepEqual(f.accepted, []); assert.equal(f.board.tasks[0].status, "review");
});

test("milestones are fetched once for the board and the queue is recalculated after each launch", async () => {
  const f = fixture(); f.board.settings.taskLimits.executor = 2;
  const milestone = { repository: "owner/repo", number: 1, title: "Release" };
  f.add("T-0001", { milestone }); f.add("T-0002", { milestone }); f.add("T-0003", { milestone });
  f.afterLaunch(() => { f.board.tasks[2].dueDate = "2020-01-01"; });
  await f.tick();
  assert.deepEqual(f.launches, ["T-0001", "T-0003"]);
  assert.equal(f.calls.filter(args => args[0] === "milestones").length, 1);
});

test("a milestone lookup failure leaves the urgent card without a milestone eligible", async () => {
  for (const hasDeferred of [false, true]) {
    const f = fixture();
    f.setMilestonesError("GITHUB_UNAVAILABLE");
    if (hasDeferred) {
      f.add("T-0001", { status: "in_progress", reviewReturn: 1 });
      f.queued.push({ id: "queue:T-0001", owner: 0, kind: "queue", task: "T-0001", revision: 1, reviewReturn: true });
    }
    f.add("T-0002", { priority: "urgent", dueDate: "2026-01-02" });
    f.add("T-0003", {
      priority: "urgent",
      dueDate: "2026-01-01",
      milestone: { repository: "owner/repo", number: 1, title: "1.0.0" },
    });
    await f.tick();
    assert.deepEqual(f.errors, ["GITHUB_UNAVAILABLE"]);
    assert.deepEqual(f.launches, ["T-0002"]);

    f.finish("T-0002");
    await f.tick();
    assert.deepEqual(f.launches, hasDeferred ? ["T-0002", "T-0001"] : ["T-0002"]);
    assert.equal(f.calls.filter(([command]) => command === "milestones").length, 1);
    if (hasDeferred) f.finish("T-0001");

    f.setMilestonesError();
    f.expireMilestones();
    await f.tick();
    assert.equal(f.launches.at(-1), "T-0003");
    assert.equal(f.calls.filter(([command]) => command === "milestones").length, 2);
  }
});

test("a changed target is reviewed again, and missing evidence does not cause repeated unchanged reviews", async () => {
  for (const needsHuman of [false, true]) {
    const f = fixture("reviewer");
    f.add("T-0001", { status: "review", reviewApproved: true, approvalTarget: "old-target", needsHuman });
    await f.tick(); await f.tick(); await f.tick();
    assert.deepEqual(f.reviews, ["T-0001"]);
    assert.deepEqual(f.accepted, needsHuman ? [] : ["T-0001"]);
    assert.equal(f.board.tasks[0].status, needsHuman ? "review" : "done");
  }
});

test("switching off after reading stale approval prevents reviewer dispatch and allows it again on resume", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", reviewApproved: true, approvalTarget: "old-target" });
  f.afterReviewRead(() => { f.board.settings.autoMode = false; });
  await f.tick();
  assert.deepEqual(f.reviews, []);
  assert.deepEqual(f.accepted, []);
  f.afterReviewRead(() => {});
  f.board.settings.autoMode = true;
  await f.tick();
  assert.deepEqual(f.reviews, ["T-0001"]);
  assert.deepEqual(f.accepted, ["T-0001"]);
});

test("automatic integration retries a busy reviewer read after its deadline", async () => {
  const f = fixture("reviewer");
  f.add("T-0001", { status: "review", reviewApproved: true, approvalTarget: "old-target" });
  const now = Date.now();
  f.retryReviewerReadAt(now + 1000);
  await f.tick(now);
  assert.deepEqual(f.reviews, ["T-0001"]);
  assert.deepEqual(f.accepted, []);
  assert.equal(f.slots.entries("project").length, 0);

  f.retryReviewerReadAt();
  await f.tick(now + 999);
  assert.deepEqual(f.reviews, ["T-0001"]);
  await f.tick(now + 1000);
  assert.deepEqual(f.reviews, ["T-0001", "T-0001"]);
  assert.deepEqual(f.accepted, ["T-0001"]);
});

test("manual boards never dispatch or review even with stale automatic settings", async () => {
  for (const autoMode of [true, false]) {
    const f = fixture("reviewer"); Object.assign(f.board.settings, { boardType: "manual", autoMode });
    f.add("T-0001", { launchRequested: true }); f.add("T-0002", { status: "review", reviewApproved: true });
    await f.tick(); assert.deepEqual(f.launches, []); assert.deepEqual(f.reviews, []); assert.deepEqual(f.accepted, []);
  }
});

for (const mode of ["human", "reviewer"]) test("explicit child queue without auto mode: " + mode, async () => {
  const f = fixture(mode); f.board.settings.autoMode = false;
  f.add("T-0001"); // unrelated ready work must remain untouched
  const parent = f.slots.acquire("project", "executor", f.board.settings.taskLimits)!;
  f.add("T-0002", { launchRequested: true, origin: { parent: "T-0099", key: "local:disk:event1", basis: "Local check" } });
  await f.tick(); assert.deepEqual(f.launches, []);
  parent(); await f.tick(); assert.deepEqual(f.launches, ["T-0002"]);
  await f.tick(); assert.deepEqual(f.launches, ["T-0002"]);
  f.finish("T-0002"); await f.tick();
  assert.equal(f.board.tasks[1].status, "review"); assert.deepEqual(f.accepted, []);
});
test("explicit request survives launch failure and waits for real dependencies", async () => {
  const f = fixture(); f.board.settings.autoMode = false;
  f.add("T-0001"); f.add("T-0002", { launchRequested: true, dependencies: ["T-0001"] });
  await f.tick(); assert.deepEqual(f.launches, []);
  f.board.tasks[0].status = "done"; f.failLaunch("CODEX_UNAVAILABLE");
  await f.tick(); assert.equal(f.board.tasks[1].status, "ready");
  assert.equal(f.board.tasks[1].launchRequested, true);
  await f.tick(); assert.deepEqual(f.launches, ["T-0002"]);
});
