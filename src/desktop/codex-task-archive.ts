import { createHash } from "node:crypto";
import { join } from "node:path";
import { readTask } from "../cli/archive.ts";
import { addTaskCodexThreads, taskCodexThreads } from "../cli/codex-service-threads.ts";
import { codexThreadPattern, taskIdPattern, TaskboardError, type ArchiveLink, type CodexArchiveRetry, type Task } from "../cli/model.ts";
import { exists, onBoard, readJson, removeFile, writeJson, type BoardStore } from "../cli/storage.ts";
import { registerRuntime, runtimeLocation, taskWriterId } from "./board-runtime.ts";
import { archiveCodexThread } from "./codex-chat.ts";

const firstDelay = 60_000;
const maxDelay = 60 * firstDelay;
const probeInterval = 5 * firstDelay;

type ArchiveQueue = Pick<Task, "status" | "codexArchivePending" | "codexArchiveRetry" | "codexArchiveReconciled">;

function boardBusy(error: unknown) {
  return error instanceof TaskboardError && error.code === "BOARD_BUSY";
}

function dueThread(task: ArchiveQueue, id: string, now: number) {
  return typeof id === "string" && codexThreadPattern.test(id) &&
    (task.codexArchiveRetry?.[id]?.notBefore ?? 0) <= now;
}

export function hasDueCodexArchives(task: ArchiveQueue, now: number) {
  return task.status === "done" &&
    (!task.codexArchiveReconciled || (task.codexArchivePending?.some(id => dueThread(task, id, now)) ?? false));
}

const unloadedMessage = "thread/read: thread not loaded";
const unloadedFailure = createHash("sha256").update(unloadedMessage).digest("hex");

function unloaded(id: string, retry?: CodexArchiveRetry) {
  if (!retry?.failure) return false;
  return retry.failure === unloadedFailure ||
    retry.failure === createHash("sha256").update(unloadedMessage + ": " + id).digest("hex");
}

interface ArchiveJob {
  probe?: string;
}

// The persisted failure time also paces other cards after reopening a board.
export function planCodexArchives(tasks: (ArchiveQueue & { id: string })[], now: number,
  available: (id: string) => boolean) {
  const jobs = new Map<string, ArchiveJob>();
  let oldest: { card: string; thread: string; due: number } | undefined;
  let cooling = false;
  for (const task of tasks) {
    if (task.status !== "done") continue;
    const ready = hasDueCodexArchives(task, now) && available(task.id);
    if (ready && !task.codexArchiveReconciled) jobs.set(task.id, {});
    for (const id of task.codexArchivePending ?? []) {
      const retry = task.codexArchiveRetry?.[id];
      const due = ready && dueThread(task, id, now);
      const recent = retry && retry.delay > firstDelay && retry.notBefore - retry.delay > now - probeInterval;
      if (!due && !recent) continue;
      if (!retry || !unloaded(id, retry)) {
        if (due) jobs.set(task.id, {});
        continue;
      }
      if (recent) cooling = true;
      if (due && (!oldest || retry.notBefore < oldest.due)) {
        oldest = { card: task.id, thread: id, due: retry.notBefore };
      }
    }
  }
  if (oldest && !cooling) jobs.set(oldest.card, { probe: oldest.thread });
  return jobs;
}

export async function runArchiveQueue<T>(items: Iterable<T>, run: (item: T) => Promise<void>) {
  // A slow provider connection can occupy one lane while the other keeps moving.
  const queue = items[Symbol.iterator]();
  async function drain() {
    for (let item = queue.next(); !item.done; item = queue.next()) {
      await run(item.value);
    }
  }
  await Promise.all([drain(), drain()]);
}

export function createCodexArchiveScheduler() {
  type Job = (id: string) => Promise<void>;
  const projects = new Map<string, { running: Set<string>; queued: Map<string, Job> }>();
  return (project: string, cards: Iterable<string>, run: Job) => {
    const state = projects.get(project) ?? { running: new Set<string>(), queued: new Map<string, Job>() };
    const { running, queued } = state;
    queued.clear();
    for (const id of cards) {
      if (!running.has(id)) queued.set(id, run);
    }
    if (!running.size && !queued.size) return;
    projects.set(project, state);

    function dispatch() {
      for (const [id, job] of queued) {
        if (running.size >= 2) break;
        queued.delete(id);
        running.add(id);
        void Promise.resolve().then(() => job(id)).finally(() => {
          running.delete(id);
          dispatch();
        }).catch(error => console.warn("Codex archive deferred for %s: %s", id, (error as Error).message));
      }
      if (!running.size && !queued.size) projects.delete(project);
    }
    dispatch();
  };
}

interface ArchiveResult {
  threadId: string;
  closedAt?: string;
  retry?: CodexArchiveRetry;
}

function archiveTask(store: BoardStore, id: string): Task | ArchiveLink {
  return store.index.archive[id] ?? store.card(id);
}

function closure(task: Task | ArchiveLink) {
  return task.closedAt ?? ("history" in task ? task.history.findLast(event => event.to === "done")?.at : undefined);
}

