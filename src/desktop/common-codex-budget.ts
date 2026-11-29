import { join } from "node:path";
import { exists, readJson, writeJson } from "../cli/storage.ts";
import { dailyWindow, type BoardCodexUsage, type UsageRange } from "./codex-daily-budget.ts";

type DisabledPeriod = { startsAt: number; endsAt?: number };
type BudgetSettings = { limit?: number; disabled: DisabledPeriod[]; projects: string[] };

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
  private readonly projects = new Map<string, string>();
  private lastEventAt = 0;
  private balance?: {
    startsAt: number;
    resetsAt: number;
    ranges: UsageRange[];
    amounts: Map<string, number>;
    spent: number;
  };

  constructor(profile: string, usage: (project: string) => BoardCodexUsage) {
    this.path = join(profile, "codex-common-budget.json");
    this.usage = usage;
    this.settings = exists(this.path) ? readJson(this.path) as BudgetSettings : { disabled: [], projects: [] };
    for (const project of this.settings.projects) this.projects.set(this.key(project), project);
    const last = this.settings.disabled.at(-1);
    this.lastEventAt = last?.endsAt ?? last?.startsAt ?? 0;
  }

  private key(project: string) {
    return process.platform === "win32" ? project.toLowerCase() : project;
  }

  get limit() {
    return this.settings.limit;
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
    writeJson(this.path, next);
    this.settings = next;
    for (const [key, project] of added) this.projects.set(key, project);
    this.balance = undefined;
  }

  setLimit(limit: number | null, now = this.eventTime()) {
    if ((limit ?? undefined) === this.settings.limit) return;
    const { startsAt } = dailyWindow(now);
    const disabled = this.settings.disabled.filter(period => (period.endsAt ?? now) > startsAt);
    const last = disabled.at(-1);
    if (limit === null) {
      disabled.push({ startsAt: now });
    } else if (last && last.endsAt === undefined) {
      disabled[disabled.length - 1] = { ...last, endsAt: now };
    }
    const next = { ...this.settings, limit: limit ?? undefined, disabled };
    writeJson(this.path, next);
    this.settings = next;
    this.balance = undefined;
  }

  get(now = Date.now()) {
    const { limit } = this.settings;
    if (limit === undefined) return;
    let balance = this.balance;
    if (!balance || now < balance.startsAt || now >= balance.resetsAt) {
      const { startsAt, resetsAt } = dailyWindow(now);
      const ranges: UsageRange[] = [];
      let start = startsAt;
      for (const period of this.settings.disabled) {
        const end = Math.min(resetsAt, period.startsAt);
        if (end > start) ranges.push({ startsAt: start, endsAt: end });
        start = Math.max(start, period.endsAt ?? resetsAt);
      }
      if (start < resetsAt) ranges.push({ startsAt: start, endsAt: resetsAt });
      const amounts = new Map<string, number>();
      let spent = 0;
      for (const [key, project] of this.projects) {
        const amount = this.usage(project).confirmedSpend(ranges);
        amounts.set(key, amount);
        spent += amount;
      }
      this.balance = balance = { startsAt, resetsAt, ranges, amounts, spent };
    }
    const { spent, resetsAt } = balance;
    return {
      limit, spent, remaining: Math.max(0, limit - spent), resetsAt,
      reason: spent >= limit ? "exhausted" as const : undefined,
    };
  }

  update(project: string) {
    const balance = this.balance;
    if (!balance) return;
    const key = this.key(project);
    const previous = balance.amounts.get(key);
    if (previous === undefined) return;
    const spent = this.usage(project).confirmedSpend(balance.ranges);
    balance.amounts.set(key, spent);
    balance.spent += spent - previous;
  }
}
