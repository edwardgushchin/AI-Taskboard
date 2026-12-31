import { writeBlocker } from "../src/cli/write-plan.ts";
import { plannedDraft } from "./fixtures/planned-draft.ts";
import localization from "../src/desktop/localization.cjs";
import { waitingForKimi } from "../src/desktop/kimi-limits.ts";
import { startKimiRun } from "../src/desktop/kimi-run.ts";
import { confirmedQuota, type ProviderLimits } from "../src/desktop/provider-limits.ts";
import { isManual } from "../src/cli/manual-board.ts";
import { autoQueuePaused } from "../src/cli/auto-queue.ts";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import {
  advancedRepairFailure, kimiSessionPattern, reviewsAcceptanceRepair, TaskboardError, taskAgentSettings, taskIdPattern, taskReviewMode,
  taskReviewModeVersion, threadAgentProvider, usesIndependentReviewer,
} from "../src/cli/model.ts";
import { universalSessionHistory } from "../src/desktop/universal-session.ts";
import type { RunActivity, Task } from "../src/cli/model.ts";
import { executorScope, missingCodexThread, preflightTimeoutCode, writeProbeTimeoutCode, type ExecutorTask } from "../src/desktop/codex-run.ts";
import { CodexRpcRejection, dailyBudgetInterruption, DesktopRestartInterruption, ProjectClosed } from "../src/desktop/codex-rpc.ts";
import { createAgentSlots, parseAgentLimits } from "../src/desktop/agent-limits.ts";
import { recordProvider } from "../src/cli/timeline.ts";
import type { DeferredExecutor } from "../src/desktop/board-runtime.ts";
import { beginTurnRecovery, bindRecoveredExecutorTurn, deferExecutor, forgetExecutor, isManualExecutorRequest, legacyAutomaticContinuation, legacyRecoveryPlanRefusal, linkQueuedExecutor, markQueuedExecutorManual,
  matchesQueuedExecutor, prepareQueuedTurn,
  queueExecutorWriterRetry, queueMissingExecutorContinuations, queueWriteProbeRetry, queuedTurnNotDispatched, recordWriteProbeRetryFailure,
  recordReviewReturnFailure, recordTurnRecoveryFailure, rememberExecutor, rememberExecutorTurn, runtimeEntries, runtimeTransaction,
  settleCrashedExecutorTurn, taskWriterId, turnRecoveryDue, turnRecoveryExhausted, waitingForWriter, waitForRecoveryPlan } from "../src/desktop/board-runtime.ts";
import { initializeBoard, onBoard, readBoardSettings } from "../src/cli/storage.ts";
import { hasDispatchPlan, launchableTasks, needsExpertReassessment, nextReadyTask } from "../src/desktop/auto-queue.ts";
import { pendingReviewApprovals } from "../src/desktop/automation-delivery.ts";
import { routingRetryDelayMs } from "../src/desktop/codex-routing-retry.ts";
import { confirmExecutorTurn, confirmResumedExecutorTurn, queuedRequestMissing, rolloutStamp } from "../src/desktop/codex-queued-turn.ts";
import { boardActions } from "../src/desktop/board-actions.ts";

const source = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
const names = new Set(["launchTask", "launchManagerTask", "recordRunFailure", "publishRunActivity", "notifyRunChange", "saveTaskTokenUsage",
  "beginOperation", "draftWrites", "waitForProjectStop", "stopProjectOperations", "confirmProjectClose",
  "projectOperations", "closingProjects", "projectClosing", "restartQuiescing", "launchingTasks", "runningTasks", "runActivityByTask",
  "activeAgents", "chatRuns", "windowStates", "executorBusy", "reserveAgent", "scheduleAgentWork", "scheduleRecurringTasks",
  "releaseMaintenance", "scheduleReleaseMaintenance",
  "queuedRecoveryDelay", "schedulingAgentWork", "taskRunLimit", "acceptanceWork", "continueAcceptance", "applyRunningTurnPolicy",
  "managerQuotaPaused", "scheduleAutoBoard", "autoBoards", "autoBoardState", "planNoticeKey", "expertReassessmentRetryDelay",
  "quotaPlanStatus", "deferredExecutorGate", "taskQuotaProvider", "nextDeferredExecutor", "restoreMissingExecutorContinuations", "launchDeferredExecutor", "stopChat",
  "discussionActivityByTask", "managerNoticeKey", "publishDiscussionActivity",
  "returnTaskToDraft", "returningDrafts", "reviewOperations", "managerReviewOperations", "taskOperations", "steeringOperations",
  "releaseBoardUsage", "boardUsage", "budgetPublications", "interruptedForLimit", "dailyBudgetFailure", "quotaPlanPaused", "quotaPlanFailure", "quotaFailure"]);
const lifecycle = parsed.statements.filter(node => {
  if (ts.isFunctionDeclaration(node)) return node.name && names.has(node.name.text);
  return ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration =>
    ts.isIdentifier(declaration.name) && names.has(declaration.name.text));
}).map(node => node.getText(parsed)).join("\n");

function findRuntimePoll(node: ts.Node): ts.CallExpression | undefined {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "setInterval") {
    const callback = node.arguments[0];
    if (callback && ts.isArrowFunction(callback) && ts.isBlock(callback.body) && callback.body.statements.some(statement =>
      ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression) &&
      ts.isIdentifier(statement.expression.expression) && statement.expression.expression.text === "scheduleAgentWork")) {
      return node;
    }
  }
  return ts.forEachChild(node, findRuntimePoll);
}

const runtimePoll = findRuntimePoll(parsed);
assert.ok(runtimePoll);
const installRuntimePoll = stripTypeScriptTypes(`() => ${runtimePoll.getText(parsed)}.unref()`);
const frameDeclaration = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "frame");
assert.ok(frameDeclaration && ts.isFunctionDeclaration(frameDeclaration));
const frameReturn = frameDeclaration.body?.statements.find(ts.isReturnStatement);
assert.ok(frameReturn?.expression && ts.isObjectLiteralExpression(frameReturn.expression));
const frameProperties = frameReturn.expression.properties;
function frameValue(name: string) {
  const property = frameProperties.find(node => ts.isPropertyAssignment(node) && node.name.getText(parsed) === name);
  assert.ok(property && ts.isPropertyAssignment(property));
  return stripTypeScriptTypes(`(state, sharedRuns, t, queuePauses = {}) => {
    const watch = subscriptions.get(state.project);
    const queuePause = () => quotaWait;
    const now = Date.now();
    return ${property.initializer.getText(parsed)};
  }`);
}
const renderer = readFileSync(new URL("../src/desktop/renderer.js", import.meta.url), "utf8");
const renderStatusSource = renderer.slice(renderer.indexOf("function boardPausedByLimit("), renderer.indexOf("\nfunction taskIndicator("));
const russian = (key: string) => localization.text(key, {}, "ru");

function visibleRunStatus(frame: object, task: Task, compactQueue: boolean, translate = russian) {
  const render = runInNewContext(renderStatusSource + "\nrenderAgentRunStatus", {
    frame,
    t: translate,
    icon: () => ({ classList: { add() {} }, removeAttribute() {}, setAttribute() {} }),
    element: (_tag: string, textContent: string) => ({ textContent, setAttribute() {} }),
    bindLocalized: (node: { title?: string }, property: string, render: () => string) => {
      if (property === "title") {
        node.title = render();
      }
    },
    button: () => ({ dataset: {} }),
  });
  const target = {
    textContent: "",
    get childNodes() { return this.textContent ? [this.textContent] : []; },
    firstElementChild: null,
    querySelector: () => null,
    replaceChildren(label: { textContent: string; title?: string }, retry?: { dataset: object }) {
      if (label.title) {
        if (compactQueue && !("classList" in label)) {
          assert.equal(label.textContent, "\u231B\uFE0E");
        }
        this.textContent = label.title;
        return;
      }
      assert.ok(retry);
      assert.ok(retry.dataset);
      this.textContent = label.textContent;
    },
    hidden: true,
  };
  render(target, task, { compactQueue });
  assert.equal(target.hidden, false);
  return target.textContent;
}
test("automatic review cards and sheets distinguish queue, pause, checks, merge and failure", () => {
  const task = { ...createTask("T-0001", { actor: "user", title: "Merge" }), status: "review" as const, reviewApproved: true };
  for (const compact of [true, false]) {
    const settings = { autoMode: true, reviewMode: "reviewer", autoQueue: { paused: false, held: [] as string[] } };
    const show = (phase?: string) => visibleRunStatus({
      board: { settings, tasks: [task] },
      reviewingTasks: { [task.id]: phase },
    }, task, compact);
    assert.equal(show(), russian("ui.approved_queued"));
    settings.autoQueue.paused = true;
    assert.equal(show(), russian("ui.approved_paused"));
    assert.equal(show("acceptance-error"), russian("ui.approved_failed"));
    settings.autoQueue.paused = false;
    settings.autoQueue.held.push(task.id);
    assert.equal(show(), russian("ui.approved_paused"));
    assert.equal(show("acceptance-error"), russian("ui.approved_failed"));
    settings.autoQueue.held.pop();
    assert.equal(show("checking"), russian("ui.approved_checking"));
    assert.equal(show("merging"), russian("ui.approved_merging"));
    assert.equal(show("acceptance-error"), russian("ui.approved_failed"));
    assert.equal(show(), russian("ui.approved_queued"));
    settings.reviewMode = "reviewer-human";
    assert.equal(show(), russian("ui.awaiting_human_acceptance"));
  }
});

test("compact acceptance follows automatic and manual transitions in both views", () => {
  const task = { id: "T-0545", status: "review", reviewApproved: true };
  const settings = { autoMode: true, reviewMode: "reviewer", autoQueue: { paused: false } };
  const reviewingTasks = { [task.id]: "" };
  let language: "ru" | "en";
  const render = runInNewContext(renderStatusSource + "\nrenderAgentRunStatus", {
    frame: { board: { settings, tasks: [task] }, reviewingTasks },
    t: (key: string) => localization.text(key, {}, language),
    element: (_tag: string, textContent: string, className: string) => ({
      textContent,
      className,
      setAttribute(name: string, value: string) {
        Object.assign(this, { [name]: value });
      },
    }),
    bindLocalized: (node: object, name: string, label: () => string) => Object.assign(node, { [name]: label() }),
  });
  for (language of ["ru", "en"] as const) {
    for (const compactQueue of [true, false]) {
      const target = {
        hidden: true,
        firstElementChild: null as object | null,
        text: "",
        get childNodes() {
          return this.firstElementChild || this.text ? [this.firstElementChild ?? this.text] : [];
        },
        get textContent() {
          return this.text;
        },
        set textContent(text: string) {
          this.firstElementChild = null;
          this.text = text;
        },
        replaceChildren(child: object) {
          this.text = "";
          this.firstElementChild = child;
        },
      };
      function check(phase: string, key: string, active = false) {
        reviewingTasks[task.id] = phase;
        render(target, task, { compactQueue });
        const label = key && localization.text(key, {}, language);
        assert.equal(target.hidden, !label);
        if (compactQueue && active) {
          assert.equal(target.textContent, "");
          assert.partialDeepStrictEqual(target.firstElementChild, {
            className: "task-queue-indicator",
            textContent: "\u231B\uFE0E",
            role: "img",
            title: label,
            "aria-label": label,
          });
        } else {
          assert.equal(target.firstElementChild, null);
          assert.equal(target.textContent, label);
        }
      }

      task.status = "review";
      settings.autoMode = true;
      settings.reviewMode = "reviewer";
      check("", "ui.approved_queued");
      settings.autoQueue.paused = true;
      check("", "ui.approved_paused");
      settings.autoQueue.paused = false;
      check("accepting", "ui.accepting_task_39473c27", true);
      check("checking", "ui.approved_checking", true);
      check("acceptance-error", "ui.approved_failed");
      check("checking", "ui.approved_checking", true);
      check("merging", "ui.approved_merging", true);
      task.status = "done";
      check("", "");

      task.status = "review";
      settings.autoMode = false;
      settings.reviewMode = "reviewer-human";
      check("", "ui.awaiting_human_acceptance");
      check("accepting", "ui.accepting_task_39473c27", true);
      check("", "ui.awaiting_human_acceptance");
      check("accepting", "ui.accepting_task_39473c27", true);
      task.status = "done";
      check("", "");
    }
  }
});

test("acceptance hourglass follows the last overlapping operation and clears on failure", async () => {
  const { acceptanceActivity, duringAcceptance } = await import("../src/desktop/cli.ts");
  const task = { ...createTask("T-0001", { actor: "user", title: "Merge" }), status: "review" as const };
  const events: string[] = [];
  const previous = acceptanceActivity.changed;
  acceptanceActivity.changed = (project, id, active) => {
    events.push(project + ":" + active);
    assert.equal(acceptanceActivity.has(project, id), active);
    const frame = {
      reviewingTasks: active ? { [id]: "accepting" } : {},
      waitingReviewTasks: [id],
    };
    if (active) {
      for (const compact of [true, false]) {
        assert.equal(visibleRunStatus(frame, task, compact), russian("ui.accepting_task_39473c27"));
      }
      const english = (key: string) => localization.text(key, {}, "en");
      assert.equal(visibleRunStatus(frame, task, true, english), "Accepting task");
    } else {
      assert.equal(visibleRunStatus(frame, task, true), russian("ui.waiting_for_a_reviewer_slot_8918dd95"));
    }
  };
  try {
    await duringAcceptance("a", task.id, async () => {
      await duringAcceptance("a", task.id, async () => {});
      await duringAcceptance("b", task.id, async () => {});
    });
    await assert.rejects(duringAcceptance("a", task.id, async () => {
      throw Error("conflict");
    }), /conflict/);
    assert.deepEqual(events, ["a:true", "b:true", "b:false", "a:false", "a:true", "a:false"]);
  } finally {
    acceptanceActivity.changed = previous;
  }
});

test("acceptance repair follows the executor, then the independent review and integration", () => {
  const task = createTask("T-0347", { actor: "user", title: "Repair" });
  task.status = "review";
  task.acceptanceRepair = { phase: "queued", targetHead: "a".repeat(40), attempts: 1, message: "fix: integrate" };
  const running = { runningTasks: [task.id, "T-0350"] };
  const check = (frame: object, expected: string) => {
    for (const compact of [true, false]) {
      assert.equal(visibleRunStatus(frame, task, compact), expected);
    }
  };
  check({}, "Ожидает свободного исполнителя");
  check({ queuePauses: { [task.id]: {} } }, russian("task_chat.waiting_for_limit"));
  task.acceptanceRepair.phase = "running";
  check(running, "Исполнитель разрешает конфликт");
  check({ ...running, startingTasks: [task.id] }, russian("ui.starting_39fd3c7e"));
  check({}, russian("ui.board_run_inactive_2a932a2f"));
  task.acceptanceRepair.phase = "checking";
  check(running, russian("ui.accepting_task_39473c27"));
  check({ waitingReviewTasks: [task.id] }, russian("ui.waiting_for_a_reviewer_slot_8918dd95"));
  check({ reviewingTasks: { [task.id]: "reviewer" } }, russian("ui.reviewer_is_reviewing_d6afb5da"));
  check({ reviewingTasks: { [task.id]: "accepting" } }, russian("ui.accepting_task_39473c27"));
  task.acceptanceRepair.phase = "failed";
  task.acceptanceRepair.reason = "Merge failed";
  check(running, "Merge failed");
});

test("mergeRepair and review feedback show the slot for the current role", () => {
  const task = { ...createTask("T-0001", { actor: "user", title: "Repair" }), status: "in_progress" as const };
  const waiting = { waitingTasks: [task.id] };
  const repair = { ...task, mergeRepair: true };
  const returned = { ...task, reviewReturn: task.revision };
  for (const compact of [true, false]) {
    assert.equal(visibleRunStatus(waiting, repair, compact), russian("ui.waiting_for_a_reviewer_slot_8918dd95"));
    assert.equal(visibleRunStatus(waiting, returned, compact), russian("ui.waiting_for_an_available_executor_cc0934a8"));
  }
});

test("a ready skill retry shows the reviewer slot wait until capacity returns", () => {
  const task = { ...createTask("T-0001", { actor: "user", title: "Review" }), status: "review" as const };
  const routingRetries = { [task.id]: { reason: "Missing proof", exhausted: false } };
  const waiting = { routingRetries, waitingReviewTasks: [task.id] };
  for (const compact of [true, false]) {
    assert.equal(visibleRunStatus({ ...waiting, retryingReviewTasks: [task.id] }, task, compact),
      russian("ui.awaiting_reviewer_approval"));
  }
  assert.equal(visibleRunStatus({ routingRetries }, task, false), russian("ui.waiting_for_codex_retry"));
  assert.equal(visibleRunStatus(waiting, task, false), russian("ui.waiting_for_a_reviewer_slot_8918dd95"));
  assert.equal(visibleRunStatus({
    ...waiting,
    queuePauses: { [task.id]: { label: "limits.pacing.waiting" } },
  }, task, false), russian("limits.pacing.waiting"));
});

test("quota pause supersedes stale executor and review errors", () => {
  const task = createTask("T-0001", { actor: "user", title: "Waiting task" });
  const inProgress = { ...task, status: "in_progress" as const };
  assert.equal(visibleRunStatus({
    queuePauses: { [task.id]: { label: "limits.pacing.waiting" } }, waitingReviewTasks: [task.id],
  }, { ...task, status: "review" }, false), russian("limits.pacing.waiting"));
  assert.equal(visibleRunStatus({
    waitingReviewTasks: [task.id],
  }, { ...task, status: "review" }, false), russian("ui.waiting_for_a_reviewer_slot_8918dd95"));
  assert.equal(visibleRunStatus({
    budgetPausedTasks: [task.id],
    routingRetries: { [task.id]: { reason: "thread not loaded", exhausted: true } },
  }, inProgress, false), russian("ui.waiting_to_resume"));
  assert.equal(visibleRunStatus({
    queuePauses: { [task.id]: {} }, waitingReviewTasks: [task.id],
    routingRetries: { [task.id]: { reason: "Codex did not respond in time.", exhausted: true } },
  }, { ...task, status: "review" }, false), russian("task_chat.waiting_for_limit"));
});

const failure = (code: string, message: string) => ({ ok: false, error: { code, message } });
const previousThread = "01234567-1234-5678-1234-123456789012";
const nextThread = "01234567-1234-5678-1234-123456789013";
const scratch = mkdtempSync(join(tmpdir(), "task-launch-"));
// scheduleAgentWork can still reopen a project via setImmediate after the last test hook.
process.once("exit", () => rmSync(scratch, { recursive: true }));

