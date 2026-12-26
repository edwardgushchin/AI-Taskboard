import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { suite, test } from "node:test";
import { addition, fixture, middle, skip } from "./fixtures/integration.ts";
import { reports, reviewCheck, runProjectCheck } from "../src/desktop/project-check-runner.ts";
import { execFile } from "node:child_process";

suite("integration snapshots", { concurrency: true }, () => {
  test("CLI checks debt before submission and compares the merge with the updated target", { skip }, async t => {
    const { setup, project, git, cli, rule, saved } = fixture(t);
    const { id, submit } = await setup();
    const debt = addition.repeat(3);
    writeFileSync(join(project, "legacy.ts"), debt);
    git("add", "legacy.ts");
    git("commit", "-m", "legacy");
    await rule(30, ["review", "merge"]);
    const preview = () => cli(["preview", id, "--compact"], { runChecks: true });
    const first = await preview();
    assert.equal(first.checks[0].data.outcome, "passed");
    assert.equal((await preview()).checks[0].data.runId, first.checks[0].data.runId);
    const task = await submit();
    const targetHead = git("rev-parse", "HEAD");
    await cli(["accept", id], { revision: task.revision, targetHead, actor: "user" });
    const merge = saved().find(row => row.item.report.snapshot.stage === "merge")!;
    assert.equal(JSON.parse(merge.item.report.output).technicalDebt, 1);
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
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    const dir = reports(profile, project);
    const count = () => readdirSync(dir).filter(file => file.endsWith(".json")).length;
    const original = saved()[0].item.report;
    const repeat = (token: string) => runProjectCheck(profile, project, {
      ...original.snapshot, token,
    }, "Compatibility");
    for (let i = 0; i < 5; i++) {
      assert.equal((await repeat(snapshot.token)).id, original.id);
      assert.equal(count(), 1);
      const copy = await repeat(snapshot.token + i);
      assert.equal(count(), 2);
      assert.equal(reviewCheck(profile, project, id, { runId: copy.id }).ok, true);
    }
    assert.equal((await repeat(snapshot.token)).id, original.id);
    assert.equal(count(), 1);
    assert.equal(reviewCheck(profile, project, id, { runId: original.id }).ok, true);
    t.diagnostic("11 cache hits, reports=1, peak=2");
    const task = await submit();
    assert.equal(task.result.boardChecks[0].source, "check-" + original.id + ".json");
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
