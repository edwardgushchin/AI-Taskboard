import assert from "node:assert/strict";
import test from "node:test";
import { legacyQuotaResetTime, planAccountQuota, planCodexQuota, quotaViewPaused } from "../src/desktop/codex-quota-plan.ts";
import { confirmedQuota, type ProviderLimits } from "../src/desktop/provider-limits.ts";

const hour = 3_600_000;
const minute = 60_000;
const enabledAt = new Date(2026, 11, 8, 11, 30).getTime();
const nextMorning = new Date(enabledAt).setHours(33, 0, 0, 0);
const reset = enabledAt + 94.5 * hour;

function sample(remaining: number, observedAt = enabledAt, resetsAt = reset): ProviderLimits {
  return {
    provider: "Codex", state: "ready", observedAt, resetObservationAccount: "account",
    windows: [{ name: "short", durationMins: 300, remaining: 2 },
      { name: "weekly", durationMins: 10080, remaining, resetsAt }],
  };
}

test("first partial day uses the weekly balance and the time left to the default 09:00 reset", () => {
  const plan = planCodexQuota(sample(32), undefined, enabledAt)!;
  const expected = Math.ceil(32 * (nextMorning - enabledAt) / (reset - enabledAt));
  assert.equal(plan.view.allowance, expected);
  assert.equal(plan.view.remaining, expected);
  assert.equal(plan.view.nextAt, nextMorning);
  assert.equal(plan.view.reason, undefined);
});

function monthly(total: number | undefined, code: number, observedAt = enabledAt, resetsAt = reset): ProviderLimits {
  const windows: ProviderLimits["windows"] = [
    { name: "limit5h", durationMins: 300, remaining: 63, resetsAt: observedAt + hour },
    { name: "monthCode", period: "month", remaining: code, resetsAt: reset + hour },
  ];
  if (total !== undefined) {
    windows.push({ name: "monthTotal", period: "month", remaining: total, resetsAt });
  }
  return { provider: "Kimi", state: "ready", observedAt, resetObservationAccount: "kimi-managed", windows };
}

test("Kimi uses the total for pacing while each provider window can stop automatic work", () => {
  const empty = monthly(0, 47);
  const exhausted = planCodexQuota(empty, undefined, enabledAt)!;
  assert.equal(exhausted.view.remaining, 0);
  assert.equal(exhausted.view.reason, "exhausted");
  assert.ok(quotaViewPaused(exhausted.view, enabledAt));
  assert.deepEqual(confirmedQuota(empty, enabledAt), { resetsAt: reset });

  const snapshot = monthly(80, 40);
  const plan = planCodexQuota(snapshot, undefined, enabledAt)!;
  assert.equal(plan.day.resetsAt, reset);
  assert.equal(plan.view.allowance, Math.ceil(80 * (nextMorning - enabledAt) / (reset - enabledAt)));
  assert.equal(confirmedQuota(snapshot, enabledAt), "available");
  snapshot.windows.reverse();
  assert.deepEqual(planCodexQuota(snapshot, undefined, enabledAt), plan);
  for (const name of ["limit5h", "monthCode"]) {
    const restricted = monthly(80, 40);
    const window = restricted.windows.find(item => item.name === name)!;
    window.remaining = 0;
    assert.deepEqual(planCodexQuota(restricted, plan.day, enabledAt), plan);
    assert.deepEqual(confirmedQuota(restricted, enabledAt), { resetsAt: window.resetsAt });
  }
});

test("Kimi replaces Code before merging old schedules and shares spent points across reloads", () => {
  const schedule = { time: "09:00", changedAt: 0 };
  const coding = planCodexQuota(monthly(undefined, 47), undefined, enabledAt)!;
  assert.equal(coding.day.openingBalance, 47);
  const at = enabledAt + minute;
  for (const resetsAt of [reset, coding.day.resetsAt, reset + 2 * hour]) {
    const legacy = { ...coding.day, lowestBalance: 0 };
    delete legacy.kimiWindow;
    const snapshot = monthly(80, 46, at, resetsAt);
    const migrated = planAccountQuota(snapshot, { "kimi-managed/09:00": legacy }, at, schedule)!;
    const fresh = planCodexQuota(snapshot, undefined, at)!;
    assert.deepEqual(migrated.accounts, { "kimi-managed": fresh.day });
    assert.deepEqual(planCodexQuota(snapshot, coding.day, at), fresh);
    const otherBoard = monthly(78, 10, at + minute, resetsAt);
    const spent = planAccountQuota(otherBoard, {
      ...migrated.accounts,
      "kimi-managed/10:00": legacy,
    }, at + minute, schedule)!;
    assert.equal(spent.view.remaining, fresh.view.allowance! - 2);
    const reload = JSON.parse(JSON.stringify(spent.accounts));
    assert.deepEqual(planAccountQuota(otherBoard, reload, at + minute, schedule), spent);
    const rebound = monthly(80, 47, at + minute, resetsAt);
    assert.deepEqual(planAccountQuota(rebound, reload, at + minute, schedule), spent);
  }
});

