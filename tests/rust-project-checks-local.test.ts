import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixture } from "./fixtures/integration.ts";
import { cliProjectChecks, projectChecks, readProjectChecks } from "../src/desktop/project-check-settings.ts";
import { reviewCheck } from "../src/desktop/project-check-runner.ts";
import { rustLint } from "../src/desktop/rust-lint.ts";

test("Clippy counts only snapshot targets even with a registry dependency", t => {
  const { project } = fixture(t);
  writeFileSync(join(project, "Cargo.toml"), '[package]\nname = "app"\n');
  writeFileSync(join(project, "main.rs"), "fn main() {}");
  const input = String.raw`
import json, os, pathlib, subprocess, sys
root = pathlib.Path.cwd()
names = ["Cargo.toml", "main.rs"]
base = {}
sys.argv = ["-", ".", "cargo", "clippy", "--", "-D", "warnings"]
def artifact(folder):
    return dict(reason="compiler-artifact", manifest_path=str(folder / "Cargo.toml"),
                target=dict(name="app", kind=["bin"], src_path=str(folder / "main.rs")),
                profile=dict(test=False), features=[], filenames=[])
events = [artifact(root.parent / "registry" / "dep")]
if os.environ["WITH_PROJECT"] == "yes":
    events.append(artifact(root))
events.append(dict(reason="build-finished", success=True))
def run(args, **kwargs):
    if args[0] == "rustc":
        output = "host: x86_64-pc-windows-msvc" if "-vV" in args else 'target_os="windows"'
    else:
        output = "\n".join(map(json.dumps, events))
    return subprocess.CompletedProcess(args, 0, output, "")
subprocess.run = run
` + rustLint;
  for (const withProject of [true, false]) {
    const result = spawnSync(process.platform === "win32" ? "python.exe" : "python3", ["-I", "-"], {
      input, cwd: project, windowsHide: true, encoding: "utf8",
      env: { ...process.env, WITH_PROJECT: withProject ? "yes" : "no" },
    });
    assert.equal(result.status, withProject ? 0 : 1, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.complete, withProject);
    if (!withProject) {
      assert.equal(report.unavailable, "No compiled targets");
    }
  }
});

test("trusted Rust needs explicit consent and a distribution name", async t => {
  const { project, env } = fixture(t);
  const profile = env.AI_TASKBOARD_CHECK_PROFILE;
  for (const trustedRustWsl of ["", " Arch", "--exec", "Arch/../bad", "Arch\n", 1]) {
    await assert.rejects(cliProjectChecks(profile, project, "preview", { version: 0, trustedRustWsl },
      async () => assert.fail()), { code: "INVALID_INPUT" });
  }
  if (process.platform !== "win32") {
    await assert.rejects(cliProjectChecks(profile, project, "preview", { version: 0, trustedRustWsl: "Arch" },
      async () => assert.fail()), /require Windows/);
  }
  assert.equal(readProjectChecks(profile, project).version, 0);
});

