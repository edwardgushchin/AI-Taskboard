import { chmodSync, closeSync, copyFileSync, lstatSync, openSync, readdirSync, readSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync, gunzipSync } from "node:zlib";
import { TaskboardError, taskIdPattern } from "../cli/model.ts";
import { directory, exists, removeFile, withLock } from "../cli/storage.ts";
import { reclaimScratchDirectory, reviewerSnapshot } from "./reviewer-chat-reclaim.ts";
import type { ReclaimReply, ReclaimRequest, ReclaimResult } from "./reviewer-chat-reclaim.ts";
import { maxPackedReviewerEntryBytes } from "./reviewer-chat.ts";

const [, , board, reserve] = process.argv;
const reserveBytes = BigInt(reserve);
const history = join(board, "reviewer-chat");
const scratch = join(board, reclaimScratchDirectory);
const source = join(scratch, "source.sqlite");
const compact = join(scratch, "compact.sqlite");
const minPackedEntryBytes = 256 * 1024;
const packable = "typeof(item) = 'text' AND octet_length(item) BETWEEN ? AND ?";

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

function hasLargeEntries(file: string, bytes: bigint) {
  if (bytes < minPackedEntryBytes) return false;
  const database = new DatabaseSync(file, { readOnly: true, timeout: 0 });
  try {
    return Boolean(database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'entries' AND type = 'table'").get() &&
      database.prepare(`SELECT 1 FROM entries WHERE ${packable} LIMIT 1`).get(minPackedEntryBytes, maxPackedReviewerEntryBytes));
  } finally { database.close(); }
}

function packEntries(database: DatabaseSync) {
  const entries = database.prepare(`SELECT attempt_id, position FROM entries WHERE ${packable}`)
    .all(minPackedEntryBytes, maxPackedReviewerEntryBytes);
  const read = database.prepare("SELECT CAST(item AS BLOB) AS item FROM entries WHERE attempt_id = ? AND position = ?");
  const update = database.prepare("UPDATE entries SET item = ? WHERE attempt_id = ? AND position = ?");
  database.exec("BEGIN");
  try {
    for (const entry of entries) {
      const key = [entry.attempt_id as string, entry.position as number] as const;
      const original = read.get(...key)?.item as Uint8Array;
      const packed = gzipSync(original, { level: 1 });
      if (packed.length >= original.length) continue;
      if (!gunzipSync(packed, { maxOutputLength: maxPackedReviewerEntryBytes }).equals(original)) {
        throw new Error("Compressed reviewer entry failed round-trip verification");
      }
      update.run(packed, ...key);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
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

async function askWithBoardRetry(message: ReclaimRequest) {
  // The main process probes without waiting. Retry only contention on the board
  // gate, keeping any prepared image for a repeated publication check.
  for (let backoff = 25; ; backoff *= 2) {
    const reply = await ask(message);
    if (reply !== "board-busy") return reply;
    if (backoff > 400) return "defer";
    await delay(backoff);
  }
}

function prepare(file: string, snapshot: NonNullable<ReturnType<typeof reviewerSnapshot>>, pack: boolean) {
  const space = statfsSync(scratch, { bigint: true });
  // Budget for the full snapshot plus a second image on the same volume.
  if (space.bavail * space.bsize < reserveBytes + snapshot.bytes * 2n) return false;
  copyFileSync(file, source);
  if (reviewerSnapshot(file)?.version !== snapshot.version || lstatSync(source, { bigint: true }).size !== snapshot.bytes) return false;
  const input = new DatabaseSync(source);
  try {
    input.exec("PRAGMA synchronous=FULL");
    if (pack) packEntries(input);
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
          if (!snapshot) continue;
          const pack = hasLargeEntries(file, snapshot.bytes);
          if (!pack && !freePages(file)) continue;
          const inspect = await askWithBoardRetry({ action: "inspect", id });
          if (inspect === "stop") break;
          if (inspect === "defer") {
            result.deferred++;
            continue;
          }
          staging = true;
          if (!prepare(file, snapshot, pack)) {
            result.deferred++;
            continue;
          }
          const publish = await askWithBoardRetry({ action: "publish", id, version: snapshot.version });
          if (publish === "stop") break;
          if (publish === "proceed") result.reclaimed++;
          else result.deferred++;
        } catch (error) {
          if (["ENOSPC", "ENOENT", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "") ||
              [5, 6, 13].includes(((error as { errcode?: number }).errcode ?? 0) & 0xff)) {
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
