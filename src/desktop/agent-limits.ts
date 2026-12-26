import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { TaskboardError, type AgentLimits } from "../cli/model.ts";
import { inheritedLimits } from "../cli/settings-notices.ts";
import { deferExecutor, registerRuntime, runtimeEntries, runtimeLocation, runtimeTransaction } from "./board-runtime.ts";
import type { DeferredExecutor, RuntimeEntry } from "./board-runtime.ts";
import { projectIdentity } from "./project-tabs.ts";
import { readBoardSettings } from "../cli/storage.ts";

export const desktopAppName = "AI Taskboard";
export const defaultAgentLimits: AgentLimits = inheritedLimits;
export type AgentRole = keyof AgentLimits;

const defaultsId = "task-defaults-v2";
type TaskLimitsPreference = { limits: AgentLimits; savedAt?: number };

export const savedDefaults = (entries: RuntimeEntry[]) => entries.find(entry => entry.id === defaultsId);
const isNewerPreference = (current: RuntimeEntry | undefined, preference?: TaskLimitsPreference) =>
  (preference?.savedAt ?? 0) > (current?.limitsSavedAt ?? 0);

export function cachedTaskLimits(entries: RuntimeEntry[], preference?: TaskLimitsPreference): AgentLimits | undefined {
  const current = savedDefaults(entries);
  if (preference && isNewerPreference(current, preference)) return preference.limits;
  if (current?.limits) return current.limits;
  const legacy = entries.find(entry => entry.id === "task-defaults")?.limits;
  // The old cache stored 1/1 even without a profile override. Let callers
  // resolve that ambiguous value from the desktop profile.
  if (legacy && (legacy.executor !== 1 || legacy.reviewer !== 1)) return legacy;
  return preference?.limits;
}

export function parseAgentLimits(value: unknown): AgentLimits | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { executor, reviewer } = value as AgentLimits;
  const manager = 0;
  if (![executor, manager, reviewer].every(limit => Number.isSafeInteger(limit) && limit >= 0)) return;
  return { executor, manager, reviewer };
}

export function defaultDesktopProfile() {
  const home = homedir();
  const xdg = process.env.XDG_CONFIG_HOME;
  const appData = process.platform === "win32" ? process.env.APPDATA || join(home, "AppData", "Roaming")
    : process.platform === "darwin" ? join(home, "Library", "Application Support")
    : xdg && isAbsolute(xdg) ? xdg : join(home, ".config");
  return join(appData, desktopAppName);
}

export function readProfileTaskLimits(profile = defaultDesktopProfile()): TaskLimitsPreference | undefined {
  const path = join(profile, "task-limits.json");
  try {
    if (!lstatSync(path).isFile()) return;
    const file = openSync(path, "r");
    try {
      const stat = fstatSync(file);
      if (!stat.isFile()) return;
      const value: unknown = JSON.parse(readFileSync(file, "utf8"));
      const limits = parseAgentLimits(value);
      if (!limits) return;
      const { savedAt } = value as { savedAt?: number };
      // Older releases only wrote the preference file on explicit save.
      const timestamp = Math.trunc(stat.mtimeMs);
      return { limits, savedAt: typeof savedAt === "number" && Number.isSafeInteger(savedAt) && savedAt > 0
        ? savedAt : timestamp > 0 ? timestamp : undefined };
    } finally {
      closeSync(file);
    }
  } catch {
    return undefined;
  }
}

