import { codexThreadPattern, type Task } from "./model.ts";

// Old automatic discussions did not save dispatch IDs. Accept a usage
// candidate only from the interrupted attempt, before another reply or edit.
export function legacyDraftTurn(task: Task) {
  const failed = task.history.findLastIndex(event => event.action === "draft-discussion-failed" && event.actor === "agent");
  if (failed < 0 || task.limitChatContinuation) return undefined;
  const running = task.history.slice(0, failed).findLastIndex(event =>
    event.action === "draft-discussion-running" && event.actor === "agent");
  if (running < 0 || task.history.slice(running + 1).some(event =>
    !["coordination", "draft-discussion-failed", "draft-discussion-recovering"].includes(event.action))) {
    return undefined;
  }
  const start = Date.parse(task.history[running].at);
  const end = Date.parse(task.history[failed].at);
  const discussionThread = (task as Task & { discussionThread?: string }).discussionThread;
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
  return matches.size === 1 ? matches.values().next().value : undefined;
}
