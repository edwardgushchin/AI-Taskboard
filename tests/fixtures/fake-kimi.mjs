// Fake `kimi` executable for tests.
//   node fake-kimi.mjs --version   -> prints a version line
//   node fake-kimi.mjs acp         -> speaks ACP JSON-RPC over stdio
// Scenarios through FAKE_KIMI_SCENARIO: "ok" (default), "auth-required", "cancel".
// With FAKE_KIMI_DUMP set, received launch metadata, prompt/mcpServers and the
// board MCP tool list are written to that file as JSON.
import { Agent, request } from "node:http";

const scenario = process.env.FAKE_KIMI_SCENARIO ?? "ok";
const dumpPath = process.env.FAKE_KIMI_DUMP;

if (process.argv.includes("--version")) {
  console.log("kimi-cli 1.2.3");
  process.exit(0);
}
if (!process.argv.includes("acp")) process.exit(2);

const SESSION_ID = "session_88100be7-395e-4b68-af24-945251d92c20";
const received = { prompt: undefined, mcpServers: undefined, toolNames: undefined, api: undefined, sessionLoads: [] };
let promptReply;
const pendingPrompts = [];
let nextId = 1;

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

function readMcpServers(params) {
  return (params.mcpServers ?? []).map(server => ({
    ...server,
    headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
  }));
}

async function probeBoardTools(server) {
  if (!server?.url) {
    return;
  }
  // Consecutive fetch calls can open a second socket before the first becomes idle.
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  async function discover(method, params) {
    const id = nextId++;
    const headers = { "Content-Type": "application/json", ...server.headers };
    try {
      const response = await new Promise((resolve, reject) => {
        const req = request(server.url, { method: "POST", headers, agent }, resolve);
        req.on("error", reject);
        req.end(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
      let body = "";
      response.setEncoding("utf8");
      for await (const chunk of response) {
        body += chunk;
      }
      if (response.statusCode !== 200) {
        throw new Error(`HTTP ${response.statusCode}`);
      }
      const reply = JSON.parse(body);
      if (reply.id !== id || reply.error || !reply.result) {
        throw new Error("invalid MCP reply");
      }
      return reply.result;
    } catch (error) {
      throw new Error(`MCP ${method}: ${error.code ?? error.message}`);
    }
  }
  try {
    await discover("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "fake-kimi", version: "1.2.3" },
    });
    const listed = await discover("tools/list", {});
    received.toolNames = listed.tools.map(tool => tool.name);
  } finally {
    agent.destroy();
  }
}

async function finishPrompt(id, params) {
  if (scenario === "hung-command" || scenario === "missing-command") {
    const { spawn } = await import("node:child_process");
    const { renameSync, writeFileSync } = await import("node:fs");
    const executable = scenario === "missing-command" ? dumpPath + ".missing.exe" : process.execPath;
    const command = spawn(executable, ["-e", "setTimeout(() => {}, 45000)"], {
      windowsHide: true,
      stdio: "inherit",
    });
    function report(error) {
      const result = { parent: process.pid, command: command.pid, url: received.mcpServers[0].url, error };
      writeFileSync(dumpPath + ".tmp", JSON.stringify(result));
      renameSync(dumpPath + ".tmp", dumpPath);
    }
    command.once("spawn", () => report());
    command.once("error", error => report(error.message));
    return;
  }
  if (scenario === "cancel") {
    promptReply = () => send({ id, result: { stopReason: "cancelled" } });
    return;
  }
  if (received.toolNames === undefined) await probeBoardTools(received.mcpServers?.[0]);
  if (scenario === "review-skills") {
    const server = received.mcpServers[0];
    received.results = [];
    for (const call of JSON.parse(process.env.FAKE_REVIEW_CALLS)) {
      const response = await fetch(server.url, {
        method: "POST", headers: { "Content-Type": "application/json", ...server.headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: call }),
      });
      const reply = JSON.parse((await response.json()).result.content[0].text);
      received.results.push(reply.ok ? "ok" : reply.error.code);
    }
  }
  if (scenario === "worklog") {
    const server = received.mcpServers[0];
    const name = received.toolNames.find(tool => tool === "worklog_record");
    if (!name || !received.prompt.includes("mcp__" + server.name + "__" + name)) {
      throw Error("Worklog discovery failed");
    }
    const entry = { title: "Kimi recorded the result", timeline: [{ time: null, items: ["Checked the result."] }] };
    for (const field of ["context", "changes", "decisions", "checks", "next_steps"]) {
      entry[field] = ["Fixture result."];
    }
    const response = await fetch(server.url, {
      method: "POST", headers: { "Content-Type": "application/json", ...server.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call",
        params: { name, arguments: { language: "en", entries: [entry] } } }),
    });
    const receipt = JSON.parse((await response.json()).result.content[0].text);
    if (!receipt.data?.recorded || receipt.data.staged !== false) throw Error("Worklog write failed");
  }
  if (scenario === "editing") {
    const { editDocument } = await import("./editing-session.mjs");
    await editDocument(received.prompt, process.cwd(), received.mcpServers[0]);
  }
  const chunk = (text, messageId) => send({
    method: "session/update",
    params: {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } },
    },
  });
  if (scenario === "review") {
    chunk("Checking the diff");
  }
  send({ method: "session/update", params: { sessionId: params.sessionId,
    update: { sessionUpdate: "tool_call", toolCall: { id: "call-1", title: "npm test", kind: "command", status: "in_progress" } } } });
  send({ method: "session/update", params: { sessionId: params.sessionId,
    update: { sessionUpdate: "tool_call_update", toolCall: { id: "call-1", title: "npm test", kind: "command", status: "completed", content: "tests passed" } } } });
  let text = scenario === "discussion"
    ? JSON.stringify({ text: "Ответ", awaitingAnswer: false, awaitingOwnerAnswer: false, dialogueAudience: "owner" })
    : "Готово: " + (received.toolNames?.join(",") ?? "no-tools");
  if (scenario === "review-skills" && received.prompt.includes('"reportCorrection"')) {
    text = JSON.stringify({ summary: "Checked", evidence: ["Result added"], findings: [], needsHuman: false });
  }
  if (scenario === "no-worklog" || scenario === "write-failure") {
    const { submitWithWorklogFailure } = await import("./worklog-submission.mjs");
    const { url, headers } = received.mcpServers[0];
    text = await submitWithWorklogFailure(process.cwd(), url, headers, scenario);
  }
  if (scenario === "review") {
    const report = JSON.stringify({ summary: "Checked", findings: ["Fix"], evidence: [null], needsHuman: false });
    const messageId = received.sessionLoads.length ? "final" : undefined;
    if (messageId) {
      chunk("Preparing report", "progress");
    }
    chunk(report.slice(0, 10), messageId);
    chunk(report.slice(10), messageId);
  } else {
    chunk(text);
  }
  send({ id, result: { stopReason: "end_turn" } });
  if (dumpPath) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(dumpPath, JSON.stringify(received, null, 2));
  }
}

