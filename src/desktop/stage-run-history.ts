import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { codexThreadPattern, taskIdPattern, type RunActivity } from "../cli/model.ts";
import { directory, exists, readBinary, readJson, writeJson } from "../cli/storage.ts";

type Phase = "work" | "review";

const active = new Map<string, () => RunActivity[]>();

export function stageRunWriterPath(path: string) {
  return path + ".writer";
}

function ensureJournalDirectory(path: string) {
  const folder = dirname(path);
  const task = dirname(folder);
  const root = dirname(task);
  directory(dirname(root));
  for (const dir of [root, task, folder]) directory(dir, true);
}

// A closed reporter has no future activity to trigger another flush. Hand the final
// snapshot to the compaction worker on disk, or keep just that snapshot until writable.
function savePending(path: string, items: RunActivity[]) {
  active.set(path, () => items);
  let retryMs = 5000;
  function save() {
    try {
      ensureJournalDirectory(path);
      writeJson(path + ".pending", items);
      active.delete(path);
    } catch (error) {
      console.warn("Could not persist final specialist activity:", path, (error as Error).message);
      setTimeout(save, retryMs).unref();
      retryMs = 60_000;
    }
  }
  save();
}

export function stageRunJournal(project: string, id: string, phase: Phase, sessionId: string) {
  const path = join(project, ".tasks", "stage-run-history", id, phase, sessionId + ".json");
  const entries = new Map<string, RunActivity>();
  const ordered = new Map<string, string[]>();
  let timeout: NodeJS.Timeout | undefined;
  let changed = false;
  let ownsFile = false;
  let closed = false;

  function snapshot() {
    const placed = new Set<string>();
    const result: RunActivity[] = [];
    const provider = new Map([...ordered].map(([threadId, keys]) => [threadId, {
      indices: new Map(keys.map((key, index) => [key, index])),
      keys,
      next: 0,
    }]));
    for (const [key, item] of entries) {
      if (placed.has(key)) continue;
      const source = item.threadId ? provider.get(item.threadId) : undefined;
      const index = source?.indices.get(key);
      if (source && index !== undefined) {
        // Fill the provider order only up to this arrival. Local notices keep their place between arrivals.
        while (source.next <= index) {
          const providerKey = source.keys[source.next++];
          const entry = entries.get(providerKey);
          if (entry && !placed.has(providerKey)) result.push(entry);
          placed.add(providerKey);
        }
      } else {
        result.push(item);
        placed.add(key);
      }
    }
    return result;
  }

  function flush() {
    clearTimeout(timeout);
    timeout = undefined;
    if (!changed) return;
    try {
      ensureJournalDirectory(path);
      if (!ownsFile) {
        writeJson(stageRunWriterPath(path), process.pid);
        ownsFile = true;
      }
      writeJson(path, snapshot());
      changed = false;
    } catch (error) {
      console.warn("Could not save specialist activity:", (error as Error).message);
    }
  }

  function scheduleSave() {
    changed = true;
    timeout ??= setTimeout(flush, 2000).unref();
  }

  return {
    order(threadId: string, ids: string[]) {
      if (closed) return;
      const keys = ids.map(id => threadId + "\0" + id);
      const previous = ordered.get(threadId) ?? [];
      const overlap = previous.indexOf(keys[0]);
      const prefix = overlap < 0 ? [] : previous.slice(0, overlap);
      const sequence = [...prefix, ...keys];
      if (previous.length === sequence.length && previous.every((key, i) => key === sequence[i])) return;
      ordered.set(threadId, sequence);
      if (entries.size) scheduleSave();
    },
    record(item: RunActivity) {
      if (closed) return;
      entries.set(item.threadId + "\0" + item.id, item);
      active.set(path, snapshot);
      scheduleSave();
    },
    flush,
    close() {
      if (closed) return;
      closed = true;
      flush();
      const pending = changed ? snapshot() : undefined;
      changed = false;
      active.delete(path);
      entries.clear();
      ordered.clear();
      if (pending) {
        savePending(path, pending);
      } else if (ownsFile) {
        try {
          writeJson(stageRunWriterPath(path), "closed");
        } catch (error) {
          console.warn("Could not release specialist activity writer:", (error as Error).message);
        }
      }
    },
  };
}

type JournalFormat = "pending" | "original" | "archive";

function readAttempt(file: string, format: JournalFormat): RunActivity[] | undefined {
  const open = active.get(file);
  if (open) return open();
  if (format === "pending") {
    try {
      const items = readJson(file + ".pending");
      if (Array.isArray(items)) return items;
    } catch {
      // The worker may already have published the final snapshot.
    }
  }
  if (format !== "archive") {
    try {
      const items = readJson(file);
      if (Array.isArray(items)) return items;
    } catch {
      // The original may have been removed after the directory was listed.
    }
  }
  try {
    const items = JSON.parse(gunzipSync(readBinary(file + ".gz")).toString("utf8"));
    if (Array.isArray(items)) return items;
  } catch {
    // Keep readable attempts even when a different journal cannot be loaded.
  }
}

export function readStageRunHistory(project: string, id: string,
  visit?: (phase: Phase, file: string, items?: RunActivity[]) => void) {
  const history: Record<Phase, RunActivity[]> = { work: [], review: [] };
  if (!taskIdPattern.test(id)) return history;
  const task = join(project, ".tasks", "stage-run-history", id);
  for (const phase of ["work", "review"] as const) {
    const path = join(task, phase);
    const saved = new Map<string, JournalFormat>();
    if (exists(path)) {
      directory(dirname(dirname(task)));
      directory(dirname(task));
      directory(task);
      directory(path);
      for (const name of readdirSync(path)) {
        const original = name.replace(/\.(gz|pending)$/, "");
        if (original.endsWith(".json") && codexThreadPattern.test(original.slice(0, -5))) {
          const file = join(path, original);
          if (name.endsWith(".pending")) saved.set(file, "pending");
          else if (name === original && saved.get(file) !== "pending") saved.set(file, "original");
          else if (!saved.has(file)) saved.set(file, "archive");
        }
      }
    }
    for (const file of active.keys()) {
      if (dirname(file) === path) saved.set(file, "original");
    }
    const attempts: { file: string; start: string; items: RunActivity[] }[] = [];
    for (const [file, format] of saved) {
      const items = readAttempt(file, format);
      if (visit) {
        visit(phase, file, items);
      } else if (items) {
        attempts.push({ file, start: items.find(item => item.at)?.at ?? "", items });
      }
    }
    // The canonical JSON path identifies the same attempt in all storage states.
    attempts.sort((left, right) => left.start.localeCompare(right.start) || left.file.localeCompare(right.file, "en"));
    history[phase] = attempts.flatMap(attempt => attempt.items);
  }
  return history;
}
