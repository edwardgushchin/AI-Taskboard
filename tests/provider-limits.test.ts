import localization from "../src/desktop/localization.cjs";
(globalThis as any).taskboardLocalization = localization;
import test from 'node:test';
import assert from 'node:assert/strict';
import { codexLimitWindows, codexLimitState, codexLimitSnapshot, confirmedQuota, providerLimitSource, type ProviderLimits } from '../src/desktop/provider-limits.ts';
import { kimiLimitSnapshot, waitingForKimi } from '../src/desktop/kimi-limits.ts';
import '../src/desktop/provider-limits.js';
const summary = (globalThis as any).providerLimitSummary;

test("reset countdown uses localized day, hour and minute units at their boundaries", () => {
  const { providerLimitResetDuration: duration } = globalThis as typeof globalThis & {
    providerLimitResetDuration: (resetsAt: unknown, now: number, locale: string) => string | undefined;
  };
  const now = 1_700_000_000_000;
  assert.equal(duration(now + 24 * 3_600_000, now, "ru"), "1 день 0 ч");
  assert.equal(duration(now + 3_600_000, now, "ru"), "1 ч");
  assert.equal(duration(now + 59 * 60_000, now, "ru"), "59 мин");
  assert.equal(duration(now + 1, now, "ru"), "1 мин");
  assert.equal(duration(now, now, "ru"), "0 мин");
  assert.equal(duration(now + 26 * 3_600_000, now, "en"), "1 day 2h");
  assert.equal(duration(undefined, now, "ru"), undefined);
  assert.equal(duration(String(now), now, "ru"), undefined);
});

test("reset count comes from the numeric total even without complete details or quota windows", () => {
  const now = 200_000;
  const visibleCount = (globalThis as any).providerLimitResetCount;
  for (const credits of [undefined, null, [], [{ id: "one" }]]) {
    const snapshot = codexLimitSnapshot({ rateLimitResetCredits: { availableCount: 3, credits } }, now);
    assert.equal(snapshot.availableResetCount, 3);
    assert.equal(visibleCount(snapshot, now), 3);
  }
  for (const availableCount of [undefined, null, "0", "2x", "2e0", "0x2", -1, 1.5, Infinity, NaN, 2 ** 53]) {
    const snapshot = codexLimitSnapshot({ rateLimitResetCredits: { availableCount, credits: [] } }, now);
    assert.equal(snapshot.availableResetCount, undefined);
    assert.equal(visibleCount(snapshot, now), undefined);
  }
  const empty = codexLimitSnapshot({ rateLimitResetCredits: { availableCount: 0 } }, now);
  assert.equal(visibleCount(empty, now), 0);
  assert.equal(visibleCount(empty, now - 1), undefined);
  assert.equal(visibleCount(empty, now + 180_001), undefined);
});

test("only available reset details with usable expiration dates reach the panel", () => {
  const observedAt = 10_000;
  const credit = (expiresAt: unknown, status = "available") => ({ status, expiresAt });
  const credits = [
    credit(25),
    credit(null),
    credit(30),
    credit(40, "consumed"),
    credit(10),
    credit("30"),
    credit("30x"),
    credit("3e1"),
    credit(undefined),
    credit(NaN),
    credit(Infinity),
    credit(8.64e12 + 1),
    null,
  ];
  const snapshot = (availableCount: number, details: unknown = credits) =>
    codexLimitSnapshot({ rateLimitResetCredits: { availableCount, credits: details } }, observedAt);

  assert.equal(snapshot(5).availableResetCount, 5);
  assert.deepEqual(snapshot(5).resetCreditExpirations, [25_000, null, 30_000]);
  assert.equal(snapshot(0).availableResetCount, 0);
  assert.equal(snapshot(0).resetCreditExpirations, undefined);
  assert.equal(snapshot(5, null).availableResetCount, 5);
  assert.equal(snapshot(5, null).resetCreditExpirations, undefined);
});

