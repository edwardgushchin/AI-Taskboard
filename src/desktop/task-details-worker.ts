import { parentPort, workerData } from "node:worker_threads";
import { TaskboardError } from "../cli/model.ts";
import { locateBoard } from "../cli/storage.ts";
import { readTaskDetails } from "../cli/task-details.ts";
import type { CliReply } from "./cli.ts";

const { project, id } = workerData as { project: string; id: string };
let reply: CliReply<ReturnType<typeof readTaskDetails>>;
try {
  reply = { ok: true, data: readTaskDetails(locateBoard(project), id, 1000) };
} catch (error) {
  reply = {
    ok: false,
    error: error instanceof TaskboardError
      ? { code: error.code, message: error.message, details: error.details }
      : { code: "IO_ERROR", message: error instanceof Error ? error.message : String(error) },
  };
}
parentPort!.postMessage(reply);
