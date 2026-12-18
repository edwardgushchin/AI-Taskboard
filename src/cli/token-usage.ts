import { member, number, object, text, TaskboardError } from "./model.ts";
import type { Task, TaskEvent, TaskState } from "./model.ts";
import { addTaskCodexThreads } from "./codex-service-threads.ts";

// Input includes cache reads/writes; output includes reasoning. These subsets
// must not be added to totalTokens a second time.
export const tokenFields = [
  "totalTokens", "inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens",
] as const;
export type TokenCounts = Record<typeof tokenFields[number], number | null>;
export type ModelTokenUsage = TokenCounts & { model: string | null; incomplete: boolean; conflict?: true };
export type TokenUsageRecord = ModelTokenUsage & {
  threadId: string;
  turnId: string;
  completedAt?: number;
  dailyTokens?: number | null;
  dailyTokensExcludeCache?: true;
  dailyRecoveryPending?: true;
  dailyTerminal?: true;
};
const taskUsageRoles = ["executor", "discussion", "reviewer"] as const;
export type TaskUsageRole = typeof taskUsageRoles[number];
export type ReviewDecisionTiming = { lockWaitMs: number; verificationMs: number };
type ReviewTiming = { submissionSequence: number; startedAtMs: number; durationMs: number; decisionTiming?: ReviewDecisionTiming };
export type TokenUsageReport = { id: string; sequence: number; records: TokenUsageRecord[]; role?: TaskUsageRole; reviewTiming?: ReviewTiming };
type StrongerMeasurement = { sequence: number; record: TokenUsageRecord };
type CountEvidence = Partial<Record<keyof TokenCounts, number[]>>;
type FirstMeasurement = {
  sequence: number;
  counts: TokenCounts;
  stronger?: StrongerMeasurement;
  evidence?: CountEvidence;
};
type SavedPosition = [reportIndex: number, update: number, firstMeasurement?: FirstMeasurement];
export type TaskTokenUsage = {
  reports: TokenUsageReport[];
  byModel: ModelTokenUsage[];
  measurementOrder?: Record<string, SavedPosition>;
};
type TaskUsageSource = Pick<TaskTokenUsage, "reports" | "measurementOrder">;
type SelectedRecord = TokenUsageRecord & { conflict?: true };
type Measurement = { report: TokenUsageReport; record: TokenUsageRecord };
type PositionedMeasurement = Measurement & {
  position: SavedPosition;
  preferred: TokenUsageRecord;
  preferredSequence: number;
};
type ReviewAttempt = ReviewTiming & {
  records: SelectedRecord[];
  tokensAttributionUncertain?: true;
};

export function emptyTokenCounts(): TokenCounts {
  return Object.fromEntries(tokenFields.map(key => [key, null])) as TokenCounts;
}

function tokenCounts(record: TokenUsageRecord): TokenCounts {
  const counts = emptyTokenCounts();
  for (const key of tokenFields) counts[key] = record[key];
  return counts;
}

function hasTokenCounts(counts: TokenCounts): boolean {
  return tokenFields.some(field => counts[field] !== null);
}

