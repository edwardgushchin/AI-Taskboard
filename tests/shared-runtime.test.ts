import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { on, once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import type { Task } from "../src/cli/model.ts";
import { createTask } from "../src/cli/tasks.ts";
import { initializeBoard, locateBoard, onBoard, withLock, withRuntimeLock } from "../src/cli/storage.ts";
import { cachedTaskLimits, createAgentSlots, defaultAgentLimits, readProfileTaskLimits } from "../src/desktop/agent-limits.ts";
import { projectIdentity } from "../src/desktop/project-tabs.ts";
import { runtimeProcessCheck } from "../src/desktop/runtime-processes.ts";
import { activeRunSummary, enableSharedRuns } from "../src/desktop/active-runs.ts";
import { beginTurnRecovery, bindRecoveredExecutorTurn, forgetExecutor, matchesQueuedExecutor, prepareQueuedTurn, queueWriteProbeRetry,
  recordTurnRecoveryFailure, recordWriteProbeRetryFailure, rememberExecutorTurn,
  registerRuntime, runtimeEntries, runtimeTransaction, settleCrashedExecutorTurn, turnRecoveryDue,
  turnRecoveryExhausted } from "../src/desktop/board-runtime.ts";
import { rolloutStamp } from "../src/desktop/codex-queued-turn.ts";
import type { BoardWatchWorkerUpdate } from "../src/desktop/board-watch-protocol.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";
import { observedBroker, reviewBoard } from "./fixtures/watch-review.ts";

process.env.GIT_CEILING_DIRECTORIES = realpathSync(tmpdir());

function initializeInheritingBoard(project: string) {
  initializeBoard(locateBoard(project, true), store => {
    delete store.index.settings.taskLimits;
    store.saveIndex();
  });
}

test("comments and priority changes retain saved manual executor requests", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-manual-first-launch-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  initializeBoard(locateBoard(project, true), () => {});
  const cliPath = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
  const command = (args: string[], input?: Record<string, unknown>) => {
    const result = spawnSync(process.execPath,
      [cliPath, "--project", project, "--json", ...args, ...(input ? ["--stdin"] : [])],
      { encoding: "utf8", input: input && JSON.stringify(input), windowsHide: true });
    assert.equal(result.status, 0, result.stdout || result.stderr);
    return JSON.parse(result.stdout).data;
  };
  const taskCommand = (args: string[], input?: Record<string, unknown>): Task => command(args, input);
  const { id } = taskCommand(["create"], plannedDraft({
    title: "Manual first launch", criteria: ["Keep the assigned directory"], workingDirectory: project,
  }));
  confirmFixtureDraft(project, id);
  taskCommand(["approve", id]);
  taskCommand(["start", id], { actor: "user", queueExecutor: true });
  const queued = () => runtimeEntries(project).find(entry => entry.kind === "queue" && entry.task === id);
  const first = queued();
  assert.ok(first);
  assert.deepEqual(first.earlyLaunch, { cwd: project });

  // Recreate the queue entry shape written before the metadata was added.
  runtimeTransaction(project, entries => {
    const entry = entries.find(candidate => candidate.id === first.id);
    assert.ok(entry);
    delete entry.earlyLaunch;
  });
  for (const text of ["First comment", "Second comment"]) {
    const task = taskCommand(["comment", id], { text });
    const pending = queued();
    assert.ok(pending);
    assert.deepEqual(pending.earlyLaunch, { cwd: project });
    assert.equal(pending.revision, first.revision);
    assert.ok(matchesQueuedExecutor(pending, task));
  }
  forgetExecutor(project, id);
  taskCommand(["comment", id], { text: "Comment after stopping the launch" });
  assert.equal(queued(), undefined);

  const codexThreadId = "01234567-1234-5678-1234-123456789012";
  const linked = taskCommand(["update", id], { codexThreadId });
  taskCommand(["start", id], { actor: "manager", queueExecutor: true, revision: linked.revision });
  const pending = queued();
  assert.ok(pending && matchesQueuedExecutor(pending, linked));
  const promoted = taskCommand(["update", id], { revision: linked.revision, priority: "urgent" });
  assert.equal(promoted.priority, "urgent");
  const preserved = queued();
  assert.ok(preserved && matchesQueuedExecutor(preserved, promoted));
  assert.ok(matchesQueuedExecutor(preserved, linked));

  const question = command(["expert-message", id], {
    to: "manager", kind: "question", text: "Continue with the current fixture?",
  });
  const reply = { actor: "manager", to: id, replyTo: question.sequence, text: "Yes, continue." };
  const result = command(["expert-message", id], reply);
  assert.deepEqual(command(["expert-message", id], reply), result);
  const inbox = command(["expert-inbox", id], { afterSequence: question.sequence });
  assert.deepEqual(inbox.messages.map((mail: { replyTo: number }) => mail.replyTo), [question.sequence]);
  const fresh = taskCommand(["show", id]);
  assert.equal(fresh.codexThreadId, codexThreadId);
  assert.equal(fresh.revision, promoted.revision);
  assert.deepEqual(queued(), preserved);

  const stopped = taskCommand(["block", id], {
    reason: "Executor stopped", condition: "Continue manually", executorStopped: true,
  });
  taskCommand(["resume", id], {
    revision: stopped.revision, actor: "user", reason: "Continue", queueExecutor: true,
  });
  const commented = taskCommand(["comment", id], { text: "Comment while waiting for a free slot" });
  const continuation = queued();
  assert.ok(continuation && matchesQueuedExecutor(continuation, commented));
  assert.deepEqual(continuation.restart, { threadId: codexThreadId, cwd: project });

  const slots = createAgentSlots(true);
  const lease = slots.acquire(project, "executor", undefined, id, continuation.revision);
  assert.ok(lease);
  const turn = prepareQueuedTurn(project, commented, codexThreadId);
  assert.ok(turn);
  const request = { threadId: codexThreadId, clientId: turn.clientId };
  lease.run(() => rememberExecutorTurn(project, id, request));
  assert.deepEqual(forgetExecutor(project, id, true), request);
  lease();
  assert.ok(queued()?.stoppedTurn);
  assert.equal(matchesQueuedExecutor(queued()!, commented), false);

  const blocked = taskCommand(["block", id], {
    reason: "Turn outcome unconfirmed", condition: "Verify the previous turn", unconfirmedTurn: true,
  });
  assert.deepEqual(blocked.blocked?.turnRequest, request);
  assert.equal(queued(), undefined);
  const resumed = taskCommand(["resume", id], {
    revision: blocked.revision, actor: "user", reason: "Codex confirmed the previous turn ended",
  });
  assert.equal(resumed.status, "in_progress");
  assert.equal(resumed.blocked, undefined);
  assert.equal(resumed.codexThreadId, codexThreadId);
  assert.equal(resumed.workingDirectory, commented.workingDirectory);
});