test("Kimi five-hour wait requires a later valid measurement or a full API cooldown", () => {
  const now = Date.now();
  const rejected = now - 10_000;
  const snapshot = kimiLimitSnapshot({ kind: "ok", quota: { usages: {
    limit5h: { usedRatio: 0.3 }, limit7d: { usedRatio: 0.1 },
  } } }, now);
  assert.equal(waitingForKimi(rejected, [], now), true);
  assert.equal(waitingForKimi(rejected, [snapshot], now), false);
  assert.equal(waitingForKimi(rejected, [snapshot], now + 60_000), true);
  assert.equal(waitingForKimi(rejected, [{ ...snapshot, observedAt: rejected }], now), true);
  assert.equal(waitingForKimi(rejected, [{ ...snapshot, windows: snapshot.windows.slice(1) }], now), true);
  snapshot.windows[1].remaining = 0;
  assert.equal(waitingForKimi(rejected, [snapshot], now), true);
  const api = { ...snapshot, state: "unsupported" as const };
  assert.equal(waitingForKimi(rejected, [api], rejected + 18_000_000 - 1), true);
  assert.equal(waitingForKimi(rejected, [api], rejected + 18_000_000), false);
});

test("Kimi usage keeps managed windows, ratios and reset timestamps", () => {
  const observedAt = Date.parse("2026-12-09T18:00:00Z");
  const snapshot = kimiLimitSnapshot({ kind: "ok", quota: { usages: {
    limit5h: { usedRatio: 0.25, resetAt: "2026-12-09T19:21:01Z" },
    monthTotal: { usedRatio: 0.5, resetAt: "2027-01-10T00:00:00Z" },
    monthCode: { usedRatio: 0, resetAt: "2027-01-10T00:00:00Z" },
  }, extraUsage: null } }, observedAt);
  assert.equal(snapshot.provider, "Kimi");
  assert.equal(snapshot.state, "ready");
  assert.deepEqual(snapshot.windows.map(window => window.remaining), [75, 50, 100]);
  assert.deepEqual(snapshot.windows.map(window => window.name), ["limit5h", "monthTotal", "monthCode"]);
  assert.equal(snapshot.windows[0].durationMins, 300);
  assert.equal(snapshot.windows[0].resetsAt, Date.parse("2026-12-09T19:21:01Z"));
  assert.equal(snapshot.windows[1].period, "month");
  assert.equal(snapshot.observedAt, observedAt);
});

test("Kimi usage rejects malformed balances and identifies authentication state", () => {
  const malformed = kimiLimitSnapshot({ kind: "ok", quota: { usages: {
    limit5h: { usedRatio: "0.25" },
    monthCode: { usedRatio: 0.25 },
  } } });
  assert.equal(malformed.state, "ready");
  assert.equal(malformed.incomplete, true);
  assert.deepEqual(malformed.windows.map(window => window.remaining), [75]);
  assert.equal(kimiLimitSnapshot({ kind: "auth_required" }).state, "auth");
  assert.equal(kimiLimitSnapshot({ kind: "ok", quota: { usages: { limit5h: { usedRatio: null } } } }).state, "unknown");
});

test('available windows only; used becomes remaining, multi-bucket supersedes legacy', () => {
 const bucket={limitId:'codex',primary:{usedPercent:77,windowDurationMins:300,resetsAt:2000000000},secondary:{usedPercent:100,windowDurationMins:10080}};
 assert.deepEqual(codexLimitWindows({rateLimits:bucket}).map(w=>w.remaining),[23,0]);
 assert.equal(codexLimitWindows({rateLimits:bucket})[0].resetsAt,2000000000000);
 assert.equal(codexLimitWindows({rateLimits:bucket,rateLimitsByLimitId:{a:bucket,b:{primary:{usedPercent:0}}}}).length,3);
 for(const usedPercent of [null,undefined,'25',NaN,-1,101]) assert.equal(codexLimitWindows({rateLimits:{primary:{usedPercent}}}).length,0);
 assert.equal(codexLimitWindows({}).length,0);
 assert.equal(codexLimitWindows({rateLimits:{primary:{usedPercent:0}}})[0].remaining,100);
});

