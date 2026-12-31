import { readBoardProjectRules } from "../cli/board-agents.ts";
import { autoQueuePaused } from "../cli/auto-queue.ts";
import { recordBoardChange } from "../cli/timeline.ts";
import MarkdownIt from "markdown-it";
import { basename, join } from "node:path";
import { taskIdPattern, TaskboardError, type Task, type BoardSettings } from "../cli/model.ts";
import type { taskActivity } from "../cli/task-activity.ts";
import { exists, readJson, writeJson, cardFileStamp, type BoardStore } from "../cli/storage.ts";
import { hasDispatchPlan, launchableTasks, type DispatchTask, type QueueTask } from "./auto-queue.ts";

import { projectCheckState } from "./project-check-settings.ts";
import type { RuntimeEntry } from "./board-runtime.ts";

const markdown = new MarkdownIt({ html: false });

export type GoalRule =
  | { kind: "draft" | "question"; scope: "board" }
  | { kind: "status" | "blocked" | "submitted"; scope: string }
  | { kind: "idle"; scope: string; durationMs: number }
  | { kind: "reserve"; scope: "board"; threshold: "fixed" | "multiplier"; value: number };

export type GoalReason =
  | { kind: "draft"; id: string; revision: number }
  | { kind: "question"; id: string; revision: number; sequence: number; basis?: string; dependencies?: string[] }
  | { kind: "interval" | "instructions" }
  | { kind: "reserve"; ready: number; target: number; freeExecutorSlots: number; confirmedDrafts?: string[]; waitingFor?: string }
  | { kind: "status" | "blocked" | "submitted" | "idle"; scope: string };

export type IterativeGoalState = {
  goalId: string;
  lastTurnAt?: number;
  dispatchPause?: "budget" | "paused";
  availableSince?: number;
  waitFor?: string;
  questions: string[];
  step?: string;
  observation?: ReturnType<typeof goalDecision>["facts"];
  requiredDraftId?: string;
  retryAt?: number;
  enabled?: boolean;
  intervalMs?: number;
  nextAt?: number;
  rules?: GoalRule[];
  observingSince?: number;
  handled?: Record<string, { at: number; task: string; sequence: number }>;
  freeExecutorSlots?: number;
  executorReleaseId?: string;
  reserveEpoch?: number;
  reserveDrafts?: (string | ReserveDraftReceipt)[];
  // Applies to waitFor. A started attempt also covers an unconfirmed provider response.
  reserveTurn?: { file: string; waiting?: boolean; completed?: boolean };
  reserveAttempt?: "started" | "retry-pending" | "retry-used" | "last-pending" | "last-used" | "stopped";
  planningWait?: PlanningWait;
  planningProblem?: string;
  decisions?: string[];
  lastRun?: GoalReason[];
};

export function iterativeEnabled(settings: BoardSettings, state: IterativeGoalState) {
  return state.enabled ?? settings.iterativeGoal === state.goalId;
}

export function intervalDeadline(state: IterativeGoalState, resumedAt: number) {
  if (!state.intervalMs || state.nextAt === undefined) return;
  return Math.max(state.nextAt, resumedAt + state.intervalMs);
}

export function advanceInterval(nextAt: number, intervalMs: number, now: number) {
  return nextAt + (1 + Math.floor((now - nextAt) / intervalMs)) * intervalMs;
}

export function acknowledgeInterval(state: IterativeGoalState, resumedAt: number, due: number | undefined, now: number) {
  if (due === undefined) return state.nextAt;
  if (!state.intervalMs || intervalDeadline(state, resumedAt) !== due || due > now) {
    throw new Error("The interval is no longer due.");
  }
  return advanceInterval(due, state.intervalMs, now);
}

