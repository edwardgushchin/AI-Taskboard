import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";

function run(staged, cache) {
  const temp = realpathSync(tmpdir());
  const root = mkdtempSync(join(temp, "taskboard-pilot-"));
  function cli(command, id, input) {
    const args = ["--disable-warning=ExperimentalWarning", "src/cli/main.ts", "--project", root, "--json", command];
    if (id) {
      args.push(id);
    }
    if (input) {
      args.push("--stdin");
    }
    const output = execFileSync(process.execPath, args, {
      input: JSON.stringify(input), encoding: "utf8", windowsHide: true,
      env: { ...process.env, GIT_CEILING_DIRECTORIES: temp, NODE_COMPILE_CACHE: join(root, "compile") },
    });
    return JSON.parse(output).data;
  }

  try {
    cli("init");
    cli("settings", null, { reviewMode: "reviewer", autoMode: true, archiveAfterDays: 0 });
    const cards = [];
    for (const scenario of ["first", "return", "recovery"]) {
      const draft = plannedDraft({ title: scenario, workingDirectory: root });
      const stage = {
        key: "verify", expertId: "backend-developer", title: "Verify fixture",
        criteria: ["Check status"], outputs: ["status"],
      };
      if (staged) {
        draft.expertTeam.work = { ...draft.expertTeam.work, stages: [stage] };
      }
      const { id } = cli("create", null, draft);
      const task = (command, input) => cli(command, id, input);
      confirmFixtureDraft(root, id);
      const ready = task("approve");
      task("start", { revision: ready.revision });
      const attempts = [];
      for (let index = 0; index < 2; index++) {
        const start = performance.now();
        const records = [];
        function report(role, child = false) {
          const key = [id, index, role, child].join("-");
          const record = {
            model: "fixture-v1", threadId: key, turnId: key, incomplete: false,
            inputTokens: 100, cachedInputTokens: cache === "cold" ? 0 : 60,
            cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120,
          };
          const payload = { id: randomUUID(), sequence: 1, records: [record] };
          if (role === "manager") {
            cli("manager-usage", null, payload);
            cli("manager-usage", null, payload);
          } else {
            if (role !== "unattributed") {
              payload.role = role;
            }
            task("token-usage", { reports: [payload, { ...payload, id: randomUUID() }] });
          }
          records.push({ role, child, ...record });
        }
        report("manager");
        report("unattributed");
        report("executor");
        let outcome;
        if (!index && scenario === "recovery") {
          task("block", { reason: "Simulated worker failure", condition: "Restart" });
          task("resume", { reason: "Restarted" });
          outcome = "failed";
        } else {
          if (staged) {
            const assignment = {
              agentId: randomUUID(), actor: "agent", phase: "work", key: stage.key, revision: task("show").revision,
            };
            task("expert-stage", { ...assignment, state: "running" });
            report("executor", true);
            task("expert-stage", {
              ...assignment, state: "done", result: "Checked", outputs: { status: "OK" },
            });
          }
          const { token } = task("preview");
          const submitted = task("submit", {
            token, noChanges: true, summary: "Verified status", checks: ["Checked fixture"],
          });
          report("reviewer");
          const decision = { revision: submitted.revision, targetHead: null };
          if (!index && scenario === "return") {
            task("request-changes", { ...decision, actor: "reviewer", reason: "Repeat check" });
            outcome = "returned";
          } else {
            task("review-approve", { ...decision, summary: "OK", evidence: ["Status checked"] });
            task("accept", { ...decision, actor: "manager", reviewMode: "reviewer", autoMode: true });
            outcome = "accepted";
          }
        }
        attempts.push({ outcome, ms: performance.now() - start, ...totals(records), records });
        const recorded = task("metrics").tokens;
        const local = attempts.flatMap(a => a.records.filter(row => row.role !== "manager"));
        assert.deepEqual(totals(Object.values(recorded.byRole).flat()), totals(local));
        if (outcome === "accepted") {
          break;
        }
      }
      cards.push({ scenario, attempts, metrics: task("metrics") });
    }
    const project = cli("project-usage");
    const archive = cli("archive", "sweep");
    assert.deepEqual(archive.archived.sort(), cards.map(card => card.metrics.id).sort());
    for (const card of cards) {
      const reports = card.attempts.flatMap(attempt => attempt.records
        .filter(row => row.role === "executor")
        .map(({ role, child, ...record }) => ({ id: randomUUID(), sequence: 1, role, records: [record] })));
      cli("token-usage", card.metrics.id, { reports });
      assert.deepEqual(cli("metrics", card.metrics.id), card.metrics);
    }
    assert.deepEqual(cli("project-usage"), project);
    return { staged, cache, project, cards };
  } finally {
    rmSync(root, { recursive: true, force: true });
    assert.ok(!existsSync(root));
  }
}

