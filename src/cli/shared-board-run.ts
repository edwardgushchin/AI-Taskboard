import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TaskboardError } from "./model.ts";
import { sha256, withRuntimeLock, writeAtomic } from "./storage.ts";
import { sharedBoardRequest } from "./shared-board.ts";

const identifier = /^[a-z0-9_-]{1,64}$/i;

interface LocalRun {
  run: string;
  project: string;
  fence?: number;
  revision: number;
  phase: "start" | "launching" | "working" | "finished";
  workerPid?: number;
  automation?: { item: string; fence: number };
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

function automationConflict(error: unknown) {
  return error instanceof TaskboardError && error.code === "SERVER_REJECTED" &&
    (error.details as { reason?: string })?.reason === "automation ownership changed";
}

function processExists(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function claimController(root: string, guard: string) {
  withRuntimeLock(root, () => {
    let saved: string | undefined;
    try {
      saved = readFileSync(guard, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (saved !== undefined && (!/^[1-9][0-9]*$/.test(saved) || processExists(Number(saved)))) {
      throw new TaskboardError("EXECUTION_ALREADY_LOCAL", "The existing local controller is still active or cannot be identified.");
    }
    writeAtomic(guard, String(process.pid));
  });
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
  claimController(stateRoot, guard);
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
    if (state.phase === "launching") {
      throw new TaskboardError("EXECUTION_LAUNCH_UNKNOWN",
        "The controller stopped during local launch. The previous worker outcome is unknown. Resolve the card on the server without restarting this execution.");
    }
    if (typeof item === "string" && (!state.automation || state.automation.item === item)) {
      state.automation = { item, fence: Number(autoFence) };
    } else if (item !== undefined) {
      throw new TaskboardError("INVALID_INPUT", "Continue with the original automatic queue item.");
    }
    const finishedRetry = state.phase === "finished";
    const save = () => writeAtomic(statePath, JSON.stringify(state));
    save();
    const request = (action: string, details: Record<string, unknown> = {}) =>
      sharedBoardRequest(base + "/tasks/" + action, { id, run: state.run, ...details }, shutdown.signal);
    const resume = async () => {
      const lease = objectReply(await request("resume"));
      state.fence = responseNumber(lease.fence);
      save();
    };
    const renewAutomation = async (mode: "running" | "rebind" | "starting" = "running") => {
      const automation = state.automation;
      if (!automation) return;
      try {
        await sharedBoardRequest(base + "/auto/renew", { fence: automation.fence }, shutdown.signal);
        if (mode === "rebind") {
          await sharedBoardRequest(base + "/auto/resume", {
            id, item: automation.item, run: state.run, fence: automation.fence,
          }, shutdown.signal);
        }
        return;
      } catch (error) {
        if (!leaseConflict(error)) throw error;
      }
      const current = objectReply(await sharedBoardRequest(base + "/overview", {}, shutdown.signal));
      const lease = current.automation ? objectReply(current.automation) : undefined;
      if (lease && (lease.user !== actor.user || lease.client !== actor.client ||
                    lease.fence !== automation.fence + 1)) {
        throw new TaskboardError("AUTOMATION_OWNED", "This execution is still tied to its original client. Automatic mode belongs to another client.");
      }
      const permission = lease ?? objectReply(await sharedBoardRequest(base + "/auto/acquire", {
        expectedFence: automation.fence,
      }, shutdown.signal));
      const fence = responseNumber(permission.fence);
      if (mode !== "starting") {
        await sharedBoardRequest(base + "/auto/resume", {
          id, item: automation.item, run: state.run, fence,
        }, shutdown.signal);
      }
      automation.fence = fence;
      save();
    };
    if (state.phase === "start") {
      for (;;) {
        const automation = state.automation;
        try {
          const started = objectReply(await sharedBoardRequest(
            automation ? base + "/auto/start" : base + "/tasks/start",
            { id, run: state.run, revision, ...(automation ? { item: automation.item, fence: automation.fence } : {}) },
            shutdown.signal,
          ));
          state.fence = responseNumber(started.fence);
          state.revision = responseNumber(started.revision);
          state.phase = "working";
          save();
          break;
        } catch (error) {
          if (automation && leaseConflict(error)) {
            try {
              await renewAutomation("starting");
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
    } else if (state.phase === "working") {
      if (state.workerPid !== undefined && processExists(state.workerPid)) {
        throw new TaskboardError("EXECUTION_ALREADY_LOCAL", "The previous local worker is still running.");
      }
      if (!resumeLocal) {
        throw new TaskboardError("EXECUTION_INTERRUPTED",
          "Check whether the previous local process stopped, then retry with resumeLocal: true.");
      }
      await renewAutomation();
      try {
        await request("renew", { fence: state.fence });
      } catch (error) {
        if (!leaseConflict(error)) throw error;
        await resume();
      }
      state.phase = "working";
    }
    if (state.phase === "working") {
      const env = { ...process.env };
      delete env.AI_TASKBOARD_SERVER_KEY;
      delete env.AI_TASKBOARD_SERVER_URL;
      env.AI_TASKBOARD_EXECUTION_CARD = id;
      env.AI_TASKBOARD_EXECUTION_BOARD = board;
      state.phase = "launching";
      delete state.workerPid;
      save();
      const worker = spawn(program, args, {
        cwd: worktree, env, signal: shutdown.signal, stdio: ["ignore", process.stderr, process.stderr],
      });
      let exit: { code: number | null; saveError?: unknown } | undefined;
      const workerClosed = new AbortController();
      const complete = new Promise<void>(resolve => {
        worker.once("error", () => { exit = { code: null }; });
        worker.once("close", code => {
          exit ??= { code };
          delete state.workerPid;
          state.phase = exit.code === 0 ? "finished" : "working";
          try {
            save();
          } catch (error) {
            exit.saveError = error;
          }
          workerClosed.abort();
          resolve();
        });
      });
      try {
        state.phase = "working";
        state.workerPid = worker.pid;
        save();
        while (!exit) {
          try {
            await delay(2500, undefined, { signal: AbortSignal.any([shutdown.signal, workerClosed.signal]) });
          } catch (error) {
            if (!workerClosed.signal.aborted) throw error;
          }
          if (exit) break;
          try {
            await renewAutomation();
          } catch (error) {
            if (!isTransient(error) && !leaseConflict(error) && !automationConflict(error) &&
                !(error instanceof TaskboardError && error.code === "AUTOMATION_OWNED")) {
              throw error;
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
      if (exit?.saveError !== undefined) throw exit.saveError;
      if (exit?.code !== 0) {
        throw new TaskboardError("LOCAL_EXECUTION_FAILED", "The worker did not finish successfully.", { exit: exit?.code });
      }
    }
    const finishRevision = finishedRetry ? Math.max(Number(revision), state.revision) : state.revision;
    for (;;) {
      try {
        const receipt = await request("finish", {
          revision: finishRevision,
          fence: state.fence,
          autoFence: state.automation?.fence,
          result: { summary: "The local executor reported successful completion." },
        });
        rmSync(statePath);
        return receipt;
      } catch (error) {
        if (leaseConflict(error) || automationConflict(error) && state.automation) {
          try {
            if (leaseConflict(error)) await resume();
            else await renewAutomation("rebind");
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
    withRuntimeLock(stateRoot, () => rmSync(guard));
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
    const settings = objectReply(overview.settings);
    const controls = settings.autoQueue ? objectReply(settings.autoQueue) : undefined;
    if (settings.autoMode === false || controls?.paused === true) return { completed };
    const held = Array.isArray(controls?.held) ? controls.held : [];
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
      if (row.state !== "pending" || held.includes(row.task_id)) continue;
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
