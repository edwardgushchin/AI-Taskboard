import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { beginCheckReview } from "../src/cli/check-review.ts";
import { latestCheck, passedCheck, readProjectCheck, runProjectCheck } from "../src/desktop/project-check-runner.ts";
import { projectChecks } from "../src/desktop/project-check-settings.ts";

const options = { windowsHide: true, encoding: "utf8" } as const;

test("approval requires a complete read and a distinct decision per exception on this snapshot", t => {
  const root = mkdtempSync(join(tmpdir(), "lint review "));
  const prior = process.env.AI_TASKBOARD_CHECK_PROFILE;
  t.after(() => {
    if (prior === undefined) {
      delete process.env.AI_TASKBOARD_CHECK_PROFILE;
    } else {
      process.env.AI_TASKBOARD_CHECK_PROFILE = prior;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  process.env.AI_TASKBOARD_CHECK_PROFILE = root;
  const source = "check-current.json";
  const check = { name: "Clippy", mode: "required", outcome: "passed", source, sha256: "abc", rustReview: [1, 3] };
  const data = {
    id: "T-0001", revision: 2, targetHead: "head",
    result: { summary: "", checks: [], limitations: [], boardChecks: [check] },
  };
  const review = beginCheckReview(root, data)!;
  const args = { revision: 2, format: "text", source, sha256: "abc" };
  const first = source + "#1 approve confined to generated bindings";
  const both = first + "\n" + source + "#3 approve required by test fixture";
  review.page(args, { ...args, text: "page", nextOffset: 4 });
  assert.throws(() => review.complete([both]), /Read all pages/);
  review.page({ ...args, offset: 4 }, { ...args, text: "end" });
  for (const invalid of [first, both.replaceAll("current", "other"), both.replace("#3", "#3x"), source + " passed"]) {
    assert.throws(() => review.complete([invalid]), /separate evidence/);
  }
  review.complete([both]);
  beginCheckReview(root, { ...data, revision: 3 });
  assert.throws(() => review.complete([both]), /Another review/);
});

test("board Clippy counts exceptions separately, binds reports and requires removal", async t => {
  if (spawnSync("docker", ["image", "inspect", "ai-taskboard-rust:1.92"], options).status !== 0) {
    return t.skip("Requires Linux Docker and ai-taskboard-rust:1.92");
  }
  const root = mkdtempSync(join(tmpdir(), "lint checks "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const project = join(root, "project");
  const profile = join(root, "owner");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(profile);
  const git = (...args: string[]) => execFileSync("git", args, { ...options, cwd: project }).trim();
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  const manifest = '[package]\nname="demo"\nversion="1.0.0"\nedition="2021"\n';
  writeFileSync(join(project, "Cargo.lock"), 'version=4\n[[package]]\nname="demo"\nversion="1.0.0"\n');
  function tree(source: string, extra = "") {
    writeFileSync(join(project, "src/lib.rs"), source);
    writeFileSync(join(project, "Cargo.toml"), manifest + extra);
    git("add", "src", "Cargo.toml", "Cargo.lock");
    return git("write-tree");
  }
  const clean = tree('/* /* #[allow(fake)] */ */ pub const TEXT:&str=r#"#[expect(foo)]"#;');
  const save = (input: unknown) => projectChecks(profile, () => project, project, input, async () => true);
  const preset = await save({ preset: "rust", version: 0, cwd: ".", extra: [], save: false });
  const rule = preset!.rules[1];
  const lib = { ...rule, args: ["clippy", "--lib", "--locked", "--", "-D", "warnings"] };
  await save({ version: 0, index: 0, rule: lib });
  const snapshot = (tree: string, targetHead = clean) => ({
    taskId: "T-0001", tree, head: clean, targetHead, paths: ["src/lib.rs"], token: tree, stage: "review" as const,
  });
  async function check(id: string, pass: boolean, base = clean) {
    const run = await runProjectCheck(profile, project, snapshot(id, base), rule.name);
    assert.equal(passedCheck(run), pass, run.output);
    assert.equal(readProjectCheck(profile, project, run.id).output, run.output);
    assert.equal(git("diff", "--name-only"), "");
    return JSON.parse(run.output);
  }
  const empty = await check(clean, true);
  assert.deepEqual([empty.count, empty.suppressed], [0, 0]);
  const attr = '#![expect(dead_code, reason="temporary hooks, remove when: run calls both")]\n';
  const funcs = "fn a() {} fn b() {}\n";
  const one = tree(attr + funcs);
  const data = await check(one, true);
  assert.deepEqual([data.count, data.suppressed], [1, 2]);
  assert.equal(data.exceptions[0].status, "new");
  const saved = latestCheck(profile, project, snapshot(one), lib, 1)!;
  assert.equal((await runProjectCheck(profile, project, snapshot(one), rule.name)).id, saved.id);
  assert.equal(latestCheck(profile, project, snapshot(clean), lib, 1), undefined);
  assert.equal(passedCheck({ ...saved, truncated: true }), false);
  const used = funcs + "pub fn run(){ a(); b(); }";
  assert.match((await check(tree(attr + used), false)).missing.join(), /obsolete/);
  const fixed = await check(tree(used), true, one);
  assert.deepEqual([fixed.count, fixed.suppressed, fixed.removed.length], [0, 0, 1]);
  assert.match((await check(tree(funcs), false)).normal, /never used/);
  assert.equal((await check(tree("#![allow(dead_code)]\n" + funcs), false)).missing.length, 1);
  const temporary = tree('#![allow(dead_code, reason="temporary hooks")]\n' + funcs);
  assert.match((await check(temporary, false)).missing.join(), /condition required/);
  const inactive = tree("#[cfg(test)] mod tests { #[allow(dead_code)] fn a(){} }");
  assert.equal((await check(inactive, true)).count, 0);
  const adjacent = tree('#[allow(dead_code, reason="temporary hook, remove when: called")] fn a(){}\n' +
    '#[allow(dead_code, reason="generated hook")] fn b(){}\npub fn run(){a();}');
  assert.match((await check(adjacent, false)).missing.join(), /obsolete/);
  await save({ version: 1, index: 0, rule });
  assert.equal(latestCheck(profile, project, snapshot(one), rule, 2), undefined);
  const both = await check(tree(attr + funcs + "#[cfg(test)] fn c(){}"), true);
  assert.deepEqual(both.diagnostics.map((d: { targets: string[] }) => d.targets.length).sort(), [1, 2, 2]);
  assert.deepEqual(both.diagnostics.find((d: { line: number }) => d.line === 3).targets, ["demo:lib:test"]);
  const narrow = tree('#[allow(dead_code, reason="hooks")] fn a(){}');
  const wide = tree('#[allow(dead_code, reason="hooks")] mod m { fn a(){} }');
  assert.equal((await check(wide, true, narrow)).exceptions[0].status, "expanded");
  const cfg = tree('#![cfg_attr(test, allow(dead_code, reason="hooks"))]\n#[cfg(test)] fn a(){}');
  const cargo = '\n[lints.rust]\n# reason: generated\nunused_variables="allow"\n';
  const changed = tree('#![cfg_attr(unix, allow(dead_code, reason="hooks"))]\nfn a(){}', cargo);
  const diff = await check(changed, true, cfg);
  assert.deepEqual(diff.exceptions.map((x: { status: string }) => x.status).sort(), ["expanded", "new"]);
  assert.equal((await check(changed, true, changed)).exceptions[0].status, "existing");
  assert.equal((await check(tree("#![allow(warnings)]"), false)).suppressed, null);
  const config = ".cargo/config.toml";
  mkdirSync(join(project, ".cargo"));
  writeFileSync(join(project, config), '[build]\n# reason: exported symbols\nrustflags = ["-Adead_code"]\n');
  git("add", config);
  const flags = await check(tree(funcs), true);
  assert.equal(flags.exceptions[0].file, config);
  assert.equal(flags.suppressed, 2);
  const path = process.env.PATH;
  try {
    process.env.PATH = root;
    const missing = await runProjectCheck(profile, project, snapshot(clean), rule.name);
    assert.equal(missing.outcome, "start-error");
    assert.equal(JSON.parse(missing.output).suppressed, null);
    assert.equal(passedCheck(missing), false);
  } finally {
    process.env.PATH = path;
  }
});
