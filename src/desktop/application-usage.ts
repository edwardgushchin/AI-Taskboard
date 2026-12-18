import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { projectUsage } from "../cli/project-usage.ts";
import { readJson, writeJson } from "../cli/storage.ts";
import { summarizeTokenUsage, totalTokenUsage, type ModelTokenUsage } from "../cli/token-usage.ts";
import { callCli } from "./cli.ts";
import { projectLabels, projectPath } from "./project-tabs.ts";

type ProjectUsage = ReturnType<typeof projectUsage>;
type SavedProject = {
  path: string;
  name: string;
  usage?: ProjectUsage;
  usageVersion?: number;
  sourceStamp?: string;
  unavailable: boolean;
};
type UsageRefresh = {
  request: Promise<void>;
  ifStale: boolean;
  followUp?: { name?: string | null; ifStale: boolean; request: Promise<void> };
};

// Bump when the rules for aggregating project usage change.
const usageVersion = 1;
const projectKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;

// Writers publish by atomic rename in these directories. The index selects the active archive versions.
async function usageSourceStamp(path: string): Promise<string | undefined> {
  try {
    const parts = await Promise.all(["board.json", "tasks", "archive", "manager-usage"].map(async name => {
      try {
        const s = await stat(join(path, ".tasks", name), { bigint: true });
        // A coarse directory clock can give two consecutive replacements the same timestamp.
        if (s.isDirectory() && s.mtimeNs % 1_000_000n === 0n && s.ctimeNs % 1_000_000n === 0n &&
            s.mtimeMs >= BigInt(Date.now() - 2_000)) return undefined;
        return [s.dev, s.ino, s.mtimeNs, s.ctimeNs].join("/");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && (name === "archive" || name === "manager-usage")) return "-";
        throw error;
      }
    }));
    return parts.includes(undefined) ? undefined : parts.join("|");
  } catch {
    return undefined;
  }
}

export class ApplicationUsage {
  private readonly file: string;
  private readonly projects = new Map<string, SavedProject>();
  private readonly pending = new Map<string, UsageRefresh>();

  constructor(profile: string) {
    this.file = join(profile, "application-usage.json");
    try {
      const saved = readJson(this.file) as SavedProject[];
      for (const entry of saved) this.projects.set(projectKey(entry.path), entry);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async importRecent(boards: ReadonlyMap<string, string>) {
    const requests = new Map<string, { path: string; name: string }>();
    for (const entry of this.projects.values()) {
      if ((entry.usageVersion ?? 0) < usageVersion) {
        requests.set(projectKey(entry.path), { path: entry.path, name: entry.name });
      }
    }
    for (const [path, name] of boards) {
      if (this.projects.has(projectKey(path))) continue;
      const canonical = projectPath(path);
      const key = projectKey(canonical);
      if (!this.projects.has(key)) requests.set(key, { path: canonical, name });
    }
    const entries = [...requests.values()];
    // A profile may have collected far more projects than the recent list holds.
    const batchSize = 4;
    for (let offset = 0; offset < entries.length; offset += batchSize) {
      await Promise.all(entries.slice(offset, offset + batchSize).map(({ path, name }) => this.refresh(path, name)));
    }
  }

  refresh(path: string, name?: string | null, afterPending: boolean | "if-stale" = false): Promise<void> {
    const key = projectKey(path);
    const running = this.pending.get(key);
    if (running) {
      if (!afterPending && !running.ifStale) return running.request;
      if (!running.followUp) {
        const refresh = () => this.refresh(path, running.followUp!.name, running.followUp!.ifStale ? "if-stale" : false);
        running.followUp = { name, ifStale: afterPending === "if-stale", request: running.request.then(refresh, refresh) };
      } else {
        if (name !== undefined) running.followUp.name = name;
        if (afterPending !== "if-stale") running.followUp.ifStale = false;
      }
      return running.followUp.request;
    }
    const request = this.readProject(path, key, name, afterPending === "if-stale").finally(() => this.pending.delete(key));
    this.pending.set(key, { request, ifStale: afterPending === "if-stale" });
    return request;
  }

  private async readProject(path: string, key: string, name: string | null | undefined, ifStale: boolean) {
    const previous = this.projects.get(key);
    const projectName = (name === undefined ? previous?.name : name?.trim()) || basename(path) || path;
    const before = await usageSourceStamp(path);
    if (ifStale && before && before === previous?.sourceStamp && previous.usage && !previous.unavailable &&
        previous.usageVersion === usageVersion && previous.name === projectName && existsSync(this.file)) return;
    // A missing board must not fall back to an ancestor board in the CLI.
    const result = existsSync(join(path, ".tasks", "board.json"))
      ? await callCli<ProjectUsage>(path, ["project-usage"])
      : undefined;
    const entry = {
      path,
      name: projectName,
      usage: result?.ok ? result.data : previous?.usage,
      usageVersion: result?.ok ? usageVersion : previous?.usageVersion,
      sourceStamp: result?.ok && before && before === await usageSourceStamp(path) ? before : undefined,
      unavailable: !result?.ok,
    };
    if (JSON.stringify(previous) === JSON.stringify(entry) && existsSync(this.file)) return;
    this.projects.set(key, entry);
    try {
      writeJson(this.file, [...this.projects.values()]);
    } catch (error) {
      if (previous) this.projects.set(key, previous);
      else this.projects.delete(key);
      throw error;
    }
  }

  summary(openProjects: string[]) {
    const entries = [...this.projects.values()];
    const labels = projectLabels(entries);
    const openKeys = new Set(openProjects.map(projectKey));
    const modelsByRole = new Map<string, ModelTokenUsage[]>();
    for (const { usage } of entries) {
      for (const [role, models] of Object.entries(usage?.byRole ?? {})) {
        const group = modelsByRole.get(role) ?? [];
        group.push(...models);
        modelsByRole.set(role, group);
      }
    }
    const byRole = Object.fromEntries([...modelsByRole].map(([role, models]) => [role, totalTokenUsage(models)]));
    const byModel = totalTokenUsage(entries.flatMap(({ usage }) => usage?.byModel ?? []));
    const projects = entries.map(({ usage, unavailable }, index) => ({
      ...labels[index],
      total: usage?.total ?? null,
      incomplete: unavailable || (usage?.incomplete ?? true),
      unavailable,
      open: openKeys.has(projectKey(labels[index].path)),
    }));
    return {
      ...summarizeTokenUsage(byModel),
      byModel,
      byRole,
      projects,
      incomplete: projects.some(project => project.incomplete),
    };
  }
}
