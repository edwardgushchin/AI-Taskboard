import { redactSecrets } from "./redact.ts";
import { recordAcceptancePhase } from "./timeline.ts";
import { reviewArtifactFiles } from "./artifacts.ts";
import { lintCandidates, requireOpenReferences } from "./lint-exceptions.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { checkEnvironment, integrationCheck, passedCheck, type Snapshot } from "../desktop/project-check-runner.ts";
import { checkProfile, checkSettingsKey, planProjectChecks, submissionSettings } from "../desktop/project-check-settings.ts";
import { autoQueuePaused } from "./auto-queue.ts";
import { git, resolveCommit } from "./git.ts";
import { TaskboardError, taskReviewMode, taskReviewModeVersion, type Task } from "./model.ts";
import { currentReviewApproval } from "./task-messages.ts";
import { BoardStore } from "./storage.ts";

type Report = Awaited<ReturnType<typeof integrationCheck>>;
type Plan = {
  project: string;
  identity: string;
  revision: number;
  mode: string;
  modeVersion?: number;
  version: number;
  rules: Report["rule"][];
  snapshot: Snapshot;
  automatic: boolean;
  exemptions: string[];
};
type Decision = { plan: Plan; failure?: Report; mergeOnly?: boolean };
const checked = new AsyncLocalStorage<Decision>();

class StaleAcceptance extends TaskboardError {}

class ChecksNeeded extends Error {
  plan: Plan;
  ensureCurrent: () => void;
  reviews = new Map<string, ReturnType<typeof reviewArtifactFiles>[number]>();

  constructor(plan: Plan, store: BoardStore, task: Task, approvalHead: string, liveHead: string) {
    super("Run integration checks outside the board transaction.");
    this.plan = plan;
    const target = task.git!.target;
    const location = store.location;
    this.ensureCurrent = () => {
      const head = resolveCommit(plan.project, target);
      if (head !== liveHead) {
        throw new StaleAcceptance("TARGET_CHANGED", "The target branch advanced. Review the changes again.", { head });
      }
      const current = new BoardStore(location);
      const card = current.card(plan.snapshot.taskId);
      const settings = current.index.settings;
      if (card.status !== "review" || card.revision !== plan.revision || card.git?.submission?.sha !== plan.snapshot.head ||
          taskReviewMode(card, settings) !== plan.mode || taskReviewModeVersion(card, settings) !== plan.modeVersion ||
          submissionSettings(plan.project).version !== plan.version) {
        throw new StaleAcceptance("CHECKS_CHANGED", "The integration inputs changed. Review the current target again.");
      }
      if (plan.mode === "reviewer" && currentReviewApproval(card, settings)?.reviewApproval?.targetHead !== approvalHead) {
        throw new StaleAcceptance("REVIEW_REQUIRED", "Review the current target and submission before integration.");
      }
    };
    try {
      const files = reviewArtifactFiles(store, task);
      for (const check of task.result?.boardChecks ?? []) {
        const file = files.find(item => item.source === check.source && item.sha256 === check.sha256);
        if (file && check.outcome === "passed") {
          this.reviews.set(check.name, file);
        }
      }
    } catch {
      // Missing review evidence must not prevent the independent merge run.
    }
  }
}

async function evaluate({ plan, reviews, ensureCurrent }: ChecksNeeded): Promise<Decision> {
  const { project, snapshot, version } = plan;
  const reports: Report[] = [];
  for (const rule of plan.rules) {
    const check = async (tree: string) => {
      const review = tree === snapshot.tree ? reviews.get(rule.name) : "independent";
      const report = await integrationCheck(checkProfile(), project, { ...snapshot, tree }, rule, version, review, ensureCurrent);
      reports.push(report);
      return report;
    };
    const failure = await check(snapshot.tree);
    if (passedCheck(failure)) continue;
    const candidates = plan.exemptions.length ? lintCandidates({ ...failure, snapshot }) : [];
    if (candidates.length && candidates.every(item => plan.exemptions.includes(item.id))) {
      continue;
    }
    let mergeOnly = false;
    if (plan.automatic && failure.outcome === "failed" && !failure.truncated) {
      const trees = [snapshot.head, snapshot.targetHead].map(sha =>
        git(project, ["--no-replace-objects", "rev-parse", sha + "^{tree}"]).trim());
      if (!trees.includes(snapshot.tree)) {
        mergeOnly = passedCheck(await check(trees[0])) && passedCheck(await check(trees[1]));
      }
    }
    await verifyEnvironment(project, reports);
    return { plan, failure, mergeOnly };
  }
  await verifyEnvironment(project, reports);
  return { plan };
}

async function verifyEnvironment(project: string, reports: Report[]) {
  const { rustImage } = submissionSettings(project);
  for (const report of reports) {
    if (!isDeepStrictEqual(report.environment, await checkEnvironment(report.rule, rustImage))) {
      throw new TaskboardError("CHECKS_CHANGED", "The check environment changed during acceptance.");
    }
  }
}

