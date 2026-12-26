import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { suite, test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { deslopBinary } from "../src/desktop/deslop-please.ts";
import { runProjectCheck, runRequiredChecks } from "../src/desktop/project-check-runner.ts";
import { planProjectChecks, projectChecks, readProjectChecks } from "../src/desktop/project-check-settings.ts";

const cwd = "src/generator";
const request = { version: 0, preset: "stellar", save: true, cwd, extra: ["shared/schema/**"] };
const options = { windowsHide: true, encoding: "utf8" } as const;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rust checks "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = join(root, "owner");
  const project = join(root, "StellarDown");
  const workspace = join(project, cwd);
  mkdirSync(profile);
  mkdirSync(workspace, { recursive: true });
  const save = (input: unknown, confirm = async (_detail: string) => true) =>
    projectChecks(profile, () => project, project, input, confirm);
  return { profile, project, workspace, save };
}

test("only owner confirmation installs the entire preset and covers both sides of a move", async t => {
  const { profile, project, save } = fixture(t);
  const rust = await save({ ...request, preset: "rust", save: false });
  assert.equal(rust?.rules.length, 3);
  await assert.rejects(save({ ...request, cwd: "../bad" }));
  await assert.rejects(save({ ...request, args: [], mode: "off" }));
  assert.equal(await save(request, async detail => {
    assert.equal(JSON.parse(detail).after.commands.length, 4);
    return false;
  }), null);
  assert.deepEqual(readProjectChecks(profile, project).rules, []);
  await save(request);
  const { rules } = readProjectChecks(profile, project);
  assert.deepEqual(rules[1].args, ["clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"]);
  assert.equal(rules.length, 4);
  for (const rule of rules) {
    assert.equal(rule.mode, "required");
    assert.equal(rule.cwd, cwd);
    assert.deepEqual(rule.stages, ["review", "merge"]);
  }
  const article = "docs/article.md";
  for (const path of ["src/generator/nested/lib.rs", "src/Cargo.toml", "Cargo.lock", "build.rs",
    "src/generator/nested/build.rs", ".cargo/config", "src/.cargo/config.toml", "rust-toolchain",
    "rust-toolchain.toml", ".rustfmt.toml", "clippy.toml", "shared/schema/data.json"]) {
    // Added, edited and deleted files all arrive as a single path.
    for (const change of [{ path }, { path, oldPath: article }, { path: article, oldPath: path }]) {
      assert.deepEqual(planProjectChecks(rules, [change]).applicable, rules, path);
    }
  }
  assert.equal(planProjectChecks(rules, [{ path: article }]).applicable.length, 0);
});

