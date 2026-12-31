import { recordAdmissionFailure, recordProvider, recordRecovery, recordTransitions, type AdmissionFailure } from "../cli/timeline.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { directory, exists, locateBoard, readJson, withRuntimeLock, writeJson } from "../cli/storage.ts";
import { TaskboardError, threadAgentProvider } from "../cli/model.ts";
import type { BoardLocation } from "../cli/storage.ts";
import type { AgentLimits, AgentProvider, RunActivity, Task } from "../cli/model.ts";
import type { PendingLimitChange } from "../cli/settings-notices.ts";
import type { BoardActivity } from "./codex-chat.ts";
import { lastTurnUnconfirmed, missingCodexThread, rolloutStamp } from "./codex-queued-turn.ts";
import type { RolloutEvidence, TurnReference } from "./codex-queued-turn.ts";

const context = new AsyncLocalStorage<string>();

export interface RuntimeEntry {
  id: string;
  owner: number;
  ownerReplaced?: true;
  kind: "slot" | "provider" | "turn" | "task" | "defaults" | "queue" | "executor-release" | "review-retry";
  role?: keyof AgentLimits;
  maintenanceTask?: string;
  task?: string;
  operation?: "maintenance" | "acceptanceRepair" | "managerReview" | "mergeRepair";
  pid?: number;
  parent?: string;
  session?: { provider: AgentProvider; model?: string };
  limits?: AgentLimits;
  limitsSavedAt?: number;
  pendingLimits?: PendingLimitChange[];
  revision?: number;
  linkedThread?: { revision: number; codexThreadId: string };
  replacedThread?: true;
  turnRequest?: TurnReference;
  turnDispatched?: boolean;
  confirmPreviousTurn?: true;
  automaticContinuation?: true;
  turnRecovery?: {
    startTimeout?: true;
    attempts: number; notBefore: number; reason?: string; rollout?: RolloutEvidence;
    writerBusy?: true; checkedRequestRollout?: true; legacyCrashChecked?: true;
  };
  recoveryPlan?: { refusal?: { revision: number; reason: string } };
  stoppedTurn?: true;
  stoppedTurnConfirmed?: true;
  restart?: { threadId: string; cwd: string };
  resumeOnReopen?: true;
  writerRetryAt?: number;
  writerRetryReason?: "CODEX_THREAD_BUSY" | "CODEX_START_UNCONFIRMED";
  routingRetryAt?: number;
  routingRetryFailure?: string;
  reviewRetry?: {
    binding: string;
    reason: string;
    notBefore: number;
    policyRefusal?: boolean;
    exhausted?: true;
    manual?: true;
    reportBinding?: string;
    invalidReports?: true;
    reportAttempts?: number;
    pauseRevision?: number;
    skillRetry?: boolean;
    kimiRejectedAt?: number;
    providerAttempts?: number;
    missingRollout?: string;
    reconcile?: true;
  };
  earlyLaunch?: { cwd: string };
  manualRetry?: { cwd: string; threadId?: string };
  manualStart?: true;
  writeProbeRetry?: {
    cwd: string;
    fullAccess: boolean;
    windowsSandbox?: "mxc" | "elevated";
    threadId?: string;
    notBefore: number;
    firstTimeout?: string;
    providerDiscovery?: unknown;
    failure?: string;
    unconfirmedTurn?: true;
  };
  launchStopped?: true;
  continuation?: { afterDisconnect?: boolean; afterMalformedMessage?: boolean; withoutProgress?: boolean };
  kimiRejectedAt?: number;
  quotaPaused?: boolean;
  budgetPaused?: true;
  dailySharePaused?: true;
  reviewReturn?: true;
  reviewReturnFailure?: { reason: string; condition: string; retryExecutor?: true; providerDiscovery?: unknown };
  newThread?: "user" | "manager" | "missing";
  queuedMessageId?: string;
  steeringMessageId?: string;
  state?: {
    id: string;
    phase: "starting" | "waiting" | "running";
    startedAt: number;
    lane?: "chat" | "work" | "maintenance";
    reviewing?: string[];
    item?: Pick<RunActivity, "type" | "title" | "text" | "status">;
    background?: { reason: "question" | "review" | "acceptance" | "repair" | "automation"; tasks: string[] };
    live?: { sequence: number; items: BoardActivity[] };
    goalRunning?: boolean;
  };
  startedAt?: number;
  releasedAt?: number;
  releasedTask?: string;
}

export type ExecutorFollowUp = Pick<RuntimeEntry, "continuation" | "automaticContinuation"> & {
  binding: { revision: number; restart: NonNullable<RuntimeEntry["restart"]> };
  unconfirmedReason?: string;
};
export type ExecutorRequeueReason = boolean | "quota" | "kimi-quota" | "budget" | "daily-share" | "reopen";

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export function runtimeLocation(project: string): BoardLocation {
  const path = join(project, ".tasks");
  if (!exists(join(path, "board.json"))) return locateBoard(project);
  directory(path);
  return { root: project, directory: path, repository: null };
}

function readEntries(path: string) {
  return (exists(path) ? readJson(path) : []) as RuntimeEntry[];
}

export function isRuntimeRecord(entry: RuntimeEntry) {
  return entry.kind === "defaults" || entry.kind === "queue" ||
    entry.kind === "executor-release" || entry.kind === "review-retry";
}