// Only this call stack can supply a decision. Never deserialize one from CLI input.
export async function withIntegrationChecks<T>(attempt: () => T): Promise<T> {
  try {
    return attempt();
  } catch (error) {
    if (!(error instanceof ChecksNeeded)) throw error;
    const { plan } = error;
    const task = { id: plan.snapshot.taskId, revision: plan.revision };
    if (plan.automatic) {
      recordAcceptancePhase(plan.project, task, "checking", plan.snapshot.tree);
      if (process.env.AI_TASKBOARD_ACCEPT_PROGRESS) process.stderr.write("accept:checking\n");
    }
    let decision;
    try {
      decision = await evaluate(error);
    } catch (cause) {
      if (plan.automatic) recordAcceptancePhase(plan.project, task, "checks-failed");
      if (cause instanceof StaleAcceptance) {
        throw cause;
      }
      throw new TaskboardError("CHECKS_REQUIRED", "Cannot verify integration checks.", {
        ...error.plan.snapshot, reason: String(cause),
      });
    }
    if (plan.automatic) {
      recordAcceptancePhase(plan.project, task, decision.failure ? "checks-failed" : "checks-passed");
    }
    return checked.run(decision, attempt);
  }
}

export function requireIntegrationChecks(store: BoardStore, task: Task, targetHead: string, tree: string,
  automatic = false, approvalHead = targetHead, liveHead = approvalHead) {
  const mode = taskReviewMode(task, store.index.settings);
  if (automatic && (!store.index.settings.autoMode || mode !== "reviewer")) {
    throw new TaskboardError("AUTO_MODE_DISABLED", "Automatic integration is disabled.");
  }
  if (automatic && (autoQueuePaused(store.index.settings, task.id) || task.schedule?.paused)) {
    throw new TaskboardError("AUTO_QUEUE_PAUSED", "The automatic queue or task is paused.");
  }
  const exceptions = task.result?.lintExceptions;
  if (exceptions) {
    const approval = currentReviewApproval(task, store.index.settings)?.reviewApproval;
    if (!approval?.checkReview || approval.targetHead !== approvalHead) {
      throw new TaskboardError("REVIEW_REQUIRED", "Review every lint exception before integration.");
    }
    requireOpenReferences(store, task.id, exceptions);
    if (git(store.location.root, ["rev-parse", task.git!.submission!.sha + "^{tree}"]).trim() !== tree) {
      throw new TaskboardError("CHECKS_REQUIRED", "Resubmit lint exceptions for the integrated tree.");
    }
  }
  if (mode === "reviewer" &&
      currentReviewApproval(task, store.index.settings)?.reviewApproval?.targetHead !== approvalHead) {
    throw new TaskboardError("REVIEW_REQUIRED", "Review the current target and submission before integration.");
  }
  const project = store.location.root;
  const settings = submissionSettings(project);
  const decision = checked.getStore();
  if (!decision && !settings.rules.some(rule => rule.mode === "required" && rule.stages.includes("merge"))) {
    return { version: settings.version };
  }
  const head = task.git!.submission!.sha;
  const paths = git(project, ["diff", "--no-renames", "--name-only", "-z", targetHead, tree]).split("\0").filter(Boolean);
  const rules = planProjectChecks(settings.rules, paths.map(path => ({ path }))).applicable.filter(
    rule => rule.mode === "required" && rule.stages.includes("merge"));
  const plan: Plan = {
    project, identity: checkSettingsKey(project), revision: task.revision, version: settings.version,
    exemptions: exceptions?.map(item => item.id) ?? [],
    mode, modeVersion: taskReviewModeVersion(task, store.index.settings),
    snapshot: { taskId: task.id, stage: "merge", head, targetHead, tree, paths }, rules, automatic,
  };
  if (!decision) {
    if (rules.length) {
      throw new ChecksNeeded(plan, store, task, approvalHead, liveHead);
    }
    return { version: settings.version };
  }
  if (!isDeepStrictEqual(plan, decision.plan)) {
    throw new TaskboardError("CHECKS_CHANGED", "The integration inputs changed. Review the current target again.");
  }
  const { failure } = decision;
  if (failure) {
    if (decision.mergeOnly && automatic) {
      const reason = [
        "Integration check: " + failure.rule.name + " " + failure.outcome + " exit=" + failure.exitCode,
        "target=" + targetHead, "submitted=" + head, "tree=" + tree,
        "run=" + failure.id, failure.output.slice(0, 3000),
      ].join("\n");
      return { version: settings.version, reason };
    }
    const { rule, environment, outcome, exitCode } = failure;
    const command = redactSecrets([rule.program, ...rule.args].join(" "));
    const platform = rule.localPlatform ?? (rule.program === "deslop-please" ? environment.host : "Docker");
    const reason = "Integration check: " + command + " (" + platform + ") " + outcome +
      (exitCode === null ? "" : " exit=" + exitCode);
    throw new TaskboardError("INTEGRATION_CHECK_FAILED", reason, {
      ...plan.snapshot, runId: failure.id, exitCode, outcome, command, platform, output: failure.output,
    });
  }
  return { version: settings.version };
}