export function parseTokenUsage(value: unknown): TokenUsageRecord {
  const entry = object(value);
  const result: TokenUsageRecord = {
    ...emptyTokenCounts(), threadId: text(entry.threadId, "threadId", true), turnId: text(entry.turnId, "turnId", true),
    model: entry.model === null ? null : text(entry.model, "model", true), incomplete: entry.incomplete === true,
  };
  if (typeof entry.incomplete !== "boolean") throw new TaskboardError("INVALID_INPUT", "incomplete must be a boolean.");
  for (const key of tokenFields) result[key] = entry[key] === null ? null : number(entry[key], key, 0);
  if (entry.completedAt !== undefined) result.completedAt = number(entry.completedAt, "completedAt", 0);
  if (entry.dailyTokens !== undefined) {
    result.dailyTokens = entry.dailyTokens === null ? null : number(entry.dailyTokens, "dailyTokens", 0);
  }
  if (entry.dailyTokensExcludeCache === true) result.dailyTokensExcludeCache = true;
  if (entry.dailyRecoveryPending === true) result.dailyRecoveryPending = true;
  if (entry.dailyTerminal === true) result.dailyTerminal = true;
  if (tokenFields.some(key => result[key] === null) && !result.incomplete ||
      result.inputTokens !== null && [result.cachedInputTokens, result.cacheWriteInputTokens].some(value => value !== null && value > result.inputTokens!) ||
      result.outputTokens !== null && result.reasoningOutputTokens !== null && result.reasoningOutputTokens > result.outputTokens) {
    throw new TaskboardError("INVALID_INPUT", "Invalid token usage breakdown.");
  }
  return result;
}

export function usageKey(entry: TokenUsageRecord): string {
  return JSON.stringify([entry.threadId, entry.turnId, entry.model]);
}

function measurementKey(report: TokenUsageReport, record: TokenUsageRecord): string {
  return JSON.stringify([report.id, record.threadId, record.turnId, record.model]);
}

function measurementPriority(record: TokenUsageRecord): number {
  if (record.incomplete) return 0;
  return record.dailyTerminal ? 2 : 1;
}

function parseCountEvidence(value: unknown): CountEvidence {
  const evidence = object(value);
  const parsed: CountEvidence = {};
  for (const field of tokenFields) {
    if (!Object.hasOwn(evidence, field)) continue;
    const counts = evidence[field];
    if (!Array.isArray(counts) || counts.length < 1 || counts.length > 2) {
      throw new TaskboardError("INVALID_INPUT", "Invalid measurement evidence.");
    }
    parsed[field] = counts.map(count => number(count, field, 0));
  }
  if (Object.keys(parsed).length !== Object.keys(evidence).length) {
    throw new TaskboardError("INVALID_INPUT", "Invalid measurement evidence.");
  }
  return parsed;
}

export function parseMeasurementOrder(value: unknown, reports: TokenUsageReport[]) {
  const positions = object(value);
  const entries: [string, SavedPosition][] = [];
  for (const [index, report] of reports.entries()) {
    for (const record of report.records) {
      const key = measurementKey(report, record);
      if (!Object.hasOwn(positions, key)) continue;
      const position = positions[key];
      if (!Array.isArray(position) || (position.length !== 2 && position.length !== 3)) {
        throw new TaskboardError("INVALID_INPUT", "Invalid measurement order.");
      }
      const reportIndex = number(position[0], "reportIndex", index);
      const update = number(position[1], "update", position.length === 2 ? 1 : 0);
      if (reportIndex >= reports.length || (update === 0 && reportIndex !== index)) {
        throw new TaskboardError("INVALID_INPUT", "Invalid measurement order.");
      }
      const saved: SavedPosition = [reportIndex, update];
      if (position.length === 3) {
        const first = object(position[2]);
        const sequence = number(first.sequence, "sequence", 0);
        let stronger: StrongerMeasurement | undefined;
        if (first.stronger !== undefined) {
          const prior = object(first.stronger);
          const priorRecord = parseTokenUsage(prior.record);
          const priorSequence = number(prior.sequence, "sequence", sequence);
          if (priorSequence >= report.sequence || usageKey(priorRecord) !== usageKey(record) ||
              measurementPriority(priorRecord) <= measurementPriority(record)) {
            throw new TaskboardError("INVALID_INPUT", "Invalid retained measurement.");
          }
          stronger = { sequence: priorSequence, record: priorRecord };
        }
        if (sequence >= report.sequence) throw new TaskboardError("INVALID_INPUT", "Invalid first measurement sequence.");
        const { threadId, turnId, model, incomplete } = stronger?.record ?? record;
        const measured = parseTokenUsage({ ...object(first.counts), threadId, turnId, model, incomplete });
        const evidence = first.evidence === undefined ? undefined : parseCountEvidence(first.evidence);
        saved.push({
          sequence,
          counts: tokenCounts(measured),
          ...(stronger ? { stronger } : {}),
          ...(evidence ? { evidence } : {}),
        });
      }
      entries.push([key, saved]);
    }
  }
  if (entries.length !== Object.keys(positions).length) {
    throw new TaskboardError("INVALID_INPUT", "Invalid measurement order.");
  }
  return Object.fromEntries(entries);
}

