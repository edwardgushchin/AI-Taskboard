import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { gzip, gunzip, gunzipSync } from "node:zlib";
import { TaskboardError } from "./model.ts";
import { directory, exists, readBinary, removeFile, withLock, writeAtomic } from "./storage.ts";

export type WorklogBlock = { id: string; day: string; text: string };
const monthPattern = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const zip = promisify(gzip);
const unzip = promisify(gunzip);
export const worklogHash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const worklogMonth = (date = new Date()) => new Intl.DateTimeFormat("sv-SE", {
  year: "numeric", month: "2-digit",
}).format(date);

export class WorklogConflict extends Error {
  constructor(id: string) {
    super("WORKLOG_ID_CONFLICT: " + id);
  }
}

export class WorklogCorrectionError extends Error {}

function paths(root: string, month: string) {
  if (!monthPattern.test(month)) throw new Error("Invalid Worklog month.");
  const live = join(root, month + ".sqlite");
  return { live, archive: live + ".gz" };
}

function version(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error("Expected a regular Worklog file: " + path);
  return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function months(root: string) {
  return [...new Set(readdirSync(root).flatMap(name => {
    const match = /^(\d{4}-\d{2})\.sqlite(?:\.gz)?$/.exec(name);
    return match && monthPattern.test(match[1]!) ? [match[1]!] : [];
  }))].sort();
}

export function hasClosedWorklog(root: string, currentMonth = worklogMonth()) {
  if (!exists(root)) return false;
  directory(root);
  return months(root).some(month => month < currentMonth && exists(paths(root, month).live));
}

function withImage<T>(bytes: Buffer, action: (db: DatabaseSync) => T) {
  const folder = mkdtempSync(join(tmpdir(), "taskboard-worklog-"));
  try {
    const path = join(folder, "month.sqlite");
    writeAtomic(path, bytes);
    using db = new DatabaseSync(path, { readOnly: true });
    return action(db);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function verifyImage(bytes: Buffer) {
  withImage(bytes, db => {
    const result = db.prepare("PRAGMA integrity_check").all();
    if (result.length !== 1 || result[0]?.integrity_check !== "ok") {
      throw new Error("Worklog SQLite integrity check failed.");
    }
    db.prepare("SELECT id, day, text FROM blocks LIMIT 0").all();
  });
}

function catalog(root: string) {
  const path = join(root, ".identities.sqlite");
  version(path);
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS identities (
        id TEXT PRIMARY KEY, month TEXT NOT NULL, digest TEXT NOT NULL, exact_digest TEXT NOT NULL
      ) STRICT;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Caller holds the journal lock so no writer can create a new rollback journal.
export function recoverWorklogTransactions(root: string) {
  const catalogPath = join(root, ".identities.sqlite");
  if (exists(catalogPath + "-journal")) {
    using identities = catalog(root);
    identities.prepare("SELECT id FROM identities LIMIT 1").get();
  }
  for (const month of months(root)) {
    const { live } = paths(root, month);
    if (version(live) && exists(live + "-journal")) {
      using db = new DatabaseSync(live);
      db.prepare("SELECT id FROM blocks LIMIT 1").get();
    }
  }
}

// Ignore the delivery time on a retry. Keep the original bytes in the monthly database.
function identityDigest(text: string) {
  return worklogHash(text.replace(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} — /, "## "));
}

// Caller holds the journal lock. The catalog and monthly writes commit together.
export function insertWorklogBlocks(root: string, blocks: WorklogBlock[], options: {
  replay?: boolean; supersedes?: readonly string[]; restored?: { month: string; bytes: Buffer; version: string };
} = {}) {
  const month = blocks[0]?.day.slice(0, 7);
  if (!month || blocks.some(block => block.day.slice(0, 7) !== month)) {
    throw new Error("Expected one Worklog month per transaction.");
  }
  const { live, archive } = paths(root, month);
  using db = catalog(root);
  const find = db.prepare("SELECT month, digest, exact_digest FROM identities WHERE id = ?");
  const missing: WorklogBlock[] = [];
  let previousMonth = month;
  for (const block of blocks) {
    const previous = find.get(block.id);
    if (!previous) {
      missing.push(block);
      continue;
    }
    previousMonth = String(previous.month);
    if (options.replay) {
      if (previous.digest !== identityDigest(block.text)) throw new WorklogConflict(block.id);
    } else if (previousMonth !== month || previous.exact_digest !== worklogHash(block.day + "\0" + block.text)) {
      throw new WorklogConflict(block.id);
    }
  }
  if (options.replay && missing.length && missing.length !== blocks.length) {
    throw new WorklogConflict(blocks.find(block => find.get(block.id))!.id);
  }
  const destination = paths(root, previousMonth);
  if (!missing.length) {
    const path = version(destination.live) ? destination.live : destination.archive;
    if (!options.replay) {
      const verify = (image: DatabaseSync) => {
        const findBlock = image.prepare("SELECT day, text FROM blocks WHERE id = ?");
        for (const block of blocks) {
          const saved = findBlock.get(block.id);
          if (saved?.day !== block.day || saved.text !== block.text) {
            throw new Error("Worklog migration verification failed: " + block.id);
          }
        }
      };
      if (path === destination.live) {
        using image = new DatabaseSync(path);
        verify(image);
      } else {
        withImage(gunzipSync(readBinary(path)), verify);
      }
    }
    return { path, added: 0 };
  }
  for (const id of options.supersedes ?? []) {
    if (blocks.some(block => block.id === id) || !find.get(id)) {
      throw new WorklogCorrectionError("The entry to supersede is missing or belongs to this Worklog submission.");
    }
  }
  if (!version(live)) {
    const archived = version(archive);
    if (archived) {
      const prepared = options.restored;
      const bytes = prepared?.month === month && prepared.version === archived
        ? prepared.bytes : gunzipSync(readBinary(archive));
      writeAtomic(live, bytes);
    }
  }
  db.prepare("ATTACH DATABASE ? AS journal").run(live);
  db.exec(`
    PRAGMA journal.journal_mode = DELETE;
    PRAGMA journal.synchronous = FULL;
    CREATE TABLE IF NOT EXISTS journal.blocks (
      sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, day TEXT NOT NULL, text TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS journal.blocks_day ON blocks (day, sequence);
    BEGIN IMMEDIATE;
  `);
  const insert = db.prepare("INSERT INTO journal.blocks (id, day, text) VALUES (?, ?, ?)");
  const register = db.prepare("INSERT INTO identities (id, month, digest, exact_digest) VALUES (?, ?, ?, ?)");
  const stored = db.prepare("SELECT day, text FROM journal.blocks WHERE id = ?");
  for (const block of missing) {
    insert.run(block.id, block.day, block.text);
    register.run(block.id, month, identityDigest(block.text), worklogHash(block.day + "\0" + block.text));
  }
  if (!options.replay) {
    for (const block of blocks) {
      const saved = stored.get(block.id);
      if (saved?.day !== block.day || saved.text !== block.text) {
        throw new Error("Worklog migration verification failed: " + block.id);
      }
    }
  }
  db.exec("COMMIT");
  return { path: live, added: missing.length };
}

export function prepareWorklogMonth(root: string, month: string) {
  const { live, archive } = paths(root, month);
  if (exists(live)) return;
  const archived = version(archive);
  if (archived) return { month, version: archived, bytes: gunzipSync(readBinary(archive)) };
}

export function readWorklogBlocks(root: string, options: { month?: string; search?: string; taskId?: string } = {}) {
  if (!exists(root)) return [];
  directory(root);
  const search = options.search?.toLowerCase();
  const read = (db: DatabaseSync) => {
    db.function("worklog_match", value => {
      const text = String(value);
      return Number((!search || text.toLowerCase().includes(search)) &&
        (!options.taskId || /^<!-- ai-taskboard-role:[^\r\n]+ -->$/m.exec(text)?.[0].endsWith(" " + options.taskId + " -->")));
    });
    return db.prepare(`
      SELECT id, day, text FROM blocks
      WHERE worklog_match(text)
      ORDER BY day, sequence
    `).all()
      .map(row => ({ id: String(row.id), day: String(row.day), text: String(row.text) }));
  };
  return (options.month ? [options.month] : months(root)).flatMap(month => {
    const { live, archive } = paths(root, month);
    const snapshot = withLock(root, () => {
      recoverWorklogTransactions(root);
      if (version(live)) {
        using db = new DatabaseSync(live);
        return read(db);
      }
      if (version(archive)) return readBinary(archive);
      return [];
    });
    return Buffer.isBuffer(snapshot) ? withImage(gunzipSync(snapshot), read) : snapshot;
  });
}

export async function archiveWorklog(root: string, currentMonth = worklogMonth()) {
  if (!monthPattern.test(currentMonth)) throw new Error("Invalid Worklog month.");
  if (!hasClosedWorklog(root, currentMonth)) return;
  const control = join(root, ".archive-work");
  directory(control, true);
  try {
    await withLock(control, () => archiveClosedMonths(root, currentMonth), 0);
  } catch (error) {
    if (!(error instanceof TaskboardError && error.code === "BOARD_BUSY")) throw error;
  }
}

async function archiveClosedMonths(root: string, currentMonth: string) {
  for (const name of readdirSync(root)) {
    if (/^\.\d{4}-\d{2}\.sqlite\.gz\.[0-9a-f-]{36}\.tmp$/.test(name)) {
      const abandoned = join(root, name);
      if (version(abandoned)) removeFile(abandoned);
    }
  }
  for (const month of months(root)) {
    if (month >= currentMonth) break;
    const { live, archive } = paths(root, month);
    const prior = withLock(root, () => {
      if (!version(live)) return;
      // Opening read-write recovers a hot journal before taking the snapshot.
      recoverWorklogTransactions(root);
      using db = new DatabaseSync(live);
      db.prepare("SELECT id FROM blocks LIMIT 1").get();
      return version(live);
    });
    if (!prior) continue;
    let bytes: Buffer;
    try {
      bytes = await readFile(live);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (prior !== version(live)) continue;
    const packed = await zip(bytes);
    const restored = await unzip(packed);
    if (!bytes.equals(restored)) throw new Error("Worklog archive verification failed.");
    verifyImage(restored);
    const temporary = join(root, "." + month + ".sqlite.gz." + randomUUID() + ".tmp");
    const file = await open(temporary, "wx");
    try {
      try {
        await file.writeFile(packed);
        await file.sync();
      } finally {
        await file.close();
      }
      const published = withLock(root, () => {
        if (prior !== version(live)) return false;
        version(archive);
        renameSync(temporary, archive);
        return true;
      });
      if (published) {
        if (process.platform !== "win32") {
          const folder = openSync(root, "r");
          try {
            fsyncSync(folder);
          } finally {
            closeSync(folder);
          }
        }
        // A crash or late write can leave both files. The live version wins.
        withLock(root, () => {
          if (prior === version(live)) removeFile(live);
        });
      }
    } finally {
      removeFile(temporary);
    }
  }
}

const archiving = new Map<string, Promise<void>>();
export function scheduleWorklogArchive(root: string) {
  if (archiving.has(root)) return;
  const task = archiveWorklog(root).catch(error => {
    console.warn("Could not archive AI Taskboard Worklog:", (error as Error).message);
  }).finally(() => archiving.delete(root));
  archiving.set(root, task);
}
