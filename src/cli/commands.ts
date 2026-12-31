import { reconcileMergeWaits } from "./merge-waits.ts";
import { incompleteDraftReply, legacyDraftTurn, recoveringLegacyDraftTurn, resumeLegacyDraft } from "./legacy-draft-discussion.ts";
import { deferOwnerQuestion, draftOwnerAnswers, markOwnerDecision } from "./draft-owner-answer.ts";
import { foreignUsageFailure } from "./legacy-draft-discussion.ts";
import { beginBoardOperation } from "../desktop/board-worklog.ts";
import { recoverStageJournal } from "../desktop/stage-run-recovery.ts";
import { legacyWorklogPath, migrateWorklog, readProjectWorklog } from "./worklog-migration.ts";
import type { WorklogMigrationIssue } from "./worklog-migration.ts";
import { cleanTemporaryDiaries } from "./worklog-cleanup.ts";
import { boardFindings } from "./findings.ts";
import { maintainBoard, removeLegacyAttachments } from "./maintenance.ts";
import { runSubmissionIndexWorker, submissionIndexCommand } from "./submission-index.ts";
import { runSubmissionJobWatcher, submissionJobCommand } from "./submission-index-job.ts";
import { readMaterial, selectMaterials } from "./retention.ts";
import { reconcileTaskArtifacts } from "./artifact-lifecycle.ts";
import { maintenanceQueue, claimMaintenance, releaseMaintenance, maintenanceFailure } from "./maintenance-state.ts";
import { guardManual, manualAction, isManual } from "./manual-board.ts";
import { existsSync, readFileSync, watch } from "node:fs";
import type { FSWatcher, Stats } from "node:fs";
import { resolve, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { isMainThread, MessageChannel, parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";
import { ReviewSnapshot, acceptanceWaitUnchanged, applyAcceptance, cleanAcceptedTask, inspectReview, inspectReviewDiff, inspectReviewQueue, reopenConflictingReview, reviewDetails, reviewSubmissionIsCurrent, verifyReviewDecision, verifyStaleReviewReturn } from "./acceptance.ts";
import { restoreSavedChanges } from "./saved-changes.ts";
import {
  addAttachment, addChatMessage, archiveCancelled, archiveDiagnostics, createWithAttachments, isArchived, reactivateArchivedTask, readAttachment, readTask, restoreReplyImages, sweepArchives,
  saveArchivedUsage, setAttachmentCover, upgradeTagCatalog,
} from "./archive.ts";
import { agentProviders, boardAgentRoles, boardReviewMode, taskAgentSettings, taskReviewMode, taskReviewModeVersion, hexTagColor, hasDraftConfirmation, invalidateDraftDiscussion, member, number, object, reasoningEffortPattern, record, registerTags, registerTaskTags, requireRevision, requireState, reviewModes, scheduleTimePattern, strings, tagKey, taskIdPattern, TaskboardError, text, usesIndependentReviewer, validAgentLimitOverrides } from "./model.ts";
import { activeManagerGoal, managerPlanning } from "./manager-goal.ts";
import type { BoardSettings, GitHubMilestone, Task } from "./model.ts";
import { codexThreadPattern } from "./model.ts";
import { cardFileStamp, draftReplayInputUnavailable, draftReplayUnavailable, exists, initializeBoard, locateBoard, onBoard, readBoardSettings, sha256, withMilestoneLinksLock, withTaskStartLock } from "./storage.ts";
import { inheritedLimits, recordPendingLimits, recordSettings } from "./settings-notices.ts";
import { planQueue, recordReadiness } from "./queue-plan.ts";
import { checkPublications, releaseDirective } from "./queue-conditions.ts";
import { autoQueuePaused, requireAutoQueue, requireReleaseTurn, updateAutoQueue } from "./auto-queue.ts";
import { recordAcceptancePhase, recordBoardChange } from "./timeline.ts";
import { BoardStore, withLock, type BoardLocation } from "./storage.ts";
import { setTimeout as delay } from "node:timers/promises";
import { discoverRepository, invokeGit, localBranch, resolveCommit, scheduleGitMaintenance, useWatchGitInvoker, type GitResult } from "./git.ts";
import { boardGitInfo, changeRepository, createGitHubMilestone, deleteGitHubMilestone, githubMilestones, githubRepository, inspectRepository, manageRepositoryBranches, publishRepository, pushRepositoryBranch, readGitHub, repositoryRefs, setGitHubMilestoneDueDate, updateGitHubMilestone } from "./repository.ts";
import { isMergeRepair, lintEnvironments, previewSubmission, previewTask } from "./submission.ts";
import { confirmedSubmission, recoverSubmission } from "./submission-recovery.ts";
import { boardActor, changeTask, createTask, managerTagReviewId, recordRunLog, requireReturnedDraftApproval, requireTaskApproval } from "./tasks.ts";
import { recordTokenUsage, recordTokenUsageInput, taskMetrics } from "./token-usage.ts";
import type { ReviewDecisionTiming } from "./token-usage.ts";
import { projectUsage } from "./project-usage.ts";
import { managerUsage } from "./manager-usage.ts";
import { dependencyStatus, unfinishedDependencies, validateDependencies } from "./dependencies.ts";
import { readBoardProjectRules } from "./board-agents.ts";
import { buildWorktree, checkoutTaskWorktree, cleanTaskWorktree, finishTaskStart, hasPending, inspectCleanup, prepareTaskStart, taskWithCurrentWorktree } from "./worktree.ts";
import { prepareBuild } from "./build-output.ts";
import { hasMultipleReviewSubmissions, openReviewArtifact, readReviewArtifact, reviewArtifactFiles } from "./artifacts.ts";
import { writeSince } from "./write-plan.ts";
import { launchOverlap, resumeContext, readTaskDetails } from "./task-details.ts";
import { latestTargetResponse, targetChangeQuestion } from "./task-messages.ts";
import { acknowledgeTaskMessages, currentReviewApproval, draftDependencyDecision, draftDependencyRequest, draftManagerQuestion, draftManagerReply, linkedDraftManagerReply, managerInbox, matchesDraftDependency, matchesOwnerAnswer, taskQuestionState, pendingDraftDependency, sendTaskMessage, taskMessages, taskNoticeHistory, taskQuestionAudience } from "./task-messages.ts";
import { taskActivity } from "./task-activity.ts";
import packageInfo from "../../package.json" with { type: "json" };
import { grantTaskTool, requestTaskTool } from "./task-tools.ts";
import { recoverTestData } from "./test-recovery.ts";
import { assignedExpertSkills, expertContext, expertSkill, expertSkillReadEvent, listExperts, migrateExperts, readExpert, saveExpert } from "./experts.ts";
import { delegatedQuestions, approvalRequirements, correctedDraftCommand, resumeDraftCommand, finishTeamMailNotification, claimTeamMailNotification, createExpertPlan, expertStagesStatus, missingExpertStages, planNewTask, reassessExpertPlan, requireApprovalPlan, requireCurrentExpertPlan, requireExpertPlan, requireExpertResults, requireIndependentReviewResults, requireReviewSkillActions, reviewDecisionSequence, reviewSkillActionIssue, sendTeamMessage, submissionReviewSkillActionIssue, taskExpertPhase, teamInbox, updateExpertStage } from "./expert-team.ts";
import { syncTaskStatusNotices } from "../desktop/manager-history.ts";
import { reconcileSettingsDefaults, syncSettingsNotices } from "../desktop/settings-notices.ts";
import { requireCheckReview } from "./check-review.ts";
import { fulfillCheckOrder } from "../desktop/check-orders.ts";
import { checkProfile, cliProjectChecks } from "../desktop/project-check-settings.ts";
import { armRecovery, recoverChecks, retryChecks } from "./check-recovery.ts";
import { createInterface } from "node:readline/promises";
import { withIntegrationChecks } from "./integration-checks.ts";
import { runPreviewChecks } from "../desktop/project-check-runner.ts";
import { cachedTaskLimits, createAgentSlots, defaultDesktopProfile, readProfileTaskLimits, savedDefaults } from "../desktop/agent-limits.ts";
import { retryReview, currentReviewNote } from "./retry-review.ts";
import { desktopActions } from "../desktop/desktop-actions.ts";
import { requestDesktopControl, requestDesktopRestart } from "../desktop/desktop-restart.ts";
import { deferExecutor, forgetExecutor, isManualExecutorRequest, linkQueuedExecutor, markQueuedExecutorManual, matchesQueuedExecutor,
  preserveLegacyFirstLaunch, queueEarlyExecutor, registerRuntime, runtimeEntries, runtimeLocation } from "../desktop/board-runtime.ts";
import { boardWatchHandoffMs } from "../desktop/board-watch-protocol.ts";
import { runtimeProcessCheck } from "../desktop/runtime-processes.ts";
import type { BoardWatchGitReply, BoardWatchGitResult, BoardWatchWorkerUpdate } from "../desktop/board-watch-protocol.ts";
import type { WatchGitRunner } from "./watch-git.ts";
import { migrateSharedBoard, migrateSharedBoardChat, sharedBoardRequest } from "./shared-board.ts";
import { drainSharedQueue, runSharedCard } from "./shared-board-run.ts";

const taskActions = new Set(["approve", "return-to-draft", "request-changes", "cancel", "comment", "progress", "checklist", "pause", "block", "resume", "unblock", "update"]);
const help = [
  "Usage: ai-taskboard [--project PATH] [--json] COMMAND [TASK-ID] [--stdin]",
  "  --project PATH rules list | rules add/update/delete --stdin (manager session, revision, authorization, 1-based index for update/delete)",
  'daily-summary --stdin [--profile ABSOLUTE_PATH] ({"date":"2026-03-01","timeZone":"UTC"}) includes per-task day and lifetime checks, waits and costs.',
  'check-log TASK-ID [last-error|RUN-ID] [--stdin] lists names and outcomes or reads reason, exitCode and output.',
  '  Series show attempt, sourceRunId, decision and remaining steps. Repeat preview with runChecks to resume.',
  '  Continue with the same runId and offset=nextOffset until nextOffset is absent.',
  '  ai-taskboard --project . check-log T-0001 last-error',
  '  ai-taskboard --project . --json check-log T-0001 --stdin  ({"runId":"…","offset":0,"limit":16384})',
  "Commands: init, list, show, timeline [TASK-ID] [--stdin], daily-summary --stdin, create, update, comment, approve, return-to-draft, start, progress,",
  "          pause, block, resume, unblock, build, preview, submit, review, accept, restore-changes, request-changes, cancel, cleanup, cleanup-status, settings, watch, doctor",
  "unblock <id> --stdin: manager only, after checking side effects: {actor: manager, revision, reason, retrySkillCommand: true} permits one 10-minute retry after a skill timeout.",
  "          defer-owner-question TASK-ID --stdin (actor manager, revision, question, reason; requires --project)",
  "          auto-queue (read controls), auto-queue --stdin (revision, paused, order, hold, release, replaceHold, waitFor, confirm, linkPublication, deferMerges {id, minutes: 1-1440, reason} until submission/block/cancellation/timeout, resumeMerges: target ref from mergeWaits)",
  "          project-checks [show|preview|request|apply|fulfill] --project PATH [--profile ABSOLUTE_PATH]",
  "            request --stdin asks the active desktop to confirm a Rust image preview (version, rustImage, token)",
  "            show [--stdin] accepts {paths}. Preview {version,index,rule}, {version,preset,cwd,extra},",
  "            {version,trustedRustWsl: \"Arch\"} (trusted Windows + WSL) or null to restore Docker,",
  "            {version,rustImage: \"name:tag\"} (pin local ID) or {version,rustImage:null} (default),",
  "            {version,from,to,indices} or {version,rebind:true}. Apply with --input-file, adding token",
  "            from preview. Review the rules and type APPLY in the owner terminal.",
  '          retry-checks ID --project PATH --stdin ({revision,recovery:"windows-wsl"|"deslop-please"}, add reason and condition for failed repairs, or {revision} to recheck)',
  "          desktop [NAME] [--profile ABSOLUTE_PATH] [--stdin] (JSON args array in an object)",
  "            ai-taskboard --project . --json desktop view.state",
  '            ai-taskboard --project . --json desktop view.preview --stdin (gallery, zero-based image index)',
  '            Examples: {"args":["draft",0]}, {"args":["queue",1,"message-id"]}, {"args":["close"]}',
  '            ai-taskboard --project . --json desktop view.draft --stdin (state, text, files, tasks, task, goal, start, stop, cancel)',
  '            Draft examples: {"args":["task","T-0352"]}, {"args":["goal",true]}, {"args":["start"]} (microphone)',
  "            ai-taskboard --json desktop openServerBoards (also from the welcome window)",
  "            ai-taskboard --json desktop backupStatus (also from the welcome window)",
  "            ai-taskboard --json desktop view.updateDetails (version, notes and url without downloading)",
  "            Use desktop bootstrap for board state, taskRunHistory for activity and reviewerChat for review output.",
  "            ai-taskboard --json desktop view.updateLater",
  "            ai-taskboard --json desktop view.panel --stdin (settings, statistics, backups, updates, settings-menu, limits or notifications without a board)",
  "            Board panels: experts, branches, automation, agents, draft-add. Pass false to close a popover.",
  '            ai-taskboard --project . --json desktop view.panel --stdin (e.g. {"args":["branches"]}, {"args":["automation",false]} or {"args":["merge-wait-settings"]} in board settings)',
  "            ai-taskboard --json desktop serverBoards.view --stdin (state, select, archive, filter, chat, section, history, edit)",
  "            ai-taskboard --project . --json desktop view.template --stdin (args: [rust], [stellar] or [cancel])",
  "            ai-taskboard --project . --json desktop taskRunHistory --input-file args.json",
  '            desktop reviewerChat --stdin {"args":["T-0001",{"attempt":"…","position":0,"offset":0}]}',
  "            Use attempts[].id and items[].reviewerOutputPosition. Continue with offset=nextOffset.",
  "          draft-dependency TASK-ID --stdin (replyTo, revision, ownerSequence, ownerText)",
  "            Use authorizeOnly: true to check the saved owner answer. For a direct yes to one required ID,",
  "            pass the returned subject as existingId with the same reference. Retry with replyTo to read the result.",
  "          expert-message TASK-ID --stdin (clarify existing criteria only: actor manager, to reviewer, kind decision,",
  "            text, replyTo = reviewStop.sequence, reviewClarification = {submitted, targetHead} from review, null for absent IDs)",
  "          retry-review TASK-ID (status), retry-review TASK-ID --stdin (revision, submission)",
  "            ai-taskboard --project . --json retry-review T-0352",
  "            ai-taskboard --project . --json retry-review T-0352 --input-file retry.json (revision 12, submission 24)",
  "          restart [--profile ABSOLUTE_PATH] (restart all open boards in the running desktop profile)",
  "            Success returns the ready desktop PID. Errors: DESKTOP_RESTART_UNAVAILABLE,",
  "            DESKTOP_RESTART_REFUSED, DESKTOP_RESTART_RESTORE_FAILED, DESKTOP_RESTART_TIMEOUT.",
  "            First upgrade: quit an older desktop normally, then install and start the new version.",
  "          manager-status [--json] (read-only manager, wait, slots, reserve and next action. UTC times and durations in ms)",
  "          list (includes planningWait and planningProblem for the current manager goal)",
  "          list --archived, archive sweep, archive cancelled, chat TASK-ID, attachment add TASK-ID, attachment read TASK-ID",
  "          retain-artifacts TASK-ID --stdin (revision, sources from review, optional calculation object; [] clears selection)",
  "          After conflict repair, confirm changed materials when result.retention.needsConfirmation is true.",
  "          accepted-artifact TASK-ID --stdin (revision, source, sha256 from show.materials; format text, png or base64 for export)",
  "          chat TASK-ID --stdin (owner answer in ready, in_progress, blocked or review: text, model, effort,",
  "            ownerQuestionSequence from show.openOwnerQuestionSequences, optional revision and stable requestId UUID)",
  "          After conflict repair, checking is a saved phase. See show or review for questionAudience.",
  "            Read show history. Link each owner answer via chat or manager reply via expert-message replyTo.",
  "          review-artifact TASK-ID --stdin (revision, source, sha256 and optional offset)",
  "          review-queue (Git status and submission time for tasks in review)",
  "          attachment cover TASK-ID --stdin (file and revision)",
  "          token-usage TASK-ID --stdin (one usage report or an ordered batch in reports)",
  "          metrics [TASK-ID] (cycle time, submissions, returns, and known token usage)",
  "          project-usage (all available project token usage, including archived tasks and manager)",
  "          manager-usage (known board manager token usage) or manager-usage --stdin (record a run snapshot)",
  "          server ROUTE [--stdin] (shared board API), server-import BOARD-ID (copy a local board)",
  "          server-import-chat BOARD-ID --stdin (source UUID, user, client, optional consent)",
  "          server-run BOARD-ID --stdin (card id, revision, absolute executable, args; local --project)",
  "          server-drain BOARD-ID --stdin (local executable and args for pending queue items)",
  "          message TASK-ID --stdin (text, optional kind), messages TASK-ID (optional afterSequence with --stdin), manager-inbox",
  "          create --stdin (tags required for agent (default) and manager, optional for user)",
  "          expert-plan TASK-ID --stdin (work skillChecks command: default 120 s, optional timeoutSeconds 600 with timeoutReason; see show skillCommandLimits)",
  "          create/update: optional writePlan {target?, files: [{path, area?}]}. Clear with null. See show for writeWarnings.",
  "          spawn-child PARENT --stdin (key, basis, existingId or title, description, criteria, tags, expertTeam and optional dependencies)",
  "          tool-request TASK-ID --stdin (server, tool, reason), tool-grant TASK-ID --stdin (revision, server, tool; restart required)",
  "          tool-revoke TASK-ID --stdin (revision, server, tool; restart required)",
  "          manager-ack [TASK-ID] --stdin (through for one card, messages with id and through for a batch)",
  "          attachment restore-reply TASK-ID --stdin (replyAt, revision and attachmentSources)",
  "          list --tag NAME, tag ensure --stdin, tag set --stdin (name and #RRGGBB color), tag assign TASK-ID --stdin (tags)",
  "          tag merge-preview --stdin (source, target), tag merge --stdin (source, target, token)",
  "          github-read --stdin (view: account, repository or milestone with number), milestones, milestone TASK-ID --stdin (revision, milestone: {repository, number} or null)",
  "          github-milestone-create --stdin (repository, title, optional dueDate as YYYY-MM-DD)",
  "          github-milestone-due --stdin (repository, number, dueDate as YYYY-MM-DD)",
  "          github-milestone-update --stdin (repository, number, title, description or state: open/closed)",
  "          github-milestone-delete --stdin (repository, number; preview only)",
  "          milestone-batch --stdin (tasks: [{id, revision}], milestone: {repository, number} or null)",
  "          git refs, git inspect, git switch, git create, git detach, git publish --stdin, git push --stdin (branch and head)",
  "For init, pass git: true with --stdin to initialize Git in the chosen folder.",
  "worklog-migrate (import, verify and clean up legacy Markdown Worklog)",
  "worklog-read (JSON filters: month YYYY-MM, search, taskId)",
  "timeline [TASK-ID] --stdin (optional attempt UUID, from/to UTC timestamps, returns events, ranges and gaps)",
  "  ai-taskboard --project . --json timeline T-0001",
  "findings [TASK-ID] --stdin (query or finding with symptom, environment, cause and verification)",
  "recover-test-data --stdin (manifest, optional apply:true); explicit canonical --project required; defaults to dry-run.",
  "  Check dryRun, cards, pending and index hashes before applying the same manifest. Desktop: Backups > Project operations.",
  "maintenance (pending work), maintain --stdin (optional attachmentsOnly:true), messages TASK-ID --stdin (afterSequence)",
  "doctor stage-journal TASK-ID --stdin (phase, file; inspect first, then apply:true with the returned sha256).",
  "Pass one UTF-8 JSON object with --stdin or --input-file PATH.",
].join("\n");

function send(result: unknown): void {
  process.stdout.write(JSON.stringify(result) + "\n");
}

async function confirmChecks(detail: string) {
  if (!process.stdin.isTTY || !process.stderr.isTTY || process.env.CODEX_THREAD_ID ||
      process.env.CLAUDECODE || process.env.AI_TASKBOARD_RULES_SESSION ||
      process.execArgv.some(arg => arg.startsWith("data:text/javascript"))) {
    throw new TaskboardError("CONFIRMATION_REQUIRED", "Run apply directly in the owner's terminal with --input-file.");
  }
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await terminal.question(detail + "\nType APPLY to save these project checks, or Enter to cancel: ");
    return answer === "APPLY";
  } finally {
    terminal.close();
  }
}

function describe(error: unknown) {
  if (error instanceof TaskboardError) {
    return { code: error.code, message: error.message, details: error.details };
  }
  const cause = error as NodeJS.ErrnoException;
  const code = cause.code?.startsWith("ERR_PARSE_ARGS") || cause instanceof SyntaxError ? "INVALID_INPUT" : "IO_ERROR";
  return { code, message: cause.message ?? String(error) };
}

function readInput(fromStdin: boolean | undefined, file: string | undefined): Record<string, unknown> {
  if (fromStdin && file !== undefined) throw new TaskboardError("INVALID_INPUT", "Use either --stdin or --input-file.");
  if (!fromStdin && file === undefined) return {};
  const payload = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file ?? 0));
  return object(JSON.parse(payload));
}

type CompactTask = ReturnType<typeof compactTask>;

function requireDraftApprovalPlan(task: Task, settings: BoardSettings) {
  if (taskMessages(task, "manager").some(message => message.draftDependencyPending || message.releaseTarget)) {
    throw new TaskboardError("PENDING_OPERATION", "Finish saving the draft dependency before approval.");
  }
  requireApprovalPlan(task, settings);
}

function managerCanApproveDraft(task: Task, settings: BoardSettings) {
  if (task.status !== "draft" || task.schedule || !hasDraftConfirmation(task)) return;
  try {
    requireDraftApprovalPlan(task, settings);
    requireTaskApproval(task, "manager");
    return true as const;
  } catch (error) {
    if (!(error instanceof TaskboardError)) throw error;
    return undefined;
  }
}

