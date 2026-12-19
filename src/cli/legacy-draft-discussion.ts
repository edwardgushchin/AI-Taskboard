import { codexThreadPattern, record, type Task } from "./model.ts";
import { draftManagerQuestion, draftManagerReply, linkedDraftManagerReply } from "./task-messages.ts";

export function incompleteDraftReply(state: Task["draftDiscussion"], reason?: unknown) {
  if (!state || state.readOnlyReplay || state.timeoutReplay || state.replayInput) return false;
  const failure = state.phase === "failed" ? state.reason : reason;
  return failure === "Codex did not complete the reply." ||
    (state.managerReply !== undefined && failure === "Codex returned an invalid task discussion result.");
}

// Old automatic discussions did not save dispatch IDs. Accept a usage
// candidate only from the interrupted attempt. Later edits invalidate its answer.
export function legacyDraftTurn(task: Task) {
  const failed = task.history.findLastIndex(event => event.action === "draft-discussion-failed" && event.actor === "agent");
  if (failed < 0 || task.limitChatContinuation) return undefined;
  const running = task.history.slice(0, failed).findLastIndex(event =>
    event.action === "draft-discussion-running" && event.actor === "agent");
  if (running < 0) return undefined;
  let revised = false;
  for (let index = running + 1; index < task.history.length; index++) {
    const { action } = task.history[index];
    if (index === failed || action === "coordination" || action === "draft-discussion-recovering") continue;
    if (index <= failed || (action !== "update" && action !== "comment")) return undefined;
    revised = true;
  }
  const start = Date.parse(task.history[running].at);
  const end = Date.parse(task.history[failed].at);
  const { discussionThread } = task;
  const matches = new Map<string, { threadId: string; turnId: string; model: string; terminal: boolean }>();
  for (const report of task.tokenUsage?.reports ?? []) {
    if (report.role !== "discussion") continue;
    for (const row of report.records) {
      if (!row.model || !codexThreadPattern.test(row.threadId) || !codexThreadPattern.test(row.turnId) ||
          !(row.completedAt !== undefined && row.completedAt >= start && row.completedAt <= end) ||
          (discussionThread && row.threadId !== discussionThread)) continue;
      const key = row.threadId + "/" + row.turnId;
      const previous = matches.get(key);
      matches.set(key, {
        threadId: row.threadId, turnId: row.turnId, model: row.model,
        terminal: previous?.terminal === true || row.dailyTerminal === true,
      });
    }
  }
  const turn = matches.size === 1 && matches.values().next().value;
  if (!turn) return undefined;
  const managerReply = task.draftDiscussion?.managerReply;
  const reply = managerReply && linkedDraftManagerReply(task, task.history[managerReply - 1]);
  const first = managerReply === undefined || Boolean(reply && reply.replyTo > running + 1 &&
    !task.history.slice(task.draftManagerReplyThrough ?? 0, running).some(event => linkedDraftManagerReply(task, event)));
  return { ...turn, revised: revised || (first && managerReply !== undefined), first };
}

export function recoveringLegacyDraftTurn(task: Task) {
  const state = task.draftDiscussion;
  if (state?.phase === "recovering" && !state.request && !state.readOnlyReplay &&
      (state.legacyTurn || state.reason === "unlinked")) return legacyDraftTurn(task);
}

// Called under the card lock after the provider check. Only a new manager
// handoff can write mail again. A repeated computation uses read-only tools.
export function resumeLegacyDraft(task: Task, first: boolean) {
  const managerReply = task.draftDiscussion?.managerReply;
  const handoff = first && managerReply !== undefined;
  const waiting = first && !handoff && task.history.some((_, index) =>
    draftManagerQuestion(task, index + 1)?.from === task.id && !draftManagerReply(task, index + 1, task.id));
  return record({ ...task, draftConfirmed: false, awaitingAnswer: waiting || task.awaitingAnswer,
    draftDiscussion: waiting ? undefined : { phase: "queued", managerReply, readOnlyReplay: handoff ? undefined : true },
  }, waiting ? "draft-discussion-completed" : "draft-discussion-queued", "agent");
}

export function foreignUsageFailure(id: string, reason: string) {
  const match = /^Invalid token usage for (T-\d{4,})\.$/.exec(reason);
  return match !== null && match[1] !== id;
}

// Old builds stored pre-dispatch storage errors as failed discussions.
// The normal queue still claims the current revision under the board lock.
export function restoreUsageFailure(task: Task) {
  const state = task.draftDiscussion;
  if (task.status !== "draft" || task.closedAt || state?.phase !== "failed" ||
      !foreignUsageFailure(task.id, state.reason) || task.awaitingOwnerAnswer ||
      task.limitChatContinuation || task.pendingLimitChat?.length) return;
  const last = task.history.at(-1);
  if (last?.action !== "draft-discussion-failed" || last.actor !== "agent") return;
  const start = task.history.findLastIndex(event => event.action === "draft-discussion-running");
  if (start < 0 || task.history[start].actor !== "agent") return;
  const { managerReply, readOnlyReplay, replayInput, timeoutReplay } = state;
  const context = { usageRecovery: true as const, managerReply, readOnlyReplay, replayInput, timeoutReplay };
  if (legacyDraftTurn(task)) {
    task.draftDiscussion = { ...context, phase: "recovering", legacyTurn: true, reason: "unconfirmed" };
    return;
  }
  const since = Date.parse(task.history[start].at);
  const uncertain = task.tokenUsage?.reports.some(report => report.role === "discussion" &&
    report.records.some(row => row.completedAt === undefined || row.completedAt >= since));
  if (uncertain || start !== task.history.length - 2 || !Number.isFinite(since)) {
    task.draftDiscussion = { ...context, phase: "recovering", reason: "unlinked" };
    return;
  }
  task.draftDiscussion = { ...context, phase: "queued" };
}
