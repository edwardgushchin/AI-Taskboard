import { existsSync } from "node:fs";
import { relative } from "node:path";
import { probeRust } from "../desktop/local-rust.ts";
import { deslopBinary, probeDeslop } from "../desktop/deslop-please.ts";
import { checkSettingsKey, submissionSettings } from "../desktop/project-check-settings.ts";
import { autoQueuePaused } from "./auto-queue.ts";
import { dependencyStatus, unfinishedDependencies } from "./dependencies.ts";
import { inspectMergeTree, isAncestor, resolveCommit } from "./git.ts";
import { isManual } from "./manual-board.ts";
import { text, record, requireRevision, TaskboardError, type Task } from "./model.ts";
import { onBoard, sha256, type BoardLocation, type BoardStore } from "./storage.ts";
import { checkRepairArtifacts, hasUnresolvedCheckFailure, taskCheckout } from "./submission.ts";
import { taskQuestionAudience } from "./task-messages.ts";
import { changeTask } from "./tasks.ts";

type Candidate = Pick<Task, "id" | "revision" | "status" | "blocked" | "acceptanceRepair">;

// The Windows and WSL copies of an owner rule differ in display name and platform.
function requiredChecks(settings: ReturnType<typeof submissionSettings>) {
  const keys = settings.rules.filter(rule => rule.mode === "required").map(rule =>
    sha256(Buffer.from(JSON.stringify([rule.program, rule.args, rule.cwd, rule.stages, rule.patterns]))));
  return [...new Set(keys)];
}

function recoveryPlan(project: string, kind: unknown) {
  if (kind !== "windows-wsl" && kind !== "deslop-please") {
    throw new TaskboardError("INVALID_INPUT", "Expected recovery: windows-wsl or deslop-please.");
  }
  const settings = submissionSettings(project);
  if (kind === "deslop-please") {
    requireDeslop(settings);
  }
  return { kind, required: requiredChecks(settings), project: checkSettingsKey(project) } as const;
}

export function armRecovery(project: string, task: Task, kind: unknown) {
  const plan = recoveryPlan(project, kind);
  const block = task.blocked;
  const event = task.history.findLast(entry => entry.to === "blocked");
  if (task.status !== "blocked" || !block || event?.actor !== "agent" || event.from !== "in_progress" ||
      block.executorStopped || block.unconfirmedTurn || block.retryExecutor || block.skillCommand ||
      !task.git?.worktree || task.acceptanceRepair || task.expertStage || hasUnresolvedCheckFailure(task)) {
    throw new TaskboardError("INVALID_TRANSITION", "Expected an executor blocked only by the check environment.");
  }
  const condition = block.recovery?.condition ?? block.condition;
  return { ...task, blocked: { ...block, recovery: { ...plan, condition } } };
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
  if (task.acceptanceRepair) {
    if (!git.submission || head === git.submission.sha || !isAncestor(path, git.submission.sha, head) ||
        !isAncestor(path, task.acceptanceRepair.recovery?.originalTarget ?? task.acceptanceRepair.targetHead, head)) {
      throw new TaskboardError("REPAIR_UNFINISHED", "Commit the conflict resolution on the original task branch.");
    }
    if (!isAncestor(path, target, head) && inspectMergeTree(path, target, head).status !== "clean") {
      throw new TaskboardError("TARGET_CHANGED", "Resolve compatibility with the new target before retrying.");
    }
    checkRepairArtifacts(store, task, path);
  }
  return target;
}

export function checkRepairStart(store: BoardStore, task: Task) {
  const recovery = task.acceptanceRepair?.recovery;
  if (!recovery) {
    return;
  }
  const wait = queueWait(store, task);
  if (wait || (recovery.project && recovery.project !== checkSettingsKey(store.location.root)) ||
      environment(store.location.root, recovery.kind).version !== recovery.version || hasUnresolvedCheckFailure(task)) {
    throw new TaskboardError("CHECKS_REQUIRED", wait ?? "Recheck the required environment.");
  }
  checkGit(store, task);
}

function requireDeslop(settings: ReturnType<typeof submissionSettings>) {
  if (!settings.rules.some(rule => rule.mode === "required" && rule.program === "deslop-please")) {
    throw new TaskboardError("CHECKS_REQUIRED", "No mandatory deslop-please check in the project profile.");
  }
}

function environment(project: string, kind: "windows-wsl" | "deslop-please") {
  const settings = submissionSettings(project);
  const { trustedRustWsl, version, rules } = settings;
  if (kind === "deslop-please") {
    requireDeslop(settings);
    return { kind, version, required: requiredChecks(settings) } as const;
  }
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
  return { kind, trustedRustWsl, version, architecture, required: requiredChecks(settings) } as const;
}

// Probe once per board, outside the write lock. A manual resume or a newer block wins.
export async function recoverChecks(location: BoardLocation, candidates: Candidate[], signal?: AbortSignal) {
  for (const kind of ["deslop-please", "windows-wsl"] as const) {
    const group = candidates.filter(task =>
      (task.status === "review" ? task.acceptanceRepair?.recovery : task.blocked?.recovery)?.kind === kind);
    if (group.length && !signal?.aborted) {
      await recoverGroup(location, group, kind, signal);
    }
  }
}

