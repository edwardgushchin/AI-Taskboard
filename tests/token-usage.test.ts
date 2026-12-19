import { plannedDraft } from "./fixtures/planned-draft.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { CodexTokenUsage } from "../src/desktop/codex-token-usage.ts";
import { recordTokenUsage, taskMetrics, totalTokenUsage } from "../src/cli/token-usage.ts";
import type { TokenUsageRecord, TokenUsageReport } from "../src/cli/token-usage.ts";
import { createTask } from "../src/cli/tasks.ts";
import { initializeBoard, onBoard, sha256, validateCard } from "../src/cli/storage.ts";
import { projectUsage } from "../src/cli/project-usage.ts";
import { managerUsage } from "../src/cli/manager-usage.ts";

const counts = (input: number, output: number, cached = 0, reasoning = 0) => ({
  totalTokens: input + output, inputTokens: input, outputTokens: output,
  cachedInputTokens: cached, cacheWriteInputTokens: 0, reasoningOutputTokens: reasoning,
});
const usage = (collector: CodexTokenUsage, threadId: string, turnId: string, total: object, last: object) =>
  collector.observe({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { total, last } } });

test("task metrics sum time spent in each status across returns and through the current observation", () => {
  const createdAt = "2026-01-01T12:00:00.000Z";
  const task = { ...createTask("T-0001", { actor: "user", title: "Cycle phases" }), createdAt, status: "done" as const };
  task.history = [
    { at: createdAt, action: "create", actor: "manager" },
    { at: "2026-01-01T12:00:01.000Z", action: "approve", actor: "manager", from: "draft", to: "ready" },
    { at: "2026-01-01T12:00:03.000Z", action: "start", actor: "agent", from: "ready", to: "in_progress" },
    { at: "2026-01-01T12:00:04.000Z", action: "coordination", actor: "agent", durationMs: 2000 },
    { at: "2026-01-01T12:00:07.000Z", action: "submit", actor: "agent", from: "in_progress", to: "review" },
    { at: "2026-01-01T12:00:08.000Z", action: "run-log", actor: "agent", durationMs: 3_500 },
    { at: "2026-01-01T12:00:10.000Z", action: "request-changes", actor: "reviewer", from: "review", to: "in_progress" },
    { at: "2026-01-01T12:00:13.000Z", action: "block", actor: "agent", from: "in_progress", to: "blocked" },
    { at: "2026-01-01T12:00:18.000Z", action: "resume", actor: "agent", from: "blocked", to: "in_progress" },
    { at: "2026-01-01T12:00:20.000Z", action: "submit", actor: "agent", from: "in_progress", to: "review" },
    { at: "2026-01-01T12:00:21.000Z", action: "run-log", actor: "agent" },
    { at: "2026-01-01T12:00:22.000Z", action: "accept", actor: "reviewer", from: "review", to: "done" },
    { at: "2026-01-01T12:00:30.000Z", action: "update", actor: "user" },
  ];
  const metrics = taskMetrics(task);
  assert.equal(metrics.cycleMs, 22_000);
  assert.equal(metrics.reviewerReturns, 1);
  assert.deepEqual(metrics.timeByStatusMs, { draft: 1_000, ready: 2_000, in_progress: 9_000, review: 5_000, blocked: 5_000 });
  assert.equal(metrics.observedAt, undefined);
  assert.deepEqual(metrics.executorRuns, { recorded: 2, timed: 1, durationMs: 3_500 });
  const reviewing = { ...task, status: "review" as const, history: task.history.slice(0, -2) };
  const observedAt = "2026-01-01T12:00:25.000Z";
  const pending = taskMetrics(reviewing, Date.parse(observedAt));
  assert.equal(pending.cycleMs, null);
  assert.equal(pending.observedAt, observedAt);
  assert.deepEqual(pending.executorRuns, metrics.executorRuns);
  const legacy = { ...reviewing, history: reviewing.history.filter(event => event.action !== "run-log" || event.durationMs === undefined) };
  assert.deepEqual(taskMetrics(legacy).executorRuns, { recorded: 1, timed: 0, durationMs: null });
  assert.deepEqual(pending.timeByStatusMs, { draft: 1_000, ready: 2_000, in_progress: 9_000, review: 8_000, blocked: 5_000 });
  assert.equal(taskMetrics(reviewing, Date.parse(createdAt)).timeByStatusMs, null);
  assert.equal(taskMetrics({ ...reviewing, status: "cancelled", history: [...reviewing.history,
    { at: observedAt, action: "cancel", actor: "manager", from: "review", to: "cancelled" }] }).timeByStatusMs, null);
  const mixedReturns = taskMetrics({ ...task, history: [...task.history,
    { at: "2026-01-01T12:00:21.000Z", action: "request-changes", actor: "manager" }] });
  assert.equal(mixedReturns.returns, 2);
  assert.equal(mixedReturns.reviewerReturns, 1);
  assert.equal(taskMetrics({ ...task, history: task.history.filter(event => event.action !== "start") }).timeByStatusMs, null);
});

