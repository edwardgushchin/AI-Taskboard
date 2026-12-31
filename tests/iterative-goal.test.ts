import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fixtureCli } from "./fixtures/compiled-cli.ts";
import { managerGoalBinding } from "../src/cli/manager-goal.ts";
import { randomUUID } from "node:crypto";
import { initializeBoard, locateBoard, onBoard, writeJson } from "../src/cli/storage.ts";
import { createTask } from "../src/cli/tasks.ts";
import { projectChecks } from "../src/desktop/project-check-settings.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";
import test from "node:test";
import { readBoardProjectRules, writeBoardProjectRules } from "../src/cli/board-agents.ts";
import { planningWait, stillWaiting, boardDecisions, goalDecision, sameGoalDecision, verifyGoalDecision, readIterativeGoal, saveIterativeGoal, acknowledgeInterval, advanceInterval, goalEventConditions, goalQueueCondition, goalReserveTarget, intervalDeadline,
  normalizeGoalRules, ownerIterationDirective, type IterativeGoalState } from "../src/desktop/iterative-goal.ts";
import { managerStatus } from "../src/desktop/manager-status.ts";
import { taskActivity } from "../src/cli/task-activity.ts";
import type { TaskEvent } from "../src/cli/model.ts";

test("manager diagnostics distinguish waiting, available time, recovery and stopped attempts", () => {
  const now = 100_000;
  const goal = { id: "g", threadId: "thread", status: "active", iterativeGoalId: "g", objective: "Plan" };
  const settings = { autoMode: true, archiveAfterDays: null, integrationMode: "merge" as const };
  const task = createTask("T-0566", { actor: "user", title: "Starmorrow" });
  task.status = "review";
  const board = { project: "p", settings, tasks: [task] };
  const wait = planningWait({ kind: "accepted", task: task.id, revision: task.revision },
    "p", goal.id, "Жду приёмки T-0566", [task]);
  const state: IterativeGoalState = {
    goalId: goal.id, enabled: true, questions: [], lastTurnAt: 10_000, planningWait: wait,
  };
  const read = (change: Partial<IterativeGoalState> = {}) =>
    managerStatus(board, goal, { ...state, ...change }, [], 4, now);
  const waiting = read();
  assert.deepEqual([waiting.status, waiting.satisfied, waiting.waitingMs, waiting.idleMs],
    ["waiting", false, 90_000, 0]);
  assert.match(waiting.capacityReason, /без готовой разовой работы — 4/);
  const blockedReady = createTask("T-0567", { actor: "user", title: "Blocked by first" });
  blockedReady.status = "ready";
  Object.assign(blockedReady, { unfinishedDependencies: [task.id] });
  board.tasks.push(blockedReady);
  assert.match(read().capacityReason, /T-0567 — ожидает T-0566/);
  const snapshot = { ...state, waitFor: goalQueueCondition(board.tasks, [], new Set(), 4, now).waitFor };
  const signal = { kind: "executor-release" as const, id: "r", owner: 0, releasedAt: 80_000, releasedTask: blockedReady.id };
  const pending = managerStatus(board, goal, snapshot, [signal], 4, now);
  assert.deepEqual([pending.status, pending.event, pending.wait?.task], ["pending", "executor-release", task.id]);
  assert.equal(managerStatus(board, goal, snapshot, [{ ...signal, releasedTask: task.id }], 4, now).status, "waiting");
  assert.equal(managerStatus(board, goal, { ...snapshot, executorReleaseId: signal.id }, [signal], 4, now).status, "waiting");
  assert.equal(managerStatus(board, goal, { ...snapshot, dispatchPause: "budget" }, [signal], 4, now).status, "budget");
  board.tasks.pop();
  assert.equal(read({ planningWait: { ...wait, reason: "" } }).reason, "Причина неизвестна");
  const missing = read({ planningWait: { ...wait, task: "T-0999" } });
  assert.deepEqual([missing.status, missing.satisfied, missing.deadline], ["unknown", null, null]);
  assert.match(missing.next, /не запланировано/);
  task.status = "done";
  task.history.push({ ...task.history[0], at: new Date(70_000).toISOString(), action: "accept", to: "done" });
  Object.assign(task, { activity: taskActivity(task) });
  const idle = read();
  assert.deepEqual([idle.status, idle.satisfied, idle.idleMs, idle.waitingMs], ["idle", true, 30_000, 60_000]);
  const other = createTask("T-0567", { actor: "user", title: "Unrelated" });
  other.status = "cancelled";
  other.history.push({ ...other.history[0], action: "cancel", from: "draft", to: "cancelled",
    at: new Date(90_000).toISOString() });
  board.tasks.push(Object.assign(other, { activity: taskActivity(other) }));
  assert.deepEqual(read(), idle);
  other.history.at(-1)!.from = "in_progress";
  Object.assign(other, { activity: taskActivity(other) });
  assert.equal(read().idleMs, 10_000);
  board.tasks.pop();
  const blocked = createTask("T-0568", { actor: "user", title: "Draft" });
  blocked.status = "blocked";
  board.tasks.push(blocked);
  const unblocked = planningWait({ kind: "unblocked", task: blocked.id, revision: blocked.revision },
    "p", goal.id, "Waiting for draft", board.tasks);
  assert.equal(read({ planningWait: unblocked }).waitingMs, 90_000);
  blocked.status = "draft";
  blocked.history.push({ ...blocked.history[0], from: "blocked", to: "draft", action: "unblock",
    at: new Date(85_000).toISOString() });
  Object.assign(blocked, { activity: taskActivity(blocked) });
  const resumed = read({ planningWait: unblocked });
  assert.deepEqual([resumed.status, resumed.waitingMs, resumed.idleMs], ["idle", 75_000, 15_000]);
  board.tasks.pop();
  const legacy = read({
    planningWait: undefined, step: wait.reason, reserveTurn: { file: "old", waiting: true },
  });
  assert.deepEqual([legacy.satisfied, legacy.idleMs, legacy.waitingMs], [true, 30_000, 60_000]);
  settings.autoMode = false;
  assert.equal(read().status, "paused");
  settings.autoMode = true;
  assert.equal(read({ dispatchPause: "budget" }).status, "budget");
  assert.equal(read({ availableSince: 95_000 }).idleMs, 5_000);
  const retry = read({ reserveAttempt: "retry-pending", retryAt: 120_000 });
  assert.deepEqual([retry.status, retry.deadline], ["recovering", 120_000]);
  const stopped = read({ reserveAttempt: "stopped", planningProblem: "Нет результата" });
  assert.equal(stopped.status, "stopped");
  assert.match(stopped.next, /не запланировано/);
  const exhausted: IterativeGoalState = {
    ...state, planningWait: undefined, reserveAttempt: "stopped", planningProblem: "Нет результата",
    waitFor: goalQueueCondition(board.tasks, [], new Set(), 4, now).waitFor,
  };
  assert.equal(read(exhausted).status, "stopped");
  const release = { kind: "executor-release" as const, id: "release", owner: process.pid, releasedAt: 80_000 };
  assert.equal(managerStatus(board, goal, exhausted, [release], 4, now).status, "pending");
  assert.equal(managerStatus(board, goal, { ...exhausted, executorReleaseId: release.id }, [release], 4, now).status, "stopped");
  const ready = createTask("T-0569", { actor: "user", title: "New work" });
  ready.status = "ready";
  board.tasks.push(ready);
  assert.equal(read(exhausted).status, "pending");
  board.tasks.pop();
  assert.equal(read({ ...exhausted, rules: [{ kind: "status", scope: "board" }] }).status, "pending");
  const manager = { id: "run", owner: process.pid, kind: "task" as const, task: "manager:context" };
  assert.equal(managerStatus(board, goal, state, [manager], 4, now).status, "running");
  const recovering = managerStatus(board, goal, { ...state, reserveAttempt: "last-used" }, [manager], 4, now);
  assert.equal(recovering.status, "recovering");
  assert.deepEqual(read(), idle);
});

