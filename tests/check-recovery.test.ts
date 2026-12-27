import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { fixture } from "./fixtures/integration.ts";
import { planQueue } from "../src/cli/queue-plan.ts";
import { beginCheckReview } from "../src/cli/check-review.ts";
import { locateBoard, onBoard } from "../src/cli/storage.ts";
import { hasUnresolvedCheckFailure } from "../src/cli/submission.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";
import { cliProjectChecks, projectChecks } from "../src/desktop/project-check-settings.ts";

const block = { reason: "Docker prohibited", condition: "Verify Windows and WSL" };
const recovery = "windows-wsl";
const mock = new URL("./fixtures/local-rust.mjs", import.meta.url);

// Install the mock before registering any tests, including those skipped by a name filter.
if (process.platform === "win32") {
  const { restore } = await import(mock.href);
  after(restore);
}

test("only a mandatory deslop tool can resume its blocked executor", async t => {
  const { cli, setup, rule } = fixture(t);
  const { id, worktree } = await setup();
  const edit = readFileSync(join(worktree, "app.ts"), "utf8");
  const request = {
    reason: "Linter unavailable",
    condition: "Restore the mandatory linter",
    recovery: "deslop-please",
  };
  await cli(["block", id], request, "CHECKS_REQUIRED");
  await rule(30, ["review"]);
  const stopped = await cli(["block", id], request);
  const held = await cli(["retry-checks", id], { revision: stopped.revision });
  assert.equal(held.status, "blocked");
  assert.match(held.blocked.condition, /Automatic mode is off/);
  await cli(["settings"], { autoMode: true });
  const ready = await cli(["retry-checks", id], { revision: held.revision });
  assert.equal(ready.status, "ready");
  await cli(["retry-checks", id], { revision: held.revision }, "REVISION_CONFLICT");
  assert.equal(readFileSync(join(worktree, "app.ts"), "utf8"), edit);
});

test("only explicit executor environment blocks can be armed", async t => {
  const { cli, setup } = fixture(t);
  const { id } = await setup(false);
  const stopped = await cli(["block", id], { ...block, executorStopped: true });
  await cli(["retry-checks", id], { revision: stopped.revision, recovery }, "INVALID_TRANSITION");
  await cli(["resume", id], { reason: "Continue" });
  const failed = await cli(["block", id], { ...block, reason: "test failed" });
  await cli(["retry-checks", id], { revision: failed.revision, recovery: "windows-wsl " }, "INVALID_INPUT");
  await cli(["comment", id], { text: "windows-wsl" });
  await cli(["retry-checks", id], { revision: failed.revision, recovery }, "REVISION_CONFLICT");
  assert.equal((await cli(["show", id])).blocked.recovery, undefined);
});