test("review timings follow the submission across revisions and resubmissions", () => {
  const task = createTask("T-0001", { actor: "user", title: "Review history" });
  const submitted = "2026-01-01T12:00:00.000Z";
  task.history.push(
    { at: submitted, action: "submit", actor: "agent", from: "in_progress", to: "review" },
    { at: "2026-01-01T12:00:04.000Z", action: "update", actor: "user" },
    { at: "2026-01-01T12:00:10.000Z", action: "request-changes", actor: "reviewer", from: "review", to: "in_progress" },
    { at: "2026-01-01T12:01:00.000Z", action: "submit", actor: "agent", from: "in_progress", to: "review" },
  );
  const records = [{ ...counts(100, 20), threadId: "review", turnId: "turn", model: "model-a", incomplete: false }];
  const report: TokenUsageReport = { id: "retry", role: "reviewer", sequence: 1, records,
    reviewTiming: { submissionSequence: 2, startedAtMs: Date.parse(submitted) + 5_000, durationMs: 3_000 } };
  const saved = recordTokenUsage(recordTokenUsage(task, report), { ...report, id: "first", reviewTiming: {
    submissionSequence: 2, startedAtMs: Date.parse(submitted) + 1_000, durationMs: 2_000,
  } });
  assert.deepEqual(taskMetrics(saved).reviews, [{
    submissionSequence: 2, submittedAt: submitted, submissionToReviewerMs: 1_000,
    reviewerAttempts: [
      { durationMs: 2_000, tokens: 120, tokensIncomplete: false, tokensAttributionUncertain: true },
      { durationMs: 3_000, tokens: null, tokensIncomplete: false },
    ],
    submissionToApprovalMs: null, approvalToAcceptanceMs: null,
    decision: "request-changes", decisionActor: "reviewer", submissionToDecisionMs: 10_000,
  }, {
    submissionSequence: 5, submittedAt: "2026-01-01T12:01:00.000Z", submissionToReviewerMs: null,
    submissionToApprovalMs: null, approvalToAcceptanceMs: null,
    reviewerAttempts: [], decision: null, decisionActor: null, submissionToDecisionMs: null,
  }]);
  assert.throws(() => recordTokenUsage(task, { ...report, reviewTiming: { ...report.reviewTiming, submissionSequence: 3 } }), /recorded submission/);
  const completedAt = Date.parse(submitted) + 6_000;
  const linked = recordTokenUsage(saved, {
    ...report,
    sequence: 2,
    records: [{ ...records[0], dailyTerminal: true, completedAt }],
  });
  assert.deepEqual(taskMetrics(linked).reviews[0].reviewerAttempts, [
    { durationMs: 2_000, tokens: null, tokensIncomplete: false },
    { durationMs: 3_000, tokens: 120, tokensIncomplete: false },
  ]);
  assert.equal(linked.tokenUsage?.reports.length, 2);
});

test("review metrics track approval and acceptance even after an earlier review note", () => {
  const task = createTask("T-0001", { actor: "user", title: "Integration delay" });
  task.history.push(
    { at: "2026-01-01T12:00:00.000Z", action: "submit", actor: "agent", from: "in_progress", to: "review" },
    { at: "2026-01-01T12:00:02.000Z", action: "review-note", actor: "reviewer" },
    { at: "2026-01-01T12:00:05.000Z", action: "review-approve", actor: "reviewer" },
  );
  const [pending] = taskMetrics(task).reviews;
  assert.equal(pending.submissionToDecisionMs, 2_000);
  assert.equal(pending.submissionToApprovalMs, 5_000);
  assert.equal(pending.approvalToAcceptanceMs, null);
  task.history.push(
    { at: "2026-01-01T12:00:06.000Z", action: "review-approve", actor: "reviewer" },
    { at: "2026-01-01T12:00:12.000Z", action: "accept", actor: "manager", from: "review", to: "done" },
  );
  const [accepted] = taskMetrics(task).reviews;
  assert.equal(accepted.decision, "review-note");
  assert.equal(accepted.submissionToApprovalMs, 6_000);
  assert.equal(accepted.approvalToAcceptanceMs, 6_000);
});

test("task usage keeps one measurement per role, model and provider turn", () => {
  const record = {
    ...counts(100, 20, 50, 10),
    model: "model-a",
    threadId: "root",
    turnId: "turn",
    incomplete: false,
  };
  const first = { ...record, outputTokens: null, reasoningOutputTokens: null, incomplete: true };
  const second = { ...record, inputTokens: 90, cachedInputTokens: null, incomplete: true };
  let task = createTask("T-0001", { actor: "user", title: "Repeated turn" });
  const save = (id: string, measurement: TokenUsageRecord = record, role: TokenUsageReport["role"] = "executor") => {
    task = recordTokenUsage(task, { id, sequence: 1, role, records: [measurement] });
  };
  save("first", first);
  save("second", second);
  save("redelivery", second);
  let [model] = taskMetrics(task).tokens.byRole.executor;
  assert.equal(model.totalTokens, 120);
  assert.equal(model.inputTokens, 100);
  assert.equal(model.outputTokens, null);
  assert.equal(model.conflict, true);
  save("full");
  save("different-full", { ...record, ...counts(130, 20) });
  [model] = taskMetrics(task).tokens.byRole.executor;
  assert.equal(model.totalTokens, 120);
  assert.equal(model.incomplete, false);
  assert.equal(model.conflict, true);
  save("confirmed", { ...record, ...counts(140, 20), dailyTerminal: true });
  save("late-partial", first);
  [model] = taskMetrics(task).tokens.byRole.executor;
  assert.equal(model.totalTokens, 160);
  assert.equal(model.conflict, undefined);
  save("other-role", record, "reviewer");
  save("other-turn", { ...record, turnId: "next" });
  save("other-model", { ...record, model: "model-b" });
  save("other-thread", { ...record, threadId: "child" });
  assert.equal(taskMetrics(task).tokens.total, 640);
  assert.equal(task.tokenUsage?.reports.length, 11);
});

test("compatible partial reports prefer the most complete snapshot and retain unknown counters", () => {
  const task = createTask("T-0001", { actor: "user", title: "Supplemented partial" });
  const first = {
    ...counts(100, 10),
    model: "model-a",
    threadId: "root",
    turnId: "turn",
    outputTokens: null,
    reasoningOutputTokens: null,
    cachedInputTokens: null,
    incomplete: true,
  };
  const base = recordTokenUsage(task, { id: "initial", sequence: 1, records: [first] });
  const supplemented = { ...first, outputTokens: 10, reasoningOutputTokens: 2 };
  const next = recordTokenUsage(base, { id: "next", sequence: 1, records: [supplemented] });
  const result = recordTokenUsage(next, {
    id: "cache-only",
    sequence: 1,
    records: [{ ...first, cachedInputTokens: 20 }],
  });
  const [byModel] = result.tokenUsage!.byModel;
  assert.equal(byModel.outputTokens, 10);
  assert.equal(byModel.reasoningOutputTokens, 2);
  assert.equal(byModel.cachedInputTokens, null);
  assert.equal(byModel.incomplete, true);
  assert.equal(byModel.conflict, undefined);
});

