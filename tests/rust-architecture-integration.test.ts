import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { boardActions } from "../src/desktop/board-actions.ts";
import { files, lib, skip, workspace } from "./fixtures/rust-architecture.ts";

test("five required reports bind review and a single merge to the corrected tree", { skip }, async t => {
  const { project, profile, run, submit, git, cli, id, saved } = await workspace(t, true);
  const previous = process.env.AI_TASKBOARD_CHECK_PROFILE;
  process.env.AI_TASKBOARD_CHECK_PROFILE = profile;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.AI_TASKBOARD_CHECK_PROFILE;
    } else {
      process.env.AI_TASKBOARD_CHECK_PROFILE = previous;
    }
  });
  const fixed = {
    [lib + "query.rs"]: files[lib + "query.rs"].replace("usize", "crate::spatial::Index"),
  };
  const invalid = await run({
    ...fixed,
    [lib + "naming.rs"]: files[lib + "naming.rs"].replace("usize", "crate::spatial::Index"),
  });
  assert.equal(invalid.results.length, 5);
  assert.match(invalid.report.output, /forbidden naming -> spatial/);
  await assert.rejects(submit(), /CHECKS_REQUIRED.*architecture: failed/);
  assert.equal((await cli(["show", id])).status, "in_progress");
  const current = await run(fixed);
  const task = await submit();
  const { revision } = task;
  const checks = task.result.boardChecks;
  assert.equal(checks.length, 5);
  writeFileSync(join(project, "other.rs"), "fn other() {}\n");
  git("add", "other.rs");
  git("commit", "-m", "target");
  const targetHead = git("rev-parse", "HEAD");
  const tree = git("merge-tree", "--write-tree", targetHead, task.git.submission.sha);
  const signal = new AbortController().signal;
  const evidence = ["All five checks passed " + checks.map((c: { source: string }) => c.source).join(" ")];
  const act = boardActions(project, [], [], signal, async () => assert.fail("Unexpected launch"),
    () => undefined, () => false, () => () => {}, async () => false, undefined, () => signal,
    async (_settings, _context, call) => {
      for (const { source, sha256 } of checks) {
        const page = await call("task_review_artifact", { id, revision, source, sha256, format: "text" });
        assert.ok(page.ok, JSON.stringify(page));
        const report = JSON.parse((page.data as { text: string }).text);
        assert.equal(report.preview.tree, current.tree);
        assert.equal(report.outcome, "passed");
        assert.equal(report.version, current.report.version);
      }
      return { summary: "Verified", evidence, findings: [], needsHuman: false };
    });
  const review = await act("task_review", { id });
  assert.ok(review.ok, JSON.stringify(review));
  const { reviewModeVersion } = await cli(["settings"]);
  await cli(["review-approve", id], { revision, targetHead, reviewModeVersion, summary: "Verified", evidence });
  await cli(["auto-queue"], { revision: 1, paused: false, release: [id] });
  const input = { revision, targetHead, actor: "manager", autoMode: true };
  assert.equal((await cli(["accept", id], input)).status, "done");
  assert.equal(git("rev-parse", "HEAD^{tree}"), tree);
  assert.equal(git("rev-list", "--count", "--merges", targetHead + "..HEAD"), "1");
  const merged = saved().filter(({ item }) => item.report.snapshot.tree === tree);
  assert.equal(merged.length, 5);
  assert.ok(merged.every(({ item }) => item.report.exitCode === 0));
});