function saveArchiveResults(store: BoardStore, id: string, results: ArchiveResult[]) {
  const task = archiveTask(store, id);
  if (task.status !== "done" || !task.codexArchivePending?.length) return task;
  const pending = new Set(task.codexArchivePending);
  const retry = { ...task.codexArchiveRetry };
  let changed = false;
  for (const result of results) {
    if (result.closedAt !== closure(task) || !pending.has(result.threadId)) continue;
    if (result.retry) {
      if ((retry[result.threadId]?.notBefore ?? 0) >= result.retry.notBefore) continue;
      retry[result.threadId] = result.retry;
    } else {
      pending.delete(result.threadId);
      delete retry[result.threadId];
    }
    changed = true;
  }
  if (!changed) return task;
  const updated = {
    codexArchivePending: pending.size ? [...pending] : undefined,
    codexArchiveRetry: Object.keys(retry).length ? retry : undefined,
  };
  if ("history" in task) return store.save({ ...task, ...updated });
  const link = { ...task, ...updated };
  store.index.archive[id] = link;
  store.saveIndex();
  return link;
}

function saveThreadBindings(store: BoardStore, task: Task) {
  const link = store.index.archive[task.id];
  if (!link) return store.save(task);
  const updated = {
    ...link,
    codexServiceThreads: task.codexServiceThreads,
    codexArchiveReconciled: task.codexArchiveReconciled,
    codexArchivePending: task.codexArchivePending,
  };
  store.index.archive[task.id] = updated;
  store.saveIndex();
  return updated;
}

// Called only when Codex returns a thread for a dedicated card session.
export function rememberTaskCodexThread(project: string, id: string, threadId: string, lockTimeout: 0 | 15_000 = 15_000) {
  if (!codexThreadPattern.test(threadId)) throw new Error("Codex returned an invalid task thread ID.");
  const location = runtimeLocation(project);
  if (location.root !== project) throw new Error("The task board root changed.");
  onBoard(location, store => {
    const task = readTask(store, id);
    const updated = addTaskCodexThreads(task, [threadId]);
    if (updated !== task) saveThreadBindings(store, updated);
  }, lockTimeout);
}

export async function archiveAcceptedCodexChats(profile: string, project: string, id: string, archive = archiveCodexThread,
  now = Date.now, job?: ArchiveJob) {
  if (!taskIdPattern.test(id)) return;
  const location = runtimeLocation(project);
  if (location.root !== project) return;
  const release = registerRuntime(project, { kind: "task", task: id }, entries =>
    !entries.some(entry => entry.kind !== "queue" && taskWriterId(entry.task) === id));
  if (!release) return;
  try {
    // This file belongs to the card's runtime lease. Its writes do not need the board lock.
    const resultPath = join(location.directory, "codex-archive-" + id + ".json");
    const deferred = exists(resultPath) ? readJson(resultPath) as ArchiveResult[] : [];
    const task = onBoard(location, store => {
      let current = archiveTask(store, id);
      if (deferred.length) {
        current = saveArchiveResults(store, id, deferred);
        removeFile(resultPath);
        deferred.length = 0;
      }
      if (current.status !== "done" || current.codexArchiveReconciled) return current;
      const saved = "history" in current ? current : readTask(store, id);
      const updated = addTaskCodexThreads(saved, taskCodexThreads(saved));
      return saveThreadBindings(store, { ...updated, codexArchiveReconciled: true });
    }, 0);
    if (task.status !== "done") return;
    const startedAt = now();
    const pending = new Set(task.codexArchivePending?.filter(threadId =>
      dueThread(task, threadId, startedAt) &&
      (!job || job.probe === threadId || !unloaded(threadId, task.codexArchiveRetry?.[threadId]))));
    const closedAt = closure(task);
    const writeErrors: unknown[] = [];
    await runArchiveQueue(pending, async threadId => {
      let archived = false;
      let message: string | undefined;
      try {
        archived = await release.run(() => archive(profile, project, threadId));
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      const failure = message === undefined ? undefined : createHash("sha256").update(message).digest("hex");
      const previous = task.codexArchiveRetry?.[threadId];
      const delay = failure && previous?.failure === failure ? Math.min(previous.delay * 2, maxDelay) : firstDelay;
      const result: ArchiveResult = { threadId, closedAt, retry: archived ? undefined : { notBefore: now() + delay, delay, failure } };
      try {
        try {
          onBoard(location, store => saveArchiveResults(store, id, [result]), 0);
        } catch (error) {
          if (!boardBusy(error)) throw error;
          deferred.push(result);
          writeJson(resultPath, deferred);
        }
        if (failure !== undefined && previous?.failure !== failure) {
          console.warn("Could not archive a Codex chat %s for %s: %s", threadId, id, message);
        }
      } catch (error) {
        writeErrors.push(error);
      }
    });
    if (writeErrors.length) throw writeErrors[0];
  } catch (error) {
    if (!boardBusy(error)) throw error;
  } finally {
    release();
  }
}