function liveEntries(entries: RuntimeEntry[], births?: ReadonlyMap<number, number>) {
  const processes = new Map<number, boolean>();
  const replaced = (pid: number, startedAt?: number) => {
    const birth = births?.get(pid);
    return birth !== undefined && typeof startedAt === "number" && startedAt > 0 && birth > startedAt;
  };
  const isAlive = (pid: number) => {
    if (!processes.has(pid)) processes.set(pid, alive(pid));
    return processes.get(pid);
  };
  // A surviving provider protects its reservation and its turns after desktop exit.
  const providers = new Set(entries.filter(entry =>
    entry.kind === "provider" && entry.pid && !replaced(entry.pid, entry.startedAt) && isAlive(entry.pid)));
  const protectedIds = new Set([...providers].map(entry => entry.id));
  for (const provider of providers) {
    let entry: RuntimeEntry | undefined = provider;
    while (entry?.parent && !protectedIds.has(entry.parent)) {
      protectedIds.add(entry.parent);
      entry = entries.find(candidate => candidate.id === entry!.parent);
    }
  }
  const live = entries.filter(entry => {
    if (isRuntimeRecord(entry)) return true;
    if (entry.kind === "provider") return providers.has(entry);
    // Remember a confirmed replacement even while a surviving provider protects this entry.
    if (replaced(entry.owner, entry.startedAt)) {
      entry.ownerReplaced = true;
    }
    return (!entry.ownerReplaced && isAlive(entry.owner)) || protectedIds.has(entry.id) ||
      (entry.parent && protectedIds.has(entry.parent));
  });
  const retained = new Set(live);
  for (const entry of entries) {
    if (!retained.has(entry)) queueRestart(live, entry, "reopen");
  }
  return live;
}

function queueRestart(entries: RuntimeEntry[], slot: RuntimeEntry, reason?: "quota" | "kimi-quota" | "budget" | "daily-share" | "reopen",
  budgetPaused = false, turnSettled = false, followUp?: ExecutorFollowUp) {
  const { task, continuation, newThread, automaticContinuation } = slot;
  const revision = followUp?.binding.revision ?? slot.revision;
  const restart = followUp?.binding.restart ?? slot.restart;
  if (slot.kind !== "slot" || !task || revision === undefined || (!restart && !reason)) return;
  const limit = reason === "reopen" ? undefined : reason;
  let queue = entries.find(entry => entry.kind === "queue" && entry.task === task);
  if (queue?.stoppedTurn) return;
  if (queue && followUp) {
    if (reason === "reopen" && slot.role === "executor") queue.resumeOnReopen = true;
    return;
  }
  if (!queue) {
    if (!restart && !limit) return;
    queue = {
      id: slot.id, kind: "queue", owner: 0, task, revision, restart, newThread,
      continuation: followUp?.continuation ?? continuation,
      automaticContinuation: followUp?.automaticContinuation ?? automaticContinuation,
    };
    entries.push(queue);
  }
  if (reason === "reopen" && slot.role === "executor") queue.resumeOnReopen = true;
  if (limit) {
    queue.quotaPaused = limit === "quota" || limit === "kimi-quota" || undefined;
    if (limit === "kimi-quota") {
      queue.kimiRejectedAt = Date.now();
      queue.restart = restart;
    }
    if (limit === "daily-share") {
      queue.dailySharePaused = true;
    }
    if (budgetPaused) queue.budgetPaused = true;
  }
  if (turnSettled) {
    if (slot.turnRequest && queue.turnRequest?.clientId === slot.turnRequest.clientId) {
      delete queue.turnRequest;
      delete queue.turnDispatched;
      delete queue.confirmPreviousTurn;
      delete queue.turnRecovery;
    }
    return;
  }
  const saved = queue.turnDispatched !== false ? queue.turnRequest : undefined;
  const turnRequest = slot.turnRequest ?? saved;
  if (turnRequest) {
    queue.restart ??= restart;
    if (saved?.clientId !== turnRequest.clientId) delete queue.turnRecovery;
    queue.turnRequest = saved?.clientId === turnRequest.clientId && saved.turnId ? saved : turnRequest;
    queue.turnDispatched = true;
    queue.confirmPreviousTurn = true;
  }
  if (followUp?.unconfirmedReason) {
    queue.confirmPreviousTurn = true;
    queue.turnRecovery ??= { attempts: 0, notBefore: 0, reason: followUp.unconfirmedReason };
  }
}

export function rememberExecutor(project: string, task: QueuedTask, cwd: string,
  continuation: RuntimeEntry["continuation"], newThread?: RuntimeEntry["newThread"],
  automaticContinuation?: RuntimeEntry["automaticContinuation"]) {
  runtimeTransaction(project, entries => {
    const slot = entries.find(entry => entry.id === context.getStore() && entry.kind === "slot" && entry.task === task.id);
    if (slot && !slot.launchStopped && task.status === "in_progress") {
      slot.revision = task.revision;
      slot.newThread = newThread;
      if (task.codexThreadId && !newThread) {
        slot.restart = { threadId: task.codexThreadId, cwd };
      } else {
        delete slot.restart;
      }
      slot.continuation = continuation;
      slot.automaticContinuation = automaticContinuation;
      if (!newThread) {
        const queued = entries.find(entry => entry.kind === "queue" && entry.task === task.id);
        if (queued) {
          delete queued.newThread;
        }
      }
    }
  });
}