test("stopping an executor before dispatch discards its unsent request", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-unsent-executor-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  initializeInheritingBoard(project);
  const slots = createAgentSlots(true);
  const task = { id: "T-0001", revision: 4, status: "in_progress" as const };
  slots.defer(project, task.id, { revision: task.revision });
  const lease = slots.acquire(project, "executor", undefined, task.id, task.revision);
  assert.ok(lease);
  assert.ok(prepareQueuedTurn(project, task, "thread"));
  assert.equal(forgetExecutor(project, task.id, true), undefined);
  lease();
  assert.equal(runtimeEntries(project).some(entry => entry.task === task.id), false);
});

test("an orphaned executor keeps its request until the old turn is confirmed", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-orphaned-executor-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  initializeInheritingBoard(project);
  const exited = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.equal(exited.status, 0);
  assert.throws(() => process.kill(exited.pid, 0), { code: "ESRCH" });
  const threadId = "01234567-1234-5678-1234-123456789012";
  const task = { id: "T-0001", revision: 4, status: "in_progress" as const, codexThreadId: threadId };
  const turnRequest = { threadId, clientId: "sent-request", turnId: "known-turn" };
  const restart = { threadId, cwd: project };
  const entries = () => runtimeEntries(project).filter(entry => entry.task === task.id);

  for (const existingQueue of [false, true]) {
    runtimeTransaction(project, runtime => {
      runtime.push({
        id: "old-slot", owner: exited.pid, kind: "slot", role: "executor",
        task: task.id, revision: task.revision, restart, turnRequest,
      });
      runtime.push({ id: "old-provider", owner: exited.pid, kind: "provider", pid: process.pid, parent: "old-slot" });
      if (existingQueue) {
        runtime.push({ id: "queue:" + task.id, owner: 0, kind: "queue", task: task.id, revision: task.revision, restart });
      }
    });
    assert.ok(entries().some(entry => entry.id === "old-slot"));
    runtimeTransaction(project, runtime => {
      const provider = runtime.find(entry => entry.id === "old-provider");
      assert.ok(provider);
      provider.pid = exited.pid;
    });
    const [pending, extra] = entries();
    assert.equal(extra, undefined);
    assert.ok(pending && matchesQueuedExecutor(pending, task));
    assert.equal(pending.resumeOnReopen, true);
    assert.equal(pending.confirmPreviousTurn, true);
    assert.deepEqual(pending.turnRequest, turnRequest);
    assert.deepEqual(prepareQueuedTurn(project, task, threadId), { ...turnRequest, recover: true, requireTerminal: true });
    forgetExecutor(project, task.id);
  }
});

test("unconfirmed recovery backs off, releases the executor slot and rechecks new evidence", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-recovery-retries-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  initializeBoard({ root: project, directory: join(project, ".tasks"), repository: null }, store => {
    store.index.settings.taskLimits = { executor: 1, manager: 0, reviewer: 1 };
    store.saveIndex();
  });
  const slots = createAgentSlots(true);
  const threadId = "01234567-1234-5678-1234-123456789012";
  const task = { id: "T-0001", revision: 4, status: "in_progress" as const, codexThreadId: threadId };
  const previous = { threadId, clientId: "old-request", turnId: "old-turn" };
  const path = join(project, "rollout.jsonl");
  writeFileSync(path, "old");
  runtimeTransaction(project, entries => {
    entries.push({ id: "queue:" + task.id, kind: "queue", owner: 0, task: task.id, revision: task.revision,
      restart: { threadId, cwd: project }, turnRequest: previous, confirmPreviousTurn: true });
  });
  const pending = () => runtimeEntries(project).find(entry => entry.kind === "queue" && entry.task === task.id)!;
  let now = 0;
  for (const pause of [15000, 60000, 300000, undefined]) {
    const previousRelease = runtimeEntries(project).find(entry => entry.kind === "executor-release");
    assert.equal(turnRecoveryDue(pending(), now), true);
    const release = slots.acquire(project, "executor", undefined, task.id, task.revision)!;
    try {
      assert.equal(slots.acquire(project, "executor", undefined, task.id, task.revision), undefined);
      assert.equal(beginTurnRecovery(project, release.id, task, previous, false, now), true);
      assert.equal(recordTurnRecoveryFailure(project, release.id, task, previous, "Unconfirmed",
        { path, stamp: rolloutStamp(path) }), true);
      assert.deepEqual(pending().turnRequest, previous);
      assert.equal(turnRecoveryDue(pending(), pause === undefined ? Number.MAX_SAFE_INTEGER : now + pause - 1), false);
    } finally {
      release();
    }
    assert.deepEqual(runtimeEntries(project).find(entry => entry.kind === "executor-release"), previousRelease);
    const unconfirmed = slots.acquire(project, "executor", undefined, "T-0002");
    assert.ok(unconfirmed);
    unconfirmed.run(() => rememberExecutorTurn(project, "T-0002", { threadId, clientId: "pending-request" }));
    unconfirmed();
    assert.deepEqual(runtimeEntries(project).find(entry => entry.kind === "executor-release"), previousRelease);
    assert.equal(turnRecoveryDue(pending(), pause === undefined ? Number.MAX_SAFE_INTEGER : now + pause - 1), false);
    const other = slots.acquire(project, "executor", undefined, "T-0002");
    assert.ok(other);
    other.run(() => rememberExecutorTurn(project, "T-0002", { threadId, clientId: "other-request", turnId: "other-turn" }));
    other();
    const released = runtimeEntries(project).find(entry => entry.kind === "executor-release");
    assert.equal(released?.id, "executor-release:" + other.id);
    assert.equal(released?.releasedTask, "T-0002");
    now += pause ?? 0;
  }
  assert.equal(turnRecoveryExhausted(pending()), true);
  const release = slots.acquire(project, "executor", undefined, task.id, task.revision)!;
  try {
    assert.equal(beginTurnRecovery(project, release.id, task, previous, false, now), false);
    assert.equal(beginTurnRecovery(project, release.id, task, previous, true, now), true);
    assert.equal(turnRecoveryDue(pending(), now), false);
    writeFileSync(path, "new history");
    assert.equal(turnRecoveryDue(pending(), now), true);
    assert.equal(beginTurnRecovery(project, release.id, task, previous, false, now), true);
    assert.equal(pending().turnRecovery?.attempts, 1);
    assert.equal(settleCrashedExecutorTurn(project, release.id, task, previous), true);
    const next = prepareQueuedTurn(project, task, threadId)!;
    assert.notEqual(next.clientId, previous.clientId);
    assert.equal(next.recover, false);
    assert.equal(bindRecoveredExecutorTurn(project, release.id, task, previous, "late-old-ack"), undefined);
    assert.equal(pending().turnRequest?.turnId, undefined);
    const accepted = { threadId, clientId: next.clientId, turnId: "new-turn" };
    release.run(() => rememberExecutorTurn(project, task.id, accepted));
    assert.equal(pending().turnRequest?.turnId, "new-turn");
    assert.deepEqual(runtimeEntries(project).find(entry => entry.id === release.id)?.turnRequest, accepted);
    assert.equal(settleCrashedExecutorTurn(project, release.id, task, previous), false);
  } finally {
    release();
  }
});

