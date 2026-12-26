import { Worker } from "node:worker_threads";
import type { GoalHistoryIndex, latestGoalWorkTurn, readManagerHistory, readManagerLocalPage } from "./manager-history.ts";

type GoalHistory = ReturnType<GoalHistoryIndex["read"]>;
function historyReader(view: "work" | "chat") {
  let worker: Worker | undefined;
  let sequence = 0;
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
  return async <Result>(project: string, cursor: string | null, hasProvider: boolean, availabilityOnly = false, latestWork = false, background = false) => {
    if (!worker) {
      const instance = new Worker(new URL("./goal-history-worker.ts", import.meta.url), {
        execArgv: [], workerData: view,
      });
      worker = instance;
      const fail = (error: Error) => {
        if (worker !== instance) return;
        worker = undefined;
        for (const request of pending.values()) request.reject(error);
        pending.clear();
      };
      instance.on("error", fail);
      instance.on("exit", () => fail(new Error("The manager history worker exited.")));
      instance.on("message", ({ id, result, error }) => {
        const request = pending.get(id);
        if (!request || worker !== instance) return;
        pending.delete(id);
        if (error !== undefined) request.reject(new Error(error));
        else request.resolve(result);
        if (!pending.size) instance.unref();
      });
    }
    const id = ++sequence;
    const request = Promise.withResolvers<unknown>();
    try {
      worker.postMessage({ id, project, cursor, hasProvider, availabilityOnly, latestWork, background });
      pending.set(id, request);
      worker.ref();
    } catch (error) {
      if (!pending.size) worker.unref();
      throw error;
    }
    return request.promise as Promise<Result>;
  };
}

// A slow goal scan must not delay dialogue pages.
const work = historyReader("work");
export const backgroundGoalHistory = work<GoalHistory>;
export const backgroundDialogueHistory = historyReader("chat")<ReturnType<typeof readManagerLocalPage>>;
export const backgroundGoalWorkTurn = (project: string) => work<ReturnType<typeof latestGoalWorkTurn>>(project, null, false, false, true);
export const backgroundManagerPage = (project: string, cursor: string | null) =>
  work<ReturnType<typeof readManagerHistory>>(project, cursor, false, false, false, true);
