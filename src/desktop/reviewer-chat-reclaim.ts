import { fork } from "node:child_process";
import { lstatSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { TaskboardError } from "../cli/model.ts";
import { exists, withLock } from "../cli/storage.ts";
import { hasActiveReviewerChat } from "./reviewer-chat.ts";

export const reclaimScratchDirectory = "reviewer-chat-reclaim";

export function reviewerSnapshot(file: string) {
  if (!exists(file) || ["-journal", "-wal", "-shm"].some(suffix => exists(file + suffix))) return;
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile()) return;
  return {
    bytes: stat.size,
    mode: Number(stat.mode) & 0o777,
    version: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"),
  };
}

export type ReclaimRequest = { id: string } & ({ action: "inspect" } | { action: "publish"; version: string });
export type ReclaimReply = "proceed" | "defer" | "board-busy" | "stop";
export type ReclaimResult = { reclaimed: number; deferred: number; errors: string[] };

function sqliteBusy(error: unknown) {
  const code = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
  return code === 5 || code === 6;
}

function checkDatabase(file: string, action: () => boolean) {
  // No transaction changes the source. If a reader or writer already holds it,
  // give that connection priority. Never wait on SQLite on the main thread.
  const db = new DatabaseSync(file, { timeout: 0 });
  let closed = false;
  try {
    db.exec("BEGIN EXCLUSIVE");
    if (process.platform === "win32") {
      // SQLite's Windows handle disallows replacement. The board gate still
      // prevents a registered reviewer from starting before publication.
      db.close();
      closed = true;
    }
    return action();
  } catch (error) {
    if (sqliteBusy(error)) return false;
    throw error;
  } finally {
    if (!closed) db.close();
  }
}

export async function reclaimReviewerChats(project: string, {
  canContinue = (): boolean => true,
  hasReviewer = (_id: string): boolean => false,
  reserveBytes = 0n,
} = {}) {
  const board = join(project, ".tasks");
  if (!exists(join(board, "reviewer-chat")) && !exists(join(board, reclaimScratchDirectory))) {
    return { reclaimed: 0, deferred: 0, errors: [] };
  }
  // A separate process keeps the raw snapshot reader from affecting SQLite's
  // process-scoped file locks on Unix when the reader closes its file handle.
  const worker = fork(fileURLToPath(new URL("./reviewer-chat-reclaim-worker.ts", import.meta.url)), [board, String(reserveBytes)], {
    execArgv: [],
    env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" } : process.env,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  return new Promise<ReclaimResult>((resolve, reject) => {
    let result: ReclaimResult | undefined;
    const errors: string[] = [];
    worker.once("error", reject);
    worker.once("close", code => {
      if (code === 0 && result) resolve({ ...result, errors: [...result.errors, ...errors] });
      else reject(new Error("Reviewer chat maintenance exited with code " + code));
    });
    worker.on("message", (message: ReclaimRequest | ReclaimResult) => {
      if (!("action" in message)) {
        result = message;
        return;
      }

      const { id } = message;
      let reply: ReclaimReply = "defer";
      try {
        if (!canContinue()) {
          reply = "stop";
        } else {
          // A reviewer in another profile must not start while maintenance
          // briefly probes the database or publishes the new image.
          const ready = withLock(board, () => {
            if (hasActiveReviewerChat(project, id) || hasReviewer(id)) return false;
            const file = join(board, "reviewer-chat", id + ".sqlite");
            const current = reviewerSnapshot(file);
            if (!current) return false;
            if (message.action === "inspect") return checkDatabase(file, () => true);
            if (current.version !== message.version) return false;
            return checkDatabase(file, () => {
              if (reviewerSnapshot(file)?.version !== message.version) return false;
              renameSync(join(board, reclaimScratchDirectory, "compact.sqlite"), file);
              return true;
            });
          }, 0);
          if (ready) reply = "proceed";
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (error instanceof TaskboardError && error.code === "BOARD_BUSY") {
          reply = "board-busy";
        } else if (!["ENOENT", "EPERM", "EBUSY", "EACCES"].includes(code ?? "")) {
          errors.push(id + ": " + (error as Error).message);
        }
      }
      if (worker.connected) worker.send(reply, error => {
        if (error && worker.connected) worker.disconnect();
      });
    });
  });
}