test("releasing a slot carries only unsettled sent requests into restart reconciliation", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-release-executor-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  initializeInheritingBoard(project);
  const threadId = "01234567-1234-5678-1234-123456789012";
  const task = { id: "T-0001", revision: 4, status: "in_progress" as const, codexThreadId: threadId };
  const restart = { threadId, cwd: project };

  for (const reason of [true, "quota", "budget", "reopen"] as const) {
    for (const outcome of ["unsent", "before-ack", "after-ack", "settled"] as const) {
      const release = registerRuntime(project, {
        kind: "slot", role: "executor", task: task.id, revision: task.revision, restart,
      });
      assert.ok(release);
      // A queued launch already has its own copy of the request.
      if (outcome !== "after-ack") {
        runtimeTransaction(project, entries => {
          entries.push({ id: "queue:" + task.id, kind: "queue", owner: 0, task: task.id,
            revision: task.revision, earlyLaunch: { cwd: project },
            linkedThread: { revision: task.revision, codexThreadId: threadId } });
        });
      }
      const prepared = prepareQueuedTurn(project, task, threadId);
      const clientId = prepared?.clientId ?? "active-direct-request";
      const request = {
        threadId, clientId,
        ...(outcome === "after-ack" || outcome === "settled" ? { turnId: "accepted-turn" } : {}),
      };
      if (outcome !== "unsent") {
        release.run(() => rememberExecutorTurn(project, task.id, request));
      }
      if (outcome === "before-ack") {
        assert.deepEqual(prepareQueuedTurn(project, task, threadId), { ...request, recover: true, requireTerminal: true });
      }

      release(reason, reason === "budget" && outcome === "settled", outcome === "settled");

      const [queue, extra] = runtimeEntries(project).filter(entry => entry.task === task.id);
      assert.equal(extra, undefined);
      assert.ok(queue && matchesQueuedExecutor(queue, task));
      assert.equal(queue.resumeOnReopen, reason === "reopen" ? true : undefined);
      assert.equal(queue.quotaPaused, reason === "quota" ? true : undefined);
      assert.equal(queue.budgetPaused, reason === "budget" && outcome === "settled" ? true : undefined);
      if (outcome === "before-ack" || outcome === "after-ack") {
        assert.equal(queue.confirmPreviousTurn, true);
        assert.deepEqual(queue.restart, restart);
        assert.deepEqual(queue.turnRequest, request);
        assert.deepEqual(prepareQueuedTurn(project, task, threadId), { ...request, recover: true, requireTerminal: true });
      } else {
        assert.equal(queue.confirmPreviousTurn, undefined);
        if (outcome === "unsent") {
          assert.equal(queue.turnDispatched, false);
        } else {
          assert.equal(queue.turnRequest, undefined);
        }
      }
      forgetExecutor(project, task.id);
    }
  }
});

test("blocked executor retry uses the saved directory and checks authorization and dependencies", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-manual-retry-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  initializeBoard(locateBoard(project, true), () => {});
  const cliPath = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
  const command = (args: string[], input?: Record<string, unknown>, errorCode?: string) => {
    const result = spawnSync(process.execPath, [
      cliPath, "--project", project, "--json", ...args, ...(input ? ["--stdin"] : []),
    ], { encoding: "utf8", input: input && JSON.stringify(input), windowsHide: true });
    const reply = JSON.parse(result.stdout);
    assert.equal(result.status, errorCode ? 1 : 0, result.stdout || result.stderr);
    if (errorCode) assert.equal(reply.error.code, errorCode, result.stdout);
    return reply.data;
  };
  const draft = (title: string): Task => command(["create"], plannedDraft({ title, workingDirectory: project }));
  const dependency = draft("Unfinished dependency");
  const retryDraft = plannedDraft({ title: "Retry saved executor", workingDirectory: project });
  const { id } = command(["create"], {
    ...retryDraft,
    expertTeam: {
      ...retryDraft.expertTeam,
      work: {
        ...retryDraft.expertTeam.work,
        stages: [{
          key: "verify",
          expertId: "qa-engineer",
          title: "Verification",
          criteria: ["A completed action is recorded."],
          outputs: ["evidence"],
        }],
      },
    },
  });
  confirmFixtureDraft(project, id);
  command(["approve", id]);
  command(["start", id]);
  const codexThreadId = "01234567-1234-5678-1234-123456789012";
  command(["update", id], { codexThreadId });
  const start = ["start", id, "--compact"];
  const retry = { actor: "manager", queueExecutor: true, retryExecutor: true };
  const block = { reason: "Original executor error", condition: "Fix the cause and retry" };
  const queue = () => runtimeEntries(project).filter(entry => entry.kind === "queue" && entry.task === id);

  const blocked = command(["block", id], block);
  command(start, { ...retry, revision: blocked.revision }, "INVALID_TRANSITION");
  assert.equal(queue().length, 0);
  command(["resume", id], { reason: "Prepare another block" });
  const uncertain = command(["block", id], { ...block, retryExecutor: true, unconfirmedTurn: true });
  command(start, { ...retry, revision: uncertain.revision }, "INVALID_TRANSITION");
  assert.equal(queue().length, 0);
  command(["unblock", id], { reason: "Prepare a retryable block", dependencies: [dependency.id] });
  const withDependency = command(["block", id], { ...block, retryExecutor: true, allowUnstarted: true });
  command(start, { ...retry, revision: withDependency.revision }, "DEPENDENCIES_INCOMPLETE");
  assert.equal(command(["show", id]).status, "blocked");
  assert.equal(queue().length, 0);

  command(["unblock", id], { reason: "Remove the dependency", dependencies: [] });
  const { task: beforeRetry } = command(["start", id]);
  const stage = { key: "verify", phase: "work", actor: "agent", revision: beforeRetry.revision };
  command(["expert-stage", id], { ...stage, state: "running" });
  command(["expert-stage", id], {
    ...stage,
    state: "done",
    result: "Saved before retry",
    outputs: { evidence: "One completed action" },
  });
  const current = command(["block", id], { ...block, retryExecutor: true, allowUnstarted: true });
  command(start, { ...retry, actor: "agent", revision: current.revision }, "INVALID_INPUT");
  command(start, { actor: "user", queueExecutor: true, revision: current.revision }, "INVALID_TRANSITION");
  const pending = command(start, { ...retry, revision: current.revision }).task;
  assert.equal(pending.status, "in_progress");
  assert.equal(pending.revision, current.revision + 1);
  assert.deepEqual(queue().map(entry => entry.manualRetry), [{ cwd: project, threadId: codexThreadId }]);
  assert.equal(command(start, { ...retry, revision: current.revision }).task.revision, pending.revision);
  const edited = command(["comment", id], { text: "Keep the manual retry after edits" });
  assert.equal(queue().length, 1);
  assert.ok(matchesQueuedExecutor(queue()[0], edited));
  const setDependencies = (dependencies: string[]) => onBoard(locateBoard(project), store => {
    store.save({ ...store.card(id), dependencies });
  });
  setDependencies([dependency.id]);
  command(start, { actor: "agent", queuedExecutor: true, revision: edited.revision }, "DEPENDENCIES_INCOMPLETE");
  setDependencies([]);
  const started = command(start, { actor: "agent", queuedExecutor: true, revision: edited.revision });
  assert.equal(started.cwd, project);
  const resumed = command(["show", id]);
  assert.equal(resumed.codexThreadId, codexThreadId);
  assert.ok(resumed.history.some((event: Task["history"][number]) => event.text === block.reason));
  assert.equal(resumed.expertStageStatus.work[0].state, "done");
  assert.deepEqual(resumed.expertStageStatus.work[0].run.outputs, { evidence: "One completed action" });
  forgetExecutor(project, id);
  command(start, { actor: "agent", queuedExecutor: true, revision: edited.revision }, "INVALID_TRANSITION");

  const automatic = {
    id: "automatic-checkpoint", owner: 0, kind: "queue" as const, task: id, revision: resumed.revision,
    restart: { cwd: project, threadId: codexThreadId }, automaticContinuation: true as const,
    continuation: { afterDisconnect: true }, confirmPreviousTurn: true as const,
    turnRecovery: { attempts: 2, notBefore: Date.now() + 15_000 },
  };
  runtimeTransaction(project, entries => {
    entries.push(automatic);
  });
  const manualStart = { actor: "manager", queueExecutor: true, revision: resumed.revision };
  command(start, { ...manualStart, revision: resumed.revision - 1 }, "REVISION_CONFLICT");
  setDependencies([dependency.id]);
  command(start, manualStart, "DEPENDENCIES_INCOMPLETE");
  assert.deepEqual(queue(), [automatic]);
  setDependencies([]);

  const slots = createAgentSlots(true);
  const occupied = slots.acquire(project, "executor", undefined, id, resumed.revision);
  assert.ok(occupied);
  try {
    command(start, manualStart, "CHAT_BUSY");
    assert.deepEqual(queue(), [automatic]);
  } finally {
    occupied();
  }
  command(start, manualStart);
  assert.deepEqual(queue(), [{ ...automatic, manualStart: true }]);
  command(start, manualStart);
  assert.deepEqual(queue(), [{ ...automatic, manualStart: true }]);
});

