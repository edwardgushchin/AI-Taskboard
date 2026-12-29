import { object, taskIdPattern, TaskboardError, text, type BoardSettings, type Task } from "./model.ts";
import type { BoardStore } from "./storage.ts";

type Queue = NonNullable<BoardSettings["autoQueue"]>;

export function mergeDeferred(settings: BoardSettings, target?: string) {
  return settings.autoQueue?.mergeWaits?.some(wait => wait.target === target && Date.parse(wait.expiresAt) > Date.now());
}

function save(store: BoardStore, queue: Queue, mergeWaits: Queue["mergeWaits"]) {
  const next = { ...queue, revision: queue.revision + 1, mergeWaits };
  store.index.settings.autoQueue = next;
  store.saveIndex();
  return next;
}

// Recover under the board lock even after a crash between the card and index writes.
export function reconcileMergeWaits(store: BoardStore, saved?: Task) {
  const queue = store.index.settings.autoQueue;
  if (!queue?.mergeWaits?.length) {
    return;
  }
  const active = queue.mergeWaits.filter(wait => {
    if (Date.parse(wait.expiresAt) <= Date.now() || !store.index.tasks[wait.id]) {
      return false;
    }
    if (saved && saved.id !== wait.id) {
      return true;
    }
    const task = saved ?? store.card(wait.id);
    return task.status === "in_progress" && task.git?.target === wait.target;
  });
  if (active.length !== queue.mergeWaits.length) {
    save(store, queue, active);
  }
}

export function changeMergeWait(store: BoardStore, queue: Queue, field: string, value: unknown) {
  const waits = queue.mergeWaits ?? [];
  if (field === "resumeMerges") {
    if (!waits.some(wait => wait.target === value)) {
      throw new TaskboardError("INVALID_INPUT", "Choose a deferred target branch.");
    }
    return save(store, queue, waits.filter(wait => wait.target !== value));
  }
  const input = object(value);
  const { id, minutes } = input;
  if (Object.keys(input).some(key => !["id", "minutes", "reason"].includes(key)) ||
      typeof id !== "string" || !taskIdPattern.test(id) || typeof minutes !== "number" ||
      !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440) {
    throw new TaskboardError("INVALID_INPUT", "Use a running task ID, reason and 1–1440 whole minutes.");
  }
  const reason = text(input.reason, "reason", true);
  const task = store.card(id);
  const target = task.git?.target;
  if (task.status !== "in_progress" || !target || waits.some(wait => wait.target === target)) {
    throw new TaskboardError("INVALID_TRANSITION", "Choose a running Git task without an existing branch wait.");
  }
  const expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
  return save(store, queue, [...waits, { id, target, reason, expiresAt }]);
}
