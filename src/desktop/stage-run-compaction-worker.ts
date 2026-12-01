import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, lstatSync, readdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { workerData } from "node:worker_threads";
import { createGunzip, createGzip } from "node:zlib";
import { codexThreadPattern, taskIdPattern, TaskboardError } from "../cli/model.ts";
import { directory, exists, readJson, removeFile, withLock, withRuntimeLock } from "../cli/storage.ts";
import { isRuntimeRecord, runtimeEntries } from "./board-runtime.ts";
import { stageRunWriterPath } from "./stage-run-history.ts";

const project = workerData as string;
const board = join(project, ".tasks");
const root = join(board, "stage-run-history");
const scratchName = /^\.([0-9a-f-]{36})\.json\.gz\.[0-9a-f-]{36}\.tmp$/i;

function writerFinished(path: string, id: string): boolean {
  const marker = stageRunWriterPath(path);
  if (exists(marker)) {
    const pid = readJson(marker);
    if (pid === "closed") return true;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1 || pid > 0x7fff_ffff) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  if (!exists(join(board, "runtime.json"))) return true;
  // Older profiles did not leave a writer marker. Their surviving provider can
  // protect an active slot. Wait for reconciliation if its turn is still unknown.
  return !runtimeEntries(project).some(entry =>
    (!isRuntimeRecord(entry) && entry.owner !== process.pid) ||
    (entry.kind === "queue" && entry.task === id && entry.confirmPreviousTurn && !entry.stoppedTurn));
}

function fingerprint(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error("Expected a regular stage history file.");
  return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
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

async function compact(path: string, id: string) {
  if (!writerFinished(path, id)) return;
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
      if (!writerFinished(path, id) || fingerprint(path) !== original) return;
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
  if (!exists(root)) return;
  directory(board);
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
        for (const name of readdirSync(folder)) {
          const path = join(folder, name);
          try {
            const scratch = scratchName.exec(name);
            if (scratch && codexThreadPattern.test(scratch[1])) {
              if (lstatSync(path).isFile()) removeFile(path);
            } else if (name.endsWith(".json.writer") && codexThreadPattern.test(name.slice(0, -12))) {
              const source = path.slice(0, -7);
              if (!exists(source) && writerFinished(source, id)) removeFile(path);
            } else if (name.endsWith(".json") && codexThreadPattern.test(name.slice(0, -5))) {
              await compact(path, id);
            }
          } catch (error) {
            if (!(error instanceof TaskboardError && error.code === "BOARD_BUSY")) {
              console.warn("Could not compact specialist activity:", (error as Error).message);
            }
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
}