test("write probe retry persists its delay and respects shared slots and cancellation", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-write-probe-retry-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  initializeInheritingBoard(project);
  const first = createAgentSlots(true);
  first.configure({ executor: 1, manager: 0, reviewer: 1 });
  first.remember(project);
  const task = { id: "T-0001", revision: 4, status: "in_progress" as const };
  const initial = first.acquire(project, "executor", undefined, task.id);
  assert.ok(initial?.id);
  const retry = { cwd: project, fullAccess: false, windowsSandbox: "mxc" as const, notBefore: Date.now() + 60_000 };
  assert.ok(queueWriteProbeRetry(project, initial.id, task, retry, undefined, undefined));
  initial();

  const reopened = createAgentSlots(true);
  reopened.remember(project);
  const pending = runtimeEntries(project).find(entry => entry.kind === "queue");
  assert.ok(pending);
  assert.deepEqual(pending.writeProbeRetry, retry);
  assert.ok(matchesQueuedExecutor(pending, { ...task, revision: 5 }));
  assert.equal(matchesQueuedExecutor(pending, { ...task, status: "blocked" }), false);
  assert.equal(reopened.acquire(project, "executor", undefined, task.id, task.revision), undefined);
  runtimeTransaction(project, entries => {
    const queued = entries.find(entry => entry.id === pending.id);
    assert.ok(queued?.writeProbeRetry);
    queued.writeProbeRetry.notBefore = 0;
  });

  const occupied = first.acquire(project, "executor", undefined, "T-0002");
  assert.ok(occupied);
  assert.equal(reopened.acquire(project, "executor", undefined, task.id, task.revision), undefined);
  occupied();
  const attempt = reopened.acquire(project, "executor", undefined, task.id, task.revision);
  assert.ok(attempt?.id);
  assert.equal(first.acquire(project, "executor", undefined, task.id, task.revision), undefined);
  assert.ok(recordWriteProbeRetryFailure(project, attempt.id, task, "retry interrupted"));
  assert.equal(runtimeEntries(project).find(entry => entry.id === pending.id)?.writeProbeRetry?.failure, "retry interrupted");
  const threadId = "01234567-1234-5678-1234-123456789012";
  const turn = prepareQueuedTurn(project, task, threadId);
  assert.ok(turn);
  assert.equal(turn.recover, false);
  attempt("quota");
  const recovery = first.acquire(project, "executor", undefined, task.id, task.revision);
  assert.ok(recovery?.id);
  assert.deepEqual(prepareQueuedTurn(project, task, threadId), turn);
  assert.equal(recordWriteProbeRetryFailure(project, recovery.id, task, "wrong chat", { unconfirmedTurn: true }), false);
  assert.equal(recordWriteProbeRetryFailure(project, recovery.id, task, "old reply", { rejectedClientId: "another-request" }), false);
  assert.ok(recordWriteProbeRetryFailure(project, recovery.id, task, "server rejected start", { rejectedClientId: turn.clientId }));
  const rejected = runtimeEntries(project).find(entry => entry.id === pending.id);
  assert.equal(rejected?.turnRequest, undefined);
  assert.equal(rejected?.writeProbeRetry?.failure, "server rejected start");
  forgetExecutor(project, task.id);
  assert.equal(queueWriteProbeRetry(project, recovery.id, task, retry, undefined, undefined), false);
  recovery();
  assert.equal(runtimeEntries(project).some(entry => entry.task === task.id), false);
});

