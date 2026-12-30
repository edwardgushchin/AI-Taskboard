import { writeBlocker } from "./write-plan.ts";
import { inspectReviewQueue } from "./acceptance.ts";
import { autoQueuePaused, earliestOpenRelease, releaseWait } from "./auto-queue.ts";
import { unfinishedDependencies } from "./dependencies.ts";
import { resolveCommit } from "./git.ts";
import { mergeDeferred } from "./merge-waits.ts";
import { object, requireRevision, requireState, taskReviewMode, taskReviewModeVersion, TaskboardError } from "./model.ts";
import type { AgentLimits, Task, TaskEvent } from "./model.ts";
import type { BoardStore } from "./storage.ts";
import { isMergeRepair, taskCheckout } from "./submission.ts";
import { currentReviewApproval, reviewStop, taskQuestionState } from "./task-messages.ts";
import { compareReadyTasks } from "../desktop/auto-queue.ts";
import { matchesQueuedExecutor } from "../desktop/board-runtime.ts";
import type { RuntimeEntry } from "../desktop/board-runtime.ts";

function currentHead(store: BoardStore, task: Task) {
  if (!task.git) {
    return null;
  }
  return resolveCommit(taskCheckout(store, task).path, "HEAD");
}

function readiness(store: BoardStore, task: Task, head?: string | null) {
  const index = task.history.findLastIndex(event => event.actor === "agent" && event.readyToSubmit);
  const ready = task.history[index]?.readyToSubmit;
  if (!ready || ready.revision !== task.revision || task.status !== "in_progress") {
    return;
  }
  if (ready.head !== (head === undefined ? currentHead(store, task) : head)) {
    return;
  }
  const answered = task.history.slice(index + 1).some(event =>
    event.actor === "manager" && event.replyToMessage === index + 1);
  return { replyTo: index + 1, answered, head: ready.head };
}

export function recordReadiness(store: BoardStore, task: Task, event: TaskEvent, input: unknown) {
  if (input !== undefined) {
    requireState(task, ["in_progress"]);
    const confirmation = object(input);
    requireRevision(task, confirmation.revision, true);
    const head = currentHead(store, task);
    if (event.actor !== "agent" || event.messageKind !== "update" || head === undefined || confirmation.head !== head) {
      throw new TaskboardError("INVALID_INPUT", "Confirm readiness as executor with the current revision and HEAD.");
    }
    if (readiness(store, task, head)) {
      throw new TaskboardError("INVALID_INPUT", "Readiness already recorded for this revision and HEAD.");
    }
    event.readyToSubmit = { revision: task.revision, head };
  }
  if (event.actor === "manager" && event.replyToMessage && task.history[event.replyToMessage - 1]?.readyToSubmit) {
    const ready = readiness(store, task);
    if (ready?.replyTo !== event.replyToMessage || ready.answered || autoQueuePaused(store.index.settings, task.id) ||
        task.schedule?.paused || task.awaitingAnswer || task.expertPlanReview || taskQuestionState(task).questionAudience) {
      throw new TaskboardError("INVALID_TRANSITION", "Submission reminder no longer available. Read auto-queue.");
    }
  }
}