export function forgetExecutor(project: string, task: string, preserveTurnRequest = false, stopContinuation = false) {
  return runtimeTransaction(project, entries => {
    if (preserveTurnRequest && entries.some(entry => entry.kind === "slot" && entry.task === task && entry.owner !== process.pid)) {
      throw new TaskboardError("CHAT_BUSY", "Another process owns this task's executor slot.");
    }
    let turnRequest: RuntimeEntry["turnRequest"];
    for (const entry of entries) {
      if (entry.kind !== "slot" || entry.task !== task) continue;
      turnRequest ??= entry.turnRequest;
      entry.launchStopped = true;
      // An active turn can resume its own card after blocking it. Keep the
      // request identity for reconciliation, without keeping a restart binding.
      if (preserveTurnRequest) delete entry.turnRequest;
      delete entry.restart;
      delete entry.revision;
      delete entry.newThread;
    }
    const index = entries.findIndex(entry => entry.kind === "queue" && entry.task === task);
    const queued = entries[index];
    if (queued?.turnRequest && queued.turnDispatched !== false) {
      if (!turnRequest || (queued.turnRequest.clientId === turnRequest.clientId && queued.turnRequest.turnId)) {
        turnRequest = queued.turnRequest;
      }
    }
    if (index >= 0) entries.splice(index, 1);
    if (preserveTurnRequest && (turnRequest || stopContinuation)) {
      entries.push({
        id: "queue:" + task, kind: "queue", owner: 0, task, stoppedTurn: true, turnRequest,
        stoppedTurnConfirmed: queued?.stoppedTurnConfirmed,
      });
      return turnRequest;
    }
  });
}

export function rememberExecutorTurn(project: string, task: string, turnRequest: NonNullable<RuntimeEntry["turnRequest"]>) {
  runtimeTransaction(project, entries => {
    const slot = entries.find(entry => entry.id === context.getStore() && entry.kind === "slot" && entry.task === task);
    if (slot?.launchStopped) throw new TaskboardError("INVALID_TRANSITION", "The executor launch was stopped.");
    if (slot) slot.turnRequest = turnRequest;
    const queued = entries.find(entry => entry.kind === "queue" && entry.task === task &&
      entry.turnRequest?.clientId === turnRequest.clientId && entry.turnRequest.threadId === turnRequest.threadId);
    const pending = queued?.turnRequest;
    if (queued && pending) {
      queued.turnDispatched = true;
      if (turnRequest.turnId && !pending.turnId) {
        queued.turnRequest = turnRequest;
        delete queued.turnRecovery;
      }
    }
  });
}

export function queueEarlyExecutor(project: string, task: QueuedTask, slotId: string, cwd: string,
  origin: Pick<RuntimeEntry, "automaticContinuation" | "manualStart">) {
  runtimeTransaction(project, entries => {
    const slot = entries.find(entry => entry.id === slotId && entry.kind === "slot" &&
      entry.role === "executor" && entry.task === task.id);
    if (!slot || slot.launchStopped || entries.some(entry => entry.kind === "queue" && entry.task === task.id)) {
      throw new TaskboardError("CHAT_BUSY", "This executor no longer owns the launch.");
    }
    entries.push({ id: "queue:" + task.id, kind: "queue", owner: 0, task: task.id,
      revision: task.revision, earlyLaunch: { cwd }, ...origin });
  });
}

export function runtimeTransaction<T>(project: string, action: (entries: RuntimeEntry[]) => T,
  timeoutMs: 0 | 15_000 = 15_000, births?: ReadonlyMap<number, number>): T {
  const { directory } = runtimeLocation(project);
  const path = join(directory, "runtime.json");
  return withRuntimeLock(directory, () => {
    const entries = readEntries(path);
    const before = JSON.stringify(entries);
    const kept = liveEntries(entries, births);
    const result = action(kept);
    if (JSON.stringify(kept) !== before) {
      writeJson(path, kept);
      recordTransitions(project, JSON.parse(before), kept);
    }
    return result;
  }, timeoutMs);
}

export function runtimeEntries(project: string) {
  // Atomic replacement gives readers a complete snapshot without waiting for writers.
  try {
    const local = join(project, ".tasks");
    const snapshot = join(local, "runtime.json");
    if (exists(snapshot)) {
      // An open board can temporarily lose its index while its runtime is intact.
      // Read the local snapshot without rediscovering Git from the caller's thread.
      directory(local);
      return liveEntries(readEntries(snapshot));
    }
    return liveEntries(readEntries(join(runtimeLocation(project).directory, "runtime.json")));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") return [];
    throw error;
  }
}

export type DeferredExecutor = Pick<RuntimeEntry,
  "automaticContinuation" |
  "continuation" | "quotaPaused" | "newThread" | "reviewReturn" | "earlyLaunch" | "restart" | "manualRetry" | "manualStart"> & { revision: number };

export function isManualExecutorRequest(entry: RuntimeEntry) {
  return Boolean(entry.manualStart || entry.manualRetry);
}

type QueuedTask = Pick<Task, "id" | "revision" | "status" | "codexThreadId" | "reviewReturn">;