test("weekly snapshot keeps a supplied start and rejects malformed timestamps without changing the balance", () => {
  const weekly = { usedPercent: 34, windowDurationMins: 10080, resetsAt: 1_700_604_800 };
  const read = (fields: Record<string, unknown>) => codexLimitSnapshot({
    rateLimits: { primary: { ...weekly, ...fields } },
  }, 1_700_100_000_000).windows[0];
  assert.equal(read({}).startsAt, undefined);
  assert.equal(read({ startsAt: null }).startsAt, undefined);
  assert.equal(read({ startsAt: 1_700_000_000 }).startsAt, 1_700_000_000_000);
  for (const timestamp of ["1700000000", "1700000000s", "17e8", "0x6553f100", NaN, Infinity, -1]) {
    assert.equal(read({ startsAt: timestamp }).startsAt, null);
    const badReset = read({ resetsAt: timestamp });
    assert.equal(badReset.invalidForecastTime, true);
    assert.equal(badReset.resetsAt, undefined);
    assert.equal(badReset.remaining, 66);
  }
  assert.equal(read({ startsAt: 1_700_000_000, resetsAt: weekly.resetsAt }).invalidForecastTime, undefined);
});
test('independent providers: minimum, missing, expired reset and stale values',()=>{
 const ready=(provider:string,remaining:number)=>({provider,state:'ready',observedAt:1000,windows:[{name:'a',remaining}]});
 for(const count of [1,2,3]) {
  const data=[ready('Codex',23),ready('Second',7),{provider:'Third',state:'unknown',windows:[]}].slice(0,count);
  const r=summary(data,1001);assert.equal(r.lowest.remaining,count===1?23:7);assert.equal(r.unavailable,count===3?1:0);
 }
 assert.equal(summary([ready('Codex',23)],181001).lowest,undefined);
 assert.equal(summary([{...ready('Codex',23),windows:[{remaining:23,resetsAt:999}]}],1000).providers[0].state,'stale');
 for(const state of ['unknown','no_windows','unsupported','auth','error','stale']) assert.equal(summary([{...ready('Codex',0),state}],1001).lowest,undefined);
});
test('main-process source shares concurrent reads, TTL and replaces account data',async()=>{
 let calls=0,now=0;
 const get=providerLimitSource(async()=>({provider:'Codex',state:'ready',windows:[{name:'account '+ ++calls,remaining:calls}]}),()=>now);
 await Promise.all([get(),get(),get()]);assert.equal(calls,1);
 now=59999;await get();assert.equal(calls,1);
 now=60000;assert.equal((await get())[0].windows[0].name,'account 2');
 get.invalidate();await get();assert.equal(calls,3);
});
test('two account switches discard pending responses on the same source', async () => {
  const snapshot = (name: string, remaining: number): ProviderLimits => ({
    provider: 'Codex',
    state: 'ready',
    windows: [{ name, remaining }],
  });
  const firstAccount = snapshot('first account', 1);
  const secondAccount = snapshot('second account', 80);
  const thirdAccount = snapshot('third account', 95);
  const pendingFirst = Promise.withResolvers<ProviderLimits>();
  const pendingSecond = Promise.withResolvers<ProviderLimits>();
  const responses = [
    pendingFirst.promise,
    Promise.resolve(secondAccount),
    pendingSecond.promise,
    Promise.resolve(thirdAccount),
  ];
  let calls = 0;
  let now = 0;
  const get = providerLimitSource(() => responses[calls++], () => now);

  const first = get();
  get.invalidate();
  const afterFirstSwitch = get();
  pendingFirst.resolve(firstAccount);
  assert.deepEqual(await Promise.all([first, afterFirstSwitch, get()]), [
    [secondAccount], [secondAccount], [secondAccount],
  ]);
  assert.deepEqual(await get(), [secondAccount]);
  assert.equal(calls, 2);

  now = 60_000;
  const second = get();
  get.invalidate();
  const afterSecondSwitch = get();
  pendingSecond.resolve(secondAccount);
  assert.deepEqual(await Promise.all([second, afterSecondSwitch, get()]), [
    [thirdAccount], [thirdAccount], [thirdAccount],
  ]);
  assert.deepEqual(await get(), [thirdAccount]);
  assert.equal(calls, 4);
});

