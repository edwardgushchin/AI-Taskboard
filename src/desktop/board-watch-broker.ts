import { Worker } from "node:worker_threads";
import { boardWatchRetryMs } from "./board-watch-protocol.ts";
import type { BoardWatchRequest, BoardWatchUpdate } from "./board-watch-protocol.ts";

const subscriptions = new Map<number, () => void>();

function publish(update: BoardWatchUpdate) {
  process.send?.(update, () => {});
}

function observe(id: number, project: string) {
  let worker: Worker | undefined;
  let retry: NodeJS.Timeout | undefined;

  function reconnect(reportFailure: boolean) {
    worker = undefined;
    if (reportFailure) publish({ id });
    retry = setTimeout(launch, boardWatchRetryMs);
  }

  function launch() {
    retry = undefined;
    let active: Worker;
    try {
      active = new Worker(new URL("../cli/main.ts", import.meta.url), {
        execArgv: ["--disable-warning=ExperimentalWarning"],
        // Snapshots allocate short-lived data on every scan. Keep the young
        // generation small in each isolate while leaving long-lived caches room.
        resourceLimits: { maxYoungGenerationSizeMb: 8 },
        workerData: { boardWatchProject: project },
      });
    } catch {
      reconnect(true);
      return;
    }
    worker = active;
    let startupFailed = false;
    active.on("message", (message: { snapshot: string; startupFailed?: boolean }) => {
      if (worker !== active) return;
      startupFailed ||= message.startupFailed === true;
      publish({ id, snapshot: message.snapshot });
    });
    active.on("error", error => {
      console.warn("Board watch worker failed:", error.message);
    });
    active.once("exit", () => {
      if (worker === active) reconnect(!startupFailed);
    });
  }

  launch();
  return () => {
    clearTimeout(retry);
    const active = worker;
    worker = undefined;
    if (active) {
      active.removeAllListeners("message");
      void active.terminate();
    }
  };
}

process.on("message", (data: BoardWatchRequest) => {
  if (data.action === "subscribe") {
    if (!subscriptions.has(data.id)) subscriptions.set(data.id, observe(data.id, data.project));
  } else if (data.action === "unsubscribe") {
    subscriptions.get(data.id)?.();
    subscriptions.delete(data.id);
  }
});

// A synchronous read in a worker must not keep the broker alive after its
// parent disappears.
process.once("disconnect", () => process.exit(0));
