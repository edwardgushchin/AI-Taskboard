import { lstatSync, readdirSync, rmdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { git } from "./git.ts";
import { TaskboardError } from "./model.ts";
import { directory, exists, locateBoard, readBinary, readJson, removeFile, withLock, writeAtomic, writeJson } from "./storage.ts";
import { writeWorklogBlocks, readWorklogBlocks, scheduleWorklogArchive, worklogHash, WorklogConflict } from "./worklog-sqlite.ts";
import type { WorklogBlock } from "./worklog-sqlite.ts";

const decoder = new TextDecoder("utf-8", { fatal: true });
const dailyName = /^(\d{4}-\d{2}-\d{2})(?:\.part-([2-9]|[1-9]\d+))?\.md$/;
const sessionName = /^(\d{4}-\d{2}-\d{2})--((?:[01]\d|2[0-3])[0-5]\d[0-5]\d)--([0-9a-f]{12})\.md$/;
const dailyMarker = /^<!-- codex-worklog-entry:([0-9a-f]{24}) -->\r?$/gm;
const turnMarker = /^<!-- codex-worklog-turn:([0-9a-f]{16}) -->\r?$/gm;
const snapshotName = "2026-11-17.before-cleanup.md.gz";
const backupName = /^([0-9a-f]{64})\.md(?:\.gz)?$/;
const temporaryBackupName = /^\.([0-9a-f]{64}\.md(?:\.gz)?)\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;
const diaryLockName = /^\.(\d{4}-\d{2}-\d{2})\.lock$/;
const times = "(?:[01]\\d|2[0-3]):[0-5]\\d";
const dailyTime = new RegExp("^## (\\d{4}-\\d{2}-\\d{2}) " + times + " [+-]" + times + " — ");
const sessionStart = new RegExp(
  "^# Codex Worklog\\r?\\n\\r?\\n- (?:Started|Начат): (\\d{4}-\\d{2}-\\d{2})T(" +
  times + "):([0-5]\\d)(?:[+-]" + times + "|Z)\\r?$", "m",
);
const turnTime = new RegExp(
  "^### (?:(\\d{4}-\\d{2}-\\d{2})T" + times + "(?:[+-]" + times + "|Z)|" + times + ") — ",
);

type Diary = { path: string; day?: string; part?: number; session?: RegExpExecArray; backup?: string; tracked?: boolean };
type Source = Diary & { blocks: WorklogBlock[]; sha256: string; failed?: true };
const worktreeRoots = [".worktrees", ".taskboard-worktrees", ".tasks/worktrees"];

export function legacyWorklogPath(project: string, path: string) {
  if (!isAbsolute(path)) return false;
  const relativePath = relative(project, path).replaceAll(sep, "/");
  const local = process.platform === "win32" ? relativePath.toLowerCase() : relativePath;
  if (local.startsWith(".tasks/worklog/") || local.startsWith(".dev-diary/")) return true;
  return worktreeRoots.some(root => {
    if (!local.startsWith(root + "/")) return false;
    return /^[^/]+\/\.dev-diary\//.test(local.slice(root.length + 1));
  });
}

function validDay(day: string) {
  return Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}

function parseDiary(bytes: Buffer, diary: Diary): WorklogBlock[] {
  const text = decoder.decode(bytes);
  const header = /^# Codex Worklog — (\d{4}-\d{2}-\d{2})\r?\n/.exec(text);
  const date = header?.[1];
  if (!diary.session && date && validDay(date) && (!diary.day || date === diary.day)) {
    return parseBlocks(text, header![0].length, /^## /gm, dailyMarker, block => {
      const stamp = dailyTime.exec(block);
      if (stamp?.[1] !== date) throw new Error("Invalid Worklog entry timestamp");
      return date;
    }, diary.path);
  }
  if (diary.day && !diary.session) {
    throw new Error("Invalid Worklog diary header");
  }
  const start = sessionStart.exec(text);
  const timeline = /^## (?:Timeline|Хронология)\r?\n/m.exec(text);
  const day = start?.[1];
  if (!start || start.index !== 0 || !day || !validDay(day) || !timeline ||
      (diary.session && (day !== diary.day || start[2]!.replace(":", "") + start[3] !== diary.session[2]))) {
    throw new Error("Invalid Worklog session header");
  }
  const end = timeline.index + timeline[0].length;
  const blocks = parseBlocks(text, end, /^### /gm, turnMarker, block => {
    const stamp = turnTime.exec(block);
    if (!stamp) throw new Error("Invalid Worklog turn timestamp");
    return stamp[1] ?? day;
  }, diary.path);
  if (blocks.length) {
    const first = blocks[0]!;
    first.text = text.slice(0, text.indexOf(first.text, end)) + first.text;
  } else {
    // A session could be initialized and closed before writing any turns.
    blocks.push({ id: "session-" + worklogHash(text), day, text });
  }
  return blocks;
}

