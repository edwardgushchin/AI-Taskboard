import { checkSkillEnvironment, skillShell } from "../src/desktop/skill-command.ts";
import { readBoardProjectRules, writeBoardProjectRules } from "../src/cli/board-agents.ts";
import { editingTask, installEditingSkills, useSkillHome } from "./fixtures/editing-skills.ts";
import { confirmFixtureDraft } from "./fixtures/planned-draft.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import childProcess, { spawnSync } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { BoardStore, initializeBoard, locateBoard, onBoard, readJson, withLock, writeJson } from "../src/cli/storage.ts";
import { expertAssets, expertContext, expertSkill, listExperts, readExpert, saveExpert } from "../src/cli/experts.ts";
import { createTask } from "../src/cli/tasks.ts";
import { claimTeamMailNotification, createExpertPlan, planNewTask, expertStagesStatus, reviewDecisionSequence, reviewSkillActionIssue, sendTeamMessage, skillProofScope, teamInbox, updateExpertStage } from "../src/cli/expert-team.ts";
import { managerInbox } from "../src/cli/task-messages.ts";
import { callCli, type CliReply } from "../src/desktop/cli.ts";
import { boardActions } from "../src/desktop/board-actions.ts";
import { CodexRpcRejection, turnControl } from "../src/desktop/codex-rpc.ts";
import { leadSkillInstructions, notifyTeamMail, phaseStageReporter, watchTeamMail } from "../src/desktop/expert-tools.ts";
import { registerReviewSkillAttempt, skillEvidence } from "../src/desktop/skill-evidence.ts";
import { matchFindings, scanFindings } from "../src/desktop/document-scan.ts";
import { readStageRunHistory } from "../src/desktop/stage-run-history.ts";
import type { DocumentScan, RunActivity, Task } from "../src/cli/model.ts";

function fixture(t: TestContext) {
  const parent = realpathSync(tmpdir());
  // A board without a repository must not discover Git metadata above the fixture directory.
  process.env.GIT_CEILING_DIRECTORIES ??= parent;
  const root = mkdtempSync(join(parent, "taskboard-experts-"));
  t.after(() => { assert.equal(dirname(realpathSync(root)), parent); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); assert.equal(existsSync(root), false); });
  const location = { root, directory: join(root, ".tasks"), repository: null };
  initializeBoard(location, () => undefined);
  return { root, location, run: <T>(action: (store: BoardStore) => T) => onBoard(location, action) };
}
const brief = (key: string, expertId = "business-analyst", dependsOn: string[] = []) => ({ key, expertId, title: key,
  description: "A concrete stage", inputs: ["Project brief"], outputs: [key + ".md"], criteria: ["Verified result"], dependsOn });
const builtinIds = readJson(join(expertAssets(), "catalog.json")) as string[];

test("assigned skill batches are complete before a lead or stage can start", { timeout: 180_000 }, async t => {
  const f = fixture(t);
  const { expert, task, instructions } = f.run(store => {
    const expert = saveExpert(store, {
      id: "batch-fixture", name: "Batch fixture", group: "Test", prompt: "Test skill loading", enabled: true,
      skills: [
        { id: "workflow", name: "Workflow", content: "# Workflow\n\nReview the input." },
        { id: "first", name: "First", content: "# First\n\nCheck the output." },
        { id: "second", name: "Second", content: "# Second\n\nRecord the result." },
      ],
    });
    const skills = ["second", "missing", "first"];
    const plan = {
      lead: expert.id,
      reason: "Verify the complete skill set before work.",
      skills,
      stages: [{ ...brief("verify", expert.id), skills }],
    };
    const task = store.create({
      ...createTask(store.allocateId(), { actor: "user", title: "Check batch loading" }),
      status: "in_progress",
      expertTeam: { work: plan },
    });
    const instructions = JSON.parse(JSON.stringify(["workflow", "second", "first"].map(id =>
      expertSkill(store, expert.id, id)))) as ReturnType<typeof expertSkill>[];
    return { expert, task, instructions };
  });
  const reporter = phaseStageReporter(f.root, "work", task.id);
  t.after(() => reporter.close());
  const stage = { key: "verify", revision: task.revision, state: "running" };
  const missing = /batch-fixture\/missing: missing: no SKILL.md/;
  const readCard = () => f.run(store => store.card(task.id));

  await assert.rejects(leadSkillInstructions(f.root, task.id, expert, task.expertTeam?.work, "agent"), missing);
  const denied = await reporter.report(stage);
  assert.ok(!denied.ok);
  assert.equal(denied.error.code, "SKILL_NOT_FOUND");
  assert.match(denied.error.message, missing);
  assert.deepEqual(readCard().history, task.history);

  const skills = ["second", "workflow", "second", "first"];
  const plan = { ...task.expertTeam!.work!, skills, stages: [{ ...brief("verify", expert.id), skills }] };
  f.run(store => store.save({ ...store.card(task.id), expertTeam: { work: plan } }));
  await withLock(f.location.directory, () =>
    assert.rejects(leadSkillInstructions(f.root, task.id, expert, plan, "agent"), { code: "BOARD_BUSY" }));
  assert.deepEqual(readCard().history, task.history);

  const lead = await leadSkillInstructions(f.root, task.id, expert, plan, "agent");
  assert.deepEqual(lead, instructions.map(skill =>
    "Loaded board skill " + skill.skillId + " (" + skill.directory + ")\n" + skill.content));
  const started = await reporter.report(stage);
  assert.ok(started.ok);
  assert.deepEqual(started.data.assignedSkills, instructions);
  assert.equal(readCard().history.filter(event => event.expertStageStart).length, 1);

  const single = await callCli(f.root, ["expert-skill", task.id], {
    expertId: expert.id, skillId: "first", actor: "agent",
  });
  assert.deepEqual(single, { ok: true, data: instructions[2] });
  const reads = readCard().history.filter(event => event.expertSkill);
  assert.deepEqual(reads.map(event => event.expertSkill!.skillId), ["workflow", "second", "first", "workflow", "second", "first", "first"]);
  assert.ok(reads.every(event => event.actor === "agent" && event.expertSkill!.expertId === expert.id));
  assert.deepEqual(reads.map(event => event.expertSkill!.source), ["plan", "plan", "plan", "plan", "plan", "plan", "tool"]);
  const emptyExpert = { ...expert, skills: [] };
  assert.deepEqual(await leadSkillInstructions(f.root, task.id, emptyExpert, undefined, "agent"), []);

  const submitted = f.run(store => store.create({
    ...createTask(store.allocateId(), { actor: "user", title: "Check manager stage loading", workingDirectory: f.root }),
    status: "review",
    reviewModeOverride: { mode: "manager", version: 1 },
    result: { summary: "Checked", checks: [], limitations: [], noChanges: { head: null } },
    expertTeam: { review: plan },
  }));
  const manager = phaseStageReporter(f.root, "review");
  t.after(() => manager.close());
  const reviewed = await manager.report({ ...stage, id: submitted.id, revision: submitted.revision, targetHead: null });
  assert.ok(reviewed.ok, JSON.stringify(reviewed));
  assert.deepEqual(reviewed.data.assignedSkills, instructions);
});

test("Windows probes the selected Python and retries imports without running the assignment", {
  skip: process.platform !== "win32",
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "skill probe "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const apps = join(root, "WindowsApps");
  mkdirSync(apps);
  const alias = join(apps, "python3.exe");
  cpSync(join(process.env.SystemRoot!, "System32", "where.exe"), alias);
  const execute = async ([exe, ...args]: string[], variables: Record<string, string>) => {
    const result = spawnSync(exe, args, {
      cwd: root, encoding: "utf8", windowsHide: true,
      env: { ...process.env, Path: apps + ";" + process.env.Path, PYTHONPATH: root, ...variables },
    });
    assert.ifError(result.error);
    return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  await assert.rejects(checkSkillEnvironment(["missing-executor-binary --test"], execute), /missing-executor-binary/);
  await assert.rejects(checkSkillEnvironment(['python3 "scan.py" - --genre academic'], execute), /WindowsApps/);
  const marker = join(root, "ran");
  await checkSkillEnvironment(["node -e \"require('fs').writeFileSync('ran','')\""], execute);
  assert.equal(existsSync(marker), false);
  if (spawnSync("python.exe", ["-V"], { windowsHide: true }).status !== 0) {
    t.diagnostic("Python unavailable, skipping live import and stdin checks");
    return;
  }
  const command = 'python.exe -S "scan.py" - --genre academic';
  writeFileSync(join(root, "scan.py"), "import sys\nopen('ran','w').close()\nprint(sys.stdin.read().strip())");
  await assert.rejects(checkSkillEnvironment([command], execute), /No module named 'razdel'/);
  writeFileSync(join(root, "razdel.py"), "");
  await assert.rejects(checkSkillEnvironment([command], execute), /No module named 'pymorphy3'/);
  writeFileSync(join(root, "pymorphy3.py"), "");
  const folder = join(root, "scripts [old]");
  mkdirSync(folder);
  const script = join(folder, "scan.py");
  const absolute = `python.exe -S "${script}" - --genre academic`;
  const relative = "python.exe -S 'scripts [old]/scan.py' - --genre academic";
  for (const check of [absolute, relative]) {
    await assert.rejects(checkSkillEnvironment([check], execute), /Cannot read .*scan\.py/);
  }
  mkdirSync(script);
  await assert.rejects(checkSkillEnvironment([relative], execute), /Cannot read .*scan\.py/);
  rmSync(script, { recursive: true });
  cpSync(join(root, "scan.py"), script);
  await checkSkillEnvironment([absolute, relative], execute);
  await checkSkillEnvironment([command], execute);
  assert.equal(existsSync(marker), false);
  const summary = "Сводка с кавычками ' и $(exit 7)";
  const { argv, env } = skillShell(command, summary);
  const result = await execute(argv, env);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), summary);
});

test("document findings retain moved lines without spending one hit twice", () => {
  const hit = (line: number, hard = true) => ({ line, hard, rule: "dash", column: 2, previousLine: undefined });
  const current = [hit(1), hit(3), hit(4), hit(5)];
  matchFindings("start\na—\nb—\nc—", "a—\nstart\na—\nc—\nb—",
    [hit(2), hit(3), hit(4, false)], current, "@@ -0,0 +1 @@\n@@ -3 +3,0 @@\n@@ -4,0 +5 @@");
  assert.deepEqual(current.map(hit => hit.previousLine), [undefined, 2, undefined, 3]);
  const neighbour = [hit(2)];
  matchFindings("old\na—", "new\na—", [], neighbour, "@@ -1 +1 @@");
  assert.equal(neighbour[0].previousLine, undefined);
  const copy = [hit(4)];
  matchFindings("old\na—\nend", "new\na—\nend\na—", [hit(2)], copy,
    "@@ -1 +1 @@\n@@ -3,0 +4 @@");
  assert.equal(copy[0].previousLine, undefined);
});

test("exit 1 needs a complete, consistent scan and valid Unicode positions", () => {
  const report = {
    genre: "marketing", score: 70, band: "правка", words: 1, rhythm: { words: 1, sentences: 1 },
    notes: [], readiness: [], penalties: [], muted_by_genre: { hard_bans: 0, markers: 0 },
    structure: { paragraphs: 1 }, morph: { tokens: 1 }, lexical: { tokens: 1 }, repeats: { tokens: 1, phrases: [] },
    hard_bans: [{ name: "Длинное тире", category: "HARD BAN", count: 1, positions: [3] }],
    hard_ban_count: 1, markers: [], marker_count: 0,
  };
  const result = { exitCode: 1, stdout: JSON.stringify(report), stderr: "" };
  const text = "Я\n😀—";
  assert.equal(scanFindings(result, text)[0].column, 2);
  for (const change of [
    { stdout: "" }, { stdout: result.stdout.slice(0, -1) }, { stderr: "crash" },
    { timedOut: true }, { exitCode: 0 }, { exitCode: 2 },
    { stdout: JSON.stringify({ ...report, repeats: undefined }) },
    { stdout: JSON.stringify({ ...report, structure: {} }) },
    { stdout: JSON.stringify({ ...report, hard_ban_count: 2 }) },
  ]) {
    assert.throws(() => scanFindings({ ...result, ...change }, text), { code: "SKILL_COMMAND_FAILED" });
  }
  assert.throws(() => scanFindings(result, "Я"), { code: "SKILL_COMMAND_FAILED" });
});

const scanner = process.env.TASKBOARD_HUMANIZER_SCAN;
if (scanner) {
  for (const policy of ["new", "full"] as const) {
    test("humanizer-ru 3.34.0 on a temporary Git board: " + policy, { timeout: 600_000 }, async t => {
      const f = fixture(t);
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, { cwd: f.root, encoding: "utf8", windowsHide: true });
        assert.equal(result.status, 0, result.stderr);
      };
      git("init", "--initial-branch=main");
      git("config", "user.name", "Taskboard");
      git("config", "user.email", "fixture@example.invalid");
      const phrase = "Срок — один день.\r\n";
      const old = "статья.md";
      const path = "Новая статья.md";
      const body = phrase.repeat(13) + "Период – май.\r\n";
      writeFileSync(join(f.root, old), "\ufeff" + phrase.repeat(2) + body);
      git("add", old);
      git("commit", "-m", "Initial");
      const command = 'python "' + scanner + '" "' + path + '" --json';
      const draft = onBoard(locateBoard(f.root), store => {
        const task = createTask(store.allocateId(), {
          actor: "user", title: "Edit one paragraph", description: "Compare the article.", criteria: ["Article updated"],
        });
        planNewTask(store, task, {
          work: {
            lead: "business-analyst", reason: "Check the article.", stages: [], skills: ["workflow"],
            skillChecks: { workflow: { command, documentPolicy: policy } },
          },
          review: { lead: "business-analyst", reason: "Review the report.", stages: [] },
        });
        return store.create({ ...task, status: "ready", draftConfirmed: true, awaitingAnswer: false });
      });
      const cli = async <T>(args: string[], input?: object) => {
        const reply = await callCli<T>(f.root, args, input);
        assert.ok(reply.ok, JSON.stringify(reply));
        return reply.data;
      };
      const id = draft.id;
      const { worktree } = await cli<{ worktree: string }>(["start", id], { revision: draft.revision });
      const revision = f.run(store => store.card(id).revision);
      const file = join(worktree, path);
      rmSync(join(worktree, old));
      const content = "\ufeffЗаметка.\r\n" + body;
      writeFileSync(file, content);
      const evidence = skillEvidence(f.root, "work", "session", id);
      evidence.bind(async <T>() => ({ data: [], nextCursor: null }) as T, "lead");
      const input = { revision, command };
      const run = async () => {
        const reply = await evidence.runCommand(input, async (_, __, argv) => {
          assert.ok(argv);
          const output = spawnSync(argv[0], argv.slice(1), {
            cwd: worktree, encoding: "utf8", windowsHide: true,
            env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" },
          });
          return { exitCode: output.status ?? -1, stdout: output.stdout, stderr: output.stderr };
        });
        assert.ok(reply.ok && "document" in reply.data, JSON.stringify(reply));
        return reply.data.document as DocumentScan;
      };
      const report = await run();
      assert.equal(report.previousPath, old);
      assert.equal(report.path, path);
      assert.equal(report.findings.filter(hit => hit.hard && hit.previousLine).length, 14);
      assert.equal(readFileSync(file, "utf8"), content);
      assert.equal((await evidence.verify({ revision })).ok, false);
      const observe = (id: string) => {
        const item = {
          id, type: "mcpToolCall", server: "ai_taskboard", tool: "expert_run_skill_command",
          arguments: input, status: "completed", result: { isError: false },
        };
        for (const method of ["item/started", "item/completed"]) {
          evidence.observe({ method, params: { threadId: "lead", item } }, "lead");
        }
      };
      observe("scan");
      const verified = await evidence.verify({ revision });
      assert.ok(verified.ok, JSON.stringify(verified));
      const submit = async () => {
        const { token } = await cli<{ token: string }>(["preview", id, "--compact"]);
        return callCli<Task>(f.root, ["submit", id], {
          token, message: "docs: edit article", summary: "Edited.", checks: ["Scanned."],
        });
      };
      const failure = (reply: CliReply<Task>) => {
        assert.ok(!reply.ok, JSON.stringify(reply));
        return reply.error;
      };
      const source = join(worktree, old);
      cpSync(join(f.root, old), source);
      assert.equal(failure(await submit()).code, "SKILL_USE_REQUIRED");
      const copy = await run();
      assert.equal(copy.previousPath, undefined);
      assert.equal(copy.findings.filter(hit => hit.hard && !hit.previousLine).length, 14);
      observe("copy");
      assert.ok((await evidence.verify({ revision })).ok);
      assert.equal(failure(await submit()).code, "CHECKS_REQUIRED");
      rmSync(source);
      assert.equal(failure(await submit()).code, "SKILL_USE_REQUIRED");
      assert.deepEqual(await run(), report);
      observe("renamed");
      assert.ok((await evidence.verify({ revision })).ok);
      if (policy === "full") {
        assert.equal(failure(await submit()).code, "CHECKS_REQUIRED");
        return;
      }
      writeFileSync(file, content + phrase.repeat(4));
      assert.equal(failure(await submit()).code, "SKILL_USE_REQUIRED");
      const changed = await run();
      assert.equal(changed.findings.filter(hit => hit.hard && !hit.previousLine).length, 2);
      observe("changed");
      assert.ok((await evidence.verify({ revision })).ok);
      assert.equal(failure(await submit()).code, "CHECKS_REQUIRED");
      writeFileSync(file, content);
      await run();
      observe("corrected");
      const corrected = await evidence.verify({ revision });
      assert.ok(corrected.ok && "skillItems" in corrected.data);
      assert.deepEqual(corrected.data.skillItems, { workflow: "corrected" });
      const submitted = await submit();
      assert.ok(submitted.ok, JSON.stringify(submitted));
      const review = await cli<Task>(["review", id, "--compact"]);
      assert.deepEqual(review.result?.documents, [report]);
    });
  }
}