test("task-launch removes its project after a filtered run succeeds or fails", () => {
  const probe = join(scratch, "probe.mjs");
  writeFileSync(probe, `
    import "${import.meta.url}";
    import { globSync } from "node:fs";
    import { tmpdir } from "node:os";
    import test from "node:test";

    test("inspect launch project", () => {
      const projects = globSync("task-launch-*/registry-*/project/AGENTS.md", { cwd: tmpdir() });
      if (projects.length !== 1) {
        throw new Error("Expected one launch project");
      }
      console.log("launch project created");
      if (process.env.FAIL_PROBE === "1") {
        throw new Error("controlled launch failure");
      }
    });
  `);
  for (const status of [0, 1]) {
    const root = mkdtempSync(join(scratch, "isolated-"));
    const neighbor = join(root, "task-launch-neighbor");
    writeFileSync(neighbor, "keep");
    const result = spawnSync(process.execPath, [
      "--test", "--test-name-pattern=^acceptance repair uses executor capacity|^inspect launch project", probe,
    ], {
      env: {
        ...process.env, NODE_TEST_CONTEXT: undefined, TEMP: root, TMP: root, TMPDIR: root,
        FAIL_PROBE: String(status),
      },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.match(result.stdout, /launch project created/);
    if (status === 1) {
      assert.match(result.stdout, /controlled launch failure/);
    }
    assert.deepEqual(readdirSync(root), ["task-launch-neighbor"]);
    assert.equal(readFileSync(neighbor, "utf8"), "keep");
  }
});
const tab = () => ({ window: { isDestroyed: () => false, webContents: {} } });

async function waitFor(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 4000;
  while (!predicate() && Date.now() < deadline) {
    await wait(20);
  }
  assert.ok(predicate(), label);
}

function fixture(outcome: "busy" | "missing-rollout" | "failed" | "started" | "recovered" | "disconnect" | "closing" | "closing-on-retry" | "board-busy",
  activity?: RunActivity, shared = false, restored?: { task: Task; registry: string }) {
  const primaryTask: Task & { mergeRepair?: true } = restored?.task ?? { ...createTask("T-0001", { actor: "user", title: "Reviewed task" }), status: "review",
    codexThreadId: outcome === "board-busy" ? undefined : previousThread,
    git: { target: "refs/heads/main", base: "a".repeat(40), branch: "refs/heads/ai-taskboard/T-0001", worktree: "worktree" } };
  const calls: { args: string[]; input: any }[] = [];
  const launched: any[] = [];
  const sentTurns: string[] = [];
  const preparedTurns: { clientId: string; turnId?: string; recover: boolean }[] = [];
  const closeDialogs: { message: string; detail: string }[] = [];
  const closeResponses: number[] = [];
  const automationErrors: string[] = [];
  const boardChatEvents: string[] = [];
  const planningRequests: string[] = [];
  const access = { full: false };
  const quota = {
    client: undefined as Parameters<typeof startKimiRun>[0] | undefined,
    kimi: false,
    snapshots: [] as ProviderLimits[],
    now: undefined as number | undefined,
    firstRead: undefined as Promise<void> | undefined,
    afterLink: undefined as (() => Promise<void>) | undefined,
  };
  const faults = {
    start: "", attempts: 0, block: "",
    logWait: undefined as Promise<void> | undefined,
    beforeRemember: undefined as (() => void) | undefined,
    useDiskSettings: false,
    boardCli: undefined as ((args: string[], input: object) => unknown) | undefined,
  };
  const subscriptions = new Map<string, any>();
  const savedSettings = new Map<string, Partial<import("../src/cli/model.ts").BoardSettings>>();
  const previousTurn = { status: "completed", completedAt: 1 as number | null, reads: 0 };
  const recovery = {
    reads: 0,
    unavailable: false,
    verdict: "terminal",
    reason: "",
    wait: undefined as Promise<void> | undefined,
    writerBusy: false,
    rollout: undefined as { path: string; stamp: string } | undefined,
    request: undefined as Parameters<typeof confirmExecutorTurn>[0] | undefined,
    resumedRequest: undefined as Parameters<typeof confirmExecutorTurn>[0] | undefined,
  };
  const startupFailures: Array<Error & { afterLink?: boolean; startTimeout?: boolean }> = [];
  type Completion = { reason: string; kimiQuota?: true; disconnected?: boolean; interrupted?: boolean; unconfirmed?: boolean } | undefined;
  const completion = Promise.withResolvers<Completion>();
  const retryCompletion = Promise.withResolvers<Completion>();
  const finalCompletion = Promise.withResolvers<Completion>();
  const completions = [completion, retryCompletion, finalCompletion];
  const registry = restored?.registry ?? mkdtempSync(join(scratch, "registry-"));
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
    remember: (project: string) => {
      faults.beforeRemember?.();
      backingSlots.remember(shared ? location(project) : project);
    },
    busy: (project: string, taskId: string) => backingSlots.busy(shared ? location(project) : project, taskId),
    available: (project: string, ...args: Parameters<typeof backingSlots.available> extends [string, ...infer Rest] ? Rest : never) =>
      backingSlots.available(shared ? location(project) : project, ...args),
    acquire: (project: string, ...args: Parameters<typeof backingSlots.acquire> extends [string, ...infer Rest] ? Rest : never) =>
      backingSlots.acquire(shared ? location(project) : project, ...args),
    entries: (project: string) => runtimeEntries(location(project)),
    defer: (project: string, id: string, pending?: DeferredExecutor, expectedRevision?: number) =>
      deferExecutor(location(project), id, pending, expectedRevision),
  };
  const runtime = runInNewContext(stripTypeScriptTypes(lifecycle) +
    `\n({scheduleAutoBoard, launchTask, launchManagerTask, returnTaskToDraft, scheduleAgentWork, scheduleRecurringTasks, beginOperation, confirmProjectClose,
      closingProjects, projectOperations, runningTasks, replyingTasks, activeAgents, stopChat, stopProjectOperations,
      beginRestart: () => { restartQuiescing = true; }, nextDeferredExecutor, launchDeferredExecutor,
      installRuntimePoll: ${installRuntimePoll},
      waitingTasks: ${frameValue("waitingTasks")}, routingRetries: ${frameValue("routingRetries")}})`, {
    applicationUpdates: { installing: false },
    quotaWait: undefined,
    get codexApiMode() {
      return quota.now === undefined;
    },
    confirmedQuota,
    quotaViewState: () => "waiting",
    quotaInterruption: new Error("Fixture quota pause"), refreshQuota: async () => [], quotaPlanSettings: () => ({ enabled: false }),
    quotaPlanStatus: {}, quotaPlanFor: () => undefined, roleModelChain: () => [], latestProviderLimits: quota.snapshots, availableRoleModel: (chain: unknown[]) => chain[0],
    preferredRoleModel: async (_role: string, settings: unknown) => {
      if (quota.firstRead) {
        await quota.firstRead;
      }
      return settings;
    },
    waitingForKimi,
    configuredKimiProfile: async () => quota.client ?? (quota.kimi ? {} : undefined), isKimiQuotaError: () => false,
    startKimiRun: async (_client: unknown, _project: string, cwd: string, snapshot: ExecutorTask,
      _activity: unknown, _signal: AbortSignal, link: (id: string, created: boolean) => Promise<void>) => {
      if (quota.client) {
        launched.push({ ...snapshot, signal: _signal });
        return startKimiRun(quota.client, location(_project), cwd, snapshot, undefined, _signal, link);
      }
      const threadId = "session_" + crypto.randomUUID();
      launched.push({ ...snapshot, cwd, threadId });
      await link(threadId, true);
      return { threadId, completion: completions[launched.length - 1].promise };
    },
    threadAgentProvider, kimiSessionPattern, universalSessionHistory,
    CodexRpcRejection, TaskboardError, ProjectClosed, dailyBudgetInterruption, DesktopRestartInterruption, routingRetryDelayMs, preflightTimeoutCode, writeProbeTimeoutCode,
    queuedRequestMissing,
    boardBudgetFailure: () => undefined, commonCodexBalance: () => undefined, saveDailyUsage: () => {},
    usageWriter: (_project: string, write: unknown) => write,
    AbortController, AbortSignal, wait, performance, setTimeout, clearTimeout, setImmediate, subscriptions, agentSlots: slots,
    Date: class extends Date {
      static now() {
        return quota.now ?? Date.now();
      }
    },
    setInterval, statSync, join,
    updateCommonBudget: () => {}, retryBudgetImport: () => {}, publishBudget: () => {},
    resumeWaitingBoardGoal: () => {}, recoverBoardUsage: () => {}, publishManagerUnread: () => {},
    boardThreadPath: (project: string) => join(location(project), ".tasks", "manager-thread.json"),
    isManual, runtimeLocation: (project: string) => project,
    readBoardSettings: (project: string) => savedSettings.get(project) ?? subscriptions.get(project)?.board.settings ?? {},
    readAutoBoardVersion: async () => undefined,
    scheduleMaintenance: async () => {}, scheduleAutoReview: () => {}, scheduleDraftDiscussions: () => {},
    scheduleDraftDiscussionChecks: () => {},
    scheduleLimitChat: () => {},
    autoQueuePaused, hasDispatchPlan, writeBlocker, launchableTasks, needsExpertReassessment, nextReadyTask, pendingReviewApprovals,
    advancedRepairFailure, reviewsAcceptanceRepair, taskReviewMode, taskReviewModeVersion, usesIndependentReviewer,
    taskAgentSettings, currentActiveGoal: () => undefined, backgroundManagerRequests: new Map(),
    boardGoalResumes: new Map(), replyingTasks: new Set(), rememberTaskCodexThread: () => {},
    projectIdentity: (project: string) => project, isManualExecutorRequest, matchesQueuedExecutor, taskWriterId,
    onBoard: (project: string, read: (store: object) => unknown, timeout?: 0 | 15_000) => {
      if (faults.useDiskSettings) {
        const root = location(project);
        return onBoard({ root, directory: join(root, ".tasks"), repository: null }, read, timeout);
      }
      const board = subscriptions.get(project)?.board;
      const cards = new Map<string, Task>((board?.tasks ?? [primaryTask]).map((card: Task) => [card.id, card]));
      return read({ index: { tasks: Object.fromEntries(cards), settings: board?.settings ?? {} }, card: (id: string) => cards.get(id) });
    },
    queueMissingExecutorContinuations: (project: string, tasks: Task[]) =>
      queueMissingExecutorContinuations(location(project), tasks),
    legacyAutomaticContinuation, legacyRecoveryPlanRefusal, queuedTurnNotDispatched, turnRecoveryDue, turnRecoveryExhausted, waitingForWriter,
    bindRecoveredExecutorTurn: (project: string, ...args: Parameters<typeof bindRecoveredExecutorTurn> extends [string, ...infer Rest] ? Rest : never) =>
      bindRecoveredExecutorTurn(location(project), ...args),
    reviewRetryFor: () => undefined,
    beginTurnRecovery: (project: string, ...args: Parameters<typeof beginTurnRecovery> extends [string, ...infer Rest] ? Rest : never) =>
      beginTurnRecovery(location(project), ...args),
    queueExecutorWriterRetry: (project: string, ...args: Parameters<typeof queueExecutorWriterRetry> extends [string, ...infer Rest] ? Rest : never) =>
      queueExecutorWriterRetry(location(project), ...args),
    queueWriteProbeRetry: (project: string, ...args: Parameters<typeof queueWriteProbeRetry> extends [string, ...infer Rest] ? Rest : never) =>
      queueWriteProbeRetry(location(project), ...args),
    recordWriteProbeRetryFailure: (project: string, ...args: Parameters<typeof recordWriteProbeRetryFailure> extends [string, ...infer Rest] ? Rest : never) =>
      recordWriteProbeRetryFailure(location(project), ...args),
    recordTurnRecoveryFailure: (project: string, ...args: Parameters<typeof recordTurnRecoveryFailure> extends [string, ...infer Rest] ? Rest : never) =>
      recordTurnRecoveryFailure(location(project), ...args),
    recordReviewReturnFailure: (project: string, ...args: Parameters<typeof recordReviewReturnFailure> extends [string, ...infer Rest] ? Rest : never) =>
      recordReviewReturnFailure(location(project), ...args),
    settleCrashedExecutorTurn: (project: string, ...args: Parameters<typeof settleCrashedExecutorTurn> extends [string, ...infer Rest] ? Rest : never) =>
      settleCrashedExecutorTurn(location(project), ...args),
    waitForRecoveryPlan: (project: string, ...args: Parameters<typeof waitForRecoveryPlan> extends [string, ...infer Rest] ? Rest : never) =>
      waitForRecoveryPlan(location(project), ...args),
    rememberExecutor: (project: string, ...args: Parameters<typeof rememberExecutor> extends [string, ...infer Rest] ? Rest : never) =>
      rememberExecutor(location(project), ...args),
    rememberExecutorTurn: (project: string, id: string, request: Parameters<typeof rememberExecutorTurn>[2]) =>
      rememberExecutorTurn(location(project), id, request),
    runtimeEntries: (project: string) => runtimeEntries(location(project)),
    recordProvider: (project: string, task: string, attempt: string | undefined, result: string) =>
      recordProvider(location(project), task, attempt, result),
    runtimeTransaction: (project: string, update: Parameters<typeof runtimeTransaction>[1]) =>
      runtimeTransaction(location(project), update),
    forgetExecutor: (project: string, ...args: [string, boolean?, boolean?]) => forgetExecutor(location(project), ...args),
    prepareQueuedTurn: (project: string, ...args: [Task, string]) => prepareQueuedTurn(location(project), ...args),
    broadcastBoardChat: (_project: string, event: string, details: { error?: string }) => {
      boardChatEvents.push(event);
      if (event === "orchestrator-review-error" && details?.error) automationErrors.push(details.error);
    }, boardRequests: new Map(), boardWorkRequests: new Map(),
    reviewSkillActionIssue: () => undefined,
    runBoardRequest: async (_sender: unknown, _board: unknown, prompt: string) => {
      planningRequests.push(prompt);
      return { ok: true, data: {} };
    },
    send: () => {},
    t: (key: string, parameters = {}) => localization.text(key, parameters, "en"), localization, cliFailure: failure, executorScope, missingCodexThread,
    visibleWindow: () => undefined,
    app: { getPath: () => "profile" }, dialog: { showMessageBox: async (...args: { message: string; detail: string }[]) => {
      closeDialogs.push(args.at(-1)!);
      return { response: closeResponses.shift() ?? 1 };
    } },
    executorFullAccess: () => access.full, process: { platform: process.platform, pid: process.pid },
    configuredCodex: async () => recovery.unavailable ? undefined : {},
    runLog: (items: Map<string, unknown>) => [...items.values()], rm: async () => {},
    readLastTaskTurn: async (_profile: string, _project: string, threadId: string) => {
      assert.equal(threadId, previousThread);
      previousTurn.reads++;
      return previousTurn;
    },
    readExecutorRecovery: async (_profile: string, _project: string, reference: Parameters<typeof confirmExecutorTurn>[1],
      signal: AbortSignal, observeRollout: Parameters<typeof confirmExecutorTurn>[3], allowCrashRecovery: boolean, allowActive: boolean,
      bindTurn?: (turnId: string) => void) => {
      assert.ok(reference.threadId === previousThread || reference.threadId === nextThread);
      recovery.reads++;
      await recovery.wait;
      if (reference.threadId === nextThread && !recovery.request) {
        throw new Error("The other chat still has no terminal record");
      }
      if (recovery.writerBusy) {
        if (recovery.rollout) observeRollout(recovery.rollout);
        throw new CodexRpcRejection(`thread ${reference.threadId} already has an active writer`);
      }
      if (recovery.request) {
        return confirmExecutorTurn(recovery.request, reference, signal, observeRollout, allowCrashRecovery, allowActive, bindTurn);
      }
      if (recovery.reason) throw new Error(recovery.reason);
      return recovery.verdict;
    },
    callCli: async (project: string, args: string[], input: any) => {
      if (faults.boardCli && ["list", "show", "start", "block"].includes(args[0])) {
        calls.push({ args, input });
        return faults.boardCli(args, input);
      }
      const board = subscriptions.get(project)?.board;
      if (args[0] === "list") {
        return { ok: true, data: structuredClone({
          ...board,
          tasks: board.tasks.map((snapshot: Task) => snapshot.id === primaryTask.id ? { ...snapshot, ...primaryTask } : snapshot),
        }) };
      }
      const tasks: (Task & { mergeRepair?: true })[] = board?.tasks ?? [];
      const task = tasks.find(card => card.id === args[1] && card.id !== primaryTask.id) ?? primaryTask;
      calls.push({ args, input });
      if (args[0] === "run-log") await faults.logWait;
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
        if (input.queueExecutor && task.codexThreadId) {
          const cwd = task.git?.worktree;
          assert.ok(cwd);
          deferExecutor(location(project), task.id, {
            revision: task.revision,
            manualStart: true,
            restart: { threadId: task.codexThreadId, cwd },
          });
        }
      }
      if (args[0] === "start") {
        if (faults.attempts > 0) {
          faults.attempts--;
          return failure(faults.start, "Isolated launch failure");
        }
        if (input.revision !== task.revision) return failure("REVISION_CONFLICT", "The task changed.");
        if (input.queueExecutor && input.retryExecutor && task.blocked?.retryExecutor) {
          const cwd = task.git?.worktree;
          assert.ok(cwd);
          task.status = "in_progress";
          task.blocked = undefined;
          task.revision++;
          deferExecutor(location(project), task.id, {
            revision: task.revision,
            manualStart: true,
            manualRetry: { threadId: task.codexThreadId, cwd },
          });
        }
        if (input.queueExecutor && !input.retryExecutor && ["ready", "in_progress"].includes(task.status)) {
          const cwd = task.git?.worktree;
          assert.ok(cwd);
          if (task.status === "ready") {
            task.status = "in_progress";
            task.revision++;
          }
          const pending = runtimeEntries(location(project)).find(entry => matchesQueuedExecutor(entry, task));
          if (pending) {
            assert.ok(markQueuedExecutorManual(location(project), task, pending.id));
          } else {
            deferExecutor(location(project), task.id, {
              revision: task.revision, manualStart: true,
              restart: task.codexThreadId ? { cwd, threadId: task.codexThreadId } : undefined,
              earlyLaunch: task.codexThreadId ? undefined : { cwd },
            });
          }
        }
        if (input.scheduled) { task.status = "in_progress"; task.revision++; }
        if (input.resolveConflicts && task.status === "review") {
          task.status = task.acceptanceRepair ? "review" : "in_progress";
          if (task.acceptanceRepair) task.acceptanceRepair.phase = "running";
          task.revision++;
          if (task.acceptanceRepair) delete task.mergeRepair;
          else task.mergeRepair = true;
        }
        const execution = task.execution ?? { provider: "codex", model: "executor-model", effort: "low" };
        const feedback = task.history.findLast(event => event.action === "request-changes")?.text;
        const directory = task.git ? { worktree: task.git.worktree } : { cwd: location(project) };
        return { ok: true, data: { task: { ...structuredClone(task), execution, feedback }, ...directory } };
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
        if (faults.block) return failure(faults.block, "Isolated block write failure");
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
    startCodexRun: async (_client: unknown, _project: string, cwd: string, snapshot: ExecutorTask,
      onActivity: (item: RunActivity) => void, _usage: unknown, signal: AbortSignal,
      beforeTurn?: (threadId: string) => Promise<void | (typeof preparedTurns)[number]>,
      _desktopProfile?: string, _recoveringThreadId?: string, requireSavedThread?: boolean,
      _steer?: unknown, _early?: boolean, _recover?: boolean,
      record?: (request: Parameters<typeof rememberExecutorTurn>[2]) => void, checkTurnQuota?: () => void) => {
      launched.push({ ...snapshot, cwd, startedAt: performance.now() });
      const launchNumber = launched.length;
      const failure = startupFailures.shift();
      if (failure && !failure.afterLink) throw failure;
      if (outcome === "busy") throw Object.assign(new Error("thread " + previousThread + " already has an active writer"), { code: "CODEX_THREAD_BUSY" });
      if (outcome === "failed") throw new Error("Provider disconnected");
      if (outcome === "closing" || (outcome === "closing-on-retry" && launched.length === 2)) await new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      if (outcome === "missing-rollout" && requireSavedThread) {
        throw new CodexRpcRejection("no rollout found for thread id " + snapshot.codexThreadId);
      }
      let threadId = snapshot.codexThreadId ?? nextThread;
      if (outcome === "missing-rollout") {
        threadId = snapshot.codexThreadId === nextThread ? previousThread : nextThread;
      }
      if ((snapshot.confirmLatestTurn || snapshot.confirmQueuedTurn) && recovery.resumedRequest) {
        await confirmResumedExecutorTurn(recovery.resumedRequest, threadId, "idle", snapshot.confirmQueuedTurn);
      }
      const pending = await beforeTurn?.(threadId);
      if (pending) preparedTurns.push(pending);
      if (failure?.startTimeout && pending) {
        record?.({ threadId, clientId: pending.clientId });
        sentTurns.push(threadId);
      }
      if (failure) throw failure;
      if (outcome !== "recovered") {
        if (quota.afterLink) {
          await quota.afterLink();
        }
        checkTurnQuota?.();
        sentTurns.push(threadId);
      }
      if (activity && (!snapshot.fullAccess || activity.type !== "autoApprovalReview")) onActivity(activity);
      return { threadId, recovered: outcome === "recovered",
        completion: completions[launchNumber - 1]!.promise,
        steer: async () => {}, interrupt: async () => {} };
    },
  });
  const openBoard = (settings: Partial<import("../src/cli/model.ts").BoardSettings> = {}) => {
    subscriptions.set("project", { board: { project: "project", tasks: [primaryTask], settings }, listeners: [], tabs: [] });
  };
  const setSlotLimits = (taskLimits: { executor: number; reviewer: number }) => {
    const root = location("project");
    onBoard({ root, directory: join(root, ".tasks"), repository: null }, store => {
      store.index.settings.taskLimits = taskLimits;
      store.saveIndex();
    });
  };
  return { runtime, quota, task: primaryTask, registry, calls, launched, preparedTurns, previousTurn, recovery, location, completion, retryCompletion, finalCompletion,
    subscriptions, slots, savedSettings, access, closeDialogs, closeResponses, openBoard, setSlotLimits, faults, startupFailures,
    automationErrors, boardChatEvents, planningRequests, sentTurns };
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
  const f = fixture("disconnect", undefined, true);
  const taskLimits = { executor: 1, reviewer: 1 };
  f.openBoard({ taskLimits });
  f.setSlotLimits(taskLimits);
  const executor = f.slots.acquire("project", "executor", taskLimits)!;
  const reviewer = f.slots.acquire("project", "reviewer", taskLimits)!;
  const repair = () => f.runtime.launchTask("project", f.task.id, undefined, false, f.task.revision, undefined, false, true);
  assert.equal((await repair()).error.code, "REVIEWER_LIMIT");
  assert.equal(f.task.status, "review");
  assert.equal(f.calls.some(call => call.args[0] === "start"), false);
  reviewer();
  assert.equal((await repair()).ok, true);
  const slot = f.slots.entries("project").find(entry => entry.kind === "slot" && entry.role === "reviewer");
  assert.equal(slot?.operation, "mergeRepair");
  assert.equal(f.slots.available("project", "reviewer", taskLimits), 0);
  assert.equal(f.slots.available("project", "executor", taskLimits), 0);
  f.completion.resolve(undefined);
  await waitFor(() => f.launched.length === 2, "review repair continued");
  assert.equal(f.slots.available("project", "reviewer", taskLimits), 0);
  f.task.status = "review";
  f.retryCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.slots.available("project", "reviewer", taskLimits), 1);
  assert.equal(f.slots.available("project", "executor", taskLimits), 0);
  executor();
});

test("acceptance repair uses executor capacity while the reviewer pool is full", async () => {
  const f = fixture("disconnect", undefined, true);
  const taskLimits = { executor: 1, reviewer: 1 };
  f.task.acceptanceRepair = { phase: "queued", targetHead: "a".repeat(40), attempts: 0, message: "fix: integrate" };
  f.openBoard({ taskLimits });
  f.setSlotLimits(taskLimits);
  const executor = f.slots.acquire("project", "executor", taskLimits)!;
  const reviewer = f.slots.acquire("project", "reviewer", taskLimits)!;
  const repair = () => f.runtime.launchTask("project", f.task.id, undefined, false, f.task.revision, undefined, false, true);
  assert.equal((await repair()).error.code, "EXECUTOR_LIMIT");
  const starts = () => f.calls.filter(call => call.args[0] === "start");
  f.subscriptions.get("project")!.tabs = new Set([tab(), tab()]);
  const pollTwice = async () => {
    f.runtime.scheduleRecurringTasks();
    f.runtime.scheduleRecurringTasks();
    await new Promise(resolve => setImmediate(resolve));
  };
  await pollTwice();
  assert.equal(f.task.status, "review");
  assert.equal(f.task.acceptanceRepair.phase, "queued");
  assert.equal(starts().length, 0);
  assert.equal(f.launched.length, 0);
  executor();
  f.faults.start = "WRITE_AREA_BUSY";
  f.faults.attempts = 1;
  await pollTwice();
  await waitFor(() => f.runtime.projectOperations.size === 0, "waiting repair released its executor");
  assert.equal(f.task.acceptanceRepair.phase, "queued");
  assert.equal(f.slots.available("project", "executor", taskLimits), 1);
  assert.equal(f.calls.some(call => call.input?.repairFailure), false);
  assert.equal(starts().length, 1);
  await pollTwice();
  await waitFor(() => f.launched.length > 0, "queued repair launched after executor release");
  await pollTwice();
  assert.equal(starts().length, 2);
  assert.equal(starts()[1].input.resolveConflicts, true);
  assert.equal(f.launched.length, 1);
  assert.equal(f.launched[0].id, f.task.id);
  assert.equal(f.launched[0].acceptanceRepair.phase, "running");
  const slot = f.slots.entries("project").find(entry => entry.kind === "slot" && entry.role === "executor");
  assert.equal(slot?.operation, "acceptanceRepair");
  assert.equal(f.task.status, "review");
  assert.equal(f.slots.available("project", "reviewer", taskLimits), 0);
  assert.equal(f.slots.available("project", "executor", taskLimits), 0);
  f.completion.resolve(undefined);
  await waitFor(() => f.runtime.projectOperations.size === 0, "acceptance repair released its executor");
  assert.equal(f.slots.available("project", "executor", taskLimits), 1);
  assert.equal(f.slots.available("project", "reviewer", taskLimits), 0);
  reviewer();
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
  await waitFor(() => f.slots.available("other", "executor") === 1, "recurring slot released");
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
  assert.deepEqual(slots.limits, { executor: 1, manager: 0, reviewer: 1 });
  assert.equal(parseAgentLimits({ executor: 1.5, manager: 1, reviewer: 1 }), undefined);
  assert.deepEqual(parseAgentLimits({ executor: 3, manager: -1, reviewer: 1 }), { executor: 3, manager: 0, reviewer: 1 });
  const manager = slots.acquire("one", "manager");
  const reviewer = slots.acquire("one", "reviewer");
  assert.ok(manager && reviewer);
  const secondManager = slots.acquire("one", "manager"); assert.ok(secondManager); secondManager();
  assert.equal(slots.acquire("one", "reviewer"), undefined);
  reviewer();
  assert.equal(slots.available("two", "manager"), Infinity);
  assert.equal(slots.available("two", "reviewer"), 1);
  assert.equal(slots.available("one", "executor", { manager: 0 }), 1);
  const extra = slots.acquire("one", "manager", { manager: 0 });
  assert.ok(extra);
  slots.configure({ executor: 2, manager: 1, reviewer: 2 });
  const configuredReviewer = slots.acquire("one", "reviewer");
  assert.ok(configuredReviewer);
  assert.equal(slots.available("one", "executor", { manager: 0 }), 2);
  assert.equal(slots.available("one", "reviewer", { reviewer: 1 }), 0);
  manager();
  manager();
  assert.equal(slots.available("one", "manager"), Infinity);
  extra();
  configuredReviewer();
  assert.equal(slots.available("one", "manager"), Infinity);
  assert.equal(slots.available("one", "reviewer"), 2);
});

test("T-0911 review return resumes only a compatible executor and sends feedback once", async t => {
  for (const change of ["none", "access", "role", "criteria", "legacy"]) {
    await t.test(change, async () => {
      const f = fixture("started");
      const { task } = f;
      Object.assign(task, { handoff: { version: 1, submitted: "a".repeat(40) } });
      if (change !== "legacy") {
        task.executorScope = executorScope(task, change === "role" ? "reviewer" : "executor", previousThread);
      }
      if (change === "criteria") {
        task.criteria = ["Updated requirement"];
      }
      f.access.full = change === "access";
      const result = await f.runtime.launchTask("project", task.id, {
        input: { revision: task.revision, reason: "Verify the header." },
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(f.launched.length, 1);
      assert.equal(f.launched[0].feedback, "Verify the header.");
      assert.equal(f.launched[0].universalHistory, undefined);
      assert.equal(f.launched[0].fallbackHistory, undefined);
      assert.deepEqual(f.sentTurns, [change === "none" ? previousThread : nextThread]);
      task.status = "review";
      f.completion.resolve(undefined);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.slots.entries("project").length, 0);
    });
  }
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
  assert.ok(f.slots.entries("full").some(entry => entry.reviewReturn && entry.turnRequest));
  f.task.status = "review";
  f.retryCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.slots.entries("full").length, 0);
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
    assert.equal(f.slots.entries("project").length, invalid ? 0 : 1, action);
    assert.equal(f.launched.length, waits || invalid ? 0 : 1, action);
    if (waits) { board.tasks = [f.task]; first(); second(); f.runtime.scheduleAgentWork(); }
    await new Promise(resolve => setImmediate(resolve));
    if (waits) assert.equal(f.launched.length, 1, action);
    f.task.status = "review";
    f.completion.resolve(undefined);
    first(); second();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.slots.entries("project").length, 0, action);
  }
});

