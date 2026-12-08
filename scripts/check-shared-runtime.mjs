import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
// Two real Electron processes and three windows; provider turns are isolated
// Node stand-ins so this check never contacts a model or opens a user's board.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { checkMemoryCycles, memoryWindowAction } from "./memory-cycles.mjs";
import { checkSettingsDelivery, settingsDeliveryFixture } from "./settings-delivery-check.mjs";
import { registerRuntime } from "../src/desktop/board-runtime.ts";
import { keepCheckWindowsHidden } from "./electron-check.mjs";
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const script = fileURLToPath(import.meta.url);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// The Windows cold-start probe in T-0473 measured over 122 seconds before dom-ready.
const memoryStartupTimeout = 150_000;
async function wait(predicate, label, timeoutMs = 25_000) {
  const until = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() > until) throw Error("Timed out: " + label);
    await delay(80);
  }
}
function cli(project, args, input) {
  if (args[0] === "approve") confirmFixtureDraft(project, args[1]);
  const reply = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE ?? process.execPath, [
    "--disable-warning=ExperimentalWarning", join(root, "src/cli/main.ts"), "--project", project, "--json", ...args,
    ...(input === undefined ? [] : ["--stdin"]),
  ], { encoding: "utf8", windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, input: input === undefined ? undefined : JSON.stringify(input) }));
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
}
if (!process.versions.electron) {
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-shared-runtime-"));
  const managerOnly = process.argv.includes("--manager-only");
  const hybridOnly = process.argv.includes("--reviewer-human-only");
  const recoveryOnly = process.argv.includes("--worktree-recovery-only");
  const restartOnly = process.argv.includes("--task-restart-only");
  const earlyOnly = process.argv.includes("--early-launch-only");
  const returnOnly = process.argv.includes("--review-return-only");
  const memoryOnly = process.argv.includes("--memory-only");
  const settingsOnly = process.argv.includes("--settings-delivery-only");
  const settingsBaseline = process.argv.includes("--expect-settings-contention");
  const failedReviewLaunch = join(scratch, "failed-review-launch");
  const outputIndex = process.argv.indexOf("--artifacts");
  const output = outputIndex < 0 ? undefined : resolve(process.argv[outputIndex + 1]);
  const workers = [], providerPids = new Set();
  const electronPids = new Set();
  const results = [];
  const env = { ...process.env, TASKBOARD_CHECK_NODE: process.execPath, GIT_CEILING_DIRECTORIES: scratch };
  delete env.ELECTRON_RUN_AS_NODE;
  const project = join(scratch, "board"), other = join(scratch, "other");
  const record = text => { results.push(text); console.log(text); };
  const start = async name => {
    const child = spawn(require("electron"), [script, "--worker", scratch, name,
      ...(hybridOnly ? ["--reviewer-human-only"] : []), ...(restartOnly ? ["--task-restart-only"] : []),
      ...(settingsOnly ? ["--settings-delivery-only"] : [])],
    { cwd: scratch, env: { ...env, ELECTRON_LOG_FILE: join(scratch, name + "-electron.log") }, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    let logs = "", sequence = 0;
    const pending = new Map();
    child.stdout.on("data", data => { logs += data; }); child.stderr.on("data", data => { logs += data; });
    child.on("message", reply => {
      if (reply.spawnProvider) {
        const provider = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { cwd: scratch, windowsHide: true, stdio: "ignore" });
        providerPids.add(provider.pid);
        child.send({ providerSpawned: reply.spawnProvider, pid: provider.pid });
        return;
      }
      for (const pid of reply.pids ?? []) providerPids.add(pid);
      const waiter = pending.get(reply.sequence);
      if (waiter) { pending.delete(reply.sequence); reply.error ? waiter.reject(Error(reply.error + "\n" + logs)) : waiter.resolve(reply.data); }
    });
    const ask = command => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timeoutMs = name === "memory" && command.action === "ready" ? memoryStartupTimeout : 35_000;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(Error("Worker timed out: " + JSON.stringify(command) + "\n" + logs));
      }, timeoutMs);
      pending.set(id, { resolve: value => { clearTimeout(timeout); resolve(value); }, reject: error => { clearTimeout(timeout); reject(error); } });
      child.send({ sequence: id, ...command });
    });
    const worker = { child, ask, get logs() { return logs; } }; workers.push(worker);
    const readiness = await ask({ action: "ready" });
    if (name === "memory") {
      record("Memory fixture startup: " + JSON.stringify(readiness));
    }
    return worker;
  };
  const exitWorker = async worker => {
    const exited = once(worker.child, "exit");
    await worker.ask({ action: "exit" });
    assert.deepEqual(await exited, [0, null]);
  };
  checks: try {
    symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    if (settingsOnly) {
      await checkSettingsDelivery({ project, other, cli, start, exitWorker, wait, output, settingsBaseline });
      break checks;
    }
    if (memoryOnly) {
      assert.equal(process.platform, "win32", "Memory check requires Windows private bytes");
      for (const board of [project, other]) {
        mkdirSync(board);
        cli(board, ["init"], { git: false });
        cli(board, ["settings"], { autoMode: false, reviewMode: "human" });
      }
      const { id } = cli(project, ["create"], plannedDraft({
        title: "Memory cycle card", criteria: ["Fixture completes"], workingDirectory: project,
      }));
      cli(project, ["approve", id]);
      const worker = await start("memory");
      await checkMemoryCycles({
        worker, id, providerPids, electronPids, wait, output, record,
        retain: process.argv.includes("--retain-memory-control"),
        resetCard: () => cli(project, ["unblock", id], { reason: "Repeat memory cycle" }),
      });
      await exitWorker(worker);
      await wait(() => {
        return [...electronPids].every(pid => {
          try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
        });
      }, "sampled Electron processes exited");
      record("PASS: sampled Electron processes exited");
      break checks;
    }
    if (returnOnly) {
      mkdirSync(project);
      const git = (...args) => execFileSync("git", ["-C", project, ...args], { env, windowsHide: true });
      git("init", "-b", "main");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "--no-gpg-sign", "-m", "Fixture");
      cli(project, ["init"], { git: false });
      cli(project, ["settings"], { autoMode: false, reviewMode: "human", taskLimits: { executor: 1 } });
      const initialDescription = "Original description.";
      const returnedCards = ["Free", "Occupied", "Cancelled", "Draft", "Failure"].map((title, index) => {
        const directory = join(project, title);
        const useWorktree = title === "Occupied";
        if (!useWorktree) mkdirSync(directory);
        const thread = "10000000-0000-0000-0000-00000000000" + (index + 1);
        const { id } = cli(project, ["create"], plannedDraft({
          title, description: initialDescription, criteria: ["Original criterion"],
          ...(useWorktree ? {} : { workingDirectory: directory }),
        }));
        cli(project, ["approve", id]);
        const { worktree } = cli(project, ["start", id]);
        cli(project, ["update", id], { codexThreadId: thread });
        const { token } = cli(project, ["preview", id]);
        cli(project, ["submit", id], { token, noChanges: true, summary: "Initial result", checks: ["Fixture"] });
        return { id, cwd: worktree ?? directory, thread };
      });
      const [free, occupied, cancelled, draft, failure] = returnedCards;
      const show = id => cli(project, ["show", id, "--compact"]);
      const feedback = "Apply review feedback.";
      const before = cli(project, ["show", occupied.id, "--compact"], { historyLimit: 20 }).history;
      const returnCard = async (worker, { id }) => {
        const reply = await worker.ask({ action: "returnReview", id, revision: show(id).revision, reason: feedback });
        assert.equal(reply.ok, true, JSON.stringify(reply));
      };
      const original = await start("review-return");
      await returnCard(original, free);
      assert.deepEqual(await original.ask({ action: "reviewBinding", id: free.id }), {
        cwd: free.cwd, thread: free.thread, description: initialDescription, criteria: ["Original criterion"], feedback, count: 1,
      });
      await original.ask({ action: "stop", id: free.id });
      await wait(() => show(free.id).status === "blocked", "stopped free launch");

      const holder = await start("review-return-holder");
      assert.equal(await holder.ask({ action: "reserve", role: "executor" }), true);
      for (const card of [occupied, cancelled, draft, failure]) await returnCard(original, card);
      cli(project, ["update", occupied.id], { revision: show(occupied.id).revision, actor: "manager",
        note: "Clarify requirements.", description: "Updated description.", criteria: ["Updated criterion"] });
      cli(project, ["cancel", cancelled.id], { reason: "Cancelled while waiting." });
      cli(project, ["return-to-draft", draft.id], { revision: show(draft.id).revision });
      writeFileSync(failedReviewLaunch, failure.id);
      const exited = once(original.child, "exit");
      await original.ask({ action: "exit" });
      await exited;
      const restarted = await start("review-return");
      await restarted.ask({ action: "newWindow" });
      await wait(async () => (await restarted.ask({ action: "frames" })).filter(frame =>
        frame.waitingTasks?.includes(occupied.id) && frame.waitingTasks.includes(failure.id)).length >= 2, "waiting in two windows after restart");
      await wait(async () => (await restarted.ask({ action: "dom" })).filter(frame => frame.waiting).length >= 2, "visible waiting indicators");
      if (output) {
        mkdirSync(output, { recursive: true });
        await restarted.ask({ action: "screenshot", path: join(output, "review-return-waiting.png") });
      }
      await holder.ask({ action: "release", role: "executor" });
      const workersWithBoard = [restarted, holder];
      const bindings = id => Promise.all(workersWithBoard.map(worker => worker.ask({ action: "reviewBinding", id })));
      let seen;
      await wait(async () => {
        seen = await bindings(occupied.id);
        return seen.some(Boolean);
      }, "follow-up executor after restart");
      const owner = workersWithBoard[seen.findIndex(Boolean)];
      await wait(() => owner.ask({ action: "canStop", id: occupied.id }), "follow-up provider started");
      assert.deepEqual((await bindings(occupied.id)).filter(Boolean), [{
        cwd: occupied.cwd, thread: occupied.thread, feedback, count: 1,
        description: "Updated description.", criteria: ["Updated criterion"],
      }]);
      const history = cli(project, ["show", occupied.id, "--compact"], { historyLimit: 20 }).history;
      assert.deepEqual(history.slice(0, before.length), before);
      assert.equal(history.filter(event => event.action === "request-changes" && event.text === feedback).length, 1);
      await owner.ask({ action: "stop", id: occupied.id });
      await wait(() => show(failure.id).status === "blocked", "queued launch failure");
      assert.match(show(failure.id).blocked.reason, /Isolated review launch failure/);
      assert.ok(show(failure.id).blocked.condition);
      assert.deepEqual((await bindings(failure.id)).filter(Boolean), []);
      rmSync(failedReviewLaunch);
      cli(project, ["resume", failure.id], { revision: show(failure.id).revision, reason: "Provider is available again." });
      const resumed = await restarted.ask({ action: "launch", id: failure.id });
      assert.equal(resumed.ok, true, JSON.stringify(resumed));
      assert.deepEqual((await bindings(failure.id)).filter(Boolean), [{
        cwd: failure.cwd, thread: failure.thread, feedback, count: 1,
        description: initialDescription, criteria: ["Original criterion"],
      }]);
      for (const card of [cancelled, draft]) assert.deepEqual((await bindings(card.id)).filter(Boolean), []);
      record("PASS free and occupied slots, restart, waiting in two windows, latest requirements, original chat, history and worktree, one launch, cancellation, draft, launch failure and manual recovery");
      const { node, electron, chrome } = await restarted.ask({ action: "versions" });
      record(JSON.stringify({ platform: process.platform, node, electron, chrome }));
      if (output) writeFileSync(join(output, "review-return-check.txt"), results.join("\n") + "\n");
      break checks;
    }
    if (earlyOnly) {
      mkdirSync(project);
      const git = (...args) => execFileSync("git", args, { cwd: project, env, windowsHide: true, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Fixture");
      cli(project, ["init"]);
      const show = id => cli(project, ["show", id]);
      const makeCard = title => {
        const { id } = cli(project, ["create"], plannedDraft({ title, criteria: ["Preserve the assigned worktree"] }));
        cli(project, ["approve", id]);
        return id;
      };
      const queue = id => JSON.parse(readFileSync(join(project, ".tasks", "runtime.json"), "utf8"))
        .find(entry => entry.kind === "queue" && entry.task === id);
      const profiles = [
        { autoMode: false, occupied: true, manual: true },
        { autoMode: true, occupied: true, manual: true },
        { autoMode: false, occupied: true },
        { autoMode: true, occupied: true },
        { autoMode: true, occupied: false },
      ];
      for (const { autoMode, occupied, manual = false } of profiles) {
        const profile = `${manual}-${autoMode}-${occupied}`;
        cli(project, ["settings"], { autoMode: false, reviewMode: "human", taskLimits: { executor: 4, reviewer: 1 } });
        const title = manual ? "Manual first launch" : "Recover first launch";
        const id = makeCard(title);
        const stopped = makeCard("Stopped before chat");
        const failedTitle = "Unavailable worktree, profile " + profile;
        const failed = makeCard(failedTitle);
        const legacy = makeCard("Legacy interrupted launch");
        const { worktree: legacyTree } = cli(project, ["start", legacy]);
        cli(project, ["run-log", legacy], { entries: [{
          id: "project-closed", type: "error", title: "", text: "Project closed.", status: "interrupted",
        }] });
        const first = await start("early-" + profile);
        const tasksToHold = manual ? [stopped, failed] : [id, stopped, failed];
        const held = tasksToHold.map(task => first.ask({ action: "holdBeforeChat", id: task }));
        await wait(async () => (await first.ask({ action: "heldStarts" })).length === held.length, "launches paused before chat creation");
        const peer = await start("early-peer-" + profile);
        if (!manual) {
          await peer.ask({ action: "launch", id });
          assert.equal(await peer.ask({ action: "executorBinding", id }), undefined, "a live launch owns the shared slot");
        }
        assert.ok(await peer.ask({ action: "reserve", role: "executor", task: "fixture-holder" }));
        if (manual) {
          cli(project, ["settings"], { autoMode: false, taskLimits: { executor: 1, reviewer: 1 } });
          const queued = await first.ask({ action: "launch", id });
          assert.equal(queued.ok, true, JSON.stringify(queued));
          assert.equal(await first.ask({ action: "executorBinding", id }), undefined);
          assert.ok(queue(id), "manual start saved a request without a slot");
        }
        const original = show(id);
        assert.equal(original.status, "in_progress");
        assert.equal(original.codexThreadId, undefined);
        writeFileSync(join(original.git.worktree, "prior.txt"), "Preserved");
        const stop = await first.ask({ action: "stopFromWindow", id: stopped });
        assert.equal(queue(stopped), undefined);
        cli(project, ["settings"], { autoMode, taskLimits: { executor: 1, reviewer: 1 } });
        await first.ask({ action: "closeEarlyBoard" });
        await Promise.all(held);
        await exitWorker(first);
        if (!manual) {
          assert.match(JSON.stringify(show(id).history), /project-closed/);
          assert.equal(queue(id)?.earlyLaunch?.cwd, original.git.worktree, "closing before chat must preserve the launch");
        }
        assert.equal(stop.ok, true);
        assert.equal(show(id).codexThreadId, undefined);
        const failedTree = show(failed).git.worktree;
        git("worktree", "remove", failedTree);
        if (!occupied) await exitWorker(peer);
        const reopened = await start("early-reopened-" + profile);
        await reopened.ask({ action: "newWindow" });
        if (occupied) {
          await wait(async () => (await reopened.ask({ action: "frames" })).every(frame =>
            frame.waitingTasks.includes(id) && !frame.waitingTasks.includes(legacy) && !frame.waitingTasks.includes(stopped)),
          "queue visible in both windows");
          const waitingCard = { action: "dom", title };
          await wait(async () => (await reopened.ask(waitingCard)).every(frame => frame.waiting), "visible hourglasses");
          const pending = queue(id);
          const beforeComment = show(id);
          const comment = "Keep the pending first launch";
          const commented = cli(project, ["comment", id], { actor: "user", text: comment });
          assert.equal(commented.revision, beforeComment.revision + 1);
          assert.equal(commented.status, "in_progress");
          await wait(async () => (await reopened.ask({ action: "frames" })).every(frame =>
            frame.board?.tasks.some(task => task.id === id && task.revision === commented.revision)),
          "comment revision visible in both windows");
          const frames = await reopened.ask({ action: "frames" });
          assert.ok(frames.every(frame => frame.waitingTasks.includes(id)), "a comment must preserve the queued launch");
          await wait(async () => (await reopened.ask(waitingCard)).every(frame => frame.waiting), "hourglasses remain after the comment");
          assert.deepEqual(queue(id), pending);
          assert.equal(pending?.earlyLaunch?.cwd, original.git.worktree);
          record(`PASS waiting after comment, manual=${manual}, autoMode=${autoMode}, revision ${commented.revision}`);
          if (output && manual && !autoMode) {
            mkdirSync(output, { recursive: true });
            const viewport = await reopened.ask({ action: "screenshot", path: join(output, "early-launch-queue.png"), earlyViewport: true });
            record("CSS viewport: " + JSON.stringify(viewport));
          }
          await peer.ask({ action: "release", role: "executor", task: "fixture-holder" });
        }
        const owners = occupied ? [peer, reopened] : [reopened];
        const activeOwner = async task => {
          const stoppedControls = await Promise.all(owners.map(worker => worker.ask({ action: "canStop", id: task })));
          return owners[stoppedControls.indexOf(true)];
        };
        const stopRetry = async (task, cwd) => {
          let owner;
          await wait(async () => {
            owner = await activeOwner(task);
            return owner;
          }, "manual retry reached the first turn: " + task);
          assert.equal((await owner.ask({ action: "reviewBinding", id: task }))?.cwd, cwd);
          await owner.ask({ action: "stop", id: task });
          await wait(() => show(task).status === "blocked", "manual retry released the slot: " + task);
        };
        await wait(async () => (await Promise.all(owners.map(worker => worker.ask({ action: "canStop", id })))).some(Boolean),
          "first turn starts after reopening");
        const bindings = await Promise.all(owners.map(worker => worker.ask({ action: "reviewBinding", id })));
        const executions = bindings.filter(Boolean);
        assert.equal(executions.length, 1);
        assert.equal(executions[0].count, 1);
        assert.equal(executions[0].cwd, original.git.worktree);
        assert.equal(readFileSync(join(original.git.worktree, "prior.txt"), "utf8"), "Preserved");
        assert.ok(show(id).codexThreadId);
        await owners[bindings.findIndex(Boolean)].ask({ action: "stop", id });
        await wait(() => show(failed).status === "blocked", "missing worktree reported on the card");
        assert.match(show(failed).blocked.reason, /WORKTREE_MISSING/);
        assert.ok(show(failed).blocked.condition);
        assert.equal(show(stopped).codexThreadId, undefined);
        assert.equal(show(legacy).codexThreadId, undefined);
        assert.equal(queue(legacy), undefined);
        const explanation = await reopened.ask({ action: "retryLegacy" });
        assert.ok(explanation);
        await stopRetry(legacy, legacyTree);
        git("worktree", "add", failedTree, "ai-taskboard/" + failed);
        assert.ok(await reopened.ask({ action: "retryFailed", title: failedTitle }));
        await stopRetry(failed, failedTree);
        const { electron, chrome, node } = await reopened.ask({ action: "versions" });
        record(JSON.stringify({ platform: process.platform, electron, chrome, node }));
        await exitWorker(reopened);
        if (occupied) await exitWorker(peer);
        record(`PASS early launch, manual=${manual}, autoMode=${autoMode}, occupied=${occupied}: one turn, original worktree and recovery actions`);
      }
      break checks;
    }
    if (restartOnly) {
      mkdirSync(project);
      mkdirSync(other);
      cli(other, ["init"], { git: false });
      const git = (...args) => execFileSync("git", args, { cwd: project, env, windowsHide: true, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Fixture");
      cli(project, ["init"]);
      for (const autoMode of [false, true]) {
        cli(project, ["settings"], { autoMode: false, reviewMode: "human", taskLimits: { executor: 8, reviewer: 1 } });
        const cards = ["Continue first", "Continue second", "Explicitly stopped", "Already blocked", "Already cancelled",
          "Already submitted", "Missing worktree", "Missing chat"].map(title => {
          const { id } = cli(project, ["create"], plannedDraft({ title, criteria: ["Preserve previous results"] }));
          cli(project, ["approve", id]);
          const { worktree } = cli(project, ["start", id]);
          return { id, worktree, title };
        });
        const first = await start("restart-" + autoMode);
        const bindings = new Map();
        const show = id => cli(project, ["show", id, "--compact"]);
        for (const { id, worktree } of cards) {
          const launch = await first.ask({ action: "launch", id });
          assert.equal(launch.ok, true, JSON.stringify(launch));
          const thread = show(id).codexThreadId;
          bindings.set(id, { cwd: worktree, thread });
        }
        const [primary, secondary, stopped, blocked, cancelled, submitted, missingTree, missingChat] = cards.map(card => card.id);
        await first.ask({ action: "stop", id: stopped });
        await wait(() => show(stopped).status === "blocked", "explicit stop persisted");
        cli(project, ["block", blocked], { reason: "Fixture blocked", condition: "Manual decision required" });
        cli(project, ["cancel", cancelled], { reason: "Fixture cancelled" });
        const { token } = cli(project, ["preview", submitted]);
        cli(project, ["submit", submitted], { token, noChanges: true, summary: "Prior result", checks: ["Fixture checked"] });
        for (const id of [primary, secondary, missingTree, missingChat]) {
          cli(project, ["progress", id], { summary: "Saved before restart", nextStep: "Continue fixture" });
        }
        writeFileSync(join(bindings.get(primary).cwd, "prior.txt"), "Preserved");
        writeFileSync(join(scratch, "missing-chat"), bindings.get(missingChat).thread);
        cli(project, ["settings"], { autoMode, taskLimits: { executor: 1, reviewer: 1 } });
        const firstExit = once(first.child, "exit");
        if (autoMode) first.child.kill();
        else await first.ask({ action: "quit" });
        await firstExit;
        const runtime = JSON.parse(readFileSync(join(project, ".tasks", "runtime.json"), "utf8"));
        assert.ok(runtime.some(entry => entry.task === primary && entry.restart && entry.kind === (autoMode ? "slot" : "queue")),
          "interrupted execution must be durable: " + JSON.stringify(runtime.filter(entry => entry.task === primary)));
        git("worktree", "remove", bindings.get(missingTree).cwd);
        const restarted = await start(autoMode ? "restart-crashed" : "restart-false");
        const frame = worker => worker.ask({ action: "frames" }).then(frames => frames[0]);
        if (autoMode) {
          await wait(async () => (await frame(restarted)).runningTasks.includes(primary), "live provider protected after desktop death");
          assert.equal(await restarted.ask({ action: "executorBinding", id: primary }), undefined);
          for (const pid of providerPids) { try { process.kill(pid); } catch {} }
        }
        if (!autoMode) {
          assert.equal((await frame(restarted)).board.project, other);
          await wait(async () => Boolean(await restarted.ask({ action: "executorBinding", id: primary }) ||
            await restarted.ask({ action: "executorBinding", id: secondary })), "executor resumes in restored background tab");
          assert.equal(await restarted.ask({ action: "activateFixtureBoard" }), true);
        }
        const peer = await start("restart-peer-" + autoMode);
        const owners = [restarted, peer];
        const resumed = [primary, secondary];
        let firstResumed;
        await wait(async () => {
          const snapshots = await Promise.all(owners.map(frame));
          firstResumed = resumed.find(id => snapshots.every(state => state.runningTasks.includes(id)));
          return firstResumed && snapshots.every(state => state.waitingTasks.includes(resumed.find(id => id !== firstResumed)));
        }, "one resumed executor and one waiting in both processes");
        const nextResumed = resumed.find(id => id !== firstResumed);
        if (output && !autoMode) {
          mkdirSync(output, { recursive: true });
          await wait(async () => (await restarted.ask({ action: "dom" }))[0].waiting, "queue indicator");
          await restarted.ask({ action: "screenshot", path: join(output, "task-restart-queue.png") });
        }
        for (const id of [firstResumed, nextResumed]) {
          await wait(async () => (await Promise.all(owners.map(worker => worker.ask({ action: "canStop", id })))).some(Boolean),
            "resumed executor reached its turn: " + id);
          const seen = await Promise.all(owners.map(worker => worker.ask({ action: "executorBinding", id })));
          assert.deepEqual(seen.filter(Boolean), [bindings.get(id)]);
          const owner = owners[seen.findIndex(Boolean)];
          await owner.ask({ action: "stop", id });
          if (id === firstResumed) await wait(async () => (await frame(restarted)).runningTasks.includes(nextResumed), "slot release drains queue");
        }
        await wait(() => show(missingTree).status === "blocked" && show(missingChat).status === "blocked", "specific recovery errors persisted");
        assert.match(show(missingTree).blocked.reason, /WORKTREE_MISSING/);
        assert.match(show(missingChat).blocked.reason, /no rollout found/);
        for (const id of [missingTree, missingChat]) assert.equal(show(id).summary, "Saved before restart");
        assert.equal(readFileSync(join(bindings.get(primary).cwd, "prior.txt"), "utf8"), "Preserved");
        for (const [id, status] of [[stopped, "blocked"], [blocked, "blocked"], [cancelled, "cancelled"], [submitted, "review"]]) {
          assert.equal(show(id).status, status);
          for (const worker of owners) assert.equal(await worker.ask({ action: "executorBinding", id }), undefined);
        }
        record("PASS " + JSON.stringify({ autoMode, exit: autoMode ? "process kill, live provider, provider exit" : "app.quit with restored background tab",
          limit: 1, bindings: [bindings.get(primary), bindings.get(secondary)], excluded: [stopped, blocked, cancelled, submitted],
          blocked: [show(missingTree).blocked.reason, show(missingChat).blocked.reason], versions: await restarted.ask({ action: "versions" }) }));
        for (const worker of owners) {
          const exited = once(worker.child, "exit");
          await worker.ask({ action: "exit" });
          await exited;
        }
      }
      if (output) writeFileSync(join(output, "task-restart-check.txt"), results.join("\n") + "\n");
      break checks;
    }
    if (recoveryOnly) {
      const git = (...args) => execFileSync("git", args, { cwd: project, env, windowsHide: true, encoding: "utf8" }).trim();
      mkdirSync(project);
      git("init", "-b", "main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.invalid");
      git("commit", "--allow-empty", "-m", "Fixture");
      cli(project, ["init"]);
      cli(project, ["settings"], { autoMode: false, reviewMode: "human" });
      const returned = ["manual", "auto"].map((mode, index) => {
        const thread = "10000000-0000-0000-0000-00000000000" + (index + 1);
        const { id } = cli(project, ["create"], plannedDraft({ title: mode, criteria: ["Recover existing checkout"] }));
        cli(project, ["approve", id]);
        const { task, worktree } = cli(project, ["start", id]);
        cli(project, ["update", id], { codexThreadId: thread });
        git("-C", worktree, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", mode);
        const head = git("rev-parse", task.git.branch);
        const cancelled = cli(project, ["cancel", id], { reason: "Remove checkout" });
        assert.equal(existsSync(worktree), false);
        const draft = cli(project, ["return-to-draft", id], { revision: cancelled.revision });
        cli(project, ["approve", id], { revision: draft.revision });
        return { id, worktree, branch: task.git.branch, head, thread };
      });
      const worker = await start("recovery-profile");
      for (const [index, { id, worktree, branch, head, thread }] of returned.entries()) {
        if (index === 0) assert.equal((await worker.ask({ action: "launch", id })).ok, true);
        else cli(project, ["settings"], { autoMode: true });
        await wait(async () => (await worker.ask({ action: "canStop", id })), "executor launched for " + id);
        assert.deepEqual(await worker.ask({ action: "executorBinding", id }), { cwd: worktree, thread });
        const card = cli(project, ["show", id]);
        assert.equal(card.status, "in_progress");
        assert.equal(card.codexThreadId, thread);
        assert.equal(git("-C", worktree, "symbolic-ref", "HEAD"), branch);
        assert.equal(git("-C", worktree, "rev-parse", "HEAD"), head);
        record("PASS: " + (index === 0 ? "manual launch" : "auto mode") + " restores the checkout and supplies the original chat to the executor");
        await worker.ask({ action: "stop", id });
        await wait(async () => !await worker.ask({ action: "canStop", id }), "executor stopped");
      }
      if (output) {
        mkdirSync(output, { recursive: true });
        writeFileSync(join(output, "worktree-recovery.txt"), [...results, JSON.stringify(await worker.ask({ action: "versions" }))].join("\n") + "\n");
      }
      break checks;
    }
    for (const board of [project, other]) { mkdirSync(board); cli(board, ["init"], { git: false }); cli(board, ["settings"], { autoMode: false, reviewMode: "human", taskLimits: { executor: 1, reviewer: 1 } }); }
    if (hybridOnly) {
      const git = (...args) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8", windowsHide: true }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Taskboard Tests");
      git("config", "user.email", "test@example.invalid");
      git("commit", "--allow-empty", "-m", "chore: initialize fixture");
      const initial = git("rev-parse", "HEAD");
      const { reviewModeVersion } = cli(project, ["settings"], { reviewMode: "reviewer-human", autoMode: true, reviewer: { model: "fixture", effort: "low" } });
      const task = cli(project, ["create"], plannedDraft({ title: "Shared acceptance", criteria: ["Result exists"] }));
      cli(project, ["approve", task.id]);
      const { worktree } = cli(project, ["start", task.id]);
      writeFileSync(join(worktree, "result.txt"), "Checked result");
      const report = ".tasks/qa/review.txt";
      mkdirSync(dirname(join(worktree, report)), { recursive: true });
      writeFileSync(join(worktree, report), "Evidence for the reviewer");
      const { token } = cli(project, ["preview", task.id]);
      const submitted = cli(project, ["submit", task.id], { token, message: "feat: submit fixture",
        summary: "Submitted fixture", checks: ["Read the result"], artifacts: [report] });
      const artifact = cli(project, ["show", task.id]).artifacts[0];
      assert.equal(existsSync(join(worktree, report)), false);
      assert.equal(readFileSync(artifact.file, "utf8"), "Evidence for the reviewer");
      // Prepare CLI-driven cards before opening windows, so no draft discussion owns their executor.
      const external = cli(project, ["create"], plannedDraft({ title: "External result", criteria: ["Result exists"], workingDirectory: project }));
      const dependent = cli(project, ["create"], plannedDraft({ title: "Dependent", criteria: ["Dependency is accepted"], dependencies: [external.id] }));
      cli(project, ["approve", external.id]);
      cli(project, ["start", external.id]);
      cli(project, ["approve", dependent.id]);
      const a = await start("profile-a"), b = await start("profile-b");
      const bothApproved = async () => (await Promise.all([a.ask({ action: "frames" }), b.ask({ action: "frames" })])).flat().every(frame =>
        frame.board.settings.reviewMode === "reviewer-human" &&
        frame.board.tasks.some(card => card.id === task.id && card.status === "review" && card.reviewApproved));
      await wait(bothApproved, "approval in both profiles");
      assert.equal(await a.ask({ action: "reviews" }) + await b.ask({ action: "reviews" }), 1);
      assert.equal(git("rev-parse", "HEAD"), initial);
      await a.ask({ action: "exit" });
      await once(a.child, "exit");
      const restarted = await start("profile-a");
      assert.equal((await restarted.ask({ action: "frames" }))[0].board.tasks.find(card => card.id === task.id).reviewApproved, true);
      const input = { revision: submitted.revision, reviewModeVersion, targetHead: initial, message: "feat: accept fixture" };
      const cancelled = restarted.ask({ action: "acceptFixture", id: task.id, input: { ...input, userAcceptance: true } });
      await wait(async () => await restarted.ask({ action: "confirmations" }) === 1, "native Git confirmation");
      assert.equal(git("rev-parse", "HEAD"), initial);
      await restarted.ask({ action: "answerConfirmation", response: 0 });
      assert.equal((await cancelled).error.code, "ACCEPTANCE_CANCELLED");
      assert.equal(cli(project, ["show", task.id]).status, "review");
      assert.equal(existsSync(artifact.file), true);
      const requests = [restarted, b].map(worker => worker.ask({ action: "acceptFixture", id: task.id, input }));
      await wait(async () => await restarted.ask({ action: "confirmations" }) === 2 && await b.ask({ action: "confirmations" }) === 1,
        "native confirmation in both windows");
      await Promise.all([restarted, b].map(worker => worker.ask({ action: "answerConfirmation", response: 1 })));
      const replies = await Promise.all(requests);
      assert.ok(replies.every(reply => reply.ok && reply.data.status === "done"), JSON.stringify(replies));
      await wait(() => !existsSync(artifact.file), "review artifact removal after native acceptance");
      assert.equal(git("rev-list", "--first-parent", "--count", initial + "..HEAD"), "1");
      assert.equal(await restarted.ask({ action: "reviews" }), 0);
      record("PASS: one reviewer across two profiles; rejected confirmation preserves the Git target and review evidence; two native confirmations produce one integration and remove review evidence");
      cli(project, ["settings"], { autoMode: false });
      const externalToken = cli(project, ["preview", external.id]).token;
      const externalSubmission = cli(project, ["submit", external.id], { token: externalToken,
        noChanges: true, summary: "External result", checks: ["Read the result"] });
      await wait(() => cli(project, ["review", external.id, "--compact"]).awaitingHumanAcceptance, "external result approval");
      const request = restarted.ask({ action: "acceptFixture", id: external.id,
        input: { revision: externalSubmission.revision, targetHead: null, reviewModeVersion } });
      await wait(async () => await restarted.ask({ action: "confirmations" }) === 3, "native confirmation for non-Git result");
      assert.deepEqual(cli(project, ["show", dependent.id]).unfinishedDependencies, [external.id]);
      cli(project, ["settings"], { reviewMode: "human" });
      const updatedSettings = cli(project, ["settings"], { reviewMode: "reviewer-human" });
      await restarted.ask({ action: "answerConfirmation", response: 1 });
      assert.equal((await request).error.code, "REVIEW_MODE_CHANGED");
      assert.deepEqual(cli(project, ["show", dependent.id]).unfinishedDependencies, [external.id]);
      await wait(() => cli(project, ["review", external.id, "--compact"]).awaitingHumanAcceptance, "fresh approval for external result");
      const freshRequest = restarted.ask({ action: "acceptFixture", id: external.id,
        input: { revision: externalSubmission.revision, targetHead: null, reviewModeVersion: updatedSettings.reviewModeVersion } });
      await wait(async () => await restarted.ask({ action: "confirmations" }) === 4, "fresh native confirmation");
      await restarted.ask({ action: "answerConfirmation", response: 1 });
      const accepted = await freshRequest;
      assert.ok(accepted.ok && accepted.data.status === "done", JSON.stringify(accepted));
      assert.deepEqual(cli(project, ["show", dependent.id]).unfinishedDependencies, []);
      assert.equal(git("rev-list", "--first-parent", "--count", initial + "..HEAD"), "1");
      record("PASS: mode change during confirmation invalidates it; result without Git changes unblocks dependencies only after fresh review and confirmation");
      for (const worker of [restarted, b]) await worker.ask({ action: "exhaustQuota" });
      await wait(async () => (await restarted.ask({ action: "frames" })).some(frame =>
        frame.board.settings.autoMode === false && frame.managerQuotaWaiting === true), "quota pause with auto mode off");
      const evidence = "quota-report.txt";
      writeFileSync(join(project, evidence), "Check remains available until closure");
      const submitExternal = title => {
        const card = cli(project, ["create"], plannedDraft({ title, workingDirectory: project }));
        cli(project, ["approve", card.id]);
        cli(project, ["start", card.id]);
        const { token } = cli(project, ["preview", card.id]);
        cli(project, ["submit", card.id], {
          token, noChanges: true, summary: title, checks: ["Read report"], artifacts: [evidence],
        });
        return { id: card.id, file: cli(project, ["show", card.id]).artifacts[0].file };
      };
      const cancel = submitExternal("Cancel under quota");
      const archive = submitExternal("Archive under quota");
      const cancelledFromApp = await restarted.ask({
        action: "boardCommand", command: "cancel", id: cancel.id, input: { reason: "Cancel from application" },
      });
      assert.equal(cancelledFromApp.data?.status, "cancelled", JSON.stringify(cancelledFromApp));
      await wait(() => !existsSync(cancel.file), "artifact removal after application cancellation");
      const release = registerRuntime(project, { kind: "slot", role: "executor", task: archive.id });
      assert.ok(release);
      try {
        cli(project, ["cancel", archive.id], { reason: "Retain evidence until release" });
        assert.equal(existsSync(archive.file), true);
      } finally {
        release();
      }
      const archivedFromApp = await restarted.ask({ action: "boardCommand", command: "archive-cancelled" });
      assert.ok(archivedFromApp.data?.archived.includes(archive.id), JSON.stringify(archivedFromApp));
      await wait(() => !existsSync(archive.file), "artifact removal after application archival");
      record("PASS: application cancellation and archival remove review evidence with auto mode off and exhausted provider quota");
      if (output) {
        mkdirSync(output, { recursive: true });
        writeFileSync(join(output, "reviewer-human-runtime.txt"), results.join("\n") + "\n");
      }
      break checks;
    }
    const tasks = [];
    for (let i = 0; !managerOnly && i < 6; i++) { const task = cli(project, ["create"], plannedDraft({ title: "Isolated concurrency " + i, criteria: ["Fixture completes"], workingDirectory: project })); cli(project, ["approve", task.id]); tasks.push(task.id); }
    const a = await start("profile-a"), b = await start("profile-b");
    await a.ask({ action: "newWindow" });
    const frames = async () => [...await a.ask({ action: "frames" }), ...await b.ask({ action: "frames" })];
    const calls = async () => (await a.ask({ action: "managerCalls" })) + (await b.ask({ action: "managerCalls" }));
    const queueRows = async () => [...await a.ask({ action: "queueRows" }), ...await b.ask({ action: "queueRows" })];
    assert.equal(await a.ask({ action: "reserve", role: "manager" }), true);
    assert.equal(await b.ask({ action: "reserve", role: "manager" }), false);
    for (const phase of ["waiting", "running"]) {
      await a.ask({ action: "managerPhase", phase, lane: "chat" });
      await wait(async () => (await frames()).every(frame => frame.managerBusy && frame.managerRun?.phase === phase &&
        frame.managerWork === null), "shared manager dialogue phase " + phase);
    }
    await a.ask({ action: "release", role: "manager" });
    const binding = join(project, ".tasks", "manager-dialog.json");
    const goal = { objective: "Paused fixture goal", status: "paused" };
    const threadId = "20000000-0000-0000-0000-000000000001";
    writeFileSync(binding, JSON.stringify({ provider: "codex", id: threadId, history: "local", goal }));
    writeFileSync(join(project, ".tasks", "maintenance.json"), JSON.stringify([{
      id: "T-9999:cleanup", task: "T-9999", operation: "cleanup", attempts: 1, retryAt: 0,
      error: { code: "FIXTURE", message: "Closed-card worktree cleanup" },
    }]));
    await a.ask({ action: "startMaintenance" });
    await wait(async () => (await frames()).every(frame => !frame.managerBusy && frame.managerWork?.lane === "maintenance" &&
      frame.managerRun === null), "independent maintenance visible in all windows");
    assert.equal(await b.ask({ action: "reserve", role: "reviewer" }), false);
    assert.equal((await b.ask({ action: "sendNow", text: "Do not steer cleanup" })).error.code, "CHAT_NOT_RUNNING");

    const queuedMessage = "Queued while another window owns the dialogue";
    await a.ask({ action: "reserve", role: "manager" });
    await a.ask({ action: "managerPhase", phase: "running", lane: "chat" });
    await wait(async () => (await frames()).every(frame => frame.managerBusy), "dialogue lock visible");
    await b.ask({ action: "addMessage", text: queuedMessage });
    await wait(async () => (await queueRows()).every(rows => rows.length === 1 && rows[0] === queuedMessage),
      "same queued message in three windows");
    assert.equal(await calls(), 0);
    await b.ask({ action: "dialogue" });
    await b.ask({ action: "checkQueueActions" });
    if (output) {
      mkdirSync(output, { recursive: true });
      await b.ask({ action: "screenshot", path: join(output, "manager-queue.png") });
    }
    await b.ask({ action: "clickSendNow" });
    assert.equal(await calls(), 0);
    await a.ask({ action: "release", role: "manager" });
    await wait(async () => [...await a.ask({ action: "dialogue" }), ...await b.ask({ action: "dialogue" })]
      .every(text => text.includes("Isolated manager is working")), "live manager activity in three windows");
    await wait(async () => await calls() === 1 && (await queueRows()).every(rows => rows.length === 0),
      "queued message delivered across profiles");
    let finalDialogue;
    try {
      await wait(async () => {
        finalDialogue = [...await a.ask({ action: "dialogue" }), ...await b.ask({ action: "dialogue" })];
        return finalDialogue.every(text => text.includes("Isolated manager fixture"));
      }, "final reply in three windows");
    } catch (error) {
      console.error(JSON.stringify({ finalDialogue, history: await a.ask({ action: "history" }) }, null, 2));
      throw error;
    }
    await delay(1200);
    assert.equal(await calls(), 1);
    assert.deepEqual(JSON.parse(readFileSync(binding, "utf8")).goal, goal);
    assert.ok((await frames()).every(frame => frame.managerWork?.lane === "maintenance"));
    assert.equal(await a.ask({ action: "maintenanceCalls" }), 1);
    await a.ask({ action: "finishMaintenance" });
    await wait(async () => (await frames()).every(frame => frame.managerWork === null), "maintenance released");
    record("PASS: closed-card maintenance uses the shared reviewer slot without blocking dialogue or receiving Send Now; paused goal preserved");
    record("PASS: queued text and actions without waiting caption; dialogue lock and exactly one delivery across three windows");
    let expectedCalls = 1;
    for (const outcome of ["finish", "stop", "fail"]) {
      const first = "Hold manager: " + outcome;
      const second = "After " + outcome;
      await a.ask({ action: "addMessage", text: first });
      await wait(async () => await calls() === expectedCalls + 1 && (await frames())
        .every(frame => frame.managerRun?.phase === "running"), "active dialogue before " + outcome);
      await b.ask({ action: "addMessage", text: second });
      await wait(async () => (await queueRows()).every(rows => rows.includes(second)), "durable queue before " + outcome);
      assert.equal(await calls(), expectedCalls + 1);
      const owner = (await a.ask({ action: "hasHeldTurn" })) ? a : b;
      await owner.ask({ action: outcome === "stop" ? "stopManager" : "finishManager" });
      expectedCalls += 2;
      await wait(async () => await calls() === expectedCalls &&
        (await frames()).every(frame => !frame.managerBusy) &&
        (await queueRows()).every(rows => rows.length === (outcome === "fail" ? 1 : 0) &&
          (outcome !== "fail" || rows[0] === first)), "one delivery after " + outcome);
      if (outcome === "fail") await a.ask({ action: "removeFailed" });
    }
    record("PASS: the next queued message was delivered once after reply completion, stop and provider error");

    const crashed = await start("profile-crash-dialogue");
    assert.equal(await crashed.ask({ action: "reserve", role: "manager" }), true);
    await crashed.ask({ action: "managerPhase", phase: "running", lane: "chat" });
    await wait(async () => (await frames()).every(frame => frame.managerBusy), "crash fixture owns dialogue");
    await b.ask({ action: "addMessage", text: "Survives process restart" });
    await wait(async () => (await queueRows()).every(rows => rows.includes("Survives process restart")), "queue saved before restart");
    const crashedExit = once(crashed.child, "exit");
    crashed.child.kill();
    await crashedExit;
    const reloaded = await start("profile-crash-dialogue");
    await wait(async () => await calls() + (await reloaded.ask({ action: "managerCalls" })) === expectedCalls + 1 &&
      [...await frames(), ...await reloaded.ask({ action: "frames" })].every(frame => !frame.managerBusy) &&
      (await queueRows()).every(rows => rows.length === 0), "one delivery after restart");
    const countBeforeFailure = await calls() + await reloaded.ask({ action: "managerCalls" });
    record("PASS: a persisted message survived the dialogue owner's process restart and was delivered once");

    await a.ask({ action: "addMessage", text: "Fixture provider failure" });
    await wait(async () => [...await a.ask({ action: "queueFailures" }), ...await b.ask({ action: "queueFailures" })]
      .every(count => count === 1), "shared terminal queue failure");
    assert.equal(await calls() + await reloaded.ask({ action: "managerCalls" }), countBeforeFailure + 1);
    record("PASS: a terminal failure is visible in every queue without a competing retry");
    const gitBoard = join(scratch, "git-board"), remote = join(scratch, "remote");
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, windowsHide: true, encoding: "utf8" }).trim();
    git(scratch, "init", "--bare", remote);
    git(scratch, "init", "-b", "main", gitBoard);
    git(gitBoard, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Fixture");
    git(gitBoard, "remote", "add", "origin", remote);
    cli(gitBoard, ["init"]);
    await a.ask({ action: "openGitBoard", project: gitBoard });
    await b.ask({ action: "openGitBoard", project: gitBoard });
    await a.ask({ action: "pushFromStatus" });
    await wait(async () => (await a.ask({ action: "gitStatus" })) === "0↓ 0↑" &&
      (await b.ask({ action: "gitStatus" })) === "0↓ 0↑", "both windows show the successful push");
    assert.equal(git(remote, "rev-parse", "refs/heads/main"), git(gitBoard, "rev-parse", "HEAD"));
    await a.ask({ action: "closeGitBoard" });
    await b.ask({ action: "closeGitBoard" });
    record("PASS: desktop Push sends the pinned commit to the local remote and both profiles update their Git counts");
    const boardLock = new DatabaseSync(join(project, ".tasks", ".lock.sqlite"));
    try {
      boardLock.exec("PRAGMA busy_timeout=2000");
      boardLock.exec("BEGIN IMMEDIATE");
      const check = Promise.all([a.ask({ action: "checkInput" }), b.ask({ action: "checkInput" })]);
      let timer;
      try {
        await Promise.race([check, new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error("Board lock delayed window input or bootstrap IPC")), 2000);
        })]);
      } finally { clearTimeout(timer); }
    } finally { boardLock.close(); }
    record("PASS: focus, click and board IPC stay responsive while the board transaction lock is held");
    await a.ask({ action: "addMessage", text: "Hold manager: clear paused goal" });
    await wait(async () => (await frames()).every(frame => frame.managerRun?.phase === "running"), "ordinary reply before goal removal");
    let dialogueOwner;
    for (const worker of [a, b, reloaded]) {
      if (await worker.ask({ action: "hasHeldTurn" })) dialogueOwner = worker;
    }
    assert.ok(dialogueOwner, "The held dialogue has a live owner");
    const otherWindow = dialogueOwner === a ? b : a;
    await otherWindow.ask({ action: "clickClearGoal" });
    await dialogueOwner.ask({ action: "clickClearGoal" });
    await wait(async () => JSON.parse(readFileSync(binding, "utf8")).goal === null, "goal cleared independently of dialogue");
    assert.equal(await a.ask({ action: "goalClearCalls" }) + await b.ask({ action: "goalClearCalls" }), 1);
    if (output) await otherWindow.ask({ action: "screenshot", path: join(output, "goal-cleared-during-dialogue.png") });
    await dialogueOwner.ask({ action: "finishManager" });
    await wait(async () => (await a.ask({ action: "goalPanels" }))[0]?.visible === false &&
      (await b.ask({ action: "goalPanels" }))[0]?.visible === false, "paused goal removed after the ordinary reply");
    assert.equal(await a.ask({ action: "goalClearCalls" }) + await b.ask({ action: "goalClearCalls" }), 1);
    const reopened = await start("profile-reopen-cleared");
    await reopened.ask({ action: "reopenGoalBoard", expectedReply: "Finished held turn" });
    await exitWorker(reopened);
    record("PASS: one provider clear during the ordinary reply, across two processes; reopened board displays the preserved reply without the goal");
    for (const mode of ["resume", true]) {
      await a.ask({ action: "startGoal", mode });
      await wait(async () => (await a.ask({ action: "goalPanels" })).every(
        panel => panel.visible && panel.status === "active"), "active goal visible in both windows");
      if (mode === "resume") {
        const starts = await a.ask({ action: "goalCalls" }) + await b.ask({ action: "goalCalls" });
        assert.equal(starts, 1);
        assert.equal((await b.ask({ action: "resumeGoal" })).ok, true);
        assert.equal(await a.ask({ action: "goalCalls" }) + await b.ask({ action: "goalCalls" }), starts);
        record("PASS: resume from a second process acknowledges the existing goal without another provider start");
      }
      assert.deepEqual((await a.ask({ action: "clearGoal" })).data, null);
      await wait(async () => (await a.ask({ action: "goalPanels" })).every(
        panel => !panel.visible), "cleared goal removed from both open windows");
      assert.equal(JSON.parse(readFileSync(binding, "utf8")).goal, null);
      await a.ask({ action: "finishGoal" });
    }
    await reloaded.ask({ action: "reopenGoalBoard" });
    // The extra profiles can run the same queues as a and b while their boards
    // are open. Finish their lifecycle before testing the two-process topology.
    await exitWorker(reloaded);
    record("PASS: clearing a new or resumed goal removes it from both windows and from the reopened board");
    if (managerOnly) {
      if (output) writeFileSync(join(output, "shared-runtime.txt"), results.join("\n") + "\n");
      break checks;
    }
    const expectCount = async (total, desktops = [a, b]) => {
      await wait(async () => {
        const windows = (await Promise.all(desktops.map(worker => worker.ask({ action: "agentTrace" }))))
          .flatMap(desktop => desktop.windows);
        return windows.length > 0 && windows.every(window => window.total === total && window.count === String(total));
      }, "all windows count " + total);
    };
    const runtimeEntries = () => {
      const runtimePath = join(project, ".tasks", "runtime.json");
      return existsSync(runtimePath) ? JSON.parse(readFileSync(runtimePath, "utf8")) : [];
    };
    const probe = pid => {
      try {
        process.kill(pid, 0);
        return { pid, alive: true };
      } catch (error) {
        return { pid, probeError: error.code };
      }
    };
    const traceAgents = async (label, desktopsToTrace = [a, b]) => {
      const runtime = runtimeEntries();
      const processes = [...new Set([...desktopsToTrace.map(worker => worker.child.pid), ...runtime.flatMap(entry => [entry.owner, entry.pid])])]
        .filter(pid => Number.isInteger(pid) && pid > 0)
        .map(probe);
      const desktops = await Promise.all(desktopsToTrace.map(worker => worker.ask({ action: "agentTrace" })));
      record(JSON.stringify({ label, processes, runtime: runtime.map(({ id, owner, parent, kind, task, pid, role }) =>
        ({ id, owner, parent, kind, task, pid, role })), desktops }));
    };
    await a.ask({ action: "restoreBoards" });
    await delay(11000);
    await expectCount(0);
    await a.ask({ action: "closeRestored" });
    record("PASS: restored boards with autoMode off and no goals stay at zero while idle");
    const race = await Promise.all([a.ask({ action: "launch", id: tasks[0] }), b.ask({ action: "launch", id: tasks[1] })]);
    assert.ok(race.every(result => result.ok), JSON.stringify(race));
    assert.equal(race.filter(result => result.data.codexThreadId).length, 1, JSON.stringify(race));
    const firstRunning = Boolean(race[0].data.codexThreadId);
    const owner = firstRunning ? a : b, peer = firstRunning ? b : a;
    const runningId = firstRunning ? tasks[0] : tasks[1], queued = firstRunning ? tasks[1] : tasks[0];
    await expectCount(1);
    await wait(async () => (await frames()).every(frame => frame.runningTasks.includes(runningId)), "shared running task");
    const duplicate = await peer.ask({ action: "launch", id: runningId }); assert.equal(duplicate.ok, false);
    if (output) {
      mkdirSync(output, { recursive: true });
      await a.ask({ action: "screenshot", path: join(output, "process-a-running.png") });
      await b.ask({ action: "screenshot", path: join(output, "process-b-running.png") });
    }
    record("PASS: concurrent launches give one provider and one queued request across three windows");
    const repeated = await Promise.all([a, b].map(worker => worker.ask({ action: "launch", id: queued })));
    assert.ok(repeated.every(result => result.ok), JSON.stringify(repeated));
    await wait(async () => (await frames()).every(frame => frame.waitingTasks.includes(queued)), "shared waiting task");
    await wait(async () => [...await a.ask({action:"dom"}), ...await b.ask({action:"dom"})].every(view => view.waiting), "rendered waiting state in three windows");
    await wait(async () => [...await a.ask({action:"order"}), ...await b.ask({action:"order"})].every(view =>
      view.execution[0] === "Isolated concurrency " + tasks.indexOf(runningId)), "running executor ahead of newer queued card");
    if (output) await peer.ask({ action: "screenshot", path: join(output, "waiting.png") });
    await owner.ask({ action: "stop", id: runningId });
    await wait(async () => (await frames()).every(frame => frame.runningTasks.includes(queued) && !frame.waitingTasks.includes(queued)), "queue continues after release");
    await expectCount(1);
    try {
      await wait(async () => (await Promise.all([a, b].map(worker => worker.ask({ action: "canStop", id: queued })))).some(Boolean),
        "queued agent has registered its stop control");
    } catch (error) {
      await traceAgents("queued stop control timeout");
      throw error;
    }
    await Promise.all([a.ask({ action: "stop", id: queued }), b.ask({ action: "stop", id: queued })]); await expectCount(0);
    record("PASS: both processes can repeat the waiting request; one provider starts it after release");
    assert.equal(await a.ask({ action: "reserve", role: "reviewer" }), true);
    assert.equal(await b.ask({ action: "reserve", role: "reviewer" }), false);
    await a.ask({ action: "release", role: "reviewer" });
    assert.equal(await b.ask({ action: "reserve", role: "reviewer" }), true);
    await b.ask({ action: "release", role: "reviewer" });
    const discussion = await a.ask({ action: "discussion", id: tasks[3] }); assert.ok(discussion);
    await wait(() => b.ask({ action: "reserve", role: "executor" }), "executor slot is released after the provider turn");
    assert.equal(await b.ask({ action: "reserve", role: "executor", other: true }), true);
    await b.ask({ action: "release", role: "executor" }); await b.ask({ action: "release", role: "executor", other: true });
    await a.ask({ action: "endDiscussion" }); await expectCount(0);
    record("PASS: manager/reviewer limits cross processes; discussion uses no executor slot; boards isolated");
    cli(project, ["settings"], { autoMode: false, reviewMode: "reviewer", taskLimits: { executor: 2, reviewer: 2 } });
    await wait(async () => (await frames()).every(frame => frame.board.settings.reviewMode === "reviewer" && frame.board.settings.taskLimits.executor === 2), "settings propagation");
    cli(project, ["settings"], { reviewMode: "human", taskLimits: { executor: 1, reviewer: 1 }, autoMode: true });
    await expectCount(1);
    cli(project, ["settings"], { autoMode: false });
    await wait(async () => (await frames()).every(frame => !frame.board.settings.autoMode), "auto false propagation");
    let automatic;
    await wait(async () => {
      const entries = runtimeEntries();
      const slot = entries.find(entry => entry.kind === "slot" && entry.role === "executor");
      if (!slot) return false;
      const worker = [a, b].find(candidate => candidate.child.pid === slot.owner);
      assert.ok(worker, "executor slot must belong to one of the two test processes");
      if (!await worker.ask({ action: "canStop", id: slot.task })) return false;
      const provider = entries.find(entry => entry.kind === "provider" && entry.parent === slot.id);
      assert.ok(provider, "executor must have a provider");
      automatic = { worker, slot, pid: provider.pid };
      return true;
    }, "automatic executor stop control");
    await traceAgents("before stop");
    assert.equal(probe(automatic.pid).alive, true);
    assert.equal((await automatic.worker.ask({ action: "stopFromWindow", id: automatic.slot.task })).ok, true);
    try {
      await expectCount(0);
      await delay(1300);
      await expectCount(0);
      assert.equal(probe(automatic.pid).probeError, "ESRCH");
      assert.ok(!runtimeEntries().some(entry => entry.id === automatic.slot.id || entry.pid === automatic.pid));
    } catch (error) {
      await traceAgents("stop timeout");
      throw error;
    }
    await traceAgents("after stop");
    record("PASS: limits, review mode, statuses and autoMode propagate; auto false prevents subsequent starts");
    await a.ask({ action: "failNext" });
    const failed = await a.ask({ action: "launch", id: tasks[4] }); assert.equal(failed.ok, false);
    assert.equal(await b.ask({ action: "reserve", role: "executor" }), true); await b.ask({ action: "release", role: "executor" });
    // A fixture provider intentionally survives desktop death, exercising the
    // conservative recovery path instead of assuming stdin death ends a turn.
    const resumed = cli(project, ["show", tasks[5], "--compact"]);
    if (resumed.status === "blocked") cli(project, ["resume", tasks[5]], { reason: "isolated crash scenario" });
    const launched = await a.ask({ action: "launch", id: tasks[5] }); assert.equal(launched.ok, true, JSON.stringify(launched));
    await expectCount(1);
    const crashRuntime = runtimeEntries();
    const crashSlot = crashRuntime.find(entry => entry.kind === "slot" && entry.task === tasks[5]);
    assert.equal(crashSlot?.owner, a.child.pid);
    const crashProvider = crashRuntime.find(entry => entry.kind === "provider" && entry.parent === crashSlot.id);
    assert.ok(crashProvider);
    assert.equal(probe(crashProvider.pid).alive, true);
    await traceAgents("before desktop crash");
    await a.ask({ action: "stopWatches" });
    const crashedOwnerExit = once(a.child, "exit");
    a.child.kill();
    await crashedOwnerExit;
    const restarted = await start("profile-restarted");
    await wait(async () => (await restarted.ask({ action: "frames" })).every(frame => frame.runningTasks.includes(tasks[5])), "restart sees orphan provider");
    assert.equal((await restarted.ask({ action: "launch", id: tasks[5] })).ok, false);
    await expectCount(1, [b, restarted]);
    assert.equal(probe(crashSlot.owner).probeError, "ESRCH");
    assert.equal(probe(crashProvider.pid).alive, true);
    await traceAgents("live provider after desktop crash", [b, restarted]);
    process.kill(crashProvider.pid);
    let recovered;
    try {
      await wait(async () => {
        const candidates = [b, restarted];
        const controls = await Promise.all(candidates.map(worker => worker.ask({ action: "canStop", id: tasks[5] })));
        assert.ok(controls.filter(Boolean).length <= 1, "one owner may recover the executor");
        recovered = candidates[controls.indexOf(true)];
        return recovered;
      }, "dead owner and provider reclaimed and continued");
    } catch (error) {
      await traceAgents("provider recovery timeout", [b, restarted]);
      throw error;
    }
    await expectCount(1, [b, restarted]);
    assert.equal(probe(crashProvider.pid).probeError, "ESRCH");
    assert.ok(!runtimeEntries().some(entry => entry.id === crashSlot.id || entry.pid === crashProvider.pid));
    await traceAgents("recovered executor", [b, restarted]);
    assert.equal((await recovered.ask({ action: "stopFromWindow", id: tasks[5] })).ok, true);
    await expectCount(0, [b, restarted]);
    assert.equal(await restarted.ask({ action: "reserve", role: "executor" }), true);
    assert.equal(await b.ask({ action: "reserve", role: "executor" }), false);
    await restarted.ask({ action: "release", role: "executor" });
    await traceAgents("released executor", [b, restarted]);
    record("PASS: launch failure releases slot; restart preserves living orphan; provider death reclaims slot");
    cli(project, ["settings"], { taskLimits: { executor: 6, reviewer: 7 } });
    const makeCards = (name, review) => Array.from({ length: 7 }, (_, index) => {
      const task = cli(project, ["create"], plannedDraft({ title: name + " " + index, criteria: ["Fixture completes"], workingDirectory: project }));
      cli(project, ["approve", task.id]);
      cli(project, ["start", task.id, "--compact"]);
      if (review) {
        const preview = cli(project, ["preview", task.id, "--compact"]);
        cli(project, ["submit", task.id, "--compact"], { token: preview.token, noChanges: true, summary: "Test submission", checks: ["Fixture checked"] });
      }
      return task.id;
    });
    const execution = makeCards("Execution order", false), reviews = makeCards("Review order", true);
    await Promise.all([b, restarted].map(worker => worker.ask({ action: "compactWindows" })));
    const readOrder = async () => [...await b.ask({ action: "order" }), ...await restarted.ask({ action: "order" })];
    let idleOrder;
    try {
      await wait(async () => {
        idleOrder = await readOrder();
        return idleOrder.every(view => view.execution[0] === "Execution order 6" &&
          view.review[0] === "Review order 6" && view.more && !view.execution.includes("Execution order 0") &&
          !view.review.includes("Review order 0"));
      }, "idle order and collapsed batches");
    } catch (error) { throw new Error(error.message + ": " + JSON.stringify(idleOrder)); }
    await restarted.ask({ action: "focusOrder" });
    await b.ask({ action: "openOrderDialog" });
    for (const id of execution.slice(0, 6)) assert.equal(await b.ask({ action: "reserve", role: "executor", task: id }), true);
    assert.equal(await b.ask({ action: "reserve", role: "reviewer", task: "review:" + reviews[0] }), true);
    assert.equal(await b.ask({ action: "reserve", role: "reviewer", task: reviews[1] }), true);
    const executionPrefix = [5, 4, 3, 2, 1, 0].map(index => "Execution order " + index);
    await wait(async () => (await readOrder()).every(view =>
      JSON.stringify(view.execution.slice(0, 6)) === JSON.stringify(executionPrefix) &&
      view.review[0] === "Review order 1" && view.review[1] === "Review order 0"), "active groups sorted before batch limit");
    assert.ok(await b.ask({ action: "discussion", id: execution[6] }));
    assert.ok(await restarted.ask({ action: "discussion", id: reviews[6] }));
    await wait(async () => [...await b.ask({ action: "frames" }), ...await restarted.ask({ action: "frames" })].every(frame =>
      frame.replyingTasks.includes(execution[6]) && frame.replyingTasks.includes(reviews[6])), "shared discussions in both columns");
    await delay(1200); // Allow the fallback runtime poll to deliver the frame to the other renderers.
    for (const view of await readOrder()) {
      assert.deepEqual(view.execution.slice(0, 6), executionPrefix);
      assert.deepEqual(view.review.slice(0, 2), ["Review order 1", "Review order 0"]);
    }
    await b.ask({ action: "endDiscussion" });
    await restarted.ask({ action: "endDiscussion" });
    record("PASS: standalone discussions in both columns stay below active execution, review and repair");
    assert.equal(await restarted.ask({ action: "orderFocusPreserved" }), true);
    assert.equal(await b.ask({ action: "orderDialogPreserved" }), true);
    if (output) await restarted.ask({ action: "screenshot", path: join(output, "active-order.png") });
    for (const id of execution.slice(0, 6)) await b.ask({ action: "release", role: "executor", task: id });
    await b.ask({ action: "release", role: "reviewer", task: "review:" + reviews[0] });
    await b.ask({ action: "release", role: "reviewer", task: reviews[1] });
    await wait(async () => (await readOrder()).every(view => view.execution[0] === "Execution order 6" && view.review[0] === "Review order 6"), "idle order restored");
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(await restarted.ask({ action: "reserve", role: "reviewer", task: "review:" + reviews[0] }), true);
      await wait(async () => (await readOrder()).every(view => view.review[0] === "Review order 0"), "repeated review starts");
      await restarted.ask({ action: "release", role: "reviewer", task: "review:" + reviews[0] });
      await wait(async () => (await readOrder()).every(view => view.review[0] === "Review order 6"), "repeated review ends");
    }
    record("PASS: active-first ordering in both columns across processes, including repeat review, repair, multiple runs and idle order; focus, scroll and dialog preserved");
    await restarted.ask({ action: "focusReviewMore", overflow: true });
    for (const id of reviews.slice(0, -1)) assert.equal(await b.ask({ action: "reserve", role: "reviewer", task: "review:" + id }), true);
    await wait(async () => (await readOrder()).every(view => view.review[0] === "Review order 5"), "six active reviews sorted first");
    await wait(() => restarted.ask({ action: "reviewMoreFitRetried" }), "last inactive card tried and removed");
    const focus = await restarted.ask({ action: "reviewMoreFocusRestored" });
    assert.equal(focus.restored, true, JSON.stringify(focus));
    assert.deepEqual(focus.scroll, focus.initialScroll, "scroll after rejected fit");
    await restarted.ask({ action: "resetReviewFit" });
    for (const id of reviews.slice(0, -1)) await b.ask({ action: "release", role: "reviewer", task: "review:" + id });
    await wait(async () => (await readOrder()).every(view => view.review[0] === "Review order 6" && view.review.length < reviews.length), "idle review batch restored");
    record("PASS: rejected fit restores focus to Show more without scrolling");
    await restarted.ask({ action: "focusReviewMore" });
    for (const id of reviews) assert.equal(await b.ask({ action: "reserve", role: "reviewer", task: "review:" + id }), true);
    await wait(async () => (await readOrder()).every(view => view.review.length === reviews.length), "all review cards visible after activation");
    assert.equal(await restarted.ask({ action: "reviewMoreFocusTransferred" }), true);
    for (const id of reviews) await b.ask({ action: "release", role: "reviewer", task: "review:" + id });
    record("PASS: when activity removes Show more, focus moves to a newly shown card without scrolling");
    if (output) { mkdirSync(output, { recursive: true }); await restarted.ask({ action: "screenshot", path: join(output, "shared-windows.png") }); writeFileSync(join(output, "shared-runtime.txt"), results.join("\n") + "\n"); }
  } catch (error) {
    if (output) { mkdirSync(output, { recursive: true }); writeFileSync(join(output, "failure.txt"), error.stack + "\n" + workers.map(worker => worker.logs).join("\n")); }
    throw error;
  } finally {
    await Promise.all(workers.map(async worker => {
      const child = worker.child;
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      if (!child.killed) {
        try { await worker.ask({ action: "exit" }); } catch { child.kill(); }
      }
      await exited;
    }));
    for (const pid of providerPids) { try { process.kill(pid); } catch {} }
    await delay(1000);
    for (const pid of providerPids) assert.throws(() => process.kill(pid, 0), "fixture provider must be dead");
    if (process.platform === "win32") {
      // Windows Git uses hidden metadata and read-only loose objects.
      const modules = join(scratch, "node_modules");
      if (existsSync(modules)) rmSync(modules);
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
        $ErrorActionPreference = 'Stop'
        $base = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar)
        $fixture = [IO.Path]::GetFullPath($env:TASKBOARD_SHARED_RUNTIME_FIXTURE)
        if ([IO.Path]::GetDirectoryName($fixture) -ne $base -or [IO.Path]::GetFileName($fixture) -notlike 'taskboard-shared-runtime-*') {
          throw 'Unexpected fixture directory'
        }
        $flags = [IO.FileAttributes]::ReadOnly -bor [IO.FileAttributes]::Hidden
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($fixture, '*', [IO.SearchOption]::AllDirectories)) {
          $attributes = [IO.File]::GetAttributes($entry)
          if ($attributes -band $flags) { [IO.File]::SetAttributes($entry, $attributes -band (-bnot $flags)) }
        }
        Remove-Item -LiteralPath $fixture -Recurse
      `], { env: { ...process.env, TASKBOARD_SHARED_RUNTIME_FIXTURE: scratch }, windowsHide: true });
    } else rmSync(scratch, { recursive: true, maxRetries: 10, retryDelay: 200 });
    assert.equal(existsSync(scratch), false);
    console.log("PASS: private profiles, boards and fixture providers cleaned");
  }
} else {
  keepCheckWindowsHidden();
  const { app, BrowserWindow, dialog } = require("electron"), { transformSync } = require("esbuild");
  const scratch = process.argv[3], name = process.argv[4], project = join(scratch, "board"), other = join(scratch, "other");
  const memoryStartup = name === "memory" ? [] : undefined;
  const startupStarted = performance.now();
  const startupPhase = (phase, details = {}) => {
    const entry = { phase, elapsedMs: Math.round(performance.now() - startupStarted), ...details };
    memoryStartup.push(entry);
    // The parent includes stderr in the failure report even if readiness never completes.
    console.error("Memory fixture startup: " + JSON.stringify(entry));
  };
  app.setPath("userData", join(scratch, name)); app.setPath("appData", join(scratch, "app-data-" + name));
  app.disableHardwareAcceleration(); app.requestSingleInstanceLock = () => true;
  const restartOnly = process.argv.includes("--task-restart-only");
  if (restartOnly) dialog.showMessageBox = async () => ({ response: 1 });
  const runs = new Map(), leases = new Map(), pids = new Set(), providerRequests = new Map(); let failNext = false, providerSequence = 0;
  const executorBindings = new Map();
  const reviewBindings = new Map();
  let gitWindow;
  const active = await import(new URL("../src/desktop/active-runs.ts", import.meta.url));
  const settingsFixture = process.argv.includes("--settings-delivery-only") ? settingsDeliveryFixture(project) : undefined;
  let managerCalls = 0, maintenanceCalls = 0, goalClearCalls = 0, goalCalls = 0, heldTurn, goalDone, goalRequest, goalMode;
  globalThis.runtimeCheckUpdateGoal = async (_profile, _project, _thread, action) => {
    assert.equal(action.kind, "clear");
    goalClearCalls++;
    return null;
  };
  const maintenanceDone = Promise.withResolvers();
  globalThis.runtimeCheckReply = async (_profile, _project, text, _images, _action, _tools, _instructions, _signal, hooks) => {
    if (settingsFixture) return settingsFixture.reply(_project, _instructions, hooks, _signal);
    if (hooks.goal || hooks.resumeGoal) {
      goalCalls++;
      goalDone = Promise.withResolvers();
      if (!hooks.id) hooks.save("20000000-0000-0000-0000-000000000001");
      hooks.onGoalControl(async ({ kind }) => {
        assert.equal(kind, "clear");
        hooks.onGoal(null);
        return null;
      });
      hooks.onGoal({ objective: hooks.goal ?? "Paused fixture goal", status: "active" });
      hooks.onGoalSet();
      await goalDone.promise;
      return { text: "", goalStatus: "cleared" };
    }
    if (hooks.role === "reviewer") {
      assert.equal(hooks.id, undefined);
      assert.equal(hooks.resumeGoal, false);
      maintenanceCalls++;
      hooks.onControl({ steer: async () => assert.fail("Maintenance received a user message") });
      await maintenanceDone.promise;
      return { text: "Isolated maintenance fixture" };
    }
    managerCalls++;
    if (text === "Fixture provider failure") throw Error("Isolated provider failure");
    if (text.startsWith("Hold manager: ")) {
      heldTurn = Promise.withResolvers();
      hooks.onControl({ interrupt: async () => heldTurn.resolve("stop") });
      if (!text.endsWith("fail")) hooks.onMessage(hooks.messageId);
      const result = await heldTurn.promise;
      heldTurn = undefined;
      if (result === "stop") return { interrupted: true };
      if (text.endsWith("fail")) throw Error("Isolated active-turn failure");
      return { text: "Finished held turn" };
    }
    hooks.onActivity([{ id: "fixture-live", type: "agentMessage", title: "", text: "Isolated manager is working", phase: "commentary", status: "inProgress" }]);
    await delay(3000);
    return { text: "Isolated manager fixture" };
  };
  const heldStarts = new Map();
  globalThis.runtimeCheckStart = async (
    _client, board, _cwd, task, _activity, _usage, signal, beforeTurn, _profile, _recoveringThread, strict,
    _onUserMessage, _linkBeforeTools, _recoverWithoutProbe, onTurnRequest,
  ) => {
    if (heldStarts.has(task.id)) {
      heldStarts.set(task.id, true);
      while (!signal.aborted) await delay(30);
      signal.throwIfAborted();
    }
    if (failNext) { failNext = false; throw Error("Isolated provider launch failure"); }
    const failedReviewLaunch = join(scratch, "failed-review-launch");
    if (existsSync(failedReviewLaunch) && task.id === readFileSync(failedReviewLaunch, "utf8")) {
      throw Error("Isolated review launch failure");
    }
    if (restartOnly && existsSync(join(scratch, "missing-chat")) &&
        task.codexThreadId === readFileSync(join(scratch, "missing-chat"), "utf8")) {
      assert.equal(strict, true);
      throw Error("no rollout found for thread id " + task.codexThreadId);
    }
    executorBindings.set(task.id, { cwd: _cwd, thread: task.codexThreadId });
    const request = ++providerSequence;
    const pid = await new Promise(resolve => { providerRequests.set(request, resolve); process.send({spawnProvider: request}); });
    pids.add(pid);
    const provider = active.trackProvider(board, pid), finish = provider.run(() => active.trackActiveRun(board));
    const threadId = task.codexThreadId ?? ("10000000-0000-0000-0000-" + String(pid).padStart(12, "0"));
    const queued = await beforeTurn(threadId);
    const clientId = queued?.clientId ?? (onTurnRequest ? randomUUID() : undefined);
    const turnId = "turn-" + pid;
    if (clientId) {
      onTurnRequest?.({ threadId, clientId });
      onTurnRequest?.({ threadId, clientId, turnId });
      queued?.accepted?.(turnId);
    }
    reviewBindings.set(task.id, { cwd: _cwd, thread: task.codexThreadId, description: task.description,
      criteria: task.criteria, feedback: task.feedback, count: (reviewBindings.get(task.id)?.count ?? 0) + 1 });
    const interrupt = () => { try { process.kill(pid); } catch {} };
    signal?.addEventListener("abort", interrupt, { once: true });
    const completion = new Promise(resolve => {
      const timer = setInterval(() => {
        try { process.kill(pid, 0); } catch {
          clearInterval(timer); finish(); provider(); runs.delete(task.id);
          signal?.removeEventListener("abort", interrupt);
          resolve({ interrupted: true, reason: "Isolated fixture finished" });
        }
      }, 50);
    });
    const control = { threadId, completion, interrupt, steer: async () => {} };
    runs.set(task.id, control); return control;
  };
  const sourceUrl = new URL("../src/desktop/main.ts", import.meta.url);
  let source = readFileSync(sourceUrl, "utf8");
  const startImport = "startCodexRun, writeProbeTimeoutCode";
  assert.ok(source.includes(startImport), "Missing executor launch fixture anchor");
  source = source.replace(startImport, "startCodexRun as unusedStartCodexRun, writeProbeTimeoutCode")
    .replace('codexStatus, configuredCodex,', 'codexStatus, configuredCodex as unusedConfiguredCodex,')
    .replace('replyToBoard, replyToTask', 'replyToBoard as unusedReplyToBoard, replyToTask')
    .replace('reviewWithCodex, updateBoardGoal', 'reviewWithCodex, updateBoardGoal as unusedUpdateBoardGoal');
  source = 'const configuredCodex = async () => ({}); const startCodexRun = globalThis.runtimeCheckStart; const replyToBoard = globalThis.runtimeCheckReply; const updateBoardGoal = globalThis.runtimeCheckUpdateGoal;\n' + source;
  if (name === "memory") {
    startupPhase("import-main");
    const createWindow = "const window = new BrowserWindow({";
    assert.ok(source.includes(createWindow), "Missing memory fixture window anchor");
    source = source.replace(createWindow, createWindow + " show: false, focusable: false,");
    app.on("browser-window-created", (_event, window) => {
      const failVisibility = () => {
        console.error("A memory fixture window was shown or focused.");
        app.exit(1);
      };
      assert.equal(window.isVisible(), false, "The memory fixture window must start hidden");
      window.show = failVisibility;
      window.showInactive = failVisibility;
      window.focus = failVisibility;
      window.on("show", failVisibility);
      window.on("focus", failVisibility);
      const contents = window.webContents;
      startupPhase("window-created", { visible: window.isVisible(), focused: window.isFocused() });
      let pidProbe;
      contents.once("did-start-loading", () => {
        startupPhase("navigation-started");
        pidProbe = setInterval(() => {
          const pid = contents.getOSProcessId();
          if (pid > 0) {
            startupPhase("renderer-pid-observed", { pid });
            clearInterval(pidProbe);
          }
        }, 50);
      });
      contents.once("dom-ready", () => startupPhase("dom-ready"));
      contents.once("did-finish-load", () => startupPhase("navigation-finished"));
      contents.once("did-fail-load", (_event, code, reason) => startupPhase("navigation-failed", { code, reason }));
      contents.once("destroyed", () => clearInterval(pidProbe));
      contents.setBackgroundThrottling(false);
    });
  }
  if (settingsFixture) source = settingsFixture.instrument(source);
  let reviews = 0, confirmations = 0, pendingConfirmation, quotaExhausted = false;
  if (process.argv.includes("--reviewer-human-only")) {
    globalThis.runtimeCheckLimits = async () => [{
      provider: "Codex",
      state: quotaExhausted ? "ready" : "unknown",
      windows: quotaExhausted ? [{ name: "Codex", remaining: 0 }] : [],
      observedAt: Date.now(),
    }];
    dialog.showMessageBox = async (_window, options) => {
      assert.equal(options.defaultId, 0);
      assert.equal(options.cancelId, 0);
      assert.match(options.detail, /T-\d+/);
      confirmations++;
      return { response: await new Promise(resolve => { pendingConfirmation = resolve; }) };
    };
    globalThis.runtimeCheckReview = async () => {
      reviews++;
      await delay(1200);
      return { summary: "Checked the result", findings: [], needsHuman: false, evidence: ["Result exists"] };
    };
    source = source.replace(", reviewWithCodex,", ", reviewWithCodex as unusedReviewWithCodex,");
    source = "const reviewWithCodex = globalThis.runtimeCheckReview;\n" + source;
    source = source.replace("readCodexLimits, type QuotaWait", "readCodexLimits as unusedReadCodexLimits, type QuotaWait");
    source = "const readCodexLimits = globalThis.runtimeCheckLimits;\n" + source;
  }
  source = source.replaceAll("import.meta.url", JSON.stringify(sourceUrl.href)).replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href));
  const entry = join(scratch, name + ".mjs");
  writeFileSync(entry, transformSync(source + "\nglobalThis.sharedCheck = {createWindow,activateTab,windowStates,launchTask,agentSlots,reserveAgent,scheduleAgentWork,scheduleMaintenance,activeAgents,subscriptions,updateQuota};", { loader: "ts", format: "esm" }).code);
  if (name === "memory" || (restartOnly && name === "restart-false")) {
    const profile = app.getPath("userData"), layout = join(profile, "project-tabs.json");
    mkdirSync(profile, { recursive: true });
    const activeProject = name === "memory" ? project : other;
    if (!existsSync(layout)) writeFileSync(layout, JSON.stringify([{ projects: [other, project], active: activeProject }]));
  } else process.argv.push("--project", project);
  require(entry);
  const ready = wait(async () => {
    const window = BrowserWindow.getAllWindows()[0];
    return window?.webContents.executeJavaScript("window.taskboard?.bootstrap().then(frame => Boolean(frame.board) && !frame.loading)");
  }, "initial window", memoryStartup ? memoryStartupTimeout : undefined);
  const mainWindow = ready.then(() => BrowserWindow.getAllWindows()[0]);
  process.on("message", async command => {
    if (command.providerSpawned) { providerRequests.get(command.providerSpawned)?.(command.pid); providerRequests.delete(command.providerSpawned); return; }
    try {
      await ready;
      const qa = globalThis.sharedCheck; let data;
      if (settingsFixture && command.action.startsWith("settings:")) {
        data = await settingsFixture.command(command, qa, BrowserWindow);
      }
      const board = command.other ? other : project, key = command.role + (command.other ? ":other" : "") + (command.task ?? "");
      if (command.action === "ready") {
        if (memoryStartup) {
          startupPhase("board-ready");
        }
        data = memoryStartup ?? true;
      }
      if (command.action.startsWith("memory")) {
        data = await memoryWindowAction(command, await mainWindow, { app, BrowserWindow, project, other, wait });
      }
      if (command.action === "quit") setImmediate(() => app.quit());
      if (command.action === "activateFixtureBoard") {
        const owner = [...qa.windowStates.values()][0];
        const tab = owner.tabs.find(tab => tab.project === project);
        assert.ok(tab);
        qa.activateTab(owner, tab);
        data = true;
      }
      if (command.action === "reviews") data = reviews;
      if (command.action === "confirmations") data = confirmations;
      if (command.action === "answerConfirmation") {
        const answer = pendingConfirmation;
        assert.ok(answer, "native confirmation is pending");
        pendingConfirmation = undefined;
        answer(command.response);
        data = true;
      }
      if (command.action === "acceptFixture") data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
        `window.taskboard.command("accept", ${JSON.stringify(command.id)}, ${JSON.stringify(command.input)})`);
      if (command.action === "boardCommand") {
        const name = JSON.stringify(command.command);
        const id = JSON.stringify(command.id) ?? "undefined";
        const input = JSON.stringify(command.input) ?? "undefined";
        data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(`window.taskboard.command(${name}, ${id}, ${input})`);
      }
      if (command.action === "exhaustQuota") {
        quotaExhausted = true;
        qa.updateQuota({});
        data = true;
      }
      if (command.action === "versions") data = process.versions;
      if (command.action === "executorBinding") data = executorBindings.get(command.id);
      if (command.action === "reviewBinding") data = reviewBindings.get(command.id);
      if (command.action === "restoreBoards") { const state = qa.createWindow([project, other]); await state.ready; globalThis.restoredCheckWindow = state.window; data = true; }
      if (command.action === "closeRestored") { globalThis.restoredCheckWindow.close(); data = true; }
      if (command.action === "newWindow") { const state = qa.createWindow([project]); await state.ready; data = true; }
      if (command.action === "compactWindows") for (const win of BrowserWindow.getAllWindows()) win.setSize(700, 550);
      if (command.action === "dom") {
        data = await Promise.all(BrowserWindow.getAllWindows().map(win => win.webContents.executeJavaScript(`(() => {
          const title = ${JSON.stringify(command.title ?? null)};
          const cards = [...document.querySelectorAll('.task-card')];
          const waiting = cards.some(card =>
            (!title || card.querySelector('strong')?.textContent === title) && card.querySelector('.task-queue-indicator'));
          return { count: Number(document.querySelector('#status-agents span')?.textContent), waiting };
        })()`)));
      }
      if (command.action === "order") data = await Promise.all(BrowserWindow.getAllWindows().map(win => win.webContents.executeJavaScript(`(() => {
        const titles = state => [...document.querySelectorAll('#lane-cards-' + state + ' .task-card-heading strong')].map(node => node.textContent);
        return { execution: titles('in_progress'), review: titles('review'), more: Boolean(document.querySelector('#lane-cards-in_progress .lane-more')) };
      })()`)));
      if (command.action === "focusReviewMore") {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        const style = command.overflow ? await contents.insertCSS(
          "#lane-cards-review > .task-card { height: 42px; min-height: 0; overflow: hidden; } #lane-cards-review > .task-card:last-child { height: 1200px; }") : null;
        await contents.executeJavaScript(`(() => {
          const lane = document.querySelector('#lane-cards-review');
          const more = lane.querySelector('.lane-more');
          if (${Boolean(style)}) {
            const fit = globalThis.reviewFit = { style: ${JSON.stringify(style)}, more, retried: false };
            fit.observer = new MutationObserver(records => {
              if (more.isConnected && records.some(record => [...record.addedNodes].some(node =>
                  node.matches?.('.task-card') && !node.isConnected)) &&
                  records.some(record => [...record.removedNodes].includes(more))) fit.retried = true;
            });
            fit.observer.observe(lane, { childList: true });
          }
          more.focus({ preventScroll: true });
          const board = document.querySelector('#lanes');
          board.scrollLeft = 80;
          if (${Boolean(style)}) board.scrollTop = 0;
          if (document.activeElement !== more || board.scrollLeft <= 0) throw Error("Show more focus fixture not set");
          globalThis.reviewMoreFocus = { visible: new Set(lane.querySelectorAll('.task-card')), left: board.scrollLeft, top: board.scrollTop };
        })()`);
        data = true;
      }
      if (command.action === "reviewMoreFitRetried") data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript("reviewFit.retried");
      if (command.action === "reviewMoreFocusRestored") {
        data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(`(() => {
          const board = document.querySelector('#lanes');
          return { restored: document.activeElement === reviewFit.more,
            focused: document.activeElement.className, visible: reviewFit.more.isConnected,
            scroll: [board.scrollLeft, board.scrollTop], initialScroll: [reviewMoreFocus.left, reviewMoreFocus.top] };
        })()`);
      }
      if (command.action === "resetReviewFit") {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        const key = await contents.executeJavaScript("reviewFit.observer.disconnect(); reviewFit.style");
        await contents.removeInsertedCSS(key);
        data = true;
      }
      if (command.action === "reviewMoreFocusTransferred") {
        data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(`(() => {
          const board = document.querySelector('#lanes');
          const card = document.activeElement;
          return card.matches('#lane-cards-review > .task-card') && !reviewMoreFocus.visible.has(card) &&
            !document.querySelector('#lane-cards-review .lane-more') &&
            board.scrollLeft === reviewMoreFocus.left && board.scrollTop === reviewMoreFocus.top;
        })()`);
      }
      if (["focusOrder", "openOrderDialog", "orderFocusPreserved", "orderDialogPreserved"].includes(command.action)) {
        const win = BrowserWindow.getAllWindows()[0];
        if (command.action === "focusOrder") {
          await win.webContents.executeJavaScript(`(() => {
            globalThis.orderCard = document.querySelector('#lane-cards-in_progress .task-card');
            orderCard.focus({ preventScroll: true });
            const board = document.querySelector('#lanes');
            board.scrollLeft = 80;
            globalThis.orderScroll = board.scrollLeft;
            if (orderScroll <= 0 || document.activeElement !== orderCard) throw Error("Focus and scroll fixture not set");
          })()`);
        }
        if (command.action === "openOrderDialog") {
          await win.webContents.executeJavaScript("document.querySelector('#lane-cards-review .task-card').click()");
          await wait(() => win.webContents.executeJavaScript("document.querySelector('#sheet').open"), "task dialog");
          await win.webContents.executeJavaScript("globalThis.orderDialogTitle = document.querySelector('#sheet-title').textContent");
        }
        if (command.action === "orderFocusPreserved") data = await win.webContents.executeJavaScript("document.activeElement === orderCard && document.querySelector('#lanes').scrollLeft === orderScroll");
        if (command.action === "orderDialogPreserved") data = await win.webContents.executeJavaScript("document.querySelector('#sheet').open && document.querySelector('#sheet-title').textContent === orderDialogTitle");
      }
      if (command.action === "frames") data = await Promise.all(BrowserWindow.getAllWindows().map(win => win.webContents.executeJavaScript("window.taskboard.bootstrap()")));
      if (command.action === "checkInput") {
        for (const win of BrowserWindow.getAllWindows()) {
          assert.equal(await win.webContents.executeJavaScript(`(async () => {
            const snapshot = await window.taskboard.bootstrap();
            const button = document.querySelector("#app-settings");
            button.focus();
            const focused = document.activeElement === button;
            button.click();
            const menu = document.querySelector("#settings-menu");
            const opened = menu.matches(":popover-open");
            if (opened) menu.hidePopover();
            return Boolean(snapshot.board) && focused && opened;
          })()`), true);
        }
        data = true;
      }
      if (command.action === "launch") data = await qa.launchTask(project, command.id, undefined, false, undefined, undefined, false, false, false, false, true);
      if (command.action === "holdBeforeChat") {
        heldStarts.set(command.id, false);
        data = await qa.launchTask(project, command.id, undefined, false, undefined, undefined, false, false, false, false, true);
      }
      if (command.action === "heldStarts") data = [...heldStarts].filter(([, reached]) => reached).map(([id]) => id);
      if (command.action === "closeEarlyBoard") {
        const original = dialog.showMessageBox;
        dialog.showMessageBox = async () => ({ response: 1 });
        try {
          const contents = (await mainWindow).webContents;
          await contents.executeJavaScript(`window.taskboard.closeTab(${JSON.stringify(project)})`);
          data = await contents.executeJavaScript("window.taskboard.bootstrap().then(frame => !frame.project)");
          assert.equal(data, true);
        } finally {
          dialog.showMessageBox = original;
        }
      }
      if (command.action === "retryLegacy" || command.action === "retryFailed") {
        const legacy = command.action === "retryLegacy";
        const lane = legacy ? "in_progress" : "blocked";
        const title = legacy ? "Legacy interrupted launch" : command.title;
        const contents = (await mainWindow).webContents;
        await contents.executeJavaScript(`[...document.querySelectorAll('#lane-cards-${lane} .task-card')].find(card =>
          card.querySelector('strong')?.textContent === ${JSON.stringify(title)})?.click()`);
        data = await contents.executeJavaScript(`(async () => {
          const deadline = Date.now() + 5000;
          while (!document.querySelector('#task-launch') && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 40));
          }
          const button = document.querySelector('#task-launch');
          const text = ${legacy} ? document.querySelector('#task-unconfirmed-launch')?.textContent : button?.textContent;
          button?.click();
          return text;
        })()`);
        await contents.executeJavaScript("document.querySelector('dialog[open]')?.close()");
      }
      if (command.action === "returnReview") {
        const { id, revision, reason } = command;
        data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
          `window.taskboard.command("request-changes", ${JSON.stringify(id)}, ${JSON.stringify({ revision, reason })})`);
      }
      if (command.action === "canStop") data = qa.activeAgents.has(project + "\0" + command.id);
      if (command.action === "agentTrace") {
        const windows = await Promise.all(BrowserWindow.getAllWindows().map(async window => {
          const count = await window.webContents.executeJavaScript("document.querySelector('#status-agents span')?.textContent");
          const frame = await window.webContents.executeJavaScript("window.taskboard.bootstrap()");
          return { id: window.id, count, total: frame.activeAgents.total, running: frame.runningTasks };
        }));
        data = { owner: process.pid, controls: [...qa.activeAgents.keys()].map(key => key.split("\0").at(-1)), windows };
      }
      if (command.action === "stop") { await qa.activeAgents.get(project + "\0" + command.id)?.control.interrupt(); data = true; }
      if (command.action === "stopWatches") { for (const watch of qa.subscriptions.values()) watch.stop(); data = true; }
      if (command.action === "stopFromWindow") {
        const window = BrowserWindow.getAllWindows().at(-1);
        data = await window.webContents.executeJavaScript(`window.taskboard.chatStop(${JSON.stringify(command.id)})`);
      }
      if (command.action === "queue") { qa.agentSlots.defer(project, command.id, { revision: command.revision }); qa.scheduleAgentWork(); data = true; }
      if (command.action === "reserve") {
        const lease = command.role === "manager" ? qa.agentSlots.claim(board, "manager:dialogue") : qa.reserveAgent(board, command.role, command.task);
        if (lease) leases.set(key, lease);
        data = Boolean(lease);
      }
      if (command.action === "managerPhase") { qa.agentSlots.update(project, "manager:dialogue", { id: "fixture-manager", phase: command.phase, startedAt: Date.now(), lane: command.lane }); data = true; }
      if (command.action === "startMaintenance") { void qa.scheduleMaintenance(project, qa.subscriptions.get(project)); data = true; }
      if (command.action === "finishMaintenance") { maintenanceDone.resolve(); data = true; }
      if (command.action === "maintenanceCalls") data = maintenanceCalls;
      if (command.action === "hasHeldTurn") data = Boolean(heldTurn);
      if (command.action === "finishManager") { heldTurn.resolve("finish"); data = true; }
      if (command.action === "stopManager") data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
        "window.taskboard.stopOrchestrator()");
      if (command.action === "sendNow") data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
        `window.taskboard.boardRequest(${JSON.stringify(command.text)}, [], undefined, false, true)`);
      if (command.action === "checkQueueActions") data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(`(() => {
        const status = document.querySelector(".board-queued-status");
        if (!status || status.querySelector(":scope > span") || status.querySelectorAll("button").length !== 3) {
          throw Error("Queued row should show only edit, send and remove controls");
        }
        return true;
      })()`);
      if (command.action === "clickSendNow") data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
        'document.querySelectorAll(".board-queued-status button")[1].click()');
      if (command.action === "removeFailed") {
        const win = BrowserWindow.getAllWindows()[0];
        data = await win.webContents.executeJavaScript(`(async () => {
          const { data } = await window.taskboard.boardQueue(${JSON.stringify(project)}, "list");
          const job = data.find(job => job.failed);
          if (!job) throw Error("Expected the failed predecessor in the queue");
          return window.taskboard.boardQueue(${JSON.stringify(project)}, "remove", job.id);
        })()`);
        assert.equal(data.ok, true);
      }
      if (command.action === "addMessage") {
        data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
          `window.taskboard.boardQueue(${JSON.stringify(project)}, "add", undefined, ${JSON.stringify(command.text)}, false, [])`);
        assert.equal(data.ok, true, JSON.stringify(data));
      }
      if (command.action === "queueRows") data = await Promise.all(BrowserWindow.getAllWindows().map(win => win.webContents.executeJavaScript(
        'Array.from(document.querySelectorAll(".board-queued-preview"), node => node.textContent)')));
      if (command.action === "queueFailures") data = await Promise.all(BrowserWindow.getAllWindows().map(win => win.webContents.executeJavaScript(
        'document.querySelectorAll(".board-queued-failed").length')));
      if (command.action === "dialogue") data = await Promise.all(BrowserWindow.getAllWindows().map(win => win.webContents.executeJavaScript(`(() => {
        const input = document.querySelector("#board-composer .draft-input textarea");
        const composer = input.closest("form");
        if (!composer.matches("[data-open], [data-pinned]")) {
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        }
        if (!composer.matches("[data-open], [data-pinned]")) throw new Error("Could not open the manager dialogue");
        return composer.textContent;
      })()`)));
      if (command.action === "managerCalls") data = managerCalls;
      if (command.action === "history") data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript("window.taskboard.boardHistory()");
      if (command.action === "startGoal") {
        goalMode = command.mode;
        if (command.mode === "resume") {
          writeFileSync(join(project, ".tasks", "manager-dialog.json"), JSON.stringify({
            provider: "codex", id: "20000000-0000-0000-0000-000000000001", history: "local",
            goal: { objective: "Paused fixture goal", status: "paused" },
          }));
          goalRequest = BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
            'window.taskboard.boardGoal("resume", "Paused fixture goal")');
        } else {
          goalRequest = BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
            'window.taskboard.boardRequest("New fixture goal", [], undefined, true)');
        }
        data = true;
      }
      if (command.action === "clearGoal") data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
        'window.taskboard.boardGoal("clear")');
      if (command.action === "goalClearCalls") data = goalClearCalls;
      if (command.action === "goalCalls") data = goalCalls;
      if (command.action === "resumeGoal") {
        data = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
          'window.taskboard.boardGoal("resume", "Paused fixture goal")');
      }
      if (command.action === "clickClearGoal") {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        await wait(() => contents.executeJavaScript('Boolean(document.querySelector(".board-goal:not([hidden])[data-status=paused]"))'), "paused goal visible");
        data = await contents.executeJavaScript(`(async () => {
          const panel = document.querySelector(".board-goal");
          panel.open = true;
          const button = panel.querySelector("button.danger");
          button.click();
          await Promise.resolve();
          return button.disabled && Boolean(panel.querySelector('.board-goal-body [role="status"]').textContent);
        })()`);
        assert.equal(data, true);
      }
      if (command.action === "finishGoal") {
        goalDone.resolve();
        data = await goalRequest;
        if (goalMode === "resume") {
          assert.equal(data.ok, false, JSON.stringify(data));
          assert.equal(data.error.code, "BOARD_GOAL_FAILED");
          assert.equal(data.error.message, "Цель снята.");
        } else {
          assert.equal(data.ok, true, JSON.stringify(data));
        }
      }
      if (command.action === "goalPanels") data = await Promise.all(BrowserWindow.getAllWindows().map(win => win.webContents.executeJavaScript(`(() => {
        const panel = document.querySelector(".board-goal");
        return { visible: !panel.hidden, status: panel.dataset.status };
      })()`)));
      if (command.action === "reopenGoalBoard") {
        const { window, ready } = qa.createWindow([project]);
        try {
          await ready;
          const history = await window.webContents.executeJavaScript("window.taskboard.boardHistory()");
          assert.equal(history.data.goal, null);
          if (command.expectedReply) assert.ok(JSON.stringify(history.data.turns).includes(command.expectedReply));
          assert.equal(await window.webContents.executeJavaScript('document.querySelector(".board-goal").hidden'), true);
          data = true;
        } finally { window.close(); }
      }
      if (command.action === "openGitBoard") {
        const state = qa.createWindow([command.project]);
        gitWindow = state.window;
        await state.ready;
        data = true;
      }
      if (command.action === "pushFromStatus") {
        await wait(() => gitWindow.webContents.executeJavaScript('Boolean(document.querySelector("#status-tracking:not([hidden]):enabled"))'), "Push button");
        await gitWindow.webContents.executeJavaScript('document.querySelector("#status-tracking").click()');
        data = true;
      }
      if (command.action === "gitStatus") data = await gitWindow.webContents.executeJavaScript('document.querySelector("#status-tracking span").textContent');
      if (command.action === "closeGitBoard") { gitWindow.close(); data = true; }
      if (command.action === "release") { leases.get(key)?.(); leases.delete(key); data = true; }
      if (command.action === "discussion") { const lease = active.claimDiscussion(project, command.id); const finish = lease.run(() => active.trackActiveRun(project)); leases.set("discussion", () => { finish(); lease(); }); data = true; }
      if (command.action === "endDiscussion") { leases.get("discussion")?.(); leases.delete("discussion"); data = true; }
      if (command.action === "failNext") { failNext = true; data = true; }
      if (command.action === "screenshot") {
        const win = BrowserWindow.getAllWindows()[0];
        if (command.earlyViewport) {
          win.setContentSize(1280, 800);
          win.webContents.setZoomFactor(1);
          await wait(() => win.webContents.executeJavaScript("innerWidth === 1280 && innerHeight === 800"), "standard screenshot viewport");
        }
        for (let attempt = 0; ; attempt++) {
          await delay(250);
          try { writeFileSync(command.path, (await win.webContents.capturePage()).toPNG()); break; }
          catch (error) { if (attempt >= 2) throw error; }
        }
        data = command.earlyViewport
          ? await win.webContents.executeJavaScript("({ width: innerWidth, height: innerHeight, scale: devicePixelRatio })")
          : true;
      }
      if (command.action === "exit") { for (const watch of globalThis.sharedCheck.subscriptions.values()) watch.stop(); for (const run of runs.values()) await run.interrupt(); for (const lease of leases.values()) lease(); process.send({ sequence: command.sequence, data: true }); setTimeout(() => app.exit(0), 100); return; }
      process.send({ sequence: command.sequence, data, pids: [...pids] });
    } catch (error) { process.send({ sequence: command.sequence, error: command.action + ": " + error.stack }); }
  });
}

