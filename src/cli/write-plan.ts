import type { Task } from "./model.ts";

export type PlannedTask = Pick<Task, "id" | "status" | "writePlan" | "workingDirectory"> & {
  git?: Pick<NonNullable<Task["git"]>, "target">;
  history?: Task["history"];
  writeSince?: string;
  checkoutTarget?: string;
};

export function writeSince(task: PlannedTask) {
  return task.writeSince ?? task.history?.findLast(event =>
    event.to === "in_progress" && (event.from === "ready" || event.from === "blocked"))?.at;
}

export function sharedArea(task: PlannedTask, other: PlannedTask) {
  const target = task.git?.target ?? task.writePlan?.target;
  if (!target || task.workingDirectory || other.workingDirectory || task.id === other.id ||
      target !== (other.checkoutTarget ?? other.git?.target ?? other.writePlan?.target)) {
    return;
  }
  return task.writePlan?.files.find(file => file.area && other.writePlan?.files.some(peer =>
    peer.path === file.path && peer.area === file.area));
}

export function writeBlocker(task: PlannedTask, peers: Iterable<PlannedTask>) {
  if (!task.writePlan) {
    return;
  }
  for (const peer of peers) {
    if (!peer.checkoutTarget && peer.status !== "in_progress" && peer.status !== "review") {
      continue;
    }
    const file = sharedArea(task, peer);
    if (!file) {
      continue;
    }
    // Late plan edits must leave one continuation eligible, even after restart.
    if (task.status === "review" && peer.status === "in_progress") {
      continue;
    }
    if (task.status === peer.status && !peer.checkoutTarget) {
      const own = writeSince(task) ?? "";
      const theirs = writeSince(peer) ?? "";
      if (own < theirs || (own === theirs && task.id < peer.id)) {
        continue;
      }
    }
    return { id: peer.id, ...file };
  }
}