test("a queued executor does not restart while submission recovers or after delivery", async () => {
  for (const recovering of [true, false]) {
    const f = fixture("started", undefined, true);
    const project = "project";
    f.task.status = "in_progress";
    f.openBoard({ autoMode: true });
    f.setSlotLimits({ executor: 1, reviewer: 1 });
    if (recovering) {
      f.task.submissionRecovery = {
        phase: "waiting", reason: "BOARD_BUSY", revision: f.task.revision,
        attempts: 1, receipt: "pending", nextAt: new Date().toISOString(),
      };
    }
    f.slots.defer(project, f.task.id, {
      revision: f.task.revision,
      restart: { threadId: previousThread, cwd: "worktree" },
      continuation: { afterDisconnect: true },
    });
    const tick = async () => {
      f.runtime.scheduleAgentWork();
      await new Promise(resolve => setImmediate(resolve));
    };
    await tick();
    await tick();
    const expected = recovering ? 0 : 1;
    assert.equal(f.launched.length, expected);
    f.task.status = "review";
    f.task.revision++;
    if (f.task.submissionRecovery) {
      f.task.submissionRecovery.phase = "review";
    }
    f.completion.resolve(undefined);
    await waitFor(() => f.runtime.projectOperations.size === 0, "executor slot released");
    await tick();
    assert.equal(f.launched.length, expected);
    assert.equal(f.slots.entries(project).some(entry => entry.kind === "slot"), false);
    assert.equal(f.slots.entries(project).some(entry => matchesQueuedExecutor(entry, f.task)), false);
  }
});

test("saved automatic restarts and review returns wait for both queue controls", async t => {
  const project = "project";
  const verify = async (kind: string, autoMode: boolean, restriction: string) => {
    const f = fixture("started", undefined, true);
    const controls = {
      revision: 1,
      paused: restriction !== "hold",
      order: [],
      held: restriction !== "pause" ? [f.task.id] : [],
    };
    const settings = { autoMode, autoQueue: controls };
    f.openBoard(settings);
    f.setSlotLimits({ executor: 1, reviewer: 1 });
    const occupied = f.slots.acquire(project, "executor")!;
    assert.ok(occupied);
    const feedback = "Keep this review feedback.";
    if (kind === "review-return") {
      const returned = await f.runtime.launchTask(project, f.task.id, {
        input: { revision: f.task.revision, reason: feedback },
      });
      assert.equal(returned.ok, true);
    } else {
      f.task.status = "in_progress";
      f.slots.defer(project, f.task.id, {
        revision: f.task.revision,
        restart: { threadId: previousThread, cwd: "worktree" },
        continuation: { afterDisconnect: true },
      });
    }
    const pending = () => f.slots.entries(project).find(entry => matchesQueuedExecutor(entry, f.task));
    const original = pending();
    assert.ok(original);
    const tick = async () => {
      f.runtime.scheduleAgentWork();
      await new Promise(resolve => setImmediate(resolve));
    };
    occupied();
    await tick();
    assert.equal(f.launched.length, 0);
    assert.deepEqual(pending(), original);
    if (kind === "review-return") assert.equal(f.task.history.at(-1)?.text, feedback);
    controls.paused = false;
    if (restriction === "both") {
      controls.revision++;
      await tick();
      assert.equal(f.launched.length, 0);
      assert.deepEqual(pending(), original);
      assert.equal(f.task.history.at(-1)?.text, feedback);
    }
    controls.held = [];
    controls.revision++;
    await tick();
    await tick();
    assert.equal(f.launched.length, 1);
    assert.equal(f.launched[0].codexThreadId, previousThread);
    if (kind === "review-return") {
      assert.equal(f.launched[0].feedback, feedback);
      assert.ok(pending()?.turnRequest);
    } else {
      assert.equal(pending(), undefined);
    }
    f.task.status = "review";
    f.completion.resolve(undefined);
    await waitFor(() => f.runtime.projectOperations.size === 0, "the deferred executor released its slot");
    await tick();
    assert.equal(f.launched.length, 1);
    assert.equal(pending(), undefined);
    assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot"));
  };
  for (const kind of ["restart", "review-return"]) {
    for (const autoMode of [false, true]) {
      for (const restriction of ["pause", "hold"]) {
        await t.test(`${kind}, autoMode=${autoMode}, ${restriction}`, () => verify(kind, autoMode, restriction));
      }
    }
  }
  await t.test("review-return with both controls", () => verify("review-return", true, "both"));
});

test("a desktop restart resumes the active executor before an older urgent request with one slot", async t => {
  for (const outcome of ["closing", "started"] as const) {
    await t.test(outcome === "closing" ? "during startup" : "during a running turn", async t => {
      const project = "project";
      const taskLimits = { executor: 1, reviewer: 1 };
      const settings = { autoMode: true, taskLimits };
      const first = fixture(outcome, undefined, true);
      const task = first.task;
      task.status = "in_progress";
      const urgentWorktree = "urgent-worktree";
      const urgent: Task = {
        ...createTask("T-0002", { actor: "user", title: "Older urgent task", priority: "urgent" }),
        status: "in_progress",
        createdAt: new Date(0).toISOString(),
        codexThreadId: nextThread,
        git: { ...task.git!, branch: "refs/heads/ai-taskboard/T-0002", worktree: urgentWorktree },
      };
      const open = (board: typeof first) => {
        board.openBoard(settings);
        board.subscriptions.get(project).board.tasks.push(urgent);
      };
      open(first);
      first.setSlotLimits(taskLimits);
      first.slots.defer(project, urgent.id, {
        revision: urgent.revision,
        restart: { threadId: nextThread, cwd: urgentWorktree },
      });
      const launch = first.runtime.launchTask(project, task.id);
      if (outcome === "started") {
        assert.equal((await launch).ok, true);
      } else {
        await waitFor(() => first.launched.length === 1, "the executor entered provider startup");
      }
      assert.equal(first.slots.available(project, "executor", taskLimits), 0);

      const reason = new DesktopRestartInterruption();
      first.runtime.beginRestart();
      const stopping = first.runtime.stopProjectOperations([...first.runtime.projectOperations.get(project)], reason);
      if (outcome === "started") {
        first.completion.resolve({ interrupted: true, reason: reason.message });
      } else {
        assert.equal((await launch).ok, false);
      }
      await stopping;
      assert.deepEqual(reason.failures, []);
      assert.equal(first.runtime.activeAgents.size, 0);
      assert.equal(first.slots.entries(project).find(entry => matchesQueuedExecutor(entry, task))?.resumeOnReopen, true);

      const opening = performance.now();
      const reopened = fixture("started", undefined, true, first);
      open(reopened);
      reopened.runtime.scheduleAgentWork();
      await waitFor(() => reopened.runtime.activeAgents.size === 1, "the first executor started");
      t.diagnostic(`Reopen to first executor (fixture provider): ${(reopened.launched[0].startedAt - opening).toFixed(1)} ms`);
      reopened.runtime.scheduleAgentWork();
      assert.deepEqual(reopened.launched.map(run => run.id), [task.id]);
      assert.equal(reopened.launched[0].codexThreadId, previousThread);
      assert.equal(reopened.launched[0].cwd, task.git!.worktree);
      assert.equal(reopened.slots.available(project, "executor", taskLimits), 0);
      assert.ok(reopened.slots.entries(project).some(entry => matchesQueuedExecutor(entry, urgent)));

      task.status = "review";
      reopened.completion.resolve(undefined);
      await waitFor(() => reopened.runtime.activeAgents.has(project + "\0" + urgent.id) || reopened.automationErrors.length > 0,
        "the urgent executor started after release");
      assert.deepEqual(reopened.automationErrors, []);
      assert.deepEqual(reopened.launched.map(run => run.id), [task.id, urgent.id]);
      urgent.status = "review";
      reopened.retryCompletion.resolve(undefined);
      await waitFor(() => reopened.runtime.projectOperations.size === 0, "both operations released their slots");
      assert.ok(reopened.slots.entries(project).every(entry => entry.kind !== "queue" && entry.kind !== "slot"));
    });
  }
});

test("cold start reserves both executor slots until the previous turn is confirmed", async () => {
  const project = "project";
  const taskLimits = { executor: 2, reviewer: 1 };
  const first = fixture("started", undefined, true);
  first.setSlotLimits(taskLimits);
  first.task.status = "in_progress";
  first.task.revision = 33;
  const other: Task = {
    ...createTask("T-0002", { actor: "user", title: "Second interrupted task" }),
    status: "in_progress",
    codexThreadId: nextThread,
    git: { ...first.task.git!, branch: "refs/heads/ai-taskboard/T-0002", worktree: "other-worktree" },
  };
  const returned: Task = {
    ...createTask("T-0003", { actor: "user", title: "Review return" }),
    status: "in_progress",
    revision: 1, reviewReturn: 1,
  };
  const ready = {
    ...createTask("T-0004", { actor: "user", title: "New work", priority: "urgent" }),
    expertWorkPlanned: true, expertReviewPlanned: true,
    status: "ready",
  };
  runtimeTransaction(first.location(project), entries => {
    entries.push(
      { id: "review", owner: 0, kind: "queue", task: returned.id, revision: 1, reviewReturn: true },
      { id: "one", owner: 0, kind: "queue", task: first.task.id, revision: 32, resumeOnReopen: true,
        restart: { threadId: previousThread, cwd: "worktree" }, confirmPreviousTurn: true,
        turnRequest: { threadId: previousThread, clientId: "client", turnId: "previous" } },
      { id: "two", owner: 0, kind: "queue", task: other.id, revision: other.revision, resumeOnReopen: true,
        restart: { threadId: nextThread, cwd: "other-worktree" } },
    );
  });
  const f = fixture("started", undefined, true, first);
  f.openBoard({ autoMode: true, taskLimits });
  f.subscriptions.get(project).board.tasks.push(other, returned, ready);
  f.recovery.reason = "History unavailable";
  f.runtime.scheduleAgentWork();
  await waitFor(() => f.runtime.activeAgents.size === 1 && f.recovery.reads === 1, "one executor and one retry");
  const slots = () => f.slots.entries(project).filter(entry => entry.kind === "slot" && entry.role === "executor");
  assert.deepEqual(slots().map(entry => entry.task), [other.id]);
  assert.deepEqual(f.sentTurns, [nextThread]);
  runtimeTransaction(f.location(project), entries => {
    const retry = entries.find(entry => entry.task === first.task.id && entry.kind === "queue")!;
    assert.equal(retry.turnRecovery?.reason, f.recovery.reason);
    retry.turnRecovery!.notBefore = 0;
  });
  f.recovery.reason = "";
  f.recovery.verdict = "crashed";
  f.runtime.scheduleAgentWork();
  await waitFor(() => f.runtime.activeAgents.size === 2, "both interrupted executors resumed");
  f.runtime.scheduleAgentWork();
  assert.deepEqual(slots().map(entry => entry.task).sort(), [first.task.id, other.id]);
  assert.deepEqual(f.sentTurns, [nextThread, previousThread]);
  assert.equal(f.recovery.reads, 2);
  assert.equal(ready.status, "ready");
  assert.deepEqual(f.calls.filter(call => call.args[0] === "start").map(call => call.args[1]), [other.id, first.task.id]);
  assert.ok(f.slots.entries(project).some(entry => matchesQueuedExecutor(entry, returned)));
  f.runtime.beginRestart();
  other.status = "review";
  first.task.status = "review";
  f.completion.resolve(undefined);
  f.retryCompletion.resolve(undefined);
  await waitFor(() => f.runtime.projectOperations.size === 0, "both slots released");
  assert.equal(slots().length, 0);
});

test("a saved restart observes a late pause and can then launch from a second process", async () => {
  const project = "project";
  const secondProcess = process.env.TASK_LAUNCH_DEFERRED_HANDOFF;
  const f = fixture("started", undefined, true, secondProcess ? JSON.parse(secondProcess) : undefined);
  f.faults.useDiskSettings = true;
  const root = f.location(project);
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const controls = () => readBoardSettings(location);
  const cli = (input: object) => {
    const output = execFileSync(process.execPath, [
      "--disable-warning=ExperimentalWarning",
      fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
      "--project", root, "--json", "auto-queue", "--stdin",
    ], { input: JSON.stringify(input), encoding: "utf8", windowsHide: true,
      env: { ...process.env, GIT_CEILING_DIRECTORIES: f.registry } });
    const result = JSON.parse(output);
    assert.equal(result.ok, true, result.error?.message);
  };
  const pick = () => f.runtime.nextDeferredExecutor(f.subscriptions.get(project).board, {}, { executor: 1, reviewer: 1 }, new Map()).candidate;
  const pending = () => f.slots.entries(project).find(entry => matchesQueuedExecutor(entry, f.task));
  if (secondProcess) {
    f.openBoard(controls());
    assert.equal(pick(), undefined);
    assert.equal(pending()?.restart?.cwd, "worktree");
    cli({ revision: 1, paused: false });
    f.openBoard(controls());
    const selected = pick();
    assert.ok(selected);
    await f.runtime.launchDeferredExecutor(project, selected);
    assert.equal(f.launched.length, 1);
    assert.equal(f.launched[0].codexThreadId, previousThread);
    assert.equal(pending(), undefined);
    assert.equal(pick(), undefined);
    f.task.status = "review";
    f.completion.resolve(undefined);
    await waitFor(() => f.runtime.projectOperations.size === 0, "the other process released its slot");
    return;
  }
  f.task.status = "in_progress";
  f.openBoard(controls());
  f.slots.defer(project, f.task.id, {
    revision: f.task.revision,
    restart: { threadId: previousThread, cwd: "worktree" },
    continuation: { afterDisconnect: true },
  });
  const original = pending();
  const selected = pick();
  assert.ok(selected);
  f.faults.beforeRemember = () => {
    f.faults.beforeRemember = undefined;
    cli({ revision: 0, paused: true });
  };
  await f.runtime.launchDeferredExecutor(project, selected);
  assert.deepEqual(f.automationErrors, []);
  assert.equal(f.launched.length, 0);
  assert.deepEqual(pending(), original);
  assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot" && entry.kind !== "executor-release"));
  f.subscriptions.delete(project);
  execFileSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", "--test",
    "--test-name-pattern=^a saved restart observes a late pause",
    fileURLToPath(import.meta.url),
  ], {
    env: { ...process.env, NODE_TEST_CONTEXT: undefined,
      TASK_LAUNCH_DEFERRED_HANDOFF: JSON.stringify({ task: f.task, registry: f.registry }) },
    windowsHide: true, timeout: 30_000,
  });
  assert.equal(pending(), undefined);
  assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot"));
});

test("an explicit manual retry can use a free slot despite queue controls", async () => {
  const f = fixture("started", undefined, true);
  const project = "project";
  f.task.status = "blocked";
  f.task.blocked = { reason: "Executor failed to start.", condition: "Retry the executor.", retryExecutor: true };
  f.openBoard({ autoMode: true, autoQueue: { revision: 1, paused: true, order: [], held: [f.task.id] } });
  const queued = await f.runtime.launchTask(project, f.task.id, undefined, false, undefined, {},
    false, false, false, false, true);
  assert.equal(queued.ok, true);
  await waitFor(() => f.launched.length === 1, "the dispatcher launched the explicit retry");
  assert.equal(f.launched.length, 1);
  assert.equal(f.launched[0].codexThreadId, previousThread);
  f.task.status = "review";
  f.completion.resolve(undefined);
  await waitFor(() => f.runtime.projectOperations.size === 0, "the manual retry released its slot");
});

test("queued user starts and resumes run despite pause and hold", async t => {
  for (const { action, waitForSlot } of [
    { action: "start", waitForSlot: true },
    { action: "resume", waitForSlot: true },
    { action: "resume", waitForSlot: false },
  ]) {
    await t.test(`${action}, ${waitForSlot ? "occupied" : "free"} slot`, async () => {
      const project = "project";
      const f = fixture("started", undefined, true);
      if (action === "resume") {
        f.task.status = "blocked";
        f.task.blocked = { reason: "Stopped", condition: "Resume explicitly", executorStopped: true };
      } else {
        f.task.status = "ready";
        delete f.task.codexThreadId;
      }
      f.openBoard({ autoMode: true, autoQueue: { revision: 1, paused: true, order: [], held: [f.task.id] } });
      f.setSlotLimits({ executor: 1, reviewer: 1 });
      const occupied = waitForSlot ? f.slots.acquire(project, "executor") : undefined;
      if (waitForSlot) assert.ok(occupied);
      const queued = await f.runtime.launchTask(project, f.task.id, undefined, false, undefined, {},
        false, false, false, false, true);
      assert.equal(queued.ok, true);
      assert.equal(f.calls.find(({ args }) => args[0] === action)?.input.queueExecutor, true);
      assert.equal(f.task.status, "in_progress");
      const pending = () => f.slots.entries(project).find(entry => matchesQueuedExecutor(entry, f.task));
      assert.equal(pending()?.manualStart, true);
      assert.equal(f.launched.length, 0);
      occupied?.();
      f.runtime.scheduleAgentWork();
      await waitFor(() => f.launched.length === 1, "the explicit request launched under pause and hold");
      assert.equal(f.launched[0].codexThreadId, action === "resume" ? previousThread : undefined);
      assert.equal(f.launched[0].git.worktree, "worktree");
      f.task.status = "review";
      f.completion.resolve(undefined);
      await waitFor(() => f.runtime.projectOperations.size === 0, "the explicit request released the slot");
      f.runtime.scheduleAgentWork();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.launched.length, 1);
      assert.ok(f.slots.entries(project).every(entry => entry.kind !== "queue" && entry.kind !== "slot"));
    });
  }
});

test("manager task_start waits for the first subscription reading and requeues a launch that expires during preparation", async () => {
  const f = fixture("started", undefined, true);
  const project = "project";
  const { task, quota } = f;
  task.status = "in_progress";
  f.openBoard({ autoMode: true });
  quota.now = Date.now();
  const signal = new AbortController().signal;
  const directory = f.location(project);
  execFileSync("git", ["init", "-q", directory], { windowsHide: true });
  const act = boardActions(directory, [], [], signal,
    (id, revision) => f.runtime.launchManagerTask(project, id, revision),
    () => undefined, () => false, () => () => {}, async () => false, undefined, () => signal);
  const start = () => act("task_start", { id: task.id, revision: task.revision });
  const reading = Promise.withResolvers<void>();
  quota.firstRead = reading.promise;
  const waiting = start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 0);
  reading.resolve();
  const first = await waiting;
  assert.ok(!first.ok);
  assert.equal(first.error.code, "PROVIDER_QUOTA");
  assert.equal(f.launched.length, 0);
  const snapshot: ProviderLimits = {
    provider: "Codex",
    state: "ready",
    windows: [{ name: "weekly", remaining: 40 }],
    observedAt: quota.now - 59_000,
  };
  quota.snapshots.push(snapshot);
  quota.afterLink = async () => {
    await new Promise(resolve => setImmediate(resolve));
    quota.now = snapshot.observedAt! + 60_000;
  };
  const delayed = await start();
  assert.ok(!delayed.ok);
  assert.equal(delayed.error.code, "PROVIDER_QUOTA");
  assert.equal(f.launched.length, 1);
  assert.deepEqual(f.sentTurns, []);
  const pending = f.slots.entries(project).filter(entry => matchesQueuedExecutor(entry, task));
  assert.equal(pending.length, 1);
  assert.equal(pending[0].quotaPaused, true);
  assert.equal(pending[0].turnRequest, undefined);
  quota.afterLink = undefined;
  snapshot.observedAt = quota.now;
  f.runtime.scheduleAgentWork();
  await waitFor(() => f.sentTurns.length === 1, "fresh quota resumes the queued launch");
  assert.deepEqual(f.sentTurns, [previousThread]);
  task.status = "review";
  f.retryCompletion.resolve(undefined);
  await waitFor(() => f.runtime.projectOperations.size === 0, "resumed operation released");
});

test("manager task_start saves and dispatches one request through an occupied executor slot", async t => {
  for (const scenario of ["ready", "in_progress", "late overlap", "retry", "blocked", "cancel"] as const) {
    await t.test(scenario, async () => {
      const project = "project";
      const first = fixture("started", undefined, true);
      const { task } = first;
      const initialStatus = {
        ready: "ready", in_progress: "in_progress", "late overlap": "in_progress",
        retry: "blocked", blocked: "blocked", cancel: "ready",
      } as const;
      task.status = initialStatus[scenario];
      if (task.status === "ready") delete task.codexThreadId;
      if (task.status === "blocked") {
        task.blocked = {
          reason: "The earlier launch failed.", condition: "Check the earlier launch.",
          ...(scenario === "retry" ? { retryExecutor: true } : {}),
        };
      }
      const oldThread = task.codexThreadId;
      const worktree = task.git?.worktree;
      task.criteria = ["Preserve the original criteria."];
      task.execution = { model: "saved-model", effort: "high" };
      const settings = { autoMode: false, autoQueue: { revision: 1, paused: true, order: [], held: [task.id] } };
      first.openBoard(settings);
      first.setSlotLimits({ executor: 1, reviewer: 1 });
      const occupied = first.slots.acquire(project, "executor");
      assert.ok(occupied);
      const signal = new AbortController().signal;
      const boardDirectory = first.location(project);
      execFileSync("git", ["init", "-q", boardDirectory], { windowsHide: true });
      const act = boardActions(boardDirectory, [], [], signal,
        (id, revision, options) => first.runtime.launchManagerTask(project, id, revision, options?.newThread, options?.resolveConflicts),
        () => undefined, () => false, () => () => {}, async () => false, undefined, () => signal);
      const start = (revision = task.revision) => act("task_start", { id: task.id, revision });
      const pending = (f: typeof first) => f.slots.entries(project).filter(entry => matchesQueuedExecutor(entry, task));

      try {
        const stale = await start(task.revision + 1);
        assert.ok(!stale.ok);
        assert.equal(stale.error.code, "REVISION_CONFLICT");
        const result = await start();
        if (scenario === "blocked") {
          assert.ok(!result.ok);
          assert.equal(result.error.code, "INVALID_TRANSITION");
          assert.equal(task.status, "blocked");
          assert.equal(first.slots.entries(project).filter(entry => entry.kind === "queue").length, 0);
          return;
        }
        assert.ok(result.ok, JSON.stringify(result));
        assert.deepEqual(result.data, { id: task.id, title: task.title, status: "in_progress", revision: task.revision, queued: true });
        const requested = pending(first);
        assert.equal(requested.length, 1);
        assert.equal(requested[0].manualStart, true);
        if (scenario === "retry") {
          assert.deepEqual(requested[0].manualRetry, { cwd: worktree, threadId: oldThread });
        }
        assert.equal(first.calls.find(({ input }) => input?.queueExecutor)?.input.actor, "manager");
        const repeated = await start();
        assert.ok(repeated.ok);
        assert.deepEqual(repeated.data, result.data);
        assert.deepEqual(pending(first), requested);
        assert.equal(first.launched.length, 0);

        first.subscriptions.clear();
        const reopened = fixture("started", undefined, true, first);
        reopened.openBoard(settings);
        reopened.access.full = scenario === "retry";
        assert.deepEqual(pending(reopened), requested);
        if (scenario === "late overlap") {
          const writePlan = { target: task.git!.target, files: [{ path: "visual/mod.rs", area: "commands" }] };
          reopened.subscriptions.get(project).board.tasks.push({ id: "T-0428", status: "review", writePlan });
          task.writePlan = writePlan;
          task.revision++;
        }
        if (scenario === "cancel") {
          assert.equal((await reopened.runtime.stopChat(project, task.id)).ok, true);
          assert.equal(pending(reopened).length, 0);
        }
        occupied();
        assert.equal(reopened.slots.available(project, "executor", { executor: 1 }), 1);
        if (scenario === "late overlap") {
          const board = reopened.subscriptions.get(project).board;
          const next = reopened.runtime.nextDeferredExecutor(board, {}, { executor: 1, reviewer: 1 }, new Map());
          assert.equal(next.candidate, undefined);
          assert.equal(next.reserved, 0);
          assert.deepEqual(pending(reopened), requested);
          task.writePlan = { files: [{ path: "visual/mod.rs", area: "help" }] };
          task.revision++;
        }
        reopened.runtime.scheduleAgentWork();
        if (scenario !== "cancel") {
          await waitFor(() => reopened.launched.length === 1 || reopened.automationErrors.length > 0,
            "the queue dispatched exactly one saved request");
          assert.deepEqual(reopened.automationErrors, []);
          const [launch] = reopened.launched;
          assert.equal(launch.git.worktree, worktree);
          assert.equal(launch.codexThreadId, oldThread);
          assert.deepEqual(launch.execution, { ...task.execution, provider: "codex" });
          assert.deepEqual(launch.criteria, task.criteria);
          assert.equal(launch.fullAccess, scenario === "retry");
          task.status = "review";
          reopened.completion.resolve(undefined);
          await waitFor(() => reopened.runtime.projectOperations.size === 0, "the executor released its operation");
        }
        reopened.runtime.scheduleAgentWork();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(first.launched.length, 0);
        assert.equal(reopened.launched.length, scenario === "cancel" ? 0 : 1);
        assert.ok(reopened.slots.entries(project).every(entry => entry.kind !== "queue" && entry.kind !== "slot"));
      } finally {
        occupied();
      }
    });
  }
});

