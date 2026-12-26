import { existsSync } from "node:fs";
import { relative } from "node:path";
import { probeRust } from "../desktop/local-rust.ts";
import { deslopBinary } from "../desktop/deslop-please.ts";
import { submissionSettings } from "../desktop/project-check-settings.ts";
import { autoQueuePaused } from "./auto-queue.ts";
import { dependencyStatus, unfinishedDependencies } from "./dependencies.ts";
import { isAncestor, resolveCommit } from "./git.ts";
import { isManual } from "./manual-board.ts";
import { record, requireRevision, TaskboardError, type Task } from "./model.ts";
import { onBoard, sha256, type BoardLocation, type BoardStore } from "./storage.ts";
import { hasUnresolvedCheckFailure, taskCheckout } from "./submission.ts";
import { taskQuestionAudience } from "./task-messages.ts";
import { changeTask } from "./tasks.ts";

type Candidate = Pick<Task, "id" | "revision" | "status" | "blocked">;

// The Windows and WSL copies of an owner rule differ in display name and platform.
function requiredChecks(settings: ReturnType<typeof submissionSettings>) {
  const keys = settings.rules.filter(rule => rule.mode === "required").map(rule =>
    sha256(Buffer.from(JSON.stringify([rule.program, rule.args, rule.cwd, rule.stages, rule.patterns]))));
  return [...new Set(keys)];
}

export function armRecovery(project: string, task: Task, kind: unknown) {
  if (kind !== "windows-wsl") {
    throw new TaskboardError("INVALID_INPUT", "Expected recovery: windows-wsl.");
  }
  const block = task.blocked;
  const event = task.history.findLast(entry => entry.to === "blocked");
  if (task.status !== "blocked" || !block || event?.actor !== "agent" || event.from !== "in_progress" ||
      block.executorStopped || block.unconfirmedTurn || block.retryExecutor || block.skillCommand ||
      !task.git?.worktree || task.acceptanceRepair || task.expertStage || hasUnresolvedCheckFailure(task)) {
    throw new TaskboardError("INVALID_TRANSITION", "Expected an executor blocked only by the Rust check environment.");
  }
  const condition = block.recovery?.condition ?? block.condition;
  const required = requiredChecks(submissionSettings(project));
  return { ...task, blocked: { ...block, recovery: { kind, condition, required } as const } };
}

function queueWait(store: BoardStore, task: Task) {
  const settings = store.index.settings;
  if (!settings.autoMode || isManual(settings)) {
    return "Automatic mode is off.";
  }
  if (autoQueuePaused(settings, task.id) || task.schedule?.paused) {
    return "Queue paused or task held.";
  }
  if (task.awaitingAnswer || task.awaitingOwnerAnswer || taskQuestionAudience(task)) {
    return "Waiting for a decision.";
  }
  const pending = unfinishedDependencies(task, id => dependencyStatus(store, id));
  if (pending.length) {
    return "Waiting for " + pending.join(", ");
  }
  if (existsSync(store.pendingPath(task.id))) {
    return "Finish the pending operation first.";
  }
}

function checkGit(store: BoardStore, task: Task) {
  const { path, context: git } = taskCheckout(store, task);
  const target = resolveCommit(path, git.target);
  const head = resolveCommit(path, "HEAD");
  if (!target || !head || !git.worktree || relative(path, git.worktree) ||
      !isAncestor(path, git.base, head) || !isAncestor(path, git.base, target)) {
    throw new TaskboardError("TARGET_CHANGED", "Check the original worktree, base and target branch.");
  }
}

function environment(project: string) {
  const settings = submissionSettings(project);
  const { trustedRustWsl, version, rules } = settings;
  if (!trustedRustWsl) {
    throw new TaskboardError("CHECKS_REQUIRED", "Windows + WSL is not enabled for this project.");
  }
  if (!rules.some(rule => rule.mode === "required" && rule.trustedRustWsl === trustedRustWsl)) {
    throw new TaskboardError("CHECKS_REQUIRED", "No mandatory Rust checks in the project profile.");
  }
  if (rules.some(rule => rule.mode === "required" && rule.program === "deslop-please") && !existsSync(deslopBinary)) {
    throw new TaskboardError("CHECKS_REQUIRED", "Install deslop-please for the mandatory project check.");
  }
  const architecture = rules.some(rule => rule.mode === "required" && rule.program === "rust-architecture");
  return { trustedRustWsl, version, architecture, required: requiredChecks(settings) };
}

// Probe once per board, outside the write lock. A manual resume or a newer block wins.
export async function recoverChecks(location: BoardLocation, candidates: Candidate[], signal?: AbortSignal) {
  const project = location.root;
  let failure: string | undefined;
  let profile: ReturnType<typeof environment> | undefined;
  try {
    profile = environment(project);
    const platforms = await probeRust(profile.trustedRustWsl);
    if (profile.architecture && platforms.some(platform => !platform.versions.rustc.startsWith("rustc 1.92."))) {
      failure = "rust-architecture requires rustc 1.92.x on Windows and WSL.";
    }
  } catch (error) {
    failure = (error as Error).message;
  }
  for (const candidate of candidates) {
    if (signal?.aborted) {
      return;
    }
    let issue = failure;
    if (!issue) {
      try {
        const { store, task } = onBoard(location, store => ({ store, task: store.card(candidate.id) }));
        if (task.revision !== candidate.revision || task.status !== "blocked") {
          continue;
        }
        checkGit(store, task);
      } catch (error) {
        issue = (error as Error).message;
      }
    }
    onBoard(location, store => {
      const task = store.card(candidate.id);
      const block = task.blocked;
      const retry = block?.recovery;
      if (task.status !== "blocked" || task.revision !== candidate.revision || !block || retry?.kind !== "windows-wsl") {
        return;
      }
      if (hasUnresolvedCheckFailure(task)) {
        const condition = retry.condition + "\nResolve the required check failure before automatic recovery.";
        const blocked = { ...block, recovery: undefined, condition };
        store.save(record({ ...task, blocked }, "check-environment", "agent", "blocked", condition));
        return;
      }
      if (!issue && profile) {
        const current = environment(project);
        if (current.version !== profile.version || current.trustedRustWsl !== profile.trustedRustWsl) {
          return;
        }
        issue = retry.required.some(key => !current.required.includes(key))
          ? "Restore the mandatory checks or confirm the changed requirements with retry-checks."
          : queueWait(store, task);
      }
      if (issue) {
        const condition = retry.condition + "\nWindows + WSL: " + issue;
        if (block.condition !== condition) {
          store.save(record({ ...task, blocked: { ...block, condition } }, "check-environment", "agent", "blocked", condition));
        }
        return;
      }
      const reason = "Windows + WSL " + profile?.trustedRustWsl + " verified. Run a fresh preview and required checks before submission.";
      store.save(changeTask(task, "unblock", { revision: task.revision, reason }));
    });
  }
}

export async function retryChecks(location: BoardLocation, id: string, input: Record<string, unknown>) {
  const task = onBoard(location, store => {
    const current = store.card(id);
    requireRevision(current, input.revision, true);
    if (current.status === "blocked" && current.blocked?.recovery && input.recovery === undefined) {
      return current;
    }
    const armed = armRecovery(location.root, current, input.recovery);
    return store.save(record(armed, "check-environment", "manager", "blocked", "Wait for Windows + WSL."));
  });
  await recoverChecks(location, [task]);
  return onBoard(location, store => store.card(id));
}