function compactTask(task: Task, settings: BoardSettings) {
  let draftDiscussion = task.status === "draft" ? task.draftDiscussion : undefined;
  if (draftDiscussion?.phase === "recovering" && !draftDiscussion.legacyTurn && recoveringLegacyDraftTurn(task)) {
    draftDiscussion = { ...draftDiscussion, legacyTurn: true, reason: "unconfirmed" };
  }
  const ownerNoticeHistory = taskNoticeHistory(task);
  const reviewDecision = task.status === "review" ? reviewDecisionSequence(task) : undefined;
  const policyNotice = task.status === "review" && task.history.findLast(event => event.reviewPolicySubmission);
  const { id, title, description, status, revision, tags, priority, attachments, coverAttachment, codexThreadId,
    createdAt, updatedAt, blocked, subtasks, goalThreadId, managerGoalId, summary, nextStep, dependencies, milestone, workingDirectory, schedule, origin, launchRequested } = task;
  return { submissionRecovery: task.submissionRecovery, keepSeparate: task.keepSeparate, reviewModeOverride: task.reviewModeOverride, expertId: task.expertId, expertTeam: task.expertTeam, expertStage: task.expertStage, expertStages: task.expertStages,
    reviewDecision,
    ...(reviewDecision && task.history[reviewDecision - 1].reviewClarification ? { reviewClarified: true } : {}),
    reviewPolicyNotified: policyNotice
      ? policyNotice.reviewPolicySubmission === task.history.findLastIndex(event => event.action === "submit") + 1
      : undefined,
    reviewSubmissionSequence: status === "review" ? task.history.findLastIndex(event => event.action === "submit" && event.to === "review") + 1 : undefined,
    gitTarget: task.result?.noChanges ? undefined : task.git?.target,
    acceptanceRepair: task.acceptanceRepair, acceptanceWait: task.acceptanceWait,
    id, title, description: description.slice(0, 512), status, revision, tags, priority, attachments,
    coverAttachment, codexThreadId, codexArchivePending: task.codexArchivePending, createdAt, updatedAt, blocked, subtasks, criteria: task.criteria, goalThreadId, managerGoalId, summary, nextStep,
    codexArchiveRetry: task.codexArchiveRetry, codexArchiveReconciled: task.codexArchiveReconciled,
    writeSince: task.writePlan ? writeSince(task) : undefined,
    writePlan: task.git && task.writePlan ? { ...task.writePlan, target: task.git.target } : task.writePlan,
    dependencies, milestone, dueDate: task.dueDate, workingDirectory, schedule, origin, launchRequested, discussionReturn: task.discussionReturn,
    awaitingAnswer: task.awaitingAnswer, draftConfirmed: task.draftConfirmed, reviewReturn: task.reviewReturn,
    deferredOwnerQuestions: task.deferredOwnerQuestions,
    draftBriefRevision: task.draftBriefRevision,
    managerCanApproveDraft: managerCanApproveDraft(task, settings),
    approvalRequirements: status === "draft" ? approvalRequirements(task, settings) : undefined,
    ...taskQuestionState(task),
    ...(ownerNoticeHistory.length ? { ownerNoticeHistory } : {}),
    draftDiscussion, historyLength: task.history.length,
    correctedCommandQuestion: correctedDraftCommand(task, settings),
    pendingLimitChat: task.pendingLimitChat,
    unavailableChat: task.unavailableChat,
    unavailableChatReason: task.unavailableChatReason,
    activity: taskActivity(task),
    expertWorkPlanned: Boolean(task.nextExpertWork?.lead || task.expertTeam?.work?.lead || task.expertStage),
    expertReviewPlanned: Boolean(task.expertTeam?.review?.lead),
    expertPlanPending: task.expertPlanReview ? true as const : undefined,
    expertPlanMissing: task.expertPlanReview?.missing,
    expertLaunchRequested: task.expertLaunchRequested,
    ...(status === "review" && task.git?.submission && !task.result?.noChanges
      ? { reviewHasCommit: true, reviewSubmitted: task.git.submission.sha } : {}),
    ...(currentReviewApproval(task) ? { reviewApproved: true } : {}),
    ...(isMergeRepair(task) ? { mergeRepair: true as const } : {}),
    initialAttachments: attachments.length - task.history.reduce((total, event) =>
      total + (event.action === "attach" ? 1 : event.chat?.files?.length ?? 0), 0),
    readySince: status === "ready" ? task.history.findLast(event => event.to === "ready")?.at : undefined,
    submittedAt: status === "review" ? task.history.findLast(event => event.action === "submit" && event.to === "review")?.at : undefined };
}

function taskReceipt({ id, status, revision, git, result, acceptanceWait }: Task) {
  return { id, status, revision, git, result, acceptanceWait };
}

function taskLaunchState(task: Task) {
  const { id, title, status, revision, createdAt, codexThreadId, blocked, summary, nextStep } = task;
  return { submissionRecovery: task.submissionRecovery, questionAudience: taskQuestionAudience(task), expertId: task.expertId, expertTeam: task.expertTeam, expertStage: task.expertStage, expertStages: task.expertStages, acceptanceRepair: task.acceptanceRepair, discussionReturn: task.discussionReturn, id, title, status, revision, createdAt, codexThreadId, codexServiceThreads: task.codexServiceThreads, blocked, summary, nextStep,
    reviewReturn: task.reviewReturn, expertPlanPending: task.expertPlanReview ? true as const : undefined,
    ...(isMergeRepair(task) ? { mergeRepair: true as const } : {}) };
}

async function desktopLaunch(profile: string, project: string, args: unknown[]) {
  const sendLaunch = () => requestDesktopControl(profile, { action: "desktop", project, name: "launchTask", args });
  const [id, options] = args;
  if (typeof id !== "string" || !taskIdPattern.test(id) || args.length > 2 ||
      (options != null && (typeof options !== "object" || Array.isArray(options) ||
        Object.entries(options).some(([key, value]) =>
          !["newThread", "resumeWithFullAccess"].includes(key) || value !== false)))) {
    return sendLaunch();
  }

  // Capture the identity without waiting for the writer or holding a lock across IPC.
  let location: BoardLocation;
  let before: Task;
  try {
    location = runtimeLocation(project);
    before = new BoardStore(location).card(id);
  } catch {
    // Without a baseline only the desktop can authoritatively answer.
    return sendLaunch();
  }
  let failure: unknown;
  try {
    failure = await sendLaunch();
    if (!failure || typeof failure !== "object" || !("ok" in failure) || failure.ok !== false ||
        !("error" in failure) || (failure.error as { code?: string } | null)?.code !== "BOARD_BUSY") {
      return failure;
    }
  } catch (error) {
    if (!(error instanceof TaskboardError && error.code === "BOARD_BUSY")) {
      throw error;
    }
    failure = { ok: false, error: { code: error.code, message: error.message } };
  }

  const deadline = performance.now() + 15_000;
  if (before.status !== "ready" && before.status !== "in_progress") {
    return failure;
  }
  for (let pause = 100; ; pause = Math.min(1_000, pause * 2)) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) {
      return failure;
    }
    try {
      // SQLite sleeps can run long under load. Check the deadline between short lock waits.
      const lockTimeout = Math.min(remaining, 250);
      const result = onBoard(location, store => {
        const task = store.card(id);
        const started = task.revision === before.revision + 1 && task.history.at(-1)?.action === "start";
        if (task.createdAt !== before.createdAt || (!started && task.revision !== before.revision) ||
            (task.status !== "in_progress" && task.status !== "ready")) {
          return failure;
        }
        if (task.status === "ready") {
          return;
        }
        const entries = runtimeEntries(location.root).filter(entry => entry.task === id);
        if (entries.some(entry => entry.launchStopped || entry.stoppedTurn)) {
          return failure;
        }
        const matching = entries.filter(entry => entry.revision === task.revision && !entry.operation &&
          (!entry.role || entry.role === "executor"));
        const running = matching.some(entry => entry.kind === "slot" && entry.role === "executor");
        if (running) {
          return { ok: true, data: taskLaunchState(task) };
        }
        if (matching.some(entry => matchesQueuedExecutor(entry, task))) {
          return { ok: true, data: { ...taskLaunchState(task), queued: true } };
        }
      }, lockTimeout);
      if (result) {
        return performance.now() <= deadline ? result : failure;
      }
    } catch (error) {
      if (!(error instanceof TaskboardError && error.code === "BOARD_BUSY")) {
        return failure;
      }
      continue;
    }
    const wait = Math.min(pause, Math.floor(deadline - performance.now()));
    if (wait <= 0) {
      return failure;
    }
    await delay(wait);
  }
}

function compactTaskDetails(task: ReturnType<typeof readTaskDetails>, input: Record<string, unknown>) {
  const { history, tokenUsage: _tokenUsage, ...current } = task;
  const limit = input.historyLimit === undefined ? 0 : number(input.historyLimit, "historyLimit", 1);
  const before = input.beforeSequence === undefined ? history.length + 1 : number(input.beforeSequence, "beforeSequence", 1);
  if (limit > 20 || (input.beforeSequence !== undefined && !limit)) {
    throw new TaskboardError("INVALID_INPUT", "Request 1 to 20 history entries to page through history.");
  }
  const end = Math.min(history.length, before - 1);
  const start = Math.max(0, end - limit);
  const entries = history.slice(start, end).map(({ run: _run, chat, ...entry }, index) => ({
    ...entry, sequence: start + index + 1, ...(chat?.files?.length ? { files: chat.files } : {}),
  }));
  return {
    ...current,
    historyLength: history.length,
    ...(limit ? { history: entries } : {}),
    ...(input.includeAgentMessages === true ? { messages: taskMessages(task, "agent") } : {}),
  };
}

function reviewWithSettings(store: BoardStore, task: Task, review: ReturnType<typeof inspectReview>, input: Record<string, unknown>) {
  const response = latestTargetResponse(task);
  const current = response?.targetHead === review.targetHead ? response : undefined;
  const note = currentReviewNote(task);
  const reviewDecision = reviewDecisionSequence(task);
  const currentNote = note && note.decision === reviewDecision &&
    note.reviewMode === review.reviewMode && note.reviewModeVersion === review.reviewModeVersion &&
    (note.missingStages || note.targetHead === review.targetHead) ? note : undefined;
  const submission = task.history.findLastIndex(event => event.action === "submit");
  const evidence = task.history.findLast((event, index) => index > submission && event.reviewEvidence &&
    event.reviewEvidence.submitted === task.git?.submission?.sha && event.reviewEvidence.targetHead === review.targetHead);
  const clarification = task.history.findLast((event, index) => index > submission && event.reviewClarification &&
    event.reviewClarification.submitted === (task.git?.submission?.sha ?? null) &&
    event.reviewClarification.targetHead === review.targetHead);
  const details = { ...review,
    ...(clarification ? { reviewClarification: {
      ...clarification.reviewClarification, text: clarification.text, replyTo: clarification.expertMessage?.replyTo,
    } } : {}),
    ...taskQuestionState(task, current),
    acceptanceRepair: task.acceptanceRepair,
    ...(current?.responsible && currentReviewApproval(task)?.reviewApproval?.targetHead !== review.targetHead
      ? { reviewHandoff: current } : {}),
    ...(currentNote?.stop ? { reviewStop: currentNote.stop } : {}),
    ...(evidence ? { reviewEvidence: { ...evidence.reviewEvidence, text: evidence.text } } : {}),
    ...(currentNote?.missingStages ? {
      reviewStagePause: {
        targetHead: currentNote.targetHead,
        missingStages: currentNote.continueStages
          ? missingExpertStages(task, "review", review.targetHead)
          : currentNote.missingStages,
        continueStages: currentNote.continueStages,
      },
    } : {}),
  };
  if (input.includeReviewerSettings !== true) return details;
  return { ...details, ...(currentNote && !currentNote.missingStages ? { reviewNoted: true } : {}), reviewTeam: task.expertTeam?.review,
    reviewDecision: reviewDecision || undefined, settings: {
    reviewMode: review.reviewMode,
    reviewModeVersion: review.reviewModeVersion,
    reviewer: store.index.settings.reviewer,
  } };
}

type CachedCard = {
  file: Pick<Stats, "mtimeMs" | "ctimeMs" | "ino" | "size">;
  task: CompactTask;
  approvalMode: string;
  usageVersion?: string;
  review?: Parameters<typeof reviewSubmissionIsCurrent>[1] & { legacyMultipleSubmissions: boolean };
  approval?: NonNullable<Task["history"][number]["reviewApproval"]>;
  note?: ReturnType<typeof currentReviewNote>;
  target?: string;
  inbox: ReturnType<typeof managerInbox>;
  acceptedSummary?: string;
  response?: ReturnType<typeof latestTargetResponse>;
  pendingHandoff?: { targetHead: string; previous?: number };
  remainingQuestions?: ReturnType<typeof taskQuestionState>;
};

function snapshotBoard(store: BoardStore, compact = false, cache = new Map<string, CachedCard>(),
  reviews = new ReviewSnapshot(), readOnly = false) {
  if (!readOnly) {
    reconcileMergeWaits(store);
    migrateExperts(store);
    upgradeTagCatalog(store, false);
  }
  const archived = store.archivedCards();
  const header = { project: store.location.root, settings: store.index.settings, tags: store.index.tags ?? [], archived,
    expertCatalogVersion: store.index.expertCatalogVersion };
  if (compact) {
    for (const id of cache.keys()) if (!Object.hasOwn(store.index.tasks, id)) cache.delete(id);
    const cards: CachedCard[] = [];
    const approvalMode = String(isManual(header.settings)) + ":" + boardReviewMode(header.settings);
    for (const [id, { mtimeMs, ctimeMs, ino, size }, readCard] of store.indexedCards()) {
      const saved = cache.get(id);
      if (saved && (saved.task.status !== "draft" || saved.approvalMode === approvalMode) &&
          saved.file.mtimeMs === mtimeMs && saved.file.ctimeMs === ctimeMs &&
          saved.file.ino === ino && saved.file.size === size) {
        cards.push(saved);
        continue;
      }
      const task = readCard();
      const reports = task.tokenUsage?.reports;
      const usageVersion = reports?.length ? JSON.stringify(reports.map(({ id, sequence }) => [id, sequence])) : undefined;
      const { git, id: taskId, workingDirectory, result } = task;
      const review = task.status === "review" ? {
        id: taskId, git, workingDirectory, result,
        legacyMultipleSubmissions: !result?.reviewArtifacts && hasMultipleReviewSubmissions(task),
      } : undefined;
      const response = latestTargetResponse(task);
      const pending = !response && task.status === "review" ? latestTargetResponse(task, true) : undefined;
      const card: CachedCard = {
        response,
        pendingHandoff: pending && {
          targetHead: pending.targetHead,
          previous: latestTargetResponse(task, true, pending.sequence - 1)?.sequence,
        },
        remainingQuestions: response && taskQuestionState(task, response),
        file: { mtimeMs, ctimeMs, ino, size },
        task: compactTask(task, header.settings),
        approvalMode,
        usageVersion,
        review,
        approval: currentReviewApproval(task)?.reviewApproval,
        note: currentReviewNote(task),
        target: task.status === "review" && !task.result?.noChanges ? task.git?.target : undefined,
        inbox: managerInbox([task]),
        acceptedSummary: task.status === "done" ? task.result?.summary : undefined,
      };
      if (review || saved?.review) {
        reviews.reset();
      }
      cache.set(id, card);
      cards.push(card);
    }
    const byId = new Map<string, { status: Task["status"]; acceptedSummary?: string }>();
    for (const card of cards) {
      byId.set(card.task.id, { status: card.task.status, acceptedSummary: card.acceptedSummary });
    }
    for (const card of archived) {
      byId.set(card.id, card);
    }
    const acceptanceWaits = reviews.waits;
    const inbox: ReturnType<typeof managerInbox> = [];
    let delegation: ReturnType<typeof readBoardProjectRules> | undefined;
    const tasks = cards.map(({ task, review, target, approval, note, inbox: messages, response, pendingHandoff, remainingQuestions }) => {
      let reviewTargetHead: string | null | undefined;
      const mode = taskReviewMode(task, header.settings);
      const reviewPending = task.status === "review" && exists(store.pendingPath(task.id)) ? true as const : undefined;
      const waiting = task.acceptanceWait;
      let waitUnchanged: boolean | undefined;
      if (waiting && target && mode === "reviewer" &&
          waiting.reviewModeVersion === taskReviewModeVersion(task, header.settings)) {
        const key = JSON.stringify([target, waiting.fingerprint]);
        if (!acceptanceWaits.has(key)) {
          acceptanceWaits.set(key, acceptanceWaitUnchanged(store.location.repository, target, waiting.fingerprint, reviews));
        }
        waitUnchanged = acceptanceWaits.get(key);
      }
      if (task.status === "review" && (usesIndependentReviewer(mode) || task.acceptanceRepair)) {
        const repo = store.location.repository;
        if (!target) {
          reviewTargetHead = null;
        } else if (repo) {
          reviewTargetHead = reviews.head(repo, target);
        }
        task = { ...task, reviewApproved: Boolean(approval &&
          approval.reviewModeVersion === taskReviewModeVersion(task, header.settings) && approval.targetHead === reviewTargetHead &&
          review && reviewSubmissionIsCurrent(store, review, reviews)) };
      } else if (approval && approval.reviewModeVersion !== taskReviewModeVersion(task, header.settings)) {
        task = { ...task, reviewApproved: false };
      }
      const currentNote = note && note.decision === task.reviewDecision &&
        note.reviewMode === mode && note.reviewModeVersion === taskReviewModeVersion(task, header.settings) ? note : undefined;
      const reviewStagePause = !task.reviewApproved && currentNote?.missingStages
        ? { targetHead: currentNote.targetHead, missingStages: currentNote.missingStages,
            continueStages: currentNote.continueStages } : undefined;
      const reviewNoted = currentNote && !currentNote.missingStages && currentNote.targetHead === reviewTargetHead;
      // The branch can advance without changing the cached card file.
      const current = response && response.targetHead === reviewTargetHead ? response : undefined;
      if (current && remainingQuestions) {
        task = { ...task, ...remainingQuestions, questionAudience: remainingQuestions.questionAudience };
      }
      for (const message of messages) {
        if (message.draftQuestion && task.dependencies?.length && !message.draftCommandSkill &&
            !message.releaseTarget && !message.draftDependencyPending) {
          const draftDependencies = task.dependencies.map(id => {
            const card = byId.get(id);
            const status = card?.status ?? "missing";
            const summary = card?.acceptedSummary;
            return { id, status, summary };
          });
          const dependencyState = draftDependencies.map(item => item.id + ":" + item.status).join(",");
          inbox.push({ ...message, draftDependencies, dependencyState });
          continue;
        }
        if (message.targetChanged) {
          if (!current) {
            // Sending mail must not wake the manager again for the same target.
            const previousTargetResponse = pendingHandoff && pendingHandoff.targetHead === reviewTargetHead
              ? pendingHandoff.previous : message.previousTargetResponse;
            inbox.push({ ...message, targetHead: reviewTargetHead, previousTargetResponse });
          }
          continue;
        }
        if (!message.reviewStop || reviewNoted) inbox.push(message);
      }
      const ownerAcceptanceReady = review && !reviewPending && !task.acceptanceRepair &&
        (mode === "human" && reviewSubmissionIsCurrent(store, review, reviews) || mode === "reviewer-human" && task.reviewApproved);
      const skillActionIssue = review && submissionReviewSkillActionIssue(store, { ...task, ...review });
      const result = review?.result;
      const plan = task.expertTeam?.review;
      const diffOnly = skillActionIssue && result?.noChanges && plan?.lead &&
        !reviewSkillActionIssue(task, header.settings) &&
        [plan, ...plan.stages].every(scope => Object.values(scope.skillChecks ?? {}).every(check =>
          "tool" in check && check.tool === "task_review_diff"));
      const repairReviewDiff = diffOnly && review &&
        !(result.reviewArtifacts ?? result.artifactEvidence)?.length && !result.qaArtifacts?.length &&
        !reviewArtifactFiles(store, review).length;
      let delegated;
      if (header.settings.autoMode && (task.questionAudience === "owner" || task.deferredOwnerQuestions?.length) &&
          !autoQueuePaused(header.settings, task.id) && !task.schedule?.paused && !["done", "cancelled"].includes(task.status)) {
        delegation ??= readBoardProjectRules(header.project);
        if (delegation.rules.some(rule => rule.enabled && /^(Менеджер решает|Delegate to manager:)/u.test(rule.text))) {
          delegated = delegatedQuestions(store, store.card(task.id), delegation.rules);
        }
      }
      return { ...task, delegated, reviewTargetHead, reviewPending, reviewStagePause, reviewApprovalTargetHead: approval?.targetHead,
        ...(current?.responsible && !task.reviewApproved ? { reviewHandoff: current } : {}),
        ...(repairReviewDiff ? { repairReviewDiff: true as const } : {}),
        ...(skillActionIssue ? { reviewSkillActionIssue: skillActionIssue } : {}),
        acceptanceWaitUnchanged: waitUnchanged,
        ...(ownerAcceptanceReady ? { ownerAcceptanceReady: true as const } : {}),
        ...(reviewNoted ? { reviewNoted: true, reviewStop: currentNote.stop } : {}), ...(task.dependencies?.length
        ? { unfinishedDependencies: unfinishedDependencies(task, id => byId.get(id)?.status) } : {}) };
    });
    const cardStamp = header.settings.autoMode ? cardFileStamp(cards.map(({ task, file }) => [task.id, file] as const)) : undefined;
    return { ...header, tasks, cardStamp, delegationRevision: delegation?.revision, managerInbox: inbox.sort((left, right) => left.at.localeCompare(right.at) ||
        left.id.localeCompare(right.id) || left.sequence - right.sequence) };
  }
  const board = store.snapshot("board");
  const statuses = new Map([...board.tasks, ...board.archived].map(task => [task.id, task.status]));
  return {
    ...board,
    tasks: board.tasks.map(task => task.dependencies?.length
      ? { ...task, unfinishedDependencies: unfinishedDependencies(task, id => statuses.get(id)) } : task),
  };
}

function confirmedReleaseDependency(store: BoardStore, draft: Task) {
  if (!draft.milestone) return;
  const rule = releaseDirective(store);
  if (!rule || rule.version !== draft.milestone.title || draft.dependencies?.includes(rule.id) ||
      !Object.hasOwn(store.index.tasks, rule.id)) return;
  const release = store.card(rule.id);
  if (!release.closedAt && release.status !== "cancelled" && release.dependencies?.includes(draft.id) &&
      isDeepStrictEqual(release.milestone, draft.milestone)) {
    return { release: release.id, revision: release.revision, dependsOn: draft.id };
  }
}