test("Kimi waits for a fresh total at reset instead of switching to Code", () => {
  const at = enabledAt + hour;
  const before = monthly(0, 47, enabledAt, at);
  const plan = planCodexQuota(before, undefined, enabledAt)!;
  assert.equal(plan.view.nextAt, at);
  const expired = monthly(0, 47, at, at);
  assert.equal(planCodexQuota(expired, plan.day, at), undefined);
  assert.ok(quotaViewPaused(plan.view, at));
  assert.equal(confirmedQuota(expired, at), undefined);
  const updated = monthly(90, 47, at);
  updated.windows = updated.windows.filter(window => window.name !== "monthCode");
  const renewed = planCodexQuota(updated, plan.day, at)!;
  assert.equal(renewed.day.openingBalance, 90);
  assert.equal(quotaViewPaused(renewed.view, at), false);
  assert.equal(planCodexQuota(updated, renewed.day, at + minute), undefined);
});

test("Kimi uses a weekly window only when the total is absent", () => {
  const week = { name: "limit7d", durationMins: 10080, remaining: 30, resetsAt: reset + hour };
  const legacy = monthly(undefined, 47);
  legacy.windows.push(week);
  const weekly = planCodexQuota(legacy, undefined, enabledAt)!;
  assert.equal(weekly.day.openingBalance, 30);
  for (const remaining of [0, 80]) {
    const snapshot = monthly(remaining, 47);
    const expected = planCodexQuota(snapshot, undefined, enabledAt)!;
    snapshot.windows.unshift(week);
    assert.deepEqual(planCodexQuota(snapshot, weekly.day, enabledAt), expected);
    snapshot.windows.reverse();
    assert.deepEqual(planCodexQuota(snapshot, weekly.day, enabledAt), expected);
    assert.equal(quotaViewPaused(expected.view, enabledAt), remaining === 0);
  }
  const expired = monthly(0, 47, enabledAt, enabledAt);
  expired.windows.push(week);
  assert.equal(planCodexQuota(expired, weekly.day, enabledAt), undefined);
});

test("Kimi restores the spent total after temporary Code or weekly snapshots and JSON reloads", () => {
  const schedule = { time: "09:00", changedAt: 0 };
  const first = planAccountQuota(monthly(80, 47), {}, enabledAt, schedule)!;
  for (const weekly of [false, true]) {
    for (const balance of [78, 50]) {
      const at = enabledAt + minute;
      const spent = planAccountQuota(monthly(balance, 47, at), first.accounts, at, schedule)!;
      const fallback = monthly(undefined, 47, at + minute);
      if (weekly) {
        fallback.windows.push({ name: "limit7d", durationMins: 10080, remaining: 30, resetsAt: reset });
      }
      const temporary = planAccountQuota(fallback, spent.accounts, at + minute, schedule)!;
      assert.equal(temporary.accounts["kimi-managed"].openingBalance, weekly ? 30 : 47);
      const reload = JSON.parse(JSON.stringify(temporary.accounts));
      const repeated = planAccountQuota(fallback, reload, at + minute, schedule)!;
      assert.deepEqual(repeated, temporary);
      const now = at + 2 * minute;
      const restored = planAccountQuota(monthly(balance, 46, now), repeated.accounts, now, schedule)!;
      assert.equal(restored.view.remaining, spent.view.remaining);
      assert.equal(quotaViewPaused(restored.view, now), balance === 50);
      assert.deepEqual(restored.accounts["kimi-managed"], spent.accounts["kimi-managed"]);
      const tomorrow = planAccountQuota(monthly(balance, 46, nextMorning), reload, nextMorning, schedule)!;
      assert.equal(tomorrow.accounts["kimi-managed"].startedAt, nextMorning);
    }
  }
});

