import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { duringAcceptance, withTargetTurn } from "../src/desktop/cli.ts";
import { suite, test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultDesktopProfile } from "../src/desktop/agent-limits.ts";
import { boardActions } from "../src/desktop/board-actions.ts";
import { recordExecutorResult } from "../src/desktop/executor-results.ts";
import { cliProjectChecks, projectChecks } from "../src/desktop/project-check-settings.ts";
import { readProjectCheck, reports, runProjectCheck, type Snapshot } from "../src/desktop/project-check-runner.ts";
import { saveArtifacts, artifactFiles, verifySavedArtifact } from "../src/cli/artifacts.ts";
import { withTaskStartLock, locateBoard, onBoard, writeJson } from "../src/cli/storage.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";

const entry = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const options = { encoding: "utf8", windowsHide: true } as const;

if (isMainThread) {
  test("parallel resubmission uses available attachment space", async () => {
    const worker = new Worker(new URL(import.meta.url), { workerData: "overflow" });
    assert.deepEqual(await once(worker, "exit"), [0]);
  });
  test("artifact budgets on repeated submissions with check reports", async () => {
    const worker = new Worker(new URL(import.meta.url), { workerData: "artifacts" });
    const [code] = await once(worker, "exit");
    assert.equal(code, 0);
  });
  suite("pre-review checks", { concurrency: true }, () => {
    for (const mode of ["human", "reviewer", "reviewer-human", "manager", "stellar", "moving"]) {
      test("workflow / " + mode, async () => {
        const worker = new Worker(new URL(import.meta.url), { workerData: mode });
        const [code] = await once(worker, "exit");
        assert.equal(code, 0);
      });
    }
  });
} else if (workerData.source) {
  const { project, id, source, worktree } = workerData;
  const location = locateBoard(project);
  const budget = { remainingBytes: 0, additionalBytes: 0, packed: [] };
  onBoard(location, store => saveArtifacts(store, id, worktree, [source], false, { preview: budget }));
  assert.equal(budget.remainingBytes, 96_093);
  assert.equal(budget.additionalBytes, 60_000);
  parentPort!.postMessage("ready");
  await once(parentPort!, "message");
  withTaskStartLock(location, id, () => onBoard(location, store => {
    const snapshot = () => {
      const folder = join(project, ".tasks", "artifacts", id);
      const manifest = readFileSync(join(folder, "manifest.json"), "utf8");
      const files = readdirSync(folder, { recursive: true }).sort();
      for (const entry of artifactFiles(store, id)) {
        verifySavedArtifact(store, id, entry.source, entry.sha256);
      }
      return { manifest, files };
    };
    const before = snapshot();
    let result = "saved";
    try {
      saveArtifacts(store, id, worktree, [source]);
    } catch (error) {
      assert.ok(error instanceof Error && "code" in error && error.code === "ARTIFACT_LIMIT");
      result = error.code;
    }
    parentPort!.postMessage({ source, result, before, after: snapshot() });
  }));
} else if (workerData.target) {
  await withTargetTurn(workerData.project, workerData.target, async () => {
    parentPort!.postMessage("held");
    await once(parentPort!, "message");
  });
} else {
  await scenario(["artifacts", "overflow"].includes(workerData) ? "human" : workerData);
}

