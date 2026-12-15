import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { ensureCliSnapshot } from "./cli-snapshot.ts";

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

function cliChild(project: string, args: string[], onError: (error: Error) => void, input?: unknown): ChildProcess {
  const packaged = existsSync(bundled);
  const command = packaged ? bundled : process.execPath;
  const prefix = packaged ? [] : ["--disable-warning=ExperimentalWarning", entry];
  const payload = input === undefined ? undefined : JSON.stringify(input);
  const child = spawn(command, [...prefix, "--project", project, "--json", ...args, ...(input === undefined ? [] : ["--stdin"])], {
    cwd: project,
    env: packaged ? process.env : { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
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

export async function callCli<T>(project: string, args: string[], input?: unknown,
  { retryBusy = true }: { retryBusy?: boolean } = {}): Promise<CliReply<T>> {
  const result = await callCliOnce<T>(project, args, input);
  // BOARD_BUSY is returned before the CLI starts the operation.
  return retryBusy && !result.ok && result.error.code === "BOARD_BUSY" ? callCliOnce<T>(project, args, input) : result;
}

async function callCliOnce<T>(project: string, args: string[], input?: unknown): Promise<CliReply<T>> {
  try {
    const check = ensureCliSnapshot();
    if (check) await check;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return cliFailure("CLI_UNAVAILABLE", "Cannot verify the running CLI version. " + reason);
  }
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = cliChild(project, args, error => {
        resolve({ ok: false, error: cliSpawnFailure(args[0], "error", error) });
      }, input);
    } catch (error) {
      resolve({ ok: false, error: cliSpawnFailure(args[0], "spawn", error) });
      return;
    }
    child.stdout?.setEncoding("utf8");
    let diagnostic = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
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
