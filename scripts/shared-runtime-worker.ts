import type { EventEmitter } from "node:events";

type Message = Record<string, unknown>;
type ExitSignal = NodeJS.Signals | null;

interface WorkerChild extends EventEmitter {
  stdout: EventEmitter | null;
  stderr: EventEmitter | null;
  exitCode: number | null;
  signalCode: ExitSignal;
  send(message: Message, callback: (error: Error | null) => void): unknown;
}

interface WorkerReply {
  sequence?: number;
  error?: string;
  data?: unknown;
  spawnProvider?: number;
  pids?: number[];
}

interface Waiter {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout: NodeJS.Timeout;
}

export function connectSharedRuntimeWorker(
  child: WorkerChild,
  onMessage: (reply: WorkerReply) => Message | void = () => {},
) {
  const { stdout, stderr } = child;
  let logs = "";
  let sequence = 0;
  let failure: Error | undefined;
  const pending = new Map<number, Waiter>();

  function diagnostic(message: string, code = child.exitCode, signal = child.signalCode, cause?: Error) {
    if (code != null) message += ` (exit code ${code})`;
    if (signal != null) message += ` (signal ${signal})`;
    return new Error(`${message}\n${logs}`, { cause });
  }

  function settle(id: number, error?: Error, value?: unknown) {
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    clearTimeout(waiter.timeout);
    if (error) {
      waiter.reject(error);
    } else {
      waiter.resolve(value);
    }
  }

  function fail(error: Error) {
    if (failure) return;
    failure = error;
    child.off("message", receive);
    for (const id of pending.keys()) settle(id, failure);
  }

  function send(message: Message, onError: (error: Error) => void) {
    try {
      child.send(message, error => {
        if (error) onError(error);
      });
    } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  function receive(reply: WorkerReply) {
    const response = onMessage(reply);
    if (response !== undefined) {
      send(response, error => fail(sendError(error)));
      return;
    }
    if (reply.sequence !== undefined) {
      const error = reply.error ? new Error(`${reply.error}\n${logs}`) : undefined;
      settle(reply.sequence, error, reply.data);
    }
  }

  function appendOutput(data: Buffer | string) {
    logs += data;
  }

  function sendError(error: Error) {
    return diagnostic(`Worker IPC send failed: ${error.message}`, undefined, undefined, error);
  }

  function onError(error: Error) {
    fail(diagnostic(`Worker process error: ${error.message}`, undefined, undefined, error));
  }

  function onExit(code: number | null, signal: ExitSignal) {
    fail(diagnostic("Worker exited", code, signal));
  }

  function onDisconnect() {
    fail(diagnostic("Worker IPC disconnected"));
  }

  const closed = new Promise<[number | null, ExitSignal]>(resolve => {
    child.once("close", (code, signal) => {
      onExit(code, signal);
      child.off("error", onError);
      child.off("exit", onExit);
      child.off("disconnect", onDisconnect);
      stdout?.off("data", appendOutput);
      stderr?.off("data", appendOutput);
      resolve([code, signal]);
    });
  });

  stdout?.on("data", appendOutput);
  stderr?.on("data", appendOutput);
  child.on("message", receive);
  child.on("error", onError);
  child.once("exit", onExit);
  child.once("disconnect", onDisconnect);

  function ask(command: Message & { action: string }, timeoutMs = 35_000): Promise<unknown> {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(() => {
        settle(id, new Error(`Worker timed out: ${JSON.stringify(command)}\n${logs}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timeout });
      send({ ...command, sequence: id }, error => settle(id, sendError(error)));
    });
  }

  return {
    child,
    ask,
    closed,
    get logs() {
      return logs;
    },
  };
}