async function scenario(mode: string) {
  const root = mkdtempSync(join(tmpdir(), "pre-review-"));
  const signal = new AbortController().signal;
  try {
    const home = process.env.HOME;
    Object.assign(process.env, { HOME: root, APPDATA: root, XDG_CONFIG_HOME: root, NODE_COMPILE_CACHE: join(root, "cache") });
    // Repeated CLI snapshots otherwise start the Git for Windows launcher for every Git call.
    if (process.platform === "win32") {
      const core = execFileSync("git", ["--exec-path"], options).trim();
      if (existsSync(join(core, "git.exe"))) {
        const path = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "Path";
        process.env[path] = core + ";" + process.env[path];
      }
    }
    delete process.env.AI_TASKBOARD_CHECK_PROFILE;
    const profile = defaultDesktopProfile();
    assert.ok(profile.startsWith(root));
    mkdirSync(profile, { recursive: true });
    const display = mode === "human" && process.env.PRE_REVIEW_DISPLAY_DIR;
    const project = display || join(root, "test board");
    mkdirSync(project);
    const endpoint = process.platform === "win32" ? "npipe:////./pipe/docker_engine" : "unix:///var/run/docker.sock";
    const image = "sha256:" + "1".repeat(64);
    Object.assign(process.env, {
      NODE_OPTIONS: "--import=" + new URL("./fixtures/submission-probes.mjs", import.meta.url).href,
      TEST_BOARD_ROOT: project, TEST_DOCKER_IMAGE: image, TEMP: root, TMP: root, TMPDIR: root,
    });
    const git = (...args: string[]) => execFileSync("git", args, { ...options, cwd: project }).trim();
    function cli(args: string[], input = {}, failure?: string) {
      const result = spawnSync(process.execPath, [entry, "--project", project, "--json", ...args, "--stdin"],
        { ...options, input: JSON.stringify(input) });
      assert.ok(result.stdout, result.stderr);
      const reply = JSON.parse(result.stdout);
      assert.equal(reply.error?.code, failure, args.join(" ") + ": " + result.stdout.slice(0, 600));
      return failure ? reply.error.details : reply.data;
    }
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(project, "a.ts"), "old\n");
    mkdirSync(join(project, "docs"));
    writeFileSync(join(project, "docs", "design.md"), "# Adapter\n");
    git("add", ".");
    git("commit", "-m", "initial");
    if (mode === "moving") {
      // Two different comparison bases with identical files.
      git("commit", "--allow-empty", "-m", "task base");
    }
    cli(["init"]);
    const autoMode = mode === "reviewer" || mode === "manager";
    const reviewMode = mode === "moving" ? "reviewer" : mode === "stellar" ? "human" : mode;
    const { reviewModeVersion } = cli(["settings"], { reviewMode, autoMode });
    const { id } = cli(["create"], plannedDraft({ title: "Проверить изменения перед ревью" }));
    confirmFixtureDraft(project, id);
    cli(["approve", id]);
    if (mode === "manager") {
      cli(["auto-queue"], { revision: 0, paused: true, hold: [id] });
    }
    const { worktree } = cli(["start", id, "--compact"], { actor: "user" });
    if (mode === "stellar") {
      const from = "src/generator";
      const to = "libs/stellardawn";
      const marker = join(project, ".tasks", "review-checks.json");
      mkdirSync(join(project, from), { recursive: true });
      mkdirSync(join(project, to), { recursive: true });
      const apply = async (request: object) => {
        const { token, after } = cli(["project-checks", "preview"], request);
        const result = await cliProjectChecks(profile, project, "apply", { ...request, token }, async detail => {
          assert.deepEqual(JSON.parse(detail).after, after);
          return true;
        });
        assert.deepEqual(result, after);
        return after;
      };
      const preset = await apply({ version: 0, preset: "stellar", cwd: from, extra: [from + "/schema/**"] });
      rmSync(join(project, from), { recursive: true });
      const stale = JSON.parse(readFileSync(marker, "utf8"));
      writeJson(marker, { ...stale, fingerprint: "0".repeat(64) });
      const article = "docs/design.md";
      writeFileSync(join(worktree, article), "# Updated\n");
      const status = cli(["project-checks"], { paths: [article] });
      assert.equal(status.status, "mismatch");
      assert.equal(status.missing.length, 4);
      assert.deepEqual(status.plan.applicable, []);
      const previewDocs = () => cli(["preview", id, "--compact"], { runChecks: true });
      const submitDocs = (token: string) => ({ token, message: "docs: update design", summary: "Design", checks: ["Docs"] });
      cli(["submit", id], submitDocs(previewDocs().token), "CHECKS_REQUIRED");
      const moved = await apply({ version: 1, from, to, indices: [0, 1, 2, 3] });
      for (const [i, rule] of preset.rules.entries()) {
        assert.deepEqual(moved.rules[i], {
          ...rule, cwd: to, patterns: [...rule.patterns.slice(0, -1), to + "/schema/**"],
        });
      }
      writeJson(marker, stale);
      await apply({ version: 2, rebind: true });
      assert.equal(cli(["project-checks"]).status, "bound");
      assert.deepEqual(await projectChecks(profile, () => project, project, undefined, async () => assert.fail()), moved);
      const rust = to + "/lib.rs";
      mkdirSync(join(worktree, to), { recursive: true });
      writeFileSync(join(worktree, rust), "invalid\n");
      const plan = cli(["project-checks"], { paths: [rust] }).plan;
      assert.deepEqual(plan.applicable, moved.rules);
      const snapshot = preview();
      const run = await runProjectCheck(profile, project, snapshot, moved.rules[0].name, AbortSignal.abort());
      saveFixture(run, { outcome: "failed", exitCode: 1 });
      const failure = cli(["submit", id], submitDocs(snapshot.token), "CHECKS_REQUIRED");
      assert.equal(failure.reports.length, 4);
      assert.equal(failure.reports[0].outcome, "failed");
      rmSync(join(worktree, rust));
      const docs = previewDocs();
      assert.deepEqual(docs.checks, []);
      assert.equal(cli(["submit", id], submitDocs(docs.token)).status, "review");
      return;
    }
    const a = join(worktree, "a.ts");
    const b = join(worktree, "b.ts");
    writeFileSync(a, "old\nnew\n");
    writeFileSync(b, "new\n");
    const base = git("rev-parse", "HEAD");
    let version = 0;
    async function rule(name: string, mode = "required", patterns: string[] = [], index = version,
      program = "python", args = [name], seconds = 1) {
      await projectChecks(profile, () => project, project, { version, index, rule: {
        name, mode, patterns, stages: ["review"], cwd: ".", program, args, seconds,
      } }, async () => true);
      version++;
    }
    if (mode === "moving") {
      await rule("Docs", "required", ["**/*.md"]);
      const target = "refs/heads/main";
      const targets = [base];
      const order: string[] = [];
      const advance = (name: string, file = name) => {
        git("switch", "-c", name, base);
        writeFileSync(join(project, file), name + "\n");
        git("add", file);
        git("commit", "-m", name);
        git("switch", "main");
        git("merge", "--no-ff", name, "-m", "merge " + name);
        targets.push(git("rev-parse", "HEAD"));
      };
      const request = () => ({
        action: "submit",
        input: { token: preview().token, message: "fix: submit changes", summary: "Changes", checks: ["verified"] },
      });
      const submitOnce = (args: object, abort = signal) =>
        recordExecutorResult(project, id, args, undefined, profile, abort);
      const delayed = async (name: string, move: () => Promise<void>) => {
        const args = request();
        const gate = join(root, name);
        writeFileSync(gate + ".hold", "");
        process.env.TEST_SUBMIT_GATE = gate;
        const pending = submitOnce(args);
        try {
          const deadline = Date.now() + 120000;
          while (!existsSync(gate) && Date.now() < deadline) {
            await wait(25);
          }
          assert.ok(existsSync(gate), "Submit did not reach the gate");
          await move();
        } finally {
          rmSync(gate + ".hold");
        }
        const reply = await pending;
        delete process.env.TEST_SUBMIT_GATE;
        return { reply, attempts: readFileSync(gate, "utf8").length };
      };
      const first = request();
      assert.equal((await submitOnce(first, AbortSignal.abort())).ok, false);
      const parent = git("rev-parse", "HEAD^");
      const rewritten = await delayed("rewritten", async () => {
        git("update-ref", target, parent, base);
        assert.equal(git("merge-base", target, base), parent);
      });
      assert.ok(!rewritten.reply.ok && rewritten.reply.error.code === "STALE_SNAPSHOT");
      assert.equal(rewritten.attempts, 1);
      git("update-ref", target, base, parent);
      const changed = await delayed("changed", async () => {
        advance("external");
        writeFileSync(b, "different\n");
      });
      assert.ok(!changed.reply.ok && changed.reply.error.code === "STALE_SNAPSHOT");
      writeFileSync(b, "new\n");
      cli(["submit", id], first.input, "STALE_SNAPSHOT");
      const conflict = await delayed("conflicting", async () => advance("overlap", "a.ts"));
      assert.ok(!conflict.reply.ok && conflict.reply.error.code === "MERGE_CONFLICT", JSON.stringify(conflict.reply));
      assert.equal(conflict.attempts, 1);
      git("revert", "--no-edit", "-m", "1", "HEAD");
      targets.push(git("rev-parse", "HEAD"));
      // Restart the executor after an interrupted turn. No persistent lock may remain.
      const interrupted = new Worker(new URL(import.meta.url), { workerData: { project, target } });
      try {
        assert.deepEqual(await once(interrupted, "message"), ["held"]);
      } finally {
        await interrupted.terminate();
      }
      // The CLI and the worker must find the same installed analyzer on Unix.
      if (home && process.platform !== "win32") {
        process.env.AI_TASKBOARD_CHECK_PROFILE = profile;
        process.env.HOME = home;
      }
      await rule("Lint", "required", ["**/*.ts"], 0, "deslop-please", [], 60);
      const result = await delayed("two-merges", async () => {
        await duringAcceptance(project, id, async () => advance("one"));
        await duringAcceptance(project, id, async () => advance("two"));
      });
      assert.ok(result.reply.ok, JSON.stringify(result.reply));
      assert.equal(result.attempts, 2);
      const review = cli(["review", id]);
      assert.equal(review.targetHead, targets.at(-1));
      const task = cli(["show", id, "--compact"]);
      assert.equal(task.status, "review");
      const runs = readdirSync(reports(profile, project))
        .filter(file => file.endsWith(".json"))
        .map(file => readProjectCheck(profile, project, file.slice(0, -5)))
        .sort((left, right) => left.started - right.started);
      assert.deepEqual(runs.map(run => run.snapshot.targetHead), [targets.at(-3), targets.at(-1)]);
      for (const run of runs) {
        assert.equal(run.rule.mode, "required");
        assert.equal(run.rule.program, "deslop-please");
        assert.equal(run.outcome, "passed");
        assert.equal(run.reuse, undefined);
        assert.equal(run.snapshot.base, base);
      }
      const [original, refreshed] = runs.map(run => run.snapshot);
      assert.ok(original.stage === "review" && refreshed.stage === "review");
      assert.notEqual(original.token, refreshed.token);
      assert.equal(task.result.boardChecks[0].source, "check-" + runs[1].id + ".json");
      assert.equal(task.reviewApproval, undefined);
      console.log("Moving target", targets.slice(-3), "attempts", result.attempts, task.status,
        "required checks", runs.map(run => [run.id, run.snapshot.targetHead, run.outcome]));
      await withTargetTurn(project, target, async () => {
        const queued = duringAcceptance(project, id, async () => order.push("merge"));
        const next = withTargetTurn(project, target, async () => order.push("next"));
        await withTargetTurn(project, "refs/heads/other", async () => order.push("branch"));
        await withTargetTurn("another project", target, async () => order.push("project"));
        assert.deepEqual(order, ["branch", "project"]);
        order.push("retry");
        return { queued, next };
      }).then(({ queued, next }) => Promise.all([queued, next]));
      assert.deepEqual(order, ["branch", "project", "retry", "merge", "next"]);
      return;
    }
    if (workerData === "overflow") {
      await rule("Build");
    }
    await rule("Lint");
    await rule("Tests");
    await rule("Docs", "required", ["**/*.md"]);
    await rule("Legacy", "off");
    await rule("Audit", "advisory");

    function preview(): Snapshot & { stage: "review" } {
      const { head, tree, targetHead, paths, token } = cli(["preview", id, "--compact"]);
      return { taskId: id, stage: "review", head, tree, targetHead, paths, token };
    }
    let current = preview();
    const lines: string[] = [id + " " + mode + " auto=" + autoMode + " base=" + base, "Simulated tool reports"];
    const submit = () => ({ token: current.token, message: "fix: resolve lint", summary: "Исправлены три замечания.",
      checks: ["Executor claims success"] });
    function state(reason: string, review = false) {
      const task = onBoard(locateBoard(project), store => store.card(id));
      const transitions = task.history.filter(event => event.to === "review").length;
      assert.equal(transitions, Number(review));
      assert.equal(task.status, review ? "review" : "in_progress");
      assert.equal(task.git?.worktree, worktree);
      assert.ok(!task.history.some(event => event.actor === "reviewer"));
      if (!review) {
        assert.equal(git("-C", worktree, "rev-parse", "HEAD"), base);
        assert.ok(existsSync(b));
      }
      lines.push([reason, current.token, task.status, "transitions=" + transitions, "reviewer=0 approvals=0"].join(" "));
      return task;
    }
    // Sign simulated outcomes with the disposable profile's key, just as the runner does.
    function saveFixture(run: Awaited<ReturnType<typeof runProjectCheck>>, fields: object) {
      const dir = reports(profile, project);
      const name = createHash("sha256").update(JSON.stringify([id, "review", run.rule.name])).digest("hex");
      const latest = join(dir, name + ".latest");
      const { key } = JSON.parse(readFileSync(latest, "utf8"));
      const secret = JSON.parse(readFileSync(join(dir, "merge-" + key[0], "key.json"), "utf8"));
      const environment = { host: process.platform, endpoint, docker: "linux/amd64 26", image };
      const report = { ...run, environment, ...fields };
      const signature = createHmac("sha256", secret).update(JSON.stringify([key, report])).digest("hex");
      writeJson(join(dir, run.id + ".json"), report);
      writeJson(latest, { id: run.id, key, signature });
    }

    async function fixture(name: string, output = "", fields = {}) {
      const run = await runProjectCheck(profile, project, current, name, AbortSignal.abort());
      saveFixture(run, { outcome: "passed", exitCode: 0, output,
        sha256: createHash("sha256").update(output).digest("hex"), ...fields });
      return run.id;
    }
    if (["artifacts", "overflow"].includes(workerData)) {
      const folder = join(project, ".tasks", "artifacts", id);
      const manifest = () => JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"));
      const files = Array.from({ length: 62 }, (_, i) => ".tasks/qa/" + i + ".txt");
      const prepare = async (round: number) => {
        writeFileSync(a, "round " + round);
        mkdirSync(join(worktree, ".tasks/qa"), { recursive: true });
        for (const name of files) {
          writeFileSync(join(worktree, name), "revision " + round);
        }
        current = preview();
        await fixture("Lint");
        await fixture("Tests");
        await fixture("Audit");
        if (workerData === "overflow") {
          await fixture("Build");
        }
      };
      const send = (count: number) => {
        const artifacts = files.slice(0, count);
        const plan = cli(["preview", id, "--compact"], { artifacts });
        assert.equal(plan.token, current.token);
        const task = cli(["submit", id], { ...submit(), artifacts });
        assert.equal(task.result.reviewArtifacts.length, count + (workerData === "overflow" ? 4 : 3));
        return task.revision;
      };
      const revise = (revision: number) => {
        cli(["request-changes", id], { revision, reason: "Refresh evidence" });
      };
      if (workerData === "overflow") {
        const max = 64 * 1024 * 1024;
        const free = 28 * 1024 * 1024;
        const attachment = join(root, "attachment.bin");
        writeFileSync(attachment, "");
        truncateSync(attachment, max - free);
        cli(["attachment", "add", id], { path: attachment });
        await prepare(1);
        const pad = join(worktree, files[0]);
        truncateSync(pad, 0);
        const seed = cli(["preview", id], { artifacts: [files[0]] }).artifactBudget;
        truncateSync(pad, max - seed.additionalBytes - 12_591);
        revise(send(1));
        await prepare(2);
        const artifacts = files.slice(0, 45);
        const previewBudget = () => cli(["preview", id], { artifacts }).artifactBudget;
        // Calibrate against the actual signed report sizes, including variable run IDs.
        const sample = randomBytes(40_000).toString("base64");
        writeFileSync(pad, sample);
        const target = 34_017 - previewBudget().additionalBytes + gzipSync(sample).length;
        let size = target;
        while (gzipSync(sample.slice(0, size)).length < target - 16) {
          size += target - 16 - gzipSync(sample.slice(0, size)).length;
          assert.ok(size <= sample.length);
        }
        const content = sample.slice(0, size);
        writeFileSync(pad, content);
        const extra = target - gzipSync(content).length;
        assert.ok(extra >= 0 && extra <= 16);
        writeFileSync(join(worktree, files[1]), "revision 2" + sample.slice(0, extra));
        const plan = previewBudget();
        assert.equal(plan.remainingBytes, 12_591);
        assert.equal(plan.additionalBytes, 34_017);
        assert.equal(plan.attachmentBytes, 21_426);
        const state = () => onBoard(locateBoard(project), store => {
          const task = store.card(id);
          const attachments = join(project, ".tasks", "attachments", id);
          for (const file of task.attachments) {
            const bytes = readFileSync(join(attachments, file.file));
            assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
          }
          for (const entry of artifactFiles(store, id)) {
            verifySavedArtifact(store, id, entry.source, entry.sha256);
          }
          return {
            task, entries: manifest(), files: readdirSync(folder, { recursive: true }).sort(),
            attachments: readdirSync(attachments).sort(),
          };
        });
        const before = state();
        const input = JSON.stringify({ ...submit(), artifacts });
        const attempt = async () => {
          const child = spawn(process.execPath, [entry, "--project", project, "--json", "submit", id, "--stdin"],
            { windowsHide: true });
          const closed = once(child, "close");
          child.stdin.end(input);
          let output = "";
          for await (const chunk of child.stdout.setEncoding("utf8")) {
            output += chunk;
          }
          const [exit] = await closed;
          const reply = JSON.parse(output);
          assert.equal(exit === 0, reply.ok);
          return reply;
        };
        const replies = await Promise.all([attempt(), attempt()]);
        const after = state();
        const { task } = after;
        console.log("parallel submit", replies.map(reply => reply.error?.code ?? "saved"),
          plan.remainingBytes, plan.additionalBytes, before.entries.length, after.entries.length, task.git?.submission);
        assert.equal(replies.filter(reply => reply.ok).length, 1);
        assert.equal(task.status, "review");
        assert.deepEqual(task.history.slice(0, before.task.history.length), before.task.history);
        assert.equal(task.history.length, before.task.history.length + 1);
        assert.equal(task.history.at(-1)?.action, "submit");
        assert.deepEqual(after.attachments, before.attachments);
        assert.deepEqual(task.attachments, before.task.attachments);
        assert.deepEqual(after.entries.slice(0, before.entries.length), before.entries);
        assert.equal(after.entries.length, before.entries.length + 49);
        assert.equal(task.result?.reviewArtifacts?.length, 49);
        const expected = new Set(artifacts);
        for (const { source, sha256 } of task.result!.reviewArtifacts!) {
          let page = cli(["review-artifact", id], { revision: task.revision, source, sha256 });
          let text = page.text;
          while (page.nextOffset) {
            page = cli(["review-artifact", id], { revision: task.revision, source, sha256, offset: page.nextOffset });
            text += page.text;
          }
          assert.equal(createHash("sha256").update(text).digest("hex"), sha256);
          if (!expected.delete(source)) {
            assert.ok(task.result!.boardChecks!.some(check => check.source === source && check.name === JSON.parse(text).name));
          }
        }
        assert.equal(expected.size, 0);
        truncateSync(attachment, free - plan.attachmentBytes + 1);
        cli(["attachment", "add", id], { path: attachment }, "ATTACHMENT_LIMIT");
        assert.deepEqual(state(), after);
        truncateSync(attachment, free - plan.attachmentBytes);
        revise(cli(["attachment", "add", id], { path: attachment }).revision);
        await prepare(3);
        const full = state();
        const denied = cli(["preview", id], { artifacts }, "ARTIFACT_LIMIT");
        assert.equal(denied.remainingBytes, 0);
        assert.deepEqual(cli(["submit", id], { ...submit(), artifacts }, "ARTIFACT_LIMIT"), denied);
        assert.deepEqual(state(), full);
        console.log("49 SHA verified, both budgets full, refused without changes");
        return;
      }
      const occupied = join(root, "occupied.bin");
      writeFileSync(occupied, "");
      truncateSync(occupied, 64 * 1024 * 1024);
      cli(["attachment", "add", id], { path: occupied });
      await prepare(1);
      revise(send(56));
      const old = manifest();
      assert.equal(old.length, 59);
      await prepare(2);
      const max = 64 * 1024 * 1024;
      const padding = join(worktree, files[2]);
      truncateSync(padding, 0);
      const probe = cli(["preview", id], { artifacts: files.slice(0, 3) }).artifactBudget;
      truncateSync(padding, 21_817_982 - (max - probe.remainingBytes + probe.additionalBytes));
      const revision = send(3);
      const history = manifest();
      assert.equal(history.length, 65);
      assert.deepEqual(history.slice(0, 59), old);
      let total = 0;
      for (const { source, sha256 } of history) {
        const copy = readFileSync(join(folder, sha256, source.split("/").at(-1)));
        total += copy.length;
        assert.equal(createHash("sha256").update(copy).digest("hex"), sha256);
      }
      assert.equal(total, 21_817_982);
      const read = (sha256: string, failure?: string) =>
        cli(["review-artifact", id], { revision, source: files[0], sha256 }, failure);
      const versions = history.filter((entry: { source: string }) => entry.source === files[0]);
      assert.equal(read(versions[1].sha256).text, "revision 2");
      read(versions[0].sha256, "ARTIFACT_NOT_FOUND");
      revise(revision);
      await prepare(3);
      const rejected = (artifacts: string[], limit: string) => {
        const error = "ARTIFACT_LIMIT";
        const plan = cli(["preview", id], { artifacts }, error);
        assert.equal(plan.limit, limit);
        const refused = cli(["submit", id], { ...submit(), artifacts }, error);
        assert.deepEqual(refused, plan);
        assert.deepEqual(manifest(), history);
        return refused;
      };
      assert.equal(rejected(files, "entries").entries, 65);
      const large = join(worktree, files[0]);
      truncateSync(large, max);
      const selected = files.slice(0, 61);
      const excess = rejected(selected, "bytes").bytes - max;
      truncateSync(large, max - excess + 1);
      assert.equal(rejected(selected, "bytes").bytes, max + 1);
      truncateSync(large, 0);
      const seed = cli(["preview", id], { artifacts: files.slice(0, 41) }).artifactBudget;
      truncateSync(large, seed.remainingBytes - seed.additionalBytes - 96_093);
      revise(send(41));
      const full = manifest();
      assert.equal(full.length, 109);
      assert.deepEqual(full.slice(0, history.length), history);
      await prepare(4);
      const writers = [".tasks/qa/a.bin", ".tasks/qa/b.bin"].map(source => {
        writeFileSync(join(worktree, source), randomBytes(60_000));
        const worker = new Worker(new URL(import.meta.url), { workerData: { source, project, id, worktree } });
        return { worker, ready: once(worker, "message"), exit: once(worker, "exit") };
      });
      await Promise.all(writers.map(writer => writer.ready));
      const results = await Promise.all(writers.map(async ({ worker, exit }) => {
        const done = once(worker, "message");
        worker.postMessage("save");
        const [result] = await done;
        assert.deepEqual(await exit, [0]);
        return result;
      }));
      const first = results.find(item => item.result === "saved");
      const second = results.find(item => item.result === "ARTIFACT_LIMIT");
      assert.ok(first && second);
      assert.deepEqual(JSON.parse(first.before.manifest), full);
      assert.deepEqual(first.after, second.before);
      assert.deepEqual(second.before, second.after);
      const retained = manifest();
      assert.equal(retained.length, 110);
      assert.deepEqual(retained.slice(0, full.length), full);
      assert.equal(retained.at(-1).source, first.source);
      console.log(first.source, "saved", second.source, "ARTIFACT_LIMIT, unchanged 110 entries");
      const failure = { artifacts: [second.source], runChecks: true, force: true };
      const refused = cli(["preview", id], failure, "ARTIFACT_LIMIT");
      assert.equal(refused.remainingBytes, 36_093);
      const denied = await recordExecutorResult(project, id, {
        action: "submit", input: { ...submit(), artifacts: failure.artifacts },
      }, undefined, profile);
      assert.ok(!denied.ok && denied.error.code === "ARTIFACT_LIMIT");
      assert.deepEqual(manifest(), retained);
      const protocol = ".tasks/qa/verification.txt";
      const content = "verified\n".repeat(12_000).slice(0, 104_620);
      writeFileSync(join(worktree, protocol), content);
      const image = ".tasks/qa/comparison.png";
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      writeFileSync(join(worktree, image), Buffer.from(png, "base64"));
      const artifacts = [protocol, image, ...files.slice(1, 60)];
      const oldRun = await fixture("Lint", randomBytes(45_000).toString("base64"));
      const retry = { runChecks: true, force: true, artifacts };
      const oversized = cli(["preview", id], { artifacts }, "ARTIFACT_LIMIT");
      assert.equal(oversized.limit, "bytes");
      assert.ok(oversized.packed.includes("check-" + oldRun + ".json"));
      const extra = cli(["preview", id], { ...retry, artifacts: [...artifacts, files[60]] }, "ARTIFACT_LIMIT");
      assert.equal(extra.limit, "entries");
      assert.equal(extra.entries, 65);
      const replaced = cli(["preview", id], retry);
      assert.equal(replaced.token, current.token);
      assert.equal(replaced.checks.length, 3);
      const lint = replaced.checks.find((check: { data: { name: string } }) => check.data.name === "Lint");
      assert.ok(lint.data.runId && lint.data.runId !== oldRun);
      assert.ok(replaced.artifactBudget.packed.includes("check-" + lint.data.runId + ".json"));
      assert.deepEqual(cli(["preview", id], { artifacts }).artifactBudget, replaced.artifactBudget);
      assert.deepEqual(manifest(), retained);

      // Use the same signed passing fixtures as the earlier submissions.
      await fixture("Lint");
      await fixture("Tests");
      await fixture("Audit");
      const plan = cli(["preview", id], { artifacts }).artifactBudget;
      assert.equal(plan.remainingBytes, 36_093);
      assert.ok(plan.packed.includes(protocol));
      assert.ok(plan.additionalBytes <= plan.remainingBytes);
      const task = cli(["submit", id], { ...submit(), artifacts });
      assert.equal(manifest().length, 174);
      assert.deepEqual(manifest().slice(0, retained.length), retained);
      const readCurrent = (source: string, sha256: string, offset = 0) =>
        cli(["review-artifact", id], { revision: task.revision, source, sha256, offset });
      const sha = createHash("sha256").update(content).digest("hex");
      let page = readCurrent(protocol, sha);
      let actual = page.text;
      while (page.nextOffset) {
        page = readCurrent(protocol, sha, page.nextOffset);
        actual += page.text;
      }
      assert.equal(actual, content);
      const picture = cli(["review-artifact", id], {
        revision: task.revision, format: "png", source: image,
        sha256: createHash("sha256").update(png, "base64").digest("hex"),
      });
      assert.equal(picture.pngBase64, png);
      const savedReports = task.result.boardChecks.filter((check: { source?: string }) => check.source);
      assert.equal(savedReports.length, 3);
      for (const report of savedReports) {
        assert.equal(JSON.parse(readCurrent(report.source, report.sha256).text).name, report.name);
      }
      const used = onBoard(locateBoard(project), store => {
        let bytes = 0;
        for (const entry of artifactFiles(store, id)) {
          verifySavedArtifact(store, id, entry.source, entry.sha256);
          bytes += readFileSync(entry.file).length;
        }
        return bytes;
      });
      assert.equal(used, max - plan.remainingBytes + plan.additionalBytes);
      console.log("retry verified 174 entries,", used, "bytes");
      return;
    }
    const reject = (reason: string, error = "CHECKS_REQUIRED") => {
      const details = cli(["submit", id], submit(), error);
      state(reason);
      return details;
    };
    reject("no reports");
    if (mode === "human") {
      const marker = join(project, ".tasks", "review-checks.json");
      rmSync(marker);
      process.env.AI_TASKBOARD_CHECK_PROFILE = root;
      const other = preview();
      cli(["submit", id], { ...submit(), token: other.token }, "CHECKS_REQUIRED");
      delete process.env.AI_TASKBOARD_CHECK_PROFILE;
      assert.ok(existsSync(marker));
      rmSync(marker);
      const migrated = await projectChecks(profile, () => project, project, undefined, async () => assert.fail());
      assert.equal(migrated?.version, version);
      assert.ok(existsSync(marker));
      state("wrong profile");
      onBoard(locateBoard(project), store => {
        const revision = store.card(id).revision;
        writeJson(store.pendingPath(id), {
          action: "submit", snapshot: current, message: submit().message + "\n\nTask: " + id,
          revision, result: { summary: "Interrupted", checks: ["claimed"], limitations: [] },
        });
      });
      reject("interrupted submission");
      assert.equal(preview().token, current.token);
    }
    await fixture("Tests");
    await fixture("Lint", "a.ts:1 warning old\na.ts:2 warning new\nb.ts:1 warning new");
    assert.equal(reject("3 warnings").reports[0].output.split("\n").length, 3);
    writeFileSync(a, "old\n");
    writeFileSync(b, "fixed\n");
    reject("changed tree", "STALE_SNAPSHOT");
    current = preview();
    await fixture("Tests");
    await fixture("Lint", "a.ts:2:0 warning old");
    assert.equal(reject("1 warning").reports[0].output, "a.ts:2:0 warning old");
    const pythonWarning = "a.py:2: SyntaxWarning: invalid escape sequence";
    await fixture("Lint", pythonWarning);
    const [diagnostic] = reject("Python SyntaxWarning").reports;
    assert.equal(diagnostic.exitCode, 0);
    assert.equal(diagnostic.output, pythonWarning);
    assert.equal(readFileSync(b, "utf8"), "fixed\n");
    writeFileSync(a, "fixed\n");
    current = preview();
    const cleanOutput = "Compiling './warning.py'...\n0 warnings";
    await fixture("Lint", cleanOutput);
    await fixture("Tests", "failed test", { outcome: "failed", exitCode: 1 });
    reject("test failed");
    const failures: Record<string, object[]> = {
      human: [{ pending: true }],
      manager: [{ truncated: true }, { outcome: "start-error" }, { outcome: "cancelled" }],
      reviewer: [{ outcome: "timeout" }],
      "reviewer-human": [{ sha256: "bad" }],
    };
    for (const fields of failures[mode]) {
      await fixture("Tests", "", fields);
      reject(JSON.stringify(fields));
    }
    if (mode === "human") {
      const runId = await fixture("Tests");
      const file = join(reports(profile, project), runId + ".json");
      const original = JSON.parse(readFileSync(file, "utf8"));
      writeJson(file, { ...original, durationMs: original.durationMs + 1 });
      assert.equal(reject("changed metadata").reports[0].outcome, "missing");
      writeJson(file, original);
      process.env.TEST_DOCKER_IMAGE = "sha256:" + "2".repeat(64);
      reject("changed Python image");
      process.env.TEST_DOCKER_IMAGE = image;
      await rule("Tests", "required", ["*.ts"], 1);
      reject("changed settings", "STALE_SNAPSHOT");
      current = preview();
      await fixture("Lint", cleanOutput);
    }
    let exceptions;
    if (mode === "reviewer") {
      await rule("Lint", "required", [], 0, "eslint", ["--format", "json"]);
      current = preview();
      const messages = [1, 2].map(line => ({
        ruleId: "@typescript-eslint/no-unused-vars", line, severity: 2, message: "unused adapter " + line,
      }));
      const lint = JSON.stringify([{ filePath: "a.ts", errorCount: 2, warningCount: 0, messages }]);
      const failed = { outcome: "failed", exitCode: 1 };
      await fixture("Lint", lint, failed);
      await fixture("Tests");
      process.env.TEST_DOCKER_IMAGE = "sha256:" + "2".repeat(64);
      assert.equal(reject("changed ESLint image").reports[0].lintExceptions, undefined);
      process.env.TEST_DOCKER_IMAGE = image;
      const candidates = reject("ESLint").reports[0].lintExceptions;
      assert.equal(candidates.length, 2);
      exceptions = candidates.map(({ id }: { id: string }) => ({
        id, reference: "docs/design.md#adapter", reason: "Adapter for the future transport",
        removeWhen: "Transport calls the adapter",
      }));
      const request = { ...submit(), lintExceptions: exceptions };
      cli(["submit", id], { ...request, lintExceptions: exceptions.slice(1) }, "CHECKS_REQUIRED");
      for (const invalid of [{ reason: " " }, { removeWhen: "" }, { reference: "T-0002x" }, { approved: true }]) {
        cli(["submit", id], { ...request, lintExceptions: [{ ...exceptions[0], ...invalid }] }, "INVALID_INPUT");
      }
      cli(["submit", id], { ...request, lintExceptions: [{ ...exceptions[0], reference: "docs/design.md#missing" }] }, "INVALID_INPUT");
      await fixture("Tests", "error TS6133: unused variable", failed);
      const blocked = cli(["submit", id], request, "CHECKS_REQUIRED");
      assert.deepEqual(blocked.reports.map((r: { name: string }) => r.name), ["Tests"]);
      await fixture("Lint", lint.replace("adapter", "module"), failed);
      await fixture("Tests");
      cli(["submit", id], request, "CHECKS_REQUIRED");
      await fixture("Lint", lint, failed);
      state("no approval from executor");
    }
    const testId = await fixture("Tests", "ok".repeat(9000));
    await fixture("Audit", "", { outcome: "timeout", exitCode: null });
    if (mode === "manager") {
      await fixture("Audit", "warning: advisory");
      const reply = await recordExecutorResult(project, id, { action: "submit", input: submit() });
      assert.ok(reply.ok, JSON.stringify(reply));
    } else {
      cli(["submit", id], { ...submit(), lintExceptions: exceptions });
    }
    const task = state("0 warnings", true);
    const checks = task.result?.boardChecks;
    assert.ok(checks);
    assert.equal(checks[1].source, "check-" + testId + ".json");
    assert.deepEqual(checks.slice(0, 4).map((item: { outcome: string }) => item.outcome),
      [exceptions ? "failed" : "passed", "passed", "no-match", "disabled"]);
    if (mode === "manager") {
      assert.equal(checks[4].outcome, "findings");
      assert.equal(cli(["auto-queue"]).paused, true);
    } else {
      assert.equal(checks[4].outcome, "timeout");
    }
    lines.push(JSON.stringify(checks), "revision=" + task.revision, "submitted=" + task.git?.submission?.sha);
    if (display) {
      writeFileSync(display + ".txt", lines.join("\n"));
    }
    if (!mode.startsWith("reviewer")) {
      return;
    }
    const revision = task.revision;
    const targetHead = base;
    const evidence = ["Both tools passed " + checks[0].source + " " + checks[1].source];
    if (exceptions) {
      assert.equal(checks[0].lintReview?.length, 2);
      evidence[0] = checks[1].source + " passed\n" + checks[0].source + "#lint-1 approve Transport adapter";
    }
    const approval = { revision, targetHead, reviewModeVersion, evidence, summary: "Verified" };
    cli(["review-approve", id], approval, "VERIFICATION_REQUIRED");
    let omit = true;
    let namesOnly = true;
    const act = boardActions(project, [], [], signal, async () => assert.fail("Unexpected launch"),
      () => undefined, () => false, () => () => {}, async () => false, undefined, () => signal,
      async (_settings, _context, call) => {
        assert.equal(JSON.parse(_context).deslop.mode, "advisory");
        assert.equal((await call("task_check_preview", {})).ok, false);
        for (const { source, sha256 } of checks.slice(0, omit ? 1 : 2)) {
          const args = { id, revision, source, sha256, format: "text" };
          if (omit) {
            assert.equal((await call("task_review_artifact", { ...args, revision: revision - 1 })).ok, false);
            assert.equal((await call("task_review_artifact", { ...args, sha256: "bad" })).ok, false);
          }
          let offset: number | undefined = 0;
          while (offset !== undefined) {
            const page = await call("task_review_artifact", { ...args, offset });
            assert.ok(page.ok, JSON.stringify(page));
            offset = (page.data as { nextOffset?: number }).nextOffset;
          }
        }
        const assessment = namesOnly ? [checks[0].source + " " + checks[1].source] : evidence;
        return { summary: "Verified", evidence: assessment, findings: [], needsHuman: false };
      });
    const partial = await act("task_review", { id });
    assert.ok(!partial.ok && partial.error.code === "REVIEW_REPORT_INVALID", JSON.stringify(partial));
    omit = false;
    const empty = await act("task_review", { id });
    assert.ok(!empty.ok && empty.error.code === "REVIEW_REPORT_INVALID", JSON.stringify(empty));
    namesOnly = false;
    if (exceptions) {
      const missing = await act("task_review", { id });
      assert.ok(!missing.ok && missing.error.code === "REVIEW_REPORT_INVALID");
      const first = evidence[0];
      evidence[0] += "\n" + checks[0].source + "#lint-2 reject Excessive scope";
      const rejected = await act("task_review", { id });
      assert.ok(!rejected.ok && rejected.error.code === "REVIEW_REPORT_INVALID");
      evidence[0] = first + "\n" + checks[0].source + "#lint-2 approve Second adapter";
    }
    const complete = await act("task_review", { id });
    assert.ok(complete.ok, JSON.stringify(complete));
    cli(["review-approve", id], { ...approval, evidence: [" "] }, "VERIFICATION_REQUIRED");
    cli(["review-approve", id], { ...approval, evidence: ["Other answer"] }, "VERIFICATION_REQUIRED");
    const approved = cli(["review-approve", id], approval);
    assert.equal(approved.history.at(-1).reviewApproval.checkReview.reads.length, 2);
    assert.equal(approved.status, "review");
    if (exceptions) {
      const accepted = cli(["accept", id], { revision, targetHead, actor: "manager" });
      assert.equal(accepted.status, "done");
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    assert.ok(!existsSync(root));
  }
}
