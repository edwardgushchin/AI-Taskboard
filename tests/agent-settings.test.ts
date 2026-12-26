import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { availableRoleModel, managerModelChain, roleModelChain, setManagerModelChain, setRoleModelChain } from "../src/desktop/agent-settings.ts";

test("manager model chain persists provider order and validates entries", async t => {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-agent-settings-")));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 5 }));
  assert.deepEqual(managerModelChain(profile), [{ provider: "codex", model: "gpt-6.2-sol", effort: "medium" }]);
  assert.deepEqual(managerModelChain(profile, "kimi"), [{ provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" }]);
  const chain = setManagerModelChain(profile, [
    { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "max" },
    { provider: "codex", model: "gpt-6.2-sol", effort: "medium" },
  ]);
  assert.deepEqual(managerModelChain(profile), chain);
  assert.throws(() => setManagerModelChain(profile, []), /Choose 1 to 8/);
  assert.throws(() => setManagerModelChain(profile, [{ provider: "other", model: "x", effort: "high" }]), /Choose 1 to 8/);
  assert.deepEqual(managerModelChain(profile), chain);
  setRoleModelChain(profile, "executor", [{ provider: "codex", model: "gpt-executor", effort: "medium" }]);
  setRoleModelChain(profile, "reviewer", [{ provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" }]);
  assert.deepEqual(roleModelChain(profile, "executor"), [{ provider: "codex", model: "gpt-executor", effort: "medium" }]);
  assert.deepEqual(roleModelChain(profile, "reviewer"), [{ provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" }]);
  assert.deepEqual(managerModelChain(profile), chain);
});

test("role fallback chooses the first provider with confirmed remaining quota", () => {
  const now = Date.now();
  const codex = { provider: "codex", model: "gpt-6.2-sol", effort: "medium" } as const;
  const kimi = { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "max" } as const;
  const exhausted = (provider: string): import("../src/desktop/provider-limits.ts").ProviderLimits => ({
    provider, state: "ready", observedAt: now,
    windows: [{ name: provider, remaining: 0, resetsAt: now + 60_000 }],
  });
  const available = (provider: string): import("../src/desktop/provider-limits.ts").ProviderLimits => ({
    provider, state: "ready", observedAt: now,
    windows: [{ name: provider, remaining: 100, resetsAt: now + 60_000 }],
  });
  assert.deepEqual(availableRoleModel([codex, kimi], [exhausted("Codex"), available("Kimi")]), kimi);
  assert.deepEqual(availableRoleModel([kimi, codex], [available("Codex"), exhausted("Kimi")]), codex);
  assert.deepEqual(availableRoleModel([codex, kimi], []), codex);
  assert.deepEqual(availableRoleModel([kimi, codex], [available("Codex"), available("Kimi")], {
    kimi: { enabled: true, view: { enabled: true, reason: "exhausted", observedAt: now, nextAt: now + 60_000 } },
    codex: { enabled: true, view: { enabled: true, observedAt: now, nextAt: now + 60_000 } },
  }), codex);
  assert.deepEqual(availableRoleModel([codex, kimi], [], { codex: { enabled: true, view: undefined } }), codex);
});

test("planned roles wait through repeated failures before choosing either provider", async t => {
  const profile = mkdtempSync(join(tmpdir(), "taskboard-role-quota-"));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 5 }));
  const codex = { provider: "codex", model: "astra", effort: "medium" } as const;
  const kimi = { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" } as const;
  const now = Date.now();
  const fresh = { enabled: true, observedAt: now, nextAt: now + 60_000 };
  const exhausted = { ...fresh, reason: "exhausted" } as const;
  for (const role of ["manager", "executor", "reviewer"] as const) {
    for (const [primary, backup] of [[codex, kimi], [kimi, codex]] as const) {
      setRoleModelChain(profile, role, [primary, backup]);
      const chain = roleModelChain(profile, role);
      const select = (view?: import("../src/desktop/codex-quota-plan.ts").QuotaPlanView) =>
        availableRoleModel(chain, [], { [primary.provider]: { enabled: true, view, now } }, role);
      assert.deepEqual(select(), primary);
      assert.deepEqual(select({ ...exhausted, observedAt: now - 65_000 }), primary);
      assert.deepEqual(select({ ...exhausted, nextAt: now }), primary);
      for (let i = 0; i < 5; i++) {
        assert.deepEqual(select({ enabled: true, reason: "waiting" }), primary);
      }
      assert.deepEqual(select(fresh), primary);
      assert.deepEqual(select(exhausted), backup);
      assert.deepEqual(select({ enabled: true, reason: "unsupported" }), primary);
    }
  }
});
