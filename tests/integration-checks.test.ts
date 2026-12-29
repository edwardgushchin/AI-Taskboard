import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { integrationCheck } from "../src/desktop/project-check-runner.ts";
import { readProjectChecks } from "../src/desktop/project-check-settings.ts";
import { addition, fixture, middle, skip } from "./fixtures/integration.ts";

test("approved merge failure returns once, respects holds, preserves local state and requires new approval", { skip }, async t => {
  const { setup, project, env, git, cli, rule, runs, saved, disposed } = fixture(t, true);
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
  assert.equal(manual.details.command, "deslop-please");
  const log = await cli(["check-log", id, "last-error"], { limit: 65536 });
  assert.equal(log.runId, manual.details.runId);
  assert.equal(log.stage, "merge");
  assert.equal(log.submitted, submitted);
  assert.equal(log.targetHead, targetHead);
  assert.equal(log.tree, tree);
  assert.equal(log.output, manual.details.output);
  assert.match(manual.details.output, /long-file/);
  assert.ok(!manual.message.includes(tree));
  assert.doesNotMatch(manual.message, /long-file|run=/);
  assert.equal(runs.size, 1);
  assert.equal(saved().length, 0);

  // Warm both parent trees outside the CLI. The fixture counts only CLI analyzer runs.
  const profile = env.AI_TASKBOARD_CHECK_PROFILE;
  const { rules, version } = readProjectChecks(profile, project);
  const cached = new Set<string>();
  for (const parent of [submitted, targetHead]) {
    const snapshot = {
      stage: "merge" as const, taskId: id, head: submitted, targetHead,
      tree: git("rev-parse", parent + "^{tree}"), paths: ["app.ts"],
    };
    const check = () => integrationCheck(profile, project, snapshot, rules[0], version);
    const first = await check();
    assert.equal(first.outcome, "passed");
    assert.equal((await check()).id, first.id);
    cached.add(first.id);
  }
  assert.equal(cached.size, 2);
  assert.equal(runs.size, 1);
  const returned = await cli(accept, input);
  assert.equal(runs.size, 4, "retry must run the merge and both cached parents independently");
  assert.equal(returned.status, "in_progress");
  assert.equal(returned.reviewReturn, returned.revision);
  for (const value of [tree, targetHead, submitted, "long-file"]) {
    assert.ok(returned.history.at(-1).text.includes(value));
  }
  assert.equal(git("rev-parse", "HEAD"), targetHead);
  assert.equal(git("write-tree"), index);
  assert.equal(readFileSync(join(project, "local"), "utf8"), "edited");
  const diagnostics = saved().map(x => x.item.report);
  assert.deepEqual(diagnostics.map(report => report.exitCode), [0, 0]);
  assert.ok(diagnostics.every(report => !cached.has(report.id)));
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
