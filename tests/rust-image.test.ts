import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkEnvironment } from "../src/desktop/project-check-runner.ts";
import { cliProjectChecks, projectChecks, readProjectChecks } from "../src/desktop/project-check-settings.ts";
import { fixture } from "./fixtures/integration.ts";

const tag = "stellardawn-checks:1.100.1-board";
const options = { windowsHide: true, encoding: "utf8" } as const;
const inspect = ["image", "inspect", "--format", "{{.Id}}", tag];
const available = spawnSync("docker", inspect, options).status === 0;

test("Rust image selection across preview, submission and a new merge tree", {
  skip: available ? false : "Requires local " + tag + " and ai-taskboard-rust:1.92",
}, async t => {
  const { project, cli, git, env, setup, saved } = fixture(t);
  const profile = env.AI_TASKBOARD_CHECK_PROFILE;
  const { id, worktree, submit } = await setup(false);
  const show = () => cli(["project-checks", "show"]);
  async function apply(request: object) {
    const { token, after } = await cli(["project-checks", "preview"], request);
    const input = { ...request, token };
    assert.equal(await cliProjectChecks(profile, project, "apply", input, async () => false), null);
    const result = await cliProjectChecks(profile, project, "apply", input, async () => true);
    assert.deepEqual(result, after);
    return after;
  }
  const preset = await apply({ version: 0, preset: "rust", cwd: ".", extra: [] });
  const initial = (await show()).effectiveRustImage;
  assert.equal(initial.tag, "ai-taskboard-rust:1.92");
  mkdirSync(join(worktree, "src"));
  writeFileSync(join(worktree, "Cargo.toml"),
    '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\nrust-version = "1.100.1"\n');
  writeFileSync(join(worktree, "Cargo.lock"), 'version = 4\n[[package]]\nname = "probe"\nversion = "0.1.0"\n');
  const edit = (value: number) => writeFileSync(join(worktree, "src/lib.rs"),
    "#[test]\nfn answer() {\n    assert_eq!(42, " + value + ");\n}\n");
  const preview = async () => {
    const result = await cli(["preview", id, "--compact"], { runChecks: true });
    for (const { data } of result.checks) {
      t.diagnostic(JSON.stringify([data.name, data.environment.image, data.exitCode, data.output]));
    }
    return result;
  };
  edit(42);
  const old = await preview();
  assert.equal(old.checks[2].data.exitCode, 101);
  assert.match(old.checks[2].data.output, /1\.92/);
  const selected = await apply({ version: 1, rustImage: tag });
  assert.deepEqual(selected.rules, preset.rules);
  assert.equal(readProjectChecks(profile, worktree).rustImage, undefined);
  const image = execFileSync("docker", inspect, options).trim();
  assert.deepEqual((await show()).effectiveRustImage, { tag, id: image });
  const good = await preview();
  assert.equal(good.checks.length, 3);
  for (const { data } of good.checks) {
    assert.equal(data.environment.image, image);
    assert.equal(data.exitCode, 0);
  }
  assert.match(good.checks[2].data.output, /test answer ... ok/);
  edit(43);
  const bad = await preview();
  assert.match(bad.checks[2].data.output, /test answer ... FAILED/);
  await cli(["submit", id], {
    token: bad.token, message: "test: fail", summary: "Fail", checks: ["Cargo"],
  }, "CHECKS_REQUIRED");
  edit(42);
  await preview();
  const task = await submit();
  assert.equal(task.status, "review");
  t.diagnostic("submit: " + task.status);
  writeFileSync(join(project, "local"), "new target");
  git("commit", "-am", "change target");
  const targetHead = git("rev-parse", "HEAD");
  const accepted = await cli(["accept", id], { revision: task.revision, targetHead, actor: "user" });
  assert.equal(accepted.status, "done");
  t.diagnostic("accept: " + accepted.status);
  const merged = saved().map(({ item }) => item.report).filter(report => report.snapshot.stage === "merge");
  assert.equal(merged.length, 3);
  for (const report of merged) {
    t.diagnostic(JSON.stringify([report.rule.name, report.environment.image, report.exitCode, report.output]));
    assert.equal(report.environment.image, image);
    assert.equal(report.exitCode, 0);
  }
  await apply({ version: 2, rustImage: null });
  assert.deepEqual((await show()).effectiveRustImage, initial);
});

test("pinned Rust images fail closed on a missing tag or changed ID", {
  skip: available ? false : "Requires local " + tag,
}, async t => {
  const { project, env } = fixture(t);
  const profile = env.AI_TASKBOARD_CHECK_PROFILE;
  const preset = await projectChecks(profile, () => project, project,
    { preset: "rust", save: true, version: 0, cwd: ".", extra: [] }, async () => true);
  assert.ok(preset);
  const missing = "taskboard-missing:absent";
  await assert.rejects(cliProjectChecks(profile, project, "preview", { version: 1, rustImage: missing },
    async () => assert.fail()), /Cannot inspect local check image/);
  const id = "sha256:" + "0".repeat(64);
  for (const program of ["cargo", "rust-architecture"]) {
    const rule = { ...preset.rules[0], program };
    await assert.rejects(checkEnvironment(rule, { tag, id }), /ID mismatch/);
    await assert.rejects(checkEnvironment(rule, { tag: missing, id }), /Cannot inspect local check image/);
  }
  assert.deepEqual(readProjectChecks(profile, project), preset);
});
