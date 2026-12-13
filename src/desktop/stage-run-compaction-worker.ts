import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, lstatSync, readdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { parentPort, workerData } from "node:worker_threads";
import { createGunzip, createGzip, gunzipSync } from "node:zlib";
import { codexThreadPattern, taskIdPattern, TaskboardError } from "../cli/model.ts";
import { directory, exists, readBinary, readJson, removeFile, withLock, withRuntimeLock, writeJson } from "../cli/storage.ts";
import { stageRunWriterPath } from "./stage-run-history.ts";
import { stageJournalMatches, stageScratch, writerFinished } from "./stage-run-recovery.ts";

const { project, inspectScratch } = workerData as { project: string; inspectScratch: boolean };
const board = join(project, ".tasks");
const root = join(board, "stage-run-history");
const inspectionLimit = 8 * 1024 * 1024;
let inspectionDeferred = false;

function fingerprint(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error("Expected a regular stage history file.");
  return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function readSnapshot(path: string, compressed: boolean) {
  const stamp = fingerprint(path);
  if (lstatSync(path).size > inspectionLimit) throw new Error("Journal exceeds the automatic comparison limit.");
  const bytes = readBinary(path);
  return { stamp, data: compressed ? gunzipSync(bytes, { maxOutputLength: inspectionLimit }) : bytes };
}

function reconcileScratch(path: string, session: string, compressed: boolean, id: string) {
  const source = join(dirname(path), session + ".json");
  if (!lstatSync(path).isFile()) return;
  if (!writerFinished(project, source, id)) {
    inspectionDeferred = true;
    return;
  }
  const candidate = readSnapshot(path, compressed);
  if (!stageJournalMatches(candidate.data, session)) {
    console.warn("Preserved an unrecognized specialist journal:", path);
    return;
  }
  const published = exists(source) ? source : source + ".gz";
  if (!exists(published)) {
    console.warn("Preserved an unpublished specialist journal:", path);
    return;
  }
  const saved = readSnapshot(published, published !== source);
  if (!candidate.data.equals(saved.data)) {
    console.warn("Preserved a distinct specialist journal:", path);
    return;
  }
  // The comparison does not hold up other writers or the backup snapshot.
  withRuntimeLock(board, () => {
    if (writerFinished(project, source, id) && fingerprint(path) === candidate.stamp && fingerprint(published) === saved.stamp) {
      removeFile(path);
    }
  }, 0);
}

function reconcileRuntimeScratch(path: string) {
  const target = join(board, "runtime.json");
  // All runtime writers use this lock. A temporary name that disappears before
  // the lock is acquired belongs to a completed or failed live transaction.
  const pair = withRuntimeLock(board, () => {
    if (!exists(path) || !lstatSync(path).isFile()) return;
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
    if (fingerprint(path) === pair.candidate && fingerprint(target) === pair.published) removeFile(path);
  }, 0);
}

function reportFailure(path: string, error: unknown, wasInspecting: boolean) {
  if (error instanceof TaskboardError && error.code === "BOARD_BUSY") {
    if (wasInspecting) inspectionDeferred = true;
  } else if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
    console.warn("Could not reconcile board storage:", path, (error as Error).message);
  }
}

async function matchesArchive(archive: string, digest: string) {
  try {
    fingerprint(archive);
    const hash = createHash("sha256");
    await pipeline(createReadStream(archive), createGunzip(), async input => {
      for await (const chunk of input) hash.update(chunk);
    });
    return hash.digest("hex") === digest;
  } catch {
    return false;
  }
}

function publishPending(source: string, session: string) {
  const pending = source + ".pending";
  if (exists(source)) fingerprint(source);
  const stamp = fingerprint(pending);
  if (!stageJournalMatches(readBinary(pending), session, true)) throw new Error("Invalid final specialist journal.");
  // While the pending file exists readers prefer it and compaction skips the old source.
  withRuntimeLock(board, () => {
    if (fingerprint(pending) !== stamp) return;
    if (exists(source)) fingerprint(source);
    writeJson(stageRunWriterPath(source), "closed");
    renameSync(pending, source);
  }, 0);
}

async function compact(path: string, id: string) {
  if (!writerFinished(project, path, id)) return;
  const original = fingerprint(path);
  if (!Array.isArray(readJson(path))) return;
  const archive = path + ".gz";
  const temporary = join(dirname(path), "." + basename(archive) + "." + randomUUID() + ".tmp");
  try {
    const hash = createHash("sha256");
    await pipeline(createReadStream(path), async function* (input) {
      for await (const chunk of input) {
        hash.update(chunk);
        yield chunk;
      }
    }, createGzip({ level: 3 }), createWriteStream(temporary, { flags: "wx", flush: true }));
    if (!await matchesArchive(temporary, hash.digest("hex"))) {
      throw new Error("Compressed stage history failed verification.");
    }

    // Backup takes the same runtime lock around its inventory and copy.
    withRuntimeLock(board, () => {
      if (!writerFinished(project, path, id) || fingerprint(path) !== original) return;
      if (exists(archive)) fingerprint(archive);
      renameSync(temporary, archive);
      removeFile(path);
      removeFile(stageRunWriterPath(path));
    }, 0);
  } finally {
    removeFile(temporary);
  }
}

async function sweep() {
  if (!exists(board)) return;
  directory(board);
  if (inspectScratch) {
    for (const name of readdirSync(board)) {
      const match = /^\.runtime\.json\.([0-9a-f-]{36})\.tmp$/i.exec(name);
      if (!match || !codexThreadPattern.test(match[1])) continue;
      const path = join(board, name);
      try { reconcileRuntimeScratch(path); }
      catch (error) { reportFailure(path, error, true); }
    }
  }
  if (!exists(root)) return;
  directory(root);
  // Only one profile can compact this board, including across worker restarts.
  await withLock(root, async () => {
    for (const id of readdirSync(root)) {
      if (!taskIdPattern.test(id)) continue;
      const task = join(root, id);
      if (!lstatSync(task).isDirectory()) continue;
      for (const phase of ["work", "review"]) {
        const folder = join(task, phase);
        if (!exists(folder) || !lstatSync(folder).isDirectory()) continue;
        const names = readdirSync(folder);
        for (const name of names) {
          const path = join(folder, name);
          const scratch = name.startsWith(".") && stageScratch(name);
          try {
            if (scratch) {
              if (inspectScratch) reconcileScratch(path, scratch.session, scratch.compressed, id);
            } else if (name.endsWith(".json.pending") && codexThreadPattern.test(name.slice(0, -13))) {
              const source = path.slice(0, -8);
              publishPending(source, name.slice(0, -13));
              await compact(source, id);
            } else if (name.endsWith(".json.writer") && codexThreadPattern.test(name.slice(0, -12))) {
              const source = path.slice(0, -7);
              const session = name.slice(0, -12);
              if (!exists(source) && writerFinished(project, source, id) &&
                  !names.some(other => other.startsWith("." + session + ".") && stageScratch(other))) removeFile(path);
            } else if (name.endsWith(".json") && codexThreadPattern.test(name.slice(0, -5))) {
              await compact(path, id);
            }
          } catch (error) {
            reportFailure(path, error, Boolean(inspectScratch && scratch));
          }
        }
      }
    }
  }, 0);
}

try {
  await sweep();
} catch (error) {
  if (!(error instanceof TaskboardError && error.code === "BOARD_BUSY")) throw error;
  inspectionDeferred = inspectScratch;
}
if (inspectionDeferred) parentPort?.postMessage("inspection-deferred");
