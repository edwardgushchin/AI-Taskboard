import { compareAcceptedTree } from "./acceptance.ts";
import { readTask } from "./archive.ts";
import { allTaskArtifacts, reviewArtifactFiles } from "./artifacts.ts";
import { dependencyStatus, unfinishedDependencies } from "./dependencies.ts";
import { approvalRequirements, expertStagesStatus } from "./expert-team.ts";
import type { Task } from "./model.ts";
import { describeSavedChanges } from "./saved-changes.ts";
import type { BoardLocation, BoardStore } from "./storage.ts";
import { onBoard } from "./storage.ts";
import { taskQuestionState } from "./task-messages.ts";
import { taskWithCurrentWorktree } from "./worktree.ts";

export function collectTaskDetails(store: BoardStore, stored: Task) {
  const task = taskWithCurrentWorktree(store, stored);
  const details = {
    artifacts: task.status === "review" ? reviewArtifactFiles(store, task) : allTaskArtifacts(store, task.id),
    savedChanges: describeSavedChanges(store, task),
    ...taskQuestionState(task),
    ...(task.status === "draft" ? { approvalRequirements: approvalRequirements(task, store.index.settings) } : {}),
    ...(task.expertTeam ? { expertStageStatus: {
      work: expertStagesStatus(task, "work"), review: expertStagesStatus(task, "review"),
    } } : {}),
    ...(task.dependencies?.length ? {
      unfinishedDependencies: unfinishedDependencies(task, dependency => dependencyStatus(store, dependency)),
    } : {}),
  };
  return { task, details };
}

export function addAcceptedTreeDetails(location: BoardLocation, task: Pick<Task, "status" | "git">) {
  return task.status === "done"
    ? { acceptedTreeMatchesSubmission: compareAcceptedTree(location.repository, task.git) }
    : undefined;
}

export function readTaskDetails(location: BoardLocation, id: string) {
  const { task, details } = onBoard(location, store => collectTaskDetails(store, readTask(store, id)));
  return { ...task, ...details, ...addAcceptedTreeDetails(location, task) };
}