test("first saved measurement follows the turn in a growing report, across storage reads", () => {
  const partial: TokenUsageRecord = {
    ...counts(100, 20),
    threadId: "root",
    turnId: "turn",
    model: "model-a",
    outputTokens: null,
    reasoningOutputTokens: null,
    incomplete: true,
  };
  let task = createTask("T-0001", { actor: "user", title: "Growing report" });
  const save = (id: string, sequence: number, records: TokenUsageRecord[]) => {
    task = recordTokenUsage(task, { id, sequence, role: "executor", records });
    task = validateCard(JSON.parse(JSON.stringify(task)), task.id);
  };
  const earlierTurn = { ...partial, turnId: "earlier", model: "model-b" };
  const latePartial = { ...partial, inputTokens: 90, totalTokens: 110 };
  save("old-package", 1, [earlierTurn]);
  save("first-turn-measurement", 1, [partial]);
  save("old-package", 2, [latePartial, earlierTurn]);
  save("old-package", 3, [earlierTurn, latePartial]);
  save("redelivery", 1, [latePartial]);
  const measurement = () => taskMetrics(task).tokens.byRole.executor.find(model => model.model === "model-a");
  assert.equal(measurement()?.totalTokens, 120);
  assert.equal(measurement()?.outputTokens, null);
  assert.equal(measurement()?.conflict, true);
  const positions = task.tokenUsage!.measurementOrder!;
  const [lateKey] = Object.keys(positions);
  for (const invalid of ["2x", "0x2", 0.5, 999]) {
    const corrupt = structuredClone(task);
    Object.assign(corrupt.tokenUsage!.measurementOrder!, { [lateKey]: [invalid, 1] });
    assert.throws(() => validateCard(corrupt, task.id), /Invalid token usage/);
  }
  assert.equal(validateCard(task, task.id).tokenUsage!.byModel.find(model => model.model === "model-a")?.totalTokens, 120);
  save("redelivery", 2, [{ ...latePartial, ...counts(110, 20), incomplete: false }]);
  save("old-package", 4, [earlierTurn, { ...latePartial, ...counts(150, 20), incomplete: false }]);
  assert.equal(measurement()?.totalTokens, 130);
  save("old-package", 5, [earlierTurn, { ...latePartial, ...counts(150, 20), incomplete: false, dailyTerminal: true }]);
  assert.equal(measurement()?.totalTokens, 170);
  assert.equal(measurement()?.conflict, undefined);
});

test("a higher sequence replay preserves the first conflicting measurement at the same priority", () => {
  for (const variant of ["partial", "full", "confirmed"] as const) {
    const record: TokenUsageRecord = {
      ...counts(100, 20),
      threadId: "root",
      turnId: "turn",
      model: "model-a",
      incomplete: variant === "partial",
      ...(variant === "confirmed" ? { dailyTerminal: true } : {}),
    };
    let task = createTask("T-0001", { actor: "user", title: "Replay into the first report" });
    const save = (id: string, sequence: number, measurement: TokenUsageRecord) => {
      task = recordTokenUsage(task, { id, sequence, role: "executor", records: [measurement] });
      task = validateCard(JSON.parse(JSON.stringify(task)), task.id);
    };
    const other = { ...record, ...counts(90, 20) };
    save("first", 1, record);
    save("other", 1, other);
    const expected = taskMetrics(task).tokens;
    assert.equal(expected.total, 120, variant);
    assert.equal(expected.conflict, true, variant);
    save("first", 2, other);
    save("first", 3, other);
    assert.deepEqual(taskMetrics(task).tokens, expected, variant);
    assert.deepEqual(task.tokenUsage?.byModel, expected.byRole.executor, variant);
    assert.equal(task.tokenUsage?.reports[0].records[0].inputTokens, 90, variant);
    assert.equal(task.tokenUsage?.reports[0].sequence, 3, variant);
  }
});

test("a replay keeps conflict with a measurement first supplied by enrichment", () => {
  const first = {
    ...counts(100, 20),
    threadId: "root", turnId: "turn", model: "model-a", incomplete: true,
  };
  const other = { ...first, ...counts(90, 20) };
  const pending = { ...other, totalTokens: null, inputTokens: null };
  let task = createTask("T-0001", { actor: "user", title: "Enriched conflicting report" });
  const save = (id: string, sequence: number, record: TokenUsageRecord) => {
    task = recordTokenUsage(task, { id, sequence, role: "executor", records: [record] });
    task = validateCard(JSON.parse(JSON.stringify(task)), task.id);
  };
  save("first", 1, first);
  save("other", 1, pending);
  assert.equal(taskMetrics(task).tokens.conflict, undefined);
  save("other", 2, other);
  const expected = taskMetrics(task).tokens;
  assert.equal(expected.byRole.executor[0].inputTokens, 100);
  assert.equal(expected.conflict, true);
  save("first", 2, other);
  save("first", 3, other);
  assert.deepEqual(taskMetrics(task).tokens, expected);
});

