import { parentPort, workerData } from "node:worker_threads";
import { normalizeManagerUnread, readManagerMessages } from "./manager-history.ts";

const { project, ids, cancelled } = workerData as { project: string; ids?: string[]; cancelled?: Int32Array };
try {
  const result = ids === undefined
    ? normalizeManagerUnread(project, cancelled && (() => Atomics.load(cancelled, 0) !== 0))
    : readManagerMessages(project, ids);
  parentPort!.postMessage({ result });
} catch (error) {
  const { message, code } = error as NodeJS.ErrnoException;
  parentPort!.postMessage({ message, code });
}
