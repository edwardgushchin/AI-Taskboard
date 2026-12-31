import { submissionArtifactHash } from "./artifacts.ts";
import { autoQueuePaused, requireAutoQueue } from "./auto-queue.ts";
import { strings, taskAgentSettings, TaskboardError, type Task } from "./model.ts";
import { exists, readJson, locateBoard, onBoard, sha256, type BoardStore } from "./storage.ts";
import { hasUnresolvedCheckFailure, lintEnvironments, previewSubmission, submitTask } from "./submission.ts";
import { taskQuestionAudience } from "./task-messages.ts";
import { forgetExecutor, runtimeEntries } from "../desktop/board-runtime.ts";
import { reconcileTaskArtifacts } from "./artifact-lifecycle.ts";

type Input = Record<string, unknown>;

function digest(value: unknown) {
  const json = JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return item;
    }
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
  return sha256(Buffer.from(json));
}

function fingerprint(store: BoardStore, task: Task, input: Input) {
  const root = task.git?.worktree ?? task.workingDirectory;
  if (!root) {
    throw new TaskboardError("INVALID_TRANSITION", "The assigned working directory is missing.");
  }
  const files = strings(input.artifacts ?? [], "artifacts").map(source => submissionArtifactHash(root, source));
  const { executor, reviewMode, autoMode, autoModeEnabledAt } = store.index.settings;
  return digest([task.createdAt, task.revision, task.codexThreadId, task.execution, task.agents,
    task.toolGrants, task.git, root, task.attachments, executor, reviewMode, autoMode, autoModeEnabledAt,
    task.history.findLast(event => event.to === "in_progress"), task.expertTeam,
    task.history.findLast(event => event.action === "request-changes" || event.action === "review-note"), input, files]);
}

function executorTurn(store: BoardStore, id: string) {
  return runtimeEntries(store.location.root).find(entry =>
    entry.task === id && entry.kind === "slot" && entry.role === "executor")?.turnRequest?.clientId;
}

function matchesRequest(recovery: NonNullable<Task["submissionRecovery"]>, input: Input) {
  const hash = digest(input);
  return recovery.receipt === hash || recovery.originalReceipt === hash;
}

function rejectStoppedDelivery(task: Task, input: Input) {
  const recovery = task.submissionRecovery;
  // Only watch claims attempts. Initial submissions can still refresh checks or a moved target.
  if (recovery?.phase === "stopped" && recovery.attempts > 0 && matchesRequest(recovery, input)) {
    throw new TaskboardError("INVALID_TRANSITION", "Submission stopped: " + recovery.reason);
  }
}

export function matchingReceipt(task: Task, input: Input) {
  rejectStoppedDelivery(task, input);
  const recovery = task.submissionRecovery;
  return task.status === "review" && recovery?.phase === "review" && matchesRequest(recovery, input);
}

function requirePendingSubmission(store: BoardStore, task: Task, pending: NonNullable<Task["submissionRecovery"]>,
    input = pending.input) {
  const { id } = task;
  requireAutoQueue(store.index.settings, id);
  const turn = executorTurn(store, id);
  if (task.status !== "in_progress" || task.revision !== pending.revision || (turn && turn !== pending.turn) ||
      !taskAgentSettings(task, "executor", store.index.settings) || task.awaitingAnswer || task.awaitingOwnerAnswer ||
      taskQuestionAudience(task) || hasUnresolvedCheckFailure(task)) {
    throw new TaskboardError("INVALID_TRANSITION", "Submission is no longer authorized.");
  }
  if (!input || !pending.input || pending.receipt !== digest(pending.input) || pending.receipt !== digest(input) ||
      pending.fingerprint !== fingerprint(store, task, input)) {
    throw new TaskboardError("STALE_SNAPSHOT", "Submission changed.");
  }
  // An interrupted Git transaction already owns the index. submitTask verifies its signed snapshot.
  if (exists(store.pendingPath(id))) {
    // The Git writer signs the serialized intent in its original field order.
    const intent = readJson(store.pendingPath(id));
    if (sha256(Buffer.from(JSON.stringify(intent))) !== pending.intentHash) {
      throw new TaskboardError("STALE_SNAPSHOT", "The interrupted Git operation changed.");
    }
  }
  return input;
}

