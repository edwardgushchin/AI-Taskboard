import { compareAcceptedTree } from "./acceptance.ts";
import { readTask } from "./archive.ts";
import { allTaskArtifacts, reviewArtifactFiles } from "./artifacts.ts";
import { dependencyStatus, unfinishedDependencies } from "./dependencies.ts";
import { approvalRequirements, expertStagesStatus } from "./expert-team.ts";
import { readBackup, resolveSavedChanges } from "./saved-changes.ts";
import type { Task } from "./model.ts";
import type { BoardLocation, BoardStore } from "./storage.ts";
import { onBoard } from "./storage.ts";
import { currentReviewApproval, latestTargetResponse, targetChangeQuestion, taskQuestionState } from "./task-messages.ts";
import { resolveCommit } from "./git.ts";
import { taskWithCurrentWorktree } from "./worktree.ts";

function writeTarget(task: Task) {
  if (task.status === "done" || task.status === "cancelled" || task.workingDirectory || !task.writePlan) {
    return undefined;
  }
  return task.git?.target ?? task.writePlan.target;
}

function writeWarnings(store: BoardStore, task: Task) {
  const target = writeTarget(task);
  if (!store.location.repository || !target || !task.writePlan) {
    return {};
  }
  const paths = new Set(task.writePlan.files.map(file => file.path));
  const warnings = [];
  for (const id of Object.keys(store.index.tasks)) {
    if (id === task.id) {
      continue;
    }
    // Inspect peers without triggering storage upgrades on unrelated cards.
    const other = store.captureCard(id)();
    if (writeTarget(other) !== target || !other.writePlan) {
      continue;
    }
    for (const file of other.writePlan.files) {
      if (paths.has(file.path)) {
        warnings.push({ id, ...file });
      }
    }
  }
  return warnings.length ? { writeWarnings: warnings } : {};
}

export function readTaskDetails(location: BoardLocation, id: string, timeoutMs?: number, view?: "board") {
  const { store, task, backup, details } = onBoard(location, store => {
    const task = readTask(store, id, view);
    const details = {
      ...writeWarnings(store, task),
      artifacts: task.status === "review" ? reviewArtifactFiles(store, task) : allTaskArtifacts(store, task.id),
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
  const savedChanges = resolveSavedChanges(location.repository?.root, task, backup);
  return {
    ...current,
    ...details,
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
