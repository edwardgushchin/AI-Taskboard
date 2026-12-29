import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createServer } from "node:net";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { projectChecks, checkSettingsKey } from "../src/desktop/project-check-settings.ts";
import {
  compareCheckSnapshots, localDocker, previewChecks, reviewCheck, readProjectCheck, recoverProjectChecks, runProjectCheck,
} from "../src/desktop/project-check-runner.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";

const options = { windowsHide: true, encoding: "utf8" } as const;
const entry = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const literal = "two words ; $(touch bad) & | %PATH%";
const script = String.raw`
import os, pathlib, sys, subprocess, time
from pathlib import Path
assert sys.argv[1] == "two words ; $(touch bad) & | %PATH%"
assert "CHECK_SENTINEL" not in os.environ
assert os.getuid() != 0
assert {p.parent.name for p in Path("/sys/class/net").glob("*/flags") if int(p.read_text(), 16) & 1} == {"lo"}
assert not Path("/var/run/docker.sock").exists()
assert not Path("../.git").exists()
assert not Path("../.tasks").exists()
assert not Path("bad").exists()
for external in sys.argv[2:]:
    external = "/" + external.lstrip("/").replace(chr(92), "/")
    assert not Path(external).exists()
    try:
        Path(external).write_text("overwrite")
    except OSError:
        continue
    raise AssertionError(external)
Path("report.json").write_text('{"outcome":"passed"}')
print(Path("source").read_text(), Path("new file").read_text(), flush=True)
print("token=hidden", flush=True)
subprocess.Popen(["sleep", "90"])
`.trim();

async function withRemoteContext(root: string, action: () => Promise<void>) {
  let connections = 0;
  const server = createServer(socket => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const original = process.env;
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const host = "tcp://127.0.0.1:" + address.port;
    const config = mkdtempSync(join(root, "docker-config-"));
    process.env = { ...original, DOCKER_CONFIG: config };
    delete process.env.DOCKER_CONTEXT;
    delete process.env.DOCKER_HOST;
    execFileSync("docker", ["context", "create", "remote", "--docker", "host=" + host], options);
    process.env.DOCKER_CONTEXT = "remote";
    await action();
    delete process.env.DOCKER_CONTEXT;
    process.env.DOCKER_HOST = host;
    await assert.rejects(localDocker(), /Remote contexts/);
    assert.equal(connections, 0);
  } finally {
    process.env = original;
    server.close();
  }
}

async function openProjectTab(profile: string, project: string) {
  const source = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
  const code = source.slice(source.indexOf("function bind(state:"), source.indexOf("function observeBoardTasks("));
  const noop = () => {};
  let recovery: Promise<void> | undefined;
  const bind = runInNewContext(stripTypeScriptTypes(code) + "\nbind", {
    app: { getPath: () => profile },
    subscriptions: new Map(),
    subscribe: () => ({ tabs: new Set(), board: { project } }),
    unbind: noop,
    observeBoardNotices: noop,
    rememberBoard: noop,
    scheduleAutoReview: noop,
    recoverProjectChecks: (dir: string, path: string) => {
      recovery = recoverProjectChecks(dir, path);
      return recovery;
    },
  });
  bind({}, { project });
  assert.ok(recovery, "opening the project should trigger recovery");
  await recovery;
}

test("StellarDown tree prefixes distinguish a mismatch from incomplete evidence", () => {
  // Synthetic suffixes stand in for the unknown parts of the object IDs.
  const review = {
    stage: "review" as const, taskId: "T-0497", token: "preview", tree: "3abddfc1".padEnd(40, "0"),
    head: "", targetHead: "", paths: [],
  };
  const merge = {
    stage: "merge" as const, taskId: review.taskId, tree: "755f09ca".padEnd(40, "0"),
    head: "", targetHead: "", paths: [],
  };
  assert.equal(compareCheckSnapshots(review, merge), "different-tree");
  const same = { taskId: "T-0507", tree: "e2781d90".padEnd(40, "0") };
  assert.equal(compareCheckSnapshots({ ...review, ...same }, { ...merge, ...same }), "incomplete-inputs");
});

