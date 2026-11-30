import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { codexThreadPattern, taskIdPattern, type RunActivity } from "../cli/model.ts";
import { directory, exists, readJson, writeJson } from "../cli/storage.ts";

type Phase = "work" | "review";

const active = new Map<string, () => RunActivity[]>();

export function stageRunJournal(project: string, id: string, phase: Phase, sessionId: string) {
  const path = join(project, ".tasks", "stage-run-history", id, phase, sessionId + ".json");
  const entries = new Map<string, RunActivity>();
  const ordered = new Map<string, string[]>();
  let timeout: NodeJS.Timeout | undefined;
  let changed = false;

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
      const folder = dirname(path);
      const task = dirname(folder);
      const root = dirname(task);
      directory(dirname(root));
      for (const dir of [root, task, folder]) directory(dir, true);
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
      entries.set(item.threadId + "\0" + item.id, item);
      active.set(path, snapshot);
      scheduleSave();
    },
    flush,
    close() {
      flush();
      active.delete(path);
    },
  };
}

export function readStageRunHistory(project: string, id: string) {
  const history: Record<Phase, RunActivity[]> = { work: [], review: [] };
  if (!taskIdPattern.test(id)) return history;
  const task = join(project, ".tasks", "stage-run-history", id);
  for (const phase of ["work", "review"] as const) {
    const path = join(task, phase);
    const saved = new Set<string>();
    if (exists(path)) {
      directory(dirname(dirname(task)));
      directory(dirname(task));
      directory(task);
      directory(path);
      for (const name of readdirSync(path)) {
        if (name.endsWith(".json") && codexThreadPattern.test(name.slice(0, -5))) saved.add(join(path, name));
      }
    }
    for (const file of active.keys()) {
      if (dirname(file) === path) saved.add(file);
    }
    const attempts: RunActivity[][] = [];
    for (const file of saved) {
      try {
        const items = active.get(file)?.() ?? readJson(file);
        if (Array.isArray(items)) attempts.push(items);
      } catch {
        // Keep readable attempts even when a different journal cannot be loaded.
      }
    }
    const start = (items: RunActivity[]) => items.find(item => item.at)?.at ?? "";
    attempts.sort((left, right) => start(left).localeCompare(start(right)));
    history[phase] = attempts.flat();
  }
  return history;
}
