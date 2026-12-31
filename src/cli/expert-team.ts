import { verifyReviewDecision } from "./acceptance.ts";
import { readBoardProjectRules } from "./board-agents.ts";
import { draftOwnerQuestions } from "./draft-owner-answer.ts";
import { latestTargetResponse, targetChangeQuestion, taskQuestionState, confirmedOwnerRelay } from "./task-messages.ts";
import { recordDelivery } from "./timeline.ts";
import { alive } from "./maintenance-state.ts";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { taskReviewMode, taskReviewModeVersion, invalidateDraftDiscussion, member, object, strings, text, number, record, requireRevision, requireState, reviewsAcceptanceRepair, TaskboardError, usesIndependentReviewer } from "./model.ts";
import type { ArtifactKind, BoardSettings, ExpertPhase, ReviewSkillAttempt, SkillCheck, StageOutputSchema, Task, TaskEvent } from "./model.ts";
import type { BoardStore } from "./storage.ts";
import { exists, taskWorkingDirectory } from "./storage.ts";
import { git, invokeGit, resolveCommit } from "./git.ts";
import { readReviewPatch } from "./review-diff.ts";
import type { ReviewDiffFilter, ReviewDiffSnapshot } from "./review-diff.ts";
import { isManual } from "./manual-board.ts";
import { assignedExpertSkills, expertSkill, projectEditingSkills, expertSkillReadEvent, readExpert } from "./experts.ts";
import { readTask } from "./archive.ts";
import { artifactSource, canReadReviewArtifact, inspectRequiredArtifact, reviewArtifactFiles } from "./artifacts.ts";
import type { ReviewArtifactTask } from "./artifacts.ts";
import { withDraftQuestionMail, draftCommandSkill, taskMessages, acceptedOwnerAnswer, reviewDecisionSequence, reviewStop, activeManagerQuestion, currentReviewApproval, draftDependencyDecision, draftDependencySubject, draftManagerQuestion, draftManagerReply, linkedDraftManagerReply, matchesOwnerAnswer, ownerRelayQuestion, pendingDraftDependency, taskQuestionAudience } from "./task-messages.ts";
import { deferExecutor, runtimeEntries } from "../desktop/board-runtime.ts";
import { autoQueuePaused } from "./auto-queue.ts";
import { dependencyStatus, unfinishedDependencies } from "./dependencies.ts";
import { changeTask } from "./tasks.ts";
import { isDeepStrictEqual } from "node:util";

type Phase = NonNullable<TaskEvent["expertPhase"]>;
type StageRun = NonNullable<TaskEvent["expertStageRun"]>;

function stageOutputSchema(stage: ExpertPhase["stages"][number]): StageOutputSchema {
  return { names: stage.outputs, artifacts: Object.keys(stage.artifactOutputs ?? {}) };
}

export function expertPlanHistory(task: Task, phase: Phase) {
  const stages = task.expertTeam?.[phase]?.stages;
  return {
    expertPhase: phase,
    ...(stages?.length && {
      previousStageOutputs: Object.fromEntries(stages.map(stage => [stage.key, stageOutputSchema(stage)])),
    }),
  };
}

export function taskExpertPhase(value: unknown): Phase {
  if (value === "work" || value === "review") return value;
  throw new TaskboardError("INVALID_INPUT", "Unknown expert phase.");
}

export function requireExpertPlan(task: Task, phase: Phase) {
  const plan = task.expertTeam?.[phase];
  if (!plan?.lead) throw new TaskboardError("EXPERT_PLAN_REQUIRED", "Assign a responsible specialization for " + phase + " before launching " + task.id + ".");
}

export function requireCurrentExpertPlan(task: Task, submitting = false) {
  if (task.expertPlanReview) {
    throw new TaskboardError("EXPERT_PLAN_STALE", task.expertPlanReview.missing ??
      "Reassess the expert plan against the current requirements before continuing.");
  }
  if (submitting && task.nextExpertWork) {
    throw new TaskboardError("EXPERT_RESTART_REQUIRED", "Save your work and let this run finish. Submit after starting with the revised work plan.");
  }
}

export function approvalRequirements(task: Task, settings: BoardSettings) {
  if (isManual(settings)) return [];
  return [
    ...(!task.description.trim() ? ["description"] : []),
    ...(!task.criteria.some(criterion => criterion.trim()) ? ["criteria"] : []),
    ...(!task.expertTeam?.work?.lead ? ["work"] : []),
    ...(!task.schedule && taskReviewMode(task, settings) !== "human" && !task.expertTeam?.review?.lead ? ["review"] : []),
  ];
}

function checkReviewPlan(task: Task, settings: BoardSettings, plan: ExpertPhase) {
  if (task.status !== "draft" || !usesIndependentReviewer(taskReviewMode(task, settings))) return;
  const { reason = "", stages } = plan;
  const assignments = [reason, ...stages.flatMap(stage => [stage.title, stage.description, ...stage.criteria])];
  const checks = [...task.criteria, ...assignments];
  const run = /(?:ревьюер\p{L}*|reviewer)\s+(?:(?:должен|самостоятельно|сам|must|independently)\s+)*(?:повторить|повторяет|запустить|запускает|(?:re)?run\b|execute\b)/iu;
  // Review assignments can address the reviewer directly, without naming the role.
  const instruction = /^(?:самостоятельно\s+|independently\s+)?(?:повторить|запустить|выполнить\s+(?:прогон|сборку|тесты)|(?:re)?run|execute)\s+/iu;
  const assignedRun = assignments.some(value => value.split(/[.!?;\n:]/u).some(sentence =>
    instruction.test(sentence.trim().replace(/^[-*]\s+/u, ""))));
  if ((assignedRun || checks.some(check => run.test(check))) &&
      !(/менеджер|manager/iu.test(reason) && /независим\p{L}* прогон|independent run/iu.test(reason))) {
    throw new TaskboardError("EXPERT_PLAN_REQUIRED",
      "Read-only reviewer cannot execute project code. Preserve the criteria and platforms. Plan an independent run by the manager in an authorized environment for submitted and targetHead in the review rationale.");
  }
}

export function requireApprovalPlan(task: Task, settings: BoardSettings, action: "creation" | "approval" = "approval") {
  const missing = approvalRequirements(task, settings);
  if (missing.length) throw new TaskboardError("EXPERT_PLAN_REQUIRED", "Missing required card fields for " + action + ": " + missing.join(", ") + ".");
  const issue = reviewSkillActionIssue(task, settings);
  if (issue) throw new TaskboardError("SKILL_ACTION_UNAVAILABLE", issue);
  const phases: Phase[] = task.schedule || taskReviewMode(task, settings) === "human" ? ["work"] : ["work", "review"];
  for (const phase of phases) {
    const plan = task.expertTeam?.[phase];
    if (!plan) continue;
    if (phase === "review") checkReviewPlan(task, settings, plan);
    checkSkillAssignments(plan, phase + " lead");
    for (const stage of plan.stages) checkSkillAssignments(stage, phase + ":" + stage.key);
  }
}

export function planNewTask(store: BoardStore, task: Task, value: unknown, skillReads?: unknown) {
  if (value !== undefined) {
    if (isManual(store.index.settings)) throw new TaskboardError("MANUAL_BOARD", "Expert plans require an agent board.");
    task.expertTeam = Object.fromEntries(Object.entries(object(value)).map(([key, plan]) => {
      const phase = taskExpertPhase(key);
      const parsed = parseExpertPlan(store, task, phase, object(plan), undefined, skillReads);
      task.history.push({ at: task.createdAt, action: "expert-plan", actor: task.history[0].actor,
        expertPhase: phase, text: parsed.reason });
      return [phase, parsed];
    }));
  }
  requireApprovalPlan(task, store.index.settings, "creation");
}

export function skillCommandSeconds(check: SkillCheck) {
  return "command" in check && check.timeoutSeconds === 600 && check.timeoutReason?.trim() ? 600 : 120;
}

function parseSkillChecks(phase: Phase, value: unknown, skills: string[] | undefined): Record<string, SkillCheck> | undefined {
  if (value === undefined) return;
  const reasons = new Map<string, string | undefined>();
  return Object.fromEntries(Object.entries(object(value)).map(([id, entry]) => {
    if (!skills?.includes(id)) throw new TaskboardError("INVALID_INPUT", "Checks must refer to assigned skill IDs.");
    const check = object(entry);
    const policy = check.documentPolicy;
    if (check.command !== undefined && Object.keys(check).every(key => ["command", "documentPolicy", "timeoutSeconds", "timeoutReason"].includes(key)) &&
        (policy === undefined || policy === "new" || policy === "full")) {
      const command = text(check.command, "skill command for " + id, true);
      if (command.length <= 1000 && !/[\r\n\0]/.test(command)) {
        let timeoutReason: string | undefined;
        if (check.timeoutSeconds !== undefined || check.timeoutReason !== undefined) {
          if (phase !== "work" || policy || check.timeoutSeconds !== 600 ||
              typeof check.timeoutReason !== "string" || !check.timeoutReason.trim() ||
              check.timeoutReason.length > 1000 || /[\r\n\0]/.test(check.timeoutReason)) {
            throw new TaskboardError("INVALID_INPUT",
              "For a work command without documentPolicy, supply timeoutSeconds 600 and a single-line timeoutReason (1–1000 characters).");
          }
          timeoutReason = check.timeoutReason.trim();
        }
        if (reasons.has(command) && reasons.get(command) !== timeoutReason) {
          throw new TaskboardError("INVALID_INPUT", "Assign one time limit and reason per command in the same scope.");
        }
        reasons.set(command, timeoutReason);
        if (timeoutReason) {
          return [id, { command, timeoutSeconds: 600, timeoutReason }];
        }
        return [id, policy ? { command, documentPolicy: policy } : { command }];
      }
    }
    if (Object.keys(check).every(key => ["tool", "server", "arguments"].includes(key))) {
      const tool = text(check.tool, "skill tool for " + id, true);
      const server = check.server === undefined ? undefined : text(check.server, "skill server", true);
      const args = check.arguments === undefined ? undefined : object(check.arguments);
      if (/^[a-zA-Z0-9_-]{1,128}$/.test(tool) && !/^(?:expert_|team_|worklog_|task_record_result$)/.test(tool) &&
          (!server || /^[a-zA-Z0-9_-]{1,128}$/.test(server)) && (!args || Object.keys(args).length <= 12 &&
            Object.values(args).every(v => v === null || typeof v === "boolean" ||
              typeof v === "number" && Number.isFinite(v) || typeof v === "string" && v.length <= 1000))) {
        return [id, { tool, ...(server ? { server } : {}), ...(args ? { arguments: args as Record<string, string | number | boolean | null> } : {}) }];
      }
    }
    throw new TaskboardError("INVALID_INPUT", "Use an exact command or a specific observable tool action for " + id + ".");
  }));
}

