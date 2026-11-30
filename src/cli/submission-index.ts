import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { number, object, TaskboardError } from "./model.ts";
import { removeFile } from "./storage.ts";
import type { BoardStore } from "./storage.ts";

const prefix = ".index-";
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const indexName = new RegExp("^\\.index-([1-9][0-9]{0,9})-" + uuid + "$");
const legacyIndexName = new RegExp("^\\.index-" + uuid + "$");
const gitIndexHeader = Buffer.from("DIRC");
const orphanQuietMs = 60_000;
const maxPid = 2_147_483_647;

export function temporarySubmissionIndex(store: BoardStore): string {
  return join(store.subdirectory("pending"), prefix + process.pid + "-" + randomUUID());
}

function ownerExited(pid: number): boolean {
  if (pid > maxPid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function indexFileState(path: string, cutoff: number): "missing" | "stale" | "keep" {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) {
    return "missing";
  }
  if (!entry.isFile() || entry.mtimeMs > cutoff) {
    return "keep";
  }
  // An interrupted copy or Git lock can be empty or contain a partial header.
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(gitIndexHeader.length);
    const length = readSync(fd, header, 0, header.length, 0);
    return header.subarray(0, length).equals(gitIndexHeader.subarray(0, length)) ? "stale" : "keep";
  } finally {
    closeSync(fd);
  }
}

function removeStaleIndex(pending: string, name: string, cutoff: number): boolean {
  const index = join(pending, name);
  const lock = index + ".lock";
  const indexState = indexFileState(index, cutoff);
  const lockState = indexFileState(lock, cutoff);
  if (indexState === "keep" || lockState === "keep") {
    return false;
  }
  if (indexState === "stale") {
    removeFile(index);
  }
  if (lockState === "stale") {
    removeFile(lock);
  }
  return indexState === "stale" || lockState === "stale";
}

export function cleanConfirmedLegacyIndex(store: BoardStore, value: unknown): boolean {
  const { name, writerPids } = object(value);
  if (typeof name !== "string" || legacyIndexName.exec(name)?.[0] !== name ||
      !Array.isArray(writerPids) || !writerPids.length) {
    throw new TaskboardError("INVALID_INPUT", "Supply the exact legacy index name and its writerPids.");
  }
  const pids = writerPids.map(value => number(value, "writer PID"));
  if (pids.some(pid => pid > maxPid)) {
    throw new TaskboardError("INVALID_INPUT", "A writer PID must be at most " + maxPid + ".");
  }
  if (!pids.every(ownerExited)) {
    return false;
  }
  return removeStaleIndex(store.subdirectory("pending"), name, Date.now() - orphanQuietMs);
}

export function cleanSubmissionIndexes(store: BoardStore): void {
  let pending: string;
  let names: string[];
  try {
    pending = store.subdirectory("pending");
    names = readdirSync(pending);
  } catch {
    // A temporarily inaccessible or unsafe directory is retried on the next pass.
    return;
  }
  const candidates = new Set<string>();
  // Git may outlive an interrupted CLI.
  const cutoff = Date.now() - orphanQuietMs;
  for (const name of names) {
    if (!name.startsWith(prefix)) {
      continue;
    }
    const base = name.endsWith(".lock") ? name.slice(0, -".lock".length) : name;
    if (candidates.has(base)) {
      continue;
    }
    const match = indexName.exec(base);
    if (!match || match[0] !== base) {
      continue;
    }
    candidates.add(base);
    if (!ownerExited(Number(match[1]))) {
      continue;
    }
    try {
      removeStaleIndex(pending, base, cutoff);
    } catch {
      // Keep busy files for a later pass and continue with other candidates.
    }
  }
}