test("manager diagnostics only reconsider a stopped reserve below its target", () => {
  const now = 100_000;
  const goal = { id: "g", threadId: "thread", status: "active", iterativeGoalId: "g", objective: "Plan" };
  const settings = { autoMode: true, archiveAfterDays: null, integrationMode: "merge" as const };
  const tasks = ["T-0001", "T-0002", "T-0003"].map(id => ({
    ...createTask(id, { actor: "user", title: id }),
    status: "ready" as const,
    expertWorkPlanned: true,
    expertReviewPlanned: true,
  }));
  const state: IterativeGoalState = {
    goalId: goal.id, enabled: true, questions: [], reserveAttempt: "stopped",
    rules: [{ kind: "reserve", scope: "board", threshold: "fixed", value: 2 }],
    waitFor: goalQueueCondition([], [], new Set(), 4, now, undefined, 2).waitFor,
  };
  const release = { kind: "executor-release" as const, id: "release", owner: process.pid, releasedAt: 80_000 };
  for (const entries of [[], [release]]) {
    const read = (count: number, snapshot = state) =>
      managerStatus({ project: "p", settings, tasks: tasks.slice(0, count) }, goal, snapshot, entries, 4, now);
    const below = read(1);
    assert.equal(below.status, "pending");
    for (const count of [2, 3]) {
      const full = read(count);
      assert.deepEqual([full.ready, full.target, full.status, full.satisfied], [count, 2, "stopped", null]);
      assert.equal(full.event, null);
      assert.match(full.next, /не запланировано/);
      assert.doesNotMatch(full.lines.join(" "), /Условия резерва изменились/);
      const due = read(count, { ...state, intervalMs: 60_000, nextAt: now });
      assert.deepEqual([due.status, due.event, due.satisfied], ["pending", "interval", true]);
    }
    assert.deepEqual(read(1), below);
  }
});

