import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = await electronCheck(import.meta.url, "expert-skill-use", 300_000);
const require = createRequire(import.meta.url);
const { app, BrowserWindow } = require("electron");
const sourceOption = process.argv.indexOf("--sources");
const source = sourceOption < 0 ? resolve(import.meta.dirname, "..") : resolve(process.argv[sourceOption + 1]);
const baseline = process.argv.includes("--baseline");
const project = join(scratch, "board");
const load = path => import(pathToFileURL(join(source, path)).href);
app.setPath("userData", join(scratch, "profile"));
app.disableHardwareAcceleration();
// The source CLI is also supported in standalone Node. On Windows this
// confines the Electron startup cost to the one renderer under test.
const electronExecutable = process.execPath;
const nodeExecutable = process.env.TASKBOARD_CHECK_NODE;
assert.ok(nodeExecutable);
process.execPath = nodeExecutable;

const checkedSources = [
  "scripts/check-expert-skill-use.mjs",
  "scripts/fixtures/expert-skill-provider.mjs",
  "src/cli/acceptance.ts",
  "src/cli/expert-team.ts",
  "src/cli/experts.ts",
  "src/cli/main.ts",
  "src/desktop/board-actions.ts",
  "src/desktop/board-mcp.ts",
  "src/desktop/codex-chat.ts",
  "src/desktop/codex-queued-turn.ts",
  "src/desktop/codex-run.ts",
  "src/desktop/expert-tools.ts",
  "src/desktop/main.ts",
  "src/desktop/skill-evidence.ts",
];
const activeBase = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim();
const lines = [
  `Platform: ${process.platform} ${process.arch} ${release()}; Electron ${process.versions.electron}; embedded Node ${process.versions.node}`,
  `CLI runtime: ${execFileSync(nodeExecutable, ["--version"], { encoding: "utf8", windowsHide: true }).trim()}`,
  `Checkout HEAD: ${activeBase}`,
  "Source hashes: SHA-256 of worktree text normalized to LF (UTF-8).",
  ...checkedSources.map(path => {
    const content = readFileSync(join(source, path), "utf8").replaceAll("\r\n", "\n");
    return `${createHash("sha256").update(content).digest("hex")}  ${path}`;
  }),
  baseline
    ? "Exercised the production manager tool gateway and CLI inside Electron."
    : "Exercised the production manager tool gateway, startCodexRun and reviewWithCodex inside Electron. A scripted Codex App Server used JSON-RPC over stdio, the production board MCP server, and a separate MCP tool to read a real sandboxed renderer. No live model was called.",
  baseline
    ? "Command: node scripts/check-expert-skill-use.mjs --baseline --sources <checkout-of-base> --artifacts .tasks/qa/T-0419"
    : "Command: node scripts/check-expert-skill-use.mjs --artifacts .tasks/qa/expert-skill-use",
];

function pass(message) {
  lines.push(message);
  console.log(message);
}

function ok(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
}

function error(reply, code) {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error.code, code, JSON.stringify(reply));
}

const workflow = { id: "workflow", name: "General workflow", content: "# General workflow\nRecord the observed outcome." };
const skill = {
  id: "inspect-window",
  name: "Inspect isolated Electron window",
  content: "# Inspect isolated Electron window\nFor work, call desktop_fixture.inspect_window with your assigned role. Read the displayed role and attempt from the sandboxed window. For review, open the saved renderer-output.json capture with task_review_artifact.",
};
const roles = {
  lead: "fixture-lead",
  stage: "fixture-stage",
  review: "fixture-review",
  general: "fixture-general",
};
const evidencePath = "renderer-output.json";
const check = role => ({
  [skill.id]: role === "review"
    ? { tool: "task_review_artifact", arguments: { source: evidencePath } }
    : { server: "desktop_fixture", tool: "inspect_window", arguments: { role } },
});
const assignment = role => ({ skills: [skill.id], skillChecks: check(role) });
const phase = role => ({ lead: roles[role], reason: "Check the displayed role in Electron", stages: [] });
const stage = {
  key: "inspect",
  expertId: roles.stage,
  title: "Inspect the stage window",
  criteria: ["Read the stage role from the window."],
  outputs: ["displayed"],
};
const draft = (title, work, review) => ({
  title,
  description: "Read the assigned role and attempt in a sandboxed Electron window.",
  criteria: ["The reported role and attempt match the window."],
  tags: ["QA"],
  workingDirectory: project,
  expertTeam: { work, review },
});

