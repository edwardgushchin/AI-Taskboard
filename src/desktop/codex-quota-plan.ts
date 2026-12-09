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
  if (!weeklyWindow) return;
  const { remaining, resetsAt, startsAt, invalidForecastTime } = weeklyWindow;
  if (invalidForecastTime || resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= now ||
      !Number.isFinite(remaining) || remaining < 0 || remaining > 100 ||
      (startsAt != null && startsAt > observedAt)) return;

  const dayWindow = dailyWindow(now, resetTime);
  if (observedAt < dayWindow.startsAt) return;
  // Small corrections to Codex's reset timestamp still describe the same weekly window.
  const sameWeek = previous && Math.abs(resetsAt - previous.resetsAt) <= resetTimeToleranceMs;
  if (previous && now < previous.endsAt &&
      (observedAt < previous.startedAt || (!sameWeek && resetsAt < previous.resetsAt))) return;
  const endsAt = Math.min(dayWindow.resetsAt, resetsAt);
  const day: QuotaDay = previous && sameWeek &&
      previous.startedAt >= dayWindow.startsAt && previous.startedAt <= observedAt
    ? { ...previous, endsAt, allowance: Math.ceil(previous.allowance),
        lowestBalance: Math.min(previous.lowestBalance, remaining) }
    : { startedAt: observedAt, endsAt, resetsAt, openingBalance: remaining, lowestBalance: remaining,
        allowance: Math.ceil(remaining * (endsAt - observedAt) / (resetsAt - observedAt)) };

  // The account delta already includes all boards and any other Codex clients.
  const spent = day.openingBalance - day.lowestBalance;
  const left = Math.ceil(Math.max(0, Math.min(day.lowestBalance, day.allowance - spent)));
  const view: QuotaPlanView = {
    enabled: true, reason: left === 0 ? "exhausted" : undefined,
    allowance: day.allowance, remaining: left, observedAt, nextAt: endsAt,
  };
  return { day, view };
}
