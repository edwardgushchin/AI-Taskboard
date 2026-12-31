import { mergeDeferred, reconcileMergeWaits } from "./merge-waits.ts";
import { autoQueuePaused } from "./auto-queue.ts";
import type { BrowserWindow } from "electron";
import localization from "../desktop/localization.cjs";
import { setTimeout as wait } from "node:timers/promises";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readlinkSync, readSync, writeFileSync } from "node:fs";
import { beginBoardOperation } from "../desktop/board-worklog.ts";
import { dirname, join, relative } from "node:path";
import { reviewArtifactFiles } from "./artifacts.ts";
import { taskCodexThreads } from "./codex-service-threads.ts";
import { preserveMaterials } from "./retention.ts";
import { reconcileTaskArtifacts } from "./artifact-lifecycle.ts";
import { isolatedWorktreesDirectory, excludeBoard, git, inspectMergeTree, isAncestor, localBranch, mergeTree, requireRepository, resolveCommit, scheduleGitMaintenance, skipAutoMaintenance, worktrees } from "./git.ts";
import type { Repository, Worktree } from "./git.ts";
import { checkRepairStart } from "./check-recovery.ts";
import { advancedRepairFailure, taskReviewMode, taskReviewModeVersion, member, number, object, record, requireRevision, requireState, TaskboardError, text } from "./model.ts";
import type { IntegrationMode, Task, TaskGit } from "./model.ts";
import { checkPreserveChanges, describeSavedChanges, inspectLocalChanges, restoreSavedChanges, saveLocalChanges } from "./saved-changes.ts";
import { directory, exists, onBoard, readJson, removeFile, writeJson } from "./storage.ts";
import type { BoardLocation, BoardStore } from "./storage.ts";
import { conventionalMessage, noChangesReviewIsStale } from "./submission.ts";
import { checkProtectedPaths, cleanTaskWorktree, collidingPaths, findWorktree, gitStatus, hasTrackedSubmissionChanges, isolateTaskWorktree, requireNoGitOperation, usableWorktree } from "./worktree.ts";
import { withDetachedRefStore } from "./ref-transaction.ts";
import { submissionSettings } from "../desktop/project-check-settings.ts";
import { deferExecutor } from "../desktop/board-runtime.ts";
import { recordAcceptancePhase } from "./timeline.ts";
import { requireIntegrationChecks, withIntegrationChecks } from "./integration-checks.ts";
import { changeTask, withoutVerification } from "./tasks.ts";
import { requireCurrentExpertPlan, requireExpertPlan, requireExpertResults, submissionReviewSkillActionIssue } from "./expert-team.ts";
import { currentReviewApproval, sendTaskMessage, targetChangeQuestion } from "./task-messages.ts";
import { readReviewPatch, reviewDiffOptions as diffOptions } from "./review-diff.ts";