const newManager = (boardActions, signal) => boardActions(project, [], [], signal,
  () => assert.fail("Unexpected task start"), () => undefined, () => false,
  () => () => {}, async () => false, undefined, () => signal);

const providerLog = join(scratch, "provider-report.txt");
const providerPath = resolve(import.meta.dirname, "fixtures/expert-skill-provider.mjs");
const reviewerClients = new Map();

async function loadReviewer() {
  const chat = join(source, "src/desktop/codex-chat.ts");
  const chatUrl = pathToFileURL(chat);
  const text = readFileSync(chat, "utf8");
  const discoveryImport = 'import { configuredCodex, executorFullAccess, setTaskExecutorAccess } from "./codex.ts";';
  assert.equal(text.split(discoveryImport).length, 2, "Replace exactly the Codex client discovery import");
  const input = text
    .replace(discoveryImport, 'import { executorFullAccess, setTaskExecutorAccess } from "./codex.ts";')
    .replaceAll("import.meta.url", JSON.stringify(chatUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, chatUrl).href))
    .concat("\nconst configuredCodex = profile => globalThis.expertSkillFixtureClients.get(profile);\n");
  globalThis.expertSkillFixtureClients = reviewerClients;
  const output = join(scratch, "review-with-fixture.mjs");
  writeFileSync(output, require("esbuild").transformSync(input, { loader: "ts", format: "esm" }).code);
  return (await import(pathToFileURL(output).href)).reviewWithCodex;
}