function checkSkillAssignments(scope: Pick<ExpertPhase, "skills" | "skillChecks">, name: string) {
  const missing = scope.skills?.filter(id => !Object.hasOwn(scope.skillChecks ?? {}, id)) ?? [];
  if (missing.length) throw new TaskboardError("SKILL_CHECK_REQUIRED",
    "Define a successful command or tool action for each assigned skill in " + name + ": " + missing.join(", ") + ".");
}

export const reviewSkillTools = ["task_review_diff", "task_review_artifact"] as const;

function isReviewRead(check: SkillCheck, taskId: string) {
  if (!("tool" in check) || check.server !== undefined) return false;
  const { id, ...filters } = check.arguments ?? {};
  if (id !== undefined && id !== taskId) return false;
  const selectors = Object.entries(filters);
  if (check.tool === "task_review_artifact") {
    return selectors.every(([key, value]) =>
      (key === "source" && typeof value === "string" && Boolean(value.trim())) ||
      (key === "format" && (value === "text" || value === "png")));
  }
  if (check.tool === "task_review_diff") {
    return (filters.lineRadius === undefined || filters.line !== undefined) &&
      selectors.every(([key, value]) => typeof value === "number" && Number.isSafeInteger(value) &&
        ((key === "line" && value >= 1) || (["contextLines", "lineRadius"].includes(key) && value >= 0 && value <= 100)));
  }
  return false;
}

type ReviewSkillMaterials = {
  hasDiff: (filter?: ReviewDiffFilter) => boolean;
  readableArtifact: (source?: string, format?: ArtifactKind) => { source: string; format: ArtifactKind } | undefined;
};

function unavailableReviewAction(plan: ExpertPhase | undefined, taskId: string, materials?: ReviewSkillMaterials) {
  if (!plan) return;
  let hasDiff: boolean | undefined;
  for (const [name, scope] of [
    ["review lead", plan],
    ...plan.stages.map(stage => ["review:" + stage.key, stage] as const),
  ] as const) {
    for (const [skill, check] of Object.entries(scope.skillChecks ?? {})) {
      const prefix = name + " (" + skill + "): " + ("command" in check ? check.command : check.tool);
      const validRead = "tool" in check && isReviewRead(check, taskId);
      if (!validRead && !materials) {
        return prefix + " is unavailable as skill evidence in independent review. Use task_review_diff or task_review_artifact " +
          "without a server. Omit arguments.id or use " + taskId + ", and take snapshot arguments from the current review. If neither fits the skill, " +
          "record why and use skills: []. Project tests belong in the work phase.";
      }
      if (!materials) continue;
      let reason: string;
      if (!validRead) {
        reason = "the assigned action or arguments are invalid for independent review.";
      } else if (check.tool === "task_review_diff") {
        hasDiff ??= materials.hasDiff();
        const filter = check.arguments as ReviewDiffFilter | undefined;
        if (!hasDiff) {
          reason = "the current submission has no submitted Git diff.";
        } else if (filter?.line !== undefined && !materials.hasDiff(filter)) {
          reason = "no changed path has a diff hunk at line " + filter.line + " with the assigned filters.";
        } else {
          continue;
        }
      } else {
        const { source, format } = check.arguments ?? {};
        if (materials.readableArtifact(typeof source === "string" ? source : undefined,
          format === "text" || format === "png" ? format : undefined)) continue;
        reason = "the current submission has no readable saved review artifact matching the assigned source and format" +
          (source === undefined ? "." : " (" + JSON.stringify(source) + ").");
      }
      const artifact = materials.readableArtifact();
      hasDiff ??= materials.hasDiff();
      const alternatives = [
        ...(hasDiff ? ["task_review_diff with an applicable line filter or without a line filter"] : []),
        ...(artifact ? ["task_review_artifact with source " + JSON.stringify(artifact.source) + " and format " + artifact.format] : []),
      ];
      return prefix + " is unavailable: " + reason + (alternatives.length
        ? " Use " + alternatives.join(" or ") + " with snapshot arguments from the current review if it fits the skill. Otherwise record why and use skills: []."
        : " No review material is available for these tools. Record why and use skills: [] when no action fits.");
    }
  }
}

export function reviewSkillActionIssue(task: Pick<Task, "id" | "expertTeam" | "reviewModeOverride" | "schedule">,
  settings: BoardSettings, materials?: ReviewSkillMaterials) {
  if (!task.schedule && usesIndependentReviewer(taskReviewMode(task, settings))) {
    return unavailableReviewAction(task.expertTeam?.review, task.id, materials);
  }
}

type ReviewSkillTask = ReviewArtifactTask & Pick<Task, "expertTeam" | "reviewModeOverride" | "schedule" | "status" | "git">;

export function submissionReviewSkillActionIssue(store: BoardStore, task: ReviewSkillTask, snapshot?: ReviewDiffSnapshot | null) {
  let artifacts: ReturnType<typeof reviewArtifactFiles> | undefined;
  const readable = new Map<string, boolean>();
  let head: string | undefined;
  return reviewSkillActionIssue(task, store.index.settings, task.status === "review" ? {
    hasDiff: filter => {
      if (snapshot === null) return false;
      const repo = store.location.repository;
      const context = task.git;
      if (task.result?.noChanges || !context?.submission || !repo) return false;
      const submitted = context.submission.sha;
      if (!snapshot) {
        head ??= resolveCommit(repo.root, context.target);
        if (!head) return false;
        if (filter?.line === undefined) {
          return invokeGit(repo.root, ["diff", "--quiet", "--no-renames", "--merge-base", head, submitted]).code === 1;
        }
        const base = git(repo.root, ["merge-base", head, submitted]).trim();
        const paths = git(repo.root, ["diff", "--no-renames", "--name-only", "-z", base, submitted]).split("\0").filter(Boolean);
        snapshot = { base, paths };
      }
      const { base, paths } = snapshot;
      if (filter?.line === undefined) return paths.length > 0;
      return paths.some(path => {
        try {
          return readReviewPatch(repo.root, base, submitted, [path], filter).length > 0;
        } catch (error) {
          if (error instanceof TaskboardError) return false;
          throw error;
        }
      });
    },
    readableArtifact: (source, format) => {
      artifacts ??= reviewArtifactFiles(store, task);
      const formats = format ? [format] : ["text", "png"] as const;
      for (const artifact of artifacts) {
        if (source !== undefined && source !== artifact.source) continue;
        for (const candidate of formats) {
          const key = candidate + "\0" + artifact.file;
          let matches = readable.get(key);
          if (matches === undefined) {
            matches = canReadReviewArtifact(artifact, candidate);
            readable.set(key, matches);
          }
          if (matches) return { source: artifact.source, format: candidate };
        }
      }
    },
  } : undefined);
}

export function requireReviewSkillActions(store: BoardStore, task: ReviewSkillTask) {
  const issue = submissionReviewSkillActionIssue(store, task);
  if (issue) throw new TaskboardError("SKILL_ACTION_UNAVAILABLE", issue);
}

function checkSkillSelection(expert: ReturnType<typeof readExpert> | undefined, skills: string[] | undefined,
  scope: string, skillReads: unknown) {
  if (skillReads === undefined || !expert) return;
  const candidates = expert.skills.filter(skill => skill.id !== "workflow");
  if (skills === undefined && candidates.length) {
    throw new TaskboardError("SKILL_SELECTION_REQUIRED", "For " + scope + " (" + expert.id +
      "), consider these skills: " + candidates.map(skill => skill.id).join(", ") +
      ". Load relevant procedures with expert_skill and assign their observable actions. Use skills: [] if none supplies an applicable action.");
  }
  const reads = object(skillReads);
  const unread = skills?.filter(id => id !== "workflow" && reads[expert.id + "/" + id] !== expert.revision) ?? [];
  if (unread.length) {
    throw new TaskboardError("SKILL_NOT_READ", "Read the current procedures with expert_skill for " + scope +
      " (" + expert.id + "): " + unread.join(", ") + ".");
  }
}

function checkProjectSkills(store: BoardStore, task: Task, lead: string | null | undefined,
  skills: string[] = []) {
  const required = projectEditingSkills(store, task, skills);
  for (const id of required) {
    if (!lead) {
      throw new TaskboardError("EXPERT_PLAN_REQUIRED", id + ": assign a work lead.");
    }
    expertSkill(store, lead, id);
    if (!skills.includes(id)) {
      throw new TaskboardError("SKILL_CHECK_REQUIRED", id + ": read with expert_skill and assign in work.skills with a skillChecks action.");
    }
  }
  return required;
}

function checkAvailableSkills(store: BoardStore, expert: ReturnType<typeof readExpert> | undefined,
  skills: string[] = [], checked: string[] = []) {
  if (!skills.length) {
    return;
  }
  if (!expert || new Set(skills).size !== skills.length) {
    throw new TaskboardError("INVALID_INPUT", "Assign an expert and select distinct skills.");
  }
  for (const id of skills) {
    if (!checked.includes(id) && !expert.skills.some(skill => skill.id === id)) {
      expertSkill(store, expert.id, id);
    }
  }
}

