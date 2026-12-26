import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { onBoard } from "../src/cli/storage.ts";
import { matchesQueuedExecutor, recordReviewReturnFailure, runtimeEntries } from "../src/desktop/board-runtime.ts";

test("queue controls persist, reject stale edits and gate an automatic start under the board lock", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-auto-controls-"));
  t.after(() => {
    rmSync(project, { recursive: true, maxRetries: 3 });
    assert.equal(existsSync(project), false);
  });
  const cli = (args: string[], input?: unknown) => {
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning",
      fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)), "--project", project, "--json", ...args,
      ...(input === undefined ? [] : ["--stdin"])], {
      encoding: "utf8", windowsHide: true, input: input === undefined ? undefined : JSON.stringify(input),
      env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(project) },
    });
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout);
  };
  const initialized = cli(["init"], { git: false });
  assert.equal(initialized.ok, true, initialized.error?.message);
  const task = cli(["create"], plannedDraft({ title: "Controlled task", criteria: ["Done"] })).data;
  confirmFixtureDraft(project, task.id);
  const ready = cli(["approve", task.id]).data;
  assert.equal(cli(["settings"], { autoMode: true }).ok, true);
  const controls = cli(["auto-queue"], { revision: 0, order: [task.id], hold: [task.id] });
  assert.equal(controls.ok, true);
  assert.equal(cli(["auto-queue"]).data.revision, 1);
  assert.equal(cli(["auto-queue"], { revision: 0, release: [task.id] }).error.code, "REVISION_CONFLICT");
  assert.equal(cli(["start", task.id], { revision: ready.revision, autoMode: true, autoQueueRevision: 1 }).error.code, "AUTO_QUEUE_PAUSED");
  assert.equal(cli(["show", task.id]).data.status, "ready");
  assert.equal(cli(["auto-queue"], { revision: 1, hold: [task.id], release: [task.id] }).error.code, "INVALID_INPUT");
  assert.equal(cli(["auto-queue"], { revision: 1, release: [task.id] }).ok, true);
  assert.equal(cli(["start", task.id], { revision: ready.revision, autoMode: true, autoQueueRevision: 1 }).error.code, "AUTO_QUEUE_CHANGED");
  assert.equal(cli(["auto-queue"], { revision: 2, paused: true }).ok, true);
  assert.equal(cli(["start", task.id], { revision: ready.revision, autoMode: true, autoQueueRevision: 3 }).error.code, "AUTO_QUEUE_PAUSED");
  assert.equal(cli(["auto-queue"], { revision: 3, paused: false, order: [] }).ok, true);
  assert.equal(cli(["start", task.id], { revision: ready.revision, autoMode: true, autoQueueRevision: 4 }).ok, true);
  assert.equal(cli(["auto-queue"], { revision: 4, hold: [task.id] }).error.code, "INVALID_TRANSITION");

  const { revision, git } = cli(["show", task.id]).data;
  const readyMessage = cli(["message", task.id], {
    text: "Ready", readyToSubmit: { revision, head: git.base },
  });
  assert.equal(readyMessage.ok, true, readyMessage.error?.message);
  assert.equal(cli(["auto-queue"]).data.plan.next.replyTo, readyMessage.data.sequence);
  const reviewed = onBoard({ root: project, directory: join(project, ".tasks"), repository: null }, store =>
    store.save({ ...store.card(task.id), status: "review" }));
  const reason = "Carry this feedback into the next turn.";
  const returned = cli(["request-changes", task.id], { revision: reviewed.revision, reason });
  assert.equal(returned.ok, true);
  const pending = () => runtimeEntries(project).find(entry => matchesQueuedExecutor(entry, returned.data));
  const request = pending();
  assert.ok(request?.reviewReturn);
  assert.equal(cli(["auto-queue"]).data.plan.next.reason, "changes-requested");
  const oldReminder = cli(["manager-message", task.id], { text: "Submit", replyTo: readyMessage.data.sequence });
  assert.equal(oldReminder.error.code, "INVALID_TRANSITION");
  assert.equal(cli(["auto-queue"], { revision: 4, order: [task.id] }).error.code, "INVALID_TRANSITION");
  assert.equal(cli(["auto-queue"], { revision: 4, hold: [task.id] }).ok, true);
  assert.deepEqual(cli(["auto-queue"]).data.held, [task.id]);
  assert.equal(cli(["auto-queue"]).data.plan.waiting[0].reason, "paused");
  assert.deepEqual(pending(), request);
  assert.equal(cli(["show", task.id]).data.history.at(-1).text, reason);
  const dispatch = {
    revision: returned.data.revision, actor: "agent", queuedExecutor: true, autoQueueRevision: 5, launchDetails: true,
  };
  const startReturn = ["start", task.id, "--compact"];
  assert.equal(cli(startReturn, dispatch).error.code, "AUTO_QUEUE_PAUSED");
  const explicit = cli(["start", task.id], {
    revision: returned.data.revision, actor: "manager", queueExecutor: true,
  });
  assert.equal(explicit.ok, true, explicit.error?.message);
  assert.deepEqual(pending(), { ...request, manualStart: true });
  const delivered = cli(startReturn, dispatch);
  assert.equal(delivered.ok, true, delivered.error?.message);
  assert.equal(delivered.data.task.feedback, reason);
  assert.deepEqual(cli(["auto-queue"]).data.held, [task.id]);
  assert.equal(cli(["auto-queue"], { revision: 5, release: [task.id] }).ok, true);
  assert.deepEqual(cli(["auto-queue"]).data.held, []);
  assert.deepEqual(pending(), { ...request, manualStart: true });

  const manual = cli(["create"], plannedDraft({ title: "Manual start and resume", criteria: ["Done"] })).data;
  confirmFixtureDraft(project, manual.id);
  const manualReady = cli(["approve", manual.id]).data;
  const plan = () => cli(["auto-queue"]).data.plan;
  const failure = { reason: "CODEX_LAUNCH_FAILED", condition: "Retry after recovery" };
  const stale = { ...returned.data, reviewReturn: returned.data.reviewReturn - 1 };
  assert.equal(recordReviewReturnFailure(project, stale, failure), false);
  assert.equal(plan().next.action, "resume");
  assert.equal(recordReviewReturnFailure(project, returned.data, failure), true);
  const recovering = plan();
  assert.equal(recovering.next.id, manual.id);
  assert.equal(recovering.next.action, "start");
  assert.deepEqual(recovering.alternatives, []);
  assert.deepEqual(recovering.waiting, [{ id: task.id, reason: "review-return-block-pending" }]);
  assert.deepEqual(plan(), recovering);
  assert.deepEqual(pending()?.reviewReturnFailure, failure);

  assert.equal(cli(["auto-queue"], { revision: 6, paused: true, hold: [manual.id] }).ok, true);
  const started = cli(["start", manual.id], {
    revision: manualReady.revision,
    actor: "user",
    queueExecutor: true,
  });
  assert.equal(started.ok, true, started.error?.message);
  const manualRequest = () => runtimeEntries(project).find(entry => entry.kind === "queue" && entry.task === manual.id);
  assert.equal(manualRequest()?.manualStart, true);
  assert.ok(manualRequest()?.earlyLaunch);
  const threadId = "01234567-1234-5678-1234-123456789012";
  const linked = cli(["update", manual.id], {
    revision: started.data.task.revision,
    actor: "agent",
    codexThreadId: threadId,
    queuedExecutor: true,
  });
  assert.equal(linked.ok, true, linked.error?.message);
  assert.equal(manualRequest()?.manualStart, true);
  const stopped = cli(["block", manual.id], {
    revision: linked.data.revision,
    actor: "agent",
    reason: "Stopped",
    condition: "Resume explicitly",
    executorStopped: true,
  });
  assert.equal(stopped.ok, true, stopped.error?.message);
  assert.equal(manualRequest(), undefined);
  const resumed = cli(["resume", manual.id], {
    revision: stopped.data.revision,
    actor: "user",
    queueExecutor: true,
    reason: "Resume explicitly",
  });
  assert.equal(resumed.ok, true, resumed.error?.message);
  assert.equal(manualRequest()?.manualStart, true);
  assert.equal(manualRequest()?.restart?.threadId, threadId);
  assert.equal(cli(["auto-queue"]).data.paused, true);
  assert.deepEqual(cli(["auto-queue"]).data.held, [manual.id]);
});
