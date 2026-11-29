import { createHash } from "node:crypto";
import { globSync, lstatSync, readdirSync, rmdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { directory, exists, locateBoard, readBinary, removeFile, withLock, writeAtomic, writeJson } from "./storage.ts";
import { writeWorklogBlocks, readWorklogBlocks, scheduleWorklogArchive, WorklogConflict, worklogHash } from "./worklog-sqlite.ts";
import type { WorklogBlock } from "./worklog-sqlite.ts";

const decoder = new TextDecoder("utf-8", { fatal: true });
const marker = /<!-- codex-worklog-entry:([0-9a-f]{24}) -->/g;
const dailyName = /^(\d{4}-\d{2}-\d{2})(?:\.part-([2-9]|[1-9]\d+))?\.md$/;

function parseDiary(bytes: Buffer, day: string, path: string): WorklogBlock[] {
  const text = decoder.decode(bytes);
  const lineEnd = text.indexOf("\n");
  if (lineEnd < 0 || text.slice(0, lineEnd).replace(/\r$/, "") !== "# Codex Worklog — " + day) {
    throw new Error("Invalid Worklog diary header: " + path);
  }
  const blocks: WorklogBlock[] = [];
  const headings = text.matchAll(/^## /gm);
  let heading = headings.next().value;
  if (text.slice(lineEnd + 1, heading?.index ?? text.length).trim()) {
    throw new Error("Unrecognized Worklog diary content: " + path);
  }
  while (heading) {
    const start = heading.index;
    heading = headings.next().value;
    // Blank separator lines belong to the diary. Keep all lines within the block,
    // including text after an entry marker in legacy diaries.
    const block = text.slice(start, heading?.index ?? text.length).replace(/(?<=\n)(?:[ \t]*\r?\n)+$/, "");
    const identities = [...block.matchAll(marker)];
    if (identities.length !== 1) {
      throw new Error("Unrecognized Worklog block: " + path);
    }
    blocks.push({ id: identities[0]![1]!, day, text: block });
  }
  return blocks;
}

function dailyFiles(root: string) {
  if (!exists(root)) return [];
  directory(root);
  return globSync("[0-9][0-9][0-9][0-9]/[0-9][0-9]/*.md", { cwd: root }).map(file => {
    const [year, month, name] = file.split(/[/\\]/);
    const path = join(root, file);
    directory(join(root, year!));
    directory(dirname(path));
    const match = dailyName.exec(name!);
    const day = match?.[1];
    const part = Number(match?.[2] ?? 1);
    if (!day || !day.startsWith(year + "-" + month + "-") ||
        !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day ||
        !Number.isSafeInteger(part)) {
      throw new Error("Unrecognized Worklog diary filename: " + path);
    }
    return { path, day, part };
  }).sort((a, b) => a.day.localeCompare(b.day) || a.part - b.part);
}

function legacyRoots(project: string) {
  return [join(project, ".dev-diary"), ...[".worktrees", ".taskboard-worktrees", ".tasks/worktrees"].flatMap(name => {
    const parent = join(project, name);
    if (!exists(parent)) return [];
    directory(parent);
    return readdirSync(parent).flatMap(name => {
      const child = join(parent, name);
      const entry = lstatSync(child, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink()) throw new Error("Refusing linked legacy worktree: " + child);
      return entry?.isDirectory() ? [join(child, ".dev-diary")] : [];
    });
  })];
}

function migrateLocked(project: string, root: string, sources?: string[]) {
  const backupRoot = join(root, "markdown-backup");
  const archiveDir = join(root, "archive");
  const snapshot = join(archiveDir, "2026-11-17.before-cleanup.md.gz");
  const files: ReturnType<typeof dailyFiles> = [];
  if (!sources && exists(archiveDir)) {
    directory(archiveDir);
    if (exists(snapshot)) files.push({ path: snapshot, day: "2026-11-17", part: 0 });
  }
  if (!sources) files.push(...dailyFiles(root));
  for (const source of sources ?? legacyRoots(project)) files.push(...dailyFiles(source));

  const report = [];
  const known = new Map<string, WorklogBlock>();
  const months = new Map<string, WorklogBlock[]>();
  for (const { path, day, part } of files) {
    const bytes = readBinary(path);
    const sha256 = worklogHash(bytes);
    const blocks = parseDiary(part === 0 ? gunzipSync(bytes) : bytes, day, path);
    const month = day.slice(0, 7);
    const incoming = months.get(month) ?? [];
    months.set(month, incoming);
    for (const block of blocks) {
      const existing = known.get(block.id);
      if (!existing) {
        known.set(block.id, block);
        incoming.push(block);
      } else if (existing.day !== block.day || existing.text !== block.text) {
        throw new WorklogConflict(block.id);
      }
    }
    directory(backupRoot, true);
    const backup = join(backupRoot, sha256 + (part === 0 ? ".md.gz" : ".md"));
    if (!exists(backup)) writeAtomic(backup, bytes);
    if (worklogHash(readBinary(backup)) !== sha256) throw new Error("Worklog backup verification failed: " + backup);
    report.push({ source: path, backup, sha256, verified: blocks.length });
  }
  for (const row of report) {
    if (worklogHash(readBinary(row.source)) !== row.sha256) {
      throw new Error("Worklog diary changed during migration: " + row.source);
    }
  }
  const monthly = [];
  for (const [month, blocks] of [...months].sort(([a], [b]) => a.localeCompare(b))) {
    if (!blocks.length) continue;
    const { path: destination, added } = writeWorklogBlocks(root, blocks);
    const digest = createHash("sha256");
    for (const block of [...blocks].sort((a, b) => a.id.localeCompare(b.id))) {
      digest.update(block.id + "\0" + worklogHash(block.text) + "\n");
    }
    monthly.push({ month, destination, added, verified: blocks.length, sha256: digest.digest("hex") });
  }
  return { sources: report, months: monthly };
}

const manifestPath = (root: string) => join(root, "markdown-migration.json");

function withMigrationLock<T>(root: string, action: () => T) {
  const control = join(root, ".migration-work");
  directory(control, true);
  return withLock(control, action);
}

function saveManifest(root: string, result: ReturnType<typeof migrateLocked>) {
  writeJson(manifestPath(root), {
    version: 1,
    sources: result.sources.map(({ source, backup, ...row }) => ({
      ...row, source: relative(root, source), backup: relative(root, backup),
    })),
    months: result.months.map(({ month, verified, sha256 }) => ({ month, verified, sha256 })),
  });
}

// Publish the migration receipt only after backup and verification succeed.
export function ensureWorklogSqlite(project: string, root = join(project, ".tasks", "worklog")) {
  directory(dirname(root));
  directory(root, true);
  if (exists(manifestPath(root))) return root;
  withMigrationLock(root, () => {
    if (!exists(manifestPath(root))) saveManifest(root, migrateLocked(project, root));
  });
  return root;
}

export function migrateWorklog(project: string, sources?: string[]) {
  const location = locateBoard(project);
  const root = join(location.directory, "worklog");
  directory(location.directory);
  directory(root, true);
  const report = withMigrationLock(root, () => {
    if (sources && !exists(manifestPath(root))) saveManifest(root, migrateLocked(location.root, root));
    const result = migrateLocked(location.root, root, sources);
    if (!sources) saveManifest(root, result);
    return result;
  });
  scheduleWorklogArchive(root);
  return report;
}

export function readProjectWorklog(project: string, options?: Parameters<typeof readWorklogBlocks>[1]) {
  const { root: projectRoot, directory: board } = locateBoard(project);
  const root = ensureWorklogSqlite(projectRoot, join(board, "worklog"));
  scheduleWorklogArchive(root);
  return readWorklogBlocks(root, options);
}

// Only used after the lifecycle guard has excluded live worktree users.
export function removeMigratedWorklog(project: string, source: string) {
  const report = migrateWorklog(project, [source]);
  for (const row of report.sources) {
    if (worklogHash(readBinary(row.source)) !== row.sha256) {
      throw new Error("Legacy diary changed before cleanup: " + row.source);
    }
  }
  for (const row of report.sources) removeFile(row.source);
  const empty = (path: string) => {
    if (!exists(path)) return;
    directory(path);
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      if (lstatSync(child).isDirectory()) empty(child);
    }
    if (!readdirSync(path).length) rmdirSync(path);
  };
  empty(source); // Unknown files, locks and links are retained.
}
