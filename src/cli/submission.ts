import { isDeepStrictEqual } from "node:util";
import { checkProfile, executionSettings, planProjectChecks, readProjectChecks, submissionSettings } from "../desktop/project-check-settings.ts";
import { checkEnvironment, usesRust, runsEslint, latestCheck, passedCheck } from "../desktop/project-check-runner.ts";
import { redactSecrets } from "./redact.ts";
import { createHash } from "node:crypto";
import { git, isAncestor, mergeTree, renamedPaths, requireRepository, resolveCommit, skipAutoMaintenance, type Worktree } from "./git.ts";
import { lintCandidates, parseExceptions, requireOpenReferences, verifyDecisionLinks } from "./lint-exceptions.ts";
import { taskReviewMode, usesIndependentReviewer, number, object, record, requireRevision, requireState, strings, TaskboardError, text } from "./model.ts";
import type { Task, TaskGit } from "./model.ts";
import { exists, readJson, removeFile, taskWorkingDirectory, writeJson } from "./storage.ts";
import type { BoardStore } from "./storage.ts";
import { findTaskWorktree, gitStatus, hasTrackedSubmissionChanges, requireNoGitOperation, usableWorktree } from "./worktree.ts";
import { type ArtifactBudget, artifactSource, artifactSourceExists, inspectRequiredArtifact, isQaArtifact, saveArtifacts, verifySavedArtifact } from "./artifacts.ts";
import { expertStagesStatus, requireCurrentExpertPlan, requireExpertResults, requireSkillProof } from "./expert-team.ts";
import { submissionIndexSnapshot } from "./submission-index.ts";

interface Snapshot {
  base?: string;
  head: string;
  tree: string;
  token: string;
  paths: string[];
}

interface SubmitIntent {
  action: "submit";
  revision: number;
  snapshot: Snapshot;
  message: string;
  result: NonNullable<Task["result"]>;
}

export function taskCheckout(store: BoardStore, task: Pick<Task, "id" | "git">, entries?: Worktree[]): { path: string; context: TaskGit } {
  const repo = requireRepository(store.location.repository);
  const context = task.git;
  if (!context || context.branch !== "refs/heads/ai-taskboard/" + task.id) {
    throw new TaskboardError("CORRUPT_STORAGE", "The task has no matching Git branch.");
  }
  const path = usableWorktree(findTaskWorktree(repo, context, entries));
  requireNoGitOperation(path);
  if (git(path, ["symbolic-ref", "HEAD"]).trim() !== context.branch) {
    throw new TaskboardError("WORKTREE_BRANCH_CHANGED", "Check out the task branch in its worktree first.");
  }
  return { path, context };
}

function capture(store: BoardStore, task: Task, path: string, includeDiff: boolean, storedResult?: SubmitIntent["result"],
  reuse?: ReadonlyMap<string, string>, previousToken?: unknown) {
  const artifactEvidence = storedResult ? storedResult.artifactEvidence : captureArtifactEvidence(task, path, reuse);
  const snapshot = submissionIndexSnapshot(store, path, task.git?.target, includeDiff);

  const target = task.git!.target;
  const targetHead = resolveCommit(path, target);
  if (!targetHead) {
    throw new TaskboardError("TARGET_UNAVAILABLE", "The target branch no longer has a commit.", { target });
  }
  const comparison = comparisonBase(path, snapshot.head, targetHead).base ?? targetHead;
  const settings = readProjectChecks(checkProfile(), store.location.root);
  const tokens = snapshotTokens(task, snapshot, settings, comparison, artifactEvidence, targetHead, previousToken);
  return { ...snapshot, artifactEvidence, ...tokens };
}

function snapshotTokens(task: Task, snapshot: Omit<Snapshot, "token">, settings: ReturnType<typeof readProjectChecks>,
  comparison: string, artifactEvidence: SubmitIntent["result"]["artifactEvidence"], targetHead: string, previousToken?: unknown) {
  const { head, tree, base } = snapshot;
  const target = task.git!.target;
  // Rebuild the old token with today's inputs. Only the target commit may differ.
  const retryIdentity = createHash("sha256").update(JSON.stringify([
    task.id, task.revision, head, tree, settings, base, comparison, artifactEvidence, target, snapshot.paths,
  ])).digest("hex");
  const tokenFor = (sha: string) => sha + "." + createHash("sha256").update(retryIdentity + sha).digest("hex");
  const token = tokenFor(targetHead);
  const prior = typeof previousToken === "string" && /^([a-f0-9]{40}|[a-f0-9]{64})\.[a-f0-9]{64}$/.exec(previousToken);
  const targetChanged = prior && prior[1] !== targetHead && tokenFor(prior[1]) === previousToken;
  return { token, retryIdentity, ...(targetChanged && { targetChanged: true }) };
}

function indexTree(path: string): string {
  return git(path, ["write-tree"]).trim();
}

function requireCleanIndex(path: string, head: string): void {
  const staged = git(path, ["diff", "--cached", "--name-only", "-z", head]).split("\0").filter(Boolean);
  if (staged.length) {
    throw new TaskboardError("DIRTY_INDEX", "The task worktree has changes already staged.", { paths: staged });
  }
}

