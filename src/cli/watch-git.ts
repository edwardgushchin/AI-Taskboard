import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitEnvironment, type GitResult } from "./git.ts";

const execute = promisify(execFile);

export type WatchGitRunner = (cwd: string, args: string[]) => Promise<GitResult>;

const readOnlyGit = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };

export function startWatchGit(cwd: string, args: string[], overrides: NodeJS.ProcessEnv = readOnlyGit, signal?: AbortSignal) {
  const command = execute("git", args, {
    cwd,
    env: { ...gitEnvironment(), ...overrides },
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    signal,
  });
  const result = command.then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error: unknown) => {
    const failure = error as { code?: unknown; stdout: string; stderr: string };
    if (typeof failure.code !== "number") throw error;
    return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
  });
  return { child: command.child, result };
}
