import { compareAcceptedTree } from "./acceptance.ts";
import { readTask } from "./archive.ts";
import { acceptedMaterials } from "./retention.ts";
import { allTaskArtifacts, reviewArtifactFiles } from "./artifacts.ts";
import { dependencyStatus, unfinishedDependencies } from "./dependencies.ts";
import { approvalRequirements, expertStagesStatus, skillCommandSeconds } from "./expert-team.ts";
import { readBackup, resolveSavedChanges } from "./saved-changes.ts";
import { TaskboardError, type Task } from "./model.ts";
import type { BoardLocation, BoardStore } from "./storage.ts";
import { exists, onBoard, readJson, taskStartInProgress } from "./storage.ts";
import { currentReviewApproval, latestTargetResponse, targetChangeQuestion, taskQuestionState } from "./task-messages.ts";
import { sharedArea, writeBlocker } from "./write-plan.ts";
import { isAncestor, resolveCommit } from "./git.ts";
import { taskWithCurrentWorktree } from "./worktree.ts";

function writeTarget(task: Task) {
  if (task.status === "done" || task.status === "cancelled" || task.workingDirectory || !task.writePlan) {
    return undefined;
  }
  return task.git?.target ?? task.writePlan.target;
}

function* writePeers(store: BoardStore, task: Task) {
  for (const id of Object.keys(store.index.tasks)) {
    if (id !== task.id) {
      yield store.captureCard(id)();
    }
  }
}

export function launchOverlap(store: BoardStore, task: Task) {
  if (!writeTarget(task) || !task.writePlan?.files.some(file => file.area)) {
    return;
  }
  return writeBlocker(task, launchingPeers(store, task));
}

function* launchingPeers(store: BoardStore, task: Task) {
  for (const peer of writePeers(store, task)) {
    if (peer.status === "ready" && peer.writePlan) {
      // The checkout runs outside the board lock. An abandoned intent owns no area.
      const path = store.pendingPath(peer.id);
      if (exists(path) && taskStartInProgress(store.location, peer.id)) {
        const pending = readJson(path) as { action?: string; target?: string };
        if (pending.action === "start" && pending.target) {
          yield { ...peer, checkoutTarget: pending.target };
          continue;
        }
      }
    }
    yield peer;
  }
}

function* integratedPeers(store: BoardStore, task: Task) {
  yield* writePeers(store, task);
  const started = task.history.find(event => event.action === "start")?.at;
  if (started) {
    for (const [id, link] of Object.entries(store.index.archive)) {
      if (link.status === "done" && link.closedAt >= started) {
        yield readTask(store, id);
      }
    }
  }
}

export function resumeContext(store: BoardStore, task: Task) {
  const repo = store.location.repository;
  if (!task.git || !task.writePlan?.files.some(file => file.area) || !repo) {
    return;
  }
  const { target, base } = task.git;
  const head = resolveCommit(repo.root, target);
  if (!head || (head !== base && !isAncestor(repo.root, base, head))) {
    throw new TaskboardError("GIT_FAILED", "Cannot verify " + base + " on " + target + ". Check the target before resuming " + task.id);
  }
  if (base === head) {
    return;
  }
  const changes = [];
  for (const peer of integratedPeers(store, task)) {
    const accepted = peer.git?.accepted;
    if (peer.status !== "done" || !accepted || !sharedArea(task, peer) || isAncestor(repo.root, accepted, base)) {
      continue;
    }
    if (!isAncestor(repo.root, accepted, head)) {
      throw new TaskboardError("GIT_FAILED", peer.id + " commit " + accepted + " is missing from " + target);
    }
    const files = task.writePlan.files.filter(file => file.area && peer.writePlan?.files.some(other =>
      other.path === file.path && other.area === file.area));
    changes.push({ id: peer.id, accepted, files });
  }
  return changes.length ? { target, head, changes } : undefined;
}

function writeWarnings(store: BoardStore, task: Task) {
  const target = writeTarget(task);
  if (!store.location.repository || !target || !task.writePlan) {
    return {};
  }
  const paths = new Set(task.writePlan.files.map(file => file.path));
  const warnings = [];
  for (const other of writePeers(store, task)) {
    if (writeTarget(other) !== target || !other.writePlan) {
      continue;
    }
    for (const file of other.writePlan.files) {
      if (paths.has(file.path)) {
        warnings.push({ id: other.id, ...file });
      }
    }
  }
  return warnings.length ? { writeWarnings: warnings } : {};
}

export function readTaskDetails(location: BoardLocation, id: string, timeoutMs?: number, view?: "board") {
  const { store, task, backup, details } = onBoard(location, store => {
    const task = readTask(store, id, view);
    const artifacts = task.status === "review" ? reviewArtifactFiles(store, task) : allTaskArtifacts(store, task.id);
    const details = {
      ...writeWarnings(store, task),
      artifacts,
      ...acceptedMaterials(store, task, artifacts),
      ...(task.status === "draft" ? { approvalRequirements: approvalRequirements(task, store.index.settings) } : {}),
      ...(task.dependencies?.length ? {
        unfinishedDependencies: unfinishedDependencies(task, dependency => dependencyStatus(store, dependency)),
      } : {}),
    };
    return { store, task, backup: readBackup(store, task), details };
  }, timeoutMs);
  // The snapshot is complete. Git can be slow and needs no board lock.
  const current = taskWithCurrentWorktree(store, task);
  const response = latestTargetResponse(task);
  const target = task.git && location.repository && targetChangeQuestion(task)
    ? resolveCommit(location.repository.root, task.git.target) : undefined;
  const active = response && response.targetHead === target ? response : undefined;
  const work = task.expertTeam?.work;
  const skillCommandLimits = work && [work, ...work.stages].flatMap(scope =>
    Object.entries(scope.skillChecks ?? {}).flatMap(([skill, check]) => {
      if (!("command" in check) || check.documentPolicy) {
        return [];
      }
      return [{
        key: "key" in scope ? scope.key : undefined,
        skill,
        timeoutSeconds: skillCommandSeconds(check),
        timeoutReason: check.timeoutReason ?? "default",
      }];
    }));
  const savedChanges = resolveSavedChanges(location.repository?.root, task, backup);
  return {
    ...current,
    ...details,
    skillCommandLimits,
    ...(task.expertTeam ? { expertStageStatus: {
      work: expertStagesStatus(task, "work"), review: expertStagesStatus(task, "review", target),
    } } : {}),
    ...taskQuestionState(task, active),
    ...(active?.responsible && currentReviewApproval(task)?.reviewApproval?.targetHead !== target ? { reviewHandoff: active } : {}),
    savedChanges,
    ...(task.status === "done" ? {
      acceptedTreeMatchesSubmission: compareAcceptedTree(location.repository, task.git),
    } : {}),
  };
}