test("blocking an unconfirmed write probe turn retains its identity until the card is blocked", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-unconfirmed-write-probe-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  initializeBoard(locateBoard(project, true), () => {});
  const slots = createAgentSlots(true);
  slots.remember(project);
  const threadId = "01234567-1234-5678-1234-123456789012";
  const task = { id: "T-0001", revision: 4, status: "in_progress" as const, codexThreadId: threadId };
  const initial = slots.acquire(project, "executor", undefined, task.id);
  assert.ok(initial?.id);
  assert.ok(queueWriteProbeRetry(project, initial.id, task, {
    cwd: project, fullAccess: true, threadId, notBefore: 0,
  }, undefined, undefined));
  const turn = prepareQueuedTurn(project, task, threadId);
  assert.ok(turn);
  assert.ok(recordWriteProbeRetryFailure(project, initial.id, task, "access revoked", { unconfirmedTurn: true }));
  initial();
  const pending = runtimeEntries(project).find(entry => matchesQueuedExecutor(entry, task));
  assert.equal(pending?.turnRequest?.clientId, turn.clientId);
  assert.equal(pending?.writeProbeRetry?.unconfirmedTurn, true);
  assert.equal(pending?.writeProbeRetry?.failure, "access revoked");
  forgetExecutor(project, task.id);
  assert.equal(runtimeEntries(project).some(entry => matchesQueuedExecutor(entry, task)), false);
});

test("shared defaults, overrides and canonical aliases use one pool without interrupting current leases", t => {
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-shared-limits-"));
  t.after(() => rmSync(scratch, { recursive: true, maxRetries: 5 }));
  const project = join(scratch, "board"), alias = join(scratch, "alias"), other = join(scratch, "other");
  for (const path of [project, other]) {
    mkdirSync(path);
    initializeInheritingBoard(path);
  }
  symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir");
  const a = createAgentSlots(true), b = createAgentSlots(true);
  a.configure({ executor: 2, manager: 1, reviewer: 1 }); a.remember(project); b.remember(alias); b.remember(other);
  assert.equal(b.available(alias, "executor"), 2);
  const first = a.acquire(project, "executor", undefined, "T-0001")!;
  assert.ok(first); assert.equal(b.acquire(alias, "executor", undefined, "T-0001"), undefined);
  const second = b.acquire(projectIdentity(alias), "executor", undefined, "T-0002")!; assert.ok(second);
  a.configure({ executor: 1, manager: 1, reviewer: 1 });
  assert.equal(b.inherited(alias).executor, 1); assert.equal(b.available(alias, "executor"), 0);
  assert.equal(runtimeEntries(alias).filter(entry => entry.kind === "slot").length, 2);
  const review = b.acquire(alias, "reviewer", { reviewer: 2 }, "review:T-0002")!;
  assert.ok(review, "a review can run while the work limit is full");
  assert.equal(a.acquire(project, "reviewer", undefined, "T-0002"), undefined);
  assert.equal(a.acquire(project, "reviewer", undefined, "review:T-0003"), undefined);
  review();
  first(); first(); assert.equal(b.available(alias, "executor"), 0);
  second(); assert.equal(b.available(alias, "executor"), 1);
  onBoard(locateBoard(project), store => { store.index.settings.taskLimits = { executor: 0, manager: 2 }; store.saveIndex(); });
  assert.equal(b.available(alias, "executor"), Infinity); assert.equal(b.available(alias, "manager"), Infinity);
  const discussion = a.claim(project, "T-0003")!; assert.ok(discussion);
  assert.equal(b.acquire(alias, "executor", undefined, "T-0003"), undefined);
  assert.equal(b.available(other, "manager"), Infinity);
  discussion();
  assert.equal(runtimeEntries(project).filter(entry => entry.kind === "slot" || entry.kind === "task").length, 0);
});

test("an unavailable board index closes admissions while other boards and active leases stay usable", t => {
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-unavailable-limits-"));
  const project = join(scratch, "board");
  const other = join(scratch, "other");
  t.after(() => rmSync(scratch, { recursive: true, maxRetries: 5 }));
  mkdirSync(project);
  mkdirSync(other);
  initializeInheritingBoard(project);
  initializeInheritingBoard(other);
  const slots = createAgentSlots(true);
  slots.remember(project);
  slots.remember(other);
  const release = slots.acquire(project, "reviewer", undefined, "T-0001");
  assert.ok(release);
  const index = join(project, ".tasks", "board.json");
  renameSync(index, index + ".offline");
  try {
    assert.equal(slots.available(project, "reviewer"), 0);
    assert.ok(slots.available(other, "reviewer") > 0);
    assert.equal(runtimeEntries(project).some(entry => entry.task === "T-0001"), true);
  } finally {
    renameSync(index + ".offline", index);
    release();
  }
  assert.ok(slots.available(project, "reviewer") > 0);
  const offline = join(scratch, "offline");
  renameSync(project, offline);
  try {
    assert.deepEqual(runtimeEntries(project), []);
    assert.equal(slots.available(project, "reviewer"), 0);
    assert.ok(slots.available(other, "reviewer") > 0);
  } finally {
    renameSync(offline, project);
  }
  assert.ok(slots.available(project, "reviewer") > 0);
});

test("a profile save only replaces an older shared task limit", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-profile-limits-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  initializeInheritingBoard(project);
  const first = createAgentSlots(true), second = createAgentSlots(true);
  first.configure({ executor: 4, manager: 0, reviewer: 3 }, 10);
  first.remember(project);
  const active = first.acquire(project, "executor", undefined, "T-0001");
  assert.ok(active);
  try {
    second.configure({ executor: 1, manager: 0, reviewer: 1 }, 20);
    second.remember(project);
    first.remember(project);
    // A save that reached the shared lock late must also keep the newer limits.
    first.configure({ executor: 2, manager: 0, reviewer: 2 }, 15);
    assert.equal(first.available(project, "executor"), 0);
    assert.equal(first.acquire(project, "executor", undefined, "T-0002"), undefined);
    assert.equal(first.available(project, "reviewer"), 1);
    assert.deepEqual(second.inherited(project), { executor: 1, manager: 0, reviewer: 1 });
  } finally {
    active();
  }
  assert.equal(second.available(project, "executor"), 1);
});