export function matchesQueuedExecutor(entry: RuntimeEntry, task: QueuedTask) {
  if (entry.kind !== "queue" || entry.stoppedTurn || entry.task !== task.id || task.status !== "in_progress") return false;
  if (entry.reviewReturn) return task.reviewReturn !== undefined && entry.revision === task.reviewReturn;
  if (entry.kimiRejectedAt && entry.linkedThread?.revision === task.revision &&
      entry.linkedThread.codexThreadId === task.codexThreadId) return true;
  if (entry.restart) {
    return (entry.restart.threadId === task.codexThreadId && (entry.revision ?? Infinity) <= task.revision) ||
      (!entry.turnRequest && entry.linkedThread?.revision === task.revision && entry.linkedThread.codexThreadId === task.codexThreadId);
  }
  if (entry.writeProbeRetry) {
    return entry.revision !== undefined && entry.revision <= task.revision &&
      (entry.writeProbeRetry.threadId === task.codexThreadId || entry.linkedThread?.codexThreadId === task.codexThreadId &&
        entry.linkedThread !== undefined);
  }
  if (entry.manualRetry) {
    return entry.revision !== undefined && entry.revision <= task.revision &&
      (task.codexThreadId === entry.manualRetry.threadId ||
        (entry.linkedThread !== undefined && task.codexThreadId === entry.linkedThread.codexThreadId));
  }
  if (entry.earlyLaunch) {
    // The revision is the first card snapshot covered by this launch.
    // Comments and other edits may advance it while the task stays in progress.
    return entry.revision !== undefined && entry.revision <= task.revision &&
      (task.codexThreadId === undefined || task.codexThreadId === entry.linkedThread?.codexThreadId);
  }
  return entry.revision === task.revision || (entry.linkedThread?.revision === task.revision &&
    entry.linkedThread.codexThreadId === task.codexThreadId);
}

export function markQueuedExecutorManual(project: string, task: QueuedTask, requestId: string) {
  return runtimeTransaction(project, entries => {
    const queued = entries.find(entry => entry.id === requestId && matchesQueuedExecutor(entry, task));
    if (!queued) return false;
    if (isManualExecutorRequest(queued)) return true;
    if (entries.some(entry => entry.kind !== "queue" && taskWriterId(entry.task) === task.id)) return false;
    queued.manualStart = true;
    return true;
  });
}

export function queueMissingExecutorContinuations(project: string, tasks: readonly Task[]) {
  return runtimeTransaction(project, entries => {
    const occupied = new Set(entries.map(entry => taskWriterId(entry.task)));
    let changed = false;
    for (const task of tasks) {
      const cwd = task.git?.worktree ?? task.workingDirectory;
      if (occupied.has(task.id) || task.status !== "in_progress" || !task.codexThreadId || !cwd ||
          task.schedule || task.expertPlanReview || task.expertLaunchRequested ||
          task.discussionReturn !== undefined || task.acceptanceRepair) continue;
      // The exact request may have been lost by an older version. Query the saved chat before dispatch.
      entries.push({
        id: randomUUID(), owner: 0, kind: "queue", task: task.id, revision: task.revision,
        restart: { cwd, threadId: task.codexThreadId }, confirmPreviousTurn: true,
        automaticContinuation: true, continuation: { afterDisconnect: true },
        turnRecovery: { attempts: 0, notBefore: 0 },
      });
      changed = true;
    }
    return changed;
  }, 0);
}

export function queueWriteProbeRetry(project: string, slotId: string, task: QueuedTask,
  retry: NonNullable<RuntimeEntry["writeProbeRetry"]>, continuation: RuntimeEntry["continuation"],
  newThread: RuntimeEntry["newThread"]) {
  return runtimeTransaction(project, entries => {
    const slot = entries.find(entry => entry.id === slotId && entry.task === task.id && entry.kind === "slot");
    if (!slot || slot.launchStopped) return false;
    let queued = entries.find(entry => entry.kind === "queue" && entry.task === task.id);
    if (queued) {
      if (!matchesQueuedExecutor(queued, task) || (queued.writeProbeRetry && !slot.turnRequest)) return false;
      if (queued.writeProbeRetry && retry.firstTimeout) {
        // A new request gets its own history checks, but the launch retry is already spent.
        queued.writeProbeRetry.failure = retry.firstTimeout;
      }
      queued.writeProbeRetry ??= retry;
    } else {
      queued = { id: "queue:" + task.id, kind: "queue", owner: 0, task: task.id, revision: task.revision,
        writeProbeRetry: retry, continuation, newThread };
      entries.push(queued);
    }
    // Save the request and the recovery gate together, before releasing the slot.
    if (slot.turnRequest) {
      queued.turnRequest = slot.turnRequest;
      queued.turnDispatched = true;
      queued.confirmPreviousTurn = true;
      queued.turnRecovery = { startTimeout: true, attempts: 0, notBefore: retry.notBefore };
    }
    return true;
  });
}

export function queueExecutorRoutingRetry(project: string, slotId: string, task: QueuedTask, cwd: string,
  notBefore: number, continuation: RuntimeEntry["continuation"]) {
  return runtimeTransaction(project, entries => {
    const slot = entries.find(entry => entry.id === slotId && entry.task === task.id && entry.kind === "slot");
    if (!slot || slot.launchStopped || task.status !== "in_progress" || !task.codexThreadId) return false;
    if (entries.some(entry => matchesQueuedExecutor(entry, task))) return false;
    entries.push({
      id: "queue:" + task.id, kind: "queue", owner: 0, task: task.id, revision: task.revision,
      restart: { threadId: task.codexThreadId, cwd }, routingRetryAt: notBefore, continuation,
    });
    return true;
  });
}

