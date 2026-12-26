import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { projectChecks } from "../src/desktop/project-check-settings.ts";
import { deslopBinary } from "../src/desktop/deslop-please.ts";
import { reports } from "../src/desktop/project-check-runner.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";

const entry = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const options = { encoding: "utf8", windowsHide: true } as const;
const skip = !existsSync(deslopBinary) && "Install deslop-please 0.3.0";
const middle = "void 1;\nvoid 2;\nvoid 3;\n";
const addition = "void 0;\n".repeat(1000);

function fixture(t: TestContext, automatic = false) {
  const root = mkdtempSync(join(tmpdir(), "merge-check-"));
  const profile = join(root, "profile");
  const project = join(root, "board");
  const runs = new Set<string>();
  let watcher: ReturnType<typeof watch> | undefined;
  t.after(async () => {
    watcher?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
    assert.ok(!existsSync(root));
  });
  mkdirSync(profile);
  mkdirSync(project);
  const dir = reports(profile, project);
  watcher = watch(root, (_, file) => {
    if (file?.startsWith("deslop-")) {
      runs.add(file);
    }
  });
  const git = (...args: string[]) => execFileSync("git", args, { ...options, cwd: project }).trim();
  function invoke(args: string[], input = {}) {
    return new Promise<any>((resolve, reject) => {
      const child = execFile(process.execPath, [entry, "--project", project, "--json", ...args, "--stdin"], {
        ...options, env: { ...process.env, TMP: root, TEMP: root, TMPDIR: root, AI_TASKBOARD_CHECK_PROFILE: profile, NODE_COMPILE_CACHE: join(root, "cache") },
      }, (error, stdout, stderr) => {
        if (!stdout) {
          reject(error ?? new Error(stderr));
          return;
        }
        resolve(JSON.parse(stdout));
      });
      child.stdin!.end(JSON.stringify(input));
    });
  }
  async function cli(args: string[], input = {}, failure?: string) {
    const result = await invoke(args, input);
    assert.equal(result.error?.code, failure, args.join(" ") + " " + JSON.stringify(result.error));
    return result.data ?? result.error;
  }
  let version = 0;
  async function rule(seconds = 30, stages = ["merge"]) {
    await projectChecks(profile, () => project, project, { version, index: 0, rule: {
      name: "Compatibility", program: "deslop-please", args: [],
      cwd: ".", patterns: [], stages, mode: "required", seconds,
    } }, async () => true);
    version++;
  }
  async function setup() {
    git("init", "-b", "main");
    git("config", "maintenance.auto", "false");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(project, "local"), "clean");
    writeFileSync(join(project, "app.ts"), middle);
    git("add", ".");
    git("commit", "-m", "initial");
    await cli(["init"]);
    await cli(["settings"], { reviewMode: automatic ? "reviewer" : "human", autoMode: automatic });
    const { id } = await cli(["create"], plannedDraft({ title: "Integrate" }));
    confirmFixtureDraft(project, id);
    await cli(["approve", id]);
    if (automatic) {
      await cli(["auto-queue"], { revision: 0, paused: true, hold: [id] });
    }
    const { worktree } = await cli(["start", id, "--compact"], { actor: "user" });
    writeFileSync(join(worktree, "app.ts"), addition + middle);
    async function submit() {
      const { token } = await cli(["preview", id, "--compact"]);
      return cli(["submit", id], { token, message: "fix: integrate", summary: "Updated", checks: ["Checked"] });
    }
    return { id, worktree, submit };
  }
  function saved() {
    return readdirSync(dir).filter(name => name.startsWith("merge-")).flatMap(name => {
      const file = join(dir, name, "results.json");
      const entries = JSON.parse(readFileSync(file, "utf8"));
      return entries.map((item: any) => {
        const { snapshot, exitCode, id } = item.report;
        t.diagnostic(JSON.stringify({ ...snapshot, exitCode, id }));
        return { item, entries, file };
      });
    });
  }
  async function started(count: number) {
    for (let i = 0; i < 600 && runs.size < count; i++) {
      await wait(50);
    }
    assert.equal(runs.size, count);
  }
  function disposed(count: number) {
    assert.equal(runs.size, count);
    assert.ok(!readdirSync(dir).some(name => name.endsWith(".pending")));
    for (const name of runs) {
      assert.ok(!existsSync(join(root, name)));
    }
    assert.ok(!readdirSync(root).some(name => name.startsWith("taskboard-refs-")));
    t.diagnostic("Analyzer runs=" + runs.size + " remaining=0");
  }
  return { setup, project, git, cli, rule, runs, saved, started, disposed };
}

