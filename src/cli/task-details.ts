import { compareAcceptedTree } from "./acceptance.ts";
import { readTask } from "./archive.ts";
import { allTaskArtifacts, reviewArtifactFiles } from "./artifacts.ts";
import { dependencyStatus, unfinishedDependencies } from "./dependencies.ts";
import { approvalRequirements, expertStagesStatus } from "./expert-team.ts";
import { readBackup, resolveSavedChanges } from "./saved-changes.ts";
import type { BoardLocation } from "./storage.ts";
import { onBoard } from "./storage.ts";
import { taskQuestionState } from "./task-messages.ts";
import { taskWithCurrentWorktree } from "./worktree.ts";

export function readTaskDetails(location: BoardLocation, id: string, timeoutMs?: number, view?: "board") {
  const { store, task, backup, details } = onBoard(location, store => {
    const task = readTask(store, id, view);
    const details = {
      artifacts: task.status === "review" ? reviewArtifactFiles(store, task) : allTaskArtifacts(store, task.id),
      ...taskQuestionState(task),
      ...(task.status === "draft" ? { approvalRequirements: approvalRequirements(task, store.index.settings) } : {}),
      ...(task.expertTeam ? { expertStageStatus: {
        work: expertStagesStatus(task, "work"), review: expertStagesStatus(task, "review"),
      } } : {}),
      ...(task.dependencies?.length ? {
        unfinishedDependencies: unfinishedDependencies(task, dependency => dependencyStatus(store, dependency)),
      } : {}),
    };
    return { store, task, backup: readBackup(store, task), details };
  }, timeoutMs);
  // The snapshot is complete. Git can be slow and needs no board lock.
  const current = taskWithCurrentWorktree(store, task);
  const savedChanges = resolveSavedChanges(location.repository?.root, task, backup);
  return {
    ...current,
    ...details,
    savedChanges,
    ...(task.status === "done" ? {
      acceptedTreeMatchesSubmission: compareAcceptedTree(location.repository, task.git),
    } : {}),
  };
}