function parseBlocks(text: string, headerEnd: number, heading: RegExp, marker: RegExp,
  dateOf: (block: string) => string, path: string): WorklogBlock[] {
  heading.lastIndex = headerEnd;
  const headings = text.matchAll(heading);
  let current = headings.next().value;
  if (text.slice(headerEnd, current?.index ?? text.length).trim()) {
    throw new Error("Unrecognized Worklog diary content");
  }
  const blocks: WorklogBlock[] = [];
  while (current) {
    const start = current.index;
    current = headings.next().value;
    // Trailing blank lines are diary separators. Preserve all other block text.
    const block = text.slice(start, current?.index ?? text.length).replace(/(?<=\n)(?:[ \t]*\r?\n)+$/, "");
    const identities = [...block.matchAll(marker)];
    const day = dateOf(block);
    if (identities.length !== 1 || !validDay(day)) {
      throw new Error("Unrecognized Worklog block in " + basename(path));
    }
    blocks.push({ id: identities[0]![1]!, day, text: block });
  }
  return blocks;
}

function legacyRoots(project: string, attempt: (path: string, action: () => void) => void) {
  const roots = [join(project, ".dev-diary")];
  for (const name of worktreeRoots) {
    const parent = join(project, name);
    attempt(parent, () => {
      if (!exists(parent)) return;
      directory(parent);
      for (const name of readdirSync(parent)) {
        const child = join(parent, name);
        attempt(child, () => {
          const entry = lstatSync(child, { throwIfNoEntry: false });
          if (entry?.isSymbolicLink()) throw new Error("Refusing linked legacy worktree");
          if (entry?.isDirectory()) roots.push(join(child, ".dev-diary"));
        });
      }
    });
  }
  return roots;
}