export function conventionalMessage(value: unknown, id: string): string {
  const message = text(value, "message", true).replaceAll("\r\n", "\n");
  const [subject, separator] = message.split("\n", 2);
  if (!/^[a-z][a-z0-9-]*(?:\([^()\r\n]+\))?!?: \S.*$/i.test(subject) ||
      (separator !== undefined && separator !== "") || /[\r\0]/.test(message)) {
    throw new TaskboardError("INVALID_COMMIT_MESSAGE", "Use a Conventional Commit message such as feat(export): add CSV export.");
  }
  const trailers = [...message.matchAll(/^Task: (.*)$/gmi)];
  if (!trailers.length) return message + "\n\nTask: " + id;
  if (trailers.length !== 1 || trailers[0][0] !== "Task: " + id) {
    throw new TaskboardError("INVALID_COMMIT_MESSAGE", "The Task trailer must match " + id + ".");
  }
  return message;
}

function resultOf(input: Record<string, unknown>): SubmitIntent["result"] {
  return {
    ...(input.lintExceptions === undefined ? {} : { lintExceptions: parseExceptions(input.lintExceptions) }),
    summary: text(input.summary, "summary", true),
    checks: strings(input.checks, "checks"),
    limitations: input.limitations === undefined ? [] : strings(input.limitations, "limitations"),
  };
}

function captureArtifactEvidence(task: Task, path: string, reuse?: ReadonlyMap<string, string>): SubmitIntent["result"]["artifactEvidence"] {
  const outputs = task.acceptanceRepair ? task.result?.artifactEvidence ?? [] :
    expertStagesStatus(task, "work").filter(stage => stage.state === "done").flatMap(stage =>
      Object.entries(stage.artifactOutputs ?? {}).map(([output, kind]) => ({
        stage: stage.key, output, kind, source: stage.run!.outputs![output],
        sha256: stage.run!.artifactSha256?.[output],
      })));
  if (!outputs.length) return;
  return outputs.map(({ stage, output, kind, source, sha256: expected }) => {
    const sha256 = reuse?.get(source) ?? inspectRequiredArtifact(path, source, kind);
    if (task.workingDirectory && !task.git && sha256 !== expected) {
      const message = expected
        ? "The file changed after stage completion. Restore the verified file."
        : "The completed stage has no saved SHA-256. Request a new verification.";
      throw new TaskboardError("ARTIFACT_CHANGED", message, { stage, output, source });
    }
    return { stage, output, kind, source, sha256 };
  });
}

export function isMergeRepair(task: Task) {
  if (!task.git?.submission || !["ready", "in_progress", "blocked"].includes(task.status)) {
    return false;
  }
  // Acceptance repair submits within review, so the event has no status transition.
  const last = task.history.findLast(event =>
    event.action === "resolve-conflicts" || event.action === "submit" || event.action === "request-changes" ||
    event.to === "review" || event.to === "draft");
  return last?.action === "resolve-conflicts";
}

function previousRepairQa(task: Task) {
  return task.acceptanceRepair?.phase === "running" || isMergeRepair(task) ? task.result?.qaArtifacts ?? [] : undefined;
}

function reusableQaArtifacts(store: BoardStore, task: Task, path: string, input: Record<string, unknown>) {
  const sources = strings(input.reuseArtifacts ?? [], "reuseArtifacts").map(artifactSource);
  const verified = new Map<string, string>();
  if (!sources.length) return verified;
  const previousQa = previousRepairQa(task);
  if (!previousQa) {
    throw new TaskboardError("INVALID_INPUT", "Reuse saved QA only during conflict repair.");
  }
  for (const source of sources) {
    const previous = previousQa.find(artifact => artifact.source === source);
    if (!previous || !isQaArtifact(source) || artifactSourceExists(path, source)) {
      throw new TaskboardError("INVALID_INPUT", "Reuse only a missing QA file from the previous submission.", { source });
    }
    const kind = task.result?.artifactEvidence?.find(artifact => artifact.source === source)?.kind;
    verifySavedArtifact(store, task.id, source, previous.sha256, kind);
    verified.set(source, previous.sha256);
  }
  return verified;
}

export function checkRepairArtifacts(store: BoardStore, task: Task, path: string) {
  const reuse = new Map<string, string>();
  for (const { source, sha256 } of task.result?.qaArtifacts ?? []) {
    if (!artifactSourceExists(path, source)) {
      const kind = task.result?.artifactEvidence?.find(item => item.source === source)?.kind;
      verifySavedArtifact(store, task.id, source, sha256, kind);
      reuse.set(source, sha256);
    }
  }
  captureArtifactEvidence(task, path, reuse);
}

