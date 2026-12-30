import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync, gunzipSync } from "node:zlib";
import type { RunActivity } from "../cli/model.ts";
import { redactSecrets } from "../cli/redact.ts";
import { directory, exists, readJson } from "../cli/storage.ts";
import { maxPackedReviewerEntryBytes, packedReviewerItem, readLegacyReviewerJson } from "./reviewer-chat-legacy.ts";
export { maxPackedReviewerEntryBytes };

export type ReviewerAttempt = {
  id: string;
  at: string;
  items: RunActivity[];
  durationMs?: number;
  finishedAt?: string;
  submissionSequence?: number;
  report?: { summary: string; findings: string[]; evidence: (string | null)[]; needsHuman: boolean };
  interrupted?: true;
  error?: string;
};

type AttemptHeader = Omit<ReviewerAttempt, "items">;
const active = new Map<string, Map<string, ReviewerAttempt>>();
const saveIntervalMs = 250;
const previewLength = 8_000;
const omittedOutput = "\n[…]\n";

function previewItem(item: RunActivity, position: number): RunActivity {
  if (item.type !== "commandExecution" || item.text.length <= previewLength) {
    return item;
  }
  // Redact before truncation so the tail cannot detach a value from its key.
  const text = redactSecrets(item.text);
  return {
    ...item,
    // Copy the short string so V8 slices cannot keep the original output alive.
    text: text.length <= previewLength ? text
      : Buffer.from(text.slice(0, previewLength - 64) + omittedOutput + text.slice(-64)).toString(),
    reviewerOutputPosition: position,
  };
}

function historyPath(project: string, id: string) {
  return join(project, ".tasks", "reviewer-chat", id);
}

export function hasActiveReviewerChat(project: string, id: string) {
  return active.has(historyPath(project, id));
}

export function reviewerActivity(project: string, id: string) {
  const attempt = [...(active.get(historyPath(project, id))?.values() ?? [])].at(-1);
  const item = attempt?.items.findLast(entry => !entry.stageChild && entry.status === "inProgress");
  return attempt && { at: attempt.at, item: item && {
    type: item.type, status: item.status, title: item.title, text: item.type === "reasoning" ? item.text.slice(-1000) : "",
  } };
}

function withHistory<T>(path: string, action: (database: DatabaseSync) => T): T {
  const file = path + ".sqlite";
  if (exists(file) && !lstatSync(file).isFile()) throw new Error("Invalid reviewer chat file.");
  // Opening for writes also lets SQLite roll back a hot journal after an interrupted write.
  const database = new DatabaseSync(file);
  try {
    return action(database);
  } finally {
    database.close();
  }
}