test("legacy profile limits replace undated caches but respect a newer explicit save", t => {
  const profile = mkdtempSync(join(tmpdir(), "taskboard-legacy-limits-"));
  t.after(() => rmSync(profile, { recursive: true, maxRetries: 5 }));
  const path = join(profile, "task-limits.json");
  const legacyLimits = { executor: 1, manager: 0, reviewer: 1 };
  const modernLimits = { executor: 4, manager: 0, reviewer: 2 };
  writeFileSync(path, JSON.stringify(legacyLimits));
  utimesSync(path, 100, 100);
  const preference = readProfileTaskLimits(profile);
  assert.ok(preference);
  const legacyCache = { id: "task-defaults", owner: 0, kind: "defaults" as const,
    limits: { executor: 5, manager: 0, reviewer: 1 } };
  const builtInCache = { ...legacyCache, id: "task-defaults-v2", limits: { executor: 3, manager: 0, reviewer: 2 } };
  assert.deepEqual(cachedTaskLimits([legacyCache], preference), legacyLimits);
  assert.deepEqual(cachedTaskLimits([builtInCache], preference), legacyLimits);
  assert.deepEqual(cachedTaskLimits([{ ...builtInCache, limits: modernLimits, limitsSavedAt: 100_001 }], preference), modernLimits);
  writeFileSync(path, JSON.stringify({ ...legacyLimits, savedAt: 100_000 }));
  utimesSync(path, 200, 200);
  assert.deepEqual(cachedTaskLimits([{ ...builtInCache, limits: modernLimits, limitsSavedAt: 100_001 }],
    readProfileTaskLimits(profile)), modernLimits);
});

test("runtime snapshots and reservations stay responsive during a board transaction", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-runtime-lock-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  const location = locateBoard(project, true);
  initializeInheritingBoard(project);
  const slots = createAgentSlots(true);
  slots.remember(project);
  withLock(location.directory, () => {
    assert.equal(slots.available(project, "executor"), defaultAgentLimits.executor);
    const release = slots.acquire(project, "executor", undefined, "T-0001")!;
    assert.ok(release);
    assert.equal(runtimeEntries(project).some(entry => entry.task === "T-0001"), true);
    release();
    assert.equal(runtimeEntries(project).some(entry => entry.task === "T-0001"), false);
  });
});

test("PID reuse preserves inaccessible providers and reconciles each board once", async t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-pid-"));
  t.after(() => rmSync(root, { recursive: true, maxRetries: 5 }));
  const projects = ["one", "two"].map(name => {
    const path = join(root, name);
    mkdirSync(path);
    initializeInheritingBoard(path);
    return { path };
  });
  enableSharedRuns();
  const task = { id: "T-0001", revision: 4, status: "in_progress" as const, codexThreadId: "thread" };
  const turnRequest = { threadId: task.codexThreadId, clientId: "client", turnId: "sent" };
  const slots = createAgentSlots(true);
  for (const { path } of projects) {
    slots.remember(path);
    runtimeTransaction(path, entries => {
      const old = { owner: process.pid, startedAt: 100, role: "executor" as const };
      entries.push(
        { ...old, kind: "slot", id: "slot", task: task.id, revision: task.revision,
          restart: { threadId: task.codexThreadId, cwd: path }, turnRequest },
        { ...old, kind: "provider", id: "provider", pid: process.ppid, parent: "slot" },
        { ...old, kind: "turn", id: "turn", parent: "provider" },
      );
    });
  }
  const path = projects[0].path;
  let calls = 0;
  const check = runtimeProcessCheck(path, async pids => {
    assert.deepEqual(pids, calls === 0 ? [process.pid, process.ppid] : [process.ppid]);
    calls++;
    const starts = new Map<number, number>();
    if (calls === 1) {
      starts.set(process.pid, 200);
    }
    if (calls === 2) {
      starts.set(process.ppid, 200);
      // Another writer has acquired a different slot during the OS query.
      runtimeTransaction(path, entries => {
        entries.push({ id: "new", kind: "slot", owner: process.ppid, startedAt: 201, role: "reviewer" });
      });
    }
    return starts;
  });
  for (let i = 0; i < 100; i++) {
    await check(runtimeEntries(path), i);
  }
  assert.equal(calls, 1);
  assert.equal(slots.acquire(path, "executor", undefined, task.id), undefined);
  assert.equal(activeRunSummary(projects).total, 2);
  await check(runtimeEntries(path), 30_000);
  assert.equal(calls, 2);
  const summary = activeRunSummary(projects);
  assert.equal(summary.total, 1);
  assert.deepEqual(summary.details.map(board => board.executor.used), [0, 1]);
  assert.deepEqual(summary.details.map(board => board.operations.map(op => op.kind)), [["review"], ["execution"]]);
  for (let i = 0; i < 3; i++) {
    const pending = runtimeEntries(path).filter(entry => matchesQueuedExecutor(entry, task));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].revision, task.revision);
    assert.equal(pending[0].resumeOnReopen, true);
    assert.deepEqual(pending[0].restart, { threadId: task.codexThreadId, cwd: path });
    assert.deepEqual(prepareQueuedTurn(path, task, task.codexThreadId),
      { ...turnRequest, recover: true, requireTerminal: true });
  }
  assert.doesNotThrow(() => process.kill(process.ppid, 0));
  const other = projects[1].path;
  const verify = runtimeProcessCheck(other, async () => new Map([[process.pid, 200], [process.ppid, 90]]));
  await verify(runtimeEntries(other));
  assert.equal(activeRunSummary(projects).total, 1);
  runtimeTransaction(other, entries => {
    const index = entries.findIndex(entry => entry.kind === "provider");
    assert.ok(index >= 0);
    entries.splice(index, 1);
  });
  assert.equal(activeRunSummary(projects).total, 0);
  assert.equal(runtimeEntries(other).filter(entry => matchesQueuedExecutor(entry, task)).length, 1);
});

test("Windows releases stale slots across repeated checks without losing live reservations",
  { skip: process.platform !== "win32" }, async t => {
    const project = mkdtempSync(join(tmpdir(), "taskboard-pid-cycle-"));
    t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
    initializeInheritingBoard(project);
    const check = runtimeProcessCheck(project);
    for (let cycle = 0; cycle < 8; cycle++) {
      const release = registerRuntime(project, { kind: "slot", role: "executor" })!;
      runtimeTransaction(project, entries => {
        entries.push({ kind: "slot", id: "legacy", owner: process.pid, startedAt: 1 });
      });
      const entries = await check(runtimeEntries(project), cycle * 300_000);
      assert.deepEqual(entries.filter(entry => entry.kind === "slot").map(entry => entry.id), [release.id]);
      release();
      assert.equal(runtimeEntries(project).some(entry => entry.kind === "slot"), false);
      // Node closes the process handle after delivering the execFile callback.
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(process.getActiveResourcesInfo().includes("ProcessWrap"), false);
    }
  });

