import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { join, relative } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dependencyLink = join(root, "node_modules");
const instructionRoot = join(root, "src", "desktop", "agent-instructions");
const instructionDirs: string[] = [];
const instructions = new Map<string, { bytes: Buffer; stamp: string }>();
const expertLevels: string[][] = [];
const directories = ["", "src", "src/cli", "src/desktop", "src/desktop/locales"];
const files = new Map<string, { bytes: Buffer; stamp: string }>();
let dependencyTarget: string | undefined;
let pending: Promise<void> | undefined;
let previous = Promise.resolve();
let failed = false;
let onRecovery: (() => void) | undefined;

export function onCliSnapshotRecovery(notify: () => void) {
  onRecovery = notify;
}
export let snapshotEndpoint: string | undefined;
const executorChannels = new Set<() => void>();

// Windows sandboxes can deny access to the host pipe. Watch only for UUIDs
// in runTemp. Never write an answer through a path controlled by the executor.
export function openExecutorChannel(runTemp: string) {
  if (!snapshotEndpoint) {
    throw new Error("No running CLI snapshot owner.");
  }
  const requests = mkdtempSync(join(runTemp, "cli-"));
  const replies = mkdtempSync(join(root, "cli-"));
  const active = new Set<string>();
  let watcher: import("node:fs").FSWatcher | undefined;
  function close() {
    watcher?.close();
    watcher = undefined;
    executorChannels.delete(close);
    try {
      rmSync(replies, { recursive: true, force: true });
    } catch (error) {
      // The snapshot root is also removed at shutdown. Keep runTemp cleanup independent.
      console.warn("Could not remove CLI snapshot replies", error);
    }
  }
  async function respond(id: string) {
    const request = join(requests, id);
    const reply = join(replies, id);
    if (!existsSync(request)) {
      rmSync(reply, { force: true });
      return;
    }
    if (active.has(id) || existsSync(reply)) {
      return;
    }
    active.add(id);
    try {
      const result = await ensureCliSnapshot()!.then(() => "OK", snapshotFailure);
      if (watcher && existsSync(request)) {
        writeFileSync(reply + ".tmp", result, { flag: "wx" });
        renameSync(reply + ".tmp", reply);
      }
    } finally {
      active.delete(id);
    }
  }
  function failed(error: Error) {
    console.warn("CLI snapshot channel failed", error.message);
    close();
  }
  try {
    watcher = watch(requests, { persistent: false }, (event, name) => {
      if (watcher && event === "rename" && name && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(name)) {
        void respond(name).catch(failed);
      }
    });
    watcher.on("error", failed);
    executorChannels.add(close);
    return { requests, replies, close };
  } catch (error) {
    close();
    throw error;
  }
}

function stamp(stat: import("node:fs").BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

function captureInstructions(folder: string) {
  if (!lstatSync(folder).isDirectory()) {
    throw new Error("Invalid instruction directory: " + folder);
  }
  instructionDirs.push(folder);
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      captureInstructions(path);
    } else if (entry.isFile()) {
      const stat = lstatSync(path, { bigint: true });
      instructions.set(path, { bytes: readFileSync(path), stamp: stamp(stat) });
    } else {
      throw new Error("Invalid instruction source: " + path);
    }
  }
}

// Prompts can be built after the last CLI check. Keep this small tree separate
// so a CLI scan never races a synchronous repair or blocks unrelated commands.
export function prepareAgentInstructions() {
  if (instructionDirs.length) {
    for (const folder of [root, join(root, "src"), join(root, "src", "desktop"), ...instructionDirs]) {
      const stat = lstatSync(folder, { throwIfNoEntry: false });
      if (!stat && instructionDirs.includes(folder)) {
        mkdirSync(folder);
      } else if (!stat?.isDirectory()) {
        throw new Error("Invalid instruction directory: " + folder);
      }
    }
    for (const [path, saved] of instructions) {
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (stat && !stat.isFile()) {
        throw new Error("Invalid instruction source: " + path);
      }
      if (stat && stamp(stat) === saved.stamp) {
        continue;
      }
      const temporary = path + "." + randomUUID();
      try {
        writeFileSync(temporary, saved.bytes, { flag: "wx" });
        renameSync(temporary, path);
      } finally {
        rmSync(temporary, { force: true });
      }
      const restored = lstatSync(path, { bigint: true });
      if (!restored.isFile() || !readFileSync(path).equals(saved.bytes)) {
        throw new Error("Instruction mismatch: " + path);
      }
      saved.stamp = stamp(restored);
    }
  }
  return (name: "task-writing" | "executor") => {
    const path = join(instructionRoot, name + ".md");
    const bytes = instructionDirs.length ? instructions.get(path)?.bytes : readFileSync(path);
    const text = bytes?.toString("utf8").trim();
    if (!text) {
      throw new Error("Missing agent instructions: " + name);
    }
    return text;
  };
}