export function queueExecutorWriterRetry(project: string, slotId: string, task: QueuedTask,
  reason: NonNullable<RuntimeEntry["writerRetryReason"]>, now = Date.now()) {
  return runtimeTransaction(project, entries => {
    const slot = entries.find(entry => entry.id === slotId && entry.kind === "slot" && entry.owner === process.pid &&
      entry.task === task.id && entry.revision === task.revision && !entry.launchStopped);
    if (!slot?.restart || slot.restart.threadId !== task.codexThreadId || slot.turnRequest) return false;
    let pending = entries.find(entry => entry.kind === "queue" && entry.task === task.id);
    if (pending) {
      if (!matchesQueuedExecutor(pending, task) || pending.newThread) return false;
      if (pending.confirmPreviousTurn || pending.turnRequest) {
        if (!queuedTurnNotDispatched(pending) || pending.turnRequest?.threadId !== slot.restart.threadId) return false;
        clearQueuedTurnRecovery(pending);
      }
    }
    if (!pending) {
      pending = { id: "queue:" + task.id, kind: "queue", owner: 0, task: task.id, revision: task.revision,
        continuation: slot.continuation };
      entries.push(pending);
    }
    pending.restart ??= slot.restart;
    pending.automaticContinuation ??= slot.automaticContinuation;
    pending.writerRetryAt = now + (pending.writerRetryAt === undefined ? 15_000 : 60_000);
    pending.writerRetryReason = reason;
    return true;
  });
}

export function exhaustExecutorRoutingRetry(project: string, slotId: string, task: string, reason: string) {
  return runtimeTransaction(project, entries => {
    const slot = entries.find(entry => entry.id === slotId && entry.task === task && entry.kind === "slot");
    if (!slot || slot.launchStopped) return false;
    const queued = entries.find(entry => entry.kind === "queue" && entry.task === task && entry.routingRetryAt !== undefined);
    if (!queued) return false;
    queued.routingRetryFailure = reason;
    return true;
  });
}

export function recordWriteProbeRetryFailure(project: string, slotId: string, task: QueuedTask, failure: string,
  outcome?: { rejectedClientId: string } | { unconfirmedTurn: true }, providerDiscovery?: unknown) {
  return runtimeTransaction(project, entries => {
    const slot = entries.find(entry => entry.id === slotId && entry.task === task.id && entry.kind === "slot");
    const queued = entries.find(entry => matchesQueuedExecutor(entry, task));
    if (!slot || slot.launchStopped || !queued?.writeProbeRetry) return false;
    if (outcome && "rejectedClientId" in outcome) {
      if (queued.turnRequest?.clientId !== outcome.rejectedClientId || queued.turnRequest.turnId) return false;
      delete queued.turnRequest;
    }
    if (outcome && "unconfirmedTurn" in outcome) {
      if (!queued.turnRequest || queued.turnRequest.threadId !== task.codexThreadId) return false;
      queued.writeProbeRetry.unconfirmedTurn = true;
    }
    queued.writeProbeRetry.failure = failure;
    if (providerDiscovery !== undefined) queued.writeProbeRetry.providerDiscovery = providerDiscovery;
    return true;
  });
}

export function preserveLegacyFirstLaunch(project: string, task: QueuedTask & Pick<Task, "git" | "workingDirectory">) {
  const cwd = task.git?.worktree ?? task.workingDirectory;
  if (!cwd || task.status !== "in_progress" || task.codexThreadId) return;
  // An older manual queue entry can only be upgraded while it still matches
  // the card, before the next revision is saved.
  const legacy = (entry: RuntimeEntry) => entry.revision === task.revision &&
    !entry.earlyLaunch && !entry.reviewReturn && !entry.restart && !entry.newThread &&
    !entry.quotaPaused && !entry.continuation && !entry.linkedThread && !entry.turnRequest &&
    matchesQueuedExecutor(entry, task);
  if (!runtimeEntries(project).some(legacy)) return;
  runtimeTransaction(project, entries => {
    const pending = entries.find(legacy);
    if (pending) pending.earlyLaunch = { cwd };
  });
}

