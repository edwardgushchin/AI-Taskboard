import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { configuredKimi, kimiAuthMode, kimiSpawn } from "./kimi.ts";
import type { KimiClient } from "./kimi.ts";
import { stopCodexProcess } from "./codex-rpc.ts";
import { confirmedQuota, type ProviderLimits } from "./provider-limits.ts";

const windows = {
  limit5h: { durationMins: 300 },
  limit7d: { durationMins: 10080 },
  monthTotal: { period: "month" },
  monthCode: { period: "month" },
} as const;

export function waitingForKimi(rejectedAt: number, limits: ProviderLimits[], now: number) {
  const snapshot = limits.find(limit => limit.provider === "Kimi");
  if (snapshot?.state === "unsupported") {
    return now < rejectedAt + windows.limit5h.durationMins * 60_000;
  }
  return !snapshot?.observedAt || snapshot.observedAt <= rejectedAt ||
    !snapshot.windows.some(window => window.durationMins === 300 || window.name === "limit5h") ||
    confirmedQuota(snapshot, now) !== "available";
}

export function kimiLimitSnapshot(data: any, observedAt = Date.now()): ProviderLimits {
  const kind = typeof data?.kind === "string" ? data.kind : "";
  if (kind !== "ok") {
    return { provider: "Kimi", state: /auth/i.test(kind) ? "auth" : "unknown", windows: [], observedAt };
  }
  const usages = data?.quota?.usages;
  if (!usages || typeof usages !== "object" || Array.isArray(usages)) {
    return { provider: "Kimi", state: "unknown", windows: [], observedAt };
  }
  let incomplete = false;
  const result = Object.entries(windows).flatMap(([name, timing]) => {
    if (!Object.hasOwn(usages, name)) return [];
    const usedRatio = usages[name]?.usedRatio;
    if (typeof usedRatio !== "number" || !Number.isFinite(usedRatio) || usedRatio < 0) {
      incomplete = true;
      return [];
    }
    const reset = typeof usages[name]?.resetAt === "string" ? Date.parse(usages[name].resetAt) : NaN;
    return [{
      name,
      remaining: Math.max(0, Math.min(100, 100 * (1 - usedRatio))),
      ...timing,
      ...(Number.isFinite(reset) && reset > 0 ? { resetsAt: reset } : {}),
    }];
  });
  return {
    provider: "Kimi",
    state: result.length ? "ready" : incomplete ? "unknown" : "no_windows",
    windows: result,
    observedAt,
    resetObservationAccount: "kimi-managed",
    ...(incomplete ? { incomplete: true } : {}),
  };
}

async function readUsage(client: KimiClient, profile: string): Promise<unknown> {
  const launch = kimiSpawn(client, "web", ["--json"]);
  const env = { ...(client.env ?? process.env) };
  for (const name of Object.keys(env)) {
    if (name.startsWith("KIMI_MODEL_")) delete env[name];
  }
  const child = spawn(launch.command, launch.args, {
    cwd: profile, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.resume();
  const closed = new Promise<void>(resolve => child.once("close", resolve));
  const lines = createInterface({ input: child.stdout! });
  try {
    const startup = await new Promise<{ origin: string; token: string }>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("Kimi did not start its local usage server in time.")), 15_000);
      const finish = (error?: Error, value?: { origin: string; token: string }) => {
        clearTimeout(timer);
        lines.removeAllListeners();
        child.removeListener("error", finish);
        child.removeListener("close", onClose);
        if (error) reject(error);
        else if (value) resolve(value);
      };
      const onClose = () => finish(new Error("The Kimi usage server closed before startup."));
      lines.on("line", line => {
        try {
          const value = JSON.parse(line);
          if (typeof value.origin === "string" && typeof value.token === "string" && value.token) finish(undefined, value);
        } catch {
          // Startup diagnostics are not part of the JSON protocol.
        }
      });
      child.once("error", finish);
      child.once("close", onClose);
    });
    const origin = new URL(startup.origin);
    if (origin.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)) {
      throw new Error("Kimi returned an unsafe local usage server address.");
    }
    const response = await fetch(new URL("/api/v1/oauth/usage", origin), {
      headers: { Authorization: "Bearer " + startup.token },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 401 || response.status === 403) throw new Error("Kimi authentication is required.");
    if (!response.ok) throw new Error("Kimi usage request failed with HTTP " + response.status + ".");
    const body = await response.json() as { code?: number; msg?: string; data?: unknown };
    if (body.code !== 0) throw new Error(body.msg || "Kimi could not read the managed account usage.");
    return body.data;
  } finally {
    lines.close();
    await stopCodexProcess(child)();
    await Promise.race([closed, delay(5_000)]);
  }
}

export async function readKimiLimits(profile: string): Promise<ProviderLimits | undefined> {
  if (kimiAuthMode(profile) === "api") return { provider: "Kimi", state: "unsupported", windows: [] };
  const client = await configuredKimi(profile);
  if (!client) return undefined;
  try {
    return kimiLimitSnapshot(await readUsage(client, profile));
  } catch (error) {
    return {
      provider: "Kimi",
      state: /auth|unauthorized|401|403/i.test(String(error)) ? "auth" : "error",
      windows: [],
    };
  }
}
