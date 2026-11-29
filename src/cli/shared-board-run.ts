import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TaskboardError } from "./model.ts";
import { sha256, writeAtomic } from "./storage.ts";
import { sharedBoardRequest } from "./shared-board.ts";

const identifier = /^[a-z0-9_-]{1,64}$/i;

interface LocalRun {
  run: string;
  project: string;
  fence?: number;
  revision: number;
  phase: "start" | "working" | "finished";
}

function objectReply(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TaskboardError("SERVER_UNAVAILABLE", "The server returned an unexpected response.");
  }
  return value as Record<string, unknown>;
}

function responseNumber(value: unknown) {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new TaskboardError("SERVER_UNAVAILABLE", "The server returned an invalid revision or lease.");
  }
  return Number(value);
}

function isTransient(error: unknown) {
  return error instanceof TaskboardError && (error.code === "SERVER_UNAVAILABLE" ||
    error.code === "SERVER_REJECTED" && (error.details as { status?: number })?.status === 503);
}

function leaseConflict(error: unknown) {
  return error instanceof TaskboardError && error.code === "SERVER_REJECTED" &&
    (error.details as { reason?: string })?.reason === "expired or fenced";
}

export async function runSharedCard(project: string, board: string, input: Record<string, unknown>) {
  const { id, executable, args, revision, item, autoFence, resumeLocal } = input;
  if (!identifier.test(board) || typeof id !== "string" || !identifier.test(id) ||
      !Number.isSafeInteger(revision) || Number(revision) < 1 ||
      typeof executable !== "string" || !isAbsolute(executable) ||
      !Array.isArray(args) || !args.every(arg => typeof arg === "string" && !arg.includes("\0")) ||
      (resumeLocal !== undefined && typeof resumeLocal !== "boolean") ||
      ((item !== undefined || autoFence !== undefined) &&
        (typeof item !== "string" || !identifier.test(item) || !Number.isSafeInteger(autoFence) || Number(autoFence) < 1))) {
    throw new TaskboardError("INVALID_INPUT", "Provide a card ID, revision, absolute executable path and an array of arguments.");
  }
  const worktree = realpathSync(project);
  const program = realpathSync(executable);
  if (!statSync(worktree).isDirectory() || !statSync(program).isFile()) {
    throw new TaskboardError("INVALID_INPUT", "Choose a local working directory and an executable file.");
  }
  const base = `boards/${board}`;
  const overview = objectReply(await sharedBoardRequest(base + "/overview", {}));
  const actor = objectReply(overview.actor);
  const stateRoot = join(process.env.LOCALAPPDATA ?? homedir(), ".ai-taskboard", "shared-executions");
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const origin = new URL(process.env.AI_TASKBOARD_SERVER_URL!).origin;
  const name = sha256(Buffer.from(JSON.stringify([origin, board, actor.user, actor.client, id])));
  const statePath = join(stateRoot, name + ".json");
  const guard = statePath + ".active";
  try {
    writeFileSync(guard, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new TaskboardError("EXECUTION_ALREADY_LOCAL", "A local worker already owns this card or needs recovery.");
  }
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    let state: LocalRun;
    try {
      state = JSON.parse(readFileSync(statePath, "utf8")) as LocalRun;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      state = { run: randomUUID(), project: worktree, revision: Number(revision), phase: "start" };
    }
    if (state.project !== worktree) {
      throw new TaskboardError("EXECUTION_DIRECTORY_CHANGED", "Continue from the original local working directory.");
    }
    const save = () => writeAtomic(statePath, JSON.stringify(state));
    save();
    const request = (action: string, details: Record<string, unknown> = {}) =>
      sharedBoardRequest(base + "/tasks/" + action, { id, run: state.run, ...details }, shutdown.signal);
    const resume = async () => {
      const lease = objectReply(await request("resume"));
      state.fence = responseNumber(lease.fence);
      save();
    };
    if (state.phase === "start") {
      const started = objectReply(await sharedBoardRequest(
        item === undefined ? base + "/tasks/start" : base + "/auto/start",
        { id, run: state.run, revision, ...(item === undefined ? {} : { item, fence: autoFence }) },
        shutdown.signal,
      ));
      state.fence = responseNumber(started.fence);
      state.revision = responseNumber(started.revision);
      state.phase = "working";
      save();
    } else if (state.phase === "working") {
      if (!resumeLocal) {
        throw new TaskboardError("EXECUTION_INTERRUPTED",
          "Check whether the previous local process stopped, then retry with resumeLocal: true.");
      }
      try {
        await request("renew", { fence: state.fence });
      } catch (error) {
        if (!leaseConflict(error)) throw error;
        await resume();
      }
    }
    if (state.phase === "working") {
      const env = { ...process.env };
      delete env.AI_TASKBOARD_SERVER_KEY;
      delete env.AI_TASKBOARD_SERVER_URL;
      env.AI_TASKBOARD_EXECUTION_CARD = id;
      env.AI_TASKBOARD_EXECUTION_BOARD = board;
      const worker = spawn(program, args, {
        cwd: worktree, env, signal: shutdown.signal, stdio: ["ignore", process.stderr, process.stderr],
      });
      let exit: { code: number | null } | undefined;
      const workerClosed = new AbortController();
      const complete = new Promise<void>(resolve => {
        worker.once("error", () => { exit = { code: null }; });
        worker.once("close", code => {
          exit ??= { code };
          workerClosed.abort();
          resolve();
        });
      });
      try {
        while (!exit) {
          try {
            await delay(2500, undefined, { signal: AbortSignal.any([shutdown.signal, workerClosed.signal]) });
          } catch (error) {
            if (!workerClosed.signal.aborted) throw error;
          }
          if (exit) break;
          if (item !== undefined) {
            try {
              await sharedBoardRequest(base + "/auto/renew", { fence: autoFence }, shutdown.signal);
            } catch (error) {
              if (!leaseConflict(error) && !isTransient(error)) throw error;
            }
          }
          try {
            await request("renew", { fence: state.fence });
          } catch (error) {
            if (leaseConflict(error)) {
              try {
                await resume();
              } catch (recovery) {
                if (!isTransient(recovery)) throw recovery;
              }
            } else if (!isTransient(error)) {
              throw error;
            }
          }
        }
      } finally {
        if (!workerClosed.signal.aborted) {
          shutdown.abort();
          await complete;
        }
      }
      if (exit?.code !== 0) {
        throw new TaskboardError("LOCAL_EXECUTION_FAILED", "The worker did not finish successfully.", { exit: exit?.code });
      }
      state.phase = "finished";
      save();
    }
    for (;;) {
      try {
        const receipt = await request("finish", {
          revision: state.revision,
          fence: state.fence,
          result: { summary: "The local executor reported successful completion." },
        });
        rmSync(statePath);
        return receipt;
      } catch (error) {
        if (leaseConflict(error)) {
          try {
            await resume();
            continue;
          } catch (recovery) {
            if (!isTransient(recovery)) throw recovery;
          }
        } else if (!isTransient(error)) {
          throw error;
        }
        await delay(2500, undefined, { signal: shutdown.signal });
      }
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    rmSync(guard);
  }
}

export async function drainSharedQueue(project: string, board: string, input: Record<string, unknown>) {
  if (!identifier.test(board)) {
    throw new TaskboardError("INVALID_INPUT", "Provide the shared board ID.");
  }
  const base = `boards/${board}`;
  const completed: string[] = [];
  for (;;) {
    const overview = objectReply(await sharedBoardRequest(base + "/overview", {}));
    const actor = objectReply(overview.actor);
    const lease = overview.automation ? objectReply(overview.automation) : undefined;
    if (lease && (lease.user !== actor.user || lease.client !== actor.client)) {
      if (completed.length) return { completed };
      throw new TaskboardError("AUTOMATION_OWNED", "Another client owns this board's automatic queue.");
    }
    const cards = await sharedBoardRequest(base + "/snapshot", {}) as Array<Record<string, unknown>>;
    const queue = overview.queue as Array<Record<string, unknown>>;
    let candidate;
    for (const row of queue) {
      if (row.state !== "pending") continue;
      const card = cards.find(card => card.id === row.task_id && card.revision === row.task_revision &&
        card.state === "ready" && card.assignee === actor.user);
      if (card) {
        candidate = { card, item: row.item };
        break;
      }
    }
    if (!candidate) return { completed };
    const permission = lease ?? objectReply(await sharedBoardRequest(base + "/auto/acquire", {}));
    await runSharedCard(project, board, {
      executable: input.executable,
      args: input.args,
      id: candidate.card.id,
      revision: candidate.card.revision,
      item: candidate.item,
      autoFence: permission.fence,
    });
    if (typeof candidate.item === "string") completed.push(candidate.item);
  }
}