function totals(records) {
  const sum = field => records.length && records.every(row => Number.isSafeInteger(row[field]) && row[field] >= 0)
    ? records.reduce((n, row) => n + row[field], 0) : null;
  const input = sum("inputTokens");
  const cached = sum("cachedInputTokens");
  const output = sum("outputTokens");
  const incomplete = records.some(row => row.incomplete || row.conflict)
    || input === null || cached === null || output === null || cached > input;
  return { input, cached, output, cost: incomplete ? null : input - cached + output };
}

export function summarize({ project, cards }) {
  const accepted = cards.filter(card => card.metrics.completedAt);
  const times = accepted.map(card => card.metrics.readyToAcceptanceMs)
    .filter(Number.isFinite).sort((a, b) => a - b);
  const n = times.length;
  const attempts = cards.flatMap(card => card.attempts);
  const calls = attempts.flatMap(attempt => attempt.records);
  const usage = totals(project.byModel);
  const hasReturns = metrics => Number.isSafeInteger(metrics.returns) && metrics.returns >= 0;
  const complete = cards.filter(({ metrics, attempts }) =>
    hasReturns(metrics) && !metrics.tokens.incomplete && attempts.length && attempts.every(attempt =>
      Number.isFinite(attempt.ms) && attempt.ms >= 0 && totals(attempt.records).cost !== null)
    && (!metrics.completedAt || (Number.isFinite(metrics.readyToAcceptanceMs)
      && typeof metrics.acceptedOnFirstSubmission === "boolean"))).length;
  const incomplete = project.incomplete || project.tasks !== cards.length || complete !== cards.length
    || usage.cost === null || !isDeepStrictEqual(totals(calls), usage);
  const finished = accepted.length > 0;
  return {
    size: cards.length, complete, accepted: accepted.length, finished, incomplete,
    tokensPerAccepted: finished && !incomplete ? usage.cost / accepted.length : null,
    ...usage, calls: incomplete ? null : calls.length,
    returns: cards.every(card => hasReturns(card.metrics))
      ? cards.reduce((n, card) => n + card.metrics.returns, 0) : null,
    firstShare: finished && accepted.every(card => typeof card.metrics.acceptedOnFirstSubmission === "boolean")
      ? accepted.filter(card => card.metrics.acceptedOnFirstSubmission).length / accepted.length : null,
    timed: n,
    medianMs: n ? (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2 : null,
    p95Ms: n ? times[Math.ceil(n * 0.95) - 1] : null,
  };
}

function verify(series) {
  const { cards, project, staged, cache } = series;
  const summary = summarize(series);
  const calls = staged ? 23 : 19;
  assert.equal(summary.calls, calls);
  assert.equal(summary.tokensPerAccepted, calls * (cache === "cold" ? 120 : 60) / 3);
  assert.equal(summary.returns, 1);
  assert.equal(summary.firstShare, 2 / 3);
  assert.equal(summary.timed, 3);
  const records = cards.flatMap(card => card.attempts.flatMap(attempt => attempt.records));
  for (const [role, models] of Object.entries(project.byRole)) {
    assert.deepEqual(totals(models), totals(records.filter(record => record.role === role)));
  }
  assert.deepEqual(totals(Object.values(project.byRole).flat()), totals(project.byModel));
  const mixed = structuredClone(series);
  mixed.cards[0].metrics.completedAt = null;
  assert.equal(summarize(mixed).tokensPerAccepted, summary.cost / 2);
  const pending = structuredClone(series);
  for (const card of pending.cards) {
    card.metrics.completedAt = null;
  }
  assert.equal(summarize(pending).finished, false);
  assert.equal(summarize(pending).tokensPerAccepted, null);
  const partial = structuredClone(series);
  partial.cards[0].metrics.returns = null;
  assert.equal(summarize(partial).returns, null);
  assert.equal(summarize(partial).tokensPerAccepted, null);
  partial.cards[0].metrics.returns = cards[0].metrics.returns;
  assert.deepEqual(summarize(partial), summary);
  partial.project.byModel[0].cachedInputTokens = null;
  assert.equal(summarize(partial).incomplete, true);
  assert.equal(summarize(partial).tokensPerAccepted, null);
  return summary;
}

if (import.meta.main) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
  const profile = {
    base: git("rev-parse", "HEAD"), scriptBlob: git("hash-object", "scripts/usage-pilot.mjs"),
    node: process.version, platform: process.platform, counters: "synthetic", timing: "CLI wall clock",
  };
  const results = [];
  for (const staged of [false, true]) {
    for (const cache of ["cold", "warm"]) {
      const series = run(staged, cache);
      results.push({ summary: verify(series), ...series });
    }
  }
  console.log(JSON.stringify({ profile, results }, null, 2));
}
