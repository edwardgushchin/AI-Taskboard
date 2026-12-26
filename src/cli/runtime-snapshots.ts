import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { TaskboardError } from "./model.ts";
import { exists, readBinary, removeFile, withRuntimeLock } from "./storage.ts";

const inspectionLimit = 8 * 1024 * 1024;

export function fingerprint(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error("Expected a regular snapshot file.");
  return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

export function readSnapshot(path: string, compressed: boolean) {
  const stamp = fingerprint(path);
  if (lstatSync(path).size > inspectionLimit) throw new Error("Snapshot exceeds the automatic comparison limit.");
  const bytes = readBinary(path);
  return { stamp, data: compressed ? gunzipSync(bytes, { maxOutputLength: inspectionLimit }) : bytes };
}

function reconcileRuntimeScratch(board: string, path: string) {
  const target = join(board, "runtime.json");
  // All runtime writers use this lock. A temporary name that disappears before
  // the lock is acquired belongs to a completed or failed live transaction.
  const pair = withRuntimeLock(board, () => {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file?.isFile() || file.nlink !== 1) return;
    return { candidate: fingerprint(path), published: exists(target) ? fingerprint(target) : undefined };
  }, 0);
  if (!pair) return;
  const candidate = readSnapshot(path, false).data;
  const entries: unknown = JSON.parse(candidate.toString("utf8"));
  if (!Array.isArray(entries) || !entries.every(entry => entry && typeof entry.id === "string" &&
    typeof entry.kind === "string" && Number.isSafeInteger(entry.owner) && entry.owner >= 0)) {
    console.warn("Preserved an unrecognized runtime snapshot:", path);
    return;
  }
  if (!pair.published) {
    console.warn("Preserved an unpublished runtime snapshot:", path);
    return;
  }
  if (!candidate.equals(readSnapshot(target, false).data)) {
    console.warn("Preserved a distinct runtime snapshot:", path);
    return;
  }
  withRuntimeLock(board, () => {
    if (fingerprint(path) === pair.candidate && fingerprint(target) === pair.published && lstatSync(path).nlink === 1) {
      removeFile(path);
    }
  }, 0);
}

// Return false when the background worker should retry a busy registry.
export function cleanRuntimeSnapshots(board: string) {
  for (const name of readdirSync(board)) {
    if (!/^\.runtime\.json\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(name)) continue;
    const path = join(board, name);
    try {
      reconcileRuntimeScratch(board, path);
    } catch (error) {
      if (error instanceof TaskboardError && error.code === "BOARD_BUSY") return false;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("Could not reconcile board storage:", path, (error as Error).message);
      }
    }
  }
  return true;
}
