import { createHash, randomUUID, type Hash } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, createGunzip, gunzipSync } from "node:zlib";
import { TaskboardError } from "./model.ts";
import { directory, exists, readBinary, removeFile, withLock, writeAtomic } from "./storage.ts";

export type WorklogBlock = { id: string; day: string; text: string };
const monthPattern = /^\d{4}-(?:0[1-9]|1[0-2])$/;
export const worklogHash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const worklogMonth = (date = new Date()) => new Intl.DateTimeFormat("sv-SE", {
  year: "numeric", month: "2-digit",
}).format(date);

export class WorklogConflict extends Error {
  readonly id: string;

  constructor(id: string) {
    super("WORKLOG_ID_CONFLICT: " + id);
    this.id = id;
  }
}

export class WorklogCorrectionError extends Error {}

export class WorklogVerificationError extends Error {
  readonly id: string;

  constructor(id: string) {
    super("Worklog migration verification failed: " + id);
    this.id = id;
  }
}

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

function verifyIntegrity(db: DatabaseSync, schema: "main" | "journal" = "main") {
  const result = db.prepare("PRAGMA " + schema + ".integrity_check").all();
  if (result.length !== 1 || result[0]?.integrity_check !== "ok") {
    throw new Error("Worklog SQLite integrity check failed.");
  }
}

function hashStream(hash: Hash) {
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
}

async function verifyArchive(archive: string, restored: string, expected: string) {
  const hash = createHash("sha256");
  try {
    await pipeline(
      createReadStream(archive),
      createGunzip(),
      hashStream(hash),
      createWriteStream(restored, { flags: "wx" }),
    );
    if (hash.digest("hex") !== expected) throw new Error("Worklog archive verification failed.");
    using db = new DatabaseSync(restored, { readOnly: true });
    verifyIntegrity(db);
    db.prepare("SELECT id, day, text FROM blocks LIMIT 0").all();
  } finally {
    removeFile(restored);
  }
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
      db.prepare("SELECT name FROM sqlite_schema LIMIT 1").get();
    }
  }
}

// A process can die after ATTACH creates the file and before it creates blocks.
// Only an empty schema without any accepted identities is safe to skip.
function hasBlocks(root: string, month: string, db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'blocks'").get()) return true;
  using identities = catalog(root);
  if (db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() ||
      identities.prepare("SELECT 1 FROM identities WHERE month = ? LIMIT 1").get(month)) {
    throw new Error("Missing Worklog blocks table for " + month + ".");
  }
  return false;
}

class RestoreWorklogMonth extends Error {
  readonly month: string;
  readonly version: string;

  constructor(month: string, version: string) {
    super("The archived Worklog month must be prepared before writing.");
    this.month = month;
    this.version = version;
  }
}

type PreparedMonth = { month: string; path: string; version: string };
export type LegacyWorklogShift = { id: string; legacy: WorklogBlock };
type WorklogInsertOptions = {
  replay?: boolean;
  supersedes?: readonly string[];
  verifyIntegrity?: boolean;
  allowCheckoutLineEndings?: boolean;
  dailySource?: string;
  legacyShifts?: readonly LegacyWorklogShift[];
  legacyBoundary?: { id: string; backup: string };
};

function normalizeWorklogLineEndings(text: string) {
  return text.replaceAll("\r\n", "\n");
}

export function sameWorklogMigrationText(left: string, right: string) {
  return left === right || normalizeWorklogLineEndings(left) === normalizeWorklogLineEndings(right);
}

function rawEmptySessionId(text: string) {
  return "session-" + worklogHash(text);
}

export function worklogEmptySessionId(text: string) {
  return rawEmptySessionId(normalizeWorklogLineEndings(text));
}

// Ignore the delivery time on a retry. Keep the original bytes in the monthly database.
function identityDigest(text: string) {
  return worklogHash(text.replace(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} — /, "## "));
}