function parseExpertPlan(store: BoardStore, task: Task, phase: Phase, input: Record<string, unknown>,
  previous?: ExpertPhase, skillReads?: unknown): ExpertPhase {
  const lead = input.lead === undefined ? previous?.lead : input.lead === null ? null : text(input.lead, "lead specialization", true);
  const expert = lead ? readExpert(store, lead) : undefined;
  const reason = text(input.reason, "team rationale", true);
  if (reason.length > 2000) throw new TaskboardError("INVALID_INPUT", "Team rationale is limited to 2000 characters.");
  const previousSkills = previous?.lead === lead ? previous?.skills : undefined;
  const skills = input.skills === undefined ? previousSkills : strings(input.skills, "lead skills");
  const required = phase === "work" ? checkProjectSkills(store, task, lead, skills) : [];
  checkAvailableSkills(store, expert, skills, required);
  const skillChecks = parseSkillChecks(phase, input.skillChecks ?? (input.skills === undefined && previous?.lead === lead ? previous?.skillChecks : undefined), skills);
  checkSkillAssignments({ skills, skillChecks }, phase + " lead");
  const sameLeadSelection = previousSkills !== undefined && previous?.skillExpertRevision === (skillChecks ? expert?.revision : undefined) &&
    isDeepStrictEqual({ skills: previousSkills, checks: previous?.skillChecks }, { skills, checks: skillChecks });
  checkSkillSelection(expert, skills, phase + " lead", sameLeadSelection ? undefined : skillReads);
  if (!Array.isArray(input.stages) || input.stages.length > 32)
    throw new TaskboardError("INVALID_INPUT", "Supply up to 32 assigned stages.");
  const proposed = input.stages.map(value => {
    const stage = object(value);
    const key = text(stage.key, "stage key", true);
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) throw new TaskboardError("INVALID_INPUT", "Invalid stage key.");
    const expertId = text(stage.expertId, "expert ID", true);
    const stageExpert = readExpert(store, expertId);
    const stageSkills = stage.skills === undefined ? undefined : strings(stage.skills, "stage skills");
    checkAvailableSkills(store, stageExpert, stageSkills);
    const stageChecks = parseSkillChecks(phase, stage.skillChecks, stageSkills);
    checkSkillAssignments({ skills: stageSkills, skillChecks: stageChecks }, phase + ":" + key);
    const saved = previous?.stages.find(old => old.key === key && old.expertId === expertId);
    const sameSelection = saved?.skills !== undefined && saved.skillExpertRevision === (stageChecks ? stageExpert.revision : undefined) &&
      isDeepStrictEqual({ skills: saved.skills, checks: saved.skillChecks }, { skills: stageSkills, checks: stageChecks });
    checkSkillSelection(stageExpert, stageSkills, phase + ":" + key, sameSelection ? undefined : skillReads);
    const criteria = strings(stage.criteria, "stage criteria");
    const outputs = strings(stage.outputs, "outputs");
    if (!criteria.length || !outputs.length) throw new TaskboardError("INVALID_INPUT", "Each stage needs criteria and outputs.");
    if (new Set(outputs).size !== outputs.length || outputs.some(output => !output.trim()))
      throw new TaskboardError("INVALID_INPUT", "Stage outputs must be distinct and non-empty.");
    const artifacts = Object.entries(object(stage.artifactOutputs ?? {})).map(([name, kind]) => {
      if (phase !== "work" || task.schedule)
        throw new TaskboardError("INVALID_INPUT", "Artifact outputs are available on work stages of tasks submitted for review.");
      if (!outputs.includes(name))
        throw new TaskboardError("INVALID_INPUT", "Stage " + key + ": artifactOutputs key " + JSON.stringify(name) + " must match an entry in outputs exactly.");
      return [name, member(kind, ["png", "text"], "artifact kind")] as const;
    });
    return { key, expertId, title: text(stage.title, "stage title", true), description: text(stage.description ?? "", "stage description"),
      criteria, inputs: strings(stage.inputs ?? [], "inputs"), outputs, dependsOn: strings(stage.dependsOn ?? [], "stage dependencies"),
      ...(stageSkills !== undefined ? { skills: stageSkills } : {}),
      ...(stageChecks ? { skillChecks: stageChecks, skillExpertRevision: stageExpert.revision } : {}),
      ...(artifacts.length ? { artifactOutputs: Object.fromEntries(artifacts) } : {}) };
  });
  const existing = previous?.stages ?? [];
  if (new Set(proposed.map(s => s.key)).size !== proposed.length) throw new TaskboardError("INVALID_INPUT", "Stage keys must be unique.");
  if (input.replace !== undefined && typeof input.replace !== "boolean") throw new TaskboardError("INVALID_INPUT", "replace must be a boolean.");
  for (const stage of input.replace ? [] : proposed) {
    const saved = existing.find(old => old.key === stage.key);
    if (saved && JSON.stringify(saved) !== JSON.stringify(stage))
      throw new TaskboardError("REVISION_CONFLICT", "This stage key already belongs to a different plan.");
  }
  const all = input.replace ? proposed : [...existing, ...proposed.filter(stage => !existing.some(old => old.key === stage.key))];
  if (all.length > 32) throw new TaskboardError("INVALID_INPUT", "Each phase can have at most 32 stages.");
  for (const stage of input.replace ? [] : existing) checkSkillAssignments(stage, phase + ":" + stage.key);
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (key: string) => {
    if (visiting.has(key)) throw new TaskboardError("INVALID_INPUT", "Stage dependency cycle.");
    if (done.has(key)) return;
    const stage = all.find(s => s.key === key);
    if (!stage) throw new TaskboardError("INVALID_INPUT", "Unknown prerequisite stage: " + key);
    visiting.add(key);
    stage.dependsOn.forEach(visit);
    visiting.delete(key);
    done.add(key);
  };
  all.forEach(stage => visit(stage.key));
  const plan: ExpertPhase = { lead, reason, ...(skills !== undefined ? { skills } : {}),
    ...(skillChecks ? { skillChecks, skillExpertRevision: expert?.revision } : {}), stages: all };
  if (phase === "review") {
    requireReviewSkillActions(store, { ...task, expertTeam: { review: plan } });
    checkReviewPlan(task, store.index.settings, plan);
  } else {
    skillCommands(plan, task.git?.worktree ?? task.workingDirectory ?? store.location.root);
  }
  return plan;
}

// Compare literal arguments without executing or expanding shell expressions.
export function skillCommandArgs(command: string) {
  const args: string[] = [];
  let word: string | undefined;
  let quote = "";
  const escape = process.platform === "win32" ? "`" : "\\";
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (!quote && /\s/.test(char)) {
      if (word !== undefined) {
        args.push(word);
        word = undefined;
      }
      continue;
    }
    word ??= "";
    if (char === escape && quote !== "'") {
      if (++i === command.length) {
        return;
      }
      word += command[i];
    } else if (char === quote) {
      quote = "";
    } else if (!quote && (char === '"' || char === "'")) {
      quote = char;
    } else {
      word += char;
    }
  }
  if (quote) {
    return;
  }
  if (word !== undefined) {
    args.push(word);
  }
  return args;
}

const manifestCommands = new Set([
  "build", "b", "check", "c", "test", "t", "bench", "run", "r", "rustc", "rustdoc", "doc", "d",
  "clean", "clippy", "fmt", "fix", "fetch", "generate-lockfile", "locate-project", "metadata",
  "package", "pkgid", "publish", "read-manifest", "tree", "update", "verify-project", "vendor",
  "add", "remove", "rm",
]);

export function cargoManifestIssue(command: string, cwd: string, key?: string) {
  const args = skillCommandArgs(command);
  if (!args) {
    return;
  }
  if (process.platform === "win32" && args[0] === "&") {
    args.shift();
  }
  if (!/^cargo(?:\.exe)?$/i.test(basename(args.shift() ?? ""))) {
    return;
  }
  const separator = args.indexOf("--");
  if (separator !== -1) {
    args.length = separator;
  }
  if (args.some(arg => ["--help", "-h", "--version", "-V"].includes(arg))) {
    return;
  }
  let index = args[0]?.startsWith("+") ? 1 : 0;
  while (args[index]?.startsWith("-")) {
    if (args[index] === "--list") {
      return;
    }
    index += ["--color", "--config", "-Z"].includes(args[index]) ? 2 : 1;
  }
  if (!manifestCommands.has(args[index])) {
    return;
  }
  const flags = args.filter(arg => arg === "--manifest-path" || arg.startsWith("--manifest-path="));
  const flag = flags[0];
  let path = "Cargo.toml";
  if (flag === "--manifest-path") {
    path = args[args.indexOf(flag) + 1];
  } else if (flag) {
    path = flag.slice("--manifest-path=".length);
  }
  if (flags.length <= 1 && path?.endsWith("Cargo.toml") && basename(path) === "Cargo.toml") {
    const file = resolve(cwd, path);
    try {
      if (statSync(file).isFile()) {
        accessSync(file, constants.R_OK);
        return;
      }
    } catch {
      // A missing or unreadable manifest needs the same plan correction.
    }
  }
  return {
    reason: "Проверка Cargo (" + (key ? "этап " + key : "ведущий") + "). Папка запуска — " + cwd +
      ". Не удалось определить доступный Cargo.toml для команды " + command,
    condition: 'Исправьте план проверки. Укажите один путь к файлу, например --manifest-path "libs/my crate/Cargo.toml".',
  };
}

export function skillCommands(plan: ExpertPhase | undefined, cwd: string) {
  const commands: string[] = [];
  if (!plan) {
    return commands;
  }
  for (const scope of [plan, ...plan.stages]) {
    for (const check of Object.values(scope.skillChecks ?? {})) {
      if (!("command" in check)) {
        continue;
      }
      const issue = cargoManifestIssue(check.command, cwd, "key" in scope ? scope.key : undefined);
      if (issue) {
        throw new TaskboardError("SKILL_COMMAND_UNAVAILABLE", issue.reason + "\n" + issue.condition);
      }
      commands.push(check.command);
    }
  }
  return commands;
}

function resumeCorrectedCommand(store: BoardStore, task: Task, updated: Task) {
  const failure = task.blocked?.skillCommand;
  const settings = store.index.settings;
  const cwd = task.git?.worktree ?? task.workingDirectory;
  if (!failure || task.status !== "blocked" || !task.blocked || task.blocked.previousStatus ||
      failure.reason !== task.blocked.reason || failure.condition !== task.blocked.condition ||
      task.blocked.executorStopped || task.blocked.unconfirmedTurn || task.blocked.retryExecutor ||
      !cwd || !settings.autoMode || isManual(settings) || autoQueuePaused(settings, task.id) ||
      task.schedule?.paused || task.awaitingAnswer || task.awaitingOwnerAnswer || updated.expertPlanReview ||
      unfinishedDependencies(task, id => dependencyStatus(store, id)).length) {
    return updated;
  }
  const scope = (plan?: ExpertPhase) => failure.key
    ? plan?.stages.find(stage => stage.key === failure.key) : plan;
  const previous = scope(task.expertTeam?.work);
  const next = scope(updated.expertTeam?.work);
  const oldCheck = previous?.skillChecks?.[failure.skill];
  const check = next?.skillChecks?.[failure.skill];
  if (!previous || !next || !oldCheck || !("command" in oldCheck) ||
      !check || !("command" in check) ||
      ("expertId" in previous ? previous.expertId : previous.lead) !== ("expertId" in next ? next.expertId : next.lead)) {
    return updated;
  }
  const failed = skillCommandArgs(failure.command);
  const correctsFailure = (command: string) => {
    const args = skillCommandArgs(command);
    if (!args?.[0] || isDeepStrictEqual(args, failed)) {
      return false;
    }
    return !failure.invalidOption || !args.includes(failure.invalidOption);
  };
  if (!failed || correctsFailure(oldCheck.command) || !correctsFailure(check.command)) {
    return updated;
  }
  const resumed = changeTask(updated, "resume", {
    actor: "manager", reason: "Менеджер исправил команду навыка " + failure.skill + ".",
  });
  const queued = deferExecutor(store.location.root, task.id, {
    revision: resumed.revision,
    automaticContinuation: true,
    restart: task.codexThreadId ? { cwd, threadId: task.codexThreadId } : undefined,
    earlyLaunch: task.codexThreadId ? undefined : { cwd },
  }, undefined, true);
  return queued ? resumed : updated;
}