interface AcceptIntent {
  autoMode?: true;
  action: "accept";
  revision: number;
  target: string;
  parent: string;
  submitted: string;
  tree: string;
  mode: IntegrationMode;
  message: string;
  actor?: "manager" | "reviewer";
  reviewModeVersion?: number;
  restoreLocalChanges?: true;
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const mergeOptions = ["-s", "ort", "--no-autostash", "--no-overwrite-ignore", "--no-rerere-autoupdate"];

function splitPaths(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

function reviewed(task: Pick<Task, "id" | "git">): TaskGit & { submission: NonNullable<TaskGit["submission"]> } {
  const context = task.git;
  if (!context?.submission || context.branch !== "refs/heads/ai-taskboard/" + task.id ||
      !oid.test(context.submission.sha)) {
    throw new TaskboardError("SUBMISSION_REQUIRED", "Submit a task commit before accepting it.");
  }
  return { ...context, submission: context.submission };
}

function targetHead(repo: Repository, target: string, snapshot?: ReviewSnapshot): string {
  const head = snapshot ? snapshot.head(repo, target) : resolveCommit(repo.root, target);
  if (!head) throw new TaskboardError("TARGET_UNAVAILABLE", "The target branch no longer has a commit.", { target });
  return head;
}

function reviewWorktreePath(item: Worktree | undefined): string | undefined {
  return item && !item.prunable && exists(item.path) ? usableWorktree(item) : undefined;
}

function workingFileFingerprint(path: string, buffer: Buffer): string | undefined {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) {
    return createHash("sha256").update(readlinkSync(path, { encoding: "buffer" })).digest("hex");
  }
  if (!entry?.isFile()) return undefined;
  const file = openSync(path, "r");
  try {
    const hash = createHash("sha256");
    for (let count = readSync(file, buffer); count > 0; count = readSync(file, buffer)) {
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest("hex");
  } finally {
    closeSync(file);
  }
}

function localChangesFingerprint(path: string, head: string, status = gitStatus(path)): string {
  // Porcelain includes staged object IDs and untracked names. Read unstaged
  // tracked files in chunks to detect edits without generating a Git patch.
  const hash = createHash("sha256").update(JSON.stringify([path, head, status]));
  const local = inspectLocalChanges(path, head, status);
  if (local?.modifiedTracked.length) {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (const name of local.modifiedTracked) {
      hash.update(JSON.stringify([name, workingFileFingerprint(join(path, name), buffer)]));
    }
  }
  return hash.digest("hex");
}

// Scoped to one board. Only compact board reads share these Git results.
export class ReviewSnapshot {
  private heads = new Map<string, string | undefined>();
  private branches = new Map<string, string>();
  private entries?: Worktree[];
  readonly current = new Map<object, boolean>();
  readonly waits = new Map<string, boolean>();

  reset() {
    this.heads.clear();
    this.branches.clear();
    this.entries = undefined;
    this.current.clear();
    this.waits.clear();
  }

  head(repo: Repository, target: string) {
    if (!this.heads.has(target)) {
      this.heads.set(target, resolveCommit(repo.root, target));
    }
    return this.heads.get(target);
  }

  branch(repo: Repository, target: string) {
    const saved = this.branches.get(target);
    if (saved) {
      return saved;
    }
    const branch = localBranch(repo, target);
    this.branches.set(target, branch);
    return branch;
  }

  trees(repo: Repository) {
    return this.entries ??= worktrees(repo.root);
  }
}

export function acceptanceWaitUnchanged(repo: Repository | null, target: string, fingerprint: string, snapshot: ReviewSnapshot): boolean {
  try {
    const repository = requireRepository(repo);
    const head = snapshot.head(repository, target);
    if (!head) {
      return true;
    }
    const path = reviewWorktreePath(findWorktree(repository, target, snapshot.trees(repository)));
    return Boolean(path && localChangesFingerprint(path, head) === fingerprint);
  } catch (error) {
    // An unreadable checkout cannot establish that it is safe to retry.
    if (error instanceof TaskboardError || (error as NodeJS.ErrnoException).syscall) return true;
    throw error;
  }
}

function submissionIsStale(project: string, item: Worktree | undefined, submitted: string): boolean {
  const path = item?.head === submitted ? reviewWorktreePath(item) : undefined;
  return !path || hasTrackedSubmissionChanges(project, path);
}

function reviewMerge(path: string, base: string, head: string, submitted: string) {
  if (base === submitted) return { status: "integrated" as const };
  return base === head ? { status: "clean" as const } : inspectMergeTree(path, head, submitted);
}

export function inspectReviewQueue(store: BoardStore, tasks: Task[]) {
  const repo = store.location.repository;
  const entries = repo && tasks.some(task => !task.result?.noChanges) ? worktrees(repo.root) : [];
  const targets = new Map<string, { branch: string; head: string; path: string }>();
  const settings = store.index.settings;
  return tasks.map(task => {
    const hybrid = taskReviewMode(task, settings) === "reviewer-human";
    const { id, title, revision, history } = task;
    const submittedAt = history.findLast(event => event.action === "submit" && event.to === "review")?.at;
    const approval = currentReviewApproval(task, settings)?.reviewApproval;
    const reviewStatus = (head: string | null) => approval && (!hybrid || approval.targetHead === head)
      ? { reviewerApproved: true } : {};
    const entry = { id, title, revision, submittedAt, summary: task.result?.summary ?? task.summary };
    try {
      if (exists(store.pendingPath(id))) return { ...entry, status: "pending" as const };
      if (task.result?.noChanges) {
        const stale = noChangesReviewIsStale(store, task, task.result.noChanges.head);
        return { ...entry, ...(!stale && reviewStatus(null)), status: stale ? "stale" as const : "noChanges" as const };
      }
      const { target, branch, submission: { sha } } = reviewed(task);
      const repository = requireRepository(repo);
      let snapshot = targets.get(target);
      if (!snapshot) {
        const targetBranch = localBranch(repository, target);
        snapshot = { branch: targetBranch, head: targetHead(repository, targetBranch),
          path: reviewWorktreePath(findWorktree(repository, targetBranch, entries)) ?? repository.root };
        targets.set(target, snapshot);
      }
      const gitEntry = { ...entry, target: snapshot.branch, targetHead: snapshot.head };
      if (submissionIsStale(store.location.root, findWorktree(repository, branch, entries), sha)) {
        return { ...gitEntry, status: "stale" as const };
      }
      const base = git(repository.root, ["merge-base", snapshot.head, sha]).trim();
      return { ...gitEntry, ...reviewStatus(snapshot.head), ...reviewMerge(snapshot.path, base, snapshot.head, sha) };
    } catch (error) {
      if (!(error instanceof TaskboardError)) throw error;
      return { ...entry, status: "unchecked" as const, error: { code: error.code, message: error.message } };
    }
  });
}

export function reviewDetails(store: BoardStore, task: Task, compact: boolean) {
  requireState(task, ["review"]);
  const path = store.pendingPath(task.id);
  const pending = exists(path);
  const fullGitReview = !compact && !task.result?.noChanges;
  return {
    pending,
    artifacts: compact ? reviewArtifactFiles(store, task) : [],
    intent: fullGitReview && pending ? readJson(path) : undefined,
    savedChanges: fullGitReview ? describeSavedChanges(store, task) : undefined,
  };
}

function reviewGitState(store: BoardStore, task: Pick<Task, "id" | "git">, snapshot?: ReviewSnapshot) {
  const context = reviewed(task);
  const repo = requireRepository(store.location.repository);
  const target = snapshot ? snapshot.branch(repo, context.target) : localBranch(repo, context.target);
  const head = targetHead(repo, target, snapshot);
  const submitted = context.submission.sha;
  const stale = submissionIsStale(store.location.root, findWorktree(repo, context.branch, snapshot?.trees(repo)), submitted);
  return { context, repo, target, head, submitted, stale };
}

export function reviewSubmissionIsCurrent(
  store: BoardStore, task: Pick<Task, "id" | "git" | "workingDirectory" | "result">,
  snapshot: ReviewSnapshot,
): boolean {
  const saved = snapshot.current.get(task);
  if (saved !== undefined) {
    return saved;
  }
  try {
    const noChanges = task.result?.noChanges;
    const current = noChanges
      ? !noChangesReviewIsStale(store, task, noChanges.head,
        noChanges.head === null ? undefined : snapshot.trees(requireRepository(store.location.repository)))
      : !reviewGitState(store, task, snapshot).stale;
    snapshot.current.set(task, current);
    return current;
  } catch (error) {
    if (error instanceof TaskboardError) return false;
    throw error;
  }
}

export function verifyReviewDecision(store: BoardStore, task: Task, expectedHead: unknown) {
  requireState(task, ["review"]);
  const noChanges = task.result?.noChanges;
  const { stale, head } = noChanges
    ? { stale: noChangesReviewIsStale(store, task, noChanges.head), head: null }
    : reviewGitState(store, task);
  if (stale || expectedHead !== head) {
    throw new TaskboardError(stale ? "STALE_SUBMISSION" : "TARGET_CHANGED",
      "Review the current submission and target branch before recording the result.");
  }
  return head;
}

export function verifyStaleReviewReturn(store: BoardStore, task: Task, expectedHead: unknown, expectedSubmitted: unknown) {
  requireState(task, ["review"]);
  const noChanges = task.result?.noChanges;
  const { stale, head, submitted } = noChanges
    ? { stale: noChangesReviewIsStale(store, task, noChanges.head), head: null, submitted: undefined }
    : reviewGitState(store, task);
  if (!stale || expectedHead !== head || expectedSubmitted !== submitted) {
    throw new TaskboardError("REVIEW_REQUIRED", "The stale submission changed before it could be returned. Review the current state.");
  }
  return head;
}

export function inspectReview(store: BoardStore, task: Task, snapshot: ReturnType<typeof reviewDetails>,
  compact: boolean, previousTargetHead?: unknown, previousSubmitted?: unknown) {
  const reviewMode = taskReviewMode(task, store.index.settings);
  const reviewModeVersion = taskReviewModeVersion(task, store.index.settings);
  const approval = currentReviewApproval(task, store.index.settings);
  const approvalState = (head: string | null, stale: boolean, diff: Parameters<typeof submissionReviewSkillActionIssue>[2]) => {
    const skillActionIssue = submissionReviewSkillActionIssue(store, task, diff);
    return {
      reviewMode, reviewModeVersion,
      ...(skillActionIssue ? { reviewSkillActionIssue: skillActionIssue } : {}),
      ...(task.expertPlanReview ? { expertPlanPending: true as const, expertPlanMissing: task.expertPlanReview.missing } : {}),
      ...(compact && snapshot.pending ? { pending: true } : {}),
      awaitingHumanAcceptance: reviewMode === "reviewer-human" && !stale && approval?.reviewApproval?.targetHead === head,
    };
  };
  const details = compact ? { title: task.title, description: task.description, criteria: task.criteria,
    feedback: task.history.findLast(event => event.action === "request-changes")?.text,
    artifacts: snapshot.artifacts,
    submissionSequence: task.history.findLastIndex(event => event.action === "submit" && event.to === "review") + 1,
    ...(approval?.reviewApproval ? { reviewerApproval: { summary: approval.text, ...approval.reviewApproval } } : {}),
  } : undefined;
  if (task.result?.noChanges) {
    const stale = noChangesReviewIsStale(store, task, task.result.noChanges.head);
    return {
      ...approvalState(null, stale, null), noChanges: true as const, revision: task.revision, targetHead: null, paths: [],
      stale, result: task.result,
      ...(details ?? { diff: "" }),
    };
  }
  const { context, repo, target, head, submitted, stale } = reviewGitState(store, task);
  const base = git(repo.root, ["merge-base", head, submitted]).trim();
  const paths = splitPaths(git(repo.root, ["diff", "--no-renames", "--name-only", "-z", base, submitted]));
  const canCheckMerge = !stale && !snapshot.pending;
  const diverged = base !== head && base !== submitted;
  const checkout = !details || (canCheckMerge && diverged) ? findWorktree(repo, target) : undefined;
  const checkoutPath = reviewWorktreePath(checkout);
  const merge = canCheckMerge ? reviewMerge(checkoutPath ?? repo.root, base, head, submitted) : undefined;
  const summary = { ...approvalState(head, stale, { base, paths }), revision: task.revision,
    ...(advancedRepairFailure(task.acceptanceRepair) ? { canRecheckRepair: true } : {}),
    targetHead: head, submitted, stale, paths, result: task.result, merge };
  if (details) {
    const targetChanges = base !== head && paths.length
      ? new Set(splitPaths(git(repo.root, ["diff", "--no-renames", "--name-only", "-z", base, head]))) : undefined;
    previousTargetHead ??= approval?.reviewApproval?.targetHead;
    const previous = typeof previousTargetHead === "string" && oid.test(previousTargetHead) &&
      previousTargetHead !== head ? resolveCommit(repo.root, previousTargetHead) : undefined;
    const changesSinceReview = previous && splitPaths(git(repo.root, ["diff", "--no-renames", "--name-only", "-z", previous, head]));
    const previousSubmission = typeof previousSubmitted === "string" && oid.test(previousSubmitted) &&
      previousSubmitted !== submitted ? resolveCommit(repo.root, previousSubmitted) : undefined;
    const submissionChanges = previousSubmission &&
      splitPaths(git(repo.root, ["diff", "--no-renames", "--name-only", "-z", previousSubmission, submitted]));
    return {
      ...summary, ...details, target, mode: store.index.settings.integrationMode,
      mergeBase: base, targetOverlaps: paths.filter(path => targetChanges?.has(path)),
      ...(changesSinceReview ? { targetChangesSinceReview: { paths: changesSinceReview.slice(0, 100), total: changesSinceReview.length } } : {}),
      ...(submissionChanges ? { submissionChangesSinceReview: { paths: submissionChanges.slice(0, 100), total: submissionChanges.length } } : {}),
    };
  }
  const retry = snapshot.pending ? parseIntent(snapshot.intent, task, target, submitted) : undefined;
  const pendingModeChanged = retry && acceptanceModeChanged(store, task, retry);
  const local = checkoutPath ? inspectLocalChanges(checkoutPath, head) : undefined;
  return {
    ...summary, target, message: retry?.message ?? context.submission.message,
    mode: store.index.settings.integrationMode,
    savedChanges: snapshot.savedChanges,
    localChanges: local && {
      path: local.path, paths: local.paths, token: local.token,
      overlaps: collidingPaths(local.path, local.paths, paths),
    },
    pending: Boolean(retry), pendingModeChanged: Boolean(pendingModeChanged),
    diff: git(repo.root, ["diff", ...diffOptions, "--binary", base, submitted]),
  };
}

export function inspectReviewDiff(repository: Repository | null, task: Task, input: Record<string, unknown>) {
  requireState(task, ["review"]);
  requireRevision(task, input.revision, true);
  const paths = input.paths;
  if (!Array.isArray(paths) || !paths.length || !paths.every(path => typeof path === "string" && path.length > 0) ||
      new Set(paths).size !== paths.length || typeof input.targetHead !== "string" || !oid.test(input.targetHead)) {
    throw new TaskboardError("INVALID_INPUT", "Supply the reviewed target HEAD and distinct changed paths.");
  }
  const line = input.line === undefined ? undefined : number(input.line, "line", 1);
  const radius = input.lineRadius === undefined ? undefined : number(input.lineRadius, "lineRadius", 0);
  if (radius !== undefined && (line === undefined || radius > 100)) {
    throw new TaskboardError("INVALID_INPUT", "Use lineRadius between 0 and 100 with a line number.");
  }
  if (line !== undefined && paths.length !== 1) {
    throw new TaskboardError("INVALID_INPUT", "Select exactly one changed file when reading by line.");
  }
  const { target, submission: { sha: submitted } } = reviewed(task);
  const repo = requireRepository(repository);
  const head = input.pinnedTarget === true ? resolveCommit(repo.root, input.targetHead) : targetHead(repo, localBranch(repo, target));
  if (head !== input.targetHead) {
    throw new TaskboardError("TARGET_CHANGED", "The target branch advanced. Review the changes again.", { head });
  }
  const compareTarget = input.previousTargetHead !== undefined;
  if (compareTarget && input.previousSubmitted !== undefined) {
    throw new TaskboardError("INVALID_INPUT", "Select only one previous commit for comparison.");
  }
  const previous = compareTarget ? input.previousTargetHead : input.previousSubmitted;
  const compared = compareTarget ? head : submitted;
  const base = previous === undefined ? git(repo.root, ["merge-base", head, submitted]).trim() :
    typeof previous === "string" && oid.test(previous) && previous !== compared
      ? resolveCommit(repo.root, previous) : undefined;
  if (!base) throw new TaskboardError("INVALID_INPUT", "Supply a distinct previous commit for this comparison.");
  const changed = new Set(splitPaths(git(repo.root, ["diff", "--no-renames", "--name-only", "-z", base, compared])));
  if (paths.some(path => !changed.has(path))) {
    throw new TaskboardError("INVALID_INPUT", "Select exact paths returned by the review.");
  }
  const offset = input.offset === undefined ? 0 : number(input.offset, "offset", 0);
  const contextLines = input.contextLines === undefined ? undefined : number(input.contextLines, "contextLines", 0);
  if (contextLines !== undefined && contextLines > 100) {
    throw new TaskboardError("INVALID_INPUT", "Use between 0 and 100 context lines.");
  }
  const diff = readReviewPatch(repo.root, base, compared, paths, { line, lineRadius: radius, contextLines }, compareTarget);
  if (offset > diff.length || /[\uDC00-\uDFFF]/.test(diff.charAt(offset))) {
    throw new TaskboardError("INVALID_INPUT", "Use the nextOffset returned for these paths.");
  }
  let end = offset + 16_000;
  if (/[\uDC00-\uDFFF]/.test(diff.charAt(end))) end--;
  return { paths, diff: diff.slice(offset, end), ...(end < diff.length ? { nextOffset: end } : {}) };
}

export function reopenConflictingReview(store: BoardStore, task: Task, input: Record<string, unknown>) {
  requireState(task, ["review"]);
  requireRevision(task, input.revision, true);
  if (exists(store.pendingPath(task.id))) {
    throw new TaskboardError("PENDING_OPERATION", "Finish the pending Git operation first.");
  }
  if (task.acceptanceRepair && task.acceptanceRepair.phase !== "queued") {
    throw new TaskboardError("REPAIR_UNFINISHED", "Conflict repair has already been claimed.");
  }
  const context = reviewed(task);
  const repo = requireRepository(store.location.repository);
  const target = localBranch(repo, context.target);
  const head = targetHead(repo, target);
  if (task.acceptanceRepair && task.acceptanceRepair.targetHead !== head) {
    throw new TaskboardError("TARGET_CHANGED", "Check the new repair target before starting.");
  }
  const currentPath = usableWorktree(findWorktree(repo, context.branch));
  if (task.acceptanceRepair?.recovery) {
    checkRepairStart(store, task);
    const repair = task.acceptanceRepair;
    const acceptanceRepair = { ...repair, phase: "running" as const, attempts: repair.attempts + 1,
      reason: undefined, recovery: undefined };
    const updated = store.save(record({ ...task, acceptanceRepair }, "resolve-conflicts", "agent"));
    return { task: updated, worktree: currentPath, target, targetHead: head, resumedRepair: task.acceptanceRepair.recovery.kind };
  }
  try {
    mergeTree(repo.root, head, context.submission.sha);
  } catch (error) {
    if (!(error instanceof TaskboardError) || error.code !== "MERGE_CONFLICT") throw error;
    const worktree = input.isolatedWorktree === true && !task.acceptanceRepair ? isolateTaskWorktree(store, repo, task.id, currentPath) : currentPath;
    const updated = store.save(record({ ...task, ...(task.acceptanceRepair ? { acceptanceRepair: { ...task.acceptanceRepair, phase: "running" as const, targetHead: head, attempts: task.acceptanceRepair.attempts + 1 } } : {}), git: { ...context, worktree } }, "resolve-conflicts", "agent", task.acceptanceRepair ? "review" : "in_progress"));
    return { task: updated, worktree, target, targetHead: head, conflict: error.details };
  }
  if (task.acceptanceRepair) {
    const updated = store.save(record({ ...task, acceptanceRepair: { ...task.acceptanceRepair, phase: "running", targetHead: head,
      attempts: task.acceptanceRepair.attempts + 1 } }, "resolve-conflicts", "agent"));
    return { task: updated, worktree: currentPath, target, targetHead: head };
  }
  throw new TaskboardError("NO_MERGE_CONFLICT", "The reviewed submission can be merged into the current target.");
}

function targetPaths(path: string, parent: string, tree: string): string[] {
  return splitPaths(git(path, ["diff", "--no-renames", "--name-only", "-z", parent, tree]));
}

function temporaryTargetPath(store: BoardStore, task: Task): string {
  const repo = requireRepository(store.location.repository);
  excludeBoard(repo, isolatedWorktreesDirectory);
  const root = join(repo.root, isolatedWorktreesDirectory);
  directory(root, true);
  return join(root, ".accept-" + task.id);
}

function releaseTemporaryTarget(store: BoardStore, task: Task): void {
  const repo = store.location.repository;
  if (!repo || !task.git) return;
  try {
    const expected = temporaryTargetPath(store, task);
    if (!exists(expected)) return;
    const item = findWorktree(repo, task.git.target);
    if (!item || item.locked || relative(expected, item.path)) return;
    const path = usableWorktree(item);
    requireNoGitOperation(path);
    if (!gitStatus(path, "all")) git(repo.root, ["worktree", "remove", path]);
  } catch {
    // Keep the checkout if it cannot be safely inspected or removed.
  }
}

export function migrateIntegrationWorktree(store: BoardStore, task: Task): Worktree[] | undefined {
  const repo = store.location.repository;
  if (!repo || !task.git) return;
  const target = task.git.target;
  let entries = worktrees(repo.root);
  const item = findWorktree(repo, target, entries);
  if (item && [join(store.location.directory, "worktrees", ".accept-" + task.id),
      join(repo.root, ".taskboard-worktrees", ".accept-" + task.id)].some(path => !relative(path, item.path))) {
    const path = usableWorktree(item);
    directory(dirname(path));
    const destination = temporaryTargetPath(store, task);
    if (exists(destination)) throw new TaskboardError("WORKTREE_COLLISION", "The integration worktree path is occupied.");
    git(repo.root, ["worktree", "move", "--", path, destination]);
    entries = worktrees(repo.root);
    findWorktree(repo, target, entries);
  }
  return entries;
}

function checkoutTarget(store: BoardStore, repo: Repository, task: Task, target: string): string {
  let item = findWorktree(repo, target);
  migrateIntegrationWorktree(store, task);
  item = findWorktree(repo, target);
  if (!item) {
    const path = temporaryTargetPath(store, task);
    if (exists(path)) {
      throw new TaskboardError("WORKTREE_COLLISION", "The path for the target checkout already exists.", { path });
    }
    git(repo.root, ["worktree", "add", "--no-guess-remote", path, target.slice("refs/heads/".length)]);
    item = findWorktree(repo, target);
  }
  const path = usableWorktree(item);
  if (git(path, ["symbolic-ref", "HEAD"]).trim() !== target) {
    throw new TaskboardError("TARGET_UNAVAILABLE", "The target worktree changed branches.", { path, target });
  }
  return path;
}

function commitInfo(path: string, sha: string) {
  const [parents, tree, message] = git(path, ["show", "-s", "--format=%P%x00%T%x00%B", sha]).split("\0");
  return { parents: parents.split(" ").filter(Boolean), tree, message: message.trimEnd() };
}

function matchesCommit(path: string, sha: string, intent: AcceptIntent): boolean {
  const { parents, tree, message } = commitInfo(path, sha);
  return parents.join(" ") === (intent.mode === "merge" ? intent.parent + " " + intent.submitted : intent.parent) &&
    tree === intent.tree && message === intent.message;
}

// Hooks can still edit the index during commit. Keep HEAD detached until the
// actual commit matches the checked tree, then compare-and-swap the target.
function commitCheckedIndex(path: string, intent: AcceptIntent, verifyInputs: () => void) {
  const index = git(path, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).trimEnd();
  const sha = withDetachedRefStore(path, intent.parent, args => {
    const env = { GIT_INDEX_FILE: index, GIT_WORK_TREE: path };
    if (intent.mode === "merge") {
      writeFileSync(join(args[1], "MERGE_HEAD"), intent.submitted + "\n");
      writeFileSync(join(args[1], "MERGE_MODE"), "no-ff");
    }
    git(path, [...args, ...skipAutoMaintenance, "commit", "--cleanup=verbatim", "-m", intent.message], env);
    return git(path, [...args, "rev-parse", "HEAD"], env).trim();
  });
  if (!matchesCommit(path, sha, intent) || git(path, ["write-tree"]).trim() !== intent.tree) {
    throw new TaskboardError("ACCEPTANCE_MISMATCH", "The commit differs from the checked integration.", { path });
  }
  verifyInputs();
  git(path, ["update-ref", "-m", intent.message.split("\n")[0], intent.target, sha, intent.parent]);
  if (intent.mode === "merge") {
    git(path, ["merge", "--quit"]);
  } else {
    removeFile(squashMessagePath(path));
  }
}

function recoverCommit(repo: Repository, head: string, intent: AcceptIntent): string {
  if (matchesCommit(repo.root, head, intent)) return head;
  if (isAncestor(repo.root, intent.parent, head)) {
    const lines = git(repo.root, ["rev-list", "--ancestry-path", "--parents", intent.parent + ".." + head])
      .trim().split("\n").filter(Boolean);
    const possible = lines.filter(line => line.split(" ")[1] === intent.parent)
      .map(line => line.split(" ")[0]).filter(sha => matchesCommit(repo.root, sha, intent));
    if (possible.length === 1) return possible[0];
  }
  throw new TaskboardError("ACCEPTANCE_MISMATCH", "The target branch moved without the expected acceptance commit.", {
    head, target: intent.target,
  });
}

function readIntent(path: string, task: Task, target: string, submitted: string): AcceptIntent | undefined {
  return exists(path) ? parseIntent(readJson(path), task, target, submitted) : undefined;
}

function parseIntent(value: unknown, task: Task, target: string, submitted: string): AcceptIntent {
  const pending = object(value);
  if (pending.action !== "accept" || pending.revision !== task.revision || pending.target !== target ||
      pending.submitted !== submitted) {
    throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted Git operation first.");
  }
  if (typeof pending.parent !== "string" || !oid.test(pending.parent) ||
      typeof pending.tree !== "string" || !oid.test(pending.tree) ||
      (pending.mode !== "merge" && pending.mode !== "squash") ||
      (pending.autoMode !== undefined && pending.autoMode !== true) ||
      (pending.restoreLocalChanges !== undefined && pending.restoreLocalChanges !== true) ||
      (pending.actor !== undefined && pending.actor !== "manager" && pending.actor !== "reviewer") ||
      (pending.reviewModeVersion !== undefined && (!Number.isSafeInteger(pending.reviewModeVersion) || Number(pending.reviewModeVersion) < 1)) ||
      typeof pending.message !== "string" || conventionalMessage(pending.message, task.id) !== pending.message) {
    throw new TaskboardError("CORRUPT_STORAGE", "Invalid acceptance recovery record.");
  }
  return pending as unknown as AcceptIntent;
}

function recordAcceptance(task: Task, actor: "user" | "manager" | "reviewer", sha?: string) {
  const threads = taskCodexThreads(task);
  const codexServiceThreads = threads.length ? threads : undefined;
  return withoutVerification(record({
    ...task, codexServiceThreads, codexArchivePending: codexServiceThreads, codexArchiveReconciled: true,
  }, "accept", actor, "done", sha));
}

function finish(store: BoardStore, task: Task, sha: string, restoreLocalChanges = false, actor: "user" | "manager" | "reviewer" = "user") {
  let localChangesWarning;
  if (restoreLocalChanges) {
    try {
      const saved = describeSavedChanges(store, task);
      if (saved && !saved.restored) restoreSavedChanges(store, task, { revision: task.revision, destination: "target" }, true);
    } catch (error) {
      localChangesWarning = error instanceof TaskboardError
        ? { code: error.code, message: error.message, details: error.details }
        : { code: "RESTORE_FAILED", message: String(error) };
    }
  }
  const context = reviewed(task);
  if (task.result?.retention) {
    preserveMaterials(store, task);
    task.result.retention.accepted = sha;
    task.result.retention.treeMatches = compareAcceptedTree(store.location.repository, { ...context, accepted: sha });
  }
  const completed = store.save(recordAcceptance({ ...task, git: { ...context, accepted: sha } }, actor, sha));
  removeFile(store.pendingPath(task.id));
  return { ...completed, localChangesWarning };
}

function verifyExternal(repo: Repository, task: Task, head: string, submitted: string, value: unknown): string {
  const sha = text(value, "commit", true);
  if (!oid.test(sha) || !resolveCommit(repo.root, sha) || !isAncestor(repo.root, sha, head)) {
    throw new TaskboardError("ACCEPTANCE_MISMATCH", "Choose a commit in the target branch history.", { sha });
  }
  const { parents, message, tree } = commitInfo(repo.root, sha);
  if ((parents.length !== 1 && !(parents.length === 2 && parents[1] === submitted)) ||
      conventionalMessage(message, task.id) !== message) {
    throw new TaskboardError("ACCEPTANCE_MISMATCH", "The commit must integrate the submission and name the task.", { sha });
  }
  if (parents.length === 1 && commitInfo(repo.root, parents[0]).tree === tree) {
    throw new TaskboardError("ACCEPTANCE_MISMATCH", "The external squash commit did not apply any changes.", { sha });
  }
  if (mergeTree(repo.root, parents[0], submitted) !== tree) {
    throw new TaskboardError("ACCEPTANCE_MISMATCH", "The external commit differs from the submitted changes.", { sha });
  }
  return sha;
}

function integrationTreeIsPrepared(path: string, head: string, tree: string,
  local: ReturnType<typeof inspectLocalChanges>): boolean {
  return (!local || Boolean(local.token)) && git(path, ["write-tree"]).trim() === tree &&
    !collidingPaths(path, targetPaths(path, head, tree), local?.working ?? []).length;
}

function squashMessagePath(path: string): string {
  return git(path, ["rev-parse", "--path-format=absolute", "--git-path", "SQUASH_MSG"]).trimEnd();
}

function preparedSquash(path: string, head: string, tree: string, status: string): boolean {
  const local = inspectLocalChanges(path, head, status);
  return Boolean(local?.indexDirty && exists(squashMessagePath(path)) && integrationTreeIsPrepared(path, head, tree, local));
}

function acceptanceModeChanged(store: BoardStore, task: Task, intent: AcceptIntent): boolean {
  const hybrid = taskReviewMode(task, store.index.settings) === "reviewer-human";
  return (hybrid || intent.reviewModeVersion !== undefined) &&
    (!hybrid || intent.reviewModeVersion !== taskReviewModeVersion(task, store.index.settings));
}

function finishInterrupted(store: BoardStore, task: Task, repo: Repository, intent: AcceptIntent, integrated: string) {
  requireIntegrationChecks(store, task, intent.parent, intent.tree, false, intent.parent, targetHead(repo, intent.target));
  const path = reviewWorktreePath(findWorktree(repo, intent.target));
  if (path && intent.mode === "merge" && resolveCommit(path, "HEAD") === integrated &&
      resolveCommit(path, "MERGE_HEAD") === intent.submitted && resolveCommit(path, "ORIG_HEAD") === intent.parent &&
      git(path, ["symbolic-ref", "HEAD"]).trim() === intent.target && git(path, ["write-tree"]).trim() === intent.tree) {
    git(path, ["merge", "--quit"]);
  }
  return finish(store, task, integrated, intent.restoreLocalChanges, intent.actor);
}

function undoPreparation(store: BoardStore, task: Task, repo: Repository, intent: AcceptIntent, head: string) {
  const { target } = intent;
  let localChangesWarning;
  const path = reviewWorktreePath(findWorktree(repo, target));
  if (path) {
    const status = gitStatus(path);
    if (head === intent.parent && intent.mode === "merge" &&
        resolveCommit(path, "MERGE_HEAD") === intent.submitted && resolveCommit(path, "ORIG_HEAD") === head &&
        integrationTreeIsPrepared(path, head, intent.tree, inspectLocalChanges(path, head, status))) {
      checkProtectedPaths(path, targetPaths(path, head, intent.tree));
      if (targetHead(repo, target) !== head || gitStatus(path) !== status) {
        throw new TaskboardError("TARGET_CHANGED", "The target checkout changed during acceptance recovery.");
      }
      git(path, ["merge", "--abort"]);
    }
    requireNoGitOperation(path);
    if (head === intent.parent && intent.mode === "squash" && preparedSquash(path, head, intent.tree, status)) {
      const changed = targetPaths(path, head, intent.tree);
      checkProtectedPaths(path, changed);
      if (targetHead(repo, target) !== head || gitStatus(path) !== status) {
        throw new TaskboardError("TARGET_CHANGED", "The target checkout changed during acceptance recovery.");
      }
      // Undo only the verified preparation. Two-tree read-tree protects unrelated local paths.
      git(path, ["read-tree", "-m", "-u", intent.tree, intent.parent]);
      removeFile(squashMessagePath(path));
    } else if (gitStatus(path, "tracked") && intent.mode === "squash" &&
        exists(squashMessagePath(path))) {
      throw new TaskboardError("LOCAL_CHANGES_CHANGED", "The prepared squash was edited. Preserve those edits and finish cleaning the target checkout before cancelling.");
    }
    if (intent.restoreLocalChanges) {
      const saved = describeSavedChanges(store, task);
      if (saved && !saved.restored) {
        // If applying is unsafe, the durable backup stays available from the card.
        try { restoreSavedChanges(store, task, { revision: task.revision, destination: "target" }, true); }
        catch (error) {
          if (!(error instanceof TaskboardError)) throw error;
          localChangesWarning = { code: error.code, message: error.message, details: error.details };
        }
      }
    }
  }
  return localChangesWarning;
}

function recoverInterruptedAcceptance(store: BoardStore, task: Task) {
  requireState(task, ["review"]);
  const pendingPath = store.pendingPath(task.id);
  const context = reviewed(task);
  const repo = requireRepository(store.location.repository);
  const target = localBranch(repo, context.target);
  const intent = readIntent(pendingPath, task, target, context.submission.sha);
  if (!intent || !acceptanceModeChanged(store, task, intent)) {
    throw new TaskboardError("PENDING_OPERATION", "There is no interrupted acceptance from a different review mode.");
  }
  const head = targetHead(repo, target);
  let localChangesWarning;
  try {
    if (head !== intent.parent) {
      let integrated: string | undefined;
      try { integrated = recoverCommit(repo, head, intent); }
      catch (error) {
        if (!(error instanceof TaskboardError) || error.code !== "ACCEPTANCE_MISMATCH") throw error;
      }
      if (integrated) {
        return finishInterrupted(store, task, repo, intent, integrated);
      }
    }
    localChangesWarning = undoPreparation(store, task, repo, intent, head);
    if (targetHead(repo, target) !== head) {
      throw new TaskboardError("TARGET_CHANGED", "The target moved during acceptance recovery.");
    }
    removeFile(pendingPath);
    const cancelled = store.save(record({ ...task, acceptanceRepair: undefined }, "acceptance-cancelled", "user"));
    return { ...cancelled, localChangesWarning };
  } finally {
    releaseTemporaryTarget(store, task);
  }
}

function acceptTask(store: BoardStore, task: Task, input: Record<string, unknown>, userAcceptance: boolean) {
  try {
    return integrateTask(store, task, input, userAcceptance);
  } finally {
    releaseTemporaryTarget(store, task);
  }
}

export function compareAcceptedTree(repository: Repository | null, context: Task["git"]): boolean | undefined {
  const { accepted, submission } = context ?? {};
  if (!repository || !accepted || !submission) return;
  try {
    const [acceptedTree, submittedTree] = git(repository.root, ["--no-replace-objects", "rev-parse", "--revs-only", "--end-of-options",
      accepted + "^{tree}", submission.sha + "^{tree}"]).trim().split(/\s+/);
    if (oid.test(acceptedTree) && oid.test(submittedTree)) return acceptedTree === submittedTree;
  } catch {
    // A missing comparison must not turn a completed acceptance into a failure.
  }
}

export function cleanAcceptedTask(store: BoardStore, task: Task) {
  const result = { ...task, acceptedTreeMatchesSubmission: compareAcceptedTree(store.location.repository, task.git) };
  try {
    cleanTaskWorktree(store, task);
    return result;
  } catch (error) {
    // Cleanup diagnostics are persisted internally by cleanTaskWorktree.
    return result;
  }
}

function integrateTask(store: BoardStore, task: Task, input: Record<string, unknown>, userAcceptance: boolean): Task {
  const reviewMode = taskReviewMode(task, store.index.settings);
  const actor = input.actor === "manager" || input.actor === "reviewer" ? input.actor : undefined;
  const pendingPath = store.pendingPath(task.id);
  if (task.status === "done" && (task.git?.accepted || task.result?.noChanges)) {
    if (exists(pendingPath) && object(readJson(pendingPath)).action === "accept") removeFile(pendingPath);
    const compact = withoutVerification(task);
    return compact === task ? task : store.save(compact);
  }
  requireState(task, ["review"]);
  if (input.reviewModeVersion !== undefined && input.reviewModeVersion !== taskReviewModeVersion(task, store.index.settings)) {
    throw new TaskboardError("REVIEW_MODE_CHANGED", "Open the current review before accepting.");
  }
  if (reviewMode === "reviewer-human") {
    if (!userAcceptance || input.actor !== "user" || input.autoMode === true) {
      throw new TaskboardError("HUMAN_ACCEPTANCE_REQUIRED", "The user must accept this submission.");
    }
    if (input.reviewModeVersion === undefined) {
      throw new TaskboardError("REVIEW_MODE_CHANGED", "Open the current review before accepting.");
    }
    requireRevision(task, input.revision, true);
    const approval = currentReviewApproval(task, store.index.settings)?.reviewApproval;
    if (!exists(pendingPath) && (!approval || approval.targetHead !== input.targetHead)) {
      throw new TaskboardError("REVIEW_REQUIRED", "The reviewer must approve the current submission and target before acceptance.");
    }
  }
  if (task.result?.noChanges) {
    requireRevision(task, input.revision, true);
    if (exists(pendingPath)) throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted Git operation first.");
    if (input.commit !== undefined || input.message !== undefined || input.integrationMode !== undefined ||
        (input.targetHead !== undefined && input.targetHead !== null)) {
      throw new TaskboardError("INVALID_INPUT", "This submission does not need an acceptance commit.");
    }
    if (reviewMode === "reviewer" && currentReviewApproval(task, store.index.settings)?.reviewApproval?.targetHead !== null) {
      throw new TaskboardError("REVIEW_REQUIRED", "Review the current submission before acceptance.");
    }
    if (noChangesReviewIsStale(store, task, task.result.noChanges.head)) {
      throw new TaskboardError("STALE_SUBMISSION", "The task worktree changed. Submit the task again.");
    }
    preserveMaterials(store, task);
    if (task.result.retention) task.result.retention.accepted = null;
    return store.save(recordAcceptance(task, actor ?? "user"));
  }
  const context = reviewed(task);
  const repo = requireRepository(store.location.repository);
  const target = localBranch(repo, context.target);
  const submitted = context.submission.sha;
  const head = targetHead(repo, target);
  let intent = readIntent(pendingPath, task, target, submitted);
  const mode = input.integrationMode === undefined ? intent?.mode ?? store.index.settings.integrationMode :
    member(input.integrationMode, ["merge", "squash"], "integration mode");
  if (head === intent?.parent && acceptanceModeChanged(store, task, intent)) {
    throw new TaskboardError("REVIEW_MODE_CHANGED", "Recover the interrupted acceptance before reviewing the task again.");
  }
  if (!intent || input.revision !== undefined) requireRevision(task, input.revision, !intent);
  if (intent && input.commit !== undefined) {
    throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted local acceptance first.");
  }
  if (intent && mode !== intent.mode) {
    throw new TaskboardError("PENDING_OPERATION", "Retry with the originally confirmed integration mode.");
  }
  if (intent && head !== intent.parent) {
    const integrated = recoverCommit(repo, head, intent);
    return finishInterrupted(store, task, repo, intent, integrated);
  }
  if (input.targetHead !== undefined && input.targetHead !== head) {
    throw new TaskboardError("TARGET_CHANGED", "The target branch advanced. Review the changes again.", { head });
  }

  if (!intent && input.commit !== undefined) {
    const sha = verifyExternal(repo, task, head, submitted, input.commit);
    const { parents, tree } = commitInfo(repo.root, sha);
    requireIntegrationChecks(store, task, parents[0], tree, false, head);
    return finish(store, task, sha);
  }

  const source = usableWorktree(findWorktree(repo, context.branch));
  requireNoGitOperation(source);
  if (resolveCommit(source, "HEAD") !== submitted || hasTrackedSubmissionChanges(store.location.root, source)) {
    throw new TaskboardError("STALE_SUBMISSION", "The task worktree changed. Submit the task again.", { path: source });
  }
  if (!intent && isAncestor(repo.root, submitted, head)) {
    throw new TaskboardError("ALREADY_INTEGRATED", "The submission is already in the target branch. Select its acceptance commit.");
  }
  const path = checkoutTarget(store, repo, task, target);
  const status = gitStatus(path);
  const resumedMerge = intent?.mode === "merge" && resolveCommit(path, "MERGE_HEAD") === submitted &&
    resolveCommit(path, "ORIG_HEAD") === head &&
    integrationTreeIsPrepared(path, head, intent.tree, inspectLocalChanges(path, head, status));
  if (!resumedMerge) requireNoGitOperation(path);
  const managerAcceptance = !intent && actor === "manager" && reviewMode === "reviewer" && input.commit === undefined;
  const previousWait = managerAcceptance && task.acceptanceWait?.reviewModeVersion === taskReviewModeVersion(task, store.index.settings)
    ? task.acceptanceWait : undefined;
  if (previousWait && status && previousWait.fingerprint === localChangesFingerprint(path, head, status)) return task;
  const prepared = resumedMerge || Boolean(intent?.mode === "squash" && preparedSquash(path, head, intent.tree, status));
  const saveToken = input.saveLocalChanges;
  const local = prepared ? undefined : inspectLocalChanges(path, head, status);
  if (local && intent && saveToken !== undefined) {
    throw new TaskboardError("DIRTY_TARGET", "The target worktree has local changes.", { path });
  }
  if (!status && !intent && saveToken !== undefined && !describeSavedChanges(store, task)) {
    throw new TaskboardError("LOCAL_CHANGES_CHANGED", "Local changes have changed. Review the file list again.", { path });
  }
  const retry = Boolean(intent);
  if (!intent) {
    const message = conventionalMessage(input.message ?? context.submission.message, task.id);
    const tree = mergeTree(path, head, submitted);
    if (mode === "squash" && commitInfo(path, head).tree === tree) {
      throw new TaskboardError("ALREADY_INTEGRATED", "The target branch already contains the submitted changes.");
    }
    intent = {
      action: "accept", revision: task.revision, target, parent: head, submitted, tree,
      mode, message,
      ...(input.autoMode === true ? { autoMode: true } : {}),
      ...(actor ? { actor } : {}),
      ...(reviewMode === "reviewer-human" ? { reviewModeVersion: taskReviewModeVersion(task, store.index.settings) } : {}),
    };
  } else {
    if (input.message !== undefined && conventionalMessage(input.message, task.id) !== intent.message) {
      throw new TaskboardError("PENDING_OPERATION", "Retry with the originally confirmed message.");
    }
  }
  if (retry && mergeTree(path, head, submitted) !== intent.tree) {
    throw new TaskboardError("ACCEPTANCE_MISMATCH", "The pending tree differs from the current merge result.");
  }
  const checks = requireIntegrationChecks(store, task, head, intent.tree, intent.autoMode || input.autoMode === true);
  if (checks.reason) {
    if (retry) {
      undoPreparation(store, task, repo, intent, head);
      removeFile(pendingPath);
    }
    const updated = changeTask(task, "request-changes", { actor: "manager", reason: checks.reason });
    updated.reviewReturn = updated.revision;
    if (!deferExecutor(store.location.root, task.id, { revision: updated.revision, reviewReturn: true })) {
      throw new TaskboardError("CHAT_BUSY", "The executor cannot resume this task yet.");
    }
    return store.save(updated);
  }
  if (intent.autoMode || input.autoMode === true) {
    recordAcceptancePhase(store.location.root, task, "merging", intent.tree);
    if (process.env.AI_TASKBOARD_ACCEPT_PROGRESS) process.stderr.write("accept:merging\n");
  }
  const changed = prepared ? [] : targetPaths(path, head, intent.tree);
  if (!prepared) checkProtectedPaths(path, changed);
  const direct = local && !local.indexDirty && !collidingPaths(path, changed, local.paths).length;
  const preserve = local && saveToken === undefined && !direct;
  if (local && !local.token) {
    throw new TaskboardError("LOCAL_CHANGES_UNSUPPORTED", "These local changes cannot be preserved automatically.", { path });
  }
  if (preserve) {
    if (retry && !intent.restoreLocalChanges) {
      throw new TaskboardError("DIRTY_TARGET", "The target worktree changed during acceptance.", { path });
    }
    const fingerprint = managerAcceptance ? localChangesFingerprint(path, head, status) : undefined;
    try {
      checkPreserveChanges(store, path, head, intent.tree, changed, local);
    } catch (error) {
      if (!fingerprint || !(error instanceof TaskboardError) || error.code !== "LOCAL_CHANGES_CONFLICT") throw error;
      const details = error.details as { paths?: string[] } | undefined;
      // This is a wait on the same approval and submission. Keep their revision.
      return store.save({ ...task, acceptanceWait: {
        fingerprint,
        reviewModeVersion: taskReviewModeVersion(task, store.index.settings),
        error: { code: "LOCAL_CHANGES_CONFLICT", message: error.message, details },
        paths: details?.paths?.length ? details.paths : collidingPaths(path, changed, local.paths),
      } });
    }
    intent.restoreLocalChanges = true;
  }
  if (resolveCommit(path, "HEAD") !== head || git(path, ["symbolic-ref", "HEAD"]).trim() !== target) {
    throw new TaskboardError("TARGET_CHANGED", "The target checkout moved before acceptance.", { path });
  }
  if (gitStatus(path) !== status) {
    throw new TaskboardError("LOCAL_CHANGES_CHANGED", "Local changes have changed. Review the task again.", { path });
  }
  preserveMaterials(store, task);
  if (preserve && !retry) writeJson(pendingPath, intent);
  if (local && (saveToken !== undefined || preserve)) {
    saveLocalChanges(store, task, path, head, saveToken ?? local.token, !preserve);
    if (resolveCommit(path, "HEAD") !== head || git(path, ["symbolic-ref", "HEAD"]).trim() !== target) {
      throw new TaskboardError("TARGET_CHANGED", "The target checkout moved after saving local changes.", { path });
    }
    checkProtectedPaths(path, changed);
  }
  if (!retry && !preserve) writeJson(pendingPath, intent);

  try {
    const verifyInputs = () => {
      if (resolveCommit(source, "HEAD") !== submitted || hasTrackedSubmissionChanges(store.location.root, source)) {
        throw new TaskboardError("STALE_SUBMISSION", "The submission changed before integration.");
      }
      if (submissionSettings(store.location.root).version !== checks.version) {
        throw new TaskboardError("CHECKS_CHANGED", "Project checks changed before integration.");
      }
      if (git(path, ["symbolic-ref", "HEAD"]).trim() !== target || resolveCommit(path, "HEAD") !== head) {
        throw new TaskboardError("TARGET_CHANGED", "The target changed before integration.");
      }
    };
    verifyInputs();
    if (intent.mode === "merge") {
      if (!resumedMerge) {
        git(path, ["merge", ...mergeOptions, "--no-squash", "--no-ff", "--no-commit", submitted]);
      }
      git(path, ["hook", "run", "--ignore-missing", "pre-merge-commit"]);
      if (resolveCommit(path, "MERGE_HEAD") !== submitted) {
        throw new TaskboardError("ACCEPTANCE_MISMATCH", "The prepared merge parent changed.", { path });
      }
    } else if (!prepared) {
      git(path, ["merge", ...mergeOptions, "--squash", "--ff", submitted]);
    }
    if (git(path, ["write-tree"]).trim() !== intent.tree) {
      throw new TaskboardError("ACCEPTANCE_MISMATCH", "The prepared index differs from the reviewed merge tree.", { path });
    }
    commitCheckedIndex(path, intent, verifyInputs);
  } catch (error) {
    const beforeMerge = preserve ? local.untracked.map(name => "? " + name + "\0").join("") : direct && saveToken === undefined ? status : "";
    if (resolveCommit(path, "HEAD") === head && gitStatus(path) === beforeMerge) {
      removeFile(pendingPath);
      if (intent.restoreLocalChanges && describeSavedChanges(store, task)) {
        try {
          restoreSavedChanges(store, task, { revision: task.revision, destination: "target" }, true);
        } catch { /* The saved changes remain available in the task card. */ }
      }
    }
    throw error;
  }
  return finish(store, task, recoverCommit(repo, targetHead(repo, target), intent), intent.restoreLocalChanges, intent.actor);
}

export function applyAcceptance(store: BoardStore, task: Task, input: Record<string, unknown>) {
  return executeAcceptance(store, task, input);
}

export async function applyDesktopAcceptance(location: BoardLocation, id: string, input: Record<string, unknown>,
  window: BrowserWindow, title: string, stillCurrent: () => boolean) {
  if (process.type !== "browser" || !process.versions.electron) {
    throw new TaskboardError("HUMAN_ACCEPTANCE_REQUIRED", "Accept this submission in the desktop application.");
  }
  // The standalone CLI must not bundle or load Electron.
  const electronEntry: string = "electron/main";
  const electron = await import(electronEntry) as typeof import("electron");
  const { revision, targetHead, reviewModeVersion, message, commit } = input;
  const decision = { revision, targetHead, reviewModeVersion, message, commit, actor: "user" };
  const cancel = () => new TaskboardError("ACCEPTANCE_CANCELLED", localization.text("ui.cancel_4c6dcc32"));
  if (!(window instanceof electron.BrowserWindow) || window.isDestroyed() || !stillCurrent()) throw cancel();
  const choice = await electron.dialog.showMessageBox(window, {
    type: "question", title: "AI Taskboard", message: localization.text("ui.confirm_human_acceptance"),
    detail: [location.root, id + " · " + title, targetHead, commit ?? message]
      .filter(value => typeof value === "string").join("\n"),
    buttons: [localization.text("ui.cancel_4c6dcc32"), localization.text("ui.accept_e596557e")],
    defaultId: 0, cancelId: 0, noLink: true,
  });
  if (choice.response !== 1 || window.isDestroyed() || !stillCurrent()) throw cancel();
  const audit = beginBoardOperation(location.root, "accept", id);
  let data;
  try {
    const accept = () => onBoard(location, store => {
      if (window.isDestroyed() || !stillCurrent()) throw cancel();
      const task = store.card(id);
      if (task.status !== "done" && (taskReviewMode(task, store.index.settings) !== "reviewer-human" ||
          taskReviewModeVersion(task, store.index.settings) !== reviewModeVersion)) {
        throw new TaskboardError("REVIEW_MODE_CHANGED", "Open the current review before accepting.");
      }
      return executeAcceptance(store, task, decision, true);
    }, 0);
    for (let delay = 150; ; delay = Math.min(delay * 2, 2000)) {
      if (window.isDestroyed() || !stillCurrent()) throw cancel();
      try {
        data = await withIntegrationChecks(accept);
        break;
      } catch (error) {
        if (!(error instanceof TaskboardError) || error.code !== "BOARD_BUSY") throw error;
        await wait(delay);
      }
    }
  } catch (error) {
    audit("failed; " + (error instanceof TaskboardError ? error.code : "IO_ERROR"));
    throw error;
  }
  audit("completed");
  if (data.status === "done") reconcileTaskArtifacts(location, id);
  if (data.git?.accepted && location.repository) scheduleGitMaintenance(location.repository.root);
  return data;
}

function stopRepair(store: BoardStore, task: Task) {
  const reason = "Merge conflict after two repairs. Which changes should take precedence?";
  const stopped = record({ ...task, acceptanceRepair: {
    ...task.acceptanceRepair!, phase: "failed", reason, waitingTarget: undefined,
  } }, "acceptance-failed", "agent");
  stopped.history.push({
    at: new Date().toISOString(), action: "coordination", actor: "agent", messageKind: "question",
    text: reason, expertMessage: { from: task.id, to: "owner" },
  });
  return store.save(stopped);
}

function executeAcceptance(store: BoardStore, task: Task, input: Record<string, unknown>, userAcceptance = false) {
  if (input.cancelPending === true || (input.cancelRepair === true && exists(store.pendingPath(task.id)))) {
    requireRevision(task, input.revision, true);
    return recoverInterruptedAcceptance(store, task);
  }
  if (input.cancelRepair === true && input.actor === "user") {
    requireRevision(task, input.revision, true);
    return store.save(record({ ...task, acceptanceRepair: undefined }, "acceptance-cancelled", "user"));
  }
  if (input.pauseRepairForQuota === true) {
    requireRevision(task, input.revision, true);
    if (task.status !== "review" || task.acceptanceRepair?.phase !== "running") {
      throw new TaskboardError("INVALID_TRANSITION", "There is no running acceptance repair to pause.");
    }
    if (exists(store.pendingPath(task.id))) {
      throw new TaskboardError("PENDING_OPERATION", "Recover the interrupted acceptance first.");
    }
    const repair = task.acceptanceRepair;
    return store.save(record({ ...task, acceptanceRepair: {
      ...repair, phase: "queued", attempts: Math.max(0, repair.attempts - 1),
    } }, "acceptance-quota-wait", "agent"));
  }
  if (input.repairFailure !== undefined && task.acceptanceRepair) {
    requireRevision(task, input.revision, true);
    if (exists(store.pendingPath(task.id))) throw new TaskboardError("PENDING_OPERATION", "Recover the interrupted acceptance first.");
    const reason = text(input.repairFailure, "repairFailure", true);
    return store.save(sendTaskMessage(record({ ...task, acceptanceRepair: { ...task.acceptanceRepair, phase: "failed", reason } },
      "acceptance-failed", "agent"), { kind: "question", text: reason }, "agent"));
  }
  const continuing = input.continueRepair === true || input.recheckRepair === true;
  const automatic = input.autoMode === true || (continuing && task.acceptanceRepair?.autoMode);
  if ((automatic || input.actor === "manager" || (continuing && task.acceptanceRepair?.actor === "manager")) &&
      !task.result?.noChanges && task.git?.target) {
    reconcileMergeWaits(store);
    if (mergeDeferred(store.index.settings, task.git.target)) {
      throw new TaskboardError("MERGE_DEFERRED", "Automatic merges are deferred.", { target: task.git.target });
    }
  }
  if (automatic && (autoQueuePaused(store.index.settings, task.id) || task.schedule?.paused)) {
    throw new TaskboardError("AUTO_QUEUE_PAUSED", "The automatic queue or task is paused.");
  }
  const mode = taskReviewMode(task, store.index.settings);
  const plan = task.expertTeam?.review;
  const managerReview = input.actor === "manager" && mode === "manager";
  const requiresAssignedSkills = mode !== "human" && (plan?.skills?.length || plan?.stages.some(stage => stage.skills?.length));
  requireCurrentExpertPlan(task);
  if (task.status === "review" && !task.acceptanceRepair) {
    if (managerReview) requireExpertPlan(task, "review");
    if (requiresAssignedSkills || (managerReview && plan?.stages.length)) {
      requireExpertResults(task, "review", verifyReviewDecision(store, task, input.targetHead ?? null));
    }
  }

  if (task.acceptanceRepair) {
    requireRevision(task, input.revision, true);
    if (input.continueRepair !== true && input.recheckRepair !== true) return task;
    if (mode === "human" && task.acceptanceRepair.actor === "manager") {
      throw new TaskboardError("REVIEW_MODE_CHANGED", "Manual acceptance requires a user request.");
    }
    const repairVersion = task.acceptanceRepair.reviewModeVersion;
    const hybrid = taskReviewMode(task, store.index.settings) === "reviewer-human";
    if ((hybrid || repairVersion !== undefined) && (!hybrid || repairVersion !== taskReviewModeVersion(task, store.index.settings))) {
      throw new TaskboardError("REVIEW_MODE_CHANGED", "Cancel acceptance and review the submission under the current mode.");
    }
    const repair = task.acceptanceRepair;
    const recovering = exists(store.pendingPath(task.id));
    const legacy = advancedRepairFailure(repair);
    if (repair.phase !== "checking" && !legacy && !(repair.phase === "queued" && input.recheckRepair === true)) {
      throw new TaskboardError("REPAIR_UNFINISHED", "Conflict repair has not passed its checks.");
    }
    if (!recovering && (legacy || repair.waitingTarget || input.targetHead !== repair.targetHead)) {
      const head = repair.recovery && task.git
        ? resolveCommit(store.location.root, task.git.target)
        : verifyReviewDecision(store, task, input.targetHead);
      if (head !== input.targetHead) throw new TaskboardError("TARGET_CHANGED", "Check the latest repair target.");
      if (!head) throw new TaskboardError("TARGET_CHANGED", "A repair needs a Git target.");
      const waiting = repair.waitingTarget;
      if (repair.recovery) {
        const acceptanceRepair = { ...repair, phase: "failed" as const,
          targetHead: repair.recovery.originalTarget, recovery: { ...repair.recovery, issue: "Recheck the changed target." } };
        return store.save(record({ ...task, acceptanceRepair }, "acceptance-target-changed", "agent"));
      }
      const pair = { submitted: reviewed(task).submission.sha, previousHead: waiting?.head ?? repair.targetHead, targetHead: head };
      if (waiting?.head !== head) {
        const changed = record({ ...task, acceptanceRepair: {
          ...repair, phase: "checking", reason: undefined, waitingTarget: { head, notBefore: Date.now() + 5000 },
        } }, "acceptance-target-changed", "agent");
        changed.history.at(-1)!.repairTarget = { ...pair, result: "waiting" };
        return store.save(changed);
      }
      if (Date.now() < waiting.notBefore) {
        return task;
      }
      const review = inspectReview(store, task, reviewDetails(store, task, true), true);
      if (review.targetHead !== head || review.stale) {
        throw new TaskboardError("TARGET_CHANGED", "Review the current submission and target again.");
      }
      const conflict = review.merge?.status === "conflict";
      const attempts = repair.targetHead === head ? repair.attempts : 0;
      if (conflict && attempts >= 2) return stopRepair(store, task);
      const checked = record({ ...task, acceptanceRepair: {
        ...repair, phase: conflict ? "queued" : "checking", attempts, targetHead: head, waitingTarget: undefined,
      } }, "acceptance-target-checked", "agent");
      checked.history.at(-1)!.repairTarget = { ...pair, result: conflict ? "conflict" : "checked" };
      return store.save(checked);
    }
    if (input.recheckRepair === true) return task;
    if (repair.phase !== "checking" || repair.waitingTarget) {
      throw new TaskboardError("REPAIR_UNFINISHED", "Conflict repair has not passed its checks.");
    }
    if (hybrid && !recovering) verifyReviewDecision(store, task, input.targetHead);
    if (!recovering && mode === "reviewer" &&
        currentReviewApproval(task, store.index.settings)?.reviewApproval?.targetHead !== input.targetHead) {
      throw new TaskboardError("REVIEW_REQUIRED", "Review the current repair before accepting.");
    }
    userAcceptance = task.acceptanceRepair.actor !== "manager";
    input = { actor: userAcceptance ? "user" : "manager", revision: task.revision, targetHead: input.targetHead,
      autoMode: repair.autoMode || input.autoMode === true,
      reviewModeVersion: repairVersion, message: task.acceptanceRepair.message };
  } else if (input.continueRepair === true || input.recheckRepair === true) {
    throw new TaskboardError("REPAIR_CANCELLED", "Acceptance was cancelled.");
  }
  if (input.autoMode === true && (!store.index.settings.autoMode || taskReviewMode(task, store.index.settings) !== "reviewer")) {
    throw new TaskboardError("AUTO_MODE_DISABLED", "Automatic integration is disabled.");
  }
  if (input.autoMode === true && currentReviewApproval(task, store.index.settings)?.reviewApproval?.targetHead !== input.targetHead) {
    throw new TaskboardError("REVIEW_REQUIRED", "Automatic integration requires reviewer approval for the current target.");
  }
  try {
    return acceptTask(store, task, input, userAcceptance);
  } catch (error) {
    if ((input.actor === "user" || input.actor === "manager") &&
        error instanceof TaskboardError && error.code === "MERGE_CONFLICT") {
      const review = inspectReview(store, task, reviewDetails(store, task, true), true);
      const previous = task.acceptanceRepair;
      const attempts = previous && previous.targetHead === review.targetHead ? previous.attempts : 0;
      if (attempts >= 2) return stopRepair(store, task);
      const actor: "user" | "manager" = input.actor;
      const requested = record({ ...task, acceptanceRepair: {
        actor,
        ...(input.autoMode === true ? { autoMode: true } : {}),
        phase: "queued", attempts,
        reviewModeVersion: taskReviewMode(task, store.index.settings) === "reviewer-human" ? taskReviewModeVersion(task, store.index.settings) : undefined,
        targetHead: review.targetHead!,
        message: text(input.message ?? reviewed(task).submission.message, "message", true),
      } }, "acceptance-requested", actor);
      return store.save(requested);
    }
    // Coordination changes the revision and would invalidate a pending intent or a retryable approval.
    if (store.index.settings.autoMode && !exists(store.pendingPath(task.id)) && error instanceof TaskboardError &&
        !["AUTO_QUEUE_PAUSED", "CHECKS_CHANGED", "INTEGRATION_CHECK_FAILED"].includes(error.code) &&
        !(input.autoMode === true && error.code === "STALE_SUBMISSION") &&
        !["AUTO_REVIEW_DISABLED", "HUMAN_ACCEPTANCE_REQUIRED", "REVIEW_MODE_CHANGED", "REVISION_CONFLICT", "REVIEW_REQUIRED"].includes(error.code)) {
      const message = "AI Taskboard integration: " + error.code + "\n" + error.message + "\n" + JSON.stringify(error.details ?? {}).slice(0, 1800);
      const latest = store.card(task.id);
      const submitted = latest.history.findLastIndex(event => event.action === "submit");
      const changed = error.code === "TARGET_CHANGED";
      const duplicate = changed ? targetChangeQuestion(latest) :
        latest.history.slice(submitted + 1).some(event => event.action === "coordination" && event.text === message);
      if (latest.status === "review" && !duplicate) {
        const updated = sendTaskMessage(latest, { kind: "question", text: message }, "agent");
        if (changed) {
          updated.history.at(-1)!.targetChanged = true;
        }
        store.save(updated);
      }
    }
    throw error;
  }
}
