import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { locateBoard, onBoard, writeJson } from "../src/cli/storage.ts";
import { recordExecutorResult } from "../src/desktop/executor-results.ts";
import { readProjectCheck } from "../src/desktop/project-check-runner.ts";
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

for (const required of [false, true]) {
  test("target moves before first preview, required checks: " + required, { skip: required && skip }, async t => {
    const { setup, project, env, git, cli, rule } = fixture(t, true);
    const { id, worktree } = await setup();
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    useProfile(t, profile);
    if (required) {
      await rule(90, ["review"]);
    }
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
}

for (const staged of [false, true]) {
  const mode = staged ? "after staging" : "before staging";
  test("restart after saving submit intent and merging the target " + mode, { skip }, async t => {
    const { setup, project, env, git, cli, rule } = fixture(t, true);
    const { id, worktree } = await setup();
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    useProfile(t, profile);
    await rule(90, ["review"]);
    const { head, tree, token, paths, checks } = await cli(["preview", id, "--compact"], { runChecks: true });
    assert.equal(checks[0].data.outcome, "passed");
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
    if (staged) {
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
    const task = await cli(["show", id]);
    const source = task.result.boardChecks[0].source;
    const report = readProjectCheck(profile, project, source.slice(6, -5));
    assert.equal(report.outcome, "passed");
    assert.notEqual(report.id, checks[0].data.runId);
    assert.equal(report.snapshot.targetHead, targetHead);
  });
}
