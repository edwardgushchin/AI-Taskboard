// Fake `kimi` executable for tests.
//   node fake-kimi.mjs --version   -> prints a version line
//   node fake-kimi.mjs acp         -> speaks ACP JSON-RPC over stdio
// Scenarios through FAKE_KIMI_SCENARIO: "ok" (default), "auth-required", "cancel".
// With FAKE_KIMI_DUMP set, received prompt/mcpServers and the board MCP tool list
// are written to that file as JSON.
const scenario = process.env.FAKE_KIMI_SCENARIO ?? "ok";
const dumpPath = process.env.FAKE_KIMI_DUMP;

if (process.argv.includes("--version")) {
  console.log("kimi-cli 1.2.3");
  process.exit(0);
}
if (!process.argv.includes("acp")) process.exit(2);

const SESSION_ID = "01ABCDEFGHJKMNPQRSTVWXYZ01";
const received = { prompt: undefined, mcpServers: undefined, toolNames: undefined };
let promptReply;
const pendingPrompts = [];
let nextId = 1;

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

async function probeBoardTools(server) {
  if (!server?.url) return;
  try {
    const headers = { "Content-Type": "application/json", ...(server.headers ?? {}) };
    const init = await fetch(server.url, { method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake-kimi", version: "1.2.3" } } }) });
    await init.text();
    const listed = await fetch(server.url, { method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/list", params: {} }) });
    const body = JSON.parse(await listed.text());
    received.toolNames = (body.result?.tools ?? []).map(tool => tool.name);
  } catch {
    received.toolNames = ["probe-failed"];
  }
}

async function finishPrompt(id, params) {
  if (scenario === "cancel") {
    promptReply = () => send({ id, result: { stopReason: "cancelled" } });
    return;
  }
  if (received.toolNames === undefined) await probeBoardTools(received.mcpServers?.[0]);
  send({ method: "session/update", params: { sessionId: params.sessionId,
    update: { sessionUpdate: "tool_call", toolCall: { id: "call-1", title: "npm test", kind: "command", status: "in_progress" } } } });
  send({ method: "session/update", params: { sessionId: params.sessionId,
    update: { sessionUpdate: "tool_call_update", toolCall: { id: "call-1", title: "npm test", kind: "command", status: "completed", content: "tests passed" } } } });
  send({ method: "session/update", params: { sessionId: params.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Готово: " + (received.toolNames?.join(",") ?? "no-tools") } } } });
  send({ id, result: { stopReason: "end_turn" } });
  if (dumpPath) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(dumpPath, JSON.stringify(received, null, 2));
  }
}

const handlers = {
  initialize: params => ({ protocolVersion: params.protocolVersion, agentInfo: { name: "Kimi Code CLI", version: "1.2.3" },
    authMethods: [{ type: "terminal" }], agentCapabilities: { promptCapabilities: { image: true, audio: false, embeddedContext: false } } }),
  authenticate: () => {
    if (scenario === "auth-required") {
      return { error: { code: -32000, message: "authRequired", data: { code: "authRequired" } } };
    }
    return {};
  },
  "session/new": params => {
    received.mcpServers = params.mcpServers ?? [];
    void probeBoardTools(received.mcpServers[0]);
    return { sessionId: SESSION_ID, configOptions: [], modes: [{ modeId: "auto", name: "Auto" }, { modeId: "yolo", name: "YOLO" }] };
  },
  "session/set_mode": () => ({}),
  "session/set_model": params => {
    if (params.model === "missing-model") return { error: { code: -32602, message: "unknown model alias", data: { code: "unknownModel" } } };
    return {};
  },
  "session/prompt": (params, id) => {
    received.prompt = params.contentBlocks?.map(block => block.text).join("\n");
    pendingPrompts.push(id);
    void finishPrompt(id, params);
    return undefined;
  },
  "session/cancel": () => {
    for (const id of pendingPrompts.splice(0)) promptReply?.(id);
    return {};
  },
  "session/close": () => ({}),
  "session/load": () => ({}),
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
    const result = handled(message.params ?? {}, message.id);
    if (result?.error) send({ id: message.id, error: result.error });
    else if (result !== undefined) send({ id: message.id, result });
  }
});
process.stdin.on("end", () => process.exit(0));