let window;
let renderer;
app.whenReady().then(async () => {
  window = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  const [{ boardActions, reviewerTools }, { callCli }, { leadSkillInstructions }, { confirmFixtureDraft }] = await Promise.all([
    load("src/desktop/board-actions.ts"),
    load("src/desktop/cli.ts"),
    load("src/desktop/expert-tools.ts"),
    load("tests/fixtures/planned-draft.ts"),
  ]);
  const cli = async (command, input, id) => ok(await callCli(project, [command, ...(id ? [id] : [])], input));
  const signal = AbortSignal.timeout(280_000);
  const manager = newManager(boardActions, signal);
  mkdirSync(project);
  await cli("init");
  await cli("settings", { reviewMode: "reviewer", autoMode: false });
  for (const [role, id] of Object.entries(roles)) {
    await cli("expert-save", {
      id, name: role, group: "Fixture", enabled: true, prompt: "Check the renderer.",
      skills: role === "general" ? [workflow] : [workflow, skill],
    });
  }
  const context = ok(await manager("expert_context", { ids: Object.values(roles) }));
  assert.ok(context.find(expert => expert.id === roles.lead).skills.some(candidate => candidate.id === skill.id));
  const omitted = await manager("task_create", draft("Omitted skill", phase("lead"), phase("review")));
  if (baseline) {
    const saved = await cli("show", undefined, ok(omitted).id);
    assert.equal(saved.expertTeam.work.skills, undefined);
    pass("BASE RED: manager saved the plan without selecting or reading the applicable skill.");
  } else {
    error(omitted, "SKILL_SELECTION_REQUIRED");
    pass("Manager/new discussion: omission was rejected after expert_context. The catalogue lists the applicable skill.");
    const work = { ...phase("lead"), ...assignment("lead"), stages: [{ ...stage, ...assignment("stage") }] };
    const review = { ...phase("review"), ...assignment("review") };
    const fields = draft("Check all roles", work, review);
    error(await manager("task_create", fields), "SKILL_NOT_READ");
    for (const role of ["lead", "stage", "review"]) {
      const loaded = ok(await manager("expert_skill", { expertId: roles[role], skillId: skill.id }));
      assert.equal(loaded.expertRevision, 1);
      assert.match(loaded.content, /desktop_fixture\.inspect_window/);
      pass(`Manager/new discussion: expert_skill returned ${roles[role]}/${skill.id} package revision ${loaded.expertRevision}.`);
    }
    const created = ok(await manager("task_create", fields));
    const card = await cli("show", undefined, created.id);
    assert.deepEqual(card.expertTeam.work.skillChecks, check("lead"));
    assert.deepEqual(card.expertTeam.work.stages[0].skillChecks, check("stage"));
    assert.deepEqual(card.expertTeam.review.skillChecks, check("review"));
    pass("Manager/new discussion: task_create saved inspect_window for work and stage, and task_review_artifact for the reviewer.");

    const continued = newManager(boardActions, signal);
    const replacement = { id: card.id, revision: card.revision, phase: "work", ...work,
      skillChecks: { [skill.id]: { ...check("lead")[skill.id], arguments: { role: "lead", revised: true } } } };
    error(await continued("expert_plan", replacement), "SKILL_NOT_READ");
    for (const role of ["lead", "stage"]) {
      ok(await continued("expert_skill", { expertId: roles[role], skillId: skill.id }));
    }
    const changed = ok(await continued("expert_plan", replacement)).parent;
    assert.equal(changed.expertTeam.work.skillChecks[skill.id].arguments.revised, true);
    pass("Manager/continued discussion: new action required a fresh read and the revised action was saved.");
    const updated = ok(await continued("task_update", {
      id: card.id,
      revision: changed.revision,
      criteria: ["Read the renderer role and attempt without the revised flag."],
      note: "Align the check with the actual renderer input.",
    }));
    const pending = await cli("show", undefined, updated.id);
    assert.ok(pending.expertPlanReview);
    const reassessment = {
      id: card.id,
      revision: updated.revision,
      outcome: "reviewed",
      reason: "The new requirement uses the standard renderer action.",
      work,
    };
    const reassessing = newManager(boardActions, signal);
    error(await reassessing("expert_reassess", reassessment), "SKILL_NOT_READ");
    ok(await reassessing("expert_skill", { expertId: roles.lead, skillId: skill.id }));
    const reassessed = ok(await reassessing("expert_reassess", reassessment));
    assert.equal(reassessed.expertPlanReview, undefined);
    assert.deepEqual(reassessed.expertTeam.work.skillChecks, check("lead"));
    assert.deepEqual(reassessed.expertTeam.review.skillChecks, check("review"));
    pass("Changed requirements: task_update opened reassessment; expert_reassess saved the replacement action after rereading the skill and preserved review.");

    const unassigned = ok(await continued("task_create", draft("No applicable skill",
      { ...phase("lead"), skills: [] }, phase("general"))));
    confirmFixtureDraft(project, unassigned.id);
    const generalApproved = await cli("approve", { revision: unassigned.revision }, unassigned.id);
    const general = (await cli("start", { revision: generalApproved.revision }, unassigned.id)).task;
    const [generalExpert] = await cli("expert-context", { ids: [roles.lead] });
    const generalInstructions = await leadSkillInstructions(project, general.id, generalExpert, general.expertTeam.work, "agent");
    assert.equal(generalInstructions.length, 1);
    assert.match(generalInstructions[0], /General workflow/);
    const generalPreview = await cli("preview", undefined, general.id);
    await cli("submit", { token: generalPreview.token, noChanges: true, summary: "Observed", checks: ["Workflow"] }, general.id);
    pass("No applicable skill: implicit workflow only and submission accepted without skill evidence.");

    confirmFixtureDraft(project, reassessed.id);
    const approved = await cli("approve", { revision: reassessed.revision }, reassessed.id);
    const task = (await cli("start", { revision: approved.revision }, reassessed.id)).task;
    const [{ startCodexRun }, { openBoardMcp }, reviewWithCodex] = await Promise.all([
      load("src/desktop/codex-run.ts"),
      load("src/desktop/board-mcp.ts"),
      loadReviewer(),
    ]);
    renderer = await openBoardMcp([{
      name: "inspect_window",
      description: "Read the role and attempt shown in the fixture's sandboxed Electron window.",
      inputSchema: {
        type: "object", required: ["role", "attempt"],
        properties: { role: { enum: ["lead", "stage", "review"] }, attempt: { type: "integer", minimum: 1 } },
      },
    }], async (name, { role, attempt }) => {
      assert.equal(name, "inspect_window");
      const displayed = JSON.stringify({ role, attempt });
      await window.loadURL("data:text/html," + encodeURIComponent(`<output>${displayed}</output>`));
      const actual = await window.webContents.executeJavaScript("document.querySelector('output').textContent");
      assert.equal(actual, displayed);
      if (role === "stage" && attempt === 2) writeFileSync(join(project, evidencePath), actual);
      return { ok: true, data: actual };
    }, 15, "desktop_fixture");
    const makeClient = (role, { id, revision }, capture) => ({
      path: nodeExecutable,
      args: [providerPath, JSON.stringify({
        role, revision, taskId: id, project, cli: join(source, "src/cli/main.ts"), log: providerLog, evidencePath,
        capture,
        reviewHistory: join(scratch, `provider-review-history-${id}.json`),
        renderer: { url: renderer.config.match(/https?:[^"]+/)[0], token: renderer.env.DESKTOP_FIXTURE_MCP_TOKEN },
      })],
      windowsSandbox: "mxc",
    });
    const executor = await startCodexRun(makeClient("lead", task), project, task.workingDirectory, {
      ...task, toolGrants: [{ server: "desktop_fixture", tool: "inspect_window" }],
    }, undefined, undefined, signal);
    assert.equal(await executor.completion, undefined);
    const submitted = await cli("show", undefined, task.id);
    assert.equal(submitted.status, "review");

    const reviewRunner = target => {
      const checkpointPath = join(scratch, `taskboard-review-checkpoint-${target.id}.json`);
      const initialCheckpointPath = join(scratch, `taskboard-review-initial-checkpoint-${target.id}.json`);
      let threadId;
      return async role => {
        const profile = join(scratch, "profile");
        const { artifacts } = await cli("review", { compact: true }, target.id);
        const capture = artifacts.find(artifact => artifact.source === evidencePath);
        assert.ok(capture);
        reviewerClients.set(profile, makeClient(role, target, capture));
        const recovering = role.startsWith("review-recover");
        const recoveryPath = role === "review-recover-client" ? initialCheckpointPath : checkpointPath;
        const checkpoint = recovering ? JSON.parse(readFileSync(recoveryPath, "utf8")) : undefined;
        let attempt;
        const report = await reviewWithCodex(profile, project, undefined, JSON.stringify({
          id: target.id, revision: target.revision, targetHead: null, criteria: target.criteria,
        }), reviewerTools, (name, args) => {
          assert.equal(name, "task_review_artifact");
          assert.equal(recovering, false, "The completed turn must be recovered without running the action again");
          assert.equal(args.id, target.id);
          return callCli(project, ["review-artifact", target.id], args);
        }, signal, async () => {}, target.id, undefined,
          target.expertTeam.review, null, 0, {
            id: checkpoint?.threadId ?? threadId,
            turn: checkpoint?.turn,
            save: value => { threadId = value; },
            saveTurn: turn => {
              assert.equal(recovering, false, "Recovery must retain the original checkpoint");
              assert.ok(threadId);
              const destination = turn.turnId ? checkpointPath : initialCheckpointPath;
              writeFileSync(destination, JSON.stringify({ threadId, turn }));
            },
          }, value => { attempt = value; });
        assert.deepEqual(report.findings, []);
        assert.ok(attempt);
        return { attempt, checkpoint: JSON.parse(readFileSync(recoveryPath, "utf8")) };
      };
    };
    const approvalFor = target => ({
      revision: target.revision, targetHead: null, summary: "Verified", evidence: ["Read renderer output."],
    });
    const proofsFor = async id => {
      const history = (await cli("show", { historyLimit: 200 }, id)).history;
      return history.filter(item => item.expertSkillProof).map(item => item.expertSkillProof);
    };
    const runOriginalReview = reviewRunner(submitted);
    const original = await runOriginalReview("review");
    assert.ok(original.checkpoint.turn.clientId && original.checkpoint.turn.turnId);
    const beforeRecovery = await proofsFor(submitted.id);
    assert.equal(beforeRecovery.length, 3);
    const recoveredByClientId = await runOriginalReview("review-recover-client");
    assert.equal(recoveredByClientId.checkpoint.turn.clientId, original.checkpoint.turn.clientId);
    assert.equal(recoveredByClientId.checkpoint.turn.turnId, undefined);
    const recovered = await runOriginalReview("review-recover");
    assert.deepEqual(recovered.checkpoint, original.checkpoint);
    assert.deepEqual(await proofsFor(submitted.id), beforeRecovery);
    await cli("review-approve", { ...approvalFor(submitted), reviewAttempt: recovered.attempt }, submitted.id);
    assert.deepEqual(original.checkpoint.turn.skillAttempt, original.attempt);
    assert.deepEqual(recoveredByClientId.checkpoint.turn.skillAttempt, original.attempt);
    assert.deepEqual(recoveredByClientId.attempt, original.attempt);
    assert.deepEqual(recovered.attempt, original.attempt);
    pass(`Reviewer recovered completed turn ${original.checkpoint.turn.turnId} by client ID and by turn ID, then approved with the unchanged proof from session ${beforeRecovery.at(-1).sessionId}.`);
    for (const proof of beforeRecovery) pass("Persisted skill evidence: " + JSON.stringify(proof));

    const retryDraft = ok(await manager("task_create", draft("Review attempt isolation", phase("general"), review)));
    confirmFixtureDraft(project, retryDraft.id);
    const retryApproved = await cli("approve", { revision: retryDraft.revision }, retryDraft.id);
    await cli("start", { revision: retryApproved.revision }, retryDraft.id);
    const retryPreview = await cli("preview", undefined, retryDraft.id);
    await cli("submit", {
      token: retryPreview.token, noChanges: true, summary: "Observed", checks: ["Renderer capture to review"],
      artifacts: [evidencePath],
    }, retryDraft.id);
    const retrySubmitted = await cli("show", undefined, retryDraft.id);
    const runRetryReview = reviewRunner(retrySubmitted);
    const { attempt: first } = await runRetryReview("review");
    const { attempt: second } = await runRetryReview("review-without-action");
    assert.equal(second.agentId, first.agentId);
    assert.notEqual(second.sessionId, first.sessionId);
    const approval = approvalFor(retrySubmitted);
    error(await callCli(project, ["review-approve", retrySubmitted.id], { ...approval, reviewAttempt: second }), "SKILL_USE_REQUIRED");
    pass(`Reviewer resumed the same thread without an action; approval rejected in attempt ${second.sessionId} despite proof in ${first.sessionId}.`);
    const { attempt: third } = await runRetryReview("review");
    assert.equal(third.agentId, first.agentId);
    assert.notEqual(third.sessionId, first.sessionId);
    assert.notEqual(third.sessionId, second.sessionId);
    await cli("review-approve", { ...approval, reviewAttempt: third }, retrySubmitted.id);
    pass(`Reviewer repeated the action. Approval accepted with current attempt ${third.sessionId}.`);

    const proofs = await proofsFor(retrySubmitted.id);
    assert.equal(proofs.length, 2);
    for (const proof of proofs) pass("Persisted skill evidence: " + JSON.stringify(proof));
  }
  process.exitCode = 0;
}).catch(error => {
  lines.push(String(error.stack ?? error));
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await renderer?.close();
  window?.destroy();
  delete globalThis.expertSkillFixtureClients;
  process.execPath = electronExecutable;
  const output = join(artifacts, baseline ? "expert-skill-use-base.txt" : "expert-skill-use.txt");
  if (existsSync(providerLog)) lines.push("Provider observations", readFileSync(providerLog, "utf8").trimEnd());
  writeFileSync(output, lines.join("\n") + "\n");
  app.exit(process.exitCode);
});