test("scan.py requires summary input and current routed evidence even on zero exit", async t => {
  const f = fixture(t);
  const command = 'python3 "folder with spaces/scan.py" - --genre academic';
  const { id, revision } = f.run(store => store.create({
    ...createTask(store.allocateId(), { actor: "user", title: "Scan the summary" }),
    status: "in_progress",
    expertTeam: { work: {
      lead: "product-owner", reason: "Check the summary.", stages: [], skills: ["workflow"],
      skillChecks: { workflow: { command } }, skillExpertRevision: readExpert(store, "product-owner").revision,
    } },
  }));
  const evidence = skillEvidence(f.root, "work", "session", id);
  evidence.bind(async <T>() => ({ data: [], nextCursor: null }) as T, "lead");
  const args = { revision, command };
  for (const stdin of [undefined, "", " \n ", 42]) {
    const reply = await evidence.runCommand({ ...args, stdin }, async () => assert.fail("empty input"));
    assert.ok(!reply.ok && reply.error.code === "INVALID_INPUT");
  }
  const stdin = "Проверили обе части отчёта.";
  const input = { ...args, stdin };
  for (const stdout of ["Текст пуст, сканировать нечего.", '{"empty": true}']) {
    const empty = await evidence.runCommand(input, async () => ({ exitCode: 0, stdout, stderr: "" }));
    assert.ok(!empty.ok && empty.error.code === "SKILL_COMMAND_FAILED");
  }
  const observe = (item: object) => {
    for (const method of ["item/started", "item/completed"]) {
      evidence.observe({ method, params: { threadId: "lead", item } }, "lead");
    }
  };
  observe({ id: "direct", type: "commandExecution", command, status: "completed", exitCode: 0 });
  const routed = {
    type: "mcpToolCall", server: "ai_taskboard", tool: "expert_run_skill_command",
    status: "completed", result: { isError: false },
  };
  observe({ ...routed, id: "empty", arguments: args });
  observe({ ...routed, id: "old", arguments: { ...input, revision: revision - 1 } });
  assert.equal((await evidence.verify({ revision })).ok, false);
  const success = await evidence.runCommand(input, async (exact, text) => {
    assert.equal(exact, command);
    assert.equal(text, stdin);
    return { exitCode: 0, stdout: "86/100", stderr: "" };
  });
  assert.ok(success.ok);
  observe({ ...routed, id: "fresh", arguments: input });
  assert.ok((await evidence.verify({ revision })).ok);
});

test("routed command evidence follows the bound stage attempt", async t => {
  const f = fixture(t);
  const skill = "anthropics--skills--skills--webapp-testing";
  const command = "node check.mjs";
  const task = f.run(store => store.create({
    ...createTask(store.allocateId(), { actor: "user", title: "Verify the assigned command" }),
    status: "in_progress",
    expertTeam: { work: {
      lead: "product-owner",
      reason: "Coordinate the check.",
      stages: [{
        ...brief("verify", "qa-engineer"),
        skills: [skill],
        skillChecks: { [skill]: { command } },
        skillExpertRevision: readExpert(store, "qa-engineer").revision,
      }],
    } },
  }));
  const { id, revision } = task;
  const lead = "lead";
  const child = "child";
  const sessionId = "current-session";
  const key = "verify";
  const args = { revision, key, command };
  const outputs = { "verify.md": "Checked" };
  const evidence = skillEvidence(f.root, "work", sessionId, id);
  evidence.bind(async <T>() => ({ data: [], nextCursor: null }) as T, lead);
  const stage = (state: "running" | "blocked") => f.run(store => updateExpertStage(store, id, "work", {
    revision, key, state, sessionId, threadId: lead, agentId: child, result: "Retry the check.",
  }));
  const item = {
    id: "routed",
    type: "mcpToolCall",
    server: "ai_taskboard",
    tool: "expert_run_skill_command",
    arguments: args,
    status: "completed",
    result: { isError: false },
  };
  const observe = (threadId: string, method: string, action: object) =>
    evidence.observe({ method, params: { threadId, item: action } }, lead);
  const execute = async (exact: string) => {
    assert.equal(exact, command);
    return { exitCode: 0, stdout: "Checked", stderr: "" };
  };
  const verify = () => evidence.verify({ revision, outputs }, key, child);
  const failure = (reply: CliReply) => {
    assert.ok(!reply.ok, "Expected the command proof to be rejected.");
    return reply.error;
  };
  assert.equal(failure(await evidence.runCommand(args, execute)).code, "EXPERT_STAGE_NOT_RUNNING");
  stage("running");
  for (const timedOut of [true, false]) {
    const interrupted = await evidence.runCommand(args, async () => {
      stage("blocked");
      stage("running");
      return { timedOut, exitCode: timedOut ? 124 : 0, stdout: "", stderr: "" };
    });
    assert.equal(failure(interrupted).code, "REVISION_CONFLICT");
    assert.equal(f.run(store => store.card(id).skillTimeouts), undefined);
  }
  assert.ok((await evidence.runCommand(args, execute)).ok);
  observe(child, "item/started", item);
  observe(child, "item/completed", item);
  await delay(5);
  stage("blocked");
  stage("running");
  assert.match(failure(await verify()).message, /outside this attempt/);
  const fresh = { ...item, id: "fresh" };
  observe(lead, "item/started", fresh);
  observe(lead, "item/completed", fresh);
  assert.equal(failure(await verify()).code, "SKILL_USE_REQUIRED");
  assert.ok((await evidence.runCommand(args, execute)).ok);
  observe(child, "item/started", fresh);
  observe(child, "item/completed", fresh);
  observe(child, "item/completed", { id: "answer", type: "agentMessage", text: JSON.stringify({ outputs }) });
  assert.ok((await verify()).ok);
  const proof = f.run(store => store.card(id).history.at(-1)?.expertSkillProof);
  assert.equal(proof?.items[skill], fresh.id);
  assert.equal(proof?.sessionId, sessionId);
  assert.equal(proof?.agentId, child);
  assert.equal(proof?.key, key);
  await delay(5);
  stage("blocked");
  stage("running");
  const direct = { id: "direct", type: "commandExecution", command, status: "completed", exitCode: 7 };
  observe(child, "item/started", direct);
  observe(child, "item/completed", direct);
  assert.match(failure(await verify()).message, /exited with code 7/);
  const success = { ...direct, id: "direct-success", exitCode: 0 };
  observe(child, "item/started", success);
  observe(child, "item/completed", success);
  observe(child, "item/completed", { id: "direct-answer", type: "agentMessage", text: JSON.stringify({ outputs }) });
  assert.ok((await verify()).ok);
  assert.equal(f.run(store => store.card(id).history.at(-1)?.expertSkillProof?.items[skill]), success.id);
});

test("the active reviewer gets a signal for newly addressed mail and can read it", { timeout: 15_000 }, async t => {
  const f = fixture(t);
  const task = f.run(store => {
    const task = store.create(createTask(store.allocateId(), { actor: "user", title: "Review the brief" }));
    return createExpertPlan(store, task.id, {
      revision: task.revision, phase: "review", lead: "business-analyst", reason: "Confirm the acceptance criteria independently.",
      stages: [brief("verify")],
    }).parent;
  });
  const boundary = f.run(store => sendTeamMessage(store, task.id, "manager", {
    to: "review:verify", text: "Previous submission",
  }).sequence);
  const notice = Promise.withResolvers<string>();
  const deadline = setTimeout(() => notice.reject(new Error("No review mail signal")), 10_000);
  const stop = watchTeamMail(f.root, task.id, {
    interrupt: async () => {},
    steer: async text => { notice.resolve(text); },
  }, "reviewer", boundary);
  t.after(async () => {
    clearTimeout(deadline);
    await stop();
  });
  const sent = f.run(store => {
    sendTeamMessage(store, task.id, "reviewer", { to: "manager", text: "Reviewer asks for evidence" });
    sendTeamMessage(store, task.id, "manager", { to: task.id, text: "Executor-only handoff" });
    return sendTeamMessage(store, task.id, "manager", { to: "review:verify", text: "Verify the missing loading state." });
  });
  const notification = await notice.promise;
  await stop();
  assert.match(notification, new RegExp("sequence " + sent.sequence + "\\b"));
  assert.doesNotMatch(notification, /loading state/);
  const inbox = f.run(store => teamInbox(store, task.id, "reviewer", boundary));
  assert.deepEqual(inbox.messages.map(m => m.text), ["Reviewer asks for evidence", "Verify the missing loading state."]);
});

test("a legacy child receives team mail written during delivery and after a missed board event", { timeout: 45_000 }, async t => {
  const f = fixture(t);
  const { parent, child } = f.run(store => {
    const parent = store.create(createTask(store.allocateId(), { actor: "user", title: "Parent mailbox" }));
    const child = store.create({ ...createTask(store.allocateId(), { actor: "user", title: "Legacy stage" }),
      expertStage: { parentId: parent.id, key: "check", inputs: [], outputs: [] } });
    return { parent, child };
  });
  const received = [Promise.withResolvers<string>(), Promise.withResolvers<string>(), Promise.withResolvers<string>()];
  const resume = Promise.withResolvers<void>();
  let count = 0;
  const stop = watchTeamMail(f.root, child.id, {
    interrupt: async () => {},
    steer: async text => {
      received[count++].resolve(text);
      if (count === 1) await resume.promise;
    },
  }, "agent");
  const post = async (text: string) => {
    const result = await callCli<{ sequence: number }>(f.root, ["expert-message", parent.id], {
      actor: "manager", to: "team", text,
    });
    assert.ok(result.ok, JSON.stringify(result));
    return result.data.sequence;
  };
  try {
    const first = await post("First");
    assert.match(await received[0].promise, new RegExp("sequence " + first + "\\b"));
    const second = await post("During first delivery");
    notifyTeamMail(f.root, [{ id: parent.id, historyLength: second }]);
    resume.resolve();
    assert.match(await received[1].promise, new RegExp("sequence " + second + "\\b"));
    const started = performance.now();
    const third = await post("Only the external writer sees this change");
    assert.match(await received[2].promise, new RegExp("sequence " + third + "\\b"));
    const elapsed = performance.now() - started;
    t.diagnostic(`Missed mail delivered in ${elapsed} ms including CLI write`);
    assert.ok(elapsed <= 30_000);
    await stop();
    assert.equal(f.run(store => store.card(child.id).teamMailNotifiedThrough?.agent), third);
  } finally {
    resume.resolve();
    stop();
  }
});

test("team mail shares one recovery timer per board until the last turn ends", async t => {
  const f = fixture(t);
  const timers = t.mock.method(globalThis, "setInterval");
  const cleared = t.mock.method(globalThis, "clearInterval");
  const stops = Array.from({ length: 8 }, (_, index) => {
    const task = f.run(store => store.create(createTask(store.allocateId(), {
      actor: "user", title: "Mailbox " + index,
    })));
    return watchTeamMail(f.root, task.id, {
      interrupt: async () => {},
      steer: async () => assert.fail(),
    }, "agent");
  });
  try {
    assert.equal(timers.mock.callCount(), 1);
    await Promise.all(stops.slice(1).map(stop => stop()));
    const timer = timers.mock.calls[0].result;
    const releases = () => cleared.mock.calls.filter(call => call.arguments[0] === timer).length;
    assert.equal(releases(), 0);
    await stops[0]();
    assert.equal(releases(), 1);
  } finally {
    await Promise.all(stops.map(stop => stop()));
  }
});