// Normalize through a single schema before comparing the tool call to the owner's text.
export function normalizeGoalRules(input: unknown): GoalRule[] | undefined {
  if (!Array.isArray(input) || input.length > 32) return;
  const rules: GoalRule[] = [];
  const keys = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const { kind, scope, durationMs, threshold, value } = item;
    if (typeof scope !== "string" || (scope !== "board" && !taskIdPattern.test(scope))) return;
    const length = Object.keys(item).length;
    if (kind === "idle" && length === 3 && Number.isSafeInteger(durationMs) && durationMs >= 1000 && durationMs <= 86400000) {
      rules.push({ kind, scope, durationMs });
    } else if (kind === "reserve" && scope === "board" && length === 4 &&
        (threshold === "fixed" || threshold === "multiplier") && Number.isSafeInteger(value) && value > 0 && value <= 999999) {
      rules.push({ kind, scope, threshold, value });
    } else if (length === 2 && scope === "board" && (kind === "draft" || kind === "question")) {
      rules.push({ kind, scope });
    } else if (length === 2 && (kind === "status" || kind === "blocked" || kind === "submitted")) {
      rules.push({ kind, scope });
    } else {
      return;
    }
    const key = kind + ":" + scope;
    if (keys.has(key)) return;
    keys.add(key);
  }
  return rules;
}

function durationMs(value: string, unit: string) {
  const name = unit.toLowerCase();
  return Number(value) * (name.startsWith("сек") ? 1000 : name.startsWith("мин") ? 60000 : 3600000);
}

function hideHtmlQuotes(text: string) {
  const tokens = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)|<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'"<>])*>/gim;
  let fence: string | undefined;
  let rawText: string | undefined;
  let depth = 0;
  let start = 0;
  let end = 0;
  let visible = "";
  for (const token of text.matchAll(tokens)) {
    const [, marker, suffix, slash, tag] = token;
    const name = tag?.toLowerCase();
    if (rawText) {
      if (name === rawText && slash) {
        rawText = undefined;
      }
      continue;
    }
    if (fence) {
      if (marker?.startsWith(fence) && !suffix.trim()) {
        fence = undefined;
      }
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (depth > 0 && !slash && name && /^(?:script|style|textarea|title|xmp|iframe|noembed|noframes|plaintext)$/.test(name)) {
      rawText = name;
    }
    if (name !== "blockquote") {
      continue;
    }
    if (!slash) {
      if (depth === 0) {
        start = token.index;
      }
      depth++;
      continue;
    }
    if (depth === 0) {
      continue;
    }
    depth--;
    if (depth === 0) {
      const next = token.index + token[0].length;
      visible += text.slice(end, start) + text.slice(start, next).replace(/[^\r\n]/g, " ");
      end = next;
    }
  }
  if (depth > 0) {
    return visible + text.slice(end, start);
  }
  return visible + text.slice(end);
}