test("manager task_start makes an existing automatic request explicit without replacing its checkpoint", async t => {
  for (const restriction of ["disabled", "paused", "held", "legacy checkpoint"] as const) {
    await t.test(restriction, async () => {
      const project = "project";
      const first = fixture("started", undefined, true);
      const { task } = first;
      task.status = "in_progress";
      const settings = {
        autoMode: restriction === "paused" || restriction === "held",
        autoQueue: { revision: 1, paused: restriction === "paused", order: [], held: restriction === "held" ? [task.id] : [] },
      };
      first.openBoard(settings);
      first.setSlotLimits({ executor: 1, reviewer: 1 });
      const occupied = first.slots.acquire(project, "executor");
      assert.ok(occupied);
      const pending = () => first.slots.entries(project).filter(entry => matchesQueuedExecutor(entry, task));
      const boardDirectory = first.location(project);
      execFileSync("git", ["init", "-q", boardDirectory], { windowsHide: true });
      const reference = restriction === "legacy checkpoint" ? undefined :
        { threadId: previousThread, clientId: "saved-client", turnId: "saved-turn" };
      runtimeTransaction(boardDirectory, entries => {
        entries.push({
          id: "saved-automatic-request", owner: 0, kind: "queue", task: task.id, revision: task.revision,
          automaticContinuation: true, continuation: { afterDisconnect: true },
          restart: { cwd: "worktree", threadId: previousThread }, turnRequest: reference,
          turnDispatched: reference ? true : undefined, confirmPreviousTurn: true,
          turnRecovery: { attempts: 0, notBefore: 0 },
        });
      });
      const signal = new AbortController().signal;
      const act = boardActions(boardDirectory, [], [], signal,
        (id, revision, options) => first.runtime.launchManagerTask(project, id, revision, options?.newThread, options?.resolveConflicts),
        () => undefined, () => false, () => () => {}, async () => false, undefined, () => signal);
      const start = () => act("task_start", { id: task.id, revision: task.revision });
      try {
        const before = pending();
        assert.equal(before.length, 1);
        const result = await start();
        assert.deepEqual(result, { ok: true, data: {
          id: task.id, title: task.title, status: "in_progress", revision: task.revision, queued: true,
        } });
        const explicit = [{ ...before[0], manualStart: true }];
        assert.deepEqual(pending(), explicit);
        assert.deepEqual(await start(), result);
        assert.deepEqual(pending(), explicit);
        assert.equal(first.recovery.reads, 0);
        first.subscriptions.clear();

        const reopened = fixture("started", undefined, true, first);
        reopened.openBoard(settings);
        assert.deepEqual(reopened.slots.entries(project).filter(entry => matchesQueuedExecutor(entry, task)), explicit);
        reopened.recovery.reason = "The previous turn has no confirmed outcome.";
        occupied();
        reopened.runtime.scheduleAgentWork();
        await waitFor(() => pending()[0]?.turnRecovery?.reason === reopened.recovery.reason &&
          reopened.runtime.projectOperations.size === 0, "the unconfirmed turn is still pending");
        assert.equal(reopened.launched.length, 0);
        assert.deepEqual(pending()[0].turnRequest, reference);
        assert.equal(pending()[0].manualStart, true);
        assert.equal(reopened.recovery.reads, 1);

        reopened.recovery.reason = "";
        reopened.recovery.verdict = "crashed";
        runtimeTransaction(boardDirectory, entries => {
          const queued = entries.find(entry => matchesQueuedExecutor(entry, task));
          assert.ok(queued?.turnRecovery);
          queued.turnRecovery.notBefore = 0;
        });
        reopened.runtime.scheduleAgentWork();
        await waitFor(() => reopened.launched.length === 1, "one delivery after confirmation");
        assert.equal(reopened.recovery.reads, 2);
        assert.equal(reopened.launched[0].git.worktree, "worktree");
        assert.equal(reopened.launched[0].codexThreadId, previousThread);
        task.status = "review";
        reopened.completion.resolve(undefined);
        await waitFor(() => reopened.runtime.projectOperations.size === 0, "the executor released its operation");
        assert.equal(first.launched.length, 0);
        assert.equal(reopened.launched.length, 1);
        assert.ok(reopened.slots.entries(project).every(entry => entry.kind !== "queue" && entry.kind !== "slot"));
      } finally {
        occupied();
      }
    });
  }
});

test("manager task_start preserves review feedback and explicitly resumes a queued review return", async t => {
  for (const restriction of ["pause", "hold"] as const) {
    await t.test(restriction, async () => {
      const project = "project";
      const first = fixture("started", undefined, true);
      const { task } = first;
      const boardDirectory = first.location(project);
      execFileSync("git", ["init", "-q", boardDirectory], { windowsHide: true });
      const settings = { autoMode: true, autoQueue: {
        revision: 1, paused: restriction === "pause", order: [], held: restriction === "hold" ? [task.id] : [],
      } };
      first.openBoard(settings);
      first.setSlotLimits({ executor: 1, reviewer: 1 });
      const occupied = first.slots.acquire(project, "executor");
      assert.ok(occupied);
      const feedback = "Carry the saved review feedback into the next turn.";
      const pending = () => first.slots.entries(project).filter(entry => matchesQueuedExecutor(entry, task));
      try {
        const returned = await first.runtime.launchTask(project, task.id, {
          input: { revision: task.revision, reason: feedback, actor: "manager" },
        });
        assert.equal(returned.ok, true);
        const reference = { threadId: previousThread, clientId: "saved-return" };
        if (restriction === "hold") {
          runtimeTransaction(boardDirectory, entries => {
            const saved = entries.find(entry => matchesQueuedExecutor(entry, task));
            assert.ok(saved);
            saved.turnRequest = reference;
            saved.turnDispatched = true;
            saved.confirmPreviousTurn = true;
            saved.turnRecovery = { attempts: 0, notBefore: 0 };
          });
        }
        const before = pending();
        assert.equal(before.length, 1);
        assert.equal(before[0].reviewReturn, true);
        const signal = new AbortController().signal;
        const act = boardActions(boardDirectory, [], [], signal,
          (id, revision, options) => first.runtime.launchManagerTask(project, id, revision, options?.newThread, options?.resolveConflicts),
          () => undefined, () => false, () => () => {}, async () => false, undefined, () => signal);
        const start = () => act("task_start", { id: task.id, revision: task.revision });
        const receipt = await start();
        assert.deepEqual(receipt, { ok: true, data: {
          id: task.id, title: task.title, status: "in_progress", revision: task.revision, queued: true,
        } });
        const explicit = [{ ...before[0], manualStart: true }];
        assert.deepEqual(await start(), receipt);
        assert.deepEqual(pending(), explicit);
        assert.equal(first.launched.length, 0);
        first.subscriptions.clear();

        const reopened = fixture("started", undefined, true, first);
        reopened.openBoard(settings);
        assert.deepEqual(reopened.slots.entries(project).filter(entry => matchesQueuedExecutor(entry, task)), explicit);
        if (restriction === "hold") {
          reopened.recovery.reason = "The previous return has no confirmed outcome.";
        }
        occupied();
        reopened.runtime.scheduleAgentWork();
        if (restriction === "hold") {
          await waitFor(() => pending()[0]?.turnRecovery?.reason === reopened.recovery.reason &&
            reopened.runtime.projectOperations.size === 0, "the return still waits for history");
          assert.equal(reopened.launched.length, 0);
          assert.deepEqual(pending()[0].turnRequest, reference);
          reopened.recovery.reason = "";
          reopened.recovery.verdict = "without-execution";
          runtimeTransaction(boardDirectory, entries => {
            const saved = entries.find(entry => matchesQueuedExecutor(entry, task));
            assert.ok(saved?.turnRecovery);
            saved.turnRecovery.notBefore = 0;
          });
          reopened.runtime.scheduleAgentWork();
        }
        await waitFor(() => reopened.launched.length === 1, "one delivery of the saved review return");
        const [launch] = reopened.launched;
        assert.equal(launch.feedback, feedback);
        assert.equal(launch.codexThreadId, previousThread);
        assert.equal(launch.git.worktree, "worktree");
        task.status = "review";
        reopened.completion.resolve(undefined);
        await waitFor(() => reopened.runtime.projectOperations.size === 0, "the return released its slot");
        assert.equal(first.launched.length, 0);
        assert.equal(reopened.launched.length, 1);
        assert.equal(pending().length, 0);
        assert.ok(reopened.slots.entries(project).every(entry => entry.kind !== "slot"));
      } finally {
        occupied();
      }
    });
  }
});

test("owner reply starts one executor despite an older subscription at the same revision", async () => {
  const f = fixture("started", undefined, true);
  const root = f.location("project");
  const id = f.task.id;
  const cli = (args: string[], input?: object) => {
    const output = execFileSync(process.execPath, [
      "--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
      "--project", root, "--json", ...args, ...(input ? ["--stdin"] : []),
    ], { input: JSON.stringify(input), encoding: "utf8", windowsHide: true });
    return JSON.parse(output).data;
  };
  cli(["create"], plannedDraft({ title: "Report format" }));
  onBoard({ root, directory: join(root, ".tasks"), repository: null }, store => {
    store.index.settings.autoMode = true;
    store.saveIndex();
    const task = store.card(id);
    store.save({ ...task, status: "in_progress", codexThreadId: previousThread, awaitingAnswer: false, awaitingOwnerAnswer: false });
  });
  const ask = () => cli(["expert-message", id], {
    actor: "agent", to: "owner", kind: "question", text: "Use CSV?",
  }).sequence;
  const question = ask();
  const blocked = cli(["block", id], { reason: "Format", condition: "Confirm format" });
  const chat = (text: string) => cli(["chat", id], { text, model: "fixture", effort: "low" }).history.length;
  const answer = chat("CSV");
  const show = () => cli(["show", id, "--compact"]);
  cli(["unblock", id], { revision: show().revision, reason: blocked.blocked.reason });
  const list = () => cli(["list", "--compact"]);
  const confirmation = chat(`Ответ #${answer} на вопрос #${question}`);
  const stale = list();
  assert.equal(stale.tasks[0].questionAudience, "owner");
  assert.deepEqual(cli(["auto-queue"]).plan.waiting, [
    { id, reason: "answer-required", openOwnerQuestionSequences: [question] },
  ]);
  const reply = {
    actor: "manager", to: id, kind: "decision", replyTo: question, text: "See saved answer",
    ownerAnswerSequence: answer, ownerConfirmationSequence: confirmation,
  };
  const sent = cli(["expert-message", id], reply);
  assert.deepEqual(cli(["expert-message", id], reply), sent);
  assert.deepEqual(show().openOwnerQuestionSequences, []);
  assert.equal(show().revision, stale.tasks[0].revision);
  f.openBoard(stale.settings);
  f.subscriptions.get("project").board.tasks = stale.tasks;
  let lateQuestion: number | undefined;
  f.faults.boardCli = (args, input) => {
    const data = cli(args, input);
    if (args[0] === "list") {
      data.project = "project";
      if (!lateQuestion) {
        lateQuestion = ask();
      }
    }
    if (args[0] === "start") {
      Object.assign(f.task, data.task);
    }
    return { ok: true, data };
  };
  const watch = f.subscriptions.get("project");
  watch.reviewerRuns = new Map();
  f.runtime.scheduleAutoBoard(watch);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.automationErrors, []);
  assert.equal(f.launched.length, 0);
  assert.equal(show().status, "ready");
  assert.deepEqual(show().openOwnerQuestionSequences, [lateQuestion]);
  cli(["expert-message", id], {
    actor: "user", to: id, kind: "decision", replyTo: lateQuestion, text: "Confirmed",
  });
  assert.equal(show().revision, stale.tasks[0].revision);
  f.runtime.scheduleAutoBoard(watch);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.automationErrors, []);
  assert.equal(f.launched.length, 1);
  assert.equal(show().status, "in_progress");
  f.runtime.scheduleAutoBoard(watch);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sentTurns.length, 1);
  assert.equal(f.calls.filter(call => call.args[0] === "start").length, 1);
  assert.equal(f.calls.some(call => call.args[0] === "block"), false);
  f.task.status = "review";
  f.completion.resolve(undefined);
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

for (const provider of ["kimi", "codex"] as const) {
  test("Kimi five-hour executor wait resumes once after restart with " + provider, async () => {
    const first = fixture("started", undefined, true);
    const { task, quota } = first;
    task.status = "in_progress";
    task.execution = { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" };
    quota.kimi = true;
    quota.snapshots.push({ provider: "Kimi", state: "ready", observedAt: Date.now(),
      windows: [{ name: "limit5h", remaining: 1 }] });
    first.openBoard({ autoMode: true });
    const result = await first.runtime.launchTask("project", task.id);
    assert.ok(result.ok, JSON.stringify(result.error));
    first.completion.resolve({ reason: "Kimi", kimiQuota: true });
    await waitFor(() => first.runtime.projectOperations.size === 0, "Kimi slot released");
    const entries = first.slots.entries("project");
    assert.ok(!entries.some(entry => entry.kind === "slot"));
    const pending = entries.find(entry => matchesQueuedExecutor(entry, task));
    assert.ok(pending?.kimiRejectedAt);
    assert.equal(pending.restart?.threadId, first.launched[0].threadId);
    assert.equal(first.launched.length, 1);
    const reopened = fixture("started", undefined, true, first);
    reopened.openBoard({ autoMode: true });
    reopened.quota.kimi = true;
    reopened.quota.snapshots.push({ provider: "Kimi", state: "ready", observedAt: Date.now(),
      windows: [{ name: "limit5h", remaining: 0 }] });
    reopened.runtime.scheduleAgentWork();
    assert.equal(reopened.launched.length, 0);
    if (provider === "kimi") {
      reopened.quota.snapshots[0].windows[0].remaining = 90;
      reopened.quota.snapshots[0].observedAt = Date.now();
    } else {
      task.execution = { provider, model: "executor-model", effort: "low" };
    }
    reopened.runtime.scheduleAgentWork();
    reopened.runtime.scheduleAgentWork();
    await waitFor(() => reopened.launched.length === 1, "resumed after Kimi quota");
    assert.equal(reopened.launched[0].execution.provider, provider);
    const link = reopened.calls.find(call => call.args[0] === "update");
    assert.ok(link);
    assert.ok(link.input.note.includes(first.launched[0].threadId));
    assert.doesNotMatch(link.input.note, /Codex/);
    if (provider === "codex") {
      assert.equal(reopened.sentTurns.length, 1);
    }
    task.status = "review";
    reopened.completion.resolve(undefined);
    await waitFor(() => reopened.runtime.projectOperations.size === 0, "resumed executor released");
    assert.equal(reopened.launched.length, 1);
    assert.ok(!reopened.slots.entries("project").some(entry => entry.kind === "queue" || entry.kind === "slot"));
  });
}

test("ordinary executor checkpoints keep the task running in the same chat until submission", async () => {
  const f = fixture("started", undefined, true);
  f.task.status = "in_progress";
  f.openBoard();
  const launched = await f.runtime.launchTask("project", f.task.id);
  assert.equal(launched.ok, true, JSON.stringify(launched.error));
  Object.assign(f.task, changeTask(f.task, "progress", { summary: "Implemented the queue.", nextStep: "Add review." }));
  assert.equal(f.task.status, "in_progress");
  f.completion.resolve(undefined);
  await waitFor(() => f.launched.length === 2, "second turn started");
  assert.equal(f.launched[1].nextStep, "Add review.");
  Object.assign(f.task, changeTask(f.task, "progress", { summary: "Added review.", nextStep: "Verify and submit." }));
  f.retryCompletion.resolve(undefined);
  await waitFor(() => f.launched.length === 3, "third turn started");
  assert.ok(f.launched.every(task => task.codexThreadId === previousThread && task.git.worktree === "worktree"));
  f.task.status = "review";
  f.finalCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 3);
  assert.equal(f.task.status, "review");
  assert.equal(f.runtime.projectOperations.size, 0);
});

test("the board follows up once when the executor exits without a changed checkpoint", async () => {
  const f = fixture("started", undefined, true);
  f.task.status = "in_progress";
  f.openBoard();
  const launched = await f.runtime.launchTask("project", f.task.id);
  assert.equal(launched.ok, true, JSON.stringify(launched.error));
  f.completion.resolve(undefined);
  await waitFor(() => f.launched.length === 2, "follow-up turn started");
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

test("executor access requeue switches from the sandbox to the same chat after a slot opens", async () => {
  const f = fixture("started", { id: "approval", type: "autoApprovalReview", status: "denied", title: "Sandbox access", text: "Denied" }, true);
  f.task.status = "in_progress";
  const settings = { taskLimits: { executor: 2, reviewer: 1 } };
  f.openBoard(settings);
  f.setSlotLimits(settings.taskLimits);
  const release = f.slots.acquire("project", "executor", settings.taskLimits)!;
  assert.equal((await f.runtime.launchTask("project", f.task.id)).ok, true);
  assert.equal(f.launched[0].fullAccess, false);
  const watch = f.subscriptions.get("project");
  watch.runtime = f.slots.entries("project");
  settings.taskLimits.executor = 1;
  f.setSlotLimits(settings.taskLimits);
  f.access.full = true;
  f.completion.resolve({ interrupted: true, reason: "The board interrupted the old turn." });
  await waitFor(() => !f.runtime.runningTasks.size, "old turn released");
  assert.equal(f.launched.length, 1);
  const frame = { project: "project", board: watch.board };
  const waitingTasks = f.runtime.waitingTasks(frame, watch.runtime, russian);
  assert.deepEqual(Array.from(waitingTasks), [f.task.id]);
  f.quota.now = Date.now();
  const queuePauses = {};
  f.runtime.waitingTasks(frame, watch.runtime, russian, queuePauses);
  for (const compact of [true, false]) {
    assert.equal(visibleRunStatus({ ...frame, waitingTasks }, f.task, compact), "Ожидает свободного исполнителя");
    assert.equal(visibleRunStatus({ ...frame, waitingTasks, queuePauses }, f.task, compact), "Ожидание квоты провайдера");
  }
  release();
  f.runtime.scheduleAgentWork();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 1);
  f.quota.snapshots.push({
    provider: "Codex", state: "ready", windows: [{ name: "weekly", remaining: 40 }], observedAt: f.quota.now,
  });
  f.runtime.scheduleAgentWork();
  await waitFor(() => f.launched.length === 2, "full-access turn started");
  assert.ok(f.runtime.runningTasks.has("project\0" + f.task.id));
  assert.equal(visibleRunStatus({ ...frame, waitingTasks, runningTasks: [f.task.id] }, f.task, true), "Агент работает");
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
  const f = fixture("started", undefined, true);
  f.task.status = "in_progress";
  const settings = { taskLimits: { executor: 2 } };
  f.openBoard(settings);
  f.setSlotLimits({ executor: 2, reviewer: 1 });
  const release = f.slots.acquire("project", "executor", settings.taskLimits)!;
  assert.equal((await f.runtime.launchTask("project", f.task.id)).ok, true);
  settings.taskLimits.executor = 1;
  f.setSlotLimits({ executor: 1, reviewer: 1 });
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 1);
  assert.ok(f.slots.entries("project").some(entry => entry.kind === "queue" && matchesQueuedExecutor(entry, f.task)));
  release();
  f.runtime.scheduleAgentWork();
  await waitFor(() => f.launched.length === 2, "queue continued after slot release");
  f.retryCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  assert.equal(f.task.status, "blocked");
});

test("a provider interruption persists the ordinary continuation before releasing its slot", async () => {
  const f = fixture("started", undefined, true);
  const project = "project";
  const settings = { autoMode: true, autoQueue: { revision: 1, paused: true, order: [], held: [] as string[] } };
  f.task.status = "in_progress";
  f.openBoard(settings);
  assert.equal((await f.runtime.launchTask(project, f.task.id)).ok, true);
  f.completion.resolve({ interrupted: true, reason: "Provider interrupted a regular turn" });
  const pending = () => f.slots.entries(project).find(entry => matchesQueuedExecutor(entry, f.task));
  await waitFor(() => Boolean(pending()), "interrupted turn left a durable continuation");
  assert.equal(pending()?.automaticContinuation, true);
  assert.equal(f.recovery.reads, 0);
  assert.equal(f.launched.length, 1);

  settings.autoQueue.paused = false;
  settings.autoMode = false;
  f.runtime.scheduleAgentWork();
  await wait(50);
  assert.equal(f.launched.length, 1);
  assert.ok(pending());
  settings.autoMode = true;
  settings.autoQueue.held.push(f.task.id);
  f.runtime.scheduleAgentWork();
  await wait(50);
  assert.equal(f.launched.length, 1);
  settings.autoQueue.held = [];
  f.faults.start = "BOARD_BUSY";
  f.faults.attempts = 1;
  f.runtime.scheduleAgentWork();
  // Slot release schedules another pass with setImmediate. Inspect this pass before the retry.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.faults.attempts, 0);
  assert.equal(f.runtime.projectOperations.size, 0, "busy attempt released its slot");
  assert.equal(f.launched.length, 1);
  assert.ok(pending());

  f.runtime.scheduleAgentWork();
  await waitFor(() => f.runtime.activeAgents.has(project + "\0" + f.task.id), "dispatcher continued without owner action");
  assert.equal(f.launched.length, 2);
  assert.equal(f.launched[1].codexThreadId, previousThread);
  assert.equal(f.launched[1].git.worktree, f.task.git?.worktree);
  f.retryCompletion.resolve({ interrupted: true, reason: "Provider interrupted the continuation" });
  await waitFor(() => f.runtime.projectOperations.size === 0, "second interruption released all operations");
  assert.equal(f.task.status, "blocked");
  assert.match(f.task.blocked!.reason, /Provider interrupted the continuation/);
  assert.equal(pending(), undefined);
});

function blockAndResume(f: ReturnType<typeof fixture>) {
  const { task } = f;
  assert.equal(task.status, "in_progress");
  const blocked = changeTask(task, "block", { reason: "Previous obstacle", condition: "Solve it" });
  forgetExecutor(f.location("project"), task.id);
  Object.assign(task, changeTask(blocked, "resume", { reason: "Obstacle resolved" }));
}

