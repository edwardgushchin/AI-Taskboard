import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { debuglog } from "node:util";

import localization from "./localization.cjs";

const traceRpc = debuglog("taskboard-kimi-acp");

export class KimiRpcRejection extends Error {
  readonly rpcCode?: number;
  readonly dataCode?: unknown;

  constructor(message: string, rpcCode?: number, dataCode?: unknown) {
    super(message);
    if (Number.isSafeInteger(rpcCode)) this.rpcCode = rpcCode;
    if (dataCode !== undefined) this.dataCode = dataCode;
  }
}

export function kimiFiveHourMessage(message: string) {
  return /\byou['’]ve reached your 5-hour usage limit\b/i.test(message);
}

export class KimiQuotaRejection extends KimiRpcRejection {
  readonly code = "KIMI_QUOTA";

  constructor(error: KimiRpcRejection) {
    super(localization.text("limits.kimi.five_hour"), error.rpcCode, error.dataCode);
  }
}

// ACP reports a missing or expired Kimi Code login with authRequired (-32000).
export class KimiAuthRequired extends KimiRpcRejection {}

export class KimiMalformedMessage extends Error {
  constructor(bytes: number) {
    super("Kimi ACP stdout contained invalid JSON (" + bytes + " bytes).");
  }
}

export function isKimiTransportClosed(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "KIMI_PROCESS_CLOSED" || code === "EPIPE";
}

export interface AcpContentBlock {
  type: "text" | "image" | "resource" | "resource_link";
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  blob?: string;
}

export interface AcpToolCall {
  id: string;
  title: string;
  kind: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  args?: unknown;
  locations?: unknown[];
  content?: string;
  rawInput?: unknown;
}

export type AcpSessionUpdate =
  | { sessionUpdate: "agent_message_chunk"; content: { type: "text"; text: string } }
  | { sessionUpdate: "tool_call"; toolCall: AcpToolCall }
  | { sessionUpdate: "tool_call_update"; toolCall: AcpToolCall }
  | { sessionUpdate: "plan"; plan: unknown }
  | { sessionUpdate: "config_option_update"; configId: string; value: unknown }
  | { sessionUpdate: "available_commands_update"; availableCommands: unknown[] }
  | { sessionUpdate: string; [key: string]: unknown };

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

interface PendingReply {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  method: string;
  startedAt: number;
  timeout?: NodeJS.Timeout;
}

export interface AcpRpc {
  request<R>(method: string, params: object, timeoutMs?: number): Promise<R>;
  send(message: object): void;
  fail(error: Error): void;
  close(): void;
  readonly failed: boolean;
}

// Newline-delimited JSON-RPC 2.0 over stdio, matching the Codex App Server transport.
// Unlike codexRpc the server also issues requests to the client
// (session/request_permission), which the caller answers through onRequest.
export function kimiAcp(child: ChildProcess, handlers: {
  onNotification?: (method: string, params: Record<string, unknown>) => void | Promise<void>;
  onRequest?: (method: string, params: Record<string, unknown>) => Promise<object | undefined>;
  onProgress?: (event: "rpc/reply" | "server/request" | "server/reply" | "notification") => void;
} = {}, timeoutMs = 120_000): AcpRpc {
  const reader = createInterface({ input: child.stdout! });
  const pending = new Map<number, PendingReply>();
  let failure: Error | undefined;
  let nextId = 0;
  const send = (message: object) => {
    if (!child.stdin!.writable) return;
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  };
  function fail(error: Error) {
    failure ??= error;
    for (const [id, reply] of pending) {
      if (reply.timeout) clearTimeout(reply.timeout);
      traceRpc("%j", { serverPid: child.pid, id, method: reply.method, outcome: "connection-failed" });
      reply.reject(failure);
    }
    pending.clear();
  }
  let processing = Promise.resolve();
  async function route(line: string) {
    if (failure) return;
    let message: { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown;
      error?: { message?: string; code?: number; data?: { code?: unknown; [key: string]: unknown } | unknown } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      fail(new KimiMalformedMessage(Buffer.byteLength(line)));
      return;
    }
    try {
      if (message.id !== undefined && typeof message.method === "string") {
        // Server -> client request (session/request_permission and friends).
        handlers.onProgress?.("server/request");
        const id = message.id;
        try {
          const result = await handlers.onRequest?.(message.method, message.params ?? {});
          if (result === undefined) {
            send({ id, error: { code: -32601, message: "Method not found." } });
          } else {
            send({ id, result });
          }
        } catch (error) {
          send({ id, error: { code: -32603, message: (error as Error).message || "Request failed." } });
        }
        handlers.onProgress?.("server/reply");
        return;
      }
      if (message.id !== undefined) {
        const id = typeof message.id === "number" ? message.id : Number(message.id);
        const reply = pending.get(id);
        if (!reply) return;
        pending.delete(id);
        if (reply.timeout) clearTimeout(reply.timeout);
        traceRpc("%j", { serverPid: child.pid, id, method: reply.method, outcome: message.error ? "error" : "ok",
          roundTripMs: Math.round(performance.now() - reply.startedAt) });
        handlers.onProgress?.("rpc/reply");
        if (message.error) {
          const code = message.error.code;
          const text = message.error.message || "Kimi rejected " + reply.method + ".";
          reply.reject(code === -32000
            ? new KimiAuthRequired(text, code, (message.error.data as { code?: unknown } | undefined)?.code)
            : new KimiRpcRejection(text, code, (message.error.data as { code?: unknown } | undefined)?.code));
        } else {
          reply.resolve(message.result);
        }
        return;
      }
      if (typeof message.method === "string") {
        handlers.onProgress?.("notification");
        await handlers.onNotification?.(message.method, message.params ?? {});
      }
    } catch (error) {
      fail(error as Error);
    }
  }
  reader.on("line", line => { processing = processing.then(() => route(line)); });
  const closed = () => fail(Object.assign(new Error("The Kimi process closed."), { code: "KIMI_PROCESS_CLOSED" }));
  child.once("close", closed);
  child.once("error", closed);
  child.stdout!.once("error", closed);
  return {
    get failed() { return failure !== undefined; },
    send,
    close() {
      failure ??= new Error("The Kimi session closed.");
      for (const [id, reply] of pending) {
        if (reply.timeout) clearTimeout(reply.timeout);
        reply.reject(failure);
      }
      pending.clear();
    },
    request<R>(method: string, params: object, requestTimeoutMs = timeoutMs): Promise<R> {
      if (failure) return Promise.reject(failure);
      const id = nextId++;
      send({ id, method, params });
      return new Promise<R>((resolve, reject) => {
        const reply: PendingReply = {
          resolve: resolve as (value: unknown) => void, reject, method, startedAt: performance.now(),
          timeout: requestTimeoutMs > 0 ? setTimeout(() => {
            pending.delete(id);
            reject(Object.assign(new Error("Kimi did not respond to " + method + " in time."), { code: "KIMI_RESPONSE_TIMEOUT" }));
          }, requestTimeoutMs) : undefined,
        };
        pending.set(id, reply);
      });
    },
    fail,
  };
}

export interface AcpInitializeResult {
  agentInfo?: { name?: string; version?: string };
  authMethods?: unknown[];
  [key: string]: unknown;
}

export async function acpInitialize(rpc: AcpRpc, name: string, version: string): Promise<AcpInitializeResult> {
  const result = await rpc.request<AcpInitializeResult>("initialize", {
    protocolVersion: 1,
    clientCapabilities: { session: { notifications: true } },
    clientInfo: { name, version },
  });
  return result;
}

export async function acpAuthenticate(rpc: AcpRpc): Promise<void> {
  await rpc.request("authenticate", { methodId: "login" });
}

export interface AcpMcpServerConfig {
  type?: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

function acpServers(servers: Record<string, AcpMcpServerConfig>) {
  return Object.entries(servers).map(([name, { headers, ...config }]) => ({
    name,
    ...config,
    ...(headers && { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) }),
  }));
}

export interface AcpNewSessionResult {
  sessionId: string;
  configOptions?: { id: string; currentValue?: unknown; options?: { value: unknown; name?: unknown }[] }[];
  modes?: { modeId: string; name?: string }[];
}

export async function acpNewSession(rpc: AcpRpc, cwd: string,
  mcpServers: Record<string, AcpMcpServerConfig> = {}): Promise<AcpNewSessionResult> {
  const result = await rpc.request<AcpNewSessionResult>("session/new", {
    cwd,
    mcpServers: acpServers(mcpServers),
  });
  if (!result || typeof result.sessionId !== "string" || !result.sessionId) {
    throw new KimiRpcRejection("Kimi did not return a session ID for session/new.");
  }
  return result;
}

export async function acpLoadSession(rpc: AcpRpc, sessionId: string, cwd: string,
  mcpServers: Record<string, AcpMcpServerConfig> = {}) {
  return rpc.request<Pick<AcpNewSessionResult, "configOptions">>("session/load", {
    sessionId,
    cwd,
    mcpServers: acpServers(mcpServers),
  });
}

export async function acpResumeSession(rpc: AcpRpc, sessionId: string): Promise<void> {
  await rpc.request("session/resume", { sessionId });
}

export async function acpCloseSession(rpc: AcpRpc, sessionId: string): Promise<void> {
  await rpc.request("session/close", { sessionId }, 10_000).catch(() => {});
}

export async function acpSetMode(rpc: AcpRpc, sessionId: string, modeId: string): Promise<void> {
  await rpc.request("session/set_mode", { sessionId, modeId });
}

export async function acpSetModel(rpc: AcpRpc, sessionId: string, model: string): Promise<void> {
  await rpc.request("session/set_model", { sessionId, modelId: model });
}

export async function acpSetConfigOption(rpc: AcpRpc, sessionId: string, configId: string, value: string): Promise<void> {
  await rpc.request("session/set_config_option", { sessionId, configId, value });
}

export type AcpStopReason = "end_turn" | "max_tokens" | "refusal" | "cancelled" | string;

export async function acpPrompt(rpc: AcpRpc, sessionId: string, text: string | AcpContentBlock[],
  timeoutMs = 0): Promise<{ stopReason?: AcpStopReason }> {
  const contentBlocks = typeof text === "string" ? [{ type: "text" as const, text }] : text;
  try {
    return await rpc.request<{ stopReason?: AcpStopReason }>("session/prompt", { sessionId, prompt: contentBlocks }, timeoutMs);
  } catch (error) {
    if (error instanceof KimiRpcRejection && !(error instanceof KimiAuthRequired) && kimiFiveHourMessage(error.message)) {
      throw new KimiQuotaRejection(error);
    }
    throw error;
  }
}

export async function acpCancel(rpc: AcpRpc, sessionId: string): Promise<void> {
  await rpc.request("session/cancel", { sessionId }, 10_000).catch(() => {});
}

// Picks the option that approves the request when one is present.
export function approvePermissionOptions(options: AcpPermissionOption[]): { outcome: "selected"; optionId: string } | { outcome: "cancelled" } {
  const allow = options.find(option => /^(allow|approve)/i.test(option.optionId) || /allow|approve/i.test(option.kind ?? ""));
  if (allow) return { outcome: "selected", optionId: allow.optionId };
  if (options.length) return { outcome: "selected", optionId: options[0].optionId };
  return { outcome: "cancelled" };
}
