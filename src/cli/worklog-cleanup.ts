import { createReadStream, createWriteStream, lstatSync, mkdtempDisposableSync, unlinkSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { directory, withLock } from "./storage.ts";
import { parseDiary, validDay } from "./worklog-migration.ts";
import { scheduleWorklogArchive } from "./worklog-sqlite.ts";

const temporary = /^\.(\d{4}-\d{2}-\d{2})\.md\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;

function fingerprint(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Expected a private regular file");
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

function checkPath(root: string, path: string, day: string) {
  directory(dirname(root));
  directory(root);
  directory(dirname(dirname(path)));
  directory(dirname(path));
  if (lstatSync(join(dirname(path), "." + day + ".lock"), { throwIfNoEntry: false })) {
    throw new Error("Diary locked");
  }
}

// Keep one block and one stream chunk. Only accept the ordinary trailing-marker format.
async function compare(path: string, day: string, database: string, signal?: AbortSignal) {
  using db = new DatabaseSync(database, { readOnly: true });
  const match = db.prepare("SELECT 1 FROM blocks WHERE id = ? AND day = ? AND CAST(text AS BLOB) = ?");
  let header: Buffer | undefined;
  let pending: Buffer = Buffer.alloc(0);
  function consume(bytes: Buffer) {
    if (!header) {
      if (!bytes.equals(Buffer.from("# Codex Worklog — " + day + "\n\n")) &&
          !bytes.equals(Buffer.from("# Codex Worklog — " + day + "\r\n\r\n"))) {
        throw new Error("Unexpected diary header");
      }
      header = bytes;
      return;
    }
    const { blocks } = parseDiary(Buffer.concat([header, bytes]), { path, day });
    const block = blocks[0];
    if (blocks.length !== 1 || !block || !match.get(block.id, day, Buffer.from(block.text))) {
      throw new Error("No exact SQLite match");
    }
  }
  for await (const chunk of createReadStream(path, { signal, highWaterMark: 32768 })) {
    let offset = Math.max(0, pending.length - 3);
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      const next = pending.indexOf("\n## ", offset);
      if (next < 0) break;
      consume(pending.subarray(0, next + 1));
      pending = pending.subarray(next + 1);
      offset = 0;
    }
    if (pending.length > 1024 * 1024) throw new Error("Oversized or incomplete block");
  }
  if (!header) throw new Error("Missing diary entries");
  consume(pending);
}

async function verify(root: string, path: string, day: string, signal?: AbortSignal) {
  checkPath(root, path, day);
  const source = fingerprint(path);
  const live = join(root, day.slice(0, 7) + ".sqlite");
  const database = fingerprint(live) ? live : live + ".gz";
  const before = fingerprint(database);
  if (!before || !source) throw new Error("Missing diary or SQLite month");
  if (database === live) {
    await compare(path, day, live, signal);
  } else {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "worklog-check-"));
    const image = join(scratch.path, "month.sqlite");
    await pipeline(createReadStream(database), createGunzip(), createWriteStream(image), { signal });
    checkPath(root, path, day);
    if (source !== fingerprint(path)) throw new Error("Diary changed");
    await compare(path, day, image, signal);
  }
  checkPath(root, path, day);
  withLock(root, () => {
    signal?.throwIfAborted();
    checkPath(root, path, day);
    if (before !== fingerprint(database) || (database !== live && fingerprint(live)) ||
        source !== fingerprint(path)) {
      throw new Error("Diary or SQLite month changed");
    }
    unlinkSync(path);
  }, 0);
}

export async function cleanTemporaryDiaries(project: string, signal?: AbortSignal) {
  const root = join(project, ".tasks", "worklog");
  directory(dirname(root));
  directory(root);
  await scheduleWorklogArchive(root);
  for await (const year of await opendir(root)) {
    if (signal?.aborted) return;
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    const parent = join(root, year.name);
    directory(parent);
    for await (const month of await opendir(parent)) {
      if (!month.isDirectory() || !/^\d{2}$/.test(month.name)) continue;
      const folder = join(parent, month.name);
      directory(folder);
      for await (const entry of await opendir(folder)) {
        if (signal?.aborted) return;
        if (!/\.tmp$/i.test(entry.name)) continue;
        const path = join(folder, entry.name);
        try {
          const day = temporary.exec(entry.name)?.[1];
          if (!day || !validDay(day) || !day.startsWith(year.name + "-" + month.name + "-")) {
            throw new Error("Unknown temporary diary name");
          }
          await verify(root, path, day, signal);
        } catch (error) {
          if (!signal?.aborted) console.warn("Keeping Worklog file:", path, (error as Error).message);
        }
      }
    }
  }
}
