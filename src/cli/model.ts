export const taskStates = ["draft", "ready", "in_progress", "blocked", "review", "done", "cancelled"] as const;
export const priorities = ["low", "normal", "high", "urgent"] as const;
export const legacyTagColors = {
  purple: "#C0A5F4",
  blue: "#91B6F9",
  cyan: "#7FC8D6",
  pink: "#F196B2",
  green: "#86CFAD",
} as const;
const topicColors = [legacyTagColors.cyan, legacyTagColors.blue, legacyTagColors.purple];
export const hexTagColor = /^#[0-9a-fA-F]{6}$/;
export const maxAttachmentBytes = 64 * 1024 * 1024;
export const codexThreadPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Kimi Code uses session UUIDs; older releases used Crockford-base32 ULIDs.
export const kimiSessionPattern = /^(?:[0-9][0-9A-HJ-NP-TV-Z]{25}|session_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
// A card thread reference accepts either provider's identifier.
export const agentThreadPattern = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9][0-9A-HJ-NP-TV-Z]{25}|session_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

export const agentProviders = ["codex", "kimi"] as const;
export type AgentProvider = typeof agentProviders[number];

export function isAgentProvider(value: unknown): value is AgentProvider {
  return value === "codex" || value === "kimi";
}

export function threadAgentProvider(threadId: string | undefined): AgentProvider | undefined {
  if (threadId === undefined) return undefined;
  return kimiSessionPattern.test(threadId) ? "kimi" : codexThreadPattern.test(threadId) ? "codex" : undefined;
}
export const imageAttachmentPattern = /\.(png|jpe?g|webp|gif)$/i;

export type TaskState = typeof taskStates[number] | `manual:${string}`;
export interface ManualColumn { id: `manual:${string}`; name: string; color: string; terminal: boolean }
export type Priority = typeof priorities[number];
export function validDueDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
export type Actor = "agent" | "user" | "manager" | "reviewer";
export type ReviewSkillAttempt = { agentId: string; sessionId: string };
export type IntegrationMode = "merge" | "squash";
export interface BoardTag {
  name: string;
  color: string;
}

export function tagKey(name: string): string {
  return name.trim().normalize().toLowerCase();
}

// Keep the catalog's RGB values in sync with the lane and priority accents in themes.css and styles.css.
function defaultTagColor(key: string): string {
  switch (key) {
    case "критично":
    case "критический":
    case "critical":
    case "срочно":
    case "срочный":
    case "urgent":
      return "#FF7466";
    case "важно":
    case "важный":
    case "important":
    case "высокий":
    case "high":
    case "на проверке":
    case "in review":
    case "review":
      return "#EAC584";
    case "заблокировано":
    case "blocked":
      return "#FF9BA6";
    case "готово к работе":
    case "ready":
      return legacyTagColors.purple;
    case "в работе":
    case "in progress":
    case "in_progress":
      return legacyTagColors.blue;
    case "завершено":
    case "done":
      return legacyTagColors.green;
    case "черновик":
    case "draft":
    case "отменено":
    case "cancelled":
    case "низкий":
    case "low":
    case "обычный":
    case "normal":
      return "#A4ACC3";
  }
  let color = 0;
  for (const character of key) {
    color = (color * 31 + character.codePointAt(0)!) % topicColors.length;
  }
  return topicColors[color];
}

export function registerTags(tags: BoardTag[], names: string[]): string[] {
  const byName = new Map(tags.map(tag => [tagKey(tag.name), tag]));
  const assigned = new Set<string>();
  for (const name of names) {
    const key = tagKey(name);
    let tag = byName.get(key);
    if (!tag) {
      tag = { name, color: defaultTagColor(key) };
      byName.set(key, tag);
      tags.push(tag);
    }
    assigned.add(tag.name);
  }
  return [...assigned];
}

const translatedManagerTags = new Map([
  ["performance", "производительность"],
  ["tests", "автоматические тесты"],
]);

