import { prepareSubmission, recoverSubmission } from "../src/cli/submission-recovery.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { locateBoard, onBoard, writeJson } from "../src/cli/storage.ts";
import { recordExecutorResult } from "../src/desktop/executor-results.ts";
import { readProjectCheck } from "../src/desktop/project-check-runner.ts";
import { fixture, skip, watchUntil } from "./fixtures/integration.ts";
import { test, type TestContext } from "node:test";

function useProfile(t: TestContext, profile: string) {
  const original = process.env.AI_TASKBOARD_CHECK_PROFILE;
  process.env.AI_TASKBOARD_CHECK_PROFILE = profile;
  t.after(() => {
    if (original === undefined) {
      delete process.env.AI_TASKBOARD_CHECK_PROFILE;
    } else {
      process.env.AI_TASKBOARD_CHECK_PROFILE = original;
    }
  });
}

for (const required of [false, true]) {
  test("target moves before first preview, required checks: " + required, { skip: required && skip }, async t => {
    const { setup, project, env, git, cli, rule } = fixture(t, true);
    const { id, worktree } = await setup();
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    useProfile(t, profile);
    if (required) {
      await rule(90, ["review"]);
    }
    await cli(["auto-queue"], { revision: 1, paused: false, release: [id] });
    const { token } = await cli(["preview", id, "--compact"]);
    const input = { token, message: "fix: integrate", summary: "Updated", checks: ["Checked"] };
    const submit = (signal?: AbortSignal) =>
      recordExecutorResult(project, id, { action: "submit", input }, undefined, profile, signal);
    git("commit", "--allow-empty", "-m", "feat: external change");
    await cli(["submit", id], input, "STALE_SNAPSHOT");
    const extra = join(worktree, "local");
    writeFileSync(extra, "unchecked");
    const changed = await submit();
    assert.ok(!changed.ok && changed.error.code === "STALE_SNAPSHOT");
    writeFileSync(extra, "clean");
    assert.equal((await submit(AbortSignal.abort())).ok, false);
    assert.equal((await cli(["show", id])).status, "in_progress");
    const restarted = await submit();
    assert.ok(restarted.ok, JSON.stringify(restarted));
    const replay = await submit();
    assert.ok(replay.ok, JSON.stringify(replay));
    const review = await cli(["review", id]);
    assert.equal(review.targetHead, git("rev-parse", "HEAD"));
    assert.equal(review.reviewMode, "reviewer");
  });
}

for (const { phase, required } of [
  { phase: "before staging", required: true },
  { phase: "after staging", required: true },
  { phase: "after commit", required: false },
  { phase: "after commit", required: true },
]) {
  const name = "restart " + phase + " with a moved target, required checks: " + required;
  test(name, { skip: required && skip }, async t => {
    const { setup, project, env, git, cli, rule } = fixture(t, true);
    const { id, worktree } = await setup();
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    useProfile(t, profile);
    if (required) {
      await rule(90, ["review"]);
    }
    const { head, tree, token, paths, checks } = await cli(["preview", id, "--compact"], { runChecks: required });
    if (required) {
      assert.equal(checks[0].data.outcome, "passed");
    }
    const input = { token, message: "fix: resume submission", summary: "Updated", checks: ["Checked"] };
    const saveIntent = () => onBoard(locateBoard(project), store => {
      const path = store.pendingPath(id);
      writeJson(path, {
        action: "submit", revision: store.card(id).revision,
        snapshot: { head, tree, token, paths, base: head },
        message: input.message + "\n\nTask: " + id,
        result: { summary: input.summary, checks: input.checks, limitations: [] },
      });
      return path;
    });
    const pending = saveIntent();
    if (phase !== "before staging") {
      git("-C", worktree, "add", "app.ts");
    }
    let committed: string | undefined;
    if (phase === "after commit") {
      git("-C", worktree, "commit", "-m", input.message, "-m", "Task: " + id);
      committed = git("-C", worktree, "rev-parse", "HEAD");
    }
    git("switch", "-c", "peer");
    writeFileSync(join(project, "peer"), "peer");
    git("add", "peer");
    git("commit", "-m", "feat: peer change");
    git("switch", "main");
    git("merge", "--no-ff", "peer", "-m", "merge peer");
    const targetHead = git("rev-parse", "HEAD");
    assert.notEqual(targetHead, head);
    await cli(["preview", id, "--compact"], {}, "PENDING_OPERATION");
    if (committed) {
      await cli(["submit", id], input, "STALE_SNAPSHOT");
      assert.equal((await cli(["show", id])).status, "in_progress");
      assert.equal(existsSync(pending), false);
      saveIntent();
    }
    const result = await recordExecutorResult(project, id, { action: "submit", input }, undefined, profile);
    assert.ok(result.ok, JSON.stringify(result));
    const replay = await recordExecutorResult(project, id, { action: "submit", input }, undefined, profile);
    assert.ok(replay.ok, JSON.stringify(replay));
    const delivered = onBoard(locateBoard(project), store => store.card(id));
    assert.deepEqual(replay.data, { status: "review", revision: delivered.revision });
    assert.equal(delivered.history.filter(event => event.action === "submit").length, 1);
    assert.equal(existsSync(pending), false);
    assert.equal(git("-C", worktree, "status", "--porcelain"), "");
    assert.equal(git("-C", worktree, "rev-list", "--count", head + "..HEAD"), "1");
    const review = await cli(["review", id]);
    assert.equal(review.targetHead, targetHead);
    assert.equal(review.submitted, git("-C", worktree, "rev-parse", "HEAD"));
    assert.equal(review.reviewMode, "reviewer");
    if (committed) {
      assert.equal(review.submitted, committed);
    }
    if (!required) {
      return;
    }
    const task = await cli(["show", id]);
    const source = task.result.boardChecks[0].source;
    const report = readProjectCheck(profile, project, source.slice(6, -5));
    assert.equal(report.outcome, "passed");
    assert.notEqual(report.id, checks[0].data.runId);
    assert.equal(report.snapshot.targetHead, targetHead);
    assert.ok(report.snapshot.stage === "review");
    assert.notEqual(report.snapshot.token, token);
    if (committed) {
      assert.equal(report.snapshot.head, committed);
    }
  });
}