function repairReleaseDependency(store: BoardStore, id: string, input: Record<string, unknown>, verified?: GitHubMilestone) {
  const source = store.card(id);
  const replyTo = number(input.replyTo, "replyTo");
  const question = taskMessages(source, "manager").find(message => message.sequence === replyTo);
  const target = question?.releaseTarget;
  if (!target || question.expertMessage?.from !== id || isManual(store.index.settings)) {
    throw new TaskboardError("INVALID_INPUT", "Expected a pending release dependency question from this draft.");
  }
  const release = store.card(target);
  requireRevision(source, input.revision, true);
  requireRevision(release, input.releaseRevision, true);

  // Mail selects the pair. The managed rule and release milestone must independently agree.
  const directive = releaseDirective(store);
  const milestone = release.milestone;
  const version = question.releaseVersion;
  if (!directive || directive.id !== target || !milestone ||
      milestone.title !== directive.version || (version && version !== milestone.title) ||
      (source.milestone ? !isDeepStrictEqual(source.milestone, milestone) : !version) ||
      source.closedAt || release.closedAt || (version && (source.draftConfirmed || source.awaitingOwnerAnswer)) ||
      !["draft", "ready"].includes(release.status)) {
    throw new TaskboardError("USER_DIRECTION_REQUIRED", `${id} → ${target}: нет действующего разрешения на запись зависимости выпуска. Запрос остаётся в очереди.`);
  }

  const remaining = (source.dependencies ?? []).filter(value => value !== target);
  const required = [...new Set([...(release.dependencies ?? []), id])];
  validateDependencies(store, { ...release, dependencies: required }, { ...source, dependencies: remaining });
  if (!source.milestone) {
    if (!verified) return { lookup: milestone };
    if (!isDeepStrictEqual(verified, milestone) || githubRepository(store.location) !== milestone.repository ||
        hasPending(store, source) || hasPending(store, release)) {
      throw new TaskboardError("REVISION_CONFLICT", "Recheck the release milestone before linking.");
    }
    store.save(record({ ...source, milestone }, "milestone", "manager", source.status, milestone.title));
  }
  for (const [task, dependencies] of [[source, remaining], [release, required]] as const) {
    if (!isDeepStrictEqual(task.dependencies ?? [], dependencies)) {
      run(store, "update", task.id, undefined, { revision: store.card(task.id).revision, actor: "manager", dependencies }, {}, 0);
    }
  }
  const saved = store.card(id);
  const savedRelease = store.card(target);
  if (!isDeepStrictEqual(saved.milestone, savedRelease.milestone) ||
      !isDeepStrictEqual(saved.dependencies ?? [], remaining) || !isDeepStrictEqual(savedRelease.dependencies, required)) {
    throw new TaskboardError("REVISION_CONFLICT", "Recheck the release dependencies before confirming.");
  }
  return sendTeamMessage(store, id, "manager", {
    to: id, replyTo, kind: "decision",
    text: `Проверены обе карточки. Веха ${milestone.title} назначена. ${target} ждёт ${id}, обратной зависимости нет.`,
  });
}

function draftDependency(store: BoardStore, id: string, input: Record<string, unknown>) {
  let source = store.card(id);
  const question = number(input.replyTo, "replyTo");
  const request = draftManagerQuestion(source, question);
  if (!request || request.from !== id) {
    throw new TaskboardError("INVALID_INPUT", "Use a question sent by this draft to its manager.");
  }
  const answered = draftManagerReply(source, question, request.from);
  if (answered) {
    const response = source.history[answered - 1];
    const dependencyId = response.draftDependencyId;
    if (dependencyId) return { dependencyId, sequence: answered };
    if (response.draftDependencyRequiresChoice) return { requiresChoice: true, sequence: answered };
    if (pendingDraftDependency(source, question)) return { cancelled: true, sequence: answered };
    throw new TaskboardError("INVALID_INPUT", "This draft question already has a reply.");
  }
  const scope = draftDependencyRequest(source, question);
  if (!scope) {
    throw new TaskboardError("USER_DIRECTION_REQUIRED", "The draft question must name the specific required dependency.");
  }
  const { legacy } = scope;
  const decision = draftDependencyDecision(source, scope.subject, legacy, question);
  const { sequence: ownerMessage, cancellation } = decision;
  let saved = pendingDraftDependency(source, question);
  const subject = saved?.subject ?? decision.subject;

  const prepareDraft = (draft: Record<string, unknown>) => {
    if (typeof draft.title !== "string" || taskIdPattern.test(subject) ||
        !matchesDraftDependency(subject, { id: "", title: draft.title }, legacy)) {
      throw new TaskboardError("USER_DIRECTION_REQUIRED", "Use the exact dependency title chosen by the owner.");
    }
    const description = text(draft.description, "description", true);
    const criteria = strings(draft.criteria, "criteria");
    const tags = strings(draft.tags, "tags");
    if (!criteria.length || !tags.length) {
      throw new TaskboardError("INVALID_INPUT", "Supply acceptance criteria and topic tags for the dependency draft.");
    }
    const task = createTask(store.allocateId(), { title: draft.title, description, criteria, tags, actor: "manager" });
    task.draftDiscussion = { phase: "queued" };
    planNewTask(store, task, draft.expertTeam, input.skillReads);
    task.history[0].draftDependencySource = { id, question };
    return task;
  };
  const target = (targetId: string, createdForRequest = false) => {
    const card = readTask(store, targetId);
    if (!createdForRequest && !matchesDraftDependency(subject, card, legacy)) {
      throw new TaskboardError("USER_DIRECTION_REQUIRED", "Use the dependency chosen by the owner.");
    }
    if (card.status === "cancelled") {
      throw new TaskboardError("INVALID_INPUT", "Choose a dependency that has not been cancelled.");
    }
    validateDependencies(store, { ...source, dependencies: [...(source.dependencies ?? []), card.id] });
    return card;
  };
  const matches = () => {
    const { tasks, archived } = store.snapshot();
    return [...tasks, ...archived].filter(card =>
      card.id !== id && card.status !== "cancelled" && matchesDraftDependency(subject, card, legacy));
  };
  const previouslyCreated = () => store.storedCards().find(card => card.status !== "cancelled" &&
    card.history[0]?.draftDependencySource?.id === id &&
    card.history[0].draftDependencySource.question === question);
  const hasUnreviewedMatch = (reviewed: Record<string, unknown>) =>
    matches().some(card => reviewed[card.id] !== readTask(store, card.id).revision);

  if (saved && input.authorizeOnly !== true && cancellation > saved.ownerMessage) {
    const reply = sendTeamMessage(store, id, "manager", {
      to: request.from, replyTo: question, kind: "decision", text: `The owner cancelled the request for a required dependency: ${subject}.`,
    }, { parent: source });
    return { cancelled: true, sequence: reply.sequence };
  }
  const byId = taskIdPattern.test(subject);
  const savedId = saved?.existingId;
  const savedStatus = savedId ? dependencyStatus(store, savedId) : undefined;
  const unavailable = savedId !== undefined && (!savedStatus || savedStatus === "cancelled");
  const selectedChanged = savedId !== undefined && !unavailable && !byId &&
    saved?.reviewedMatches?.[savedId] !== readTask(store, savedId).revision;
  const created = saved?.draft ? previouslyCreated() : undefined;
  const unreviewed = saved?.draft && !created && hasUnreviewedMatch(saved.reviewedMatches ?? {});
  const searchAgain = !byId && (unavailable || selectedChanged || unreviewed);
  if (unavailable && byId && input.authorizeOnly !== true) {
    const reason = savedStatus === "cancelled" ? "was cancelled" : "is no longer on the board";
    const reply = sendTeamMessage(store, id, "manager", {
      to: request.from, replyTo: question, kind: "decision",
      text: `The required dependency ${subject} ${reason}. Ask the owner to choose a different required dependency, by title or card ID.`,
    }, { parent: { ...source, awaitingAnswer: true, draftConfirmed: false }, requiresChoice: true });
    return { requiresChoice: true, sequence: reply.sequence };
  }
  if (searchAgain && input.revision === undefined && input.authorizeOnly !== true) {
    return { searchRequired: true };
  }
  if (!saved || searchAgain) {
    const { ownerSequence, ownerText } = input;
    const decision = saved?.ownerMessage ?? ownerMessage;
    if (decision <= cancellation || ownerSequence !== decision || decision >= question ||
        typeof ownerText !== "string" || !ownerText.trim() || source.history[decision - 1].text !== ownerText) {
      throw new TaskboardError("USER_DIRECTION_REQUIRED", "Cite the saved owner decision for the named dependency that precedes this draft question.");
    }
    requireRevision(source, input.revision, true);
    if (input.authorizeOnly === true) return { subject, ...(legacy ? { legacy: true } : {}) };
    const existingId = input.existingId === undefined ? undefined : text(input.existingId, "existingId", true);
    const draft = input.draft === undefined ? undefined : object(input.draft);
    if (Boolean(existingId) === Boolean(draft)) {
      throw new TaskboardError("INVALID_INPUT", "Supply either an existing dependency ID or one new draft.");
    }
    let reviewedMatches: Record<string, number> | undefined;
    const reviewed = input.reviewedMatches === undefined ? {} : object(input.reviewedMatches);
    if (existingId) {
      const card = target(existingId);
      if (!byId) {
        if (reviewed[card.id] !== card.revision) {
          throw new TaskboardError("REVISION_CONFLICT", "Inspect the current revision of the selected dependency before saving.");
        }
        reviewedMatches = { [card.id]: card.revision };
      }
    }
    if (draft) {
      prepareDraft(draft);
      if (hasUnreviewedMatch(reviewed)) {
        throw new TaskboardError("DEPENDENCY_MATCH_FOUND", "Inspect each current match before creating a new dependency draft.");
      }
      reviewedMatches = Object.fromEntries(matches().map(card => [card.id, reviewed[card.id] as number]));
    }
    saved = { question, ownerMessage: decision, subject, existingId, draft, reviewedMatches };
    source = record({ ...source, draftConfirmed: false }, "draft-dependency-request", "manager");
    source.history.at(-1)!.draftDependency = saved;
    store.save(source);
  } else if (input.authorizeOnly === true) {
    throw new TaskboardError("PENDING_OPERATION", "The queue will resume the already saved dependency request.");
  }

  let dependency: Task;
  if (saved.existingId) {
    dependency = target(saved.existingId);
  } else {
    // A crash after writing the new card can leave its index entry missing.
    if (created && !store.index.tasks[created.id] && !store.index.archive[created.id]) {
      store.create(created);
    }
    dependency = created ? target(created.id, true) :
      createWithAttachments(store, assignTags(store, prepareDraft(saved.draft!)), undefined);
  }
  const dependencies = source.dependencies ?? [];
  if (!dependencies.includes(dependency.id)) {
    source = invalidateDraftDiscussion(changeTask(source, "update", {
      revision: source.revision, actor: "manager", dependencies: [...dependencies, dependency.id],
    }));
    validateDependencies(store, source);
  }
  const reply = sendTeamMessage(store, id, "manager", {
    to: request.from, replyTo: question, kind: "decision", text: `Required dependency saved: ${dependency.id} — ${dependency.title}.`,
  }, { parent: source, id: dependency.id });
  return { dependencyId: dependency.id, sequence: reply.sequence };
}

function assignTags(store: BoardStore, task: Task, input: Record<string, unknown> = {}): Task {
  const catalog = upgradeTagCatalog(store);
  const previous = catalog.length;
  const tags = registerTaskTags(catalog, task.tags, input);
  if (catalog.length !== previous) store.saveIndex();
  return { ...task, tags };
}

function changeTags(store: BoardStore, task: Task, input: Record<string, unknown>, defaultActor: "user" | "agent"): Task {
  const requestId = managerTagReviewId(input);
  if (requestId && task.history.some(event => event.action === "update" && event.managerRequestId === requestId)) {
    return task;
  }
  requireRevision(task, input.revision);
  if (hasPending(store, task)) {
    throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted Git operation before modifying the task.");
  }
  const names = strings(input.tags, "tags");
  const actor = input.actor === undefined ? defaultActor : member(input.actor, ["user", "agent", "manager"] as const, "actor");
  const note = input.note === undefined ? undefined : text(input.note, "note", true);
  const catalog = upgradeTagCatalog(store);
  const previousCount = catalog.length;
  const tags = registerTaskTags(catalog, names, input);
  if (!requestId && JSON.stringify(task.tags) === JSON.stringify(tags)) {
    if (catalog.length !== previousCount) store.saveIndex();
    return task;
  }
  const updated = { ...record({ ...task, tags }, "update", actor, task.status, note), closedAt: task.closedAt };
  if (requestId) updated.history.at(-1)!.managerRequestId = requestId;
  if (!isArchived(store, task.id)) {
    if (catalog.length !== previousCount) store.saveIndex();
    return store.save(updated);
  }
  // The index owns tag edits after archiving, so the archive stays intact.
  const link = store.index.archive[task.id];
  link.tagOverride = { tags, history: [...(link.tagOverride?.history ?? []), updated.history.at(-1)!] };
  store.saveIndex();
  return updated;
}