function legacyCommandQuestion(task: Task) {
  // Older plans lack a request ID. Match the exact command across all three messages.
  const wait = task.history.at(-2);
  const through = task.draftManagerReplyThrough;
  if (!task.awaitingAnswer || !through || wait?.actor !== "agent" || wait.action !== "chat") return;
  const reply = task.history[through - 1];
  const question = reply?.expertMessage?.replyTo;
  if (!question || question >= through || reply.actor !== "manager" || reply.action !== "coordination" ||
      reply.expertMessage?.from !== "manager" || reply.expertMessage.to !== task.id || reply.messageKind === "question" ||
      !reply.text?.includes("expert_plan") || draftManagerReply(task, question, task.id) ||
      !/нет [`«"]?task_show|недоступны [`«"]?task_show/iu.test(reply.text)) return;
  const skill = draftCommandSkill(task, question);
  const check = skill && task.expertTeam?.work?.skillChecks?.[skill];
  if (!check || !("command" in check)) return;
  const quoted = "`" + check.command + "`";
  const assignment = quoted + " в `work.skillChecks." + skill + ".command`";
  if (!task.history[question - 1].text?.includes(assignment) || !reply.text.includes(assignment) ||
      !wait.text?.includes(quoted) || !/ожидается сохранение/iu.test(wait.text)) return;
  if (task.history.slice(through, -1).some(event => event.to || event.action === "expert-plan" ||
      event.actor === "user" || event.messageKind === "question")) return;
  return question;
}

export function correctedDraftCommand(task: Task, settings: BoardSettings) {
  if (task.status !== "draft" || task.closedAt || task.draftConfirmed || task.draftDiscussion ||
      task.expertPlanReview || task.awaitingOwnerAnswer || isManual(settings)) return;
  const plan = task.history.at(-1);
  if (plan?.action !== "expert-plan" || plan.actor !== "manager" || plan.expertPhase !== "work") return;
  const question = plan.draftCommandQuestion ?? legacyCommandQuestion(task);
  if (!question || !draftCommandSkill(task, question) || taskQuestionAudience(task) === "owner") return;
  try {
    requireApprovalPlan(task, settings);
  } catch (error) {
    if (!(error instanceof TaskboardError)) throw error;
    return;
  }
  return question;
}

export function resumeDraftCommand(store: BoardStore, task: Task, question: number) {
  sendTeamMessage(store, task.id, "manager", {
    to: task.id, kind: "decision", replyTo: question,
    text: "Команда проверки сохранена в плане. Ревизия " + task.revision + ".",
  });
  return store.card(task.id);
}

export function createExpertPlan(store: BoardStore, parentId: string, input: Record<string, unknown>) {
  const parent = withDraftQuestionMail(store.card(parentId));
  const phase = taskExpertPhase(input.phase ?? "work");
  requireState(parent, ["draft", "ready", "in_progress", "blocked", "review"]);
  const previous = parent.expertTeam?.[phase];
  const plan = parseExpertPlan(store, parent, phase, input, previous, input.skillReads);
  if (previous && JSON.stringify(plan) === JSON.stringify(previous)) return { parent, phase, ...plan };
  requireRevision(parent, input.revision, true);
  if (runtimeEntries(store.location.root).some(entry => entry.kind === "slot" && [parent.id, "review:" + parent.id].includes(entry.task ?? "")))
    throw new TaskboardError("EXPERT_PHASE_RUNNING", "The responsible agent is already running this phase.");
  const settings = store.index.settings;
  const fillsMissingReviewPlan = phase === "review" && !previous?.lead && Boolean(plan.lead);
  const fixesReviewSkills = phase === "review" && Boolean(submissionReviewSkillActionIssue(store, parent));
  if (parent.status === "review" && fixesReviewSkills) {
    const responsibilities = (stage: ExpertPhase["stages"][number]) => ({
      key: stage.key, criteria: stage.criteria, inputs: stage.inputs, outputs: stage.outputs, dependsOn: stage.dependsOn,
    });
    if (!plan.lead || previous?.stages.some(stage => !plan.stages.some(candidate =>
      isDeepStrictEqual(responsibilities(stage), responsibilities(candidate))))) {
      throw new TaskboardError("EXPERT_PLAN_REQUIRED", "Keep all required review stage criteria, inputs, outputs and dependencies when repairing skill actions.");
    }
  }
  const fillsMissingRepairPlan = (fillsMissingReviewPlan || fixesReviewSkills) && reviewsAcceptanceRepair(parent, settings);
  const approval = currentReviewApproval(parent, settings)?.reviewApproval;
  const currentTarget = (fillsMissingReviewPlan || fixesReviewSkills) && approval?.targetHead && parent.git && store.location.repository &&
    usesIndependentReviewer(taskReviewMode(parent, settings)) && resolveCommit(store.location.repository.root, parent.git.target);
  const hasCurrentApproval = approval && (!currentTarget || currentTarget === approval.targetHead);
  if (parent.status === "review" && (exists(store.pendingPath(parent.id)) ||
      (parent.acceptanceRepair && !fillsMissingRepairPlan) || hasCurrentApproval))
    throw new TaskboardError("INVALID_TRANSITION", "The submission already has a review decision or is being integrated.");
  const updated = record({ ...parent, expertTeam: { ...parent.expertTeam, [phase]: plan } }, "expert-plan", "manager", parent.status, plan.reason);
  Object.assign(updated.history.at(-1)!, expertPlanHistory(parent, phase));
  if (phase === "work" && parent.status === "draft" && previous?.lead === plan.lead && !isManual(settings)) {
    const requests = taskMessages(parent, "manager").filter(message => {
      const skill = message.draftCommandSkill;
      const check = skill && plan.skillChecks?.[skill];
      return skill && check && "command" in check && !isDeepStrictEqual(previous?.skillChecks?.[skill], check);
    });
    if (requests.length === 1) {
      updated.history.at(-1)!.draftCommandQuestion = requests[0].sequence;
    }
  }
  const saved = store.save(phase === "work" ? resumeCorrectedCommand(store, parent, updated) : updated);
  if (saved.history.at(-1)?.draftCommandQuestion) {
    const current = store.card(parentId);
    requireRevision(current, saved.revision, true);
    const replyTo = correctedDraftCommand(current, settings);
    if (replyTo && isDeepStrictEqual(current.expertTeam?.work, plan)) {
      return { parent: resumeDraftCommand(store, current, replyTo), phase, ...plan };
    }
  }
  return { parent: saved, phase, ...plan };
}

export function reassessExpertPlan(store: BoardStore, id: string, input: Record<string, unknown>) {
  const task = store.card(id);
  requireState(task, ["draft", "ready", "in_progress", "blocked", "review"]);
  requireRevision(task, input.revision, true);
  if (!task.expertPlanReview || isManual(store.index.settings)) {
    throw new TaskboardError("INVALID_TRANSITION", "This card has no expert plan awaiting reassessment.");
  }
  if (exists(store.pendingPath(id))) {
    throw new TaskboardError("PENDING_OPERATION", "Finish the interrupted Git operation before reassessing the plan.");
  }
  const reason = text(input.reason, "reassessment rationale", true);
  if (reason.length > 2000) throw new TaskboardError("INVALID_INPUT", "Reassessment rationale is limited to 2000 characters.");
  const outcome = member(input.outcome, ["editorial", "reviewed", "missing"], "reassessment outcome");
  if (outcome === "missing") {
    if (input.work !== undefined || input.review !== undefined) {
      throw new TaskboardError("INVALID_INPUT", "Specify the missing responsibility without a partial plan.");
    }
    if (task.expertPlanReview.missing === reason) return task;
    return store.save(record({ ...task, expertPlanReview: { ...task.expertPlanReview, missing: reason } },
      "expert-plan-missing", "manager", task.status, reason));
  }
  if (outcome === "editorial" && (input.work !== undefined || input.review !== undefined)) {
    throw new TaskboardError("INVALID_INPUT", "Keep the existing assignments for editorial changes.");
  }
  const current = task.expertTeam;
  const candidate = { ...current, work: task.nextExpertWork ?? current?.work };
  const changed = new Set<Phase>();
  for (const phase of ["work", "review"] as const) {
    if (input[phase] === undefined) continue;
    const plan = parseExpertPlan(store, task, phase, { ...object(input[phase]), replace: true }, candidate[phase], input.skillReads);
    const previous = candidate[phase];
    if (previous && isDeepStrictEqual({ ...previous, reason: plan.reason }, plan)) continue;
    candidate[phase] = plan;
    changed.add(phase);
  }
  const settings = store.index.settings;
  requireReviewSkillActions(store, { ...task, expertTeam: candidate });
  const phases: Phase[] = task.schedule || taskReviewMode(task, settings) === "human" ? ["work"] : ["work", "review"];
  for (const phase of phases) {
    requireExpertPlan({ ...task, expertTeam: candidate }, phase);
    const plan = candidate[phase]!;
    const lead = readExpert(store, plan.lead!);
    if (outcome === "reviewed" && !plan.skills) checkSkillSelection(lead, undefined, phase + " lead", input.skillReads);
    for (const stage of plan.stages) {
      const expert = readExpert(store, stage.expertId);
      if (outcome === "reviewed" && !stage.skills) checkSkillSelection(expert, undefined, phase + ":" + stage.key, input.skillReads);
    }
  }
  const runningReview = runtimeEntries(store.location.root).some(entry => entry.kind === "slot" && entry.task === "review:" + id);
  if (runningReview) throw new TaskboardError("EXPERT_PHASE_RUNNING", "Wait for the superseded review to release its slot.");
  const workChanged = candidate.work !== current?.work && Boolean(task.nextExpertWork || changed.has("work"));
  const deferWork = task.status === "in_progress" && workChanged;
  if (workChanged && !deferWork) changed.add("work");
  let updated = record({ ...task, expertPlanReview: undefined,
    expertTeam: { ...candidate, work: deferWork ? current?.work : candidate.work },
    nextExpertWork: deferWork ? candidate.work : undefined,
  }, "expert-plan-reviewed", "manager", task.status, reason);
  if (task.status === "draft") {
    const audience = taskQuestionAudience(task);
    const planQuestion = task.expertPlanReview.question;
    // Older replies used the general waiting flag without a dedicated plan marker.
    const legacyPlanWait = task.awaitingAnswer === true && task.awaitingOwnerAnswer === false && !audience;
    if (audience !== "owner" && (planQuestion !== undefined || task.expertPlanReview.awaitingDraftDiscussion || legacyPlanWait ||
        (task.awaitingAnswer !== true && !audience))) {
      // An answer for the old plan becomes stale, but an unresolved provider turn stays linked.
      const discussion = task.draftDiscussion;
      updated = invalidateDraftDiscussion({
        ...updated,
        draftDiscussion: discussion?.phase === "recovering" || (discussion?.phase === "running" && discussion.request)
          ? discussion : { phase: "queued", managerReply: discussion?.managerReply },
      });
    }
  }
  if (outcome === "reviewed" && !deferWork) {
    updated.history.at(-1)!.expertWorkRecheck = true;
  }
  for (const phase of changed) {
    if (phase === "work" && deferWork) continue;
    updated.history.push({ at: updated.updatedAt, action: "expert-plan", actor: "manager", ...expertPlanHistory(task, phase),
      text: candidate[phase]?.reason });
  }
  const planQuestion = task.expertPlanReview.question;
  if (planQuestion !== undefined && !draftManagerReply(task, planQuestion, task.id)) {
    updated.history.push({
      at: updated.updatedAt,
      action: "coordination",
      actor: "manager",
      text: reason,
      messageKind: "decision",
      expertMessage: { from: "manager", to: task.id, replyTo: planQuestion },
    });
  }
  if (task.status === "review" && outcome === "reviewed") {
    updated = changeTask(updated, "request-changes", { actor: "agent", reason });
    updated.discussionReturn = updated.revision;
  } else if (deferWork && updated.discussionReturn === undefined && updated.reviewReturn === undefined) {
    updated.discussionReturn = updated.revision;
  }
  return store.save(workChanged ? resumeCorrectedCommand(store, task, updated) : updated);
}

function resumedDirectoryWork(task: Task, start: number) {
  if (!task.workingDirectory || task.git || task.schedule) return false;
  // Unblock goes through Ready. Only continue work interrupted while in progress.
  let unblocked = false;
  for (let index = start - 1; index >= 0; index--) {
    const event = task.history[index];
    if (event.action === "update") return false;
    if (!event.to) continue;
    if (!unblocked && event.action === "unblock" && event.to === "ready") {
      unblocked = true;
      continue;
    }
    return unblocked && event.action === "block" && event.from === "in_progress";
  }
  return false;
}

export function stageEpoch(task: Task, phase: Phase) {
  // A queued retry records start from blocked but continues the same work phase.
  const boundary = task.history.findLastIndex((event, index) =>
    (event.action === "expert-plan" && (event.expertPhase === phase || !event.expertPhase)) ||
    (phase === "review" ? event.action === "submit" || event.action === "request-changes" :
      event.expertWorkRecheck || (event.action === "start" && event.from !== "blocked" && !resumedDirectoryWork(task, index)) ||
      event.action === "request-changes" || event.action === "return-to-draft" ||
      (event.action === "progress" && event.to === "ready")));
  return phase === "review" ? Math.max(boundary, reviewDecisionSequence(task) - 1) : boundary;
}

export function expertStagesStatus(task: Task, phase: Phase, targetHead?: string | null) {
  const runs = new Map<string, StageRun>();
  for (const event of task.history.slice(stageEpoch(task, phase) + 1)) {
    const run = event.expertStageRun;
    if (run?.phase === phase && (targetHead === undefined || run.targetHead === targetHead)) runs.set(run.key, run);
  }
  return (task.expertTeam?.[phase]?.stages ?? []).map(stage => {
    const run = runs.get(stage.key);
    const state = run?.state ?? (stage.dependsOn.every(key => runs.get(key)?.state === "done") ? "ready" : "waiting");
    return { ...stage, address: phase + ":" + stage.key, state, run };
  });
}

export function missingExpertStages(task: Task, phase: Phase, targetHead?: string | null) {
  return expertStagesStatus(task, phase, targetHead)
    .filter(stage => stage.state !== "done")
    .map(({ key, title }) => ({ key, title }));
}

export function requireExpertResults(task: Task, phase: Phase, targetHead?: string | null, attempt?: ReviewSkillAttempt) {
  requireSkillProof(task, phase, undefined, targetHead, attempt?.agentId, attempt?.sessionId);
  const pending = missingExpertStages(task, phase, targetHead);
  if (pending.length) throw new TaskboardError("EXPERT_STAGES_INCOMPLETE",
    "Record the required results for " + pending.map(stage => phase + ":" + stage.key).join(", ") + " before finishing this phase.",
    { missingStages: pending });
}

export function reviewSkillBinding(task: Task, settings: BoardSettings) {
  return createHash("sha256").update(JSON.stringify([
    task.title, task.description, task.criteria, task.git?.target, task.git?.submission?.sha,
    task.result, task.artifacts, task.expertTeam?.review, stageEpoch(task, "review"),
    taskReviewMode(task, settings), taskReviewModeVersion(task, settings), settings.reviewer,
  ])).digest("hex");
}

export function requireIndependentReviewResults(task: Task, targetHead: string | null, input: unknown, settings: BoardSettings) {
  if (!task.expertTeam?.review?.skills?.length) return requireExpertResults(task, "review", targetHead);
  const attempt = task.history.slice(stageEpoch(task, "review") + 1).findLast(event => event.expertReviewAttempt)?.expertReviewAttempt;
  const supplied = input as Partial<ReviewSkillAttempt> | null | undefined;
  const matchesBinding = attempt?.binding === undefined
    ? attempt?.revision === task.revision
    : attempt.binding === reviewSkillBinding(task, settings);
  if (!attempt || !matchesBinding || attempt.targetHead !== targetHead ||
      supplied?.agentId !== attempt.agentId || supplied?.sessionId !== attempt.sessionId) {
    throw new TaskboardError("SKILL_USE_REQUIRED", "Use the current independent review attempt to verify the assigned skill actions.");
  }
  requireExpertResults(task, "review", targetHead, attempt);
}

export function requireSkillProof(task: Task, phase: Phase, key?: string, targetHead?: string | null, agentId?: string, sessionId?: string) {
  const plan = task.expertTeam?.[phase];
  const stage = key ? plan?.stages.find(stage => stage.key === key) : undefined;
  const scope = key ? stage : plan;
  if (!scope?.skills?.length) return;
  checkSkillAssignments(scope, key ? phase + ":" + key : phase + " lead");
  const epoch = stageEpoch(task, phase);
  const attempt = key ? task.history.findLastIndex(({ expertStageRun: run }, index) => index > epoch &&
    run?.phase === phase && run.key === key && run.targetHead === targetHead && run.state !== "done") : -1;
  const event = task.history.slice(Math.max(epoch, attempt) + 1).findLast(({ expertSkillProof: proof }) =>
    proof?.phase === phase && proof.key === key && proof.targetHead === targetHead &&
    proof.expertId === (stage?.expertId ?? plan?.lead) && proof.expertRevision === scope.skillExpertRevision &&
    (!agentId || proof.agentId === agentId) && (!sessionId || proof.sessionId === sessionId));
  if (!scope.skills.every(id => Object.hasOwn(event?.expertSkillProof?.items ?? {}, id))) {
    throw new TaskboardError("SKILL_USE_REQUIRED", "Verify the assigned skill actions before finishing " + (key ?? phase) + ".");
  }
  for (const [id, check] of Object.entries(scope.skillChecks ?? {})) {
    if (phase === "work" && "command" in check &&
        task.skillTimeouts?.some(item => item.key === key && item.command === check.command)) {
      throw new TaskboardError("SKILL_USE_REQUIRED", "The timed-out skill command must succeed before submission.");
    }
    if ("command" in check && check.documentPolicy &&
        event?.expertSkillProof?.documents?.[id]?.policy !== check.documentPolicy) {
      throw new TaskboardError("SKILL_USE_REQUIRED", "Run the assigned document comparison for " + id + ".");
    }
  }
  return event?.expertSkillProof;
}

export function skillProofScope(store: BoardStore, task: Task, phase: Phase, key?: string) {
  if (phase === "review") requireReviewSkillActions(store, task);
  const plan = task.expertTeam?.[phase];
  const stage = key ? plan?.stages.find(stage => stage.key === key) : undefined;
  if (key && !stage) throw new TaskboardError("INVALID_INPUT", "Unknown specialist stage.");
  const scope = stage ?? plan;
  if (phase === "work" && !key && plan) {
    checkProjectSkills(store, task, plan.lead, plan.skills);
  }
  if (!scope?.skills?.length) return;
  checkSkillAssignments(scope, key ? phase + ":" + key : phase + " lead");
  const expert = readExpert(store, stage?.expertId ?? plan!.lead!);
  if (expert.revision !== scope.skillExpertRevision) {
    throw new TaskboardError("SKILL_PLAN_OUTDATED", "The expert package changed. Refresh the assigned skills in the plan.");
  }
  return { skillChecks: scope.skillChecks!, expertId: expert.id, expertRevision: expert.revision, outputs: stage?.outputs };
}

export function updateExpertStage(store: BoardStore, id: string, phase: Phase, input: Record<string, unknown>, targetHead?: string | null) {
  const task = store.card(id);
  requireState(task, phase === "work" ? ["in_progress"] : ["review"]);
  requireRevision(task, input.revision, true);
  const settings = store.index.settings;
  if (phase === "review") requireReviewSkillActions(store, task);
  const approval = phase === "review" ? currentReviewApproval(task, settings)?.reviewApproval : undefined;
  if (approval && (taskReviewMode(task, settings) !== "reviewer-human" || approval.targetHead === targetHead)) {
    throw new TaskboardError("EXPERT_PHASE_CLOSED", "This submission already has a review decision.");
  }
  const stages = expertStagesStatus(task, phase, targetHead);
  const stage = stages.find(item => item.key === input.key);
  if (!stage) throw new TaskboardError("INVALID_INPUT", "Unknown specialist stage.");
  const state = input.state;
  if (state !== "running" && state !== "blocked" && state !== "done")
    throw new TaskboardError("INVALID_INPUT", "Supply running, blocked or done.");
  const dependencies = stages.filter(item => stage.dependsOn.includes(item.key));
  if (dependencies.some(item => item.state !== "done"))
    throw new TaskboardError("EXPERT_DEPENDENCIES_INCOMPLETE", "Complete every prerequisite before starting this stage.");
  const role = readExpert(store, stage.expertId, state === "running");
  const run: StageRun = { phase, key: stage.key, state, ...(phase === "review" ? { targetHead } : {}) };
  if (input.threadId !== undefined) {
    run.threadId = text(input.threadId, "provider thread ID", true);
    if (state === "running" && input.sessionId !== undefined) {
      run.sessionId = text(input.sessionId, "provider session ID", true);
    }
  }
  const active = stage.run?.state === "running" && stage.run.sessionId === input.sessionId ? stage.run : undefined;
  if (active?.agentId && (state === "done" || input.agentId !== undefined) && active.agentId !== input.agentId) {
    throw new TaskboardError("EXPERT_AGENT_SCOPE", "Finish or block the current assignment before changing the specialist.");
  }
  if (state !== "running") {
    run.result = text(input.result, "stage result", true);
    if (run.result.length > 8000) throw new TaskboardError("INVALID_INPUT", "Stage summaries are limited to 8000 characters.");
  }
  if (state === "done") {
    const proof = requireSkillProof(task, phase, stage.key, targetHead, typeof input.agentId === "string" ? input.agentId : undefined,
      typeof input.sessionId === "string" ? input.sessionId : undefined);
    const outputs = object(input.outputs);
    if (Object.keys(outputs).length !== stage.outputs.length ||
        stage.outputs.some(name => !Object.hasOwn(outputs, name) || typeof outputs[name] !== "string" || !outputs[name].trim() || outputs[name].length > 4000))
      throw new TaskboardError("INVALID_INPUT", "Supply evidence for each declared output, keyed by its exact name.");
    if (proof && (input.agentId || proof.outputs) && (input.agentId !== proof.agentId ||
      stage.outputs.some(name => proof.outputs?.[name] !== (outputs[name] as string).trim())))
      throw new TaskboardError("EXPERT_RESULT_MISMATCH", "Report the specialist's own verified outputs.");
    run.outputs = Object.fromEntries(stage.outputs.map(name => [name, (outputs[name] as string).trim()]));
    const artifactNames = Object.keys(stage.artifactOutputs ?? {});
    if (artifactNames.length) {
      const used = stages.filter(other => other.key !== stage.key && other.state === "done").flatMap(other =>
        Object.keys(other.artifactOutputs ?? {}).map(name => other.run!.outputs![name]));
      const assigned = new Set(used.map(source => process.platform === "win32" ? source.toLowerCase() : source));
      for (const name of artifactNames) {
        const source = artifactSource(run.outputs[name]);
        const key = process.platform === "win32" ? source.toLowerCase() : source;
        if (assigned.has(key)) throw new TaskboardError("ARTIFACT_OUTPUT_CONFLICT", "Use a distinct file for each required stage output.");
        assigned.add(key);
        run.outputs[name] = source;
      }
      if (phase === "work" && task.workingDirectory && !task.git) {
        const path = taskWorkingDirectory(task.workingDirectory, true);
        const outputs = run.outputs;
        run.artifactSha256 = Object.fromEntries(Object.entries(stage.artifactOutputs!).map(([name, kind]) => [
          name, inspectRequiredArtifact(path, outputs[name], kind),
        ]));
      }
    }
    const ownRole = stage.expertId === task.expertTeam?.[phase]?.lead;
    if (!ownRole && input.agentId == null) {
      run.fallback = text(input.fallback, "reason for local execution", true);
      if (run.fallback.length > 1000) throw new TaskboardError("INVALID_INPUT", "Fallback reasons are limited to 1000 characters.");
    }
  }
  if (state !== "blocked" && (input.agentId != null || (state === "running" && active?.agentId))) {
    const specialist = input.agentId ?? active?.agentId;
    if (specialist != null) {
      run.agentId = text(specialist, "confirmed provider agent ID", true);
      if (!/^[a-z0-9-]{1,100}$/i.test(run.agentId) || stages.some(item => item.key !== stage.key && item.run?.agentId === run.agentId && item.expertId !== stage.expertId))
        throw new TaskboardError("EXPERT_AGENT_SCOPE", "A provider agent represents one specialization.");
      if (input.sessionId !== undefined) {
        run.sessionId = text(input.sessionId, "provider session ID", true);
        if (stages.some(item => item.key !== stage.key && item.expertId === stage.expertId &&
            item.run?.sessionId === run.sessionId && item.run?.agentId && item.run.agentId !== run.agentId))
          throw new TaskboardError("EXPERT_AGENT_DUPLICATE", "Reuse the provider agent already assigned to this specialization in this session.");
      }
      if (state === "running" && stages.some(item => item.key !== stage.key && item.run?.state === "running" &&
          item.run.sessionId === run.sessionId && item.run.agentId === run.agentId)) {
        throw new TaskboardError("EXPERT_AGENT_SCOPE", "Finish the specialist's current stage before assigning the next one.");
      }
    }
  }
  const previous = stage.run && { ...stage.run };
  const recordedThread = previous?.threadId;
  if (previous) delete previous.threadId;
  const { threadId: _threadId, ...stageRun } = run;
  const sameResult = JSON.stringify(previous) === JSON.stringify(stageRun);
  if (stage.run?.state === "done" && !sameResult) {
    throw new TaskboardError("EXPERT_STAGE_COMPLETE", "This stage already has a recorded result.");
  }
  if (state === "done" && stage.state !== "running" && stage.state !== "done") {
    throw new TaskboardError("EXPERT_STAGE_NOT_RUNNING", "Start the stage before recording its result.");
  }
  const assignedSkills = state === "running" ? assignedExpertSkills(store, role, stage.skills) : [];
  const events: TaskEvent[] = [];
  if (!sameResult || (state === "running" && recordedThread !== run.threadId)) {
    const event: TaskEvent = { at: new Date().toISOString(), action: "expert-stage", actor: phase === "review" ? "reviewer" : "agent", expertStageRun: run };
    const ownRole = stage.expertId === task.expertTeam?.[phase]?.lead;
    if (state === "running" && (ownRole || run.agentId) && (!active || (!ownRole && !active.agentId))) {
      event.expertStageStart = { expertName: role.name, stageTitle: stage.title, outputSchema: stageOutputSchema(stage) };
    }
    events.push(event);
  }
  const actor = input.actor;
  if (actor === "agent" || actor === "reviewer") {
    events.push(...assignedSkills.map(skill => expertSkillReadEvent(skill, actor, "plan")));
  }
  if (events.length) {
    store.save({ ...task, history: [...task.history, ...events] });
  }
  // Only the caller retains materials. Recompute their identity after all access and proof checks.
  const { state: _state, run: _run, ...brief } = stage;
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
  const version = digest([id, task.createdAt, task.revision, phase, targetHead, actor, input.sessionId, brief, role, dependencies]);
  const materialsRef = version + "." + digest(assignedSkills);
  const ref = input.materialsRef;
  const reuse = stage.state === "running" && typeof ref === "string" && /^[\w-]{43}\.[\w-]{43}$/.test(ref)
    && ref.startsWith(version + ".") && (state !== "running" || ref === materialsRef);
  return {
    ...(reuse ? { key: stage.key, address: stage.address } : { ...brief, package: role, dependencies }),
    state, run, materialsRef: reuse ? ref : materialsRef,
    ...(!reuse && assignedSkills.length ? { assignedSkills } : {}),
  };
}

export function teamRoot(store: BoardStore, taskId: string) {
  const task = readTask(store, taskId);
  return task.expertStage ? readTask(store, task.expertStage.parentId) : task;
}
export function teamInbox(store: BoardStore, taskId: string, recipient: string, after = 0) {
  const parent = teamRoot(store, taskId);
  const stages = [...expertStagesStatus(parent, "work"), ...expertStagesStatus(parent, "review")];
  if (!["manager", "owner", "reviewer", parent.id, ...(parent.expertStages ?? []).map(s => s.taskId), ...stages.map(stage => stage.address)].includes(recipient))
    throw new TaskboardError("INVALID_INPUT", "Unknown team recipient.");
  return { parentId: parent.id, expertTeam: parent.expertTeam, stages, members: (parent.expertStages ?? []).map(stage => {
    const card = readTask(store, stage.taskId);
    return { ...stage, expertId: card.expertId ?? stage.expertId, status: card.status, revision: card.revision, summary: card.summary, result: card.result, artifacts: card.artifacts };
  }), messages: teamMessages(parent, recipient, after) };
}

function teamMessages(parent: Task, recipient: string, after: number) {
  parent = withDraftQuestionMail(parent);
  return parent.history.flatMap((event, index) => event.expertMessage && index + 1 > after &&
    (event.expertMessage.to === recipient || event.expertMessage.to === "team" || event.expertMessage.from === recipient ||
      (recipient === parent.id && [event.expertMessage.to, event.expertMessage.from].some(address => address.startsWith("work:"))) ||
      (recipient === "reviewer" && [event.expertMessage.to, event.expertMessage.from].some(address => address.startsWith("review:"))))
    ? [{ sequence: index + 1, at: event.at, text: event.text, kind: event.messageKind, ...event.expertMessage }] : []);
}

export function claimTeamMailNotification(store: BoardStore, taskId: string, role: "agent" | "reviewer", after: number,
  includeMailbox = false, reserve = false): {
    sequence: number | null; parentId?: string; historyLength?: number; token?: string; busy?: boolean;
  } {
  const task = store.card(taskId);
  const parent = task.expertStage ? readTask(store, task.expertStage.parentId) : task;
  const previous = Math.max(after, task.teamMailNotifiedThrough?.[role] ?? 0);
  const recipient = role === "reviewer" ? "reviewer" : taskId;
  const message = teamMessages(parent, recipient, previous).findLast(mail =>
    mail.from !== recipient && (role !== "reviewer" || !mail.from.startsWith("review:")));
  const mailbox = includeMailbox ? { parentId: parent.id, historyLength: parent.history.length } : undefined;
  if (!message) return { sequence: null, ...mailbox };

  if (!reserve) return { sequence: message.sequence, ...mailbox };

  // The parent desktop process owns the RPC, not the short-lived CLI child.
  // A slow turn/steer has no deadline. Reclaim only after the owner exits.
  const active = (task.teamMailPending?.[role] ?? []).filter(attempt => alive(attempt.owner));
  if (active.some(attempt => attempt.sequence >= message.sequence)) {
    return { sequence: null, busy: true, ...mailbox };
  }
  const attempt = { token: randomUUID(), sequence: message.sequence, owner: process.ppid };
  store.save({ ...task, teamMailPending: { ...task.teamMailPending, [role]: [...active, attempt] } });
  return { sequence: message.sequence, token: attempt.token, ...mailbox };
}

export function finishTeamMailNotification(store: BoardStore, taskId: string, role: "agent" | "reviewer",
  token: string, outcome: "confirmed" | "retry") {
  const task = store.card(taskId);
  const attempts = task.teamMailPending?.[role] ?? [];
  const attempt = attempts.find(entry => entry.token === token);
  if (!attempt) return null;

  // A confirmation covers earlier signals, but a refusal releases only its own attempt.
  const remaining = attempts.filter(entry =>
    outcome === "confirmed" ? entry.sequence > attempt.sequence : entry.token !== token);
  const pending = { ...task.teamMailPending };
  if (remaining.length) {
    pending[role] = remaining;
  } else {
    delete pending[role];
  }
  task.teamMailPending = Object.keys(pending).length ? pending : undefined;
  if (outcome === "confirmed") {
    task.teamMailNotifiedThrough = { ...task.teamMailNotifiedThrough, [role]: attempt.sequence };
  }
  store.save(task);
  recordDelivery(store.location.root, taskId, attempt.sequence, outcome);
  return null;
}

// Match the obligation or decision itself. An owner can also be just a report recipient.
const ownerChoicePatterns = [
  /владелец (?:должен |обязан )?лично одобрить/iu,
  /\bowner must personally approve\b/iu,
  /(?:личн(?:ое|ый) (?:подтверждение|решение|согласие|ответ) (?:от )?владельца|владелец (?:должен )?лично (?:решить|ответить|подтвердить|утвердить))/iu,
  // Reject a negated obligation locally, so a later requirement still applies.
  /(?<!\p{L}|(?:^|\P{L})не )(?:обязател\p{L}*|требуется|нужен|нужно) (?:ответ|решение|согласие|подтверждение) (?:от )?владельца/iu,
  /(?:ответ|решение|согласие|подтверждение) (?:от )?владельца (?:обязател\p{L}*|требуется|нужен|нужно)/iu,
  /(?:решение|выбор) (?:оста[её]тся )?(?:(?:только|исключительно) )?за (?:самим )?владельцем/iu,
  /(?:решение принимает|принимает решение|решает|выбирает|отвечает|утверждает) (?:(?:только|исключительно|единолично) )?(?:сам )?владелец/iu,
  /владелец (?:(?:сам|единолично|только|исключительно) )?(?:принимает решение|решает|выбирает|должен (?:ответить|решить|выбрать|подтвердить|утвердить))/iu,
  /(?:только|исключительно) (?:сам )?владелец(?:[.!?]|$| (?:может |вправе )?(?:ответить|решить|выбрать|принять решение|подтвердить|утвердить))/iu,
  /\bowner(?: must| can| may)? (?:decides?|answer|choose|approve|confirm|make the decision)\b/iu,
  /\bowner(?:'s)? (?:answer|decision|approval|confirmation) (?:is )?(?:required|mandatory)\b/iu,
  /\b(?:reserved for the owner|owner-only|owner only(?=[.!?]|$| (?:decision|choice|approval)))\b/iu,
];

function reservesOwnerChoice(text: string) {
  const phrase = text.replace(/\s+/gu, " ");
  return ownerChoicePatterns.some(pattern => pattern.test(phrase));
}

// A sender's classification cannot make arbitrary prose safe to delegate.
// Match the entire prompt, including punctuation, at selection and write time.
const routineTechnicalQuestions = new Set([
  "Какие примеры проверить при обновлении пакета?",
  "Какие тесты запустить?",
  "Какой алгоритм выбрать?",
  "Which examples should we check when updating the package?",
  "Which tests should we run?",
  "Which algorithm should we choose?",
]);

function delegatesQuestion(basis: string, source: TaskEvent) {
  if (source.expertMessage?.technical && basis === "Менеджер решает технические вопросы реализации и проверки.") {
    return routineTechnicalQuestions.has(source.text ?? "");
  }
  return basis === "Менеджер решает: " + source.text || basis === "Delegate to manager: " + source.text;
}

function prepareOwnerResolution(store: BoardStore, task: Task, input: Record<string, unknown>, message: string,
  rules?: ReturnType<typeof readBoardProjectRules>["rules"]) {
  requireRevision(task, input.revision, true);
  const replyTo = number(input.replyTo, "replyTo");
  const review = task.deferredOwnerQuestions?.find(item => item.review === replyTo);
  const question = review?.question ?? replyTo;
  if (task.history[replyTo - 1]?.reviewDeferredQuestion &&
      (!review || task.status !== "draft" || store.index.settings.autoQueue?.held.includes(task.id))) {
    throw new TaskboardError("INVALID_INPUT", "Select a pending review after releasing the draft.");
  }
  const source = task.history[question - 1];
  const draft = task.status === "draft";
  const dialogue = draft ? draftOwnerQuestions(task, question) : undefined;
  const pending = dialogue?.questions;
  const chatQuestion = draft && task.awaitingOwnerAnswer && pending?.has(question);
  const open = review || chatQuestion || (source?.expertMessage?.from === task.id &&
    taskQuestionState(task).openOwnerQuestionSequences.includes(question));
  const reopen = review && input.resolution === "reopen" && input.basis === undefined;
  if (!open || !source?.text || (source.actor !== "agent" && !source.reopenedQuestion) ||
      task.closedAt || isManual(store.index.settings) ||
      (draft && (task.draftDiscussion?.phase === "running" || task.draftDiscussion?.phase === "recovering")) ||
      (!reopen && (draft ? dialogue?.hasReply : task.history.some((event, index) =>
        index >= question && event.actor === "user" && event.action === "chat" &&
        matchesOwnerAnswer(task.history, question, index + 1, task.history.length + 1))))) {
    throw new TaskboardError("INVALID_INPUT", "Select an unanswered executor question on the current card.");
  }

  if (review) {
    const remaining = task.deferredOwnerQuestions?.filter(item => item !== review);
    task = { ...task, deferredOwnerQuestions: remaining?.length ? remaining : undefined };
    if (reopen) {
      const reopened = record(task, "coordination", "manager", "draft", source.text);
      const event = reopened.history.at(-1)!;
      event.expertMessage = { from: "manager", to: task.id, replyTo };
      event.reopenedQuestion = question;
      event.ownerQuestion = true;
      event.messageKind = "decision";
      reopened.awaitingAnswer = true;
      reopened.awaitingOwnerAnswer = true;
      reopened.draftConfirmed = false;
      return reopened;
    }
  }
  const method = member(input.resolution, ["delegated", "withdraw"], "resolution");
  const basis = text(input.basis, "basis", true);
  const requiresChoice = draft && task.history[(task.draftManagerReplyThrough ?? 0) - 1]?.draftDependencyRequiresChoice;
  if (requiresChoice || [task.title, task.description, ...task.criteria, ...task.questions, source.text].some(reservesOwnerChoice)) {
    throw new TaskboardError("INVALID_INPUT", "This choice is reserved for the owner.");
  }
  if (method === "delegated") {
    rules ??= readBoardProjectRules(store.location.root).rules;
    if (!delegatesQuestion(basis, source) ||
        !rules.some(rule => rule.enabled && rule.text === basis)) {
      throw new TaskboardError("INVALID_INPUT", "An active project rule must delegate this question.");
    }
  } else {
    const proposal = /^(?:(?:Can we |May we )?relax criterion|(?:Можно ли |Предлагаю )?ослабить критерий) №?([1-9]\d*)\?$/iu.exec(source.text);
    if (!proposal || task.criteria[Number(proposal[1]) - 1] !== basis) {
      throw new TaskboardError("INVALID_INPUT", "Only withdraw a relaxation proposal with its unchanged criterion.");
    }
  }

  const sequence = task.history.length + 1;
  const event: TaskEvent = {
    at: new Date().toISOString(), actor: "manager", action: "coordination", messageKind: "decision",
    text: message, expertMessage: { from: "manager", to: task.id, replyTo },
    managerResolution: { question, method, basis },
  };
  const updated = { ...task, history: [...task.history, event] };
  if (review) {
    updated.revision++;
    updated.updatedAt = event.at;
    updated.awaitingAnswer = taskQuestionAudience(updated) !== undefined;
  }
  if (chatQuestion && pending?.size === 1) {
    updated.awaitingAnswer = false;
    updated.awaitingOwnerAnswer = false;
  }
  if (draft && !updated.deferredOwnerQuestions?.length && taskQuestionAudience(updated) !== "owner") {
    updated.draftDiscussion = { phase: "queued", managerReply: sequence };
  }
  return updated;
}

export function delegatedQuestions(store: BoardStore, task: Task, rules: ReturnType<typeof readBoardProjectRules>["rules"]) {
  const pending = new Set(taskQuestionState(task).openOwnerQuestionSequences);
  if (task.status === "draft" && task.awaitingOwnerAnswer) {
    for (const sequence of draftOwnerQuestions(task).questions.keys()) {
      pending.add(sequence);
    }
  }
  for (const item of task.deferredOwnerQuestions ?? []) {
    pending.delete(item.question);
    if (item.review !== undefined) pending.add(item.review);
  }
  const questions: { sequence: number; basis: string }[] = [];
  for (const sequence of pending) {
    const question = task.deferredOwnerQuestions?.find(item => item.review === sequence)?.question ?? sequence;
    const source = task.history[question - 1];
    if (!source?.text) continue;
    const basis = rules.find(rule => rule.enabled && delegatesQuestion(rule.text, source))?.text;
    if (!basis) continue;
    try {
      prepareOwnerResolution(store, task, {
        revision: task.revision, replyTo: sequence, resolution: "delegated", basis,
      }, "", rules);
      questions.push({ sequence, basis });
    } catch (error) {
      if (!(error instanceof TaskboardError)) throw error;
    }
  }
  return questions;
}

export function sendTeamMessage(store: BoardStore, taskId: string, sender: string, input: Record<string, unknown>,
  dependency?: { parent: Task; id?: string; requiresChoice?: true }) {
  let parent = dependency?.parent ?? teamRoot(store, taskId);
  if (sender === "manager" && input.replyTo !== undefined) {
    parent = withDraftQuestionMail(parent);
  }
  requireState(parent, ["draft", "ready", "in_progress", "blocked", "review"]);
  const members = [parent.id, ...(parent.expertStages ?? []).map(s => s.taskId), "manager", "owner", "reviewer",
    ...expertStagesStatus(parent, "work").map(stage => stage.address), ...expertStagesStatus(parent, "review").map(stage => stage.address)];
  const to = text(input.to, "recipient", true);
  if (!members.includes(sender) || ![...members, "team"].includes(to)) throw new TaskboardError("INVALID_INPUT", "Message must stay within this task's team.");
  const message = text(input.text, "message", true);
  if (message.length > 4000) throw new TaskboardError("INVALID_INPUT", "Messages are limited to 4000 characters.");
  const kind = input.kind ?? "update";
  if (!["update", "question", "decision"].includes(kind as string)) throw new TaskboardError("INVALID_INPUT", "Invalid message kind.");
  const replyTo = input.replyTo === undefined ? undefined : number(input.replyTo, "replyTo");
  if (input.technical !== undefined && (input.technical !== true || sender !== parent.id ||
      kind !== "question" || to !== "owner" || replyTo !== undefined)) {
    throw new TaskboardError("INVALID_INPUT", "Only an executor can mark a new technical question to the owner.");
  }
  const confirmation = input.ownerConfirmationSequence === undefined
    ? undefined : number(input.ownerConfirmationSequence, "ownerConfirmationSequence");
  if (confirmation !== undefined && (sender !== "manager" || kind !== "decision" ||
      input.ownerAnswerSequence === undefined || replyTo === undefined || parent.status === "draft")) {
    throw new TaskboardError("INVALID_INPUT", "Only a manager decision can link a saved owner answer.");
  }
  let reviewClarification: TaskEvent["reviewClarification"];
  if (input.reviewClarification !== undefined) {
    const { submitted, targetHead } = object(input.reviewClarification);
    const settings = store.index.settings;
    const stop = reviewStop(parent);
    const note = replyTo && parent.history[replyTo - 1]?.reviewNote;
    if (sender !== "manager" || to !== "reviewer" || kind !== "decision" || isManual(settings) ||
        input.reviewEvidence !== undefined || input.targetHead !== undefined || input.resolution !== undefined ||
        input.basis !== undefined || input.ownerAnswerSequence !== undefined) {
      throw new TaskboardError("INVALID_INPUT", "Send a separate manager decision to reviewer to clarify an existing criterion.");
    }
    if (!note || stop?.kind !== "clarify" || replyTo !== stop.sequence ||
        !usesIndependentReviewer(note.reviewMode) || note.reviewMode !== taskReviewMode(parent, settings) ||
        note.reviewModeVersion !== taskReviewModeVersion(parent, settings) ||
        submitted !== (parent.git?.submission?.sha ?? null) || targetHead !== note.targetHead) {
      throw new TaskboardError("INVALID_INPUT", "Read review again. Reply only to the current clarify sequence with its submitted and targetHead. For a run supply reviewEvidence. Leave owner questions to the owner.");
    }
    verifyReviewDecision(store, parent, targetHead);
    reviewClarification = { submitted: parent.git?.submission?.sha ?? null, targetHead: note.targetHead };
  }
  if (input.resolution !== undefined || input.basis !== undefined) {
    if (sender !== "manager" || to !== parent.id || kind !== "decision" || input.ownerAnswerSequence !== undefined ||
        input.reviewEvidence !== undefined || input.targetHead !== undefined || input.expertPlanQuestion !== undefined) {
      throw new TaskboardError("INVALID_INPUT", "Use a separate manager decision addressed to the task.");
    }
    const updated = prepareOwnerResolution(store, parent, input, message);
    store.save(updated);
    return { parentId: parent.id, sequence: updated.history.length, at: updated.history.at(-1)!.at };
  }
  if (replyTo && parent.history[replyTo - 1]?.reviewDeferredQuestion) {
    throw new TaskboardError("INVALID_INPUT", "Use a checked manager resolution or reopen the owner question.");
  }
  let reviewEvidence: TaskEvent["reviewEvidence"];
  if (input.reviewEvidence !== undefined) {
    const { submitted, targetHead } = object(input.reviewEvidence);
    const stop = reviewStop(parent);
    const note = replyTo && parent.history[replyTo - 1]?.reviewNote;
    const settings = store.index.settings;
    if (sender !== "manager" || to !== "reviewer" || kind !== "update" ||
        !note || stop?.kind !== "run" || replyTo !== stop.sequence ||
        note.reviewMode !== taskReviewMode(parent, settings) ||
        note.reviewModeVersion !== taskReviewModeVersion(parent, settings) ||
        typeof submitted !== "string" || submitted !== parent.git?.submission?.sha ||
        typeof targetHead !== "string" || targetHead !== note.targetHead) {
      throw new TaskboardError("INVALID_INPUT", "Reply to the current independent run request with both matching commit IDs.");
    }
    verifyReviewDecision(store, parent, targetHead);
    reviewEvidence = { submitted, targetHead };
  }
  let targetHead: string | undefined;
  if (input.targetHead !== undefined) {
    if (sender !== "manager" || to !== "reviewer" || !replyTo || replyTo !== targetChangeQuestion(parent) ||
        typeof input.targetHead !== "string" || reviewEvidence || !usesIndependentReviewer(taskReviewMode(parent, store.index.settings))) {
      throw new TaskboardError("INVALID_INPUT", "Reply to the current TARGET_CHANGED question as manager with the review targetHead.");
    }
    verifyReviewDecision(store, parent, input.targetHead);
    targetHead = input.targetHead;
    const existing = latestTargetResponse(parent, true);
    if (existing?.responsible === "reviewer" && existing.targetHead === targetHead) {
      return { parentId: parent.id, sequence: existing.sequence, at: parent.history[existing.sequence - 1].at };
    }
  }
  if (!targetHead && !reviewEvidence && !reviewClarification && replyTo !== undefined && !(sender === "owner" || sender === "manager"
    ? parent.history[replyTo - 1]?.expertMessage
    : teamInbox(store, taskId, sender).messages.some(m => m.sequence === replyTo)))
    throw new TaskboardError("INVALID_INPUT", "Reply to a team message available to you.");
  const planQuestion = input.expertPlanQuestion;
  if (planQuestion !== undefined && typeof planQuestion !== "boolean") {
    throw new TaskboardError("INVALID_INPUT", "expertPlanQuestion must be a boolean.");
  }
  const planReview = planQuestion ? parent.expertPlanReview : undefined;
  if (planQuestion && (!planReview || parent.status !== "draft" || sender !== parent.id || to !== "manager" ||
      kind !== "question" || replyTo !== undefined || isManual(store.index.settings))) {
    throw new TaskboardError("INVALID_INPUT", "A draft agent can link a new manager question to a pending expert plan reassessment.");
  }
  if (planReview?.question !== undefined) {
    const sequence = planReview.question;
    return { parentId: parent.id, sequence, at: parent.history[sequence - 1].at };
  }
  if (!planQuestion && parent.status === "draft" && sender === parent.id && to === "manager" && kind === "question") {
    if (message.includes("work.skillChecks.")) {
      const duplicate = taskMessages(parent, "manager").find(item => item.draftCommandSkill && item.text === message);
      if (duplicate) {
        return { parentId: parent.id, sequence: duplicate.sequence, at: duplicate.at };
      }
    }
    const subject = draftDependencySubject(message);
    if (subject && !isManual(store.index.settings)) {
      const decision = draftDependencyDecision(parent, subject);
      if (decision.sequence > decision.cancellation) {
        const existing = parent.history.findIndex((event, index) => {
          if (index + 1 <= decision.sequence || draftManagerQuestion(parent, index + 1)?.from !== sender) return false;
          const previousSubject = draftDependencySubject(event.text);
          if (!previousSubject) return false;
          const previous = draftDependencyDecision(parent, previousSubject, false, index + 1);
          return previous.sequence === decision.sequence && previous.subject === decision.subject;
        });
        if (existing !== -1) {
          return { parentId: parent.id, sequence: existing + 1, at: parent.history[existing].at };
        }
      }
    }
  }
  const question = sender === "manager" && kind !== "question" && !isManual(store.index.settings)
    ? draftManagerQuestion(parent, replyTo) : undefined;
  const answersDraft = question?.from === to && replyTo !== undefined;
  if (sender === "manager" && replyTo !== undefined) {
    const activeQuestion = activeManagerQuestion(parent, parent.history[replyTo - 1]);
    if (activeQuestion && (to !== activeQuestion.from || kind === "question")) {
      throw new TaskboardError("INVALID_INPUT", `To answer question ${replyTo}, use to ${activeQuestion.from} and kind update or decision. Send a separate message to ask a new question.`);
    }
    if (answersDraft || activeQuestion) {
      const existing = draftManagerReply(parent, replyTo, to);
      if (existing) return { parentId: parent.id, sequence: existing, at: parent.history[existing - 1].at };
    }
    if (answersDraft && !dependency && pendingDraftDependency(parent, replyTo)) {
      throw new TaskboardError("PENDING_OPERATION", "Finish the saved dependency action before answering this question.");
    }
  }
  const sequence = parent.history.length + 1;
  const relayQuestion = sender === "manager" && kind !== "question"
    ? ownerRelayQuestion(parent.history, replyTo, to) : undefined;
  let ownerAnswerSequence: number | undefined;
  if (input.ownerAnswerSequence !== undefined) {
    ownerAnswerSequence = number(input.ownerAnswerSequence, "ownerAnswerSequence");
    if (relayQuestion === undefined || !matchesOwnerAnswer(parent.history, relayQuestion, ownerAnswerSequence, sequence, confirmation)) {
      throw new TaskboardError("INVALID_INPUT", "An owner answer relay requires a saved owner chat reply with a unique quote or explicit owner confirmation and delivery to its sender.");
    }
  } else if (relayQuestion !== undefined && kind === "decision") {
    ownerAnswerSequence = acceptedOwnerAnswer(parent.history, relayQuestion, sequence);
  }
  if (ownerAnswerSequence !== undefined) {
    if (confirmation !== undefined) {
      const previous = parent.history.findIndex(event => event.expertMessage?.ownerAnswerSequence === ownerAnswerSequence);
      if (previous !== -1) {
        const saved = parent.history[previous];
        if (saved.expertMessage?.replyTo === replyTo && saved.expertMessage?.ownerConfirmationSequence === confirmation) {
          return { parentId: parent.id, sequence: previous + 1, at: saved.at };
        }
        throw new TaskboardError("INVALID_INPUT", "This answer is already linked.");
      }
      if (replyTo === undefined || !taskQuestionState(parent).openOwnerQuestionSequences.includes(replyTo)) {
        throw new TaskboardError("INVALID_INPUT", "Select an open owner question.");
      }
    }
    const source = parent.history[ownerAnswerSequence - 1];
    if (source.expertMessage?.from === "owner") {
      return { parentId: parent.id, sequence: ownerAnswerSequence, at: source.at };
    }
    const existing = parent.history.findIndex(event => event.action === "coordination" && event.actor === "manager" &&
      event.messageKind === kind && event.text === message && event.expertMessage?.from === "manager" &&
      event.expertMessage.to === to && event.expertMessage.replyTo === replyTo &&
      event.expertMessage.ownerAnswerSequence === ownerAnswerSequence);
    if (existing !== -1) {
      return { parentId: parent.id, sequence: existing + 1, at: parent.history[existing].at };
    }
  }
  const event: Task["history"][number] = { at: new Date().toISOString(), action: "coordination",
    actor: sender === "owner" ? "user" : sender === "manager" || sender === "reviewer" ? sender : "agent", text: message,
    ...(reviewEvidence ? { reviewEvidence } : {}),
    ...(reviewClarification ? { reviewClarification } : {}),
    messageKind: kind as "update", expertMessage: { from: sender, to, replyTo,
      ...(input.technical ? { technical: true } : {}),
      ...(targetHead ? { targetHead } : {}),
      ...(confirmation === undefined ? {} : { ownerConfirmationSequence: confirmation }),
      ...(ownerAnswerSequence === undefined ? {} : { ownerAnswerSequence }) },
    ...(dependency?.id ? { draftDependencyId: dependency.id } : {}),
    ...(dependency?.requiresChoice ? { draftDependencyRequiresChoice: true } : {}) };
  // Old history can contain text-only attestations. New mail must cite a real answer.
  if (relayQuestion !== undefined && ownerAnswerSequence === undefined &&
      confirmedOwnerRelay(parent.history, event, parent.history.length)) {
    throw new TaskboardError("INVALID_INPUT", "Provide the saved owner answer sequence.");
  }
  store.save({
    ...parent,
    ...(planReview ? { expertPlanReview: { ...planReview, question: sequence } } : {}),
    ...(answersDraft && replyTo !== parent.expertPlanReview?.question && linkedDraftManagerReply(parent, event) ? { draftDiscussion: {
      ...(parent.draftDiscussion?.phase === "running" || parent.draftDiscussion?.phase === "recovering"
        ? parent.draftDiscussion : { phase: "queued" as const }),
      ...(parent.draftDiscussion?.phase === "running" && !parent.draftDiscussion.request && parent.draftDiscussion.replayInput
        ? { replayInput: undefined } : {}),
      managerReply: sequence,
    } } : {}),
    history: [...parent.history, event],
  });
  return { parentId: parent.id, sequence, at: event.at };
}

export { reviewDecisionSequence };