export function linkQueuedExecutor(project: string, task: QueuedTask, updated: QueuedTask) {
  return runtimeTransaction(project, entries => {
    const entry = entries.find(entry => matchesQueuedExecutor(entry, task));
    if (!entry) return false;
    // Publish the chat binding before saving the card, so either snapshot survives a crash.
    if (entry.reviewReturn && updated.codexThreadId && updated.codexThreadId !== task.codexThreadId &&
        queuedTurnNotDispatched(entry) && entry.turnRequest?.threadId === task.codexThreadId) {
      // The old client ID was never dispatched and cannot be reused on another thread.
      delete entry.turnRequest;
      delete entry.turnDispatched;
      clearQueuedTurnRecovery(entry);
    }
    if (!entry.reviewReturn && updated.revision !== task.revision && updated.codexThreadId) {
      if (task.codexThreadId && task.codexThreadId !== updated.codexThreadId) {
        entry.replacedThread = true;
        // A client ID belongs to one chat. Prepare a new one only after the replacement is linked.
        if (entry.quotaPaused && queuedTurnNotDispatched(entry) && entry.turnRequest?.threadId === task.codexThreadId) {
          delete entry.turnRequest;
          delete entry.turnDispatched;
        }
      }
      if (!entry.earlyLaunch && !entry.manualRetry) entry.revision = task.revision;
      entry.linkedThread = { revision: updated.revision, codexThreadId: updated.codexThreadId };
      if (legacyAutomaticContinuation(entry) && threadAgentProvider(task.codexThreadId) === "kimi" &&
          threadAgentProvider(updated.codexThreadId) === "codex") {
        delete entry.restart;
        clearQueuedTurnRecovery(entry);
      }
    }
    return true;
  });
}

export function prepareQueuedTurn(project: string, task: QueuedTask, threadId: string) {
  return runtimeTransaction(project, entries => {
    const entry = entries.find(entry => matchesQueuedExecutor(entry, task));
    if (!entry) return;
    const previous = entry.turnRequest;
    if (!previous && entry.restart && task.codexThreadId === threadId && entry.linkedThread?.codexThreadId === threadId) {
      entry.restart.threadId = threadId;
    }
    const unsent = queuedTurnNotDispatched(entry);
    const requireTerminal = previous && !unsent && (entry.confirmPreviousTurn || entry.turnDispatched === true);
    if (unsent) clearQueuedTurnRecovery(entry);
    entry.turnRequest ??= { threadId, clientId: randomUUID() };
    if (!previous) entry.turnDispatched = false;
    return { ...entry.turnRequest, recover: Boolean(previous && !unsent), ...(requireTerminal ? { requireTerminal: true } : {}) };
  });
}

export function recordReviewReturnFailure(project: string, task: QueuedTask,
  failure: NonNullable<RuntimeEntry["reviewReturnFailure"]>, rejectedSlot?: string) {
  return runtimeTransaction(project, entries => {
    const queue = entries.find(entry => entry.reviewReturn && matchesQueuedExecutor(entry, task));
    if (!queue) return false;
    if (queue.turnDispatched) {
      const slot = entries.find(entry => entry.id === rejectedSlot && entry.task === task.id && !entry.launchStopped);
      if (!slot?.turnRequest || !queue.turnRequest || slot.turnRequest.clientId !== queue.turnRequest.clientId ||
          queue.turnRequest.turnId) return false;
      delete slot.turnRequest;
      delete queue.turnRequest;
      delete queue.turnDispatched;
    }
    if (queue.confirmPreviousTurn) return false;
    queue.reviewReturnFailure ??= failure;
    return true;
  });
}

const recoveryDelays = [15_000, 60_000, 300_000];

export function waitingForWriter(entry: RuntimeEntry) {
  return entry.turnRecovery?.writerBusy || Boolean(entry.turnRequest && entry.turnRecovery?.reason ===
    "thread " + entry.turnRequest.threadId + " already has an active writer");
}

export function turnRecoveryExhausted(entry: RuntimeEntry) {
  return (entry.turnRecovery?.attempts ?? 0) > recoveryDelays.length &&
    (entry.turnRecovery?.startTimeout === true || !waitingForWriter(entry) || legacyAutomaticContinuation(entry));
}

function rolloutChanged(evidence: RolloutEvidence | undefined) {
  if (!evidence) return false;
  try {
    const stamp = rolloutStamp(evidence.path);
    return stamp !== undefined && stamp !== evidence.stamp;
  } catch {
    return false;
  }
}

export function turnRecoveryDue(entry: RuntimeEntry, now: number) {
  if (!entry.turnRecovery) return true;
  if (entry.turnRecovery.startTimeout) {
    return !turnRecoveryExhausted(entry) && entry.turnRecovery.notBefore <= now;
  }
  if (queuedTurnNotDispatched(entry) || legacyMissingRequest(entry) || legacyRecoveryPlanRefusal(entry)) return true;
  if (waitingForWriter(entry)) {
    return !turnRecoveryExhausted(entry) && entry.turnRecovery.notBefore <= now;
  }
  if (needsLegacyCrashCheck(entry)) return entry.turnRecovery.notBefore <= now;
  return (!turnRecoveryExhausted(entry) && entry.turnRecovery.notBefore <= now) || rolloutChanged(entry.turnRecovery.rollout);
}

export function queuedTurnNotDispatched(entry: RuntimeEntry) {
  return Boolean(entry.turnRequest && !entry.turnRequest.turnId && entry.turnDispatched === false);
}

function clearQueuedTurnRecovery(entry: RuntimeEntry) {
  delete entry.confirmPreviousTurn;
  delete entry.turnRecovery;
  delete entry.recoveryPlan;
}

function legacyMissingRequest(entry: RuntimeEntry) {
  return entry.turnRequest && !entry.turnRequest.turnId && !entry.turnRecovery?.checkedRequestRollout &&
    entry.turnRecovery?.reason === "The queued request was not found in the Codex turn history.";
}

export function legacyAutomaticContinuation(entry: RuntimeEntry) {
  return Boolean(entry.automaticContinuation && entry.restart && entry.confirmPreviousTurn && !entry.turnRequest &&
    !entry.reviewReturn && !entry.writeProbeRetry && entry.routingRetryAt === undefined);
}