function withArtifactEvidence(store: BoardStore, task: Task, path: string, input: Record<string, unknown>,
  result: SubmitIntent["result"], evidence: SubmitIntent["result"]["artifactEvidence"],
  reports?: ReadonlyMap<string, Buffer>, preview?: ArtifactBudget): SubmitIntent["result"] {
  const reuse = reusableQaArtifacts(store, task, path, input);
  const pinned = new Map(evidence?.map(({ source, sha256 }) => [source, sha256]));
  for (const [source, sha256] of reuse) {
    if (pinned.has(source) && pinned.get(source) !== sha256) {
      throw new TaskboardError("ARTIFACT_CHANGED", "The required artifact changed after preview.", { source });
    }
  }
  const previous = previousRepairQa(task)?.map(({ source }) => source) ?? [];
  const missing = new Set<string>();
  for (const source of previous) {
    if (!reuse.has(source) && !artifactSourceExists(path, source)) {
      if (preview) {
        missing.add(source);
        continue;
      }
      throw new TaskboardError("ARTIFACT_NOT_FOUND", "Regenerate the previous QA output or list it for verified reuse.", { source });
    }
  }
  const additional = strings(input.artifacts ?? [], "artifacts").map(artifactSource);
  const files = [...new Set([...pinned.keys(), ...previous, ...additional])].filter(source => !reuse.has(source) && !missing.has(source));
  const pending = result.boardChecks?.filter(check =>
    check.outcome === "missing" && (check.mode === "required" || (preview && input.force === true))).length ?? 0;
  const saved = saveArtifacts(store, task.id, path, files, false, {
    resubmission: task.history.some(event => event.action === "submit" && event.to === "review") ? task : undefined,
    pinned, reports, reserved: reuse.size + missing.size + pending, preview,
  });
  const reused = Array.from(reuse, ([source, sha256]) => ({ source, sha256 }));
  const reviewArtifacts = [...result.reviewArtifacts ?? [], ...saved, ...reused];
  const qaArtifacts = task.git ? [
    ...saved.filter(artifact => isQaArtifact(artifact.source)),
    ...reused.map(artifact => ({ ...artifact, reused: true as const })),
  ] : [];
  return { ...result, reviewArtifacts, ...(evidence ? { artifactEvidence: evidence } : {}),
    ...(qaArtifacts.length ? { qaArtifacts } : {}) };
}

export function previewTask(store: BoardStore, id: string, revision?: number): Task {
  const task = store.card(id);
  requireRevision(task, revision);
  requireState(task, task.acceptanceRepair?.phase === "running" ? ["review"] : ["in_progress"]);
  if (exists(store.pendingPath(id))) {
    throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted Git operation before preparing a new submission.");
  }
  return task;
}

function comparisonBase(path: string, head: string, targetHead: string) {
  if (head === targetHead) {
    return {};
  }
  const base = git(path, ["merge-base", head, targetHead]).trim();
  return base === targetHead ? {} : { base };
}

export function previewSubmission(store: BoardStore, task: Task, compact: boolean, input: Record<string, unknown>) {
  const artifactBudget: ArtifactBudget = { remainingBytes: 0, additionalBytes: 0, packed: [] };
  if (task.workingDirectory && !task.git) {
    if (input.paths !== undefined) throw new TaskboardError("INVALID_INPUT", "This task has no Git diff.");
    const { path, token, artifactEvidence } = directorySubmissionSnapshot(task);
    withArtifactEvidence(store, task, path, input, { summary: "", checks: [], limitations: [] },
      artifactEvidence, undefined, artifactBudget);
    return { preview: { token, artifactEvidence, artifactBudget, paths: [], targetHead: null, noChanges: true, ...(compact ? {} : { diff: "" }) } };
  }
  const { path, context } = taskCheckout(store, task);
  const page = input.paths !== undefined;
  const reuse = reusableQaArtifacts(store, task, path, input);
  const { base, ...snapshot } = capture(store, task, path, !compact && !page, undefined, reuse, input.previousToken);
  requireCleanIndex(path, snapshot.head);
  if (!page) {
    const targetHead = checkSubmissionMerge(path, context, snapshot);
    const preview = { ...snapshot, artifactBudget, target: context.target, targetHead, ...comparisonBase(path, snapshot.head, targetHead) };
    const checkArtifacts = (force = false) => {
      const result = {
        summary: "", checks: [], limitations: [],
        lintExceptions: input.lintExceptions === undefined ? undefined : parseExceptions(input.lintExceptions),
      };
      const reports = verifyChecks(store, task, snapshot, targetHead, result, undefined,
        force ? "rerun" : "preview");
      withArtifactEvidence(store, task, path, input, result, snapshot.artifactEvidence, reports, artifactBudget);
    };
    return { preview, checkArtifacts };
  }
  if (snapshot.token !== text(input.token, "token", true)) {
    throw new TaskboardError("STALE_SNAPSHOT", "The worktree changed. Prepare a new submission.", { paths: snapshot.paths });
  }
  const paths = input.paths;
  const changed = new Set(snapshot.paths);
  if (!Array.isArray(paths) || !paths.length || new Set(paths).size !== paths.length ||
      paths.some(name => typeof name !== "string" || !changed.has(name))) {
    throw new TaskboardError("INVALID_INPUT", "Select distinct paths returned by the preview.");
  }
  const diff = git(path, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
    "--binary", "--no-color", base ?? snapshot.head, snapshot.tree, "--", ...paths]);
  const offset = input.offset === undefined ? 0 : number(input.offset, "offset", 0);
  if (offset > diff.length || /[\uDC00-\uDFFF]/.test(diff.charAt(offset))) {
    throw new TaskboardError("INVALID_INPUT", "Use the nextOffset returned for these paths.");
  }
  let end = offset + 16_000;
  if (/[\uDC00-\uDFFF]/.test(diff.charAt(end))) end--;
  return { preview: { token: snapshot.token, paths, diff: diff.slice(offset, end), ...(end < diff.length ? { nextOffset: end } : {}) } };
}

