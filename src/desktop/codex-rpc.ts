import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { debuglog } from "node:util";

let onQuotaExceeded: (() => void) | undefined;
export const dailyBudgetInterruption = new Error("Board Codex budget exhausted");

export function watchCodexQuotaExceeded(listener: () => void) {
  onQuotaExceeded = listener;
}

const traceRpc = debuglog("taskboard-rpc");

interface PendingReply {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  method: string;
  startedAt: number;
}

export interface RpcMessage {
  id?: number | string;
  method?: string;
  result?: unknown;
  error?: { message?: string };
  params?: unknown;
}

export class CodexRpcRejection extends Error {}

export class CodexProviderOverload extends CodexRpcRejection {
  readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

export function codexOverload(value: unknown) {
  type Details = { codexErrorInfo?: unknown; retryAfterMs?: unknown };
  const error = value as (Details & { message?: unknown; data?: Details }) | undefined;
  if ((error?.codexErrorInfo ?? error?.data?.codexErrorInfo) !== "serverOverloaded") return;
  const delay = error?.retryAfterMs ?? error?.data?.retryAfterMs;
  const retryAfterMs = typeof delay === "number" && Number.isSafeInteger(delay) && delay >= 0 && delay <= 2_147_483_647
    ? delay : undefined;
  return new CodexProviderOverload(typeof error?.message === "string" ? error.message : "Codex reported model overload.", retryAfterMs);
}

export class CodexMalformedMessage extends Error {
  constructor(bytes: number) {
    super("Codex App Server stdout contained invalid JSON (" + bytes + " bytes).");
  }
}

export class CodexQuotaExceeded extends CodexRpcRejection {}

export function isCodexQuotaError(value: unknown) {
  const error = value as { codexErrorInfo?: unknown; data?: { codexErrorInfo?: unknown } } | undefined;
  return (error?.codexErrorInfo ?? error?.data?.codexErrorInfo) === "usageLimitExceeded";
}

export interface AgentControl {
  steer(text: string, images: string[], clientUserMessageId?: string): Promise<void>;
  interrupt(): Promise<void>;
}

export function stopCodexProcess(child: ChildProcess) {
  let stopping: Promise<void> | undefined;
  const running = () => child.pid && child.exitCode === null && child.signalCode === null;
  return () => stopping ??= new Promise<void>(resolve => {
    if (!running()) { resolve(); return; }
    const finish = () => {
      if (running()) child.kill();
      resolve();
    };
    if (process.platform !== "win32") { finish(); return; }
    // Resolve the descendants before ending the App Server and losing its tree.
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    execFile(taskkill, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 }, finish);
  });
}

