import { defaultCodexDailyResetTime, scheduleTimePattern } from "../cli/model.ts";
import { dailyWindow } from "./codex-daily-budget.ts";
import type { ProviderLimits } from "./provider-limits.ts";

export interface QuotaDay {
  kimiWindow?: string;
  startedAt: number;
  lastObservedAt?: number;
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
  if (!view?.observedAt || view.observedAt > now || now - view.observedAt >= 60_000 ||
      !((view.nextAt ?? 0) > now)) return "waiting";
  return view.reason ?? "available";
}

export function quotaViewPaused(view: QuotaPlanView | undefined, now: number) {
  return quotaViewState(view, now) !== "available";
}

const dayMinutes = 24 * 60;
const resetTimeToleranceMs = 5_000;
const minuteMs = 60_000;

function quotaWindowFor(snapshot: ProviderLimits) {
  if (snapshot.provider === "Kimi") {
    const total = snapshot.windows.find(window => window.name === "monthTotal");
    if (total) {
      return total;
    }
  }
  const week = snapshot.windows.filter(window => window.durationMins === 7 * dayMinutes);
  const canonical = week.filter(window => window.name.toLowerCase() === "codex");
  const weeklyWindow = canonical.length === 1 ? canonical[0] : week.length === 1 ? week[0] : undefined;
  if (weeklyWindow || snapshot.provider !== "Kimi") {
    return weeklyWindow;
  }
  return snapshot.windows.find(window => window.name === "monthCode");
}

function matchesWindow(day: QuotaDay, kimiWindow?: string) {
  // Untagged Kimi plans preferred Code, even when both resets coincided.
  if (!kimiWindow) {
    return true;
  }
  return day.kimiWindow ? day.kimiWindow === kimiWindow : kimiWindow !== "monthTotal";
}

export function planCodexQuota(snapshot: ProviderLimits | undefined, previous: QuotaDay | undefined, now: number,
  resetTime?: string) {
  const observedAt = snapshot?.observedAt;
  if (snapshot?.state !== "ready" || !snapshot.resetObservationAccount || observedAt === undefined ||
      !Number.isFinite(observedAt) || observedAt > now || now - observedAt >= 60_000) return;
  const quotaWindow = quotaWindowFor(snapshot);
  if (!quotaWindow) return;
  const { remaining, resetsAt, startsAt, invalidForecastTime } = quotaWindow;
  if (invalidForecastTime || resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= now ||
      !Number.isFinite(remaining) || remaining < 0 || remaining > 100 ||
      (startsAt != null && startsAt > observedAt)) return;

  const dayWindow = dailyWindow(now, resetTime);
  if (observedAt < dayWindow.startsAt) return;
  const endsAt = Math.min(dayWindow.resetsAt, resetsAt);
  const kimiWindow = snapshot.provider === "Kimi" ? quotaWindow.name : undefined;
  let active = previous && now < previous.endsAt && matchesWindow(previous, kimiWindow) ? previous : undefined;
  if (active) {
    const last = active.lastObservedAt ?? active.startedAt;
    const shift = resetsAt - active.resetsAt;
    if (observedAt < last || shift < -resetTimeToleranceMs) {
      return;
    }
    // Ignore sub-minute drift. Without an explicit start, require a full refill.
    if (snapshot.provider === "Codex" && shift >= minuteMs) {
      const start = startsAt === undefined && remaining === 100 && active.lowestBalance < 100
        ? resetsAt - 7 * dayMinutes * minuteMs
        : startsAt;
      if (start != null && last < start && start <= observedAt) {
        active = undefined;
      }
    }
  }
  const day: QuotaDay = active ? {
    ...active,
    resetsAt,
    endsAt,
    allowance: Math.ceil(active.allowance),
    lowestBalance: Math.min(active.lowestBalance, remaining),
  } : {
    startedAt: observedAt,
    endsAt,
    resetsAt,
    openingBalance: remaining,
    lowestBalance: remaining,
    allowance: Math.ceil(remaining * (endsAt - observedAt) / (resetsAt - observedAt)),
  };
  if (snapshot.provider === "Codex") {
    day.lastObservedAt = observedAt;
  } else if (kimiWindow) {
    day.kimiWindow = kimiWindow;
  }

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
  const kimiWindow = snapshot.provider === "Kimi" ? quotaWindowFor(snapshot)?.name : undefined;
  // Keep the active plan under the account and temporarily absent windows under account/window.
  // Older versions split one balance across account/HH:MM keys.
  const keys = Object.keys(accounts).filter(key => key === account ||
    (key.startsWith(account + "/") && scheduleTimePattern.test(key.slice(account.length + 1))) ||
    (kimiWindow && accounts[key].kimiWindow && key === account + "/" + accounts[key].kimiWindow));
  const next = { ...accounts };
  for (const key of keys) {
    delete next[key];
  }
  let previous: QuotaDay | undefined;
  for (const key of keys) {
    const saved = accounts[key];
    const endsAt = saved.startedAt <= schedule.changedAt && schedule.changedAt < saved.endsAt
      ? Math.min(saved.resetsAt, dailyWindow(schedule.changedAt, schedule.time).resetsAt) : saved.endsAt;
    if (endsAt <= now) continue;
    if (!matchesWindow(saved, kimiWindow)) {
      if (saved.kimiWindow) {
        next[account + "/" + saved.kimiWindow] = { ...saved, endsAt };
      }
      continue;
    }
    const first: QuotaDay = !previous || saved.startedAt < previous.startedAt ? { ...saved, endsAt } : previous;
    const last = Math.max(saved.lastObservedAt ?? saved.startedAt, previous?.lastObservedAt ?? previous?.startedAt ?? 0);
    previous = { ...first, lowestBalance: Math.min(saved.lowestBalance, previous?.lowestBalance ?? saved.lowestBalance) };
    if (snapshot.provider === "Codex") {
      previous.lastObservedAt = last;
    }
  }
  const plan = planCodexQuota(snapshot, previous, now, schedule.time);
  if (!plan) return;
  next[account] = plan.day;
  return { accounts: next, view: plan.view };
}
