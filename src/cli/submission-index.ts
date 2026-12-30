import { dependencyFailure } from "./dependency-failure.ts";
import { spawnSync } from "node:child_process";
import type { SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, copyFileSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync,
  statSync, utimesSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { hostname } from "node:os";
import { isSea } from "node:sea";
import { StringDecoder } from "node:string_decoder";
import { git, resolveCommit } from "./git.ts";
import { TaskboardError } from "./model.ts";
import { directory, exists, removeFile, writeJson } from "./storage.ts";
import type { BoardStore } from "./storage.ts";
import { gitStatus } from "./worktree.ts";
import {
  currentWindowsBootId, jobExitedSuffix, jobGuardSuffix, jobReadySuffix, submissionJobRegistration, watchSubmissionJob,
  windowsWritersExited,
} from "./submission-index-job.ts";

const indexName = /^\.index-([1-9][0-9]{0,9})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const receiptSuffix = ".finished";
const ownerSuffix = ".owner.json";
const traceSuffix = ".git-trace";
const gitIndexHeader = Buffer.from("DIRC");
export const submissionIndexCommand = "submission-index-worker";

interface IndexSnapshot {
  head: string;
  tree: string;
  paths: string[];
  base?: string;
  commitMessage?: string;
  diff?: string;
}

interface IndexOwner {
  version: 1;
  name: string;
  host: string;
  worker: number;
  flight?: string;
  job?: true;
}

function completionRecord(name: string): string {
  return "taskboard submission index finished v1: " + name + "\n";
}

function isIndexFile(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) {
    return true;
  }
  if (!entry.isFile()) {
    return false;
  }
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(gitIndexHeader.length);
    const length = readSync(fd, header, 0, header.length, 0);
    return header.subarray(0, length).equals(gitIndexHeader.subarray(0, length));
  } finally {
    closeSync(fd);
  }
}

function pidExited(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1 || pid > 2_147_483_647) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function readSmallFile(path: string, maxBytes: number): string | undefined {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry?.isFile() && entry.size <= maxBytes) {
    return readFileSync(path, "utf8");
  }
}

function indexOwner(index: string, name: string): IndexOwner | undefined {
  const data = readSmallFile(index + ownerSuffix, 2048);
  if (!data) {
    return;
  }
  const owner = JSON.parse(data) as Partial<IndexOwner> | null;
  if (owner?.version === 1 && owner.name === name && owner.host === hostname() &&
      typeof owner.worker === "number" && Number.isInteger(owner.worker) && owner.worker > 0 && owner.worker <= 2_147_483_647 &&
      (owner.job === undefined || owner.job === true) &&
      (owner.flight === undefined || typeof owner.flight === "string" && /^[0-9a-f]{32}$/.test(owner.flight))) {
    return owner as IndexOwner;
  }
}

function *traceLines(fd: number, size: number): Generator<string> {
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.alloc(64 * 1024);
  let pending = "";
  for (let offset = 0; offset < size;) {
    const length = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!length) {
      throw new Error("Git trace changed while being read.");
    }
    offset += length;
    const lines = (pending + decoder.write(buffer.subarray(0, length))).split("\n");
    pending = lines.pop()!;
    if (pending.length > 1024 * 1024) {
      throw new Error("An individual Git trace record is too long.");
    }
    yield* lines;
  }
  if (pending || decoder.end()) {
    throw new Error("The Git trace ends with an incomplete record.");
  }
}

function recordedWritersExited(lines: Iterable<string>, flight: string): boolean {
  const prefix = flight + "/";
  const pids = new Set<number>();
  const children = new Set<string>();
  let root: string | undefined;
  for (const line of lines) {
    const event = JSON.parse(line) as { event?: string; sid?: string; child_id?: number } | null;
    if (typeof event?.sid !== "string" || !event.sid.startsWith(prefix)) {
      continue;
    }
    const ancestry = event.sid.slice(prefix.length).split("/");
    const match = /-P([0-9a-fA-F]{8})$/.exec(ancestry.at(-1)!);
    if (!match) {
      return false;
    }
    pids.add(Number.parseInt(match[1], 16));
    if (event.event === "start" && ancestry.length === 1) {
      if (root && root !== event.sid) {
        return false;
      }
      root = event.sid;
    }
    if (event.event === "child_start" || event.event === "child_exit") {
      if (!Number.isInteger(event.child_id)) {
        return false;
      }
      const child = event.sid + ":" + event.child_id;
      if (event.event === "child_start") {
        children.add(child);
      } else if (!children.delete(child)) {
        return false;
      }
    }
  }
  return Boolean(root) && children.size === 0 && [...pids].every(pidExited);
}

function gitWritersExited(index: string, flight: string): boolean {
  const trace = index + traceSuffix;
  if (!lstatSync(trace, { throwIfNoEntry: false })?.isFile()) {
    return false;
  }
  const fd = openSync(trace, "r");
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!recordedWritersExited(traceLines(fd, Number(before.size)), flight)) {
      return false;
    }
    // A child may start between reading the events and checking the PIDs.
    const after = lstatSync(trace, { bigint: true });
    return after.isFile() && before.dev === after.dev && before.ino === after.ino &&
      before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
  } finally {
    closeSync(fd);
  }
}

