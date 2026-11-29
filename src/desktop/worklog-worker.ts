import { parentPort, workerData } from "node:worker_threads";
import { archiveWorklog } from "../cli/worklog-sqlite.ts";
import { InvalidWorklogSubmission, worklogStorage } from "./board-worklog.ts";
import type { WorklogWrite } from "./board-worklog.ts";

const port = parentPort!;
if (workerData?.archiveRoot) {
  await archiveWorklog(workerData.archiveRoot);
} else {
  port.on("message", ({ id, project, staged }: WorklogWrite & { id: number }) => {
    try {
      const storage = worklogStorage(project, false);
      if (!staged) storage.retry(workerData?.closed);
      port.postMessage({ id, saved: staged ? storage.persist(staged) : undefined });
    } catch (error) {
      port.postMessage({ id, error: (error as Error).message, invalid: error instanceof InvalidWorklogSubmission });
    }
  });
}