export function parseUsageReport(value: unknown): TokenUsageReport {
  const report = object(value);
  if (!Array.isArray(report.records) || !report.records.length) {
    throw new TaskboardError("INVALID_INPUT", "Supply token usage records.");
  }
  const records = report.records.map(parseTokenUsage);
  if (new Set(records.map(usageKey)).size !== records.length) {
    throw new TaskboardError("INVALID_INPUT", "Duplicate token usage record.");
  }
  const role = report.role === undefined ? undefined : member(report.role, taskUsageRoles, "role");
  let reviewTiming: ReviewTiming | undefined;
  if (report.reviewTiming !== undefined) {
    if (role !== "reviewer") throw new TaskboardError("INVALID_INPUT", "Review timing requires the reviewer role.");
    const timing = object(report.reviewTiming);
    reviewTiming = {
      submissionSequence: number(timing.submissionSequence, "submissionSequence"),
      startedAtMs: number(timing.startedAtMs, "startedAtMs", 0),
      durationMs: number(timing.durationMs, "durationMs", 0),
    };
    if (timing.decisionTiming !== undefined) {
      const decision = object(timing.decisionTiming);
      reviewTiming.decisionTiming = {
        lockWaitMs: number(decision.lockWaitMs, "lockWaitMs", 0),
        verificationMs: number(decision.verificationMs, "verificationMs", 0),
      };
    }
  }
  return { id: text(report.id, "id", true), sequence: number(report.sequence, "sequence", 0), records,
    ...(role ? { role } : {}), ...(reviewTiming ? { reviewTiming } : {}) };
}

export class TokenUsageTotals {
  private readonly models = new Map<string | null, ModelTokenUsage>();

  add(entry: ModelTokenUsage) {
    let total = this.models.get(entry.model);
    if (!total) {
      total = { ...emptyTokenCounts(), model: entry.model, incomplete: false };
      this.models.set(entry.model, total);
    }
    total.incomplete ||= entry.incomplete;
    if (entry.conflict) total.conflict = true;
    for (const key of tokenFields) {
      if (entry[key] === null) continue;
      total[key] = number((total[key] ?? 0) + entry[key], key, 0);
    }
  }

  byModel(): ModelTokenUsage[] {
    return [...this.models.values()];
  }
}

export function totalTokenUsage(records: ModelTokenUsage[]): ModelTokenUsage[] {
  const totals = new TokenUsageTotals();
  for (const record of records) {
    totals.add(record);
  }
  return totals.byModel();
}

function hasConflictingCounts(measurements: PositionedMeasurement[]): boolean {
  return tokenFields.some(key => {
    let known: number | undefined;
    let varied = false;
    for (const { preferred, position } of measurements) {
      const first = position[2];
      const counts = [preferred[key], first?.counts[key] ?? null, ...(first?.evidence?.[key] ?? [])]
        .filter(count => count !== null);
      const current = counts[0];
      if (current === undefined) continue;
      if (known !== undefined && (varied || counts.some(count => count !== known))) return true;
      known = current;
      varied = counts.some(count => count !== current);
    }
    return false;
  });
}

