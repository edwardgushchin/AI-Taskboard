import assert from "node:assert/strict";
import { existsSync, readdirSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { locateBoard, onBoard, writeJson } from "../src/cli/storage.ts";
import { recordExecutorResult } from "../src/desktop/executor-results.ts";
import { readProjectCheck, reports } from "../src/desktop/project-check-runner.ts";
import { fixture, skip } from "./fixtures/integration.ts";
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

test("two merges during a required check submit once for independent review on the final target", { skip }, async t => {
  const { setup, project, env, git, cli, rule } = fixture(t, true);
  const { id } = await setup();
  const profile = env.AI_TASKBOARD_CHECK_PROFILE;
  useProfile(t, profile);
  for (const branch of ["one", "two"]) {
    git("switch", "-c", branch);
    writeFileSync(join(project, branch), branch);
    git("add", branch);
    git("commit", "-m", "feat: add " + branch);
    git("switch", "main");
  }
  await rule(90, ["review", "merge"]);
  const { token, targetHead } = await cli(["preview", id, "--compact"]);
  const input = { token, message: "fix: integrate", summary: "Updated", checks: ["Checked"] };
  const dir = reports(profile, project);
  const heads = [targetHead];
  // The runner publishes the latest pointer before starting the analyzer.
  const watcher = watch(dir, (_, path) => {
    if (path?.endsWith(".latest") && heads.length === 1) {
      for (const branch of ["one", "two"]) {
        git("merge", "--no-ff", branch, "-m", "merge " + branch);
        heads.push(git("rev-parse", "HEAD"));
      }
    }
  });
  t.after(() => watcher.close());
  const revisions: number[] = [];
  const result = await recordExecutorResult(project, id, { action: "submit", input }, undefined, profile,
    undefined, revision => revisions.push(revision));
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(new Set(heads).size, 3);
  const task = await cli(["show", id]);
  assert.equal(task.status, "review");
  assert.deepEqual(revisions, [task.revision]);
  assert.equal(task.history.filter((event: { to: string }) => event.to === "review").length, 1);
  const review = await cli(["review", id]);
  assert.equal(review.targetHead, heads[2]);
  assert.equal(review.submitted, task.git.submission.sha);
  assert.equal(review.reviewMode, "reviewer");
  assert.ok(!review.reviewer);
  const checked = readdirSync(dir)
    .filter(name => /^[a-f0-9-]{36}\.json$/.test(name))
    .map(name => readProjectCheck(profile, project, name.slice(0, -5)));
  assert.deepEqual(checked.map(report => report.snapshot.targetHead).sort(), [heads[0], heads[2]].sort());
  const final = checked.find(report => report.snapshot.targetHead === heads[2]);
  assert.ok(final);
  assert.equal(final.outcome, "passed");
  assert.equal(task.result.boardChecks[0].source, "check-" + final.id + ".json");
  t.diagnostic(JSON.stringify({ heads, submitted: review.submitted }));
});

test("a fresh executor retries only target movement and respects cancellation and local edits", async t => {
  const { setup, project, env, git, cli } = fixture(t, true);
  const { id, worktree } = await setup();
  const profile = env.AI_TASKBOARD_CHECK_PROFILE;
  useProfile(t, profile);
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
  const review = await cli(["review", id]);
  assert.equal(review.targetHead, git("rev-parse", "HEAD"));
  assert.equal(review.reviewMode, "reviewer");
});

for (const required of [false, true]) {
  const mode = required ? "with required checks and staged files" : "without checks before staging";
  test("restart after saving submit intent and merging the target " + mode, { skip: required && skip }, async t => {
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
    const pending = onBoard(locateBoard(project), store => {
      const path = store.pendingPath(id);
      writeJson(path, {
        action: "submit", revision: store.card(id).revision,
        snapshot: { head, tree, token, paths, base: head },
        message: input.message + "\n\nTask: " + id,
        result: { summary: input.summary, checks: input.checks, limitations: [] },
      });
      return path;
    });
    if (required) {
      git("-C", worktree, "add", "app.ts");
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
    const result = await recordExecutorResult(project, id, { action: "submit", input }, undefined, profile);
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(existsSync(pending), false);
    assert.equal(git("-C", worktree, "status", "--porcelain"), "");
    assert.equal(git("-C", worktree, "rev-list", "--count", head + "..HEAD"), "1");
    const review = await cli(["review", id]);
    assert.equal(review.targetHead, targetHead);
    assert.equal(review.submitted, git("-C", worktree, "rev-parse", "HEAD"));
    assert.equal(review.reviewMode, "reviewer");
    if (required) {
      const task = await cli(["show", id]);
      const source = task.result.boardChecks[0].source;
      const report = readProjectCheck(profile, project, source.slice(6, -5));
      assert.equal(report.outcome, "passed");
      assert.notEqual(report.id, checks[0].data.runId);
      assert.equal(report.snapshot.targetHead, targetHead);
    }
  });
}