function submissionJobExited(index: string, name: string): boolean {
  return submissionJobRegistration(readSmallFile(index + jobExitedSuffix, 256), name) !== undefined;
}

function jobWritersExited(index: string, name: string, currentBootId: () => string | undefined): boolean {
  const ready = submissionJobRegistration(readSmallFile(index + jobReadySuffix, 256), name);
  const guard = submissionJobRegistration(readSmallFile(index + jobGuardSuffix, 256), name);
  if (!ready?.bootId || ready.bootId !== guard?.bootId) {
    return false;
  }
  const current = currentBootId();
  if (!current) {
    return false;
  }
  if (current !== ready.bootId) {
    return true;
  }
  return ready.pid !== undefined && guard.pid !== undefined && pidExited(ready.pid) && pidExited(guard.pid) &&
    ready.sequence !== undefined && ready.sequence === guard.sequence && windowsWritersExited(ready.sequence);
}

function removeUnusedIndex(
  pending: string, name: string, cliExited = true, currentBootId?: () => string | undefined,
): void {
  const index = join(pending, name);
  const receipt = index + receiptSuffix;
  const expected = completionRecord(name);
  const finished = readSmallFile(receipt, Buffer.byteLength(expected)) === expected;
  const owner = indexOwner(index, name);
  const jobExited = owner?.job && submissionJobExited(index, name);
  const confirmedExit = owner?.job && currentBootId && (!jobExited || !cliExited) &&
    jobWritersExited(index, name, currentBootId);
  if (!confirmedExit) {
    if (!cliExited || (owner?.job && !jobExited)) {
      return;
    }
    if (!finished) {
      if (!owner || !pidExited(owner.worker)) {
        return;
      }
      if (!jobExited && owner.flight !== undefined && !gitWritersExited(index, owner.flight)) {
        return;
      }
    }
  }
  if (owner && (confirmedExit || !finished)) {
    const latest = indexOwner(index, name);
    if (latest?.worker !== owner.worker || latest.flight !== owner.flight || latest.job !== owner.job) {
      return;
    }
  }
  const lock = index + ".lock";
  if (isIndexFile(index) && isIndexFile(lock)) {
    removeFile(index);
    removeFile(lock);
    removeFile(receipt);
    if (owner) {
      removeFile(index + traceSuffix);
      for (const suffix of [jobReadySuffix, jobGuardSuffix, jobExitedSuffix]) {
        const record = index + suffix;
        if (submissionJobRegistration(readSmallFile(record, 256), name)) {
          removeFile(record);
        }
      }
      removeFile(index + ownerSuffix);
    }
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
  let bootId: string | undefined;
  let checkedBoot = false;
  const currentBootId = () => {
    if (!checkedBoot) {
      checkedBoot = true;
      bootId = currentWindowsBootId();
    }
    return bootId;
  };
  for (const receipt of names) {
    const suffix = receipt.endsWith(ownerSuffix) ? ownerSuffix : receiptSuffix;
    if (!receipt.endsWith(suffix)) {
      continue;
    }
    const name = receipt.slice(0, -suffix.length);
    const owner = indexName.exec(name);
    if (!owner || owner[0] !== name) {
      continue;
    }
    try {
      removeUnusedIndex(pending, name, pidExited(Number(owner[1])), currentBootId);
    } catch {
      // Keep busy files for a later pass and continue with other candidates.
    }
  }
}

export function submissionIndexSnapshot(store: BoardStore, path: string, target: string | undefined, includeDiff: boolean): IndexSnapshot {
  const pending = store.subdirectory("pending");
  const name = ".index-" + process.pid + "-" + randomUUID();
  const prefix = isSea() ? [] : ["--disable-warning=ExperimentalWarning", process.argv[1]];
  // Node's synchronous launcher supports detached even though its types omit it.
  // On Windows a non-detached worker dies with the parent CLI's job.
  const options: SpawnSyncOptionsWithStringEncoding & { detached: true } = {
    cwd: path,
    input: JSON.stringify({ name, target, includeDiff }),
    encoding: "utf8",
    detached: true,
    windowsHide: true,
    maxBuffer: 385 * 1024 * 1024,
  };
  try {
    const result = spawnSync(process.execPath, [
      ...prefix, "--project", store.location.root, "--json", submissionIndexCommand, "--stdin",
    ], options);
    if (result.error || !result.stdout) {
      const missing = dependencyFailure(result.stderr ?? "");
      if (missing) {
        throw new TaskboardError("CLI_UNAVAILABLE", missing);
      }
      throw new TaskboardError("GIT_FAILED", "The submission index worker did not return a result.", {
        code: (result.error as NodeJS.ErrnoException | undefined)?.code, exitCode: result.status, signal: result.signal,
      });
    }
    const reply = JSON.parse(result.stdout) as { ok: true; data: IndexSnapshot } |
      { ok: false; error: { code: string; message: string; details?: unknown } };
    if (!reply.ok) {
      throw new TaskboardError(reply.error.code, reply.error.message, reply.error.details);
    }
    return reply.data;
  } finally {
    const index = join(pending, name);
    const owner = indexOwner(index, name);
    if (owner?.job && readSmallFile(index + receiptSuffix, 256) === completionRecord(name)) {
      // A successful worker has stopped. Let the watcher observe its exit
      // without delaying a snapshot indefinitely if a descendant still lives.
      const deadline = performance.now() + 500;
      const gate = new Int32Array(new SharedArrayBuffer(4));
      while (!submissionJobExited(index, name) && performance.now() < deadline) {
        Atomics.wait(gate, 0, 0, 25);
      }
    }
    removeUnusedIndex(pending, name);
  }
}

// This process waits for Git independently of the parent CLI. Only it can
// confirm that all Git invocations using this index returned.
export async function runSubmissionIndexWorker(project: string, input: Record<string, unknown>): Promise<IndexSnapshot> {
  const { name, target, includeDiff } = input;
  const match = typeof name === "string" ? indexName.exec(name) : null;
  if (typeof name !== "string" || !match || match[0] !== name || Number(match[1]) !== process.ppid ||
      !isAbsolute(project) || typeof includeDiff !== "boolean" ||
      (target !== undefined && (typeof target !== "string" || !target.startsWith("refs/heads/")))) {
    throw new TaskboardError("INVALID_INPUT", "Invalid submission index worker input.");
  }

  const board = join(project, ".tasks");
  const pending = join(board, "pending");
  directory(board);
  directory(pending);
  const path = process.cwd();
  const temporary = join(pending, name);
  const ownerPath = temporary + ownerSuffix;
  const trace = temporary + traceSuffix;
  if ([temporary, temporary + ".lock", temporary + receiptSuffix, ownerPath, trace,
    temporary + jobReadySuffix, temporary + jobGuardSuffix, temporary + jobExitedSuffix].some(exists)) {
    throw new TaskboardError("INVALID_STORAGE_PATH", "The temporary index path is already in use.");
  }
  const owner: IndexOwner = { version: 1, name, host: hostname(), worker: process.pid };
  writeFileSync(ownerPath, JSON.stringify(owner), { flag: "wx", mode: 0o600, flush: true });
  writeFileSync(trace, "", { flag: "wx", mode: 0o600 });
  if (await watchSubmissionJob(project, temporary, name)) {
    owner.job = true;
    writeJson(ownerPath, owner);
  }
  let knownExit = true;
  const indexGit = (args: string[]) => {
    const flight = randomUUID().replaceAll("-", "");
    writeJson(ownerPath, { ...owner, flight });
    return git(path, args, {
      GIT_INDEX_FILE: temporary,
      GIT_TRACE2_PARENT_SID: flight,
      GIT_TRACE2_EVENT: trace,
      GIT_TRACE2_ENV_VARS: "",
      GIT_TRACE2_CONFIG_PARAMS: "",
    }, {
      // The snapshot's enclosing Windows job accounts for Git's descendants.
      // Avoid putting Git in libuv's separate, breakaway-enabled inner job.
      detached: owner.job,
      uncertainExit: () => {
        knownExit = false;
      },
    });
  };
  try {
    // Attach the outer Windows job before the first non-detached child
    // can initialize libuv's process-local, kill-on-close job.
    const head = resolveCommit(path, "HEAD");
    if (!head) {
      throw new TaskboardError("GIT_FAILED", "The task branch has no commit.");
    }
    const index = git(path, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).trimEnd();
    const original = statSync(index, { bigint: true, throwIfNoEntry: false });
    if (original) {
      copyFileSync(index, temporary, constants.COPYFILE_EXCL);
      // Git rechecks same-size files dated at or after the index. Round down
      // so copying the index never moves that cutoff past a concurrent edit.
      const cutoff = Number(original.mtimeMs) / 1000;
      utimesSync(temporary, cutoff, cutoff);
    } else {
      indexGit(["read-tree", head]);
    }
    indexGit(["add", "-A", "--", "."]);
    const tree = indexGit(["write-tree"]).trim();
    const changedPaths = (range: string[]) => indexGit(["diff", "--no-renames", "--name-only", "-z", ...range])
      .split("\0").filter(Boolean);
    let range = ["--cached", head];
    let paths = changedPaths(range);
    let base: string | undefined;
    let commitMessage: string | undefined;
    if (!paths.length && target && !gitStatus(path).length) {
      base = git(path, ["merge-base", target, head]).trim();
      range = [base, head];
      paths = changedPaths(range);
      if (paths.length) {
        commitMessage = git(path, ["show", "-s", "--format=%B", head]).trimEnd();
      }
    }
    if (paths.some(name => /^\.tasks(?:\/|$)/i.test(name))) {
      throw new TaskboardError("TRACKED_BOARD", "The submission would commit paths under .tasks.");
    }
    const diff = includeDiff
      ? indexGit(["diff", "--no-ext-diff", "--no-textconv", "--binary", ...range]) : undefined;
    return { head, tree, paths, base, commitMessage, diff };
  } finally {
    if (knownExit) {
      writeFileSync(temporary + receiptSuffix, completionRecord(name), { flag: "wx", flush: true });
    }
  }
}
