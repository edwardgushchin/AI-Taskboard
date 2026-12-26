import { lstatSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { readMarkdownFile } from "./markdown-files.ts";
import { git, type Repository } from "../cli/git.ts";
import { TaskboardError, type Task } from "../cli/model.ts";
import { reviewDiffOptions } from "../cli/review-diff.ts";

export type ResultRequest = { revision: number; path?: string };
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function unavailable(): never {
  throw new TaskboardError("INVALID_INPUT", "The requested task result is unavailable.");
}

function comparison(task: Task) {
  const context = task.git;
  if (!context || !["review", "done"].includes(task.status) || task.result?.noChanges) return;
  const base = context.submission?.base ?? context.base;
  const head = context.submission?.sha;
  if (head && oid.test(head) && oid.test(base)) return [base, head];
  if (task.status === "done" && context.accepted && oid.test(context.accepted)) {
    return [context.accepted + "^1", context.accepted];
  }
}

function files(root: string, range: string[]) {
  // With rename detection off, each raw record and numstat record has exactly one path.
  const records = git(root, ["--no-replace-objects", "diff", ...reviewDiffOptions, "--no-renames",
    "--ignore-submodules=none", "--raw", "--numstat", "-z", ...range, "--"]).split("\0");
  const statuses = new Map<string, string>();
  let index = 0;
  while (records[index]?.startsWith(":")) {
    statuses.set(records[index + 1], records[index].slice(-1));
    index += 2;
  }
  return records.slice(index, -1).map(record => {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(record);
    if (!match || !statuses.has(match[3])) return unavailable();
    const [, added, removed, path] = match;
    return {
      path, status: statuses.get(path),
      added: added === "-" ? null : Number(added),
      removed: removed === "-" ? null : Number(removed),
    };
  });
}

export function resultFiles(repo: Repository | null, task: Task) {
  if (task.result?.noChanges) return [];
  const range = comparison(task);
  if (!repo || !range) return;
  try {
    return files(repo.root, range);
  } catch {
    // Missing historical objects must not prevent the rest of the card from opening.
    return undefined;
  }
}

function checkedFile(repo: Repository, task: Task, name: string) {
  const context = task.git!;
  if (context.branch !== "refs/heads/ai-taskboard/" + task.id ||
      name.includes("\\") || name.includes(":") || name.split("/").some(part =>
        !part || part === "." || part === ".." || /^\.git$/i.test(part))) return unavailable();
  const review = task.status === "review";
  const branch = review ? context.branch : context.target;
  // readTaskDetails resolves the task checkout from Git's current worktree list.
  const root = review ? context.worktree : repo.root;
  if (!root) return unavailable();
  if (git(root, ["symbolic-ref", "HEAD"]).trim() !== branch ||
      (review && git(root, ["rev-parse", "HEAD"]).trim() !== context.submission?.sha)) return unavailable();
  let path = realpathSync(root);
  for (const part of name.split("/")) {
    path = join(path, part);
    if (lstatSync(path).isSymbolicLink()) return unavailable();
  }
  if (relative(path, realpathSync(path)) || !lstatSync(path).isFile()) return unavailable();
  return path;
}

export async function readTaskResult(repo: Repository | null, task: Task, request: ResultRequest) {
  const range = comparison(task);
  if (!repo || !range || request.revision !== task.revision) return unavailable();
  if (request.path === undefined) {
    const diff = git(repo.root, ["--no-replace-objects", "diff", ...reviewDiffOptions, "--no-renames",
      "--ignore-submodules=none", "--no-color", ...range, "--"]);
    return { diff };
  }
  const file = files(repo.root, range).find(entry => entry.path === request.path);
  if (!file || file.status === "D") return unavailable();
  const path = checkedFile(repo, task, file.path);
  if (!/\.md$/i.test(path)) return { path };
  const document = await readMarkdownFile(repo.root, pathToFileURL(path).href);
  return { markdown: document.text, source: document.path };
}
