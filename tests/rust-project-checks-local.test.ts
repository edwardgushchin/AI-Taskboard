import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fixture } from "./fixtures/integration.ts";
import { cliProjectChecks, executionSettings, projectChecks, readProjectChecks } from "../src/desktop/project-check-settings.ts";
import { integrationCheck, reviewCheck } from "../src/desktop/project-check-runner.ts";
import { rustLint } from "../src/desktop/rust-lint.ts";
import { rustEnvironment, wslSnapshot } from "../src/desktop/local-rust.ts";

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

if (process.platform === "win32" && process.env.TEST_REAL_ARCHLINUX === "1") {
  test("real Rust gates submission and merge with private WSL temp files", async t => {
    const { project, env, git, setup, cli } = fixture(t);
    const { id, worktree } = await setup(false);
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    const mock = new URL("./fixtures/local-rust.mjs?real", import.meta.url);
    Object.assign(env, {
      NODE_OPTIONS: "--import=" + mock.href,
      WSLENV: "TMPDIR",
      TMPDIR: "/dev/full",
    });
    const { restore } = await import(mock.href);
    t.after(restore);
    const rule = {
      name: "tests", program: "cargo", cwd: ".", patterns: ["**/*.rs"],
      args: ["test", "--config", "profile.test.debug=0", "--jobs", "2", "--locked", "--offline", "--workspace"],
      stages: ["review", "merge"], mode: "required", seconds: 90,
    };
    await projectChecks(profile, () => project, project, { version: 0, index: 0, rule }, async () => true);
    const edit = { version: 1, trustedRustWsl: "archlinux" };
    const plan = await cliProjectChecks(profile, project, "preview", edit, async () => assert.fail());
    assert.ok(plan && "token" in plan);
    await cliProjectChecks(profile, project, "apply", { ...edit, token: plan.token }, async () => true);
    const manifest = '[package]\nname = "trial"\nversion = "0.1.0"\nedition = "2021"\n';
    writeFileSync(join(worktree, "Cargo.toml"), manifest + '[lib]\npath = "main.rs"\n');
    writeFileSync(join(worktree, "Cargo.lock"), 'version = 4\n[[package]]\nname = "trial"\nversion = "0.1.0"\n');
    const preview = async (body: string) => {
      writeFileSync(join(worktree, "main.rs"), `
#[test]
fn temporary_file() {
    let tmp = std::env::temp_dir();
    #[cfg(target_os = "linux")]
    {
        assert!(tmp.starts_with("/var/tmp"));
        assert!(!tmp.starts_with(std::env::current_dir().unwrap()));
        assert_eq!(tmp.to_str().unwrap(), env!("TMPDIR"));
        ${body}
    }
    std::fs::write(tmp.join(format!("order-arms-{}", std::process::id())), "ok").unwrap();
}
`);
      const result = await cli(["preview", id, "--compact"], { runChecks: true });
      assert.equal(result.checks.length, 2);
      const [windows, linux] = result.checks;
      assert.equal(windows.data.outcome, "passed", windows.data.output);
      return { token: result.token, wsl: linux.data };
    };
    const submit = (token: string, failure?: string) => cli(["submit", id], {
      token, message: "test: exercise Rust", summary: "Updated", checks: ["Checked"],
    }, failure);
    const full = await preview(`println!("{}", "x".repeat(70000));
        std::fs::write("/dev/full", "x").unwrap();`);
    assert.equal(full.wsl.exitCode, 101, full.wsl.output);
    assert.equal(full.wsl.truncated, true);
    assert.match(full.wsl.output, /StorageFull/);
    assert.match(full.wsl.resourceHint, /StorageFull/);
    await submit(full.token, "CHECKS_REQUIRED");
    const failed = await preview("assert_eq!(1, 2);");
    assert.match(failed.wsl.output, /assertion/);
    assert.equal(failed.wsl.resourceHint, undefined);
    const ready = await preview(`assert_eq!(tmp.file_name().unwrap(), "tmp");
        if include_str!("local") == "full" {
            std::fs::write("/dev/full", "x").unwrap();
        }`);
    assert.equal(ready.wsl.outcome, "passed", ready.wsl.output);
    assert.equal(ready.wsl.environment.versions.buildEnvironment, full.wsl.environment.versions.buildEnvironment);
    const repeated = await cli(["preview", id, "--compact"], { runChecks: true });
    assert.equal(repeated.token, ready.token);
    assert.equal(repeated.checks[1].data.runId, ready.wsl.runId, ready.wsl.output);
    const task = await submit(ready.token);
    assert.equal(task.result.boardChecks.length, 2);
    writeFileSync(join(project, "local"), "full");
    git("commit", "-m", "test: exhaust storage at merge", "--", "local");
    const accept = { revision: task.revision, targetHead: git("rev-parse", "HEAD"), actor: "user" };
    const error = await cli(["accept", id], accept, "INTEGRATION_CHECK_FAILED");
    assert.equal(error.details.platform, "WSL archlinux");
    assert.equal(error.details.exitCode, 101);
    assert.match(error.details.output, /StorageFull/);
    assert.equal(git("rev-parse", "HEAD"), accept.targetHead);
    assert.equal((await cli(["show", id])).status, "review");
    writeFileSync(join(project, "local"), "clean");
    git("commit", "-m", "test: restore storage", "--", "local");
    accept.targetHead = git("rev-parse", "HEAD");
    assert.equal((await cli(["accept", id], accept)).status, "done");
    assert.equal(existsSync(join(env.TEMP, "docker-called")), false);
  });
}