if (process.platform === "win32") {
  test("Windows and Arch WSL independently gate preview, submission and acceptance", async t => {
    const { project, env, git, setup, cli } = fixture(t);
    const { id, worktree } = await setup(false);
    const root = env.TEMP;
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    const mock = new URL("./fixtures/local-rust.mjs", import.meta.url);
    Object.assign(env, { NODE_OPTIONS: "--import=" + mock.href });
    const { restore } = await import(mock.href);
    t.after(restore);
    const rule = {
      name: "tests", program: "cargo", args: ["test"], cwd: ".", patterns: ["**/*.rs"],
      stages: ["review", "merge"], mode: "required", seconds: 30,
    };
    await projectChecks(profile, () => project, project, { version: 0, index: 0, rule }, async () => true);
    const edit = { version: 1, trustedRustWsl: "Arch" };
    const plan = await cliProjectChecks(profile, project, "preview", edit, async () => assert.fail());
    assert.ok(plan && "token" in plan);
    const input = { ...edit, token: plan.token };
    await cliProjectChecks(profile, project, "apply", input, async detail => {
      assert.match(detail, /network access/);
      return false;
    });
    assert.equal(readProjectChecks(profile, project).version, 1);
    await cliProjectChecks(profile, project, "apply", input, async () => true);
    assert.equal(readProjectChecks(profile, worktree).trustedRustWsl, undefined);
    await assert.rejects(projectChecks(profile, () => project, project, {
      version: 2, index: 1, rule: { ...rule, program: "python", name: "python" },
    }, async () => true), /container-only/);
    const state = await cliProjectChecks(profile, project, "show", { paths: ["main.rs"] }, async () => false);
    assert.ok(state && "plan" in state);
    assert.deepEqual(state.plan?.applicable.map(rule => rule.name), ["tests [Windows]", "tests [WSL Arch]"]);
    writeFileSync(join(worktree, "main.rs"), "fn snapshot() {}");
    const preview = () => cli(["preview", id, "--compact"], { runChecks: true });
    const submit = (token: string, failure?: string) => cli(["submit", id], {
      token, message: "fix: test Rust", summary: "Updated", checks: ["Checked"],
    }, failure);
    Object.assign(env, { TEST_WSL_MISSING: "1" });
    const unavailable = await preview();
    assert.match(unavailable.checks[0].data.output, /rustc.*WSL Arch/);
    assert.equal(existsSync(join(root, "runs")), false);
    await submit(unavailable.token, "CHECKS_REQUIRED");
    Object.assign(env, { TEST_WSL_MISSING: "", TEST_WSL_EXIT: "1" });
    const failed = await preview();
    assert.equal(failed.checks[0].data.outcome, "passed");
    assert.equal(failed.checks[1].data.outcome, "failed");
    await submit(failed.token, "CHECKS_REQUIRED");
    Object.assign(env, { TEST_WSL_EXIT: "0", TEST_WSL_VERSION: "1.93" });
    const ready = await preview();
    const [windows, arch] = ready.checks;
    assert.equal(windows.data.runId, failed.checks[0].data.runId);
    assert.equal(arch.data.environment.versions.rustc, "1.93");
    assert.equal(arch.data.revision.tree, ready.tree);
    assert.equal(arch.data.outcome, "passed");
    let previous = ready;
    for (const change of [{ RUSTFLAGS: "--cfg changed_flags" }, { CARGO_BUILD_TARGET: "wasm32-unknown-unknown" }]) {
      Object.assign(env, change);
      await submit(previous.token, "CHECKS_REQUIRED");
      const changed = await preview();
      for (const [i, check] of previous.checks.entries()) {
        const prior = check.data;
        const current = changed.checks[i].data;
        assert.equal(current.environment.versions.rustc, prior.environment.versions.rustc);
        assert.notEqual(current.environment.versions.buildEnvironment, prior.environment.versions.buildEnvironment);
        assert.notEqual(current.runId, prior.runId);
        assert.doesNotMatch(JSON.stringify(current.environment), /changed_flags|wasm32/);
      }
      previous = changed;
    }
    Object.assign(env, { TEST_WSL_VERSION: "1.94" });
    await submit(previous.token, "CHECKS_REQUIRED");
    const task = await submit((await preview()).token);
    assert.equal(task.status, "review");
    assert.equal(task.result.boardChecks.length, 2);
    assert.equal(reviewCheck(profile, project, id, { runId: windows.data.runId }).ok, true);
    const accept = { revision: task.revision, targetHead: git("rev-parse", "HEAD"), actor: "user" };
    Object.assign(env, { TEST_WSL_MISSING: "1" });
    await cli(["accept", id], accept, "CHECKS_REQUIRED");
    Object.assign(env, { TEST_WSL_MISSING: "" });
    assert.equal((await cli(["accept", id], accept)).status, "done");
    const reset = { version: 2, trustedRustWsl: null };
    const resetPlan = await cliProjectChecks(profile, project, "preview", reset, async () => assert.fail());
    assert.ok(resetPlan && "token" in resetPlan);
    await cliProjectChecks(profile, project, "apply", { ...reset, token: resetPlan.token }, async () => true);
    assert.deepEqual(readProjectChecks(profile, project), { version: 3, rules: [rule] });
    assert.equal(existsSync(join(root, "docker-called")), false);
    for (const cwd of readFileSync(join(root, "runs"), "utf8").trim().split("\n")) {
      assert.equal(existsSync(cwd), false);
    }
  });
}