// Only bootstrap calls this, inside the private copy and before importing main.
// CLI imports desktop modules and locale catalogs and reads bundled expert assets.
export async function captureCliSnapshot() {
  if (files.size) throw new Error("CLI snapshot already captured");
  const paths = [join(root, "package.json")];
  for (const dir of directories.slice(2)) {
    for (const name of readdirSync(join(root, dir))) {
      if (/\.(ts|cjs|json)$/.test(name)) paths.push(join(root, dir, name));
    }
  }
  const captureExperts = (folder: string, depth = 0) => {
    (expertLevels[depth] ??= []).push(folder);
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        captureExperts(path, depth + 1);
      } else if (entry.isFile()) {
        paths.push(join(root, path));
      } else {
        throw new Error("Invalid expert source: " + path);
      }
    }
  };
  captureExperts("src/experts");
  captureInstructions(instructionRoot);
  const dependencies = lstatSync(dependencyLink);
  if (!dependencies.isSymbolicLink()) {
    throw new Error("Invalid CLI dependency junction");
  }
  dependencyTarget = readlinkSync(dependencyLink);
  for (const path of paths) {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile()) throw new Error("Invalid CLI source: " + relative(root, path));
    const bytes = deflateRawSync(readFileSync(path), { level: 1 });
    files.set(path, { bytes, stamp: stamp(stat) });
  }

  // Only the owner can repair the snapshot. Other processes may have read-only
  // access. A connection requests one check, with no command or path input.
  const endpoint = process.platform === "win32"
    ? "\\\\.\\pipe\\ai-taskboard-" + randomUUID()
    : join(root, "cli.sock");
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(30_000, () => socket.destroy());
    void ensureCliSnapshot()!.then(
      () => socket.end("OK"),
      error => socket.end(snapshotFailure(error)),
    );
  });
  server.listen(endpoint);
  await once(server, "listening");
  server.unref();
  snapshotEndpoint = endpoint;
  return () => {
    server.close();
    for (const close of executorChannels) {
      close();
    }
    failed = false;
    onRecovery = undefined;
    files.clear();
    instructions.clear();
    instructionDirs.length = 0;
    snapshotEndpoint = undefined;
    expertLevels.length = 0;
    dependencyTarget = undefined;
  };
}

export function snapshotFailure(error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  return "Cannot verify the running CLI version. " + reason;
}

async function verifyDependencies() {
  if (!dependencyTarget) {
    return;
  }
  const stat = await lstat(dependencyLink).catch(error => {
    if (error.code !== "ENOENT") {
      throw error;
    }
    return undefined;
  });
  if (stat) {
    if (!stat.isSymbolicLink()) {
      throw new Error("Invalid CLI dependency junction");
    }
    if (await readlink(dependencyLink) === dependencyTarget) {
      return;
    }
    await unlink(dependencyLink);
  }
  await symlink(dependencyTarget, dependencyLink, "junction");
  const restored = await lstat(dependencyLink);
  if (!restored.isSymbolicLink() || await readlink(dependencyLink) !== dependencyTarget) {
    throw new Error("CLI dependency junction mismatch");
  }
  console.warn("Restored missing or changed CLI dependency junction from the running version");
}

async function verify() {
  for (const dir of directories) {
    const stat = await lstat(join(root, dir));
    if (!stat.isDirectory()) throw new Error("Invalid CLI source directory: " + dir);
  }
  await verifyDependencies();
  // Check each parent before touching its children. Never repair through a junction.
  for (const level of expertLevels) {
    // Drain sibling mkdir calls before another scan can touch this level.
    const results = await Promise.allSettled(level.map(async dir => {
      const path = join(root, dir);
      const stat = await lstat(path).catch(error => {
        if (error.code !== "ENOENT") {
          throw error;
        }
        return undefined;
      });
      if (!stat) {
        await mkdir(path);
      } else if (!stat.isDirectory()) {
        throw new Error("Invalid CLI source directory: " + dir);
      }
    }));
    let missingParent: Error | undefined;
    for (const result of results) {
      if (result.status === "rejected") {
        if (result.reason?.code !== "ENOENT") {
          throw result.reason;
        }
        missingParent = result.reason;
      }
    }
    if (missingParent) {
      throw missingParent;
    }
  }
  const changed: string[] = [];
  await Promise.all(Array.from(files, async ([path, saved]) => {
    const stat = await lstat(path, { bigint: true }).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (stat && !stat.isFile()) throw new Error("Invalid CLI source: " + relative(root, path));
    if (!stat || stamp(stat) !== saved.stamp) changed.push(path);
  }));
  for (const path of changed) {
    const saved = files.get(path)!;
    const original = inflateRawSync(saved.bytes);
    const temporary = path + "." + randomUUID();
    try {
      await writeFile(temporary, original, { flag: "wx" });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile() || !(await readFile(path)).equals(original)) {
      throw new Error("CLI source mismatch: " + relative(root, path));
    }
    saved.stamp = stamp(stat);
    console.warn("Restored missing or changed CLI source from the running version:", relative(root, path));
  }
}

async function checkSnapshot() {
  // A cleanup can span several directories or reach files after mkdir.
  // Restart at the root so each retry checks ancestors for junctions again.
  const delays = [25, 100];
  for (let attempt = 0; ; attempt++) {
    try {
      await verify();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= delays.length) {
        failed = true;
        throw error;
      }
      await wait(delays[attempt]);
    }
  }
  if (failed) {
    failed = false;
    onRecovery?.();
  }
}

export function ensureCliSnapshot() {
  if (!files.size) return;
  // Only share a scan that has not started yet. A request arriving mid-scan
  // may already be missing a file that was present at the start of that scan.
  if (!pending) {
    pending = previous.then(() => {
      pending = undefined;
      return checkSnapshot();
    });
    // Report failure to this batch, but allow a later batch to check again.
    previous = pending.catch(() => {});
  }
  return pending;
}
