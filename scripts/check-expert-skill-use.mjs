import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = electronCheck(import.meta.url, "expert-skill-use", 300_000);
const { app, BrowserWindow } = createRequire(import.meta.url)("electron");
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
  "src/cli/expert-team.ts",
  "src/cli/experts.ts",
  "src/cli/main.ts",
  "src/desktop/board-actions.ts",
  "src/desktop/codex-chat.ts",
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
  "Real sandboxed Electron renderer and board runtime. The fixture scripts the model's decisions and reports provider events around a real renderer action.",
  "Exercised production boardActions, callCli, leadSkillInstructions and phaseStageReporter inside Electron. The fixture does not launch a live Codex model or call the startCodexRun/reviewWithCodex entry points.",
  baseline
    ? "Command: node scripts/check-expert-skill-use.mjs --baseline --sources <checkout-of-base> --artifacts .tasks/qa/T-0419"
    : "Command: node scripts/check-expert-skill-use.mjs --artifacts .tasks/qa/T-0419",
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
  content: "# Inspect isolated Electron window\nCall desktop_fixture.inspect_window with your assigned role. Read the displayed role and attempt from the sandboxed window.",
};
const roles = {
  lead: "fixture-lead",
  stage: "fixture-stage",
  review: "fixture-review",
  general: "fixture-general",
};
const check = role => ({ [skill.id]: { server: "desktop_fixture", tool: "inspect_window", arguments: { role } } });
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

function event(reporter, lead, threadId, method, item) {
  reporter.observe({ method: "item/" + method, params: { threadId, item } }, lead);
}

function discoverSpecialist(reporter, lead, child) {
  event(reporter, lead, lead, "completed", {
    type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", receiverThreadIds: [child],
  });
}

function finishSpecialist(reporter, lead, child, outputs) {
  event(reporter, lead, child, "completed", {
    id: randomUUID(), type: "agentMessage", phase: "final_answer", text: JSON.stringify({ outputs }),
  });
  event(reporter, lead, lead, "completed", {
    type: "collabAgentToolCall", tool: "wait", agentsStates: { [child]: { status: "completed" } },
  });
}

function fixtureAction(window, reporter, lead, threadId, role, attempt) {
  const item = {
    id: `${role}-attempt-${attempt}-${randomUUID()}`,
    type: "mcpToolCall",
    server: "desktop_fixture",
    tool: "inspect_window",
    arguments: { role },
  };
  return {
    item,
    start() {
      event(reporter, lead, threadId, "started", { ...item, status: "inProgress" });
    },
    async complete() {
      const displayed = JSON.stringify({ role, attempt });
      await window.loadURL("data:text/html," + encodeURIComponent(`<output>${displayed}</output>`));
      const actual = await window.webContents.executeJavaScript("document.querySelector('output').textContent");
      assert.equal(actual, displayed);
      event(reporter, lead, threadId, "completed", {
        ...item, status: "completed", result: { isError: false, displayed: actual },
      });
      return actual;
    },
  };
}