function retainMeasurementEvidence(first: FirstMeasurement, previous: TokenUsageRecord): CountEvidence | undefined {
  const evidence: CountEvidence = { ...first.evidence };
  for (const field of tokenFields) {
    const count = previous[field];
    if (count === null || count === first.counts[field]) continue;
    const alternatives = evidence[field] ?? [];
    // Two distinct values establish a disagreement with any known value in another package.
    const limit = first.counts[field] === null ? 2 : 1;
    if (alternatives.length < limit && !alternatives.includes(count)) {
      evidence[field] = [...alternatives, count];
    }
  }
  return Object.keys(evidence).length ? evidence : undefined;
}

export function selectTaskUsage(usage?: TaskUsageSource): {
  role: TaskUsageRole | "unattributed";
  record: SelectedRecord;
  selectedReport: TokenUsageReport;
  selectedSequence: number;
  measurements: PositionedMeasurement[];
}[] {
  const groups = new Map<string, PositionedMeasurement[]>();
  for (const [index, report] of (usage?.reports ?? []).entries()) {
    for (const record of report.records) {
      const key = JSON.stringify([report.role, record.threadId, record.turnId, record.model]);
      const group = groups.get(key) ?? [];
      if (!group.length) groups.set(key, group);
      const position: SavedPosition = usage?.measurementOrder?.[measurementKey(report, record)] ?? [index, 0];
      const stronger = position[2]?.stronger;
      group.push({
        report, record, position,
        preferred: stronger?.record ?? record,
        preferredSequence: stronger?.sequence ?? report.sequence,
      });
    }
  }
  return [...groups.values()].map(group => {
    if (group.length === 1) {
      const { report, preferred, preferredSequence } = group[0];
      return { role: report.role ?? "unattributed", record: preferred, selectedReport: report,
        selectedSequence: preferredSequence, measurements: group };
    }
    group.sort((a, b) => a.position[0] - b.position[0] || a.position[1] - b.position[1]);
    const first = group.find(({ preferred, position }) => hasTokenCounts(position[2]?.counts ?? preferred)) ?? group[0];
    const full = group.filter(({ preferred }) => !preferred.incomplete);
    const confirmed = full.filter(({ preferred }) => preferred.dailyTerminal);
    const comparable = confirmed.length ? confirmed : group;
    const conflict = hasConflictingCounts(comparable);
    let selected = confirmed[0] ?? full[0] ?? first;
    if (!full.length && !conflict) {
      const coverage = (record: TokenUsageRecord) => tokenFields.filter(key => record[key] !== null).length;
      // Use a real snapshot with more known counters, never a union of fields.
      for (const entry of group) {
        if (coverage(entry.preferred) > coverage(selected.preferred)) selected = entry;
      }
    }
    const firstMeasurement = conflict ? selected.position[2] : undefined;
    const record: SelectedRecord = conflict ? { ...selected.preferred, ...firstMeasurement?.counts, conflict: true } : selected.preferred;
    return {
      role: selected.report.role ?? "unattributed",
      record,
      selectedReport: selected.report,
      selectedSequence: firstMeasurement?.sequence ?? selected.preferredSequence,
      measurements: group,
    };
  });
}

export function taskUsageByModel(usage: TaskUsageSource) {
  return totalTokenUsage(selectTaskUsage(usage).map(entry => entry.record));
}

export const maxTokenUsageBatch = 16;

export function recordTokenUsageInput(task: Task, input: Record<string, unknown>): Task {
  if ("id" in input || !("reports" in input)) return recordTokenUsage(task, input);
  if (!Array.isArray(input.reports) || !input.reports.length || input.reports.length > maxTokenUsageBatch) {
    throw new TaskboardError("INVALID_INPUT", `Supply between 1 and ${maxTokenUsageBatch} token usage reports.`);
  }
  for (const report of input.reports) task = recordTokenUsage(task, object(report));
  return task;
}