test("replaying either enriched report preserves the first partial counts and conflict", () => {
  for (const replayInto of ["first", "other"]) {
    const first: TokenUsageRecord = {
      ...counts(100, 20),
      threadId: "root",
      turnId: "turn",
      model: "model-a",
      incomplete: true,
      totalTokens: null,
    };
    const enriched = { ...first, totalTokens: 120 };
    const other = { ...first, inputTokens: null };
    const conflicting = { ...other, inputTokens: 90, totalTokens: 110 };
    let task = createTask("T-0001", { actor: "user", title: "Enriched reports replay in both directions" });
    const save = (id: string, sequence: number, record: TokenUsageRecord) => {
      task = recordTokenUsage(task, { id, sequence, role: "executor", records: [record] });
      task = validateCard(JSON.parse(JSON.stringify(task)), task.id);
    };
    save("first", 1, first);
    save("first", 2, enriched);
    save("other", 1, other);
    save("other", 2, conflicting);
    const expected = taskMetrics(task).tokens;
    assert.equal(expected.total, null);
    assert.equal(expected.byRole.executor[0].inputTokens, 100);
    assert.equal(expected.conflict, true);

    const replay = replayInto === "first" ? conflicting : enriched;
    save(replayInto, 3, replay);
    save(replayInto, 4, replay);
    assert.deepEqual(taskMetrics(task).tokens, expected, replayInto);
    const raw = task.tokenUsage?.reports.find(report => report.id === replayInto);
    assert.equal(raw?.records[0].inputTokens, replay.inputTokens);

    save("terminal", 1, { ...enriched, incomplete: false, dailyTerminal: true });
    const resolved = taskMetrics(task).tokens;
    assert.equal(resolved.total, 120, replayInto);
    assert.equal(resolved.conflict, undefined, replayInto);
  }
});

test("a checkpoint takes its place when it first records a token count", () => {
  const checkpoint: TokenUsageRecord = {
    threadId: "root",
    turnId: "turn",
    model: "model-a",
    incomplete: true,
    totalTokens: null,
    inputTokens: null,
    cachedInputTokens: null,
    cacheWriteInputTokens: null,
    outputTokens: null,
    reasoningOutputTokens: null,
  };
  for (const firstInput of [100, 0]) {
    let task = createTask("T-0001", { actor: "user", title: "Checkpoint before first known count" });
    const save = (id: string, sequence: number, inputTokens: number | null) => {
      task = recordTokenUsage(task, {
        id, sequence, role: "executor", records: [{ ...checkpoint, inputTokens }],
      });
      task = validateCard(JSON.parse(JSON.stringify(task)), task.id);
    };
    const measurement = () => taskMetrics(task).tokens.byRole.executor[0];

    save("checkpoint", 1, null);
    save("first-count", 1, firstInput);
    assert.equal(measurement().inputTokens, firstInput);
    assert.equal(measurement().conflict, undefined);

    save("another-count", 1, 80);
    assert.equal(measurement().inputTokens, firstInput);
    assert.equal(measurement().conflict, true);
    save("checkpoint", 2, 90);
    assert.equal(measurement().inputTokens, firstInput);
    assert.equal(measurement().conflict, true);

    save("first-count", 2, 90);
    save("checkpoint", 3, 90);
    assert.equal(measurement().inputTokens, firstInput);
    assert.equal(measurement().conflict, true);
    assert.equal(task.tokenUsage?.reports[0].records[0].inputTokens, 90);
  }
});

test("partial replays preserve a previously saved full measurement and its priority", () => {
  for (const terminal of [false, true]) {
    const complete = {
      ...counts(100, 20),
      threadId: "root", turnId: "turn", model: "model-a", incomplete: false,
      ...(terminal ? { dailyTerminal: true as const, completedAt: 1000 } : {}),
    };
    const pending = { ...complete, totalTokens: 110, inputTokens: 90, outputTokens: null, incomplete: true };
    let task = createTask("T-0001", { actor: "user", title: "Full measurement followed by partial snapshots" });
    const save = (id: string, sequence: number, record: TokenUsageRecord) => {
      task = recordTokenUsage(task, { id, sequence, role: "executor", records: [record] });
      task = validateCard(JSON.parse(JSON.stringify(task)), task.id);
    };
    save("first", 1, complete);
    save("other", 1, pending);
    const expected = taskMetrics(task).tokens;
    save("first", 2, pending);
    save("first", 3, pending);
    assert.deepEqual(taskMetrics(task).tokens, expected);
    assert.deepEqual(task.tokenUsage?.byModel, expected.byRole.executor);
    assert.equal(task.tokenUsage?.reports[0].records[0].incomplete, true);
    save("other", 2, { ...complete, ...counts(90, 20) });
    assert.equal(taskMetrics(task).tokens.total, 120);
    assert.equal(taskMetrics(task).tokens.conflict, true);
  }
});

test("another report's terminal time attributes the selected counters without replacing them", () => {
  let task = createTask("T-0001", { actor: "user", title: "Cross-report time" });
  const startedAtMs = Date.parse("2026-01-01T12:00:00.000Z");
  task.history.push({ at: new Date(startedAtMs).toISOString(), action: "submit", actor: "agent", from: "in_progress", to: "review" });
  const record = {
    ...counts(100, 20),
    threadId: "review",
    turnId: "turn",
    model: "model-a",
    incomplete: true,
  };
  const save = (id: string, offset: number, measurement: TokenUsageRecord, sequence = 1) => {
    task = recordTokenUsage(task, {
      id, sequence, role: "reviewer", records: [measurement],
      reviewTiming: { submissionSequence: 2, startedAtMs: startedAtMs + offset, durationMs: 3_000 },
    });
  };
  const attempts = () => taskMetrics(task).reviews[0].reviewerAttempts;
  save("first", 0, record);
  const later = { ...record, ...counts(200, 20), completedAt: startedAtMs + 5_500 };
  save("later", 5_000, later);
  assert.equal(attempts()[0].tokensAttributionUncertain, true);
  assert.equal(attempts()[0].tokens, 120);
  save("later", 5_000, { ...later, dailyTerminal: true }, 2);
  assert.equal(attempts()[0].tokens, null);
  assert.equal(attempts()[1].tokens, 120);
  assert.equal(attempts()[1].tokensConflict, true);
  assert.equal(attempts()[1].tokensAttributionUncertain, undefined);
  save("first", 0, { ...record, dailyTerminal: true, completedAt: startedAtMs + 1_000 }, 2);
  assert.equal(attempts()[0].tokens, 120);
  assert.equal(attempts()[0].tokensAttributionUncertain, true);
  assert.equal(attempts()[1].tokens, null);
});