export function registerTaskTags(catalog: BoardTag[], names: string[], input: Record<string, unknown>): string[] {
  if (input.actor !== "manager") return registerTags(catalog, names);
  const exact = new Set((input.exactTags === undefined ? [] : strings(input.exactTags, "exactTags")).map(tagKey));
  const existing = new Set(catalog.map(tag => tagKey(tag.name)));
  return registerTags(catalog, names.map(name => {
    const key = tagKey(name);
    const canonical = translatedManagerTags.get(key);
    return canonical && !exact.has(key) && existing.has(canonical) ? canonical : name;
  }));
}

export interface Attachment {
  name: string;
  file: string;
  bytes: number;
  sha256: string;
  link?: import("./attachment-links.ts").FileLink;
}

export interface TaskGit {
  target: string;
  base: string;
  branch: string;
  worktree?: string;
  submission?: { sha: string; message: string; base?: string };
  accepted?: string;
}

export interface ChatSettings {
  model: string;
  effort: string;
}

export const boardAgentRoles = ["manager", "executor", "reviewer"] as const;
export type AgentLimits = Record<typeof boardAgentRoles[number], number>;

export function validAgentLimitOverrides(value: unknown): value is Partial<AgentLimits> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([role, limit]) => boardAgentRoles.some(key => key === role) &&
      typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0);
}

export type BoardAgentSettings = ChatSettings & { provider?: AgentProvider };
export type TaskAgentAssignments = Partial<Record<typeof boardAgentRoles[number], BoardAgentSettings>>;
export const reviewModes = ["human", "manager", "reviewer", "reviewer-human"] as const;
export type ReviewMode = typeof reviewModes[number];

export interface ChatUsage {
  used: number;
  limit: number;
}

export interface RunActivity {
  at?: string;
  threadId?: string;
  stageSessionId?: string;
  providerTurnId?: string;
  stageChild?: true;
  reviewerOutputPosition?: number;
  exitCode?: number;
  inputImages?: Array<{ path: string } | { url: string }>;
  id: string;
  type: string;
  title: string;
  text: string;
  status: string;
  phase?: "commentary" | "final_answer";
}