export function recordTokenUsage(task: Task, input: Record<string, unknown>): Task {
  const report = parseUsageReport(input);
  if (report.reviewTiming) {
    const submission = task.history[report.reviewTiming.submissionSequence - 1];
    if (submission?.action !== "submit" || submission.to !== "review") {
      throw new TaskboardError("INVALID_INPUT", "Review timing requires a recorded submission.");
    }
  }
  const reports = new Map((task.tokenUsage?.reports ?? []).map(entry => [entry.id, entry]));
  // Retrying a write or delivering an older snapshot cannot count it twice.
  const previous = reports.get(report.id);
  if (previous && previous.sequence >= report.sequence) return task;
  const measurementOrder = { ...task.tokenUsage?.measurementOrder };
  if (previous) {
    // A later snapshot can add a turn, supply its first count, or reach a higher measurement tier.
    // Place those records after all reports already saved and before any future report.
    const reportIndex = reports.size - 1;
    const update = 1 + Object.values(measurementOrder).reduce((latest, [index, order]) =>
      index === reportIndex ? Math.max(latest, order) : latest, 0);
    const previousRecords = new Map(previous.records.map(record => [usageKey(record), record]));
    const originalIndex = [...reports.keys()].indexOf(report.id);
    for (const record of report.records) {
      const key = usageKey(record);
      const earlier = previousRecords.get(key);
      const positionKey = measurementKey(report, record);
      const position = measurementOrder[positionKey] ?? [originalIndex, 0];
      const first = position[2];
      const preferred = first?.stronger?.record ?? earlier;
      const firstCount = preferred && !first && !hasTokenCounts(preferred) && hasTokenCounts(record);
      if (!preferred || report.role !== previous.role || firstCount ||
          measurementPriority(preferred) < measurementPriority(record)) {
        measurementOrder[positionKey] = [reportIndex, update];
      } else if (measurementPriority(preferred) > measurementPriority(record)) {
        if (!first?.stronger) {
          measurementOrder[positionKey] = [position[0], position[1], {
            ...(first ?? { sequence: previous.sequence, counts: tokenCounts(preferred) }),
            stronger: { sequence: previous.sequence, record: preferred },
          }];
        }
      } else {
        // Keep the first counters for conflict resolution. An empty checkpoint
        // carries no measurement, and the latest report remains available as received.
        const changed = tokenFields.some(field => preferred[field] !== record[field]);
        const initial = first ?? (changed && hasTokenCounts(preferred)
          ? { sequence: previous.sequence, counts: tokenCounts(preferred) }
          : undefined);
        if (initial && (changed || first?.stronger)) {
          const evidence = retainMeasurementEvidence(initial, preferred);
          measurementOrder[positionKey] = [position[0], position[1], {
            sequence: initial.sequence,
            counts: initial.counts,
            ...(evidence ? { evidence } : {}),
          }];
        }
      }
      previousRecords.delete(key);
    }
    for (const record of previousRecords.values()) delete measurementOrder[measurementKey(previous, record)];
  }
  reports.set(report.id, report);
  const usage = {
    reports: [...reports.values()],
    ...(Object.keys(measurementOrder).length ? { measurementOrder } : {}),
  };
  // Telemetry does not change the content revision or invalidate a submission preview.
  const updated = { ...task, tokenUsage: { ...usage, byModel: taskUsageByModel(usage) } };
  return report.role ? addTaskCodexThreads(updated, report.records.map(record => record.threadId)) : updated;
}