test("a weekly window with missing or invalid use retains its timing only for display", () => {
  const observedAt = 1_700_100_000_000;
  const weekly = { windowDurationMins: 10080, resetsAt: 1_700_604_800 };
  for (const usedPercent of [undefined, null, "34", "34%", "3.4e1", "0x22", -1, 101, Infinity, NaN]) {
    const snapshot = codexLimitSnapshot({ rateLimits: { primary: { ...weekly, usedPercent } } }, observedAt);
    assert.deepEqual(snapshot.windows, []);
    assert.equal(confirmedQuota(snapshot, observedAt), undefined);
    assert.deepEqual(snapshot.weeklyWithoutBalance, [{
      name: "Codex",
      durationMins: 10080,
      resetsAt: weekly.resetsAt * 1000,
      ...(usedPercent != null ? { invalidForecastBalance: true } : {}),
    }]);
  }
  const corrected = codexLimitSnapshot({ rateLimits: { primary: { ...weekly, usedPercent: 34 } } }, observedAt);
  assert.equal(corrected.weeklyWithoutBalance, undefined);
  assert.equal(corrected.windows[0].remaining, 66);
});

test('a rejected read allows the next call to retry', async () => {
  let fail = true;
  const get = providerLimitSource(async () => {
    if (fail) throw new Error('failed');
    return undefined;
  });
  await assert.rejects(get(), /failed/);
  fail = false;
  assert.deepEqual(await get(), []);
});

test('quota cache rereads at a reset and briefly caches repeated expired windows', async () => {
  let now = 10_000;
  let reads = 0;
  const snapshot = (reset: number, remaining: number): ProviderLimits => ({
    provider: 'Codex', state: 'ready', observedAt: now,
    windows: [
      { name: 'Secondary', remaining: 80, resetsAt: 100_000 },
      { name: 'Primary', remaining, resetsAt: reset },
    ],
  });
  const source = providerLimitSource(async () => {
    reads++;
    return reads <= 2 ? snapshot(15_000, 0) : snapshot(110_000, 100);
  }, () => now);
  assert.deepEqual(confirmedQuota((await source())[0], now), { resetsAt: 15_000 });
  now = 14_999;
  await source();
  assert.equal(reads, 1);

  now = 15_000;
  const results = await Promise.all([source(), source(), source()]);
  assert.equal(reads, 2);
  assert.equal(confirmedQuota(results[0][0], now), undefined);
  now = 19_999;
  await source();
  assert.equal(reads, 2);
  now = 20_000;
  assert.equal(confirmedQuota((await source())[0], now), 'available');
  assert.equal(reads, 3);
  now = 79_999;
  await source();
  assert.equal(reads, 3);
});

test('RPC error snapshots share a short cooldown and recover through a single read', async () => {
  let now = 1000;
  const error: ProviderLimits = { provider: 'Codex', state: 'error', plan: 'pro', windows: [] };
  const ready = codexLimitSnapshot({
    rateLimits: { primary: { usedPercent: 23 }, secondary: null },
  }, 11_000);
  const responses = [error, error, ready].values();
  let calls = 0;
  const get = providerLimitSource(async () => {
    calls++;
    return responses.next().value;
  }, () => now);

  assert.deepEqual(await Promise.all([get(), get()]), [[error], [error]]);
  now = 5999;
  assert.deepEqual(await get(), [error]);
  assert.equal(calls, 1);
  assert.equal(confirmedQuota(error, now), undefined);
  now = 6000;
  assert.deepEqual(await Promise.all([get(), get()]), [[error], [error]]);
  assert.equal(calls, 2);
  now = 11_000;
  assert.deepEqual(await Promise.all([get(), get()]), [[ready], [ready]]);
  assert.equal(confirmedQuota(ready, now), 'available');
  now += 59_999;
  assert.deepEqual(await get(), [ready]);
  assert.equal(calls, 3);
});
test('explicit absence of windows differs from missing or malformed data',()=>{
 assert.equal(codexLimitState({rateLimits:{primary:null,secondary:null}}),'no_windows');
 assert.equal(codexLimitState({}),'unknown');
 assert.equal(codexLimitState({rateLimits:{primary:{usedPercent:null},secondary:null}}),'unknown');
});
test('window labels use readable durations in Russian and English without plan assumptions',()=>{
 const label=(globalThis as any).providerLimitWindowLabel;
 assert.equal(label(10080,'ru-RU'),'Неделя');
 assert.equal(label(10080,'en-US'),'Week');
 assert.match(label(300,'ru-RU'),/5 часов/);
 assert.match(label(90,'ru-RU'),/90 минут/);
 assert.match(label(2880,'ru-RU'),/2 дня/);
 assert.equal(label(undefined,'ru-RU'),'Лимит');
 assert.equal(codexLimitWindows({rateLimits:{primary:{usedPercent:53,windowDurationMins:10080}}})[0].durationMins,10080);
});

