import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { affectedTests, runProjectCheck } from "../src/desktop/project-check-runner.ts";
import { projectChecks, readProjectChecks } from "../src/desktop/project-check-settings.ts";
import { fixture } from "./fixtures/integration.ts";

const request = { version: 0, preset: "taskboard", cwd: ".", extra: [], save: true };

test("owner confirms both mandatory Node checks for review and merge", async t => {
  const { project, env } = fixture(t);
  const profile = env.AI_TASKBOARD_CHECK_PROFILE;
  const save = (input: unknown, confirmed = true) =>
    projectChecks(profile, () => project, project, input, async () => confirmed);
  await assert.rejects(save({ ...request, cwd: "other" }));
  await assert.rejects(save({ ...request, extra: ["*.md"] }));
  const preview = await save({ ...request, save: false });
  assert.equal(await save(request, false), null);
  assert.deepEqual(readProjectChecks(profile, project).rules, []);
  const settings = await save(request);
  assert.deepEqual(settings?.rules, preview?.rules);
  assert.deepEqual(settings?.rules.map(rule => [rule.program, ...rule.args]), [
    ["npm", "run", "check"], ["node", "/opt/check/headless.mjs"],
  ]);
  for (const rule of settings!.rules) {
    assert.equal(rule.mode, "required");
    assert.deepEqual(rule.stages, ["review", "merge"]);
  }
});

test("test edits select their files, removals, moves and shared changes widen coverage", () => {
  const a = "tests/a.test.ts";
  const b = "tests/nested/b.test.js";
  const files = [a, b, "src/common.ts", "tests/helper.ts"];
  assert.deepEqual(affectedTests(files, [b]), [b]);
  const component = "src/desktop/image-preview.js";
  const image = "tests/image-preview.test.ts";
  const locale = "tests/localization.test.ts";
  const snapshot = [...files, component, image, locale];
  assert.deepEqual(affectedTests(snapshot, [component, b]), [image, locale, b]);
  assert.deepEqual(affectedTests(snapshot, [component, "src/common.ts"]), [a, b, image, locale]);
  for (const path of ["tests/old.test.ts", "tests/helper.ts", "src/common.ts", "package-lock.json"]) {
    assert.deepEqual(affectedTests(files, [path, b]), [a, b]);
    assert.deepEqual(affectedTests(files, [b, path]), [a, b]);
  }
  assert.deepEqual(affectedTests([], ["src/app.ts"]), []);
});

test("isolated Node checks guard submission and the actual merge tree", async t => {
  const docker = (...args: string[]) => spawnSync("docker", args, { windowsHide: true, encoding: "utf8" });
  if (docker("version").status !== 0) {
    return t.skip("Requires local Docker");
  }
  const { project, env, setup, cli, git, disposed } = fixture(t);
  const { id, worktree } = await setup(false);
  const profile = env.AI_TASKBOARD_CHECK_PROFILE;
  await projectChecks(profile, () => project, project, request, async () => true);
  const preview = () => cli(["preview", id, "--compact"]);
  const check = async (name: string) => runProjectCheck(profile, project, {
    ...await preview(), taskId: id, stage: "review",
  }, name);
  const submit = async (failure?: string) => cli(["submit", id], {
    token: (await preview()).token, message: "test: verify isolation", summary: "Checked", checks: ["Node"],
  }, failure);
  const lock = join(worktree, "package-lock.json");
  writeFileSync(lock, "{}");
  const invalid = await check("npm run check");
  assert.equal(invalid.outcome, "start-error", invalid.output);
  if (docker("image", "inspect", "ai-taskboard-node:24").status !== 0) {
    assert.match(invalid.output, /ai-taskboard-node:24/);
    await submit("CHECKS_REQUIRED");
    return t.diagnostic("Missing image blocked submission. Build the image for the remaining scenarios.");
  }
  assert.match(invalid.output, /Rebuild .*package-lock.json/);
  copyFileSync("package-lock.json", lock);
  copyFileSync("package.json", join(worktree, "package.json"));
  writeFileSync(join(worktree, "tsconfig.json"), JSON.stringify({
    compilerOptions: { skipLibCheck: true, types: [] }, include: ["*.ts"],
  }));
  const source = join(worktree, "change.ts");
  writeFileSync(source, "const value: number = 'bad';");
  const badType = await check("npm run check");
  assert.equal(badType.outcome, "failed", badType.output);
  assert.match(badType.output, /TS2322/);
  await submit("CHECKS_REQUIRED");
  writeFileSync(source, "const value: number = 1;");
  mkdirSync(join(worktree, "tests"));
  const file = join(worktree, "tests", "app.test.js");
  for (const contents of ["", "import test from 'node:test';\ntest.skip('skip');"]) {
    writeFileSync(file, contents);
    const empty = await check("Node.js · headless");
    assert.equal(empty.outcome, "failed", empty.output);
    assert.match(empty.output, /No passing tests/);
  }
  writeFileSync(file, `
import test from "node:test";
test("failure", () => {
  throw Error("broken");
});
`);
  const badTest = await check("Node.js · headless");
  assert.equal(badTest.outcome, "failed", badTest.output);
  assert.match(badTest.output, /broken/);
  await submit("CHECKS_REQUIRED");
  writeFileSync(file, `
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import test from "node:test";
test("isolated", () => {
  assert.equal(process.getuid(), 65534);
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
  assert.equal(process.env.DISPLAY, undefined);
  assert.equal(process.env.WAYLAND_DISPLAY, undefined);
  assert.equal(existsSync("reject"), false);
});
`);
  await cli(["preview", id, "--compact"], { runChecks: true });
  assert.equal(existsSync(join(worktree, "node_modules")), false);
  const mock = new URL("./fixtures/submission-probes.mjs", import.meta.url);
  Object.assign(env, { NODE_OPTIONS: "--import=" + mock.href, TEST_DOCKER_IMAGE: "sha256:" + "2".repeat(64) });
  const changed = await submit("CHECKS_REQUIRED");
  assert.deepEqual(changed.details.reports.map((report: { name: string }) => report.name), ["npm run check", "Node.js · headless"]);
  Object.assign(env, { NODE_OPTIONS: process.env.NODE_OPTIONS, TEST_DOCKER_IMAGE: undefined });
  const task = await submit();
  assert.equal(task.status, "review");
  for (const name of ["invalid.ts", "reject"]) {
    writeFileSync(join(project, name), "const broken: string = 1;");
    git("add", name);
    git("commit", "-m", "target");
    const targetHead = git("rev-parse", "HEAD");
    await cli(["accept", id], { revision: task.revision, targetHead }, "INTEGRATION_CHECK_FAILED");
    assert.equal(git("rev-parse", "HEAD"), targetHead);
    git("rm", name);
  }
  git("commit", "-m", "repair");
  const targetHead = git("rev-parse", "HEAD");
  assert.equal((await cli(["accept", id], { revision: task.revision, targetHead })).status, "done");
  assert.equal(git("rev-parse", "HEAD^2"), task.git.submission.sha);
  disposed(0);
});
