import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { removeFile } from "./storage.ts";
import type { BoardStore } from "./storage.ts";

const prefix = ".index-";
const indexName = /^\.index-(?:([1-9][0-9]{0,9})-)?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const gitIndexHeader = Buffer.from("DIRC");
const orphanQuietMs = 60_000;
const legacyQuietMs = 24 * 60 * 60 * 1000;

export function temporarySubmissionIndex(store: BoardStore): string {
  return join(store.subdirectory("pending"), prefix + process.pid + "-" + randomUUID());
}

function ownerExited(pid: number): boolean {
  if (pid > 2_147_483_647) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function staleIndexFile(path: string, cutoff: number): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) {
    return true;
  }
  if (!entry.isFile() || entry.mtimeMs > cutoff) {
    return false;
  }
  // An interrupted copy or Git lock can be empty or contain a partial header.
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(gitIndexHeader.length);
    const length = readSync(fd, header, 0, header.length, 0);
    return header.subarray(0, length).equals(gitIndexHeader.subarray(0, length));
  } finally {
    closeSync(fd);
  }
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
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith(prefix)) {
      continue;
    }
    const base = name.endsWith(".lock") ? name.slice(0, -".lock".length) : name;
    if (candidates.has(base)) {
      continue;
    }
    const match = indexName.exec(base);
    if (!match) {
      continue;
    }
    candidates.add(base);
    const owner = match[1];
    if (owner && !ownerExited(Number(owner))) {
      continue;
    }
    // Git may outlive an interrupted CLI. Legacy names have no owner to probe.
    const cutoff = now - (owner ? orphanQuietMs : legacyQuietMs);
    const index = join(pending, base);
    const lock = index + ".lock";
    try {
      if (staleIndexFile(index, cutoff) && staleIndexFile(lock, cutoff)) {
        removeFile(index);
        removeFile(lock);
      }
    } catch {
      // Keep busy files for a later pass and continue with other candidates.
    }
  }
}