test("manager diagnostics separate idle time from holds and owner answers without a status change", () => {
  const goal = { id: "g", threadId: "thread", status: "active", iterativeGoalId: "g", objective: "Plan" };
  const task = createTask("T-0566", { actor: "user", title: "Draft" });
  const autoQueue = { revision: 1, paused: false, order: [], held: [task.id] };
  const settings = { autoMode: true, autoQueue, archiveAfterDays: null, integrationMode: "merge" as const };
  const board = { project: "p", settings, tasks: [task] };
  const read = (kind: "owner" | "resumed") => {
    const wait = planningWait({ kind, task: task.id, revision: task.revision }, "p", goal.id, kind, [task]);
    Object.assign(task, { activity: taskActivity(task) });
    return managerStatus(board, goal, {
      goalId: goal.id, enabled: true, questions: [], lastTurnAt: 10_000, planningWait: wait,
    }, [], 4, 100_000);
  };
  assert.equal(read("resumed").satisfied, false);
  autoQueue.held = [];
  const released = read("resumed");
  assert.deepEqual([released.status, released.satisfied, released.waitingMs, released.idleMs],
    ["idle", true, null, null]);
  assert.match(released.lines.join(" "), /Простой .*неизвестно.*Ожидание .*неизвестно/);
  task.awaitingOwnerAnswer = true;
  assert.equal(read("owner").satisfied, false);
  task.awaitingOwnerAnswer = false;
  assert.equal(read("owner").idleMs, null);
  task.history.push({ ...task.history[0], action: "chat", actor: "user", from: "draft", to: "draft",
    expertMessage: { from: "owner", to: "agent", replyTo: 1 }, at: new Date(80_000).toISOString() });
  const answered = read("owner");
  assert.deepEqual([answered.status, answered.satisfied, answered.waitingMs, answered.idleMs],
    ["idle", true, 70_000, 20_000]);
  task.history.at(-1)!.at = new Date(5_000).toISOString();
  assert.equal(read("owner").idleMs, null);
});

test("manager diagnostics follow the same unconsumed status event as dispatch", () => {
  const goal = { id: "g", threadId: "thread", status: "active", iterativeGoalId: "g", objective: "Watch" };
  const settings = { autoMode: true, autoModeEnabledAt: 20_000, archiveAfterDays: null, integrationMode: "merge" as const };
  const task = createTask("T-0566", { actor: "user", title: "Watch" });
  const board = { project: "p", settings, tasks: [task] };
  const state: IterativeGoalState = {
    goalId: goal.id, enabled: true, questions: [], lastTurnAt: 10_000,
    rules: [{ kind: "status", scope: "board" }], lastRun: [{ kind: "interval" }],
  };
  const read = () => managerStatus(board, goal, state, [], 4, 100_000);
  const before = read();
  assert.deepEqual([before.status, before.event, before.satisfied], ["waiting", "board", false]);
  task.status = "done";
  task.history.push({ ...task.history[0], from: "review", to: "done", action: "accept",
    at: new Date(70_000).toISOString() });
  const updated = Object.assign(task, { activity: taskActivity(task) });
  const after = read();
  assert.deepEqual([after.status, after.event, after.conditionKind, after.satisfied],
    ["pending", task.id, "status", true]);
  assert.match(after.lines.join(" "), /T-0566.*status .*выполнено/);
  assert.equal(state.handled, undefined);
  state.handled = goalEventConditions(state, [updated], settings.autoModeEnabledAt, 100_000).handled;
  assert.deepEqual(read(), before);
});

test("planning waits track current facts in one project and goal", () => {
  const task = { id: "T-0001", status: "blocked" as const, revision: 3, questionAudience: "owner" };
  const input = { task: task.id, revision: task.revision, kind: "accepted" };
  for (const revision of ["3x", "3", "3e0", 2, 3.1]) {
    assert.throws(() => planningWait({ ...input, revision }, "a", "goal", "reason", [task]));
  }
  for (const kind of ["completed", "accepted", "unblocked", "owner", "result"]) {
    const wait = planningWait({ ...input, kind }, "a", "goal", "reason", [task]);
    assert.equal(stillWaiting(wait, "a", "goal", [task], undefined, false), true, kind);
    assert.equal(stillWaiting(wait, "b", "goal", [task], undefined, false), false);
    assert.equal(stillWaiting(wait, "a", "another", [task], undefined, false), false);
    const reviewed = { ...task, status: "review" as const, revision: 4, questionAudience: undefined };
    assert.equal(stillWaiting(wait, "a", "goal", [reviewed], undefined, false),
      kind === "completed" || kind === "accepted", kind);
    assert.equal(stillWaiting(wait, "a", "goal", [{ ...reviewed, status: "done" }], undefined, false), false);
  }
  const budget = planningWait({ kind: "budget" }, "a", "goal", "replenishment", []);
  for (const paused of [true, false]) {
    assert.equal(stillWaiting(budget, "a", "goal", [], undefined, paused), paused);
  }
});

