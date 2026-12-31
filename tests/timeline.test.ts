import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCheckLog } from "../src/cli/check-log.ts";
import { checkSettingsKey } from "../src/desktop/project-check-settings.ts";
import { dailySummary } from "../src/cli/daily-summary.ts";
import { DatabaseSync } from "node:sqlite";
import { seedDay } from "./fixtures/daily-summary.ts";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { claimTeamMailNotification, finishTeamMailNotification, sendTeamMessage } from "../src/cli/expert-team.ts";
import { initializeBoard, locateBoard, onBoard } from "../src/cli/storage.ts";
import { recordCheck, recordProvider } from "../src/cli/timeline.ts";
import { LaunchWaits } from "../src/desktop/launch-waits.ts";
import { createAgentSlots } from "../src/desktop/agent-limits.ts";
import { wslCargoWait } from "../src/desktop/project-check-runner.ts";
import {
  beginTurnRecovery, forgetExecutor, registerRuntime, reviewOutcome, runtimeEntries, runtimeTransaction,
} from "../src/desktop/board-runtime.ts";
import { saveIterativeGoal } from "../src/desktop/iterative-goal.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";

const cli = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const secret = "PRIVATE_TOKEN_7910";
const task = "T-0001";

interface Entry {
  id: string;
  source: string;
  event: string;
  at: string;
  task?: string;
  attempt?: string;
  result: string;
  reason?: string;
}

