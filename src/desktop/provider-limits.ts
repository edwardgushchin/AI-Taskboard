import { createHash } from "node:crypto";
import { codexPackageUnavailable, codexSupportsResetCredit, configuredCodex, withAccountServer } from "./codex.ts";
import { CodexRpcRejection } from "./codex-rpc.ts";

export interface LimitWindow {
  name: string;
  remaining: number;
  durationMins?: number;
  period?: "month";
  startsAt?: number | null;
  resetsAt?: number;
  invalidForecastTime?: true;
}
interface WeeklyWindowWithoutBalance extends Omit<LimitWindow, "remaining"> {
  invalidForecastBalance?: true;
}
export interface ProviderLimits {
  packageUnavailable?: boolean;
  provider: string;
  state: "ready" | "unknown" | "no_windows" | "unsupported" | "auth" | "error" | "stale";
  windows: LimitWindow[];
  weeklyWithoutBalance?: WeeklyWindowWithoutBalance[];
  observedAt?: number;
  availableResetCount?: number;
  resetAccount?: string;
  resetObservationAccount?: string;
  availableResetIds?: string[];
  resetCreditExpirations?: (number | null)[];
  incomplete?: boolean;
  plan?: string;
}

export interface QuotaWait { resetsAt?: number }

export function confirmedQuota(limits: ProviderLimits | undefined, now = Date.now()): QuotaWait | "available" | undefined {
  if (limits?.state !== "ready" || !limits.windows.length || limits.observedAt === undefined ||
      now - limits.observedAt >= 60_000 || limits.observedAt > now) return;
  const fresh = limits.windows.filter(window => window.resetsAt === undefined || window.resetsAt > now);
  const exhausted = fresh.filter(window => window.remaining === 0);
  if (!exhausted.length) {
    if (!limits.incomplete && fresh.length === limits.windows.length) return "available";
    return;
  }
  const resets = exhausted.map(window => window.resetsAt);
  const known = resets.filter((time): time is number => time !== undefined);
  return known.length === resets.length ? { resetsAt: Math.max(...known) } : {};
}

const windowKeys = ["primary", "secondary"] as const;

function codexLimitBuckets(value: any): any[] {
  return value?.rateLimitsByLimitId ? Object.values(value.rateLimitsByLimitId) : [value?.rateLimits];
}

function codexWindowTiming(window: any): Omit<LimitWindow, "name" | "remaining"> {
  const minutes = window.windowDurationMins;
  const start = window.startsAt;
  const reset = window.resetsAt;
  const validStart = typeof start === "number" && start > 0 && start <= 8.64e12;
  const validReset = typeof reset === "number" && reset > 0 && reset <= 8.64e12;
  return {
    ...(typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 ? { durationMins: minutes } : {}),
    ...(start != null ? { startsAt: validStart ? start * 1000 : null } : {}),
    ...(validReset ? { resetsAt: reset * 1000 } : {}),
    ...(minutes === 10080 && reset != null && !validReset ? { invalidForecastTime: true as const } : {}),
  };
}

function validUsedPercent(used: unknown): used is number {
  return typeof used === "number" && Number.isFinite(used) && used >= 0 && used <= 100;
}

// Missing or invalid values never become a full or empty quota.
export function codexLimitWindows(value: any): LimitWindow[] {
  return codexLimitBuckets(value).flatMap(bucket => windowKeys.flatMap(key => {
    const window = bucket?.[key];
    const used = window?.usedPercent;
    if (!validUsedPercent(used)) return [];
    return [{
      name: bucket.limitName || bucket.limitId || "Codex",
      remaining: 100 - used,
      ...codexWindowTiming(window),
    }];
  }));
}

export function codexLimitState(data: any, windows = codexLimitWindows(data)): ProviderLimits["state"] {
  if (windows.length) return "ready";
  const buckets = codexLimitBuckets(data);
  return buckets.length && buckets.every(bucket => bucket && bucket.primary === null && bucket.secondary === null)
    ? "no_windows" : "unknown";
}