export interface TaskEvent {
  managerRequestId?: string;
  providerDiscovery?: {
    method: "mcpServerStatus/list";
    stage?: "request" | "pagination" | "verification";
    code?: number | string;
    reason: string;
    attempt: 1 | 2;
  };
  ownerQuestion?: true;
  deferredQuestion?: number;
  reviewDeferredQuestion?: number;
  reopenedQuestion?: number;
  managerResolution?: { question: number; method: "delegated" | "withdraw"; basis: string };
  ownerQuestionsResolved?: true;
  ownerBriefSource?: number;
  addedOwnerDecision?: boolean;
  draftOwnerAnswers?: { question: number; messageId: string; update: number; revision: number }[];
  submissionBrief?: Pick<Task, "title" | "description" | "criteria">;
  draftDependency?: {
    question: number;
    ownerMessage: number;
    subject?: string;
    existingId?: string;
    draft?: Record<string, unknown>;
    reviewedMatches?: Record<string, number>;
  };
  draftDependencySource?: { id: string; question: number };
  draftDependencyId?: string;
  draftDependencyRequiresChoice?: true;
  expertMessage?: { from: string; to: string; technical?: true; replyTo?: number; ownerAnswerSequence?: number; ownerConfirmationSequence?: number; targetHead?: string };
  targetChanged?: true;
  targetReplyHead?: string;
  readyToSubmit?: { revision: number; head: string | null };
  expertSkill?: { expertId: string; skillId: string; name: string; source: "plan" | "tool" };
  expertSkillProof?: { phase: "work" | "review"; key?: string; targetHead?: string | null;
    agentId: string; sessionId: string; expertId: string; expertRevision: number; items: Record<string, string>;
    documents?: Record<string, DocumentScan>;
    outputs?: Record<string, string> };
  expertReviewAttempt?: ReviewSkillAttempt & { revision: number; targetHead: string | null; binding?: string };
  expertPhase?: "work" | "review";
  draftCommandQuestion?: number;
  expertWorkRecheck?: true;
  previousStageOutputs?: Record<string, StageOutputSchema>;
  expertStageStart?: { expertName: string; stageTitle: string; outputSchema?: StageOutputSchema };
  expertStageRun?: { phase: "work" | "review"; key: string; state: "running" | "blocked" | "done" | "interrupted";
    artifactSha256?: Record<string, string>;
    result?: string; outputs?: Record<string, string>; agentId?: string; sessionId?: string; threadId?: string;
    fallback?: string; targetHead?: string | null };
  at: string;
  durationMs?: number;
  startTiming?: { lockWaitMs: number; prepareMs: number; gitWorktreeAddMs?: number };
  actor: Actor;
  action: string;
  text?: string;
  mergedInto?: { id: string; title: string; transferred: string };
  consolidationSource?: string;
  reviewPolicySubmission?: number;
  messageKind?: "question" | "update" | "decision";
  reviewApproval?: {
    checkReview?: { attempt: string; reads: { source: string; sha256: string; criterion: number }[] };
    reviewModeVersion?: number; revision: number; targetHead: string | null; evidence: string[] };
  repairTarget?: { submitted: string; previousHead: string; targetHead: string; result: "waiting" | "checked" | "conflict" };
  reviewEvidence?: { submitted: string; targetHead: string };
  reviewClarification?: { submitted: string | null; targetHead: string | null };
  reviewNote?: {
    evidence?: (string | null)[];
    reviewMode: ReviewMode;
    reviewModeVersion?: number;
    revision: number;
    targetHead: string | null;
    decision: number;
    missingStages?: { key: string; title: string }[];
    continueStages?: true;
  };
  replyToMessage?: number;
  attachment?: string;
  from?: TaskState;
  to?: TaskState;
  chat?: BoardAgentSettings & {
    files?: string[]; usage?: ChatUsage; commentary?: string[]; requestId?: string; dialogueAudience?: "owner" | "manager";
  };
  previousCodexThreadId?: string;
  runThreadId?: string;
  run?: RunActivity[];
}

export const githubRepositoryPattern = /^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i;
export interface GitHubMilestone {
  repository: string;
  number: number;
  title: string;
}

export const scheduleTimePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const defaultCodexDailyResetTime = "09:00";

export type TaskScheduleRule =
  | ({ time: string; everyMinutes?: never } & (
    { weekday?: number; dayOfMonth?: never; month?: never } |
    { weekday?: never; dayOfMonth: number; month?: number }))
  | { everyMinutes: number; time?: never; weekday?: never; dayOfMonth?: never; month?: never };
export type TaskSchedule = TaskScheduleRule & { nextAt: string; paused?: boolean };

export function validScheduleDate(day: unknown, month: unknown): boolean {
  return typeof day === "number" && Number.isInteger(day) && day >= 1 && (month === undefined ? day <= 31 :
    typeof month === "number" && Number.isInteger(month) && month >= 1 && month <= 12 &&
    day <= new Date(2024, month, 0).getDate());
}

export function nextScheduledRun(rule: TaskScheduleRule, after: Date, previous?: string): string {
  if (rule.everyMinutes !== undefined) {
    const interval = rule.everyMinutes * 60_000;
    const now = after.getTime();
    const anchor = previous ? Date.parse(previous) : now;
    const next = new Date(anchor > now ? anchor : anchor + (Math.floor((now - anchor) / interval) + 1) * interval);
    if (!Number.isFinite(next.getTime())) throw new TaskboardError("INVALID_INPUT", "The recurring interval is too long.");
    return next.toISOString();
  }
  const { time, weekday, dayOfMonth, month } = rule;
  const hour = Number(time.slice(0, 2));
  const minute = Number(time.slice(3));
  if (dayOfMonth !== undefined) {
    const year = after.getFullYear();
    const currentMonth = month === undefined ? after.getMonth() : month - 1;
    const occurrence = (offset: number) => {
      const nextMonth = currentMonth + offset;
      const lastDay = new Date(year, nextMonth + 1, 0).getDate();
      return new Date(year, nextMonth, Math.min(dayOfMonth, lastDay), hour, minute);
    };
    const next = occurrence(0);
    return (next > after ? next : occurrence(month === undefined ? 1 : 12)).toISOString();
  }
  const next = new Date(after);
  const days = weekday === undefined ? 0 : (weekday - after.getDay() + 7) % 7;
  next.setDate(after.getDate() + days);
  next.setHours(hour, minute, 0, 0);
  if (next <= after) {
    next.setDate(next.getDate() + (weekday === undefined ? 1 : 7));
    next.setHours(hour, minute, 0, 0);
  }
  return next.toISOString();
}

