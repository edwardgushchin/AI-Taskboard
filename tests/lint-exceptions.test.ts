import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beginCheckReview } from "../src/cli/check-review.ts";
import { addition, fixture, skip } from "./fixtures/integration.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { lintCandidates, parseExceptions, requireOpenReferences } from "../src/cli/lint-exceptions.ts";
import type { BoardStore } from "../src/cli/storage.ts";

const finding = { lint: "dead_code", file: "src/lib.rs", line: 3, message: "unused adapter", isNew: true };
const audit = {
  complete: true, missing: [], count: 0, exceptions: [], suppressed: 0, diagnostics: [],
  normal: "denied warning", strictExit: 101, configTree: "tree", base: "base", newCount: 1,
  technicalDebt: 0, visible: [finding],
};
const report: Parameters<typeof lintCandidates>[0] = {
  id: "run", version: 4, pending: false, truncated: false, exitCode: 101, outcome: "failed",
  output: JSON.stringify(audit), started: 0, durationMs: 1, sha256: "",
  environment: { host: "test", image: "rust", docker: "local" },
  snapshot: { taskId: "T-0001", tree: "tree", stage: "review", head: "head", targetHead: "base", token: "preview", paths: [] },
  rule: {
    name: "Rust", program: "cargo", args: ["clippy"], cwd: ".", mode: "required",
    seconds: 10, stages: ["review", "merge"], patterns: [],
  },
};

test("dead_code requires a complete comparison and binds approval to tree, scope and settings", () => {
  const [candidate] = lintCandidates(report);
  assert.equal(candidate.rule, "dead_code");
  const merge = { ...report.snapshot, stage: "merge" as const };
  assert.deepEqual(lintCandidates({ ...report, snapshot: merge }), [candidate]);
  assert.deepEqual(lintCandidates({ ...report, snapshot: { ...merge, tree: "changed" } }), []);
  assert.notEqual(lintCandidates({ ...report, version: 5 })[0].id, candidate.id);
  const expanded = { ...audit, visible: [{ ...finding, file: "src/main.rs" }] };
  assert.notEqual(lintCandidates({ ...report, output: JSON.stringify(expanded) })[0].id, candidate.id);
  for (const change of [{ complete: false }, { missing: ["obsolete"] }, { newCount: 2 }, { strictExit: 0 }]) {
    assert.deepEqual(lintCandidates({ ...report, output: JSON.stringify({ ...audit, ...change }) }), []);
  }
  for (const change of [{ pending: true }, { truncated: true }, { exitCode: 1 }, { output: "error[E0308]" }]) {
    assert.deepEqual(lintCandidates({ ...report, ...change }), []);
  }
});

test("deslop only offers located new findings from the required rule", () => {
  const item = { ...finding, lint: "long-file" };
  const analysis = {
    tree: "tree", base: "base", complete: true, status: "findings", exitCodes: [0, 1],
    total: 2, technicalDebt: 1, newCount: 1, withoutLocation: 0, allFindings: [{ ...item, isNew: false }, item],
  };
  const run = {
    ...report, rule: { ...report.rule, program: "deslop-please", args: [] },
    exitCode: 1, output: JSON.stringify(analysis),
  };
  assert.deepEqual(lintCandidates(run).map(item => item.rule), ["long-file"]);
  assert.deepEqual(lintCandidates({ ...run, rule: { ...run.rule, mode: "advisory" } }), []);
  for (const change of [{ complete: false }, { withoutLocation: 1 }, { exitCodes: [2] }, { total: 3 }]) {
    assert.deepEqual(lintCandidates({ ...run, output: JSON.stringify({ ...analysis, ...change }) }), []);
  }
});

test("closed linked work invalidates a previously valid exception", () => {
  const request = {
    id: lintCandidates(report)[0].id, reference: "T-0002", reason: "Future adapter", removeWhen: "Transport uses adapter",
  };
  let status = "ready";
  const store = { index: { tasks: { "T-0002": {} } }, card: () => ({ status }) } as unknown as BoardStore;
  const verify = () => requireOpenReferences(store, "T-0001", parseExceptions([request]));
  verify();
  status = "done";
  assert.throws(verify, /Remove or reassess/);
  assert.throws(() => parseExceptions([request, request]));
  assert.throws(() => parseExceptions([{ ...request, reference: "T-1e03" }]));
});

test("deslop requires independent evidence before the same finding can pass merge", { skip }, async t => {
  const { setup, project, env, cli, rule } = fixture(t, true);
  const prior = process.env.AI_TASKBOARD_CHECK_PROFILE;
  t.after(() => {
    if (prior === undefined) {
      delete process.env.AI_TASKBOARD_CHECK_PROFILE;
    } else {
      process.env.AI_TASKBOARD_CHECK_PROFILE = prior;
    }
  });
  process.env.AI_TASKBOARD_CHECK_PROFILE = env.AI_TASKBOARD_CHECK_PROFILE;
  const { id, worktree } = await setup();
  await rule(60, ["review", "merge"]);
  mkdirSync(join(worktree, "docs"));
  writeFileSync(join(worktree, "docs/design.md"), "# Adapter\n");
  writeFileSync(join(worktree, "app.ts"), addition.repeat(3));
  const { token, targetHead } = await cli(["preview", id, "--compact"], { runChecks: true });
  const input = { token, message: "feat: add adapter", summary: "Adapter", checks: ["Review size"] };
  const failure = await cli(["submit", id], input, "CHECKS_REQUIRED");
  const candidates = failure.details.reports[0].lintExceptions;
  assert.equal(candidates.length, 1);
  const lintExceptions = [{
    id: candidates[0].id, reference: "docs/design.md#adapter", reason: "Generated adapter", removeWhen: "Generator splits output",
  }];
  const task = await cli(["submit", id], { ...input, lintExceptions });
  const { revision, result } = task;
  const accept = { revision, targetHead, actor: "manager" };
  await cli(["accept", id], accept, "REVIEW_REQUIRED");
  const { reviewModeVersion } = await cli(["settings"]);
  const review = beginCheckReview(project, { id, revision, result, targetHead, reviewModeVersion })!;
  const { source, sha256 } = result.boardChecks[0];
  const args = { revision, source, sha256, format: "text" };
  const page = await cli(["review-artifact", id], args);
  assert.equal(JSON.parse(page.text).lintExceptions[0].reason, lintExceptions[0].reason);
  review.page(args, page);
  const evidence = [source + "#lint-1 approve Generated file only"];
  review.complete(evidence);
  await cli(["review-approve", id], { revision, targetHead, evidence, summary: "Verified" });
  assert.equal((await cli(["accept", id], accept)).status, "done");
});