function saveAttempt(path: string, { items: _items, ...header }: ReviewerAttempt, entries: ReadonlyMap<number, RunActivity>) {
  directory(dirname(dirname(path)));
  directory(dirname(path), true);
  withHistory(path, database => {
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(`
        CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, header TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS entries (
          attempt_id TEXT NOT NULL,
          position INTEGER NOT NULL,
          item TEXT NOT NULL,
          PRIMARY KEY (attempt_id, position)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS command_outputs (
          attempt_id TEXT NOT NULL,
          position INTEGER NOT NULL,
          content BLOB NOT NULL,
          PRIMARY KEY (attempt_id, position)
        ) WITHOUT ROWID;
      `);
      database.prepare(`
        INSERT INTO attempts (id, header) VALUES (?, ?)
        ON CONFLICT (id) DO UPDATE SET header = excluded.header
      `).run(header.id, JSON.stringify(header));
      const save = database.prepare(`
        INSERT INTO entries (attempt_id, position, item) VALUES (?, ?, ?)
        ON CONFLICT (attempt_id, position) DO UPDATE SET item = excluded.item
      `);
      const saveOutput = database.prepare(`
        INSERT INTO command_outputs (attempt_id, position, content) VALUES (?, ?, ?)
        ON CONFLICT (attempt_id, position) DO UPDATE SET content = excluded.content
      `);
      const removeOutput = database.prepare("DELETE FROM command_outputs WHERE attempt_id = ? AND position = ?");
      for (const [position, item] of entries) {
        const preview = previewItem(item, position);
        if (preview !== item) {
          saveOutput.run(header.id, position, gzipSync(JSON.stringify(item.text), { level: 1 }));
        } else {
          removeOutput.run(header.id, position);
        }
        save.run(header.id, position, JSON.stringify(preview));
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  });
}

function legacyHistory(path: string, full = false): ReviewerAttempt[] {
  if (!exists(dirname(path))) {
    return [];
  }
  directory(dirname(path));
  if (!exists(path + ".json")) {
    return [];
  }
  const file = path + ".json";
  const saved = full ? readJson(file) : readLegacyReviewerJson(file, previewLength, omittedOutput);
  if (!Array.isArray(saved)) {
    throw new Error("Invalid reviewer chat history.");
  }
  return saved as ReviewerAttempt[];
}

function readHistory(project: string, id: string, before?: string, limit?: number) {
  const path = historyPath(project, id);
  directory(dirname(dirname(path)));
  const legacy = new Map(legacyHistory(path).map(attempt => [attempt.id, attempt]));
  const current = active.get(path);
  const read = (database?: DatabaseSync) => {
    const journal = database?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'attempts'").get()
      ? database : undefined;
    const stored = journal?.prepare("SELECT header FROM attempts ORDER BY rowid").all() ?? [];
    const headers = new Map<string, AttemptHeader>(legacy);
    for (const row of stored) {
      const header = JSON.parse(row.header as string) as AttemptHeader;
      headers.set(header.id, header);
    }
    for (const attempt of current?.values() ?? []) headers.set(attempt.id, attempt);
    const history = [...headers.values()].sort((left, right) => left.at.localeCompare(right.at));
    const end = before === undefined ? history.length : history.findIndex(attempt => attempt.id === before);
    if (end < 0) throw new Error("Reviewer history cursor is unavailable.");
    const start = limit === undefined ? 0 : Math.max(0, end - limit);
    // Project old inline entries inside SQLite before they cross into JS.
    const selectItems = journal?.prepare(`
      SELECT position, CASE WHEN compact THEN json_set(item, '$.text',
        substr(json_extract(item, '$.text'), 1, ${previewLength - 64}) || ?,
        '$.reviewerOutputPosition', position) ELSE item END AS item,
        CASE WHEN compact THEN substr(CAST(json_extract(item, '$.text') AS BLOB), -256) END AS tail
      FROM (
        SELECT item, position, CASE WHEN typeof(item) = 'text' THEN octet_length(item) > ${previewLength}
          AND json_extract(item, '$.type') = 'commandExecution'
          AND json_extract(item, '$.reviewerOutputPosition') IS NULL
          AND (length(json_extract(item, '$.text')) > ${previewLength}
            OR (instr(json_extract(item, '$.text'), char(0)) > 0
              AND length(CAST(json_extract(item, '$.text') AS BLOB)) > ${previewLength})) END AS compact
        FROM entries WHERE attempt_id = ?
      ) ORDER BY position
    `);
    return {
      attempts: history.slice(start, end).map((header): ReviewerAttempt => {
        const live = current?.get(header.id);
        if (live) return live;
        const old = legacy.get(header.id);
        if (old) {
          const items = old.items.map((item, position) =>
            item.reviewerOutputPosition === undefined ? previewItem(item, position) : item);
          return { ...old, items };
        }
        const items = selectItems?.all(omittedOutput, header.id).map(row => {
          if (row.item instanceof Uint8Array) {
            const position = row.position as number;
            const item = packedReviewerItem(row.item, position, previewLength, omittedOutput);
            return item.reviewerOutputPosition === undefined ? previewItem(item, position) : item;
          }
          const item = JSON.parse(row.item as string) as RunActivity;
          // A byte slice includes output after NUL, which SQLite text substr treats as the end.
          if (row.tail instanceof Uint8Array) {
            item.text += Buffer.from(row.tail).toString().slice(-64);
          }
          return item;
        }) ?? [];
        // A persisted start without a finish belongs to an interrupted process.
        if (header.durationMs === undefined) return { ...header, items, interrupted: true };
        return { ...header, items };
      }),
      boundaries: history.map(({ id, at, submissionSequence }) => ({ id, at, submissionSequence })),
      ...(start > 0 ? { before: history[start].id } : {}),
    };
  };
  return exists(path + ".sqlite") ? withHistory(path, read) : read();
}

export function readReviewerCommandOutput(project: string, id: string, attempt: string, position: number): string {
  const path = historyPath(project, id);
  directory(dirname(dirname(path)));
  const live = active.get(path)?.get(attempt);
  let item = live?.items[position];
  if (live && item?.reviewerOutputPosition !== undefined) {
    item = liveOutputs.get(live)?.get(position);
  }
  item ??= legacyHistory(path, true).find(entry => entry.id === attempt)?.items[position];
  if (item?.type === "commandExecution") {
    return item.text;
  }
  if (exists(path + ".sqlite")) {
    const output = withHistory(path, database => {
      const hasTable = (name: string) =>
        database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
      if (hasTable("command_outputs")) {
        const row = database.prepare("SELECT content FROM command_outputs WHERE attempt_id = ? AND position = ?")
          .get(attempt, position);
        if (row) {
          return JSON.parse(gunzipSync(row.content as Uint8Array).toString("utf8")) as string;
        }
      }
      if (!hasTable("entries")) {
        return;
      }
      const row = database.prepare("SELECT item FROM entries WHERE attempt_id = ? AND position = ?").get(attempt, position);
      if (row) {
        const json = row.item instanceof Uint8Array
          ? gunzipSync(row.item, { maxOutputLength: maxPackedReviewerEntryBytes }).toString("utf8")
          : row.item as string;
        const saved = JSON.parse(json) as RunActivity;
        if (saved.type === "commandExecution" && saved.reviewerOutputPosition === undefined) {
          return saved.text;
        }
      }
    });
    if (output !== undefined) {
      return output;
    }
  }
  throw new Error("Reviewer command output is unavailable.");
}

export function readReviewerChat(project: string, id: string) {
  return readHistory(project, id).attempts;
}

export function readReviewerChatPage(project: string, id: string, before?: string) {
  const page = readHistory(project, id, before, 10);
  // Short commands and older saved previews may still contain raw output.
  // Keep the live attempt intact for updates and explicit file export.
  page.attempts = page.attempts.map(attempt => ({
    ...attempt,
    items: attempt.items.map(item => item.type === "commandExecution"
      ? { ...item, title: redactSecrets(item.title), text: redactSecrets(item.text) }
      : item),
  }));
  return page;
}

// Only unflushed output is kept here. A live preview can read flushed output from SQLite.
const liveOutputs = new WeakMap<ReviewerAttempt, Map<number, RunActivity>>();

export async function withReviewerChat<T>(project: string, id: string, notify: () => void,
  run: (onActivity: (updates: RunActivity[]) => void) => Promise<T>, interrupted?: () => boolean,
  submissionSequence?: number, report?: (result: T) => ReviewerAttempt["report"], startedAtMs = Date.now()): Promise<T> {
  const path = historyPath(project, id);
  const started = performance.now();
  const attempt: ReviewerAttempt = { id: randomUUID(), at: new Date(startedAtMs).toISOString(), items: [], submissionSequence };
  const positions = new Map<string, number>();
  const pending = new Map<number, RunActivity>();
  liveOutputs.set(attempt, pending);
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const flush = () => {
    try {
      saveAttempt(path, attempt, pending);
      pending.clear();
    } catch (error) {
      console.warn("Could not save the reviewer chat.", (error as Error).message);
    }
  };
  const attempts = active.get(path) ?? new Map<string, ReviewerAttempt>();
  attempts.set(attempt.id, attempt);
  active.set(path, attempts);
  flush();
  try {
    notify();
    const result = await run(items => {
      if (closed) return;
      for (const item of items) {
        const key = JSON.stringify([item.threadId, item.id]);
        let position = positions.get(key);
        if (position === undefined) {
          position = attempt.items.length;
          positions.set(key, position);
        }
        const previous = attempt.items[position];
        if (previous === item || pending.get(position) === item ||
            (item.status === "inProgress" && previous && previous.status !== "inProgress")) continue;
        attempt.items[position] = previewItem(item, position);
        pending.set(position, item);
      }
      if (pending.size) {
        timer ??= setTimeout(() => {
          timer = undefined;
          flush();
          notify();
        }, saveIntervalMs);
      }
    });
    attempt.report = report?.(result);
    return result;
  } catch (error) {
    if (interrupted?.()) {
      attempt.interrupted = true;
    } else if (!(error instanceof Error && "code" in error && error.code === "REVIEW_REPORT_INVALID")) {
      attempt.error = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    }
    throw error;
  } finally {
    closed = true;
    clearTimeout(timer);
    attempt.finishedAt = new Date().toISOString();
    attempt.durationMs = Math.round(performance.now() - started);
    flush();
    attempts.delete(attempt.id);
    if (!attempts.size) active.delete(path);
    notify();
  }
}
