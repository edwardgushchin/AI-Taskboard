import { ReviewSnapshot } from "./acceptance.ts";
import { isManual } from "./manual-board.ts";
import { requireRevision, requireState, TaskboardError, taskReviewMode, taskReviewModeVersion, usesIndependentReviewer } from "./model.ts";
import type { Task } from "./model.ts";
import type { BoardStore } from "./storage.ts";
import { exists } from "./storage.ts";
import { currentReviewApproval, reviewDecisionSequence, reviewStop } from "./task-messages.ts";
import { runtimeEntries, runtimeTransaction, type RuntimeEntry } from "../desktop/board-runtime.ts";

export function currentReviewNote(task: Task) {
  if (task.status !== "review") return;
  const note = task.history.findLast(event => event.actor === "reviewer" &&
    (event.action === "review-note" || event.action === "review-approve"))?.reviewNote;
  if (note?.revision === task.revision) return { ...note, stop: reviewStop(task) };
}

function reviewPolicyRefusal(reason: string) {
  return /\byour prompt was flagged as potentially violating our usage polic(?:y|ies)\b/i.test(reason);
}

// The caller holds the board lock. Check slots and requests together under the runtime lock.
export function retryReview(store: BoardStore, id: string, request?: Record<string, unknown>, visibleHead?: string | null) {
  const task = store.card(id);
  const { revision } = task;
  const submission = task.history.findLastIndex(item => item.action === "submit" && item.to === "review") + 1;
  if (request) {
    if (![request.revision, request.submission].every(value => typeof value === "number" && Number.isSafeInteger(value) && value > 0) ||
        Object.keys(request).some(key => key !== "revision" && key !== "submission")) {
      throw new TaskboardError("INVALID_INPUT", "Supply positive integer revision and submission.");
    }
    requireRevision(task, request.revision, true);
    if (submission !== request.submission) {
      throw new TaskboardError("REVISION_CONFLICT", "The review submission changed.");
    }
  }
  requireState(task, ["review"]);
  const settings = store.index.settings;
  const mode = taskReviewMode(task, settings);
  if (!submission || isManual(settings) || !usesIndependentReviewer(mode)) {
    throw new TaskboardError("INVALID_STATE", "An independent review submission is required.");
  }
  const version = taskReviewModeVersion(task, settings);
  const decision = reviewDecisionSequence(task);
  const binding = JSON.stringify([submission, decision, mode, version]);
  const { root, repository } = store.location;
  const target = !task.result?.noChanges && task.git?.target;
  const head = target && repository ? new ReviewSnapshot().head(repository, target) : visibleHead ?? null;
  const submitted = task.git?.submission?.sha;
  const report = JSON.stringify([revision, head, submitted]);
  const note = currentReviewNote(task);
  const current = note && note.decision === decision && note.reviewMode === mode && note.reviewModeVersion === version
    ? note : undefined;
  const missingStages = current?.missingStages;
  const approval = currentReviewApproval(task, settings)?.reviewApproval;
  const decided = (approval && approval.targetHead === head) || (current && !missingStages && current.targetHead === head);
  const key = "review-retry:" + id;
  function apply(entries: RuntimeEntry[]) {
    const running = entries.some(item => item.kind === "slot" && item.role === "reviewer" && item.task === "review:" + id);
    const entry = entries.find(item => item.kind === "review-retry" && item.task === key);
    const retry = entry?.reviewRetry?.binding === binding ? entry.reviewRetry : undefined;
    const refused = retry && (retry.policyRefusal ?? reviewPolicyRefusal(retry.reason));
    let changedReport = retry?.reportBinding !== undefined && retry.reportBinding !== report;
    if (changedReport && refused && retry?.exhausted && retry.reportBinding) {
      // A manual retry after a policy refusal can follow a new target, but never a different submission.
      try {
        const saved: unknown = JSON.parse(retry.reportBinding);
        changedReport = !Array.isArray(saved) || saved.length !== 3 || saved[2] !== (submitted ?? null);
      } catch {
        changedReport = true;
      }
    }
    const stale = changedReport ||
      (retry?.pauseRevision !== undefined && retry.pauseRevision !== revision);
    const queued = retry?.manual && !retry.exhausted && !stale &&
      (!missingStages || retry.pauseRevision === revision);
    const reason = refused ? "POLICY_REFUSAL" : missingStages ? "MISSING_STAGES" :
      retry?.missingRollout ? "MISSING_ROLLOUT" : retry?.reason;
    const status = { id, revision, submission, targetHead: head, submitted, missingStages, reason, running,
      ...(decided && current?.stop ? { reviewStop: current.stop } : {}) };
    if (request && !running && !queued) {
      if (decided || exists(store.pendingPath(id)) || task.expertPlanReview ||
          (!missingStages && !retry?.exhausted) || (stale && (!missingStages || refused))) {
        throw new TaskboardError("INVALID_STATE", "No current paused or exhausted review to retry.");
      }
      const next = missingStages && !refused ? {
        binding, reason: "", manual: true as const, notBefore: 0, pauseRevision: revision,
        kimiRejectedAt: retry?.kimiRejectedAt,
      } : {
        ...retry, binding, reason: retry?.reason ?? "", notBefore: 0, manual: true as const, exhausted: undefined,
        reportBinding: report, pauseRevision: missingStages ? revision : undefined, policyRefusal: refused || undefined,
      };
      if (entry) entry.reviewRetry = next;
      else entries.push({ id: key, task: key, kind: "review-retry", owner: 0, reviewRetry: next });
      return { ...status, state: "queued", created: true };
    }
    const state = running ? "running" : decided ? "decided" : queued ? "queued" : stale ? "stale" :
      retry?.exhausted ? "exhausted" : missingStages ? "paused" : retry ? "waiting" : "idle";
    return { ...status, state, created: false };
  }
  return request ? runtimeTransaction(root, apply) : apply(runtimeEntries(root));
}
