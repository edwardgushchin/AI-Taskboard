import { lstat, mkdir, open, readdir, readFile, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const scratchName = /^ai-taskboard-(?:chat|orchestrator)-(?:[a-zA-Z0-9]{6}|([1-9]\d*)-[a-f0-9]{32})$/;
const records = (profile: string) => join(profile, "attachment-scratch");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function identity(directory: string) {
  const stat = await lstat(directory, { bigint: true });
  if (stat.isDirectory()) return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
}

function pendingMarker(directory: string, id: string) {
  return join(directory, ".registering-" + id.replaceAll("/", "-"));
}

export async function createAttachmentScratch(profile: string, kind: "chat" | "orchestrator", root = tmpdir()) {
  const parent = await realpath(root);
  await mkdir(records(profile), { recursive: true, mode: 0o700 });
  const name = "ai-taskboard-" + kind + "-" + process.pid + "-" + randomBytes(16).toString("hex");
  const directory = join(parent, name);
  const receipt = join(records(profile), name);
  const file = await open(receipt, "wx", 0o600);
  let created = false;
  let id: string | undefined;
  let marked = false;
  try {
    try {
      // The newline commits the parent before mkdir. Only a complete JSON object authorizes recursive cleanup.
      await file.writeFile('{"parent":' + JSON.stringify(parent) + '\n');
      await mkdir(directory, { mode: 0o700 });
      created = true;
      id = await identity(directory);
      if (!id) throw new Error("Could not identify the temporary attachment directory.");
      // Bind the in-progress write to this directory even if the JSON is truncated.
      await mkdir(pendingMarker(directory, id), { mode: 0o700 });
      marked = true;
      await file.writeFile("," + JSON.stringify({ id, pid: process.pid }).slice(1));
    } finally {
      await file.close();
    }
    await rmdir(pendingMarker(directory, id));
    return directory;
  } catch (error) {
    if (created && (!id || await identity(directory) === id)) {
      if (marked && id) await rmdir(pendingMarker(directory, id));
      await rmdir(directory);
    }
    await unlink(receipt);
    throw error;
  }
}

function ownerExited(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  return false;
}

async function removeRegistered(profile: string, name: string, requestedDirectory?: string) {
  const match = scratchName.exec(name);
  if (!match) return;
  const creator = Number(match[1]);
  if (match[1] && requestedDirectory === undefined && !ownerExited(creator)) return;
  const receipt = join(records(profile), name);
  try {
    const info = await lstat(receipt);
    if (!info.isFile() || info.size > 4096) return;
    const data = await readFile(receipt, "utf8");
    if (match[1] && (!data.includes("\n") || !data.endsWith("}"))) {
      if (requestedDirectory !== undefined) return;
      const end = data.indexOf("\n");
      if (end !== -1) {
        const { parent } = JSON.parse(data.slice(0, end) + "}");
        if (typeof parent !== "string" || !isAbsolute(parent) || await realpath(parent) !== parent) return;
        try {
          const directory = join(parent, name);
          const current = await identity(directory);
          if (!current || current.split("/")[1] === "0") return;
          // A replacement cannot prove ownership with the old marker.
          await rmdir(pendingMarker(directory, current));
          if (await identity(directory) === current) await rmdir(directory);
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
      await unlink(receipt);
      return;
    }
    const { parent, id, pid } = JSON.parse(data);
    if (match[1] && creator !== pid) return;
    if (typeof parent !== "string" || !isAbsolute(parent) || typeof id !== "string" ||
        (requestedDirectory === undefined
          ? id.split("/")[1] === "0" || (!match[1] && !ownerExited(pid)) || await realpath(parent) !== parent
          : parent !== dirname(requestedDirectory) || pid !== process.pid)) return;
    const directory = join(parent, name);
    // A partial removal must keep its receipt. Recheck identity even after a sharing violation.
    for (let attempt = 0; ; attempt++) {
      const current = await identity(directory).catch(error => { if (!missing(error)) throw error; return null; });
      if (current === null) break;
      if (current !== id) return;
      try { await rm(directory, { recursive: true, force: true }); break; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (attempt >= 3 || !["EBUSY", "EPERM", "ENOTEMPTY", "EMFILE", "ENFILE", "EACCES"].includes(code)) throw error;
        await delay(100 * (attempt + 1));
      }
    }
    await unlink(receipt);
  } catch (error) { if (!missing(error)) throw error; }
}

export function removeAttachmentScratch(profile: string, directory: string) {
  return removeRegistered(profile, basename(directory), directory);
}

export async function recoverAttachmentScratch(profile: string) {
  const registry = records(profile);
  let entries;
  try { entries = await readdir(registry, { withFileTypes: true }); }
  catch (error) { if (missing(error)) return; throw error; }
  for (const entry of entries) {
    if (!entry.isFile() || !scratchName.test(entry.name)) continue;
    try {
      await removeRegistered(profile, entry.name);
    } catch (error) {
      if (!missing(error)) console.warn("Attachment scratch recovery: %s (%s)", entry.name,
        (error as NodeJS.ErrnoException).code ?? (error as Error).name);
    }
  }
}
