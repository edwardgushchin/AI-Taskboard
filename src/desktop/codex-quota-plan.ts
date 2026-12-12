import { defaultCodexDailyResetTime, scheduleTimePattern } from "../cli/model.ts";
import { dailyWindow } from "./codex-daily-budget.ts";
import type { ProviderLimits } from "./provider-limits.ts";

export interface QuotaDay {
  startedAt: number;
  endsAt: number;
  resetsAt: number;
  allowance: number;
  openingBalance: number;
  lowestBalance: number;
}

export interface QuotaPlanView {
  enabled: boolean;
  reason?: "waiting" | "exhausted" | "unsupported";
  allowance?: number;
  remaining?: number;
  observedAt?: number;
  nextAt?: number;
}

export function quotaViewState(view: QuotaPlanView | undefined, now: number) {
  if (view?.reason === "unsupported") return "available";
  if (!view?.observedAt || view.observedAt > now || now - view.observedAt >= 65_000 ||
      !((view.nextAt ?? 0) > now)) return "waiting";
  return view.reason ?? "available";
}

export function quotaViewPaused(view: QuotaPlanView | undefined, now: number) {
  return quotaViewState(view, now) !== "available";
}

const dayMinutes = 24 * 60;
const resetTimeToleranceMs = 5_000;

export function planCodexQuota(snapshot: ProviderLimits | undefined, previous: QuotaDay | undefined, now: number,
  resetTime?: string) {
  const observedAt = snapshot?.observedAt;
  if (snapshot?.state !== "ready" || !snapshot.resetObservationAccount || observedAt === undefined ||
      !Number.isFinite(observedAt) || observedAt > now || now - observedAt >= 60_000) return;
  const week = snapshot.windows.filter(window => window.durationMins === 7 * dayMinutes);
  const canonical = week.filter(window => window.name.toLowerCase() === "codex");
  const weeklyWindow = canonical.length === 1 ? canonical[0] : week.length === 1 ? week[0] : undefined;
  const monthlyWindow = snapshot.provider === "Kimi"
    ? snapshot.windows.find(window => window.name === "monthCode") ?? snapshot.windows.find(window => window.name === "monthTotal")
    : undefined;
  const quotaWindow = weeklyWindow ?? monthlyWindow;
  if (!quotaWindow) return;
  const { remaining, resetsAt, startsAt, invalidForecastTime } = quotaWindow;
  if (invalidForecastTime || resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= now ||
      !Number.isFinite(remaining) || remaining < 0 || remaining > 100 ||
      (startsAt != null && startsAt > observedAt)) return;

  const dayWindow = dailyWindow(now, resetTime);
  if (observedAt < dayWindow.startsAt) return;
  // Small reset-time corrections still describe the same provider quota window.
  const sameWeek = previous && resetsAt >= previous.resetsAt - resetTimeToleranceMs;
  if (previous && now < previous.endsAt &&
      (observedAt < previous.startedAt || (!sameWeek && resetsAt < previous.resetsAt))) return;
  const endsAt = Math.min(dayWindow.resetsAt, resetsAt);
  const day: QuotaDay = previous && sameWeek &&
      now < previous.endsAt && previous.startedAt <= observedAt
    ? { ...previous, resetsAt, endsAt, allowance: Math.ceil(previous.allowance),
        lowestBalance: Math.min(previous.lowestBalance, remaining) }
    : { startedAt: observedAt, endsAt, resetsAt, openingBalance: remaining, lowestBalance: remaining,
        allowance: Math.ceil(remaining * (endsAt - observedAt) / (resetsAt - observedAt)) };

  // The account delta already includes all boards and other provider clients.
  const spent = day.openingBalance - day.lowestBalance;
  const left = Math.ceil(Math.max(0, Math.min(day.lowestBalance, day.allowance - spent)));
  const view: QuotaPlanView = {
    enabled: true, reason: left === 0 ? "exhausted" : undefined,
    allowance: day.allowance, remaining: left, observedAt, nextAt: endsAt,
  };
  return { day, view };
}

type Accounts = Record<string, QuotaDay>;

export function legacyQuotaResetTime(plans: Accounts[], now: number) {
  let time = defaultCodexDailyResetTime;
  let latest = -Infinity;
  for (const accounts of plans) {
    for (const [key, day] of Object.entries(accounts)) {
      const candidate = key.includes("/") ? key.slice(key.lastIndexOf("/") + 1) : "00:00";
      if (!scheduleTimePattern.test(candidate) || day.startedAt > now || day.endsAt <= now) continue;
      // The old app always generated a default plan alongside custom schedules.
      if (candidate !== defaultCodexDailyResetTime && day.startedAt > latest) {
        time = candidate;
        latest = day.startedAt;
      }
    }
  }
  return time;
}

export function planAccountQuota(snapshot: ProviderLimits, accounts: Accounts, now: number,
  schedule: { time: string; changedAt: number }) {
  const account = snapshot.resetObservationAccount;
  if (!account) return;
  // Older versions split one balance across account/HH:MM keys (midnight used the bare account).
  const keys = Object.keys(accounts).filter(key => key === account ||
    (key.startsWith(account + "/") && scheduleTimePattern.test(key.slice(account.length + 1))));
  let previous: QuotaDay | undefined;
  for (const key of keys) {
    const saved = accounts[key];
    const endsAt = saved.startedAt <= schedule.changedAt && schedule.changedAt < saved.endsAt
      ? Math.min(saved.resetsAt, dailyWindow(schedule.changedAt, schedule.time).resetsAt) : saved.endsAt;
    if (endsAt <= now) continue;
    const first: QuotaDay = !previous || saved.startedAt < previous.startedAt ? { ...saved, endsAt } : previous;
    previous = { ...first, lowestBalance: Math.min(saved.lowestBalance, previous?.lowestBalance ?? saved.lowestBalance) };
  }
  const plan = planCodexQuota(snapshot, previous, now, schedule.time);
  if (!plan) return;
  const next = { ...accounts };
  for (const key of keys) delete next[key];
  next[account] = plan.day;
  return { accounts: next, view: plan.view };
}