function staleSnapshot(context: TaskGit, snapshot: ReturnType<typeof capture>): never {
  throw new TaskboardError("STALE_SNAPSHOT", "The worktree changed. Prepare a new submission.", {
    paths: snapshot.paths,
    ...(snapshot.targetChanged && { targetChanged: true, target: context.target }),
  });
}

function checkSubmissionMerge(path: string, context: TaskGit, snapshot: Snapshot & { commitMessage?: string }): string {
  const targetHead = resolveCommit(path, context.target);
  if (!targetHead) throw new TaskboardError("TARGET_UNAVAILABLE", "The target branch no longer has a commit.", { target: context.target });
  if (!snapshot.token.startsWith(targetHead + ".")) {
    throw new TaskboardError("STALE_SNAPSHOT", "The target changed during capture.", {
      targetChanged: true, target: context.target,
    });
  }
  if (snapshot.paths.length && !isAncestor(path, targetHead, snapshot.head)) {
    // A temporary commit lets Git check the exact snapshot without staging it or moving any ref.
    const candidate = snapshot.commitMessage ? snapshot.head : git(path, [
      "-c", "user.name=AI Taskboard", "-c", "user.email=taskboard@localhost",
      "commit-tree", snapshot.tree, "-p", snapshot.head, "--no-gpg-sign", "-m", "Check task submission",
    ]).trim();
    mergeTree(path, targetHead, candidate);
  }
  return targetHead;
}

function readIntent(path: string, task: Task): SubmitIntent | undefined {
  if (!exists(path)) return undefined;
  const data = object(readJson(path));
  if (data.action !== "submit") throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted Git operation first.");
  if ((task.status === "review" && task.acceptanceRepair?.phase !== "running" ? task.revision - 1 : task.revision) !== data.revision) {
    throw new TaskboardError("PENDING_OPERATION", "The interrupted submission does not match the task revision.");
  }
  const snapshot = object(data.snapshot);
  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (typeof snapshot.head !== "string" || !oid.test(snapshot.head) ||
      typeof snapshot.tree !== "string" || !oid.test(snapshot.tree) || typeof snapshot.token !== "string" ||
      !Array.isArray(snapshot.paths) || typeof data.message !== "string") {
    throw new TaskboardError("CORRUPT_STORAGE", "Invalid submission recovery record.");
  }
  return data as unknown as SubmitIntent;
}

function verifyCommit(path: string, head: string, intent: SubmitIntent, id: string): string {
  const parent = git(path, ["show", "-s", "--format=%P", head]).trim();
  const tree = git(path, ["show", "-s", "--format=%T", head]).trim();
  const message = git(path, ["show", "-s", "--format=%B", head]).trimEnd();
  if (parent !== intent.snapshot.head || tree !== intent.snapshot.tree ||
      message !== intent.message || conventionalMessage(message, id) !== message) {
    throw new TaskboardError("SUBMISSION_MISMATCH", "Git did not produce the confirmed submission commit.", { sha: head });
  }
  if (gitStatus(path).length) {
    throw new TaskboardError("DIRTY_WORKTREE", "Local changes remain after the submission commit.", { path, sha: head });
  }
  return message;
}

function directorySubmissionSnapshot(task: Task) {
  const path = taskWorkingDirectory(task.workingDirectory!, true);
  const artifactEvidence = captureArtifactEvidence(task, path);
  const identity: unknown[] = [task.id, task.revision, task.workingDirectory];
  if (artifactEvidence?.length) identity.push(artifactEvidence);
  return { path, artifactEvidence, token: createHash("sha256").update(JSON.stringify(identity)).digest("hex") };
}

type Environments = Map<string, Awaited<ReturnType<typeof checkEnvironment>> | TaskboardError>;

type ReviewRules = ReturnType<typeof submissionSettings>["rules"];

function reviewPlan(rules: ReviewRules, paths: string[]) {
  return planProjectChecks(rules.filter(rule => rule.stages.includes("review")), paths.map(path => ({ path })));
}

function environmentKey(rule: ReviewRules[number]) {
  if (rule.localPlatform) {
    return "local:" + rule.name;
  }
  return runsEslint(rule) ? "eslint" : rule.program;
}