function needsLegacyCrashCheck(entry: RuntimeEntry) {
  const reason = entry.turnRecovery?.reason;
  if (entry.reviewReturn) {
    return Boolean(entry.restart && entry.turnRequest?.threadId === entry.restart.threadId &&
      (entry.confirmPreviousTurn || entry.turnDispatched) && !entry.turnRecovery?.legacyCrashChecked &&
      !entry.writeProbeRetry && entry.routingRetryAt === undefined &&
      reason === "Codex has not confirmed the queued turn's completion.");
  }
  return legacyAutomaticContinuation(entry) && !entry.turnRecovery?.legacyCrashChecked &&
    (reason === lastTurnUnconfirmed || reason === "thread not loaded" ||
      reason === "thread not loaded: " + entry.restart?.threadId ||
      missingCodexThread(reason, entry.restart?.threadId));
}

export function legacyRecoveryPlanRefusal(entry: RuntimeEntry) {
  // Older dispatchers stored the complete CLI refusal as a history error.
  return Boolean(entry.restart && entry.turnRequest?.clientId && entry.turnRequest.threadId === entry.restart.threadId &&
    (entry.confirmPreviousTurn || entry.turnDispatched) && entry.turnRecovery?.attempts && !entry.turnRecovery.writerBusy &&
    (entry.turnRecovery.reason === "EXPERT_PLAN_REQUIRED: Assign a responsible specialization for work before launching " + entry.task + "." ||
      entry.turnRecovery.reason === "EXPERT_PLAN_REQUIRED: Assign a responsible specialization for review before launching " + entry.task + "."));
}

function recoveryEntry(entries: RuntimeEntry[], slotId: string | undefined, task: QueuedTask, reference?: TurnReference) {
  const slot = entries.find(entry => entry.id === slotId && entry.kind === "slot" && entry.task === task.id &&
    entry.owner === process.pid && !entry.launchStopped);
  if (!slot) return;
  return entries.find(entry => matchesQueuedExecutor(entry, task) && (entry.confirmPreviousTurn || entry.turnDispatched) &&
    entry.turnRequest?.clientId === reference?.clientId && entry.turnRequest?.threadId === reference?.threadId &&
    entry.turnRequest?.turnId === reference?.turnId);
}

export function beginTurnRecovery(project: string, slotId: string | undefined, task: QueuedTask,
  reference: TurnReference | undefined, manual: boolean, now = Date.now()) {
  const started = runtimeTransaction(project, entries => {
    const entry = recoveryEntry(entries, slotId, task, reference);
    if (!entry || (!manual && !turnRecoveryDue(entry, now))) return false;
    const previous = entry.turnRecovery;
    const legacyPlanRefusal = legacyRecoveryPlanRefusal(entry);
    const recheckRollout = legacyMissingRequest(entry);
    const reset = !previous?.startTimeout &&
      (legacyPlanRefusal || recheckRollout || (!waitingForWriter(entry) && rolloutChanged(previous?.rollout)));
    const attempts = reset ? 1 :
      Math.min((previous?.attempts ?? 0) + 1, recoveryDelays.length + 1);
    const delay = recoveryDelays[Math.min(attempts, recoveryDelays.length) - 1];
    entry.turnRecovery = { ...previous, attempts, notBefore: now + delay,
      ...(needsLegacyCrashCheck(entry) ? { legacyCrashChecked: true } : {}) };
    if (recheckRollout) entry.turnRecovery.checkedRequestRollout = true;
    if (legacyPlanRefusal) {
      entry.recoveryPlan ??= {};
      delete entry.turnRecovery.reason;
    }
    return true;
  });
  if (started && slotId) {
    recordRecovery(project, task.id, slotId);
  }
  return started;
}

export function bindRecoveredExecutorTurn(project: string, slotId: string | undefined, task: QueuedTask,
  reference: TurnReference, turnId: string) {
  return runtimeTransaction(project, entries => {
    const entry = recoveryEntry(entries, slotId, task, reference);
    if (!entry || reference.turnId || !turnId) return;
    entry.turnRequest = { ...reference, turnId };
    return entry.turnRequest;
  });
}

export function recordTurnRecoveryFailure(project: string, slotId: string | undefined, task: QueuedTask,
  reference: TurnReference | undefined, reason: string, rollout?: RolloutEvidence, writerBusy = false) {
  return runtimeTransaction(project, entries => {
    const entry = recoveryEntry(entries, slotId, task, reference);
    if (!entry) return false;
    if (entry.reviewReturn) entry.turnRecovery ??= { attempts: 0, notBefore: 0 };
    if (!entry.turnRecovery) return false;
    // A writer conflict rules out inferring a crash from a later interrupted snapshot.
    if (writerBusy || waitingForWriter(entry)) entry.turnRecovery.writerBusy = true;
    entry.turnRecovery.reason = reason;
    if (rollout) entry.turnRecovery.rollout = rollout;
    return true;
  });
}

export function waitForRecoveryPlan(project: string, slotId: string | undefined, task: QueuedTask, reference: TurnReference, reason: string) {
  return runtimeTransaction(project, entries => {
    const entry = recoveryEntry(entries, slotId, task, reference);
    if (!entry?.restart) return false;
    entry.recoveryPlan = { refusal: { revision: task.revision, reason } };
    delete entry.turnRecovery;
    return true;
  });
}