test("new usage lowers the same shared allowance and a restart cannot renew it", () => {
  const initial = planCodexQuota(sample(32), undefined, enabledAt)!;
  const later = enabledAt + 3 * hour;
  const stored = JSON.parse(JSON.stringify(initial.day));
  const continued = planCodexQuota(sample(29, later), stored, later)!;
  assert.equal(continued.view.reason, undefined);
  assert.equal(continued.view.remaining, initial.day.allowance - 3);
  const spent = planCodexQuota(sample(24, later + minute), continued.day, later + minute)!;
  assert.equal(spent.view.reason, "exhausted");
  assert.equal(spent.view.remaining, 0);
  assert.equal(planCodexQuota(sample(28, later + 2 * minute), spent.day, later + 2 * minute)!.view.remaining, 0);
});

test("a saved fractional allowance rounds up without losing spend, and a depleted week has zero left", () => {
  const initial = planCodexQuota(sample(32), undefined, enabledAt)!;
  const now = enabledAt + minute;
  const stored = { ...initial.day, allowance: 3.95, lowestBalance: 28.75 };
  const updated = planCodexQuota(sample(29, now), stored, now)!;
  assert.equal(updated.day.lowestBalance, 28.75);
  assert.equal(updated.day.allowance, 4);
  assert.equal(updated.view.remaining, 1);

  const last = planCodexQuota(sample(0.5), undefined, enabledAt)!;
  assert.equal(last.view.allowance, 1);
  assert.equal(last.view.remaining, 1);
  const depleted = planCodexQuota(sample(0, now), last.day, now)!;
  assert.equal(depleted.view.remaining, 0);
  assert.equal(depleted.view.reason, "exhausted");
});

test("a configured afternoon reset requires a new snapshot while the default schedule keeps its allowance", () => {
  const boundary = new Date(enabledAt).setHours(14, 30, 0, 0);
  const custom = planCodexQuota(sample(32), undefined, enabledAt, "14:30")!;
  const standard = planCodexQuota(sample(32), undefined, enabledAt)!;
  assert.equal(custom.view.nextAt, boundary);
  assert.equal(custom.view.allowance, Math.ceil(32 * (boundary - enabledAt) / (reset - enabledAt)));
  assert.equal(planCodexQuota(sample(23, boundary - 1), custom.day, boundary, "14:30"), undefined);
  const current = planCodexQuota(sample(23, boundary), custom.day, boundary, "14:30")!;
  assert.equal(current.view.nextAt, new Date(boundary).setHours(38, 30, 0, 0));
  assert.equal(current.day.openingBalance, 23);
  assert.equal(planCodexQuota(sample(23, boundary), standard.day, boundary)!.view.reason, "exhausted");
});

test("the daily reset uses a fresh balance and a provider reset starts a new period", () => {
  const previous = planCodexQuota(sample(32), undefined, enabledAt)!;
  assert.equal(planCodexQuota(sample(23, nextMorning - 1), previous.day, nextMorning), undefined);
  const current = planCodexQuota(sample(23, nextMorning), previous.day, nextMorning)!;
  const followingMorning = new Date(nextMorning).setHours(33, 0, 0, 0);
  assert.equal(current.day.allowance, Math.ceil(23 * (followingMorning - nextMorning) / (reset - nextMorning)));
  const final = planCodexQuota(sample(4, reset - hour), current.day, reset - hour)!;
  assert.equal(final.view.nextAt, reset);
  assert.equal(final.view.allowance, 4);
  assert.equal(planCodexQuota(sample(0, reset - 1), final.day, reset), undefined);
  assert.ok(planCodexQuota(sample(100, reset, reset + 7 * 24 * hour), final.day, reset)!.view.remaining! > 0);
});

test("a forward reset-time drift cannot restore an exhausted daily allowance", () => {
  const initial = planCodexQuota(sample(5), undefined, enabledAt)!;
  const later = enabledAt + minute;
  const exhausted = planCodexQuota(sample(0, later), initial.day, later)!;
  assert.equal(exhausted.view.remaining, 0);
  const recovered = planCodexQuota(sample(100, later, reset + 32_000), exhausted.day, later)!;
  assert.equal(recovered.day.openingBalance, exhausted.day.openingBalance);
  assert.equal(recovered.day.resetsAt, reset + 32_000);
  assert.equal(recovered.view.remaining, 0);
});

