import { parentPort, workerData } from "node:worker_threads";
import { TaskboardError } from "../cli/model.ts";
import { locateBoard } from "../cli/storage.ts";
import { readTaskDetails } from "../cli/task-details.ts";
import type { CliReply } from "./cli.ts";
import { readTaskResult, resultFiles, type ResultRequest } from "./task-result.ts";

const { project, id, request } = workerData as { project: string; id: string; request?: ResultRequest };
let reply: CliReply<unknown>;
try {
  const location = locateBoard(project);
  const task = readTaskDetails(location, id, 1000);
  const data = request ? await readTaskResult(location.repository, task, request)
    : { ...task, resultFiles: resultFiles(location.repository, task) };
  reply = { ok: true, data };
} catch (error) {
  reply = {
    ok: false,
    error: error instanceof TaskboardError
      ? { code: error.code, message: error.message, details: error.details }
      : { code: "IO_ERROR", message: error instanceof Error ? error.message : String(error) },
  };
}
parentPort!.postMessage(reply);