// Read the card under the lock, then capture and probe outside it. submitTask
// rechecks the snapshot and settings before using any results.
export async function lintEnvironments(project: string, input: Record<string, unknown>,
  readTask: () => { store: BoardStore; task: Task }) {
  const environments: Environments = new Map();
  const { rules, rustImage } = submissionSettings(project);
  if (!rules.some(rule => rule.mode !== "off" && rule.stages.includes("review"))) {
    return environments;
  }
  const { store, task } = readTask();
  if (!task.git) {
    return environments;
  }
  let snapshot = readIntent(store.pendingPath(task.id), task)?.snapshot;
  if (!snapshot) {
    const { path } = taskCheckout(store, task);
    const reuse = reusableQaArtifacts(store, task, path, input);
    snapshot = capture(store, task, path, false, undefined, reuse);
    if (snapshot.token !== input.token) {
      return environments;
    }
  }
  for (const rule of reviewPlan(rules, snapshot.paths).applicable) {
    const key = environmentKey(rule);
    if (environments.has(key)) {
      continue;
    }
    try {
      environments.set(key, await checkEnvironment(rule, rustImage));
    } catch (error) {
      if (usesRust(rule) && (rustImage || rule.localPlatform) && rule.mode === "required" && error instanceof TaskboardError) {
        environments.set(key, error);
      }
      // A missing environment cannot validate a prior success.
    }
  }
  return environments;
}

const revisionActions = new Set([
  "create", "comment", "update", "checklist", "progress", "milestone", "attach", "chat", "cover", "check-environment",
]);

function supersededCheckFailure(task: Task, attempt: NonNullable<Task["lastCheckAttempt"]>) {
  const result = task.result;
  if (!Number.isSafeInteger(attempt.revision) || attempt.revision < 1 || attempt.revision >= task.revision ||
      !task.git?.submission || !result?.boardChecks?.length) {
    return false;
  }

  // Legacy events have no revision. Count only known revision changes up to the
  // last submission. Log entries and team messages can share a card revision.
  const submitted = task.history.findLastIndex(event => event.action === "submit");
  if (task.history[submitted]?.to !== "review") {
    return false;
  }
  let minimumRevision = 0;
  for (let index = 0; index <= submitted; index++) {
    const event = task.history[index];
    if (event.to || revisionActions.has(event.action) || event.action.startsWith("draft-discussion-")) {
      minimumRevision++;
    }
    const reviewRevision = event.expertReviewAttempt?.revision ?? event.reviewNote?.revision ?? event.reviewApproval?.revision;
    if (reviewRevision !== undefined) {
      minimumRevision = Math.max(minimumRevision, reviewRevision);
    }
  }
  if (minimumRevision <= attempt.revision) {
    return false;
  }

  const required = result.boardChecks.filter(check => check.mode === "required");
  const passed = new Set<string>();
  for (const check of required) {
    if (check.outcome === "merge" || check.outcome === "disabled" || check.outcome === "no-match") {
      continue;
    }
    if (check.outcome !== "passed" || !check.source || !check.sha256 ||
        !result.reviewArtifacts?.some(file => file.source === check.source && file.sha256 === check.sha256)) {
      return false;
    }
    passed.add(check.name);
  }
  const previous = attempt.checks?.filter(check => check.mode === "required" &&
    !["merge", "disabled", "no-match"].includes(check.outcome));
  return !!previous?.length && previous.every(check => passed.has(check.name));
}

export function hasUnresolvedCheckFailure(task: Task) {
  const attempt = task.lastCheckAttempt;
  const failed = attempt?.priorFailure || attempt?.checks?.some(check =>
    check.mode === "required" && (check.outcome === "failed" || check.outcome === "findings"));
  return !!attempt && !!failed && !supersededCheckFailure(task, attempt);
}