async function recoverGroup(location: BoardLocation, candidates: Candidate[], kind: "windows-wsl" | "deslop-please",
    signal?: AbortSignal) {
  const project = location.root;
  const label = kind === "windows-wsl" ? "Windows + WSL" : kind;
  let failure: string | undefined;
  let profile: ReturnType<typeof environment> | undefined;
  try {
    profile = environment(project, kind);
    if (profile.kind === "deslop-please") {
      const deadline = AbortSignal.timeout(10_000);
      if (!await probeDeslop(signal ? AbortSignal.any([signal, deadline]) : deadline)) {
        failure = "Install the required version of deslop-please.";
      }
    } else {
      const platforms = await probeRust(profile.trustedRustWsl);
      if (profile.architecture && platforms.some(platform => !platform.versions.rustc.startsWith("rustc 1.92."))) {
        failure = "rust-architecture requires rustc 1.92.x on Windows and WSL.";
      }
    }
  } catch (error) {
    failure = (error as Error).message;
  }
  for (const candidate of candidates) {
    if (signal?.aborted) {
      return;
    }
    let issue = failure;
    let target: string | undefined;
    if (!issue) {
      try {
        const { store, task } = onBoard(location, store => ({ store, task: store.card(candidate.id) }));
        if (task.revision !== candidate.revision || task.status !== candidate.status) {
          continue;
        }
        target = checkGit(store, task);
      } catch (error) {
        issue = (error as Error).message;
      }
    }
    onBoard(location, store => {
      const task = store.card(candidate.id);
      const block = task.blocked;
      const repair = task.status === "review" && task.acceptanceRepair?.phase === "failed" ? task.acceptanceRepair : undefined;
      const retry = repair?.recovery ?? (task.status === "blocked" ? block?.recovery : undefined);
      if (task.revision !== candidate.revision || task.status !== candidate.status || retry?.kind !== kind) {
        return;
      }
      if (retry.project && retry.project !== checkSettingsKey(project)) {
        issue = "Restore the original project or confirm the new binding with retry-checks.";
      }
      if (block && hasUnresolvedCheckFailure(task)) {
        const condition = retry.condition + "\nResolve the required check failure before automatic recovery.";
        const blocked = { ...block, recovery: undefined, condition };
        store.save(record({ ...task, blocked }, "check-environment", "agent", "blocked", condition));
        return;
      }
      if (!issue && profile) {
        const current = environment(project, kind);
        if (current.version !== profile.version || current.trustedRustWsl !== profile.trustedRustWsl) {
          return;
        }
        issue = retry.required.some(key => !current.required.includes(key))
          ? "Restore the mandatory checks or confirm the changed requirements with retry-checks."
          : queueWait(store, task);
      }
      if (repair?.recovery) {
        const failed = hasUnresolvedCheckFailure(task);
        if (failed) {
          issue = "Resolve the required check failure before automatic recovery.";
        }
        if (issue) {
          if (failed || repair.recovery.issue !== issue) {
            const recovery = failed ? undefined : { ...repair.recovery, issue };
            store.save(record({ ...task, acceptanceRepair: { ...repair, recovery } }, "check-environment", "agent", "review", issue));
          }
        } else if (target && profile) {
          const recovery = { ...repair.recovery, issue: undefined, version: profile.version };
          const queued = {
            ...repair, recovery, phase: "queued" as const, targetHead: target,
            attempts: target === repair.targetHead ? Math.max(0, repair.attempts - 1) : 0,
          };
          store.save(record({ ...task, acceptanceRepair: queued }, "check-environment", "agent", "review",
            label + " verified. Resume the saved repair and repeat submission checks."));
        }
        return;
      }
      if (!block) {
        return;
      }
      if (issue) {
        const condition = retry.condition + "\n" + label + ": " + issue;
        if (block.condition !== condition) {
          store.save(record({ ...task, blocked: { ...block, condition } }, "check-environment", "agent", "blocked", condition));
        }
        return;
      }
      const resource = profile?.trustedRustWsl ? label + " " + profile.trustedRustWsl : label;
      const reason = resource + " verified. Run a fresh preview and required checks before submission.";
      store.save(changeTask(task, "unblock", { revision: task.revision, reason }));
    });
  }
}

export async function retryChecks(location: BoardLocation, id: string, input: Record<string, unknown>) {
  const task = onBoard(location, store => {
    const current = store.card(id);
    requireRevision(current, input.revision, true);
    const repair = current.acceptanceRepair;
    if (current.status === "review" && repair?.phase === "failed") {
      if (repair.recovery && input.recovery === undefined) {
        return current;
      }
      const plan = recoveryPlan(location.root, input.recovery);
      const reason = text(input.reason, "reason", true);
      const condition = text(input.condition, "condition", true);
      if (!current.git?.worktree || !current.git.submission || !repair.attempts || current.expertStage ||
          hasUnresolvedCheckFailure(current)) {
        throw new TaskboardError("INVALID_TRANSITION", "Expected a repair stopped only by the check environment.");
      }
      const recovery = { ...plan, reason, condition, originalTarget: repair.targetHead };
      return store.save(record({ ...current, acceptanceRepair: { ...repair, recovery } },
        "check-environment", "manager", "review", reason + "\n" + condition));
    }
    if (current.status === "blocked" && current.blocked?.recovery && input.recovery === undefined) {
      return current;
    }
    const armed = armRecovery(location.root, current, input.recovery);
    const resource = input.recovery === "windows-wsl" ? "Windows + WSL" : "deslop-please";
    return store.save(record(armed, "check-environment", "manager", "blocked", "Wait for " + resource + "."));
  });
  await recoverChecks(location, [task]);
  return onBoard(location, store => store.card(id));
}
