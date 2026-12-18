import { Worker } from "node:worker_threads";

export async function backgroundManagerUnread(project: string, ids?: string[], signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancelled = signal ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
    const worker = new Worker(new URL("./manager-unread-worker.ts", import.meta.url), {
      execArgv: [],
      workerData: { project, ids, cancelled },
    });
    let reply: { result: boolean } | { message: string; code?: string } | undefined;
    const abort = () => {
      if (cancelled) Atomics.store(cancelled, 0, 1);
    };
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", message => {
      reply = message;
    });
    worker.once("error", reject);
    worker.once("exit", code => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) {
        reject(signal.reason);
      } else if (code !== 0 || !reply) {
        reject(new Error("The manager unread worker exited."));
      } else if ("message" in reply) {
        reject(Object.assign(new Error(reply.message), { code: reply.code }));
      } else {
        resolve(reply.result);
      }
    });
  });
}