export function codexLimitSnapshot(data: unknown, observedAt = Date.now()): ProviderLimits {
  const buckets = codexLimitBuckets(data);
  const windows = codexLimitWindows(data);
  const reported = buckets.flatMap(bucket => windowKeys.map(key => bucket?.[key])).filter(window => window != null);
  const incomplete = reported.length !== windows.length ||
    buckets.some(bucket => !bucket || typeof bucket !== "object" || Array.isArray(bucket));
  const weeklyWithoutBalance: WeeklyWindowWithoutBalance[] = incomplete ?
    buckets.flatMap(bucket => windowKeys.flatMap(key => {
      const window = bucket?.[key];
      if (window?.windowDurationMins !== 10080 || validUsedPercent(window.usedPercent)) return [];
      return [{
        name: bucket.limitName || bucket.limitId || "Codex",
        ...codexWindowTiming(window),
        ...(window.usedPercent != null ? { invalidForecastBalance: true as const } : {}),
      }];
    })) : [];
  const resetCredits = (data as {
    rateLimitResetCredits?: { availableCount?: unknown; credits?: unknown };
  } | null)?.rateLimitResetCredits;
  const count = resetCredits?.availableCount;
  const availableResetCount = typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  const resetCreditExpirations: (number | null)[] = [];
  const availableResetIds = new Set<string>();
  if (availableResetCount && Array.isArray(resetCredits?.credits)) {
    for (const credit of resetCredits.credits) {
      if (credit?.status !== "available") continue;
      const expiresAt = credit.expiresAt;
      if (typeof credit.id === "string" && credit.id.trim() &&
          (expiresAt === undefined || expiresAt === null ||
            Number.isSafeInteger(expiresAt) && expiresAt <= 8.64e12 && expiresAt * 1000 > observedAt)) {
        availableResetIds.add(createHash("sha256").update(credit.id).digest("hex"));
      }
      if (expiresAt === null) {
        resetCreditExpirations.push(null);
      } else if (typeof expiresAt === "number" && expiresAt <= 8.64e12 && expiresAt * 1000 > observedAt) {
        resetCreditExpirations.push(expiresAt * 1000);
      }
    }
  }
  return {
    provider: "Codex", state: codexLimitState(data, windows), windows, observedAt,
    ...(incomplete ? { incomplete: true } : {}),
    ...(weeklyWithoutBalance.length ? { weeklyWithoutBalance } : {}),
    ...(availableResetCount !== undefined ? { availableResetCount } : {}),
    ...(availableResetCount !== undefined && availableResetIds.size === availableResetCount
      ? { availableResetIds: [...availableResetIds].sort() } : {}),
    ...(resetCreditExpirations.length ? { resetCreditExpirations } : {}),
  };
}

type LimitAccount = { type: string; email?: string; planType?: string; accountId?: string };
type ResetClient = NonNullable<Awaited<ReturnType<typeof configuredCodex>>>;
const resetSupport = new Map<string, Promise<boolean>>();
const resetClientKey = (client: ResetClient) => JSON.stringify([client.path, client.version, client.args]);

function supportsReset(client: ResetClient) {
  const key = resetClientKey(client);
  let supported = resetSupport.get(key);
  if (!supported) {
    supported = codexSupportsResetCredit(client).catch(() => {
      resetSupport.delete(key);
      return false;
    });
    resetSupport.set(key, supported);
  }
  return supported;
}

function resetIdentity(account: LimitAccount, clientPath: string) {
  if (account.type !== "chatgpt" || !account.email) return;
  return createHash("sha256").update(JSON.stringify([account.email, account.accountId, clientPath])).digest("hex");
}