export interface DocumentScan {
  policy: "new" | "full";
  scanner: string;
  base: string;
  path: string;
  blob: string;
  previousPath?: string;
  findings: {
    rule: string;
    hard: boolean;
    line: number;
    column: number;
    previousLine?: number;
  }[];
}

export type SkillCheck = {
  command: string;
  timeoutSeconds?: 600;
  timeoutReason?: string;
  documentPolicy?: DocumentScan["policy"];
} | {
  tool: string;
  server?: string;
  arguments?: Record<string, string | number | boolean | null>;
};

export interface StageOutputSchema {
  names: string[];
  artifacts: string[];
}

export interface ExpertPhase {
  lead?: string | null;
  reason?: string;
  skills?: string[];
  skillChecks?: Record<string, SkillCheck>;
  skillExpertRevision?: number;
  stages: { key: string; expertId: string; title: string; description: string; criteria: string[];
    skills?: string[]; skillChecks?: Record<string, SkillCheck>; skillExpertRevision?: number;
    inputs: string[]; outputs: string[]; dependsOn: string[]; artifactOutputs?: Record<string, ArtifactKind> }[];
}

export type ArtifactKind = "png" | "text";

export interface DraftDiscussionRequest {
  inputSnapshot?: true;
  threadId: string;
  clientId: string;
  turnId?: string;
  revision: number;
  managerReply?: number;
  model: string;
  effort: string;
}

export type DraftDiscussion = (
  { phase: "queued" } |
  { phase: "running"; checkpoints?: true; request?: DraftDiscussionRequest } |
  { phase: "recovering"; reason: string; request?: DraftDiscussionRequest; legacyTurn?: true } |
  { phase: "failed"; reason: string }
) & {
  usageRecovery?: true;
  managerReply?: number;
  readOnlyReplay?: true;
  timeoutReplay?: true;
  replayInput?: Pick<DraftDiscussionRequest, "clientId" | "model" | "effort">;
};