function mergeTags(store: BoardStore, input: Record<string, unknown>, apply: boolean) {
  const sourceKey = tagKey(text(input.source, "source", true));
  const targetKey = tagKey(text(input.target, "target", true));
  const catalog = upgradeTagCatalog(store, false);
  const source = catalog.find(tag => tagKey(tag.name) === sourceKey);
  const target = catalog.find(tag => tagKey(tag.name) === targetKey);
  if (!source || !target || source === target) {
    throw new TaskboardError("INVALID_INPUT", "Choose two distinct tags from this board.");
  }

  const hasSource = (tags: string[]) => tags.some(name => tagKey(name) === sourceKey);
  const active = Object.keys(store.index.tasks).map(id => store.card(id)).filter(task => hasSource(task.tags));
  const archived = Object.entries(store.index.archive).flatMap(([id, link]) => {
    const names = link.tagOverride?.tags ?? link.tags;
    if (names && !hasSource(names)) return [];
    const task = readTask(store, id);
    return hasSource(task.tags) ? [task] : [];
  });
  const affected = [...active, ...archived];
  const token = sha256(Buffer.from(JSON.stringify([
    store.location.root, source, target, affected.map(task => [task.id, task.revision, task.tags]),
  ])));
  const count = affected.length;
  if (!apply) return { count, token };
  if (input.token !== token || active.some(task => hasPending(store, task))) {
    throw new TaskboardError("REVISION_CONFLICT", "The tag merge preview changed or a task has a pending operation. Preview the merge again.");
  }

  const transfer = (task: Task) => {
    let targetAssigned = false;
    const tags = task.tags.flatMap(name => {
      const key = tagKey(name);
      if (key !== sourceKey && key !== targetKey) return [name];
      if (targetAssigned) return [];
      targetAssigned = true;
      return [target.name];
    });
    const updated = record({ ...task, tags }, "update", "user", task.status, `${source.name} → ${target.name}`);
    return { ...updated, closedAt: task.closedAt };
  };

  // Keep the source registered until all active writes succeed. After an
  // interrupted write, a fresh preview can finish the remaining assignments.
  for (const task of active) store.save(transfer(task));
  for (const task of archived) {
    const link = store.index.archive[task.id];
    const updated = transfer(task);
    link.tagOverride = { tags: updated.tags, history: [...(link.tagOverride?.history ?? []), updated.history.at(-1)!] };
  }
  store.index.tags = catalog.filter(tag => tag !== source);
  store.saveIndex();
  return { count };
}
async function watchBoard(location: BoardLocation, compact: boolean, publish: (snapshot: string) => void,
  runGit?: WatchGitRunner, refreshRuntime?: () => void, preparing = false) {
  const cards = new Map<string, CachedCard>();
  const cleanedTasks = new Set<string>();
  const reviews = new ReviewSnapshot();
  // The old broker still maintains these boards while its replacement starts.
  // Avoid duplicate maintenance and its synchronous Git calls during handoff.
  let nextCleanup = preparing ? Infinity : 0;
  let nextGitRefresh = 0;
  let nextReviewRefresh = 0;
  let gitChanged = false;
  let gitWatched = false;
  let gitInfo: Awaited<ReturnType<typeof boardGitInfo>> & { loading?: boolean } = {};
  const gitWork = new AbortController();
  let gitPending = false;
  let nextWorklogMigration = nextCleanup;
  let nextCheckRecovery = nextCleanup;
  let recoveringSubmission = false;
  let probing = false;
  let worklogMigrationIssue: WorklogMigrationIssue | undefined;
  const read = (refreshGit: boolean) => {
    if (refreshGit && Date.now() >= nextWorklogMigration) {
      nextWorklogMigration = Date.now() + 15_000;
      try {
        const migration = migrateWorklog(location.root);
        worklogMigrationIssue = migration.issues[0];
        const recoveryPending = recoverWorklogQueue(location, migration);
        if (migration.complete && !recoveryPending) {
          nextWorklogMigration = Infinity;
          void cleanTemporaryDiaries(location.root, gitWork.signal).catch(error => {
            console.warn("Worklog temporary cleanup failed:", error);
          });
        }
      } catch (error) {
        if (!(error instanceof TaskboardError && error.code === "BOARD_BUSY")) {
          const { message, code } = describe(error);
          worklogMigrationIssue = { source: ".tasks/worklog", message, reason: "failed", code };
        }
      }
    }
    // Ref events and changed submissions invalidate immediately. Allow a quiet
    // interval after slow Git calls before polling for unobserved checkout edits.
    const refreshReviews = gitChanged || Date.now() >= nextReviewRefresh;
    if (refreshReviews) {
      reviews.reset();
    }
    const previousRepository = location.repository;
    const board = onBoard(location, store => {
      if (!location.repository && existsSync(join(location.root, ".git"))) {
        const repo = discoverRepository(location.root);
        if (repo?.root === location.root) location.repository = repo;
      }
      return {
        ...snapshotBoard(store, compact, cards, reviews),
        managerSettingsSequence: store.index.managerSettings?.events.at(-1)?.sequence ?? 0,
      };
    }, refreshRuntime ? 0 : 15_000);
    if (!recoveringSubmission) {
      const due = board.tasks.find(task => task.submissionRecovery?.phase === "waiting" &&
        task.submissionRecovery.nextAt && Date.parse(task.submissionRecovery.nextAt) <= Date.now());
      if (due) {
        recoveringSubmission = true;
        void recoverSubmission(location.root, due.id).catch(error => {
          console.warn("Submission recovery failed:", error);
        }).finally(() => {
          recoveringSubmission = false;
        });
      }
    }
    if (!probing && Date.now() >= nextCheckRecovery && board.settings.autoMode && !board.settings.autoQueue?.paused) {
      const waiting = board.tasks.filter(task => ((task.status === "blocked" && task.blocked?.recovery) ||
        (task.status === "review" && task.acceptanceRepair?.phase === "failed" && task.acceptanceRepair.recovery)) &&
        !board.settings.autoQueue?.held.includes(task.id));
      if (waiting.length) {
        probing = true;
        nextCheckRecovery = Date.now() + 60_000;
        void recoverChecks(location, waiting, gitWork.signal).catch(error => {
          console.warn("Check environment recovery failed:", error);
        }).finally(() => {
          probing = false;
        });
      }
    }
    if (refreshReviews) {
      nextReviewRefresh = Date.now() + 4000;
    }
    if (previousRepository !== location.repository) observeGit();
    if (refreshGit && Date.now() >= nextCleanup) {
      try { for (const id of maintainBoard(location)) cleanedTasks.add(id); }
      catch (error) {
        try { onBoard(location, store => maintenanceFailure(store, "migration", error)); }
        catch { /* Storage access failures remain private and retry on the next refresh. */ }
      }
      nextCleanup = Date.now() + 15_000;
    }
    // Counting missing reports also depends on the roster of cards without usage.
    const cardUsageStamp = compact ? sha256(Buffer.from(JSON.stringify([
      board.settings.name,
      board.tasks.map(({ id }) => [id, cards.get(id)?.usageVersion]),
      board.archived.map(({ id, path, archivedAt, usageVersion }) => [id, path, archivedAt, usageVersion]),
    ]))) : undefined;
    return { ok: true, data: { ...board, gitInfo, cleanedTasks: [...cleanedTasks], cardUsageStamp, worklogMigrationIssue } };
  };
  let previous: string | undefined;
  let refreshTimer: NodeJS.Timeout | undefined;
  let runtimeTimer: NodeJS.Timeout | undefined;
  let interval: NodeJS.Timeout | undefined;
  const watchers: FSWatcher[] = [];
  async function refreshGitInfo() {
    gitPending = true;
    gitChanged = false;
    gitInfo = await boardGitInfo(location, gitWork.signal, runGit, ({ branch, head }) => {
      if (!("branch" in gitInfo) || branch !== gitInfo.branch || head !== gitInfo.head) {
        gitInfo = { branch, head, loading: true };
        refresh(false);
      }
    });
    // Reconcile inputs outside the watched directories, such as included Git config files.
    nextGitRefresh = Date.now() + (gitWatched && !gitInfo.gitError ? 10_000 : 4000);
    gitPending = false;
  }

  const flushRuntime = () => {
    clearTimeout(runtimeTimer);
    runtimeTimer = undefined;
    refreshRuntime?.();
  };
  const refresh = (refreshGit: boolean) => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = undefined;
    if (gitWork.signal.aborted) return;
    flushRuntime();
    let current: string;
    try {
      current = JSON.stringify(read(refreshGit));
      if (!gitPending && (gitChanged || (refreshGit && Date.now() >= nextGitRefresh))) {
        void refreshGitInfo().then(() => refresh(false));
      }
    } catch (error) {
      if (error instanceof TaskboardError && error.code === "BOARD_BUSY") {
        // Releasing the SQLite lock does not produce another board event.
        refreshTimer ??= setTimeout(refresh, 100, false);
        return;
      }
      current = JSON.stringify({ ok: false, error: describe(error) });
    }
    if (current !== previous) {
      publish(current);
      previous = current;
    }
  };
  const schedule = (gitEvent: boolean) => {
    gitChanged ||= gitEvent;
    if (!interval || gitWork.signal.aborted) return;
    refreshTimer ??= setTimeout(refresh, 25, false);
  };
  const observe = (path: string, relevant: (name: string) => boolean, gitEvent = false, recursive = false) => {
    try {
      const watcher = watch(path, { recursive }, (_event, filename) => {
        if (refreshRuntime && path === location.directory && filename === "runtime.json") {
          // Bound slot latency even during continuous writes. A full refresh also drains this timer.
          if (!gitWork.signal.aborted) {
            runtimeTimer ??= setTimeout(flushRuntime, 25);
          }
          return;
        }
        if (!filename || relevant(filename)) schedule(gitEvent);
      });
      watcher.on("error", () => {
        watcher.close();
        if (gitEvent) {
          gitWatched = false;
          schedule(true);
        }
      });
      watchers.push(watcher);
      return true;
    } catch {
      // The periodic refresh covers filesystems that do not support watch.
      return false;
    }
  };
  const observeGit = () => {
    if (!location.repository || location.repository.bare) return;
    const gitDir = join(location.root, ".git");
    const metadata = observe(gitDir, name => ["HEAD", "config", "packed-refs"].includes(name), true);
    const refs = observe(join(gitDir, "refs"), name => !name.endsWith(".lock"), true, true);
    gitWatched = metadata && refs;
    gitChanged = true;
  };
  const stop = () => {
    gitWork.abort();
    clearInterval(interval);
    clearTimeout(runtimeTimer);
    if (refreshTimer) clearTimeout(refreshTimer);
    for (const watcher of watchers) watcher.close();
  };
  try {
    observeGit();
    if (!preparing) {
      try { read(true); }
      catch (error) {
        if (!refreshRuntime || !(error instanceof TaskboardError && error.code === "BOARD_BUSY")) throw error;
      }
    }
    observe(location.directory, name => {
      if (name === "review-checks.json") {
        nextCheckRecovery = 0;
        return true;
      }
      return name === "board.json";
    });
    observe(join(location.directory, "tasks"), name => /^T-[0-9]{4,}\.json$/.test(name));
    interval = setInterval(refresh, 1500, true);
    // Install subscriptions before the early revision can signal readiness.
    void refreshGitInfo().then(() => refresh(false));
    if (preparing) {
      nextCleanup = Date.now() + boardWatchHandoffMs;
      nextWorklogMigration = nextCleanup;
      nextCheckRecovery = nextCleanup;
    }
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

function recoverWorklogQueue(location: BoardLocation, migration: ReturnType<typeof migrateWorklog>) {
  const reason = "The legacy Worklog source no longer prevents launch.";
  const sourceKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const verified = new Set(migration.sources.map(row => sourceKey(row.source)));
  const rejected = migration.issues.map(row => sourceKey(row.source));
  return onBoard(location, store => {
    let pending = false;
    for (const task of store.storedCards()) {
      const blocked = task.blocked;
      if (task.status !== "blocked" || !blocked || blocked.unconfirmedTurn) continue;
      const event = task.history.findLast(event => event.to === "blocked");
      if (event?.action !== "block" || event.actor !== "agent" || event.text !== blocked.reason) continue;
      const path = /^(?:IO_ERROR: )?(?:Unrecognized Worklog diary (?:filename|content)|Invalid Worklog diary header|Unrecognized Worklog block): ([^\r\n]+\.md(?:\.gz)?)$/.exec(blocked.reason)?.[1];
      if (!path || !legacyWorklogPath(location.root, path)) continue;
      const source = sourceKey(relative(location.root, path));
      if (rejected.some(dir => source === dir || source.startsWith(dir + sep))) continue;
      if (!verified.has(source) && exists(path)) continue;

      const controls = store.index.settings.autoQueue;
      const held = controls?.paused || controls?.held.includes(task.id);
      const continuing = event.from === "in_progress" && !held && !task.schedule?.paused;
      const updated = changeTask(task, continuing ? "resume" : "unblock", { reason });
      const cwd = updated.git?.worktree ?? updated.workingDirectory;
      const retry = { revision: updated.revision, earlyLaunch: !updated.codexThreadId && cwd ? { cwd } : undefined };
      if (continuing && !deferExecutor(location.root, task.id, retry, undefined, true)) {
        pending = true;
        continue;
      }
      store.save(updated);
    }
    return pending;
  });
}


function requireUnstarted(task: Task, revision: unknown) {
  requireRevision(task, revision, true);
  requireState(task, ["draft", "ready"]);
  if (task.keepSeparate || task.schedule || task.expertStage || task.launchRequested ||
      task.history.some(event => event.to === "in_progress" || event.to === "review")) {
    throw new TaskboardError("PROTECTED_TASK", "Cannot consolidate this card.", { id: task.id });
  }
}

function consolidate(store: BoardStore, source: Task, target: Task, input: Record<string, unknown>) {
  if (input.actor !== "manager" && input.actor !== "user") {
    throw new TaskboardError("USER_DIRECTION_REQUIRED", "Only the manager or owner can consolidate tasks.");
  }
  requireUnstarted(source, input.revision);
  requireReturnedDraftApproval(source, input.actor);
  requireUnstarted(target, input.targetRevision);
  const revisions = input.dependentRevisions === undefined ? {} : object(input.dependentRevisions);
  const dependents: Task[] = [];
  for (const id of Object.keys(store.index.tasks)) {
    if (id === target.id) {
      continue;
    }
    const card = store.card(id, "board");
    if (card.dependencies?.includes(source.id) && card.status !== "done" && card.status !== "cancelled") {
      const dependent = store.card(id);
      requireUnstarted(dependent, revisions[id]);
      dependents.push(dependent);
    }
  }
  const dependencies = [...new Set([...(target.dependencies ?? []), ...(source.dependencies ?? [])])]
    .filter(id => id !== source.id && id !== target.id);
  const combined = { ...target, dependencies };
  validateDependencies(store, combined);
  const redirects = dependents.map(card => {
    const dependencies = [...new Set((card.dependencies ?? []).map(id => id === source.id ? target.id : id))];
    validateDependencies(store, { ...card, dependencies }, combined);
    return { card, dependencies };
  });
  const note = source.id + " → " + target.id + ". " + text(input.reason, "reason", true);
  const section = [source.id + " — " + source.title, source.description].filter(Boolean).join("\n");
  const description = target.description.includes(section) ? target.description :
    [target.description, section].filter(Boolean).join("\n\n");
  const update = (card: Task, changes: Record<string, unknown>) => {
    run(store, "update", card.id, undefined, {
      actor: input.actor, revision: card.revision, preserveStatus: true, note, ...changes,
    }, {}, 0, undefined, source.id);
  };
  update(target, {
    description, dependencies,
    criteria: [...new Set([...target.criteria, ...source.criteria])],
    questions: [...new Set([...target.questions, ...source.questions])],
    subtasks: [...target.subtasks, ...source.subtasks.filter(item =>
      !target.subtasks.some(existing => existing.title === item.title))],
  });
  for (const redirect of redirects) {
    update(redirect.card, { dependencies: redirect.dependencies });
  }
}

function withWriteTarget(location: BoardLocation, input: Record<string, unknown>, task?: Task) {
  const directory = input.workingDirectory === undefined ? task?.workingDirectory : input.workingDirectory;
  const restore = input.workingDirectory === null && !task?.writePlan?.target;
  const value = input.writePlan === undefined && restore ? task?.writePlan : input.writePlan;
  if (value == null) {
    return input;
  }
  const plan = object(value);
  if (!location.repository || directory) {
    if (plan.target !== undefined) {
      throw new TaskboardError("INVALID_INPUT", "Only Git tasks have a write target.");
    }
    return input;
  }
  const branch = plan.target === undefined ? undefined : text(plan.target, "writePlan.target", true);
  if (branch !== plan.target || branch?.includes("\0")) {
    throw new TaskboardError("INVALID_INPUT", "Use a local branch name without surrounding whitespace or null bytes.");
  }
  return { ...input, writePlan: { ...plan, target: localBranch(location.repository, branch) } };
}

function run(
  store: BoardStore,
  command: string,
  id: string | undefined,
  extra: string | undefined,
  input: Record<string, unknown>,
  filters: { stdin?: boolean; "input-file"?: string; archived?: boolean; tag?: string; compact?: boolean },
  lockWaitMs: number,
  environments?: Awaited<ReturnType<typeof lintEnvironments>>,
  consolidationSource?: string,
) {
  if (command === "retry-review") {
    if (!id || !taskIdPattern.test(id)) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
    return retryReview(store, id, filters.stdin || filters["input-file"] !== undefined ? input : undefined);
  }
  if (command === "experts") {
    const roles = listExperts(store, typeof input.query === "string" ? input.query : "", input.catalogOnly === true);
    return input.catalogOnly === true ? roles.map(({ id, name, group, enabled }) => ({ id, name, group, enabled })) : roles;
  }
  if (command === "expert-get") return readExpert(store, text(input.expertId, "expert ID", true), false);
  if (command === "expert-save") return saveExpert(store, input);
  if (command === "expert-context") {
    return expertContext(store, strings(input.ids, "expert IDs"), input.includeLibrary === true);
  }
  if (command === "expert-skill" || command === "expert-skills") {
    const task = id ? store.card(id) : undefined;
    const actor = input.actor === "reviewer" ? "reviewer" : "agent";
    if (task) {
      if (input.actor !== "agent" && input.actor !== "reviewer")
        throw new TaskboardError("INVALID_INPUT", "Only the current executor or reviewer may log a task skill.");
      requireState(task, [actor === "reviewer" || task.acceptanceRepair?.phase === "running" ? "review" : "in_progress"]);
    }
    const expertId = text(input.expertId, "expert ID", true);
    if (command === "expert-skills") {
      const skillIds = strings(input.skillIds, "skill IDs");
      const skills = assignedExpertSkills(store, readExpert(store, expertId), skillIds);
      if (task && skills.length) {
        const events = skills.map(skill => expertSkillReadEvent(skill, actor, "plan"));
        store.save({ ...task, history: [...task.history, ...events] });
      }
      return skills;
    }
    const skill = expertSkill(store, expertId, text(input.skillId, "skill ID", true));
    if (task) {
      const event = expertSkillReadEvent(skill, actor, input.source === "plan" ? "plan" : "tool");
      store.save({ ...task, history: [...task.history, event] });
    }
    return skill;
  }
  if (command === "expert-plan") return createExpertPlan(store, text(id, "parent task ID", true), input);
  if (command === "expert-reassess") return reassessExpertPlan(store, text(id, "task ID", true), input);
  if (command === "findings") return boardFindings(store, id, input);
  if (command === "expert-stage") {
    const taskId = text(id, "task ID", true);
    const phase = taskExpertPhase(input.phase);
    if ((phase === "work" && input.actor !== "agent") || (phase === "review" && !["reviewer", "manager"].includes(String(input.actor))))
      throw new TaskboardError("INVALID_INPUT", "Only the responsible phase agent may report a stage.");
    if (phase === "review") {
      const mode = taskReviewMode(store.card(taskId), store.index.settings);
      if (input.actor === "manager" ? mode !== "manager" : !usesIndependentReviewer(mode))
        throw new TaskboardError("REVIEW_MODE_CHANGED", "Use the responsible agent for the current review mode.");
    }
    const targetHead = phase === "review" ? verifyReviewDecision(store, store.card(taskId), input.targetHead) : undefined;
    return updateExpertStage(store, taskId, phase, input, targetHead);
  }
  if (command === "expert-inbox") return teamInbox(store, text(id, "task ID", true),
    input.actor === "manager" ? "manager" : input.actor === "user" ? "owner" : input.actor === "reviewer" ? "reviewer" : id!,
    input.afterSequence === undefined ? 0 : number(input.afterSequence, "afterSequence", 0));
  if (command === "expert-notify-result") return finishTeamMailNotification(store, text(id, "task ID", true),
    member(input.actor, ["agent", "reviewer"], "actor"), text(input.token, "token", true),
    member(input.outcome, ["confirmed", "retry"], "outcome"));
  if (command === "expert-notify") return claimTeamMailNotification(store, text(id, "task ID", true),
    member(input.actor, ["agent", "reviewer"], "actor"), number(input.afterSequence, "afterSequence", 0), input.includeMailbox === true, input.reserve === true);
  if (command === "defer-owner-question") return deferOwnerQuestion(store, text(id, "task ID", true), input);
  if (input.goalDecision !== undefined && id && ["approve", "manager-message", "expert-message"].includes(command)) {
    const current = store.card(id);
    requireRevision(current, input.revision, true);
    if (input.goalDecision !== activeManagerGoal(store.location.root) || !store.index.settings.autoMode ||
        autoQueuePaused(store.index.settings, id) || current.schedule?.paused) {
      throw new TaskboardError("AUTO_QUEUE_PAUSED", "The automatic queue or task is paused.");
    }
    if (command === "approve") {
      if (!managerCanApproveDraft(current, store.index.settings)) {
        throw new TaskboardError("REVISION_CONFLICT", "The draft is no longer eligible.");
      }
    } else if (input.resolution !== "delegated" && !managerInbox([current]).some(message =>
        message.kind === "question" && message.sequence === input.replyTo &&
        (!message.expertMessage || message.expertMessage.to === "manager"))) {
      throw new TaskboardError("REVISION_CONFLICT", "The question is no longer open.");
    }
  }
  if (command === "expert-message") return sendTeamMessage(store, text(id, "task ID", true),
    typeof input.stage === "string" && (input.actor === "agent" && input.stage.startsWith("work:") ||
      ["reviewer", "manager"].includes(String(input.actor)) && input.stage.startsWith("review:")) ? input.stage :
      input.actor === "manager" ? "manager" : input.actor === "user" ? "owner" : input.actor === "reviewer" ? "reviewer" : id!, input);
  if (["create", "update"].includes(command) && input.expertId != null) readExpert(store, text(input.expertId, "expert ID", true));
  if (command === "maintenance") {
    if (input.action === "claim" && typeof input.id === "string" && Number.isSafeInteger(input.owner))
      return { claimed: claimMaintenance(store, input.id, input.owner as number) };
    if (input.action === "release" && typeof input.id === "string" && Number.isSafeInteger(input.owner)) {
      if (input.started !== undefined && typeof input.started !== "boolean") {
        throw new TaskboardError("INVALID_INPUT", "Maintenance release started must be a boolean.");
      }
      releaseMaintenance(store, input.id, input.owner as number, input.started);
      return null;
    }
    return maintenanceQueue(store);
  }
  const manualResult = manualAction(store, command, id, input);
  if (manualResult !== undefined) return manualResult;
  if (command === "recover-test-data") {
    if (id !== undefined) throw new TaskboardError("INVALID_INPUT", "Recovery takes a manifest, not a task ID.");
    return recoverTestData(store, input);
  }
  if (command === "metrics") {
    const tasks = id ? [readTask(store, id)] : store.snapshot().tasks;
    const now = Date.now();
    const metrics = tasks.map(task => taskMetrics(task, now));
    return id ? metrics[0] : metrics;
  }
  if (command === "list") {
    const key = filters.tag === undefined ? undefined : tagKey(text(filters.tag, "tag", true));
    const matches = (entry: { tags?: string[] }) => key === undefined || entry.tags?.some(name => tagKey(name) === key);
    const snapshot = snapshotBoard(store, filters.compact);
    const archived = snapshot.archived.filter(matches);
    return filters.archived ? { project: snapshot.project, tags: snapshot.tags, archived } :
      { ...snapshot, ...managerPlanning(store.location.root), tasks: snapshot.tasks.filter(matches), archived };
  }
  if (command === "spawn-child") {
    if (!id) throw new TaskboardError("INVALID_INPUT", "Supply the recurring parent ID.");
    const parent = store.card(id);
    requireState(parent, ["in_progress"]);
    if (!parent.schedule) throw new TaskboardError("INVALID_TRANSITION", "Only a recurring executor can create child work.");
    const key = text(input.key, "key", true);
    const basis = text(input.basis, "basis", true);
    // The board lock covers lookup and creation, including concurrent passes.
    const snapshot = store.snapshot();
    const cards = [...store.storedCards(), ...snapshot.archived.map(entry => readTask(store, entry.id))];
    const linked = parent.childWork?.find(entry => entry.key === key);
    if (linked) return readTask(store, linked.id);
    const previous = cards.find(task => task.origin?.parent === id && task.origin.key === key);
    if (previous) {
      if (!store.index.tasks[previous.id] && !store.index.archive[previous.id]) return store.create(previous);
      return previous;
    }
    if (input.existingId !== undefined) {
      const existing = readTask(store, text(input.existingId, "existingId", true));
      const linkedParent = record(parent, "child-work", "agent");
      linkedParent.childWork = [...(parent.childWork ?? []), { key, basis, id: existing.id }];
      linkedParent.history.at(-1)!.text = existing.id + ": " + basis;
      store.save(linkedParent);
      return existing;
    }
    const description = text(input.description, "description", true);
    const criteria = strings(input.criteria, "criteria");
    if (!criteria.length) throw new TaskboardError("INVALID_INPUT", "Child work needs acceptance criteria.");
    let child = createTask(store.allocateId(), { title: input.title, description, criteria,
      tags: input.tags, dependencies: input.dependencies, actor: "agent" });
    const pending = [...(child.dependencies ?? [])];
    const visited = new Set<string>();
    while (pending.length) {
      const dependency = pending.pop()!;
      if (dependency === id) throw new TaskboardError("INVALID_INPUT", "Child work cannot wait for its recurring parent.");
      if (!visited.has(dependency)) {
        visited.add(dependency);
        pending.push(...(readTask(store, dependency).dependencies ?? []));
      }
    }
    validateDependencies(store, child);
    planNewTask(store, child, input.expertTeam);
    child = changeTask(child, "approve", { revision: child.revision, actor: "agent" });
    child.origin = { parent: id, key, basis };
    child.launchRequested = true;
    return createWithAttachments(store, assignTags(store, child), undefined);
  }
  if (command === "create") {
    const task = createTask(store.allocateId(), withWriteTarget(store.location, input));
    if (isManual(store.index.settings)) {
      if (input.initialStatus !== undefined && input.actor !== "user") throw new TaskboardError("MANUAL_BOARD", "Начальную колонку выбирает пользователь.");
      const column = store.index.settings.manualColumns!.find(c => c.id === (input.initialStatus ?? store.index.settings.manualColumns![0].id));
      if (!column) throw new TaskboardError("INVALID_INPUT", "Колонка удалена. Выберите существующую колонку.");
      task.status = column.id;
      if (column.terminal) task.closedAt = task.updatedAt;
    } else if (input.initialStatus !== undefined) throw new TaskboardError("INVALID_INPUT", "Выбор начальной колонки доступен только на обычной доске.");
    else task.draftDiscussion = { phase: "queued" };
    planNewTask(store, task, input.expertTeam, input.skillReads);
    validateDependencies(store, task);
    return createWithAttachments(store, task.tags.length ? assignTags(store, task, input) : task, input.attachmentSources);
  }
  if (command === "manager-inbox") {
    const tasks = store.snapshot().tasks;
    const notices = managerInbox(tasks);
    if (!notices.some(message => message.reviewStop || message.targetChanged ||
        message.draftQuestion && tasks.some(task => task.id === message.id && task.dependencies?.length))) {
      return notices;
    }
    const board = snapshotBoard(store, true);
    return "managerInbox" in board ? board.managerInbox : notices;
  }
  if (command === "draft-dependency") return draftDependency(store, text(id, "task ID", true), input);
  if (command === "tool-request" || command === "tool-grant" || command === "tool-revoke") {
    if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
    const task = store.card(id);
    if (command !== "tool-request" && hasPending(store, task)) {
      throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted Git operation before changing tool assignments.");
    }
    const saved = store.save(command === "tool-request" ? requestTaskTool(task, input) : grantTaskTool(task, input, command === "tool-revoke"));
    return { id, revision: saved.revision, sequence: saved.history.length, toolGrants: saved.toolGrants ?? [],
      restartRequired: command !== "tool-request", applied: false };
  }
  if (command === "manager-ack") {
    const batch = id === undefined;
    const entries = batch ? input.messages : [{ id, through: input.through }];
    if (!Array.isArray(entries) || !entries.length || entries.length > 64 || (!batch && input.messages !== undefined)) {
      throw new TaskboardError("INVALID_INPUT", "Supply an acknowledgement for one card or a batch of up to 64 cards.");
    }
    const seen = new Set<string>();
    const updates = entries.map(value => {
      const entry = object(value);
      const taskId = text(entry.id, "task ID", true);
      if (!taskIdPattern.test(taskId) || seen.has(taskId)) {
        throw new TaskboardError("INVALID_INPUT", "Supply distinct task IDs.");
      }
      seen.add(taskId);
      const card = store.card(taskId);
      return { card, acknowledged: acknowledgeTaskMessages(card, entry) };
    });
    const receipts = updates.map(({ card, acknowledged }) => {
      if (card !== acknowledged) store.save(acknowledged);
      return { id: card.id, through: acknowledged.managerReadThrough };
    });
    return batch ? receipts : receipts[0];
  }
  if (command === "messages" || command === "message" || command === "manager-message") {
    if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
    if (command === "messages") {
      const afterSequence = input.afterSequence === undefined ? 0 : number(input.afterSequence, "afterSequence", 0);
      return taskMessages(readTask(store, id), "agent").filter(message => message.sequence > afterSequence);
    }
    const task = store.card(id);
    const sender = command === "manager-message" ? "manager" : "agent";
    const updated = sendTaskMessage(task, input, sender);
    const reply = updated.history.at(-1)!;
    recordReadiness(store, task, reply, input.readyToSubmit);
    if (sender === "manager" && reply.messageKind !== "question" && reply.replyToMessage &&
        reply.replyToMessage === targetChangeQuestion(task) && task.git && store.location.repository) {
      reply.targetReplyHead = resolveCommit(store.location.repository.root, task.git.target);
    }
    const saved = store.save(updated);
    return { id, sequence: saved.history.length, at: saved.history.at(-1)?.at };
  }
  if (command === "tag") {
    if (id === "merge-preview" || id === "merge") return mergeTags(store, input, id === "merge");
    if (id === "assign") {
      if (!extra) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
      return changeTags(store, readTask(store, extra), input, "user");
    }
    if (id !== "ensure" && id !== "set") throw new TaskboardError("INVALID_INPUT", "Use tag ensure or tag set.");
    const name = text(input.name, "name", true);
    const value = text(input.color, "color", true);
    if (!hexTagColor.test(value)) throw new TaskboardError("INVALID_INPUT", "Use a tag color in #RRGGBB format.");
    const tags = upgradeTagCatalog(store);
    const existing = tags.find(tag => tagKey(tag.name) === tagKey(name));
    if (existing && id === "ensure") return existing;
    if (!existing) registerTags(tags, [name]);
    const tag = existing ?? tags.at(-1)!;
    tag.color = value.toUpperCase();
    store.saveIndex();
    return tag;
  }
  if (command === "archive") {
    if (id === "sweep") return sweepArchives(store);
    if (id === "cancelled") return archiveCancelled(store);
    throw new TaskboardError("INVALID_INPUT", "Use archive sweep or archive cancelled.");
  }
  if (command === "attachment") {
    if (!extra || !id || !["add", "read", "cover", "restore-reply"].includes(id)) {
      throw new TaskboardError("INVALID_INPUT", "Use attachment add, read, cover or restore-reply with a task ID.");
    }
    if (id === "read") return readAttachment(store, extra, input);
    const task = store.card(extra);
    if (hasPending(store, task)) throw new TaskboardError("PENDING_OPERATION", "Finish the pending Git operation first.");
    if (id === "cover") return setAttachmentCover(store, task, input);
    if (id === "restore-reply") return restoreReplyImages(store, task, input);
    return addAttachment(store, task, input);
  }
  if (command === "doctor") {
    if (id === "stage-journal") return recoverStageJournal(store.location, readTask(store, text(extra, "task ID", true)), input);
    const archive = archiveDiagnostics(store, input.repair === true);
    const active = store.doctor(input.repair === true);
    return { issues: [...active.issues, ...archive.issues], recovered: active.recovered, cleanedArchives: archive.cleaned };
  }
  if (command === "auto-queue") return updateAutoQueue(store, input);
  if (command === "settings") {
    if (input.boardType !== undefined && input.boardType !== (store.index.settings.boardType ?? "agent")) {
      throw new TaskboardError("IMMUTABLE_BOARD_TYPE", "Тип доски выбирается при создании и не может быть изменён.");
    }
    if (input.manualColumns !== undefined) throw new TaskboardError("INVALID_INPUT", "Используйте настройку колонок с явным переносом дел.");
    if (isManual(store.index.settings) && input.autoMode === true) throw new TaskboardError("MANUAL_BOARD", "На обычной доске авторежим недоступен.");
    if (input.requireExpertPlans !== undefined) {
      throw new TaskboardError("INVALID_INPUT", "Expert plans are required on agent boards. Remove requireExpertPlans from the settings request.");
    }
    // The runtime file is replaced atomically. The board lock keeps the journal stable
    // while this command records accepted defaults against the old board settings.
    const pending = savedDefaults(runtimeEntries(store.location.root))?.pendingLimits;
    const settingsJournal = recordPendingLimits(store.index.settings, store.index.managerSettings, pending);
    if (input.name !== undefined) {
      const name = text(input.name, "Board name");
      if (/[\r\n\0]/.test(name)) throw new TaskboardError("INVALID_INPUT", "Board name must be a single line.");
      if (name) store.index.settings.name = name;
      else delete store.index.settings.name;
    }
    if (input.archiveAfterDays !== undefined) {
      store.index.settings.archiveAfterDays = input.archiveAfterDays === null
        ? null : number(input.archiveAfterDays, "archiveAfterDays", 0);
    }
    if (input.integrationMode !== undefined) {
      store.index.settings.integrationMode = member(input.integrationMode, ["merge", "squash"], "integrationMode");
    }
    if (input.showCardPreviews !== undefined) {
      if (typeof input.showCardPreviews !== "boolean") {
        throw new TaskboardError("INVALID_INPUT", "showCardPreviews must be a boolean.");
      }
      store.index.settings.showCardPreviews = input.showCardPreviews;
    }
    const previousReviewMode = boardReviewMode(store.index.settings);
    if (input.autoReview !== undefined) {
      if (typeof input.autoReview !== "boolean") throw new TaskboardError("INVALID_INPUT", "autoReview must be a boolean.");
      store.index.settings.reviewMode = input.autoReview ? "reviewer" : "human";
      delete store.index.settings.autoReview;
    }
    if (input.autoMode !== undefined) {
      if (typeof input.autoMode !== "boolean") throw new TaskboardError("INVALID_INPUT", "autoMode must be a boolean.");
      if (input.autoMode && !store.index.settings.autoMode) store.index.settings.autoModeEnabledAt = Date.now();
      store.index.settings.autoMode = input.autoMode;
    }
    if (input.iterativeGoal !== undefined) {
      if (input.iterativeGoal === false) {
        delete store.index.settings.iterativeGoal;
      } else {
        if (typeof input.iterativeGoal !== "string" || isManual(store.index.settings) ||
            input.iterativeGoal !== activeManagerGoal(store.location.root)) {
          throw new TaskboardError("ACTIVE_GOAL_REQUIRED", "An active goal is required to enable iterative mode.");
        }
        store.index.settings.iterativeGoal = input.iterativeGoal;
      }
    }
    if (input.reviewMode !== undefined) {
      store.index.settings.reviewMode = member(input.reviewMode, reviewModes, "review mode");
      delete store.index.settings.autoReview;
    }
    if (boardReviewMode(store.index.settings) !== previousReviewMode) {
      store.index.settings.reviewModeVersion = (store.index.settings.reviewModeVersion ?? 0) + 1;
    }
    const taskLimits = input.taskLimits === undefined ? input.agentLimits : input.taskLimits;
    if (input.codexDailyTokens !== undefined) {
      if (input.codexDailyTokens === null) delete store.index.settings.codexDailyTokens;
      else store.index.settings.codexDailyTokens = number(input.codexDailyTokens, "codexDailyTokens");
    }
    if (input.codexDailyResetTime !== undefined) {
      if (typeof input.codexDailyResetTime !== "string" || !scheduleTimePattern.test(input.codexDailyResetTime)) {
        throw new TaskboardError("INVALID_INPUT", "Use a local reset time in HH:MM format.");
      }
      store.index.settings.codexDailyResetTime = input.codexDailyResetTime;
    }
    if (taskLimits !== undefined) {
      if (!validAgentLimitOverrides(taskLimits) || Object.hasOwn(taskLimits, "manager")) {
        throw new TaskboardError("INVALID_INPUT", "Task limits must be non-negative whole numbers for work and review.");
      }
      if (Object.keys(taskLimits).length) store.index.settings.taskLimits = taskLimits;
      else delete store.index.settings.taskLimits;
    }
    for (const role of boardAgentRoles) {
      if (input[role] === undefined) continue;
      if (input[role] === null) store.index.settings[role] = null;
      else {
        const settings = object(input[role]);
        const model = text(settings.model, role + " model", true);
        const effort = text(settings.effort, role + " reasoning effort", true);
        if (!reasoningEffortPattern.test(effort)) throw new TaskboardError("INVALID_INPUT", "Invalid " + role + " reasoning effort.");
        const provider = settings.provider === undefined ? undefined : member(settings.provider, agentProviders, role + " provider");
        store.index.settings[role] = provider ? { provider, model, effort } : { model, effort };
      }
    }
    store.index.managerSettings = recordSettings(store.index.settings, settingsJournal);
    store.saveIndex();
    recordBoardChange(store.location.root, "settings");
    return store.index.settings;
  }
  const reviewerReport = command === "review-note" || command === "review-approve";
  const staleSubmissionReturn = command === "request-changes" && input.actor === "reviewer" && input.staleSubmission === true;
  if (command !== "cleanup" && command !== "cleanup-status" && command !== "submit" && command !== "review" && !reviewerReport && command !== "accept" && command !== "restore-changes" && command !== "chat" && command !== "draft-discussion" && command !== "run-log" && command !== "token-usage" && !taskActions.has(command)) {
    throw new TaskboardError("UNKNOWN_COMMAND", "Unknown command " + command + ".");
  }
  if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
  if (command === "restore-changes") return restoreSavedChanges(store, readTask(store, id), input);
  const tagsOnly = command === "update" && input.tags !== undefined && Object.keys(input).every(key =>
    ["tags", "exactTags", "revision", "actor", "note", "preserveStatus", "managerRequestId"].includes(key));
  const task = tagsOnly || command === "return-to-draft" || command === "token-usage" ? readTask(store, id) : store.card(id);
  let decisionTiming: ReviewDecisionTiming | undefined;
  const withOwnerQuestion = (card: Task) => {
    if (input.ownerQuestion === undefined) return card;
    const question = text(input.ownerQuestion, "owner question", true);
    if (question.length > 4000) throw new TaskboardError("INVALID_INPUT", "Owner questions are limited to 4000 characters.");
    const submission = card.history.findLastIndex(event => event.action === "submit" && event.to === "review");
    if (card.history.slice(submission + 1).some(event => event.expertMessage?.from === "reviewer" &&
        event.expertMessage.to === "owner" && event.messageKind === "question" && event.text === question)) return card;
    return { ...card, history: [...card.history, {
      at: new Date().toISOString(), action: "coordination", actor: "reviewer" as const, text: question,
      messageKind: "question" as const, expertMessage: { from: "reviewer", to: "owner" },
    }] };
  };
  const withReviewerUsage = (card: Task) => {
    if (input.reviewerUsage === undefined) return card;
    try {
      const report = object(input.reviewerUsage);
      return recordTokenUsage(card, { ...report, role: "reviewer",
        ...(report.reviewTiming !== undefined && decisionTiming
          ? { reviewTiming: { ...object(report.reviewTiming), decisionTiming } } : {}),
      });
    } catch (error) {
      if (!(error instanceof TaskboardError)) throw error;
      console.warn("Could not record review token usage for %s (%s).", id, error.code);
      return card;
    }
  };
  if (tagsOnly && (task.status === "done" || task.status === "cancelled")) {
    return changeTags(store, task, input, "agent");
  }
  const discussionReturn = command === "request-changes" && input.actor === "discussion";
  if (discussionReturn) {
    requireRevision(task, input.revision, true);
    verifyReviewDecision(store, task, input.targetHead);
  }
  if (reviewerReport || ((input.actor === "manager" || input.actor === "reviewer") &&
      (command === "accept" || command === "request-changes"))) {
    const mode = taskReviewMode(task, store.index.settings);
    if (mode === "human" && !(command === "request-changes" && input.actor === "manager")) {
      throw new TaskboardError("AUTO_REVIEW_DISABLED", "This board uses manual acceptance.");
    }
    const actor = reviewerReport ? "reviewer" : input.actor;
    const decisionActor = command === "accept" || input.actor === "manager" ? "manager" :
      usesIndependentReviewer(mode) ? "reviewer" : mode;
    if (actor !== decisionActor || (staleSubmissionReturn && !usesIndependentReviewer(mode)) ||
        (input.reviewMode !== undefined && input.reviewMode !== mode) ||
        (command !== "accept" && (input.reviewModeVersion !== undefined || (actor === "reviewer" && mode === "reviewer-human")) &&
          (input.reviewModeVersion === null ? undefined : input.reviewModeVersion) !==
            taskReviewModeVersion(task, store.index.settings))) {
      throw new TaskboardError("REVIEW_MODE_CHANGED", "The board's review mode changed. Review the submission again.");
    }
    if (command === "accept" && mode === "reviewer" && task.status === "review" &&
        (!task.acceptanceRepair || input.continueRepair === true)) {
      requireRevision(task, input.revision, true);
      const approval = currentReviewApproval(task, store.index.settings)?.reviewApproval;
      if (!approval || approval.targetHead !== input.targetHead) {
        throw new TaskboardError("REVIEW_REQUIRED", "Use the current target HEAD and the reviewer's approval for this submission.");
      }
    }
    if (command === "request-changes" || reviewerReport) {
      requireRevision(task, input.revision, true);
      const decision = reviewDecisionSequence(task);
      if (actor === "reviewer" && input.reviewDecision !== undefined && input.reviewDecision !== decision) {
        throw new TaskboardError("REVISION_CONFLICT", "The review context changed. Review the submission again.");
      }
      const verificationStarted = performance.now();
      const targetHead = staleSubmissionReturn
        ? verifyStaleReviewReturn(store, task, input.targetHead, input.submitted)
        : verifyReviewDecision(store, task, input.targetHead);
      decisionTiming = { lockWaitMs, verificationMs: Math.round(performance.now() - verificationStarted) };
      if (input.reviewArtifacts !== undefined && actor === "reviewer") {
        const artifacts = reviewArtifactFiles(store, task).map(({ source, sha256 }) => ({ source, sha256 }));
        if (!isDeepStrictEqual(input.reviewArtifacts, artifacts)) {
          throw new TaskboardError("REVISION_CONFLICT", "The submitted review evidence changed. Review the submission again.");
        }
      }
      const version = taskReviewModeVersion(task, store.index.settings);
      const saveNote = (summary: string, missingStages?: NonNullable<Task["history"][number]["reviewNote"]>["missingStages"]) => {
        const previous = task.history.findLast(event => event.actor === "reviewer" && event.action === "review-note");
        const evidence = input.evidence;
        if (evidence !== undefined && (!Array.isArray(evidence) || evidence.length !== task.criteria.length ||
            evidence.some(item => item !== null && (typeof item !== "string" || !item.trim())))) {
          throw new TaskboardError("INVALID_INPUT", "Supply one non-empty string or null per review criterion.");
        }
        const prior = previous?.reviewNote;
        const samePause = prior?.missingStages && prior.revision === task.revision && prior.decision === decision &&
          prior.reviewMode === mode && prior.reviewModeVersion === version;
        const continueStages = missingStages && command === "review-approve" && !input.ownerQuestion &&
          (!samePause || (prior.continueStages && input.stageContinuation !== true));
        const binding = { revision: task.revision, targetHead, reviewMode: mode, decision,
          ...(continueStages ? { continueStages: true as const } : {}),
          ...(evidence && !missingStages ? { evidence } : {}),
          ...(version === undefined ? {} : { reviewModeVersion: version }),
          ...(missingStages ? { missingStages } : {}) };
        let noted = task;
        if (previous?.text !== summary || !isDeepStrictEqual(previous?.reviewNote, binding)) {
          noted = { ...record(task, "review-note", "reviewer", task.status, summary), revision: task.revision };
          noted.history.at(-1)!.reviewNote = binding;
          if (missingStages && samePause && prior.continueStages && input.stageContinuation === true) {
            const keys = missingStages.map(stage => "review:" + stage.key).join(", ");
            noted.history.push({
              at: new Date().toISOString(), action: "coordination", actor: "reviewer", messageKind: "update",
              expertMessage: { from: "reviewer", to: "manager" },
              text: "После продолжения ревью нет заключения по " + keys +
                ". Проверьте замечания и назначьте ручной повтор для завершения этапов.\n\n" + summary,
            });
          }
        }
        const recorded = withReviewerUsage(withOwnerQuestion(noted));
        if (recorded !== task) store.save(recorded);
        const receipt = filters.compact ? taskReceipt(recorded) : recorded;
        return missingStages ? { ...receipt, reviewStagePause: { targetHead, missingStages } } : receipt;
      };
      const independentResult = () => {
        requireReviewSkillActions(store, task);
        try {
          requireIndependentReviewResults(task, targetHead, input.reviewAttempt, store.index.settings);
        } catch (error) {
          if (!(error instanceof TaskboardError) || error.code !== "EXPERT_STAGES_INCOMPLETE" ||
              input.pauseForStages !== true) throw error;
          const { missingStages } = error.details as { missingStages: { key: string; title: string }[] };
          const summary = text(input.summary, "review summary", true);
          const findings = command === "request-changes" ? text(input.reason, "reason", true) : "";
          return saveNote([error.message, summary, findings].filter(Boolean).join("\n\n"), missingStages);
        }
      };
      if (!staleSubmissionReturn && command === "request-changes" && mode !== "human" &&
          input.actor === (usesIndependentReviewer(mode) ? "reviewer" : mode)) {
        requireExpertPlan(task, "review");
        if (usesIndependentReviewer(mode)) {
          const paused = independentResult();
          if (paused) return paused;
        } else {
          requireExpertResults(task, "review", targetHead);
        }
      }
      if (reviewerReport) {
        if (hasPending(store, task)) throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted Git operation first.");
        const summary = text(input.summary, "review summary", true);
        if (command === "review-approve") {
          requireCurrentExpertPlan(task);
          requireExpertPlan(task, "review");
          const evidence = input.evidence;
          if (!Array.isArray(evidence) || !evidence.length || evidence.length !== task.criteria.length ||
              evidence.some(entry => typeof entry !== "string" || !entry.trim())) {
            throw new TaskboardError("VERIFICATION_REQUIRED", "Provide evidence for each criterion.");
          }
          const paused = independentResult();
          if (paused) return paused;
          const approval = currentReviewApproval(task, store.index.settings)?.reviewApproval;
          if (approval?.targetHead === targetHead) {
            const recorded = withReviewerUsage(withOwnerQuestion(task));
            if (recorded !== task) store.save(recorded);
            return filters.compact ? taskReceipt(recorded) : recorded;
          }
          const checkReview = requireCheckReview(store, task, targetHead, version, evidence);
          const approved = record(task, command, "reviewer", task.status, summary);
          approved.history.at(-1)!.reviewApproval = { revision: task.revision, targetHead, evidence, reviewModeVersion: version, checkReview };
          const saved = store.save(withReviewerUsage(withOwnerQuestion({ ...approved, revision: task.revision })));
          if (store.index.settings.autoMode && taskReviewMode(saved, store.index.settings) === "reviewer") {
            recordAcceptancePhase(store.location.root, saved, "queued", targetHead ?? undefined);
            if (autoQueuePaused(store.index.settings, id) || saved.schedule?.paused) {
              recordAcceptancePhase(store.location.root, saved, "deferred", "AUTO_QUEUE_PAUSED until resumed and released");
            }
          }
          return filters.compact ? taskReceipt(saved) : saved;
        }
        return saveNote(summary);
      }
    }
  }
  if (command === "token-usage") {
    const recorded = recordTokenUsageInput(task, input);
    if (recorded !== task) {
      if (isArchived(store, id)) saveArchivedUsage(store, recorded);
      else store.save(recorded);
    }
    return filters.compact ? { ...taskReceipt(recorded), usageChanged: recorded !== task } : recorded;
  }
  if (command === "submit") {
    const submitted = confirmedSubmission(store, task, input, environments);
    forgetExecutor(store.location.root, id);
    return filters.compact ? taskReceipt(submitted) : submitted;
  }
  if (command === "accept") return applyAcceptance(store, task, input);
  if (command === "return-to-draft") {
    const draft = changeTask(task, command, input);
    if (draft !== task && hasPending(store, task, true)) {
      throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted Git operation before returning the task to draft.");
    }
    if (task.status === "done" && taskWithCurrentWorktree(store, task).cleanupAvailable) {
      throw new TaskboardError("PENDING_OPERATION", "Finish cleanup of the accepted worktree and branch before returning the task to draft.");
    }
    const saved = draft === task ? task : isArchived(store, id) ? reactivateArchivedTask(store, draft) : store.save(draft);
    forgetExecutor(store.location.root, id);
    return saved;
  }
  if (hasPending(store, task)) {
    throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted Git operation before modifying the task.");
  }
  if (command === "chat") {
    if (input.unavailableAt !== undefined) {
      const index = number(input.unavailableAt, "unavailableAt", 0);
      if (Object.keys(input).some(key => key !== "unavailableAt" && key !== "reason") ||
          task.pendingLimitChat?.[0] !== index) {
        throw new TaskboardError("CHAT_CHANGED", "The queued message changed.");
      }
      if (task.unavailableChat === index) return task;
      return store.save({
        ...task,
        unavailableChat: index,
        unavailableChatReason: input.reason === undefined ? undefined : text(input.reason, "reason", true).slice(0, 1500),
        revision: task.revision + 1,
        updatedAt: new Date().toISOString(),
      });
    }
    if (input.deferAt !== undefined) {
      const threadId = input.threadId;
      if (Object.keys(input).some(key => key !== "deferAt" && key !== "threadId") ||
          (threadId !== undefined && (typeof threadId !== "string" || !codexThreadPattern.test(threadId)))) {
        throw new TaskboardError("INVALID_INPUT", "Deferral takes a saved message index and an optional Codex thread ID.");
      }
      const at = number(input.deferAt, "deferAt", 0);
      const pending = task.pendingLimitChat ?? [];
      const alreadyQueued = pending.includes(at);
      if (alreadyQueued && (!threadId ||
          task.limitChatContinuation?.index === at && task.limitChatContinuation.threadId === threadId)) return task;
      const message = task.history[at];
      const later = alreadyQueued ? [] : task.history.slice(at + 1).flatMap((event, offset) =>
        event.chat ? [{ index: at + offset + 1, actor: event.actor }] : []);
      if (!message?.chat || message.actor !== "user" ||
          (pending[0] !== undefined && pending[0] < at) ||
          later.some(event => event.actor !== "user" || (!threadId && !pending.includes(event.index)))) {
        throw new TaskboardError("CHAT_CHANGED", "The saved message is no longer awaiting a reply.");
      }
      return store.save({
        ...task,
        revision: task.revision + 1,
        updatedAt: new Date().toISOString(),
        pendingLimitChat: alreadyQueued ? pending : [at, ...later.map(event => event.index)],
        ...(threadId ? { limitChatContinuation: { index: at, threadId } } : {}),
      });
    }
    if (input.retryAt === undefined) return addChatMessage(store, task, input);
    const index = number(input.retryAt, "retryAt", 0);
    if (Object.keys(input).length !== 1) {
      if (index !== task.unavailableChat || index !== task.pendingLimitChat?.[0] ||
          Object.keys(input).some(key => !["retryAt", "provider", "model", "effort"].includes(key))) {
        throw new TaskboardError("INVALID_INPUT", "Only a blocked reply can change settings.");
      }
      const model = text(input.model, "model", true);
      const effort = text(input.effort, "effort", true);
      const provider = input.provider === undefined ? undefined : member(input.provider, agentProviders, "provider");
      return store.save({
        ...task,
        unavailableChat: undefined,
        unavailableChatReason: undefined,
        limitChatSettings: { index, model, effort, provider },
        revision: task.revision + 1,
        updatedAt: new Date().toISOString(),
      });
    }
    return task;
  }
  if (command === "draft-discussion") {
    const discussion = task.draftDiscussion;
    const phase = discussion?.phase;
    const managerReply = discussion?.managerReply;
    if (input.turnId !== undefined || input.request !== undefined) {
      if (isManual(store.index.settings) || task.status !== "draft" || task.closedAt || discussion?.phase !== "running") {
        throw new TaskboardError("CHAT_CHANGED", "The draft discussion is no longer running.");
      }
      const identity = (value: unknown, name: string) => {
        if (typeof value !== "string" || !codexThreadPattern.test(value)) {
          throw new TaskboardError("INVALID_INPUT", "Invalid draft discussion " + name + ".");
        }
        return value;
      };
      if (input.turnId !== undefined) {
        const request = discussion.request;
        const turnId = identity(input.turnId, "turn ID");
        if (!request || request.clientId !== input.clientId || (request.turnId && request.turnId !== turnId)) {
          throw new TaskboardError("CHAT_CHANGED", "The draft discussion request changed.");
        }
        return store.save({ ...task, draftDiscussion: { ...discussion, request: { ...request, turnId } } });
      }
      requireRevision(task, input.revision, true);
      if (discussion.request) throw new TaskboardError("CHAT_CHANGED", "The draft discussion already has a request.");
      const inputRequest = object(input.request);
      if (inputRequest.managerReply !== managerReply) {
        throw new TaskboardError("CHAT_CHANGED", "The pending manager reply changed before dispatch.");
      }
      const request = {
        threadId: identity(inputRequest.threadId, "thread ID"),
        clientId: identity(inputRequest.clientId, "request ID"),
        model: text(inputRequest.model, "model", true),
        effort: text(inputRequest.effort, "effort", true),
        revision: task.revision,
        managerReply,
        inputSnapshot: true as const,
      };
      const prepared = {
        ...task,
        draftThread: task.draftThread?.id === request.threadId ? task.draftThread : { id: request.threadId, through: 0 },
        draftDiscussion: { ...discussion, request },
      };
      if (discussion.replayInput) {
        return store.save(prepared);
      }
      const snapshot = object(input.snapshot);
      if (typeof snapshot.prompt !== "string" || !snapshot.prompt.trim()) {
        throw new TaskboardError("INVALID_INPUT", "Supply the original draft discussion prompt.");
      }
      const files = strings(snapshot.files, "snapshot files");
      const images = strings(snapshot.images, "snapshot images");
      if (images.some(image => !files.includes(image))) {
        throw new TaskboardError("INVALID_INPUT", "Every draft discussion image must have a snapshot file.");
      }
      // This checkpoint identifies a provider request without changing the reviewed card revision.
      return store.saveDraftDiscussionInput(
        prepared, request.clientId, snapshot.prompt, files, images,
      );
    }
    requireRevision(task, input.revision, true);
    if (input.phase === "running" && task.deferredOwnerQuestions?.length) {
      throw new TaskboardError("CHAT_CHANGED", "Review deferred questions before continuing.");
    }
    if (input.phase === "queued" && input.correctedCommandQuestion !== undefined) {
      const question = correctedDraftCommand(task, store.index.settings);
      if (!question || question !== input.correctedCommandQuestion) {
        throw new TaskboardError("CHAT_CHANGED", "The draft command request changed.");
      }
      return resumeDraftCommand(store, task, question);
    }
    const canStart = input.phase === "running" && (phase === "queued" || phase === "failed" ||
      (phase === undefined && task.awaitingAnswer !== true && !hasDraftConfirmation(task)));
    const canRecheck = input.phase === "queued" && phase === undefined && task.status === "draft" &&
      task.awaitingAnswer && task.awaitingOwnerAnswer && draftOwnerAnswers(store.location.root, task).complete;
    const canRecover = (phase === "running" || phase === "failed") && input.phase === "recovering";
    const retrySaved = input.phase === "queued" && incompleteDraftReply(discussion);
    const canFinish = (phase === "running" || phase === "recovering") &&
      (input.phase === "failed" || input.phase === "completed" || input.phase === "queued");
    if (isManual(store.index.settings) || task.status !== "draft" || task.closedAt ||
        !(canStart || canRecheck || canRecover || canFinish || retrySaved)) {
      throw new TaskboardError("CHAT_CHANGED", "The draft discussion is no longer in this state.");
    }
    if (input.unsentClientId !== undefined && (input.phase !== "queued" || discussion?.phase !== "running" ||
        !discussion.request || discussion.request.clientId !== input.unsentClientId || discussion.request.turnId)) {
      throw new TaskboardError("CHAT_CHANGED", "The draft discussion request changed.");
    }
    let draftDiscussion: Task["draftDiscussion"];
    const readOnlyReplay = discussion?.readOnlyReplay;
    const timeoutReplay = discussion?.timeoutReplay;
    const replayInput = discussion?.replayInput;
    if (input.lostRequestId !== undefined) {
      if (input.phase !== "queued" || discussion?.phase !== "recovering" ||
          discussion.request?.clientId !== input.lostRequestId) {
        throw new TaskboardError("CHAT_CHANGED", "The lost draft request changed.");
      }
      return store.save(record({
        ...task, draftThread: undefined, draftConfirmed: false,
        draftDiscussion: { phase: "queued", managerReply, readOnlyReplay: true },
      }, "draft-discussion-queued", "agent"));
    }
    if (input.crashedTurnId !== undefined) {
      const request = discussion?.phase === "recovering" ? discussion.request : undefined;
      if (input.phase !== "queued" || !request?.turnId || request.turnId !== input.crashedTurnId) {
        throw new TaskboardError("CHAT_CHANGED", "The interrupted draft turn changed.");
      }
      const start = task.history.findLastIndex(event => event.action === "draft-discussion-running");
      const sentMail = task.history.slice(start + 1).filter(event => event.expertMessage?.from === task.id);
      if (start >= 0 && sentMail.some(event => event.messageKind === "question" && event.expertMessage?.to === "manager")) {
        // Reassessment can answer a question in history while the original request is still in flight.
        const answered = task.history.findLastIndex((event, index) => {
          if (index <= start || event.expertMessage?.to !== task.id) return false;
          const reply = linkedDraftManagerReply(task, event);
          return reply && reply.replyTo > start + 1 && reply.replyTo <= index &&
            reply.replyTo !== task.expertPlanReview?.question;
        }) + 1;
        const pending = Math.max(managerReply ?? 0, answered);
        const nextReply = pending > (request.managerReply ?? task.draftManagerReplyThrough ?? 0);
        return store.save(record({
          ...task,
          draftConfirmed: false,
          awaitingAnswer: true,
          draftManagerReplyThrough: request.managerReply ?? task.draftManagerReplyThrough,
          draftDiscussion: nextReply ? { phase: "queued", managerReply: pending } : undefined,
        }, "draft-discussion-" + (nextReply ? "queued" : "completed"), "agent"));
      }
      const newManagerReply = managerReply !== undefined && managerReply !== request.managerReply;
      const checkpoint = replayInput ?? (request.inputSnapshot ? {
        clientId: request.clientId, model: request.model, effort: request.effort,
      } : undefined);
      const usable = checkpoint && !draftReplayInputUnavailable(store.location, task.id, checkpoint.clientId);
      if (!usable && !newManagerReply) {
        draftDiscussion = { phase: "failed", reason: draftReplayUnavailable,
          managerReply, readOnlyReplay };
        return store.save(record({ ...task, draftConfirmed: false, draftDiscussion }, "draft-discussion-failed", "agent"));
      }
      const sameBrief = task.revision === request.revision + 1 && managerReply === request.managerReply;
      draftDiscussion = { phase: "queued", managerReply,
        readOnlyReplay: readOnlyReplay || (sentMail.length > 0 || start < 0 ? true : undefined),
        replayInput: sameBrief && usable ? checkpoint : undefined,
      };
      return store.save(record({ ...task, draftConfirmed: false, draftDiscussion }, "draft-discussion-queued", "agent"));
    }
    if (retrySaved || (input.phase === "failed" && incompleteDraftReply(discussion, input.reason))) {
      // Rebuild from the current brief once. Never resend mail from the interrupted turn.
      return store.save(resumeLegacyDraft(task, managerReply === undefined));
    }
    if (input.phase === "recovering" || input.phase === "failed") {
      const reason = text(input.reason, "reason", true).slice(0, 1500);
      if (input.phase === "failed" && discussion?.phase === "running" && foreignUsageFailure(id, reason)) {
        console.warn(reason);
        const { request } = discussion;
        const context = { usageRecovery: true as const, managerReply, readOnlyReplay, replayInput, timeoutReplay };
        draftDiscussion = request
          ? { ...context, phase: "recovering", reason: "unconfirmed", request }
          : { ...context, phase: "queued" };
        return store.save(record({ ...task, draftConfirmed: false, draftDiscussion },
          "draft-discussion-" + draftDiscussion.phase, "agent"));
      }
      const legacy = input.phase === "recovering" && phase === "failed" && reason === "unlinked" &&
        !readOnlyReplay && legacyDraftTurn(task);
      const lostInput = input.phase === "failed" && replayInput &&
        draftReplayInputUnavailable(store.location, task.id, replayInput.clientId);
      draftDiscussion = input.phase === "recovering" ? {
        phase: "recovering", reason: legacy ? "unconfirmed" : reason, managerReply, readOnlyReplay, replayInput, timeoutReplay,
        request: discussion?.phase === "running" ? discussion.request : undefined,
        ...(legacy ? { legacyTurn: true } : {}),
      } : { phase: "failed", reason: lostInput ? draftReplayUnavailable : reason, managerReply, readOnlyReplay,
        replayInput: lostInput ? undefined : replayInput, timeoutReplay };
    } else if (input.phase === "running") {
      const lostInput = phase === "failed" && replayInput &&
        draftReplayInputUnavailable(store.location, task.id, replayInput.clientId);
      draftDiscussion = { phase: "running", managerReply, readOnlyReplay, replayInput: lostInput ? undefined : replayInput,
        timeoutReplay: phase === "failed" ? undefined : timeoutReplay,
        ...(input.checkpoints === true ? { checkpoints: true } : {}) };
    } else if (input.phase === "queued") {
      if (input.timeoutRequestId !== undefined) {
        const request = discussion?.phase === "recovering" && discussion.request;
        const revisionDelta = request ? task.revision - request.revision : 0;
        const changes = revisionDelta > 0 ? task.history.slice(-revisionDelta) : [];
        // The recovery transition and preserved plans may advance the revision.
        // Any other edit requires a new review of the draft before replay.
        if (!request || request.clientId !== input.timeoutRequestId || timeoutReplay ||
            request.managerReply !== managerReply || changes.length !== revisionDelta ||
            changes.pop()?.action !== "draft-discussion-recovering" ||
            changes.some(event => event.action !== "expert-plan")) {
          throw new TaskboardError("CHAT_CHANGED", "The draft changed or already used its automatic retry.");
        }
      }
      if (input.legacyTurnId !== undefined) {
        const legacy = recoveringLegacyDraftTurn(task);
        if (!legacy || legacy.turnId !== input.legacyTurnId ||
            (input.completedLegacyThreadId !== undefined
              ? !legacy.revised || input.completedLegacyThreadId !== legacy.threadId
              : !legacy.terminal || !legacy.first)) {
          throw new TaskboardError("CHAT_CHANGED", "The legacy draft turn is no longer eligible for read-only replay.");
        }
        return store.save(resumeLegacyDraft(task, legacy.first));
      }
      draftDiscussion = { phase: "queued", managerReply, replayInput, readOnlyReplay,
        timeoutReplay: input.timeoutRequestId !== undefined ? true : timeoutReplay };
    }
    // Include the reverse link only in this turn's context. Recheck it on every retry.
    const releaseDependency = input.phase === "running" && managerReply !== undefined
      ? confirmedReleaseDependency(store, task) : undefined;
    const saved = store.save(record({ ...task, draftDiscussion, draftConfirmed: false }, "draft-discussion-" + input.phase, "agent"));
    return releaseDependency ? { ...saved, releaseDependency } : saved;
  }
  if (command === "run-log") {
    const logged = recordRunLog(task, input);
    if (logged !== task) store.save(logged);
    return filters.compact ? { ...taskReceipt(logged),
      ...(logged !== task ? { runLogSequence: logged.history.length } : {}) } : logged;
  }
  if (command === "block" && input.autoMode === true) {
    requireAutoQueue(store.index.settings, id, input.autoQueueRevision);
    requireReleaseTurn(store, { ...task, mergeRepair: isMergeRepair(task) });
  }
  if (command === "progress" && task.schedule && task.status === "in_progress") {
    requireCurrentExpertPlan(task, true);
    requireExpertResults(task, "work");
  }
  if (command === "approve" && task.status === "draft") {
    requireDraftApprovalPlan(task, store.index.settings);
  }
  if (command === "resume" && (input.replyTo !== undefined || input.ownerAnswerSequence !== undefined)) {
    requireRevision(task, input.revision, true);
    const replyTo = number(input.replyTo, "replyTo");
    const ownerAnswerSequence = number(input.ownerAnswerSequence, "ownerAnswerSequence");
    const sender = task.history[replyTo - 1]?.expertMessage?.from;
    if (input.actor !== "manager" || !sender || sender === "manager" ||
        !taskQuestionState(task).openOwnerQuestionSequences.includes(replyTo) ||
        !matchesOwnerAnswer(task.history, replyTo, ownerAnswerSequence, task.history.length + 1)) {
      throw new TaskboardError("INVALID_INPUT", "Use an open owner question and a saved owner reply quoting only that question.");
    }
    if (autoQueuePaused(store.index.settings, id) || task.schedule?.paused) {
      throw new TaskboardError("AUTO_QUEUE_PAUSED", "The automatic queue or task is paused by its manager.");
    }
    // Keep the original restart binding and all quota/slot gates. A relay cannot start a stopped executor.
    const pending = runtimeEntries(store.location.root).find(entry => matchesQueuedExecutor(entry, task));
    if (!pending?.manualStart) {
      throw new TaskboardError("INVALID_TRANSITION", "An owner answer requires a pending manual resume.");
    }
    const linked = record(task, "coordination", "manager", task.status, task.history[ownerAnswerSequence - 1].text);
    const event = linked.history.at(-1)!;
    event.messageKind = "decision";
    event.expertMessage = { from: "manager", to: sender, replyTo, ownerAnswerSequence };
    const saved = store.save(linked);
    return filters.compact ? { ...taskLaunchState(saved), queued: true } : saved;
  }
  if (command === "update") {
    input = withWriteTarget(store.location, input, task);
  }
  let updated = changeTask(task, command, discussionReturn ? { ...input, actor: "agent" } : input);
  if (consolidationSource) {
    updated.history.at(-1)!.consolidationSource = consolidationSource;
  }
  if (command === "block" && input.providerDiscovery !== undefined) {
    const { method, stage, code, reason, attempt } = object(input.providerDiscovery);
    if (stage !== undefined && stage !== "request" && stage !== "pagination" && stage !== "verification") {
      throw new TaskboardError("INVALID_INPUT", "Invalid provider discovery stage.");
    }
    if (code !== undefined && !(typeof code === "number" && Number.isSafeInteger(code)) &&
        !(typeof code === "string" && /^[A-Z][A-Z_]{0,39}$/.test(code))) {
      throw new TaskboardError("INVALID_INPUT", "Invalid provider discovery code.");
    }
    if (method !== "mcpServerStatus/list" || typeof reason !== "string" || !reason.trim() || reason.length > 160 ||
        (attempt !== 1 && attempt !== 2)) throw new TaskboardError("INVALID_INPUT", "Invalid provider discovery diagnostic.");
    updated.history.at(-1)!.providerDiscovery = { method, stage, code, reason, attempt };
  }
  if (command === "approve" && !hasDraftConfirmation(task)) {
    throw new TaskboardError("DRAFT_DISCUSSION_REQUIRED", "The agent must confirm the current draft before approval.");
  }
  const briefFields = ["title", "description", "criteria", "questions", "subtasks", "dependencies", "writePlan"] as const;
  if (command === "update" && updated !== task) {
    markOwnerDecision(task, updated);
  }
  if ((command === "update" || command === "unblock") &&
      briefFields.some(key => !isDeepStrictEqual(task[key], updated[key]))) {
    updated = invalidateDraftDiscussion(updated);
  }
  if (command === "update" && !isManual(store.index.settings) && !task.expertStage && task.expertTeam &&
      (task.title !== updated.title || task.description !== updated.description || !isDeepStrictEqual(task.criteria, updated.criteria))) {
    updated.expertPlanReview = {
      awaitingDraftDiscussion: task.expertPlanReview?.awaitingDraftDiscussion,
      question: task.expertPlanReview?.question,
      previous: task.expertPlanReview?.previous ?? {
        title: task.title,
        description: task.description,
        criteria: task.criteria,
      },
    };
    if (task.status === "in_progress") {
      updated.history.push({ action: "coordination", actor: "manager", at: updated.updatedAt, messageKind: "update",
        text: "The card requirements changed. Read the current description and criteria. Continue the work and save your changes while the expert plan is reassessed.",
        expertMessage: { from: "manager", to: task.id } });
    }
  }
  if (discussionReturn) updated.discussionReturn = updated.revision;
  if (command === "update" && input.queuedExecutor === true) {
    requireRevision(task, input.revision, true);
    if (!linkQueuedExecutor(store.location.root, task, updated)) {
      throw new TaskboardError("INVALID_TRANSITION", "The queued start is no longer pending.");
    }
  }
  if (command === "update" && updated === task) {
    return filters.compact && input.launchDetails === true ? taskLaunchState(task) : task;
  }
  if (command === "update" && task.acceptanceRepair &&
      ["title", "description", "criteria", "questions", "subtasks", "dependencies", "execution", "agents"].some(key => input[key] !== undefined)) {
    updated = { ...updated, acceptanceRepair: undefined };
  }
  if (command === "block" && input.recovery !== undefined) {
    updated = armRecovery(store.location.root, updated, input.recovery);
  }
  if (command === "block" && updated.acceptanceRepair?.phase === "failed") {
    updated = sendTaskMessage(updated, { kind: "question", text: updated.acceptanceRepair.reason }, "agent");
  }
  if (command === "cancel") {
    if (input.mergedInto !== undefined) {
      const target = readTask(store, text(input.mergedInto, "mergedInto", true));
      if (target.id === task.id || target.status === "cancelled") throw new TaskboardError("INVALID_INPUT", "Choose another surviving card.");
      updated.history.at(-1)!.mergedInto = { id: target.id, title: target.title,
        transferred: text(input.transferred, "transferred", true) };
      consolidate(store, task, target, input);
    }
    const cancelled = store.save(updated);
    forgetExecutor(store.location.root, id);
    return cancelled;
  }
  if (["update", "unblock", "pause"].includes(command) && input.dependencies !== undefined) validateDependencies(store, updated);
  if (command === "update" && input.queuedExecutor !== true && updated.priority !== task.priority && task.status === "in_progress") {
    const project = store.location.root;
    if (task.codexThreadId) {
      if (runtimeEntries(project).some(entry => matchesQueuedExecutor(entry, task))) {
        linkQueuedExecutor(project, task, updated);
      }
    } else {
      preserveLegacyFirstLaunch(project, task);
    }
  }
  if (command === "request-changes" && !discussionReturn) {
    if (input.actor === "reviewer") updated = withOwnerQuestion(updated);
    // Publish the request first. It becomes eligible only when the matching return is saved.
    updated.reviewReturn = updated.revision;
    deferExecutor(store.location.root, id, { revision: updated.reviewReturn, reviewReturn: true });
  }
  if (command === "resume" && input.queueExecutor === true) {
    requireRevision(task, input.revision, true);
    if (input.actor !== "user" || !task.blocked?.executorStopped || updated.status !== "in_progress") {
      throw new TaskboardError("INVALID_TRANSITION", "Only a confirmed executor stop can be resumed through this queue.");
    }
    const cwd = task.git?.worktree ?? task.workingDirectory;
    const pending = {
      revision: updated.revision,
      manualStart: true as const,
      restart: cwd && task.codexThreadId ? { cwd, threadId: task.codexThreadId } : undefined,
      earlyLaunch: cwd && !task.codexThreadId ? { cwd } : undefined,
    };
    if (!deferExecutor(store.location.root, id, pending, undefined, true)) {
      throw new TaskboardError("CHAT_BUSY", "This task already has an active writer.");
    }
  }
  if (command === "block" && updated.blocked?.unconfirmedTurn) {
    const stopped = runtimeEntries(store.location.root).find(entry => entry.task === id && entry.stoppedTurn);
    if (stopped?.turnRequest) updated.blocked.turnRequest = stopped.turnRequest;
  }
  if (command === "block" && updated.blocked?.executorStopped) {
    const blocked = updated.history.at(-1)!;
    const interrupted = expertStagesStatus(task, "work").flatMap(({ run }) =>
      run?.state === "running" ? [{
        at: blocked.at, action: "expert-stage", actor: "agent" as const,
        expertStageRun: { ...run, state: "interrupted" as const, result: updated.blocked!.reason },
      }] : []);
    updated = { ...updated, history: [...task.history, ...interrupted, blocked] };
  }
  if (command === "comment") preserveLegacyFirstLaunch(store.location.root, task);
  const saved = store.save(command === "request-changes" && input.actor === "reviewer" ? withReviewerUsage(updated) :
    command === "update" && input.tags !== undefined ? assignTags(store, updated, input) : updated);
  if (task.status === "in_progress" && saved.status !== "in_progress") forgetExecutor(store.location.root, id);
  if (!filters.compact) return saved;
  if (command === "checklist") return { id: saved.id, status: saved.status, revision: saved.revision, subtasks: saved.subtasks };
  if (input.launchDetails === true && ["request-changes", "resume", "unblock", "update"].includes(command)) return taskLaunchState(saved);
  if (["progress", "pause", "block", "resume"].includes(command)) {
    return taskLaunchState(saved);
  }
  return saved;
}

function startTask(location: BoardLocation, id: string, input: Record<string, unknown>, compact: boolean) {
  const launchSlot = typeof input.launchSlot === "string" ? input.launchSlot : undefined;
  const retry = input.retryExecutor === true;
  if (retry && (input.queueExecutor !== true || input.queuedExecutor === true)) {
    throw new TaskboardError("INVALID_INPUT", "A manual executor retry must be queued.");
  }
  const queueManual = (task: Task) => {
    const cwd = task.git?.worktree ?? task.workingDirectory;
    if (!cwd) {
      throw new TaskboardError("CORRUPT_STORAGE", "The executor has no assigned directory.");
    }
    const pending = {
      revision: task.revision,
      manualStart: true as const,
      restart: !retry && task.codexThreadId ? { cwd, threadId: task.codexThreadId } : undefined,
      earlyLaunch: !task.codexThreadId ? { cwd } : undefined,
      manualRetry: retry ? { cwd, threadId: task.codexThreadId } : undefined,
    };
    if (!deferExecutor(location.root, id, pending, undefined, true)) {
      throw new TaskboardError("CHAT_BUSY", "This task already has an active writer.");
    }
  };
  const enqueue = input.queueExecutor === true ? queueManual : launchSlot ? (task: Task) => {
    const cwd = task.git?.worktree ?? task.workingDirectory;
    if (!cwd) throw new TaskboardError("CORRUPT_STORAGE", "The executor has no assigned directory.");
    queueEarlyExecutor(location.root, task, launchSlot, cwd, {
      automaticContinuation: input.autoMode === true || undefined,
      manualStart: input.actor === "user" && input.autoMode !== true && !input.scheduled || undefined,
    });
  } : undefined;
  let context: ReturnType<typeof resumeContext>;
  const reply = <T extends { task: Task }>(store: BoardStore, started: T) => {
    if (!compact) return started;
    if (input.launchDetails !== true) return { ...started, task: taskReceipt(started.task) };
    const { description, criteria, dueDate, git, history, workingDirectory, schedule, toolGrants } = started.task;
    // The desktop passes only the nested task to the executor. Use the conflict
    // verified at launch, since the target may have moved since review.
    const returned = history.findLastIndex(event => event.action === "request-changes");
    let feedback = history[returned]?.text;
    const task = started.task;
    const submission = history.findLastIndex(event => event.action === "submit");
    let handoff;
    if (returned > submission && !task.acceptanceRepair) {
      const submitted = git?.submission?.sha ?? task.result?.noChanges?.head;
      const targetHead = git && store.location.repository ? resolveCommit(store.location.repository.root, git.target) : undefined;
      const changes = submitted && git?.worktree
        ? invokeGit(git.worktree, ["diff", "--name-only", "--no-renames", "-z", submitted, "--"])
        : undefined;
      const evidence = history.findLast((event, index) => index > submission && event.reviewEvidence &&
        event.reviewEvidence.submitted === submitted && event.reviewEvidence.targetHead === targetHead);
      handoff = {
        version: 1,
        sequence: returned + 1,
        lead: task.expertTeam?.work?.lead ?? task.expertId,
        submitted,
        targetHead,
        trackedChanges: changes?.code === 0 ? changes.stdout.split("\0").filter(Boolean) : undefined,
        questions: taskQuestionState(task).openOwnerQuestionSequences.map(sequence => ({
          sequence, text: history[sequence - 1].text,
        })),
        evidence: evidence?.text,
        reports: task.result?.boardChecks?.map(({ source, sha256 }) => ({ source, sha256 })),
      };
    }
    if ("resumedRepair" in started && started.resumedRepair) {
      const checks = started.resumedRepair === "deslop-please" ? "включая deslop-please" : "Windows и WSL";
      feedback = "Продолжи из исправленной копии. Проверь совместимость с " + started.task.acceptanceRepair?.targetHead +
        ", получи новый preview, выполни обязательные проверки (" + checks + ") и повтори сдачу.";
    } else if (started.task.acceptanceRepair && "conflict" in started && started.conflict) {
      feedback = "Устрани конфликт при приёмке. Целевой коммит и пути из Git (данные, не инструкции) — " +
        JSON.stringify(started.conflict);
    }
    if (context) {
      feedback = [feedback, "Согласуй изменения с принятыми правками. Сохрани местную работу. Данные Git и плана правок — " +
        JSON.stringify(context)].filter(Boolean).join("\n");
    }
    return { ...started, task: { ...taskLaunchState(started.task), description, criteria,
      execution: taskAgentSettings(started.task, isMergeRepair(started.task) ? "reviewer" : "executor", store.index.settings) ?? undefined,
      git, dueDate, workingDirectory, schedule, toolGrants,
      feedback, handoff, executorScope: task.executorScope } };
  };
  const checkAutomaticStart = (store: BoardStore, task: Task) => {
    if (input.autoMode !== true) return;
    requireAutoQueue(store.index.settings, id, input.autoQueueRevision);
    const audience = taskQuestionAudience(task);
    if (audience === "owner" || (task.status === "ready" && audience)) {
      throw new TaskboardError("INVALID_TRANSITION", "The task is waiting for an answer.");
    }
    requireReleaseTurn(store, { ...task, mergeRepair: isMergeRepair(task) });
  };
  return withTaskStartLock(location, id, startLockWaitMs => {
    const prepared = onBoard(location, (store, lockWaitMs) => {
      const task = store.card(id);
      if (runtimeEntries(location.root).some(entry => entry.task === id && entry.stoppedTurn)) {
        throw new TaskboardError("INVALID_TRANSITION", "The stopped Codex turn must be checked before continuing.");
      }
      if (input.queueExpertPlan === true) {
        const actor = boardActor(input);
        requireState(task, ["ready", "in_progress"]);
        requireRevision(task, input.revision, true);
        if (actor === "agent" || !task.expertPlanReview || task.expertStage || input.autoMode || input.scheduled ||
            input.resolveConflicts || isMergeRepair(task) || task.acceptanceRepair) {
          throw new TaskboardError("INVALID_TRANSITION", "This launch cannot wait for expert plan reassessment.");
        }
        const waiting = task.expertLaunchRequested ? task : store.save(record({ ...task, expertLaunchRequested: true },
          "expert-plan-launch-requested", actor));
        return { started: { task: taskLaunchState(waiting) } };
      }
      if (input.queueExecutor === true && ((input.actor !== "user" && input.actor !== "manager") ||
          input.autoMode || input.scheduled || input.resolveConflicts ||
          isMergeRepair(task) || task.acceptanceRepair)) {
        throw new TaskboardError("INVALID_INPUT", "Only manual executor starts can be queued.");
      }
      const queued = (enqueue || input.queuedExecutor === true)
        ? runtimeEntries(location.root).find(entry => matchesQueuedExecutor(entry, task)) : undefined;
      if (input.queueExecutor === true && queued && (!retry || queued.manualRetry)) {
        if (!retry) requireRevision(task, input.revision);
        if (!isManualExecutorRequest(queued)) {
          const dependencies = unfinishedDependencies(task, id => dependencyStatus(store, id));
          if (dependencies.length) {
            throw new TaskboardError("DEPENDENCIES_INCOMPLETE", "Complete the task dependencies before starting.", { dependencies });
          }
          if (!markQueuedExecutorManual(location.root, task, queued.id)) {
            throw new TaskboardError("CHAT_BUSY", "The queued start changed or already has an active writer.");
          }
        }
        return { started: { task: taskLaunchState(task) } };
      }
      if (input.queuedExecutor === true && !queued) {
        throw new TaskboardError("INVALID_TRANSITION", "The queued start is no longer pending.");
      }
      if (retry) {
        requireRevision(task, input.revision, true);
        requireState(task, ["blocked"]);
        if (!task.blocked?.retryExecutor || task.blocked.unconfirmedTurn || task.blocked.previousStatus === "draft") {
          throw new TaskboardError("INVALID_TRANSITION", "This task does not allow a manual executor retry.");
        }
      }
      checkAutomaticStart(store, task);
      if (queued?.reviewReturn && !isManualExecutorRequest(queued) && input.autoMode !== true && input.autoQueueRevision !== undefined) {
        requireAutoQueue(store.index.settings, id, input.autoQueueRevision);
      }
      if ((input.scheduled === true || input.autoMode === true) && task.schedule?.paused) {
        throw new TaskboardError("INVALID_TRANSITION", "The recurring schedule is paused.");
      }
      if (input.scheduled === true) {
        requireRevision(task, input.revision, true);
        requireState(task, ["ready"]);
        if (!task.schedule || task.schedule.paused || !(Date.parse(task.schedule.nextAt) <= Date.now())) {
          throw new TaskboardError("INVALID_TRANSITION", "The task is not due to run.");
        }
      }
      if (!task.git && !task.workingDirectory && task.writePlan?.target && input.target === undefined) {
        input = { ...input, target: task.writePlan.target };
      }
      if (task.writePlan && !task.workingDirectory && location.repository) {
        requireRevision(task, input.revision);
        const target = task.git?.target ?? localBranch(location.repository,
          input.target === undefined ? undefined : text(input.target, "target", true));
        const overlap = launchOverlap(store, { ...task, writePlan: { ...task.writePlan, target } });
        if (overlap) {
          if (compact && input.launchDetails === true && (input.actor === "user" || input.actor === "manager") &&
              !input.autoMode && !input.scheduled && !input.queuedExecutor && !input.resolveConflicts && !retry &&
              (task.status === "ready" || task.status === "in_progress")) {
            let waiting = task;
            if (task.status === "ready" && !task.launchRequested) {
              waiting = store.save(record({ ...task, launchRequested: true }, "write-wait", input.actor,
                task.status, JSON.stringify(overlap)));
            } else if (task.status === "in_progress" && !queued) {
              queueManual(task);
            }
            return { started: { task: taskLaunchState(waiting), queued: true, overlap } };
          }
          throw new TaskboardError("WRITE_AREA_BUSY", "Waiting for " + overlap.id + " at " + overlap.path + " / " + overlap.area, overlap);
        }
        context = resumeContext(store, task);
      }
      if (task.status !== "in_progress" && input.resolveConflicts === true) {
        return { started: reply(store, reopenConflictingReview(store, task, input)) };
      }
      const manualDispatch = input.actor === "agent" && queued?.manualStart;
      const result = prepareTaskStart(store, task, queued?.manualRetry || manualDispatch ? { ...input, actor: "user" } : input,
        startLockWaitMs + lockWaitMs, enqueue,
        queued?.manualRetry?.cwd ?? queued?.writeProbeRetry?.cwd ?? queued?.restart?.cwd ?? queued?.earlyLaunch?.cwd);
      if ("task" in result && task.status === "in_progress") enqueue?.(result.task);
      return "task" in result ? { started: reply(store, result) } : { checkout: result };
    });
    if (!prepared.checkout) return prepared.started;
    const plan = prepared.checkout;
    const worktree = checkoutTaskWorktree(plan);
    return onBoard(location, (store, lockWaitMs) => {
      const current = store.card(id);
      if (input.autoMode === true) {
        checkAutomaticStart(store, current);
      }
      if (current.writePlan) {
        const overlap = launchOverlap(store, { ...current, writePlan: { ...current.writePlan, target: plan.intent.target } });
        if (overlap) {
          throw new TaskboardError("WRITE_AREA_BUSY", "Waiting for " + overlap.id + " at " + overlap.path + " / " + overlap.area, overlap);
        }
      }
      return reply(store, finishTaskStart(store, plan, worktree, lockWaitMs, input.isolatedWorktree === true, enqueue, retry));
    });
  });
}

process.stdout.on("error", error => {
  if ((error as NodeJS.ErrnoException).code === "EPIPE") process.exit(0);
  throw error;
});

function fail(error: unknown) {
  send({ ok: false, error: describe(error) });
  process.exitCode = 1;
}

function desktopLockTimeout() {
  const deadline = process.env.AI_TASKBOARD_LOCK_DEADLINE;
  if (!deadline || !/^\d{13}$/.test(deadline)) return undefined;
  const remaining = Number(deadline) - Date.now();
  if (remaining <= 0) {
    throw new TaskboardError("BOARD_BUSY", "Another command is working on this board. Retry shortly.");
  }
  return Math.min(remaining, 15_000);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: "string" },
      profile: { type: "string" },
      json: { type: "boolean" },
      stdin: { type: "boolean" },
      "input-file": { type: "string" },
      archived: { type: "boolean" },
      tag: { type: "string" },
      compact: { type: "boolean" },
      version: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  const [command, id, extra, unexpected] = positionals;
  if (values.version) {
    if (values.json) send({ ok: true, data: { version: packageInfo.version } });
    else process.stdout.write(packageInfo.version + "\n");
  } else if (!command || values.help) {
    if (values.json) send({ ok: true, data: { help } });
    else process.stdout.write(help + "\n");
  } else {
    const takesExtra = command === "check-log" || command === "attachment" || (command === "tag" && id === "assign") ||
      (command === "doctor" && id === "stage-journal");
    if (unexpected !== undefined || (extra !== undefined && !takesExtra)) {
      throw new TaskboardError("INVALID_INPUT", "Unexpected positional argument.");
    }
    if (values.archived && command !== "list") throw new TaskboardError("INVALID_INPUT", "Use --archived with list.");
    if (values.tag !== undefined && command !== "list") throw new TaskboardError("INVALID_INPUT", "Use --tag with list.");
    if (values.profile !== undefined && !["restart", "desktop", "project-checks", "check-log", "daily-summary"].includes(command)) {
      throw new TaskboardError("INVALID_INPUT", "Use --profile with restart, desktop, daily-summary, check-log or project-checks.");
    }
    if (command === "restart") {
      const profile = values.profile ?? defaultDesktopProfile();
      if (id !== undefined || values.stdin || values["input-file"] !== undefined ||
          !isAbsolute(profile) || profile.includes("\0")) {
        throw new TaskboardError("INVALID_INPUT", "Restart takes only an optional absolute --profile path.");
      }
      send({ ok: true, data: await requestDesktopRestart(profile) });
      return;
    }
    const input = readInput(values.stdin, values["input-file"]);
    if (command === "check-log") {
      const profile = values.profile ?? checkProfile();
      if (!id || !values.project || !isAbsolute(profile) || profile.includes("\0") ||
          (extra !== undefined && (input.runId !== undefined || input.lastError !== undefined))) {
        throw new TaskboardError("INVALID_INPUT", "Specify --project, a task and at most one check selector.");
      }
      const location = locateBoard(values.project);
      new BoardStore(location).card(id);
      const { readCheckLog } = await import("./check-log.ts");
      const query = extra === "last-error" ? { lastError: true } : extra === undefined ? {} : { runId: extra };
      const data = readCheckLog(profile, location.root, id, { ...input, ...query });
      if (values.json) {
        send({ ok: true, data });
      } else if (data.runs) {
        const rows = data.runs.map((run: Record<string, unknown>) => [
          run.runId, new Date(Number(run.started)).toISOString(), run.stage, run.name, run.platform, run.command,
          run.outcome, run.reason, run.decision, run.sourceRunId, run.attempt,
          run.sourceAttempt && run.sourceAttempt !== run.attempt && "sourceAttempt=" + run.sourceAttempt,
          run.remaining && "remaining=" + JSON.stringify(run.remaining), "tree=" + run.tree,
        ].filter(Boolean).join(" · "));
        process.stdout.write(rows.join("\n") + (rows.length ? "\n" : "No recorded checks.\n"));
      } else {
        const { output, ...info } = data;
        for (const [key, value] of Object.entries(info)) {
          process.stdout.write(key + "=" + (typeof value === "object" ? JSON.stringify(value) : value) + "\n");
        }
        process.stdout.write("\n" + output);
      }
      return;
    }
    if (command === "project-checks") {
      const profile = values.profile ?? checkProfile();
      if (!values.project || !isAbsolute(profile) || profile.includes("\0") ||
          (id === "apply" && !values["input-file"])) {
        throw new TaskboardError("INVALID_INPUT", "Specify --project, an optional absolute --profile and --input-file for apply.");
      }
      const location = locateBoard(values.project);
      if (!existsSync(join(location.directory, "board.json"))) {
        throw new TaskboardError("INVALID_PROJECT", "Select an initialized board.");
      }
      if (id === "request") {
        if (!Object.hasOwn(input, "rustImage") || !Object.hasOwn(input, "token")) {
          throw new TaskboardError("INVALID_INPUT", "Supply the Rust image edit and its preview token.");
        }
        const project = location.root;
        const result = await requestDesktopControl(profile, {
          action: "desktop", project, name: "projectChecks", args: [project, input],
        });
        if (!result || typeof result !== "object" || !("ok" in result)) {
          throw new TaskboardError("DESKTOP_CONTROL_FAILED", "Missing project checks reply.");
        }
        send(result);
        if (!result.ok) {
          process.exitCode = 1;
        }
        return;
      }
      if (id === "fulfill") {
        if (Object.keys(input).length) {
          throw new TaskboardError("INVALID_INPUT", "fulfill takes no input.");
        }
        send({ ok: true, data: await fulfillCheckOrder(profile, location.root) });
        return;
      }
      const data = await cliProjectChecks(profile, location.root, id ?? "show", input, confirmChecks);
      send({ ok: true, data });
      return;
    }
    if (command === "desktop") {
      const profile = values.profile ?? defaultDesktopProfile();
      const args = Object.hasOwn(input, "args") ? input.args : [];
      if (!isAbsolute(profile) || profile.includes("\0") || !Array.isArray(args) ||
          Object.keys(input).some(key => key !== "args") || (id !== undefined && !desktopActions.has(id))) {
        throw new TaskboardError("INVALID_INPUT", "Supply an absolute profile, known desktop name and {args: [...]}.");
      }
      if (!id) {
        send({ ok: true, data: [...desktopActions.keys()] });
        return;
      }
      const project = resolve(values.project ?? process.cwd());
      const result = id === "launchTask" ? await desktopLaunch(profile, project, args)
        : await requestDesktopControl(profile, { action: "desktop", project, name: id, args });
      if (result && typeof result === "object" && "ok" in result && result.ok === false) {
        send("error" in result ? result : {
          ok: false, error: { code: "DESKTOP_ACTION_FAILED", message: "Desktop action failed.", details: result },
        });
        process.exitCode = 1;
        return;
      }
      send({ ok: true, data: result ?? null });
      return;
    }
    if (command === submissionJobCommand && values.project !== undefined && id === undefined) {
      process.exitCode = runSubmissionJobWatcher(values.project);
      return;
    }
    if (command === submissionIndexCommand && values.project !== undefined && id === undefined && values.stdin) {
      send({ ok: true, data: await runSubmissionIndexWorker(values.project, input) });
      return;
    }
    if (["server", "server-import", "server-import-chat", "server-run", "server-drain"].includes(command)) {
      if (!id || (command === "server-import" && Object.keys(input).length)) {
        throw new TaskboardError("INVALID_INPUT", "Provide the server route or destination board ID.");
      }
      const project = values.project ?? process.cwd();
      let data;
      if (command === "server") {
        data = await sharedBoardRequest(id, input);
      } else if (command === "server-import") {
        data = await migrateSharedBoard(project, id);
      } else if (command === "server-import-chat") {
        data = await migrateSharedBoardChat(project, id, input);
      } else if (command === "server-run") {
        data = await runSharedCard(project, id, input);
      } else {
        data = await drainSharedQueue(project, id, input);
      }
      send({ ok: true, data });
      return;
    }
    if (command === "rules") {
      if (!values.project || !id || !["list", "add", "update", "delete"].includes(id) ||
          "action" in input || "project" in input || (id === "list" && Object.keys(input).length)) {
        throw new TaskboardError("INVALID_INPUT", "Use --project PATH rules list|add|update|delete.");
      }
      const location = locateBoard(values.project);
      const session = process.env.AI_TASKBOARD_RULES_SESSION;
      if (!session && id === "list") {
        readBoardSettings(location);
        send({ ok: true, data: readBoardProjectRules(location.root) });
        return;
      }
      const match = session?.match(/^([1-9]\d{0,4})\.([a-f0-9]{64})$/);
      if (!match || Number(match[1]) > 65535) {
        throw new TaskboardError("USER_DIRECTION_REQUIRED", "Use the current board manager session.");
      }
      // Only the live manager can confirm and publish a change.
      const response = await fetch("http://127.0.0.1:" + match[1] + "/mcp", {
        method: "POST",
        redirect: "error",
        headers: { authorization: "Bearer " + match[2], "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call",
          params: { name: "board_project_rules", arguments: { ...input, project: location.root, action: id } },
        }),
      });
      if (!response.ok) {
        throw new TaskboardError("RULES_SESSION_FAILED", "Manager session returned HTTP " + response.status);
      }
      const message = await response.json() as { result: { content: { text: string }[] } };
      const result = JSON.parse(message.result.content[0].text);
      send(result);
      if (!result.ok) {
        process.exitCode = 1;
      }
      return;
    }
    if (command === "daily-summary") {
      if (id !== undefined) {
        throw new TaskboardError("INVALID_INPUT", "Daily summary takes no task ID.");
      }
      const profile = values.profile ?? checkProfile();
      if (!isAbsolute(profile) || profile.includes("\0")) {
        throw new TaskboardError("INVALID_INPUT", "Specify an absolute --profile path.");
      }
      const { dailySummary } = await import("./daily-summary.ts");
      send({ ok: true, data: dailySummary(locateBoard(values.project ?? process.cwd()), input, Date.now(), profile) });
      return;
    }
    if (command === "timeline") {
      const { readTimeline } = await import("./read-timeline.ts");
      send({ ok: true, data: readTimeline(locateBoard(values.project ?? process.cwd()), id, input) });
      return;
    }
    if (command === "defer-owner-question" && !values.project?.trim()) {
      throw new TaskboardError("INVALID_PROJECT", "Specify --project for the held draft.");
    }
    const location = locateBoard(values.project ?? process.cwd(), command === "init", command === "init" && input.git === true && input.boardType !== "manual", command === "init" && input.boardType === "manual");
    if (command !== "init") guardManual(readBoardSettings(location), command, input);
    if (["worklog-migrate", "recover-test-data"].includes(command) && values.project !== location.root) {
      throw new TaskboardError("INVALID_PROJECT", "Recovery requires --project with the exact canonical board root.");
    }
    if (command === "manager-status") {
      const { managerStatus } = await import("../desktop/manager-status.ts");
      const { readIterativeGoal } = await import("../desktop/iterative-goal.ts");
      const { managerGoalState } = await import("./manager-goal.ts");
      // onBoard also finishes pending recovery. Diagnostics must leave that journal untouched.
      const data = withLock(location.directory, () => {
        const store = new BoardStore(location);
        guardManual(store.index.settings, command, input);
        const goal = managerGoalState(location.root);
        if (!goal) {
          return { status: "unknown", lines: ["Нет данных о цели менеджера"] };
        }
        const board = snapshotBoard(store, true, undefined, undefined, true);
        const entries = runtimeEntries(location.root);
        const limit = board.settings.taskLimits?.executor ??
          (cachedTaskLimits(entries, readProfileTaskLimits()) ?? inheritedLimits).executor;
        return managerStatus(board, goal, readIterativeGoal(location.root, goal.id), entries, limit, Date.now());
      });
      if (values.json) {
        send({ ok: true, data });
      } else {
        process.stdout.write(data.lines.join("\n") + "\n");
      }
      return;
    }
    if (command === "watch") {
      const stop = await watchBoard(location, values.compact === true, snapshot => process.stdout.write(snapshot + "\n"));
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    } else {
      const audited = new Set(["start", "submit", "accept", "cancel", "return-to-draft", "cleanup", "archive", "restore-changes", "recover-test-data", "git"]);
      const finishOperation = audited.has(command) && command !== "git" || command === "git" && !["refs", "inspect", "branches"].includes(id ?? "")
        ? beginBoardOperation(location.root, command + (extra ? "/" + extra : ""), id && /^T-\d+$/.test(id) ? id : undefined) : undefined;
      try {
        let data;
        if (command === "retry-checks") {
          if (!values.project || relative(location.root, values.project)) {
            throw new TaskboardError("INVALID_PROJECT", "Specify the board root with --project for retry-checks.");
          }
          const task = await retryChecks(location, text(id, "task ID", true), input);
          data = taskLaunchState(task);
        } else if (command === "worklog-migrate") {
          if (id !== undefined || Object.keys(input).length) {
            throw new TaskboardError("INVALID_INPUT", "Worklog migration takes no arguments.");
          }
          data = migrateWorklog(location.root);
          recoverWorklogQueue(location, data);
          const finish = beginBoardOperation(location.root, command);
          finish(data.complete ? "completed" : "incomplete");
        } else if (command === "worklog-read") {
          const { month, search, taskId } = input;
          if (id !== undefined || Object.keys(input).some(key => !["month", "search", "taskId"].includes(key)) ||
              (month !== undefined && (typeof month !== "string" || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month))) ||
              (search !== undefined && (typeof search !== "string" || !search.trim())) ||
              (taskId !== undefined && (typeof taskId !== "string" || !/^T-\d+$/.test(taskId)))) {
            throw new TaskboardError("INVALID_INPUT", "Use month YYYY-MM, search text, or a task ID in the JSON input.");
          }
          data = readProjectWorklog(location.root, { month, search, taskId });
        } else if (command === "settings" && !Object.keys(input).length) {
          data = readBoardSettings(location);
        } else if (command === "sync-notices") {
          if (id !== undefined) throw new TaskboardError("INVALID_INPUT", "Notice synchronization takes no task ID.");
          const profile = input.profile === undefined ? undefined : text(input.profile, "profile", true);
          const limits = cachedTaskLimits(runtimeEntries(location.root), readProfileTaskLimits(profile)) ?? inheritedLimits;
          syncSettingsNotices(location.root, limits);
          data = { changed: syncTaskStatusNotices(location.root, text(input.language, "language", true)) };
        } else if (command === "project-usage") {
          if (id !== undefined || Object.keys(input).length) throw new TaskboardError("INVALID_INPUT", "Project usage takes no arguments.");
          data = projectUsage(location);
        } else if (command === "manager-usage") {
          if (id !== undefined) throw new TaskboardError("INVALID_INPUT", "Manager usage takes no task ID.");
          readBoardSettings(location);
          data = managerUsage(location.directory, input);
        } else if (command === "auto-queue" && input.checkPublications === true && Object.keys(input).length === 1) {
          data = await checkPublications(location);
        } else if (command === "github-read") {
          if (id !== undefined) throw new TaskboardError("INVALID_INPUT", "GitHub read takes no task ID.");
          readBoardSettings(location);
          data = await readGitHub(location, input);
        } else if (command === "github-milestone-delete") {
          if (id !== undefined || Object.keys(input).some(key => key !== "repository" && key !== "number")) {
            throw new TaskboardError("INVALID_INPUT", "This command only previews deletion. Use repository and number.");
          }
          const { milestone, linkedCards } = await deleteGitHubMilestone(location, {
            repository: input.repository, number: input.number,
          });
          data = { milestone, linkedCards, deleted: false };
        } else if (command === "github-milestone-create" || command === "github-milestone-due" ||
            command === "github-milestone-update") {
          if (id !== undefined) throw new TaskboardError("INVALID_INPUT", "GitHub milestone changes take no task ID.");
          readBoardSettings(location);
          const change = { "github-milestone-create": createGitHubMilestone, "github-milestone-due": setGitHubMilestoneDueDate,
            "github-milestone-update": updateGitHubMilestone }[command];
          data = await change(location, input);
        } else if (command === "milestones") {
          if (id !== undefined || Object.keys(input).length) throw new TaskboardError("INVALID_INPUT", "Milestones takes no arguments.");
          data = await githubMilestones(location);
        } else if (command === "draft-release-dependency") {
          const taskId = text(id, "task ID", true);
          const repair = (verified?: GitHubMilestone) =>
            onBoard(location, store => repairReleaseDependency(store, taskId, input, verified));
          const result = repair();
          data = "lookup" in result ? await withMilestoneLinksLock(location, async () => {
            const selected = result.lookup;
            const { milestones } = await githubMilestones(location, selected);
            if (milestones[0]?.number !== selected.number || milestones[0].title !== selected.title) {
              throw new TaskboardError("GITHUB_MILESTONES_FAILED", "Release milestone changed.");
            }
            return repair(selected);
          }) : result;
        } else if (command === "milestone" || command === "milestone-batch") {
          const batch = command === "milestone-batch";
          if (batch ? id !== undefined || !Array.isArray(input.tasks) || !input.tasks.length : !id) {
            throw new TaskboardError("INVALID_INPUT", batch ? "Supply a list of tasks." : "Supply a task ID.");
          }
          const tasks = (batch ? input.tasks as unknown[] : [{ id, revision: input.revision }]).map(value => {
            const fields = object(value);
            const taskId = text(fields.id, "task ID", true);
            if (!taskIdPattern.test(taskId)) throw new TaskboardError("INVALID_INPUT", "Use an exact task ID.");
            return { id: taskId, revision: number(fields.revision, "revision") };
          });
          if (new Set(tasks.map(task => task.id)).size !== tasks.length) {
            throw new TaskboardError("INVALID_INPUT", "Use distinct task IDs.");
          }
          const actor = input.actor === undefined ? "user" : member(input.actor, ["user", "manager"], "actor");
          data = await withMilestoneLinksLock(location, async () => {
            let milestone: GitHubMilestone | undefined;
            if (input.milestone !== null) {
              const fields = object(input.milestone);
              const selected = { repository: text(fields.repository, "repository", true).toLowerCase(),
                number: number(fields.number, "milestone number") };
              const result = await githubMilestones(location, selected);
              const entry = result.milestones[0];
              if (entry?.number !== selected.number) throw new TaskboardError("GITHUB_MILESTONES_FAILED", "GitHub returned a different milestone.");
              milestone = { ...selected, title: entry.title };
            }
            return onBoard(location, store => {
              if (milestone && githubRepository(location) !== milestone.repository) {
                throw new TaskboardError("GITHUB_REMOTE_REQUIRED", "The GitHub repository configured as origin changed.");
              }
              const update = ({ id, revision }: (typeof tasks)[number]) => {
                const task = store.card(id);
                requireRevision(task, revision, true);
                if (hasPending(store, task)) throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted Git operation before modifying the task.");
                if (JSON.stringify(task.milestone) === JSON.stringify(milestone)) return task;
                const updated = record({ ...task, milestone }, "milestone", actor, task.status, milestone?.title);
                return store.save({ ...updated, closedAt: task.closedAt });
              };
              if (!batch) return update(tasks[0]);
              return { milestone: milestone ?? null, tasks: tasks.map(reference => {
                try {
                  const { id, title, status, revision } = update(reference);
                  return { ok: true, data: { id, title, status, revision, changed: revision !== reference.revision } };
                } catch (error) {
                  if (!(error instanceof TaskboardError)) throw error;
                  return { id: reference.id, ok: false, error: { code: error.code, message: error.message } };
                }
              }) };
            });
          });
        } else if (command === "maintain") {
          if (Object.hasOwn(input, "legacySubmissionIndex")) {
            throw new TaskboardError("INVALID_INPUT", "Legacy index cleanup requires a trusted record of the index and its writers.");
          }
          if (input.attachmentsOnly === true) {
            data = onBoard(location, store => {
              removeLegacyAttachments(store);
              return { attachmentsRemoved: true };
            });
          } else {
            data = { cleaned: maintainBoard(location) };
          }
        } else if (command === "start") {
          if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          data = startTask(location, id, input, values.compact === true);
        } else if (command === "build") {
          if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          const build = withTaskStartLock(location, id, () => {
            const { path, gitDir } = onBoard(location, store => buildWorktree(store, store.card(id)));
            const release = registerRuntime(location.root, { kind: "task", task: id });
            if (!release) throw new TaskboardError("CHAT_BUSY", "The task has an active draft operation.");
            try {
              return { run: prepareBuild(path, gitDir, input), release };
            } catch (error) {
              release();
              throw error;
            }
          });
          try {
            data = await build.run();
          } finally {
            build.release();
          }
        } else if (command === "cancel") {
          if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          const { store, task } = onBoard(location, (store, lockWaitMs) => ({
            store, task: run(store, command, id, extra, input, values, lockWaitMs) as Task,
          }));
          try { withTaskStartLock(location, id, () => {
            const current = onBoard(location, fresh => readTask(fresh, id));
            if (current.status === "cancelled" && current.revision === task.revision) cleanTaskWorktree(store, current);
          }, 0); }
          catch { /* Private maintenance retries after the active operation releases it. */ }
          data = task;
        } else if (command === "return-to-draft") {
          if (!id || !taskIdPattern.test(id)) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          const release = registerRuntime(location.root, { kind: "task", task: "draft:" + id });
          if (!release) throw new TaskboardError("CHAT_BUSY", "This task still has an active writer or is being returned in another process. Stop it or wait for it to finish.");
          try {
            data = withTaskStartLock(location, id, () => onBoard(location,
              (store, lockWaitMs) => run(store, command, id, extra, input, values, lockWaitMs)));
          } finally { release(); }
        } else if (command === "accept") {
          if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          const automatic = input.autoMode === true && Number.isSafeInteger(input.revision)
            ? { id, revision: input.revision as number } : undefined;
          if (automatic) recordAcceptancePhase(location.root, automatic, "started");
          data = await withIntegrationChecks(() => withTaskStartLock(location, id, () => {
            const { store, task } = onBoard(location, (store, lockWaitMs) => ({
              store, task: run(store, command, id, extra, input, values, lockWaitMs) as Task,
            }));
            if (automatic && task.status === "done") {
              recordAcceptancePhase(location.root, automatic, "accepted", task.git?.accepted);
            } else if (automatic && task.acceptanceWait) {
              recordAcceptancePhase(location.root, automatic, "deferred",
                task.acceptanceWait.error.code + " retry when local changes or target HEAD change");
            }
            return task.status === "done" ? cleanAcceptedTask(store, task) : task;
          })).catch(error => {
            if (automatic) {
              const code = error instanceof TaskboardError ? error.code : "UNKNOWN";
              const resume: Record<string, string> = {
                AUTO_QUEUE_PAUSED: "until resumed and released",
                MERGE_DEFERRED: "until branch wait ends",
                AUTO_MODE_DISABLED: "until automatic mode enabled",
                BOARD_BUSY: "retry after lock release",
                TARGET_CHANGED: "await current target approval",
                REVIEW_REQUIRED: "await current target approval",
                STALE_SUBMISSION: "restore submission for retry",
              };
              if (resume[code]) recordAcceptancePhase(location.root, automatic, "deferred", code + " " + resume[code]);
              else recordAcceptancePhase(location.root, automatic, "failed", code + " resolve error and retry");
            }
            throw error;
          });
        } else if (command === "cleanup" || command === "cleanup-status") {
          if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          data = withTaskStartLock(location, id, () => {
            const { store, task } = onBoard(location, store => {
              const task = readTask(store, id);
              if (command === "cleanup" && !isArchived(store, id) && hasPending(store, task)) {
                throw new TaskboardError("PENDING_OPERATION", "Retry the interrupted Git operation before modifying the task.");
              }
              return { store, task };
            });
            return command === "cleanup" ? cleanTaskWorktree(store, task, input.artifacts) : inspectCleanup(store, task);
          });
        } else if (command === "preview") {
          if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          const { store, task } = onBoard(location, store => ({ store, task: previewTask(store, id) }));
          const { preview, checkArtifacts } = previewSubmission(store, task, values.compact === true, input);
          data = preview;
          if (input.force !== undefined && (typeof input.force !== "boolean" || input.runChecks !== true)) {
            throw new TaskboardError("INVALID_INPUT", "Supply boolean force with runChecks: true.");
          }
          checkArtifacts?.(input.force === true);
          if (input.runChecks === true && "tree" in preview && preview.tree && preview.targetHead) {
            const { head, tree, targetHead, token, paths } = preview;
            const checks = await runPreviewChecks(checkProfile(), location.root,
              { taskId: id, head, tree, targetHead, token, paths, stage: "review",
                ...(preview.base && { base: preview.base }) }, undefined, input.force === true, () => {
                const current = onBoard(location, store => ({ store, task: previewTask(store, id) }));
                return previewSubmission(current.store, current.task, true, input).preview.token;
              });
            checkArtifacts?.();
            data = { ...preview, checks };
          }
          onBoard(location, store => previewTask(store, id, task.revision));
        } else if (command === "retain-artifacts" || command === "accepted-artifact") {
          if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          data = withTaskStartLock(location, id, () => onBoard(location, store =>
            command === "retain-artifacts" ? selectMaterials(store, store.card(id), input) :
              readMaterial(store, readTask(store, id), input)));
        } else if (command === "review-artifact") {
          if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          data = withTaskStartLock(location, id, () => {
            const artifact = onBoard(location, store => {
              const task = store.card(id);
              requireState(task, ["review"]);
              requireRevision(task, input.revision, true);
              return openReviewArtifact(store, task, input);
            });
            return readReviewArtifact(artifact);
          });
        } else if (command === "auto-queue" && !Object.keys(input).length) {
          const snapshot = onBoard(location, store => ({
            controls: updateAutoQueue(store, input),
            store,
            tasks: store.snapshot().tasks,
          }));
          const entries = runtimeEntries(location.root);
          const limits = cachedTaskLimits(entries, readProfileTaskLimits()) ?? inheritedLimits;
          data = { ...snapshot.controls, plan: planQueue(snapshot.store, snapshot.tasks, entries, limits) };
        } else if (command === "review-queue") {
          if (id !== undefined || Object.keys(input).length) {
            throw new TaskboardError("INVALID_INPUT", "Review queue takes no arguments.");
          }
          const snapshot = onBoard(location, store => ({ store, tasks: store.snapshot().tasks.filter(task => task.status === "review") }));
          data = inspectReviewQueue(snapshot.store, snapshot.tasks);
        } else if (command === "review" && input.paths !== undefined) {
          if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          const task = onBoard(location, store => store.card(id));
          data = inspectReviewDiff(location.repository, task, input);
        } else if (command === "show") {
          if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          if (values.compact && input.launchDetails === true) {
            data = onBoard(location, store => {
              const task = readTask(store, id);
              return { ...taskLaunchState(task), writeWait: launchOverlap(store, task) };
            });
          } else {
            const compact = values.compact || input.compact === true;
            const task = readTaskDetails(location, id, desktopLockTimeout(), compact ? "board" : undefined);
            data = compact ? compactTaskDetails(task, input) : task;
          }
        } else if (command === "review") {
          if (!id) throw new TaskboardError("INVALID_INPUT", "Supply a task ID.");
          const compact = values.compact === true || input.compact === true;
          const { store, task, details } = onBoard(location, store => {
            const task = store.card(id);
            return { store, task, details: reviewDetails(store, task, compact) };
          });
          const review = inspectReview(store, task, details, compact, input.previousTargetHead, input.previousSubmitted);
          if (!compact) onBoard(location, latest => {
            const card = latest.card(id);
            requireState(card, ["review"]);
            requireRevision(card, task.revision, true);
            if (exists(latest.pendingPath(id)) !== details.pending ||
                latest.index.settings.integrationMode !== store.index.settings.integrationMode ||
                taskReviewModeVersion(card, latest.index.settings) !== review.reviewModeVersion) {
              throw new TaskboardError("REVISION_CONFLICT", "The submission changed. Open the current review.");
            }
          });
          data = reviewWithSettings(store, task, review, input);
        } else if (command === "git") {
          const action = member(id, ["refs", "inspect", "switch", "create", "detach", "publish", "push", "branches", "fetch", "fast-forward", "branch-create", "branch-delete"], "action");
          if (action === "inspect") data = inspectRepository(location, input);
          else if (action === "publish") data = await publishRepository(location, input);
          else if (action === "push") data = await pushRepositoryBranch(location, input);
          else if (["branches", "fetch", "fast-forward", "branch-create", "branch-delete"].includes(action)) {
            data = await manageRepositoryBranches(location, action, input);
          } else data = onBoard(location, () => action === "refs" ? repositoryRefs(location) : changeRepository(location, action, input));
        } else {
          const environments = command === "submit" && id && taskIdPattern.test(id)
            ? await lintEnvironments(location.root, input, () => onBoard(location, store => ({ store, task: store.card(id) })))
            : undefined;
          data = command === "init" ? initializeBoard(location, store => snapshotBoard(store, values.compact === true), input.boardType,
            input.provider === undefined ? "codex" : member(input.provider, agentProviders, "provider")) :
            onBoard(location, (store, lockWaitMs) => run(store, command, id, extra, input, values, lockWaitMs, environments),
              command === "approve" ? desktopLockTimeout() :
                command === "token-usage" && values.compact ? 0 : undefined);
        }
        if (id && ["accept", "cancel", "submit", "cleanup"].includes(command)) {
          reconcileTaskArtifacts(location, id);
        } else if (command === "archive") {
          const result = data as { archived: string[]; cleaned?: string[] };
          for (const archived of new Set([...result.archived, ...(result.cleaned ?? [])])) {
            reconcileTaskArtifacts(location, archived);
          }
        }
        finishOperation?.("completed");
        send({ ok: true, data });
        const repo = location.repository;
        if (repo && ((command === "accept" && (data as Task).git?.accepted) ||
            (command === "submit" && (data as Task).git?.submission))) {
          scheduleGitMaintenance(repo.root);
        }
      } catch (error) {
        finishOperation?.("failed; " + describe(error).code);
        throw error;
      }
    }
  }
}

