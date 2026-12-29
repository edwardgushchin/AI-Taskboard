import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { applyAcceptance } from "../src/cli/acceptance.ts";
import { mergeDeferred } from "../src/cli/merge-waits.ts";
import { updateAutoQueue } from "../src/cli/auto-queue.ts";
import { checkPublications } from "../src/cli/queue-conditions.ts";
import { planQueue } from "../src/cli/queue-plan.ts";
import { createTask } from "../src/cli/tasks.ts";
import { nextReadyTask } from "../src/desktop/auto-queue.ts";
import { goalQueueCondition } from "../src/desktop/iterative-goal.ts";
import { initializeBoard, locateBoard, onBoard } from "../src/cli/storage.ts";
import { matchesQueuedExecutor, recordReviewReturnFailure, runtimeEntries } from "../src/desktop/board-runtime.ts";

function mergeFixture(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "taskboard-merge-wait-"));
  t.after(() => {
    rmSync(root, { recursive: true, maxRetries: 3 });
    assert.equal(existsSync(root), false);
  });
  const location = { root, directory: join(root, ".tasks"), repository: null };
  initializeBoard(location, store => {
    store.index.settings.autoMode = true;
    for (const [id, target] of [["T-0001", "refs/heads/main"], ["T-0002", "refs/heads/next"]]) {
      store.create({
        ...createTask(id, plannedDraft({ title: id, criteria: ["Done"] })),
        status: "in_progress",
        git: { target, branch: "refs/heads/" + id, base: "a".repeat(40) },
      });
    }
  });
  return location;
}

test("branch waits gate late arrivals, preserve other targets and release on submission or cancellation", t => {
  const location = mergeFixture(t);
  const id = "T-0001";
  const target = "refs/heads/main";
  const deferMerges = { id, minutes: 1, reason: "Keep target stable" };
  const change = (input: Record<string, unknown>) => onBoard(location, store => updateAutoQueue(store, input));
  for (const minutes of ["1x", "1e2", "0x10", 0, 1.5, 1441]) {
    assert.throws(() => change({ revision: 0, deferMerges: { ...deferMerges, minutes } }), { code: "INVALID_INPUT" });
  }
  change({ revision: 0, deferMerges });
  assert.throws(() => change({ revision: 0, deferMerges }), { code: "REVISION_CONFLICT" });
  assert.throws(() => change({ revision: 1, deferMerges }), { code: "INVALID_TRANSITION" });
  onBoard(location, store => {
    const settings = store.index.settings;
    assert.equal(settings.autoMode, true);
    assert.ok(mergeDeferred(settings, target));
    assert.ok(!mergeDeferred(settings, "refs/heads/next"));
    const late = store.card("T-0002");
    const review = { ...late, status: "review" as const, git: { ...late.git!, target } };
    for (const input of [{ autoMode: true }, { actor: "manager" }]) {
      assert.throws(() => applyAcceptance(store, review, input), { code: "MERGE_DEFERRED" });
    }
  });
  change({ revision: 1, deferMerges: { ...deferMerges, id: "T-0002" } });
  onBoard(location, store => store.save({ ...store.card(id), status: "review" }));
  const remaining = change({});
  assert.deepEqual(remaining.mergeWaits?.map(wait => wait.id), ["T-0002"]);
  onBoard(location, store => store.save({ ...store.card("T-0002"), status: "cancelled" }));
  assert.deepEqual(change({}).mergeWaits, []);
});