export interface Task {
  keepSeparate?: { sequence: number; decision: string };
  awaitingAnswer?: boolean;
  awaitingOwnerAnswer?: boolean;
  deferredOwnerQuestions?: { question: number; review?: number }[];
  draftConfirmed?: boolean;
  draftBriefRevision?: number;
  reviewModeOverride?: { mode: ReviewMode; version: number };
  draftDiscussion?: DraftDiscussion;
  pendingLimitChat?: number[];
  unavailableChat?: number;
  unavailableChatReason?: string;
  limitChatSettings?: BoardAgentSettings & { index: number };
  limitChatContinuation?: { index: number; threadId: string };
  draftThread?: { id: string; through: number; turnId?: string };
  draftManagerReplyThrough?: number;
  expertId?: string;
  expertTeam?: { work?: ExpertPhase; review?: ExpertPhase };
  skillTimeouts?: {
    command: string;
    key?: string;
    skill?: string;
    state: "waiting" | "approved" | "spent";
    reason: string;
    condition: string;
  }[];
  skillCommandFailure?: {
    key?: string;
    skill: string;
    command: string;
    invalidOption?: string;
    reason: string;
    condition: string;
  };
  expertPlanReview?: {
    previous: NonNullable<TaskEvent["submissionBrief"]>;
    missing?: string;
    awaitingDraftDiscussion?: true;
    question?: number;
  };
  expertLaunchRequested?: true;
  nextExpertWork?: ExpertPhase;
  expertStage?: { parentId: string; key: string; inputs: string[]; outputs: string[] };
  expertStages?: { key: string; taskId: string; expertId: string; title: string; inputs: string[]; outputs: string[]; dependsOn: string[] }[];
  acceptanceRepair?: {
    autoMode?: true;
    phase: "queued" | "running" | "checking" | "failed";
    actor?: "user" | "manager";
    reviewModeVersion?: number;
    targetHead: string;
    attempts: number;
    message: string;
    reason?: string;
    waitingTarget?: { head: string; notBefore: number };
    recovery?: NonNullable<Task["blocked"]>["recovery"] & {
      reason: string;
      issue?: string;
      originalTarget: string;
      version?: number;
    };
  };
  acceptanceWait?: {
    fingerprint: string;
    reviewModeVersion?: number;
    error: { code: "LOCAL_CHANGES_CONFLICT"; message: string; details?: unknown };
    paths: string[];
  };
  tokenUsage?: import("./token-usage.ts").TaskTokenUsage;
  id: string;
  title: string;
  description: string;
  criteria: string[];
  questions: string[];
  tags: string[];
  priority: Priority;
  dueDate?: string;
  subtasks: { title: string; done: boolean }[];
  attachments: Attachment[];
  coverAttachment?: string;
  status: TaskState;
  codexThreadId?: string;
  executorScope?: string;
  /** Saved discussion binding on older cards. */
  discussionThread?: string;
  codexServiceThreads?: string[];
  codexArchiveReconciled?: true;
  codexArchivePending?: string[];
  codexArchiveRetry?: Record<string, CodexArchiveRetry>;
  goalThreadId?: string;
  managerGoalId?: string;
  managerReadThrough?: number;
  teamMailPending?: Partial<Record<"agent" | "reviewer", { token: string; sequence: number; owner: number }[]>>;
  teamMailNotifiedThrough?: Partial<Record<"agent" | "reviewer", number>>;
  revision: number;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  summary: string;
  nextStep: string;
  submissionRecovery?: {
    phase: "waiting" | "stopped" | "review";
    reason: string;
    nextAt?: string;
    attempts: number;
    revision: number;
    receipt: string;
    originalReceipt?: string;
    turn?: string;
    intentHash?: string;
    fingerprint?: string;
    input?: Record<string, unknown>;
  };
  writePlan?: { target?: string; files: { path: string; area?: string }[] };
  dependencies?: string[];
  milestone?: GitHubMilestone;
  execution?: { model: string; effort?: string; provider?: AgentProvider };
  agents?: TaskAgentAssignments;
  toolGrants?: { server: string; tool: string }[];
  workingDirectory?: string;
  schedule?: TaskSchedule;
  origin?: { parent: string; key: string; basis: string };
  launchRequested?: boolean;
  discussionReturn?: number;
  reviewReturn?: number;
  childWork?: { key: string; basis: string; id: string }[];
  blocked?: { reason: string; condition: string; previousStatus?: "draft" | "ready"; retryExecutor?: true; unconfirmedTurn?: true; executorStopped?: true;
    recovery?: { kind: "windows-wsl" | "deslop-please"; project?: string; condition: string; required: string[] };
    skillCommand?: Task["skillCommandFailure"];
    turnRequest?: { threadId: string; clientId: string; turnId?: string } };
  lastCheckAttempt?: { revision: number; checks: NonNullable<Task["result"]>["boardChecks"]; priorFailure?: true };
  result?: { documents?: DocumentScan[]; boardChecks?: {
    name: string; program?: string; mode: string; outcome: string; source?: string; sha256?: string;
    reuse?: { source: string; head: string; tree: string; started: number; reason: string };
    rustReview?: number[];
    lintReview?: string[];
  }[];
    lintExceptions?: import("./lint-exceptions.ts").LintException[];
    summary: string; checks: string[]; limitations: string[]; noChanges?: { head: string | null };
    artifactEvidence?: { stage: string; output: string; kind: ArtifactKind; source: string; sha256: string }[];
    retention?: {
      needsConfirmation?: true;
      project: string;
      task: string;
      revision: number;
      submitted: string | null;
      accepted?: string | null;
      treeMatches?: boolean;
      calculation: Record<string, unknown>;
      files: { source: string; sha256: string; bytes: number }[];
      uniqueBytes: number;
    };
    reviewArtifacts?: { source: string; sha256: string }[];
    qaArtifacts?: { source: string; sha256: string; reused?: true }[] };
  artifacts?: { source: string; file: string; sha256: string }[];
  git?: TaskGit;
  history: TaskEvent[];
}