export function createAgentSlots(shared = false, snapshot?: (path: string) => RuntimeEntry[] | undefined) {
  const projects = new Map<string, string>();
  const sharedProject = shared ? (identity: string) => projects.get(identity) ?? identity : undefined;
  let limits = { ...defaultAgentLimits };
  let preference: TaskLimitsPreference | undefined;
  const active = new Map<string, AgentLimits>();
  type PendingUpdate = {
    state: RuntimeEntry["state"];
    timer: NodeJS.Timeout;
  };
  const pendingUpdates = new Map<string, PendingUpdate>();
  const discardUpdate = (id: string | undefined) => {
    if (id === undefined) return;
    const pending = pendingUpdates.get(id);
    if (pending) clearTimeout(pending.timer);
    pendingUpdates.delete(id);
  };
  const taskId = (key: string | undefined) => key?.replace(/^review:/, "");
  const observedEntries = (path: string) => snapshot ? snapshot(path) ?? [] : runtimeEntries(path);
  const inherited = (path: string) => cachedTaskLimits(observedEntries(path)) ?? limits;
  const persistDefaults = (path: string, replace = false) => runtimeTransaction(path, entries => {
    const saved = savedDefaults(entries);
    const useProfile = isNewerPreference(saved, preference) || (replace && preference?.savedAt === undefined);
    if (saved?.limits && !useProfile) return;
    const next = useProfile ? limits : cachedTaskLimits(entries, preference) ?? limits;
    const limitsSavedAt = useProfile ? preference?.savedAt : undefined;
    if (saved) {
      const previous = saved.limits;
      if (previous && (previous.executor !== next.executor || previous.reviewer !== next.reviewer)) {
        (saved.pendingLimits ??= []).push({ id: randomUUID(), previous, limits: { ...next } });
      }
      saved.limits = { ...next };
      saved.limitsSavedAt = limitsSavedAt;
    } else {
      const legacy = entries.findIndex(entry => entry.kind === "defaults");
      if (legacy >= 0) entries.splice(legacy, 1);
      entries.push({ id: defaultsId, owner: 0, kind: "defaults", limits: { ...next }, limitsSavedAt });
    }
  });
  const available = (project: string, role: AgentRole, overrides?: Partial<AgentLimits>) => {
    if (role === "manager") return Infinity;
    if (sharedProject) {
      const path = sharedProject(project);
      try {
        const entries = snapshot ? snapshot(path) : runtimeEntries(path);
        if (!entries) return 0;
        const settings = snapshot ? overrides : readBoardSettings(runtimeLocation(path)).taskLimits;
        const limit = settings?.[role] ??
          cachedTaskLimits(entries)?.[role] ?? limits[role];
        return limit === 0 ? Infinity : Math.max(0, limit - entries.filter(entry => entry.kind === "slot" && entry.role === role).length);
      } catch {
        // The board can become unavailable between receiving a snapshot and admitting work.
        return 0;
      }
    }
    const limit = overrides?.[role] ?? limits[role];
    return limit === 0 ? Infinity : Math.max(0, limit - (active.get(project)?.[role] ?? 0));
  };
  return {
    remember(project: string, persist = true) {
      if (shared) {
        if (persist) {
          const saved = savedDefaults(runtimeEntries(project));
          if (!saved?.limits || isNewerPreference(saved, preference)) persistDefaults(project);
        }
        projects.set(projectIdentity(project), project);
      }
    },
    claim(project: string, task: string, queuedMessageId?: string, maintenanceTask?: string) {
      if (sharedProject) {
        return registerRuntime(sharedProject(project), { kind: "task", task, queuedMessageId, maintenanceTask }, entries =>
          !entries.some(entry => entry.kind !== "queue" && entry.task === task));
      }
      return Object.assign(() => {}, { id: undefined, run: <T>(callback: () => T) => callback() });
    },
    inherited(project: string) { return sharedProject ? inherited(sharedProject(project)) : limits; },
    update(project: string, task: string, state: RuntimeEntry["state"], id: string | undefined) {
      if (!sharedProject || id === undefined) return;
      const pending = pendingUpdates.get(id);
      if (pending) {
        pending.state = state;
        return;
      }
      const path = sharedProject(project);
      const persist = (current: RuntimeEntry["state"]) => runtimeTransaction(path, entries => {
        const entry = entries.find(entry => entry.id === id && entry.owner === process.pid && entry.task === task);
        if (entry) entry.state = current;
      }, 0);
      try {
        persist(state);
      } catch (error) {
        if (!(error instanceof TaskboardError) || error.code !== "BOARD_BUSY") throw error;
        // Live activity is a snapshot. Keep only the latest state while another
        // process owns the lock and never wait for SQLite on the Electron thread.
        const deadline = performance.now() + 15_000;
        const retry = () => {
          const update = pendingUpdates.get(id);
          if (!update) return;
          try {
            persist(update.state);
          } catch (error) {
            if (error instanceof TaskboardError && error.code === "BOARD_BUSY" && performance.now() < deadline) {
              update.timer = setTimeout(retry, 50).unref();
              return;
            }
            console.warn("Could not share live manager activity.", error);
          }
          pendingUpdates.delete(id);
        };
        pendingUpdates.set(id, { state, timer: setTimeout(retry, 50).unref() });
      }
    },
    discardUpdate,
    defer(project: string, task: string, pending?: DeferredExecutor, expectedRevision?: number) {
      return sharedProject ? deferExecutor(sharedProject(project), task, pending, expectedRevision) : false;
    },
    entries(project: string) { return sharedProject ? observedEntries(sharedProject(project)) : []; },
    busy(project: string, task: string) {
      return sharedProject ? observedEntries(sharedProject(project)).some(entry => entry.kind !== "queue" && entry.task === task) : false;
    },
    get limits() { return { ...limits }; },
    configure(next: AgentLimits, savedAt?: number) {
      limits = { ...next, manager: 0 };
      preference = { limits, savedAt };
      if (shared) for (const path of projects.values()) persistDefaults(path, true);
    },
    available,
    acquire(project: string, role: AgentRole, overrides?: Partial<AgentLimits>, task?: string, queuedRevision?: number,
      operation?: RuntimeEntry["operation"], checkQueued?: (entry: RuntimeEntry) => void) {
      if (sharedProject) {
        const path = sharedProject(project);
        return registerRuntime(path, { kind: "slot", role, task, operation }, entries => {
          const limit = role === "manager" ? 0 : readBoardSettings(runtimeLocation(path)).taskLimits?.[role] ?? cachedTaskLimits(entries)?.[role] ?? limits[role];
          const queued = entries.find(entry => entry.kind === "queue" && entry.task === task);
          if (queued?.revision !== queuedRevision) {
            return "revision-mismatch";
          }
          if (queued) {
            checkQueued?.(queued);
          }
          const now = Date.now();
          if (!((queued?.writeProbeRetry?.notBefore ?? 0) <= now)) {
            return "write-probe";
          }
          if (!((queued?.routingRetryAt ?? 0) <= now)) {
            return "routing";
          }
          if (task && entries.some(entry => entry.kind !== "queue" && (entry.task === task ||
              entry.kind === "slot" && entry.role === role && taskId(entry.task) === taskId(task)))) {
            return "task-busy";
          }
          const hasCapacity = limit === 0 || entries.filter(entry => entry.kind === "slot" && entry.role === role).length < limit;
          if (!hasCapacity) {
            return "slot-limit";
          }
          return true;
        });
      }
      if (!available(project, role, overrides)) return;
      const counts = active.get(project) ?? { executor: 0, manager: 0, reviewer: 0 };
      counts[role]++;
      active.set(project, counts);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        counts[role]--;
        if (Object.values(counts).every(count => count === 0)) active.delete(project);
      };
      return Object.assign(release, { id: undefined, run: <T>(callback: () => T) => callback() });
    },
  };
}