if (process.platform === "win32") {
  async function watchUntil(project: string, env: NodeJS.ProcessEnv,
    ready: (card: (key: string) => import("../src/cli/model.ts").Task | undefined) => Promise<boolean>) {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
      "--project", project, "--json", "watch", "--compact"], { env, windowsHide: true });
    const closed = once(child, "close");
    const timeout = setTimeout(() => child.kill(), 90000);
    const lines = createInterface({ input: child.stdout });
    let errors = "";
    child.stderr.on("data", data => {
      errors += data;
    });
    try {
      for await (const line of lines) {
        const result = JSON.parse(line);
        assert.ok(result.ok, result.error?.message);
        const card = (key: string) => result.data.tasks.find((task: { id: string }) => task.id === key);
        if (await ready(card)) {
          return;
        }
      }
      assert.fail(errors);
    } finally {
      clearTimeout(timeout);
      lines.close();
      child.kill();
      await closed;
    }
  }

  test("mandatory deslop restores four edits and a saved repair across a partial restart", async t => {
    const { project, env, cli, git, setup, rule } = fixture(t);
    const { id, worktree, submit } = await setup(false);
    await cli(["settings"], { autoMode: true, reviewMode: "reviewer" });
    writeFileSync(join(worktree, "main.rs"), "fn task() {}");
    await submit();
    const submitted = git("-C", worktree, "rev-parse", "HEAD");
    writeFileSync(join(project, "main.rs"), "fn target() {}");
    git("add", "main.rs");
    git("commit", "-m", "fix: target");
    const targetHead = git("rev-parse", "HEAD");
    const { revision } = await cli(["show", id]);
    await cli(["review-approve", id], { revision, targetHead, summary: "Verified", evidence: ["Reviewed"] });
    const queued = await cli(["accept", id], { revision, targetHead, actor: "manager", reviewMode: "reviewer" });
    await cli(["start", id], { resolveConflicts: true, revision: queued.revision });
    assert.throws(() => git("-C", worktree, "merge", "--no-edit", targetHead));
    writeFileSync(join(worktree, "main.rs"), "fn task() {}\nfn target() {}");
    git("-C", worktree, "commit", "-am", "fix: repair\n\nTask: " + id);
    const repaired = git("-C", worktree, "rev-parse", "HEAD");
    const reason = { reason: "Missing linter", condition: "Restore deslop-please" };
    const request = { ...reason, recovery: "deslop-please" };
    await cli(["block", id], reason);
    const stopped = await cli(["show", id]);
    await cli(["manager-message", id], { kind: "decision", text: "Wait for linter", replyTo: stopped.history.length });
    await rule(30, ["review"]);
    await cli(["auto-queue"], { revision: 0, paused: true });
    const failed = await cli(["retry-checks", id], { ...request, revision: stopped.revision });
    assert.match(failed.acceptanceRepair.recovery.issue, /paused/);

    const location = locateBoard(project);
    async function executor(title: string, input = request) {
      const { id } = await cli(["create"], plannedDraft({ title }));
      confirmFixtureDraft(project, id);
      await cli(["approve", id]);
      const { worktree } = await cli(["start", id], { actor: "user" });
      writeFileSync(join(worktree, "edit.txt"), id);
      await cli(["block", id], input);
      return String(id);
    }
    const order: string[] = [];
    for (const name of ["First", "Second", "Third", "Fourth"]) {
      order.unshift(await executor(name));
    }
    const other = await executor("Different environment", { ...reason, recovery });
    const held = await executor("Manual hold");
    const owner = await executor("Owner decision");
    const extra = await executor("Required failure");
    onBoard(location, store => {
      store.save({ ...store.card(owner), awaitingOwnerAnswer: true });
      store.save({ ...store.card(extra), lastCheckAttempt: { revision: 1, priorFailure: true, checks: [] } });
    });
    await cli(["auto-queue"], { revision: 1, paused: false, order, hold: [held] });
    const original = onBoard(location, store => store.card(order[0]));
    const wrong = { ...original.blocked!, recovery: { ...original.blocked!.recovery!, project: "another" } };
    onBoard(location, store => store.save({ ...original, blocked: wrong }));
    await watchUntil(project, env, async card =>
      card(id)?.acceptanceRepair?.phase === "queued" &&
      order.slice(1).every(key => card(key)?.status === "ready") &&
      !!card(order[0])?.blocked?.condition.includes("original project"));
    onBoard(location, store => store.save({ ...store.card(order[0]), blocked: original.blocked }));
    const restart = () => watchUntil(project, env, async card => order.every(key => card(key)?.status === "ready"));
    await restart();
    await restart();

    const limits = { manager: 0, executor: 1, reviewer: 1 };
    onBoard(location, store => {
      const tasks = store.snapshot().tasks;
      const free = planQueue(store, tasks, [], limits);
      assert.deepEqual([free.next, ...free.alternatives].map(step => step?.id), order);
      const busy = planQueue(store, tasks, [{ id: "occupied", kind: "slot", owner: 1, role: "executor" }], limits);
      assert.equal(busy.next, null);
      for (const key of [held, owner, other, extra]) {
        assert.equal(store.card(key).status, "blocked");
      }
      for (const key of order) {
        const task = store.card(key);
        assert.equal(task.history.filter(event => event.action === "unblock").length, 1);
        assert.equal(readFileSync(join(task.git!.worktree!, "edit.txt"), "utf8"), key);
      }
    });
    const ready = await cli(["show", id]);
    assert.equal(ready.git.submission.sha, submitted);
    assert.equal(ready.acceptanceRepair.phase, "queued");
    const start = { resolveConflicts: true, revision: ready.revision, launchDetails: true };
    const running = await cli(["start", id, "--compact"], start);
    assert.match(running.task.feedback, /deslop-please/);
    assert.doesNotMatch(running.task.feedback, /WSL/);
    assert.equal(git("-C", worktree, "rev-parse", "HEAD"), repaired);
    await cli(["start", id], start, "REVISION_CONFLICT");
  });

  test("two failed repairs resume once from their commits and require new checks and review", async t => {
    const { project, env, cli, git, setup } = fixture(t);
    const first = await setup(false);
    const other = await cli(["create"], plannedDraft({ title: "Other repair" }));
    confirmFixtureDraft(project, other.id);
    await cli(["approve", other.id]);
    const second = await cli(["start", other.id], { actor: "user" });
    const cards = [first, { id: other.id, worktree: second.worktree }];
    Object.assign(env, { NODE_OPTIONS: "--import=" + mock.href });
    await cli(["settings"], { autoMode: true, reviewMode: "reviewer" });
    for (const { id, worktree } of cards) {
      writeFileSync(join(worktree, "main.rs"), "fn task() {}");
      const { token } = await cli(["preview", id]);
      await cli(["submit", id], { token, message: "fix: task", summary: "Initial", checks: ["checked"] });
    }
    writeFileSync(join(project, "main.rs"), "fn target() {}");
    git("add", "main.rs");
    git("commit", "-m", "fix: target");
    const targetHead = git("rev-parse", "HEAD");
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    const prior = process.env.AI_TASKBOARD_CHECK_PROFILE;
    t.after(() => {
      if (prior === undefined) {
        delete process.env.AI_TASKBOARD_CHECK_PROFILE;
      } else {
        process.env.AI_TASKBOARD_CHECK_PROFILE = prior;
      }
    });
    process.env.AI_TASKBOARD_CHECK_PROFILE = profile;
    const rule = {
      name: "tests", program: "cargo", args: ["test"], cwd: ".", patterns: ["**/*.rs"],
      stages: ["review", "merge"], mode: "required", seconds: 30,
    };
    const approval = { targetHead, summary: "Verified", evidence: ["Checked task result"] };
    const accept = { targetHead, actor: "manager", reviewMode: "reviewer" };
    const arm = { recovery, ...block };
    for (const { id, worktree } of cards) {
      const { revision } = await cli(["show", id]);
      await cli(["review-approve", id], { ...approval, revision });
      const queued = await cli(["accept", id], { ...accept, revision });
      await cli(["start", id], { resolveConflicts: true, revision: queued.revision });
      assert.throws(() => git("-C", worktree, "merge", "--no-edit", targetHead));
      writeFileSync(join(worktree, "main.rs"), "// " + id + "\nfn snapshot() {}\nfn target() {}");
      git("-C", worktree, "add", "main.rs");
      git("-C", worktree, "commit", "-m", "fix: repair\n\nTask: " + id);
      await cli(["block", id], block);
      const stopped = await cli(["show", id]);
      await cli(["manager-message", id], { kind: "decision", text: "Wait for WSL", replyTo: stopped.history.length });
      await cli(["retry-checks", id], { ...arm, revision }, "REVISION_CONFLICT");
      await cli(["retry-checks", id], { recovery, revision: stopped.revision }, "INVALID_INPUT");
      const waiting = await cli(["retry-checks", id], { ...arm, revision: stopped.revision });
      assert.equal(waiting.status, "review");
      assert.equal(waiting.acceptanceRepair.phase, "failed");
      assert.match(waiting.acceptanceRepair.recovery.issue, /not enabled/);
    }
    await projectChecks(profile, () => project, project, { version: 0, index: 0, rule }, async () => true);
    const edit = { version: 1, trustedRustWsl: "Arch" };
    const plan = await cliProjectChecks(profile, project, "preview", edit, async () => false);
    assert.ok(plan && "token" in plan);
    await cliProjectChecks(profile, project, "apply", { ...edit, token: plan.token }, async () => true);
    const retry = async (id: string) => cli(["retry-checks", id], { revision: (await cli(["show", id])).revision });
    await cli(["auto-queue"], { revision: 0, paused: true });
    assert.match((await retry(first.id)).acceptanceRepair.recovery.issue, /paused/);
    await cli(["auto-queue"], { revision: 1, paused: false });
    const location = locateBoard(project);
    const ownerWait = (awaitingOwnerAnswer: boolean) => onBoard(location, store => {
      store.save({ ...store.card(first.id), awaitingOwnerAnswer });
    });
    ownerWait(true);
    assert.match((await retry(first.id)).acceptanceRepair.recovery.issue, /decision/);
    ownerWait(false);
    const saved = onBoard(location, store => store.card(first.id));
    assert.ok(saved.result);
    const missing = { source: ".tasks/qa/missing.txt", sha256: "a".repeat(64) };
    onBoard(location, store => store.save({ ...saved, result: { ...saved.result!, qaArtifacts: [missing] } }));
    assert.match((await retry(first.id)).acceptanceRepair.recovery.issue, /verified copy/);
    onBoard(location, store => store.save({ ...store.card(first.id), result: saved.result }));
    writeFileSync(join(project, "main.rs"), "fn conflicting() {}");
    git("commit", "-am", "fix: incompatible change");
    assert.match((await retry(first.id)).acceptanceRepair.recovery.issue, /compatibility/);
    git("revert", "--no-edit", "HEAD");
    const latest = git("rev-parse", "HEAD");
    const watch = () => watchUntil(project, env, async card =>
      cards.every(({ id }) => card(id)?.acceptanceRepair?.phase === "queued"));
    await Promise.all([watch(), watch()]);
    await watch();
    const { reviewModeVersion } = await cli(["settings"]);
    for (const { id, worktree } of cards) {
      const queued = await cli(["show", id]);
      assert.equal(queued.acceptanceRepair.targetHead, latest);
      assert.equal(queued.acceptanceRepair.phase, "queued", JSON.stringify(queued.acceptanceRepair));
      const start = { resolveConflicts: true, revision: queued.revision, launchDetails: true };
      const running = await cli(["start", id, "--compact"], start);
      assert.equal(running.worktree, worktree);
      assert.match(running.task.feedback, /Windows/);
      await cli(["start", id], start, "REVISION_CONFLICT");
      git("-C", worktree, "merge", "--no-edit", latest);
      git("-C", worktree, "commit", "--amend", "-m", "fix: integrate latest\n\nTask: " + id);
      if (id === first.id) {
        Object.assign(env, { TEST_WSL_EXIT: "1" });
        const failed = await cli(["preview", id], { runChecks: true });
        await cli(["submit", id], {
          token: failed.token, message: failed.commitMessage, summary: "Combined", checks: ["Cargo"],
        }, "CHECKS_REQUIRED");
        const attempt = await cli(["show", id]);
        assert.equal(attempt.lastCheckAttempt.checks[1].outcome, "failed");
        writeFileSync(join(worktree, "main.rs"), "fn snapshot() {}\nfn target() {}\nfn fixed() {}");
        git("-C", worktree, "commit", "-a", "--amend", "--no-edit");
        Object.assign(env, { TEST_WSL_EXIT: "0" });
      }
      const preview = await cli(["preview", id], { runChecks: true });
      const submit = { token: preview.token, message: preview.commitMessage, summary: "Combined", checks: ["Cargo"] };
      const repaired = await cli(["submit", id], submit);
      assert.equal(repaired.acceptanceRepair.phase, "checking");
      const { revision, result } = repaired;
      await cli(["accept", id], { ...accept, targetHead: latest, revision, continueRepair: true }, "REVIEW_REQUIRED");
      const review = beginCheckReview(project, { id, revision, result, targetHead: latest, reviewModeVersion });
      assert.ok(review);
      const reports: string[] = [];
      for (const { source, sha256, outcome } of result.boardChecks) {
        assert.equal(outcome, "passed");
        const args = { revision, source, sha256, format: "text" };
        const page = await cli(["review-artifact", id], args);
        review.page(args, page);
        reports.push(source);
      }
      assert.equal(reports.length, 2);
      const evidence = ["Both Cargo runs passed: " + reports.join(", ")];
      review.complete(evidence);
      await cli(["review-approve", id], { revision, targetHead: latest, summary: "Verified", evidence });
    }
    assert.equal(existsSync(join(env.TEMP, "docker-called")), false);
  });

  async function rustBoard(t: TestContext) {
    const { project, env, git, setup, cli } = fixture(t);
    const { id, worktree } = await setup(false);
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    Object.assign(env, { NODE_OPTIONS: "--import=" + mock.href });
    const rule = {
      name: "tests", program: "cargo", args: ["test"], cwd: ".", patterns: ["**/*.rs"],
      stages: ["review", "merge"], mode: "required", seconds: 30,
    };
    await projectChecks(profile, () => project, project, { version: 0, index: 0, rule }, async () => true);
    await cli(["settings"], { autoMode: true });
    return { project, env, git, cli, id, worktree, rule, profile };
  }

  test("a required failure guards its block but not a new block after successful submission", async t => {
    const { project, env, cli, id, worktree, profile } = await rustBoard(t);
    const edit = { version: 1, trustedRustWsl: "Arch" };
    const plan = await cliProjectChecks(profile, project, "preview", edit, async () => false);
    assert.ok(plan && "token" in plan);
    await cliProjectChecks(profile, project, "apply", { ...edit, token: plan.token }, async () => true);
    const file = join(worktree, "main.rs");
    const submit = async (error?: string, runChecks = true) => {
      const preview = await cli(["preview", id, "--compact"], { runChecks });
      return cli(["submit", id], {
        token: preview.token, message: "fix: correct snapshot", summary: "Updated", checks: ["Cargo"],
      }, error);
    };
    writeFileSync(file, "fn snapshot() { panic!() }");
    Object.assign(env, { TEST_WSL_EXIT: "1" });
    await submit("CHECKS_REQUIRED");
    const failed = await cli(["show", id]);
    assert.equal(failed.lastCheckAttempt.revision, failed.revision);
    assert.equal(failed.lastCheckAttempt.checks[1].outcome, "failed");
    await cli(["block", id], { ...block, recovery }, "INVALID_TRANSITION");
    await cli(["comment", id], { text: "Waiting for the environment" });
    await cli(["block", id], { ...block, recovery }, "INVALID_TRANSITION");
    const stopped = await cli(["block", id], block);
    assert.equal(Object.hasOwn(stopped.blocked, "workRevision"), false);
    await cli(["retry-checks", id], { revision: stopped.revision, recovery }, "INVALID_TRANSITION");
    const noted = await cli(["comment", id], { text: "Check again" });
    await cli(["retry-checks", id], { revision: noted.revision, recovery }, "INVALID_TRANSITION");

    // An older board could already have armed this task after a comment.
    onBoard(locateBoard(project), store => {
      const task = store.card(id);
      assert.ok(task.blocked);
      task.blocked.recovery = { kind: recovery, condition: block.condition, required: [] };
      store.save(task);
    });
    const guarded = await cli(["retry-checks", id], { revision: noted.revision });
    assert.equal(guarded.status, "blocked");
    assert.equal(guarded.blocked.recovery, undefined);

    await cli(["resume", id], { reason: "Fix failing test" });
    writeFileSync(file, "fn snapshot() {}");
    await submit("CHECKS_REQUIRED", false);
    const missing = await cli(["show", id]);
    assert.equal(missing.lastCheckAttempt.priorFailure, true);
    await cli(["block", id], { ...block, recovery }, "INVALID_TRANSITION");
    Object.assign(env, { TEST_WSL_EXIT: "0" });
    await cli(["preview", id, "--compact"], { runChecks: true });
    await cli(["block", id], { ...block, recovery }, "INVALID_TRANSITION");
    const reviewed = await submit();
    assert.equal(reviewed.status, "review");
    assert.equal(reviewed.lastCheckAttempt, undefined);
    await cli(["request-changes", id], { revision: reviewed.revision, reason: "Add coverage", actor: "user" });
    Object.assign(env, { TEST_WSL_MISSING: "1" });
    writeFileSync(file, "fn snapshot_corrected() {}");
    const qa = join(worktree, ".tasks", "qa");
    mkdirSync(qa, { recursive: true });
    const evidence = join(qa, "coverage.txt");
    writeFileSync(evidence, "coverage");
    const legacy = await cli(["block", id], block);
    onBoard(locateBoard(project), store => {
      const task = store.card(id);
      const checks = task.result?.boardChecks;
      assert.ok(checks && task.result);
      const old = { ...task, lastCheckAttempt: failed.lastCheckAttempt };
      assert.equal(hasUnresolvedCheckFailure(old), false);
      assert.equal(hasUnresolvedCheckFailure({ ...task, lastCheckAttempt: missing.lastCheckAttempt }), false);
      for (const boardChecks of [undefined, [], checks.slice(0, 1),
        [checks[0], { ...checks[1], outcome: "incomplete" }],
        [checks[0], { ...checks[1], source: undefined }]]) {
        assert.equal(hasUnresolvedCheckFailure({ ...old, result: { ...task.result, boardChecks } }), true);
      }
      assert.equal(hasUnresolvedCheckFailure({ ...old, history: task.history.filter(event => event.action !== "submit") }), true);
      store.save(old);
    });
    const waiting = await cli(["retry-checks", id], { revision: legacy.revision, recovery });
    assert.equal(waiting.status, "blocked");
    const partial = await cli(["retry-checks", id], { revision: waiting.revision });
    assert.match(partial.blocked.condition, /WSL Arch/);
    Object.assign(env, { TEST_WSL_MISSING: "" });
    await watchReady(project, env, [id]);
    await watchReady(project, env, [id]);
    const ready = await cli(["show", id]);
    assert.equal(ready.status, "ready");
    assert.deepEqual(ready.history.slice(0, legacy.history.length), legacy.history);
    const transitions = ready.history.slice(legacy.history.length);
    assert.equal(transitions.filter((event: { action: string }) => event.action === "unblock").length, 1);
    assert.equal(ready.git.submission.sha, reviewed.git.submission.sha);
    const start = { autoMode: true, autoQueueRevision: 0, revision: ready.revision };
    const launched = await cli(["start", id, "--compact"], start);
    assert.equal(launched.worktree, worktree);
    await cli(["start", id, "--compact"], start, "REVISION_CONFLICT");
    assert.equal(readFileSync(file, "utf8"), "fn snapshot_corrected() {}");
    assert.equal(readFileSync(evidence, "utf8"), "coverage");
    await submit("CHECKS_REQUIRED", false);
    assert.equal((await cli(["show", id])).lastCheckAttempt.priorFailure, undefined);
    Object.assign(env, { TEST_WSL_EXIT: "1" });
    await submit("CHECKS_REQUIRED");
    await cli(["comment", id], { text: "Another failure" });
    await cli(["block", id], { ...block, recovery }, "INVALID_TRANSITION");
    writeFileSync(file, "fn snapshot_corrected_again() {}");
    await submit("CHECKS_REQUIRED", false);
    assert.equal((await cli(["show", id])).lastCheckAttempt.priorFailure, true);
    await cli(["block", id], { ...block, recovery }, "INVALID_TRANSITION");
    Object.assign(env, { TEST_WSL_EXIT: "0" });
    const next = await submit();
    assert.equal(next.status, "review");
    assert.equal(next.lastCheckAttempt, undefined);
    assert.notEqual(next.git.submission.sha, reviewed.git.submission.sha);
    assert.notEqual(next.result.boardChecks[1].source, reviewed.result.boardChecks[1].source);
    assert.equal(existsSync(join(env.TEMP, "docker-called")), false);
  });

  test("five blocks survive partial recovery, duplicate watches and restart with one start per eligible card", async t => {
    const { project, env, git, cli, id, worktree, rule, profile } = await rustBoard(t);
    const qa = join(worktree, ".tasks", "qa");
    mkdirSync(qa, { recursive: true });
    const files = Array.from({ length: 19 }, (_, index) => join(qa, index + ".txt"));
    for (const file of files) {
      writeFileSync(file, file);
    }
    writeFileSync(join(worktree, "main.rs"), "fn snapshot() {}");
    const head = git("-C", worktree, "rev-parse", "HEAD");
    const before = await cli(["preview", id, "--compact"]);
    const legacy = await cli(["block", id], block);
    const retry = (revision: number) => cli(["retry-checks", id], { revision });
    const armed = await cli(["retry-checks", id], { revision: legacy.revision, recovery });
    assert.match(armed.blocked.condition, /not enabled/);
    assert.equal((await retry(armed.revision)).revision, armed.revision);
    async function another(title: string, input = {}) {
      const task = await cli(["create"], plannedDraft({ title }));
      confirmFixtureDraft(project, task.id);
      await cli(["approve", task.id]);
      await cli(["start", task.id], { actor: "user" });
      return cli(["block", task.id], { ...block, ...input });
    }
    const second = await another("Second", { recovery });
    const held = await another("Held", { recovery });
    const manual = await another("Race", { recovery });
    const failed = await another("Test failure", { reason: "test failed" });
    await cli(["auto-queue"], { revision: 0, paused: true, hold: [held.id] });
    async function switchMode(version: number, trustedRustWsl: string | null) {
      const edit = { version, trustedRustWsl };
      const plan = await cliProjectChecks(profile, project, "preview", edit, async () => false);
      assert.ok(plan && "token" in plan);
      await cliProjectChecks(profile, project, "apply", { ...edit, token: plan.token }, async () => true);
    }
    await switchMode(1, "Arch");
    Object.assign(env, { TEST_WSL_MISSING: "1" });
    const partial = await retry(armed.revision);
    assert.match(partial.blocked.condition, /rustc.*WSL Arch/);
    Object.assign(env, { TEST_WSL_MISSING: "" });
    const paused = await retry(partial.revision);
    assert.match(paused.blocked.condition, /paused/);
    await cli(["auto-queue"], { revision: 1, paused: false });
    const otherProfile = join(env.TEMP, "other-profile");
    env.AI_TASKBOARD_CHECK_PROFILE = otherProfile;
    const mismatch = await retry(paused.revision);
    assert.match(mismatch.blocked.condition, /profile/);
    env.AI_TASKBOARD_CHECK_PROFILE = profile;
    await projectChecks(profile, () => project, project, {
      version: 2, index: 0, rule: { ...rule, patterns: ["other.rs"] },
    }, async () => true);
    const replaced = await retry(mismatch.revision);
    assert.match(replaced.blocked.condition, /mandatory checks/);
    await projectChecks(profile, () => project, project, { version: 3, index: 0, rule }, async () => true);
    git("branch", "-m", "main", "renamed");
    const missing = await retry(replaced.revision);
    assert.equal(missing.status, "blocked");
    assert.match(missing.blocked.condition, /target/);
    git("branch", "-m", "renamed", "main");
    const location = locateBoard(project);
    onBoard(location, store => store.save({ ...store.card(id), dependencies: [failed.id] }));
    const waiting = await retry(missing.revision);
    assert.ok(waiting.blocked.condition.includes(failed.id));
    onBoard(location, store => store.save({ ...store.card(id), dependencies: undefined }));
    await cli(["message", id], { kind: "question", text: "Continue?" });
    const decision = await retry(waiting.revision);
    assert.match(decision.blocked.condition, /decision/);
    const history = (await cli(["show", id])).history;
    const replyTo = history.findLastIndex((event: { messageKind: string }) => event.messageKind === "question") + 1;
    await cli(["manager-message", id], { kind: "decision", text: "Continue.", replyTo });
    const race = await Promise.allSettled([
      cli(["resume", manual.id], { reason: "Manual", revision: manual.revision }),
      cli(["retry-checks", manual.id], { revision: manual.revision }),
    ]);
    for (const result of race) {
      if (result.status === "rejected") {
        assert.match(result.reason.message, /REVISION_CONFLICT/);
      }
    }
    const raced = await cli(["show", manual.id]);
    assert.equal(raced.history.filter((event: { from: string }) => event.from === "blocked").length, 1);

    await switchMode(4, null);
    let switched = false;
    const watch = () => watchReady(project, env, [id, second.id], async () => {
      if (!switched) {
        switched = true;
        await switchMode(5, "Arch");
      }
    });
    const results = await Promise.allSettled([watch(), watch()]);
    assert.equal(switched, true);
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
    }
    assert.equal((await cli(["show", held.id])).status, "blocked");
    await cli(["cancel", held.id], { reason: "Cancelled" });
    await cli(["auto-queue"], { revision: 2, release: [held.id] });
    await watch();
    for (const key of [id, second.id]) {
      const ready = await cli(["show", key]);
      assert.equal(ready.history.filter((event: { action: string }) => event.action === "unblock").length, 1);
      const start = { autoMode: true, autoQueueRevision: 3, revision: ready.revision };
      const launched = await cli(["start", key, "--compact"], start);
      assert.equal(launched.worktree, ready.git.worktree);
      await cli(["start", key, "--compact"], start, "REVISION_CONFLICT");
    }
    assert.equal((await cli(["show", held.id])).status, "cancelled");
    assert.equal((await cli(["show", failed.id])).status, "blocked");
    assert.equal(git("-C", worktree, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(join(worktree, "main.rs"), "utf8"), "fn snapshot() {}");
    for (const file of files) {
      assert.equal(readFileSync(file, "utf8"), file);
    }
    assert.notEqual((await cli(["preview", id, "--compact"])).token, before.token);
    assert.equal(existsSync(join(env.TEMP, "docker-called")), false);
  });

  async function watchReady(project: string, env: NodeJS.ProcessEnv, ids: string[], enable?: () => Promise<void>) {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
      "--project", project, "--json", "watch", "--compact"], { env, windowsHide: true });
    const closed = once(child, "close");
    const timeout = setTimeout(() => child.kill(), 30000);
    const lines = createInterface({ input: child.stdout });
    let errors = "";
    child.stderr.on("data", data => {
      errors += data;
    });
    try {
      for await (const line of lines) {
        const result = JSON.parse(line);
        assert.ok(result.ok, result.error?.message);
        const card = (key: string) => result.data.tasks.find((task: { id: string }) => task.id === key);
        if (card(ids[0])?.blocked?.condition.includes("not enabled")) {
          await enable?.();
        }
        if (ids.every(key => card(key)?.status === "ready")) {
          return;
        }
      }
      assert.fail(errors);
    } finally {
      clearTimeout(timeout);
      lines.close();
      child.kill();
      await closed;
    }
  }
}
