import { Worker } from "node:worker_threads";
import type { readTaskDetails } from "../cli/task-details.ts";
import type { CliReply } from "./cli.ts";

type TaskDetailsReply = CliReply<ReturnType<typeof readTaskDetails>>;

export async function backgroundTaskDetails(project: string, id: string): Promise<TaskDetailsReply> {
  const result = await readInWorker(project, id);
  // As with the CLI, BOARD_BUSY means the request did not start.
  return !result.ok && result.error.code === "BOARD_BUSY" ? readInWorker(project, id) : result;
}

function readInWorker(project: string, id: string): Promise<TaskDetailsReply> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./task-details-worker.ts", import.meta.url), {
      execArgv: [], workerData: { project, id },
    });
    let reply: TaskDetailsReply | undefined;
    worker.once("message", (message: TaskDetailsReply) => { reply = message; });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (code === 0 && reply) resolve(reply);
      else reject(new Error("The task details worker exited without a result."));
    });
  });
}
