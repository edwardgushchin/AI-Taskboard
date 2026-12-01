import { spawnSync } from "node:child_process";
import type { SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, lstatSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isSea } from "node:sea";
import { git, resolveCommit } from "./git.ts";
import { TaskboardError } from "./model.ts";
import { directory, exists, removeFile } from "./storage.ts";
import type { BoardStore } from "./storage.ts";
import { gitStatus } from "./worktree.ts";

const indexName = /^\.index-([1-9][0-9]{0,9})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const receiptSuffix = ".finished";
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

function removeFinishedIndex(pending: string, name: string): void {
  const index = join(pending, name);
  const receipt = index + receiptSuffix;
  const expected = completionRecord(name);
  const entry = lstatSync(receipt, { throwIfNoEntry: false });
  if (!entry?.isFile() || entry.size !== Buffer.byteLength(expected) || readFileSync(receipt, "utf8") !== expected) {
    return;
  }
  const lock = index + ".lock";
  if (isIndexFile(index) && isIndexFile(lock)) {
    removeFile(index);
    removeFile(lock);
    removeFile(receipt);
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
  for (const receipt of names) {
    if (!receipt.endsWith(receiptSuffix)) {
      continue;
    }
    const name = receipt.slice(0, -receiptSuffix.length);
    const owner = indexName.exec(name);
    if (!owner || owner[0] !== name) {
      continue;
    }
    const pid = Number(owner[1]);
    if (pid > 2_147_483_647) {
      continue;
    }
    try {
      process.kill(pid, 0);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        continue;
      }
    }
    try {
      removeFinishedIndex(pending, name);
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
    removeFinishedIndex(pending, name);
  }
}

// This process waits for Git independently of the parent CLI. Only it can
// confirm that all Git invocations using this index returned.
export function runSubmissionIndexWorker(project: string, input: Record<string, unknown>): IndexSnapshot {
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
  const head = resolveCommit(path, "HEAD");
  if (!head) {
    throw new TaskboardError("GIT_FAILED", "The task branch has no commit.");
  }
  const index = git(path, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).trimEnd();
  const temporary = join(pending, name);
  if ([temporary, temporary + ".lock", temporary + receiptSuffix].some(exists)) {
    throw new TaskboardError("INVALID_STORAGE_PATH", "The temporary index path is already in use.");
  }
  const env = { GIT_INDEX_FILE: temporary };
  let knownExit = true;
  const indexGit = (args: string[]) => git(path, args, env, () => {
    knownExit = false;
  });
  try {
    if (exists(index)) {
      copyFileSync(index, temporary, constants.COPYFILE_EXCL);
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