export interface QueueCondition {
  key: string;
  project: string;
  id: string;
  source: "manager";
  reason: string;
  legacyBasis?: string;
  publication?: { repository: string; tag: string; task?: string };
}

export interface BoardSettings {
  boardType?: "agent" | "manual";
  manualColumns?: ManualColumn[];
  name?: string;
  archiveAfterDays: number | null;
  integrationMode: IntegrationMode;
  showCardPreviews?: boolean;
  manager?: BoardAgentSettings | null;
  executor?: BoardAgentSettings | null;
  reviewer?: BoardAgentSettings | null;
  taskLimits?: Partial<AgentLimits>;
  codexDailyTokens?: number;
  codexDailyResetTime?: string;
  reviewMode?: ReviewMode;
  reviewModeVersion?: number;
  autoReview?: boolean;
  autoMode?: boolean;
  autoModeEnabledAt?: number;
  iterativeGoal?: string;
  autoQueue?: { revision: number; paused: boolean; order: string[]; held: string[];
    manual?: string[]; conditions?: QueueCondition[];
    mergeWaits?: { id: string; target: string; reason: string; expiresAt: string }[] };
}

export const defaultBoardAgents = {
  manager: { provider: "codex", model: "gpt-6.2-sol", effort: "medium" },
  executor: { provider: "codex", model: "gpt-6.2-sol", effort: "medium" },
  reviewer: { provider: "codex", model: "gpt-6.2-sol", effort: "medium" },
} satisfies Record<typeof boardAgentRoles[number], BoardAgentSettings>;