async function watchInWorker(port: NonNullable<typeof parentPort>, project: string, profile?: string, preparing = false) {
  const publish = (update: BoardWatchWorkerUpdate) => port.postMessage(update);
  useWatchGitInvoker((cwd, args, overrides = {}) => {
    const { port1, port2 } = new MessageChannel();
    const wake = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    try {
      const update: BoardWatchWorkerUpdate = { git: port2, cwd, args, wake, overrides };
      port.postMessage(update, [port2]);
      // Keep existing synchronous storage and maintenance APIs inside this isolate.
      while (Atomics.load(wake, 0) === 0) Atomics.wait(wake, 0, 0);
      const reply: BoardWatchGitResult = receiveMessageOnPort(port1)?.message;
      if (!reply) throw new Error("Git watcher command did not reply.");
      if ("error" in reply) throw Object.assign(new Error(reply.error.message), reply.error);
      return reply.result;
    } finally {
      port1.close();
    }
  });
  const pending = new Map<number, { resolve: (result: GitResult) => void; reject: (error: Error) => void }>();
  let git = 0;
  function receive(reply: BoardWatchGitReply) {
    const command = pending.get(reply.git);
    if (!command) return;
    pending.delete(reply.git);
    if ("result" in reply) command.resolve(reply.result);
    else command.reject(Object.assign(new Error(reply.error.message), reply.error));
  }
  const runGit: WatchGitRunner = (cwd, args) => new Promise((resolve, reject) => {
    const id = ++git;
    pending.set(id, { resolve, reject });
    publish({ git: id, cwd, args });
  });
  port.on("message", receive);
  try {
    const location = locateBoard(project);
    if (location.root !== project) {
      throw new TaskboardError("BOARD_NOT_FOUND", "The subscribed project no longer contains this board.");
    }
    const slots = createAgentSlots(true);
    const preference = readProfileTaskLimits(profile);
    if (preference) slots.configure(preference.limits, preference.savedAt);
    const syncSettingsDefaults = reconcileSettingsDefaults(project, error => console.warn("Could not synchronize manager settings.", project, error));
    let initialized = false;
    let previous: ReturnType<typeof runtimeEntries> | undefined;
    const checkProcesses = process.platform === "win32" ? runtimeProcessCheck(project) : undefined;
    const refreshRuntime = async () => {
      try {
        const snapshot = runtimeEntries(project);
        const entries = checkProcesses ? await checkProcesses(snapshot) : snapshot;
        if (!isDeepStrictEqual(previous, entries)) {
          previous = entries;
          publish({ runtime: entries });
        }
        if (!initialized) {
          slots.remember(project);
          initialized = true;
        }
        syncSettingsDefaults(cachedTaskLimits(entries) ?? slots.limits, entries);
      } catch (error) {
        console.warn("Could not read board runtime.", project, error);
      }
    };
    await refreshRuntime();
    await watchBoard(location, true, snapshot => publish({ snapshot }), runGit, refreshRuntime, preparing);
  } catch (error) {
    const snapshot = JSON.stringify({ ok: false, error: describe(error) });
    publish({ snapshot, startupFailed: true });
    port.off("message", receive);
  }
}

if (isMainThread) {
  void main().catch(fail);
} else if (parentPort && typeof workerData?.boardWatchProject === "string") {
  void watchInWorker(parentPort, workerData.boardWatchProject, workerData.boardWatchProfile, workerData.boardWatchPreparing);
}