test("a slow usage write keeps only the latest pending snapshot", async () => {
  const collector = new CodexTokenUsage();
  collector.track("root", "model", true);
  const release = Promise.withResolvers<void>();
  const writes: TokenUsageReport[] = [];
  const write = async (report: TokenUsageReport) => {
    writes.push(report);
    if (writes.length === 1) await release.promise;
  };
  collector.save(collector.begin("root", "turn"), write);
  await Promise.resolve();
  collector.save(usage(collector, "root", "turn", counts(10, 1), counts(10, 1)), write);
  collector.save(usage(collector, "root", "turn", counts(20, 2), counts(10, 1)), write);
  const final = collector.finish()!;
  const flushed = collector.save(final, write);
  assert.equal(writes.length, 1);
  release.resolve();
  await flushed;
  assert.equal(writes.length, 2);
  assert.equal(writes[1], final);
  assert.equal(writes[1].records[0].totalTokens, 22);
});

test("usage checkpoints coalesce notifications and flush the final snapshot immediately", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const collector = new CodexTokenUsage();
  collector.track("root", "model", true);
  const writes: TokenUsageReport[] = [];
  const write = async (report: TokenUsageReport) => { writes.push(report); };
  await collector.save(collector.begin("root", "turn"), write);

  collector.queue(usage(collector, "root", "turn", counts(10, 1), counts(10, 1)), write);
  t.mock.timers.tick(4_000);
  collector.queue(usage(collector, "root", "turn", counts(20, 2), counts(10, 1)), write);
  assert.equal(writes.length, 1);
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].records[0].totalTokens, 22);

  collector.queue(usage(collector, "root", "turn", counts(30, 3), counts(10, 1)), write);
  await collector.save(collector.finish(true), write);
  assert.equal(writes.length, 3);
  assert.equal(writes[2].records[0].totalTokens, 33);
  assert.equal(writes[2].records[0].incomplete, true);
  t.mock.timers.tick(5_000);
  await Promise.resolve();
  assert.equal(writes.length, 3);
});

test("thread deltas exclude resumed history and duplicates, sum models, children, and reroutes", () => {
  const collector = new CodexTokenUsage();
  collector.track("root", "model-a", true);
  assert.equal(usage(collector, "root", "old", counts(900, 90), counts(900, 90)), undefined);
  collector.begin("root", "turn-1");
  usage(collector, "root", "turn-1", counts(1000, 110, 50, 10), counts(100, 20, 50, 10));
  assert.equal(usage(collector, "root", "turn-1", counts(1000, 110, 50, 10), counts(100, 20, 50, 10)), undefined);
  usage(collector, "root", "turn-1", counts(1200, 150, 150, 30), counts(200, 40, 100, 20));
  collector.observe({ method: "thread/started", params: { thread: { id: "child", parentThreadId: "root", model: "model-b" } } });
  collector.observe({ method: "turn/started", params: { threadId: "child", turn: { id: "child-turn" } } });
  usage(collector, "child", "child-turn", counts(30, 10, 5, 2), counts(30, 10, 5, 2));
  collector.observe({ method: "thread/started", params: { thread: { id: "nested", parentThreadId: "child", model: "model-a" } } });
  usage(collector, "nested", "nested-turn", counts(10, 5), counts(10, 5));
  assert.equal(usage(collector, "unrelated", "turn-1", counts(999, 999), counts(999, 999)), undefined);
  collector.observe({ method: "model/rerouted", params: { threadId: "root", toModel: "model-b" } });
  usage(collector, "root", "turn-1", counts(1220, 160, 155, 35), counts(20, 10, 5, 5));
  const report = collector.finish()!;
  const byModel = totalTokenUsage(report.records);
  assert.deepEqual(byModel, [
    { ...counts(310, 65, 150, 30), model: "model-a", incomplete: false },
    { ...counts(50, 20, 10, 7), model: "model-b", incomplete: false },
  ]);
  assert.equal(byModel[0].totalTokens, 375); // Cache and reasoning subsets are not charged twice.
  const resumed = new CodexTokenUsage();
  resumed.track("root", "model-a", true);
  resumed.begin("root", "turn-2");
  usage(resumed, "root", "turn-2", counts(1250, 170, 155, 35), counts(30, 10));
  let task = recordTokenUsage(createTask("T-0001", { actor: "user", title: "Usage" }), report);
  task = recordTokenUsage(task, resumed.finish()!);
  assert.equal(task.tokenUsage!.byModel[0].totalTokens, 415);
});

test("missing usage, partial counters, failed retries and silent children remain incomplete", () => {
  const collector = new CodexTokenUsage();
  collector.track("root", "model-a", true);
  collector.begin("root", "turn-1");
  collector.observe({ method: "item/completed", params: { threadId: "root", item: {
    type: "subAgentActivity", kind: "started", agentThreadId: "silent", model: "model-b",
  } } });
  collector.observe({ method: "item/completed", params: { threadId: "root", item: {
    type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["unknown-model"],
  } } });
  const report = collector.finish()!;
  assert.ok(report.records.every(record => record.incomplete && record.totalTokens === null));
  assert.deepEqual(report.records.map(record => record.model), ["model-a", "model-b", null]);
  const partial = { ...counts(100, 20), cacheWriteInputTokens: undefined };
  usage(collector, "root", "turn-1", partial, partial);
  collector.observe({ method: "error", params: { threadId: "root", willRetry: true } });
  usage(collector, "root", "turn-1", counts(130, 25), counts(30, 5));
  let root = collector.finish()!.records.find(record => record.threadId === "root")!;
  assert.equal(root.totalTokens, 155);
  assert.equal(root.incomplete, true);
  usage(collector, "root", "turn-1", counts(1, 1), counts(1, 1)); // Counter reset is not negative consumption.
  root = collector.finish()!.records.find(record => record.threadId === "root")!;
  assert.equal(root.totalTokens, 155);
  assert.equal(root.incomplete, true);
});