suite("integration checks", { concurrency: true }, () => {
  test("approved merge failure returns once, respects holds, preserves local state and requires new approval", { skip }, async t => {
    const { setup, project, git, cli, rule, runs, saved, disposed } = fixture(t, true);
    const { id, worktree, submit } = await setup();
    await rule();
    const task = await submit();
    writeFileSync(join(project, "app.ts"), middle + addition);
    git("add", "app.ts");
    git("commit", "-m", "target");
    const targetHead = git("rev-parse", "HEAD");
    const submitted = task.git.submission.sha;
    const tree = git("merge-tree", "--write-tree", targetHead, submitted);
    const approval = { revision: task.revision, targetHead, summary: "Verified", evidence: ["Checked task result"] };
    await cli(["review-approve", id], approval);
    const input = { revision: task.revision, targetHead, actor: "manager", autoMode: true };
    const accept = ["accept", id];
    writeFileSync(join(project, "local"), "staged");
    git("add", "local");
    writeFileSync(join(project, "local"), "edited");
    const index = git("write-tree");
    await cli(accept, input, "AUTO_QUEUE_PAUSED");
    await cli(["auto-queue"], { revision: 1, paused: false });
    await cli(accept, input, "AUTO_QUEUE_PAUSED");
    assert.equal(runs.size, 0);
    await cli(["auto-queue"], { revision: 2, release: [id] });
    const manual = await cli(accept, { ...input, autoMode: false }, "INTEGRATION_CHECK_FAILED");
    assert.equal(manual.details.tree, tree);
    assert.equal(runs.size, 1);
    const returned = await cli(accept, input);
    assert.equal(returned.status, "in_progress");
    assert.equal(returned.reviewReturn, returned.revision);
    for (const value of [tree, targetHead, submitted, "long-file"]) {
      assert.ok(returned.history.at(-1).text.includes(value));
    }
    assert.equal(git("rev-parse", "HEAD"), targetHead);
    assert.equal(git("write-tree"), index);
    assert.equal(readFileSync(join(project, "local"), "utf8"), "edited");
    assert.deepEqual(saved().map(x => x.item.report.exitCode).sort(), [0, 0, 1]);
    for (let i = 0; i < 2; i++) {
      await cli(accept, input, "REVIEW_REQUIRED");
    }
    const current = await cli(["show", id]);
    assert.equal(current.history.filter((e: any) => e.action === "request-changes").length, 1);
    assert.equal(runs.size, 3);
    t.diagnostic("After two retries: checks=3 returns=1");
    writeFileSync(join(worktree, "app.ts"), "void 4;\n" + middle);
    const fixed = await submit();
    input.revision = fixed.revision;
    await cli(accept, input, "REVIEW_REQUIRED");
    await cli(accept, { revision: fixed.revision }, "REVIEW_REQUIRED");
    await cli(["review-approve", id], { ...approval, revision: fixed.revision });
    const expected = git("merge-tree", "--write-tree", targetHead, fixed.git.submission.sha);
    assert.equal((await cli(accept, input)).status, "done");
    assert.equal(git("rev-parse", "HEAD^{tree}"), expected);
    t.diagnostic("Accepted merge tree=" + expected);
    saved();
    disposed(4);
  });

  test("concurrent CLI requests share one squash check and restart keeps one commit", { skip }, async t => {
    const { setup, git, cli, rule, saved, disposed } = fixture(t);
    const { id, submit } = await setup();
    await rule(32);
    const task = await submit();
    const targetHead = git("rev-parse", "HEAD");
    const input = { revision: task.revision, targetHead, actor: "user", integrationMode: "squash" };
    const accept = () => cli(["accept", id], input);
    const pair = await Promise.all([accept(), accept()]);
    assert.equal(pair[0].status, "done");
    assert.equal(pair[1].status, "done");
    assert.equal((await accept()).status, "done");
    assert.equal(git("rev-list", "--count", targetHead + "..HEAD"), "1");
    assert.equal(git("rev-parse", "HEAD^{tree}"), saved()[0].item.report.snapshot.tree);
    disposed(1);
  });

  test("stale target, changed rules and edited submission stop acceptance outside the lock", { skip }, async t => {
    const { setup, git, cli, rule, started, saved, disposed } = fixture(t);
    const { id, worktree, submit } = await setup();
    await rule(32);
    const task = await submit();
    const input = { revision: task.revision, targetHead: git("rev-parse", "HEAD") };
    const accept = ["accept", id];
    const moving = cli(accept, input, "TARGET_CHANGED");
    await started(1);
    git("commit", "--allow-empty", "-m", "new target");
    await moving;
    input.targetHead = git("rev-parse", "HEAD");
    // The target changed without a tree change. Comparative checks still need a new base.
    const settings = cli(accept, input, "CHECKS_CHANGED");
    await started(2);
    await rule(34);
    await settings;
    const editing = cli(accept, input, "STALE_SUBMISSION");
    await started(3);
    const file = join(worktree, "app.ts");
    writeFileSync(file, "edited");
    assert.equal((await cli(["show", id])).status, "review");
    await editing;
    assert.equal(git("rev-parse", "HEAD"), input.targetHead);
    writeFileSync(file, addition + middle);
    const { item, entries, file: cache } = saved().find(x => x.item.report.version === 2)!;
    item.report.output = "forged";
    writeFileSync(cache, JSON.stringify(entries));
    assert.equal((await cli(accept, input)).status, "done");
    disposed(4);
  });

  test("identical preview and integration environments reuse the checked tree", { skip }, async t => {
    const { setup, git, cli, rule, saved, disposed } = fixture(t);
    const { id, submit } = await setup();
    await rule(30, ["review", "merge"]);
    await cli(["preview", id, "--compact"], { runChecks: true });
    const task = await submit();
    await cli(["accept", id], { revision: task.revision, targetHead: git("rev-parse", "HEAD") });
    assert.equal(git("rev-parse", "HEAD^{tree}"), saved()[0].item.report.snapshot.tree);
    disposed(1);
  });

  test("an edited index after analysis cannot advance the target, recovery checks the prepared merge", { skip }, async t => {
    const { setup, project, git, cli, rule, saved, disposed } = fixture(t);
    const { id, submit } = await setup();
    await rule();
    const task = await submit();
    const targetHead = git("rev-parse", "HEAD");
    const input = { revision: task.revision, targetHead, actor: "user" };
    const hook = join(project, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho unexpected > extra\ngit add extra\n", { mode: 0o755 });
    await cli(["accept", id], input, "ACCEPTANCE_MISMATCH");
    assert.equal(git("rev-parse", "HEAD"), targetHead);
    assert.equal(git("rev-parse", "MERGE_HEAD"), task.git.submission.sha);
    git("rm", "-f", "extra");
    writeFileSync(hook, "#!/bin/sh\nexit 0\n");
    assert.equal((await cli(["accept", id], input)).status, "done");
    assert.equal(git("rev-parse", "HEAD^{tree}"), saved()[0].item.report.snapshot.tree);
    disposed(1);
  });
});