function reviewMetrics(task: Task, selected: ReturnType<typeof selectTaskUsage>) {
  const attempts = new Map<number, ReviewAttempt[]>();
  const byReport = new Map<TokenUsageReport, ReviewAttempt>();
  for (const report of task.tokenUsage?.reports ?? []) {
    const { reviewTiming } = report;
    if (!reviewTiming) continue;
    const attempt: ReviewAttempt = { ...reviewTiming, records: [] };
    const entries = attempts.get(reviewTiming.submissionSequence) ?? [];
    entries.push(attempt);
    attempts.set(reviewTiming.submissionSequence, entries);
    byReport.set(report, attempt);
  }
  for (const { record, measurements } of selected) {
    const candidates = measurements.flatMap(({ report }) => {
      const attempt = byReport.get(report);
      return attempt ? [attempt] : [];
    });
    if (!candidates.length) continue;
    const terminalTimes = new Set<number>();
    for (const { record, preferred } of measurements) {
      if (record.dailyTerminal && record.completedAt !== undefined) terminalTimes.add(record.completedAt);
      if (preferred.dailyTerminal && preferred.completedAt !== undefined) terminalTimes.add(preferred.completedAt);
    }
    let linked = candidates.length === 1 ? candidates[0] : undefined;
    if (candidates.length > 1) {
      for (const ended of terminalTimes) {
        const matches = candidates.filter(attempt =>
          ended >= attempt.startedAtMs && ended <= attempt.startedAtMs + attempt.durationMs);
        if (matches.length !== 1 || (linked && linked !== matches[0])) {
          linked = undefined;
          break;
        }
        linked = matches[0];
      }
    }
    const attempt = linked ?? candidates.reduce((first, next) => next.startedAtMs < first.startedAtMs ? next : first);
    attempt.records.push(record);
    if (!linked) attempt.tokensAttributionUncertain = true;
  }
  const rounds: { submissionSequence: number; submittedAt: string; submissionToReviewerMs: number | null;
    reviewerAttempts: { durationMs: number; tokens: number | null; tokensIncomplete: boolean;
      tokensConflict?: true; tokensAttributionUncertain?: true; decisionTiming?: ReviewDecisionTiming }[];
    submissionToApprovalMs: number | null; approvalToAcceptanceMs: number | null;
    decision: string | null; decisionActor: string | null; submissionToDecisionMs: number | null }[] = [];
  let current: typeof rounds[number] | undefined;
  for (const [index, event] of task.history.entries()) {
    if (event.action === "submit" && event.to === "review") {
      const submissionSequence = index + 1;
      const runs = (attempts.get(submissionSequence) ?? []).sort((a, b) => a.startedAtMs - b.startedAtMs);
      const untilReviewer = runs.length ? runs[0].startedAtMs - Date.parse(event.at) : null;
      current = { submissionSequence, submittedAt: event.at,
        submissionToReviewerMs: untilReviewer !== null && untilReviewer >= 0 ? untilReviewer : null,
        reviewerAttempts: runs.map(({ durationMs, records, tokensAttributionUncertain, decisionTiming }) => {
          const tokens = summarizeTokenUsage(totalTokenUsage(records));
          return {
            durationMs, tokens: tokens.total, tokensIncomplete: records.length > 0 && tokens.incomplete,
            ...(tokens.conflict ? { tokensConflict: true } : {}),
            ...(tokensAttributionUncertain ? { tokensAttributionUncertain } : {}),
            ...(decisionTiming ? { decisionTiming } : {}),
          };
        }),
        submissionToApprovalMs: null, approvalToAcceptanceMs: null,
        decision: null, decisionActor: null, submissionToDecisionMs: null };
      rounds.push(current);
    } else if (current) {
      const leftReview = event.from === "review" && event.to && event.to !== "review";
      const elapsed = Date.parse(event.at) - Date.parse(current.submittedAt);
      if (event.action === "review-approve" && event.actor === "reviewer") {
        current.submissionToApprovalMs = elapsed >= 0 ? elapsed : null;
      }
      if (current.decision === null && (event.action === "review-note" || leftReview)) {
        current.decision = event.action;
        current.decisionActor = event.actor;
        current.submissionToDecisionMs = elapsed >= 0 ? elapsed : null;
      }
      if (leftReview) {
        const approval = current.submissionToApprovalMs;
        if (event.action === "accept" && event.to === "done" && approval !== null && elapsed >= approval) {
          current.approvalToAcceptanceMs = elapsed - approval;
        }
        current = undefined;
      }
    }
  }
  return rounds;
}