// One reader routes responses by id, so steering never competes with the turn monitor.
export function codexRpc(child: ChildProcess,
  onNotification: (message: RpcMessage) => void | Promise<void>,
  onRequest?: (message: RpcMessage) => Promise<object | undefined>,
  onProgress?: (event: "rpc/reply" | "tool/request" | "tool/reply") => void) {
  const reader = createInterface({ input: child.stdout! });
  const pending = new Map<number, PendingReply>();
  let serverRequests = 0;
  const notifications: RpcMessage[] = [];
  let waiting: (() => void) | undefined;
  let failure: Error | undefined;
  let nextId = 0;
  const send = (message: object) => child.stdin!.write(JSON.stringify(message) + "\n");
  function publish(message: RpcMessage) {
    if (failure) return;
    notifications.push(message);
    waiting?.();
    waiting = undefined;
  }
  function logReply(id: number, reply: PendingReply, outcome: string, receivedAt = performance.now()) {
    if (!traceRpc.enabled) return;
    traceRpc("%j", { at: new Date().toISOString(), serverPid: child.pid, id, method: reply.method, outcome,
      roundTripMs: Math.round(receivedAt - reply.startedAt), dispatchQueueMs: Math.round(performance.now() - receivedAt) });
  }
  function fail(error: Error) {
    failure ??= error;
    for (const [id, reply] of pending) {
      logReply(id, reply, "connection-failed");
      reply.reject(failure);
    }
    pending.clear();
    waiting?.();
    waiting = undefined;
  }
  let processing = Promise.resolve();
  async function route(line: string, receivedAt: number) {
    if (failure) return;
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      const bytes = Buffer.byteLength(line);
      // The frame may contain credentials or agent data.
      traceRpc("%j", { serverPid: child.pid, outcome: "malformed-json", bytes });
      fail(new CodexMalformedMessage(bytes));
      return;
    }
    try {
      const notification = message.params as { error?: unknown; turn?: { error?: unknown } } | undefined;
      const quotaExceeded = isCodexQuotaError(message.error ?? (message.method === "error" ? notification?.error :
        message.method === "turn/completed" ? notification?.turn?.error : undefined));
      if (!message.method && typeof message.id === "number") {
        const reply = pending.get(message.id);
        pending.delete(message.id);
        if (reply) {
          logReply(message.id, reply, message.error ? "error" : "ok", receivedAt);
          onProgress?.("rpc/reply");
        }
        if (message.error) {
          const Rejection = quotaExceeded ? CodexQuotaExceeded : CodexRpcRejection;
          reply?.reject(codexOverload(message.error) ?? new Rejection(message.error.message ?? "Codex rejected the request."));
        }
        else reply?.resolve(message.result);
        // The quota listener may synchronously abort the connection. Keep this reply authoritative.
        if (quotaExceeded) onQuotaExceeded?.();
        return;
      }
      if (quotaExceeded) onQuotaExceeded?.();
      if (message.method && message.id !== undefined) {
        serverRequests++;
        onProgress?.("tool/request");
        void Promise.resolve().then(() => onRequest?.(message)).then(result => {
          if (!failure) send(result ? { id: message.id, result } :
            { id: message.id, error: { code: -32601, message: "Unsupported request in this task session." } });
        }).catch(error => {
          if (!failure) send({ id: message.id, error: { code: -32603, message: String(error) } });
        }).finally(() => {
          serverRequests--;
          if (!failure) onProgress?.("tool/reply");
        });
      } else if (message.method) {
        await onNotification(message);
        publish(message);
      }
    } catch (error) { fail(error as Error); }
  }
  reader.on("line", line => {
    const receivedAt = traceRpc.enabled ? performance.now() : 0;
    processing = processing.then(() => route(line, receivedAt));
  });
  reader.once("close", () => { void processing.then(() => fail(new Error("The Codex process closed."))); });
  child.once("error", fail);
  child.stdin!.on("error", fail);
  return {
    send,
    publish,
    fail,
    drain: () => processing,
    get failed() { return Boolean(failure); },
    get pendingMethod() { return pending.values().next().value?.method; },
    get waitingForServerRequest() { return serverRequests > 0; },
    close: () => {
      fail(new Error("The Codex session ended."));
      reader.close();
      // A descendant can keep the App Server's output handles open after it exits.
      child.stdout?.destroy();
      child.stderr?.destroy();
    },
    request<R>(method: string, params: object): Promise<R> {
      if (failure) return Promise.reject(failure);
      const id = nextId++;
      return new Promise<R>((resolve, reject) => {
        pending.set(id, { resolve: value => resolve(value as R), reject, method, startedAt: traceRpc.enabled ? performance.now() : 0 });
        try { send({ id, method, params }); } catch (error) { fail(error as Error); }
      });
    },
    async receive() {
      while (!notifications.length && !failure) await new Promise<void>(resolve => { waiting = resolve; });
      if (notifications.length) return notifications.shift()!;
      throw failure;
    },
  };
}

export function turnControl(request: <R>(method: string, params: object) => Promise<R>,
  threadId: string, turnId: string, inlineImages = false): AgentControl {
  return {
    async steer(text, images, clientUserMessageId) {
      await request("turn/steer", { threadId, expectedTurnId: turnId,
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
        input: [{ type: "text", text, text_elements: [] }, ...images.map(path =>
          inlineImages ? { type: "image", url: path } : { type: "localImage", path })] });
    },
    async interrupt() { await request("turn/interrupt", { threadId, turnId }); },
  };
}