const catalogOptions = () => [
  { id: "model", currentValue: "kimi-code/k3.1-pro", options: [{ value: "kimi-code/k3.1-pro", name: "K3.1 Pro" }] },
  { id: "thinking", currentValue: "high", options: [{ value: "low" }, { value: "high" }, { value: "max" }] },
];

const handlers = {
  initialize: params => ({ protocolVersion: params.protocolVersion, agentInfo: { name: "Kimi Code CLI", version: "1.2.3" },
    authMethods: [{ type: "terminal" }], agentCapabilities: { promptCapabilities: { image: true, audio: false, embeddedContext: false } } }),
  authenticate: () => {
    if (scenario === "auth-required") {
      return { error: { code: -32000, message: "authRequired", data: { code: "authRequired" } } };
    }
    return {};
  },
  "session/new": async params => {
    received.api = {
      model: process.env.KIMI_MODEL_NAME,
      providerType: process.env.KIMI_MODEL_PROVIDER_TYPE,
      baseUrl: process.env.KIMI_MODEL_BASE_URL,
      hasKey: Boolean(process.env.KIMI_MODEL_API_KEY),
    };
    received.mcpServers = readMcpServers(params);
    if (scenario !== "missing-mcp") {
      try {
        await probeBoardTools(received.mcpServers[0]);
      } catch (error) {
        return { error: { code: -32603, message: error.message } };
      }
    }
    return { sessionId: SESSION_ID, configOptions: catalogOptions(), modes: [{ modeId: "auto", name: "Auto" }, { modeId: "yolo", name: "YOLO" }] };
  },
  "session/set_mode": () => ({}),
  "session/set_config_option": params => {
    received.effort = params.value;
    if (params.value === "missing-effort") {
      return { error: { code: -32602, message: "unsupported thinking level" } };
    }
    return {};
  },
  "session/set_model": params => {
    received.model = params.modelId;
    if (params.modelId === "missing-model") return { error: { code: -32602, message: "unknown model alias", data: { code: "unknownModel" } } };
    send({ method: "session/update", params: { sessionId: SESSION_ID, update: { sessionUpdate: "config_option_update", configOptions: catalogOptions() } } });
    return {};
  },
  "session/prompt": (params, id) => {
    received.prompt = params.prompt?.map(block => block.text).join("\n");
    if (received.prompt === "/mcp") {
      const tools = received.toolNames.filter(name => scenario !== "missing-submit" || name !== "task_record_result");
      const text = `MCP servers (2):\n- other (http): connected, 1 tools\n- ai_taskboard (http): connected, ${tools.length} tools`;
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        },
      });
      return { stopReason: "end_turn" };
    }
    if (scenario === "quota" || scenario === "ordinary-error") {
      const message = scenario === "quota"
        ? "You've reached your 5-hour usage limit. Upgrade at https://kimi.com/billing"
        : "Insufficient permissions for file 429.txt";
      return { error: { code: -32603, message } };
    }
    pendingPrompts.push(id);
    void finishPrompt(id, params);
    return undefined;
  },
  "session/cancel": () => {
    for (const id of pendingPrompts.splice(0)) promptReply?.(id);
    return {};
  },
  "session/close": () => ({}),
  "session/delete": () => ({}),
  "session/load": params => {
    received.sessionLoads.push({ sessionId: params.sessionId, cwd: params.cwd });
    received.mcpServers = readMcpServers(params);
    return {};
  },
  "session/resume": () => ({}),
};

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); }
    catch { send({ id: null, error: { code: -32700, message: "parse error" } }); continue; }
    if (message.id === undefined || message.method === undefined) continue;
    const handled = handlers[message.method];
    if (!handled) {
      send({ id: message.id, error: { code: -32601, message: "Method not found." } });
      continue;
    }
    Promise.resolve(handled(message.params ?? {}, message.id)).then(result => {
      if (result?.error) send({ id: message.id, error: result.error });
      else if (result !== undefined) send({ id: message.id, result });
    });
  }
});
process.stdin.on("end", () => process.exit(0));
