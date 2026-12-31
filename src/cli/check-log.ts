import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { number, TaskboardError } from "./model.ts";
import { redactSecrets } from "./redact.ts";
import { directory, exists } from "./storage.ts";
import { checkSettingsKey } from "../desktop/project-check-settings.ts";

const retained = 128;
const maxOutput = 1024 * 1024;

function database(dir: string, readOnly: boolean) {
  const file = join(dir, "history.sqlite");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error("Invalid check history file");
  }
  if (!stat && readOnly) return;
  return new DatabaseSync(file, { readOnly, timeout: 5000 });
}

export function saveCheckLog(dir: string, task: string, info: {
  runId: string;
  passed: boolean;
  truncated: boolean;
  [key: string]: unknown;
}, output: string) {
  const db = database(dir, false)!;
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS runs (
        task TEXT, id TEXT, failed INTEGER, metadata TEXT, output TEXT, UNIQUE(task, id)
      )`);
    const clipped = output.length > maxOutput;
    const metadata = JSON.stringify({ ...info, truncated: info.truncated || clipped }, (key, value) => {
      if (/password|secret|token|api[_-]?key/i.test(key)) return "[redacted]";
      return typeof value === "string" ? redactSecrets(value) : value;
    });
    // An unfinished attempt survives a crash but is neither a success nor a command failure.
    const failed = info.outcome === "unfinished" ? -1 : Number(!info.passed);
    db.prepare(`INSERT INTO runs VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(task, id) DO UPDATE SET failed=excluded.failed, metadata=excluded.metadata, output=excluded.output
      WHERE runs.failed=-1`).run(task, info.runId, failed, metadata, redactSecrets(output).slice(0, maxOutput));
    // Keep a second window of IDs to distinguish eviction from an unknown run.
    db.exec(`DELETE FROM runs WHERE rowid IN (SELECT rowid FROM runs ORDER BY rowid DESC LIMIT -1 OFFSET ${2 * retained});
      UPDATE runs SET output=NULL, metadata=NULL WHERE output IS NOT NULL AND rowid IN
        (SELECT rowid FROM runs ORDER BY rowid DESC LIMIT -1 OFFSET ${retained});
      COMMIT`);
  } finally {
    db.close();
  }
}

export function logPage(raw: string, offset: number, limit = 16384) {
  // Mask before slicing, including secrets that cross a page boundary.
  const text = redactSecrets(raw);
  if (offset > text.length || /[\uDC00-\uDFFF]/.test(text.charAt(offset))) {
    throw new TaskboardError("INVALID_INPUT", "Use the returned nextOffset.");
  }
  let end = offset + limit;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) {
    end++;
  }
  return { offset, output: text.slice(offset, end), ...(end < text.length && { nextOffset: end }) };
}

export function readCheckLog(profile: string, project: string, task: string, input: Record<string, unknown>) {
  const { runId, lastError } = input;
  const list = runId === undefined && lastError !== true;
  const offset = input.offset === undefined ? 0 : number(input.offset, "offset", 0);
  const limit = input.limit === undefined ? 16384 : number(input.limit, "limit");
  if ((runId !== undefined && (typeof runId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId))) ||
      (lastError !== undefined && typeof lastError !== "boolean") || (lastError && runId) ||
      (list && (input.offset !== undefined || input.limit !== undefined)) || limit > 65536) {
    throw new TaskboardError("INVALID_INPUT", "Choose runId or lastError and a page size up to 65536.");
  }
  let db;
  try {
    const root = join(profile, "check-results");
    const dir = join(root, checkSettingsKey(project));
    if (exists(root)) {
      directory(root);
      if (exists(dir)) {
        directory(dir);
        db = database(dir, true);
      }
    }
    if (list) {
      const rows = db?.prepare("SELECT metadata FROM runs WHERE task=? AND metadata IS NOT NULL ORDER BY rowid DESC").all(task);
      return { runs: (rows ?? []).map(row => JSON.parse(String(row.metadata))) };
    }
    const row = lastError
      ? db?.prepare("SELECT metadata, output FROM runs WHERE task=? AND failed=1 ORDER BY rowid DESC LIMIT 1").get(task)
      : db?.prepare("SELECT metadata, output FROM runs WHERE task=? AND id=?").get(task, String(runId));
    if (!row) {
      throw new TaskboardError("CHECK_LOG_NOT_FOUND", lastError ? "No failed check for this task." : "No such check for this task.");
    }
    if (row.output === null) {
      throw new TaskboardError("CHECK_LOG_EXPIRED", "Check log exceeded the retention window.");
    }
    return { ...JSON.parse(String(row.metadata)), ...logPage(String(row.output), offset, limit) };
  } catch (error) {
    if (error instanceof TaskboardError && error.code !== "INVALID_STORAGE_PATH") throw error;
    throw new TaskboardError("CHECK_LOG_UNAVAILABLE", "Cannot read check history in this profile.");
  } finally {
    db?.close();
  }
}