function verifyChecks(store: BoardStore, task: Task, snapshot: Snapshot, targetHead: string,
  result: SubmitIntent["result"], environments?: Environments, previewOnly?: "preview" | "rerun") {
  const profile = checkProfile();
  const project = store.location.root;
  const { version, rules } = previewOnly
    ? executionSettings(readProjectChecks(profile, project))
    : submissionSettings(project);
  const requests = new Map(result.lintExceptions?.map(item => [item.id, item]));
  if (result.lintExceptions) {
    if (!usesIndependentReviewer(taskReviewMode(task, store.index.settings))) {
      throw new TaskboardError("REVIEW_REQUIRED", "Lint exceptions require independent review.");
    }
    requireOpenReferences(store, task.id, result.lintExceptions);
    verifyDecisionLinks(project, snapshot.tree, result.lintExceptions);
  }
  if (!rules.length && !result.boardChecks && !requests.size) return;
  const plan = reviewPlan(rules, snapshot.paths);
  const checks: NonNullable<typeof result.boardChecks> = [];
  const failures = [];
  const evidence = new Map<string, Buffer>();
  const { tree, head, paths, token } = snapshot;
  const preview = { stage: "review" as const, taskId: task.id, tree, head, targetHead, paths, token,
    ...comparisonBase(project, head, targetHead) };
  for (const rule of rules) {
    const { name, mode } = rule;
    const skip = !rule.stages.includes("review") ? "merge" : plan.skipped.find(item => item.name === name)?.reason;
    if (skip) {
      checks.push({ name, mode, outcome: skip });
      continue;
    }
    // A forced run replaces every applicable review report on this snapshot.
    const run = previewOnly === "rerun" ? undefined : latestCheck(profile, project, preview, rule, version);
    const environment = environments?.get(environmentKey(rule));
    if (environment instanceof TaskboardError && mode === "required") {
      throw environment;
    }
    const current = run && (previewOnly || isDeepStrictEqual(run.environment, environment));
    const passed = current && passedCheck(run);
    const candidates = current && !passed ? lintCandidates(run) : [];
    const pending = candidates.length > 0 && candidates.every(item => requests.has(item.id));
    const exceptions = candidates.map(item => ({ ...item, ...requests.get(item.id) }));
    const lintReview = pending ? candidates.map(item => item.id) : undefined;
    for (const item of candidates) {
      requests.delete(item.id);
    }
    const outcome = !run ? "missing" : run.truncated ? "incomplete" :
      run.outcome === "passed" && !passed ? "findings" : run.outcome;
    const report = { name, mode, outcome, lintExceptions: exceptions.length ? exceptions : undefined, cwd: rule.cwd, command: [rule.program, ...rule.args.map(redactSecrets)],
      expected: "Complete successful check with no new or worsened diagnostics",
      runId: run?.id, attempt: run?.attempt, output: run?.output,
      reuse: run?.reuse, exitCode: run?.exitCode, ...(usesRust(rule) && { environment: run?.environment }), version, preview };
    if (!passed && !pending && mode === "required") {
      failures.push(report);
    }
    if (!run) {
      checks.push({ name, mode, outcome });
      continue;
    }
    const source = "check-" + run.id + ".json";
    const bytes = Buffer.from(JSON.stringify(report, null, 2) + "\n");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const rustReview = (passed || pending) && rule.program === "cargo" && rule.args[0] === "clippy"
      ? JSON.parse(run.output).exceptions.flatMap(({ status }: { status: string }, index: number) =>
        status === "existing" ? [] : [index + 1])
      : undefined;
    checks.push({ name, mode, outcome, source, sha256, ...(run.reuse && { reuse: run.reuse }), program: rule.program, rustReview, lintReview });
    if (!result.boardChecks) {
      evidence.set(source, bytes);
    }
  }
  if (previewOnly) {
    result.boardChecks = checks;
    return evidence;
  }
  if (requests.size) {
    throw new TaskboardError("CHECKS_REQUIRED", "Remove stale lint exceptions and review the current diagnostics.", { reports: failures });
  }
  if (failures.length) {
    // A missing report on retry cannot clear a previous failure. Only submission does.
    const priorFailure = hasUnresolvedCheckFailure(task) || undefined;
    store.save({ ...task, lastCheckAttempt: { revision: task.revision, checks, priorFailure } });
    throw new TaskboardError("CHECKS_REQUIRED",
      "Run preview with runChecks: true to retry. " + failures.map(r => r.name + ": " + r.outcome).join(", "),
      { reports: failures, checks });
  }
  if (result.boardChecks) {
    if (JSON.stringify(result.boardChecks) !== JSON.stringify(checks)) {
      throw new TaskboardError("STALE_SNAPSHOT", "Check reports changed. Prepare a new submission.");
    }
    return;
  }
  result.boardChecks = checks;
  return evidence;
}

function recordGitSubmission(task: Task, git: TaskGit, result: SubmitIntent["result"]) {
  const updated = record({ ...task, result, git }, "submit", "agent", "review", result.summary);
  const selection = task.result?.retention;
  if (!selection || !git.submission || (!task.acceptanceRepair && !isMergeRepair(task))) {
    return updated;
  }
  const files = selection.files.filter(file => result.reviewArtifacts?.some(
    item => item.source === file.source && item.sha256 === file.sha256,
  ));
  const changed = selection.needsConfirmation || files.length !== selection.files.length;
  const sizes = new Map(files.map(file => [file.sha256, file.bytes]));
  result.retention = {
    ...selection, files, revision: updated.revision, submitted: git.submission.sha,
    uniqueBytes: [...sizes.values()].reduce((total, bytes) => total + bytes, 0),
    ...(changed ? { needsConfirmation: true } : {}),
  };
  if (changed && updated.acceptanceRepair) {
    updated.acceptanceRepair = {
      ...updated.acceptanceRepair, phase: "failed",
      reason: "Selected materials changed. Confirm the files to retain from the repaired submission.",
    };
  }
  return updated;
}