test("board watcher publishes queued requests before and during a busy board read", async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-runtime-watch-"));
  let watch: Worker | undefined;
  t.after(async () => {
    await watch?.terminate();
    rmSync(project, { recursive: true, maxRetries: 5 });
  });
  initializeBoard(locateBoard(project, true, false, true), () => {}, "manual");
  const location = locateBoard(project);
  let expected = "T-0001";
  const queue = (task: string) => runtimeTransaction(project, entries => {
    entries.push({ id: "queue:" + task, kind: "queue", owner: 0, task, revision: 1 });
  });
  queue(expected);
  const worker = watch = new Worker(new URL("../src/cli/main.ts", import.meta.url), {
    workerData: { boardWatchProject: project },
  });
  const waitFor = (label: string, predicate: (message: BoardWatchWorkerUpdate) => boolean) => new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error("Watcher did not publish " + label)), 8000);
    const receive = (message: BoardWatchWorkerUpdate) => {
      if ("snapshot" in message && message.startupFailed) finish(new Error(message.snapshot));
      else if (predicate(message)) finish();
    };
    function finish(error?: Error) {
      clearTimeout(timeout);
      worker.off("message", receive);
      worker.off("error", finish);
      if (error) reject(error);
      else resolve();
    }
    worker.on("message", receive);
    worker.once("error", finish);
  });
  const queuePublished = (message: BoardWatchWorkerUpdate) =>
    "runtime" in message && message.runtime.some(entry => entry.kind === "queue" && entry.task === expected);
  // Neither reading the task list nor persisting initial defaults can proceed yet.
  await withLock(location.directory, () =>
    withRuntimeLock(location.directory, () => waitFor(expected, queuePublished)));
  await waitFor("the board after releasing its lock", message => "snapshot" in message && JSON.parse(message.snapshot).ok);
  await withLock(location.directory, () => {
    expected = "T-0002";
    queue(expected);
    return waitFor(expected, queuePublished);
  });
  if (process.platform === "win32") {
    expected = "T-0003";
    runtimeTransaction(project, entries => {
      entries.push({ kind: "slot", id: "legacy", role: "executor", task: expected, revision: 1,
        owner: process.pid, startedAt: 1, restart: { threadId: "saved", cwd: project } });
    });
    await waitFor("a continuation after Windows reused a PID", queuePublished);
    assert.equal(runtimeEntries(project).some(entry => entry.id === "legacy" && entry.kind === "slot"), false);
  }
});


test("board watcher shares review checks and releases Git and subscriptions on switch", { timeout: 90_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "board watch git ")));
  const broker = observedBroker();
  const exit = once(broker, "exit");
  t.after(async () => {
    if (broker.connected) {
      broker.disconnect();
    }
    await exit;
    rmSync(root, { recursive: true, maxRetries: 5 });
  });
  const messages = on(broker, "message", { signal: t.signal });
  const running = new Set<number>();
  const retired = new Set<number>();
  const commands: string[][] = [];
  async function next() {
    const { value } = await messages.next();
    assert.ok(value);
    const [update] = value;
    if (update.command) {
      commands.push(update.command);
      running.add(update.pid);
    }
    if (update.closed) {
      running.delete(update.closed);
    }
    assert.ok(!retired.has(update.id), "Delivery after unsubscribe");
    return update;
  }
  async function snapshot(id: number) {
    for (;;) {
      const update = await next();
      if (update.id !== id || !update.snapshot) {
        continue;
      }
      const result = JSON.parse(update.snapshot);
      assert.ok(result.ok, update.snapshot);
      return result.data;
    }
  }
  for (const id of [1, 2]) {
    const project = join(root, "board " + id);
    mkdirSync(project);
    const { location, git, base } = reviewBoard(project);
    commands.length = 0;
    // Handoff suppresses unrelated maintenance while the new worker starts.
    broker.send({ action: "subscribe", id, project, preparing: true });
    const first = await snapshot(id);
    assert.equal(first.project, project);
    assert.equal(first.tasks[0].reviewApproved, true);
    assert.equal(first.tasks[1].reviewApproved, true);
    assert.equal(commands.filter(args => args.includes("refs/heads/main^{commit}")).length, 1);
    // One discovery at startup and one list shared by the two submissions.
    assert.equal(commands.filter(args => args[0] === "worktree").length, 2);
    assert.equal(commands.filter(args => args[0] === "status").length, 2);
    if (id === 1) {
      const file = join(project, ".worktrees", "T-0001", "tracked");
      writeFileSync(file, "edited");
      let board = await snapshot(id);
      while (board.tasks[0].reviewApproved) {
        board = await snapshot(id);
      }
      assert.equal(board.tasks[1].reviewApproved, true);
      writeFileSync(file, "original");
      while (!board.tasks[0].reviewApproved) {
        board = await snapshot(id);
      }
      git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "Advance");
      const head = git("rev-parse", "HEAD");
      while (board.tasks[0].reviewTargetHead !== head) {
        board = await snapshot(id);
      }
      assert.equal(board.tasks[0].reviewApproved, false);
      git("update-ref", "refs/heads/main", base, head);
      onBoard(location, store => {
        store.create(createTask(store.allocateId(), { actor: "user", title: "New card" }));
      });
      while (!board.tasks[0].reviewApproved || board.tasks.length !== 3) {
        board = await snapshot(id);
      }
      assert.equal(board.tasks[2].title, "New card");
    }
    broker.send({ action: "unsubscribe", id });
    while ((await next()).released !== project) {
      // Drain in-flight messages until the worker has exited.
    }
    retired.add(id);
    while (running.size) {
      await next();
    }
  }
  broker.disconnect();
  assert.deepEqual(await exit, [0, null]);
});