test("turn changes retain the thread baseline and a route before usage leaves one model", () => {
  const collector = new CodexTokenUsage();
  collector.track("root", "requested", true);
  assert.equal(collector.observe({ method: "thread/settings/updated", params: { threadId: "root", threadSettings: { model: "requested" } } }), undefined);
  collector.begin("root", "turn-1");
  collector.observe({ method: "model/rerouted", params: { threadId: "root", toModel: "actual" } });
  usage(collector, "root", "turn-1", counts(100, 20), counts(100, 20));
  collector.begin("root", "turn-2");
  usage(collector, "root", "turn-2", counts(130, 25), counts(30, 5));
  assert.deepEqual(totalTokenUsage(collector.finish()!.records), [{ ...counts(130, 25), model: "actual", incomplete: false }]);
});

function usageBoard(t: TestContext) {
  const temp = realpathSync(tmpdir());
  const root = mkdtempSync(join(temp, "ai-taskboard-usage-"));
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: temp };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = (args: string[], input?: unknown, error?: string) => {
    const reply = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli/main.ts", "--project", root, "--json",
      ...args, ...(input === undefined ? [] : ["--stdin"])], { env, input: JSON.stringify(input), encoding: "utf8", windowsHide: true });
    const result = JSON.parse(reply.stdout);
    assert.equal(result.ok, !error, reply.stdout + reply.stderr);
    if (error) assert.equal(result.error.code, error);
    return result.data;
  };
  assert.equal(cli(["init"]).project, root);
  return { cli, root };
}

test("unrelated damaged usage cannot stop drafts or cause a second dispatch after restart", t => {
  const { cli, root } = usageBoard(t);
  const other = cli(["create"], plannedDraft({ title: "Telemetry" }));
  const draft = cli(["create"], plannedDraft({ title: "Review", dependencies: [other.id] }));
  const path = join(root, ".tasks", "tasks", other.id + ".json");
  const original = readFileSync(path, "utf8");
  const damaged = JSON.parse(original);
  damaged.tokenUsage = { reports: [{ id: "broken", sequence: 1, records: [] }], byModel: [] };
  const bytes = JSON.stringify(damaged);
  writeFileSync(path, bytes);
  const reason = "Invalid token usage for " + other.id + ".";
  assert.deepEqual(cli(["doctor"]).issues, [{ id: other.id, problem: reason }]);
  cli(["show", other.id], undefined, "CORRUPT_STORAGE");
  assert.equal(cli(["show", other.id, "--compact"]).title, other.title);
  assert.equal(cli(["list"]).tasks.length, 2);
  const queued = () => cli(["list", "--compact"]).tasks.find((task: { id: string }) => task.id === draft.id);
  assert.deepEqual(queued().draftDiscussion, { phase: "queued" });
  const command = ["draft-discussion", draft.id];
  const start = { revision: cli(["show", draft.id]).revision, phase: "running", checkpoints: true };
  const running = cli(command, start);
  const retry = cli(command, { revision: running.revision, phase: "failed", reason });
  assert.deepEqual(retry.draftDiscussion, { phase: "queued", usageRecovery: true });
  assert.equal(retry.awaitingOwnerAnswer === true, false);
  assert.equal(readFileSync(path, "utf8"), bytes);
  damaged.history.push({ action: "comment", durationMs: -1 });
  writeFileSync(path, JSON.stringify(damaged));
  cli(["list", "--compact"], undefined, "CORRUPT_STORAGE");
  writeFileSync(path, original);

  // A previous installation persisted this failure without a request.
  const draftPath = join(root, ".tasks", "tasks", draft.id + ".json");
  const old = JSON.parse(readFileSync(draftPath, "utf8"));
  old.draftDiscussion = { phase: "failed", reason };
  old.history.at(-1).action = "draft-discussion-failed";
  writeFileSync(draftPath, JSON.stringify(old));
  assert.deepEqual(queued().draftDiscussion, { phase: "queued", usageRecovery: true });
  const claim = { ...start, revision: queued().revision };
  const resumed = cli(command, claim);
  cli(command, claim, "REVISION_CONFLICT");
  cli(["approve", draft.id], { revision: resumed.revision }, "DRAFT_DISCUSSION_REQUIRED");
  const request = {
    threadId: "00000000-0000-4000-8000-000000000001",
    clientId: "00000000-0000-4000-8000-000000000002",
    model: "fixture",
    effort: "low",
  };
  const sent = cli(command, {
    revision: resumed.revision, request,
    snapshot: { prompt: "Review", files: [], images: [] },
  });
  const check = cli(command, { revision: sent.revision, phase: "failed", reason });
  assert.equal(check.draftDiscussion.phase, "recovering");
  assert.equal(queued().draftDiscussion.request.clientId, request.clientId);
  cli(command, { ...claim, revision: check.revision }, "CHAT_CHANGED");
});