test("an early Codex week releases the daily pause once, including across restarts", () => {
  const old = {
    startedAt: 1797489020686,
    endsAt: 1797570000000,
    resetsAt: 1797926870000,
    openingBalance: 70,
    lowestBalance: 55,
    allowance: 14,
  };
  const at = 1797545676249;
  const newReset = 1798149471000;
  // Keep the incident's 08:00 Moscow boundary in the test runner's local time.
  const schedule = { time: new Date(old.endsAt).toTimeString().slice(0, 5), changedAt: 0 };
  const accounts = { account: old, other: old };
  const earlier = at - 20 * minute;
  const before = planAccountQuota(sample(55, earlier, old.resetsAt), accounts, earlier, schedule)!;
  assert.equal(before.view.reason, "exhausted");
  assert.equal(quotaViewPaused(before.view, earlier), true);
  const fresh = sample(100, at, newReset);
  const renewed = planAccountQuota(fresh, accounts, at, schedule)!;
  const restarted = JSON.parse(JSON.stringify(before.accounts));
  assert.deepEqual(planAccountQuota(fresh, restarted, at, schedule), renewed);
  assert.equal(renewed.view.allowance, 5);
  assert.equal(renewed.view.remaining, 5);
  assert.equal(renewed.view.nextAt, old.endsAt);
  assert.equal(quotaViewPaused(renewed.view, at), false);
  assert.deepEqual(renewed.accounts.other, old);
  assert.deepEqual(planAccountQuota(fresh, renewed.accounts, at, schedule), renewed);

  const spent = planAccountQuota(sample(98, at + 1, newReset), renewed.accounts, at + 1, schedule)!;
  const saved = JSON.parse(JSON.stringify(spent.accounts));
  assert.equal(planAccountQuota(fresh, saved, at + 2, schedule), undefined);
  assert.equal(planAccountQuota(sample(55, at + 2, old.resetsAt), saved, at + 2, schedule), undefined);
  const rebound = planAccountQuota(sample(100, at + 2, newReset), saved, at + 2, schedule)!;
  assert.equal(rebound.view.remaining, 3);
  assert.equal(rebound.accounts.account.startedAt, at);
});

test("early renewal needs a new Codex window since the last observation", () => {
  const week = 7 * 24 * hour;
  const at = enabledAt + hour;
  const initial = planCodexQuota(sample(5), undefined, enabledAt)!;
  const spent = planCodexQuota(sample(0, at), initial.day, at)!;
  const saved = JSON.parse(JSON.stringify(spent.day));
  const now = at + minute;
  const full = sample(100, now, now + week);
  assert.equal(planCodexQuota(full, saved, now)?.day.startedAt, now);
  for (const start of [at - 1, at, now + 1]) {
    assert.equal(planCodexQuota(sample(100, now, start + week), saved, now)?.view.remaining, 0);
  }
  const partial = sample(98, now, now + week);
  assert.equal(planCodexQuota(partial, saved, now)?.view.remaining, 0);
  partial.windows[1].startsAt = at;
  assert.equal(planCodexQuota(partial, saved, now)?.view.remaining, 0);
  partial.windows[1].startsAt = now;
  assert.equal(planCodexQuota(partial, saved, now)?.day.openingBalance, 98);
  assert.equal(planCodexQuota({ ...full, provider: "Kimi" }, saved, now)?.view.remaining, 0);
  const corrected = { ...saved, resetsAt: now + week - 32_000 };
  assert.equal(planCodexQuota(full, corrected, now)?.view.remaining, 0);
});

test("second-level reset corrections preserve the daily allowance and recorded spend", () => {
  const initial = planCodexQuota(sample(32), undefined, enabledAt)!;
  const later = enabledAt + minute;
  const earlierReset = planCodexQuota(sample(31, later, reset - 1_000), initial.day, later);
  assert.equal(earlierReset?.view.allowance, initial.day.allowance);
  assert.equal(earlierReset?.view.remaining, initial.day.allowance - 1);
  const laterReset = planCodexQuota(sample(30, later + minute, reset + 1_000), earlierReset?.day, later + minute);
  assert.equal(laterReset?.view.remaining, initial.day.allowance - 2);
  assert.equal(planCodexQuota(sample(30, later, reset - hour), initial.day, later), undefined);
});

