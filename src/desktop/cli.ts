import { spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { ensureCliSnapshot, snapshotFailure } from "./cli-snapshot.ts";

export const entry = fileURLToPath(new URL("../cli/main.ts", import.meta.url));
export const bundled = join(process.resourcesPath ?? dirname(process.execPath), "bin", process.platform === "win32" ? "ai-taskboard.exe" : "ai-taskboard");

export interface CliError {
  code: string;
  message: string;
  details?: unknown;
}

export type CliReply<T = unknown> = { ok: true; data: T } | { ok: false; error: CliError };

export function cliFailure(code: string, message: string): Extract<CliReply, { ok: false }> {
  return { ok: false, error: { code, message } };
}

export function cliSpawnFailure(operation: string, phase: "spawn" | "error", cause: unknown): CliError {
  const error = cause as NodeJS.ErrnoException | undefined;
  const code = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(error.code) ? error.code : undefined;
  return {
    code: "CLI_UNAVAILABLE",
    message: "Could not start the CLI for " + operation + (code ? " (" + code + ")." : "."),
    details: {
      operation, phase, platform: process.platform, runtime: existsSync(bundled) ? "bundled" : "source",
      code, errno: typeof error?.errno === "number" ? error.errno : undefined,
      syscall: error?.syscall?.split(" ")[0] === "spawn" ? "spawn" : undefined,
    },
  };
}

function cliChild(project: string, args: string[], onError: (error: Error) => void, input?: unknown, deadline?: number): ChildProcess {
  const packaged = existsSync(bundled);
  const command = packaged ? bundled : process.execPath;
  const prefix = packaged ? [] : ["--disable-warning=ExperimentalWarning", entry];
  const payload = input === undefined ? undefined : JSON.stringify(input);
  const child = spawn(command, [...prefix, "--project", project, "--json", ...args, ...(input === undefined ? [] : ["--stdin"])], {
    cwd: project,
    env: {
      ...process.env,
      ...(!packaged && { ELECTRON_RUN_AS_NODE: "1" }),
      AI_TASKBOARD_ACCEPT_PROGRESS: args[0] === "accept" ? "1" : undefined,
      AI_TASKBOARD_LOCK_DEADLINE: deadline?.toString(),
    },
    windowsHide: true,
    stdio: "pipe",
  });
  // EMFILE and ENFILE can return a child before its pipes have been created.
  child.once("error", onError);
  child.stdin?.on("error", () => {
    // The child may exit before reading stdin. Its own error is reported by the caller.
  });
  child.stdin?.end(payload);
  return child;
}

// Both the manager tools and the desktop scheduler use the same CLI bridge.
export const acceptanceActivity = {
  has(project: string, id: string) {
    return pendingAcceptances.has(project + "\0" + id);
  },
  phase(project: string, id: string) {
    return acceptancePhases.get(project + "\0" + id);
  },
  changed: undefined as ((project: string, id: string, active: boolean) => void) | undefined,
};

const acceptancePhases = new Map<string, "checking" | "merging">();
const pendingAcceptances = new Map<string, number>();

// Only contended submissions reserve a turn. Ordinary checks can overlap merges.
type Target = string | Promise<string | undefined>;
type Turn = { target: Target; done: Promise<void> };
const targetTurns = new Map<string, Set<Turn>>();

export async function withTargetTurn<T>(project: string, target: Target, run: () => Promise<T>): Promise<T> {
  const turns = targetTurns.get(project) ?? new Set<Turn>();
  targetTurns.set(project, turns);
  // Reserve the position before waiting for an acceptance's branch lookup.
  const earlier = [...turns];
  const { promise, resolve } = Promise.withResolvers<void>();
  const turn = { target, done: promise };
  turns.add(turn);
  try {
    const branch = await target;
    for (const prior of earlier) {
      if (branch && branch === await prior.target) {
        await prior.done;
      }
    }
    return await run();
  } finally {
    resolve();
    turns.delete(turn);
    if (!turns.size) {
      targetTurns.delete(project);
    }
  }
}

export async function duringAcceptance<T>(project: string, id: string, run: () => Promise<T>): Promise<T> {
  const key = project + "\0" + id;
  const previous = pendingAcceptances.get(key) ?? 0;
  pendingAcceptances.set(key, previous + 1);
  try {
    if (!previous) acceptanceActivity.changed?.(project, id, true);
    if (targetTurns.has(project)) {
      const target = callCli<{ git?: { target: string } }>(project, ["show", id, "--compact"])
        .then(card => card.ok ? card.data.git?.target : undefined);
      return await withTargetTurn(project, target, run);
    }
    return await run();
  } finally {
    const remaining = pendingAcceptances.get(key)! - 1;
    if (remaining) pendingAcceptances.set(key, remaining);
    else {
      pendingAcceptances.delete(key);
      acceptancePhases.delete(key);
      acceptanceActivity.changed?.(project, id, false);
    }
  }
}

export async function callCli<T>(project: string, args: string[], input?: unknown,
  { retryBusy = true }: { retryBusy?: boolean } = {}): Promise<CliReply<T>> {
  const fields = input as Record<string, unknown> | undefined;
  if (args[0] === "accept" && args[1] && !fields?.cancelPending && !fields?.cancelRepair &&
      !fields?.pauseRepairForQuota && !fields?.repairFailure) {
    return duringAcceptance(project, args[1], () => runCli<T>(project, args, input, retryBusy));
  }
  return runCli<T>(project, args, input, retryBusy);
}

type BoardRequest = { active?: (project: string) => boolean };
const boardRequest = new AsyncLocalStorage<BoardRequest>();

export function withBoardRequest<T>(active: NonNullable<BoardRequest["active"]>, handle: () => T) {
  const request: BoardRequest = { active };
  return boardRequest.run(request, async () => {
    try { return await handle(); }
    finally {
      // Detached work must neither retain the sender nor inherit interactive retries.
      request.active = undefined;
    }
  });
}

// Only retry the lock-taking step, never the IPC handler or its earlier effects.
export async function waitForBoard<T>(project: string, step: () => T | Promise<T>,
  busy: (value: T) => boolean = () => false, deadline = Infinity): Promise<T> {
  const request = boardRequest.getStore();
  for (let delay = 150; ; delay = Math.min(delay * 2, 2000)) {
    let value: T;
    try {
      value = await step();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "BOARD_BUSY" || !request?.active?.(project) ||
          Date.now() >= deadline) throw error;
      await wait(Math.min(delay, deadline - Date.now()));
      if (!request.active?.(project) || Date.now() >= deadline) throw error;
      continue;
    }
    if (!busy(value) || !request?.active?.(project) || Date.now() >= deadline) return value;
    await wait(Math.min(delay, deadline - Date.now()));
    if (!request.active?.(project) || Date.now() >= deadline) return value;
  }
}