test('dispatch requires fresh confirmed quota and waits for all exhausted windows', () => {
  const now = 10_000;
  const base: ProviderLimits = {
    provider: 'Codex',
    state: 'ready',
    observedAt: now,
    windows: [
      { name: 'Primary', remaining: 0, resetsAt: 20_000 },
      { name: 'Secondary', remaining: 0, resetsAt: 30_000 },
    ],
  };
  assert.deepEqual(confirmedQuota(base, now), { resetsAt: 30_000 });
  assert.deepEqual(confirmedQuota({ ...base, windows: [{ name: 'Primary', remaining: 0 }] }, now), {});
  assert.equal(confirmedQuota({ ...base, observedAt: now - 60_000, windows: [{ name: 'Old', remaining: 0 }] }, now), undefined);
  assert.deepEqual(confirmedQuota(base, 20_001), { resetsAt: 30_000 });
  assert.equal(confirmedQuota(base, 30_000), undefined);
  for (const state of ['unknown', 'error', 'stale', 'auth', 'unsupported', 'no_windows'] as const) {
    assert.equal(confirmedQuota({ ...base, state }, now), undefined);
  }
  assert.equal(confirmedQuota({ ...base, windows: [{ name: 'Primary', remaining: 0.5 }] }, now), 'available');
});

test('only a complete fresh positive snapshot confirms recovery', () => {
  const now = 10_000;
  const primary = { usedPercent: 40, resetsAt: 20 };
  for (const usedPercent of ['25', '5e1', '0x32', '25x', null, undefined, NaN, -1, 101]) {
    const secondary = { usedPercent, resetsAt: 30 };
    const snapshot = codexLimitSnapshot({ rateLimits: { primary, secondary } }, now);
    assert.equal(snapshot.incomplete, true);
    assert.equal(confirmedQuota(snapshot, now), undefined);
    assert.equal(summary([snapshot], now).providers[0].state, 'unknown');
  }

  const expired = { usedPercent: 100, resetsAt: 9 };
  const mixed = codexLimitSnapshot({ rateLimits: { primary: { usedPercent: 100, resetsAt: 20 }, secondary: expired } }, now);
  assert.deepEqual(confirmedQuota(mixed, now), { resetsAt: 20_000 });
  assert.equal(summary([mixed], now).lowest.remaining, 0);
  const partialZero = codexLimitSnapshot({ rateLimits: { primary: { usedPercent: 100 }, secondary: { usedPercent: '50' } } }, now);
  assert.deepEqual(confirmedQuota(partialZero, now), {});
  assert.equal(confirmedQuota(codexLimitSnapshot({ rateLimits: { primary, secondary: expired } }, now), now), undefined);

  const corrected = codexLimitSnapshot({ rateLimits: { primary, secondary: { usedPercent: 50, resetsAt: 30 } } }, now);
  assert.equal(confirmedQuota(corrected, now), 'available');
  assert.equal(summary([corrected], now).lowest.remaining, 50);
  assert.equal(confirmedQuota(codexLimitSnapshot({ rateLimits: { primary, secondary: null } }, now), now), 'available');
});