test("resumed follows queue, card and schedule pauses independently of blocking", () => {
  const schedule = { everyMinutes: 1, nextAt: new Date(0).toISOString(), paused: true };
  const task = { id: "T-0001", revision: 3, status: "ready" as const, schedule };
  const input = { task: task.id, revision: task.revision, kind: "resumed" };
  const wait = planningWait(input, "a", "goal", "pause", [task]);
  assert.equal(stillWaiting(wait, "a", "goal", [task], undefined, false), true);
  const blocked = { ...task, revision: 4, status: "blocked" as const };
  const queue = { revision: 1, paused: false, held: [task.id], order: [] };
  assert.equal(stillWaiting(wait, "a", "goal", [blocked], undefined, false), true);
  const resumed = { ...blocked, revision: 5, schedule: { ...schedule, paused: false } };
  assert.equal(stillWaiting(wait, "a", "goal", [resumed], queue, false), true);
  const paused = { ...queue, paused: true, held: [] };
  assert.equal(stillWaiting(wait, "a", "goal", [resumed], paused, false), true);
  assert.equal(stillWaiting(wait, "a", "goal", [resumed], undefined, false), false);
  const unblock = planningWait({ ...input, kind: "unblocked" }, "a", "goal", "blocked", [task]);
  assert.equal(stillWaiting(unblock, "a", "goal", [resumed], undefined, false), true);
});