test("CLI persists idempotent reports per task, validates counters and preserves them through archive", t => {
  const { cli, root } = usageBoard(t);
  assert.deepEqual(cli(["manager-usage"]), { reports: 0, total: null, incomplete: true, byModel: [] });
  assert.equal(cli(["project-usage"]).total, null);
  const first = cli(["create"], plannedDraft({ title: "First task" }));
  const second = cli(["create"], plannedDraft({ title: "Other task" }));
  const record = { ...counts(100, 20, 50, 10), threadId: "root", turnId: "turn", model: "model-a", incomplete: false };
  const report: TokenUsageReport = { id: "run-1", sequence: 1, records: [record] };
  const manager = { ...report, id: "00000000-0000-0000-0000-000000000001" };
  const saveManager = (value: unknown) => cli(["manager-usage"], value);
  const boardLock = new DatabaseSync(join(root, ".tasks", ".lock.sqlite"));
  try {
    boardLock.exec("BEGIN IMMEDIATE");
    assert.deepEqual(saveManager(manager), { id: manager.id, sequence: 1 });
    saveManager({ ...manager, sequence: 2, records: [{ ...record, ...counts(200, 30, 80, 15) }] });
    assert.equal(saveManager(manager).sequence, 2);
    saveManager({ ...manager, id: "00000000-0000-0000-0000-000000000002",
      records: [{ ...record, threadId: "child", turnId: "retry", incomplete: true }] });
    assert.deepEqual(cli(["manager-usage"]), { reports: 2, total: 350, incomplete: true,
      byModel: [{ ...counts(300, 50, 130, 25), model: "model-a", incomplete: true }] });
  } finally {
    boardLock.close();
  }
  cli(["manager-usage"], { ...manager, id: "../invalid" }, "INVALID_INPUT");
  const save = (value: unknown) => cli(["token-usage", first.id], value);
  assert.equal(save(report).revision, first.revision);
  const cardPath = join(root, ".tasks", "tasks", first.id + ".json");
  const oldTime = new Date(1_000_000);
  utimesSync(cardPath, oldTime, oldTime);
  const modifiedAt = statSync(cardPath).mtimeMs;
  const receipt = cli(["token-usage", first.id, "--compact"], report);
  assert.equal(receipt.id, first.id);
  assert.equal(receipt.history, undefined);
  assert.equal(receipt.tokenUsage, undefined);
  assert.equal(statSync(cardPath).mtimeMs, modifiedAt);
  save({ ...report, sequence: 0, records: [{ ...record, ...counts(1, 1) }] });
  save({ ...report, sequence: 2, records: [{ ...record, ...counts(200, 30, 80, 15) }] });
  save({ ...report, id: "retry", role: "reviewer", records: [{ ...record, turnId: "retry" }] });
  const current = cli(["show", first.id]);
  assert.deepEqual(current.tokenUsage.byModel, [{ ...counts(300, 50, 130, 25), model: "model-a", incomplete: false }]);
  assert.equal(current.history.length, first.history.length);
  assert.equal(current.updatedAt, first.updatedAt);
  assert.equal(cli(["show", second.id]).tokenUsage, undefined);
  const { observedAt, ...openMetrics } = cli(["metrics", first.id]);
  const draftAge = Date.parse(observedAt) - Date.parse(first.createdAt);
  assert.ok(draftAge >= 0);
  assert.deepEqual(openMetrics, {
    id: first.id, status: "draft", createdAt: first.createdAt, completedAt: null, acceptedBy: null,
    cycleMs: null, timeByStatusMs: { draft: draftAge }, submissions: 0, returns: 0, reviewerReturns: 0, reviews: [],
    tokens: { total: 350, incomplete: false, byRole: {
      reviewer: [{ ...counts(100, 20, 50, 10), model: "model-a", incomplete: false }],
      unattributed: [{ ...counts(200, 30, 80, 15), model: "model-a", incomplete: false }],
    } },
  });
  assert.equal(cli(["metrics", second.id]).tokens.total, null);
  const boardMetrics = cli(["metrics"]);
  assert.equal(new Set(boardMetrics.map((item: { observedAt: string }) => item.observedAt)).size, 1);
  cli(["token-usage", first.id], { ...report, role: "manager" }, "INVALID_INPUT");
  for (const invalid of [{ inputTokens: -1 }, { cachedInputTokens: 101 }, { outputTokens: 1.5 }, { model: "" }, { incomplete: false, totalTokens: null }]) {
    cli(["token-usage", first.id], { ...report, sequence: 3, records: [{ ...record, ...invalid }] }, "INVALID_INPUT");
  }
  assert.deepEqual(cli(["show", first.id]).tokenUsage, current.tokenUsage);
  const corrupt = structuredClone(current);
  corrupt.tokenUsage.byModel[0].totalTokens++;
  assert.deepEqual(validateCard(corrupt, first.id).tokenUsage, current.tokenUsage);
  corrupt.tokenUsage.reports.push(corrupt.tokenUsage.reports[0]);
  assert.throws(() => validateCard(corrupt, first.id), /Invalid token usage/);
  cli(["cancel", first.id], { reason: "Archive check", actor: "user" });
  // A card generated by the previous version stores the sum of both reports.
  const legacy = JSON.parse(readFileSync(cardPath, "utf8"));
  delete legacy.tokenUsage.measurementOrder;
  const duplicate = { ...legacy.tokenUsage.reports[0], id: "legacy-duplicate" };
  legacy.tokenUsage.reports.push(duplicate);
  legacy.tokenUsage.byModel = totalTokenUsage(legacy.tokenUsage.reports.flatMap((entry: TokenUsageReport) => entry.records));
  assert.equal(legacy.tokenUsage.byModel[0].totalTokens, 580);
  const bytes = JSON.stringify(legacy);
  writeFileSync(cardPath, bytes);
  const expectedUsage = { reports: legacy.tokenUsage.reports, byModel: current.tokenUsage.byModel };
  assert.deepEqual(cli(["show", first.id]).tokenUsage, expectedUsage);
  assert.equal(cli(["metrics", first.id]).tokens.total, 350);
  assert.equal(readFileSync(cardPath, "utf8"), bytes);
  cli(["settings"], { archiveAfterDays: 0 });
  cli(["archive", "sweep"]);
  assert.deepEqual(cli(["show", first.id]).tokenUsage, expectedUsage);
  assert.equal(cli(["metrics", first.id]).tokens.total, 350);
  const project = cli(["project-usage"]);
  assert.equal(project.total, 700);
  assert.equal(project.missingTasks, 1);
  assert.equal(project.incomplete, true);
  assert.equal(project.byModel[0].cachedInputTokens, 260);
  assert.equal(project.byModel[0].reasoningOutputTokens, 50);
  assert.equal(project.byRole.manager[0].totalTokens, 350);
  assert.equal(project.byRole.reviewer[0].totalTokens, 120);
  assert.equal(project.byRole.unattributed[0].totalTokens, 230);
  const zero = { ...record, ...counts(0, 0), model: null };
  cli(["token-usage", second.id], { id: "zero", sequence: 1, role: "discussion", records: [zero] });
  cli(["token-usage", second.id], { id: "future", sequence: 1, role: "executor",
    records: [{ ...zero, model: "future-model", ...counts(10, 2) }] });
  const refreshed = cli(["project-usage"]);
  assert.equal(refreshed.total, 712);
  assert.equal(refreshed.missingTasks, 0);
  assert.equal(refreshed.byModel.find((m: { model: string | null }) => m.model === null).totalTokens, 0);
  assert.equal(refreshed.byRole.executor[0].model, "future-model");
});