export async function readCodexLimits(profile: string): Promise<ProviderLimits | undefined> {
  const client = await configuredCodex(profile);
  if (!client) {
    if (codexPackageUnavailable(profile)) {
      return { provider: "Codex", state: "error", packageUnavailable: true, windows: [] };
    }
    return undefined;
  }
  let plan: string | undefined;
  try {
    const snapshot = await withAccountServer<ProviderLimits>(client, async rpc => {
      const { account } = await rpc.request<{ account: LimitAccount | null }>("account/read", {});
      if (!account) return { provider: "Codex", state: "auth", windows: [] };
      if (account.type !== "chatgpt") return { provider: "Codex", state: "unsupported", windows: [] };
      const planType = account.planType?.trim();
      if (planType && planType.toLowerCase() !== "unknown") plan = planType;
      const snapshot = codexLimitSnapshot(await rpc.request("account/rateLimits/read", {}));
      return {
        ...snapshot,
        plan,
        resetAccount: resetIdentity(account, client.path),
        resetObservationAccount: resetIdentity(account, ""),
      };
    });
    if (!snapshot.resetAccount || !snapshot.availableResetCount || !await supportsReset(client)) {
      delete snapshot.resetAccount;
    }
    return snapshot;
  } catch (error) {
    const message = String(error);
    return { provider: "Codex", state: /auth|unauthorized|login|401/i.test(message) ? "auth" :
      /not supported|method not found/i.test(message) ? "unsupported" : "error", windows: [], plan };
  }
}

export async function consumeCodexReset(profile: string, expected: string, idempotencyKey: string) {
  type Outcome = "reset" | "alreadyRedeemed" | "nothingToReset" | "noCredit";
  const client = await configuredCodex(profile);
  if (!client || !await supportsReset(client)) return "unavailable";
  let sent = false;
  const consume = () => withAccountServer(client, async rpc => {
    const { account } = await rpc.request<{ account: LimitAccount | null }>("account/read", {});
    if (!account || resetIdentity(account, client.path) !== expected) return "accountChanged";
    if (!sent) {
      const { availableResetCount } = codexLimitSnapshot(await rpc.request("account/rateLimits/read", {}));
      if (!availableResetCount) return "noCredit";
      const current = await rpc.request<{ account: LimitAccount | null }>("account/read", {});
      if (!current.account || resetIdentity(current.account, client.path) !== expected) return "accountChanged";
    }
    sent = true;
    const { outcome } = await rpc.request<{ outcome: Outcome }>("account/rateLimitResetCredit/consume", { idempotencyKey });
    return outcome;
  });
  try {
    return await consume().catch(error => {
      if (!sent || error instanceof CodexRpcRejection) throw error;
      return consume();
    });
  } catch (error) {
    if (/not supported|method not found/i.test(String(error))) {
      resetSupport.set(resetClientKey(client), Promise.resolve(false));
      return "unavailable";
    }
    return "failed";
  }
}

// Owned by the main process: all boards and windows share one in-flight read and TTL.
export function providerLimitSource(read: () => Promise<ProviderLimits | undefined>, now = Date.now) {
  let cached: ProviderLimits[] | undefined;
  let expires = 0;
  let pending: Promise<ProviderLimits[]> | undefined;
  let generation = 0;
  const get = (): Promise<ProviderLimits[]> => {
    if (pending) return pending;
    if (cached && now() < expires) return Promise.resolve(cached);
    const started = generation;
    const request: Promise<ProviderLimits[]> = read().then(value => {
      if (started !== generation) { pending = undefined; return get(); }
      cached = value ? [value] : [];
      const receivedAt = now();
      expires = receivedAt + (value?.state === "error" ? 5_000 : 60_000);
      for (const { resetsAt } of value?.windows ?? []) {
        if (resetsAt === undefined) continue;
        // A late provider snapshot can still describe the previous window.
        const nextRead = resetsAt > receivedAt ? resetsAt : receivedAt + 5_000;
        expires = Math.min(expires, nextRead);
      }
      return cached;
    }).finally(() => { if (pending === request) pending = undefined; });
    pending = request;
    return request;
  };
  return Object.assign(get, { invalidate: () => { generation++; cached = undefined; expires = 0; } });
}
