import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { codexThreadPattern, TaskboardError, type Task } from "../cli/model.ts";
import { onBoard } from "../cli/storage.ts";
import { registerRuntime, runtimeLocation, taskWriterId } from "./board-runtime.ts";
import { archiveCodexThread } from "./codex-chat.ts";

const firstDelay = 60_000;
const maxDelay = 60 * firstDelay;

type ArchiveQueue = Pick<Task, "status" | "codexArchivePending" | "codexArchiveRetry">;

function boardBusy(error: unknown) {
  return error instanceof TaskboardError && error.code === "BOARD_BUSY";
}

async function recordArchiveAttempt(save: () => boolean) {
  // A board writer may briefly hold the lock when the provider replies.
  for (let attempt = 0; ; attempt++) {
    try {
      return save();
    } catch (error) {
      if (!boardBusy(error)) throw error;
      if (attempt === 4) return false;
      await wait(100);
    }
  }
}

function dueThread(task: ArchiveQueue, id: string, now: number) {
  return typeof id === "string" && codexThreadPattern.test(id) &&
    (task.codexArchiveRetry?.[id]?.notBefore ?? 0) <= now;
}

export function hasDueCodexArchives(task: ArchiveQueue, now: number) {
  return task.status === "done" && (task.codexArchivePending?.some(id => dueThread(task, id, now)) ?? false);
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

// Called only for IDs returned by Codex when the board creates a dedicated thread.
export function rememberTaskCodexThread(project: string, id: string, threadId: string) {
  if (!codexThreadPattern.test(threadId)) throw new Error("Codex returned an invalid task thread ID.");
  const location = runtimeLocation(project);
  if (location.root !== project) throw new Error("The task board root changed.");
  onBoard(location, store => {
    const task = store.card(id);
    if (task.status === "done" || task.status === "cancelled") return;
    const threads = task.codexServiceThreads ?? [];
    if (!threads.includes(threadId)) store.save({ ...task, codexServiceThreads: [...threads, threadId] });
  });
}

export async function archiveAcceptedCodexChats(profile: string, project: string, id: string, archive = archiveCodexThread,
  now = Date.now) {
  const location = runtimeLocation(project);
  if (location.root !== project) return;
  const release = registerRuntime(project, { kind: "task", task: id }, entries =>
    !entries.some(entry => entry.kind !== "queue" && taskWriterId(entry.task) === id));
  if (!release) return;
  try {
    const pending = onBoard(location, store => {
      const task = store.index.archive[id] ?? store.card(id);
      const startedAt = now();
      return task.status === "done"
        ? new Set(task.codexArchivePending?.filter(threadId => dueThread(task, threadId, startedAt)))
        : new Set<string>();
    }, 0);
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
      try {
        const warn = await recordArchiveAttempt(() => onBoard(location, store => {
          const link = store.index.archive[id];
          const card = link ? undefined : store.card(id);
          const task = link ?? card;
          if (task.status !== "done" || !task.codexArchivePending?.includes(threadId)) return false;
          const retry = { ...task.codexArchiveRetry };
          const previous = retry[threadId];
          let remaining = task.codexArchivePending;
          if (archived) {
            delete retry[threadId];
            remaining = remaining.filter(entry => entry !== threadId);
          } else {
            const delay = failure && previous?.failure === failure
              ? Math.min(previous.delay * 2, maxDelay)
              : firstDelay;
            retry[threadId] = { notBefore: now() + delay, delay, failure };
          }
          const fields = {
            codexArchivePending: remaining.length ? remaining : undefined,
            codexArchiveRetry: Object.keys(retry).length ? retry : undefined,
          };
          if (card) {
            store.save({ ...card, ...fields });
          } else {
            store.index.archive[id] = { ...task, ...fields };
            store.saveIndex();
          }
          return failure !== undefined && previous?.failure !== failure;
        }, 0));
        if (warn) {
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