function removeEmpty(path: string) {
  if (!exists(path)) return;
  directory(path);
  if (!readdirSync(path).length) {
    try {
      rmdirSync(path);
    } catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

function migrateLocked(project: string, root: string, selected?: string[]) {
  const issues: { source: string; message: string }[] = [];
  const attempt = (path: string, action: () => void) => {
    try {
      action();
    } catch (error) {
      issues.push({ source: relative(project, path), message: (error as Error).message });
    }
  };
  const backupRoot = join(root, "markdown-backup");
  const archiveDir = join(root, "archive");
  const snapshot = join(archiveDir, snapshotName);
  const diaries: Diary[] = [];
  const temporaryBackups = new Map<string, string[]>();
  const diaryLocks = new Map<string, string>();
  const folders = new Set<string>([archiveDir, backupRoot]);

  const roots = new Set([root, ...legacyRoots(project, attempt), ...(selected ?? [])]);
  for (const source of roots) {
    attempt(source, () => {
      if (!exists(source)) return;
      directory(source);
      if (source !== root) folders.add(source);
      const base = dirname(source);
      const ownsGitDirectory = source !== root && exists(join(base, ".git"));
      const tracked = ownsGitDirectory
        ? new Set(git(base, ["ls-files", "-z", "--", ".dev-diary"]).split("\0"))
        : new Set<string>();
      for (const year of readdirSync(source).filter(name => /^\d{4}$/.test(name))) {
        const yearDir = join(source, year);
        attempt(yearDir, () => {
          directory(yearDir);
          folders.add(yearDir);
          for (const month of readdirSync(yearDir).filter(name => /^\d{2}$/.test(name))) {
            const monthDir = join(yearDir, month);
            attempt(monthDir, () => {
              directory(monthDir);
              folders.add(monthDir);
              for (const name of readdirSync(monthDir)) {
                const path = join(monthDir, name);
                const key = relative(base, path).replaceAll(sep, "/");
                const lockDay = diaryLockName.exec(name)?.[1];
                if (lockDay?.startsWith(year + "-" + month + "-") && validDay(lockDay) && !tracked.has(key)) {
                  diaryLocks.set(path, lockDay);
                }
                if (!/\.md$/i.test(name)) continue;
                attempt(path, () => {
                  const session = sessionName.exec(name) ?? undefined;
                  const daily = dailyName.exec(name);
                  const day = (session ?? daily)?.[1];
                  if (!day || !day.startsWith(year + "-" + month + "-") || !validDay(day) ||
                      (daily?.[2] && !Number.isSafeInteger(Number(daily[2])))) {
                    throw new Error("Unrecognized Worklog diary filename");
                  }
                  diaries.push({ path, day, part: Number(daily?.[2] ?? 1), session, tracked: tracked.has(key) });
                });
              }
            });
          }
        });
      }
    });
  }
  attempt(archiveDir, () => {
    if (!exists(archiveDir)) return;
    directory(archiveDir);
    if (exists(snapshot)) diaries.push({ path: snapshot, day: "2026-11-17", part: 0 });
  });
  diaries.sort((a, b) => a.day!.localeCompare(b.day!) || a.part! - b.part! || a.path.localeCompare(b.path));
  attempt(backupRoot, () => {
    if (!exists(backupRoot)) return;
    directory(backupRoot);
    for (const name of readdirSync(backupRoot)) {
      const backup = backupName.exec(name)?.[1];
      const path = join(backupRoot, name);
      if (backup) {
        diaries.push({ path, backup });
        continue;
      }
      const target = temporaryBackupName.exec(name)?.[1];
      if (target) {
        const sha256 = backupName.exec(target)![1]!;
        const paths = temporaryBackups.get(sha256) ?? [];
        paths.push(path);
        temporaryBackups.set(sha256, paths);
      } else if (/\.md(?:\.gz)?$/i.test(name)) {
        issues.push({ source: relative(project, path), message: "Unrecognized Worklog backup filename" });
      }
    }
  });

  const sources: Source[] = [];
  const seen = new Map<string, { block: WorklogBlock; owners: Set<Source>; conflict: boolean }>();
  const sourcesByHash = new Set<string>();
  for (const diary of diaries) {
    attempt(diary.path, () => {
      const bytes = readBinary(diary.path);
      const sha256 = worklogHash(bytes);
      if (diary.backup && diary.backup !== sha256) throw new Error("Worklog backup checksum mismatch");
      // When the original exists it is the authoritative description of this copy.
      if (diary.backup && sourcesByHash.has(sha256)) return;
      const blocks = parseDiary(diary.path.endsWith(".gz") ? gunzipSync(bytes) : bytes, diary);
      const source: Source = { ...diary, blocks, sha256 };
      sources.push(source);
      sourcesByHash.add(sha256);
      for (const block of blocks) {
        const prior = seen.get(block.id);
        if (!prior) {
          seen.set(block.id, { block, owners: new Set([source]), conflict: false });
        } else {
          prior.owners.add(source);
          prior.conflict ||= prior.block.day !== block.day || prior.block.text !== block.text;
        }
      }
    });
  }
  for (const [id, entry] of seen) {
    if (!entry.conflict) continue;
    for (const source of entry.owners) {
      source.failed = true;
      issues.push({ source: relative(project, source.path), message: new WorklogConflict(id).message });
    }
  }
  const report: { source: string; sha256: string; verified: number; removed: boolean }[] = [];
  const monthly = new Map<string, {
    destination: string; added: number; blocks: Map<string, WorklogBlock>;
  }>();
  const backups = new Map<string, { path: string; originals: Set<string> }>();
  const selectedPaths = selected?.map(path => resolve(path) + sep);
  const mayClean = (path: string) => !selectedPaths || selectedPaths.some(root => (path + sep).startsWith(root));
  const shouldRemove = (source: Source) => !source.tracked && mayClean(source.path);

  for (const source of sources) {
    if (source.failed || source.backup) continue;
    attempt(source.path, () => {
      directory(backupRoot, true);
      const target = join(backupRoot, source.sha256 + (source.path.endsWith(".gz") ? ".md.gz" : ".md"));
      if (!exists(target)) {
        const bytes = readBinary(source.path);
        if (worklogHash(bytes) !== source.sha256) throw new Error("Worklog diary changed during migration");
        writeAtomic(target, bytes);
      }
      if (worklogHash(readBinary(target)) !== source.sha256) throw new Error("Worklog backup verification failed");
      const copy = backups.get(source.sha256) ?? { path: target, originals: new Set() };
      copy.originals.add(source.path);
      backups.set(source.sha256, copy);
    });
  }

  for (const source of sources) {
    const copy = backups.get(source.sha256);
    if (source.failed || (!source.backup && !copy?.originals.has(source.path))) continue;
    attempt(source.path, () => {
      if (worklogHash(readBinary(source.path)) !== source.sha256) throw new Error("Worklog diary changed during migration");
      const groups = Map.groupBy(source.blocks, block => block.day.slice(0, 7));
      try {
        for (const [month, rows] of groups) {
          const blocks = [...new Map(rows.map(block => [block.id, block])).values()];
          const { path: destination, added } = writeWorklogBlocks(root, blocks, { verifyIntegrity: true });
          const result = monthly.get(month) ?? { destination, added: 0, blocks: new Map() };
          result.destination = destination;
          result.added += added;
          for (const block of blocks) result.blocks.set(block.id, block);
          monthly.set(month, result);
        }
      } catch (error) {
        // Keep the original of a conflicting copy. The duplicate must not
        // reintroduce the conflict once the owner resolves the original.
        if (error instanceof WorklogConflict && copy && worklogHash(readBinary(source.path)) === source.sha256) {
          copy.originals.delete(source.path);
          if (!copy.originals.size) removeFile(copy.path);
        }
        throw error;
      }
      const original = readBinary(source.path);
      if (worklogHash(original) !== source.sha256) throw new Error("Worklog diary changed before cleanup");
      // The interrupted writes name the expected digest. Remove them only
      // while the original or the complete backup remains available.
      for (const path of temporaryBackups.get(source.sha256) ?? []) {
        if (!exists(path)) continue;
        const pending = readBinary(path);
        if (!original.subarray(0, pending.length).equals(pending)) {
          throw new Error("Unrecognized partial Worklog backup: " + path);
        }
        removeFile(path);
      }
      temporaryBackups.delete(source.sha256);
      const removed = shouldRemove(source);
      if (removed) removeFile(source.path);
      report.push({ source: relative(project, source.path), sha256: source.sha256, verified: source.blocks.length, removed });
      if (copy) {
        copy.originals.delete(source.path);
        if (!copy.originals.size) removeFile(copy.path);
      }
    });
  }

  for (const paths of temporaryBackups.values()) {
    for (const path of paths) {
      issues.push({ source: relative(project, path), message: "Worklog backup has no verified original" });
    }
  }
  for (const [path, day] of diaryLocks) {
    if (!mayClean(path)) continue;
    attempt(path, () => {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry?.isFile() && entry.size === 0 &&
          !readdirSync(dirname(path)).some(name => name.startsWith(day) && /\.md$/i.test(name))) {
        removeFile(path);
      }
    });
  }
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    if (mayClean(folder)) attempt(folder, () => removeEmpty(folder));
  }
  return {
    complete: issues.length === 0,
    issues,
    sources: report,
    months: [...monthly].sort(([a], [b]) => a.localeCompare(b)).map(([month, result]) => {
      const blocks = [...result.blocks.values()].sort((a, b) => a.id.localeCompare(b.id));
      const sha256 = worklogHash(blocks.map(block => block.id + "\0" + worklogHash(block.text) + "\n").join(""));
      return { month, destination: result.destination, added: result.added, verified: blocks.length, sha256 };
    }),
  };
}