// Caller holds the journal lock. The catalog and monthly writes commit together.
function insertWorklogBlocks(root: string, incoming: WorklogBlock[], options: WorklogInsertOptions, prepared?: PreparedMonth) {
  const month = incoming[0]?.day.slice(0, 7);
  if (!month || incoming.some(block => block.day.slice(0, 7) !== month)) {
    throw new Error("Expected one Worklog month per transaction.");
  }
  const { live, archive } = paths(root, month);
  using db = catalog(root);
  const find = db.prepare("SELECT month, digest, exact_digest FROM identities WHERE id = ?");
  const boundary = options.legacyBoundary;
  const recoveredBoundary = Boolean(boundary && !find.get(boundary.id) &&
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'recovered_boundaries'").get() &&
    db.prepare("SELECT 1 FROM recovered_boundaries WHERE backup = ? AND id = ?").get(boundary.backup, boundary.id));
  const blocks = incoming.map(block => {
    if (!options.allowCheckoutLineEndings || !block.id.startsWith("session-") ||
        block.id !== worklogEmptySessionId(block.text) || find.get(block.id)) return block;
    // A previous migration may have registered the ID from the original
    // checkout bytes. Verify the existing row without rewriting its ID or text.
    const crlf = normalizeWorklogLineEndings(block.text).replaceAll("\n", "\r\n");
    for (const id of new Set([rawEmptySessionId(block.text), rawEmptySessionId(crlf)])) {
      if (id !== block.id && find.get(id)) return { ...block, id };
    }
    return block;
  });
  const missing: WorklogBlock[] = [];
  const shifts = new Map<string, LegacyWorklogShift>();
  for (const shift of options.legacyShifts ?? []) {
    const { legacy } = shift;
    const saved = find.get(legacy.id);
    if (!saved || saved.month !== month) continue;
    const lf = normalizeWorklogLineEndings(legacy.text);
    if ([legacy.text, lf, lf.replaceAll("\n", "\r\n")].some(text =>
      saved.exact_digest === worklogHash(legacy.day + "\0" + text))) shifts.set(legacy.id, shift);
  }
  const alternateDigests = new Map<string, unknown>();
  let previousMonth = month;
  for (const block of blocks) {
    const previous = find.get(block.id);
    if (!previous || shifts.has(block.id)) {
      missing.push(block);
      continue;
    }
    previousMonth = String(previous.month);
    if (options.replay) {
      if (previous.digest !== identityDigest(block.text)) throw new WorklogConflict(block.id);
    } else if (previousMonth !== month) {
      throw new WorklogConflict(block.id);
    } else if (previous.exact_digest !== worklogHash(block.day + "\0" + block.text)) {
      if (!options.allowCheckoutLineEndings) throw new WorklogConflict(block.id);
      alternateDigests.set(block.id, previous.exact_digest);
    }
  }
  const matchesStoredBlock = (block: WorklogBlock, saved: Record<string, unknown> | undefined) => {
    if (typeof saved?.day !== "string" || typeof saved.text !== "string") {
      throw new WorklogVerificationError(block.id);
    }
    if (alternateDigests.has(block.id)) {
      if (worklogHash(saved.day + "\0" + saved.text) !== alternateDigests.get(block.id)) {
        throw new WorklogVerificationError(block.id);
      }
      if (saved.day !== block.day) {
        throw new WorklogConflict(block.id);
      }
      if (!sameWorklogMigrationText(saved.text, block.text)) {
        const closingMarker = "<!-- codex-worklog-entry:" + block.id + " -->";
        if (!options.dailySource || !/^[0-9a-f]{24}$/.test(block.id) ||
            !block.text.trimEnd().endsWith(closingMarker) ||
            block.text.match(/^<!-- codex-worklog-entry:/gm)?.length !== 1) {
          throw new WorklogConflict(block.id);
        }
        return false;
      }
    } else if (saved.day !== block.day || saved.text !== block.text) {
      throw new WorklogVerificationError(block.id);
    }
    return true;
  };
  if (options.replay && missing.length && missing.length !== blocks.length) {
    throw new WorklogConflict(blocks.find(block => find.get(block.id))!.id);
  }
  const destination = paths(root, previousMonth);
  if (!missing.length && !shifts.size) {
    const path = version(destination.live) ? destination.live : destination.archive;
    let needsVariant = false;
    if (!options.replay) {
      const verify = (image: DatabaseSync) => {
        if (options.verifyIntegrity) verifyIntegrity(image);
        const findBlock = image.prepare("SELECT day, text FROM blocks WHERE id = ?");
        for (const block of blocks) {
          if (!matchesStoredBlock(block, findBlock.get(block.id))) {
            needsVariant = true;
          }
        }
      };
      if (path === destination.live) {
        using image = new DatabaseSync(path);
        verify(image);
      } else {
        const archived = version(path);
        if (!archived) throw new Error("Missing Worklog archive for " + previousMonth + ".");
        if (prepared?.month !== previousMonth || prepared.version !== archived) {
          throw new RestoreWorklogMonth(previousMonth, archived);
        }
        using image = new DatabaseSync(prepared.path, { readOnly: true });
        verify(image);
      }
    }
    if (!needsVariant) {
      return { path, added: 0, recoveredBoundary };
    }
  }
  for (const id of options.supersedes ?? []) {
    if (blocks.some(block => block.id === id) || !find.get(id)) {
      throw new WorklogCorrectionError("The entry to supersede is missing or belongs to this Worklog submission.");
    }
  }
  if (!version(live)) {
    const archived = version(archive);
    if (archived) {
      if (prepared?.month !== month || prepared.version !== archived) {
        throw new RestoreWorklogMonth(month, archived);
      }
      renameSync(prepared.path, live);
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
  const insert = db.prepare("INSERT INTO journal.blocks (sequence, id, day, text) VALUES (?, ?, ?, ?)");
  const register = db.prepare("INSERT INTO identities (id, month, digest, exact_digest) VALUES (?, ?, ?, ?)");
  const stored = db.prepare("SELECT sequence, day, text FROM journal.blocks WHERE id = ?");
  const sequences = new Map<string, number | bigint>();
  if (shifts.size) {
    const remove = db.prepare("DELETE FROM journal.blocks WHERE id = ?");
    const unregister = db.prepare("DELETE FROM identities WHERE id = ?");
    stored.setReadBigInts(true);
    for (const { id, legacy } of shifts.values()) {
      const old = stored.get(legacy.id);
      if (!old || old.day !== legacy.day || typeof old.text !== "string" || typeof old.sequence !== "bigint" ||
          !sameWorklogMigrationText(old.text, legacy.text) ||
          find.get(legacy.id)?.exact_digest !== worklogHash(legacy.day + "\0" + old.text)) {
        throw new WorklogVerificationError(legacy.id);
      }
      sequences.set(id, old.sequence);
      remove.run(legacy.id);
      unregister.run(legacy.id);
    }
    // Insert into the original positions before allocating any new sequences.
    missing.sort((left, right) => Number(sequences.has(right.id)) - Number(sequences.has(left.id)));
  }
  for (const block of missing) {
    insert.run(sequences.get(block.id) ?? null, block.id, block.day, block.text);
    register.run(block.id, month, identityDigest(block.text), worklogHash(block.day + "\0" + block.text));
  }
  const confirmedBoundary = boundary && shifts.has(boundary.id);
  if (confirmedBoundary) {
    db.exec("CREATE TABLE IF NOT EXISTS recovered_boundaries (backup TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (backup, id)) STRICT");
    db.prepare("INSERT OR IGNORE INTO recovered_boundaries (backup, id) VALUES (?, ?)").run(boundary.backup, boundary.id);
  }
  let added = missing.length;
  if (!options.replay) {
    for (const block of blocks) {
      if (matchesStoredBlock(block, stored.get(block.id))) {
        continue;
      }
      // Keep the SQLite identity intact. A checkout with different newlines
      // must find the same Markdown version after an interrupted cleanup.
      const id = "markdown-" + worklogHash([block.id, block.day, normalizeWorklogLineEndings(block.text)].join("\0"));
      const previous = find.get(id);
      db.exec(`CREATE TABLE IF NOT EXISTS journal.markdown_variants (
        id TEXT PRIMARY KEY, original_id TEXT NOT NULL, source TEXT NOT NULL
      ) STRICT`);
      if (!previous) {
        insert.run(null, id, block.day, block.text);
        register.run(id, month, identityDigest(block.text), worklogHash(block.day + "\0" + block.text));
        db.prepare("INSERT INTO journal.markdown_variants VALUES (?, ?, ?)").run(id, block.id, options.dailySource!);
        added++;
      }
      const variant = stored.get(id);
      const origin = db.prepare("SELECT original_id, source FROM journal.markdown_variants WHERE id = ?").get(id);
      const identity = find.get(id);
      if (origin?.original_id !== block.id || !origin.source || identity?.month !== month ||
          variant?.day !== block.day || typeof variant.text !== "string" ||
          !sameWorklogMigrationText(variant.text, block.text) ||
          identity.exact_digest !== worklogHash(block.day + "\0" + variant.text)) {
        throw new WorklogVerificationError(id);
      }
    }
  }
  if (options.verifyIntegrity) verifyIntegrity(db, "journal");
  db.exec("COMMIT");
  return { path: live, added, recoveredBoundary: recoveredBoundary || Boolean(confirmedBoundary) };
}

export function writeWorklogBlocks(root: string, blocks: WorklogBlock[], options: WorklogInsertOptions = {}) {
  const attempt = (prepared?: PreparedMonth) => {
    try {
      return withLock(root, () => insertWorklogBlocks(root, blocks, options, prepared));
    } catch (error) {
      if (!(error instanceof RestoreWorklogMonth)) throw error;
      return error;
    }
  };
  let result = attempt();
  while (result instanceof RestoreWorklogMonth) {
    const request = result;
    const restores = join(root, ".restore-work");
    const control = join(restores, request.month);
    directory(restores, true);
    directory(control, true);
    result = withLock(control, () => {
      const current = attempt();
      if (!(current instanceof RestoreWorklogMonth)) return current;
      const { archive } = paths(root, current.month);
      const staged = join(control, "month.sqlite");
      // This directory is private to the month and guarded across processes.
      // The previous process may have died with a partially written image.
      for (const name of readdirSync(control)) {
        if (name === "month.sqlite" || /^\.month\.sqlite\.[0-9a-f-]{36}\.tmp$/.test(name)) {
          const abandoned = join(control, name);
          if (version(abandoned)) removeFile(abandoned);
        }
      }
      let packed: Buffer;
      try {
        packed = readBinary(archive);
      } catch (error) {
        // The live file or another generation may have won before opening gzip.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || version(archive) === current.version) throw error;
        return attempt();
      }
      try {
        writeAtomic(staged, gunzipSync(packed));
        return attempt({ month: current.month, path: staged, version: current.version });
      } finally {
        removeFile(staged);
      }
    });
  }
  return result;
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
    const variants = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'markdown_variants'").get();
    return db.prepare(`
      SELECT blocks.id, day, text ${variants ? ", original_id, source" : ""} FROM blocks
      ${variants ? "LEFT JOIN markdown_variants USING (id)" : ""}
      WHERE worklog_match(text)
      ORDER BY day, sequence
    `).all()
      .map(row => ({
        id: String(row.id), day: String(row.day), text: String(row.text),
        ...(row.original_id ? { originalId: String(row.original_id), source: String(row.source) } : {}),
      }));
  };
  return (options.month ? [options.month] : months(root)).flatMap(month => {
    const { live, archive } = paths(root, month);
    const snapshot = withLock(root, () => {
      recoverWorklogTransactions(root);
      if (version(live)) {
        using db = new DatabaseSync(live);
        if (hasBlocks(root, month, db)) return read(db);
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
    if (/^\.\d{4}-\d{2}\.sqlite\.gz\.[0-9a-f-]{36}\.tmp(?:\.sqlite)?$/.test(name)) {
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
      {
        using db = new DatabaseSync(live);
        if (hasBlocks(root, month, db)) return version(live);
      }
      removeFile(live);
    });
    if (!prior) continue;
    const temporary = join(root, "." + month + ".sqlite.gz." + randomUUID() + ".tmp");
    const restored = temporary + ".sqlite";
    try {
      const hash = createHash("sha256");
      try {
        await pipeline(
          createReadStream(live),
          hashStream(hash),
          createGzip(),
          createWriteStream(temporary, { flags: "wx" }),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && !version(live)) continue;
        throw error;
      }
      if (prior !== version(live)) continue;
      await verifyArchive(temporary, restored, hash.digest("hex"));
      const file = await open(temporary, "r+");
      try {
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
  const pending = archiving.get(root);
  if (pending) return pending;
  const task = archiveWorklog(root).catch(error => {
    console.warn("Could not archive AI Taskboard Worklog:", (error as Error).message);
  }).finally(() => archiving.delete(root));
  archiving.set(root, task);
  return task;
}
