import type { Task, TaskEvent } from "./model.ts";

const workActions = new Set([
  "start", "resume", "pause", "stop", "progress", "submit", "accept",
  "request-changes", "review-approve", "review-note",
]);

function statusChanged(event: TaskEvent) {
  return event.from !== event.to && event.to !== undefined;
}

export function taskActivity(task: Pick<Task, "history">) {
  const latest = (matches: (event: TaskEvent) => boolean) => {
    const index = task.history.findLastIndex(matches);
    if (index >= 0) return { at: task.history[index].at, sequence: index + 1 };
  };
  return {
    status: latest(statusChanged),
    workEnded: latest(event => statusChanged(event) &&
      (event.from === "in_progress" || event.from === "review" || event.from === "ready" || event.action === "accept") &&
      event.to !== "in_progress" && event.to !== "review" && event.to !== "ready"),
    ownerAnswered: latest(event => event.ownerQuestionsResolved ||
      (event.expertMessage?.from === "owner" && event.expertMessage.replyTo !== undefined) ||
      event.expertMessage?.ownerAnswerSequence !== undefined),
    unblocked: latest(event => statusChanged(event) && event.from === "blocked"),
    blocked: latest(event => statusChanged(event) && event.to === "blocked"),
    submitted: latest(event => statusChanged(event) && (event.to === "review" || event.to === "done")),
    work: latest(event => statusChanged(event) || workActions.has(event.action) ||
      (event.action === "run-log" && event.durationMs !== undefined)),
  };
}