const image = "ai-taskboard-rust:1.92";
async function cargoFixture(t: TestContext) {
  const { profile, project, workspace, save } = fixture(t);
  const git = (...args: string[]) => execFileSync("git", args, { ...options, cwd: project }).trim();
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  const lib = "nested/library/src/lib.rs";
  const client = "client/tests/client.rs";
  const clean: Record<string, string> = {
    "Cargo.toml": '[workspace]\nmembers = ["nested/library", "client"]\nresolver = "2"\n',
    "nested/library/Cargo.toml": '[package]\nname = "library"\nversion = "1.0.0"\nedition = "2021"\n',
    "client/Cargo.toml": '[package]\nname = "client"\nversion = "1.0.0"\nedition = "2021"\n' +
      '[dependencies]\nlibrary = { path = "../nested/library" }\n',
    "Cargo.lock": 'version = 4\n[[package]]\nname = "client"\nversion = "1.0.0"\ndependencies = ["library"]\n' +
      '[[package]]\nname = "library"\nversion = "1.0.0"\n',
    "build.rs": "fn main() {\n    println!(\"cargo:rerun-if-changed=build.rs\");\n}\n",
    [lib]: [
      "/// ```",
      "/// assert_eq!(library::ANSWER, 42);",
      "/// ```",
      "pub const ANSWER: i32 = 42;",
      "",
    ].join("\n"),
    [client]: [
      "#[test]",
      "fn answer() {",
      '    assert_eq!(option_env!("CARGO_INCREMENTAL"), Some("0"));',
      '    assert_eq!(option_env!("CARGO_PROFILE_TEST_DEBUG"), Some("0"));',
      "    assert_eq!(library::ANSWER, 42);",
      "}",
      "",
    ].join("\n"),
  };
  await save(request);
  const snapshot = (changes: Record<string, string>) => {
    for (const [path, contents] of Object.entries({ ...clean, ...changes })) {
      const file = join(workspace, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    }
    git("add", ".");
    return git("write-tree");
  };
  const base = snapshot({});
  const target = { taskId: "T-0001", head: base, targetHead: base, tree: base, paths: [cwd + "/" + lib] };
  async function check(label: string, changes: Record<string, string>, failures: number[], stage = "review") {
    const previous = label === "old" || label === "debt" ? snapshot(changes) : base;
    const tree = snapshot(previous === base ? changes : { ...changes, "build.rs": "fn main() {}\n" });
    const source = { ...target, tree, targetHead: previous, paths: previous === base
      ? Object.keys(changes).map(file => cwd + "/" + file)
      : [cwd + "/build.rs"] };
    if (!source.paths.length) {
      source.paths = target.paths;
    }
    const { results, allowed } = await runRequiredChecks(profile, project, stage === "review"
      ? { ...source, stage, token: tree } : { ...source, stage: "merge" });
    console.log(label, stage, { allowed });
    for (const { rule, outcome, exitCode, output } of results) {
      console.log(rule.cwd, rule.name, outcome, exitCode, output);
    }
    assert.equal(results.length, 4);
    assert.equal(allowed, failures.length === 0);
    results.forEach((result, i) => {
      assert.equal(result.resourceHint, undefined);
      assert.equal(result.outcome, failures.includes(i) ? "failed" : "passed", result.output);
      assert.equal(result.exitCode === 0, !failures.includes(i));
    });
    for (const [file, contents] of Object.entries(changes)) {
      assert.equal(readFileSync(join(workspace, file), "utf8"), contents);
    }
    return results.map(result => result.output);
  }
  return { profile, project, workspace, target, base, check, snapshot, lib, client, clean };
}

const available = spawnSync("docker", ["image", "inspect", image], options).status === 0 && existsSync(deslopBinary);
suite("isolated Cargo workspace and full deslop gate", {
  concurrency: 4,
  skip: available ? false : "Requires local Linux Docker with ai-taskboard-rust:1.92 and deslop-please 0.3.0",
}, () => {
  test("run doctests and distinguish resource diagnostics from test failures", async t => {
    const { profile, project, target, base, check, snapshot, lib, client, clean } = await cargoFixture(t);
    const article = await runRequiredChecks(profile, project, {
      ...target, stage: "review", token: base, paths: ["docs/article.md"],
    });
    assert.equal(article.results.length, 0);
    console.log("docs/article.md", article.results.length, "commands");
    const passed = await check("clean", {}, []);
    assert.match(passed[2], /Doc-tests library[\s\S]*1 passed/);
    const testRule = readProjectChecks(profile, project).rules[2];
    for (const message of ["No space left on device", "ld terminated with signal 7"]) {
      const tree = snapshot({ [lib]: 'compile_error!("' + message + '");\n' });
      const result = await runProjectCheck(profile, project, {
        ...target, stage: "review", tree, token: tree,
      }, testRule.name);
      assert.equal(result.outcome, "failed");
      assert.equal(result.exitCode, 101);
      assert.match(result.resourceHint ?? "", /tmpfs/);
    }
    const failed = await check("test", { [client]: clean[client].replace("42", "43") }, [2]);
    assert.match(failed[2], /answer.*FAILED/);
  });

  test("enforce formatting and clippy", async t => {
    const { check, lib, client, clean } = await cargoFixture(t);
    const fmt = await check("format", { [lib]: "pub const ANSWER:i32=42;\n" }, [0]);
    assert.match(fmt[0], /library.*lib.rs/);
    const warning = clean[client].replace("library::ANSWER", "library::ANSWER + 0");
    const lint = await check("clippy", { [client]: warning }, [1]);
    assert.match(lint[1], /identity_op|identity-op/);
    const debt = await check("debt", { [client]: warning }, []);
    assert.ok(JSON.parse(debt[1]).technicalDebt > 0);
  });

  test("reject a stale lock and require a clean merge", async t => {
    const { check, clean } = await cargoFixture(t);
    const stale = await check("lock", { "Cargo.lock": clean["Cargo.lock"].replaceAll("1.0.0", "0.1.0") }, [1, 2]);
    assert.match(stale[2], /--locked/);
    await check("fixed", {}, [], "merge");
  });

  test("allow existing findings but reject unavailable deslop", async t => {
    const { profile, project, workspace, target, base, check, lib, clean } = await cargoFixture(t);
    const old = await check("old", { [lib]: "// line\n".repeat(2001) + clean[lib] }, []);
    assert.equal(JSON.parse(old[3]).allFindings[0].isNew, false);

    await check("installed", {}, []);
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      import { runRequiredChecks } from "./src/desktop/project-check-runner.ts";
      const result = await runRequiredChecks(...JSON.parse(process.argv[1]));
      console.log(JSON.stringify(result));
    `, JSON.stringify([profile, project, { ...target, stage: "review", token: base }])], {
      ...options, env: { ...process.env, HOME: workspace, USERPROFILE: workspace },
    });
    const { allowed, results }: Awaited<ReturnType<typeof runRequiredChecks>> = JSON.parse(stdout);
    console.log("missing", allowed, results.map(({ rule, outcome, exitCode, output }) =>
      [rule.name, outcome, exitCode, output]));
    assert.equal(allowed, false);
    assert.deepEqual(results.map(r => r.outcome), ["passed", "passed", "passed", "start-error"]);
    assert.match(results[3].output, /unavailable/);
    await check("restored", {}, []);
  });
});