function timeByStatus(task: Task, accepted: TaskEvent | undefined, now: number) {
  const totals: Partial<Record<TaskState, number>> = {};
  let status: TaskState = "draft";
  let since = Date.parse(task.createdAt);
  for (const event of task.history) {
    if (!event.to || event.to === status) continue;
    const at = Date.parse(event.at);
    if (event.from !== status || !Number.isFinite(since) || !Number.isFinite(at) || at < since) return null;
    totals[status] = (totals[status] ?? 0) + at - since;
    if (event === accepted) return totals;
    status = event.to;
    since = at;
  }
  if (accepted || status !== task.status || status === "done" || status === "cancelled" ||
      !Number.isFinite(now) || !Number.isFinite(since) || now < since) return null;
  totals[status] = (totals[status] ?? 0) + now - since;
  return totals;
}

export function summarizeTokenUsage(models: ModelTokenUsage[]) {
  const counted = models.filter(model => model.totalTokens !== null);
  return {
    total: counted.length ? counted.reduce((sum, model) => sum + model.totalTokens!, 0) : null,
    incomplete: !models.length || models.some(model => model.incomplete || model.totalTokens === null),
    ...(models.some(model => model.conflict) ? { conflict: true as const } : {}),
  };
}

export function taskMetrics(task: Task, now = Date.now()) {
  const accepted = task.history.findLast(event => event.action === "accept" && event.to === "done");
  const firstReady = task.history.find(event => event.to === "ready");
  const readyToAcceptanceMs = accepted && firstReady ? Date.parse(accepted.at) - Date.parse(firstReady.at) : NaN;
  const submissions = task.history.filter(event => event.action === "submit" && event.to === "review").length;
  const timeByStatusMs = timeByStatus(task, accepted, now);
  const returns = task.history.filter(event => event.action === "request-changes");
  const starts = task.history.flatMap(({ at, startTiming }) => startTiming ? [{ at, ...startTiming }] : []);
  const runLogs = task.history.filter(event => event.action === "run-log");
  const durations = runLogs.flatMap(({ durationMs }) => durationMs === undefined ? [] : [durationMs]);
  const selected = selectTaskUsage(task.tokenUsage);
  const byRole: Record<string, ModelTokenUsage[]> = {};
  for (const role of [...taskUsageRoles, "unattributed"] as const) {
    const records = selected.filter(entry => entry.role === role).map(entry => entry.record);
    if (records.length) byRole[role] = totalTokenUsage(records);
  }
  return {
    id: task.id, status: task.status, createdAt: task.createdAt,
    completedAt: accepted?.at ?? null, acceptedBy: accepted?.actor ?? null,
    cycleMs: accepted ? Date.parse(accepted.at) - Date.parse(task.createdAt) : null,
    ...(accepted ? {
      readyToAcceptanceMs: Number.isFinite(readyToAcceptanceMs) && readyToAcceptanceMs >= 0 ? readyToAcceptanceMs : null,
      acceptedOnFirstSubmission: submissions ? submissions === 1 && !returns.length : null,
    } : {}),
    timeByStatusMs,
    ...(timeByStatusMs && !accepted ? { observedAt: new Date(now).toISOString() } : {}),
    submissions,
    returns: returns.length,
    reviewerReturns: returns.filter(event => event.actor === "reviewer").length,
    ...(starts.length ? { starts } : {}),
    ...(runLogs.length ? { executorRuns: {
      recorded: runLogs.length, timed: durations.length,
      durationMs: durations.length ? durations.reduce((total, duration) => total + duration, 0) : null,
    } } : {}),
    reviews: reviewMetrics(task, selected),
    tokens: {
      ...summarizeTokenUsage(totalTokenUsage(selected.map(entry => entry.record))),
      byRole,
    },
  };
}
