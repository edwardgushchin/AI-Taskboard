import { codexThreadPattern, type Task } from "./model.ts";

export function taskCodexThreads(task: Task) {
  const threads = new Set<string>();
  function add(id: string | undefined) {
    if (typeof id === "string" && codexThreadPattern.test(id) && id !== task.goalThreadId) threads.add(id);
  }
  task.codexServiceThreads?.forEach(add);
  add(task.codexThreadId);
  add(task.discussionThread);
  add(task.limitChatContinuation?.threadId);
  const discussion = task.draftDiscussion;
  if (discussion && "request" in discussion) add(discussion.request?.threadId);
  for (const event of task.history) {
    add(event.previousCodexThreadId);
    add(event.runThreadId);
  }
  // These reports are written by the task's own executor, discussion or
  // reviewer run. Manager conversations and board goals have separate usage.
  for (const report of task.tokenUsage?.reports ?? []) {
    if (report.role) {
      for (const record of report.records) add(record.threadId);
    }
  }
  return [...threads];
}

export function addTaskCodexThreads(task: Task, ids: Iterable<string>) {
  if (task.status === "cancelled") return task;
  const threads = new Set(task.codexServiceThreads);
  const pending = new Set(task.codexArchivePending);
  const initialSize = threads.size;
  for (const id of ids) {
    if (threads.has(id) || !codexThreadPattern.test(id) || id === task.goalThreadId) continue;
    threads.add(id);
    if (task.status === "done") pending.add(id);
  }
  if (threads.size === initialSize) return task;
  return {
    ...task,
    codexServiceThreads: [...threads],
    codexArchivePending: pending.size ? [...pending] : undefined,
  };
}
