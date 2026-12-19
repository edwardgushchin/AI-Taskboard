import { join } from "node:path";
import { readJson, writeJson } from "../cli/storage.ts";
import { dailyWindow, type BoardCodexUsage, type UsageRange } from "./codex-daily-budget.ts";

type DisabledPeriod = { startsAt: number; endsAt?: number };
const legacyImportVersion = 2;
type BudgetSettings = { limit?: number; resetAt?: number; disabled: DisabledPeriod[]; projects: string[]; legacyImported?: true | number };
export const unavailableCommonBudget = { limit: 0, spent: 0, remaining: 0, resetsAt: 0, reason: "unavailable" as const };

export function parseCommonCodexLimit(value: unknown) {
  if (value === "") return null;
  if (typeof value !== "string" || /[^0-9]/.test(value)) return undefined;
  const limit = Number(value);
  if (Number.isSafeInteger(limit) && limit > 0) return limit;
}

export class CommonCodexBudget {
  private readonly path: string;
  private readonly usage: (project: string) => BoardCodexUsage;
  private settings: BudgetSettings;
  private settingsRetryAt = 0;
  private readonly projects = new Map<string, string>();
  private lastEventAt = 0;
  private balance?: {
    startsAt: number;
    resetsAt: number;
    ranges: UsageRange[];
    amounts: Map<string, number>;
    failed: Set<string>;
    retryAt: number;
    spent: number;
  };

  constructor(profile: string, usage: (project: string) => BoardCodexUsage) {
    this.path = join(profile, "codex-common-budget.json");
    this.usage = usage;
    this.settings = { disabled: [], projects: [] };
    this.readSettings();
  }

  private readSettings() {
    try {
      const saved = readJson(this.path) as BudgetSettings;
      if (!Array.isArray(saved.projects) || saved.projects.some(project => typeof project !== "string") ||
          !Array.isArray(saved.disabled) || saved.disabled.some(period => !Number.isFinite(period?.startsAt) ||
            (period.endsAt !== undefined && (!Number.isFinite(period.endsAt) || period.endsAt < period.startsAt))) ||
          (saved.resetAt !== undefined && !Number.isFinite(saved.resetAt)) ||
          (saved.limit !== undefined && (!Number.isSafeInteger(saved.limit) || saved.limit <= 0))) {
        throw new Error("Invalid common Codex budget settings.");
      }
      this.settings = saved;
      for (const project of saved.projects) this.projects.set(this.key(project), project);
      const last = saved.disabled.at(-1);
      this.lastEventAt = Math.max(this.lastEventAt, saved.resetAt ?? 0, last?.endsAt ?? last?.startsAt ?? 0);
      this.settingsRetryAt = 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || this.settingsRetryAt) {
        this.settingsRetryAt = Date.now() + 5_000;
        console.warn("Could not read the common Codex budget settings.", error);
      }
    }
  }

  private key(project: string) {
    return process.platform === "win32" ? project.toLowerCase() : project;
  }

  get limit() {
    return this.settings.limit;
  }

  get needsLegacyImport() {
    return !this.settingsRetryAt && this.settings.limit !== undefined && this.settings.legacyImported !== legacyImportVersion;
  }

  finishLegacyImport() {
    const next = { ...this.settings, legacyImported: legacyImportVersion };
    writeJson(this.path, next);
    this.settings = next;
  }

  eventTime(at = Date.now()) {
    // Keep the order of a toggle and observations delivered in the same millisecond.
    this.lastEventAt = Math.floor(this.lastEventAt) === at
      ? Math.min(at + 0.999, this.lastEventAt + 0.001)
      : at;
    return this.lastEventAt;
  }

  register(projects: readonly string[]) {
    const added = new Map<string, string>();
    for (const project of projects) {
      const key = this.key(project);
      if (!this.projects.has(key)) added.set(key, project);
    }
    if (!added.size) return;
    const next = { ...this.settings, projects: [...this.projects.values(), ...added.values()] };
    if (!this.settingsRetryAt) writeJson(this.path, next);
    this.settings = next;
    for (const [key, project] of added) {
      this.projects.set(key, project);
      this.update(project);
    }
  }

  setLimit(limit: number | null, now = this.eventTime()) {
    if (this.settingsRetryAt) {
      this.readSettings();
      if (this.settingsRetryAt) throw new Error("Common Codex budget settings are unavailable.");
    }
    if ((limit ?? undefined) === this.settings.limit) return;
    const { startsAt } = dailyWindow(now);
    const disabled = this.settings.disabled.filter(period => (period.endsAt ?? now) > startsAt);
    const last = disabled.at(-1);
    if (limit === null && this.settings.limit !== undefined) {
      disabled.push({ startsAt: now });
    } else if (last && last.endsAt === undefined) {
      disabled[disabled.length - 1] = { ...last, endsAt: now };
    }
    const next: BudgetSettings = { ...this.settings, projects: [...this.projects.values()], limit: limit ?? undefined, disabled };
    writeJson(this.path, next);
    this.settings = next;
    this.balance = undefined;
  }

  reset(now = this.eventTime()) {
    if (this.settingsRetryAt || this.settings.limit === undefined) return false;
    const next = { ...this.settings, resetAt: now };
    writeJson(this.path, next);
    this.settings = next;
    this.balance = undefined;
    return true;
  }

  get(now = Date.now()) {
    if (this.settingsRetryAt && Date.now() >= this.settingsRetryAt) this.readSettings();
    if (this.settingsRetryAt) return unavailableCommonBudget;
    const { limit } = this.settings;
    if (limit === undefined) return;
    let balance = this.balance;
    if (!balance || now < balance.startsAt || now >= balance.resetsAt) {
      const { startsAt, resetsAt } = dailyWindow(now);
      const ranges: UsageRange[] = [];
      let start = Math.max(startsAt, this.settings.resetAt ?? startsAt);
      for (const period of this.settings.disabled) {
        const end = Math.min(resetsAt, period.startsAt);
        if (end > start) ranges.push({ startsAt: start, endsAt: end });
        start = Math.max(start, period.endsAt ?? resetsAt);
      }
      if (start < resetsAt) ranges.push({ startsAt: start, endsAt: resetsAt });
      this.balance = balance = {
        startsAt, resetsAt, ranges, amounts: new Map(), failed: new Set(), retryAt: 0, spent: 0,
      };
      for (const project of this.projects.values()) this.update(project);
    } else if (balance.failed.size && now >= balance.retryAt) {
      for (const key of [...balance.failed]) this.update(this.projects.get(key)!);
    }
    const { spent, resetsAt } = balance;
    return {
      limit, spent, remaining: Math.max(0, limit - spent), resetsAt,
      reason: spent >= limit ? "exhausted" as const :
        balance.failed.size || this.needsLegacyImport ? "unavailable" as const : undefined,
    };
  }

  update(project: string) {
    const balance = this.balance;
    if (!balance) return;
    const key = this.key(project);
    if (!this.projects.has(key)) return;
    try {
      const spent = this.usage(project).confirmedSpend(balance.ranges);
      balance.spent += spent - (balance.amounts.get(key) ?? 0);
      balance.amounts.set(key, spent);
      balance.failed.delete(key);
    } catch (error) {
      if (!balance.failed.has(key)) console.warn("Could not read a board journal for the common Codex budget.", error);
      balance.failed.add(key);
      balance.retryAt = Date.now() + 5_000;
    }
  }
}