export function worklogSqliteDirectory(project: string, root = join(project, ".tasks", "worklog")) {
  directory(dirname(root));
  directory(root, true);
  return root;
}

export function migrateWorklog(project: string, sources?: string[]) {
  const location = locateBoard(project);
  const root = worklogSqliteDirectory(location.root, join(location.directory, "worklog"));
  const control = join(root, ".migration-work");
  directory(control, true);
  const report = withLock(control, () => {
    const result = migrateLocked(location.root, root, sources);
    if (!sources) {
      const receipt = join(root, "markdown-migration.json");
      let previous: { version?: number; complete?: boolean } | undefined;
      if (exists(receipt)) {
        try {
          previous = readJson(receipt) as typeof previous;
        } catch (error) {
          if (!(error instanceof TaskboardError && error.code === "CORRUPT_STORAGE")) throw error;
        }
      }
      if (result.sources.length || !result.complete || previous?.version !== 2 || previous.complete !== result.complete) {
        writeJson(receipt, { version: 2, ...result });
      }
    }
    return result;
  });
  scheduleWorklogArchive(root);
  return report;
}

export function readProjectWorklog(project: string, options?: Parameters<typeof readWorklogBlocks>[1]) {
  const root = join(locateBoard(project).directory, "worklog");
  scheduleWorklogArchive(root);
  return readWorklogBlocks(root, options);
}

export function removeMigratedWorklog(project: string, source: string) {
  const report = migrateWorklog(project, [source]);
  const prefix = relative(project, source);
  const issue = report.issues.find(row => row.source === prefix ||
    row.source.startsWith(prefix + sep));
  if (issue) throw new TaskboardError("WORKLOG_MIGRATION_INCOMPLETE", issue.message, issue);
}