export const defaultKimiBoardAgents = {
  manager: { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" },
  executor: { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" },
  reviewer: { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" },
} satisfies Record<typeof boardAgentRoles[number], BoardAgentSettings>;

export function taskAgentSettings(task: Pick<Task, "agents" | "execution">, role: typeof boardAgentRoles[number],
  settings: BoardSettings): BoardAgentSettings | null {
  const assigned = task.agents?.[role];
  if (assigned) return assigned;
  if (role === "executor" && task.execution) {
    return { provider: task.execution.provider ?? "codex", model: task.execution.model, effort: task.execution.effort ?? "" };
  }
  return settings[role] === undefined ? defaultBoardAgents[role] : settings[role];
}

export const reviewVerifier = { model: "gpt-6.1-sol", effort: "xhigh" } satisfies ChatSettings;

export function usesIndependentReviewer(mode: ReviewMode): boolean {
  return mode === "reviewer" || mode === "reviewer-human";
}

export function taskReviewMode(task: Pick<Task, "reviewModeOverride">, settings: BoardSettings): ReviewMode {
  return task.reviewModeOverride?.mode ?? boardReviewMode(settings);
}

export function taskReviewModeVersion(task: Pick<Task, "reviewModeOverride">, settings: Pick<BoardSettings, "reviewModeVersion">) {
  return task.reviewModeOverride?.version ?? settings.reviewModeVersion;
}

export const advancedRepairReason = "The target advanced after repair checks. Verify the new target before accepting.";

export function advancedRepairFailure(repair: Task["acceptanceRepair"]) {
  return repair?.phase === "failed" && !repair.recovery && repair.reason === advancedRepairReason;
}

export function reviewsAcceptanceRepair(task: Pick<Task, "acceptanceRepair" | "reviewModeOverride">, settings: BoardSettings): boolean {
  const mode = taskReviewMode(task, settings);
  return task.acceptanceRepair?.phase === "checking" && !task.acceptanceRepair.waitingTarget && (mode === "reviewer" ||
    (mode === "reviewer-human" && task.acceptanceRepair.reviewModeVersion === taskReviewModeVersion(task, settings)));
}

export function boardReviewMode(settings: Pick<BoardSettings, "reviewMode" | "autoReview">): ReviewMode {
  return settings.reviewMode ?? (settings.autoReview === true ? "reviewer" : "human");
}

export interface CodexArchiveRetry {
  notBefore: number;
  delay: number;
  failure?: string;
}

export interface ArchiveLink {
  ownerNotices?: { createdAt: string; events: import("./task-messages.ts").TaskNotice[] };
  codexServiceThreads?: string[];
  codexArchiveReconciled?: true;
  codexArchivePending?: string[];
  codexArchiveRetry?: Record<string, CodexArchiveRetry>;
  path: string;
  title: string;
  status: "done" | "cancelled";
  closedAt: string;
  archivedAt: string;
  usageVersion?: number;
  updatedAt?: string;
  tags?: string[];
  milestone?: GitHubMilestone;
  tagOverride?: { tags: string[]; history: TaskEvent[] };
}

export interface BoardIndex {
  managerSettings?: import("./settings-notices.ts").SettingsJournal;
  expertCatalogVersion?: string;
  version: 1;
  nextId: number;
  settings: BoardSettings;
  tags?: BoardTag[];
  tasks: Record<string, string>;
  archive: Record<string, ArchiveLink>;
}

export class TaskboardError extends Error {
  code: string;
  details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export const taskIdPattern = /^T-[0-9]{4,}$/;
export const reasoningEffortPattern = /^[a-z][a-z0-9_-]{0,31}$/;

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TaskboardError("INVALID_INPUT", "Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

export function text(value: unknown, name: string, required = false): string {
  if (typeof value !== "string" || (required && !value.trim())) {
    throw new TaskboardError("INVALID_INPUT", name + " must be " + (required ? "a nonempty string." : "a string."));
  }
  return value.trim();
}

export function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) {
    throw new TaskboardError("INVALID_INPUT", name + " must be an array.");
  }
  return value.map(item => text(item, name + " item", true));
}

export function member<const T extends string>(value: unknown, choices: readonly T[], name: string): T {
  if (typeof value !== "string" || !choices.includes(value as T)) {
    throw new TaskboardError("INVALID_INPUT", name + " must be one of " + choices.join(", ") + ".");
  }
  return value as T;
}

export function number(value: unknown, name: string, minimum = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new TaskboardError("INVALID_INPUT", name + " must be an integer of at least " + minimum + ".");
  }
  return value;
}

export function requireState(task: Task, allowed: readonly TaskState[]): void {
  if (!allowed.includes(task.status)) {
    throw new TaskboardError("INVALID_TRANSITION", "This action requires " + allowed.join(" or ") + ".", {
      id: task.id, status: task.status,
    });
  }
}

export function hasDraftConfirmation(task: Task): boolean {
  return !task.deferredOwnerQuestions?.length && task.awaitingAnswer === false && task.draftConfirmed !== false && !task.draftDiscussion;
}

export function invalidateDraftDiscussion(task: Task): Task {
  task = { ...task, draftBriefRevision: task.revision + 1 };
  if (task.status !== "draft") {
    return {
      ...task,
      draftConfirmed: false,
      awaitingAnswer: task.awaitingAnswer === true ? true : undefined,
    };
  }
  const prior = task.draftDiscussion;
  const keepRequest = prior?.phase === "recovering" || prior?.phase === "running";
  if (prior?.phase === "queued" && prior.timeoutReplay) {
    return {
      ...task,
      draftConfirmed: false,
      awaitingAnswer: task.awaitingAnswer === true ? true : undefined,
      draftDiscussion: {
        ...prior,
        phase: "failed",
        reason: "The draft changed before its automatic retry after a Codex timeout.",
      },
    };
  }
  return {
    ...task,
    draftConfirmed: false,
    awaitingAnswer: task.awaitingAnswer === true ? true : undefined,
    draftDiscussion: keepRequest
      ? prior.replayInput && !prior.request ? { ...prior, replayInput: undefined } : prior
      : { phase: "queued", managerReply: prior?.managerReply, readOnlyReplay: prior?.readOnlyReplay, timeoutReplay: prior?.timeoutReplay },
  };
}

export function matchesTimeoutSkill(timeout: NonNullable<Task["skillTimeouts"]>[number], skill: string) {
  if (timeout.skill !== undefined) {
    return timeout.skill === skill;
  }
  // Legacy cards identify the skill only in the tool-generated reason.
  const name = timeout.key ? timeout.key + "/" + skill : skill;
  return timeout.reason.startsWith("Команда навыка " + name + " превысила лимит времени 120 с.");
}

export function requireRevision(task: Task, value: unknown, required = false): void {
  if (value === undefined && !required) return;
  const revision = number(value, "revision");
  if (task.revision !== revision) {
    throw new TaskboardError("REVISION_CONFLICT", "The task changed. Read it again before retrying.", {
      id: task.id, expected: revision, actual: task.revision,
    });
  }
}

export function record(
  task: Task,
  action: string,
  actor: Actor,
  next: TaskState = task.status,
  message?: string,
): Task {
  const recovery = task.submissionRecovery;
  if (recovery?.phase === "waiting") {
    const { attempts, revision, receipt, originalReceipt } = recovery;
    task = { ...task, submissionRecovery: action === "submit"
      ? { attempts, revision, receipt, originalReceipt, phase: "review", reason: "Submitted for review" }
      : { attempts, revision, receipt, originalReceipt, phase: "stopped", reason: "Task changed: " + action } };
  } else if (recovery && (next !== task.status || action === "submit")) {
    task = { ...task, submissionRecovery: undefined };
  }
  if (task.acceptanceWait && (next !== "review" || action === "submit")) {
    task = { ...task, acceptanceWait: undefined };
  }
  if (task.acceptanceRepair) {
    if (action === "submit") task = { ...task, acceptanceRepair: { ...task.acceptanceRepair, phase: "checking" } };
    else if (["request-changes", "cancel", "accept"].includes(action)) task = { ...task, acceptanceRepair: undefined };
  }
  const at = new Date().toISOString();
  const event: Task["history"][number] = { at, actor, action };
  if (action === "submit" && next === "review") {
    task = { ...task, lastCheckAttempt: undefined };
    event.submissionBrief = { title: task.title, description: task.description, criteria: [...task.criteria] };
  }
  if (message) event.text = message;
  if (next !== task.status) {
    event.from = task.status;
    event.to = next;
  }
  // Outside a draft, awaitingAnswer tracks the dialogue independently of approval.
  if (task.status === "draft" && next !== "draft") {
    task = { ...task, draftConfirmed: hasDraftConfirmation(task), draftThread: undefined };
  } else if (task.status !== "draft" && next === "draft") {
    if (task.awaitingAnswer === false && !task.draftConfirmed) {
      task = { ...task, awaitingAnswer: undefined };
    }
  }
  return {
    ...task,
    ...(task.schedule && next === "ready" && task.status !== "ready"
      ? { schedule: { ...task.schedule, nextAt: nextScheduledRun(task.schedule, new Date(at),
        task.status === "in_progress" ? task.schedule.nextAt : undefined) } } : {}),
    ...(next !== "draft" && task.draftDiscussion ? { draftDiscussion: undefined } : {}),
    ...(next !== "in_progress" && task.discussionReturn !== undefined ? { discussionReturn: undefined } : {}),
    ...(next !== "in_progress" && task.reviewReturn !== undefined ? { reviewReturn: undefined } : {}),
    status: next,
    ...(task.skillCommandFailure ? { skillCommandFailure: undefined } : {}),
    revision: task.revision + 1,
    updatedAt: at,
    ...(next === "done" || next === "cancelled" ? { closedAt: at } : {}),
    history: [...task.history, event],
  };
}