if (process.platform === "linux" || (process.platform === "win32" && process.env.TEST_REAL_ARCHLINUX === "1")) {
  test("parallel WSL supervisors release only their own temp files and process groups", () => {
    const worker = String.raw`
import os, pathlib, subprocess, sys, tempfile, time
tmp = pathlib.Path(tempfile.gettempdir())
assert tmp == pathlib.Path.cwd() / "tmp"
assert tmp.parent.parent == pathlib.Path("/var/tmp")
assert all(os.environ[key] == str(tmp) for key in ("TMPDIR", "TMP", "TEMP"))
(tmp / "same-name").write_text("local")
child = subprocess.Popen(["sleep", "30"])
print(tmp, child.pid, flush=True)
for _ in range(200):
    if (tmp / "finish").exists():
        sys.exit(int(sys.argv[1]))
    time.sleep(0.05)
sys.exit(2)
`;
    const harness = String.raw`
import os, select, subprocess, sys, tempfile, time
from pathlib import Path
def launch(control, code, program):
    control.mkdir()
    return subprocess.Popen([sys.executable, "-c", sys.argv[1], sys.argv[2], str(code), program],
                            cwd=control, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

def running(proc):
    path, pid = proc.stdout.readline().split()
    return proc, Path(path), pid

def finish(run, expected):
    proc, tmp, pid = run
    if expected != 127:
        (tmp / "finish").touch()
    assert proc.wait(timeout=15) == expected
    assert not tmp.parent.exists()
    for _ in range(100):
        stat = Path("/proc", pid, "stat")
        try:
            if stat.read_text().split()[2] == "Z":
                return
        except FileNotFoundError:
            return
        time.sleep(0.02)
    raise AssertionError(pid)

with tempfile.TemporaryDirectory(dir="/var/tmp") as root:
    base = Path(root)
    foreign = base / "same-name"
    foreign.write_text("untouched")
    os.environ.update(TMPDIR="/dev/full", TMP=root, TEMP=root)
    for index, code in enumerate([0, 101, 127, 0]):
        control = base / str(index)
        first = running(launch(control, code, "rust-architecture"))
        other = running(launch(base / ("other" + str(index)), 0, "rust-architecture"))
        assert first[1] != other[1]
        if code == 127:
            first[0].stdin.close()
        finish(first, code)
        assert (other[1] / "same-name").read_text() == "local"
        finish(other, 0)
        assert foreign.read_text() == "untouched"

    for index, code in enumerate([101, 127, 0]):
        holder = launch(base / f"active{index}", code, "cargo")
        # Independent checks can already be ahead of this group.
        assert holder.stdout.read(1) in ("+", "W")
        first = running(holder)
        queued = launch(base / f"queued{index}", 0, "cargo")
        cancelled = launch(base / f"cancelled{index}", 0, "cargo")
        assert not select.select([queued.stdout, cancelled.stdout], [], [], 0.5)[0]
        cancelled.stdin.close()
        assert cancelled.wait(timeout=3) == 127
        assert cancelled.stdout.read() == ""
        if code == 127:
            holder.stdin.close()
        finish(first, code)
        assert queued.stdout.read(1) == "W"
        finish(running(queued), 0)
`;
    const args = ["-I", "-c", harness, wslSnapshot, worker];
    if (process.platform === "win32") {
      execFileSync("wsl.exe", ["-d", "archlinux", "--exec", "python3", ...args], { windowsHide: true });
    } else {
      execFileSync("python3", args);
    }
  });
}

