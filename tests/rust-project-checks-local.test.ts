import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fixture } from "./fixtures/integration.ts";
import { cliProjectChecks, projectChecks, readProjectChecks } from "../src/desktop/project-check-settings.ts";
import { reviewCheck } from "../src/desktop/project-check-runner.ts";
import { rustLint } from "../src/desktop/rust-lint.ts";
import { rustEnvironment } from "../src/desktop/local-rust.ts";

// Avoid starting the Git for Windows launcher for every snapshot command.
before(() => {
  if (process.platform === "win32") {
    const core = execFileSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }).trim();
    if (existsSync(join(core, "git.exe"))) {
      process.env.PATH = core + ";" + process.env.PATH;
    }
  }
});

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

test("submit probes only Rust rules selected by the current review snapshot", async t => {
  const { project, env, setup, cli } = fixture(t);
  writeFileSync(join(project, "old.rs"), "fn old() {}");
  const { id, worktree } = await setup(false);
  const profile = env.AI_TASKBOARD_CHECK_PROFILE;
  const mock = new URL("./fixtures/submission-probes.mjs", import.meta.url);
  Object.assign(env, { NODE_OPTIONS: "--import=" + mock.href });
  const log = join(env.TEMP, "probes");
  writeFileSync(log, "");
  const rule = {
    name: "tests", program: "cargo", args: ["test"], cwd: ".", patterns: ["**/*.rs"],
    stages: ["review"], mode: "required", seconds: 30,
  };
  const save = (version: number, patterns: string[]) => projectChecks(profile, () => project, project,
    { version, index: 0, rule: { ...rule, patterns } }, async () => true);
  await save(0, rule.patterns);
  const edit = { version: 1, rustImage: "repo:1" };
  const inspect = async () => "sha256:" + "1".repeat(64);
  const image = await cliProjectChecks(profile, project, "preview", edit, async () => false, inspect);
  assert.ok(image && "token" in image);
  await projectChecks(profile, () => project, project, { ...edit, token: image.token }, async () => true, inspect);
  const preview = async (matches: boolean) => {
    const snapshot = await cli(["preview", id, "--compact"]);
    const state = await cli(["project-checks", "show"], { paths: snapshot.paths });
    assert.equal(state.plan.applicable.length, Number(matches));
    if (!matches) {
      assert.equal(state.plan.skipped[0].reason, "no-match");
    }
    return snapshot.token;
  };
  const submit = (token: string, failure?: string) => cli(["submit", id], {
    token, message: "docs: update notes", summary: "Updated", checks: ["Checked"], paths: ["notes.md"],
  }, failure);
  const notes = join(worktree, "notes.md");
  for (const content of ["first", "second"]) {
    writeFileSync(notes, content);
    const result = await submit(await preview(false));
    assert.equal(result.status, "review");
    assert.equal(readFileSync(log, "utf8"), "");
    await cli(["request-changes", id], { actor: "user", revision: result.revision, reason: "More notes" });
  }
  const blocked = async () => {
    const error = await submit(await preview(true), "CHECKS_REQUIRED");
    assert.match(error.message, /Cannot inspect local check image/);
    assert.equal(readFileSync(log, "utf8"), "docker context\ndocker version\ndocker image\n");
    writeFileSync(log, "");
  };
  writeFileSync(notes, "third");
  const stale = await preview(false);
  const source = join(worktree, "old.rs");
  writeFileSync(source, "fn changed() {}");
  await submit(stale, "STALE_SNAPSHOT");
  assert.equal(readFileSync(log, "utf8"), "");
  await blocked();
  writeFileSync(source, "fn old() {}");
  renameSync(source, join(worktree, "renamed.md"));
  await blocked();
  unlinkSync(join(worktree, "renamed.md"));
  await blocked();
  writeFileSync(source, "fn old() {}");
  const before = await preview(false);
  await save(2, ["**/*.md"]);
  await submit(before, "STALE_SNAPSHOT");
  assert.equal(readFileSync(log, "utf8"), "");
  await blocked();
});