export function ownerIterationDirective(objective: string) {
  // The Markdown parser includes lazy continuation lines in the quote's source range.
  const excludedLines = new Set<number>();
  for (const block of markdown.parse(objective, {})) {
    if (block.map && ["blockquote_open", "fence", "code_block"].includes(block.type)) {
      const [start, end] = block.map;
      for (let line = start; line < end; line++) {
        excludedLines.add(line);
      }
    }
  }
  // Ignore quoted passages, including quotations that span several lines.
  const unquoted = hideHtmlQuotes(objective).replace(/«[^»]*(?:»|$)|“[^”]*(?:”|$)|"[^"]*(?:"|$)|<!--[\s\S]*?(?:-->|$)/g,
    passage => passage.replace(/[^\r\n]/g, " "));
  let enabled: boolean | undefined;
  let intervalMs: number | undefined;
  let rules: GoalRule[] | undefined;
  for (const [index, line] of unquoted.split(/\r\n?|\n/).entries()) {
    if (excludedLines.has(index) || /^(?: {4}|\t)/.test(line)) {
      continue;
    }
    const command = line.trim();
    const mode = /^(включи|выключи|отключи) итеративный режим[.!]?$/iu.exec(command);
    const interval = /^(?:(включи) итеративный режим и )?(?:настрой (?:проверку [^"'«»“”`<>]+? каждые|интервал(?: на)?)|измени интервал(?: на)?) ([1-9]\d{0,5}) (секунд[уы]?|минут[уы]?|час(?:а|ов)?)[.!]?$/iu.exec(command);
    const reserve = /^(?:(включи) итеративный режим и )?(?:настрой|измени) правило: если число карточек, доступных к запуску, меньше (?:общего лимита исполнителей, умноженного на ([1-9]\d{0,5})|([1-9]\d{0,5}))(?=[.!]?$|, \S)[^\r\n]*$/iu.exec(command);
    const decision = /^(?:настрой|измени) правило: (черновик для утверждения|вопрос для ответа) доски[.!]?$/iu.exec(command);
    if (decision) {
      const kind = decision[1].toLowerCase().startsWith("черновик") ? "draft" : "question";
      (rules ??= []).push({ kind, scope: "board" });
    }
    const cardEvent = /^(?:настрой|измени) правило: (смена статуса|блокировка|сдача или завершение) (T-\d{4,}|доски)[.!]?$/iu.exec(command);
    const idle = /^(?:настрой|измени) правило: нет рабочих изменений (T-\d{4,}|доски) ([1-9]\d{0,5}) (секунд[уы]?|минут[уы]?|час(?:а|ов)?)[.!]?$/iu.exec(command);
    if (/^удали событийные правила[.!]?$/iu.test(command)) {
      rules = [];
    }
    if (reserve) {
      (rules ??= []).push({ kind: "reserve", scope: "board", threshold: reserve[2] ? "multiplier" : "fixed",
        value: Number(reserve[2] ?? reserve[3]) });
      if (reserve[1]) enabled = true;
    }
    if (cardEvent) {
      const kind = cardEvent[1].toLowerCase() === "смена статуса" ? "status" :
        cardEvent[1].toLowerCase() === "блокировка" ? "blocked" : "submitted";
      const scope = cardEvent[2].toUpperCase();
      (rules ??= []).push({ kind, scope: scope === "ДОСКИ" ? "board" : scope });
    }
    if (idle) {
      const scope = idle[1].toUpperCase();
      const duration = durationMs(idle[2], idle[3]);
      if (duration <= 86400000) {
        (rules ??= []).push({ kind: "idle", scope: scope === "ДОСКИ" ? "board" : scope, durationMs: duration });
      }
    }
    if (mode) {
      enabled = mode[1].toLowerCase() === "включи";
    }
    if (interval) {
      const duration = durationMs(interval[2], interval[3]);
      if (duration <= 86400000 && duration >= 1000) {
        intervalMs = duration;
        if (interval[1]) {
          enabled = true;
        }
      }
    }
  }
  const normalized = normalizeGoalRules(rules);
  return { enabled, intervalMs, ...(normalized ? { rules: normalized } : {}) };
}

export type IterationDirective = Partial<ReturnType<typeof ownerIterationDirective>>;

export function iterationDirectiveAfterEdit(previous: IterationDirective, request: string, objective: string): IterationDirective {
  const requested = ownerIterationDirective(request);
  const current = ownerIterationDirective(objective);
  const rules = requested.rules ?? previous.rules;
  return {
    enabled: current.enabled === (requested.enabled ?? previous.enabled) ? current.enabled : undefined,
    intervalMs: current.intervalMs === (requested.intervalMs ?? previous.intervalMs) ? current.intervalMs : undefined,
    rules: rules && JSON.stringify(current.rules) === JSON.stringify(rules) ? rules : undefined,
  };
}

export function reserveWait(text: string, completed?: ReadonlySet<string>) {
  const waiting = /(?<!\p{L})(?:жд[её]м|жду|ожида[её]м|ожидаю|ожидани|дождаться|зависит от|заблокирован|waiting (?:for|on)|blocked by|awaiting)/giu;
  const dependency = /T-\d+|#\d+|\bCI\b|владельц|пользовател|ревью|проверки|сборки|owner|review|approval|build/iu;
  const negated = /(?:^|\s)(?:не|not|no longer)\s+$/iu;
  const prefix = /^(?:ожидание|waiting for)\s*:\s*/iu;
  const absent = /^(?:нет|никаких|отсутству(?:ет|ют)|не требуется|none|nothing|no|nil|n\/a|not applicable)(?![\p{L}\d])/iu;
  return text.split(/[.!?;\n]|,\s*(?=но\s|but\s)/iu).some(sentence => {
    const clause = sentence.trim();
    const value = clause.replace(prefix, "");
    const prefixed = value !== clause;
    if (prefixed) {
      const subject = value.replace(/^[^\p{L}\d]+/u, "");
      if (!subject || absent.test(subject) || /(?:^|\s)(?:нет|отсутствует|отсутствуют)$/iu.test(subject)) {
        return false;
      }
    }
    if (!prefixed && !dependency.test(value)) return false;
    if (completed) {
      // A completed card may only be context for another dependency, such as external approval.
      const event = value.replace(/^(?:waiting (?:for|on)|awaiting|жд[её]м|жду|ожида[её]м|ожидаю)\s+/iu, "");
      const card = /^(?:(.+?)\s+)?(T-\d+)(?:\s+(?:в|into|to)\s+(?:ветку\s+|branch\s+)?`?[-\w./]+`?)?$/iu.exec(event);
      const action = card?.[1];
      const completion = !action || /^(?:the )?(?:review and )?(?:merge|acceptance|completion|review)(?: of)?$/iu.test(action) ||
        /^(?:при[её]мк[аиу]|слияни[ея]|завершени[ея]|ревью(?: и слияни[ея])?)$/iu.test(action);
      if (card && completion && completed.has(card[2])) {
        return false;
      }
    }
    let hasPredicate = false;
    for (const match of value.matchAll(waiting)) {
      hasPredicate = true;
      if (!negated.test(value.slice(0, match.index))) return true;
    }
    // A prefix can introduce a dependency directly, but cannot override a negated status.
    return prefixed && !hasPredicate;
  });
}

const conditions = {
  completed: "done",
  accepted: "done",
  verdict: "review approved or returned",
  unblocked: "not blocked",
  resumed: "not paused or held",
  owner: "owner question resolved",
  result: "submission available",
  budget: "manager budget available",
} as const;

type PlanningWait = {
  kind: keyof typeof conditions;
  project: string;
  goalId: string;
  task?: string;
  revision?: number;
  condition: string;
  reason: string;
};

type WaitCard = Pick<Task, "id" | "revision" | "status" | "schedule"> & {
  reviewApproved?: boolean;
  questionAudience?: string;
  awaitingOwnerAnswer?: boolean;
};

export function planningWait(input: unknown, project: string, goalId: string, reason: string, tasks: WaitCard[]): PlanningWait {
  const { kind, task, revision } = (input ?? {}) as Partial<PlanningWait>;
  if (!kind || typeof kind !== "string" || !Object.hasOwn(conditions, kind) ||
      Object.keys(input as object).some(key => !["kind", "task", "revision"].includes(key))) {
    throw new TaskboardError("INVALID_INPUT", "Specify a supported planning wait.");
  }
  if (kind === "budget") {
    if (task !== undefined || revision !== undefined) {
      throw new TaskboardError("INVALID_INPUT", "Budget applies to the board.");
    }
  } else {
    if (typeof task !== "string" || !taskIdPattern.test(task) || !Number.isSafeInteger(revision)) {
      throw new TaskboardError("INVALID_INPUT", "Supply the task ID and integer revision.");
    }
    if (!tasks.some(card => card.id === task && card.revision === revision)) {
      throw new TaskboardError("REVISION_CONFLICT", "Read the current task before waiting.");
    }
  }
  return { project, goalId, kind, task, revision, condition: conditions[kind], reason };
}

export function stillWaiting(wait: PlanningWait, project: string, goalId: string, tasks: WaitCard[],
  controls: BoardSettings["autoQueue"], budgetPaused: boolean) {
  if (wait.project !== project || wait.goalId !== goalId) return false;
  if (wait.kind === "budget") return budgetPaused;
  const card = tasks.find(task => task.id === wait.task);
  if (!card || card.revision < (wait.revision ?? Infinity) || card.status === "done" || card.status === "cancelled") {
    return false;
  }
  switch (wait.kind) {
    case "completed":
    case "accepted":
      return true;
    case "unblocked":
      return card.status === "blocked";
    case "resumed":
      return Boolean(card.schedule?.paused || controls?.paused || controls?.held.includes(card.id));
    case "verdict":
      return card.status === "review" && !card.reviewApproved;
    case "owner":
      return card.questionAudience === "owner" || Boolean(card.awaitingOwnerAnswer);
    case "result":
      return card.status !== "review";
    default:
      return false;
  }
}

export function finishPlanning(state: IterativeGoalState) {
  if (state.reserveTurn?.waiting) return;
  if (state.reserveAttempt === "started") {
    state.reserveAttempt = "retry-pending";
  } else if (state.reserveAttempt === "retry-used") {
    state.reserveAttempt = "last-pending";
  } else if (state.reserveAttempt === "last-used") {
    state.reserveAttempt = "stopped";
    state.planningProblem = "Три хода без пополнения резерва и действующего условия ожидания. Автоповторы остановлены.";
  }
}

export function readIterativeGoal(project: string, goalId: string): IterativeGoalState {
  const path = join(project, ".tasks", "iterative-goal.json");
  const saved = exists(path) ? readJson(path) as IterativeGoalState : undefined;
  return saved?.goalId === goalId ? saved : { goalId, questions: [] };
}

export function saveIterativeGoal(project: string, state: IterativeGoalState) {
  writeJson(join(project, ".tasks", "iterative-goal.json"), state);
  recordBoardChange(project, "goal");
}

type ReserveTask = QueueTask & {
  revision?: number;
  managerCanApproveDraft?: true;
  draftBriefRevision?: number;
  managerGoalId?: string;
  goalThreadId?: string;
};

type ReserveDraftReceipt = { id: string; briefRevision: number; busyRevision?: number };

function namedGoalCards(project: string, state: IterativeGoalState) {
  const projectName = basename(project).toLowerCase();
  const named = new Set<string>();
  for (const [, project, id] of (state.step ?? "").matchAll(/(?:#([\p{L}\p{N}_.-]+)\/)?\b(T-[0-9]{4,})\b/gu)) {
    if (!project || project.toLowerCase() === projectName) {
      named.add(id);
    }
  }
  return named;
}

export function goalQueueCondition(tasks: ReserveTask[], planned: ReserveTask[], occupied: ReadonlySet<string>,
  limit: number, now: number, controls?: BoardSettings["autoQueue"], target = 2 * (limit || 1),
  goal?: { state: IterativeGoalState; threadId?: string; project: string; busy?: (id: string) => boolean }) {
  const ready = launchableTasks(planned.filter(task => !task.schedule), now, controls, tasks)
    .filter(task => !occupied.has(task.id));
  if (controls?.paused || ready.length >= target) return { ready: ready.length, target };
  const priorDrafts = new Map<string, ReserveDraftReceipt>();
  for (const receipt of goal?.state.reserveDrafts ?? []) {
    if (typeof receipt === "string") {
      // Older receipts represent the original brief, before any version was recorded.
      priorDrafts.set(receipt, { id: receipt, briefRevision: 0 });
    } else {
      priorDrafts.set(receipt.id, { ...receipt });
    }
  }
  const acknowledged = (task: ReserveTask) => priorDrafts.get(task.id)?.briefRevision === (task.draftBriefRevision ?? 0);
  const reserveDrafts = tasks.filter(task => (task.status === "draft" || task.status === "ready") && acknowledged(task))
    .map(task => priorDrafts.get(task.id)!);
  const confirmedDrafts: string[] = [];
  if (goal) {
    const { state, threadId } = goal;
    const named = namedGoalCards(goal.project, state);
    const candidates = tasks.filter(task => task.managerCanApproveDraft && !occupied.has(task.id) &&
      (state.requiredDraftId ? task.id === state.requiredDraftId :
        named.has(task.id) || (task.managerGoalId ? task.managerGoalId === state.goalId : Boolean(threadId && task.goalThreadId === threadId))));
    for (const task of launchableTasks(candidates.map(task => ({ ...task, status: "ready" as const })), now, controls, tasks)) {
      if (goal.busy?.(task.id)) continue;
      const receipt = priorDrafts.get(task.id);
      if (!acknowledged(task)) {
        confirmedDrafts.push(task.id);
        reserveDrafts.push({ id: task.id, briefRevision: task.draftBriefRevision ?? 0 });
      } else if (receipt?.busyRevision !== undefined && receipt.busyRevision === task.revision) {
        // Consume the retry only in the next dispatched snapshot.
        delete receipt.busyRevision;
        confirmedDrafts.push(task.id);
      }
    }
    confirmedDrafts.sort();
  }
  const available = new Set(ready.map(task => task.id));
  const blocked = tasks.filter(task => !task.schedule && task.status === "ready" && !available.has(task.id) && !occupied.has(task.id))
    .map(task => ({
      id: task.id,
      held: controls?.held.includes(task.id) ?? false,
      dependencies: [...task.unfinishedDependencies ?? []].sort(),
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  // Approval of an acknowledged draft can make it ready before the executor takes it.
  // Keep that transition from re-triggering the same preparation while still counting it in the reserve.
  const queue = ready.filter(task => !acknowledged(task)).map(task => task.id).sort();
  return { ready: ready.length, target, waitFor: JSON.stringify([target, queue, blocked]),
    confirmedDrafts, reserveDrafts: reserveDrafts.sort((left, right) => left.id.localeCompare(right.id)) };
}

// A card wait suppresses retries of the same plan, not new work elsewhere on the board.
export function reserveWhileWaiting(state: IterativeGoalState, waitFor: string | undefined,
  drafts: string[] | undefined, released: boolean, accepted: boolean) {
  const wait = state.planningWait;
  if (!waitFor || !wait?.task || wait.kind === "budget" || state.requiredDraftId) return;
  const newDraft = drafts?.some(id => id !== wait.task);
  const observed = state.waitFor !== undefined && (state.waitFor !== waitFor || released);
  return newDraft || observed || accepted ? wait.task : undefined;
}

export function goalReserveTarget(rule: Extract<GoalRule, { kind: "reserve" }>, limit: number) {
  return rule.threshold === "multiplier" ? rule.value * limit : rule.value;
}

type GoalInbox = NonNullable<Parameters<typeof boardDecisions>[1]["managerInbox"]>;

export function goalCardQuestions(board: {
  tasks: Pick<Task, "id" | "managerGoalId" | "goalThreadId" | "schedule">[];
  settings: BoardSettings;
}, inbox: GoalInbox, goalId: string | undefined, threadId: string | undefined, decisions: boolean,
  seen: ReadonlySet<string>) {
  const goalMail = new Set<string>();
  const pending: GoalInbox = [];
  const keys: string[] = [];
  if (!inbox.length) return { goalMail, pending, keys };
  const cards = new Map(board.tasks.filter(task => task.managerGoalId
    ? task.managerGoalId === goalId
    : task.goalThreadId && task.goalThreadId === threadId).map(task => [task.id, task]));
  for (const message of inbox) {
    const task = cards.get(message.id);
    if (!task || message.draftQuestion || message.targetChanged) {
      continue;
    }
    if (message.postMerge || message.kind === "decision" || (!decisions && message.kind === "question")) {
      const receipt = message.id + ":" + message.sequence + (message.dependencyState ? ":" + message.dependencyState : "");
      if (!goalMail.has(receipt) && !seen.has(receipt) &&
          !autoQueuePaused(board.settings, task.id) && !task.schedule?.paused) {
        pending.push(message);
        keys.push(receipt);
      }
      goalMail.add(receipt);
    }
  }
  return { goalMail, pending, keys };
}

export function pendingGoalInstructions(inbox: { id: string; status: string }[], seen: ReadonlySet<string>) {
  return inbox.filter(message => message.status === "pending" && !seen.has(message.id));
}

export function boardDecisions(state: IterativeGoalState, board: {
  settings: BoardSettings;
  tasks: (Pick<Task, "id" | "status" | "revision" | "draftBriefRevision" | "schedule"> & {
    dependencies?: string[];
    unfinishedDependencies?: string[];
    managerCanApproveDraft?: true;
    delegated?: { sequence: number; basis: string }[];
  })[];
  managerInbox?: ReturnType<typeof import("../cli/task-messages.ts").managerInbox>;
}, busy: (id: string) => boolean) {
  const drafts = state.rules?.some(rule => rule.kind === "draft");
  const questions = state.rules?.some(rule => rule.kind === "question");
  if (!drafts && !questions) return;
  const handled = new Set(state.decisions);
  const decisions: string[] = [];
  const reasons: GoalReason[] = [];
  const routed = new Set<string>();
  const tasks = new Map(board.tasks.map(task => [task.id, task]));
  function consider(key: string, reason: GoalReason, waiting = false) {
    if (waiting && !handled.has(key)) return;
    decisions.push(key);
    if (!handled.has(key)) reasons.push(reason);
  }
  for (const task of board.tasks) {
    const { id, revision } = task;
    const paused = autoQueuePaused(board.settings, id) || task.schedule?.paused;
    if (drafts && task.status === "draft" && task.managerCanApproveDraft) {
      consider("draft:" + id + ":" + (task.draftBriefRevision ?? 0), { kind: "draft", id, revision }, paused || busy(id));
    }
    if (questions) {
      for (const { sequence, basis } of task.delegated ?? []) {
        routed.add(id + ":" + sequence);
        consider("owner:" + id + ":" + sequence, { kind: "question", id, revision, sequence, basis }, paused);
      }
    }
  }
  if (questions) {
    for (const message of board.managerInbox ?? []) {
      const { id, sequence, expertMessage } = message;
      const task = tasks.get(id);
      if (!task || task.status === "done" || task.status === "cancelled" || message.kind !== "question" ||
          (expertMessage && expertMessage.to !== "manager") || message.draftCommandSkill || message.releaseTarget ||
          message.draftDependencyPending || message.draftDependencies || message.targetChanged ||
          (task.status === "draft" && !message.draftQuestion)) continue;
      const key = id + ":" + sequence;
      if (routed.has(key)) {
        continue;
      }
      routed.add(key);
      const receipt = "manager:" + key;
      const paused = autoQueuePaused(board.settings, id) || task.schedule?.paused;
      const reason = { kind: "question" as const, id, revision: task.revision, sequence };
      if (task.status !== "draft" && task.dependencies?.length && task.unfinishedDependencies?.length === 0) {
        // Keep the initial receipt if the manager adds another prerequisite.
        const dependencies = [...task.dependencies].sort();
        if (!paused || handled.has(receipt)) {
          decisions.push(receipt);
        }
        consider(receipt + ":" + dependencies.join(","), { ...reason, dependencies }, paused);
      } else {
        consider(receipt, reason, paused);
      }
    }
  }
  return { decisions, reasons, routed };
}

export function goalEventConditions(state: IterativeGoalState, tasks: {
  id: string; activity?: ReturnType<typeof taskActivity>;
}[], since: number, now: number) {
  const handled = { ...state.handled };
  const reasons: GoalReason[] = [];
  const floor = Math.max(since, state.observingSince ?? 0);
  for (const rule of state.rules ?? []) {
    if (rule.kind === "reserve" || rule.kind === "draft" || rule.kind === "question") continue;
    const { kind, scope } = rule;
    const key = kind + ":" + scope;
    let marker = { at: floor, task: "", sequence: 0 };
    let found = scope === "board";
    for (const task of tasks) {
      if (scope !== "board" && scope !== task.id) continue;
      found = true;
      const event = task.activity?.[kind === "idle" ? "work" : kind];
      if (!event) continue;
      const time = Date.parse(event.at);
      if (time > floor && (time > marker.at || (time === marker.at &&
          (task.id > marker.task || (task.id === marker.task && event.sequence > marker.sequence))))) {
        marker = { at: time, task: task.id, sequence: event.sequence };
      }
    }
    const previous = handled[key];
    if (!found || (previous && (marker.at < previous.at || (marker.at === previous.at &&
        (marker.task < previous.task || (marker.task === previous.task && marker.sequence <= previous.sequence)))))) {
      continue;
    }
    if (kind === "idle" ? now - marker.at >= rule.durationMs : marker.at > floor) {
      handled[key] = marker;
      reasons.push({ kind, scope });
    }
  }
  return { handled, reasons };
}

type GoalBoard = {
  project: string;
  settings: BoardSettings;
  managerInbox?: Parameters<typeof boardDecisions>[1]["managerInbox"];
  cardStamp?: string;
  delegationRevision?: string;
  tasks: (DispatchTask & Pick<Task, "revision" | "blocked" | "nextStep" | "managerGoalId" | "goalThreadId"> & {
    activity?: ReturnType<typeof taskActivity>;
  })[];
};

export function executorSnapshot(entries: RuntimeEntry[]) {
  return JSON.stringify(entries.filter(entry => entry.kind === "executor-release" ||
    (entry.kind === "slot" && entry.role === "executor"))
    .map(entry => [entry.id, entry.task, entry.turnRequest?.turnId]));
}

function goalChecks(profile: string, project: string) {
  const { state, hint } = projectCheckState(profile, project);
  const { version, status, fingerprint, identity, rules, trustedRustWsl, effectiveRustImage } = state;
  return { version, status, fingerprint, identity, hint, trustedRustWsl, effectiveRustImage,
    rules: rules.map(({ name, mode, stages }) => ({ name, mode, stages })) };
}

export function goalDecision(board: GoalBoard, state: IterativeGoalState, threadId: string | undefined,
  profile: string, entries: RuntimeEntry[], limit: number, reserveTarget?: number) {
  const { project, tasks, settings } = board;
  const checks = goalChecks(profile, project);
  const slots = entries.filter(entry => entry.kind === "slot" && entry.role === "executor");
  const occupied = new Set(slots.flatMap(entry => entry.task ? [entry.task] : []));
  const planned = tasks.filter(task => !task.mergeRepair && !task.schedule && hasDispatchPlan(task, settings));
  const now = Date.now();
  const ready = launchableTasks(planned, now, settings.autoQueue, tasks)
    .filter(task => !occupied.has(task.id)).map(task => task.id);
  const ids = namedGoalCards(project, state);
  const cards = tasks.filter(task => task.id === state.requiredDraftId || ids.has(task.id) ||
    (task.managerGoalId ? task.managerGoalId === state.goalId : threadId && task.goalThreadId === threadId))
    .map(({ id, revision, status, blocked, nextStep, unfinishedDependencies }) => ({
      id, revision, status, unfinishedDependencies,
      reason: status === "blocked" ? blocked?.reason : undefined,
      nextStep: status === "blocked" ? blocked?.condition : nextStep,
    }));
  // Run logs can replace a card file without changing its revision. A timed log
  // still matters when it moves the start of a configured idle period.
  const idle = new Set(state.rules?.filter(rule => rule.kind === "idle").map(rule => rule.scope));
  const inputs = JSON.stringify([
    tasks.map(task => [task.id, task.revision, task.status, task.unfinishedDependencies,
      idle.has("board") || idle.has(task.id) ? task.activity?.work : undefined]),
    board.managerInbox, ready, slots.map(slot => [slot.id, slot.task]),
    entries.filter(entry => entry.kind === "executor-release").map(entry => entry.id),
  ]);
  return {
    inputs,
    waitFor: reserveTarget === undefined ? undefined :
      goalQueueCondition(tasks, planned, occupied, limit, now, settings.autoQueue, reserveTarget, { state, threadId, project }).waitFor,
    facts: { project, goalId: state.goalId, checks, cards, ready, queue: settings.autoQueue,
      freeExecutorSlots: Math.max(0, limit - slots.length) },
    executors: executorSnapshot(entries), limit, profile, settings, cardStamp: board.cardStamp, delegationRevision: board.delegationRevision, threadId,
  };
}

export function sameGoalDecision(left: ReturnType<typeof goalDecision>, right: ReturnType<typeof goalDecision>) {
  return left.facts.project === right.facts.project && left.facts.goalId === right.facts.goalId &&
    left.threadId === right.threadId && left.inputs === right.inputs && left.delegationRevision === right.delegationRevision &&
    left.limit === right.limit && JSON.stringify(left.settings) === JSON.stringify(right.settings) &&
    JSON.stringify(left.facts.checks) === JSON.stringify(right.facts.checks);
}

// The CLI compact list uses the same file identity for its card cache. Check it
// under the writer lock without loading every card's history on the UI thread.
export function verifyGoalDecision(store: BoardStore, decision: ReturnType<typeof goalDecision>,
  before: IterativeGoalState, goalId: string | undefined, threadId: string | undefined,
  entries: RuntimeEntry[], limit: number) {
  const project = store.location.root;
  const settings = store.index.settings;
  if (project !== decision.facts.project || goalId !== decision.facts.goalId || goalId !== before.goalId || threadId !== decision.threadId ||
      !settings.autoMode || settings.autoQueue?.paused || !iterativeEnabled(settings, before) ||
      JSON.stringify(settings) !== JSON.stringify(decision.settings) ||
      JSON.stringify(readIterativeGoal(project, before.goalId)) !== JSON.stringify(before) ||
      limit !== decision.limit || executorSnapshot(entries) !== decision.executors ||
      JSON.stringify(goalChecks(decision.profile, project)) !== JSON.stringify(decision.facts.checks) ||
      (decision.delegationRevision !== undefined && readBoardProjectRules(project).revision !== decision.delegationRevision) ||
      cardFileStamp(store.indexedCards()) !== decision.cardStamp) {
    throw new TaskboardError("REVISION_CONFLICT", "The goal, board, check profile or executor availability changed. Recheck on the next event.");
  }
}
