import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addition, fixture, middle, skip } from "./fixtures/integration.ts";

test("approved merge failure returns once, respects holds, preserves local state and requires new approval", { skip }, async t => {
  const { setup, project, git, cli, rule, runs, saved, disposed } = fixture(t, true);
  const { id, worktree, submit } = await setup();
  await rule();
  const task = await submit();
  writeFileSync(join(project, "app.ts"), middle + addition);
  git("add", "app.ts");
  git("commit", "-m", "target");
  const targetHead = git("rev-parse", "HEAD");
  const submitted = task.git.submission.sha;
  const tree = git("merge-tree", "--write-tree", targetHead, submitted);
  const approval = { revision: task.revision, targetHead, summary: "Verified", evidence: ["Checked task result"] };
  await cli(["review-approve", id], approval);
  const input = { revision: task.revision, targetHead, actor: "manager", autoMode: true };
  const accept = ["accept", id];
  writeFileSync(join(project, "local"), "staged");
  git("add", "local");
  writeFileSync(join(project, "local"), "edited");
  const index = git("write-tree");
  await cli(accept, input, "AUTO_QUEUE_PAUSED");
  await cli(["auto-queue"], { revision: 1, paused: false });
  await cli(accept, input, "AUTO_QUEUE_PAUSED");
  assert.equal(runs.size, 0);
  await cli(["auto-queue"], { revision: 2, release: [id] });
  const manual = await cli(accept, { ...input, autoMode: false }, "INTEGRATION_CHECK_FAILED");
  assert.equal(manual.details.tree, tree);
  assert.equal(runs.size, 1);
  assert.equal(saved().length, 0);
  const returned = await cli(accept, input);
  assert.equal(returned.status, "in_progress");
  assert.equal(returned.reviewReturn, returned.revision);
  for (const value of [tree, targetHead, submitted, "long-file"]) {
    assert.ok(returned.history.at(-1).text.includes(value));
  }
  assert.equal(git("rev-parse", "HEAD"), targetHead);
  assert.equal(git("write-tree"), index);
  assert.equal(readFileSync(join(project, "local"), "utf8"), "edited");
  assert.deepEqual(saved().map(x => x.item.report.exitCode).sort(), [0, 0]);
  for (let i = 0; i < 2; i++) {
    await cli(accept, input, "REVIEW_REQUIRED");
  }
  const current = await cli(["show", id]);
  assert.equal(current.history.filter((e: any) => e.action === "request-changes").length, 1);
  assert.equal(runs.size, 4);
  t.diagnostic("After two retries: checks=4 returns=1");
  writeFileSync(join(worktree, "app.ts"), "void 4;\n" + middle);
  const fixed = await submit();
  input.revision = fixed.revision;
  await cli(accept, input, "REVIEW_REQUIRED");
  await cli(accept, { revision: fixed.revision }, "REVIEW_REQUIRED");
  await cli(["review-approve", id], { ...approval, revision: fixed.revision });
  const expected = git("merge-tree", "--write-tree", targetHead, fixed.git.submission.sha);
  assert.equal((await cli(accept, input)).status, "done");
  assert.equal(git("rev-parse", "HEAD^{tree}"), expected);
  t.diagnostic("Accepted merge tree=" + expected);
  saved();
  disposed(5);
});
