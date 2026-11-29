import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptyTokenCounts } from "../src/cli/token-usage.ts";
import { BoardCodexUsage, recordCodexDailyUsage, type CodexBudgetRole } from "../src/desktop/codex-daily-budget.ts";
import { CommonCodexBudget, parseCommonCodexLimit } from "../src/desktop/common-codex-budget.ts";
import { CodexTokenUsage } from "../src/desktop/codex-token-usage.ts";

test("common budget accepts only positive decimal integers or an empty field", () => {
  for (const value of ["123abc", "0x10", "1e3", "+5", "-5", "1.5", "١٠", "10\n", " 10", "0",
    "9007199254740992", 123, null]) {
    assert.equal(parseCommonCodexLimit(value), undefined, String(value));
  }
  assert.equal(parseCommonCodexLimit("00123"), 123);
  assert.equal(parseCommonCodexLimit("9007199254740991"), Number.MAX_SAFE_INTEGER);
  assert.equal(parseCommonCodexLimit(""), null);
});

test("common budget uses confirmed spend across open and closed boards and survives local resets", t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profile");
  const first = join(root, "first");
  const second = join(root, "second");
  const closed = join(root, "closed");
  const external = join(root, "external");
  for (const project of [first, second, closed, external]) {
    mkdirSync(join(project, ".tasks"), { recursive: true });
  }
  mkdirSync(profile);
  const instance = (project: string, owner = "profile") => new BoardCodexUsage(project, owner);
  const ledgers = new Map([[first, instance(first)], [second, instance(second)], [external, instance(external)]]);
  const usage = (project: string) => ledgers.get(project) ?? instance(project);
  let budget = new CommonCodexBudget(profile, usage);
  const at = new Date(2026, 10, 29, 10).getTime();
  const reset = new Date(2026, 10, 30, 9).getTime();
  const minute = 60_000;

  function charge(project: string, turnId: string, tokens: number, observedAt: number) {
    const ledger = usage(project);
    ledger.observe({ threadId: "thread", turnId, tokens, observedAt }, budget.eventTime(observedAt));
    budget.update(project);
  }
  function terminal(project: string, role: CodexBudgetRole, tokens: number, turnId: string) {
    const report = {
      id: turnId,
      sequence: 1,
      records: [{
        ...emptyTokenCounts(), threadId: "thread", turnId, model: "model", incomplete: false,
        completedAt: at, dailyTokens: tokens, dailyTokensExcludeCache: true as const,
      }],
    };
    assert.equal(recordCodexDailyUsage(project, role, report), true);
    assert.equal(recordCodexDailyUsage(project, role, report), false);
  }

  budget.register([first, second, closed]);
  terminal(closed, "reviewer", 6, "closed-review");
  terminal(closed, "background", 5, "closed-maintenance");
  terminal(closed, "draft", 4, "closed-draft");
  terminal(closed, "discussion", 3, "closed-discussion");
  terminal(closed, "executor", 2, "closed-execution");
  charge(first, "previous-common-window", 17, new Date(2026, 10, 28, 20).getTime());
  charge(first, "early", 12, at);
  charge(external, "external", 500, at);
  const otherProfile = instance(second, "another-profile");
  otherProfile.observe({ threadId: "thread", turnId: "another-profile", tokens: 1000, observedAt: at });
  assert.equal(otherProfile.flush(), true);
  assert.equal(budget.get(at), undefined);
  budget.setLimit(100, at + 1);
  assert.equal(budget.get(at + 1)?.remaining, 68);

  const live = new CodexTokenUsage(snapshot => {
    usage(second).observe(snapshot);
    budget.update(second);
  });
  live.track("manager", "model", true);
  live.begin("manager", "manager-turn");
  const counts = { ...emptyTokenCounts(), inputTokens: 100, cachedInputTokens: 75, outputTokens: 25, totalTokens: 125 };
  const notification = {
    method: "thread/tokenUsage/updated",
    params: { threadId: "manager", turnId: "manager-turn", tokenUsage: { total: counts, last: counts } },
  };
  live.observe(notification, at + 2);
  live.observe(notification, at + 3);
  assert.equal(budget.get(at + 3)?.remaining, 18);
  charge(first, "executor", 20, at + 4);
  assert.equal(budget.get(at + 4)?.reason, "exhausted");
  assert.equal(usage(first).get(200, at + 4, "07:15").remaining, 168);
  assert.equal(usage(first).get(200, at + 4, "18:30").remaining, 151);
  usage(first).reset(at + 5);
  assert.equal(usage(first).get(200, at + 5).remaining, 200);
  assert.equal(budget.get(at + 5)?.spent, 102);

  budget.setLimit(null, at + minute);
  charge(first, "disabled", 500, at + 2 * minute);
  for (const [project, ledger] of ledgers) {
    assert.equal(ledger.flush(), true);
    ledgers.delete(project);
  }
  budget = new CommonCodexBudget(profile, usage);
  assert.equal(budget.get(at + 3 * minute), undefined);
  budget.setLimit(200, at + 3 * minute);
  assert.equal(budget.get(at + 3 * minute)?.remaining, 98);
  ledgers.set(first, instance(first));
  charge(first, "executor", 24, at + 3 * minute + 1);
  charge(first, "executor", 24, at + 3 * minute + 2);
  assert.equal(budget.get(at + 3 * minute + 2)?.remaining, 94);
  assert.equal(budget.get(at + 3 * minute + 2)?.resetsAt, reset);
  assert.equal(budget.get(reset)?.remaining, 200);
  charge(first, "late-completion", 15, reset + 1_000);
  assert.equal(budget.get(reset + 1_000)?.remaining, 185);
  const final = {
    id: "late-completion-report",
    sequence: 1,
    records: [{
      ...emptyTokenCounts(), threadId: "thread", turnId: "late-completion", model: "model", incomplete: false,
      completedAt: reset - 1_000, dailyTokens: 15, dailyTokensExcludeCache: true as const,
    }],
  };
  assert.equal(usage(first).reconcile(final).records.length, 0);
  assert.equal(usage(first).reconcile(final).records.length, 0);
  budget.update(first);
  assert.equal(budget.get(reset + 1_000)?.remaining, 200);
  assert.equal(budget.get(reset - 1)?.remaining, 79);
  const sameMillisecond = reset + 2_000;
  charge(first, "before-toggle", 5, sameMillisecond);
  budget.setLimit(null, budget.eventTime(sameMillisecond));
  charge(first, "while-disabled", 80, sameMillisecond);
  budget.setLimit(200, budget.eventTime(sameMillisecond));
  charge(first, "after-toggle", 10, sameMillisecond);
  assert.equal(budget.get(sameMillisecond)?.remaining, 185);
  assert.equal(usage(first).flush(), true);
  ledgers.delete(first);
  budget = new CommonCodexBudget(profile, usage);
  assert.equal(budget.get(sameMillisecond)?.remaining, 185);
});