test("a block and resume during the turn preserve the follow-up with auto mode off", async t => {
  for (const unconfirmed of [false, true]) {
    await t.test(unconfirmed ? "unknown outcome waits for history" : "completed turn continues", async () => {
      const project = "project";
      const f = fixture("started", undefined, true);
      const { task } = f;
      task.status = "in_progress";
      f.openBoard({ autoMode: false });
      f.setSlotLimits({ executor: 2, reviewer: 1 });
      assert.ok((await f.runtime.launchTask(project, task.id)).ok);
      const reference = { threadId: previousThread, clientId: "old-message", turnId: "old-turn" };
      runtimeTransaction(f.location(project), entries => {
        entries.find(entry => entry.kind === "slot" && entry.task === task.id)!.turnRequest = reference;
      });
      blockAndResume(f);
      const occupied = f.slots.acquire(project, "executor", { executor: 2 })!;
      f.setSlotLimits({ executor: 1, reviewer: 1 });
      f.completion.resolve(unconfirmed ? { unconfirmed: true, reason: "Missing terminal response" } : undefined);
      await waitFor(() => f.runtime.projectOperations.size === 0, "old turn released");
      const pending = f.slots.entries(project).find(entry => matchesQueuedExecutor(entry, task));
      assert.equal(pending?.revision, task.revision);
      assert.deepEqual(pending?.restart, { threadId: previousThread, cwd: task.git!.worktree });
      assert.equal(f.launched.length, 1);
      if (unconfirmed) {
        assert.equal(pending?.confirmPreviousTurn, true);
        assert.deepEqual(pending?.turnRequest, reference);
        assert.match(pending?.turnRecovery?.reason ?? "", /Missing terminal response/);
        assert.equal(f.recovery.reads, 0);
        const reopened = fixture("started", undefined, true, f);
        reopened.openBoard({ autoMode: false });
        const frame = { board: reopened.subscriptions.get(project).board };
        const routingRetries = reopened.runtime.routingRetries(frame, reopened.slots.entries(project), russian);
        const waitingTasks = reopened.runtime.waitingTasks(frame, reopened.slots.entries(project), russian);
        for (const compactQueue of [true, false]) {
          assert.equal(visibleRunStatus({ ...frame, routingRetries, waitingTasks }, task, compactQueue), "Ожидает свободного исполнителя");
        }
      } else {
        assert.equal(pending?.turnRequest, undefined);
        occupied();
        f.runtime.scheduleAgentWork();
        await waitFor(() => f.runtime.activeAgents.size === 1, "continued while auto mode is off");
        assert.equal(f.launched.length, 2);
        assert.equal(f.launched[1].codexThreadId, previousThread);
        assert.equal(f.launched[1].git.worktree, task.git!.worktree);
        task.status = "review";
        f.retryCompletion.resolve(undefined);
        await waitFor(() => f.runtime.projectOperations.size === 0, "continuation released");
      }
      occupied();
    });
  }
});

test("a failed stop write prevents recovery after the slot has lost its checkpoint", async t => {
  for (const unconfirmed of [false, true]) {
    await t.test(unconfirmed ? "stop outcome unknown" : "stop confirmed", async () => {
      const project = "project";
      const first = fixture("started", undefined, true);
      const { task } = first;
      task.status = "in_progress";
      first.openBoard({ autoMode: true });
      assert.ok((await first.runtime.launchTask(project, task.id)).ok);
      blockAndResume(first);
      first.faults.block = "BOARD_BUSY";
      const stop = first.runtime.stopChat(project, task.id);
      first.completion.resolve({ interrupted: !unconfirmed, unconfirmed, reason: "Provider stopped" });
      assert.ok((await stop).ok);
      await waitFor(() => first.runtime.projectOperations.size === 0, "stopped executor released");
      assert.equal(task.status, "in_progress");
      const marker = first.slots.entries(project).find(entry => entry.task === task.id && entry.stoppedTurn);
      assert.ok(marker);
      assert.equal(marker.turnRequest, undefined);
      assert.equal(Boolean(marker.stoppedTurnConfirmed), !unconfirmed);

      const reopened = fixture("started", undefined, true, first);
      reopened.openBoard({ autoMode: true });
      reopened.runtime.scheduleAgentWork();
      await wait(80);
      assert.equal(reopened.recovery.reads, 0);
      assert.equal(reopened.launched.length, 0);
      const frame = { board: reopened.subscriptions.get(project).board };
      const routingRetries = reopened.runtime.routingRetries(frame, reopened.slots.entries(project), russian);
      for (const compactQueue of [true, false]) {
        const status = visibleRunStatus({ ...frame, routingRetries }, task, compactQueue);
        assert.match(status, /Остановка запрошена/);
        assert.equal(status.includes("Codex не подтвердил"), unconfirmed);
      }
      const resumed = await reopened.runtime.launchTask(project, task.id, undefined, false, undefined,
        undefined, false, false, false, false, true);
      assert.equal(resumed.error.code, "INVALID_TRANSITION");
      assert.equal(reopened.launched.length, 0);
      assert.equal(task.status, "blocked");
      assert.equal(Boolean(task.blocked?.executorStopped), !unconfirmed);
      assert.equal(Boolean(task.blocked?.unconfirmedTurn), unconfirmed);
      const conditionKey = unconfirmed
        ? "ui.write_probe_recovery_condition"
        : "ui.resume_the_task_to_continue_the_interrupted_run_f31481d2";
      assert.equal(task.blocked?.condition, localization.text(conditionKey, {}, "en"));
      assert.ok(reopened.slots.entries(project).every(entry => entry.kind !== "queue" && entry.kind !== "slot"));
      assert.equal(reopened.runtime.routingRetries(frame, reopened.slots.entries(project), russian)[task.id], undefined);
    });
  }
});

test("a reopened dispatcher checks missing work while preserving a neighboring request", async () => {
  const project = "project";
  const first = fixture("started", undefined, true);
  const task = first.task;
  task.status = "in_progress";
  assert.equal((await first.runtime.launchTask(project, task.id)).ok, true);
  blockAndResume(first);
  first.completion.resolve({ interrupted: true, reason: "Provider ended the old resumed turn" });
  await waitFor(() => first.runtime.projectOperations.size === 0, "old dispatcher released its operations");
  assert.equal(task.status, "in_progress");
  // Reproduce the saved state from before the fix.
  deferExecutor(first.location(project), task.id);
  assert.ok(!first.slots.entries(project).some(entry => entry.task === task.id));
  const neighbor = { ...task, id: "T-0002", status: "in_progress" as const,
    codexThreadId: "01234567-1234-5678-1234-123456789014" };
  deferExecutor(first.location(project), neighbor.id, {
    revision: neighbor.revision, restart: { threadId: neighbor.codexThreadId, cwd: "neighbor" },
  });
  runtimeTransaction(first.location(project), entries => {
    const pending = entries.find(entry => entry.task === neighbor.id)!;
    pending.routingRetryAt = Date.now() + 60_000;
  });
  const originalNeighbor = first.slots.entries(project).filter(entry => entry.kind === "queue" && entry.task === neighbor.id);
  assert.equal(originalNeighbor.length, 1);
  const other = { ...task, id: "T-0003", status: "in_progress" as const, codexThreadId: nextThread,
    git: { ...task.git!, worktree: "other-worktree" } };
  const releaseClose = await first.runtime.confirmProjectClose({ window: {} }, [{ project }]);
  assert.equal(typeof releaseClose, "function");
  releaseClose();

  const peer = fixture("started", undefined, true, first);
  const reopened = fixture("started", undefined, true, first);
  for (const window of [reopened, peer]) {
    window.openBoard({ autoMode: true, taskLimits: { executor: 1 } });
    window.subscriptions.get(project).board.tasks.push(neighbor, other);
    window.recovery.reason = "The previous turn has no terminal record";
  }
  reopened.setSlotLimits({ executor: 1, reviewer: 1 });
  reopened.slots.remember(project);
  const occupied = reopened.slots.acquire(project, "executor", { executor: 1 })!;
  const queues = () => reopened.slots.entries(project).filter(entry => entry.kind === "queue");
  const neighborRequests = () => queues().filter(entry => entry.task === neighbor.id);
  assert.deepEqual(neighborRequests(), originalNeighbor);
  reopened.runtime.scheduleAgentWork();
  peer.runtime.scheduleAgentWork();
  await waitFor(() => queues().length === 3, "three tasks wait behind an occupied slot");
  assert.equal(reopened.recovery.reads + peer.recovery.reads, 0);
  for (const window of [reopened, peer]) {
    const state = { project, board: window.subscriptions.get(project).board };
    const waiting = window.runtime.waitingTasks(state, window.slots.entries(project));
    assert.deepEqual(Array.from(waiting), [task.id, neighbor.id, other.id]);
  }
  occupied();
  reopened.runtime.scheduleAgentWork();
  peer.runtime.scheduleAgentWork();
  const pending = () => queues().find(entry => entry.task === task.id);
  const otherPending = () => queues().find(entry => entry.task === other.id);
  await waitFor(() => Boolean(pending()?.turnRecovery?.reason && otherPending()?.turnRecovery?.reason),
    "unknown outcomes are persisted for both missing requests");
  assert.equal(reopened.recovery.reads + peer.recovery.reads, 2);
  assert.equal(reopened.launched.length + peer.launched.length, 0);
  const frame = { board: reopened.subscriptions.get(project).board };
  const routingRetries = reopened.runtime.routingRetries(frame, reopened.slots.entries(project), russian);
  const waitingTasks = reopened.runtime.waitingTasks(frame, reopened.slots.entries(project), russian);
  assert.equal(pending()?.turnRecovery?.reason, "The previous turn has no terminal record");
  assert.equal(visibleRunStatus({ ...frame, routingRetries, waitingTasks }, task, true), "Ожидает свободного исполнителя");

  runtimeTransaction(reopened.location(project), entries => {
    entries.find(entry => entry.task === task.id)!.turnRecovery!.notBefore = 0;
  });
  for (const window of [reopened, peer]) {
    window.recovery.reason = "";
    window.runtime.scheduleAgentWork();
  }
  await waitFor(() => pending()?.confirmPreviousTurn === undefined, "old turn confirmed");
  reopened.runtime.scheduleAgentWork();
  peer.runtime.scheduleAgentWork();
  await waitFor(() => reopened.runtime.activeAgents.size + peer.runtime.activeAgents.size === 1, "one live executor");
  const owner = reopened.launched.length ? reopened : peer;
  assert.equal(reopened.launched.length + peer.launched.length, 1);
  assert.equal(owner.launched[0].codexThreadId, previousThread);
  assert.equal(owner.launched[0].git.worktree, task.git?.worktree);
  assert.match(otherPending()?.turnRecovery?.reason ?? "", /other chat still has no terminal record/);
  assert.deepEqual(neighborRequests(), originalNeighbor);
  task.status = "review";
  owner.completion.resolve(undefined);
  await waitFor(() => owner.runtime.projectOperations.size === 0, "resumed attempt released its slot");
  assert.ok(reopened.slots.entries(project).every(entry => entry.kind !== "slot"));
});

test("stopping a saved continuation prevents restoration, including during a late history reply", async () => {
  const project = "project";
  for (const pendingCheck of [false, true]) {
    const f = fixture("started", undefined, true);
    f.task.status = "in_progress";
    const settings = { autoMode: true, autoQueue: { revision: 1, paused: !pendingCheck, order: [], held: [] } };
    f.openBoard(settings);
    const reply = Promise.withResolvers<void>();
    f.recovery.wait = reply.promise;
    if (pendingCheck) {
      f.runtime.scheduleAgentWork();
      await waitFor(() => f.recovery.reads === 1, "history read began");
    } else {
      assert.ok((await f.runtime.launchTask(project, f.task.id)).ok);
      f.completion.resolve({ interrupted: true, reason: "Provider stopped" });
      await waitFor(() => f.slots.entries(project).some(entry => matchesQueuedExecutor(entry, f.task)), "continuation queued");
    }
    const stop = f.runtime.stopChat(project, f.task.id);
    reply.resolve();
    assert.ok((await stop).ok);
    assert.equal(f.task.status, "blocked");
    assert.equal(f.task.blocked?.unconfirmedTurn === true, pendingCheck);
    assert.equal(f.task.blocked?.executorStopped === true, !pendingCheck);
    settings.autoQueue.paused = false;
    f.runtime.scheduleAgentWork();
    await wait(50);
    assert.equal(f.launched.length, pendingCheck ? 0 : 1);
    assert.ok(f.slots.entries(project).every(entry => entry.kind !== "queue" && entry.kind !== "slot"));
  }
});

test("a connection loss preserves the exact old turn and an eventual launch refusal blocks the card", async () => {
  const project = "project";
  const f = fixture("started", undefined, true);
  const task = f.task;
  task.status = "in_progress";
  const settings = { autoMode: true, autoQueue: { revision: 1, paused: true, order: [], held: [] } };
  f.openBoard(settings);
  assert.ok((await f.runtime.launchTask(project, task.id)).ok);
  const previous = { threadId: previousThread, clientId: "old-message", turnId: "old-turn" };
  runtimeTransaction(f.location(project), entries => {
    entries.find(entry => entry.kind === "slot" && entry.task === task.id)!.turnRequest = previous;
  });
  f.completion.resolve({ unconfirmed: true, reason: "Provider connection closed" });
  const pending = () => f.slots.entries(project).find(entry => matchesQueuedExecutor(entry, task));
  await waitFor(() => Boolean(pending()?.confirmPreviousTurn), "old request is queued for confirmation");
  assert.deepEqual(pending()?.turnRequest, previous);
  assert.match(pending()?.turnRecovery?.reason ?? "", /Provider connection closed/);
  assert.equal(f.launched.length, 1);

  f.recovery.verdict = "crashed";
  settings.autoQueue.paused = false;
  f.runtime.scheduleAgentWork();
  // Install the refusal between the confirmation pass and the retry scheduled by slot release.
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(pending());
  assert.equal(pending()?.confirmPreviousTurn, undefined, "resolved request no longer needs confirmation");
  assert.equal(f.runtime.projectOperations.size, 0);
  f.faults.start = "WORKTREE_MISSING";
  f.faults.attempts = 1;
  f.runtime.scheduleAgentWork();
  await waitFor(() => task.status === "blocked" && f.runtime.projectOperations.size === 0,
    "permanent refusal is recorded and releases its slot");
  assert.match(task.blocked!.reason, /WORKTREE_MISSING: Isolated launch failure/);
  assert.equal(f.launched.length, 1);
  assert.equal(pending(), undefined);
});

test("a stop received while saving the terminal log suppresses the continuation", async () => {
  const project = "project";
  const f = fixture("started", undefined, true);
  f.task.status = "in_progress";
  f.openBoard({ autoMode: true });
  assert.ok((await f.runtime.launchTask(project, f.task.id)).ok);
  const saveLog = Promise.withResolvers<void>();
  f.faults.logWait = saveLog.promise;
  f.completion.resolve({ interrupted: true, reason: "Provider stopped" });
  await waitFor(() => f.calls.some(call => call.args[0] === "run-log"), "terminal log write began");
  const stop = f.runtime.stopChat(project, f.task.id);
  saveLog.resolve();
  assert.ok((await stop).ok);
  await waitFor(() => f.runtime.projectOperations.size === 0, "old turn released its slot");
  assert.equal(f.task.status, "blocked");
  assert.equal(f.task.blocked?.executorStopped, true);
  assert.equal(f.launched.length, 1);
  assert.ok(f.slots.entries(project).every(entry => entry.kind !== "queue" && entry.kind !== "slot"));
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

test("an explicit writer conflict keeps the original executor request eligible for a timer check", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const f = fixture("started", undefined, true);
  const project = "project";
  const task = f.task;
  task.status = "in_progress";
  f.openBoard();
  const flushDispatch = () => new Promise(resolve => setImmediate(resolve));
  f.runtime.installRuntimePoll();
  // Establish the watcher baseline before saving the request.
  t.mock.timers.tick(1000);
  await flushDispatch();
  f.boardChatEvents.length = 0;

  const path = join(f.location(project), "rollout.jsonl");
  const history = '{"type":"session_meta"}\n';
  writeFileSync(path, history);
  const stamp = rolloutStamp(path);
  assert.ok(stamp);
  f.recovery.rollout = { path, stamp };
  f.slots.defer(project, task.id, { revision: task.revision, restart: { threadId: previousThread, cwd: "worktree" } });
  const previous = { threadId: previousThread, clientId: "saved-client", turnId: "saved-turn" };
  runtimeTransaction(f.location(project), entries => {
    const checkpoint = entries.find(entry => entry.kind === "queue")!;
    checkpoint.turnRequest = previous;
    checkpoint.confirmPreviousTurn = true;
  });
  const pending = () => f.slots.entries(project).find(entry => entry.kind === "queue")!;
  const advanceToRetry = async (reads: number) => {
    const delay = pending().turnRecovery!.notBefore - Date.now();
    t.mock.timers.tick(delay - 1);
    await flushDispatch();
    assert.equal(f.recovery.reads, reads);
    assert.equal(f.sentTurns.length, 0);
    t.mock.timers.tick(1);
    await flushDispatch();
  };
  f.recovery.writerBusy = true;
  const delays = [15_000, 60_000, 300_000, 300_000, 300_000];
  for (const [index, delay] of delays.entries()) {
    if (index === 0) {
      t.mock.timers.tick(1000);
      await flushDispatch();
    } else {
      await advanceToRetry(index);
    }
    const entry = pending();
    assert.equal(f.recovery.reads, index + 1, f.automationErrors.join("\n"));
    assert.deepEqual(entry.turnRequest, previous);
    assert.deepEqual(entry.restart, { threadId: previousThread, cwd: "worktree" });
    assert.equal(entry.turnRecovery?.attempts, Math.min(index + 1, 4));
    assert.equal(entry.turnRecovery?.writerBusy, true);
    assert.equal(entry.turnRecovery?.notBefore, Date.now() + delay);
    assert.deepEqual(entry.turnRecovery?.rollout, { path, stamp });
    assert.equal(turnRecoveryDue(entry, Date.now()), false);
    assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot"));
    assert.equal(f.launched.length, 0);
  }
  assert.equal(rolloutStamp(path), stamp);
  assert.equal(readFileSync(path, "utf8"), history);
  assert.deepEqual(f.boardChatEvents, []);

  f.recovery.writerBusy = false;
  f.recovery.verdict = "terminal";
  const confirmation = Promise.withResolvers<void>();
  f.recovery.wait = confirmation.promise;
  try {
    await advanceToRetry(5);
    assert.equal(f.recovery.reads, 6);
    assert.equal(f.launched.length, 0);
    assert.deepEqual(f.sentTurns, []);
  } finally {
    confirmation.resolve();
  }
  await flushDispatch();
  t.mock.timers.tick(1000);
  await flushDispatch();
  assert.equal(f.launched.length, 1);
  assert.equal(f.launched[0].codexThreadId, previousThread);
  assert.deepEqual(f.sentTurns, [previousThread]);
  assert.equal(rolloutStamp(path), stamp);
  assert.deepEqual(f.boardChatEvents, []);
  task.status = "review";
  f.completion.resolve(undefined);
  await flushDispatch();
  t.mock.timers.tick(1000);
  await flushDispatch();
  assert.equal(f.recovery.reads, 6);
  assert.deepEqual(f.sentTurns, [previousThread]);
  assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot" && entry.kind !== "queue"));
});

test("the dispatcher reports a plan refusal after confirming terminal history", async () => {
  const f = fixture("started", undefined, true);
  const project = "project";
  const task = f.task;
  task.status = "in_progress";
  f.slots.defer(project, task.id, { revision: task.revision, restart: { threadId: previousThread, cwd: "worktree" } });
  runtimeTransaction(f.location(project), entries => {
    const checkpoint = entries.find(entry => entry.kind === "queue")!;
    checkpoint.turnRequest = { threadId: previousThread, clientId: "saved-client" };
    checkpoint.turnDispatched = true;
  });
  f.faults.start = "EXPERT_PLAN_REQUIRED";
  f.faults.attempts = 1;

  const result = await f.runtime.launchTask(project, task.id, undefined, false, undefined, undefined, false, false, false, false, true);

  assert.equal(result.error.code, "EXPERT_PLAN_REQUIRED");
  assert.equal(f.recovery.reads, 1);
  assert.equal(f.sentTurns.length, 0);
  const pending = f.slots.entries(project).find(entry => entry.kind === "queue");
  assert.ok(pending);
  assert.equal(pending.turnRecovery, undefined);
  assert.deepEqual(pending.recoveryPlan?.refusal, { revision: task.revision, reason: result.error.message });
  assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot"));

  const reopened = fixture("started", undefined, true, { task, registry: f.registry });
  reopened.openBoard({ reviewMode: "human" });
  reopened.subscriptions.get(project).tabs.push({ window: { isDestroyed: () => false, webContents: {} } });
  reopened.runtime.scheduleAgentWork();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reopened.recovery.reads, 0);
  assert.equal(reopened.sentTurns.length, 0);
  assert.equal(reopened.planningRequests.length, 1);
  assert.match(reopened.planningRequests[0], /use expert_plan for the missing phase/);
  assert.ok(reopened.planningRequests[0].includes(task.id));

  task.revision++;
  const peer = fixture("started", undefined, true, { task, registry: f.registry });
  peer.openBoard();
  reopened.runtime.scheduleAgentWork();
  peer.runtime.scheduleAgentWork();
  await waitFor(() => reopened.sentTurns.length + peer.sentTurns.length === 1, "one continuation sent after assigning the profile");
  assert.equal(reopened.recovery.reads + peer.recovery.reads, 1);
  assert.equal(reopened.calls.concat(peer.calls).filter(call => call.args[0] === "start").length, 1);
  task.status = "review";
  reopened.completion.resolve(undefined);
  peer.completion.resolve(undefined);
  await waitFor(() => reopened.slots.entries(project).every(entry => entry.kind !== "queue" && entry.kind !== "slot"),
    "continuation released its slot");
  reopened.runtime.scheduleAgentWork();
  peer.runtime.scheduleAgentWork();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reopened.sentTurns.length + peer.sentTurns.length, 1);
});

test("the dispatcher rechecks legacy plan refusals with paged terminal history", async t => {
  for (const scenario of [
    "terminal", "unknown", "newer active", "newer interrupted", "foreign client", "steer only", "unrelated diagnosis",
  ]) {
    await t.test(scenario, async () => {
      const f = fixture("started", undefined, true);
      const project = "project";
      const task = f.task;
      task.status = "in_progress";
      f.slots.defer(project, task.id, { revision: task.revision, restart: { threadId: previousThread, cwd: "worktree" } });
      runtimeTransaction(f.location(project), entries => {
        const checkpoint = entries.find(entry => entry.kind === "queue")!;
        checkpoint.turnRequest = { threadId: previousThread, clientId: "original-client" };
        checkpoint.turnDispatched = true;
        checkpoint.turnRecovery = {
          attempts: 4,
          notBefore: Date.now() + 300_000,
          reason: scenario === "unrelated diagnosis" ? "No response to turn/start." :
            "EXPERT_PLAN_REQUIRED: Assign a responsible specialization for work before launching " + task.id + ".",
        };
      });
      const reopened = fixture("started", undefined, true, { task, registry: f.registry });
      reopened.openBoard();
      const requests: string[] = [];
      const origin = scenario === "foreign client" || scenario === "steer only" ? "other-client" : "original-client";
      const items = [{ type: "userMessage", clientId: origin }];
      if (scenario === "steer only") items.push({ type: "userMessage", clientId: "original-client" });
      reopened.recovery.request = async <T>(method: string, params: { cursor?: string }) => {
        requests.push(method);
        if (method === "thread/read") return { thread: { id: previousThread } } as T;
        assert.equal(method, "thread/turns/list");
        if (!params.cursor) {
          let status = "completed";
          if (scenario === "newer active") {
            status = "inProgress";
          } else if (scenario === "newer interrupted") {
            status = "interrupted";
          }
          const newer = {
            id: "newer",
            status,
            completedAt: status === "completed" ? 3 : null,
            items: [],
          };
          return { data: [newer], nextCursor: "older" } as T;
        }
        assert.equal(params.cursor, "older");
        const original = { id: "original", status: "completed",
          completedAt: scenario === "unknown" ? null : 2, items };
        return { data: [original], nextCursor: null } as T;
      };
      reopened.runtime.scheduleAgentWork();
      await new Promise(resolve => setImmediate(resolve));

      const newerUnconfirmed = scenario === "newer active" || scenario === "newer interrupted";
      let expectedReads = 3;
      if (scenario === "unrelated diagnosis") {
        expectedReads = 0;
      } else if (newerUnconfirmed) {
        expectedReads = 2;
      }
      assert.equal(requests.length, expectedReads);
      assert.equal(reopened.sentTurns.length, scenario === "terminal" ? 1 : 0);
      assert.equal(reopened.calls.filter(call => call.args[0] === "start").length, scenario === "terminal" ? 1 : 0);
      if (scenario === "terminal") {
        assert.ok(reopened.slots.entries(project).some(entry => entry.kind === "slot"));
        task.status = "review";
        reopened.completion.resolve(undefined);
        await waitFor(() => reopened.slots.entries(project).every(entry => entry.kind !== "queue" && entry.kind !== "slot"),
          "recovered continuation released its slot");
      } else {
        const entries = reopened.slots.entries(project).filter(entry => entry.kind === "queue" || entry.kind === "slot");
        assert.equal(entries.length, 1);
        assert.equal(entries[0].kind, "queue");
        assert.equal(entries[0].turnRequest?.clientId, "original-client");
        assert.equal(turnRecoveryDue(entries[0], Date.now()), false);
        if (newerUnconfirmed) {
          assert.equal(entries[0].turnRecovery?.reason, "Codex has not confirmed the completion of a newer turn in the chat.");
        }
      }
    });
  }
});

