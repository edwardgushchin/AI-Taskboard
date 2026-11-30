import { join } from "node:path";
import { TaskboardError, type AgentLimits } from "../cli/model.ts";
import { BoardStore, onBoard, readJson, exists, writeJson } from "../cli/storage.ts";
import { runtimeEntries, runtimeLocation, runtimeTransaction, type RuntimeEntry } from "./board-runtime.ts";
import { savedDefaults } from "./agent-limits.ts";
import { recordSettings, settingsContext } from "../cli/settings-notices.ts";
import type { SettingsJournal } from "../cli/settings-notices.ts";

export function syncSettingsNotices(project: string, defaults: AgentLimits, entries = runtimeEntries(project)): SettingsJournal {
  const location = runtimeLocation(project);
  const saved = savedDefaults(entries);
  if (!saved?.pendingLimits?.length) {
    const { index } = new BoardStore(location);
    const current = recordSettings(index.settings, index.managerSettings, saved?.limits ?? defaults);
    if (current === index.managerSettings) return current;
  }

  // Re-read the queue under its lock. The board lock never waits while the queue is held.
  return runtimeTransaction(project, live => {
    const published = savedDefaults(live);
    const pending = published?.pendingLimits ?? [];
    const journal = onBoard(location, store => {
      const previous = store.index.managerSettings;
      const receipt = pending.at(-1)?.id;
      let next: SettingsJournal;
      if (receipt) {
        // A committed receipt also covers a crash before the runtime queue was cleared.
        const recorded = pending.findIndex(change => change.id === previous?.limitsReceipt);
        next = previous ?? recordSettings(store.index.settings, undefined, pending[0].previous);
        for (const change of pending.slice(recorded + 1)) {
          next = recordSettings(store.index.settings, next, change.limits);
        }
        if (next.limitsReceipt !== receipt) {
          next = { ...next, limitsReceipt: receipt };
        }
      } else {
        next = recordSettings(store.index.settings, previous, published?.limits ?? defaults);
      }
      if (next !== previous) {
        store.index.managerSettings = next;
        store.saveIndex();
      }
      return next;
    }, 0);
    if (published) {
      delete published.pendingLimits;
    }
    return journal;
  }, 0);
}

export function readSettingsNotices(project: string): SettingsJournal {
  const journal = new BoardStore(runtimeLocation(project)).index.managerSettings;
  if (!journal) throw new Error("Manager settings journal is missing.");
  return journal;
}

// Called by the existing runtime poll and immediately after a profile save.
export function reconcileSettingsDefaults(project: string, report: (error: unknown) => void) {
  let applied: string | undefined;
  let busySince: number | undefined;
  let reported: string | undefined;
  return (defaults: AgentLimits, entries: RuntimeEntry[] = runtimeEntries(project)) => {
    const key = `${defaults.executor}:${defaults.manager}:${defaults.reviewer}`;
    if (key === applied && !savedDefaults(entries)?.pendingLimits?.length) return;
    try {
      syncSettingsNotices(project, defaults, entries);
      applied = key;
      busySince = undefined;
      reported = undefined;
    } catch (error) {
      if (error instanceof TaskboardError && error.code === "BOARD_BUSY") {
        busySince ??= Date.now();
        if (Date.now() - busySince < 5000) return;
      }
      const message = String(error);
      if (reported !== message) {
        reported = message;
        report(error);
      }
    }
  };
}

// Each lane has its own durable receipt. Windows share the same running request.
export function settingsDelivery(project: string, lane: string, read: () => SettingsJournal) {
  const path = join(project, ".tasks", `manager-settings-${lane}.json`);
  let through = exists(path) ? (readJson(path) as { through: number }).through : 0;
  let queue = Promise.resolve();
  const acknowledge = (sequence: number) => {
    if (sequence <= through) return;
    through = sequence;
    writeJson(path, { through });
  };
  return {
    initial(journal = read()) {
      return { text: settingsContext(journal, through), sequence: journal.events.at(-1)?.sequence ?? 0 };
    },
    acknowledge,
    flush(send: (text: string) => Promise<void>, signal?: AbortSignal) {
      queue = queue.catch(() => {}).then(async () => {
        signal?.throwIfAborted();
        const journal = read();
        const sequence = journal.events.at(-1)?.sequence ?? 0;
        if (sequence <= through) return;
        await send(settingsContext(journal, through));
        acknowledge(sequence);
      });
      return queue;
    },
  };
}