test("verdict follows current approval and return on compact board snapshots", async t => {
  const project = mkdtempSync(join(tmpdir(), "goal-verdict-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const location = locateBoard(project, true);
  const executable = await fixtureCli();
  const snapshot = () => JSON.parse(execFileSync(process.execPath,
    [executable, "--project", project, "--json", "list", "--compact"],
    { encoding: "utf8", windowsHide: true })).data.tasks;
  const [clarified, approved] = initializeBoard(location, store => {
    return ["Clarification", "Approval"].map(title => {
      const task = createTask(store.allocateId(), { actor: "user", title });
      task.status = "review";
      task.workingDirectory = project;
      task.result = { summary: "Checked", checks: [], limitations: [], noChanges: { head: null } };
      task.history.push({ ...task.history[0], action: "submit", actor: "agent", to: "review" });
      store.create(task);
      return task;
    });
  });
  const first = snapshot();
  const waitFor = (task: typeof clarified) => planningWait(
    { kind: "verdict", task: task.id, revision: task.revision }, project, "goal", "review", first);
  const pending = waitFor(clarified);
  const direct = waitFor(approved);
  assert.equal(stillWaiting(direct, project, "goal", first, undefined, false), true);
  onBoard(location, store => {
    clarified.history.push({
      ...clarified.history[0], action: "coordination", actor: "manager", messageKind: "decision",
      expertMessage: { from: "manager", to: "reviewer" },
      reviewClarification: { submitted: null, targetHead: null },
    });
    store.save(clarified);
    approved.history.push({
      ...approved.history[0], action: "review-approve", actor: "reviewer", to: "review",
      reviewApproval: { revision: approved.revision, targetHead: null, evidence: [] },
    });
    store.save(approved);
  });
  const second = snapshot();
  assert.ok(second.find((card: { id: string }) => card.id === clarified.id).reviewDecision);
  assert.equal(second.find((card: { id: string }) => card.id === approved.id).reviewDecision, 0);
  assert.equal(stillWaiting(pending, project, "goal", second, undefined, false), true);
  assert.equal(stillWaiting(direct, project, "goal", second, undefined, false), false);
  onBoard(location, store => {
    clarified.status = "in_progress";
    clarified.revision++;
    store.save(clarified);
    approved.revision++;
    approved.history.push({ ...approved.history[0], action: "submit", actor: "agent", to: "review" });
    store.save(approved);
  });
  const third = snapshot();
  assert.equal(stillWaiting(pending, project, "goal", third, undefined, false), false);
  assert.equal(stillWaiting(direct, project, "goal", third, undefined, false), true);
});

test("an event-only turn leaves an interval that falls due before turn start available to the next turn", () => {
  const state = { goalId: "goal", questions: [], intervalMs: 1000, nextAt: 2000 };
  assert.equal(acknowledgeInterval(state, 0, undefined, 2100), 2000);
  assert.equal(acknowledgeInterval(state, 0, 2000, 2100), 3000);
  assert.throws(() => acknowledgeInterval(state, 1600, 2000, 2100), /no longer due/);
});

test("the explicit owner directive authorizes the exact multiplier and supports correction", () => {
  const command = "Включи итеративный режим и настрой правило: если число карточек, доступных к запуску, меньше общего лимита исполнителей, умноженного на ";
  for (const value of ["2x", "2e0", "0x2", "2.0", "-2", "02"]) {
    assert.equal(ownerIterationDirective(command + value + ", создай четыре карточки и жди").rules, undefined);
  }
  const objective = command + "2, создай четыре карточки и жди";
  const rule = { kind: "reserve", scope: "board", threshold: "multiplier", value: 2 } as const;
  assert.deepEqual(ownerIterationDirective(objective), { enabled: true, intervalMs: undefined, rules: [rule] });
  assert.equal(ownerIterationDirective("> " + objective).rules, undefined);
  assert.equal(ownerIterationDirective("«" + objective + "»").rules, undefined);
  assert.equal(normalizeGoalRules([{ ...rule, value: "2" }]), undefined);
  assert.deepEqual(normalizeGoalRules([rule]), [rule]);
  assert.equal(goalReserveTarget(rule, 3), 6);
});

test("scheduled cards never affect the reserve at, below, or above the threshold", () => {
  const ordinary = Array.from({ length: 4 }, (_, index) => ({
    id: "T-000" + (index + 1), status: "ready" as const, priority: "normal" as const,
  }));
  const scheduled = {
    ...ordinary[0], id: "T-0005", schedule: { everyMinutes: 1, nextAt: new Date(1000).toISOString(), paused: false },
  };
  for (const paused of [false, true]) {
    scheduled.schedule.paused = paused;
    for (const now of [999, 1000, 1001]) {
      for (const count of [3, 4]) {
        const cards = [...ordinary.slice(0, count), scheduled];
        for (const threshold of [undefined, 4]) {
          const result = goalQueueCondition(cards, cards, new Set(), 2, now, undefined, threshold);
          assert.equal(result.ready, count);
          assert.equal(Boolean(result.waitFor), count === 3);
          assert.equal(result.waitFor?.includes(scheduled.id), count === 3 ? false : undefined);
        }
      }
    }
  }
});

test("scoped events coalesce, survive restart and skip disabled periods", () => {
  const state: IterativeGoalState = {
    goalId: "goal", questions: [], observingSince: 1000,
    rules: [{ kind: "status", scope: "T-0001" }, { kind: "blocked", scope: "T-0001" },
      { kind: "submitted", scope: "board" }, { kind: "idle", scope: "T-0001", durationMs: 1000 }],
  };
  const first: TaskEvent[] = [];
  const second: TaskEvent[] = [];
  const push = (history: TaskEvent[], at: number, action: string, from?: TaskEvent["from"], to?: TaskEvent["to"]) => {
    history.push({ at: new Date(at).toISOString(), action, actor: "agent", from, to });
  };
  const check = (now: number, since = 0) => goalEventConditions(state, [
    { id: "T-0001", activity: taskActivity({ history: first }) },
    { id: "T-0002", activity: taskActivity({ history: second }) },
  ], since, now);
  push(second, 1100, "block", "in_progress", "blocked");
  assert.deepEqual(check(1200).reasons, []);
  push(first, 1300, "block", "in_progress", "blocked");
  push(second, 1301, "submit", "in_progress", "review");
  const initial = check(1400);
  assert.deepEqual(initial.reasons.map(reason => reason.kind), ["status", "blocked", "submitted"]);
  state.handled = JSON.parse(JSON.stringify(initial.handled));
  push(first, 1800, "message");
  push(first, 2000, "update");
  assert.deepEqual(check(2299).reasons, []);
  const idle = check(2300);
  assert.deepEqual(idle.reasons, [{ kind: "idle", scope: "T-0001" }]);
  state.handled = idle.handled;
  push(first, 2300, "progress");
  assert.deepEqual(check(3299).reasons, []);
  assert.deepEqual(check(3300).reasons, [{ kind: "idle", scope: "T-0001" }]);
  push(first, 3400, "start", "blocked", "in_progress");
  assert.deepEqual(check(3600, 3500).reasons, []);
  assert.deepEqual(check(4500, 3500).reasons, [{ kind: "idle", scope: "T-0001" }]);
});

test("explicit goal commands authorize only the requested settings", () => {
  assert.deepEqual(ownerIterationDirective("Включи итеративный режим и настрой проверку T-0123 каждые 25 минут"), {
    enabled: true,
    intervalMs: 1500000,
  });
  for (const [duration, intervalMs] of [
    ["10 секунд", 10000],
    ["15 секунд", 15000],
    ["5 минут", 300000],
    ["25 минут", 1500000],
    ["1 час", 3600000],
  ] as const) {
    assert.deepEqual(ownerIterationDirective("Измени интервал на " + duration), { enabled: undefined, intervalMs });
  }
  assert.deepEqual(ownerIterationDirective("Отключи итеративный режим."), { enabled: false, intervalMs: undefined });
});

test("implicit instructions, quotations and malformed numbers have no authority", () => {
  for (const objective of [
    "Проверяй T-0123 каждые 25 минут.",
    "Агент предложил включить итеративный режим.",
    "«Включи итеративный режим»",
    "Цитата: «\nВключи итеративный режим\n»",
    "> Включи итеративный режим",
    "> Цитата\nВключи итеративный режим",
    "- > Пример\n  Включи итеративный режим",
    "1. > Пример\n   Измени интервал на 10 секунд",
    "- Раздел\n  - > Пример\n    >\n    > Отключи итеративный режим",
    "<blockquote>\nВключи итеративный режим\n</blockquote>",
    "<BLOCKQUOTE title=\"пример > текста\">\n\nИзмени интервал на 10 секунд\n\n</BLOCKQUOTE>",
    "<blockquote>\n<blockquote>\nТекст\n</blockquote>\nОтключи итеративный режим\n</blockquote>",
    "<blockquote>\n<textarea>\n</blockquote>\nВключи итеративный режим\n</textarea>\n</blockquote>",
    "<blockquote\n cite='example'>\nВключи итеративный режим",
    "```\nВключи итеративный режим\n```",
    "```text\n~~~\nВключи итеративный режим\n```",
    "Измени интервал на 10a секунд",
    "Измени интервал на 1e1 секунд",
    "Измени интервал на 0xA секунд",
    "Измени интервал на 10.0 секунд",
    "Измени интервал на 0 секунд",
  ]) {
    assert.deepEqual(ownerIterationDirective(objective), { enabled: undefined, intervalMs: undefined }, objective);
  }
  assert.equal(ownerIterationDirective("Измени интервал на 10 секунд").intervalMs, 10000);
  assert.deepEqual(ownerIterationDirective(
    "<blockquote>\nОтключи итеративный режим\n</blockquote>\n\nВключи итеративный режим",
  ), { enabled: true, intervalMs: undefined });
  assert.equal(ownerIterationDirective("```html\n<blockquote>\n```\n\nВключи итеративный режим").enabled, true);
  assert.equal(ownerIterationDirective("- > Пример\n  Отключи итеративный режим\n\nВключи итеративный режим").enabled, true);
});

test("late launches keep their phase, resume starts a full interval and missed deadlines coalesce", () => {
  const noon = Date.parse("2026-11-21T12:00:00Z");
  const intervalMs = 10000;
  const state = { goalId: "goal", questions: [], intervalMs, nextAt: noon };
  assert.equal(intervalDeadline(state, 0), noon);
  assert.equal(advanceInterval(noon, intervalMs, noon + 7000), noon + 10000);
  assert.equal(advanceInterval(noon, intervalMs, noon + 37000), noon + 40000);
  assert.equal(intervalDeadline(state, noon + 37000), noon + 47000);
  assert.equal(intervalDeadline({ ...state, intervalMs: undefined }, 0), undefined);
});

test("board decisions follow current recipients and project delegation on an isolated board", async t => {
  const project = mkdtempSync(join(tmpdir(), "board-decisions-"));
  t.after(() => {
    rmSync(project, { recursive: true, force: true });
    assert.equal(existsSync(project), false);
  });
  const executable = await fixtureCli();
  const env = { ...process.env, NODE_COMPILE_CACHE: join(dirname(executable), "cache") };
  const cli = (args: string[], input = {}) => JSON.parse(execFileSync(process.execPath,
    [executable, "--project", project, "--json", ...args, "--stdin"],
    { input: JSON.stringify(input), encoding: "utf8", windowsHide: true, env })).data;
  cli(["init"]);
  cli(["settings"], { autoMode: true, reviewMode: "human" });
  const draft = cli(["create"], plannedDraft({ title: "Another thread" }));
  const goalId = randomUUID();
  const binding = managerGoalBinding(project);
  const setStatus = (status: string) => writeJson(binding, { provider: "codex", id: goalId, goal: { status } });
  setStatus("active");
  const state: IterativeGoalState = { enabled: true, goalId, questions: [],
    rules: [{ kind: "draft", scope: "board" }] };
  const read = () => boardDecisions(state, cli(["list", "--compact"]), () => false)!;
  const checkDecision = (kind: string, pending: boolean) => {
    saveIterativeGoal(project, state);
    const report = cli(["manager-status"]);
    assert.equal(report.conditionKind, kind);
    assert.equal(report.event, pending ? draft.id : "board");
    assert.equal(report.satisfied, pending);
    assert.equal(report.status, pending ? "pending" : "waiting");
    assert.ok(report.lines.some((line: string) => line.includes(kind)));
    assert.deepEqual(readIterativeGoal(project, goalId), state);
  };
  checkDecision("draft", false);
  assert.deepEqual(read().reasons, []);
  const required = () => {
    saveIterativeGoal(project, { ...state, rules: [], requiredDraftId: draft.id });
    return cli(["manager-status"]);
  };
  const waiting = required();
  assert.deepEqual([waiting.event, waiting.conditionKind, waiting.satisfied, waiting.status],
    [draft.id, "draft", false, "waiting"]);
  confirmFixtureDraft(project, draft.id);
  const available = required();
  assert.deepEqual([available.event, available.conditionKind, available.satisfied, available.status],
    [draft.id, "draft", true, "pending"]);
  assert.match(available.next, /утверждения/);
  assert.ok(available.lines.includes(available.reason));
  saveIterativeGoal(project, state);
  assert.deepEqual(read().reasons, [{ kind: "draft", id: draft.id, revision: draft.revision }]);
  checkDecision("draft", true);
  const approval = { actor: "manager", goalDecision: goalId, revision: draft.revision };
  setStatus("paused");
  assert.throws(() => cli(["approve", draft.id], approval),
    (error: { stdout: string }) => JSON.parse(error.stdout).error.code === "AUTO_QUEUE_PAUSED");
  setStatus("active");
  cli(["approve", draft.id], approval);
  assert.deepEqual(read().reasons, []);
  checkDecision("draft", false);
  state.rules = [{ kind: "question", scope: "board" }];
  checkDecision("question", false);
  state.rules = [{ kind: "draft", scope: "board" }];
  const text = "Когда запускать проверку?";
  const ask = (to: string) => cli(["expert-message", draft.id], { to, kind: "question", text }).sequence;
  const owner = ask("owner");
  const manager = ask("manager");
  assert.deepEqual(read().reasons, []);
  state.rules = [{ kind: "question", scope: "board" }];
  const revision = cli(["show", draft.id]).revision;
  assert.deepEqual(read().reasons, [{ kind: "question", id: draft.id, revision, sequence: manager }]);
  checkDecision("question", true);
  state.decisions = read().decisions;
  checkDecision("question", false);
  assert.deepEqual(read().reasons, []);
  const basis = "Менеджер решает: " + text;
  writeBoardProjectRules(project, { revision: readBoardProjectRules(project).revision, text: basis });
  assert.deepEqual(read().reasons, [{ kind: "question", id: draft.id, revision, sequence: owner, basis }]);
  const answer = { actor: "manager", to: draft.id, kind: "decision", goalDecision: goalId, revision, text: "Сейчас" };
  cli(["expert-message", draft.id], { ...answer, replyTo: owner, resolution: "delegated", basis });
  const event = cli(["show", draft.id]).history.at(-1);
  assert.equal(event.actor, "manager");
  assert.deepEqual(event.managerResolution, { question: owner, method: "delegated", basis });
  cli(["expert-message", draft.id], { ...answer, replyTo: manager });
  assert.deepEqual(read().reasons, []);
  assert.throws(() => cli(["expert-message", draft.id], { ...answer, replyTo: manager }),
    (error: { stdout: string }) => JSON.parse(error.stdout).error.code === "REVISION_CONFLICT");
  const technical = "Менеджер решает технические вопросы реализации и проверки.";
  const question = { kind: "question", to: "owner", technical: true, text: "Какие примеры проверить при обновлении пакета?" };
  const sequence = cli(["expert-message", draft.id], question).sequence;
  assert.deepEqual(read().reasons, []);
  writeBoardProjectRules(project, { revision: readBoardProjectRules(project).revision, text: technical });
  cli(["expert-message", draft.id], { ...question, text: "Требуется личное подтверждение владельца. Начинаем?" });
  cli(["expert-message", draft.id], { ...question, technical: undefined, text: technical });
  assert.deepEqual(read().reasons, [{ kind: "question", id: draft.id, revision, sequence, basis: technical }]);
  cli(["expert-message", draft.id], { ...answer, replyTo: sequence, resolution: "delegated", basis: technical });
  assert.deepEqual(read().reasons, []);
  for (const proposal of [
    "Владелец должен лично одобрить переход. Обновляем версию?",
    "Можно ли убрать обязательную поддержку Linux?",
    "Какие тесты запустить? Откажемся от Linux?",
    "Which tests should we run without Linux?",
    "Можно ли ослабить критерий 1?",
    "May we relax criterion 1?",
    "Заменим требование к версии?",
  ]) {
    const replyTo = cli(["expert-message", draft.id], { ...question, text: proposal }).sequence;
    assert.deepEqual(read().reasons, [], proposal);
    assert.throws(() => cli(["expert-message", draft.id], {
      ...answer, replyTo, resolution: "delegated", basis: technical,
    }), (error: { stdout: string }) => JSON.parse(error.stdout).error.code === "INVALID_INPUT");
    assert.ok(cli(["show", draft.id]).openOwnerQuestionSequences.includes(replyTo));
  }
  for (const text of [
    "Какой алгоритм выбрать?",
    "Какие тесты запустить?",
    "Which examples should we check when updating the package?",
    "Which tests should we run?",
    "Which algorithm should we choose?",
  ]) {
    const replyTo = cli(["expert-message", draft.id], { ...question, text }).sequence;
    assert.deepEqual(read().reasons, [
      { kind: "question", id: draft.id, revision, sequence: replyTo, basis: technical },
    ]);
    cli(["expert-message", draft.id], { ...answer, replyTo, resolution: "delegated", basis: technical });
    assert.deepEqual(read().reasons, []);
  }
  const personal = "Владелец должен лично одобрить переход. Обновляем версию?";
  const personalRule = "Менеджер решает: " + personal;
  writeBoardProjectRules(project, { revision: readBoardProjectRules(project).revision, text: personalRule });
  const personalSequence = cli(["expert-message", draft.id], { ...question, text: personal }).sequence;
  assert.deepEqual(read().reasons, []);
  assert.throws(() => cli(["expert-message", draft.id], {
    ...answer, replyTo: personalSequence, resolution: "delegated", basis: personalRule,
  }), (error: { stdout: string }) => JSON.parse(error.stdout).error.code === "INVALID_INPUT");
  const repeat = ask("manager");
  assert.deepEqual(read().reasons, [{ kind: "question", id: draft.id, revision, sequence: repeat }]);
});

test("a goal rechecks CLI cards, profile and capacity before recording a wait or resuming", async t => {
  const root = mkdtempSync(join(tmpdir(), "goal-decision-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
  });
  const profile = join(root, "profile");
  const project = join(root, "first board");
  const other = join(root, "second board");
  const executable = await fixtureCli();
  const env = { ...process.env, NODE_COMPILE_CACHE: join(dirname(executable), "cache") };
  const cli = (path: string, args: string[], input = {}) => {
    const result = execFileSync(process.execPath, [executable, "--project", path, "--json", ...args, "--stdin"],
      { input: JSON.stringify(input), encoding: "utf8", windowsHide: true, env });
    return JSON.parse(result).data;
  };
  mkdirSync(profile);
  for (const path of [project, other]) {
    mkdirSync(path);
    cli(path, ["init"]);
    cli(path, ["settings"], { autoMode: true, reviewMode: "human" });
  }
  const untouched = cli(other, ["list", "--compact"]);
  const draft = cli(project, ["create"], plannedDraft({ title: "Check the goal" }));
  confirmFixtureDraft(project, draft.id);
  cli(project, ["approve", draft.id], { revision: draft.revision });
  const state = { goalId: "active", enabled: true, intervalMs: 60000, questions: [], step: "Waiting for: old profile T-0001" };
  saveIterativeGoal(project, state);
  const slots = [{ id: "slot", owner: process.pid, kind: "slot", role: "executor", task: draft.id }] as const;
  const read = (busy: boolean) => goalDecision(cli(project, ["list", "--compact"]),
    readIterativeGoal(project, state.goalId), "thread", profile, busy ? [...slots] : [], 1);
  const verify = (decision: ReturnType<typeof read>, busy: boolean, path = project) =>
    onBoard(locateBoard(path), store => verifyGoalDecision(store, decision, state, "active", "thread", busy ? [...slots] : [], 1));
  const conflict = { code: "REVISION_CONFLICT" };
  const ready = read(false);
  verify(ready, false);
  const board = cli(project, ["list", "--compact"]);
  const timedLog = structuredClone(board);
  timedLog.tasks[0].activity.work = { at: new Date().toISOString(), sequence: 100 };
  for (const scope of ["board", draft.id, "T-9999"]) {
    const watching: IterativeGoalState = {
      ...state, rules: [{ kind: "idle", scope, durationMs: 60000 }]
    };
    const before = goalDecision(board, watching, "thread", profile, [], 1);
    const after = goalDecision(timedLog, watching, "thread", profile, [], 1);
    assert.equal(sameGoalDecision(before, after), scope === "T-9999");
  }
  for (const entries of [[], [...slots]]) {
    const report = goalDecision(board, state, "thread", profile, entries, 1, 4);
    const occupied = new Set(entries.map(entry => entry.task));
    const queue = goalQueueCondition(board.tasks, board.tasks, occupied, 1, Date.now(), board.settings.autoQueue, 4);
    assert.equal(report.waitFor, queue.waitFor);
    assert.equal(queue.ready, 1 - entries.length);
  }
  assert.deepEqual(ready.facts.ready, [draft.id]);
  assert.ok(sameGoalDecision(ready, read(false)));
  assert.equal(sameGoalDecision(ready, read(true)), false);
  assert.throws(() => verify(ready, true), conflict);
  assert.throws(() => verify(ready, false, other), conflict);
  const configure = async (version: number) => {
    const rule = { name: "Rust", program: "cargo", args: ["test"], cwd: ".", mode: version ? "off" : "required",
      stages: ["review"], seconds: 120, patterns: ["**/*.rs"] };
    await projectChecks(profile, () => project, project, { version, index: 0, rule }, async () => true);
  };
  await configure(0);
  assert.throws(() => verify(ready, false), conflict);
  const old = read(false);
  assert.equal(sameGoalDecision(ready, old), false);
  const blocked = cli(project, ["block", draft.id], { allowUnstarted: true, reason: "Owner approval", condition: "Confirm the rule" });
  assert.throws(() => verify(old, false), conflict);
  const waiting = read(true);
  verify(waiting, true);
  const checks = cli(project, ["project-checks", "show", "--profile", profile]);
  assert.equal(waiting.facts.checks.version, 1);
  assert.equal(waiting.facts.checks.fingerprint, checks.fingerprint);
  assert.equal(waiting.facts.checks.status, checks.status);
  assert.equal(waiting.facts.cards[0].revision, blocked.revision);
  assert.equal(waiting.facts.cards[0].reason, blocked.blocked.reason);
  assert.equal(waiting.facts.cards[0].nextStep, blocked.blocked.condition);
  assert.equal(waiting.facts.freeExecutorSlots, 0);
  assert.deepEqual(waiting.facts.ready, []);
  await configure(1);
  const resumed = cli(project, ["unblock", draft.id], { revision: blocked.revision, reason: "Confirmed" });
  const current = read(false);
  verify(current, false);
  assert.equal(sameGoalDecision(waiting, current), false);
  assert.equal(current.facts.cards[0].revision, resumed.revision);
  assert.equal(current.facts.cards[0].reason, undefined);
  assert.equal(current.facts.cards[0].nextStep, resumed.nextStep);
  assert.equal(current.facts.checks.version, 2);
  assert.equal(current.facts.freeExecutorSlots, 1);
  assert.deepEqual(current.facts.ready, [draft.id]);
  assert.doesNotMatch(JSON.stringify(current.facts), /old profile|Owner approval|Confirm the rule/);
  const paused = { ...state, enabled: false };
  saveIterativeGoal(project, paused);
  assert.throws(() => verify(current, false), conflict);
  assert.deepEqual(readIterativeGoal(project, state.goalId), paused);
  assert.deepEqual(cli(other, ["list", "--compact"]), untouched);
});