// Keep the revision used to sign preview. Only a confirmed submit can arm replay.
export function prepareSubmission(store: BoardStore, task: Task, input: Input, original = input) {
  rejectStoppedDelivery(task, original);
  const prior = task.submissionRecovery;
  if (prior?.phase === "waiting") {
    requirePendingSubmission(store, task, prior, input);
    if (prior.attempts >= 3) {
      throw new TaskboardError("PENDING_OPERATION", "Submission retry limit reached.");
    }
    return task;
  }
  if (task.status !== "in_progress" || task.schedule || !input.token || !store.index.settings.autoMode ||
      exists(store.pendingPath(task.id))) {
    return task;
  }
  const receipt = digest(input);
  const originalReceipt = input.token !== original.token ? digest(original)
    : prior?.receipt === receipt ? prior.originalReceipt : undefined;
  if (autoQueuePaused(store.index.settings, task.id)) {
    // Only a token refresh needs to carry the original hash across the desktop/CLI boundary.
    const manual: Task = { ...task, submissionRecovery: {
      phase: "stopped", reason: "AUTO_QUEUE_PAUSED", attempts: 0,
      revision: task.revision, receipt, originalReceipt,
    } };
    return input.token === original.token ? manual : store.save(manual);
  }
  return store.save({ ...task, submissionRecovery: {
    phase: "waiting", reason: "Awaiting submission confirmation", revision: task.revision,
    originalReceipt,
    receipt, input, turn: executorTurn(store, task.id), fingerprint: fingerprint(store, task, input), attempts: 0,
    nextAt: new Date(Date.now() + 10_000).toISOString(),
  } });
}

function failed(store: BoardStore, task: Task, error: unknown) {
  const recovery = task.submissionRecovery!;
  const { attempts, revision, receipt, originalReceipt } = recovery;
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "SUBMISSION_FAILED";
  const retry = ["BOARD_BUSY", "CLI_UNAVAILABLE", "EBUSY", "EAGAIN", "ETIMEDOUT"].includes(code);
  return store.save({ ...task, submissionRecovery: retry && attempts < 3
    ? { ...recovery, reason: code, nextAt: new Date(Date.now() + 10_000 * (attempts + 1)).toISOString() }
    : { phase: "stopped", reason: retry ? "Retry limit: " + code : code, attempts, revision, receipt, originalReceipt } });
}

export function confirmedSubmission(store: BoardStore, task: Task, input: Input,
    environments: Awaited<ReturnType<typeof lintEnvironments>> | undefined) {
  if (matchingReceipt(task, input) && !exists(store.pendingPath(task.id))) {
    return task;
  }
  const prepared = prepareSubmission(store, task, input);
  try {
    const recovery = prepared.submissionRecovery;
    if (recovery?.phase === "stopped" && recovery.attempts === 0 && recovery.reason === "AUTO_QUEUE_PAUSED" &&
        recovery.receipt === digest(input) && recovery.revision === prepared.revision) {
      // Use the normal receipt transition without persisting a waiting request.
      const manual: Task = { ...prepared, submissionRecovery: { ...recovery, phase: "waiting" } };
      return submitTask(store, manual, input, environments);
    }
    return submitTask(store, prepared, input, environments);
  } catch (error) {
    if (prepared.submissionRecovery?.phase === "waiting") {
      const latest = store.card(task.id);
      if (latest.submissionRecovery?.phase === "waiting") {
        failed(store, latest, error);
      }
    }
    throw error;
  }
}

export async function recoverSubmission(project: string, id: string) {
  const location = locateBoard(project);
  const read = () => onBoard(location, store => ({ store, task: store.card(id) }));
  const saved = read().task.submissionRecovery;
  if (!saved?.input || saved.phase !== "waiting" || !saved.nextAt || Date.parse(saved.nextAt) > Date.now()) {
    return;
  }
  const claimed = onBoard(location, store => {
    const task = store.card(id);
    const pending = task.submissionRecovery;
    if (pending?.phase !== "waiting" || pending.receipt !== saved.receipt || pending.nextAt !== saved.nextAt) {
      return;
    }
    if (pending.attempts >= 3) {
      failed(store, task, { code: "CLI_UNAVAILABLE" });
      return;
    }
    return store.save({ ...task, submissionRecovery: {
      ...pending, attempts: pending.attempts + 1, nextAt: new Date(Date.now() + 60_000).toISOString(),
    } }).submissionRecovery;
  });
  if (!claimed) {
    return;
  }
  let environments: Awaited<ReturnType<typeof lintEnvironments>> | undefined;
  let probeFailure: unknown;
  try {
    environments = await lintEnvironments(project, saved.input, read);
  } catch (error) {
    probeFailure = error;
  }
  const submitted = onBoard(location, store => {
    const task = store.card(id);
    const pending = task.submissionRecovery;
    if (pending?.phase !== "waiting" || pending.receipt !== saved.receipt || pending.nextAt !== claimed.nextAt ||
        pending.attempts !== claimed.attempts) {
      return false;
    }
    try {
      if (probeFailure) {
        throw probeFailure;
      }
      const input = requirePendingSubmission(store, task, pending);
      if (!exists(store.pendingPath(id))) {
        const { preview } = previewSubmission(store, task, true, input);
        if (preview.token !== input.token) {
          throw new TaskboardError("STALE_SNAPSHOT", "Prepare a new preview.");
        }
      }
      submitTask(store, task, input, environments);
      return true;
    } catch (error) {
      const latest = store.card(id);
      if (latest.submissionRecovery?.phase === "waiting") {
        failed(store, latest, error);
      }
      return latest.status === "review";
    }
  });
  if (submitted) {
    forgetExecutor(project, id);
    reconcileTaskArtifacts(location, id);
  }
}
