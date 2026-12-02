import { chmodSync, closeSync, copyFileSync, lstatSync, openSync, readdirSync, readSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TaskboardError, taskIdPattern } from "../cli/model.ts";
import { directory, exists, removeFile, withLock } from "../cli/storage.ts";
import { reclaimScratchDirectory, reviewerSnapshot } from "./reviewer-chat-reclaim.ts";
import type { ReclaimReply, ReclaimRequest, ReclaimResult } from "./reviewer-chat-reclaim.ts";

const [, , board, reserve] = process.argv;
const reserveBytes = BigInt(reserve);
const history = join(board, "reviewer-chat");
const scratch = join(board, reclaimScratchDirectory);
const source = join(scratch, "source.sqlite");
const compact = join(scratch, "compact.sqlite");

function freePages(file: string) {
  // Read the SQLite header without taking a read lock on the live database.
  const header = Buffer.alloc(40);
  const handle = openSync(file, "r");
  try {
    if (readSync(handle, header, 0, header.length, 0) !== header.length) return 0;
  } finally {
    closeSync(handle);
  }
  if (header.toString("ascii", 0, 16) !== "SQLite format 3\0" || header[18] !== 1 || header[19] !== 1) return 0;
  return header.readUInt32BE(36);
}

function cleanScratch() {
  for (const file of [source, compact]) {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) removeFile(file + suffix);
  }
}

function ask(message: ReclaimRequest) {
  if (!process.connected) return Promise.resolve<ReclaimReply>("stop");
  return new Promise<ReclaimReply>(resolve => {
    const finish = (reply: ReclaimReply) => {
      process.removeListener("message", receive);
      process.removeListener("disconnect", disconnected);
      resolve(reply);
    };
    const receive = (reply: ReclaimReply) => finish(reply);
    const disconnected = () => finish("stop");
    process.once("message", receive);
    process.once("disconnect", disconnected);
    process.send!(message, error => { if (error) disconnected(); });
  });
}

function prepare(file: string, snapshot: NonNullable<ReturnType<typeof reviewerSnapshot>>) {
  const space = statfsSync(scratch, { bigint: true });
  // Budget for the full snapshot plus a second image on the same volume.
  if (space.bavail * space.bsize < reserveBytes + snapshot.bytes * 2n) return false;
  copyFileSync(file, source);
  if (reviewerSnapshot(file)?.version !== snapshot.version || lstatSync(source, { bigint: true }).size !== snapshot.bytes) return false;
  const input = new DatabaseSync(source);
  try {
    input.exec("PRAGMA synchronous=FULL");
    input.prepare("VACUUM INTO ?").run(compact);
    if (lstatSync(compact, { bigint: true }).size >= snapshot.bytes) return false;
    const output = new DatabaseSync(compact, { readOnly: true });
    try {
      if (output.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Compacted database failed quick_check");
      // Timestamps can tie. Preserve the insertion order used by the reader.
      const ids = (db: DatabaseSync) => db.prepare("SELECT id FROM attempts ORDER BY rowid").all().map(row => row.id);
      if (JSON.stringify(ids(input)) !== JSON.stringify(ids(output))) throw new Error("Compaction changed reviewer attempt order");
    } finally {
      output.close();
    }
    if (process.platform !== "win32") chmodSync(compact, snapshot.mode);
    return true;
  } finally {
    input.close();
  }
}

async function run(): Promise<ReclaimResult> {
  const result: ReclaimResult = { reclaimed: 0, deferred: 0, errors: [] };
  if (!exists(history) && !exists(scratch)) return result;
  if (exists(history)) directory(history);
  const files = exists(history) ? readdirSync(history, { withFileTypes: true }) : [];
  if (!exists(scratch) && !files.some(entry => entry.isFile() && entry.name.endsWith(".sqlite"))) return result;
  directory(scratch, true);
  try {
    return await withLock(scratch, async () => {
      cleanScratch();
      for (const entry of files) {
        if (!process.connected) break;
        if (!entry.isFile() || !entry.name.endsWith(".sqlite")) continue;
        const id = entry.name.slice(0, -".sqlite".length);
        if (!taskIdPattern.test(id)) continue;
        const file = join(history, entry.name);
        let staging = false;
        try {
          const snapshot = reviewerSnapshot(file);
          if (!snapshot || !freePages(file)) continue;
          const inspect = await ask({ action: "inspect", id });
          if (inspect === "stop") break;
          if (inspect === "defer") {
            result.deferred++;
            continue;
          }
          staging = true;
          if (!prepare(file, snapshot)) {
            result.deferred++;
            continue;
          }
          const publish = await ask({ action: "publish", id, version: snapshot.version });
          if (publish === "stop") break;
          if (publish === "proceed") result.reclaimed++;
          else result.deferred++;
        } catch (error) {
          if (["ENOSPC", "ENOENT", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "") ||
              (error as { errcode?: number }).errcode === 13) {
            result.deferred++;
          } else {
            result.errors.push(id + ": " + (error as Error).message);
          }
        } finally {
          if (staging) cleanScratch();
        }
      }
      return result;
    }, 0);
  } catch (error) {
    if (error instanceof TaskboardError && error.code === "BOARD_BUSY") return result;
    throw error;
  }
}

try {
  const result = await run();
  if (process.connected) process.send!(result);
} catch (error) {
  if (process.connected) process.send!({ reclaimed: 0, deferred: 0, errors: [(error as Error).message] } satisfies ReclaimResult);
} finally {
  if (process.connected) process.disconnect!();
}