async function directoryTask({ project, cli }: ReturnType<typeof fixture>) {
  await cli(["init"]);
  await cli(["settings"], { autoMode: true, reviewMode: "reviewer" });
  const draft = await cli(["create"], plannedDraft({ title: "Directory", workingDirectory: project }));
  confirmFixtureDraft(project, draft.id);
  await cli(["approve", draft.id]);
  await cli(["start", draft.id, "--compact"], { actor: "user" });
  return { id: draft.id, worktree: project };
}

for (const git of [true, false]) {
  for (const viaApp of [false, true]) {
    test("manual submission on pause, Git: " + git + ", desktop: " + viaApp, async t => {
      const board = fixture(t, true);
      const { project, env, cli } = board;
      useProfile(t, env.AI_TASKBOARD_CHECK_PROFILE);
      const { id } = git ? await board.setup() : await directoryTask(board);
      if (!git) {
        await cli(["auto-queue"], { revision: 0, paused: true });
      }
      const { token } = await cli(["preview", id, "--compact"]);
      const input = {
        token,
        summary: "Manual",
        checks: ["First", "Second"],
        ...(git ? { message: "fix: manual delivery" } : { noChanges: true }),
      };
      const deliver = (request: Record<string, unknown>) => recordExecutorResult(project, id,
        { action: "submit", input: request }, undefined, env.AI_TASKBOARD_CHECK_PROFILE);
      const location = locateBoard(project);
      const read = () => onBoard(location, store => store.card(id));
      if (viaApp) {
        const response = await deliver(input);
        assert.ok(response.ok, JSON.stringify(response));
      } else {
        await cli(["submit", id], input);
      }
      const saved = read();
      assert.equal(saved.submissionRecovery?.phase, "review");
      assert.equal(saved.submissionRecovery.input, undefined);
      assert.equal(saved.submissionRecovery.nextAt, undefined);
      await recoverSubmission(project, id);
      const reordered = Object.fromEntries(Object.entries(input).reverse());
      const replay = await deliver(reordered);
      assert.ok(replay.ok, JSON.stringify(replay));
      assert.deepEqual(replay.data, { status: "review", revision: saved.revision });
      assert.equal((await cli(["submit", id, "--compact"], reordered)).revision, saved.revision);
      assert.equal((await deliver({ ...input, checks: ["Second", "First"] })).ok, false);
      assert.equal(read().history.filter(event => event.action === "submit").length, 1);
    });
  }

  test("recover interrupted delivery once, Git: " + git, async t => {
    const board = fixture(t, true);
    const { setup, project, env, cli, rule } = board;
    useProfile(t, env.AI_TASKBOARD_CHECK_PROFILE);
    const { id, worktree } = git ? await setup() : await directoryTask(board);
    if (git) {
      await cli(["auto-queue"], { revision: 1, paused: false, release: [id] });
    }
    const location = locateBoard(project);
    const file = join(worktree, "report.txt");
    writeFileSync(file, "passed");
    const artifacts = ["report.txt"];
    const { token } = await cli(["preview", id, "--compact"], { artifacts });
    const input = { token, artifacts, summary: "Complete", checks: ["Passed"],
      ...(git ? { message: "fix: deliver result" } : { noChanges: true }) };
    const read = () => onBoard(location, store => store.card(id));
    const starts = () => read().history.filter(event => event.action === "start").length;
    const initial = starts();
    await recoverSubmission(project, id);
    assert.equal(read().status, "in_progress");

    function interrupt() {
      onBoard(location, store => {
        const task = prepareSubmission(store, store.card(id), input);
        assert.equal(task.submissionRecovery?.phase, "waiting");
        store.save({ ...task, submissionRecovery: { ...task.submissionRecovery, nextAt: new Date(0).toISOString() } });
      });
    }
    const reordered = Object.fromEntries(Object.entries(input).reverse());
    const deliver = (request: Record<string, unknown> = input) => recordExecutorResult(project, id,
      { action: "submit", input: request }, undefined, env.AI_TASKBOARD_CHECK_PROFILE);
    async function verifyStopped() {
      const stopped = read();
      assert.equal(stopped.submissionRecovery?.phase, "stopped");
      await cli(["submit", id], reordered, "INVALID_TRANSITION");
      const refused = await deliver(reordered);
      assert.ok(!refused.ok && refused.error.code === "INVALID_TRANSITION", JSON.stringify(refused));
      assert.deepEqual(read().submissionRecovery, stopped.submissionRecovery);
      assert.equal(read().status, "in_progress");
    }
    const original = read();
    interrupt();
    const queue = await cli(["auto-queue"]);
    await cli(["auto-queue"], { revision: queue.revision, paused: true });
    await cli(["submit", id], input, "AUTO_QUEUE_PAUSED");
    const paused = await deliver();
    assert.ok(!paused.ok && paused.error.code === "AUTO_QUEUE_PAUSED");
    await recoverSubmission(project, id);
    assert.equal(read().submissionRecovery?.reason, "AUTO_QUEUE_PAUSED");
    await verifyStopped();
    await cli(["auto-queue"], { revision: queue.revision + 1, paused: false });
    await verifyStopped();
    onBoard(location, store => store.save(original));
    if (git) {
      interrupt();
      const path = onBoard(location, store => store.pendingPath(id));
      const intent = { action: "submit", revision: original.revision, snapshot: { token } };
      writeJson(path, intent);
      try {
        const changed = await deliver();
        assert.ok(!changed.ok && changed.error.code === "STALE_SNAPSHOT");
        await cli(["submit", id], input, "STALE_SNAPSHOT");
        await recoverSubmission(project, id);
        assert.equal(read().submissionRecovery?.reason, "STALE_SNAPSHOT");
      } finally {
        rmSync(path);
        onBoard(location, store => store.save(original));
      }
    }
    for (const update of [
      { awaitingOwnerAnswer: true },
      { toolGrants: [{ server: "local", tool: "changed" }] },
      { revision: original.revision + 1 },
      { codexThreadId: "another-attempt" },
    ]) {
      interrupt();
      onBoard(location, store => store.save({ ...store.card(id), ...update }));
      assert.equal((await deliver()).ok, false);
      await recoverSubmission(project, id);
      assert.equal(read().submissionRecovery?.phase, "stopped");
      assert.equal(read().status, "in_progress");
      onBoard(location, store => store.save(original));
    }
    interrupt();
    onBoard(location, store => {
      const card = store.card(id);
      assert.ok(card.submissionRecovery);
      store.save({ ...card, submissionRecovery: { ...card.submissionRecovery, attempts: 3 } });
    });
    await recoverSubmission(project, id);
    assert.match(read().submissionRecovery?.reason ?? "", /Retry limit/);
    await verifyStopped();
    onBoard(location, store => store.save(original));
    interrupt();
    onBoard(location, store => {
      const card = store.card(id);
      assert.ok(card.submissionRecovery?.input);
      card.submissionRecovery.input.summary = "Other report";
      store.save(card);
    });
    await recoverSubmission(project, id);
    assert.equal(read().submissionRecovery?.reason, "STALE_SNAPSHOT");
    onBoard(location, store => store.save(original));
    interrupt();
    writeFileSync(file, "changed");
    await recoverSubmission(project, id);
    assert.equal(read().submissionRecovery?.reason, "STALE_SNAPSHOT");
    writeFileSync(file, "passed");
    onBoard(location, store => store.save(original));
    interrupt();
    const waiting = await cli(["show", id, "--compact"]);
    assert.equal(waiting.submissionRecovery.phase, "waiting");
    const watch = () => watchUntil(project, env, async card => {
      const current = card(id);
      assert.notEqual(current?.submissionRecovery?.phase, "stopped", current?.submissionRecovery?.reason);
      return current?.status === "review";
    });
    await Promise.all([watch(), watch()]);
    const result = read();
    assert.equal(result.status, "review", JSON.stringify(result.submissionRecovery));
    assert.equal(result.submissionRecovery?.attempts, 1);
    // The caller never received the first reply. Redeliver the same request after restart.
    const duplicate = await cli(["submit", id, "--compact"], reordered);
    assert.equal(duplicate.revision, result.revision);
    await rule(90, ["review"]);
    assert.ok((await deliver(reordered)).ok);
    let confirmed: number | undefined;
    const replay = await recordExecutorResult(project, id, { action: "submit", input },
      undefined, env.AI_TASKBOARD_CHECK_PROFILE, undefined, revision => {
        confirmed = revision;
      });
    assert.ok(replay.ok, JSON.stringify(replay));
    assert.deepEqual(replay.data, { status: "review", revision: result.revision });
    assert.equal(confirmed, result.revision);
    assert.equal((await deliver({ ...input, summary: "Different report" })).ok, false);
    await watch();
    assert.equal(read().history.filter(event => event.action === "submit" && event.to === "review").length, 1);
    assert.equal(starts(), initial);
    assert.deepEqual((await cli(["show", id])).submissionRecovery, result.submissionRecovery);
  });
}