export function settleCrashedExecutorTurn(project: string, slotId: string | undefined, task: QueuedTask,
  reference: TurnReference | undefined, verdict?: "crashed" | "terminal" | "active" | "without-execution" | "missing") {
  // The caller has verified the turn in Codex, possibly using only the saved client ID.
  return runtimeTransaction(project, entries => {
    const entry = recoveryEntry(entries, slotId, task, reference);
    if (!entry || verdict === "active") return false;
    if (verdict === "missing") {
      if (!legacyAutomaticContinuation(entry) || waitingForWriter(entry)) {
        return false;
      }
      entry.newThread = "missing";
      entry.revision = task.revision;
      delete entry.restart;
    } else if (verdict === "without-execution") {
      if (!(entry.reviewReturn || entry.turnRecovery?.startTimeout) || !reference || reference.threadId !== task.codexThreadId) return false;
    } else if (!entry.restart || (reference
      ? entry.restart.threadId !== reference.threadId
      : !entry.automaticContinuation)) return false;
    delete entry.turnRequest;
    delete entry.turnDispatched;
    delete entry.confirmPreviousTurn;
    delete entry.turnRecovery;
    delete entry.recoveryPlan;
    return true;
  });
}

export function deferExecutor(project: string, task: string, pending?: DeferredExecutor, expectedRevision?: number, onlyIfIdle = false) {
  return runtimeTransaction(project, entries => {
    const index = entries.findIndex(entry => entry.kind === "queue" && entry.task === task);
    const existing = entries[index];
    if (existing?.stoppedTurn) return false;
    if (pending && existing?.revision === pending.revision) return true;
    if (expectedRevision !== undefined && existing?.revision !== expectedRevision) return false;
    if (onlyIfIdle && entries.some(entry => entry.kind !== "queue" && taskWriterId(entry.task) === task)) return false;
    if (existing) entries.splice(index, 1);
    if (pending) entries.push({ id: "queue:" + task, owner: 0, kind: "queue", task, ...pending });
    return Boolean(pending || existing);
  });
}

export function taskWriterId(task: string | undefined) {
  return task?.replace(/^(review|draft):/, "");
}

export function reviewOutcome(project: string, task: string, status: string) {
  recordProvider(project, task, context.getStore(), status);
}

export function registerRuntime(project: string, value: Omit<RuntimeEntry, "id" | "owner">,
  accept: (entries: RuntimeEntry[]) => boolean | AdmissionFailure = () => true) {
  const id = randomUUID();
  function refuse(reason: AdmissionFailure) {
    if (value.kind === "slot") {
      recordAdmissionFailure(project, value.task, id, reason);
    }
    return false;
  }
  const accepted = runtimeTransaction(project, entries => {
    if (value.task && entries.some(entry => entry.kind !== "queue" && (
      (value.maintenanceTask && value.maintenanceTask === taskWriterId(entry.task)) ||
      (entry.maintenanceTask && entry.maintenanceTask === taskWriterId(value.task))
    ))) {
      return refuse("maintenance");
    }
    if (value.task && entries.some(entry => entry.kind !== "queue" &&
        (value.task?.startsWith("draft:") || entry.task?.startsWith("draft:")) &&
        taskWriterId(entry.task) === taskWriterId(value.task))) {
      return refuse("draft-busy");
    }
    let decision;
    try {
      decision = accept(entries);
    } catch (error) {
      if (error instanceof TaskboardError && (error.code === "AUTO_QUEUE_PAUSED" || error.code === "AUTO_MODE_DISABLED")) {
        refuse(error.code === "AUTO_QUEUE_PAUSED" ? "queue-paused" : "auto-disabled");
      }
      throw error;
    }
    if (decision !== true) {
      return refuse(decision || "denied");
    }
    entries.push({ parent: value.kind === "provider" || value.kind === "turn" ? context.getStore() : undefined,
      startedAt: Date.now(), ...value, id, owner: process.pid });
    return true;
  });
  if (!accepted) {
    return;
  }
  const release = (restart: ExecutorRequeueReason = false, budgetPaused = false, turnSettled = false,
    followUp?: ExecutorFollowUp) => runtimeTransaction(project, entries => {
    const index = entries.findIndex(entry => entry.id === id);
    if (index >= 0) {
      const [entry] = entries.splice(index, 1);
      if (entry.kind === "slot" && entry.role === "executor" && entry.turnRequest?.turnId) {
        // An admission or recovery probe alone is not a completed executor run.
        const previous = entries.findIndex(candidate => candidate.kind === "executor-release");
        if (previous >= 0) entries.splice(previous, 1);
        entries.push({ id: "executor-release:" + entry.id, owner: 0, kind: "executor-release", releasedAt: Date.now(),
          releasedTask: entry.task });
      }
      const reason = typeof restart === "string" ? restart : undefined;
      if (restart || followUp) queueRestart(entries, entry, reason, budgetPaused, turnSettled, followUp);
      if (entry.kind === "slot" && entry.role === "executor") return entries;
    }
  });
  return Object.assign(release, { id, run: <T>(callback: () => T) => context.run(id, callback) });
}