if (process.platform === "win32") {
  test("WSL probe retries only transient faults and releases each process and timer", async t => {
    const mock = new URL("./fixtures/local-rust.mjs?probe", import.meta.url);
    const { restore, probes } = await import(mock.href);
    t.after(restore);
    const original = process.env.TEST_WSL_FAULT;
    t.after(() => {
      if (original === undefined) {
        delete process.env.TEST_WSL_FAULT;
      } else {
        process.env.TEST_WSL_FAULT = original;
      }
    });
    const schedule = globalThis.setTimeout;
    const timer = t.mock.method(globalThis, "setTimeout", (fn: () => void, ms: number) =>
      schedule(fn, ms === 30_000 && process.env.TEST_WSL_FAULT === "hang" ? 100 : ms));
    const timers = () => process.getActiveResourcesInfo().filter(name => name === "Timeout").length;
    const before = timers();
    const probe = () => rustEnvironment("WSL Arch");
    process.env.TEST_WSL_FAULT = "spawn";
    await assert.rejects(probe(), /Could not start wsl.exe/);
    assert.equal(probes.length, 1);
    for (const fault of ["service", "hang", "once", "once"]) {
      const start = performance.now();
      const count = probes.length;
      process.env.TEST_WSL_FAULT = fault;
      if (fault === "once") {
        assert.equal((await probe()).versions.rustc, "1.92");
      } else {
        await assert.rejects(probe(), error => {
          assert.match(String(error), fault === "hang" ? /timed out/ : /WSL service/);
          assert.doesNotMatch(String(error), /private-data|rustc|Python/);
          return true;
        });
      }
      assert.ok(performance.now() - start >= 950);
      assert.equal(probes.length, count + 2);
      await nextTurn();
      assert.equal(timers(), before);
      probes.slice(count).forEach((ref: WeakRef<ChildProcess>) => {
        const child = ref.deref();
        if (child) {
          assert.ok(child.exitCode !== null || child.signalCode !== null);
        }
      });
    }
    if (global.gc) {
      // The mock records callbacks that close over the process being measured.
      timer.mock.resetCalls();
      await nextTurn();
      global.gc();
      await nextTurn();
      global.gc();
      assert.deepEqual(probes.flatMap((ref: WeakRef<object>, i: number) => ref.deref() ? [i] : []), []);
    }
  });

  test("Clippy skips the baseline when the target advances during the WSL run", async t => {
    const { project, env, git, setup, cli } = fixture(t);
    const { id, submit } = await setup();
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    const mock = new URL("./fixtures/local-rust.mjs?clippy", import.meta.url);
    Object.assign(env, { NODE_OPTIONS: "--import=" + mock.href });
    const { restore } = await import(mock.href);
    t.after(restore);
    const rule = {
      name: "lint", program: "cargo", args: ["clippy", "--", "-D", "warnings"],
      cwd: ".", patterns: [], stages: ["merge"], mode: "required", seconds: 30,
    };
    await projectChecks(profile, () => project, project, { version: 0, index: 0, rule }, async () => true);
    const edit = { version: 1, trustedRustWsl: "Arch" };
    const plan = await cliProjectChecks(profile, project, "preview", edit, async () => assert.fail());
    assert.ok(plan && "token" in plan);
    await cliProjectChecks(profile, project, "apply", { ...edit, token: plan.token }, async () => true);
    const task = await submit();
    const input = { revision: task.revision, targetHead: git("rev-parse", "HEAD"), actor: "user" };
    const runs = () => readFileSync(join(env.TEMP, "clippy-runs"), "utf8").trim().split("\n");
    Object.assign(env, { TEST_ADVANCE_TARGET: project });
    await cli(["accept", id], input, "TARGET_CHANGED");
    assert.deepEqual(runs(), ["Windows", "Windows", "WSL"]);
    assert.equal((await cli(["show", id])).status, "review");

    Object.assign(env, { TEST_ADVANCE_TARGET: "" });
    input.targetHead = git("rev-parse", "HEAD");
    assert.equal((await cli(["accept", id], input)).status, "done");
    assert.deepEqual(runs().slice(3), ["Windows", "Windows", "WSL", "WSL"]);
    assert.equal(existsSync(join(env.TEMP, "docker-called")), false);
  });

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
    Object.assign(env, { TEST_WSL_MISSING: "", TEST_WSL_EXIT: "1", TEST_WSL_FAULT: "once" });
    const failed = await preview();
    assert.equal(readFileSync(join(root, "runs"), "utf8").trim().split("\n").length, 2);
    assert.equal(failed.checks[1].data.revision.tree, failed.tree);
    Object.assign(env, { TEST_WSL_FAULT: "" });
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
