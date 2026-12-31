import { join, relative } from "node:path";
import { reconcileMaterials } from "./retention.ts";
import { readTask } from "./archive.ts";
import {
  artifactFiles, artifactSourceExists, discardTaskArtifacts, isQaArtifact, matchesSavedSource, removeSavedSource, submittedQaSources,
} from "./artifacts.ts";
import { git, isolatedWorktreesDirectory } from "./git.ts";
import type { Task } from "./model.ts";
import { directory, exists, onBoard, withTaskStartLock } from "./storage.ts";
import type { BoardLocation, BoardStore } from "./storage.ts";
import { findTaskWorktree, gitStatus, requireNoGitOperation, taskResourcesInUse, usableWorktree } from "./worktree.ts";

export function reconcileTaskArtifacts(location: BoardLocation, id: string): void {
  try {
    withTaskStartLock(location, id, () => onBoard(location, store => {
      if (exists(store.pendingPath(id)) || taskResourcesInUse(store, id)) return;
      if (Object.hasOwn(store.index.archive, id)) {
        discardClosedArtifacts(store, readTask(store, id));
        return;
      }
      const task = store.card(id);
      if (task.status === "done" || task.status === "cancelled") {
        discardClosedArtifacts(store, task);
      } else if (task.status === "review" && (!task.acceptanceRepair || task.acceptanceRepair.phase === "checking" ||
          (task.acceptanceRepair.phase === "failed" && task.result?.retention?.needsConfirmation))) {
        removeSubmittedQa(store, task);
      }
    }, 0), 0);
  } catch {
    // The operation is best effort. The next maintenance pass checks the live
    // card and retries anything still registered in the artifact manifest.
  }
}

function discardClosedArtifacts(store: BoardStore, task: Task): void {
  const repo = store.location.repository;
  if (repo && task.git) {
    const item = findTaskWorktree(repo, task.git);
    // Worktree cleanup may still need the checksums to remove registered originals.
    if (item && !item.prunable && exists(item.path)) {
      const path = usableWorktree(item);
      directory(path);
      const submitted = submittedQaSources(task);
      const originals = artifactFiles(store, task.id).filter(({ source, sha256 }) =>
        !isQaArtifact(source) || submitted.get(source) === sha256);
      if (originals.length) {
        const ignored = new Set(git(path, ["--literal-pathspecs", "ls-files", "-z", "--others", "--ignored",
          "--exclude-standard", "--", ...originals.map(({ source }) => source)]).split("\0"));
        if (originals.some(artifact => ignored.has(artifact.source) && matchesSavedSource(path, artifact))) return;
      }
    }
  }
  reconcileMaterials(store, task);
  discardTaskArtifacts(store, task.id);
}

function removeSubmittedQa(store: BoardStore, task: Task): void {
  if (!task.result?.qaArtifacts?.length || !task.git) return;
  const repo = store.location.repository;
  if (!repo) return;
  const expected = join(repo.root, isolatedWorktreesDirectory);
  const root = join(expected, task.id);
  if (!exists(root)) return;
  directory(expected);
  directory(root);
  const submitted = submittedQaSources(task);
  if (![...submitted.keys()].some(source => {
    try { return artifactSourceExists(root, source); }
    catch { return false; }
  })) return;
  const item = findTaskWorktree(repo, task.git);
  if (!item || item.locked || item.prunable || relative(root, item.path)) return;
  const path = usableWorktree(item);
  requireNoGitOperation(path);
  if (gitStatus(path, "tracked")) return;
  const ignored = new Set(git(path, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ".tasks/qa"]).split("\0"));
  for (const artifact of artifactFiles(store, task.id)) {
    if (ignored.has(artifact.source) && submitted.get(artifact.source) === artifact.sha256) {
      try { removeSavedSource(path, artifact); }
      catch { /* Retry this file independently on the next pass. */ }
    }
  }
}