async function runCli<T>(project: string, args: string[], input: unknown, retryBusy: boolean): Promise<CliReply<T>> {
  const interactive = boardRequest.getStore()?.active;
  let deadline: number | undefined;
  if (interactive && args[0] === "approve") {
    deadline = Date.now() + 15_000;
  } else if (interactive && args[0] === "show" && !retryBusy) {
    // A failed details worker falls back to one CLI read with the same lock budget.
    deadline = Date.now() + 1000;
  }
  const run = () => callCliOnce<T>(project, args, input, deadline);
  const busy = (result: CliReply<T>) => !result.ok && result.error.code === "BOARD_BUSY";
  if (!retryBusy) return run();
  if (interactive) return waitForBoard(project, run, busy, deadline);
  const result = await run();
  return busy(result) ? run() : result;
}

async function callCliOnce<T>(project: string, args: string[], input?: unknown, deadline?: number): Promise<CliReply<T>> {
  try {
    const check = ensureCliSnapshot();
    if (check) await check;
  } catch (error) {
    return cliFailure("CLI_UNAVAILABLE", args[0] + " · " + snapshotFailure(error));
  }
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = cliChild(project, args, error => {
        resolve({ ok: false, error: cliSpawnFailure(args[0], "error", error) });
      }, input, deadline);
    } catch (error) {
      resolve({ ok: false, error: cliSpawnFailure(args[0], "spawn", error) });
      return;
    }
    child.stdout?.setEncoding("utf8");
    let diagnostic = "";
    const acceptance = args[0] === "accept" && args[1];
    let tail = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (acceptance) {
        const lines = (tail + chunk).split("\n");
        tail = lines.pop()!.slice(-32);
        for (const line of lines) {
          if (line === "accept:checking" || line === "accept:merging") {
            acceptancePhases.set(project + "\0" + acceptance, line === "accept:checking" ? "checking" : "merging");
            acceptanceActivity.changed?.(project, acceptance, true);
          }
        }
      }
      if (diagnostic.length < 4096) diagnostic += chunk.slice(0, 4096 - diagnostic.length);
    });
    // Opening a board needs the compact snapshot, which the CLI writes as one
    // JSON line. Process or pipe cleanup can take longer than building it.
    const compactList = args.length === 2 && args[0] === "list" && args[1] === "--compact";
    let output = "";
    let replied = false;
    function acceptReply(text: string) {
      try {
        const reply: CliReply<T> = JSON.parse(text);
        replied = true;
        output = "";
        resolve(reply);
      } catch {
        // The process close handler reports a missing or invalid reply.
      }
    }
    child.stdout?.on("data", (chunk: string) => {
      if (replied) return;
      output += chunk;
      if (compactList && chunk.includes("\n")) {
        acceptReply(output.slice(0, output.indexOf("\n")));
      }
    });
    child.once("close", (exitCode, signal) => {
      if (!replied) acceptReply(output);
      if (!replied) {
        const missing = diagnostic.match(/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/);
        const file = diagnostic.match(/Cannot find module ['"][^'"\r\n]*[\\/]([\w.-]+)['"]/);
        const message = missing ? "CLI dependency unavailable (" + missing[0] + "): " + (file?.[1] ?? "unknown module")
          : "The CLI returned no result.";
        resolve({ ok: false, error: { code: "CLI_UNAVAILABLE", message,
          details: { operation: args[0], phase: "reply", exitCode, signal } } });
      }
    });
  });
}
