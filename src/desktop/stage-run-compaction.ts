import { Worker } from "node:worker_threads";

let queue: Promise<void> = Promise.resolve();
const pending = new Map<string, Promise<void>>();

export function compactStageRunHistory(project: string): Promise<void> {
  const existing = pending.get(project);
  if (existing) return existing;
  const next = queue.then(() => new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL("./stage-run-compaction-worker.ts", import.meta.url), {
      execArgv: [],
      workerData: project,
    });
    let failure: Error | undefined;
    worker.once("error", error => {
      failure = error;
    });
    worker.once("exit", code => {
      if (failure) reject(failure);
      else if (code === 0) resolve();
      else reject(new Error("Stage history worker exited with code " + code + "."));
    });
  })).finally(() => {
    pending.delete(project);
  });
  pending.set(project, next);
  queue = next.catch(() => {});
  return next;
}
