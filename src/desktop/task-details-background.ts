import { Worker } from "node:worker_threads";
import type { readTaskDetails } from "../cli/task-details.ts";
import type { CliReply } from "./cli.ts";
import type { readTaskResult, ResultRequest, resultFiles } from "./task-result.ts";

type Details = ReturnType<typeof readTaskDetails> & { resultFiles?: ReturnType<typeof resultFiles> };

export function backgroundTaskDetails(project: string, id: string) {
  return runWorker<Details>(project, id);
}

export function backgroundTaskResult(project: string, id: string, request: ResultRequest) {
  return runWorker<Awaited<ReturnType<typeof readTaskResult>>>(project, id, request);
}

function runWorker<T>(project: string, id: string, request?: ResultRequest): Promise<CliReply<T>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./task-details-worker.ts", import.meta.url), {
      execArgv: [], workerData: { project, id, request },
    });
    let reply: CliReply<T> | undefined;
    worker.once("message", (message: CliReply<T>) => { reply = message; });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (code === 0 && reply) resolve(reply);
      else reject(new Error("The task details worker exited without a result."));
    });
  });
}