export function planQueue(store: BoardStore, tasks: Task[], entries: RuntimeEntry[], defaults: AgentLimits) {
  const settings = store.index.settings;
  const slots = entries.filter(entry => entry.kind === "slot");
  const busy = new Set(slots.map(slot => slot.task));
  function full(role: "executor" | "reviewer") {
    const limit = settings.taskLimits?.[role] ?? defaults[role];
    return limit > 0 && slots.filter(slot => slot.role === role).length >= limit;
  }
  const executorFull = full("executor");
  const reviewerFull = full("reviewer");
  const active = tasks.filter(task => !["done", "cancelled"].includes(task.status));
  const reviews = inspectReviewQueue(store, active.filter(task => task.status === "review"));
  const byId = new Map(reviews.map(review => [review.id, review]));
  const statuses = new Map(tasks.map(task => [task.id, task.status]));
  const release = earliestOpenRelease(tasks);
  const order = new Map(settings.autoQueue?.order.map((id, index) => [id, index]));
  const dates = new Map<number, string>();
  const waiting: { id: string; reason: string; openOwnerQuestionSequences?: number[] }[] = [];
  const steps = active.flatMap(task => {
    const { id, status, revision } = task;
    const wait = (reason: string, questions?: number[]) => {
      waiting.push({ id, reason, ...(questions?.length ? { openOwnerQuestionSequences: questions } : {}) });
      return [];
    };
    const step = (rank: number, action: string, reason: string, details = {}) =>
      [{ task, rank, choice: { id, revision, action, reason, ...details } }];
    if (autoQueuePaused(settings, id) || task.schedule?.paused) {
      return wait("paused");
    }
    if (status === "blocked") {
      return wait("blocked");
    }
    const questions = taskQuestionState(task);
    if (task.awaitingAnswer || questions.questionAudience) {
      return wait("answer-required", questions.openOwnerQuestionSequences);
    }
    if (task.acceptanceRepair) {
      return wait("acceptance-repair");
    }
    if (task.expertPlanReview) {
      return wait("expert-plan");
    }
    if ((status === "ready" || status === "in_progress") && !busy.has(id) && writeBlocker(task, active)) {
      return wait("write-area");
    }
    if (status === "in_progress") {
      const pendingReturn = entries.find(entry => entry.reviewReturn && matchesQueuedExecutor(entry, task));
      if (pendingReturn?.reviewReturnFailure) {
        return wait("review-return-block-pending");
      }
      try {
        const ready = readiness(store, task);
        if (ready?.answered) {
          return wait("awaiting-submission");
        }
        if (ready) {
          return step(2, "remind", "executor-confirmed", { replyTo: ready.replyTo, head: ready.head });
        }
      } catch (error) {
        if (!(error instanceof TaskboardError)) {
          throw error;
        }
        return wait("head-unavailable");
      }
      if (busy.has(id)) {
        return wait("running");
      }
      if (!pendingReturn) {
        return wait("executor-confirmation-required");
      }
      if (executorFull) {
        return wait("executor-busy");
      }
      return step(0, "resume", "changes-requested");
    }
    if (busy.has(id)) {
      return wait("running");
    }
    if (status === "review") {
      const review = byId.get(id)!;
      const mode = taskReviewMode(task, settings);
      if (mode === "human") {
        return wait("human-decision");
      }
      if (review.status === "integrated") {
        return wait("already-integrated");
      }
      if (review.status === "pending" || review.status === "unchecked") {
        return wait(review.status);
      }
      const targetHead = "targetHead" in review ? review.targetHead : null;
      const pair = { submitted: task.git?.submission?.sha, targetHead };
      if (review.status === "conflict" || review.status === "stale") {
        return step(0, "inspect", review.status, pair);
      }
      if (mode === "manager") {
        return step(3, "manager-review", "submitted", pair);
      }
      const stop = reviewStop(task);
      const note = stop && task.history[stop.sequence - 1].reviewNote;
      if (note && note.targetHead === targetHead && note.reviewMode === mode &&
          note.reviewModeVersion === taskReviewModeVersion(task, settings)) {
        return wait("review-stop");
      }
      const approval = currentReviewApproval(task, settings)?.reviewApproval;
      if (approval && approval.targetHead === targetHead) {
        if (mode === "reviewer-human") {
          return wait("human-acceptance");
        }
        if (targetHead !== null && mergeDeferred(settings, task.git?.target)) {
          return wait("merge-deferred");
        }
        return step(1, "integrate", "approved", pair);
      }
      if (reviewerFull) {
        return wait("reviewer-busy");
      }
      return step(3, "review", approval ? "target-changed" : "submitted", pair);
    }
    if (unfinishedDependencies(task, key => statuses.get(key) ?? store.index.archive[key]?.status).length) {
      return wait("dependencies");
    }
    if (status === "draft") {
      return step(5, "plan", "draft");
    }
    if (task.schedule && Date.parse(task.schedule.nextAt) > Date.now()) {
      return wait("scheduled");
    }
    if (isMergeRepair(task)) {
      if (reviewerFull) {
        return wait("reviewer-busy");
      }
      return step(0, "start", "merge-repair");
    }
    if (releaseWait(task, release)) {
      return wait("earlier-release");
    }
    if (executorFull) {
      return wait("executor-busy");
    }
    return step(4, "start", "ready");
  });
  steps.sort((a, b) =>
    Number(b.task.priority === "urgent") - Number(a.task.priority === "urgent") ||
    (order.get(a.task.id) ?? Infinity) - (order.get(b.task.id) ?? Infinity) ||
    a.rank - b.rank || compareReadyTasks(a.task, b.task, dates));
  return { next: steps[0]?.choice ?? null, alternatives: steps.slice(1).map(step => step.choice), waiting };
}