if (process.platform === "win32") {
  test("WSL exit during snapshot validation releases the cache for the same request", { timeout: 60000 }, async t => {
    const { project, env, git, cli } = fixture(t);
    git("init", "-b", "main");
    writeFileSync(join(project, "main.rs"), "fn snapshot() {}");
    git("add", "main.rs");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "initial");
    await cli(["init"]);
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    const mock = new URL("./fixtures/local-rust.mjs?early", import.meta.url);
    const { restore, earlyExit } = await import(mock.href);
    t.after(restore);
    const rule = {
      name: "tests", program: "cargo", args: ["test"], cwd: ".", patterns: [],
      stages: ["merge"], mode: "required", seconds: 5,
    };
    await projectChecks(profile, () => project, project, { version: 0, index: 0, rule }, async () => true);
    const edit = { version: 1, trustedRustWsl: "Arch" };
    const plan = await cliProjectChecks(profile, project, "preview", edit, async () => assert.fail());
    assert.ok(plan && "token" in plan);
    await cliProjectChecks(profile, project, "apply", { ...edit, token: plan.token }, async () => true);
    const settings = executionSettings(readProjectChecks(profile, project));
    const head = git("rev-parse", "HEAD");
    const snapshot = {
      taskId: "T-0001", stage: "merge" as const, head, targetHead: head,
      tree: git("rev-parse", "HEAD^{tree}"), paths: ["main.rs"],
    };
    let validations = 0;
    const check = () => integrationCheck(profile, project, snapshot, settings.rules[1], settings.version,
      "independent", async () => {
        validations++;
        if (validations === 2) {
          assert.equal(await earlyExit.promise, 1);
        }
      });
    const failed = await check();
    assert.equal(validations, 2);
    assert.equal(failed.outcome, "start-error");
    assert.match(failed.output, /cannot create WSL scratch directory/);
    const retry = await check();
    assert.equal(retry.outcome, "passed", retry.output);
  });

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
    Object.assign(env, { TEST_CHANGE_WHILE_WAITING: join(worktree, "main.rs") });
    const stale = await preview();
    assert.equal(stale.checks[1].data.outcome, "start-error");
    assert.match(stale.checks[1].data.output, /preview changed while waiting/);
    const last = await cli(["check-log", id, "last-error"]);
    assert.equal(last.stage, "review");
    assert.equal(last.runId, stale.checks[1].data.runId);
    assert.equal(last.output, stale.checks[1].data.output);
    await submit(stale.token, "STALE_SNAPSHOT");
    writeFileSync(join(worktree, "main.rs"), "fn snapshot() {}");
    Object.assign(env, { TEST_CHANGE_WHILE_WAITING: "" });
    Object.assign(env, { TEST_WSL_EXIT: "0", TEST_WSL_VERSION: "1.93" });
    const ready = await preview();
    const [windows, arch] = ready.checks;
    assert.deepEqual(await cli(["check-log", id, last.runId]), last);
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
      if (cwd !== root) {
        assert.equal(existsSync(cwd), false);
      }
    }
  });
}
