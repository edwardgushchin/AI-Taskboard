import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { suite, test } from "node:test";
import { addition, fixture, middle, skip } from "./fixtures/integration.ts";
import { execFile } from "node:child_process";

suite("integration checks", { concurrency: true }, () => {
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
    const returned = await cli(accept, input);
    assert.equal(returned.status, "in_progress");
    assert.equal(returned.reviewReturn, returned.revision);
    for (const value of [tree, targetHead, submitted, "long-file"]) {
      assert.ok(returned.history.at(-1).text.includes(value));
    }
    assert.equal(git("rev-parse", "HEAD"), targetHead);
    assert.equal(git("write-tree"), index);
    assert.equal(readFileSync(join(project, "local"), "utf8"), "edited");
    assert.deepEqual(saved().map(x => x.item.report.exitCode).sort(), [0, 0, 1]);
    for (let i = 0; i < 2; i++) {
      await cli(accept, input, "REVIEW_REQUIRED");
    }
    const current = await cli(["show", id]);
    assert.equal(current.history.filter((e: any) => e.action === "request-changes").length, 1);
    assert.equal(runs.size, 3);
    t.diagnostic("After two retries: checks=3 returns=1");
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
    disposed(4);
  });

  test("concurrent CLI requests share one squash check and restart keeps one commit", { skip }, async t => {
    const { setup, git, cli, rule, saved, disposed } = fixture(t);
    const { id, submit } = await setup();
    await rule(32);
    const task = await submit();
    const targetHead = git("rev-parse", "HEAD");
    const input = { revision: task.revision, targetHead, actor: "user", integrationMode: "squash" };
    const accept = () => cli(["accept", id], input);
    const pair = await Promise.all([accept(), accept()]);
    assert.equal(pair[0].status, "done");
    assert.equal(pair[1].status, "done");
    assert.equal((await accept()).status, "done");
    assert.equal(git("rev-list", "--count", targetHead + "..HEAD"), "1");
    assert.equal(git("rev-parse", "HEAD^{tree}"), saved()[0].item.report.snapshot.tree);
    disposed(1);
  });

  test("stale target, changed rules and edited submission stop acceptance outside the lock", { skip }, async t => {
    const { setup, git, cli, rule, started, saved, disposed } = fixture(t);
    const { id, worktree, submit } = await setup();
    await rule(32);
    const task = await submit();
    const input = { revision: task.revision, targetHead: git("rev-parse", "HEAD") };
    const accept = ["accept", id];
    const moving = cli(accept, input, "TARGET_CHANGED");
    await started(1);
    git("commit", "--allow-empty", "-m", "new target");
    await moving;
    input.targetHead = git("rev-parse", "HEAD");
    // The target changed without a tree change. Comparative checks still need a new base.
    const settings = cli(accept, input, "CHECKS_CHANGED");
    await started(2);
    await rule(34);
    await settings;
    const editing = cli(accept, input, "STALE_SUBMISSION");
    await started(3);
    const file = join(worktree, "app.ts");
    writeFileSync(file, "edited");
    assert.equal((await cli(["show", id])).status, "review");
    await editing;
    assert.equal(git("rev-parse", "HEAD"), input.targetHead);
    writeFileSync(file, addition + middle);
    const { item, entries, file: cache } = saved().find(x => x.item.report.version === 2)!;
    item.report.output = "forged";
    writeFileSync(cache, JSON.stringify(entries));
    assert.equal((await cli(accept, input)).status, "done");
    disposed(4);
  });

  test("identical preview and integration environments reuse the checked tree", { skip }, async t => {
    const { setup, project, env, git, cli, rule, started, saved, disposed } = fixture(t);
    const { id, submit } = await setup();
    await rule(30, ["review", "merge"]);
    const snapshot = await cli(["preview", id, "--compact"]);
    const preview = cli(["preview", id, "--compact"], { runChecks: true });
    await started(1);
    const concurrent = new Promise<void>((resolve, reject) => {
      const code = [
        'import { integrationCheck } from "./src/desktop/project-check-runner.ts";',
        'import { readProjectChecks } from "./src/desktop/project-check-settings.ts";',
        'const [profile, project, input] = process.argv.slice(1);',
        'const { version, rules } = readProjectChecks(profile, project);',
        'const result = await integrationCheck(profile, project, JSON.parse(input), rules[0], version);',
        'if (result.exitCode !== 0) throw Error(result.output);',
      ].join("\n");
      execFile(process.execPath, [
        "--input-type=module", "-e", code, env.AI_TASKBOARD_CHECK_PROFILE, project,
        JSON.stringify({ ...snapshot, taskId: id, stage: "merge" }),
      ], { windowsHide: true, env }, error => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
    await Promise.all([preview, concurrent]);
    const task = await submit();
    await cli(["accept", id], { revision: task.revision, targetHead: git("rev-parse", "HEAD") });
    assert.equal(git("rev-parse", "HEAD^{tree}"), saved()[0].item.report.snapshot.tree);
    disposed(1);
  });

  test("an edited index after analysis cannot advance the target, recovery checks the prepared merge", { skip }, async t => {
    const { setup, project, git, cli, rule, saved, disposed } = fixture(t);
    const { id, submit } = await setup();
    await rule();
    const task = await submit();
    const targetHead = git("rev-parse", "HEAD");
    const input = { revision: task.revision, targetHead, actor: "user" };
    const hook = join(project, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho unexpected > extra\ngit add extra\n", { mode: 0o755 });
    await cli(["accept", id], input, "ACCEPTANCE_MISMATCH");
    assert.equal(git("rev-parse", "HEAD"), targetHead);
    assert.equal(git("rev-parse", "MERGE_HEAD"), task.git.submission.sha);
    git("rm", "-f", "extra");
    writeFileSync(hook, "#!/bin/sh\nexit 0\n");
    assert.equal((await cli(["accept", id], input)).status, "done");
    assert.equal(git("rev-parse", "HEAD^{tree}"), saved()[0].item.report.snapshot.tree);
    disposed(1);
  });
});