test("admission requires a fresh, identified, measurable weekly window", () => {
  assert.equal(planCodexQuota(sample(32), undefined, enabledAt + minute), undefined);
  assert.equal(planCodexQuota({ ...sample(32), resetObservationAccount: undefined }, undefined, enabledAt), undefined);
  assert.equal(planCodexQuota({ ...sample(32), windows: sample(32).windows.slice(0, 1) }, undefined, enabledAt), undefined);
  assert.equal(planCodexQuota(sample(NaN), undefined, enabledAt), undefined);
});

test("a separate model's weekly limit does not replace the account quota", () => {
  const snapshot = sample(32);
  snapshot.windows[1].name = "Codex";
  snapshot.windows.push({ ...snapshot.windows[1], name: "Other model", remaining: 0 });
  const plan = planCodexQuota(snapshot, undefined, enabledAt);
  assert.equal(plan?.day.openingBalance, 32);
  assert.equal(plan?.view.reason, undefined);
});

test("moving the reset past the opening observation keeps spend until the new boundary", () => {
  const opened = planCodexQuota(sample(60), undefined, enabledAt)!;
  const now = enabledAt + 5 * hour;
  const moved = planCodexQuota(sample(50, now), opened.day, now, "13:00")!;
  assert.equal(moved.day.openingBalance, 60);
  assert.equal(moved.view.remaining, opened.day.allowance - 10);
  const restart = planCodexQuota(sample(51, now), moved.day, now, "13:00")!;
  assert.deepEqual(restart, moved);
  const end = new Date(now).setHours(37, 0, 0, 0);
  assert.equal(restart.view.nextAt, end);
  assert.equal(planCodexQuota(sample(49, end), moved.day, end, "13:00")!.day.openingBalance, 49);
});

test("legacy schedules merge once per account without resetting or adding duplicate spend", () => {
  const now = enabledAt + 5 * hour;
  const initial = { ...planCodexQuota(sample(100), undefined, enabledAt)!.day, allowance: 14, lowestBalance: 90 };
  const later = planCodexQuota(sample(90, now), undefined, now, "10:00")!.day;
  const accounts = { "account/10:00": later, "account/09:00": initial, "account2/10:00": later };
  const time = legacyQuotaResetTime([accounts], now);
  assert.equal(time, "10:00");
  const schedule = { time, changedAt: now };
  const migrated = planAccountQuota(sample(90, now), accounts, now, schedule)!;
  assert.equal(migrated.view.remaining, 4);
  assert.equal(migrated.view.allowance, 14);
  assert.deepEqual(Object.keys(migrated.accounts).sort(), ["account", "account2/10:00"]);
  assert.equal(migrated.accounts["account2/10:00"], later);
  const reload = JSON.parse(JSON.stringify(migrated.accounts));
  assert.deepEqual(planAccountQuota(sample(90, now), reload, now, schedule), migrated);
  assert.equal(planAccountQuota(sample(90, now - minute), accounts, now, schedule), undefined);
  const depleted = planAccountQuota(sample(86, now), reload, now, { time: "08:00", changedAt: now })!;
  assert.equal(depleted.view.reason, "exhausted");
  assert.equal(planAccountQuota(sample(90, now), depleted.accounts, now, schedule)?.view.remaining, 0);
});

test("a delayed refresh respects the edited boundary, including midnight and Kimi", () => {
  const quota = (at: number, remaining: number): ProviderLimits => ({
    provider: "Kimi", state: "ready", observedAt: at, resetObservationAccount: "kimi-managed",
    windows: [{ name: "monthCode", durationMins: 43200, remaining, resetsAt: reset }],
  });
  const first = planCodexQuota(quota(enabledAt, 54), undefined, enabledAt)!;
  const accounts = { "kimi-managed/09:00": first.day };
  const schedule = { time: "00:00", changedAt: enabledAt + hour };
  const midnight = new Date(enabledAt).setHours(24, 0, 0, 0);
  const before = planAccountQuota(quota(midnight - 1, 52.76), accounts, midnight - 1, schedule)!;
  assert.equal(before.accounts["kimi-managed"].openingBalance, 54);
  assert.equal(before.view.nextAt, midnight);
  assert.equal(planAccountQuota(quota(midnight - 1, 52), accounts, midnight, schedule), undefined);
  const after = planAccountQuota(quota(midnight, 52), accounts, midnight, schedule)!;
  assert.equal(after.accounts["kimi-managed"].openingBalance, 52);
  const later = { time: "10:00", changedAt: enabledAt + hour };
  assert.equal(planAccountQuota(quota(nextMorning, 51), accounts, nextMorning, later)?.accounts["kimi-managed"].openingBalance, 54);
});