test("the dispatcher keeps the original plan recovery request when resumed history is unconfirmed", async t => {
  for (const status of ["inProgress", "interrupted", "completed"]) {
    await t.test(status, async () => {
      const f = fixture("started", undefined, true);
      const project = "project";
      const saved = {
        id: "saved-turn",
        status: "completed",
        completedAt: 1,
        items: [{ type: "userMessage", clientId: "saved-client" }],
      };
      const reference = { threadId: previousThread, clientId: "saved-client", turnId: saved.id };
      const latest = { id: "latest", status: "completed", completedAt: 3, items: [] };
      const intervening = { id: "intervening", status, completedAt: status === "completed" ? 2 : null, items: [] };
      f.task.status = "in_progress";
      f.openBoard();
      f.slots.defer(project, f.task.id, { revision: f.task.revision, restart: { threadId: previousThread, cwd: "worktree" } });
      runtimeTransaction(f.location(project), entries => {
        const checkpoint = entries.find(entry => entry.kind === "queue")!;
        checkpoint.turnRequest = reference;
        checkpoint.turnDispatched = true;
        checkpoint.recoveryPlan = {};
      });
      f.recovery.request = async <T>(method: string) => {
        if (method === "thread/read") {
          return { thread: { id: previousThread } } as T;
        }
        assert.equal(method, "thread/turns/list");
        return { data: [saved] } as T;
      };
      const cursors: (string | undefined)[] = [];
      f.recovery.resumedRequest = async <T>(method: string, params: { threadId?: string; cursor?: string }) => {
        assert.equal(method, "thread/turns/list");
        assert.equal(params.threadId, previousThread);
        cursors.push(params.cursor);
        if (!params.cursor) {
          return { data: [latest], nextCursor: "older" } as T;
        }
        assert.equal(params.cursor, "older");
        return { data: [intervening, saved] } as T;
      };
      const pending = () => f.slots.entries(project).find(entry => entry.kind === "queue");
      f.runtime.scheduleAgentWork();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.recovery.reads, 1);
      if (status === "completed") {
        assert.deepEqual(f.sentTurns, [previousThread]);
        assert.equal(f.preparedTurns[0]?.recover, false);
        assert.notEqual(f.preparedTurns[0]?.clientId, reference.clientId);
        f.task.status = "review";
        f.completion.resolve(undefined);
        await waitFor(() => f.slots.entries(project).every(entry => entry.kind !== "slot"), "launch slot released");
      } else {
        assert.deepEqual(f.sentTurns, []);
        assert.deepEqual(f.preparedTurns, []);
        assert.deepEqual(pending()?.turnRequest, reference);
        assert.equal(pending()?.turnDispatched, true);
        assert.equal(pending()?.turnRecovery?.reason, "Codex has not confirmed the completion of a newer turn in the chat.");
      }
      assert.deepEqual(cursors, [undefined, "older"]);
    });
  }
});

test("a reopened review return confirms the interrupted turn before sending once", async t => {
  for (const scenario of ["crash", "exhausted", "live writer", "newer turn", "changed revision",
    "changed return", "missing start", "terminal"]) {
    await t.test(scenario, async () => {
      const project = "project";
      const first = fixture("started", undefined, true);
      const { task } = first;
      task.status = "in_progress";
      task.reviewReturn = task.revision;
      const cwd = task.git!.worktree!;
      const reference = { threadId: previousThread, clientId: "saved-client", turnId: "saved-turn" };
      const reason = "Codex has not confirmed the queued turn's completion.";
      runtimeTransaction(first.location(project), entries => {
        entries.push({
          id: "returned", owner: 0, kind: "queue", task: task.id, revision: task.revision,
          reviewReturn: true, resumeOnReopen: true, restart: { cwd, threadId: previousThread },
          turnRequest: reference, turnDispatched: true, confirmPreviousTurn: true,
          turnRecovery: { attempts: scenario === "crash" ? 1 : 4, notBefore: 0, reason },
        });
      });
      const path = join(first.registry, "returned.jsonl");
      const records = [{ type: "session_meta", payload: { id: previousThread } },
        { type: "event_msg", payload: { type: "task_started", turn_id: reference.turnId } }];
      if (scenario === "missing start") {
        records.pop();
      }
      writeFileSync(path, records.map(record => JSON.stringify(record)).join("\n") + "\n");
      const terminal = scenario === "terminal";
      const f = fixture(terminal ? "recovered" : "started", undefined, true, first);
      f.openBoard();
      f.setSlotLimits({ executor: 1, reviewer: 1 });
      const occupied = f.slots.acquire(project, "executor");
      assert.ok(occupied);
      const pending = () => f.slots.entries(project).find(entry => entry.kind === "queue");
      const frame = { project, board: f.subscriptions.get(project).board };
      const retries = () => f.runtime.routingRetries(frame, f.slots.entries(project), russian);
      let resumed = false;
      f.recovery.request = async <R>(method: string) => {
        const thread = { id: previousThread, path, status: { type: "idle" } };
        if (method === "thread/read") {
          return { thread } as R;
        }
        if (method === "thread/resume") {
          resumed = true;
          if (scenario === "live writer") {
            throw new CodexRpcRejection("thread " + previousThread + " already has an active writer");
          }
          if (scenario === "changed revision" || scenario === "changed return") {
            task.revision++;
          }
          if (scenario === "changed return") {
            task.reviewReturn = task.revision;
          }
          return { thread } as R;
        }
        assert.equal(method, "thread/turns/list");
        const turn = {
          id: resumed && scenario === "newer turn" ? "newer" : reference.turnId,
          status: terminal ? "completed" : "interrupted", completedAt: terminal ? 42 : null,
          itemsView: "full", items: [{ type: "userMessage", clientId: reference.clientId }, { type: "agentMessage" }],
        };
        return { data: [turn] } as R;
      };
      f.runtime.scheduleAgentWork();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.recovery.reads, 0);
      assert.equal(pending()?.reviewReturn, true);
      const waitingTasks = f.runtime.waitingTasks(frame, f.slots.entries(project), russian);
      assert.ok(waitingTasks.includes(task.id));
      assert.equal(visibleRunStatus({ ...frame, waitingTasks, routingRetries: retries() }, task, false),
        [russian("ui.executor_turn_unconfirmed"), russian("ui.executor_latest_turn_unconfirmed")].join("\n\n"));
      occupied();
      f.runtime.scheduleAgentWork();
      if (scenario !== "crash" && scenario !== "exhausted" && !terminal) {
        await waitFor(() => f.recovery.reads > 0 && f.runtime.projectOperations.size === 0, "confirmation finished");
        assert.equal(resumed, scenario !== "missing start");
        assert.equal(f.launched.length, 0);
        assert.equal(f.sentTurns.length, 0);
        return;
      }
      await waitFor(() => f.preparedTurns.length === 1, "returned executor prepared");
      assert.equal(f.launched[0].codexThreadId, previousThread);
      assert.equal(f.launched[0].git.worktree, cwd);
      assert.equal(f.preparedTurns[0].recover, terminal);
      assert.equal(resumed, !terminal);
      assert.ok(f.runtime.runningTasks.has(project + "\0" + task.id));
      assert.ok(!f.runtime.waitingTasks(frame, f.slots.entries(project), russian).includes(task.id));
      if (!terminal) {
        assert.equal(retries()[task.id], undefined);
      }
      task.status = "review";
      f.completion.resolve(undefined);
      await waitFor(() => f.runtime.projectOperations.size === 0, "return completed");
      assert.deepEqual(f.sentTurns, terminal ? [] : [previousThread]);
      assert.equal(pending(), undefined);
      assert.equal(retries()[task.id], undefined);
    });
  }
});

test("two reopened windows reconcile a four-attempt checkpoint before sending any new turn", async t => {
  for (const scenario of ["terminal", "unsent", "late interrupted with live writer"]) {
    await t.test(scenario, async () => {
      const first = fixture("started", undefined, true);
      const project = "project";
      const task = first.task;
      task.status = "in_progress";
      const originalRevision = task.revision;
      const worktree = join(first.registry, "preserved-worktree");
      mkdirSync(worktree);
      const edit = join(worktree, "unsaved-result.txt");
      writeFileSync(edit, "executor edit");
      task.git!.worktree = worktree;
      first.slots.defer(project, task.id, { revision: task.revision, restart: { threadId: previousThread, cwd: worktree } });
      const clientId = "saved-client";
      const turnId = "saved-turn";
      const legacyReason = "The queued request was not found in the Codex turn history.";
      const updateQueue = (update: (entry: import("../src/desktop/board-runtime.ts").RuntimeEntry) => void) => {
        runtimeTransaction(first.location(project), entries => update(entries.find(entry => entry.kind === "queue")!));
      };
      updateQueue(entry => {
        entry.turnRequest = { threadId: previousThread, clientId };
        entry.turnDispatched = scenario !== "unsent";
        entry.confirmPreviousTurn = true;
        entry.turnRecovery = { attempts: 4, notBefore: Date.now() + 300_000, reason: legacyReason };
      });
      const path = join(first.registry, "recovery-rollout.jsonl");
      const started = (id: string) => ({ type: "event_msg", payload: { type: "task_started", turn_id: id } });
      const user = (id: string, client_id: string) => ({
        type: "event_msg",
        payload: {
          type: "item_completed", thread_id: previousThread, turn_id: id,
          item: { type: "UserMessage", client_id, content: [{ type: "Text", text: "Same request" }] },
        },
      });
      const initialRollout = [
        { type: "session_meta", payload: { id: previousThread } },
        started("unrelated"), user("unrelated", "other-client"),
        started("unrelated"), user("unrelated", clientId),
      ];
      const writeRollout = (confirmed: boolean) => {
        const records = confirmed ? [...initialRollout, started(turnId), user(turnId, clientId)] : initialRollout;
        writeFileSync(path, records.map(record => JSON.stringify(record)).join("\n") + "\n");
      };
      let confirmed = scenario === "terminal";
      let writer = scenario === "late interrupted with live writer";
      let terminal = scenario === "terminal";
      let newer = false;
      writeRollout(confirmed);
      const outcome = scenario === "terminal" ? "recovered" : "started";
      const windows = [fixture(outcome, undefined, true, first), fixture(outcome, undefined, true, first)];
      for (const window of windows) {
        window.openBoard();
        window.recovery.request = async <R>(method: string) => {
          const thread = { id: previousThread, path, status: { type: "idle" } };
          if (method === "thread/read") return { thread } as R;
          if (method === "thread/resume") {
            if (writer) throw new CodexRpcRejection("thread " + previousThread + " already has an active writer");
            return { thread } as R;
          }
          assert.equal(method, "thread/turns/list");
          const turn = {
            id: confirmed ? turnId : "unrelated",
            status: confirmed && !terminal ? "interrupted" : "completed",
            completedAt: confirmed && !terminal ? null : 42,
            itemsView: "full",
            items: [{ type: "userMessage", content: [{ type: "text", text: "Same request" }] }],
          };
          const active = { ...turn, id: "newer", status: "inProgress", completedAt: null };
          return { data: newer ? [active, turn] : [turn] } as R;
        };
      }
      const dispatch = () => windows.forEach(window => window.runtime.scheduleAgentWork());
      const pending = () => first.slots.entries(project).find(entry => entry.kind === "queue");
      const launches = () => windows.flatMap(window => window.launched);
      const sends = () => windows.flatMap(window => window.sentTurns);
      dispatch();
      if (scenario === "late interrupted with live writer") {
        await waitFor(() => pending()?.turnRecovery?.reason === queuedRequestMissing, "unknown delivery is reported");
        const window = windows[0];
        const frame = { board: window.subscriptions.get(project).board };
        const routingRetries = window.runtime.routingRetries(frame, window.slots.entries(project), russian);
        assert.equal(visibleRunStatus({ ...frame, routingRetries }, task, false), russian("ui.executor_queued_request_missing"));
        assert.equal(pending()?.turnRequest?.turnId, undefined);
        assert.equal(launches().length, 0);
        updateQueue(entry => { entry.turnRecovery!.attempts = 4; });
        assert.equal(turnRecoveryDue(pending()!, Date.now()), false);
        confirmed = true;
        writeRollout(true);
        assert.equal(turnRecoveryDue(pending()!, Date.now()), true);
        dispatch();
        await waitFor(() => pending()?.turnRecovery?.writerBusy === true, "live writer prevents continuation");
        assert.equal(pending()?.turnRequest?.turnId, turnId);
        assert.equal(launches().length, 0);
        writer = false;
        updateQueue(entry => { entry.turnRecovery!.notBefore = 0; });
        dispatch();
        await waitFor(() => pending()?.turnRecovery?.reason?.includes("queued turn's completion") === true,
          "writer release alone does not confirm interruption");
        const retries = window.runtime.routingRetries(frame, window.slots.entries(project), russian);
        assert.equal(visibleRunStatus({ ...frame, routingRetries: retries }, task, false),
          russian("ui.executor_latest_turn_unconfirmed"));
        assert.equal(launches().length, 0);
        terminal = true;
        newer = true;
        updateQueue(entry => { entry.turnRecovery!.notBefore = 0; });
        dispatch();
        await waitFor(() => pending()?.turnRecovery?.reason?.includes("newer turn") === true,
          "a newer unfinished turn prevents continuation");
        assert.equal(launches().length, 0);
        assert.equal(pending()?.turnRequest?.turnId, turnId);
        newer = false;
        updateQueue(entry => { entry.turnRecovery!.notBefore = 0; });
        dispatch();
      }
      const prepared = () => windows.flatMap(window => window.preparedTurns);
      await waitFor(() => prepared().length === 1, "only one window prepares the request");
      assert.equal(launches().length, 1);
      assert.deepEqual(sends(), scenario === "terminal" ? [] : [previousThread]);
      assert.equal(launches()[0].codexThreadId, previousThread);
      assert.equal(launches()[0].git.worktree, worktree);
      assert.equal(task.revision, originalRevision);
      assert.equal(readFileSync(edit, "utf8"), "executor edit");
      if (scenario === "terminal") {
        assert.equal(prepared()[0].turnId, turnId);
        assert.equal(prepared()[0].recover, true);
      }
      if (scenario === "unsent") {
        assert.equal(launches()[0].requireIdleSavedChat, "confirmed");
        assert.equal(prepared()[0].recover, false);
        assert.equal(windows.reduce((reads, window) => reads + window.recovery.reads, 0), 0);
        assert.equal(pending()?.turnRecovery, undefined);
      }
      task.status = "review";
      windows.forEach(window => window.completion.resolve(undefined));
      await waitFor(() => first.slots.entries(project).every(entry => entry.kind !== "slot"), "executor slot released");
    });
  }
});

test("T-0911 review feedback is delivered once after a lost chat or an unsent checkpoint", async t => {
  for (const scenario of ["lost", "unsent lost", "unsent access", "unsent compatible"]) {
    await t.test(scenario, async () => {
      const project = "project";
      const f = fixture(scenario.endsWith("lost") ? "missing-rollout" : "started", undefined, true);
      const { task } = f;
      task.status = "in_progress";
      task.reviewReturn = task.revision;
      task.history.push({ action: "request-changes", actor: "reviewer", at: new Date().toISOString(), text: "Check both files." });
      Object.assign(task, { handoff: { version: 1, submitted: "a".repeat(40) } });
      task.executorScope = executorScope(task, "executor", previousThread);
      f.access.full = scenario === "unsent access";
      f.slots.defer(project, task.id, { revision: task.revision, reviewReturn: true });
      if (scenario.startsWith("unsent")) {
        runtimeTransaction(f.location(project), entries => {
          const queue = entries.find(entry => matchesQueuedExecutor(entry, task));
          assert.ok(queue);
          queue.turnRequest = { threadId: previousThread, clientId: "pending" };
          queue.turnDispatched = false;
        });
      }
      f.openBoard();
      f.runtime.scheduleAgentWork();
      await waitFor(() => f.sentTurns.length === 1, "review feedback sent");
      const compatible = scenario === "unsent compatible";
      assert.deepEqual(f.sentTurns, [compatible ? previousThread : nextThread]);
      assert.equal(f.preparedTurns.length, 1);
      assert.equal(f.preparedTurns[0].clientId === "pending", compatible);
      assert.equal(f.preparedTurns[0].recover, false);
      assert.equal(f.launched[0].feedback, "Check both files.");
      assert.equal(f.launched[0].universalHistory, undefined);
      assert.equal(f.launched[0].fallbackHistory, undefined);
      task.status = "review";
      f.completion.resolve(undefined);
      await waitFor(() => f.runtime.projectOperations.size === 0, "review slot released");
      assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot" && entry.kind !== "queue"));
      assert.equal(f.sentTurns.length, 1);
    });
  }
});

test("a saved unsent request stays bound to its original chat", async t => {
  for (const scenario of ["busy restart", "busy ordinary queue", "busy manual retry", "missing ordinary queue"]) {
    await t.test(scenario, async () => {
      const project = "project";
      const missing = scenario === "missing ordinary queue";
      const f = fixture(missing ? "missing-rollout" : "started", undefined, true);
      const task = f.task;
      task.status = "in_progress";
      const revision = task.revision;
      const cwd = task.git!.worktree;
      assert.ok(cwd);
      const turnRequest = { threadId: previousThread, clientId: "unsent-client" };
      f.openBoard({ autoMode: true });
      f.slots.defer(project, task.id, {
        revision,
        manualStart: true,
        ...(scenario === "busy restart" ? { restart: { threadId: previousThread, cwd } } : {}),
        ...(scenario === "busy manual retry" ? { manualRetry: { threadId: previousThread, cwd } } : {}),
      });
      const updateQueue = (update: (entry: import("../src/desktop/board-runtime.ts").RuntimeEntry) => void) => {
        runtimeTransaction(f.location(project), entries => update(entries.find(entry => entry.kind === "queue")!));
      };
      updateQueue(entry => {
        entry.turnRequest = turnRequest;
        entry.turnDispatched = false;
        entry.confirmPreviousTurn = true;
        entry.turnRecovery = { attempts: 4, notBefore: Date.now() + 300_000, reason: "Old recovery diagnosis" };
      });
      if (!missing) {
        f.startupFailures.push(Object.assign(new Error("The previous Codex turn is still active."), { code: "CODEX_THREAD_BUSY" }));
      }
      const pending = () => f.slots.entries(project).find(entry => entry.kind === "queue");
      f.runtime.scheduleAgentWork();
      if (missing) {
        await waitFor(() => task.status === "blocked", "unavailable saved chat is reported");
        assert.match(task.blocked!.reason, /no rollout found for thread id/);
        assert.equal(task.codexThreadId, previousThread);
        assert.equal(task.git!.worktree, cwd);
        assert.equal(f.calls.some(call => call.args[0] === "update"), false);
        assert.deepEqual(f.sentTurns, []);
        return;
      }

      await waitFor(() => pending()?.writerRetryAt !== undefined, "busy saved chat stays queued");
      assert.equal(task.status, "in_progress");
      assert.equal(task.revision, revision);
      assert.deepEqual(pending()?.turnRequest, turnRequest);
      assert.equal(pending()?.turnDispatched, false);
      const frame = { board: f.subscriptions.get(project).board };
      const routingRetries = f.runtime.routingRetries(frame, f.slots.entries(project), russian);
      assert.equal(visibleRunStatus({ ...frame, routingRetries }, task, false), "Сохранённый чат Codex занят.");
      assert.deepEqual(f.sentTurns, []);
      updateQueue(entry => { entry.writerRetryAt = 0; });
      f.runtime.scheduleAgentWork();
      await waitFor(() => f.sentTurns.length === 1, "idle saved chat receives the queued request");
      assert.equal(f.launched.length, 2);
      assert.equal(f.launched[1].requireIdleSavedChat, "confirmed");
      assert.equal(f.launched[1].confirmLatestTurn, false);
      assert.equal(f.launched[1].git.worktree, cwd);
      assert.equal(f.preparedTurns[0].clientId, turnRequest.clientId);
      assert.equal(f.preparedTurns[0].recover, false);
      assert.deepEqual(f.sentTurns, [previousThread]);
      assert.equal(task.revision, revision);
      task.status = "review";
      f.retryCompletion.resolve(undefined);
      await waitFor(() => f.slots.entries(project).every(entry => entry.kind !== "slot"), "executor slot released");
      assert.deepEqual(f.sentTurns, [previousThread]);
    });
  }
});

test("automatic continuation after Kimi waits across restart and sends once in the assigned worktree", async () => {
  const project = "project";
  const taskLimits = { executor: 2, reviewer: 1 };
  for (const scenario of ["kimi", "missing", "active"]) {
    const first = fixture("started", undefined, true);
    const { task } = first;
    const cwd = mkdtempSync(join(scratch, "saved worktree-"));
    task.git!.worktree = cwd;
    const edit = join(cwd, "source.txt");
    writeFileSync(edit, "unsubmitted edit");
    task.status = "in_progress";
    if (scenario === "kimi") {
      task.codexThreadId = "session_" + previousThread;
    }
    task.history.push({ at: new Date().toISOString(), actor: "agent", action: "progress", text: "Kimi checkpoint" });
    first.setSlotLimits(taskLimits);
    const releases = Array.from({ length: 2 }, () => first.slots.acquire(project, "executor", taskLimits)!);
    runtimeTransaction(first.location(project), entries => {
      entries.push({
        id: "saved", owner: 0, kind: "queue", task: task.id, revision: task.revision,
        automaticContinuation: true,
        ...(scenario === "missing" ? { newThread: "missing" as const } : {
          confirmPreviousTurn: true,
          restart: { cwd, threadId: task.codexThreadId! },
          turnRecovery: { attempts: 0, notBefore: 0 },
        }),
      });
    });
    const checkWaiting = (f: typeof first) => {
      const frame = { project, board: f.subscriptions.get(project).board };
      const entries = f.slots.entries(project);
      const waitingTasks = f.runtime.waitingTasks(frame, entries, russian);
      const routingRetries = f.runtime.routingRetries(frame, entries, russian);
      for (const compact of [true, false]) {
        assert.equal(visibleRunStatus({ ...frame, waitingTasks, routingRetries }, task, compact),
          russian("ui.waiting_for_an_available_executor_cc0934a8"));
      }
    };
    const reopened = fixture("started", undefined, true, first);
    for (const f of [first, reopened]) {
      f.openBoard({ autoMode: true, taskLimits });
      f.runtime.scheduleAgentWork();
      await wait(20);
      assert.equal(f.recovery.reads, 0);
      assert.equal(f.launched.length, 0);
      checkWaiting(f);
      f.runtime.replyingTasks.add(project + "\0" + task.id);
      checkWaiting(f);
      f.runtime.replyingTasks.clear();
    }
    if (scenario === "active") {
      task.revision++;
      reopened.recovery.reason = "Codex has not confirmed the queued turn's completion.";
    } else {
      reopened.recovery.unavailable = true;
    }
    releases[0]();
    const dispatch = () => reopened.runtime.scheduleAgentWork();
    const pending = () => reopened.slots.entries(project).find(entry => entry.kind === "queue");
    const board = reopened.subscriptions.get(project).board;
    const card = board.tasks[0];
    card.questionAudience = "owner";
    dispatch();
    await wait(30);
    assert.equal(pending()?.turnRecovery?.reason, undefined);
    assert.equal(reopened.launched.length, 0);
    delete card.questionAudience;
    dispatch();
    await waitFor(() => Boolean(pending()?.turnRecovery?.reason), "persist diagnosis");
    checkWaiting(reopened);
    dispatch();
    await wait(30);
    assert.equal(reopened.recovery.reads, scenario === "active" ? 1 : 0);
    assert.equal(turnRecoveryDue(pending()!, Date.now()), false);
    assert.deepEqual(reopened.automationErrors, []);
    assert.equal(reopened.launched.length, 0);
    assert.equal(reopened.slots.entries(project).filter(entry => entry.kind === "slot").length, 1);
    reopened.recovery.reason = "";
    reopened.recovery.unavailable = false;
    runtimeTransaction(first.location(project), entries => {
      entries.find(entry => entry.kind === "queue")!.turnRecovery!.notBefore = 0;
    });
    dispatch();
    await waitFor(() => reopened.sentTurns.length > 0, scenario);
    dispatch();
    releases[1]();
    assert.deepEqual(reopened.sentTurns, [scenario === "active" ? previousThread : nextThread]);
    assert.equal(reopened.launched.length, 1);
    assert.equal(reopened.launched[0].cwd, cwd);
    assert.equal(readFileSync(edit, "utf8"), "unsubmitted edit");
    if (scenario !== "active") {
      assert.match(reopened.launched[0].universalHistory, /Kimi checkpoint/);
    }
    task.status = "review";
    reopened.completion.resolve(undefined);
    await waitFor(() => !reopened.runtime.activeAgents.size, "release executor");
    assert.ok(reopened.slots.entries(project).every(entry => entry.kind !== "slot" && entry.kind !== "queue"));
  }
});

