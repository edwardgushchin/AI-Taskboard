import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import type { RunActivity } from "../cli/model.ts";
import { directory, exists, readJson } from "../cli/storage.ts";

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
export const maxPackedReviewerEntryBytes = 128 * 1024 * 1024;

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
      `);
      database.prepare(`
        INSERT INTO attempts (id, header) VALUES (?, ?)
        ON CONFLICT (id) DO UPDATE SET header = excluded.header
      `).run(header.id, JSON.stringify(header));
      const save = database.prepare(`
        INSERT INTO entries (attempt_id, position, item) VALUES (?, ?, ?)
        ON CONFLICT (attempt_id, position) DO UPDATE SET item = excluded.item
      `);
      for (const [position, item] of entries) {
        save.run(header.id, position, JSON.stringify(item));
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  });
}

function readHistory(project: string, id: string, before?: string, limit?: number) {
  const path = historyPath(project, id);
  directory(dirname(dirname(path)));
  const legacy = new Map<string, ReviewerAttempt>();
  if (exists(dirname(path))) {
    directory(dirname(path));
    if (exists(path + ".json")) {
      const saved = readJson(path + ".json");
      if (!Array.isArray(saved)) throw new Error("Invalid reviewer chat history.");
      for (const attempt of saved as ReviewerAttempt[]) legacy.set(attempt.id, attempt);
    }
  }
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
    const selectItems = journal?.prepare("SELECT item FROM entries WHERE attempt_id = ? ORDER BY position");
    return {
      attempts: history.slice(start, end).map((header): ReviewerAttempt => {
        const live = current?.get(header.id);
        if (live) return live;
        const old = legacy.get(header.id);
        if (old) return old;
        const items = selectItems?.all(header.id).map(row => JSON.parse(row.item instanceof Uint8Array
          ? gunzipSync(row.item, { maxOutputLength: maxPackedReviewerEntryBytes }).toString("utf8")
          : row.item as string) as RunActivity) ?? [];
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

export function readReviewerChat(project: string, id: string) {
  return readHistory(project, id).attempts;
}

export function readReviewerChatPage(project: string, id: string, before?: string) {
  return readHistory(project, id, before, 10);
}

export async function withReviewerChat<T>(project: string, id: string, notify: () => void,
  run: (onActivity: (updates: RunActivity[]) => void) => Promise<T>, interrupted?: () => boolean,
  submissionSequence?: number, report?: (result: T) => ReviewerAttempt["report"], startedAtMs = Date.now()): Promise<T> {
  const path = historyPath(project, id);
  const started = performance.now();
  const attempt: ReviewerAttempt = { id: randomUUID(), at: new Date(startedAtMs).toISOString(), items: [], submissionSequence };
  const positions = new Map<string, number>();
  const pending = new Map<number, RunActivity>();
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
        if (previous === item || (item.status === "inProgress" && previous && previous.status !== "inProgress")) continue;
        attempt.items[position] = item;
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
    } else {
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