export function submitTask(store: BoardStore, task: Task, input: Record<string, unknown>, environments?: Environments): Task {
  if (task.schedule) throw new TaskboardError("INVALID_TRANSITION", "Record the recurring task result with progress instead of submitting it for review.");
  requireCurrentExpertPlan(task, true);
  if (!task.acceptanceRepair) requireExpertResults(task, "work");
  if (task.acceptanceRepair?.phase === "running") {
    if (input.noChanges === true) throw new TaskboardError("INVALID_INPUT", "Submit the repaired Git commit with its evidence.");
    if (!strings(input.checks, "checks").length || strings(input.limitations ?? [], "limitations").length) {
      throw new TaskboardError("CHECKS_REQUIRED", "Report successful required checks without unresolved limitations before continuing acceptance.");
    }
    const repo = requireRepository(store.location.repository);
    const head = resolveCommit(repo.root, task.git!.branch)!;
    if (!isAncestor(repo.root, task.acceptanceRepair.targetHead, head)) {
      throw new TaskboardError("TARGET_CHANGED", "Merge the repair target and run the required checks before submitting.");
    }
  }
  const pendingPath = store.pendingPath(task.id);
  let intent = readIntent(pendingPath, task);
  if (!intent) requireRevision(task, input.revision);
  if (task.status !== "review" || !intent) requireState(task, task.acceptanceRepair?.phase === "running" ? ["review"] : ["in_progress"]);
  if (task.workingDirectory && !task.git) {
    if (input.lintExceptions !== undefined) {
      throw new TaskboardError("INVALID_INPUT", "Lint exceptions require a Git snapshot.");
    }
    if (intent) throw new TaskboardError("PENDING_OPERATION", "This task has an unfinished Git operation.");
    if (input.noChanges !== true || input.message !== undefined) {
      throw new TaskboardError("INVALID_INPUT", "Submit this result with noChanges: true and without a commit message.");
    }
    const { rules } = submissionSettings(store.location.root);
    if (rules.some(rule => rule.stages.includes("review") && rule.mode === "required" && !rule.patterns.length)) {
      throw new TaskboardError("CHECKS_REQUIRED", "A Git snapshot is required for mandatory project checks.");
    }
    const { path, artifactEvidence, token } = directorySubmissionSnapshot(task);
    if (token !== text(input.token, "token", true)) {
      throw new TaskboardError("STALE_SNAPSHOT", "The task changed. Prepare a new submission.");
    }
    const result = resultOf(input);
    if (!result.checks.length) throw new TaskboardError("CHECKS_REQUIRED", "Report how you verified the result outside Git.");
    const verified = withArtifactEvidence(store, task, path, input, result, artifactEvidence);
    return store.save(record({ ...task, result: { ...verified, noChanges: { head: null } } },
      "submit", "agent", "review", result.summary));
  }
  const { path, context } = taskCheckout(store, task);
  let head = resolveCommit(path, "HEAD");
  if (!head) throw new TaskboardError("GIT_FAILED", "The task branch has no commit.");

  if (!intent) {
    const noChanges = input.noChanges === true;
    if (noChanges && input.message !== undefined) {
      throw new TaskboardError("INVALID_INPUT", "Omit the commit message for a submission without Git changes.");
    }
    const message = noChanges ? null : conventionalMessage(input.message, task.id);
    const result = resultOf(input);
    requireCleanIndex(path, head);
    const reuse = reusableQaArtifacts(store, task, path, input);
    const snapshot = capture(store, task, path, false, undefined, reuse, input.token);
    if (snapshot.token !== text(input.token, "token", true)) {
      staleSnapshot(context, snapshot);
    }
    const plan = task.expertTeam?.work;
    let renames: Map<string, string> | undefined;
    for (const scope of plan ? [plan, ...plan.stages] : []) {
      if (!Object.values(scope.skillChecks ?? {}).some(check => "command" in check && check.documentPolicy)) {
        continue;
      }
      const proof = requireSkillProof(task, "work", "key" in scope ? scope.key : undefined);
      for (const report of Object.values(proof?.documents ?? {})) {
        let previousPath: string | undefined = report.path;
        if (report.previousPath !== report.path) {
          renames ??= renamedPaths(path, context.base, snapshot.tree);
          previousPath = renames.get(report.path);
        }
        const blob = git(path, ["--literal-pathspecs", "ls-tree", "--format=%(objectname)", snapshot.tree, "--", report.path]).trim();
        if (report.base !== context.base || previousPath !== report.previousPath || blob !== report.blob) {
          throw new TaskboardError("SKILL_USE_REQUIRED", "Repeat the comparison for " + report.path + ".");
        }
        const blocking = report.findings.filter(hit => hit.hard && (report.policy === "full" || !hit.previousLine));
        if (blocking.length) {
          throw new TaskboardError("CHECKS_REQUIRED", "Resolve document findings in " + report.path + ".", { blocking });
        }
        (result.documents ??= []).push(report);
      }
    }
    const targetHead = checkSubmissionMerge(path, context, snapshot);
    const reports = verifyChecks(store, task, snapshot, targetHead, result, environments);
    if (message === null) {
      if (!result.checks.length) {
        throw new TaskboardError("CHECKS_REQUIRED", "Report how you verified the result outside Git.");
      }
      if (snapshot.paths.length || gitStatus(path).length) {
        throw new TaskboardError("CHANGES_PRESENT", "Submit the Git changes with a commit message.");
      }
      const verified = withArtifactEvidence(store, task, path, input, result, snapshot.artifactEvidence, reports);
      return store.save(record({
        ...task, git: { ...context, submission: undefined }, result: { ...verified, noChanges: { head: snapshot.head } },
      }, "submit", "agent", "review", result.summary));
    }
    if (snapshot.commitMessage !== undefined) {
      if (snapshot.commitMessage !== message) {
        throw new TaskboardError("INVALID_COMMIT_MESSAGE", "Confirm the existing Conventional Commit message with this task's trailer.");
      }
      const verified = withArtifactEvidence(store, task, path, input, result, snapshot.artifactEvidence, reports);
      const submission = { sha: snapshot.head, message, base: snapshot.base };
      return store.save(recordGitSubmission(task, { ...context, submission }, verified));
    }
    if (!snapshot.paths.length) {
      throw new TaskboardError("NO_CHANGES", "Use noChanges: true to submit a completed result without Git changes.");
    }
    const verified = withArtifactEvidence(store, task, path, input, result, snapshot.artifactEvidence, reports);
    snapshot.base = git(path, ["merge-base", targetHead, snapshot.head]).trim();
    intent = { action: "submit", revision: task.revision, snapshot, message, result: verified };
    if (task.submissionRecovery?.phase === "waiting" && task.submissionRecovery.input) {
      const intentHash = createHash("sha256").update(JSON.stringify(intent)).digest("hex");
      task = store.save({ ...task, submissionRecovery: { ...task.submissionRecovery, intentHash } });
    }
    writeJson(pendingPath, intent);
  }

  const verifyIntent = (commit?: string) => {
    try {
      const targetHead = resolveCommit(path, context.target);
      if (!targetHead) throw new TaskboardError("TARGET_UNAVAILABLE", "Restore the target branch.");
      const { snapshot, result } = intent!;
      if (!snapshot.token.startsWith(targetHead + ".")) {
        const settings = readProjectChecks(checkProfile(), store.location.root);
        const comparison = comparisonBase(path, commit ?? snapshot.head, targetHead).base ?? targetHead;
        // The intent adds the merge base after signing the uncommitted snapshot.
        const original = snapshotTokens(task, { ...snapshot, base: undefined }, settings, comparison,
          result.artifactEvidence, targetHead, snapshot.token);
        const changed = original.targetChanged && input.token === snapshot.token;
        const retryToken = changed && commit
          ? snapshotTokens(task, { ...snapshot, head: commit, base: comparison }, settings, comparison,
            result.artifactEvidence, targetHead).token
          : undefined;
        throw new TaskboardError("STALE_SNAPSHOT", "The submission target changed.", {
          paths: snapshot.paths,
          ...(changed && { targetChanged: true, target: context.target, retryToken }),
        });
      }
      verifyChecks(store, task, snapshot, targetHead, result, environments);
    } catch (error) {
      if (head === intent!.snapshot.head && indexTree(path) === intent!.snapshot.tree) {
        git(path, ["reset", "--mixed", "--quiet", head]);
      }
      removeFile(pendingPath);
      throw error;
    }
  };
  if (head === intent.snapshot.head) {
    const originalTree = git(path, ["show", "-s", "--format=%T", head]).trim();
    const staged = indexTree(path);
    if (staged !== originalTree && staged !== intent.snapshot.tree) {
      throw new TaskboardError("DIRTY_INDEX", "The real Git index no longer matches the prepared submission.", { path });
    }
    const current = capture(store, task, path, false, intent.result, undefined, intent.snapshot.token);
    if (current.token !== intent.snapshot.token) {
      if (staged !== originalTree) {
        git(path, ["reset", "--mixed", "--quiet", head]);
      }
      removeFile(pendingPath);
      staleSnapshot(context, current);
    }
    verifyIntent();
    git(path, ["add", "-A", "--", "."]);
    if (indexTree(path) !== intent.snapshot.tree) {
      throw new TaskboardError("STALE_SNAPSHOT", "The Git index changed during submission.", { path });
    }
    try {
      git(path, [...skipAutoMaintenance, "commit", "--cleanup=verbatim", "-m", intent.message]);
    } catch (error) {
      if (resolveCommit(path, "HEAD") === head && indexTree(path) === intent.snapshot.tree) {
        git(path, ["reset", "--mixed", "--quiet", head]);
        removeFile(pendingPath);
      }
      throw error;
    }
    head = resolveCommit(path, "HEAD");
    if (!head) throw new TaskboardError("SUBMISSION_MISMATCH", "Git did not return a submission commit.");
  }

  const message = verifyCommit(path, head, intent, task.id);
  if (task.status === "review" && task.git?.submission?.sha === head) {
    removeFile(pendingPath);
    return task;
  }
  verifyIntent(head);
  const submission = { sha: head, message, base: intent.snapshot.base };
  const updated = store.save(recordGitSubmission(task, { ...context, submission }, intent.result));
  removeFile(pendingPath);
  return updated;
}

export function noChangesReviewIsStale(store: BoardStore, task: Pick<Task, "id" | "git" | "workingDirectory">,
  head: string | null, entries?: Worktree[]): boolean {
  if (head === null) return !task.workingDirectory || Boolean(task.git);
  try {
    const { path } = taskCheckout(store, task, entries);
    return resolveCommit(path, "HEAD") !== head || hasTrackedSubmissionChanges(store.location.root, path);
  } catch (error) {
    if (error instanceof TaskboardError &&
        ["WORKTREE_MISSING", "WORKTREE_BRANCH_CHANGED", "GIT_OPERATION_IN_PROGRESS"].includes(error.code)) return true;
    throw error;
  }
}