test("legacy Codex recovery after Kimi distinguishes missing, unloaded and busy chats", async () => {
  for (const scenario of ["missing", "unloaded", "busy", "unknown", "wrong ID", "active", "existing file"]) {
    const f = fixture("started", undefined, true);
    const project = "project";
    const { task } = f;
    task.status = "in_progress";
    task.history.push({ at: new Date().toISOString(), actor: "agent", action: "progress", text: "Checkpoint from Kimi" });
    f.openBoard({ autoMode: true });
    runtimeTransaction(f.location(project), entries => {
      entries.push({
        id: "legacy", owner: 0, kind: "queue", task: task.id, revision: task.revision,
        automaticContinuation: true, confirmPreviousTurn: true,
        restart: { cwd: "worktree", threadId: previousThread },
        turnRecovery: { attempts: 4, notBefore: 0, reason: "thread not loaded" },
      });
    });
    const path = join(f.registry, "session.jsonl");
    if (scenario === "existing file") {
      writeFileSync(path, "existing");
    }
    f.recovery.request = async <R>(method: string) => {
      if (method === "thread/read" && scenario === "active") {
        return { thread: { id: previousThread, status: { type: "active" } } } as R;
      }
      if (scenario === "existing file" && method === "thread/read") {
        return { thread: { id: previousThread, path } } as R;
      }
      if (method === "thread/read" || scenario === "existing file" && method === "thread/turns/list") {
        throw new CodexRpcRejection("thread not loaded");
      }
      if (method === "thread/resume") {
        if (scenario === "busy") {
          throw new CodexRpcRejection("thread already has an active writer");
        }
        if (scenario === "unknown") {
          throw new CodexRpcRejection("thread not loaded");
        }
        if (scenario !== "unloaded") {
          const id = scenario === "wrong ID" ? nextThread : previousThread;
          throw new CodexRpcRejection("no rollout found for thread id " + id);
        }
        return { thread: { id: previousThread, status: { type: "idle" } } } as R;
      }
      assert.equal(method, "thread/turns/list");
      return { data: [{ id: "old", status: "completed", completedAt: 42 }] } as R;
    };
    const pending = () => f.slots.entries(project).find(entry => entry.kind === "queue");
    f.runtime.scheduleAgentWork();
    f.runtime.scheduleAgentWork();
    if (scenario === "missing" || scenario === "unloaded") {
      await waitFor(() => f.sentTurns.length > 0, scenario);
      assert.deepEqual(f.sentTurns, [scenario === "missing" ? nextThread : previousThread]);
      assert.equal(f.launched[0].cwd, "worktree");
      if (scenario === "missing") {
        assert.match(f.launched[0].universalHistory, /Checkpoint from Kimi/);
        assert.equal(f.calls.find(call => call.args[0] === "update")?.input.previousCodexThreadId, previousThread);
      }
      task.status = "review";
      f.completion.resolve(undefined);
      await waitFor(() => !pending() && !f.runtime.activeAgents.size, "release executor");
    } else {
      await waitFor(() => f.recovery.reads > 0 && !f.slots.entries(project).some(entry => entry.kind === "slot"), scenario);
      assert.equal(f.launched.length, 0);
      assert.equal(pending()?.restart?.threadId, previousThread);
      assert.ok(pending()?.turnRecovery?.reason);
      assert.equal(turnRecoveryDue(pending()!, Infinity), false);
      const frame = { board: f.subscriptions.get(project).board };
      const retry = f.runtime.routingRetries(frame, f.slots.entries(project), russian)[task.id];
      assert.equal(retry.reason, pending()?.turnRecovery?.reason);
      assert.equal(retry.exhausted, true);
      assert.equal(retry.executorRecovery, "legacy");
      if (scenario === "unknown") {
        const result = await f.runtime.launchTask(project, task.id, undefined, false, undefined, undefined,
          false, false, false, false, { recovery: retry.executorRecovery });
        assert.equal(result.error.code, "CODEX_START_UNCONFIRMED");
        assert.equal(f.launched.length, 0);
      }
    }
    assert.equal(f.recovery.reads, scenario === "unknown" ? 2 : 1);
    assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot"));
  }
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

test("an exhausted manual recovery starts a fresh session when the saved turn stays unconfirmed", async () => {
  const f = fixture("started", undefined, true);
  const project = "project";
  const task = f.task;
  task.status = "in_progress";
  task.history.push({ at: new Date().toISOString(), actor: "agent", action: "progress", text: "Checkpoint before manual retry" });
  f.subscriptions.set(project, { board: { project, tasks: [task], settings: {} }, listeners: [] });
  f.slots.defer(project, task.id, { revision: task.revision, restart: { threadId: previousThread, cwd: "worktree" } });
  const previous = { threadId: previousThread, clientId: "saved-client", turnId: "saved-turn" };
  runtimeTransaction(f.location(project), entries => {
    const checkpoint = entries.find(entry => entry.kind === "queue")!;
    checkpoint.turnRequest = previous;
    checkpoint.confirmPreviousTurn = true;
    checkpoint.turnRecovery = { attempts: 4, notBefore: 0, reason: "Codex has not confirmed the queued turn's completion." };
  });
  f.recovery.reason = "Codex has not confirmed the queued turn's completion.";

  const result = await f.runtime.launchTask(project, task.id, undefined, false, undefined, undefined,
    false, false, false, false, { recovery: previous.clientId });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.recovery.reads, 1);
  assert.equal(f.launched.length, 1);
  assert.equal(f.launched[0].codexThreadId, undefined);
  assert.match(f.launched[0].universalHistory, /Checkpoint before manual retry/);
  assert.equal(f.calls.filter(({ args }) => args[0] === "start").length, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.sentTurns, [nextThread]);
  task.status = "review";
  f.completion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot" && entry.kind !== "queue"));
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
  assert.equal(f.task.blocked?.condition, localization.text("ui.write_probe_recovery_condition", {}, "en"));
  assert.equal(f.task.codexThreadId, previousThread);
  assert.equal(f.task.git?.worktree, "worktree");
  assert.equal(f.slots.entries("project").length, 0);
  assert.equal((await f.runtime.launchTask("project", f.task.id)).error.code, "INVALID_TRANSITION");
  assert.equal(f.launched.length, 1);
  assert.equal(f.runtime.projectOperations.size, 0);
});

test("the dispatcher retries a busy skill read in the same executor chat", async () => {
  const f = fixture("started", undefined, true);
  const project = "project";
  f.task.status = "in_progress";
  f.startupFailures.push(new TaskboardError("BOARD_BUSY", "Could not load the assigned workflow"));
  const result = await f.runtime.launchTask(project, f.task.id, undefined, false, undefined, {}, false, false, false, true);
  assert.equal(result.error?.code, "BOARD_BUSY");
  assert.equal(f.task.status, "in_progress");
  const entries = f.slots.entries(project);
  assert.equal(entries.filter(entry => entry.kind === "slot").length, 0);
  assert.deepEqual(entries.find(entry => entry.kind === "queue")?.restart, { threadId: previousThread, cwd: "worktree" });
  const settings = { autoMode: true, autoQueue: { held: [f.task.id], order: [], paused: false, revision: 1 } };
  f.openBoard(settings);
  assert.equal(entries.find(entry => entry.kind === "queue")?.automaticContinuation, true);
  f.runtime.scheduleAgentWork();
  await wait(50);
  assert.equal(f.launched.length, 1);
  settings.autoQueue.held = [];
  f.runtime.scheduleAgentWork();
  f.runtime.scheduleAgentWork();
  await waitFor(() => f.launched.length === 2, "The queued preflight should retry once");
  assert.equal(f.launched[1].codexThreadId, previousThread);
  f.task.status = "review";
  f.retryCompletion.resolve(undefined);
  await waitFor(() => !f.slots.entries(project).some(entry => entry.kind === "slot" || entry.kind === "queue"), "The retry must release its slot");
  assert.ok(!f.calls.some(call => call.args[0] === "block"));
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

test("Windows tray exit stops only the hung Kimi tree and reserves continuation for reopen", {
  skip: process.platform !== "win32",
}, async t => {
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 90000)"], {
    windowsHide: true,
    stdio: "ignore",
  });
  t.after(() => {
    other.kill();
  });
  for (let cycle = 0; cycle < 8; cycle++) {
    const f = fixture("started", undefined, true);
    await runTrayExit(f, "hung-command", other.pid!);
  }
});

test("Windows tray exit handles early Kimi failure", {
  skip: process.platform !== "win32",
}, async () => {
  for (let cycle = 0; cycle < 2; cycle++) {
    const f = fixture("started", undefined, true);
    await assert.rejects(runTrayExit(f, "missing-command"), /spawn .*missing[.]exe ENOENT/);
    assert.ok(f.task.git?.worktree);
    const dump = join(f.task.git.worktree, "command.json");
    const { parent, url } = JSON.parse(readFileSync(dump, "utf8"));
    assert.throws(() => process.kill(parent, 0), { code: "ESRCH" });
    await assert.rejects(fetch(url), /fetch failed/);
    assert.equal(f.runtime.activeAgents.size, 0);
    assert.equal(f.runtime.projectOperations.size, 0);
    assert.equal(getEventListeners(f.launched[0].signal, "abort").length, 0);
  }
});

async function runTrayExit(f: ReturnType<typeof fixture>, scenario: "hung-command" | "missing-command", other?: number) {
  const root = f.location("project");
  onBoard({ root, directory: join(root, ".tasks"), repository: null }, store => {
    store.create(createTask(f.task.id, { actor: "user", title: f.task.title }));
  });
  const work = mkdtempSync(join(f.registry, "work tree "));
  const dump = join(work, "command.json");
  f.task.git!.worktree = work;
  f.task.status = "in_progress";
  f.task.execution = { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" };
  f.quota.snapshots.push({
    provider: "Kimi", state: "ready", observedAt: Date.now(),
    windows: [{ name: "limit5h", remaining: 1 }],
  });
  f.quota.client = {
    path: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/fake-kimi.mjs", import.meta.url))],
    version: "1.2.3",
    env: { ...process.env, FAKE_KIMI_SCENARIO: scenario, FAKE_KIMI_DUMP: dump },
  };
  f.openBoard({ autoMode: true });
  try {
    const result = await f.runtime.launchTask("project", f.task.id);
    assert.ok(result.ok, JSON.stringify(result.error));
    await waitFor(() => existsSync(dump), "command started");
    const contents = readFileSync(dump, "utf8");
    const { parent, command, url, error } = JSON.parse(contents);
    if (error) {
      throw new Error(error);
    }
    const thread = f.task.codexThreadId;
    assert.ok(thread && kimiSessionPattern.test(thread));
    const close = () => f.runtime.confirmProjectClose({ inTray: true }, [{ project: "project" }], 8000);
    f.closeResponses.push(0, 1);
    assert.equal(await close(), undefined);
    assert.ok(f.slots.busy("project", f.task.id));
    process.kill(parent, 0);
    process.kill(command, 0);
    const release = await close();
    assert.ok(release, JSON.stringify(f.closeDialogs));
    assert.equal(f.closeDialogs.length, 2);
    for (const pid of [command, parent]) {
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    await assert.rejects(fetch(url), /fetch failed/);
    assert.ok(other);
    process.kill(other, 0);
    assert.equal(readFileSync(dump, "utf8"), contents);
    assert.equal(f.task.git!.worktree, work);
    assert.equal(f.task.status, "in_progress");
    assert.equal(f.task.codexThreadId, thread);
    const entries = f.slots.entries("project");
    assert.ok(!entries.some(entry => entry.kind === "slot"));
    const pending = entries.find(entry => matchesQueuedExecutor(entry, f.task));
    assert.ok(pending?.resumeOnReopen);
    assert.equal(pending.restart?.threadId, thread);
    assert.equal(pending.restart?.cwd, work);
    assert.equal(f.runtime.activeAgents.size, 0);
    assert.equal(f.runtime.projectOperations.size, 0);
    assert.equal(getEventListeners(f.launched[0].signal, "abort").length, 0);
    f.runtime.scheduleAgentWork();
    await wait(50);
    assert.equal(f.launched.length, 1);
    release();
  } finally {
    // The command may never publish its PID. Interrupt only this fixture's run.
    const active = f.runtime.activeAgents.get("project\0" + f.task.id);
    if (active) {
      await active.control.interrupt();
      await waitFor(() => !f.runtime.projectOperations.size, "test cleanup");
    }
  }
}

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
  const f = fixture("closing-on-retry", undefined, true);
  f.task.status = "in_progress";
  f.openBoard();
  assert.equal((await f.runtime.launchTask("project", f.task.id)).ok, true);
  f.completion.resolve(undefined);
  await waitFor(() => f.launched.length === 2, "follow-up entered provider launch");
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

test("confirmed close reports only stalled operations and permits retry", async () => {
  const f = fixture("started");
  const owner = { window: {} };
  const tabs = [{ project: "project" }];
  const unrelated = f.runtime.beginOperation("other", "Other manager");
  for (let cycle = 0; cycle < 2; cycle++) {
    const stalled = f.runtime.beginOperation("project", "Executor · T-0001");
    const ready = f.runtime.beginOperation("project", "Manager");
    ready.controller.signal.addEventListener("abort", ready.finish, { once: true });
    const fallback = setTimeout(stalled.finish, 500);
    try {
      assert.equal(await f.runtime.confirmProjectClose(owner, tabs, 10), undefined);
    } finally {
      clearTimeout(fallback);
    }
    assert.equal(f.closeDialogs.at(-1)?.detail, "project · Executor · T-0001");
    assert.equal(f.runtime.closingProjects.size, 0);
    stalled.finish();
    const release = await f.runtime.confirmProjectClose(owner, tabs);
    assert.ok(release);
    release();
    assert.equal(unrelated.controller.signal.aborted, false);
  }
  unrelated.finish();
  assert.equal(f.runtime.projectOperations.size, 0);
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

test("a saved MCP timeout respects delay and quota across restart and cannot launch a third time", async () => {
  const project = "project";
  const method = "mcpServerStatus/list";
  const details = { method, stage: "request", code: preflightTimeoutCode, reason: "executor startup deadline expired", attempt: 1 };
  const timeout = (ms: number) => Object.assign(
    new Error(`Codex startup exceeded 60 seconds while waiting for ${method} (${ms} ms in this request).`),
    { code: preflightTimeoutCode, afterLink: true, details },
  );
  for (const failAgain of [true, false]) {
    const first = fixture("started", undefined, true);
    first.task.status = "in_progress";
    first.task.codexThreadId = undefined;
    first.openBoard({ autoMode: false });
    const initial = timeout(12000);
    first.startupFailures.push(initial);
    deferExecutor(first.location(project), first.task.id, {
      revision: first.task.revision,
      manualStart: true,
      earlyLaunch: { cwd: first.task.git!.worktree! },
    });
    const started = Date.now();
    first.runtime.scheduleAgentWork();
    await waitFor(() => first.slots.entries(project).some(row => row.writeProbeRetry) &&
      first.slots.entries(project).every(row => row.kind !== "slot"), "MCP timeout releases the slot");
    assert.equal(first.launched.length, 1);
    assert.deepEqual(first.sentTurns, []);
    const retry = fixture("started", undefined, true, { registry: first.registry, task: structuredClone(first.task) });
    retry.openBoard({ autoMode: false });
    const pending = retry.slots.entries(project).find(row => row.kind === "queue");
    assert.ok(pending?.writeProbeRetry);
    assert.ok(pending.writeProbeRetry.notBefore >= started + 5000);
    assert.equal(pending.writeProbeRetry.firstTimeout, initial.message);
    const dispatch = async () => {
      retry.runtime.scheduleAgentWork();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(retry.automationErrors, []);
    };
    await dispatch();
    assert.equal(retry.launched.length, 0);
    runtimeTransaction(retry.location(project), rows => {
      rows.find(row => row.id === pending.id)!.writeProbeRetry!.notBefore = 0;
    });
    retry.quota.now = Date.now();
    await dispatch();
    assert.equal(retry.launched.length, 0);
    assert.ok(!retry.slots.entries(project).some(row => row.kind === "slot"));
    const second = timeout(6400);
    if (failAgain) {
      retry.startupFailures.push(second);
    }
    retry.quota.snapshots.push({
      provider: "Codex", state: "ready", windows: [{ name: "weekly", remaining: 40 }], observedAt: retry.quota.now,
    });
    await dispatch();
    assert.equal(retry.launched.length, 1);
    assert.equal(retry.launched[0].codexThreadId, nextThread);
    assert.equal(Boolean(retry.launched[0].fullAccess), false);
    if (failAgain) {
      assert.equal(retry.task.status, "blocked");
      assert.equal(retry.task.blocked?.retryExecutor, true);
      assert.equal(retry.task.blocked?.reason, initial.message + "\n" + second.message);
      assert.deepEqual(retry.sentTurns, []);
    } else {
      assert.deepEqual(retry.sentTurns, [nextThread]);
      retry.task.status = "review";
      retry.completion.resolve(undefined);
    }
    await dispatch();
    assert.equal(retry.launched.length, 1);
    assert.equal(retry.runtime.activeAgents.size, 0);
    const reopened = fixture("started", undefined, true, { registry: retry.registry, task: structuredClone(retry.task) });
    reopened.openBoard({ autoMode: true });
    reopened.runtime.scheduleAgentWork();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reopened.launched.length, 0);
    assert.ok(!reopened.slots.entries(project).some(row => row.kind === "queue" || row.kind === "slot"));
  }
});

test("a preflight timeout releases the slot and the dispatcher retries exactly once", async () => {
  const project = "project";
  const probe = "Codex write probe timed out after 15 seconds.";
  const history = "Codex startup exceeded 60 seconds while waiting for thread/turns/list (3405 ms in this request).";
  for (const [method, afterLink, secondFailure] of [
    ["initialize", false, undefined],
    ["command/exec", false, probe],
    ["mcpServerStatus/list", true, undefined],
    ["mcpServerStatus/list", true, probe],
    ["mcpServerStatus/list", true, history],
  ] as const) {
    const first = "Codex startup exceeded 60 seconds while waiting for " + method + " (18001 ms in this request).";
    const f = fixture("started", undefined, true);
    f.task.status = "in_progress";
    f.subscriptions.set(project, { board: { project, tasks: [f.task], settings: { autoMode: false } },
      listeners: [], tabs: [], reviewerRuns: new Map() });
    const details = method === "mcpServerStatus/list"
      ? { method, reason: "executor startup deadline expired", attempt: 1 } : undefined;
    f.startupFailures.push(Object.assign(new Error(first), { code: preflightTimeoutCode, afterLink, details }));
    if (secondFailure) {
      f.startupFailures.push(Object.assign(new Error(secondFailure), {
        code: secondFailure === history ? preflightTimeoutCode : writeProbeTimeoutCode,
        afterLink: secondFailure === history,
      }));
    }
    if (afterLink) {
      f.task.codexThreadId = undefined;
      assert.ok(f.task.git?.worktree);
      deferExecutor(f.location(project), f.task.id, {
        revision: f.task.revision,
        manualStart: true,
        earlyLaunch: { cwd: f.task.git.worktree },
      });
      f.runtime.scheduleAgentWork();
      await waitFor(() => f.slots.entries(project).some(entry => entry.writeProbeRetry) &&
        f.slots.entries(project).every(entry => entry.kind !== "slot"), "The linked launch releases its slot");
    } else {
      assert.equal((await f.runtime.launchTask(project, f.task.id)).ok, true);
    }
    const entries = f.slots.entries(project);
    const pending = entries.find(entry => entry.kind === "queue");
    assert.ok(pending?.writeProbeRetry);
    assert.equal(pending.writeProbeRetry.firstTimeout, first);
    assert.deepEqual(pending.writeProbeRetry.providerDiscovery, details);
    if (afterLink) {
      assert.equal(pending.turnRequest?.threadId, nextThread);
      assert.equal(pending.turnDispatched, false);
    } else {
      assert.equal(pending.turnRequest, undefined);
    }
    assert.ok(pending.writeProbeRetry.notBefore > Date.now());
    assert.equal(entries.filter(entry => entry.kind === "slot").length, 0);
    runtimeTransaction(f.location(project), rows => {
      const retry = rows.find(row => row.id === pending.id)?.writeProbeRetry;
      assert.ok(retry);
      retry.notBefore = 0;
    });
    f.runtime.scheduleAgentWork();
    f.runtime.scheduleAgentWork();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.automationErrors, []);
    assert.equal(f.launched.length, 2);
    assert.equal(f.launched[1].codexThreadId, afterLink ? nextThread : previousThread);
    if (secondFailure) {
      assert.equal(f.task.status, "blocked");
      assert.equal(f.task.blocked?.reason, first + "\n" + secondFailure);
      assert.deepEqual(f.calls.findLast(call => call.args[0] === "block")?.input.providerDiscovery, details);
      assert.deepEqual(f.sentTurns, []);
    } else {
      assert.deepEqual(f.sentTurns, [afterLink ? nextThread : previousThread]);
      assert.equal(f.runtime.activeAgents.size, 1);
      assert.equal(f.slots.entries(project).filter(row => row.kind === "slot").length, 1);
      f.task.status = "review";
      f.retryCompletion.resolve(undefined);
    }
    f.runtime.scheduleAgentWork();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launched.length, 2);
    assert.equal(f.runtime.activeAgents.size, 0);
    assert.ok(!f.slots.entries(project).some(row => row.kind === "queue" || row.kind === "slot"));
  }
});

test("the first writer refusal queues the same chat and only resumes after history is confirmed", async () => {
  const f = fixture("started", undefined, true);
  const project = "project";
  f.task.status = "in_progress";
  const settings = { autoMode: true, autoQueue: { paused: false, held: [] as string[], order: [], revision: 12 } };
  f.subscriptions.set(project, { board: { project, tasks: [f.task], settings }, listeners: [], tabs: [], reviewerRuns: new Map() });
  f.startupFailures.push(Object.assign(new Error("Chat has an active writer"), { code: "CODEX_THREAD_BUSY" }));
  let completedAt: number | null = null;
  const reads: object[] = [];
  f.recovery.resumedRequest = async <R>(method: string, params: object) => {
    reads.push({ method, params });
    return { data: [{ id: "latest", status: "completed", completedAt, itemsView: "notLoaded" }] } as R;
  };
  const latest = {
    method: "thread/turns/list",
    params: { threadId: previousThread, sortDirection: "desc", limit: 1, itemsView: "notLoaded" },
  };
  const pending = () => f.slots.entries(project).find(entry => entry.kind === "queue");
  const makeDue = () => runtimeTransaction(f.location(project), entries => {
    entries.find(entry => entry.kind === "queue")!.writerRetryAt = 0;
  });
  const tick = async () => {
    f.runtime.scheduleAgentWork();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.automationErrors, []);
  };
  const assertReopenedStatus = async (expected: string) => {
    const releaseClose = await f.runtime.confirmProjectClose(undefined, [{ project }]);
    releaseClose();
    const reopened = fixture("started", undefined, true, f);
    for (const autoMode of [false, true]) {
      reopened.openBoard({ autoMode });
      const frame = { project, board: reopened.subscriptions.get(project).board };
      const entries = reopened.slots.entries(project);
      assert.equal(entries.filter(entry => entry.kind === "queue" && entry.task === f.task.id).length, 1);
      const routingRetries = reopened.runtime.routingRetries(frame, entries, russian);
      const waitingTasks = reopened.runtime.waitingTasks(frame, entries, russian);
      assert.ok(waitingTasks.includes(f.task.id));
      for (const compactQueue of [false, true]) {
        assert.equal(visibleRunStatus({ ...frame, routingRetries, waitingTasks }, f.task, compactQueue), expected);
      }
    }
  };
  assert.equal((await f.runtime.launchTask(project, f.task.id)).ok, true);
  assert.equal(f.task.status, "in_progress");
  assert.deepEqual(pending()?.restart, { threadId: previousThread, cwd: "worktree" });
  assert.ok(pending()!.writerRetryAt! > Date.now());
  assert.equal(pending()?.turnRequest, undefined);
  await assertReopenedStatus("Сохранённый чат Codex занят.");
  assert.deepEqual(reads, []);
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
  assert.equal(pending()?.writerRetryReason, "CODEX_START_UNCONFIRMED");
  await assertReopenedStatus("Ожидает свободного исполнителя");
  assert.deepEqual(reads, [latest]);
  assert.equal(f.preparedTurns.length, 0);
  runtimeTransaction(f.location(project), entries => {
    delete entries.find(entry => entry.kind === "queue")!.writerRetryReason;
  });
  await assertReopenedStatus("Ожидает свободного исполнителя");
  completedAt = 123;
  makeDue();
  await tick();
  assert.deepEqual(reads, [latest, latest]);
  assert.equal(f.launched.length, 3);
  assert.equal(f.launched[2].codexThreadId, previousThread);
  assert.equal(f.launched[2].confirmLatestTurn, true);
  assert.equal(pending(), undefined);
  f.task.status = "review";
  f.finalCompletion.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runtime.activeAgents.size, 0);
});