let window;
const reporters = [];
app.whenReady().then(async () => {
  window = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  const [{ boardActions }, { callCli }, { leadSkillInstructions, phaseStageReporter }, { confirmFixtureDraft }] = await Promise.all([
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
    pass("Manager/new discussion: task_create saved the exact inspect_window action for work, stage and review.");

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
    const { id, revision } = task;
    const [leadExpert] = await cli("expert-context", { ids: [roles.lead] });
    const instructions = await leadSkillInstructions(project, id, leadExpert, task.expertTeam.work, "agent");
    assert.ok(instructions.some(text => /desktop_fixture\.inspect_window/.test(text)));
    const executor = phaseStageReporter(project, "work", id);
    reporters.push(executor);
    const leadId = randomUUID();
    const childId = randomUUID();
    executor.bind(async method => {
      assert.equal(method, "thread/items/list");
      return { data: [], nextCursor: null };
    }, leadId);
    error(await executor.verify({ revision }), "SKILL_USE_REQUIRED");
    const leadAction = fixtureAction(window, executor, leadId, leadId, "lead", 1);
    leadAction.start();
    error(await executor.verify({ revision }), "SKILL_USE_REQUIRED");
    const leadResult = await leadAction.complete();
    const leadProof = ok(await executor.verify({ revision }));
    assert.equal(leadProof.skillItems[skill.id], leadAction.item.id);
    pass(`Executor/1: load only and incomplete action rejected; ${leadResult}; proof ${leadProof.agentId} / ${leadAction.item.id}.`);

    const request = { revision, key: stage.key, state: "running" };
    const opened = ok(await executor.report(request));
    assert.ok(opened.assignedSkills.some(item => item.skillId === skill.id && /inspect_window/.test(item.content)));
    assert.deepEqual(opened.skillChecks, check("stage"));
    discoverSpecialist(executor, leadId, childId);
    let bound = ok(await executor.report({ ...request, agentId: childId }));
    const result = { revision, key: stage.key, state: "done", agentId: childId, result: "Verified", outputs: { displayed: "stage" } };
    error(await executor.report(result), "EXPERT_AGENT_RUNNING");
    const foreign = fixtureAction(window, executor, leadId, leadId, "stage", 1);
    foreign.start();
    await foreign.complete();
    finishSpecialist(executor, leadId, childId, result.outputs);
    error(await executor.report(result), "SKILL_USE_REQUIRED");
    const interrupted = fixtureAction(window, executor, leadId, childId, "stage", 1);
    interrupted.start();
    ok(await executor.report({ ...request, state: "blocked", result: "Repeat the attempt." }));
    bound = ok(await executor.report({ ...request, agentId: childId }));
    await interrupted.complete();
    error(await executor.report(result), "SKILL_USE_REQUIRED");
    const stageAction = fixtureAction(window, executor, leadId, childId, "stage", 2);
    stageAction.start();
    result.outputs.displayed = await stageAction.complete();
    finishSpecialist(executor, leadId, childId, result.outputs);
    ok(await executor.report(result));
    pass(`Specialist/2: running child, foreign agent and attempt 1 rejected; ${result.outputs.displayed}; ${bound.run.agentId} / ${stageAction.item.id}.`);

    const preview = await cli("preview", undefined, id);
    const submitted = await cli("submit", { token: preview.token, noChanges: true, summary: "Observed", checks: ["Renderer responses"] }, id);
    const [reviewExpert] = await cli("expert-context", { ids: [roles.review] });
    const reviewInstructions = await leadSkillInstructions(project, id, reviewExpert, submitted.expertTeam.review, "reviewer");
    assert.ok(reviewInstructions.some(text => /desktop_fixture\.inspect_window/.test(text)));
    const reviewing = phaseStageReporter(project, "review", id, null);
    reporters.push(reviewing);
    const reviewerId = randomUUID();
    reviewing.bind(async () => assert.fail("Unexpected child lookup"), reviewerId);
    error(await reviewing.verify({ revision: submitted.revision }), "SKILL_USE_REQUIRED");
    const reviewerAction = fixtureAction(window, reviewing, reviewerId, reviewerId, "review", 1);
    reviewerAction.start();
    const reviewResult = await reviewerAction.complete();
    const reviewProof = ok(await reviewing.verify({ revision: submitted.revision }));
    assert.equal(reviewProof.skillItems[skill.id], reviewerAction.item.id);
    await cli("review-approve", {
      revision: submitted.revision, targetHead: null, summary: "Verified", evidence: ["Read renderer output."],
    }, id);
    pass(`Reviewer/1: load only rejected; ${reviewResult}; approval accepted with proof ${reviewProof.agentId} / ${reviewerAction.item.id}.`);
    const history = (await cli("show", { historyLimit: 200 }, id)).history;
    const proofs = history.filter(item => item.expertSkillProof).map(item => item.expertSkillProof);
    assert.equal(proofs.length, 3);
    for (const proof of proofs) pass("Persisted skill evidence: " + JSON.stringify(proof));
  }
  process.exitCode = 0;
}).catch(error => {
  lines.push(String(error.stack ?? error));
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  for (const reporter of reporters) reporter.close();
  window?.destroy();
  process.execPath = electronExecutable;
  const output = join(artifacts, baseline ? "expert-skill-use-base.txt" : "expert-skill-use.txt");
  writeFileSync(output, lines.join("\n") + "\n");
  app.exit(process.exitCode);
});
