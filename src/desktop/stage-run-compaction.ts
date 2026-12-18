import { Worker } from "node:worker_threads";

let queue: Promise<void> = Promise.resolve();
const pending = new Map<string, Promise<boolean>>();

export function compactStageRunHistory(project: string, inspectScratch = true): Promise<boolean> {
  const existing = pending.get(project);
  if (existing) return existing;
  const next = queue.then(() => new Promise<boolean>((resolve, reject) => {
    const worker = new Worker(new URL("./stage-run-compaction-worker.ts", import.meta.url), {
      execArgv: [],
      workerData: { project, inspectScratch },
    });
    let failure: Error | undefined;
    let inspected = inspectScratch;
    worker.once("message", () => { inspected = false; });
    worker.once("error", error => {
      failure = error;
    });
    worker.once("exit", code => {
      if (failure) reject(failure);
      else if (code === 0) resolve(inspected);
      else reject(new Error("Stage history worker exited with code " + code + "."));
    });
  })).finally(() => {
    pending.delete(project);
  });
  pending.set(project, next);
  queue = next.then(() => {}, () => {});
  return next;
}
