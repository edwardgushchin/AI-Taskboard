import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const [fixtureJson, ...flags] = process.argv.slice(2);
const fixture = JSON.parse(fixtureJson);
const { role, revision, taskId, project, cli, renderer, log, evidencePath, capture, reviewHistory } = fixture;
const skillId = "inspect-window";
const childId = randomUUID();
const turnId = randomUUID();
const childItems = new Map();
const callbacks = new Map();
const send = value => console.log(JSON.stringify(value));
let threadId = randomUUID();
let requestId = 0;
let instructions;

function record(message) {
  appendFileSync(log, message + "\n");
}

function event(method, item, agent = threadId) {
  if (agent === childId && item.id) {
    const captured = childItems.get(item.id) ?? {};
    captured.item = item;
    if (method === "started") captured.startedAtMs = Date.now();
    else captured.completedAtMs = Date.now();
    childItems.set(item.id, captured);
  }
  send({ method: "item/" + method, params: { threadId: agent, turnId, item } });
}

function endpoint() {
  const config = flags.find(value => value.includes("AI_TASKBOARD_MCP_TOKEN"));
  const url = config?.match(/https?:[^"]+/)?.[0];
  assert.ok(url, "Codex must receive the board's MCP endpoint");
  assert.equal(new URL(url).hostname, "127.0.0.1");
  return { url, token: process.env.AI_TASKBOARD_MCP_TOKEN };
}

async function mcp(server, method, params = {}) {
  const response = await fetch(server.url, {
    method: "POST",
    headers: { authorization: "Bearer " + server.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
  });
  assert.equal(response.status, 200);
  const message = await response.json();
  assert.ok(message.result, JSON.stringify(message.error));
  return message.result;
}

async function board(tool, args, expectedError) {
  const result = await mcp(endpoint(), "tools/call", { name: tool, arguments: args });
  const reply = JSON.parse(result.content[0].text);
  if (expectedError) assert.equal(reply.error?.code, expectedError, JSON.stringify(reply));
  else assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
}

function action(role, attempt, agent = threadId) {
  const item = {
    id: `${role}-attempt-${attempt}-${randomUUID()}`,
    type: "mcpToolCall",
    server: "desktop_fixture",
    tool: "inspect_window",
    arguments: { role },
  };
  return {
    id: item.id,
    async start() {
      event("started", { ...item, status: "inProgress" }, agent);
      await delay(30);
    },
    async complete() {
      const result = await mcp(renderer, "tools/call", {
        name: item.tool,
        arguments: { role, attempt },
      });
      const reply = JSON.parse(result.content[0].text);
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.deepEqual(JSON.parse(reply.data), { role, attempt });
      event("completed", { ...item, status: "completed", result }, agent);
      await delay(30);
      return reply.data;
    },
  };
}

function collaboration(tool, fields) {
  event("completed", {
    id: randomUUID(), type: "collabAgentToolCall", tool, status: "completed", ...fields,
  });
}

function finishSpecialist(outputs) {
  event("completed", {
    id: randomUUID(), type: "agentMessage", phase: "final_answer", text: JSON.stringify({ outputs }),
  }, childId);
  collaboration("wait", { agentsStates: { [childId]: { status: "completed" } } });
}

async function runExecutor() {
  await board("expert_verify_skills", { revision }, "SKILL_USE_REQUIRED");
  const lead = action("lead", 1);
  await lead.start();
  await board("expert_verify_skills", { revision }, "SKILL_USE_REQUIRED");
  const leadResult = await lead.complete();
  const leadProof = await board("expert_verify_skills", { revision });
  assert.equal(leadProof.agentId, threadId);
  assert.equal(leadProof.skillItems[skillId], lead.id);
  record(`Executor/1 through startCodexRun: load only and incomplete action rejected; ${leadResult}; proof ${threadId} / ${lead.id}.`);

  const request = { revision, key: "inspect", state: "running" };
  const opened = await board("expert_stage", request);
  assert.ok(opened.assignedSkills.some(item => item.skillId === skillId && /inspect_window/.test(item.content)));
  assert.deepEqual(opened.skillChecks[skillId].arguments, { role: "stage" });
  collaboration("spawnAgent", { receiverThreadIds: [childId] });
  await board("expert_stage", { ...request, agentId: childId });
  const result = {
    revision, key: "inspect", state: "done", agentId: childId, result: "Verified", outputs: { displayed: "Missing" },
  };
  await board("expert_stage", result, "EXPERT_AGENT_RUNNING");
  const foreign = action("stage", 1);
  await foreign.start();
  await foreign.complete();
  finishSpecialist(result.outputs);
  await board("expert_stage", result, "SKILL_USE_REQUIRED");

  collaboration("followupTask", { receiverThreadIds: [childId] });
  const interrupted = action("stage", 1, childId);
  await interrupted.start();
  await board("expert_stage", { ...request, state: "blocked", result: "Repeat the attempt." });
  const bound = await board("expert_stage", { ...request, agentId: childId });
  assert.equal(bound.run.agentId, childId);
  await interrupted.complete();
  finishSpecialist(result.outputs);
  await board("expert_stage", result, "SKILL_USE_REQUIRED");

  collaboration("followupTask", { receiverThreadIds: [childId] });
  const current = action("stage", 2, childId);
  await current.start();
  result.outputs.displayed = await current.complete();
  finishSpecialist(result.outputs);
  await board("expert_stage", result);
  record(`Specialist/2 through startCodexRun: running child, foreign agent and attempt 1 rejected; ${result.outputs.displayed}; ${childId} / ${current.id}.`);

  const preview = spawnSync(process.execPath, [cli, "--project", project, "--json", "preview", taskId], {
    cwd: project, encoding: "utf8", windowsHide: true,
  });
  assert.equal(preview.status, 0, preview.stderr || preview.stdout);
  const { token } = JSON.parse(preview.stdout).data;
  await board("task_record_result", { action: "submit", input: {
    token, noChanges: true, summary: "Observed", checks: ["Renderer responses"],
    artifacts: [evidencePath],
  } });
}

async function runReviewer(clientUserMessageId) {
  assert.ok(clientUserMessageId, "The application must assign a client ID to the checkpointed reviewer turn");
  await board("expert_verify_skills", { revision }, "SKILL_USE_REQUIRED");
  if (role === "review") {
    const item = {
      id: "review-" + randomUUID(), type: "dynamicToolCall", tool: "task_review_artifact",
      arguments: { id: taskId, revision, source: capture.source, sha256: capture.sha256, format: "text" },
    };
    event("started", { ...item, status: "inProgress" });
    const result = await new Promise((resolve, reject) => {
      const id = "tool-" + item.id;
      callbacks.set(id, { resolve, reject });
      send({ jsonrpc: "2.0", id, method: "item/tool/call", params: {
        threadId, turnId, callId: item.id, tool: item.tool, arguments: item.arguments,
      } });
    });
    assert.equal(result.success, true, JSON.stringify(result));
    const saved = JSON.parse(result.contentItems[0].text).data;
    const displayed = '{"role":"stage","attempt":2}';
    assert.equal(saved.text, displayed);
    assert.equal(saved.sha256, createHash("sha256").update(displayed).digest("hex"));
    event("completed", { ...item, status: "completed", success: true });
    await delay(30);
    const proof = await board("expert_verify_skills", { revision });
    assert.equal(proof.agentId, threadId);
    assert.equal(proof.skillItems[skillId], item.id);
    record(`Reviewer through reviewWithCodex: load only rejected; task_review_artifact matched the saved renderer capture ${saved.sha256}; proof ${threadId} / ${item.id}.`);
  } else {
    record(`Reviewer through reviewWithCodex did not perform the action; thread ${threadId}.`);
  }
  const answer = {
    id: randomUUID(), type: "agentMessage", phase: "final_answer", text: JSON.stringify({
      summary: "Verified",
      findings: [],
      evidence: ["Read renderer output."],
      needsHuman: false,
      verifyRisk: false,
      ownerQuestion: null,
    }),
  };
  event("completed", answer);
  writeFileSync(reviewHistory, JSON.stringify({
    threadId, id: turnId, status: "completed", completedAt: Date.now() / 1000, itemsView: "full",
    items: [{ type: "userMessage", clientId: clientUserMessageId }, answer],
  }));
}

async function reply({ id, method, params }) {
  if (id === undefined) return;
  let result = {};
  if (method === "command/exec") {
    const [exe, ...args] = params.command;
    const run = spawnSync(exe, args, {
      cwd: params.cwd, env: { ...process.env, ...params.env }, encoding: "utf8", windowsHide: true,
    });
    result = { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
  } else if (method === "experimentalFeature/list") {
    result = { data: [{ name: "multi_agent", enabled: true }], nextCursor: null };
  } else if (method === "config/read") {
    result = { config: { mcp_servers: {
      ai_taskboard: { url: "http://127.0.0.1/mcp" },
      desktop_fixture: { url: renderer.url },
    } } };
  } else if (method === "model/list") {
    result = { data: [], nextCursor: null };
  } else if (method === "thread/start" || method === "thread/resume") {
    instructions = params.developerInstructions;
    threadId = params.threadId ?? threadId;
    assert.match(instructions, /Loaded board skill inspect-window/);
    assert.match(instructions, /desktop_fixture\.inspect_window/);
    assert.ok(instructions.includes(role.startsWith("review") ? "fixture-review" : "fixture-lead"));
    record(`${role}: ${method} delivered the exact loaded procedure to thread ${threadId} in provider process ${process.pid}.`);
    result = {
      thread: { id: threadId },
      approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer,
      activePermissionProfile: { id: params.permissions },
    };
  } else if (method === "mcpServerStatus/list") {
    const { tools } = await mcp(endpoint(), "tools/list");
    const desktop = await mcp(renderer, "tools/list");
    result = {
      data: [
        { name: "ai_taskboard", tools: Object.fromEntries(tools.map(tool => [tool.name, tool])) },
        { name: "desktop_fixture", tools: Object.fromEntries(desktop.tools.map(tool => [tool.name, tool])) },
      ],
      nextCursor: null,
    };
  } else if (method === "thread/items/list") {
    assert.equal(params.threadId, childId);
    result = { data: [...childItems.values()].reverse(), nextCursor: null };
  } else if (method === "thread/turns/list") {
    assert.match(role, /^review-recover/);
    assert.equal(params.threadId, threadId);
    assert.equal(params.itemsView, "full");
    const saved = JSON.parse(readFileSync(reviewHistory, "utf8"));
    assert.equal(saved.threadId, threadId);
    record(`${role}: thread/turns/list returned completed turn ${saved.id} in provider process ${process.pid}.`);
    result = { data: [saved], nextCursor: null };
  } else if (method === "turn/start") {
    assert.ok(!role.startsWith("review-recover"), "A completed checkpoint must be recovered without starting a turn");
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    if (role === "lead") await runExecutor();
    else await runReviewer(params.clientUserMessageId);
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    return;
  }
  send({ id, result });
}

createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  const callback = callbacks.get(message.id);
  if (callback && message.method === undefined) {
    callbacks.delete(message.id);
    if (message.error) callback.reject(new Error(message.error.message));
    else callback.resolve(message.result);
    return;
  }
  void reply(message).catch(error => {
    record(String(error.stack ?? error));
    send({ method: "turn/completed", params: { threadId, turn: {
      id: turnId, status: "failed", error: { message: String(error.message) },
    } } });
    process.exitCode = 1;
    process.stdin.destroy();
  });
});
