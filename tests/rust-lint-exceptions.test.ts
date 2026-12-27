import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { beginCheckReview } from "../src/cli/check-review.ts";
import { setTimeout as wait } from "node:timers/promises";
import { localDocker, reports, integrationCheck, latestCheck, passedCheck, readProjectCheck, runProjectCheck } from "../src/desktop/project-check-runner.ts";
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

async function fixture(t: TestContext) {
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
  return { project, profile, rule, lib, tree, clean, check, snapshot, save, git, root };
}

const attr = '#![expect(dead_code, reason="temporary hooks, remove when: run calls both")]\n';
const funcs = "fn a() {} fn b() {}\n";
const used = funcs + "pub fn run(){ a(); b(); }";
const hasImage = spawnSync("docker", ["image", "inspect", "ai-taskboard-rust:1.92"], options).status === 0;

describe("isolated Clippy reports", {
  concurrency: 3,
  skip: hasImage ? false : "Requires Linux Docker and ai-taskboard-rust:1.92",
}, () => {
  test("shared Clippy reports follow the comparison base in both directions", async t => {
    const { tree, clean, profile, project, snapshot, lib } = await fixture(t);
    const submitted = tree(attr + funcs);
    const previous = tree(attr + funcs + "// previous version\n");
    const review = (targetHead: string, base?: string) => runProjectCheck(profile, project, {
      ...snapshot(submitted, targetHead), base,
    }, lib.name);
    const merge = (targetHead: string, base?: string) => integrationCheck(profile, project, {
      ...snapshot(submitted, targetHead), stage: "merge", base,
    }, lib, 1);
    function status(report: Awaited<ReturnType<typeof review>>) {
      assert.equal(passedCheck(report), true, report.output);
      return JSON.parse(report.output).exceptions[0].status;
    }
    const existing = await review(previous);
    assert.equal(status(existing), "existing");
    const added = await review(clean);
    assert.equal(status(added), "new");
    assert.equal(status(await review(previous)), "existing");
    assert.notEqual((await merge(clean, previous)).id, existing.id);
    assert.notEqual((await merge(previous, clean)).id, added.id);
    assert.equal(status(await review(clean, previous)), "existing");
    assert.equal(status(await review(previous, clean)), "new");
    assert.equal(status(await merge(previous)), "existing");
    assert.equal(status(await merge(clean)), "new");
  });

  test("strict Clippy separates debt from a regression and never waives compilation errors", async t => {
    const { tree, clean, check, profile, project, snapshot, lib } = await fixture(t);
    const old = tree(funcs);
    const shifted = tree("// comment\n" + funcs);
    const debt = await check(shifted, true, old);
    assert.deepEqual([debt.strictExit, debt.technicalDebt, debt.newCount], [101, 2, 0]);
    const merge = (targetHead: string) => integrationCheck(profile, project, {
      ...snapshot(shifted, targetHead), stage: "merge",
    }, lib, 1);
    assert.ok(passedCheck(await merge(old)));
    assert.ok(!passedCheck(await merge(clean)));
    assert.equal((await check(shifted, false, clean)).newCount, 2);
    const broken = tree("pub fn broken() { missing(); }");
    assert.equal((await check(broken, false, broken)).complete, false);
  });

  test("Clippy uses the candidate thresholds on both sides and measures improvement and growth", async t => {
    const { tree, check, project, git } = await fixture(t);
    const args = (count: number) => Array.from({ length: count }, (_, i) => "    _a" + i + ": usize,").join("\n");
    const source = (count: number) => "pub fn example(\n" + args(count) + "\n) {}\n";
    const nine = tree(source(9));
    const ten = tree(source(10));
    const improved = await check(nine, true, ten);
    assert.deepEqual([improved.technicalDebt, improved.newCount], [1, 0]);
    assert.match(improved.visible[0].message, /\(9\/7\)/);
    const worse = await check(ten, false, nine);
    assert.deepEqual([worse.technicalDebt, worse.newCount], [0, 1]);

    const compact = (count: number) => tree(source(count).replaceAll("\n", " "));
    const shorter = await check(compact(9), true, compact(10));
    assert.equal(shorter.technicalDebt, 1);

    function threshold(name: string, value: number) {
      writeFileSync(join(project, name), "too-many-arguments-threshold = " + value + "\n");
      git("add", name);
      return tree(source(9));
    }
    const relaxed = threshold("clippy.toml", 10);
    assert.equal((await check(relaxed, true, nine)).visible.length, 0);
    assert.equal((await check(nine, true, relaxed)).technicalDebt, 1);
    const changed = threshold("clippy.toml", 8);
    assert.equal((await check(changed, true, relaxed)).technicalDebt, 1);
    git("rm", "-f", "clippy.toml");
    const hidden = threshold(".clippy.toml", 6);
    const renamed = await check(hidden, true, changed);
    assert.equal(renamed.technicalDebt, 1);
    assert.match(renamed.visible[0].message, /\(9\/6\)/);
  });

  test("aborting the baseline releases its container and cannot seed a cached success", async t => {
    const { project, profile, tree, snapshot, lib, git } = await fixture(t);
    const current = tree(funcs);
    writeFileSync(join(project, "build.rs"), "fn main(){std::thread::sleep(std::time::Duration::from_secs(4));}");
    git("add", "build.rs");
    const base = tree(funcs);
    const source = snapshot(current, base);
    const dir = reports(profile, project);
    const docker = await localDocker();
    const abort = new AbortController();
    const pending = runProjectCheck(profile, project, source, lib.name, abort.signal);
    let name = "";
    try {
      const deadline = Date.now() + 60000;
      while (!name && Date.now() < deadline) {
        for (const file of readdirSync(dir).filter(path => path.endsWith(".json.pending"))) {
          let report;
          try {
            report = JSON.parse(readFileSync(join(dir, file), "utf8"));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              continue;
            }
            throw error;
          }
          if (report.snapshot.tree === base) {
            const container = "taskboard-" + report.id;
            if (await docker.command("ps", "--filter", "name=" + container, "--format", "{{.Names}}") === container) {
              name = container;
            }
          }
        }
        await wait(100);
      }
    } finally {
      abort.abort();
    }
    const stopped = await pending;
    assert.ok(name);
    assert.equal(stopped.outcome, "cancelled");
    assert.equal(passedCheck(stopped), false);
    assert.equal(await docker.command("ps", "-a", "--filter", "name=" + name, "--format", "{{.Names}}"), "");
    assert.ok(!readdirSync(dir).some(path => path.endsWith(".pending")));
    const retry = await runProjectCheck(profile, project, source, lib.name);
    assert.notEqual(retry.id, stopped.id);
    assert.ok(passedCheck(retry), retry.output);
    assert.equal((await runProjectCheck(profile, project, source, lib.name)).id, retry.id);
  });

  test("counts diagnostics, reuses only fresh reports and requires removal", async t => {
    const { check, clean, tree, profile, project, snapshot, lib, rule, save } = await fixture(t);
    const empty = await check(clean, true);
    assert.deepEqual([empty.count, empty.suppressed], [0, 0]);
    const one = tree(attr + funcs);
    const data = await check(one, true);
    assert.deepEqual([data.count, data.suppressed], [1, 2]);
    assert.equal(data.exceptions[0].status, "new");
    const saved = latestCheck(profile, project, snapshot(one), lib, 1)!;
    assert.equal((await runProjectCheck(profile, project, snapshot(one), rule.name)).id, saved.id);
    assert.equal(latestCheck(profile, project, snapshot(clean), lib, 1), undefined);
    assert.equal(passedCheck({ ...saved, truncated: true }), false);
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
  });

  test("compares feature selections independently and reads complete reasons", async t => {
    const { tree, check, lib, rule, save } = await fixture(t);
    const multiline = '#![allow(dead_code, reason="hooks\ntemporary, remove when: connected")]\n';
    const activeHooks = await check(tree(multiline + funcs), true);
    assert.equal(activeHooks.exceptions[0].reason, "hooks\ntemporary, remove when: connected");
    assert.equal(activeHooks.suppressed, 2);
    assert.match((await check(tree(multiline + used), false)).missing.join(), /obsolete/);
    const raw = '#![allow(dead_code, reason=r#"hooks, "API"\ntemporary"#)]\n';
    const missingCondition = await check(tree(raw + funcs), false);
    assert.equal(missingCondition.exceptions[0].reason, 'hooks, "API"\ntemporary');
    assert.match(missingCondition.missing.join(), /condition required/);

    const conditional = '#![cfg_attr(feature = "hooks", allow(dead_code, reason = "hooks"))]\n' +
      '#[cfg(feature = "hooks")]\nfn hook() {}\n';
    const features = "\n[features]\nhooks = []\n";
    const off = tree(conditional, features + "default = []\n");
    const on = tree(conditional, features + 'default = ["hooks"]\n');
    const activated = await check(on, true, off);
    assert.equal(activated.exceptions[0].status, "new");
    assert.equal(activated.suppressed, 1);
    const deactivated = await check(off, true, on);
    assert.deepEqual([deactivated.count, deactivated.suppressed], [0, 0]);
    assert.equal(deactivated.removed[0].rule, "dead_code");
    const indirect = tree(conditional, features + 'bundle = ["hooks"]\ndefault = ["bundle"]\n');
    assert.equal((await check(on, true, indirect)).exceptions[0].status, "existing");
    const explicit = { ...lib, args: ["clippy", "--lib", "--locked", "--features", "hooks", "--", "-D", "warnings"] };
    await save({ version: 1, index: 0, rule: explicit });
    assert.equal((await check(on, true, off)).exceptions[0].status, "existing");
    const disabled = { ...lib, args: ["clippy", "--lib", "--locked", "--no-default-features", "--", "-D", "warnings"] };
    await save({ version: 2, index: 0, rule: disabled });
    const neither = await check(off, true, on);
    assert.deepEqual([neither.count, neither.removed.length], [0, 0]);
    await save({ version: 3, index: 0, rule });
    assert.equal((await check(on, true, off)).exceptions[0].status, "new");
  });

  test("matches Rust and Clippy groups and resolves exact TOML keys", async t => {
    const { tree, check } = await fixture(t);
    const group = '#![allow(unused, reason="temporary hooks, remove when: connected")]\n';
    const pendingGroup = tree(group + funcs);
    const grouped = await check(pendingGroup, true);
    assert.deepEqual([grouped.count, grouped.suppressed], [1, 2]);
    assert.equal(grouped.exceptions[0].rule, "unused");
    assert.deepEqual(grouped.diagnostics.map((d: { rule: string }) => d.rule), ["dead_code", "dead_code"]);
    assert.equal((await check(tree(group + funcs + "pub fn run() { a(); }"), true)).suppressed, 1);
    const obsolete = await check(tree(group + used), false);
    assert.match(obsolete.missing.join(), /unused remove obsolete/);
    const removedGroup = await check(tree(used), true, pendingGroup);
    assert.deepEqual([removedGroup.count, removedGroup.suppressed, removedGroup.removed[0].rule], [0, 0, "unused"]);
    const unrelated = '#[allow(non_snake_case, reason="external API")] pub fn Other() {}';
    assert.match((await check(tree(group + used + unrelated), false)).missing.join(), /unused remove obsolete/);
    const clippyGroup = '#![allow(clippy::all, reason="temporary example, remove when: simplified")]\n';
    const identity = await check(tree(clippyGroup + "pub fn run(n: usize) -> usize { n + 0 }"), true);
    assert.equal(identity.diagnostics[0].rule, "clippy::identity_op");

    const variables = '\n[lints.rust]\n# reason: generated\nunused_variables = "allow"\n';
    const unused = 'unused = { level = "allow", priority = -1 }\n';
    const missingGroup = await check(tree(funcs, variables + unused), false);
    assert.deepEqual(missingGroup.missing, ["Cargo.toml:9 unused reason required"]);
    assert.equal(missingGroup.exceptions[0].reason, "generated");
    assert.equal(missingGroup.exceptions[1].reason, "");
    const corrected = await check(tree(funcs, variables + "# reason: hooks\n" + unused), true);
    assert.equal(corrected.exceptions[1].line, 10);
    assert.equal(corrected.exceptions[1].reason, "hooks");
    const metadata = '\n[package.metadata.example]\n# reason: unrelated\nunused = "allow"\n';
    const quoted = await check(tree(funcs, metadata + '\n[lints]\nrust."unused" = "allow"\n'), false);
    assert.deepEqual(quoted.missing, ["Cargo.toml:11 unused reason required"]);
  });

  test("tracks external modules, scope changes and nested reasons", async t => {
    const { project, tree, check } = await fixture(t);
    const hooks = join(project, "src/hooks.rs");
    writeFileSync(hooks, '#![allow(dead_code, reason="hooks")]\n' + funcs);
    writeFileSync(join(project, "src/unused.rs"), "#![allow(dead_code)]\n");
    const withHooks = tree("mod hooks;\n#[cfg(test)] mod unused;");
    rmSync(hooks);
    rmSync(join(project, "src/unused.rs"));
    const deleted = await check(tree("pub fn run() {}"), true, withHooks);
    assert.deepEqual(deleted.removed.map((item: { file: string }) => item.file), ["src/hooks.rs"]);

    const permission = '#![allow(dead_code, reason="hooks")]';
    const inner = tree("mod outer { mod hooks { " + permission + funcs + "} }");
    const wider = await check(tree(permission + "\nmod outer { mod hooks { " + funcs + "} }"), true, inner);
    assert.equal(wider.exceptions[0].status, "expanded");
    assert.equal(wider.exceptions[0].previous.scope, "mod outer::hooks");
    assert.equal(wider.exceptions[0].scope, "file");

    const multiple = '#[cfg_attr(unix, allow(dead_code, reason="hooks"), allow(unused_variables))]\nfn f(x:i32){}';
    const incomplete = await check(tree(multiple), false);
    assert.equal(incomplete.missing.length, 1);
    assert.match(incomplete.missing[0], /unused_variables/);
    const explained = multiple.replace("unused_variables", 'unused_variables, reason="ABI parameter"');
    const reasons = await check(tree(explained), true);
    assert.deepEqual(reasons.exceptions.map((item: { reason: string }) => item.reason), ["hooks", "ABI parameter"]);

    const external = '#[allow(dead_code, reason="temporary hooks, remove when: connected")] mod hooks;\n';
    writeFileSync(hooks, "pub fn first() {}\npub fn second() {}\n");
    const pending = tree(external);
    assert.equal((await check(pending, true)).suppressed, 2);
    const connected = "pub fn run() { hooks::first(); hooks::second(); }";
    assert.match((await check(tree(external + connected), false)).missing.join(), /obsolete/);
    const finished = await check(tree("mod hooks;\n" + connected), true, pending);
    assert.deepEqual([finished.count, finished.suppressed, finished.removed.length], [0, 0, 1]);
    rmSync(hooks);
    mkdirSync(join(project, "src/hooks"));
    const nested = join(project, "src/hooks/mod.rs");
    writeFileSync(nested, funcs);
    assert.equal((await check(tree(external), true)).suppressed, 2);
    rmSync(nested);
    const alternate = join(project, "src/alternate.rs");
    writeFileSync(alternate, funcs);
    const custom = tree('#[path="alternate.rs"]\n' + external);
    assert.equal((await check(custom, true)).suppressed, 2);
    rmSync(alternate);
  });

  test("distinguishes library and test targets and Cargo platforms", async t => {
    const { tree, check, save, rule, project, git } = await fixture(t);
    await save({ version: 1, index: 0, rule });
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
    const platformSource = '#![cfg_attr(windows, allow(dead_code, reason="Windows hooks"))]\npub fn run() {}';
    writeFileSync(join(project, config), '[build]\ntarget = "x86_64-pc-windows-msvc"\n');
    git("add", config);
    const oldPlatform = tree(platformSource);
    rmSync(join(project, config));
    git("add", config);
    const switched = await check(tree(platformSource), true, oldPlatform);
    assert.equal(switched.count, 0);
    assert.equal(switched.removed[0].condition, "windows");
    writeFileSync(join(project, config), '[build]\n# reason: exported symbols\nrustflags = ["-Adead_code"]\n');
    git("add", config);
    const flags = await check(tree(funcs), true);
    assert.equal(flags.exceptions[0].file, config);
    assert.equal(flags.suppressed, 2);
    const windows = '[target."cfg(windows)"]\nrustflags = ["-Aunused_variables"]\n' +
      '[target.x86_64-pc-windows-msvc]\nrustflags = ["-Adead_code"]\n';
    writeFileSync(join(project, config), windows);
    git("add", config);
    assert.equal((await check(tree("pub fn run() {}"), true)).count, 0);
    writeFileSync(join(project, config), windows +
      "[target.'cfg(all(unix, target_os = \"linux\"))']\n# reason: linux hooks\nrustflags = [\"-Adead_code\"]\n");
    git("add", config);
    const linux = await check(tree(funcs), true);
    assert.equal(linux.count, 1);
    assert.equal(linux.exceptions[0].reason, "linux hooks");
    assert.equal(linux.suppressed, 2);
  });
});

test("unavailable Docker cannot authorize a clean snapshot", async t => {
  const { root, profile, project, snapshot, clean, rule } = await fixture(t);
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
