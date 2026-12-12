import { existsSync } from "node:fs";
import { join } from "node:path";
import { defaultBoardAgents, defaultKimiBoardAgents, isAgentProvider, reasoningEffortPattern, TaskboardError } from "../cli/model.ts";
import type { AgentProvider } from "../cli/model.ts";
import { boardAgentRoles } from "../cli/model.ts";
import type { BoardAgentSettings } from "../cli/model.ts";
import { directory, readJson, writeJson } from "../cli/storage.ts";
import { confirmedQuota } from "./provider-limits.ts";
import type { ProviderLimits } from "./provider-limits.ts";
import { quotaViewState } from "./codex-quota-plan.ts";
import type { QuotaPlanView } from "./codex-quota-plan.ts";

function validEntry(value: unknown): value is BoardAgentSettings {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    isAgentProvider((value as BoardAgentSettings).provider) &&
    typeof (value as BoardAgentSettings).model === "string" && Boolean((value as BoardAgentSettings).model.trim()) &&
    typeof (value as BoardAgentSettings).effort === "string" && reasoningEffortPattern.test((value as BoardAgentSettings).effort);
}

export type AgentChainRole = typeof boardAgentRoles[number];

export function roleModelChain(dataDirectory: string, role: AgentChainRole, provider: AgentProvider = "codex"): BoardAgentSettings[] {
  const path = join(dataDirectory, "agents.json");
  const stored = existsSync(path) ? readJson(path) as { managerChain?: unknown; chains?: Record<string, unknown> } : undefined;
  const chain = stored?.chains?.[role] ?? (role === "manager" ? stored?.managerChain : undefined);
  if (chain === undefined) {
    return [{ ...(provider === "kimi" ? defaultKimiBoardAgents[role] : defaultBoardAgents[role]) }];
  }
  if (!Array.isArray(chain) || !chain.length || chain.length > 8 || !chain.every(validEntry)) {
    throw new TaskboardError("CORRUPT_STORAGE", "Invalid " + role + " model chain in " + path + ".");
  }
  return chain.map(entry => ({ ...entry }));
}

export function setRoleModelChain(dataDirectory: string, role: AgentChainRole, value: unknown): BoardAgentSettings[] {
  if (!Array.isArray(value) || !value.length || value.length > 8 || !value.every(validEntry)) {
    throw new TaskboardError("INVALID_INPUT", "Choose 1 to 8 complete provider, model and reasoning entries.");
  }
  const chain = value.map(entry => ({ provider: entry.provider, model: entry.model.trim(), effort: entry.effort }));
  const path = join(dataDirectory, "agents.json");
  const stored = existsSync(path) ? readJson(path) as { chains?: Record<string, unknown> } : undefined;
  directory(dataDirectory, true);
  writeJson(path, { ...stored, chains: { ...stored?.chains, [role]: chain },
    ...(role === "manager" ? { managerChain: chain } : {}) });
  return chain;
}

export function availableRoleModel(chain: (BoardAgentSettings | null | undefined)[], limits: ProviderLimits[],
  pacing: Partial<Record<"codex" | "kimi", { enabled: boolean; view?: QuotaPlanView; now?: number }>> = {},
  role?: AgentChainRole) {
  for (const candidate of chain) {
    const provider = candidate?.provider ?? "codex";
    const snapshot = limits.find(limit => limit.provider.toLowerCase() === provider);
    const plan = pacing[provider];
    const now = plan?.now ?? Date.now();
    const state = confirmedQuota(snapshot, now);
    const daily = plan?.enabled ? quotaViewState(plan.view, now) : "available";
    const reason = state && state !== "available" ? "quota-exhausted" : daily;
    if (role) console.info("Agent model selection", { role, provider, reason });
    if (reason === "quota-exhausted" || reason === "exhausted") continue;
    // Keep a waiting provider selected so the launch gate pauses this chain.
    return candidate;
  }
  return chain[0];
}

export function managerModelChain(dataDirectory: string, provider: AgentProvider = "codex"): BoardAgentSettings[] {
  return roleModelChain(dataDirectory, "manager", provider);
}

export function setManagerModelChain(dataDirectory: string, value: unknown): BoardAgentSettings[] {
  return setRoleModelChain(dataDirectory, "manager", value);
}