test("manual pause and holds survive restart, expiry and explicit merge release", t => {
  const location = mergeFixture(t);
  const deferMerges = { id: "T-0001", minutes: 1440, reason: "Wait for submission" };
  onBoard(location, store => {
    store.index.settings.autoQueue = { revision: 1, held: ["T-0002"], manual: ["T-0002"], order: [], paused: true };
    updateAutoQueue(store, { revision: 1, deferMerges });
  });
  onBoard(location, store => {
    const current = updateAutoQueue(store, {});
    assert.equal(current.mergeWaits?.length, 1);
    const resumed = updateAutoQueue(store, { revision: 2, resumeMerges: "refs/heads/main" });
    assert.deepEqual(resumed.mergeWaits, []);
    const saved = updateAutoQueue(store, { revision: 3, deferMerges });
    saved.mergeWaits![0].expiresAt = new Date(0).toISOString();
    store.index.settings.autoMode = false;
    store.saveIndex();
  });
  for (let pass = 0; pass < 2; pass++) {
    onBoard(location, store => {
      const queue = updateAutoQueue(store, {});
      assert.equal(queue.revision, 5);
      assert.deepEqual(queue.mergeWaits, []);
      assert.equal(queue.paused, true);
      assert.deepEqual(queue.held, ["T-0002"]);
      assert.deepEqual(queue.manual, ["T-0002"]);
      assert.equal(store.index.settings.autoMode, false);
    });
  }
});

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
  const setQuestion = (waiting: boolean) => onBoard({ root: project, directory: join(project, ".tasks"), repository: null },
    store => store.save({ ...store.card(task.id), awaitingAnswer: waiting, awaitingOwnerAnswer: waiting }));
  const waiting = setQuestion(true);
  const start = (revision: number) => cli(["start", task.id], { revision, autoMode: true, autoQueueRevision: 4 });
  assert.equal(start(waiting.revision).error.code, "INVALID_TRANSITION");
  const snapshot = () => cli(["list", "--compact"]).data.tasks;
  const empty = snapshot();
  assert.equal(empty[0].questionAudience, "owner");
  assert.equal(nextReadyTask(empty, new Map(), () => false), undefined);
  const reserve = (tasks: typeof empty) => goalQueueCondition(tasks, tasks, new Set(), 4, Date.now());
  const condition = reserve(empty);
  assert.equal(condition.ready, 0);
  assert.ok(condition.waitFor);
  assert.equal(reserve(snapshot()).waitFor, condition.waitFor);
  const answered = setQuestion(false);
  const available = snapshot();
  assert.equal(reserve(available).ready, 1);
  assert.equal(nextReadyTask(available, new Map(), () => false)?.id, task.id);
  assert.equal(start(answered.revision).ok, true);
  assert.equal(nextReadyTask(snapshot(), new Map(), () => false), undefined);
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

test("legacy holds require review before release, replacement or reclassification", t => {
  const project = mkdtempSync(join(tmpdir(), "queue-legacy-"));
  t.after(() => {
    rmSync(project, { recursive: true, maxRetries: 3 });
    assert.equal(existsSync(project), false);
  });
  const location = { root: project, directory: join(project, ".tasks"), repository: null };
  const id = "T-0001";
  const other = "T-0002";
  initializeBoard(location, store => {
    store.index.settings.autoQueue = { held: [id], order: [], paused: false, revision: 1 };
    for (const task of [id, other]) {
      store.create(createTask(task, plannedDraft({ title: task, criteria: ["Done"] })));
    }
  });
  const snapshot = () => onBoard(location, store => ({
    queue: store.index.settings.autoQueue!,
    task: store.card(id),
    other: store.card(other),
  }));
  const change = (fields: Record<string, unknown>) => onBoard(location, store =>
    updateAutoQueue(store, { revision: store.index.settings.autoQueue!.revision, ...fields }));
  const waitFor = { id, project, reason: "Await decision" };
  const replaceHold = { id, revision: snapshot().task.revision, dependency: other };
  const original = snapshot();
  for (const operation of [{ release: [id] }, { replaceHold }, { hold: [id] }, { waitFor }]) {
    assert.throws(() => change(operation), { code: "INVALID_TRANSITION" });
    assert.deepEqual(snapshot(), original);
  }
  change({ hold: [other] });
  const mixed = snapshot();
  assert.throws(() => change({ release: [other, id], paused: true }), { code: "INVALID_TRANSITION" });
  assert.throws(() => change({ replaceHold }), { code: "INVALID_TRANSITION" });
  assert.throws(() => change({ waitFor: { ...waitFor, legacyBasis: " " } }), { code: "INVALID_INPUT" });
  assert.deepEqual(snapshot(), mixed);

  const legacyBasis = "Original decision verified, no subsequent pause";
  const key = change({ waitFor: { ...waitFor, legacyBasis } }).conditions![0].key;
  change({ hold: [id] });
  const basis = "Decision approved by manager";
  assert.deepEqual(change({ confirm: { project, key, basis } }).held, [id, other]);
  const decision = snapshot().task.history.at(-1)!;
  assert.equal(decision.actor, "manager");
  for (const detail of [key, legacyBasis, basis]) {
    assert.ok(decision.text?.includes(detail));
  }
  assert.deepEqual(change({ release: [id] }).held, [other]);
});

