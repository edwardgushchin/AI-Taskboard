import { existsSync } from "node:fs";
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
  unavailable: boolean;
};

const projectKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;

function combine(models: ModelTokenUsage[]) {
  return totalTokenUsage(models.map(model => ({ ...model, threadId: "", turnId: "" })));
}

export class ApplicationUsage {
  private readonly file: string;
  private readonly projects = new Map<string, SavedProject>();
  private readonly pending = new Map<string, Promise<void>>();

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
    const missing = [...boards].filter(([path]) => !this.projects.has(projectKey(path)));
    await Promise.all(missing.map(([path, name]) => {
      const canonical = projectPath(path);
      if (!this.projects.has(projectKey(canonical))) return this.refresh(canonical, name);
    }));
  }

  refresh(path: string, name?: string, afterPending = false): Promise<void> {
    const key = projectKey(path);
    const running = this.pending.get(key);
    if (running) {
      return afterPending ? running.then(() => this.refresh(path, name)) : running;
    }
    const request = this.readProject(path, key, name).finally(() => this.pending.delete(key));
    this.pending.set(key, request);
    return request;
  }

  private async readProject(path: string, key: string, name?: string) {
    const previous = this.projects.get(key);
    // A missing board must not fall back to an ancestor board in the CLI.
    const result = existsSync(join(path, ".tasks", "board.json"))
      ? await callCli<ProjectUsage>(path, ["project-usage"])
      : undefined;
    const entry = {
      path,
      name: name?.trim() || previous?.name || basename(path) || path,
      usage: result?.ok ? result.data : previous?.usage,
      unavailable: !result?.ok,
    };
    if (JSON.stringify(previous) === JSON.stringify(entry)) return;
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
    const byRole = Object.fromEntries([...modelsByRole].map(([role, models]) => [role, combine(models)]));
    const byModel = combine(entries.flatMap(({ usage }) => usage?.byModel ?? []));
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