test("board watcher runtime events skip card scans without losing mixed or missed updates", { timeout: 15_000 }, async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-watch-events-"));
  let watch: Worker | undefined;
  t.after(async () => {
    await watch?.terminate();
    rmSync(project, { recursive: true, maxRetries: 5 });
  });
  initializeBoard(locateBoard(project, true, false, true), () => {}, "manual");
  const location = locateBoard(project);
  // Control delivery and the reconciliation clock inside the worker. Counting
  // published snapshots alone would miss scans discarded by JSON comparison.
  const preload = `
    import fs from "node:fs";
    import { EventEmitter } from "node:events";
    import { syncBuiltinESMExports } from "node:module";
    import { basename } from "node:path";
    import { mock } from "node:test";
    import { parentPort } from "node:worker_threads";
    import { BoardStore } from ${JSON.stringify(new URL("../src/cli/storage.ts", import.meta.url).href)};
    const watchers = new Map();
    fs.watch = (path, options, listener) => {
      watchers.set(basename(path), listener);
      return new EventEmitter();
    };
    syncBuiltinESMExports();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    let duringRead = false;
    const indexedCards = BoardStore.prototype.indexedCards;
    const scans = mock.method(BoardStore.prototype, "indexedCards", function* () {
      yield* indexedCards.call(this);
      if (duringRead) {
        duringRead = false;
        watchers.get("tasks")("rename", "T-0001.json");
      }
    });
    parentPort.on("message", steps => {
      scans.mock.resetCalls();
      for (const step of steps) {
        if (typeof step === "number") {
          mock.timers.tick(step);
        } else if (step === "during-read") {
          duringRead = true;
        } else {
          const directory = step?.startsWith("T-") ? "tasks" : ".tasks";
          watchers.get(directory)("rename", step);
        }
      }
      parentPort.postMessage({ scans: scans.mock.callCount() });
    });
  `;
  const worker = watch = new Worker(new URL("../src/cli/main.ts", import.meta.url), {
    workerData: { boardWatchProject: project },
    execArgv: ["--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64")],
  });
  const messages = on(worker, "message", { signal: t.signal });
  async function next() {
    const { value } = await messages.next();
    assert.ok(value, "Board worker stopped before publishing the expected update");
    return value[0];
  }
  let initial = await next();
  while (!initial.snapshot) {
    initial = await next();
  }
  assert.ok(JSON.parse(initial.snapshot).ok, initial.snapshot);

  // Drain the initial limits notification before registering the first slot.
  worker.postMessage([]);
  let ready = await next();
  while (ready.runtime) {
    assert.ok(ready.runtime.every((entry: { kind: string }) => entry.kind === "defaults"));
    ready = await next();
  }
  assert.deepEqual(ready, { scans: 0 });

  const slot = registerRuntime(project, { kind: "slot", role: "executor", task: "T-0001" })!;
  // Windows checks PID creation times asynchronously. The runtime, board and
  // scan counter can arrive in any order, but each must arrive exactly once.
  async function refresh(steps: (number | string | null)[], scans: number) {
    worker.postMessage(steps);
    const updates = [await next(), await next()];
    if (scans) {
      updates.push(await next());
    }
    assert.deepEqual(updates.find(update => "scans" in update), { scans });
    const runtime = updates.find(update => "runtime" in update)?.runtime;
    assert.ok(Array.isArray(runtime));
    const snapshot = updates.find(update => "snapshot" in update)?.snapshot;
    assert.equal(Boolean(snapshot), Boolean(scans));
    return { runtime, snapshot };
  }
  const acquired = await refresh(["runtime.json", "timeline.sqlite", "timeline.sqlite-journal", 20, "runtime.json", 5], 0);
  assert.ok(acquired.runtime.some(entry => entry.id === slot.id));

  onBoard(location, store => {
    const task = createTask(store.allocateId(), { actor: "user", title: "Mixed" });
    task.status = store.index.settings.manualColumns![0].id;
    store.create(task);
  });
  slot();
  const released = await refresh(["board.json", "T-0001.json", 10, "runtime.json", 15], 1);
  assert.ok(!released.runtime.some(entry => entry.id === slot.id));
  const mixed = JSON.parse(released.snapshot).data;
  assert.equal(mixed.tasks[0].title, "Mixed");
  assert.notEqual(mixed.cardUsageStamp, JSON.parse(initial.snapshot).data.cardUsageStamp);

  onBoard(location, store => store.save({ ...store.card("T-0001"), title: "Missed" }));
  const missed = registerRuntime(project, { kind: "task", task: "T-0002" })!;
  const reconciled = await refresh([1450], 1);
  assert.ok(reconciled.runtime.some(entry => entry.id === missed.id));
  assert.equal(JSON.parse(reconciled.snapshot).data.tasks[0].title, "Missed");

  // An event without a filename can include a board change.
  missed();
  onBoard(location, store => store.save({ ...store.card("T-0001"), title: "Unknown file" }));
  const unknown = await refresh(["runtime.json", 10, null, 25], 1);
  assert.ok(!unknown.runtime.some(entry => entry.id === missed.id));
  assert.equal(JSON.parse(unknown.snapshot).data.tasks[0].title, "Unknown file");

  // A burst must not keep moving the deadline for the first change.
  worker.postMessage(["board.json", 20, "T-0001.json", 5]);
  assert.deepEqual(await next(), { scans: 1 });

  onBoard(location, store => store.save({ ...store.card("T-0001"), title: "Busy" }));
  await withLock(location.directory, async () => {
    worker.postMessage(["board.json", 25]);
    assert.deepEqual(await next(), { scans: 0 });
  });
  // No second event, still well before the next periodic scan.
  worker.postMessage([250]);
  const retry = await next();
  assert.ok(retry.snapshot, "missing retry after BOARD_BUSY");
  assert.equal(JSON.parse(retry.snapshot).data.tasks[0].title, "Busy");
  assert.deepEqual(await next(), { scans: 1 });
  worker.postMessage([500]);
  assert.deepEqual(await next(), { scans: 0 });

  // A notification during enumeration must survive publication of the old snapshot.
  worker.postMessage(["during-read", "board.json", 25]);
  assert.deepEqual(await next(), { scans: 1 });
  onBoard(location, store => store.save({ ...store.card("T-0001"), title: "Latest" }));
  worker.postMessage([25]);
  assert.equal(JSON.parse((await next()).snapshot).data.tasks[0].title, "Latest");
  assert.deepEqual(await next(), { scans: 1 });
});

test("manager context and reviewer capacity are shared with another process", t => {
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-manager-pool-"));
  t.after(() => rmSync(scratch, { recursive: true, maxRetries: 5 }));
  const project = join(scratch, "board"); mkdirSync(project);
  initializeInheritingBoard(project);
  const slots = createAgentSlots(true); slots.remember(project);
  slots.configure({ executor: 1, manager: 1, reviewer: 1 });
  const writer = slots.claim(project, "manager:context")!;
  const reviewer = slots.acquire(project, "reviewer", undefined, "review:other")!;
  const source = `import {createAgentSlots} from ${JSON.stringify(new URL("../src/desktop/agent-limits.ts", import.meta.url).href)};
    const slots=createAgentSlots(true), project=process.argv[1]; slots.remember(project);
    const writer=slots.claim(project,'manager:context'), reviewer=slots.acquire(project,'reviewer',undefined,'T-0001');
    console.log(JSON.stringify({writer:Boolean(writer),reviewer:Boolean(reviewer),executor:slots.available(project,'executor'),manager:slots.available(project,'manager')===Infinity}));
    writer?.(); reviewer?.();`;
  const probe = () => {
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", source, project], {
      encoding: "utf8", windowsHide: true, env: { ...process.env, GIT_CEILING_DIRECTORIES: scratch } });
    assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
  };
  try { assert.deepEqual(probe(), { writer: false, reviewer: false, executor: 1, manager: true }); }
  finally { reviewer(); writer(); }
  assert.deepEqual(probe(), { writer: true, reviewer: true, executor: 1, manager: true });
});