test("unchanged team mail does not spawn CLI processes after the initial claim", async t => {
  const f = fixture(t);
  const task = f.run(store => store.create(createTask(store.allocateId(), { actor: "user", title: "Quiet mailbox" })));
  const spawn = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  const stop = watchTeamMail(f.root, task.id, { interrupt: async () => {}, steer: async () => assert.fail() }, "agent");
  try {
    await t.waitFor(() => assert.equal(spawn.mock.callCount(), 1));
    await once(spawn.mock.calls[0].result!, "close");
    // Let watchTeamMail apply the CLI reply before the first board update.
    await setImmediate();
    const snapshot = [{ id: task.id, historyLength: task.history.length }];
    for (let tick = 0; tick < 3; tick++) {
      notifyTeamMail(f.root, snapshot);
      await delay(1500);
    }
    assert.equal(spawn.mock.callCount(), 1);
    stop();
    notifyTeamMail(f.root, [{ id: task.id, historyLength: task.history.length + 1 }]);
    assert.equal(spawn.mock.callCount(), 1);
  } finally {
    stop();
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test("executor team mail signals survive a restart and new replies reach the same session", { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const threadId = "01234567-1234-5678-1234-123456789012";
  const task = f.run(store => store.create({
    ...createTask(store.allocateId(), { actor: "user", title: "Use the approved fixture" }),
    status: "in_progress",
    codexThreadId: threadId,
  }));
  const ask = (text: string) => f.run(store => sendTeamMessage(store, task.id, task.id, {
    to: "manager", kind: "question", text,
  }));
  const reply = (replyTo: number, text: string) => f.run(store => sendTeamMessage(store, task.id, "manager", {
    to: task.id, replyTo, text,
  }));
  const signals: object[] = [];
  const start = (turn: string) => {
    const noticed = Promise.withResolvers<void>();
    const control = turnControl(async <R>(method: string, params: object) => {
      assert.equal(method, "turn/steer");
      signals.push(params);
      noticed.resolve();
      return {} as R;
    }, threadId, turn);
    const stop = watchTeamMail(f.root, task.id, control, "agent");
    t.after(stop);
    return { noticed: noticed.promise, stop };
  };

  const first = start("first");
  const question = ask("Which fixture should I use?");
  const answer = reply(question.sequence, "Use the CSV fixture.");
  await first.noticed;
  await first.stop();
  assert.match(JSON.stringify(signals[0]), new RegExp("sequence " + answer.sequence + "\\b"));

  const restarted = start("restarted");
  await delay(3_500);
  restarted.stop();
  assert.equal(signals.length, 1);
  const checkClaim = (afterSequence: unknown) => callCli(f.root, ["expert-notify", task.id], { actor: "agent", afterSequence });
  assert.deepEqual(await checkClaim(0), { ok: true, data: { sequence: null } });

  const nextQuestion = ask("Which separator should I use?");
  const nextAnswer = reply(nextQuestion.sequence, "Use commas.");
  const inbox = await callCli<ReturnType<typeof teamInbox>>(f.root, ["expert-inbox", task.id], {
    actor: "agent", afterSequence: nextQuestion.sequence,
  });
  assert.ok(inbox.ok);
  assert.deepEqual(inbox.data.messages.map(mail => mail.replyTo), [nextQuestion.sequence]);
  const resumed = start("resumed");
  await resumed.noticed;
  await resumed.stop();
  assert.equal(signals.length, 2);
  assert.deepEqual(signals.map(entry => {
    const { threadId, expectedTurnId } = entry as { threadId: string; expectedTurnId: string };
    return { threadId, expectedTurnId };
  }), [{ threadId, expectedTurnId: "first" }, { threadId, expectedTurnId: "resumed" }]);
  assert.match(JSON.stringify(signals[1]), new RegExp("sequence " + nextAnswer.sequence + "\\b"));
  assert.deepEqual(await checkClaim(0), { ok: true, data: { sequence: null } });
  const saved = f.run(store => store.card(task.id));
  assert.equal(saved.revision, task.revision);
  assert.equal(saved.codexThreadId, threadId);
});

for (const actor of ["agent", "reviewer"] as const) {
  for (const rejected of [true, false]) {
    const cause = rejected ? "RPC rejected" : "delivery outcome unknown";
    test(actor + " retries team mail after " + cause, { timeout: 45_000 }, async t => {
      const f = fixture(t);
      const task = f.run(store => store.create(createTask(store.allocateId(), { actor: "user", title: "Retry" })));
      const post = () => f.run(store => sendTeamMessage(store, task.id, "manager", {
        to: actor === "agent" ? task.id : "reviewer", text: "Private reply",
      }).sequence);
      const boundary = post();
      const sequence = post();
      const requests: object[] = [];
      const errors = t.mock.method(console, "error", () => {});
      const start = (turn: string) => {
        const sent = Promise.withResolvers<void>();
        const control = turnControl(async <R>(method: string, params: object) => {
          requests.push({ method, ...params });
          sent.resolve();
          if (turn === "old") {
            if (rejected) throw new CodexRpcRejection("Turn ended");
            throw Object.assign(new Error("Connection lost"), { code: "CODEX_PROCESS_CLOSED" });
          }
          return {} as R;
        }, "thread", turn);
        const stop = watchTeamMail(f.root, task.id, control, actor, boundary);
        t.after(stop);
        return { stop, sent: sent.promise };
      };
      const read = () => f.run(store => store.card(task.id));
      const old = start("old");
      await old.sent;
      await old.stop();
      assert.deepEqual(errors.mock.calls.map(call => call.arguments), [
        ["Team mail turn/steer " + cause, { taskId: task.id, actor, sequence }],
      ]);
      assert.equal(read().teamMailNotifiedThrough?.[actor], undefined);
      assert.equal(read().teamMailPending, undefined);
      const next = start("next");
      await next.sent;
      await next.stop();
      assert.equal(read().teamMailNotifiedThrough?.[actor], sequence);
      assert.equal(read().teamMailPending, undefined);
      assert.deepEqual(f.run(store => teamInbox(store, task.id, actor === "agent" ? task.id : actor, boundary)).messages.map(m => m.sequence), [sequence]);
      const restarted = await callCli(f.root, ["expert-notify", task.id], {
        actor, afterSequence: boundary, reserve: true,
      });
      assert.deepEqual(restarted, { ok: true, data: { sequence: null } });
      assert.deepEqual(requests.map(request => {
        const { method, expectedTurnId, input } = request as {
          method: string; expectedTurnId: string; input: { text: string }[];
        };
        return [method, expectedTurnId, input[0].text.match(/sequence (\d+)/)?.[1]];
      }), [["turn/steer", "old", String(sequence)], ["turn/steer", "next", String(sequence)]]);
    });
  }
}

for (const outcome of ["confirmed", "rejected", "unknown"]) {
  test("team mail replays " + outcome + " after BOARD_BUSY across turns", { timeout: 30_000 }, async t => {
    const f = fixture(t);
    const task = f.run(store => store.create(createTask(store.allocateId(), { actor: "user", title: "Busy" })));
    const { sequence } = f.run(store => sendTeamMessage(store, task.id, "manager", {
      to: task.id, text: "Persist the outcome",
    }));
    const original = childProcess.spawn;
    const writes: string[] = [];
    const replayed = Promise.withResolvers<void>();
    const retried = Promise.withResolvers<void>();
    const spawn = t.mock.method(childProcess, "spawn", (file: string, args: string[], options: childProcess.SpawnOptions) => {
      if (!args.includes("expert-notify-result")) return original(file, args, options);
      const busy = writes.length < 2;
      const child = busy
        ? original(process.execPath, ["-e", `
            process.stdin.resume();
            process.stdin.on("end", () => console.log(JSON.stringify({
              ok: false, error: { code: "BOARD_BUSY", message: "Busy" },
            })));
          `], options)
        : original(file, args, options);
      const end = t.mock.method(child.stdin!, "end");
      child.once("close", () => {
        writes.push(String(end.mock.calls[0].arguments[0]));
        if (!busy) replayed.resolve();
      });
      return child;
    });
    syncBuiltinESMExports();
    const sent = Promise.withResolvers<void>();
    const calls: string[] = [];
    const errors = t.mock.method(console, "error", () => {});
    const start = (turn: string) => watchTeamMail(f.root, task.id, {
      interrupt: async () => {},
      steer: async () => {
        calls.push(turn);
        if (turn === "next") {
          retried.resolve();
          return;
        }
        sent.resolve();
        if (outcome === "rejected") throw new CodexRpcRejection("Turn ended");
        if (outcome === "unknown") throw new Error("Disconnected");
      },
    }, "agent");
    const old = start("old");
    let next: ReturnType<typeof start> | undefined;
    try {
      await sent.promise;
      await old();
      assert.equal(writes.length, 2);
      assert.equal(errors.mock.calls.at(-1)?.arguments[0], "Team mail notification state error");
      const pending = f.run(store => store.card(task.id).teamMailPending?.agent?.[0]);
      assert.ok(pending);
      next = start("next");
      await replayed.promise;
      const expected = { actor: "agent", token: pending.token, outcome: outcome === "confirmed" ? "confirmed" : "retry" };
      assert.deepEqual(writes.slice(0, 3).map(write => JSON.parse(write)), [expected, expected, expected]);
      if (outcome !== "confirmed") await retried.promise;
      await next();
      assert.deepEqual(readdirSync(join(f.location.directory, "team-mail-results")), []);
      assert.deepEqual(calls, outcome === "confirmed" ? ["old"] : ["old", "next"]);
      const saved = f.run(store => store.card(task.id));
      assert.equal(saved.teamMailNotifiedThrough?.agent, sequence);
      assert.equal(saved.teamMailPending, undefined);
    } finally {
      await old();
      await next?.();
      spawn.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("team mail can be reclaimed after the sending process exits", t => {
  const f = fixture(t);
  const exited = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.equal(exited.status, 0);
  const task = f.run(store => store.create(createTask(store.allocateId(), { actor: "user", title: "Reconnect" })));
  const { sequence } = f.run(store => sendTeamMessage(store, task.id, "manager", { to: task.id, text: "Reply" }));
  f.run(store => {
    store.save({
      ...store.card(task.id),
      teamMailPending: { agent: [{ token: "abandoned", sequence, owner: exited.pid }] },
    });
  });
  const claim = f.run(store => claimTeamMailNotification(store, task.id, "agent", 0, false, true));
  assert.equal(claim.sequence, sequence);
  assert.ok(claim.token);
  assert.deepEqual(f.run(store => store.card(task.id).teamMailPending?.agent), [
    { token: claim.token, sequence, owner: process.ppid },
  ]);
});

test("a delayed team mail acknowledgement survives a later refusal", { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const task = f.run(store => store.create(createTask(store.allocateId(), { actor: "user", title: "Slow RPC" })));
  const post = () => f.run(store => sendTeamMessage(store, task.id, "manager", {
    to: task.id, text: "Reply",
  }).sequence);
  const first = post();
  const sent = Promise.withResolvers<void>();
  const confirm = Promise.withResolvers<void>();
  const requests: string[] = [];
  const stop = watchTeamMail(f.root, task.id, {
    interrupt: async () => {},
    steer: async text => {
      requests.push(text);
      sent.resolve();
      await confirm.promise;
    },
  }, "agent");
  try {
    await sent.promise;
    const later = Date.now() + 61_000;
    const clock = t.mock.method(Date, "now", () => later);
    const competing = f.run(store => claimTeamMailNotification(store, task.id, "agent", 0, false, true));
    clock.mock.restore();
    assert.deepEqual(competing, { sequence: null, busy: true });

    const second = post();
    const refused = Promise.withResolvers<void>();
    t.mock.method(console, "error", () => {});
    const stopSecond = watchTeamMail(f.root, task.id, {
      interrupt: async () => {},
      steer: async text => {
        requests.push(text);
        refused.resolve();
        throw new CodexRpcRejection("New turn ended");
      },
    }, "agent");
    t.after(stopSecond);
    await refused.promise;
    await stopSecond();
    confirm.resolve();
    await stop();
    assert.deepEqual(requests.map(text => text.match(/sequence (\d+)/)?.[1]), [String(first), String(second)]);
    const saved = f.run(store => store.card(task.id));
    assert.deepEqual(saved.teamMailNotifiedThrough, { agent: first });
    assert.equal(saved.teamMailPending, undefined);
    assert.equal(f.run(store => claimTeamMailNotification(store, task.id, "agent", 0)).sequence, second);
  } finally {
    confirm.resolve();
    await stop();
  }
});

test("a late reviewer refusal cannot undo a competing delivery", { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const task = f.run(store => store.create(createTask(store.allocateId(), { actor: "user", title: "Overlap" })));
  const post = (to: string) => f.run(store => sendTeamMessage(store, task.id, "manager", { to, text: "Reply" }).sequence);
  const boundary = post("reviewer");
  const first = post("reviewer");
  const pending = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const old = watchTeamMail(f.root, task.id, {
    interrupt: async () => {},
    steer: async text => {
      pending.resolve(text);
      await release.promise;
      throw new CodexRpcRejection("Old turn ended");
    },
  }, "reviewer", boundary);
  t.mock.method(console, "error", () => {});
  try {
    assert.ok((await pending.promise).includes("sequence " + first + "."));
    const competing = await callCli(f.root, ["expert-notify", task.id], {
      actor: "reviewer", afterSequence: boundary, reserve: true,
    });
    assert.deepEqual(competing, { ok: true, data: { sequence: null, busy: true } });
    const next = post("reviewer");
    post(task.id);
    const received = Promise.withResolvers<string>();
    const stop = watchTeamMail(f.root, task.id, {
      interrupt: async () => {},
      steer: async text => received.resolve(text),
    }, "reviewer", boundary);
    t.after(stop);
    assert.ok((await received.promise).includes("sequence " + next + "."));
    await stop();
    release.resolve();
    await old();
    const saved = f.run(store => store.card(task.id));
    assert.deepEqual(saved.teamMailNotifiedThrough, { reviewer: next });
    assert.equal(saved.teamMailPending, undefined);
  } finally {
    release.resolve();
    await old();
  }
});

test("expert-notify rejects malformed cursors without claiming a pending reply", async t => {
  const f = fixture(t);
  const task = f.run(store => store.create(createTask(store.allocateId(), { actor: "user", title: "Validate the notification cursor" })));
  const mail = f.run(store => sendTeamMessage(store, task.id, "manager", { to: task.id, text: "Pending reply" }));
  const claim = (afterSequence: unknown) => callCli(f.root, ["expert-notify", task.id], { actor: "agent", afterSequence });
  for (const invalid of ["1x", "0x1", "1", -1]) {
    const result = await claim(invalid);
    assert.equal(result.ok ? "" : result.error.code, "INVALID_INPUT");
  }
  assert.deepEqual(await claim(0), { ok: true, data: { sequence: mail.sequence } });
});

test("board-local expert packages can be edited, disabled and extended without changing provider profiles", t => {
  const f = fixture(t);
  f.run(store => {
    assert.deepEqual(listExperts(store).map(expert => expert.id), [...builtinIds].sort());
    assert.equal(existsSync(join(f.location.directory, "experts")), false);
    const managerRoles = expertContext(store, ["business-analyst", "product-owner"]);
    assert.equal(managerRoles.length, 2); assert.match(managerRoles[0].prompt, /Бизнес/);
    const role = readExpert(store, "product-owner");
    const saved = saveExpert(store, { ...role, prompt: "Our own product rules" });
    assert.equal(saved.revision, role.revision + 1);
    assert.throws(() => saveExpert(store, { ...role }), /changed/);
    const created = saveExpert(store, { version: 1, id: "custom-editor", name: "Editor", group: "Custom", enabled: true,
      prompt: "Edit the supplied text", skills: [{ id: "edit", name: "Edit", content: "Preserve the meaning" }] });
    assert.match(expertSkill(store, created.id, "edit").content, /Preserve the meaning\s*$/);
    saveExpert(store, { ...created, enabled: false });
    assert.throws(() => expertContext(store, [created.id]), /disabled/);
    assert.throws(() => readExpert(store, "../../escape"), /without paths/);
    assert.equal(listExperts(store).length, builtinIds.length + 1);
  });
  f.run(store => assert.equal(readExpert(store, "product-owner").prompt, "Our own product rules"));
  assert.deepEqual(readdirSync(join(f.location.directory, "experts")), ["custom-editor"]);
  assert.equal(existsSync(join(f.root, ".codex")), false); assert.equal(existsSync(join(f.root, ".claude")), false);
});

test("desktop skill updates replace stock copies and preserve custom profiles and active assignments", t => {
  const ids = ["cross-desktop-developer", "desktop-qa"];
  const electron = "vercel-labs--agent-browser--skill-data--electron";
  const diagnostic = "obra--superpowers--skills--systematic-debugging";
  const verification = "obra--superpowers--skills--verification-before-completion";
  const fresh = fixture(t);
  useSkillHome(t, fresh.root);
  const factory = fresh.run(store => expertContext(store, ids));

  for (const migrated of [false, true]) {
    for (const newline of ["\n", "\r\n"]) {
      const f = fixture(t);
      const storage = f.location.directory;
      const shelf = migrated ? "expert-overrides" : "experts";
      if (migrated) {
        writeFileSync(join(storage, "expert-storage-v1"), "1\n");
        writeFileSync(join(storage, "expert-storage-v2"), "2\n");
      }
      for (const profile of factory) {
        const workflow = profile.skills.find(skill => skill.id === "workflow")!;
        const old = {
          ...profile,
          prompt: profile.prompt.replace(/\r?\n/g, newline),
          skills: [
            { ...workflow, content: workflow.content!.replace(/\r?\n/g, newline) },
            profile.skills.find(skill => skill.id === electron)!,
          ],
        };
        const directory = join(storage, shelf, profile.id);
        mkdirSync(directory, { recursive: true });
        writeJson(join(directory, "expert.json"), old);
      }
      const plan = {
        lead: ids[0],
        reason: "Keep the existing assignment",
        skills: [electron],
        skillChecks: { [electron]: { command: "agent-browser snapshot -i" } },
        skillExpertRevision: 1,
        stages: [brief("qa", ids[1])],
      };
      const card = f.run(store => store.create({
        ...createTask(store.allocateId(), { actor: "user", title: "Existing desktop assignment" }),
        status: "in_progress",
        expertTeam: { work: plan },
      }));
      f.run(store => {
        assert.deepEqual(expertContext(store, ids), factory);
        for (const id of ids) {
          assert.ok(!existsSync(join(storage, shelf, id, "expert.json")));
        }
        const saved = store.card(card.id);
        assert.deepEqual(saved.expertTeam?.work, plan);
        assert.deepEqual(skillProofScope(store, saved, "work")?.skillChecks, plan.skillChecks);
      });
    }
  }
  const customized = fixture(t);
  const custom = customized.run(store => saveExpert(store, {
    ...readExpert(store, ids[1]),
    prompt: "Board-specific desktop QA",
    skills: factory[1].skills.filter(skill => skill.id === "workflow" || skill.id === electron),
  }));
  customized.run(store => assert.deepEqual(readExpert(store, custom.id), custom));
  fresh.run(store => {
    for (const profile of factory) {
      assert.deepEqual(profile.skills.map(skill => skill.id), ["workflow", electron, diagnostic, verification]);
      assert.match(expertSkill(store, profile.id, diagnostic).content, /# Systematic Debugging/);
      assert.match(expertSkill(store, profile.id, verification).content, /# Verification Before Completion/);
    }
  });
});

test("existing board profiles keep their assigned IDs when matching builtins ship", t => {
  for (const migrated of [false, true]) {
    const f = fixture(t);
    const ids = ["cloud-security-engineer", "iam-specialist"];
    const shelf = join(f.location.directory, "experts");
    mkdirSync(shelf);
    if (migrated) {
      writeFileSync(join(f.location.directory, "expert-storage-v1"), "1\n");
    }
    for (const id of ids) {
      const path = join(shelf, id);
      mkdirSync(path);
      writeJson(join(path, "expert.json"), {
        version: 1,
        id,
        name: "Local " + id,
        group: "Local",
        enabled: true,
        revision: 7,
        prompt: "Use local procedures",
        skills: [{ id: "workflow", name: "Local instructions", content: "Local checklist" }],
        requirements: [],
        limitations: "",
      });
    }
    const task = f.run(store => {
      const task = store.create(createTask(store.allocateId(), { actor: "user", title: "Keep the old role" }));
      createExpertPlan(store, task.id, {
        revision: task.revision,
        phase: "work",
        lead: ids[0],
        reason: "Use the local role",
        stages: [brief("iam", ids[1])],
      });
      return task;
    });
    f.run(store => {
      for (const id of ids) {
        assert.equal(listExperts(store, id)[0].name, "Local " + id);
        const profile = readExpert(store, id);
        assert.equal(profile.revision, 7);
        assert.match(expertSkill(store, id, "workflow").content, /Local checklist/);
        saveExpert(store, { ...profile, prompt: "Updated local procedures" });
      }
    });
    f.run(store => {
      const updated = store.card(task.id);
      assert.equal(updated.expertTeam?.work?.lead, ids[0]);
      assert.equal(updated.expertTeam?.work?.stages[0].expertId, ids[1]);
      for (const id of ids) {
        assert.equal(readExpert(store, id).prompt, "Updated local procedures");
        assert.equal(existsSync(join(f.location.directory, "expert-overrides", id)), false);
      }
    });
  }
});

test("saved threat-model skill IDs resolve to the shared MIT instruction", t => {
  const f = fixture(t);
  const skillId = "openai--plugins--plugins--codex-security--skills--threat-model";
  f.run(store => {
    for (const id of ["appsec-engineer", "security-architect", "ai-security-specialist"]) {
      const result = expertSkill(store, id, skillId);
      assert.equal(result.skillId, skillId);
      assert.equal(result.directory, join(expertAssets(), "library", "ai-taskboard", "skills", "threat-model"));
      assert.equal(result.sourceUrl, undefined);
      assert.match(result.content, /^license: MIT$/m);
    }
  });
});

test("legacy expert copies are pruned while profiles and unknown bytes survive a restart", t => {
  const f = fixture(t);
  useSkillHome(t, f.root);
  const other = fixture(t);
  const legacy = join(f.location.directory, "experts");
  const [qa, owner, reviewer] = f.run(store => expertContext(store, ["qa-engineer", "product-owner", "desktop-qa"]));
  f.run(store => {
    const draft = store.create(createTask(store.allocateId(), { actor: "user", title: "Keep the original lead" }));
    createExpertPlan(store, draft.id, {
      revision: draft.revision,
      phase: "work",
      lead: qa.id,
      reason: "Verify the saved board plan",
      stages: [],
    });
  });
  const custom = {
    ...owner, id: "local-reviewer", name: "Local reviewer",
  };
  const changed = { ...qa, revision: 8, prompt: "Use the board checklist" };
  const disabled = { ...reviewer, revision: 2, enabled: false };
  for (const profile of [owner, changed, disabled, custom]) {
    const path = join(legacy, profile.id);
    mkdirSync(path, { recursive: true });
    writeJson(join(path, "expert.json"), profile);
  }
  const copy = join(legacy, owner.id, "skills", ".library");
  const shipped = expertAssets();
  const library = readJson(join(shipped, "library.json")) as Record<string, { repo: string; path: string; commit: string }>;
  const source = library[qa.skills.find(skill => skill.name === "webapp-testing")!.library!];
  const repo = source.repo.toLowerCase().replaceAll("/", "--");
  const cache = join(copy, repo + "-" + source.commit);
  mkdirSync(copy, { recursive: true });
  cpSync(join(shipped, "library", repo), cache, { recursive: true });
  writeFileSync(join(cache, ".ready"), source.commit);
  const changedFile = join(dirname(source.path), "scripts", "with_server.py");
  const unknown = Buffer.from([0, 128, 255]);
  writeFileSync(join(cache, changedFile), unknown);
  writeFileSync(join(legacy, custom.id, "notes.bin"), unknown);
  writeFileSync(join(legacy, "unidentified"), unknown);
  const cli = (root: string, command: string, input?: unknown) => {
    const args = ["--disable-warning=ExperimentalWarning", "src/cli/main.ts", "--project", root, "--json", command];
    if (input !== undefined) args.push("--stdin");
    const result = spawnSync(process.execPath, args, { input: JSON.stringify(input), encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout).data;
  };
  assert.equal(cli(f.root, "list").tasks[0].expertTeam.work.lead, changed.id);
  assert.deepEqual(readdirSync(legacy), [custom.id]);
  assert.deepEqual(cli(f.root, "expert-context", { ids: [changed.id, custom.id] }), [changed, custom]);
  assert.deepEqual(cli(f.root, "expert-get", { expertId: disabled.id }), disabled);
  assert.deepEqual(cli(other.root, "expert-context", { ids: [qa.id] }), [qa]);
  assert.deepEqual(cli(other.root, "experts", { query: custom.id }), []);
  assert.equal(existsSync(join(other.location.directory, "experts")), false);
  assert.equal(existsSync(join(f.location.directory, "expert-overrides", owner.id)), false);
  const recovery = join(f.location.directory, "expert-recovery");
  const batches = readdirSync(recovery);
  assert.equal(batches.length, 1);
  const backup = join(recovery, batches[0]);
  assert.deepEqual(readFileSync(join(backup, "unidentified")), unknown);
  assert.deepEqual(readFileSync(join(backup, custom.id, "notes.bin")), unknown);
  const recoveredCache = join(backup, owner.id, "skills", ".library", repo + "-" + source.commit);
  assert.deepEqual(readFileSync(join(recoveredCache, changedFile)), unknown);
  assert.equal(existsSync(join(recoveredCache, source.path)), false);
  assert.equal(existsSync(join(recoveredCache, ".ready")), false);
  assert.equal(cli(f.root, "experts", { query: owner.id })[0].id, owner.id);
  assert.deepEqual(readdirSync(recovery), batches);
  assert.deepEqual(readdirSync(legacy), [custom.id]);
});

test("a new bundled ID preserves the local profile and saved skill assignment on a migrated board", t => {
  const f = fixture(t);
  useSkillHome(t, f.root);
  const fresh = fixture(t);
  const local = {
    version: 1,
    id: "game-designer",
    name: "Local puzzle designer",
    group: "Custom",
    enabled: true,
    revision: 3,
    prompt: "Design puzzles for this board.",
    skills: [{ id: "puzzles", name: "Puzzle rules", content: "Use the board's puzzle rules." }],
    requirements: [],
    limitations: "",
  };
  const folder = join(f.location.directory, "experts", local.id);
  mkdirSync(folder, { recursive: true });
  writeJson(join(folder, "expert.json"), local);
  writeFileSync(join(f.location.directory, "expert-storage-v1"), "1\n");

  const card = f.run(store => store.create({
    ...createTask(store.allocateId(), { actor: "user", title: "Check the saved puzzle rules" }),
    expertTeam: {
      work: {
        lead: local.id,
        reason: "Use the existing puzzle profile.",
        skills: ["puzzles"],
        skillChecks: { puzzles: { command: "node check-puzzles.mjs" } },
        skillExpertRevision: local.revision,
        stages: [],
      },
    },
  }));

  f.run(store => {
    assert.deepEqual(listExperts(store, local.id).map(expert => expert.name), [local.name]);
    assert.deepEqual(expertContext(store, [local.id]), [local]);
    const saved = store.card(card.id);
    assert.deepEqual(saved.expertTeam, card.expertTeam);
    assert.equal(skillProofScope(store, saved, "work")?.expertRevision, local.revision);
    const skill = expertSkill(store, local.id, "puzzles");
    assert.equal(skill.directory, join(folder, "skills", "puzzles"));
    assert.match(skill.content, /Use the board's puzzle rules\./);
    assert.throws(() => saveExpert(store, { ...local, revision: 2 }), /changed/);
    const disabled = saveExpert(store, { ...local, enabled: false });
    assert.equal(disabled.revision, 4);
    assert.equal(readExpert(store, local.id, false).enabled, false);
    assert.throws(() => expertContext(store, [local.id]), /disabled/);
    saveExpert(store, { ...disabled, enabled: true });
  });

  f.run(store => {
    assert.equal(readExpert(store, local.id).revision, 5);
    assert.equal(listExperts(store, local.id)[0].name, local.name);
  });
  assert.equal(existsSync(join(f.location.directory, "expert-overrides", local.id)), false);
  assert.equal(fresh.run(store => readExpert(store, local.id).name), "Геймдизайнер");
});

test("every upstream skill is pinned and a loaded package carries scripts, references and license files", t => {
  const f = fixture(t);
  const assets = expertAssets();
  const library = readJson(join(assets, "library.json")) as Record<string, { repo: string; path: string; sha256: string }>;
  assert.ok(Object.hasOwn(library, "k-dense-ai--scientific-agent-skills--skills--astropy"));
  for (const skill of Object.values(library)) {
    const path = join(assets, "library", skill.repo.toLowerCase().replaceAll("/", "--"), skill.path);
    assert.equal(createHash("sha256").update(readFileSync(path)).digest("hex"), skill.sha256, path);
  }
  f.run(store => {
    const expert = readExpert(store, "qa-engineer");
    const skill = expert.skills.find(s => s.name === "webapp-testing")!;
    const result = expertSkill(store, expert.id, skill.id);
    assert.match(result.content, /Playwright/);
    assert.equal(existsSync(join(result.directory, "scripts", "with_server.py")), true);
    assert.equal(existsSync(join(result.directory, "LICENSE.txt")), true);
    assert.equal(result.directory.startsWith(join(assets, "library")), true);
    const inline = expertSkill(store, "product-owner", "workflow");
    assert.equal(inline.directory, join(assets, "builtin", "product-owner", "skills", "workflow"));
    const assistant = readExpert(store, "personal-assistant");
    const taskSkill = assistant.skills.find(s => s.name === "task-management")!;
    const loaded = expertSkill(store, assistant.id, taskSkill.id);
    assert.doesNotMatch(loaded.content, /\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.equal(existsSync(join(loaded.directory, "..", "dashboard.html")), true);
    assert.equal(existsSync(join(f.location.directory, "experts")), false);
  });
});

test("work and review stages stay on one card with independent dependency graphs", t => {
  const f = fixture(t);
  f.run(store => {
    const parent = store.create(createTask(store.allocateId(), { actor: "user", title: "Sprint" }));
    const reason = "The backend lead needs an independent interface design.";
    assert.throws(() => createExpertPlan(store, parent.id, { revision: 1, stages: [] }), /team rationale/);
    assert.throws(() => createExpertPlan(store, parent.id, { revision: 1, reason, stages: [brief("a", "product-owner", ["b"]), brief("b", "qa-engineer", ["a"])] }), /cycle/);
    const work = { revision: parent.revision, lead: "backend-developer", reason, stages: [brief("analysis"), brief("design", "ux-designer", ["analysis"])] };
    const result = createExpertPlan(store, parent.id, work);
    assert.equal(result.lead, "backend-developer");
    assert.equal(result.parent.history.at(-1)?.text, reason);
    assert.deepEqual(result.stages[1].dependsOn, ["analysis"]);
    assert.equal(createExpertPlan(store, parent.id, work).parent.revision, result.parent.revision);
    assert.throws(() => createExpertPlan(store, parent.id, { ...work, stages: [brief("analysis", "qa-engineer")] }), /different plan/);
    assert.throws(() => createExpertPlan(store, parent.id, { revision: 2, phase: "review", reason, stages: [brief("test", "qa-engineer", ["analysis"])] }), /Unknown prerequisite/);
    const review = createExpertPlan(store, parent.id, { phase: "review", revision: 2, lead: "qa-engineer", reason: "QA can verify both outputs.", stages: [brief("test", "qa-engineer")] });
    assert.equal(review.parent.expertTeam?.work?.stages.length, 2);
    assert.equal(review.parent.expertTeam?.review?.stages.length, 1);
    assert.equal(store.snapshot().tasks.length, 1);
  });
});

test("responsible executor and reviewer have distinct mailboxes on the same card", t => {
  const f = fixture(t);
  let id = "", question = 0;
  f.run(store => {
    const task = store.create(createTask(store.allocateId(), { actor: "user", title: "Team" }));
    id = task.id;
    sendTeamMessage(store, id, id, { to: "reviewer", text: "Check the API", kind: "update" });
    assert.equal(teamInbox(store, id, "reviewer").messages.length, 1);
    assert.equal(managerInbox(store.snapshot().tasks).length, 0);
    question = sendTeamMessage(store, id, "reviewer", { to: "owner", text: "Which market?", kind: "question" }).sequence;
    assert.equal(managerInbox(store.snapshot().tasks)[0].expertMessage?.to, "owner");
    assert.throws(() => sendTeamMessage(store, id, id, { to: "T-9999", text: "cross-team" }), /within/);
  });
  f.run(store => {
    const diagnostic = sendTeamMessage(store, id, "manager", { to: "reviewer", text: "The provider is still unavailable", replyTo: question, kind: "decision" });
    assert.equal(teamInbox(store, id, "reviewer", question).messages[0].sequence, diagnostic.sequence);
    assert.equal(reviewDecisionSequence(store.card(id)), 0, "a manager's reply does not schedule a repeat review");
    const reply = sendTeamMessage(store, id, "owner", { to: "reviewer", text: "EU", replyTo: question, kind: "decision" });
    assert.equal(teamInbox(store, id, "reviewer", question).messages.at(-1)?.text, "EU");
    assert.equal(managerInbox(store.snapshot().tasks).at(-1)?.expertMessage?.from, "owner");
    assert.equal(teamInbox(store, id, id).messages.some(m => m.text === "EU"), false);
    assert.equal(store.card(id).revision, 1);
    assert.equal(reviewDecisionSequence(store.card(id)), reply.sequence);
  });
});

test("public CLI exposes specialization in launch state and rejects unknown assignments", t => {
  const f = fixture(t);
  const call = (args: string[], input: object = {}) => {
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli/main.ts", "--project", f.root, "--json", ...args, "--stdin"],
      { input: JSON.stringify(input), encoding: "utf8", windowsHide: true });
    assert.ok(result.stdout, result.stderr); return JSON.parse(result.stdout);
  };
  assert.deepEqual(call(["experts"]).data.map(({ id }: { id: string }) => id), [...builtinIds].sort());
  const lead = { lead: "research-scientist", reason: "Research the topic.", stages: [] };
  const created = call(["create"], { actor: "user", title: "Research", description: "Research the topic.", criteria: ["Findings recorded"],
    expertId: "research-scientist", expertTeam: { work: lead, review: lead } }).data;
  assert.equal(call(["show", created.id, "--compact"], { launchDetails: true }).data.expertId, "research-scientist");
  assert.equal(call(["update", created.id], { revision: 1, expertId: "unknown-role" }).error.code, "EXPERT_NOT_FOUND");
});

test("planned work and review enforce stage order, evidence and independent mail across CLI sessions", { timeout: 90_000 }, t => {
  const f = fixture(t);
  const call = (args: string[], input: object = {}, error?: string) => {
    if (args[0] === "approve" && !error) confirmFixtureDraft(f.root, args[1]);
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli/main.ts", "--project", f.root, "--json", ...args, "--stdin"],
      { input: JSON.stringify(input), encoding: "utf8", windowsHide: true });
    assert.ifError(result.error);
    assert.ok(result.stdout, result.stderr);
    const reply = JSON.parse(result.stdout);
    if (error) assert.equal(reply.error?.code, error, result.stdout);
    else assert.equal(reply.ok, true, result.stdout);
    return reply.data;
  };
  const work = [brief("analysis", "product-owner"), brief("test", "qa-engineer", ["analysis"])];
  const review = { lead: "independent-reviewer", reason: "Separate review verifies the output.", stages: [brief("test", "independent-reviewer")] };
  const workPlan = { lead: "product-owner", reason: "The product owner checks scope and QA tests the result.", stages: work };
  const scope = { title: "Check scope", description: "Verify the changes.", criteria: ["Checked"], tags: ["Verification"], workingDirectory: f.root,
    subtasks: [{ title: "Check the scope" }, { title: "Verify the output" }] };
  call(["create"], { ...scope, actor: "user" }, "EXPERT_PLAN_REQUIRED");
  const task = f.run(store => store.create(createTask(store.allocateId(), scope)));
  const path = join(f.location.directory, "board.json");
  const index = readJson(path) as { settings: Record<string, unknown> };
  index.settings.requireExpertPlans = false;
  writeJson(path, index);
  call(["settings"], { requireExpertPlans: false }, "INVALID_INPUT");
  assert.equal(call(["settings"]).requireExpertPlans, undefined);
  call(["create"], { ...scope, actor: "manager" }, "EXPERT_PLAN_REQUIRED");
  call(["create"], { ...scope, actor: "user" }, "EXPERT_PLAN_REQUIRED");
  call(["create"], { ...scope, actor: "manager", expertTeam: {
    work: workPlan, review: { ...review, stages: [brief("test", "qa-engineer", ["missing"])] },
  } }, "INVALID_INPUT");
  assert.deepEqual(call(["list"]).tasks.map((entry: { id: string }) => entry.id), [task.id]);
  const planned = call(["create"], { ...scope, actor: "manager", expertTeam: { work: workPlan, review } });
  assert.equal(planned.revision, 1);
  assert.equal(planned.status, "draft");
  assert.deepEqual(planned.history.filter((event: { action: string }) => event.action === "expert-plan").map((event: { text: string }) => event.text), [workPlan.reason, review.reason]);
  assert.deepEqual(call(["show", planned.id]).approvalRequirements, []);
  assert.equal(call(["approve", planned.id], { revision: planned.revision }).status, "ready");
  let revision = task.revision;
  const command = (name: string, input: object = {}, error?: string) => call([name, task.id], input, error);
  assert.deepEqual(command("show").approvalRequirements, ["work", "review"]);
  assert.equal(command("show").description, scope.description);
  assert.deepEqual(command("show").criteria, scope.criteria);
  command("approve", { revision }, "EXPERT_PLAN_REQUIRED");
  for (const reviewMode of ["human", "manager", "reviewer-human", "reviewer"]) {
    call(["settings"], { reviewMode });
    const expertTeam = { work: { ...workPlan, stages: [] } };
    if (reviewMode === "human") {
      const draft = call(["create"], { ...scope, expertTeam });
      assert.equal(call(["approve", draft.id], { revision: draft.revision }).status, "ready");
    } else {
      call(["create"], { ...scope, expertTeam }, "EXPERT_PLAN_REQUIRED");
      const draft = call(["create"], { ...scope, expertTeam, schedule: { everyMinutes: 60 } });
      assert.equal(call(["approve", draft.id], { revision: draft.revision }).status, "ready");
      call(["create"], { ...scope, schedule: { everyMinutes: 60 } }, "EXPERT_PLAN_REQUIRED");
    }
  }
  revision = command("expert-plan", { revision, ...workPlan }).parent.revision;
  command("approve", { revision }, "EXPERT_PLAN_REQUIRED");
  revision = command("expert-plan", { revision, phase: "review", ...review }).parent.revision;
  revision = command("approve", { revision }).revision;
  const started = command("start", { revision }).task;
  revision = started.revision;
  const loaded = command("expert-skill", { actor: "agent", expertId: "product-owner", skillId: "workflow" });
  assert.match(loaded.content, /workflow/);
  assert.deepEqual(command("show").history.at(-1).expertSkill, {
    expertId: "product-owner", skillId: "workflow", name: loaded.name, source: "tool",
  });
  assert.equal(command("show").revision, revision);
  const checked = command("checklist", { revision, index: 1, done: true });
  assert.equal(checked.status, "in_progress");
  assert.deepEqual(checked.subtasks.map((item: { done: boolean }) => item.done), [true, false]);
  command("checklist", { revision, index: 2, done: true }, "REVISION_CONFLICT");
  revision = checked.revision;
  assert.equal(command("checklist", { revision, index: 1, done: true }).revision, revision);
  const report = (key: string, state: string, input: object = {}, error?: string) =>
    command("expert-stage", { revision, actor: "agent", phase: "work", key, state, ...input }, error);
  report("test", "running", {}, "EXPERT_DEPENDENCIES_INCOMPLETE");
  report("analysis", "done", { result: "Ready", outputs: { [work[0].outputs[0]]: "Evidence" } }, "EXPERT_STAGE_NOT_RUNNING");
  report("analysis", "running");
  report("analysis", "running", { revision: revision - 1 }, "REVISION_CONFLICT");
  const question = command("expert-message", { actor: "agent", stage: "work:analysis", to: "owner", kind: "question", text: "Confirm scope?" });
  report("analysis", "blocked", { result: "Awaiting scope" });
  command("expert-message", { actor: "user", to: "work:analysis", kind: "decision", text: "Scope confirmed", replyTo: question.sequence });
  const mail = command("expert-inbox", { actor: "agent" });
  assert.equal(mail.messages.at(-1).to, "work:analysis");
  assert.equal(command("expert-inbox", { actor: "reviewer" }).messages.length, 0);
  assert.equal(mail.stages.find((s: { address: string }) => s.address === "work:analysis").state, "blocked");
  report("analysis", "running");
  report("analysis", "done", { result: "Confirmed", outputs: { invalid: "Evidence" } }, "INVALID_INPUT");
  const result = { result: "Checked", outputs: { [work[0].outputs[0]]: "Evidence" } };
  report("analysis", "done", result);
  report("analysis", "done", result);
  const initial = report("test", "running");
  assert.equal(initial.dependencies[0].run.result, "Checked");
  const { materialsRef } = initial;
  assert.ok(materialsRef);
  f.run(store => {
    const repeat = (ref?: string, sessionId?: string) => updateExpertStage(store, task.id, "work", {
      actor: "agent", revision, key: "test", state: "running", materialsRef: ref, sessionId,
    });
    for (const restored of [repeat(), repeat("lost"), repeat(materialsRef, "new-session")]) {
      assert.deepEqual(JSON.parse(JSON.stringify(restored)), { ...initial, materialsRef: restored.materialsRef });
    }
    const delta = repeat(materialsRef);
    assert.deepEqual(Object.keys(delta).sort(), ["address", "key", "materialsRef", "run", "state"]);
    assert.deepEqual({ ...initial, ...JSON.parse(JSON.stringify(delta)) }, initial);
  });
  const preview = command("preview");
  const submission = { token: preview.token, noChanges: true, summary: "Verified", checks: ["Check"] };
  command("submit", submission, "EXPERT_STAGES_INCOMPLETE");
  report("test", "done", { ...result, outputs: { [work[1].outputs[0]]: "Verified" } }, "INVALID_INPUT");
  const finished = report("test", "done", {
    ...result, materialsRef, outputs: { [work[1].outputs[0]]: "Verified" }, fallback: "Provider did not expose native delegation",
  });
  assert.equal(finished.materialsRef, materialsRef);
  assert.equal(finished.run.outputs[work[1].outputs[0]], "Verified");
  assert.equal("dependencies" in finished, false);
  revision = command("submit", submission).revision;
  const decision = { revision, targetHead: null, summary: "Reviewed", evidence: ["Verified"] };
  command("review-approve", decision, "EXPERT_STAGES_INCOMPLETE");
  report("test", "running", { targetHead: null, phase: "review", actor: "reviewer" });
  report("test", "done", { ...result, outputs: { [brief("test").outputs[0]]: "Reviewed" }, targetHead: null, phase: "review", actor: "reviewer" });
  command("expert-message", { actor: "user", to: "review:test", kind: "decision", text: "Confirm the alternate case as well" });
  command("review-approve", decision, "EXPERT_STAGES_INCOMPLETE");
  report("test", "running", { targetHead: null, phase: "review", actor: "reviewer" });
  report("test", "done", { ...result, outputs: { [brief("test").outputs[0]]: "Reviewed both cases" }, targetHead: null, phase: "review", actor: "reviewer" });
  assert.equal(command("review-approve", decision).history.at(-1).action, "review-approve");
});

test("replacing a stage keeps its previous output schema under the same key", t => {
  const f = fixture(t);
  const oldStage = {
    ...brief("verify"),
    outputs: ["Report", "Notes"],
    artifactOutputs: { Report: "text" },
  };
  const newStage = { ...brief("verify"), outputs: ["New report"] };
  const id = f.run(store => {
    const task = store.create(createTask(store.allocateId(), { actor: "user", title: "Verify plan replacement" }));
    const first = createExpertPlan(store, task.id, {
      revision: task.revision,
      lead: oldStage.expertId,
      reason: "Review the original outputs.",
      stages: [oldStage],
    }).parent;
    createExpertPlan(store, task.id, {
      revision: first.revision,
      lead: newStage.expertId,
      reason: "Review the changed outputs.",
      replace: true,
      stages: [newStage],
    });
    return task.id;
  });
  const saved = f.run(store => store.card(id));
  assert.deepEqual(saved.history.at(-1)?.previousStageOutputs, {
    verify: { names: ["Report", "Notes"], artifacts: ["Report"] },
  });
  assert.deepEqual(saved.expertTeam?.work?.stages[0].outputs, ["New report"]);
});

test("one native specialist can finish multiple stages but cannot impersonate a different specialization", t => {
  const f = fixture(t);
  const task = f.run(store => {
    const task = store.create(createTask(store.allocateId(), { actor: "user", title: "Expert handoffs" }));
    const plan = createExpertPlan(store, task.id, {
      revision: task.revision, lead: "product-owner", reason: "The owner coordinates the audit and checks its results.",
      stages: [brief("first"), brief("second"), brief("audit", "qa-engineer")],
    }).parent;
    return store.save({ ...plan, status: "in_progress" });
  });
  const change = (key: string, state: string, agentId?: string) =>
    f.run(store => updateExpertStage(store, task.id, "work", {
      revision: task.revision, key, state, agentId, sessionId: "test-session", result: "Checked",
      outputs: { [key + ".md"]: "Verified output" },
    }));
  change("first", "running"); change("second", "running"); change("audit", "running");
  change("first", "done", "specialist-one");
  assert.throws(() => change("second", "done", "specialist-two"), /Reuse the provider agent/);
  assert.throws(() => change("audit", "done", "specialist-one"), /represents one specialization/);
  change("second", "done", "specialist-one");
  change("audit", "done", "specialist-two");
  f.run(store => {
    const saved = store.card(task.id);
    assert.equal(saved.revision, task.revision);
    assert.deepEqual(expertStagesStatus(saved, "work").map(stage => stage.state), ["done", "done", "done"]);
  });
});

test("legacy unchecked workflow is persisted as implicit context before manual and automatic starts", { timeout: 120_000 }, async t => {
  const f = fixture(t);
  const work = { lead: "product-owner", reason: "Coordinate", skills: [], stages: [brief("verify", "product-owner")] };
  const review = { lead: "desktop-qa", reason: "Verify", skills: [], stages: [brief("review", "desktop-qa")] };
  const input = { actor: "user", title: "Legacy plan", description: "Check migration", criteria: ["Starts"], workingDirectory: f.root, expertTeam: { work, review } };
  const cli = async <T>(command: string, id?: string, args?: object) => {
    const result = await callCli<T>(f.root, [command, ...(id ? [id] : [])], args);
    if (!result.ok) assert.fail(JSON.stringify(result.error));
    return result.data;
  };
  await cli("settings", undefined, { autoMode: true, reviewMode: "reviewer" });
  for (const scenario of ["manual", "automatic", "unblocked"]) {
    const draft = await cli<Task>("create", undefined, input);
    confirmFixtureDraft(f.root, draft.id);
    const ready = await cli<Task>("approve", draft.id, { revision: draft.revision });
    const card = scenario === "unblocked" ? await cli<Task>("block", ready.id, {
      allowUnstarted: true, reason: "SKILL_CHECK_REQUIRED: workflow", condition: "Fix the launch error",
    }) : ready;
    const path = f.run(store => {
      for (const plan of [card.expertTeam!.work!, card.expertTeam!.review!]) {
        plan.skills = ["workflow"];
        plan.stages[0].skills = ["workflow"];
      }
      store.save(card);
      return store.cardPath(card.id);
    });
    const launchable = scenario === "unblocked" ? await cli<Task>("unblock", card.id, { revision: card.revision, reason: "Legacy plan can be migrated" }) : card;
    const { task } = await cli<{ task: Task }>("start", card.id, {
      revision: launchable.revision, ...(scenario === "automatic" ? { autoMode: true, autoQueueRevision: 0 } : { actor: "user" }),
    });
    const expected = { work: { ...work, stages: [{ ...work.stages[0], skills: [] }] },
      review: { ...review, stages: [{ ...review.stages[0], skills: [] }] } };
    assert.equal(task.status, "in_progress");
    assert.equal(task.revision, launchable.revision + 1);
    assert.deepEqual((readJson(path) as Task).expertTeam, expected);
    assert.deepEqual(task.expertTeam, expected);
    const instructions = await leadSkillInstructions(f.root, task.id, f.run(store => readExpert(store, work.lead)), task.expertTeam?.work, "agent");
    assert.match(instructions[0], /Loaded board skill workflow/);
    const stage = await phaseStageReporter(f.root, "work", task.id).report({ revision: task.revision, state: "running", key: "verify" });
    assert.ok(stage.ok && stage.data.assignedSkills?.length === 1);
  }
});

test("missing explicit skill checks identify the phase before saving a plan or approving a draft", { timeout: 120_000 }, async t => {
  const f = fixture(t);
  const skill = f.run(store => readExpert(store, "cross-desktop-developer").skills.find(s => s.name === "electron")!.id);
  const work = { lead: "cross-desktop-developer", reason: "Build", stages: [] };
  const stage = { ...brief("verify", work.lead), skills: [skill] };
  const review = { lead: "desktop-qa", reason: "Verify", stages: [] };
  const input = { actor: "user", title: "Incomplete plan", description: "Check errors", criteria: ["Explained"], expertTeam: { work, review } };
  const checkError = async (result: ReturnType<typeof callCli>, scope: string) => {
    const reply = await result;
    assert.ok(!reply.ok);
    assert.equal(reply.error.code, "SKILL_CHECK_REQUIRED");
    assert.ok(reply.error.message.includes(scope) && reply.error.message.includes(skill), reply.error.message);
  };
  await checkError(callCli(f.root, ["create"], { ...input, expertTeam: { ...input.expertTeam, work: { ...work, skills: [skill] } } }), "work lead");
  const created = await callCli<Task>(f.root, ["create"], input);
  assert.ok(created.ok);
  const { id, revision } = created.data;
  await checkError(callCli(f.root, ["expert-plan", id], { ...work, revision, stages: [stage] }), "work:verify");
  const path = f.run(store => {
    const task = store.card(id);
    task.expertTeam!.work!.stages = [{ ...stage, skills: ["workflow", skill] }];
    store.save(task);
    return store.cardPath(id);
  });
  await checkError(callCli(f.root, ["approve", id], { revision }), "work:verify");
  const saved = readJson(path) as Task;
  assert.equal(saved.status, "draft");
  assert.equal(saved.revision, revision);
  assert.deepEqual(saved.expertTeam!.work!.stages[0].skills, [skill]);
  await checkError(callCli(f.root, ["expert-plan", id], { ...work, revision }), "work:verify");
});

test("a resumed native specialist must complete in the current lead run", async t => {
  const f = fixture(t);
  const draft = await callCli<Task>(f.root, ["create"], {
    actor: "user", title: "Retest the updated page", description: "Verify the page after a revision.", workingDirectory: f.root, criteria: ["Run QA"],
    expertTeam: {
      work: { lead: "product-owner", reason: "QA is delegated.", stages: [brief("verify", "qa-engineer")] },
      review: { lead: "desktop-qa", reason: "Check the result independently.", stages: [] },
    },
  });
  assert.ok(draft.ok, JSON.stringify(draft));
  const id = draft.data.id;
  confirmFixtureDraft(f.root, id);
  const ready = await callCli<Task>(f.root, ["approve", id], { revision: draft.data.revision });
  assert.ok(ready.ok, JSON.stringify(ready));
  const started = await callCli<{ task: Task }>(f.root, ["start", id], { revision: ready.data.revision });
  assert.ok(started.ok, JSON.stringify(started));
  const { revision } = started.data.task;

  const reporter = phaseStageReporter(f.root, "work", id);
  t.after(() => reporter.close());
  const lead = "f677da73-5436-4a47-a452-3ec00c2d3a40";
  const child = "95c19e7a-b829-4195-814b-922d28903c82";
  const command = {
    id: "test-command", type: "commandExecution", command: "git status",
    status: "completed", aggregatedOutput: "", exitCode: 0,
  };
  const late = { ...command, id: "late-command" };
  const assignment = { id: "assignment", type: "userMessage", content: [{ type: "text", text: "Verify the worktree" }] };
  const items = new Map<string, RunActivity>();
  let commandAt = 0;
  let historyAvailable = true;
  const additionalHistory: { item: Record<string, unknown>; startedAtMs?: number; completedAtMs?: number }[] = [];
  const pages = new Set<number>();
  reporter.bind(async <T>(method: string, params: object) => {
    assert.equal(method, "thread/items/list");
    assert.equal("threadId" in params && params.threadId, child);
    if (!historyAvailable) throw new Error("Thread history unavailable");
    const offset = "cursor" in params && params.cursor ? Number(params.cursor) : 0;
    pages.add(offset);
    const history = [...additionalHistory, { item: command, startedAtMs: commandAt }, { item: assignment }];
    const next = offset + 100;
    return { data: history.slice(offset, next), nextCursor: next < history.length ? String(next) : null } as T;
  }, lead);
  reporter.listen(item => items.set(item.id, item));
  const stage = { revision, key: "verify" };
  assert.ok((await reporter.report({ ...stage, state: "running" })).ok);
  const result = { ...stage, state: "done", agentId: child, result: "Retested", outputs: { "verify.md": "New checks passed." } };
  const observe = (threadId: string, item: object, method = "item/completed") =>
    reporter.observe({ method, params: { threadId, item } }, lead);
  const followup = { type: "collabAgentToolCall", tool: "followupTask", status: "completed", receiverThreadIds: [child] };
  const expectError = async (code: string) => {
    const reply = await reporter.report(result);
    assert.equal(reply.ok, false);
    assert.equal(reply.error?.code, code);
  };
  observe("other-lead", followup);
  await expectError("EXPERT_AGENT_UNCONFIRMED");
  observe(lead, followup);
  await expectError("EXPERT_AGENT_RUNNING");
  commandAt = Date.now();
  const running = await reporter.report({ ...stage, state: "running", agentId: child });
  assert.ok(running.ok, JSON.stringify(running));
  f.run(store => {
    const [current] = expertStagesStatus(store.card(id), "work");
    assert.equal(current.state, "running");
    assert.equal(current.run?.agentId, child);
    assert.equal(current.run?.sessionId, reporter.sessionId);
  });
  const commentary = { id: "test-commentary", type: "agentMessage", phase: "commentary", text: "Checked the working tree." };
  const beforeCommentary = items.size;
  observe("foreign", commentary);
  assert.equal(items.size, beforeCommentary);
  observe(child, { ...commentary, text: "" }, "item/started");
  observe(child, commentary);
  // The next provider poll includes the completed live event in reverse chronological order.
  additionalHistory.unshift({ item: commentary });
  assert.equal(items.size, beforeCommentary + 1);
  assert.equal(items.get(child + ":" + commentary.id)?.text, commentary.text);
  for (let wait = 0; !items.has(child + ":" + command.id) && wait < 40; wait++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(items.get(child + ":" + command.id)?.title, command.command);
  assert.equal(items.get(child + ":" + command.id)?.text, "\nExit code: 0");
  const firstCommandAt = items.get(child + ":" + command.id)?.at;
  assert.ok((await reporter.report({ ...stage, state: "blocked", result: "Retry this stage" })).ok);
  historyAvailable = false;
  assert.ok((await reporter.report({ ...stage, state: "running", agentId: child })).ok);
  observe(child, late);
  assert.equal(items.has(child + ":" + late.id), false);
  observe(child, command);
  assert.equal(items.get(child + ":" + command.id)?.at, firstCommandAt);
  assert.equal(items.get(child + ":" + command.id)?.text, "\nExit code: 0");
  additionalHistory.unshift({ item: late, completedAtMs: Date.now() });
  historyAvailable = true;
  const longOutput = "result line\n".repeat(3000);
  const observedAt = Date.now();
  const providerItems = Array.from({ length: 405 }, (_, index) => ({
    item: { ...command, id: "paged-" + index, aggregatedOutput: index === 0 ? longOutput : longOutput.slice(0, 3100) },
    startedAtMs: observedAt,
  }));
  additionalHistory.unshift(...[...providerItems].reverse());
  const pending = { ...command, id: "finishes-late", status: "inProgress", exitCode: null };
  observe(child, pending, "item/started");
  const tool = {
    id: "tool-with-progress", type: "mcpToolCall", server: "fixture", tool: "check", arguments: { scope: "stage" },
  };
  observe(child, tool, "item/started");
  const stream = (method: string, itemId: string, update: { delta: string } | { message: string }) =>
    reporter.observe({ method, params: { threadId: child, itemId, ...update } }, lead);
  stream("item/commandExecution/outputDelta", pending.id, { delta: longOutput });
  stream("item/mcpToolCall/progress", tool.id, { message: "Preparing checks" });
  stream("item/mcpToolCall/progress", tool.id, { message: "Running checks" });
  const toolResult = {
    id: tool.id, type: tool.type, status: "completed", result: { ok: true },
  };
  observe(child, toolResult);
  const shortOutput = longOutput.slice(0, 800);
  const otherSnapshot = { ...pending, aggregatedOutput: "Output from the alternate snapshot" };
  additionalHistory.unshift(
    { item: toolResult, startedAtMs: observedAt },
    { item: { ...toolResult, arguments: null, result: null }, startedAtMs: observedAt },
    { item: otherSnapshot, startedAtMs: observedAt },
    { item: otherSnapshot, startedAtMs: observedAt },
    { item: { ...pending, aggregatedOutput: shortOutput }, startedAtMs: observedAt },
  );
  const completedBeforePoll = [
    { id: "success-before-poll", output: "Successful command output", exitCode: 0, staleExitCode: null },
    { id: "success-with-stale-exit-code", output: "Command succeeded", exitCode: 0, staleExitCode: 9 },
    { id: "failure-before-poll", output: "Failed command output", exitCode: 7, staleExitCode: 0 },
  ].map(({ id, output, exitCode, staleExitCode }) => {
    const execution = { id, type: "commandExecution", command: "git status" };
    observe(child, execution, "item/started");
    observe(child, { ...execution, exitCode });
    const completed = items.get(child + ":" + id);
    assert.ok(completed?.at);
    additionalHistory.unshift({
      item: { ...execution, status: "inProgress", aggregatedOutput: output, exitCode: staleExitCode },
      startedAtMs: Date.parse(completed.at) - 100,
    });
    return { completed, output, exitCode };
  });
  observe(lead, { type: "collabAgentToolCall", tool: "wait", agentsStates: { [child]: { status: "completed" } } });
  observe(lead, { ...followup, tool: "resumeAgent" });
  await expectError("EXPERT_AGENT_RUNNING");
  observe(lead, { type: "subAgentActivity", kind: "completed", agentThreadId: child, agentPath: "/root/qa" });
  assert.ok((await reporter.report({ ...result, agentId: "/root/qa" })).ok);
  const afterPoll = readStageRunHistory(f.root, id).work.find(item => item.id === child + ":" + pending.id);
  observe(child, { ...pending, status: "completed", exitCode: 7 });
  assert.equal(items.get(child + ":" + late.id)?.text, "\nExit code: 0");
  assert.equal(items.get(child + ":" + command.id)?.text, "\nExit code: 0");
  const legacySample = [items.get(child + ":" + command.id), items.get(child + ":" + commentary.id)];
  const saved = await callCli<Task>(f.root, ["run-log", id], { entries: legacySample, runThreadId: lead });
  assert.ok(saved.ok, JSON.stringify(saved));
  const reopened = await callCli<Task>(f.root, ["show", id]);
  assert.ok(reopened.ok, JSON.stringify(reopened));
  assert.equal(reopened.data.history.findLast(event => event.expertStageRun)?.expertStageRun?.agentId, child);
  assert.equal(reopened.data.history.at(-1)?.run?.length, 2);
  assert.ok(reopened.data.history.at(-1)?.run?.every(item =>
    item.threadId === child && item.stageSessionId === reporter.sessionId && item.stageChild));
  const beforeClose = readStageRunHistory(f.root, id).work;
  assert.ok(beforeClose.some(item => item.id === child + ":" + command.id));
  assert.ok(beforeClose.some(item => item.id === child + ":" + commentary.id));
  assert.ok(beforeClose.some(item => item.id === child + ":" + late.id));
  const childEntries = beforeClose.filter(item => item.threadId === child);
  assert.equal(childEntries[0]?.id, child + ":" + assignment.id);
  assert.equal(childEntries[0]?.text, "Verify the worktree");
  assert.deepEqual([...pages].sort((a, b) => a - b), [0, 100, 200, 300, 400]);
  assert.deepEqual(
    beforeClose.filter(item => item.id.startsWith(child + ":paged-")).map(item => item.id),
    providerItems.map(entry => child + ":" + entry.item.id),
  );
  assert.equal(beforeClose.find(item => item.id === child + ":paged-0")?.text, longOutput + "\nExit code: 0");
  reporter.close();
  const archive = readStageRunHistory(f.root, id).work;
  assert.deepEqual(archive, beforeClose);
  await t.test("a short polled snapshot and late completion keep full command output", () => {
    assert.equal(afterPoll?.status, "inProgress");
    const expectedOutput = [longOutput, otherSnapshot.aggregatedOutput].join("\n\n--- Provider output snapshot ---\n");
    assert.ok(afterPoll.text === expectedOutput, "Polling must preserve the stream and a diverging snapshot once");
    const match = archive.filter(item => item.id === child + ":" + pending.id);
    assert.equal(match.length, 1);
    assert.equal(match[0].status, "failed");
    assert.ok(
      match[0].text === expectedOutput + "\nExit code: 7",
      "The archive must preserve both command outputs and one final exit code",
    );
  });
  await t.test("a completed tool retains its arguments, result and ordered progress once", () => {
    const match = archive.filter(item => item.id === child + ":" + tool.id);
    assert.equal(match.length, 1);
    assert.equal(match[0].title, "fixture / check");
    assert.equal(match[0].status, "completed");
    assert.equal(match[0].text, JSON.stringify({
      server: "fixture", tool: "check", arguments: { scope: "stage" }, result: { ok: true },
    }, null, 2) + "\nPreparing checks\nRunning checks");
  });
  await t.test("a history snapshot after completion adds output and preserves the terminal command", () => {
    for (const { completed, output, exitCode } of completedBeforePoll) {
      const expectedText = output + "\nExit code: " + exitCode;
      const match = archive.filter(item => item.id === completed.id);
      assert.equal(completed.text, "\nExit code: " + exitCode);
      assert.deepEqual(match, [{ ...completed, text: expectedText }]);
    }
  });
});

test("independent review detects a run assigned directly to a review stage", t => {
  const f = fixture(t);
  const task = f.run(store => store.create({
    ...createTask(store.allocateId(), { actor: "user", title: "Сборка", criteria: ["Есть отчёт"] }),
    reviewModeOverride: { mode: "reviewer", version: 1 },
  }));
  const plan = {
    revision: task.revision, phase: "review", lead: "business-analyst", reason: "Сверить отчёт",
  };
  const stage = brief("verify", "qa-engineer");
  const run = "Самостоятельно повторить Cargo и DET на Windows и Linux";
  for (const instruction of [{ description: run }, { criteria: [run] }, { title: "Run Cargo and DET" }]) {
    assert.throws(() => f.run(store => createExpertPlan(store, task.id, {
      ...plan, stages: [{ ...stage, ...instruction }],
    })), { code: "EXPERT_PLAN_REQUIRED", message: /independent run/ });
  }
  const saved = f.run(store => createExpertPlan(store, task.id, {
    ...plan, stages: [{ ...stage, description: "Сверить результаты независимого прогона Cargo и DET" }],
  }));
  assert.equal(saved.stages.length, 1);
});

test("independent review plans preserve required runs and route merged-branch checks to the manager", t => {
  const f = fixture(t);
  const criteria = ["Ревьюер должен самостоятельно повторить Cargo и DET на Windows и Linux"];
  const description = "После слияния менеджер проверяет объединённую ветку";
  const task = f.run(store => store.create({
    ...createTask(store.allocateId(), { actor: "user", title: "Проверить сборку", description, criteria }),
    reviewModeOverride: { mode: "reviewer", version: 1 },
  }));
  const plan = { revision: task.revision, phase: "review", lead: "business-analyst", stages: [] };
  assert.throws(() => f.run(store => createExpertPlan(store, task.id, {
    ...plan, reason: "Ревьюер запускает Cargo и DET.",
  })), { code: "EXPERT_PLAN_REQUIRED", message: /independent run.*submitted and targetHead/ });
  const { parent } = f.run(store => createExpertPlan(store, task.id, {
    ...plan,
    reason: "Менеджер организует независимый прогон Cargo и DET на Windows и Linux для submitted и targetHead. Ревьюер сверяет отчёт.",
  }));
  assert.deepEqual(parent.criteria, criteria);
  assert.equal(parent.description, description);
  assert.match(parent.expertTeam!.review!.reason!, /независимый прогон/);
  const accepted = {
    ...parent, status: "done",
    history: [...parent.history, { action: "accept", actor: "reviewer", to: "done", at: parent.updatedAt }],
  } as Task;
  assert.equal(managerInbox([accepted]).at(-1)?.postMerge, description);
});

test("independent review rejects executor commands on the lead and on specialist stages", t => {
  const f = fixture(t);
  const skill = "anthropics--skills--skills--webapp-testing";
  const assignment = {
    skills: [skill],
    skillChecks: { [skill]: { command: "node --test tests/experts.test.ts" } },
  };
  const task = f.run(store => store.create({
    ...createTask(store.allocateId(), { actor: "user", title: "Review saved test results" }),
    reviewModeOverride: { mode: "reviewer-human", version: 1 },
  }));
  const plan = { revision: task.revision, phase: "review", reason: "Verify the recorded checks." };
  for (const [scope, assignmentPlan] of [
    ["review lead", { lead: "qa-engineer", ...assignment, stages: [] }],
    ["review:verify", { lead: "business-analyst", stages: [{ ...brief("verify", "qa-engineer"), ...assignment }] }],
  ] as const) {
    assert.throws(() => f.run(store => createExpertPlan(store, task.id, { ...plan, ...assignmentPlan })), {
      code: "SKILL_ACTION_UNAVAILABLE",
      message: new RegExp(scope + ".*task_review_diff.*task_review_artifact"),
    });
  }
  for (const line of ["1e2", "2x", 0, 1.5]) {
    assert.throws(() => f.run(store => createExpertPlan(store, task.id, {
      ...plan, lead: "qa-engineer", stages: [], skills: [skill],
      skillChecks: { [skill]: { tool: "task_review_diff", arguments: { line } } },
    })), { code: "SKILL_ACTION_UNAVAILABLE" });
  }
  const accepted = f.run(store => createExpertPlan(store, task.id, {
    ...plan, lead: "qa-engineer", stages: [], skills: [skill],
    skillChecks: { [skill]: { tool: "task_review_diff", arguments: { line: 2 } } },
  }));
  assert.deepEqual(accepted.skillChecks, { [skill]: { tool: "task_review_diff", arguments: { line: 2 } } });
  assert.throws(() => f.run(store => createExpertPlan(store, task.id, {
    ...plan, revision: accepted.parent.revision, lead: "qa-engineer", stages: [], skills: [skill],
    skillChecks: { [skill]: { tool: "task_review_diff", arguments: { lineRadius: 3 } } },
  })), { code: "SKILL_ACTION_UNAVAILABLE" });
});

test("scoped review reads accept their own card ID in both new and saved plans", t => {
  const f = fixture(t);
  f.run(store => {
    const card = store.create({
      ...createTask(store.allocateId(), { actor: "user", title: "Review the saved material" }),
      reviewModeOverride: { mode: "reviewer-human", version: 1 },
    });
    const skill = "anthropics--skills--skills--webapp-testing";
    for (const tool of ["task_review_diff", "task_review_artifact"]) {
      const argumentsForRead: Record<string, string | number> = tool === "task_review_diff"
        ? { contextLines: 0 }
        : { source: "results.txt" };
      const plan = (args: Record<string, string | number | null>) => ({
        lead: "qa-engineer",
        reason: "Read the submitted evidence.",
        skills: [skill],
        skillChecks: { [skill]: { tool, arguments: { ...argumentsForRead, ...args } } },
        stages: [],
      });
      const review = plan({ id: card.id });
      const rejected: Record<string, string | number | null>[] = [
        { id: "T-9999" },
        { id: card.id.toLowerCase() },
        { id: card.id + " " },
        { id: null },
        { id: card.id, revision: 1 },
        { id: card.id, targetHead: "0".repeat(40) },
        { id: card.id, sha256: "0".repeat(64) },
        { id: card.id, comparison: "previous-target" },
      ];
      for (const args of rejected) {
        const invalid = plan(args);
        assert.match(reviewSkillActionIssue({ ...card, expertTeam: { review: invalid } }, store.index.settings) ?? "", /unavailable/);
        assert.throws(() => createExpertPlan(store, card.id, {
          ...invalid, phase: "review", revision: store.card(card.id).revision,
        }), { code: "SKILL_ACTION_UNAVAILABLE" });
      }
      const saved = { ...card, expertTeam: { review } };
      assert.equal(reviewSkillActionIssue(saved, store.index.settings), undefined, tool);
      const assigned = createExpertPlan(store, card.id, {
        ...review, phase: "review", revision: store.card(card.id).revision,
      });
      assert.deepEqual(assigned.skillChecks, review.skillChecks);
      assert.equal(reviewSkillActionIssue(store.card(card.id), store.index.settings), undefined);
    }
  });
});

test("a review specialist must read the submitted Git diff at the current target", { timeout: 240_000 }, async t => {
  // A timeout does not cancel the test promise. Drain it before fixture teardown,
  // including compact list children that can reply before their pipes close.
  const closed: Promise<void>[] = [];
  const original = childProcess.spawn;
  const spawn = t.mock.method(childProcess, "spawn", (...args: Parameters<typeof original>) => {
    t.signal.throwIfAborted();
    const child = original(...args);
    closed.push(new Promise(resolve => child.once("close", () => resolve())));
    return child;
  });
  syncBuiltinESMExports();
  let scenario: Promise<void>;
  t.after(async () => {
    try {
      await Promise.allSettled([scenario]);
      await Promise.all(closed);
    } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
    }
  });
  const f = fixture(t);
  scenario = checkGitReview(t, f);
  await scenario;
});

async function checkGitReview(t: TestContext, f: ReturnType<typeof fixture>) {
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: f.root, encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "--initial-branch=main");
  git("config", "user.name", "Taskboard");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(f.root, "config"), "Old config\n");
  git("add", "config");
  git("commit", "-m", "Initial");
  const base = git("rev-parse", "HEAD");
  const ready = async <T>(args: string[], input?: object) => {
    t.signal.throwIfAborted();
    const response = await callCli<T>(f.root, args, input);
    t.signal.throwIfAborted();
    assert.ok(response.ok, JSON.stringify(response));
    return response.data;
  };
  const location = locateBoard(f.root);
  const skill = "anthropics--skills--skills--webapp-testing";
  const stage = {
    ...brief("verify", "qa-engineer"), skills: [skill],
    skillChecks: { [skill]: { tool: "task_review_diff", arguments: { contextLines: 0 } } },
  };
  const draft = onBoard(location, store => {
    store.index.settings.reviewMode = "reviewer";
    const task = createTask(store.allocateId(), {
      actor: "user",
      title: "Check the stored patch",
      description: "Use the submitted Git diff.",
      criteria: ["Result added"],
    });
    planNewTask(store, task, {
      work: { lead: "business-analyst", reason: "Prepare the result.", stages: [] },
      review: { lead: "business-analyst", reason: "Review with an independent specialist.", stages: [stage] },
    });
    return store.create({ ...task, status: "ready", draftConfirmed: true, awaitingAnswer: false });
  });
  const started = await ready<{ worktree: string }>(["start", draft.id], { revision: draft.revision });
  rmSync(join(started.worktree, "config"));
  mkdirSync(join(started.worktree, "config"));
  writeFileSync(join(started.worktree, "config", "app.json"), "{ \"enabled\": true }\n");
  writeFileSync(join(started.worktree, "result.txt"), "Result added\n");
  writeFileSync(join(started.worktree, "binary.dat"), Buffer.from([0, 1, 2, 3]));
  // The submission index worker relaunches process.argv[1], so keep the CLI entry point.
  const preview = await ready<{ token: string }>(["preview", draft.id, "--compact"]);
  const initial = await ready<Task>(["submit", draft.id], {
    token: preview.token,
    message: "feat: add review result",
    summary: "Result added",
    checks: ["Checked result"],
  });
  f.run(store => {
    const card = store.card(draft.id);
    const plan = card.expertTeam!.review!;
    const legacy = { ...plan.stages[0], skillChecks: { [skill]: { command: "node --test tests/experts.test.ts" } } };
    store.save({ ...card, expertTeam: { ...card.expertTeam, review: { ...plan, stages: [legacy] } } });
  });
  const replacement = {
    revision: initial.revision, phase: "review", reason: "Use an independent read of the submitted change.", replace: true,
  };
  const replaceStage = (replacementStage: typeof stage) => onBoard(location, store =>
    createExpertPlan(store, draft.id, { ...replacement, stages: [replacementStage] }));
  assert.throws(() => replaceStage({ ...stage, outputs: ["shorter"] }), { code: "EXPERT_PLAN_REQUIRED" });
  const fixedLineStage = (line: number, lineRadius = 0) => ({
    ...stage,
    skillChecks: { [skill]: { tool: "task_review_diff", arguments: { id: draft.id, contextLines: 0, line, lineRadius } } },
  });
  const missingLine = fixedLineStage(999999, 8);
  assert.throws(() => replaceStage(missingLine), {
    code: "SKILL_ACTION_UNAVAILABLE",
    message: /review:verify.*no changed path has a diff hunk at line 999999/,
  });
  f.run(store => {
    const card = store.card(draft.id);
    const plan = card.expertTeam!.review!;
    const stages = [{ ...plan.stages[0], skillChecks: missingLine.skillChecks }];
    store.save({ ...card, expertTeam: { ...card.expertTeam, review: { ...plan, stages } } });
  });
  let launches = 0;
  const blockedSignal = t.signal;
  const blockedReview = boardActions(f.root, [], [], blockedSignal, async () => assert.fail("Unexpected executor launch"),
    () => undefined, () => false, () => () => {}, async () => false, undefined, () => blockedSignal, async () => {
      launches++;
      assert.fail("The reviewer must wait for a compatible line filter");
    });
  const blocked = await blockedReview("task_review", { id: draft.id });
  assert.ok(blocked.ok);
  const { reviewSkillActionIssue } = blocked.data as { reviewSkillActionIssue: string };
  assert.match(reviewSkillActionIssue, /line 999999/);
  assert.equal(launches, 0);
  const blockedBoard = await ready<{ tasks: { id: string; reviewSkillActionIssue?: string }[] }>(["list", "--compact"]);
  assert.equal(blockedBoard.tasks.find(task => task.id === draft.id)?.reviewSkillActionIssue, reviewSkillActionIssue);
  const { parent: submitted } = replaceStage(fixedLineStage(1));
  assert.equal(submitted.git?.submission?.sha, initial.git?.submission?.sha);
  assert.deepEqual(submitted.history.slice(0, -1), initial.history);
  git("commit", "--allow-empty", "-m", "Advanced target");
  const targetHead = git("rev-parse", "HEAD");
  const { id, revision } = submitted;
  const submittedHead = submitted.git?.submission?.sha;
  assert.ok(submittedHead);
  git("update-ref", "refs/heads/main", submittedHead, targetHead);
  try {
    const empty = await ready<{ paths: string[]; reviewSkillActionIssue: string }>(["review", id, "--compact"]);
    assert.deepEqual(empty.paths, []);
    assert.match(empty.reviewSkillActionIssue, /review:verify.*no submitted Git diff/);
    const board = await ready<{ tasks: { id: string; reviewSkillActionIssue?: string }[] }>(["list", "--compact"]);
    assert.equal(board.tasks.find(task => task.id === id)?.reviewSkillActionIssue, empty.reviewSkillActionIssue);
  } finally {
    git("update-ref", "refs/heads/main", targetHead, submittedHead);
  }
  const reporter = phaseStageReporter(f.root, "review", id, targetHead);
  t.after(() => reporter.close());
  const child = "review-specialist";
  const lead = "review-lead";
  reporter.bind(async <T>() => ({ data: [], nextCursor: null }) as T, lead);
  const emit = (method: string, threadId: string, item: object) =>
    reporter.observe({ method: "item/" + method, params: { threadId, item } }, lead);
  emit("completed", lead, {
    type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", receiverThreadIds: [child],
  });
  const stageInput = { revision, key: stage.key, agentId: child };
  assert.ok((await reporter.report({ ...stageInput, state: "running" })).ok);
  const signal = t.signal;
  const review = boardActions(f.root, [], [], signal, async () => assert.fail("Unexpected executor launch"),
    () => undefined, () => false, () => () => {}, async () => false, undefined, () => signal,
    async (_settings, _context, call) => {
      const args = { id, revision, targetHead, paths: ["result.txt"], contextLines: 0, line: 1, lineRadius: 0 };
      const staleRevision = await call("task_review_diff", { ...args, revision: revision - 1 });
      assert.equal(staleRevision.ok, false);
      const stale = await call("task_review_diff", { ...args, targetHead: base });
      assert.equal(stale.ok, false);
      git("commit", "--allow-empty", "-m", "Moved target during review");
      const advanced = git("rev-parse", "HEAD");
      const diff = await call("task_review_diff", args).finally(() => {
        git("update-ref", "refs/heads/main", targetHead, advanced);
      });
      assert.ok(diff.ok, JSON.stringify(diff));
      assert.match((diff.data as { diff: string }).diff, /\+Result added/);
      const item = { id: "diff", type: "mcpToolCall", server: "ai_taskboard", tool: "task_review_diff", status: "completed" };
      const outputs = { "verify.md": "Confirmed the result at " + targetHead };
      const oldAnswer = { id: "old-answer", type: "agentMessage", text: JSON.stringify({ outputs: { "verify.md": "Old result" } }) };
      emit("completed", child, oldAnswer);
      emit("completed", child, { id: "answer", type: "agentMessage", text: JSON.stringify({ outputs }) });
      emit("completed", child, oldAnswer);
      emit("completed", lead, { type: "collabAgentToolCall", tool: "wait", agentsStates: { [child]: { status: "completed" } } });
      const done = { ...stageInput, state: "done", result: "Checked Git diff", outputs };
      const content = [{ type: "text", text: JSON.stringify(diff) }];
      const old = { ...item, id: "stale", arguments: { ...args, targetHead: base }, result: { isError: false, content } };
      emit("started", child, old);
      emit("completed", child, old);
      const rejected = await reporter.report(done);
      assert.ok(!rejected.ok);
      assert.equal(rejected.error.code, "SKILL_USE_REQUIRED");
      const emptyArgs = { ...args, paths: ["binary.dat"] };
      const emptyRead = await call("task_review_diff", emptyArgs);
      assert.ok(emptyRead.ok);
      assert.equal((emptyRead.data as { diff: string }).diff, "");
      for (const empty of [
        {
          ...item, id: "empty-mcp", arguments: emptyArgs,
          result: { isError: false, content: [{ type: "text", text: JSON.stringify(emptyRead) }] },
        },
        {
          id: "empty-dynamic", type: "dynamicToolCall", tool: item.tool, arguments: emptyArgs, success: true,
          contentItems: [{ type: "inputText", text: JSON.stringify(emptyRead) }],
        },
      ]) {
        emit("started", child, empty);
        emit("completed", child, empty);
      }
      const emptyProof = await reporter.report(done);
      assert.ok(!emptyProof.ok);
      assert.equal(emptyProof.error.code, "SKILL_USE_REQUIRED");
      const current = { ...item, arguments: args, result: { isError: false, content } };
      emit("started", child, current);
      emit("completed", child, current);
      assert.ok((await reporter.report(done)).ok);
      return { summary: "Verified", findings: [], evidence: ["Result added"], needsHuman: false };
    });
  const result = await review("task_review", { id });
  assert.ok(result.ok, JSON.stringify(result));
  await ready(["review-approve", id], { revision, targetHead, summary: "Verified", evidence: ["Result added"] });
}

test("artifact review admits readable formats and binds evidence to the latest submission", { timeout: 120_000 }, async t => {
  const f = fixture(t);
  const ready = async <T>(args: string[], input?: object) => {
    const response = await callCli<T>(f.root, args, input);
    assert.ok(response.ok, JSON.stringify(response));
    return response.data;
  };
  const expectError = async (result: Promise<CliReply>, code: string) => {
    const response = await result;
    assert.ok(!response.ok, JSON.stringify(response));
    assert.equal(response.error.code, code);
  };
  const skill = "anthropics--skills--skills--webapp-testing";
  const assignment = (source: string, format: "text" | "png") => ({
    [skill]: { tool: "task_review_artifact", arguments: { source, format } },
  });
  const plan = {
    lead: "qa-engineer",
    reason: "Verify the current report.",
    stages: [],
    skills: [skill],
    skillChecks: assignment("report.txt", "text"),
  };
  await ready(["settings"], { autoMode: false, reviewMode: "reviewer" });
  const draft = await ready<Task>(["create"], {
    actor: "user", title: "Review the saved result",
    description: "Verify the latest saved report.",
    criteria: ["The current report is readable."],
    workingDirectory: f.root,
    expertTeam: { work: { lead: "qa-engineer", reason: "Prepare the report.", stages: [] }, review: plan },
  });
  const { id } = draft;
  confirmFixtureDraft(f.root, id);
  const approved = await ready<Task>(["approve", id], { revision: draft.revision });
  await ready(["start", id], { revision: approved.revision });
  const submit = async (artifacts: string[]) => {
    const { token } = await ready<{ token: string }>(["preview", id]);
    return ready<Task>(["submit", id], {
      token, noChanges: true, summary: "Saved the result", checks: ["Read output"], artifacts,
    });
  };
  type Review = {
    revision: number;
    reviewSkillActionIssue?: string;
    artifacts: { source: string; sha256: string; file: string }[];
  };
  const inspect = () => ready<Review>(["review", id, "--compact"]);
  writeFileSync(join(f.root, "report.txt"), "Prior submission");
  writeFileSync(join(f.root, "old-only.txt"), "Prior material");
  const first = await submit(["report.txt", "old-only.txt"]);
  const original = await inspect();
  const oldReport = original.artifacts.find(artifact => artifact.source === "report.txt");
  assert.ok(oldReport);
  assert.equal(original.reviewSkillActionIssue, undefined);
  const returned = await ready<Task>(["request-changes", id], {
    revision: first.revision, targetHead: null, reason: "Replace the report.",
  });
  await ready(["start", id], { revision: returned.revision });

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const tooManyPixels = Buffer.from(png);
  tooManyPixels.writeUInt32BE(16_000_001, 16);
  writeFileSync(join(f.root, "report.txt"), "Current submission");
  writeFileSync(join(f.root, "oversized.txt"), Buffer.alloc(2 * 1024 * 1024, 0x41));
  writeFileSync(join(f.root, "invalid.txt"), Buffer.from([0xff, 0x00]));
  writeFileSync(join(f.root, "invalid.png"), tooManyPixels);
  writeFileSync(join(f.root, "image.local"), png);
  const second = await submit(["oversized.txt", "invalid.txt", "invalid.png", "report.txt", "image.local"]);
  const current = await inspect();
  const report = current.artifacts.find(artifact => artifact.source === "report.txt");
  assert.ok(report);
  assert.notEqual(report.sha256, oldReport.sha256);
  assert.ok(existsSync(oldReport.file));
  assert.deepEqual(second.result?.reviewArtifacts, current.artifacts.map(({ source, sha256 }) => ({ source, sha256 })));
  assert.equal(current.reviewSkillActionIssue, undefined);
  assert.ok(!current.artifacts.some(artifact => artifact.source === "old-only.txt"));

  const modern = f.run(store => {
    const card = store.card(id);
    const { reviewArtifacts, ...legacyResult } = card.result!;
    assert.ok(reviewArtifacts);
    store.save({ ...card, result: legacyResult });
    return card;
  });
  try {
    const legacy = await inspect();
    assert.deepEqual(legacy.artifacts, []);
    assert.match(legacy.reviewSkillActionIssue ?? "", /No review material is available/);
  } finally {
    f.run(store => store.save(modern));
  }

  const read = (source: string, sha256: string, format: "text" | "png") => callCli(f.root, ["review-artifact", id], {
    revision: second.revision, source, sha256, format,
  });
  await expectError(read(oldReport.source, oldReport.sha256, "text"), "ARTIFACT_NOT_FOUND");
  const oldOnly = original.artifacts.find(artifact => artifact.source === "old-only.txt")!;
  await expectError(read(oldOnly.source, oldOnly.sha256, "text"), "ARTIFACT_NOT_FOUND");
  const image = current.artifacts.find(artifact => artifact.source === "image.local");
  assert.ok(image);
  const imageRead = await read(image.source, image.sha256, "png");
  assert.ok(imageRead.ok);
  assert.equal((imageRead.data as { pngBase64: string }).pngBase64, png.toString("base64"));
  for (const [source, format, code] of [
    ["oversized.txt", "text", "ARTIFACT_LIMIT"],
    ["invalid.txt", "text", "ARTIFACT_NOT_TEXT"],
    ["invalid.png", "png", "ARTIFACT_NOT_PNG"],
    ["image.local", "text", "ARTIFACT_NOT_TEXT"],
  ] as const) {
    const artifact = current.artifacts.find(entry => entry.source === source);
    assert.ok(artifact);
    await expectError(read(source, artifact.sha256, format), code);
    const incompatible = await callCli(f.root, ["expert-plan", id], {
      ...plan, phase: "review", revision: second.revision, skillChecks: assignment(source, format),
    });
    assert.ok(!incompatible.ok);
    assert.equal(incompatible.error.code, "SKILL_ACTION_UNAVAILABLE");
    assert.match(incompatible.error.message, /task_review_artifact with source "report.txt" and format text/);
  }

  const scope = { revision: second.revision, targetHead: null };
  const signal = new AbortController().signal;
  let launches = 0;
  const gateway = boardActions(f.root, [], [], signal, async () => assert.fail("Unexpected executor launch"),
    () => undefined, () => false, () => () => {}, async () => false, undefined, () => signal,
    async (_settings, _context, call) => {
      launches++;
      const args = { id, revision: second.revision, source: report.source, format: "text" };
      await expectError(call("task_review_artifact", { ...args, sha256: oldReport.sha256 }), "REVIEW_REQUIRED");
      const actual = await call("task_review_artifact", { ...args, sha256: report.sha256 });
      assert.ok(actual.ok);
      assert.equal((actual.data as { text: string }).text, "Current submission");
      return { summary: "Checked", evidence: ["Read the current report"], findings: [], needsHuman: false };
    });
  writeFileSync(report.file, "Changed submission");
  try {
    const corrupt = await gateway("task_review", { id });
    assert.ok(corrupt.ok);
    assert.match((corrupt.data as Review).reviewSkillActionIssue ?? "", /with source "image.local" and format png/);
    assert.equal(launches, 0);
    await expectError(read(report.source, report.sha256, "text"), "ARTIFACT_CHANGED");
  } finally {
    writeFileSync(report.file, "Current submission");
  }
  const fresh = await gateway("task_review", { id, knownRevision: second.revision });
  assert.ok(fresh.ok, JSON.stringify(fresh));
  assert.equal(launches, 1);

  const reporter = phaseStageReporter(f.root, "review", id, null);
  t.after(() => reporter.close());
  const agentId = "current-reviewer";
  const attempt = { agentId, sessionId: reporter.sessionId };
  registerReviewSkillAttempt(f.root, id, second.revision, null, attempt);
  const completedRead = (sha256: string) => {
    const item = {
      id: sha256, type: "dynamicToolCall", tool: "task_review_artifact", success: true,
      arguments: { id, revision: second.revision, source: report.source, sha256, format: "text" },
    };
    for (const state of ["started", "completed"]) {
      reporter.observe({ method: "item/" + state, params: { threadId: agentId, item } }, agentId);
    }
  };
  completedRead(oldReport.sha256);
  await expectError(reporter.verify(scope), "SKILL_USE_REQUIRED");
  completedRead(report.sha256);
  assert.ok((await reporter.verify(scope)).ok);
  await ready(["review-approve", id], {
    ...scope, reviewAttempt: attempt, summary: "Checked", evidence: ["Read the current report"],
  });
});

for (const mode of ["reviewer", "manager"] as const) {
  test(`assigned library skills are loaded and verified in ${mode} review mode`, { timeout: 240_000 }, async t => {
    const f = fixture(t);
    const action = (tool: string, args: object, id: string, isError = false) => ({
      id, type: "mcpToolCall", tool, server: "fixture", status: "completed", arguments: args, result: { isError },
    });
    const ready = async <T>(name: string, input?: object, id?: string) => {
      const reply = await callCli<T>(f.root, [name, ...(id ? [id] : [])], input);
      if (!reply.ok) assert.fail(JSON.stringify(reply.error));
      return reply.data;
    };
    const errorCode = async (promise: Promise<{ ok: boolean; error?: { code: string } }>, code: string) => {
      const response = await promise;
      assert.equal(response.ok, false);
      assert.equal(response.error?.code, code);
    };
    const observe = (reporter: ReturnType<typeof phaseStageReporter>, threadId: string, item: object, lead = "lead") =>
      reporter.observe({ method: "item/completed", params: { threadId, item } }, lead);
    const begin = (reporter: ReturnType<typeof phaseStageReporter>, threadId: string, item: object, lead = "lead") =>
      reporter.observe({ method: "item/started", params: { threadId, item } }, lead);
    const workSkill = "obra--superpowers--skills--systematic-debugging";
    const stageSkill = "obra--superpowers--skills--verification-before-completion";
    const reviewSkill = "anthropics--knowledge-work-plugins--design--skills--accessibility-review";
    await ready("settings", { reviewMode: mode });
    const base = {
      actor: "user",
      title: "Verify assigned skills",
      description: "Use observable actions.",
      criteria: ["Checked"],
      workingDirectory: f.root,
    };
    const work = {
      lead: "cross-desktop-developer",
      reason: "Coordinate and verify the test.",
      skills: [workSkill],
      skillChecks: {
        [workSkill]: { tool: "trace", server: "fixture", arguments: { case: "lead" } },
      },
      stages: [{
        ...brief("verify", "desktop-qa"),
        skills: [stageSkill],
        skillChecks: { [stageSkill]: { command: "node check.mjs" } },
      }],
    };
    const review = { lead: "accessibility-tester", reason: "Inspect the submitted evidence.", skills: [reviewSkill],
      skillChecks: {
        [reviewSkill]: mode === "reviewer"
          ? { tool: "task_review_artifact", arguments: { source: "results.txt" } }
          : { tool: "trace", server: "fixture", arguments: { case: "review" } },
      },
      stages: [],
    };
    await errorCode(callCli(f.root, ["create"], { ...base, expertTeam: { work: { ...work, skillChecks: undefined } } }), "SKILL_CHECK_REQUIRED");
    const draft = await ready<Task>("create", { ...base, expertTeam: { work, review } });
    confirmFixtureDraft(f.root, draft.id);
    const approved = await ready<Task>("approve", { revision: draft.revision }, draft.id);
    const { task } = await ready<{ task: Task }>("start", { revision: approved.revision }, draft.id);
    const revision = task.revision;
    const workExpert = f.run(store => readExpert(store, work.lead));
    const workInstructions = await leadSkillInstructions(f.root, task.id, workExpert, task.expertTeam?.work, "agent");
    assert.equal(workInstructions.length, 2);
    assert.match(workInstructions[1], /# Systematic Debugging/);

    const report = phaseStageReporter(f.root, "work", task.id);
    const command = { id: "command", type: "commandExecution", status: "completed", exitCode: 0,
      command: '"C:\\Program Files\\PowerShell\\pwsh.exe" -Command \'node check.mjs\'' };
    const outputs = { "verify.md": "The specialist's own result" };
    let history: { item: object; startedAtMs?: number }[] = [];
    report.bind(async <T>(_method: string, input: object) => {
      assert.equal((input as { threadId: string }).threadId, "child");
      return { data: history.map(entry => ({ ...entry, completedAtMs: Date.now() })), nextCursor: null } as T;
    }, "lead");
    const start = await report.report({ revision, key: "verify", state: "running" });
    assert.ok(start.ok && "assignedSkills" in start.data);
    const assigned = start.data.assignedSkills as ReturnType<typeof expertSkill>[];
    assert.deepEqual(assigned.map(skill => skill.skillId), ["workflow", stageSkill]);
    assert.match(assigned[1].content, /# Verification Before Completion/);
    assert.ok(assigned[1].sourceUrl);
    const complete = { revision, key: "verify", state: "done", agentId: "child", result: "Checked", outputs };
    observe(report, "lead", { type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", receiverThreadIds: ["child"] });
    await errorCode(report.report(complete), "EXPERT_AGENT_RUNNING");
    observe(report, "lead", { type: "collabAgentToolCall", tool: "wait", agentsStates: { child: { status: "completed" } } });
    await errorCode(report.report(complete), "EXPERT_STAGE_NOT_RUNNING");
    const bind = { revision, key: "verify", state: "running", agentId: "child" };
    const bound = await report.report({ ...bind, materialsRef: start.data.materialsRef });
    assert.ok(bound.ok);
    assert.equal(bound.data.run.agentId, "child");
    assert.equal("package" in bound.data, false);
    assert.equal("assignedSkills" in bound.data, false);
    begin(report, "lead", command);
    observe(report, "lead", command);
    await errorCode(report.report(complete), "SKILL_USE_REQUIRED");
    const answer = { item: { id: "answer", type: "agentMessage", text: JSON.stringify({ outputs }) } };
    history = [{ item: { ...command, command: "echo node check.mjs" } }, answer];
    await errorCode(report.report(complete), "SKILL_USE_REQUIRED");
    observe(report, "child", { ...command, id: "older-command" });
    history = [{ item: { ...command, id: "older-command" }, startedAtMs: Date.parse(task.createdAt) - 1 }, answer];
    await errorCode(report.report(complete), "SKILL_USE_REQUIRED");
    const previousAttempt = Date.now();
    assert.ok((await report.report({ revision, key: "verify", state: "blocked", result: "Retry the check" })).ok);
    const restored = await report.report(bind);
    assert.ok(restored.ok);
    assert.deepEqual(restored.data.assignedSkills, assigned);
    history = [{ item: command, startedAtMs: previousAttempt }, answer];
    await errorCode(report.report(complete), "SKILL_USE_REQUIRED");
    history = [{ item: command, startedAtMs: Date.now() }, answer];
    await errorCode(report.report({ ...complete, outputs: { "verify.md": "Replaced by the lead" } }), "EXPERT_RESULT_MISMATCH");
    assert.ok((await report.report(complete)).ok);
    writeFileSync(join(f.root, "results.txt"), "Verified");
    const preview = await ready<{ token: string }>("preview", undefined, task.id);
    const submission = { token: preview.token, noChanges: true, summary: "Checked", checks: ["Verified"], artifacts: ["results.txt"] };
    await errorCode(callCli(f.root, ["submit", task.id], submission), "SKILL_USE_REQUIRED");
    for (const item of [action("trace", { case: "lead" }, "failed", true), action("trace", { case: "other" }, "wrong")]) {
      begin(report, "lead", item);
      observe(report, "lead", item);
    }
    await errorCode(report.verify({ revision }), "SKILL_USE_REQUIRED");
    const verified = action("trace", { case: "lead" }, "correct");
    begin(report, "lead", verified);
    await errorCode(report.verify({ revision }), "SKILL_USE_REQUIRED");
    observe(report, "lead", verified);
    assert.ok((await report.verify({ revision })).ok);
    let submitted = await ready<Task>("submit", submission, task.id);
    if (mode === "reviewer") {
      f.run(store => {
        const current = store.card(task.id);
        const previous = current.expertTeam!.review!;
        return store.save({
          ...current,
          expertTeam: {
            ...current.expertTeam,
            review: { ...previous, skillChecks: { [reviewSkill]: { command: "node --test tests/experts.test.ts" } } },
          },
        });
      });
      const previousRead = await ready<{ reviewSkillActionIssue: string }>("review", { compact: true }, task.id);
      assert.match(previousRead.reviewSkillActionIssue, /node --test/);
      const mismatched = f.run(store => {
        const current = store.card(task.id);
        const previous = current.expertTeam!.review!;
        return store.save({
          ...current,
          expertTeam: {
            ...current.expertTeam,
            review: {
              ...previous,
              skillChecks: { [reviewSkill]: { tool: "task_review_diff", arguments: { contextLines: 3 } } },
            },
          },
        });
      });
      type Snapshot = {
        revision: number;
        targetHead: null;
        paths: string[];
        artifacts: { source: string; sha256: string; file: string }[];
        reviewSkillActionIssue?: string;
      };
      const snapshot = await ready<Snapshot>("review", { compact: true }, task.id);
      assert.equal(snapshot.revision, mismatched.revision);
      assert.equal(snapshot.targetHead, null);
      assert.deepEqual(snapshot.paths, []);
      await errorCode(callCli(f.root, ["review", task.id], {
        revision: mismatched.revision, targetHead: null, paths: [], contextLines: 3,
      }), "INVALID_INPUT");
      assert.match(snapshot.reviewSkillActionIssue ?? "", /task_review_diff.*has no submitted Git diff.*task_review_artifact/);
      const board = await callCli<{ tasks: { id: string; reviewSkillActionIssue?: string }[] }>(f.root, ["list", "--compact"]);
      assert.ok(board.ok, JSON.stringify(board));
      assert.equal(board.data.tasks.find(entry => entry.id === task.id)?.reviewSkillActionIssue, snapshot.reviewSkillActionIssue);
      const [{ source, sha256, file }] = snapshot.artifacts;
      assert.equal(source, "results.txt");
      renameSync(file, file + ".hidden");
      try {
        const unavailable = await ready<Snapshot>("review", { compact: true }, task.id);
        assert.match(unavailable.reviewSkillActionIssue ?? "", /No review material is available/);
        await errorCode(callCli(f.root, ["expert-plan", task.id], {
          ...review, phase: "review", revision: mismatched.revision,
        }), "SKILL_ACTION_UNAVAILABLE");
        assert.deepEqual(f.run(store => store.card(task.id).result), mismatched.result);
      } finally {
        renameSync(file + ".hidden", file);
      }
      let reviewCalls = 0;
      const signal = new AbortController().signal;
      const gateway = boardActions(f.root, [], [], signal, async () => assert.fail("Unexpected executor launch"),
        () => undefined, () => false, () => () => {}, async () => false, undefined, () => signal,
        async (_settings, context, call) => {
          reviewCalls++;
          const fresh = JSON.parse(context) as Snapshot;
          assert.equal(fresh.revision, submitted.revision);
          assert.equal(fresh.reviewSkillActionIssue, undefined);
          const args = { id: task.id, revision: fresh.revision, source, sha256, format: "text" };
          await errorCode(call("task_review_artifact", { ...args, revision: mismatched.revision }), "REVIEW_REQUIRED");
          await errorCode(call("task_review_artifact", { ...args, sha256: "0".repeat(64) }), "REVIEW_REQUIRED");
          writeFileSync(file, "Different content");
          try {
            await errorCode(call("task_review_artifact", args), "ARTIFACT_CHANGED");
          } finally {
            writeFileSync(file, "Verified");
          }
          const artifact = await call("task_review_artifact", args);
          assert.ok(artifact.ok, JSON.stringify(artifact));
          assert.equal((artifact.data as { text: string }).text, "Verified");
          return { summary: "Checked", evidence: ["Observed"], findings: [], needsHuman: false };
        });
      for (let read = 0; read < 2; read++) {
        const response = await gateway("task_review", {
          id: task.id, ...(read ? { knownRevision: snapshot.revision } : {}),
        });
        assert.ok(response.ok);
        assert.equal((response.data as { reviewSkillActionIssue: string }).reviewSkillActionIssue, snapshot.reviewSkillActionIssue);
        if (read) assert.equal((response.data as { evidenceUnchanged?: true }).evidenceUnchanged, true);
      }
      assert.equal(reviewCalls, 0);
      await errorCode(callCli(f.root, ["review-approve", task.id], {
        revision: mismatched.revision, targetHead: null, summary: "Verified", evidence: ["Observed"],
      }), "SKILL_ACTION_UNAVAILABLE");
      const repaired = await ready<{ parent: Task }>("expert-plan", {
        ...review, phase: "review", revision: mismatched.revision,
        skillChecks: {
          [reviewSkill]: { tool: "task_review_artifact", arguments: { id: task.id, source: "results.txt" } },
        },
      }, task.id);
      submitted = repaired.parent;
      assert.equal(submitted.status, "review");
      assert.equal(submitted.revision, mismatched.revision + 1);
      assert.deepEqual(submitted.result, mismatched.result);
      assert.deepEqual(submitted.history.slice(0, -1), mismatched.history);
      assert.equal(submitted.history.at(-1)?.action, "expert-plan");
      const response = await gateway("task_review", { id: task.id, knownRevision: snapshot.revision });
      assert.ok(response.ok, JSON.stringify(response));
      assert.equal(reviewCalls, 1);
      const reviewExpert = f.run(store => readExpert(store, review.lead));
      const reviewInstructions = await leadSkillInstructions(f.root, task.id, reviewExpert, submitted.expertTeam?.review, "reviewer");
      assert.equal(reviewInstructions.length, 2);
      assert.match(reviewInstructions[1], /## Testing Approach\b/);
    } else {
      const loaded = await ready<ReturnType<typeof expertSkill>>("expert-skill", {
        actor: "manager", expertId: review.lead, skillId: reviewSkill,
      });
      assert.match(loaded.content, /## Testing Approach\b/);
    }
    const decision = { revision: submitted.revision, targetHead: null, summary: "Verified", evidence: ["Observed"] };
    const finish = mode === "reviewer" ? "review-approve" : "accept";
    const actor = mode === "manager" ? { actor: mode } : {};
    await errorCode(callCli(f.root, [finish, task.id], { ...decision, ...actor }), "SKILL_USE_REQUIRED");
    await errorCode(callCli(f.root, ["accept", task.id], { revision: submitted.revision }), "SKILL_USE_REQUIRED");
    const reviewing = phaseStageReporter(f.root, "review", mode === "reviewer" ? task.id : undefined, null);
    const reviewerId = mode + "-thread";
    const reviewAttempt = { agentId: reviewerId, sessionId: reviewing.sessionId };
    if (mode === "reviewer") registerReviewSkillAttempt(f.root, task.id, submitted.revision, null, reviewAttempt);
    if (mode === "manager") {
      observe(reviewing, reviewerId, { ...action("task_review", { id: "other" }, "read-other"), server: "ai_taskboard" }, reviewerId);
      await errorCode(reviewing.verify({ ...decision, id: task.id }), "REVIEW_REQUIRED");
      observe(reviewing, reviewerId, { ...action("task_review", { id: task.id }, "read-card"), server: "ai_taskboard" }, reviewerId);
    }
    observe(reviewing, "lead", action("trace", { case: "review" }, "other-thread"), reviewerId);
    await errorCode(reviewing.verify({ ...decision, id: task.id }), "SKILL_USE_REQUIRED");
    const reviewArtifacts = mode === "reviewer"
      ? (await ready<{ artifacts: { source: string; sha256: string }[] }>("review", { compact: true }, task.id)).artifacts
      : [];
    const reviewAction = mode === "reviewer" ? {
      id: "reviewed", type: "dynamicToolCall", tool: "task_review_artifact", success: true,
      arguments: { id: task.id, revision: submitted.revision, source: "results.txt", sha256: reviewArtifacts[0].sha256 },
    } : action("trace", { case: "review" }, "reviewed");
    if (mode === "reviewer") {
      for (const rejected of [
        { ...reviewAction, id: "failed-read", success: false },
        { ...reviewAction, id: "old-read", arguments: { ...reviewAction.arguments, revision: submitted.revision - 1 } },
        { ...reviewAction, id: "wrong-digest", arguments: { ...reviewAction.arguments, sha256: "0".repeat(64) } },
      ]) {
        begin(reviewing, reviewerId, rejected, reviewerId);
        observe(reviewing, reviewerId, rejected, reviewerId);
      }
      await errorCode(reviewing.verify({ ...decision, id: task.id }), "SKILL_USE_REQUIRED");
    }
    begin(reviewing, reviewerId, reviewAction, reviewerId);
    observe(reviewing, reviewerId, reviewAction, reviewerId);
    assert.ok((await reviewing.verify({ ...decision, id: task.id })).ok);
    if (mode === "reviewer") {
      await errorCode(callCli(f.root, [finish, task.id], decision), "SKILL_USE_REQUIRED");
      const rerun = phaseStageReporter(f.root, "review", task.id, null);
      const currentAttempt = { agentId: reviewerId, sessionId: rerun.sessionId };
      registerReviewSkillAttempt(f.root, task.id, submitted.revision, null, currentAttempt);
      await errorCode(callCli(f.root, [finish, task.id], { ...decision, reviewAttempt }), "SKILL_USE_REQUIRED");
      await errorCode(callCli(f.root, [finish, task.id], { ...decision, reviewAttempt: currentAttempt }), "SKILL_USE_REQUIRED");
      await errorCode(callCli(f.root, ["request-changes", task.id], {
        ...decision, actor: "reviewer", reason: "Invalid reuse", reviewAttempt: currentAttempt,
      }), "SKILL_USE_REQUIRED");
      const repeated = { ...reviewAction, id: "reviewed-again" };
      begin(rerun, reviewerId, repeated, reviewerId);
      observe(rerun, reviewerId, repeated, reviewerId);
      assert.ok((await rerun.verify({ revision: submitted.revision })).ok);
      const tagged = await ready<Task>("update", { revision: submitted.revision, tags: ["reviewed"] }, task.id);
      assert.throws(() => registerReviewSkillAttempt(f.root, task.id, submitted.revision, null, reviewAttempt), {
        code: "REVISION_CONFLICT",
      });
      await errorCode(callCli(f.root, [finish, task.id], { ...decision, reviewAttempt: currentAttempt }), "REVISION_CONFLICT");
      const freshDecision = { ...decision, revision: tagged.revision };
      await errorCode(callCli(f.root, [finish, task.id], { ...freshDecision, reviewAttempt }), "SKILL_USE_REQUIRED");
      await ready(finish, { ...freshDecision, reviewAttempt: currentAttempt }, task.id);
      await ready(finish, { ...freshDecision, reviewAttempt: currentAttempt }, task.id);
      const renamed = await ready<Task>("update", { revision: tagged.revision, title: "Changed review title" }, task.id);
      await errorCode(callCli(f.root, [finish, task.id], {
        ...freshDecision, revision: renamed.revision, reviewAttempt: currentAttempt,
      }), "EXPERT_PLAN_STALE");
      await errorCode(callCli(f.root, ["request-changes", task.id], {
        ...freshDecision, revision: renamed.revision, actor: "reviewer",
        reason: "Invalid reuse after changing the brief", reviewAttempt: currentAttempt,
      }), "SKILL_USE_REQUIRED");
    } else {
      await ready(finish, { ...decision, ...actor }, task.id);
    }
    const historyAfterReview = f.run(store => store.card(task.id).history);
    assert.deepEqual(historyAfterReview.flatMap(event => {
      const skill = event.expertSkill;
      return skill && skill.skillId !== "workflow" ? [[event.actor, skill.expertId, skill.skillId, skill.source]] : [];
    }), [
      ["agent", work.lead, workSkill, "plan"],
      ...Array.from({ length: 3 }, () => ["agent", work.stages[0].expertId, stageSkill, "plan"]),
      ...(mode === "reviewer" ? [["reviewer", review.lead, reviewSkill, "plan"]] : []),
    ]);
    assert.deepEqual(historyAfterReview.flatMap(event => {
      const proof = event.expertSkillProof;
      return proof ? [[proof.phase, proof.key, proof.expertId, proof.agentId, proof.items]] : [];
    }), [
      ["work", "verify", work.stages[0].expertId, "child", { [stageSkill]: "command" }],
      ["work", undefined, work.lead, "lead", { [workSkill]: "correct" }],
      ["review", undefined, review.lead, reviewerId, { [reviewSkill]: "reviewed" }],
      ...(mode === "reviewer" ? [["review", undefined, review.lead, reviewerId, { [reviewSkill]: "reviewed-again" }]] : []),
    ]);
  });
}

test("project editing skills require both sources and checks before launch", t => {
  const f = fixture(t);
  const task = editingTask(t, f.root, f.root, true);
  f.run(store => {
    const work = task.expertTeam!.work!;
    assert.deepEqual(work.skills, ["humanizer", "humanizer-ru"]);
    assert.deepEqual(skillProofScope(store, task, "work")?.skillChecks, work.skillChecks);
    assert.ok(listExperts(store).find(item => item.id === work.lead)?.skills.some(skill => skill.id === "humanizer-ru"));
    const plan = (patch: object) => planNewTask(store, { ...task }, { ...task.expertTeam, work: { ...work, ...patch } });
    assert.throws(() => plan({ skills: [], skillChecks: {} }), /humanizer: read/);
    assert.throws(() => plan({ skillChecks: { humanizer: work.skillChecks!.humanizer } }), /humanizer-ru/);
    assert.throws(() => plan({ skillChecks: { ...work.skillChecks, humanizer: { command: "" } } }), /humanizer/);
    const ru = expertSkill(store, work.lead!, "humanizer-ru");
    renameSync(join(ru.directory, "SKILL.md"), join(ru.directory, "removed.md"));
    assert.throws(() => skillProofScope(store, task, "work"), /humanizer-ru: no SKILL.md/);
    assert.throws(() => plan({}), /humanizer-ru: no SKILL.md/);
    renameSync(join(ru.directory, "removed.md"), join(ru.directory, "SKILL.md"));
    assert.deepEqual(skillProofScope(store, task, "work")?.skillChecks, work.skillChecks);
    planNewTask(store, { ...task, title: "Исправить окно" }, {
      ...task.expertTeam, work: { ...work, skills: [], skillChecks: undefined },
    });
  });
});

test("project editing skills work outside the backend profile for all roles", async t => {
  const f = fixture(t);
  const home = installEditingSkills(t, f.root);
  const expertId = "backend-developer";
  const extra = "check-copy";
  const folder = join(home, "plugins", "cache", "other", "writer", "1.0.0", "skills", extra);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "SKILL.md");
  writeFileSync(file, "Check the copy.");
  const read = (skillId: string, actor = "manager", taskId?: string) =>
    callCli<{ content: string }>(f.root, ["expert-skill", ...(taskId ? [taskId] : [])], { expertId, skillId, actor });
  const ru = await read("humanizer-ru");
  assert.ok(ru.ok, JSON.stringify(ru));
  assert.match(ru.data.content, /Замените/);
  f.run(store => {
    const bundled = "anthropics--skills--skills--webapp-testing";
    const [context] = expertContext(store, [expertId], true);
    assert.ok(context.librarySkills?.includes(bundled));
    assert.ok(!context.skills.some(skill => skill.id === bundled));
    assert.match(expertSkill(store, expertId, bundled).content, /Web Application Testing/i);
  });
  for (const rule of ["", "Для вычитки пригодится check-copy."]) {
    if (rule) {
      writeBoardProjectRules(f.root, { revision: readBoardProjectRules(f.root).revision, text: rule });
    }
    const manager = await read(extra);
    assert.ok(manager.ok);
    assert.match(manager.data.content, /Check the copy/);
    const task = f.run(store => {
      const profile = readExpert(store, expertId);
      assert.ok(!profile.skills.some(skill => [extra, "humanizer-ru"].includes(skill.id)));
      const [context] = expertContext(store, [expertId]);
      assert.ok(context.installedSkills?.includes(extra));
      assert.ok(listExperts(store, expertId)[0].skills.some(skill => skill.id === extra));
      const task: Task = {
        ...createTask(store.allocateId(), {
          actor: "user", title: "Check copy", workingDirectory: f.root,
          description: "Check a document.", criteria: ["Copy checked"],
        }),
        reviewModeOverride: { mode: "reviewer", version: 1 },
      };
      const lead = { lead: expertId, reason: "Check copy", skills: [extra] };
      const stage = {
        ...brief("copy", expertId),
        skills: ["humanizer-ru"],
        skillChecks: { "humanizer-ru": { command: "node check.mjs" } },
      };
      for (const action of [{ command: "node copy.mjs" }, { tool: "task_update" }]) {
        assert.throws(() => planNewTask(store, { ...task }, {
          review: { ...lead, stages: [], skillChecks: { [extra]: action } },
        }), { code: "SKILL_ACTION_UNAVAILABLE" });
      }
      planNewTask(store, task, {
        work: { ...lead, stages: [stage], skillChecks: { [extra]: { command: "node copy.mjs" } } },
        review: { ...lead, stages: [], skillChecks: { [extra]: { tool: "task_review_diff" } } },
      });
      store.create({ ...task, status: "in_progress" });
      const started = updateExpertStage(store, task.id, "work", {
        revision: task.revision, key: "copy", state: "running", actor: "agent",
      });
      assert.deepEqual(started.assignedSkills?.map(skill => skill.skillId), ["workflow", "humanizer-ru"]);
      assert.deepEqual(readExpert(store, expertId), profile);
      return task;
    });
    assert.deepEqual(await read(extra, "agent", task.id), manager);
    f.run(store => store.save({ ...store.card(task.id), status: "review" }));
    assert.deepEqual(await read(extra, "reviewer", task.id), manager);
  }
  writeFileSync(file, " ");
  assert.match(JSON.stringify(await read(extra)), /SKILL_UNAVAILABLE.*empty SKILL.md/);
  assert.match(JSON.stringify(await read("../check-copy")), /INVALID_INPUT/);
});