function fixture(t: TestContext) {
  const project = mkdtempSync(join(tmpdir(), "taskboard-timeline-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  initializeBoard(locateBoard(project, true), () => {});
  const board = join(project, ".tasks");
  const db = join(board, "timeline.sqlite");
  function run(args: string[], input?: object, valid = true) {
    const result = spawnSync(process.execPath,
      [cli, "--project", project, "--json", ...args, ...(input ? ["--stdin"] : [])],
      { encoding: "utf8", input: input && JSON.stringify(input), windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(result.status === 0, valid, result.stdout.slice(0, 500) || result.stderr);
    const response = JSON.parse(result.stdout);
    assert.equal(response.ok, valid);
    return response.data;
  }
  function query(id?: string, filter?: object): { events: Entry[]; ranges: object; gaps: unknown[] } {
    const result = run(["timeline", ...(id ? [id] : [])], filter);
    assert.ok(!JSON.stringify(result).includes(secret));
    return result;
  }
  return { project, board, db, run, query };
}

test("review timeline separates submissions and retains the first attempt across restart", t => {
  const { project, board, run, query } = fixture(t);
  run(["create"], plannedDraft({ title: "Review" }));
  const path = join(board, "tasks", task + ".json");
  const card = JSON.parse(readFileSync(path, "utf8"));
  card.history = [1, 2, 3].map(day => ({
    action: "submit", to: "review", actor: "executor", at: "2026-11-0" + day + "T00:00:00.000Z",
  }));
  writeFileSync(path, JSON.stringify(card));
  const current = { id: task, reviewSubmissionSequence: 2 };
  for (let restart = 0; restart < 2; restart++) {
    const waits = new LaunchWaits(project);
    waits.review(current, "queued");
    waits.review(current, "waiting", "queue-paused");
    waits.review(current, "attempt");
    waits.retainReviews(new Set());
  }
  const next = { ...current, reviewSubmissionSequence: 3 };
  const waits = new LaunchWaits(project);
  waits.review(next, "queued");
  waits.review(next, "attempt");
  waits.review(next, "started");
  const rows = query(task).events;
  assert.deepEqual(rows.filter(row => row.event === "submit").map(row => row.reason),
    ["review-wait-unknown", undefined, undefined]);
  assert.deepEqual(rows.filter(row => row.event.startsWith("review-")).map(row => [row.result, row.reason]), [
    ["queued", "submit:2"], ["waiting", "submit:2 queue-paused"], ["attempt", "submit:2"],
    ["queued", "submit:3"], ["attempt", "submit:3"], ["started", "submit:3"],
  ]);
});

test("timeline reads pre-update cards and compressed runs in place, without inventing outcomes", t => {
  const { board, db, run, query } = fixture(t);
  run(["create"], plannedDraft({ title: secret }));
  const path = join(board, "tasks", task + ".json");
  const card = JSON.parse(readFileSync(path, "utf8"));
  card.history = [
    { action: "create", actor: "user", at: "2026-11-27T00:00:00.000Z" },
    { action: "resume", actor: "user", at: "2026-11-28T00:00:00.000Z", reason: secret },
  ];
  writeFileSync(path, JSON.stringify(card));
  const at = "2026-11-29T00:00:00.000Z";
  const attempt = "00000000-0000-0000-0000-000000000001";
  const work = join(board, "stage-run-history", task, "work");
  mkdirSync(work, { recursive: true });
  const item = { at, id: "1", type: "commandExecution", status: "inProgress", title: secret, text: secret };
  writeFileSync(join(work, attempt + ".json.gz"), gzipSync(JSON.stringify([item])));
  writeFileSync(join(work, randomUUID() + ".json"), "{");
  const snapshot = () => readdirSync(board, { recursive: true, encoding: "utf8" })
    .filter(name => statSync(join(board, name)).isFile())
    .map(name => [name, readFileSync(join(board, name)), statSync(join(board, name)).mtimeMs]);
  const before = snapshot();
  const result = query(task);
  assert.deepEqual(result.events.map(entry => [entry.source, entry.at, entry.event, entry.result]), [
    ["history", card.history[0].at, "create", "recorded"],
    ["history", card.history[1].at, "resume", "recorded"],
    ["work", at, "commandExecution", "inProgress"],
  ]);
  assert.equal(result.events.filter(entry => entry.source === "work").length, 1);
  assert.equal(result.events.length, card.history.length + 1);
  assert.ok(result.gaps.includes("work:unavailable"));
  assert.ok(result.gaps.includes("legacy:transitions-not-guaranteed"));
  assert.ok(result.gaps.includes("runtime:unavailable"));
  assert.deepEqual(result.ranges, {
    history: { from: card.history[0].at, to: card.history[1].at },
    work: { from: at, to: at },
  });
  assert.deepEqual(query(undefined, { from: at, to: at }).events, result.events.filter(entry => entry.at === at));
  for (const filter of [{ from: "2026-02-30T00:00:00.000Z" }, { attempt: "../x" }, { to: "1e2" }]) {
    run(["timeline"], filter, false);
  }
  assert.deepEqual(query(undefined, { attempt }).events, result.events.filter(entry => entry.at === at));
  assert.deepEqual(snapshot(), before);
  assert.equal(existsSync(db), false);
  t.diagnostic(JSON.stringify(result));
});

test("timeline joins two shared slot clients, recovery, board changes and archived history", t => {
  const { project, run, query, db } = fixture(t);
  run(["create"], plannedDraft({ title: secret, workingDirectory: project }));
  confirmFixtureDraft(project, task);
  run(["approve", task]);
  onBoard(locateBoard(project), store => {
    sendTeamMessage(store, task, "manager", { text: secret, to: task });
    const { token } = claimTeamMailNotification(store, task, "agent", 0, false, true);
    assert.ok(token);
    finishTeamMailNotification(store, task, "agent", token, "confirmed");
    finishTeamMailNotification(store, task, "agent", token, "confirmed");
    assert.equal(claimTeamMailNotification(store, task, "agent", 0).sequence, null);
  });
  run(["settings"], { archiveAfterDays: 0 });
  saveIterativeGoal(project, { goalId: randomUUID(), questions: [] });
  const first = createAgentSlots(true);
  const second = createAgentSlots(true);
  first.remember(project);
  second.remember(project);
  const release = first.acquire(project, "executor", undefined, task);
  assert.ok(release?.id);
  assert.equal(second.acquire(project, "executor", undefined, task), undefined);
  recordProvider(project, task, release.id, "completed");
  release();
  release();
  const review = second.acquire(project, "reviewer", undefined, "review:" + task);
  assert.ok(review?.id);
  review.run(() => reviewOutcome(project, task, "failed"));
  review();
  for (const status of ["unknown", "interrupted"] as const) {
    const finish = registerRuntime(project, {
      kind: "slot", role: "executor", task, revision: 1, restart: { cwd: secret, threadId: randomUUID() },
    });
    assert.ok(finish);
    if (status === "interrupted") {
      recordProvider(project, task, finish.id, status);
    } else {
      for (let i = 0; i < 20; i++) {
        recordProvider(project, task, finish.id, "running");
      }
    }
    finish(status === "interrupted" ? "reopen" : false);
  }
  assert.ok(runtimeEntries(project).some(entry => entry.kind === "queue" && entry.resumeOnReopen));
  for (const [id, queueId] of [["T-0002", "queue:T-0002"], ["T-0003", randomUUID()]]) {
    const threadId = randomUUID();
    const previous = { threadId, clientId: secret, turnId: secret };
    const stale = { id, revision: 4, status: "in_progress" as const, codexThreadId: threadId };
    runtimeTransaction(project, entries => {
      entries.push({
        id: queueId, kind: "queue", owner: 0, task: id, revision: stale.revision,
        restart: { threadId, cwd: project }, turnRequest: previous, confirmPreviousTurn: true,
      });
    });
    const recover = second.acquire(project, "executor", undefined, id, stale.revision);
    assert.ok(recover?.id);
    assert.ok(beginTurnRecovery(project, recover.id, stale, previous, false));
    recover();
    const byCard = query(id).events.filter(entry => entry.event === "recovery");
    const byAttempt = query(undefined, { attempt: recover.id }).events.filter(entry => entry.event === "recovery");
    assert.deepEqual(byCard.map(entry => entry.attempt), [recover.id]);
    assert.deepEqual(byAttempt, byCard);
  }
  run(["cancel", task], { reason: secret });
  const before = query(task);
  assert.deepEqual(run(["archive", "sweep"]).archived, [task]);
  const after = query(task);
  assert.deepEqual(after, query(task));
  assert.deepEqual(after.events, before.events);
  const { events } = query();
  assert.ok(events.every(entry => entry.source && entry.at && entry.id && entry.result));
  assert.equal(new Set(events.map(entry => entry.id)).size, events.length);
  for (const source of ["history", "runtime", "goal", "settings"]) {
    assert.ok(events.some(entry => entry.source === source), source);
  }
  assert.equal(events.filter(entry => entry.event === "coordination").length, 1);
  assert.deepEqual(events.filter(entry => entry.event === "delivery").map(entry => entry.result), ["confirmed"]);
  assert.equal(events.filter(entry => entry.event === "recovery").length, 2);
  assert.ok(after.events.some(entry => entry.event === "admission" && entry.result === "busy" && entry.reason === "task-busy"));
  for (const status of ["completed", "failed", "unknown", "interrupted"]) {
    const outcome = after.events.find(entry => entry.event === "provider" && entry.result === status);
    assert.ok(outcome?.attempt, status);
    const attempt = after.events.filter(entry => entry.attempt === outcome.attempt);
    assert.equal(attempt.filter(entry => entry.result === "running").length, status === "unknown" ? 1 : 0);
    const entries = attempt.filter(entry => entry.result !== "running");
    assert.deepEqual(entries.map(entry => entry.event), ["request", "admission", "provider", "release", "retry"]);
    assert.equal(entries[1].result, "granted");
    assert.equal(entries[4].result, status === "interrupted" ? "queued" : "none");
    assert.ok(entries[4].reason);
  }
  assert.deepEqual(query(undefined, { attempt: release.id }).events, after.events.filter(e => e.attempt === release.id));
  assert.ok(!readFileSync(db).includes(secret));
  t.diagnostic(JSON.stringify(after.events.filter(entry => entry.attempt === release.id)));
});

test("admission distinguishes obsolete revisions, occupied slots and deferred requests", t => {
  const { project, query } = fixture(t);
  const slots = createAgentSlots(true);
  const notBefore = Date.now() + 60_000;
  runtimeTransaction(project, entries => {
    entries.push({ id: "queue:" + task, kind: "queue", task, revision: 4, owner: 0 });
  });
  assert.equal(slots.available(project, "executor"), 1);
  for (let i = 0; i < 3; i++) {
    assert.equal(slots.acquire(project, "executor", undefined, task, 3), undefined);
  }
  const other = slots.acquire(project, "executor", undefined, "T-0002");
  assert.ok(other);
  assert.equal(slots.acquire(project, "executor", undefined, task, 4), undefined);
  other();
  runtimeTransaction(project, entries => {
    const queue = entries.find(entry => entry.kind === "queue")!;
    queue.writeProbeRetry = { cwd: project, fullAccess: false, notBefore };
  });
  assert.equal(slots.acquire(project, "executor", undefined, task, 4), undefined);
  runtimeTransaction(project, entries => {
    const queue = entries.find(entry => entry.kind === "queue")!;
    delete queue.writeProbeRetry;
    queue.routingRetryAt = notBefore;
  });
  assert.equal(slots.acquire(project, "executor", undefined, task, 4), undefined);
  const { events } = query(task);
  const admissions = events.filter(entry => entry.event === "admission");
  assert.deepEqual(admissions.map(entry => [entry.result, entry.reason]), [
    ["rejected", "revision-mismatch"], ["busy", "slot-limit"],
    ["deferred", "write-probe"], ["deferred", "routing"],
  ]);
  for (const decision of admissions) {
    assert.ok(decision.attempt);
    const attempt = events.filter(entry => entry.attempt === decision.attempt);
    assert.deepEqual(attempt.map(entry => entry.event), ["request", "admission", "retry"]);
    assert.equal(attempt[2].result, decision.result === "rejected" ? "none" : "waiting");
    assert.equal(attempt[2].reason, decision.reason);
  }
  t.diagnostic(JSON.stringify(events.filter(entry => entry.attempt).map(({ event, result, reason }) => [event, result, reason])));
});

test("retained stop and exhausted review records do not schedule retries", t => {
  const { project, query } = fixture(t);
  const slots = createAgentSlots(true);
  const release = slots.acquire(project, "executor", undefined, task);
  assert.ok(release?.id);
  forgetExecutor(project, task, true, true);
  assert.ok(runtimeEntries(project).some(entry => entry.stoppedTurn));
  release();
  for (const exhausted of [true, false]) {
    const id = exhausted ? "T-0002" : "T-0003";
    const review = slots.acquire(project, "reviewer", undefined, "review:" + id);
    assert.ok(review?.id);
    runtimeTransaction(project, entries => {
      const key = "review-retry:" + id;
      entries.push({
        id: key, task: key, owner: 0, kind: "review-retry",
        reviewRetry: { binding: secret, reason: secret, notBefore: Date.now(), exhausted: exhausted || undefined },
      });
    });
    review();
  }
  const retries = query().events.filter(entry => entry.event === "retry");
  assert.deepEqual(retries.map(entry => [entry.task, entry.result, entry.reason]), [
    [task, "none", "stopped"], ["T-0002", "none", "review-exhausted"], ["T-0003", "queued", "pending-request"],
  ]);
  assert.equal(retries[0].attempt, release.id);
});

test("an unavailable journal leaves a gap without blocking dispatch", t => {
  const { project, db, board, query } = fixture(t);
  mkdirSync(db);
  const release = registerRuntime(project, { kind: "slot", role: "executor", task });
  assert.ok(release);
  release();
  assert.ok(!runtimeEntries(project).some(item => item.kind === "slot"));
  assert.ok(existsSync(join(board, "timeline.gap")));
  rmSync(db, { recursive: true });
  recordProvider(project, task, randomUUID(), "rejected");
  const result = query();
  assert.ok(result.events.some(entry => entry.result === "rejected"));
  assert.ok(result.gaps.includes("runtime:write-failed"));
});

test("dispatcher rotates old transitions and skips unchanged snapshots", t => {
  const { project, db, query } = fixture(t);
  const slots = createAgentSlots(true);
  slots.remember(project);
  const rss = process.memoryUsage().rss;
  const samples: number[] = [];
  const sizes: number[] = [];
  for (let i = 1; i <= 900; i++) {
    const start = performance.now();
    const release = slots.acquire(project, "executor", undefined, task);
    assert.ok(release?.id);
    samples.push(performance.now() - start);
    release();
    if (i % 300 === 0) {
      sizes.push(statSync(db).size);
    }
  }
  const delta = process.memoryUsage().rss - rss;
  samples.sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ sizes, delta, p50: samples[450], p95: samples[855] }));
  const snapshot = readFileSync(db);
  for (let i = 0; i < 100; i++) {
    runtimeTransaction(project, () => {});
    slots.available(project, "executor");
  }
  assert.deepEqual(readFileSync(db), snapshot);
  const result = query(task);
  assert.equal(result.events.length, 4096);
  assert.ok(result.gaps.includes("runtime:rotated"));
});

test("daily summary clips concurrent attempts, counts observed capacity and preserves gaps", t => {
  const { project, board, db, run } = fixture(t);
  const filter = { date: "2026-03-01", timeZone: "Europe/Moscow" };
  const read = () => run(["daily-summary"], filter);
  assert.equal(read().idle, null);
  run(["create"], plannedDraft({ title: secret }));
  const stamp = seedDay(project, task, secret);
  const before = readFileSync(db);
  const data = read();
  assert.deepEqual(read(), data);
  assert.deepEqual(readFileSync(db), before);
  assert.ok(!JSON.stringify(data).includes(secret));
  assert.equal(data.from, stamp(0));
  assert.equal(data.to, stamp(1440));
  assert.equal(data.projectIdle, 0);
  assert.equal(data.workCalendar, 2);
  assert.equal(data.activeCalendar, 3.5);
  assert.equal(data.tasks[task].work, 1);
  assert.ok(Math.abs(data.totals.checks - 1) < 1e-9);
  assert.deepEqual({ ...data.totals, checks: 1 }, {
    work: 2.5, review: 0.5, checks: 1, waiting: 1, repair: 0.5, interventions: 1,
    same: 1, inputs: 1, environment: 1, both: 1, independent: 1, reused: 1,
  });
  assert.equal(data.idle, 2.1);
  assert.equal(data.empty, 2);
  assert.equal(data.paused, 2 / 60);
  assert.equal(data.unknown, 22.9);
  const path = join(board, "tasks", task + ".json");
  const original = readFileSync(path, "utf8");
  const card = JSON.parse(original);
  card.history = card.history.slice(0, 3);
  writeFileSync(path, JSON.stringify(card));
  const blocked = dailySummary(locateBoard(project), filter);
  assert.equal(blocked.totals.waiting, 24);
  assert.equal(blocked.totals.repair, 0);
  card.history.push({ action: "unblock", actor: "manager", at: stamp(60), to: "ready" });
  writeFileSync(path, JSON.stringify(card));
  const ready = dailySummary(locateBoard(project), filter);
  assert.equal(ready.totals.waiting, 1);
  assert.equal(ready.totals.repair, 0);
  writeFileSync(path, original);
  const journal = new DatabaseSync(db);
  try {
    journal.exec("UPDATE events SET result='unknown' WHERE event='capacity' AND result IN ('empty','ready')");
    const unknown = dailySummary(locateBoard(project), filter);
    assert.equal(unknown.idle, 2.1);
    assert.equal(unknown.empty, null);
    // Lose the release itself. No later orphan release can signal the missing run.
    journal.exec("DELETE FROM events WHERE attempt='a' AND event='release'");
    const partial = dailySummary(locateBoard(project), filter);
    assert.ok(partial.gaps.includes("missing-event"));
    assert.ok(partial.gaps.includes("unpaired"));
    assert.ok(partial.idle !== null && partial.idle > 0);
    assert.equal(partial.projectIdle, null);
    journal.exec("DELETE FROM events WHERE seq=3");
    assert.ok(dailySummary(locateBoard(project), filter).unknown > data.unknown);
  } finally {
    journal.close();
  }
  writeFileSync(join(board, "timeline.gap"), stamp(10));
  assert.equal(read().idle, null);
});

test("daily summary counts consolidation once and preserves manual updates", t => {
  const { project, run } = fixture(t);
  const create = (title: string, dependencies: string[] = []) =>
    run(["create"], plannedDraft({ title, dependencies, workingDirectory: project }));
  const source = create("Source");
  const target = create("Target");
  const dependent = create("Dependent", [source.id]);
  const date = source.createdAt.slice(0, 10);
  const filter = { date, timeZone: new Date(source.createdAt).getUTCHours() < 12 ? "Asia/Tokyo" : "America/New_York" };
  const read = () => dailySummary(locateBoard(project), filter);
  const before = read();
  run(["cancel", source.id], {
    actor: "user",
    revision: source.revision,
    mergedInto: target.id,
    targetRevision: target.revision,
    dependentRevisions: { [dependent.id]: dependent.revision },
    reason: "Duplicate",
    transferred: "Source description",
  });
  const merged = read();
  assert.equal(merged.totals.interventions, before.totals.interventions + 1);
  assert.equal(merged.tasks[source.id].interventions, (before.tasks[source.id]?.interventions ?? 0) + 1);
  const redirected = run(["show", dependent.id]);
  assert.deepEqual(redirected.dependencies, [target.id]);
  run(["update", dependent.id], {
    actor: "user",
    revision: redirected.revision,
    title: "Edited",
    note: redirected.history.at(-1).text,
  });
  assert.equal(read().totals.interventions, merged.totals.interventions + 1);
});

test("daily summary counts the owner's acceptance request once even across midnight", t => {
  const { project, board, run } = fixture(t);
  run(["create"], plannedDraft({ title: secret }));
  const stamp = seedDay(project, task, secret);
  const path = join(board, "tasks", task + ".json");
  const card = JSON.parse(readFileSync(path, "utf8"));
  const interventions = (date: string) =>
    dailySummary(locateBoard(project), { date, timeZone: "Europe/Moscow" }).totals.interventions;
  const request = { action: "acceptance-requested", actor: "user", at: stamp(1430) };
  const submit = { action: "submit", actor: "agent", at: stamp(1435) };
  const accept = { action: "accept", actor: "user", at: stamp(1440) };
  const save = (...history: typeof request[]) => {
    writeFileSync(path, JSON.stringify({ ...card, history }));
  };

  save(request, submit, accept);
  assert.equal(interventions("2026-03-01"), 1);
  assert.equal(interventions("2026-03-02"), 0);
  save(request, submit, { ...accept, at: stamp(1439) });
  assert.equal(interventions("2026-03-01"), 1);
  save(request, submit, { ...request, at: stamp(1438) }, accept);
  assert.equal(interventions("2026-03-01"), 1);
  assert.equal(interventions("2026-03-02"), 0);
  save(request, { action: "acceptance-cancelled", actor: "user", at: stamp(1439) }, accept);
  assert.equal(interventions("2026-03-01"), 2);
  assert.equal(interventions("2026-03-02"), 1);
  save(accept);
  assert.equal(interventions("2026-03-02"), 1);
  save({ ...request, actor: "manager" }, submit, { ...accept, actor: "manager" });
  assert.equal(interventions("2026-03-01"), 0);
  assert.equal(interventions("2026-03-02"), 0);
});

test("daily summary rejects malformed filters and respects short and long local days", t => {
  const { project, run } = fixture(t);
  const location = locateBoard(project);
  const timeZone = "America/New_York";
  for (const date of ["2025-02-29", "2025-03-1a", "2025-03-1e1", "2025-03-09 "]) {
    assert.throws(() => dailySummary(location, { date, timeZone }), { code: "INVALID_INPUT" });
  }
  run(["daily-summary"], { date: "2025-03-09", timeZone: "Mars/Test" }, false);
  for (const [date, hours] of [["2025-03-09", 23], ["2025-11-02", 25]]) {
    const data = dailySummary(location, { date, timeZone });
    assert.equal(data.unknown, hours);
    assert.equal(data.idle, null);
  }
});

test("draft decisions close only linked questions until confirmation", t => {
  const { project, board, run } = fixture(t);
  run(["create"], plannedDraft({ title: "Draft" }));
  const path = join(board, "tasks", task + ".json");
  const card = JSON.parse(readFileSync(path, "utf8"));
  const filter = { date: "2026-03-01", timeZone: "UTC" };
  const at = (minute: number) => new Date(Date.UTC(2026, 2, 1, 0, minute)).toISOString();
  const read = () => {
    writeFileSync(path, JSON.stringify(card));
    return dailySummary(locateBoard(project), filter).checkDetails[task].day;
  };
  const chat = { model: "fixture", effort: "low", dialogueAudience: "owner" };
  const question = { action: "chat", actor: "agent", ownerQuestion: true, chat };
  const linked = { question: 1, messageId: "answer", update: 3, revision: 3 };
  card.history = [
    { ...question, at: at(0), text: "A?" },
    { ...question, at: at(2), text: "B?" },
    { action: "update", actor: "manager", at: at(4) },
    { action: "draft-discussion-settled", actor: "agent", at: at(5), draftOwnerAnswers: [linked] },
  ];
  const partial = read();
  assert.equal(partial.waits[0].durationMs, 300000);
  assert.equal(partial.waits[1].durationMs, null);
  assert.equal(partial.waitingMs, 300000);
  card.history.push({
    action: "chat", actor: "agent", chat, text: "Confirmed", at: at(10),
    ownerQuestionsResolved: true, draftOwnerAnswers: [linked],
  });
  const complete = read();
  assert.equal(complete.waits[0].durationMs, 300000);
  assert.equal(complete.waits[1].durationMs, 480000);
  assert.deepEqual(complete.waits[1].events, [task + ":0000000002", task + ":0000000005"]);
  assert.equal(complete.byReasonMs.decision, 600000);
  assert.deepEqual(read(), complete);
});

test("WSL Cargo counts only a confirmed lock wait", () => {
  assert.equal(wslCargoWait(Buffer.from("+"), 100, 150), undefined);
  assert.deepEqual(wslCargoWait(Buffer.from("W"), 100, 150), { wslWaitStart: 100, wslWaitMs: 50 });
  for (const failed of [127, null, Buffer.from(""), Buffer.from("W\n"), Buffer.from("?")]) {
    assert.throws(() => wslCargoWait(failed, 100, 150), /failed to acquire/);
  }
});

test("daily check details join only the matching run, split execution and keep calendar waits unique", t => {
  const { project, run, db } = fixture(t);
  run(["create"], plannedDraft({ title: "QA" }));
  const profile = join(project, "profile");
  const dir = join(profile, "check-results", checkSettingsKey(project));
  mkdirSync(dir, { recursive: true });
  const stamp = (minute: number) => Date.parse("2026-02-28T21:00Z") + 60000 * minute;
  const id = randomUUID();
  const timing = {
    id, started: stamp(-5), executionStart: stamp(5), queueStart: stamp(-5), queueEnd: stamp(5),
    ...wslCargoWait(Buffer.from("W"), stamp(6), stamp(7)),
  };
  saveCheckLog(dir, task, {
    runId: id, passed: true, truncated: false, started: timing.started, command: "node --test",
  }, secret);
  recordCheck(project, task, "ran", "e".repeat(40), "QA", {}, {}, 20 * 60000, undefined, undefined, timing);
  const journal = new DatabaseSync(db);
  try {
    journal.prepare("UPDATE events SET at=? WHERE event='check'").run(new Date(stamp(15)).toISOString());
    const insert = journal.prepare("INSERT INTO events(at, task, event, result, reason) VALUES (?,?,?,?,?)");
    const add = (minute: number, event: string, result: string, reason = "") =>
      insert.run(new Date(stamp(minute)).toISOString(), task, event, result, reason);
    add(16, "capacity", "ready", "1");
    add(18, "capacity", "ready", "1");
    add(20, "delivery", "retry", "message:7");
    add(20, "retry", "queued", "write-probe");
    add(30, "delivery", "confirmed", "message:7");
    add(30, "queue", "removed");
    add(31, "dispatch", "waiting", "quota");
    add(32, "dispatch", "waiting", "executor-busy");
    add(33, "dispatch", "waiting", "held");
    add(34, "dispatch", "waiting", "dependencies");
    add(35, "dispatch", "eligible");
    add(36, "acceptance", "deferred", "r1 STALE_SUBMISSION restore");
    add(37, "acceptance", "deferred", "r1 TARGET_CHANGED await");
    add(38, "acceptance", "started");
    add(39, "delivery", "retry", "message:9");
    add(40, "dispatch", "waiting", "unknown");
    const input = { date: "2026-03-01", timeZone: "Europe/Moscow" };
    const read = () => run(["daily-summary", "--profile", profile], input);
    const data = read();
    assert.equal(data.projectIdle, 2 / 60);
    assert.deepEqual(read(), data);
    const { day, lifetime, cost } = data.checkDetails[task];
    assert.deepEqual(cost, { tokens: null, amount: null, currency: null, source: null, completeness: "unknown" });
    assert.deepEqual(day.byReasonMs, {
      checkQueue: 360000, environment: 600000, connection: 600000, provider: 60000, executor: 60000,
      pause: 60000, dependencies: 60000, resubmission: 60000, decision: 60000,
    });
    assert.equal(day.waitingMs, 22 * 60000);
    assert.equal(lifetime.waitingMs, 27 * 60000);
    assert.equal(day.waits.at(-1).durationMs, null);
    assert.equal(day.executionMs, 540000);
    assert.equal(day.runs, 1);
    assert.equal(data.totals.checks, 0.15);
    assert.partialDeepStrictEqual(day.attempts[0], { command: "node --test", runId: id, beforeStartMs: 600000 });
    assert.ok(!JSON.stringify(data).includes(secret));
    const other = run(["daily-summary", "--profile", project], input);
    assert.equal(other.checkDetails[task].day.attempts[0].command, null);
    assert.equal(other.checkDetails[task].day.executionMs, day.executionMs);
    const reason = String(journal.prepare("SELECT reason FROM events WHERE event='check'").get()!.reason);
    const update = journal.prepare("UPDATE events SET reason=? WHERE event='check'");
    update.run(reason.replace(":" + timing.started + ":", "::"));
    const incomplete = dailySummary(locateBoard(project), input, stamp(1440), profile);
    assert.ok(incomplete.gaps.includes("check"));
    assert.equal(incomplete.idle, 2 / 60);
    assert.equal(incomplete.projectIdle, null);
    const queueOnly = incomplete.checkDetails[task].day;
    assert.equal(queueOnly.attempts[0].executionMs, null);
    assert.equal(queueOnly.attempts[0].beforeStartMs, null);
    assert.equal(queueOnly.byReasonMs.checkQueue, 300000);
    for (const bad of ["12x", "1e2", "0x10"]) {
      update.run(reason.replace(":" + timing.started + ":", ":" + bad + ":"));
      assert.ok(dailySummary(locateBoard(project), input, stamp(1440), profile).gaps.includes("check"));
    }
    update.run(reason);
    assert.deepEqual(read(), data);
    journal.exec("DELETE FROM events WHERE event='retry'");
    const partial = read();
    assert.ok(partial.gaps.includes("missing-event"));
    assert.equal(partial.checkDetails[task].day.byReasonMs.connection, undefined);
  } finally {
    journal.close();
  }
});

test("check telemetry omits command and environment details and distinguishes reuse", t => {
  const { project, run, query } = fixture(t);
  const tree = "e".repeat(40);
  for (const kind of ["ran", "independent", "reused"] as const) {
    recordCheck(project, task, kind, tree, secret, { command: secret }, { endpoint: secret }, 0);
  }
  const checks = query(task).events.filter(item => item.event === "check");
  assert.equal(checks.length, 3);
  assert.ok(checks.every(item => !item.reason));
  const date = checks[0].at.slice(0, 10);
  const data = run(["daily-summary"], { date, timeZone: "UTC" });
  const { day } = data.checkDetails[task];
  assert.equal(day.runs, 2);
  assert.equal(day.repeats, 1);
  assert.equal(day.reused, 1);
  assert.equal(day.attempts[0].beforeStartMs, null);
  assert.equal(data.totals.independent, 1);
  assert.equal(data.totals.reused, 1);
  assert.ok(!JSON.stringify(data).includes(secret));
});
