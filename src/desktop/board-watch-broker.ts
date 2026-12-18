import { Worker } from "node:worker_threads";
import { checkRunningSnapshot } from "./cli-preflight.ts";
import { startWatchGit } from "../cli/watch-git.ts";
import { stopChildProcess } from "./stop-child-process.ts";
import { boardWatchRetryMs } from "./board-watch-protocol.ts";
import type { BoardWatchGitResult, BoardWatchRequest, BoardWatchUpdate, BoardWatchWorkerUpdate } from "./board-watch-protocol.ts";

const subscriptions = new Map<number, () => Promise<void>>();
const retiring = new Set<Promise<void>>();
let stuckWorker = false;
let shuttingDown = false;

function retire(operation: Promise<void>) {
  retiring.add(operation);
  void operation.catch(error => console.warn("Board watch cleanup failed:", error)).finally(() => retiring.delete(operation));
}

function publish(update: BoardWatchUpdate) {
  if (process.connected) process.send?.(update, () => {});
}

async function terminate(worker: Worker) {
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      worker.terminate(),
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          if (!stuckWorker) publish({ replace: true });
          stuckWorker = true;
          resolve();
        }, boardWatchRetryMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function observe(id: number, project: string, profile?: string, preparing?: boolean) {
  let worker: Worker | undefined;
  let retry: NodeJS.Timeout | undefined;
  let stopped = false;

  function reconnect(reportFailure: boolean) {
    worker = undefined;
    if (reportFailure) publish({ id });
    retry = setTimeout(launch, boardWatchRetryMs);
  }

  async function launch() {
    retry = undefined;
    const endpoint = process.argv[2];
    if (endpoint) {
      try {
        await checkRunningSnapshot(endpoint);
      } catch (cause) {
        if (stopped) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        const error = { code: "CLI_UNAVAILABLE", message };
        publish({ id, snapshot: JSON.stringify({ ok: false, error }) });
        reconnect(false);
        return;
      }
      if (stopped) return;
    }
    let active: Worker;
    try {
      active = new Worker(new URL("../cli/main.ts", import.meta.url), {
        execArgv: ["--disable-warning=ExperimentalWarning"],
        // Snapshots allocate short-lived data on every scan. Keep the young
        // generation small in each isolate while leaving long-lived caches room.
        resourceLimits: { maxYoungGenerationSizeMb: 8 },
        workerData: { boardWatchProject: project, boardWatchProfile: profile, boardWatchPreparing: preparing },
      });
    } catch {
      reconnect(true);
      return;
    }
    worker = active;
    let startupFailed = false;
    active.on("message", (message: BoardWatchWorkerUpdate) => {
      if ("git" in message) {
        runGit(active, message);
        return;
      }
      if (worker !== active) return;
      if ("runtime" in message) {
        publish({ id, runtime: message.runtime });
        return;
      }
      startupFailed ||= message.startupFailed === true;
      publish({ id, snapshot: message.snapshot });
    });
    active.on("error", error => {
      console.warn("Board watch worker failed:", error.message);
    });
    active.once("exit", () => {
      if (worker !== active) return;
      worker = undefined;
      retire(cancelGit().then(() => {
        if (!stopped) reconnect(!startupFailed);
      }));
    });
  }

  const runningGit = new Set<() => Promise<void>>();
  function runGit(active: Worker, command: Extract<BoardWatchWorkerUpdate, { git: unknown }>) {
    const { cwd, args } = command;
    let replied = false;
    function reply(response: BoardWatchGitResult) {
      if (replied) return;
      replied = true;
      if ("wake" in command) {
        command.git.postMessage(response);
        command.git.close();
        Atomics.store(command.wake, 0, 1);
        Atomics.notify(command.wake, 0);
      } else if (worker === active) {
        active.postMessage({ ...response, git: command.git });
      }
    }
    const failed = (cause: unknown) => {
      const { message, code, errno, syscall } = cause as NodeJS.ErrnoException;
      reply({ error: { message, code, errno, syscall } });
    };
    if (worker !== active) {
      failed(new Error("Board watch stopped."));
      return;
    }
    try {
      const { child, result } = startWatchGit(cwd, args, "overrides" in command ? command.overrides : undefined);
      const stop = stopChildProcess(child);
      const closed = new Promise<void>(resolve => child.once("close", () => {
        runningGit.delete(cancel);
        resolve();
      }));
      const cancel = async () => {
        failed(new Error("Board watch stopped."));
        await Promise.all([stop(), closed]);
      };
      runningGit.add(cancel);
      void result.then(value => reply({ result: value }), failed);
    } catch (error) {
      failed(error);
    }
  }

  async function cancelGit() {
    await Promise.all([...runningGit].map(cancel => cancel()));
  }

  launch();
  return async () => {
    stopped = true;
    clearTimeout(retry);
    const active = worker;
    worker = undefined;
    // The broker owns the Git children even when their worker cannot handle messages.
    await cancelGit();
    if (active) await terminate(active);
  };
}

process.on("message", (data: BoardWatchRequest) => {
  if (data.action === "subscribe") {
    if (!subscriptions.has(data.id)) {
      subscriptions.set(data.id, observe(data.id, data.project, data.profile, data.preparing));
    }
  } else if (data.action === "unsubscribe") {
    const stop = subscriptions.get(data.id);
    subscriptions.delete(data.id);
    if (stop) retire(stop());
  }
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const stop of subscriptions.values()) retire(stop());
  subscriptions.clear();
  await Promise.allSettled([...retiring]);
  // Process termination releases a worker blocked inside a system call. The
  // broker has already reaped the Git processes it owns.
  if (stuckWorker) process.kill(process.pid, "SIGKILL");
  process.exit(0);
}

process.once("disconnect", () => void shutdown());
if (!process.connected) void shutdown();