for (const reason of [
  "Kimi did not load ai_taskboard tools",
  "Kimi connected 18 of 19 ai_taskboard tools. Check /mcp and retry.",
]) {
  test("Kimi startup blocks with retry and keeps the previous chat: " + reason, async () => {
    const f = fixture("started", undefined, true);
    f.task.status = "in_progress";
    f.startupFailures.push(new TaskboardError("KIMI_MCP_UNAVAILABLE", reason));
    await f.runtime.launchTask("project", f.task.id, undefined, false, undefined, {}, false, false, false, true);
    assert.equal(f.task.status, "blocked");
    assert.equal(f.task.blocked?.reason, reason);
    assert.equal(f.task.blocked?.retryExecutor, true);
    assert.equal(f.task.codexThreadId, previousThread);
  });
}

test("saved review feedback survives a pending or failed follow-up launch", async () => {
  for (const outcome of ["busy", "failed"] as const) {
    const f = fixture(outcome, undefined, true);
    f.openBoard();
    const result = await f.runtime.launchTask("project", f.task.id, { input: { revision: f.task.revision, reason: "Keep board images loaded" } });
    assert.equal(result.ok, true);
    assert.equal(result.data.status, "in_progress");
    if (outcome === "failed") {
      await waitFor(() => f.task.status === "blocked", "the dispatcher records the saved failure");
      assert.equal(f.task.blocked?.reason, "Provider disconnected");
    } else {
      assert.ok(f.slots.entries("project").some(entry => entry.reviewReturn && entry.writerRetryAt !== undefined));
      assert.equal(f.task.status, "in_progress");
    }
    assert.equal(f.task.history.findLast(event => event.action === "request-changes")?.text, "Keep board images loaded");
    assert.equal(f.launched.length, 1);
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
  assert.equal(f.launched[0].execution.provider, "codex");
  assert.equal(f.launched[0].execution.model, "gpt-6.2-sol");
  assert.equal(f.launched[0].execution.effort, "medium");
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

test("a review return cannot start a third time after two timeouts across restarts", async () => {
  const project = "project";
  for (const firstSent of [true, false]) {
    const first = fixture("started", undefined, true);
    const { task } = first;
    task.status = "in_progress";
    task.reviewReturn = task.revision;
    first.slots.defer(project, task.id, { revision: task.revision, reviewReturn: true });
    const pending = () => first.slots.entries(project).find(entry => matchesQueuedExecutor(entry, task));
    const makeDue = () => runtimeTransaction(first.location(project), entries => {
      const entry = entries.find(row => matchesQueuedExecutor(row, task));
      assert.ok(entry?.writeProbeRetry);
      entry.writeProbeRetry.notBefore = 0;
      if (entry.turnRecovery) {
        entry.turnRecovery.notBefore = 0;
      }
    });
    const timeout = (sent: boolean) => Object.assign(new Error("Codex start timed out"), {
      code: sent ? "CODEX_START_UNCONFIRMED" : "CODEX_START_TIMEOUT",
      afterLink: true,
      startTimeout: sent,
    });
    first.startupFailures.push(timeout(firstSent));
    first.openBoard();
    first.runtime.scheduleAgentWork();
    await waitFor(() => Boolean(pending()?.writeProbeRetry) && !first.runtime.projectOperations.size, "first timeout");
    first.subscriptions.clear();
    const original = pending()?.turnRequest;
    assert.ok(original);
    assert.equal(pending()?.turnDispatched, firstSent);

    const retry = fixture("started", undefined, true, first);
    retry.recovery.verdict = "without-execution";
    retry.startupFailures.push(timeout(true));
    makeDue();
    retry.openBoard();
    retry.runtime.scheduleAgentWork();
    await waitFor(() => retry.sentTurns.length === 1 && !retry.runtime.projectOperations.size, "retry timed out");
    retry.subscriptions.clear();
    assert.equal(retry.recovery.reads, firstSent ? 1 : 0);
    assert.equal(retry.launched.length, 1);
    const second = pending()?.turnRequest;
    assert.ok(second);
    if (firstSent) {
      assert.notEqual(second.clientId, original.clientId);
    } else {
      assert.equal(second.clientId, original.clientId);
    }
    assert.equal(pending()?.turnDispatched, true);

    const reopened = fixture("started", undefined, true, first);
    reopened.recovery.reason = "History unavailable";
    makeDue();
    reopened.openBoard();
    reopened.runtime.scheduleAgentWork();
    await waitFor(() => reopened.recovery.reads === 1 && !reopened.runtime.projectOperations.size, "history unavailable");
    assert.deepEqual(pending()?.turnRequest, second);
    assert.equal(reopened.launched.length, 0);
    assert.equal(task.status, "in_progress");
    reopened.recovery.reason = "";
    reopened.recovery.verdict = "without-execution";
    makeDue();
    reopened.runtime.scheduleAgentWork();
    await waitFor(() => task.status === "blocked" || reopened.launched.length > 0, "settled second timeout");
    assert.equal(reopened.recovery.reads, 2);
    assert.equal(reopened.launched.length, 0);
    assert.equal(task.status, "blocked");
    assert.equal(task.blocked?.retryExecutor, true);
    assert.match(task.blocked?.reason ?? "", /Codex start timed out/);
    assert.ok(reopened.slots.entries(project).every(entry => entry.kind !== "queue" && entry.kind !== "slot"));
  }
});

test("missing rollout and start timeout preserve the non-Git queue across restart", async () => {
  const project = "project";
  for (const outcome of ["retry", "exhaust", "stop", "unknown", "active", "unused"] as const) {
    const first = fixture("missing-rollout", undefined, true);
    const { task } = first;
    delete task.git;
    task.status = "in_progress";
    const cwd = first.location(project);
    first.slots.defer(project, task.id, { revision: task.revision, restart: { cwd, threadId: previousThread } });
    const sent = outcome !== "retry" && outcome !== "exhaust";
    const timeout = () => Object.assign(new Error("Codex did not start the task in time."), {
      code: sent ? "CODEX_START_UNCONFIRMED" : "CODEX_START_TIMEOUT", afterLink: true, startTimeout: sent,
    });
    first.startupFailures.push(timeout());
    first.openBoard();
    const startedAt = Date.now();
    first.runtime.scheduleAgentWork();
    const pending = () => first.slots.entries(project).find(entry => entry.kind === "queue");
    await waitFor(() => first.launched.length === 1 && !first.runtime.projectOperations.size, "timeout releases slot");
    assert.equal(task.codexThreadId, nextThread);
    assert.equal(pending()?.writeProbeRetry?.cwd, cwd);
    assert.equal(pending()?.turnDispatched, sent);
    assert.ok(pending()!.writeProbeRetry!.notBefore >= startedAt + 5_000, outcome);
    const reference = pending()!.turnRequest!;
    assert.equal(reference.threadId, nextThread);
    assert.deepEqual(first.sentTurns, sent ? [nextThread] : []);
    first.subscriptions.clear();

    const f = fixture(outcome === "active" ? "recovered" : "started", undefined, true, first);
    f.openBoard();
    const frame = { project, board: f.subscriptions.get(project).board };
    const due = () => runtimeTransaction(cwd, entries => {
      const queue = entries.find(entry => entry.kind === "queue")!;
      queue.writeProbeRetry!.notBefore = 0;
      if (queue.turnRecovery) {
        queue.turnRecovery.notBefore = 0;
      }
    });
    if (!sent) {
      const waitingTasks = f.runtime.waitingTasks(frame, f.slots.entries(project), russian);
      assert.equal(visibleRunStatus({ waitingTasks }, task, false), russian("ui.waiting_for_an_available_executor_cc0934a8"));
      if (outcome === "exhaust") {
        f.startupFailures.push(timeout());
      }
    } else {
      f.recovery.request = async <T>(method: string) => {
        if (outcome !== "active" && outcome !== "unused") {
          throw new Error("History unavailable");
        }
        if (method === "thread/read") {
          return { thread: { id: nextThread } } as T;
        }
        assert.equal(method, "thread/turns/list");
        const state = outcome === "active" ? { status: "inProgress" } : { status: "failed", completedAt: 1 };
        return { data: [{ id: "existing", ...state, items: [
          { type: "userMessage", clientId: reference.clientId },
        ] }], nextCursor: null } as T;
      };
    }
    due();
    f.runtime.scheduleAgentWork();
    f.runtime.scheduleAgentWork();
    if (outcome === "unknown" || outcome === "stop") {
      const attempts = outcome === "stop" ? 1 : 4;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        if (attempt > 1) {
          due();
          f.runtime.scheduleAgentWork();
        }
        await waitFor(() => f.recovery.reads === attempt && !f.runtime.projectOperations.size, "one history check");
        assert.deepEqual(pending()?.turnRequest, reference);
        assert.equal(pending()?.turnRecovery?.attempts, attempt);
      }
      if (outcome === "unknown") {
        const retry = f.runtime.routingRetries(frame, f.slots.entries(project), russian)[task.id];
        assert.equal(retry.exhausted, true);
        assert.ok(retry.reason.includes(russian("ui.executor_turn_unconfirmed")));
        due();
      } else {
        assert.ok((await f.runtime.stopChat(project, task.id)).ok);
        assert.equal(task.status, "blocked");
      }
      f.runtime.scheduleAgentWork();
      await wait(50);
      assert.equal(f.recovery.reads, attempts);
      if (outcome === "unknown") {
        const result = await f.runtime.launchTask(project, task.id, undefined, false, undefined, undefined,
          false, false, false, false, { recovery: reference.clientId });
        assert.equal(result.error.code, "CODEX_START_UNCONFIRMED");
        assert.equal(f.recovery.reads, attempts + 1);
        assert.deepEqual(pending()?.turnRequest, reference);
      }
      assert.equal(f.launched.length, 0);
    } else {
      await waitFor(() => f.runtime.activeAgents.size > 0 || task.status === "blocked", "retry or recovery");
      assert.equal(f.launched.length, 1, outcome);
      assert.equal(f.launched[0].cwd, cwd);
      if (outcome === "unused") {
        assert.notEqual(f.preparedTurns[0].clientId, reference.clientId);
      } else {
        assert.equal(f.preparedTurns[0].clientId, reference.clientId);
      }
      assert.deepEqual(f.sentTurns, outcome === "retry" || outcome === "unused" ? [nextThread] : []);
      if (outcome === "exhaust") {
        assert.equal(task.status, "blocked");
      } else {
        assert.ok(f.runtime.runningTasks.has(project + "\0" + task.id));
        if (outcome === "active") {
          assert.equal(f.preparedTurns[0].turnId, "existing");
          assert.equal(f.preparedTurns[0].recover, true);
        }
        task.status = "review";
        f.completion.resolve(undefined);
      }
      await waitFor(() => !f.runtime.projectOperations.size, "release executor");
    }
    assert.ok(f.slots.entries(project).every(entry => entry.kind !== "slot"));
    assert.deepEqual(f.automationErrors, []);
  }
});

test("quota retry permits one replacement of a missing non-Git chat", async t => {
  for (const scenario of ["unsent", "settled", "second loss", "unknown", "stop"]) {
    await t.test(scenario, async () => {
      const project = "project";
      const first = fixture("started", undefined, true);
      const { task } = first;
      delete task.git;
      delete task.codexThreadId;
      task.status = "in_progress";
      const cwd = first.location(project);
      task.workingDirectory = cwd;
      const edit = join(cwd, "partial.txt");
      writeFileSync(edit, "saved");
      first.slots.defer(project, task.id, { revision: task.revision, earlyLaunch: { cwd } });
      const pending = () => first.slots.entries(project).find(entry => entry.kind === "queue");
      const interruptBeforeSend = async (f: typeof first) => {
        f.openBoard({ autoMode: true });
        f.quota.now = Date.now();
        f.quota.snapshots.push({
          provider: "Codex", state: "ready", windows: [{ name: "weekly", remaining: 40 }], observedAt: f.quota.now,
        });
        f.quota.afterLink = async () => {
          f.quota.now = f.quota.snapshots[0].observedAt! + 60_000;
        };
        f.runtime.scheduleAgentWork();
        await waitFor(() => f.launched.length === 1 && !f.runtime.projectOperations.size, "quota releases the slot");
        f.subscriptions.clear();
        assert.deepEqual(f.sentTurns, []);
        assert.equal(pending()?.quotaPaused, true);
        assert.equal(pending()?.turnDispatched, false);
      };
      await interruptBeforeSend(first);
      const original = pending()!.turnRequest!;
      assert.equal(original.threadId, nextThread);
      task.revision++;
      task.history.push({ at: new Date().toISOString(), actor: "user", action: "update", text: "Keep partial.txt" });
      if (scenario === "second loss") {
        await interruptBeforeSend(fixture("missing-rollout", undefined, true, first));
        assert.equal(task.codexThreadId, previousThread);
      }
      const f = fixture("missing-rollout", undefined, true, first);
      f.openBoard({ autoMode: true });
      if (scenario === "stop") {
        await f.runtime.stopChat(project, task.id);
      }
      if (scenario === "settled") {
        runtimeTransaction(cwd, entries => {
          const queue = entries.find(entry => entry.kind === "queue")!;
          delete queue.turnRequest;
          delete queue.turnDispatched;
        });
      }
      if (scenario === "unknown") {
        runtimeTransaction(cwd, entries => {
          const queue = entries.find(entry => entry.kind === "queue")!;
          queue.automaticContinuation = true;
          queue.turnDispatched = true;
          queue.confirmPreviousTurn = true;
          queue.restart = { cwd, threadId: nextThread };
        });
        f.recovery.request = async () => {
          throw new CodexRpcRejection("no rollout found for thread id " + nextThread);
        };
      }
      f.runtime.scheduleAgentWork();
      f.runtime.scheduleAgentWork();
      if (scenario === "unknown") {
        await waitFor(() => Boolean(pending()?.turnRecovery?.attempts), "scheduled history check");
        assert.ok(pending()!.turnRecovery!.notBefore > Date.now());
        assert.deepEqual(pending()?.turnRequest, original);
        const frame = { project, board: f.subscriptions.get(project).board };
        const routingRetries = f.runtime.routingRetries(frame, f.slots.entries(project), russian);
        const status = visibleRunStatus({ ...frame, routingRetries }, task, false);
        assert.ok(status.includes(russian("ui.executor_turn_unconfirmed")));
        assert.match(status, /no rollout found/);
        assert.deepEqual(f.launched, []);
      } else if (scenario === "unsent" || scenario === "settled") {
        await waitFor(() => f.sentTurns.length > 0 || task.status === "blocked", "replacement");
        assert.deepEqual(f.sentTurns, [previousThread]);
        assert.notEqual(f.preparedTurns[0].clientId, original.clientId);
        assert.match(f.launched[0].fallbackHistory, /Keep partial.txt/);
        assert.equal(f.launched[0].cwd, cwd);
        task.status = "review";
        f.completion.resolve(undefined);
        await waitFor(() => !f.runtime.projectOperations.size, "released replacement");
      } else {
        await waitFor(() => task.status === "blocked", "stop or exhausted replacement");
        assert.deepEqual(f.sentTurns, []);
      }
      assert.equal(readFileSync(edit, "utf8"), "saved");
    });
  }
});

test("a restart without a pending turn replaces a missing rollout once in the edited worktree", async () => {
  const first = fixture("missing-rollout", undefined, true);
  const { task } = first;
  const cwd = mkdtempSync(join(scratch, "edited worktree-"));
  const edit = join(cwd, "local.txt");
  writeFileSync(edit, "local edit");
  task.git!.worktree = cwd;
  task.status = "in_progress";
  task.history.push({ at: new Date().toISOString(), actor: "agent", action: "progress", text: "Completed step one" });
  first.slots.defer("project", task.id, {
    revision: task.revision,
    restart: { cwd, threadId: previousThread },
  });
  const f = fixture("missing-rollout", undefined, true, first);
  f.openBoard();
  f.quota.now = Date.now();
  f.runtime.scheduleAgentWork();
  await wait(50);
  assert.equal(f.launched.length, 0);
  assert.ok(!f.slots.entries("project").some(entry => entry.kind === "slot"));
  task.revision++;
  task.history.push({ at: new Date().toISOString(), actor: "user", action: "update", text: "Latest instructions" });
  f.quota.snapshots.push({
    provider: "Codex", state: "ready", windows: [{ name: "weekly", remaining: 40 }], observedAt: f.quota.now,
  });
  f.quota.afterLink = async () => {
    const queued = f.slots.entries("project").find(entry => matchesQueuedExecutor(entry, task));
    assert.equal(queued?.restart?.threadId, nextThread);
    assert.equal(queued?.turnRequest?.threadId, nextThread);
  };
  f.runtime.scheduleAgentWork();
  await waitFor(() => f.sentTurns.length > 0 || task.status === "blocked", "restart settled");
  assert.deepEqual(f.sentTurns, [nextThread]);
  assert.equal(f.launched[0].cwd, cwd);
  assert.match(f.launched[0].fallbackHistory, /Completed step one/);
  assert.match(f.launched[0].fallbackHistory, /Latest instructions/);
  assert.equal(f.launched[0].revision, task.revision - 1);
  assert.equal(readFileSync(edit, "utf8"), "local edit");
  assert.equal(task.codexThreadId, nextThread);
  task.status = "review";
  f.completion.resolve(undefined);
  await waitFor(() => f.runtime.projectOperations.size === 0, "restart released its slot");
  assert.ok(f.slots.entries("project").every(entry => entry.kind !== "queue" && entry.kind !== "slot"));
});

test("stopping a restart before quota returns cancels missing rollout recovery", async () => {
  const f = fixture("missing-rollout", undefined, true);
  f.task.status = "in_progress";
  f.slots.defer("project", f.task.id, {
    revision: f.task.revision,
    restart: { cwd: "worktree", threadId: previousThread },
  });
  f.openBoard();
  f.quota.now = Date.now();
  f.runtime.scheduleAgentWork();
  await wait(50);
  assert.ok((await f.runtime.stopChat("project", f.task.id)).ok);
  f.quota.snapshots.push({
    provider: "Codex", state: "ready", windows: [{ name: "weekly", remaining: 40 }], observedAt: f.quota.now,
  });
  f.runtime.scheduleAgentWork();
  await wait(50);
  assert.equal(f.task.status, "blocked");
  assert.equal(f.task.codexThreadId, previousThread);
  assert.equal(f.launched.length, 0);
  assert.ok(f.slots.entries("project").every(entry => entry.kind !== "queue" && entry.kind !== "slot"));
});

test("retrying a missing executor chat records the previous chat ID and keeps the worktree", async () => {
  const f = fixture("missing-rollout", undefined, true);
  f.task.status = "blocked";
  f.task.blocked = { reason: "no rollout found for thread id " + previousThread, condition: "Resume the task.", retryExecutor: true };
  const revision = f.task.revision;
  const limits = { executor: 1, reviewer: 1 };
  f.openBoard({ taskLimits: limits });
  f.setSlotLimits(limits);
  f.runtime.scheduleAgentWork();
  await wait(20);
  assert.equal(f.task.status, "blocked");
  assert.equal(f.launched.length, 0);
  assert.equal(f.slots.entries("project").some(entry => entry.kind === "queue"), false);
  const checkRejectedStart = async () => {
    const entries = structuredClone(f.slots.entries("project"));
    const stale = await f.runtime.launchManagerTask("project", f.task.id, revision - 1, true);
    assert.equal(stale.error.code, "REVISION_CONFLICT");
    const rejected = await f.runtime.launchManagerTask("project", f.task.id, revision, true);
    assert.equal(rejected.error.code, "INVALID_INPUT");
    assert.ok(rejected.error.message.includes(`task_start(${JSON.stringify({ id: f.task.id, revision })})`));
    assert.deepEqual(f.slots.entries("project"), entries);
    assert.equal(f.task.revision, revision);
    assert.equal(f.task.status, "blocked");
    assert.equal(f.task.git?.worktree, "worktree");
    assert.equal(f.task.codexThreadId, previousThread);
    assert.equal(f.launched.length, 0);
  };
  const occupied = f.slots.acquire("project", "executor", limits)!;
  try {
    await checkRejectedStart();
    assert.equal((await f.runtime.launchTask("project", f.task.id, undefined, false, revision)).error.code, "EXECUTOR_LIMIT");
  } finally {
    occupied();
  }
  await checkRejectedStart();
  assert.equal((await f.runtime.launchTask("project", f.task.id, undefined, false, revision - 1)).error.code, "REVISION_CONFLICT");
  assert.equal(f.task.status, "blocked");
  assert.equal(f.launched.length, 0);
  const result = await f.runtime.launchManagerTask("project", f.task.id, revision);
  assert.equal(result.ok, true);
  assert.equal(result.data.status, "in_progress");
  assert.equal(result.data.queued, true);
  await waitFor(() => f.sentTurns.length > 0, "the manager retry dispatched a turn");
  assert.equal(f.launched[0].codexThreadId, previousThread);
  assert.equal(f.launched[0].git.worktree, "worktree");
  assert.equal(f.task.codexThreadId, nextThread);
  assert.match(f.task.history.at(-1)?.text ?? "", new RegExp("`" + previousThread + "`"));
  assert.doesNotMatch(f.task.history.at(-1)?.text ?? "", /codex:\/\//);
  f.task.status = "review";
  f.completion.resolve(undefined);
  await waitFor(() => f.runtime.projectOperations.size === 0, "the retry released the slot");
  f.runtime.scheduleAgentWork();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 1);
  assert.deepEqual(f.sentTurns, [nextThread]);
  assert.ok(f.slots.entries("project").every(entry => entry.kind !== "queue" && entry.kind !== "slot"));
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


test("a pending acceptance allows its executor repair but rejects another context", async () => {
  const f = fixture("started");
  f.task.acceptanceRepair = { phase: "queued", targetHead: "a".repeat(40), attempts: 0, message: "fix: integrate" };
  const repaired = await f.runtime.launchTask("project", f.task.id, undefined, false, f.task.revision, {}, false, true);
  assert.equal(repaired.ok, true);
  assert.equal(f.task.acceptanceRepair.phase, "running");
  assert.equal(f.calls.filter(call => call.args[0] === "start").length, 1);
  f.completion.resolve(undefined);
  await waitFor(() => f.runtime.projectOperations.size === 0, "acceptance repair released its executor");
  const result = await f.runtime.launchTask("project", f.task.id, undefined, false, f.task.revision, {}, false, false);
  assert.equal(result.error.code, "ACCEPTANCE_PENDING");
  assert.equal(f.calls.filter(call => call.args[0] === "start").length, 1);
});
