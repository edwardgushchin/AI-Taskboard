import { lstatSync, readdirSync, rmdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { gitBlob } from "./git.ts";
import { TaskboardError } from "./model.ts";
import { directory, exists, locateBoard, readBinary, readJson, removeFile, withLock, writeAtomic, writeJson } from "./storage.ts";
import {
  writeWorklogBlocks, readWorklogBlocks, sameWorklogMigrationText, scheduleWorklogArchive,
  worklogEmptySessionId, worklogHash, WorklogConflict, WorklogVerificationError,
} from "./worklog-sqlite.ts";
import type { LegacyWorklogShift, WorklogBlock } from "./worklog-sqlite.ts";

const decoder = new TextDecoder("utf-8", { fatal: true });
const dailyName = /^(\d{4}-\d{2}-\d{2})(?:\.part-([2-9]|[1-9]\d+))?\.md$/;
const sessionName = /^(\d{4}-\d{2}-\d{2})--((?:[01]\d|2[0-3])[0-5]\d[0-5]\d)--[\p{L}\p{Nd}]+(?:-[\p{L}\p{Nd}]+)*\.md$/u;
const dailyMarker = /^<!-- codex-worklog-entry:([0-9a-f]{24}) -->\r?$/gm;
const dailySessionMarker = /^<!-- codex-worklog-session:[^\s<>]+ turn:[^\s<>]+ -->\r?$/gm;
const recoverySession = /^<!-- codex-worklog-session:([^\s<>]+) turn:([^\s<>]+) -->\r?$/gm;
const boardEntryHeader = /^## [^\r\n]+\r?\n\r?\n<!-- codex-worklog-session:[^\r\n]+ -->\r?\n<!-- ai-taskboard-role:(?:manager|executor|reviewer)(?: T-\d+)? -->\r?\n/;
// Count broken marker lines too, so a second, intact marker cannot hide them.
const turnMarker = /^<!-- codex-worklog-turn:(?:([a-z0-9-]+) -->|[^\r\n]*)\r?$/gm;
const namedTurnId = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-(\d{4})(\d{2})(\d{2})-(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/;
const snapshotName = "2026-11-17.before-cleanup.md.gz";
const backupName = /^([0-9a-f]{64})\.md(?:\.gz)?$/;
const temporaryBackupName = /^\.([0-9a-f]{64}\.md(?:\.gz)?)\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;
const diaryLockName = /^\.(\d{4}-\d{2}-\d{2})\.lock$/;
const times = "(?:[01]\\d|2[0-3]):[0-5]\\d";
const dailyHeading = /^##([^\S\r\n\u2028\u2029]+)([^\r\n\u2028\u2029]*)/gm;
const dailyTime = new RegExp("^(\\d{4}-\\d{2}-\\d{2}) " + times + " [+-]" + times + " — ");
const plausibleDateSeparator = "\\s*[\\p{Dash}/.]\\s*";
// These candidates diagnose damaged stamps. Only dailyTime permits an explicit stamp.
const dailyDateCandidate = new RegExp(
  "^\\d{4}" + plausibleDateSeparator + "\\d+" + plausibleDateSeparator + "\\d+(?:\\b|(?=_|T\\d))", "iu",
);
// Underscores in a date, incomplete dates and alphanumeric fields require clock evidence.
const clockDateSeparator = "\\s*[\\p{Dash}/._]\\s*";
const clockSeparator = "(?:[\\s_]+|T)";
const separatedDailyClock = "(?:" + clockDateSeparator + "[\\da-z]+)?" + clockSeparator;
// An attached clock needs a third date field with at least one digit.
const shortDateField = "(?:\\d[\\da-z]?|[a-z]\\d)";
const attachedDailyClock = clockDateSeparator + shortDateField;
const punctuatedClockDate = clockDateSeparator + "[\\da-z]+" +
  "(?:" + separatedDailyClock + "|" + attachedDailyClock + ")";
// Whitespace alone separates date fields only when both resemble month and day numbers.
const looseDateSeparator = "(?:" + clockDateSeparator + "|\\s+)";
const spacedClockDate = looseDateSeparator + shortDateField + looseDateSeparator +
  shortDateField + clockSeparator + "?";
// Without separators, use fixed-width numeric fields and require a clock.
const compactClockDate = looseDateSeparator + "?\\d{2}" + looseDateSeparator +
  "?\\d{2}" + clockSeparator + "?";
const fourCharacterYear = "(?=[\\da-z]{0,3}\\d)[\\da-z]{4}";
const delimitedYear = "(?:\\d+|(?=[\\da-z]{0,3}\\d)[\\da-z]{3,4})";
const damagedDailyDateCandidate = new RegExp(
  "^(?:" + delimitedYear + "(?:" + punctuatedClockDate + "|" + spacedClockDate + ")|" +
    fourCharacterYear + compactClockDate + ")\\d{1,2}\\s*(?::|\\.(?=\\s*\\d))", "iu",
);
const dailyClockCandidate = /^\d{1,2}\s*:/;
const sessionStart = new RegExp(
  "^# Codex Worklog\\r?\\n\\r?\\n- (?:Started|Начат): (\\d{4}-\\d{2}-\\d{2})T(" +
  times + "):([0-5]\\d)(?:[+-]" + times + "|Z)\\r?$", "m",
);
const turnTime = new RegExp(
  "^### (?:(\\d{4}-\\d{2}-\\d{2})T" + times + "(?:[+-]" + times + "|Z)|" + times + ") — ",
);

type Diary = { path: string; day?: string; part?: number; session?: RegExpExecArray; backup?: { checksum?: string } };
type ParsedDiary = {
  blocks: WorklogBlock[];
  incomplete?: "boundary" | "timestamp";
  legacyShifts?: LegacyWorklogShift[];
  shiftedBoundary?: string;
};
type Source = Diary & ParsedDiary & { sha256: string; failed?: true };
export type WorklogMigrationIssue = {
  source: string;
  message: string;
  reason: "filename" | "format" | "boundary" | "timestamp" | "checksum" | "conflict" | "verification" |
    "orphaned_backup" | "database_invalid" | "database_failed" | "failed";
  id?: string;
  code?: string;
  month?: string;
};
class InvalidDailyTimestamp extends Error {}
const worktreeRoots = [".worktrees", ".taskboard-worktrees", ".tasks/worktrees"];

function removalKey(project: string, path: string) {
  const name = relative(project, path).replaceAll(sep, "/");
  return process.platform === "win32" ? name.toLowerCase() : name;
}

function isWorktreeDiary(key: string) {
  return worktreeRoots.some(root => key.startsWith(root + "/") && /^[^/]+\/\.dev-diary\//.test(key.slice(root.length + 1)));
}

function removalReceipt(root: string, key: string) {
  return join(root, "markdown-removals", worklogHash(key) + ".json");
}

function readReceipt(path: string): unknown {
  try {
    return exists(path) ? readJson(path) : undefined;
  } catch (error) {
    if (error instanceof TaskboardError && ["CORRUPT_STORAGE", "INVALID_STORAGE_PATH"].includes(error.code)) return undefined;
    throw error;
  }
}

export function confirmedWorklogDeletions(project: string, worktree: string, status: string) {
  const verified = new Map<string, { name: string; bytes: Buffer }>();
  const root = join(project, ".tasks", "worklog");
  type LegacyMigrationReceipt = { version?: number; sources?: unknown };
  let legacy: LegacyMigrationReceipt | undefined;
  for (const entry of status.split("\0")) {
    // Only an unstaged deletion of an ordinary, unchanged index entry qualifies.
    const match = /^1 \.D N\.\.\. (100(?:644|755)) \1 000000 ([a-f0-9]{40}|[a-f0-9]{64}) \2 (\.dev-diary\/[^\0]+)$/.exec(entry);
    if (!match) continue;
    const [, , oid, name] = match;
    const path = join(worktree, name);
    const key = removalKey(project, path);
    if (!isWorktreeDiary(key) || exists(path)) continue;
    const receiptPath = removalReceipt(root, key);
    const receipt = readReceipt(receiptPath) as { sha256?: unknown } | undefined;
    let digest = receipt?.sha256;
    if (!receipt && !exists(receiptPath)) {
      legacy ??= (readReceipt(join(root, "markdown-migration.json")) ?? {}) as LegacyMigrationReceipt;
      if (legacy?.version === 2 && Array.isArray(legacy.sources)) {
        const old = legacy.sources.find(row => row && typeof row.source === "string" &&
          row.removed === true && row.verified > 0 && removalKey(project, join(project, row.source)) === key);
        digest = old?.sha256;
      }
    }
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) continue;
    const bytes = gitBlob(worktree, oid, name);
    if (!bytes) continue;
    if (worklogHash(bytes) !== digest) {
      // The writer can leave raw LF bytes in place when Git stages a file
      // with checkout conversion. Match either exact form, never a loose diff.
      const raw = gitBlob(worktree, oid);
      if (!raw || worklogHash(raw) !== digest) continue;
    }
    verified.set(entry, { name, bytes });
  }
  return verified;
}

export function legacyWorklogPath(project: string, path: string) {
  if (!isAbsolute(path)) return false;
  const relativePath = relative(project, path).replaceAll(sep, "/");
  const local = process.platform === "win32" ? relativePath.toLowerCase() : relativePath;
  if (local.startsWith(".tasks/worklog/") || local.startsWith(".dev-diary/")) return true;
  return isWorktreeDiary(local);
}

export function validDay(day: string) {
  return Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}

function dailyBlockDate(block: string, heading: RegExpMatchArray, date: string) {
  const [, separator, title] = heading;
  const allowedSeparator = /^[ \t]+$/.test(separator!);
  const stamp = dailyTime.exec(title!);
  if (allowedSeparator && stamp?.[1] === date) return date;
  if (stamp || dailyDateCandidate.test(title!) || damagedDailyDateCandidate.test(title!) ||
      dailyClockCandidate.test(title!)) {
    throw new InvalidDailyTimestamp("Invalid Worklog entry timestamp");
  }
  if (!allowedSeparator || !title || [...block.matchAll(dailySessionMarker)].length !== 1) {
    throw new Error("Unrecognized Worklog entry without a timestamp");
  }
  return date;
}

function recoverDailyWithLeadingMarker(body: string, markers: RegExpExecArray[], day: string): ParsedDiary {
  const candidates: { marker: number; block: WorklogBlock; legacy?: WorklogBlock }[] = [];
  const claims = new Map<number, number>();
  let incomplete: ParsedDiary["incomplete"];
  const claim = (index: number) => claims.set(index, (claims.get(index) ?? 0) + 1);
  for (let index = 0; index < markers.length; index++) {
    const left = markers[index]!;
    const right = markers[index + 1];
    const interval = body.slice(left.index + left[0].length, right?.index);
    if (!interval.trim()) continue;
    const [heading, extraHeading] = [...interval.matchAll(dailyHeading)];
    const [session, extraSession] = [...interval.matchAll(recoverySession)];
    if (!heading || extraHeading || interval.slice(0, heading.index).trim() || !session || extraSession) {
      incomplete ??= "boundary";
      continue;
    }
    // The historical writers derived IDs from session, turn and the 0-based
    // index in a submission of at most eight entries.
    const ids = Array.from({ length: 8 }, (_, entry) =>
      worklogHash([session[1], session[2], entry].join("\0")).slice(0, 24));
    const before = ids.indexOf(left[1]!);
    const after = right ? ids.indexOf(right[1]!) : -1;
    const content = interval.slice(heading.index);
    // A board-writer entry follows the previous entry's closing marker even
    // when both IDs belong to this turn. Its role line identifies the writer.
    const boardSuffix = before >= 0 && after === before + 1 &&
      candidates.at(-1)?.marker === index && dailyTime.test(heading[2]!) && boardEntryHeader.test(content);
    if (!boardSuffix && before >= 0) claim(index);
    if (after >= 0) claim(index + 1);
    if ((before >= 0) === (after >= 0) && !boardSuffix) {
      incomplete ??= "boundary";
      continue;
    }
    try {
      dailyBlockDate(content, heading, day);
    } catch (error) {
      incomplete = error instanceof InvalidDailyTimestamp ? "timestamp" : incomplete ?? "boundary";
      continue;
    }
    const leading = after < 0;
    const marker = leading ? left : right!;
    const markerText = marker[0] + (body[marker.index + marker[0].length] === "\n" ? "\n" : "");
    const text = leading
      ? left[0] + interval.slice(0, heading.index) + stripBlockSeparator(content)
      : content + markerText;
    const legacy = leading && right ? {
      id: right[1]!, day,
      text: content + right[0] + (body[right.index + right[0].length] === "\n" ? "\n" : ""),
    } : undefined;
    candidates.push({ marker: leading ? index : index + 1, block: { id: marker[1]!, day, text }, legacy });
  }
  const confirmed = candidates.filter(({ marker }) => claims.get(marker) === 1);
  const confirmedMarkers = new Set(confirmed.map(({ marker }) => marker));
  // An old importer treated the separator between the two writer formats as
  // the closing marker of the last leading entry. Require both adjacent
  // entries and confirmation of the old row before accepting that separator.
  const separator = !incomplete && confirmed.length + 1 === markers.length
    ? confirmed.find(({ marker, legacy }) => legacy && !claims.has(marker + 1) && confirmedMarkers.has(marker + 2))
    : undefined;
  const legacyShifts = confirmed.flatMap(({ marker, block, legacy }) =>
    legacy && (confirmedMarkers.has(marker + 1) || legacy === separator?.legacy) ? [{ id: block.id, legacy }] : []);
  if (confirmed.length !== markers.length) incomplete ??= "boundary";
  return { blocks: confirmed.map(({ block }) => block), incomplete, legacyShifts, shiftedBoundary: separator?.legacy?.id };
}

export function parseDiary(bytes: Buffer, diary: Diary): ParsedDiary {
  const text = decoder.decode(bytes);
  const header = /^# Codex Worklog — (\d{4}-\d{2}-\d{2})\r?\n/.exec(text);
  const date = header?.[1];
  if (!diary.session && date && validDay(date) && (!diary.day || date === diary.day)) {
    const headerEnd = header![0].length;
    const body = text.slice(headerEnd);
    if (body.trimStart().startsWith("<!-- codex-worklog-entry:")) {
      const markers = [...body.matchAll(dailyMarker)];
      if (markers.length && !body.slice(0, markers[0]!.index).trim()) {
        return recoverDailyWithLeadingMarker(body, markers, date);
      }
    }
    return { blocks: parseBlocks(text, headerEnd, dailyHeading, dailyMarker,
      (block, heading) => dailyBlockDate(block, heading, date), diary.path) };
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
    for (const { id } of blocks) {
      if (/^[0-9a-f]{16}$/.test(id)) {
        continue;
      }
      const stamp = namedTurnId.exec(id);
      if (!stamp || !validDay(`${stamp[1]}-${stamp[2]}-${stamp[3]}`)) {
        throw new Error("Invalid Worklog turn identifier");
      }
    }
    const first = blocks[0]!;
    first.text = text.slice(0, text.indexOf(first.text, end)) + first.text;
  } else {
    // A session could be initialized and closed before writing any turns.
    blocks.push({ id: worklogEmptySessionId(text), day, text });
  }
  return { blocks };
}

function stripBlockSeparator(text: string) {
  return text.replace(/(?<=\n)(?:[ \t]*\r?\n)+$/, "");
}

function parseBlocks(text: string, headerEnd: number, heading: RegExp, marker: RegExp,
  dateOf: (block: string, heading: RegExpMatchArray) => string, path: string): WorklogBlock[] {
  const matcher = new RegExp(heading);
  matcher.lastIndex = headerEnd;
  const headings = text.matchAll(matcher);
  let current = headings.next().value;
  if (text.slice(headerEnd, current?.index ?? text.length).trim()) {
    throw new Error("Unrecognized Worklog diary content");
  }
  const blocks: WorklogBlock[] = [];
  while (current) {
    const matchedHeading = current;
    const start = matchedHeading.index;
    current = headings.next().value;
    // Trailing blank lines are diary separators. Preserve all other block text.
    const block = stripBlockSeparator(text.slice(start, current?.index ?? text.length));
    const identities = [...block.matchAll(marker)];
    const day = dateOf(block, matchedHeading);
    if (identities.length !== 1 || !identities[0]?.[1] || !validDay(day)) {
      throw new Error("Unrecognized Worklog block in " + basename(path));
    }
    blocks.push({ id: identities[0][1], day, text: block });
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
  const issues: WorklogMigrationIssue[] = [];
  const attempt = <T>(path: string, action: () => T, reason: WorklogMigrationIssue["reason"] = "failed") => {
    try {
      return action();
    } catch (error) {
      const source = relative(project, path);
      const { message, code } = error as NodeJS.ErrnoException;
      if (error instanceof WorklogConflict) {
        issues.push({ source, message, reason: "conflict", id: error.id });
      } else if (error instanceof WorklogVerificationError) {
        issues.push({ source, message, reason: "verification", id: error.id });
      } else if (error instanceof InvalidDailyTimestamp) {
        issues.push({ source, message, reason: "timestamp" });
      } else {
        issues.push({ source, message, reason, code });
      }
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
                const lockDay = diaryLockName.exec(name)?.[1];
                if (lockDay?.startsWith(year + "-" + month + "-") && validDay(lockDay)) {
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
                  diaries.push({ path, day, part: Number(daily?.[2] ?? 1), session });
                }, "filename");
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
      const checksum = backupName.exec(name)?.[1];
      const path = join(backupRoot, name);
      if (checksum) {
        diaries.push({ path, backup: { checksum } });
        continue;
      }
      const session = sessionName.exec(name);
      const day = session?.[1];
      if (session && day && validDay(day)) {
        diaries.push({ path, day, session, backup: {} });
        continue;
      }
      const target = temporaryBackupName.exec(name)?.[1];
      if (target) {
        const sha256 = backupName.exec(target)![1]!;
        const paths = temporaryBackups.get(sha256) ?? [];
        paths.push(path);
        temporaryBackups.set(sha256, paths);
      } else if (/\.md(?:\.gz)?$/i.test(name)) {
        issues.push({ source: relative(project, path), message: "Unrecognized Worklog backup filename", reason: "filename" });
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
      const checksum = diary.backup?.checksum;
      if (checksum && checksum !== sha256) {
        issues.push({ source: relative(project, diary.path), message: "Worklog backup checksum mismatch", reason: "checksum" });
        return;
      }
      // A checksum copy of an original is cleaned up with that original.
      if (checksum && sourcesByHash.has(sha256)) return;
      const parsed = attempt(diary.path, () =>
        parseDiary(diary.path.endsWith(".gz") ? gunzipSync(bytes) : bytes, diary), "format");
      if (!parsed) return;
      const source: Source = { ...diary, ...parsed, sha256 };
      sources.push(source);
      if (!diary.backup) sourcesByHash.add(sha256);
      for (const block of source.blocks) {
        const prior = seen.get(block.id);
        if (!prior) {
          seen.set(block.id, { block, owners: new Set([source]), conflict: false });
        } else {
          prior.owners.add(source);
          prior.conflict ||= prior.block.day !== block.day || !sameWorklogMigrationText(prior.block.text, block.text);
        }
      }
    });
  }
  for (const [id, entry] of seen) {
    if (!entry.conflict) continue;
    for (const source of entry.owners) {
      source.failed = true;
      issues.push({ source: relative(project, source.path), message: new WorklogConflict(id).message, reason: "conflict", id });
    }
  }
  const report: { source: string; sha256: string; verified: number; removed: boolean }[] = [];
  const monthly = new Map<string, {
    destination: string; added: number; blocks: Map<string, WorklogBlock>;
  }>();
  const backups = new Map<string, { path: string; originals: Set<string> }>();
  const selectedPaths = selected?.map(path => resolve(path) + sep);
  const mayClean = (path: string) => !selectedPaths || selectedPaths.some(root => (path + sep).startsWith(root));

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
    const copy = source.backup ? undefined : backups.get(source.sha256);
    if (source.failed || (!source.backup && !copy?.originals.has(source.path))) continue;
    attempt(source.path, () => {
      if (worklogHash(readBinary(source.path)) !== source.sha256) throw new Error("Worklog diary changed during migration");
      const groups = Map.groupBy(source.blocks, block => block.day.slice(0, 7));
      let writingMonth: string | undefined;
      try {
        for (const [month, rows] of groups) {
          writingMonth = month;
          const blocks = [...new Map(rows.map(block => [block.id, block])).values()];
          const boundary = source.shiftedBoundary && !seen.has(source.shiftedBoundary) ? source.shiftedBoundary : undefined;
          const { path: destination, added, recoveredBoundary } = writeWorklogBlocks(root, blocks, {
            verifyIntegrity: true,
            allowCheckoutLineEndings: true,
            dailySource: source.incomplete || source.session ? undefined : relative(project, source.path),
            legacyShifts: source.legacyShifts?.filter(({ legacy }) => legacy.day.startsWith(month) &&
              (legacy.id !== source.shiftedBoundary || legacy.id === boundary)),
            legacyBoundary: boundary ? { id: boundary, backup: source.sha256 } : undefined,
          });
          if (recoveredBoundary) source.incomplete = undefined;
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
        if (writingMonth && !(error instanceof WorklogConflict) && !(error instanceof WorklogVerificationError)) {
          const { message, code, errcode } = error as NodeJS.ErrnoException & { errcode?: number };
          // SQLite keeps the primary result code in the low byte of an extended result code.
          const primaryCode = errcode === undefined ? undefined : errcode & 0xff;
          const invalid = primaryCode === 11 || primaryCode === 26; // SQLITE_CORRUPT or SQLITE_NOTADB
          issues.push({
            source: relative(project, source.path),
            message,
            code,
            month: writingMonth,
            reason: invalid ? "database_invalid" : "database_failed",
          });
          return;
        }
        throw error;
      }
      if (source.incomplete) {
        report.push({ source: relative(project, source.path), sha256: source.sha256, verified: source.blocks.length, removed: false });
        return;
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
      const removed = mayClean(source.path);
      if (removed) {
        const key = removalKey(project, source.path);
        if (isWorktreeDiary(key)) {
          const receipt = removalReceipt(root, key);
          directory(dirname(receipt), true);
          // Persist the verified digest before unlink, including for a scoped cleanup or interrupted migration.
          writeJson(receipt, { sha256: source.sha256 });
          if (worklogHash(readBinary(source.path)) !== source.sha256) throw new Error("Worklog diary changed before cleanup");
        }
        removeFile(source.path);
      }
      report.push({ source: relative(project, source.path), sha256: source.sha256, verified: source.blocks.length, removed });
      if (copy) {
        copy.originals.delete(source.path);
        if (!copy.originals.size) removeFile(copy.path);
      }
    });
  }

  for (const source of sources) {
    if (!source.incomplete) continue;
    issues.push({
      source: relative(project, source.path),
      reason: source.incomplete,
      message: source.incomplete === "timestamp"
        ? "Invalid Worklog entry timestamp"
        : "Ambiguous Worklog entry boundary: a block or marker has no uniquely verified identity",
    });
  }
  for (const paths of temporaryBackups.values()) {
    for (const path of paths) {
      issues.push({
        source: relative(project, path),
        message: "Worklog backup has no verified original",
        reason: "orphaned_backup",
      });
    }
  }
  for (const [path, day] of diaryLocks) {
    if (!mayClean(path)) continue;
    attempt(path, () => {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry?.isFile() && entry.size === 0 &&
          !readdirSync(dirname(path)).some(name =>
            (name.startsWith(day) && /\.md$/i.test(name)) ||
            (name.startsWith("." + day) && /\.tmp$/i.test(name)))) {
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