test("T-0558 resumes after publication, preserving other gates and rejecting unrelated evidence", async t => {
  const project = mkdtempSync(join(tmpdir(), "queue publication "));
  t.after(() => {
    rmSync(project, { recursive: true, maxRetries: 3 });
    assert.equal(existsSync(project), false);
  });
  const repository = "example/board";
  const tag = "v0.2.0-alpha";
  const id = "T-0558";
  const task = "T-0722";
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, windowsHide: true });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/" + repository + ".git");
  const location = locateBoard(project, true);
  const card = createTask(id, plannedDraft({ title: "Continue after release", criteria: ["Done"] }));
  initializeBoard(location, store => {
    store.index.settings.autoMode = true;
    store.index.settings.autoQueue = { held: [id], order: [], paused: false, revision: 1 };
    store.create({ ...card, status: "ready", summary: "checkpoint" });
  });
  const read = () => onBoard(location, store => store.index.settings.autoQueue!);
  const change = (fields: Record<string, unknown>) => onBoard(location, store =>
    updateAutoQueue(store, { revision: store.index.settings.autoQueue!.revision, ...fields }));
  const reason = "Await publication";
  const waitFor = { id, project, repository, tag, reason, legacyBasis: "Verified original manager instruction and no later pause" };
  for (const invalid of [{ project: project + "2" }, { repository: "other/board" }, { tag: "v0.2.0-alpha/1" }]) {
    assert.throws(() => change({ waitFor: { ...waitFor, ...invalid } }));
  }
  const key = change({ waitFor }).conditions![0].key;
  assert.throws(() => change({ confirm: { project, key, basis: "Published" } }));
  const published = {
    tag_name: tag, html_url: "https://github.com/" + repository + "/releases/tag/" + tag,
    draft: false, published_at: "2026-12-01T10:00:00Z",
  };
  const check = (response: unknown) => checkPublications(locateBoard(project), () => async endpoint => {
    assert.equal(endpoint, "repos/" + repository + "/releases/tags/" + tag);
    return response;
  });
  await checkPublications(location, () => async () => {
    throw new Error("offline");
  });
  for (const response of [
    { tag_name: tag }, { ...published, draft: true }, { ...published, published_at: null },
    { ...published, tag_name: "v0.2.1-alpha" }, { ...published, html_url: published.html_url.replace("example", "other") },
  ]) {
    await check(response);
    assert.deepEqual(read().held, [id]);
  }
  onBoard(location, store => {
    store.create({ ...createTask(task, plannedDraft({ title: "Publish", criteria: ["Published"] })),
      milestone: { repository, number: 1, title: tag.slice(1) }, status: "done" });
  });
  assert.equal(change({ linkPublication: { project, key, task } }).conditions![0].publication?.task, task);
  const before = read().revision;
  const plan = () => onBoard(location, store =>
    planQueue(store, store.snapshot().tasks, [], { manager: 0, executor: 1, reviewer: 1 }));
  assert.deepEqual(plan().waiting, [{ id, reason: "paused" }]);
  await Promise.all([check(published), check(published)]);
  await check(published);
  assert.equal(read().revision, before + 1);
  assert.equal(plan().next?.id, id);
  assert.deepEqual(read().held, []);
  const resumed = onBoard(location, store => store.card(id));
  assert.equal(resumed.summary, "checkpoint");
  assert.ok(resumed.history.at(-1)?.text?.includes(published.html_url));
  const next = (busy: boolean, unfinishedDependencies: string[]) =>
    nextReadyTask([{ ...resumed, unfinishedDependencies }], new Map(), () => busy, Date.now(), read());
  assert.equal(next(true, []), undefined);
  assert.equal(next(false, [task]), undefined);
  assert.equal(next(false, [])?.id, id);

  change({ waitFor: { project, id, reason, repository, tag } });
  await checkPublications(location, () => async () => {
    change({ hold: [id], paused: true });
    return published;
  });
  assert.deepEqual(read().held, [id]);
  assert.throws(() => change({ waitFor }));
  change({ release: [id] });
  assert.equal(next(false, []), undefined);
  change({ paused: false });
  const first = change({ waitFor: { project, id, reason } }).conditions![0].key;
  const second = change({ waitFor: { project, id, reason } }).conditions![1].key;
  const confirm = { project, key: first, basis: "Manager verified the decision" };
  assert.throws(() => change({ confirm: { ...confirm, project: project + "2" } }));
  assert.throws(() => change({ confirm: { ...confirm, basis: " " } }));
  change({ confirm });
  assert.throws(() => change({ confirm }));
  assert.deepEqual(read().held, [id]);
  assert.equal(plan().next, null);
  change({ confirm: { ...confirm, key: second } });
  assert.equal(plan().next?.id, id);
  assert.equal(next(false, [])?.id, id);
});
