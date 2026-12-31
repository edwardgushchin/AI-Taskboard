import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { suite, test } from "node:test";
import { addition, fixture, middle, skip } from "./fixtures/integration.ts";
import { compareReview, integrationCheck, readProjectCheck, reports, reviewCheck, previewChecks, runProjectCheck } from "../src/desktop/project-check-runner.ts";
import { projectChecks } from "../src/desktop/project-check-settings.ts";
import { recordExecutorResult } from "../src/desktop/executor-results.ts";
import { readCheckLog } from "../src/cli/check-log.ts";

suite("integration snapshots", { concurrency: 2 }, () => {
  test("resume repeats missing and damaged reports and all steps on a changed tree", { skip }, async t => {
    const { setup, project, env, cli } = fixture(t);
    const { id, worktree } = await setup();
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    for (const [index, name] of ["Damaged", "Missing", "Intact"].entries()) {
      await projectChecks(profile, () => project, project, {
        version: index, index, rule: {
          name, program: "deslop-please", args: [], cwd: ".", patterns: [],
          stages: ["review"], mode: "required", seconds: 30,
        },
      }, async () => true);
    }
    const preview = () => cli(["preview", id, "--compact"], { runChecks: true });
    const first = await preview();
    const dir = reports(profile, project);
    writeFileSync(join(dir, first.checks[0].data.runId + ".json"), "{");
    unlinkSync(join(dir, first.checks[1].data.runId + ".json"));
    const repaired = await preview();
    assert.equal(repaired.checks.length, 3);
    for (const [index, check] of repaired.checks.entries()) {
      assert.equal(check.data.outcome, "passed");
      assert.equal(check.data.runId === first.checks[index].data.runId, index === 2);
    }
    writeFileSync(join(worktree, "app.ts"), "void 42;\n");
    const changed = await preview();
    assert.notEqual(changed.tree, first.tree);
    assert.equal(changed.checks.length, 3);
    for (const check of changed.checks) {
      assert.equal(check.data.reuse, undefined);
      assert.equal(check.data.outcome, "passed");
    }
  });

  for (const fromElectron of [false, true]) {
    for (const advance of [false, true]) {
      const direction = fromElectron ? "Electron to CLI" : "CLI to Electron";
      test(direction + (advance ? " after target change" : " on same tree"), { skip }, async t => {
        const { setup, project, env, git, cli, rule, disposed, useRuntime } = fixture(t);
        const { id, submit } = await setup();
        const electron: string = createRequire(import.meta.url)("electron");
        useRuntime(electron);
        const node = execFileSync(electron, ["-p", "process.version"], { env, windowsHide: true, encoding: "utf8" }).trim();
        useRuntime(fromElectron ? electron : process.execPath);
        await rule(30, ["review", "merge"], [], true);
        await rule(30, ["review", "merge"], [], false, 1);
        await cli(["preview", id, "--compact"], { runChecks: true });
        const task = await submit();
        if (advance) {
          writeFileSync(join(project, "local"), "updated");
          git("commit", "-am", "advance target");
        }
        useRuntime(fromElectron ? process.execPath : electron);
        const targetHead = git("rev-parse", "HEAD");
        await cli(["accept", id], { revision: task.revision, targetHead });
        const { events } = await cli(["timeline", id]);
        const results = events.filter((row: { event: string }) => row.event === "review-merge")
          .map((row: { result: string }) => row.result).sort();
        t.diagnostic(JSON.stringify({ cli: process.version, electronNode: node, results }));
        if (node !== process.version) {
          const reason = advance ? "different-environment-and-tree" : "different-environment";
          assert.deepEqual(results, [reason, reason]);
        } else {
          assert.deepEqual(results, advance ? ["different-tree", "different-tree"] : ["credited", "match"]);
        }
        disposed(node === process.version && !advance ? 3 : 4);
      });
    }
  }

  test("signed submission matches merge inputs without skipping either run", { skip }, async t => {
    const { setup, project, env, git, cli, rule, disposed } = fixture(t);
    const { id, submit } = await setup();
    await rule(30, ["review", "merge"]);
    const preview = await cli(["preview", id, "--compact"], { runChecks: true });
    const task = await submit();
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    const dir = reports(profile, project);
    const { source, sha256 } = task.result.boardChecks[0];
    const file = join(project, ".tasks", "artifacts", id, sha256, source);
    const evidence = { source, sha256, file };
    const run = readProjectCheck(profile, project, preview.checks[0].data.runId);
    const { targetHead, tree, paths } = run.snapshot;
    const merge = { stage: "merge" as const, taskId: id, head: task.git.submission.sha, targetHead, tree, paths };
    const compare = (snapshot = merge, check = run.rule, version = run.version, environment = run.environment) =>
      compareReview(profile, project, evidence, snapshot, check, version, environment);
    assert.equal(compare(), "match");
    assert.equal(compare({ ...merge, taskId: "T-9999" }), "different-submission");
    assert.equal(compare({ ...merge, tree: "755f09ca".padEnd(40, "0") }), "different-tree");
    assert.equal(compare({ ...merge, paths: ["other"] }), "different-paths");
    assert.equal(compare({ ...merge, targetHead: "b".repeat(40) }), "different-base");
    assert.equal(compare(merge, run.rule, run.version + 1), "different-version");
    assert.equal(compare(merge, { ...run.rule, cwd: "src" }), "different-directory");
    assert.equal(compare(merge, { ...run.rule, program: "node" }), "different-command");
    assert.equal(compare(merge, { ...run.rule, args: ["other"] }), "different-command");
    assert.equal(compare(merge, { ...run.rule, seconds: 45 }), "different-rule");
    assert.equal(compare(merge, run.rule, run.version, { ...run.environment, image: "other" }), "different-environment");
    assert.equal(compare(merge, run.rule, run.version, { ...run.environment, image: "" }), "incomplete-inputs");
    const verify = (proof: Parameters<typeof compareReview>[2], owner = profile, root = project) =>
      compareReview(owner, root, proof, merge, run.rule, run.version, run.environment);
    assert.equal(verify("independent"), "independent");
    assert.equal(verify(undefined), "missing-submission");
    assert.equal(verify({ ...evidence, sha256: "0".repeat(64) }), "unverified-report");
    const other = join(profile, "other");
    mkdirSync(other);
    cpSync(dir, reports(other, project), { recursive: true });
    assert.notEqual(verify(evidence, other), "match");
    cpSync(dir, reports(profile, other), { recursive: true });
    assert.notEqual(verify(evidence, profile, other), "match");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.preview.token = "changed";
    const changed = JSON.stringify(saved);
    const copy = join(profile, "different.json");
    writeFileSync(copy, changed);
    assert.equal(verify({ source, file: copy, sha256: createHash("sha256").update(changed).digest("hex") }), "invalid-token");

    const latest = join(dir, readdirSync(dir).find(name => name.endsWith(".latest"))!);
    const pointer = JSON.parse(readFileSync(latest, "utf8"));
    const secret = JSON.parse(readFileSync(join(dir, "merge-" + pointer.key[0], "key.json"), "utf8"));
    const original = join(dir, run.id + ".json");
    writeFileSync(latest, JSON.stringify({ ...pointer, signature: "bad" }));
    assert.equal(compare(), "invalid-signature");
    writeFileSync(latest, JSON.stringify(pointer));
    writeFileSync(original, JSON.stringify({ ...run, runtime: { ...run.runtime, node: "v0.0.0" } }));
    assert.equal(compare(), "invalid-signature");
    const sign = (fields: object) => {
      const report = { ...run, ...fields };
      const signature = createHmac("sha256", secret).update(JSON.stringify([pointer.key, report])).digest("hex");
      writeFileSync(original, JSON.stringify(report));
      writeFileSync(latest, JSON.stringify({ ...pointer, signature }));
    };
    sign({ runtime: undefined });
    assert.equal(compare(), "match");
    const legacy = JSON.parse(readFileSync(latest, "utf8"));
    writeFileSync(latest, JSON.stringify({ ...legacy, key: "0".repeat(64) }));
    assert.equal(compare(), "unverified-legacy-report");
    for (const fields of [{ pending: true }, { truncated: true }, { exitCode: 1 }, { outcome: "failed" }]) {
      sign(fields);
      assert.equal(compare(), "unsuccessful");
    }
    sign({ started: Date.now() - 86400000 });
    assert.equal(compare(), "invalid-age");
    sign({ started: Date.now() + 60000 });
    assert.equal(compare(), "invalid-age");
    sign({ forced: true });
    assert.equal(compare(), "forced");
    sign({});
    assert.equal(compare(), "match");
    await cli(["accept", id], { revision: task.revision, targetHead });
    disposed(2);
    const { events } = await cli(["timeline", id]);
    const journal = events.filter((row: { event: string }) => row.event === "review-merge");
    assert.deepEqual(journal.map((row: { result: string }) => row.result), ["match"]);
    assert.match(journal[0].reason, /^[a-f0-9]{64}:merge:[a-f0-9-]+:\d+$/);
    assert.ok(!JSON.stringify(journal).includes(preview.token));
  });

  test("concurrent accepts credit only the selected rule and keep the original run time", { skip }, async t => {
    const { setup, project, env, cli, invoke, git, disposed, saved } = fixture(t);
    const { id, submit } = await setup();
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    for (const [index, name] of ["Selected", "Separate"].entries()) {
      await projectChecks(profile, () => project, project, {
        version: index, index, rule: {
          name, program: "deslop-please", args: [], cwd: ".", patterns: [], seconds: 30,
          stages: ["review", "merge"], mode: "required", reuseReview: index === 0,
        },
      }, async () => true);
    }
    const preview = await cli(["preview", id, "--compact"], { runChecks: true });
    const original = preview.checks[0].data;
    const task = await submit();
    disposed(2);
    const targetHead = readProjectCheck(profile, project, original.runId).snapshot.targetHead;
    const accept = () => invoke(["accept", id], { revision: task.revision, targetHead });
    const pair = await Promise.all([accept(), accept()]);
    assert.ok(pair.some(reply => reply.data?.status === "done"));
    const accepted = git("rev-parse", "HEAD");
    for (const reply of pair) {
      // A competing transaction can outlast the CLI lock timeout on a busy host.
      const result = reply.error?.code === "BOARD_BUSY" ? await accept() : reply;
      assert.equal(result.data?.status, "done", JSON.stringify(result.error));
    }
    assert.equal(git("rev-parse", "HEAD"), accepted);
    disposed(3);
    const merges = saved().filter(row => row.item.report.snapshot.stage === "merge");
    assert.deepEqual(merges.map(row => row.item.report.rule.name), ["Separate"]);
    const { events } = await cli(["timeline", id]);
    assert.ok(events.some((row: { result: string; reason: string }) =>
      row.result === "credited" && row.reason.endsWith(":review:" + original.runId + ":" + original.started)));
  });

  test("invalid or independent review evidence bypasses even a warm merge cache", { skip }, async t => {
    const { setup, project, env, cli, rule, disposed } = fixture(t);
    const { id, submit } = await setup();
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    await rule(30, ["review", "merge"], [], true);
    const preview = await cli(["preview", id, "--compact"], { runChecks: true });
    const task = await submit();
    const { source, sha256 } = task.result.boardChecks[0];
    const file = join(project, ".tasks", "artifacts", id, sha256, source);
    const run = readProjectCheck(profile, project, preview.checks[0].data.runId);
    const { targetHead, tree, paths } = run.snapshot;
    const merge = { stage: "merge" as const, taskId: id, head: task.git.submission.sha, targetHead, tree, paths };
    const check = (proof: Parameters<typeof integrationCheck>[5]) =>
      integrationCheck(profile, project, merge, run.rule, run.version, proof);
    const evidence = { source, sha256, file };
    assert.equal((await check(evidence)).id, run.id);
    const ids = new Set([run.id]);
    for (const proof of ["independent", { ...evidence, sha256: "0".repeat(64) }, undefined] as const) {
      const result = await check(proof);
      assert.equal(result.outcome, "passed");
      assert.equal(result.snapshot.stage, "merge");
      assert.ok(!ids.has(result.id));
      ids.add(result.id);
    }
    await rule(30, ["review", "merge"]);
    await assert.rejects(check(evidence), { code: "CHECKS_CHANGED" });
    assert.equal((await cli(["accept", id], { revision: task.revision, targetHead })).status, "done");
    // The fixture counts only CLI runs. Disabling the option requires a new merge check.
    disposed(2);
  });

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

  test("an advancing target stops the next merge rule until a fresh acceptance", { skip }, async t => {
    const { setup, git, cli, rule, started, disposed } = fixture(t);
    const { id, submit } = await setup();
    await rule();
    await rule(31, ["merge"], [], false, 1);
    const task = await submit();
    const input = { revision: task.revision, targetHead: git("rev-parse", "HEAD") };
    const moving = cli(["accept", id], input, "TARGET_CHANGED");
    await started(1);
    git("commit", "--allow-empty", "-m", "advance target");
    await moving;
    disposed(1);
    input.targetHead = git("rev-parse", "HEAD");
    assert.equal((await cli(["accept", id], input)).status, "done");
    disposed(3);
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

  test("concurrent submission and review log separate attempts for one execution", { skip }, async t => {
    const { setup, project, env, cli, rule } = fixture(t);
    const { id } = await setup();
    await rule(30, ["review"]);
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    const { head, tree, targetHead, token, paths } = await cli(["preview", id, "--compact"]);
    const snapshot = { stage: "review" as const, taskId: id, head, tree, targetHead, token, paths };
    const run = (submission: boolean) =>
      runProjectCheck(profile, project, snapshot, "Compatibility", undefined, false, undefined, submission);
    for (const first of [true, false]) {
      const [a, b] = await Promise.all([run(first), run(!first)]);
      assert.equal(a.id, b.id);
      const { runs } = readCheckLog(profile, project, id, {});
      assert.equal(runs.length, first ? 2 : 4);
      const [joined, original] = runs;
      assert.deepEqual([original.stage, joined.stage], first ? ["submit", "review"] : ["review", "submit"]);
      assert.notEqual(joined.runId, original.runId);
      assert.equal(joined.sourceRunId, a.id);
      for (const { runId } of [original, joined]) {
        assert.equal(readCheckLog(profile, project, id, { runId, limit: 65536 }).output, a.output);
      }
    }
  });

  test("parallel previews share success, force and integration run independently", { skip }, async t => {
    const { setup, project, env, git, cli, rule, saved, disposed } = fixture(t);
    const { id, submit } = await setup();
    await rule(30, ["review", "merge"]);
    const preview = ["preview", id, "--compact"];
    const [a, b] = await Promise.all([cli(preview, { runChecks: true }), cli(preview, { runChecks: true })]);
    const first = a.checks[0].data;
    const second = b.checks[0].data;
    assert.equal(first.runId, second.runId);
    const reuse = second.reuse ?? first.reuse;
    assert.equal(reuse.source, first.runId);
    assert.equal(reuse.started, first.started);
    assert.equal(reuse.tree, a.tree);
    assert.equal(reuse.head, a.head);
    assert.match(reuse.reason, /24 hours/);
    disposed(1);
    await cli(preview, { runChecks: true, force: "true" }, "INVALID_INPUT");
    const forced = await cli(preview, { runChecks: true, force: true });
    assert.notEqual(forced.checks[0].data.runId, first.runId);
    const again = await cli(preview, { runChecks: true });
    const evidence = again.checks[0].data.reuse;
    assert.equal(evidence.source, forced.checks[0].data.runId);
    const report = reviewCheck(env.AI_TASKBOARD_CHECK_PROFILE, project, id, { runId: evidence.source });
    assert.ok(report.ok);
    assert.deepEqual(report.data.reuse, evidence);
    disposed(2);
    const task = await submit();
    assert.deepEqual(task.result.boardChecks[0].reuse, evidence);
    await cli(["accept", id], { revision: task.revision, targetHead: git("rev-parse", "HEAD") });
    assert.ok(saved().some(row => row.item.report.snapshot.stage === "merge"));
    disposed(3);
    const date = new Date().toISOString().slice(0, 10);
    const summary = await cli(["daily-summary"], { date, timeZone: "UTC" });
    assert.equal(summary.tasks[id].reused, 2);
    assert.equal(summary.tasks[id].independent, 2);
    assert.ok(summary.tasks[id].checks > 0);
    const details = summary.checkDetails[id].day;
    assert.equal(details.runs, 3);
    assert.equal(details.repeats, 2);
    assert.equal(details.reused, 2);
    assert.equal(details.attempts.length, 5);
    for (const item of details.attempts) {
      assert.match(item.command, /^deslop-please/);
      assert.equal(item.beforeStartMs === null, item.result === "reused");
    }
    const repeated = await cli(["daily-summary"], { date, timeZone: "UTC" });
    assert.deepEqual(repeated.tasks, summary.tasks);
    assert.deepEqual(repeated.checkDetails, summary.checkDetails);
  });

  test("review-only rule validates signed evidence and executor reuse", { skip }, async t => {
    const { setup, project, env, cli, rule, saved } = fixture(t);
    const { id } = await setup();
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    await rule(30, ["review"]);
    const previous = process.env.AI_TASKBOARD_CHECK_PROFILE;
    process.env.AI_TASKBOARD_CHECK_PROFILE = profile;
    t.after(() => {
      if (previous === undefined) {
        delete process.env.AI_TASKBOARD_CHECK_PROFILE;
      } else {
        process.env.AI_TASKBOARD_CHECK_PROFILE = previous;
      }
    });
    const check = previewChecks(profile, project, id);
    const listing = await check({});
    assert.ok(listing.ok && "token" in listing.data);
    const args = { token: listing.data.token, name: "Compatibility" };
    const first = await check(args);
    assert.ok(first.ok && "runId" in first.data);
    const again = await check(args);
    assert.ok(again.ok && "runId" in again.data);
    assert.equal(again.data.reuse?.source, first.data.runId);
    assert.equal((await check({ ...args, force: "1" })).ok, false);
    const forced = await check({ ...args, force: true });
    assert.ok(forced.ok && "runId" in forced.data);
    assert.notEqual(forced.data.runId, first.data.runId);
    const { file, entries, item } = saved()[0];
    item.report.started++;
    writeFileSync(file, JSON.stringify(entries));
    const run = () => runProjectCheck(profile, project, item.report.snapshot, args.name);
    const repaired = await run();
    assert.notEqual(repaired.id, forced.data.runId);
    const secret = JSON.parse(readFileSync(join(dirname(file), "key.json"), "utf8"));
    let current = repaired;
    for (const change of [
      { started: Date.now() - 86400000 }, { pending: true }, { truncated: true },
      { outcome: "cancelled" }, { outcome: "failed", exitCode: 1 },
    ]) {
      const report = { ...current, ...change };
      const signature = createHmac("sha256", secret).update(JSON.stringify([item.key, report])).digest("hex");
      writeFileSync(file, JSON.stringify([{ key: item.key, report, signature }]));
      current = await run();
      assert.notEqual(current.id, report.id);
      assert.equal(current.outcome, "passed", current.output);
    }
    const reply = await recordExecutorResult(project, id, { action: "submit", input: {
      token: args.token, message: "test: check reuse", summary: "Updated", checks: ["Compatibility"],
    } }, undefined, profile);
    assert.ok(reply.ok, JSON.stringify(reply));
    const task = await cli(["show", id]);
    assert.equal(task.result.boardChecks[0].reuse.source, current.id);
    const dir = reports(profile, project);
    const { source, sha256 } = task.result.boardChecks[0];
    assert.equal(existsSync(join(dir, source)), false);
    const submittedFile = join(dir, current.id + ".json");
    utimesSync(submittedFile, 1, 1);
    // Fill the history to its limit without launching the analyzer 128 times.
    const files = () => readdirSync(dir).filter(name => name.endsWith(".json"));
    for (let i = files().length; i < 128; i++) {
      const id = randomUUID();
      writeFileSync(join(dir, id + ".json"), JSON.stringify({ ...current, id }));
    }
    for (const token of [args.token, args.token, args.token + "changed"]) {
      const next = await runProjectCheck(profile, project, { ...item.report.snapshot, token }, args.name, undefined, true);
      assert.equal(next.outcome, "passed", next.output);
      assert.equal(files().length, 128);
      assert.ok(existsSync(join(dir, next.id + ".json")));
    }
    assert.equal(existsSync(submittedFile), false);
    const artifact = await cli(["review-artifact", id], { revision: task.revision, source, sha256, format: "text" });
    assert.equal(JSON.parse(artifact.text).runId, current.id);
  });

  test("review cache binds the project and inputs and prunes each bucket", { skip }, async t => {
    const board = fixture(t);
    const { id } = await board.setup();
    await board.rule(30, ["review"]);
    const profile = board.env.AI_TASKBOARD_CHECK_PROFILE;
    const preview = await board.cli(["preview", id, "--compact"], { runChecks: true });
    const { item, file } = board.saved()[0];
    const snapshot = item.report.snapshot;
    const run = (changes = {}) => runProjectCheck(profile, board.project, { ...snapshot, ...changes }, "Compatibility");
    const full = Array.from({ length: 8 }, (_, index) => ({ ...item, key: String(index) }));
    writeFileSync(file, JSON.stringify(full));
    const replaced = await run();
    assert.notEqual(replaced.id, preview.checks[0].data.runId);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.length, 8);
    assert.equal(saved[0].report.id, replaced.id);
    assert.equal(saved[7].key, "6");
    const other = fixture(t);
    await other.setup();
    await other.rule(30, ["review"]);
    const otherProfile = other.env.AI_TASKBOARD_CHECK_PROFILE;
    cpSync(reports(profile, board.project), reports(otherProfile, other.project), { recursive: true });
    const foreign = await runProjectCheck(otherProfile, other.project, snapshot, "Compatibility");
    assert.notEqual(foreign.id, replaced.id);
    assert.equal(foreign.reuse, undefined);
    board.git("commit", "--allow-empty", "-m", "new base");
    const targetHead = board.git("rev-parse", "HEAD");
    for (const change of [
      { targetHead }, { head: targetHead }, { token: snapshot.token + "1" },
      { tree: board.git("rev-parse", "HEAD^{tree}") }, { paths: ["other.ts"] },
    ]) {
      const changed = await run(change);
      assert.notEqual(changed.id, replaced.id);
      assert.equal(changed.reuse, undefined);
    }
    await board.rule(31, ["review"]);
    assert.notEqual((await run()).id, replaced.id);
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