test("project totals distinguish zero from missing and partial records on closed tasks", t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ai-taskboard-project-usage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  assert.equal(projectUsage(location).total, null);
  const zero = { ...counts(0, 0), threadId: "zero", turnId: "zero", model: null, incomplete: false };
  store.create(recordTokenUsage({ ...createTask("T-0001", { actor: "user", title: "Completed zero" }), status: "done" },
    { id: "zero", sequence: 1, role: "executor", records: [zero] }));
  managerUsage(location.directory, { id: "00000000-0000-0000-0000-000000000001", sequence: 1, records: [zero] });
  const complete = projectUsage(location);
  assert.equal(complete.total, 0);
  assert.equal(complete.incomplete, false);
  assert.equal(complete.byRole.executor[0].model, null);
  store.create(recordTokenUsage({ ...createTask("T-0002", { actor: "user", title: "Cancelled partial" }), status: "cancelled" },
    { id: "partial", sequence: 1, records: [{ ...zero, model: "future-model", totalTokens: null, inputTokens: 5,
      outputTokens: null, reasoningOutputTokens: null, incomplete: true }] }));
  store.create(createTask("T-0003", { actor: "user", title: "Legacy without reports" }));
  const partial = projectUsage(location);
  assert.equal(partial.total, 0);
  assert.equal(partial.incomplete, true);
  assert.equal(partial.missingTasks, 1);
  assert.equal(partial.tasks, 3);
  assert.equal(partial.byRole.unattributed[0].totalTokens, null);
  assert.equal(partial.byRole.unattributed[0].inputTokens, 5);
  assert.equal(partial.byModel.find(model => model.model === "future-model")?.totalTokens, null);
});

test("waiting for manager usage leaves the card writer lock free", t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ai-taskboard-usage-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  initializeBoard(location, () => {});
  managerUsage(location.directory, { id: "00000000-0000-0000-0000-000000000001", sequence: 1,
    records: [{ ...counts(2, 3), threadId: "manager", turnId: "turn", model: null, incomplete: false }] });
  const managerLockPath = join(location.directory, "manager-usage", ".lock.sqlite");
  const exec = DatabaseSync.prototype.exec;
  let writesWhileReadingUsage = 0;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "BEGIN IMMEDIATE" && this.location() === managerLockPath) {
      onBoard(location, store => { store.create(createTask("T-0001", { actor: "user", title: "Concurrent writer" })); }, 0);
      writesWhileReadingUsage++;
    }
    return exec.call(this, sql);
  });
  const usage = projectUsage(location);
  assert.equal(writesWhileReadingUsage, 1);
  assert.equal(usage.tasks, 0, "the card group uses the earlier consistent snapshot");
  assert.equal(usage.total, 5);
});

test("project usage finishes board recovery and persists the legacy workflow migration", t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ai-taskboard-usage-recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const card = createTask("T-0001", { actor: "user", title: "Legacy workflow" });
  const store = initializeBoard(location, store => {
    store.create(card);
    return store;
  });
  const cardPath = store.cardPath(card.id);
  const plan = { lead: "performance-engineer", skills: ["workflow"], stages: [] };
  writeFileSync(cardPath, JSON.stringify({ ...card, expertTeam: { work: plan } }));
  const indexPath = join(location.directory, "board.json");
  const journalPath = join(location.directory, "test-recovery.json");
  const orphan = join(location.directory, "tasks", "T-0002.json");
  const orphanBytes = Buffer.from(JSON.stringify(createTask("T-0002", { actor: "user", title: "Already removed from index" })));
  writeFileSync(orphan, orphanBytes);
  const recovery = {
    root,
    before: "0".repeat(64),
    after: sha256(readFileSync(indexPath)),
    files: [{ path: "tasks/T-0002.json", sha256: sha256(orphanBytes) }],
  };
  writeFileSync(journalPath, JSON.stringify({ ...recovery, after: "1".repeat(64) }));
  assert.throws(() => projectUsage(location), { code: "RECOVERY_CONFLICT" });
  assert.equal(existsSync(orphan), true);
  assert.deepEqual(JSON.parse(readFileSync(cardPath, "utf8")).expertTeam.work.skills, ["workflow"]);

  writeFileSync(journalPath, JSON.stringify(recovery));
  assert.equal(projectUsage(location).tasks, 1);
  assert.equal(existsSync(orphan), false);
  assert.equal(existsSync(journalPath), false);
  const migrated = JSON.parse(readFileSync(cardPath, "utf8"));
  assert.deepEqual(migrated.expertTeam.work.skills, []);
  assert.equal(migrated.revision, card.revision);
});
