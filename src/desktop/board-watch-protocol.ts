import type { MessagePort } from "node:worker_threads";
import type { RuntimeEntry } from "./board-runtime.ts";
import type { GitResult } from "../cli/git.ts";

export const boardWatchRetryMs = 1500;
export const boardWatchHandoffMs = 15_000;

export type BoardWatchRequest =
  | { action: "subscribe"; id: number; project: string; profile?: string; preparing?: boolean }
  | { action: "unsubscribe"; id: number };

export type BoardWatchUpdate =
  | { replace: true }
  | { id: number; snapshot?: string }
  | { id: number; runtime: RuntimeEntry[] };

export type BoardWatchWorkerUpdate =
  | { snapshot: string; startupFailed?: boolean }
  | { runtime: RuntimeEntry[] }
  | { git: number; cwd: string; args: string[] }
  | { git: MessagePort; cwd: string; args: string[]; wake: Int32Array; overrides: NodeJS.ProcessEnv };

export type BoardWatchGitResult =
  | { result: GitResult }
  | { error: Pick<NodeJS.ErrnoException, "message" | "code" | "errno" | "syscall"> };

export type BoardWatchGitReply = BoardWatchGitResult & { git: number };