test("board runs immutable preview and merge in a private Linux container", async t => {
  let docker;
  try {
    docker = await localDocker();
    await docker.command("image", "inspect", "python:3.12-slim");
  } catch {
    return t.skip("Requires local Linux Docker Engine and python:3.12-slim");
  }
  const root = mkdtempSync(join(tmpdir(), "check runner "));
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    assert.ok(!existsSync(root));
  });
  const project = join(root, "project");
  const profile = join(root, "profile");
  mkdirSync(project);
  mkdirSync(profile);
  const previousProfile = process.env.AI_TASKBOARD_CHECK_PROFILE;
  process.env.AI_TASKBOARD_CHECK_PROFILE = profile;
  t.after(() => {
    if (previousProfile === undefined) {
      delete process.env.AI_TASKBOARD_CHECK_PROFILE;
    } else {
      process.env.AI_TASKBOARD_CHECK_PROFILE = previousProfile;
    }
  });
  const git = (...args: string[]) => execFileSync("git", args, { ...options, cwd: project }).trim();
  function cli(args: string[], input?: unknown) {
    const response = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", entry, "--project", project, "--json", ...args,
      ...(input ? ["--stdin"] : [])], { ...options, cwd: project, input: JSON.stringify(input) });
    return JSON.parse(response).data;
  }
  git("init", "-b", "main");
  git("config", "user.name", "Tests");
  git("config", "user.email", "test@example.invalid");
  const folder = "dir space";
  const source = join(folder, "source");
  mkdirSync(join(project, folder));
  writeFileSync(join(project, source), "HEAD");
  git("add", ".");
  git("commit", "-m", "initial");
  cli(["init"]);
  const { id } = cli(["create"], plannedDraft({ title: "Check preview" }));
  confirmFixtureDraft(project, id);
  cli(["approve", id]);
  const { worktree } = cli(["start", id, "--compact"]);
  const edit = join(worktree, source);
  const added = join(worktree, folder, "new file");
  writeFileSync(edit, "PREVIEW");
  writeFileSync(added, "NEW");
  const preview = { ...cli(["preview", id, "--compact"]), stage: "review", taskId: id };
  assert.ok(preview.paths.includes(folder + "/new file"));

  const marker = join(root, "external");
  writeFileSync(marker, "safe");
  const rules = join(profile, "project-checks", checkSettingsKey(project) + ".json");
  let version = 0;
  async function save(code: string, seconds = 15, program = "python") {
    const rule = {
      name: "test", mode: "required", stages: ["review", "merge"], cwd: folder,
      program, args: ["-c", "exec(" + JSON.stringify(script + "\n" + code) + ")", literal, marker, edit, rules], seconds, patterns: [],
    };
    await projectChecks(profile, () => project, project, { index: 0, version, rule }, async () => true);
    version++;
  }
  const run = (signal?: AbortSignal) => runProjectCheck(profile, project, preview, "test", signal);
  const before = () => [git("rev-parse", "HEAD"), git("write-tree"), git("-C", worktree, "rev-parse", "HEAD"),
    git("-C", worktree, "write-tree"), ...[edit, added, marker, rules].map(path => readFileSync(path, "utf8"))];
  await save("print('x' * 4000000)");
  await withRemoteContext(root, async () => {
    const refused = await run();
    assert.equal(refused.outcome, "start-error");
    assert.match(refused.output, /Remote contexts/);
    assert.equal(refused.environment.image, "");
    assert.equal(refused.exitCode, null);
  });
  t.diagnostic("remote context and DOCKER_HOST rejected, zero connections");
  Object.assign(preview, cli(["preview", id, "--compact"]));
  const check = previewChecks(profile, project, id);
  const listing = await check({});
  assert.deepEqual(listing, { ok: true, data: { token: preview.token, tree: preview.tree, names: ["test"] } });
  writeFileSync(edit, "LATER");
  writeFileSync(added, "CHANGED");
  const state = before();
  const previous = process.env.CHECK_SENTINEL;
  process.env.CHECK_SENTINEL = "unavailable";
  t.after(() => {
    if (previous === undefined) {
      delete process.env.CHECK_SENTINEL;
    } else {
      process.env.CHECK_SENTINEL = previous;
    }
  });
  let beats = 0;
  const timer = setInterval(() => beats++, 10);
  const request = { name: "test", token: preview.token };
  const [reply, second] = await Promise.all([check(request), check(request)]).finally(() => clearInterval(timer));
  assert.deepEqual(reply, second);
  assert.ok(reply.ok && "runId" in reply.data);
  const { runId } = reply.data;
  const first = readProjectCheck(profile, project, runId);
  assert.deepEqual(reply, reviewCheck(profile, project, id, { runId }));
  assert.equal(reviewCheck(profile, project, "another-task", { runId }).ok, false);
  assert.equal((await check({ ...request, token: "wrong" })).ok, false);
  assert.equal(first.outcome, "passed", first.output.slice(0, 500));
  assert.ok(beats > 10);
  assert.ok(first.truncated && first.output.length <= 65536);
  assert.match(first.output, /^PREVIEW NEW\s+token=\[redacted\]/);
  assert.equal(first.sha256, createHash("sha256").update(first.output).digest("hex"));
  assert.deepEqual(first, readProjectCheck(profile, project, first.id));
  assert.equal(cli(["show", id, "--compact"]).status, "in_progress");
  assert.deepEqual(state, before());
  assert.equal(git("show", "HEAD:dir space/source"), "HEAD");
  t.diagnostic(JSON.stringify({ head: preview.head, preview: preview.tree, output: first.output.slice(0, 29),
    beats, sha256: first.sha256, environment: first.environment, duration: first.durationMs }));

  const commit = git("commit-tree", preview.tree, "-p", preview.head, "-m", "candidate");
  const blob = git("hash-object", "-w", edit);
  const index = join(root, "other-index");
  const other = (...args: string[]) => execFileSync("git", args, {
    ...options, cwd: project, env: { ...process.env, GIT_INDEX_FILE: index },
  }).trim();
  other("read-tree", commit);
  other("update-index", "--cacheinfo", "100644", blob, folder + "/source");
  const targetHead = git("commit-tree", other("write-tree"), "-p", commit, "-m", "target");
  const tree = git("merge-tree", "--write-tree", targetHead, commit);
  await save("sys.exit(0)");
  const merged = await runProjectCheck(profile, project, {
    taskId: id, stage: "merge", tree, head: commit, targetHead, paths: preview.paths,
  }, "test");
  assert.equal(merged.outcome, "passed", merged.output);
  assert.match(merged.output, /^LATER NEW/);
  t.diagnostic(JSON.stringify({ commit, targetHead, tree, output: merged.output }));
  other("update-index", "--add", "--cacheinfo", "120000", blob, "link");
  const unsafe = await runProjectCheck(profile, project, { ...preview, tree: other("write-tree") }, "test");
  assert.match(unsafe.output, /Unsupported link/);
  assert.equal(unsafe.outcome, "start-error");
  await assert.rejects(projectChecks(profile, () => project, project, {
    version, index: 0, rule: { ...first.rule, cwd: "../outside" },
  }, async () => true));

  await save("", 10, "missing-executable");
  assert.equal((await run()).outcome, "start-error");
  const containers = () => execFileSync("docker", [
    "--host", docker.endpoint, "ps", "-a", "--filter", "name=taskboard-",
    "--filter", "ancestor=" + first.environment.image, "--format", "{{.Names}}",
  ], options);
  const initial = containers();
  const reportDir = join(profile, "check-results", checkSettingsKey(project));
  const resources = () => process.getActiveResourcesInfo().filter(type => /Process|Timeout|PipeWrap/.test(type)).sort();
  await new Promise(resolve => setTimeout(resolve, 50));
  const baseline = resources();
  assert.ok(!baseline.includes("ProcessWrap"));
  for (let i = 0; i < 3; i++) {
    await save("sys.exit(1)");
    const failed = await run();
    assert.equal(failed.outcome, "failed");
    assert.equal(failed.exitCode, 1);
    assert.match(failed.output, /^PREVIEW NEW/);
    await save("time.sleep(90)", 2);
    const timeout = await run();
    assert.equal(timeout.outcome, "timeout");
    assert.match(timeout.output, /^PREVIEW NEW/);
    await save('Path("/tmp/ready").touch()\ntime.sleep(90)');
    const abort = new AbortController();
    const running = run(abort.signal);
    // Docker startup can take longer than the old delay. Cancel after the fixture flushed its output.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 250));
      const marker = readdirSync(reportDir).find(name => name.endsWith(".json.pending"));
      if (marker) {
        const name = "taskboard-" + marker.split(".")[0];
        const ready = await docker.command("exec", name, "test", "-f", "/tmp/ready").then(() => true, () => false);
        if (ready) {
          break;
        }
      }
    }
    abort.abort();
    const cancelled = await running;
    assert.equal(cancelled.outcome, "cancelled");
    assert.match(cancelled.output, /^PREVIEW NEW/);
    assert.equal(containers(), initial);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(resources(), baseline);
    t.diagnostic("cycle " + i + ": failed=1 timeout cancelled, containers restored, handles " + baseline.join(","));
  }
  writeFileSync(edit, "PREVIEW");
  writeFileSync(added, "NEW");
  await save("sys.exit(0)");
  const fresh = cli(["preview", id, "--compact"], { runChecks: true });
  assert.notEqual(fresh.token, preview.token);
  assert.equal(fresh.checks[0].data.outcome, "passed");
  const submitted = cli(["submit", id, "--compact"], {
    token: fresh.token, message: "test: verify preview", summary: "Check preview", checks: [runId],
  });
  assert.equal(submitted.status, "review");
  assert.equal(git("-C", worktree, "rev-parse", "HEAD^{tree}"), preview.tree);
  assert.deepEqual(reviewCheck(profile, project, id, { runId }), reply);
  t.diagnostic("submitted preview tree matches, reviewer read the same report");

  const file = join(reportDir, first.id + ".json");
  writeFileSync(file + ".pending", JSON.stringify({ ...first, pending: true, outcome: "start-error" }));
  const stale = "taskboard-" + first.id;
  execFileSync("docker", ["--host", docker.endpoint, "run", "-d", "--network=none", "--pull=never", "--name", stale,
    first.environment.image, "sleep", "60"], options);
  t.after(() => {
    if (containers().includes(stale)) {
      execFileSync("docker", ["--host", docker.endpoint, "rm", "-fv", stale], options);
    }
  });
  assert.ok(containers().includes(stale));
  await withRemoteContext(root, () => openProjectTab(profile, project));
  t.diagnostic("project tab opened under remote context, no new check requested");
  assert.equal(containers(), initial);
  assert.ok(!existsSync(file + ".pending"));
  assert.equal(readProjectCheck(profile, project, first.id).outcome, "interrupted");
  t.diagnostic("recovered interrupted container, no pending marker or remaining container");
});
