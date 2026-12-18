import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { hasClosedWorklog, worklogMonth } from "../cli/worklog-sqlite.ts";
import { InvalidWorklogSubmission } from "./board-worklog.ts";
import type { WorklogSaved, WorklogWrite } from "./board-worklog.ts";

type Receipt = ReturnType<typeof Promise.withResolvers<WorklogSaved | undefined>>;
const archiving = new Set<string>();

export function backgroundWorklogArchive(project: string) {
  if (archiving.has(project)) return;
  try {
    const archiveRoot = join(project, ".tasks", "worklog");
    if (!hasClosedWorklog(archiveRoot)) return;
    const worker = new Worker(new URL("./worklog-worker.ts", import.meta.url), { execArgv: [], workerData: { archiveRoot } });
    archiving.add(project);
    worker.once("error", error => console.warn("Could not archive AI Taskboard Worklog:", error.message));
    worker.once("exit", () => archiving.delete(project));
    worker.unref();
  } catch (error) {
    console.warn("Could not schedule AI Taskboard Worklog archive:", (error as Error).message);
  }
}

function writer(closed: boolean) {
  let worker: Worker | undefined;
  let next = 0;
  const pending = new Map<number, Receipt & { project: string }>();
  return (request: WorklogWrite) => {
    try {
      worker ??= start();
      const id = ++next;
      const receipt = Promise.withResolvers<WorklogSaved | undefined>();
      worker.ref();
      worker.postMessage({ id, ...request });
      pending.set(id, { ...receipt, project: request.project });
      return receipt.promise;
    } catch (error) {
      if (!pending.size) worker?.unref();
      return Promise.reject(error);
    }

    function start() {
      const instance = new Worker(new URL("./worklog-worker.ts", import.meta.url), {
        execArgv: [], workerData: { closed },
      });
      const fail = (error: Error) => {
        if (worker !== instance) return;
        worker = undefined;
        for (const receipt of pending.values()) receipt.reject(error);
        pending.clear();
      };
      instance.on("error", fail);
      instance.on("exit", () => fail(new Error("The background Worklog writer exited.")));
      instance.on("message", ({ id, saved, error, invalid }) => {
        const receipt = pending.get(id);
        if (!receipt || worker !== instance) return;
        pending.delete(id);
        if (error) receipt.reject(invalid ? new InvalidWorklogSubmission(error) : new Error(error));
        else {
          receipt.resolve(saved);
          backgroundWorklogArchive(receipt.project);
        }
        if (!pending.size) {
          if (closed) {
            worker = undefined;
            void instance.terminate();
          } else {
            instance.unref();
          }
        }
      });
      return instance;
    }
  };
}

const writeCurrent = writer(false);
const writeClosed = writer(true);

export function backgroundWorklog(request: WorklogWrite) {
  if (!request.staged) {
    return Promise.all([writeCurrent(request), writeClosed(request)]).then(() => undefined);
  }
  return (request.staged.stamp.slice(0, 7) < worklogMonth() ? writeClosed : writeCurrent)(request);
}
