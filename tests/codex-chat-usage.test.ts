import { trackActiveRun, trackProvider, claimDiscussion, activeRunSummary, observeActiveRuns } from "../src/desktop/active-runs.ts";
import { providerActions } from "../src/desktop/provider-tools.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexQuotaExceeded, CodexRpcRejection, codexOverload, codexRpc, dailyBudgetInterruption, DesktopRestartInterruption, isCodexQuotaError,
  stopCodexProcess, turnControl } from "../src/desktop/codex-rpc.ts";
import { isRoutingDiscoveryFailure } from "../src/desktop/codex-routing-retry.ts";
import { findQueuedTurn, missingCodexThread } from "../src/desktop/codex-queued-turn.ts";
import { setTimeout as delay } from "node:timers/promises";
import type { ReviewTurn } from "../src/desktop/codex-chat.ts";
import { saveChatImages } from "../src/desktop/chat-images.ts";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { boardProjectRulesPrompt, readBoardProjectRules, writeBoardProjectRules } from "../src/cli/board-agents.ts";
import { readProjectWorklog } from "../src/cli/worklog-migration.ts";
import { reviewModeInstruction } from "../src/desktop/chat-actions.ts";
import { codexThreadPattern, threadAgentProvider } from "../src/cli/model.ts";
import { universalSessionHistory, withUniversalHistory } from "../src/desktop/universal-session.ts";
import { CodexTokenUsage } from "../src/desktop/codex-token-usage.ts";
import { responseLanguageInstructions, boardAgentInstructions, boardCodexArgs, managerCodexArgs, boardWorklog, worklogReminder, worklogTool } from "../src/desktop/board-agent-hooks.ts";
import { withBoardMcp } from "../src/desktop/board-mcp.ts";
import { executorExpertTools, expertCommands, leadInstructions, phaseStageReporter, subagentInstructions } from "../src/desktop/expert-tools.ts";
import { githubReadTool } from "../src/desktop/github-read.ts";
import { reviewCheckTool } from "../src/desktop/project-check-runner.ts";
import { runActivity, runLog } from "../src/desktop/run-activity.ts";
import type { RunActivity } from "../src/cli/model.ts";
import type { AgentControl } from "../src/desktop/codex-rpc.ts";
import type { TokenUsageReport } from "../src/cli/token-usage.ts";

test("restores compact executor logs from their own Codex chats after all pages load", async () => {
  const previous = "01234567-1234-5678-1234-123456789012";
  const current = "01234567-1234-5678-1234-123456789013";
  const unavailable = "01234567-1234-5678-1234-123456789014";
  const requests: string[] = [];
  let rejectNextPage = true;
  const source = readFileSync(new URL("../src/desktop/codex-chat.ts", import.meta.url), "utf8");
  const start = source.indexOf("export function readTaskRunHistory(");
  const end = source.indexOf("export function readManagerTurn(", start);
  assert.ok(start >= 0 && end > start);
  class CodexRpcRejection extends Error {}

  const request = async (method: string, { threadId, cursor }: { threadId: string; cursor: string | null }) => {
    assert.equal(method, "thread/items/list");
    requests.push(threadId);
    if (threadId === unavailable) throw new CodexRpcRejection("Thread unavailable");
    const entry = (id: string, text: string) => ({
      item: { id, text, type: "agentMessage", phase: "commentary" },
      startedAtMs: Date.parse("2026-11-29T18:00:01Z"),
    });
    if (threadId === current) {
      return { data: [entry("same-provider-item-id", "Current executor")], nextCursor: null };
    }
    const first = entry("same-provider-item-id", "Previous executor");
    if (cursor === null) return { data: [first], nextCursor: "next-page" };
    assert.equal(cursor, "next-page");
    if (rejectNextPage) throw new CodexRpcRejection("Next page unavailable");
    return { data: [first, entry("missing-item", "Previous executor continued")], nextCursor: null };
  };
  const readHistory = runInNewContext(stripTypeScriptTypes(source.slice(start, end).replace("export ", "")) +
    "\nreadTaskRunHistory", {
    codexThreadPattern, CodexRpcRejection, runActivity, runLog,
    withServer: (_profile: string, _project: string, callback: Function) => callback({ request, refreshTimeout() {} }),
  });
  const log = { at: "2026-11-29T18:00:02Z", durationMs: 2000, action: "run-log", actor: "agent" };
  const task = {
    codexThreadId: current,
    history: [
      log,
      { action: "update", actor: "user", previousCodexThreadId: previous },
      { ...log, runThreadId: unavailable },
      { ...log, runThreadId: current },
    ],
  };
  const partial = await readHistory("profile", "board", task);
  assert.equal(partial[0], undefined);
  assert.equal(partial[2], undefined);
  assert.equal(partial[3][0].text, "Current executor");
  assert.deepEqual(requests, [current, unavailable, previous, previous]);

  rejectNextPage = false;
  const restored = await readHistory("profile", "board", task);
  assert.deepEqual(Array.from(restored[0], (item: RunActivity) => item.text), [
    "Previous executor", "Previous executor continued",
  ]);
  assert.equal(restored[0][0].threadId, previous);
  assert.equal(restored[3][0].threadId, current);
  assert.deepEqual(requests.slice(4), requests.slice(0, 4));
});

test("review recovery needs a unique original client message across history pages", async () => {
  const request = { clientId: "original", resumedReviewer: true, requireTerminal: true, requireCompletion: true };
  const message = { type: "userMessage", clientId: request.clientId };
  const turn = { id: "current", status: "interrupted", completedAt: null, itemsView: "full", items: [message] };
  const first = { data: [turn], nextCursor: "older" };
  const older = { ...turn, id: "older" };
  const steered = {
    ...older, status: "completed", completedAt: 1,
    items: [{ ...message, clientId: "different" }, message],
  };
  const page = (entry: typeof turn | typeof steered) => async <R>() => ({ data: [entry] }) as R;
  const unconfirmed = { code: "CODEX_START_UNCONFIRMED" };
  await assert.rejects(findQueuedTurn(page(older), "thread", request, false, first), unconfirmed);
  await assert.rejects(findQueuedTurn(page(turn), "thread", { ...request, resumedReviewer: false }), unconfirmed);
  assert.equal(await findQueuedTurn(page(steered), "thread", request), undefined);
  assert.equal(await findQueuedTurn(page(steered), "thread", request, false, first), turn);
  const active = { ...steered, status: "inProgress" };
  await assert.rejects(findQueuedTurn(page(turn), "thread", request, false, { ...first, data: [active] }), unconfirmed);
});

test("task discussion streams task usage before success, provider failure, or a disconnect", async t => {
  const counts: number[] = [];
  const stop = observeActiveRuns(() => counts.push(activeRunSummary().total));
  t.after(stop);
  const folder = mkdtempSync(join(tmpdir(), "ai-taskboard-chat-usage-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, ".tasks"));
  writeFileSync(join(folder, ".tasks", "board.json"), JSON.stringify({ settings: { boardType: "manual" } }));
  if (process.platform !== "win32") {
    writeFileSync(join(folder, "reviewer-rules.md"), "# Reviewer project\n");
    symlinkSync("reviewer-rules.md", join(folder, "AGENTS.md"), "file");
  }
  const oldRules = writeBoardProjectRules(folder, {
    text: "Reviewer OLD rule", revision: readBoardProjectRules(folder).revision,
  });
  writeBoardProjectRules(folder, {
    revision: oldRules.revision,
    rules: [
      { text: "Reviewer CURRENT rule", enabled: true },
      { text: "Reviewer DISABLED rule", enabled: false },
    ],
  });
  const stub = join(folder, "server.cjs");
  writeFileSync(stub, `
    const send = value => console.log(JSON.stringify(value));
    const outcome = process.argv[2];
    const quota = outcome.startsWith("quota");
    const discussion = outcome.startsWith("rules-");
    let resumed = false;
    let busy = outcome === "rules-handoff";
    const thread = outcome.startsWith("review") || quota || discussion ? "01234567-1234-5678-1234-123456789012" : "root";
    require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      let result = {};
      if (method === "model/list") result = { data: [{ model: "selected", defaultReasoningEffort: "low", supportedReasoningEfforts: [] }], nextCursor: null };
      if (method === "experimentalFeature/list") result = { data: [{ name: "multi_agent", enabled: true }] };
      if (method === "thread/start") {
        const assert = require("node:assert/strict");
        if (discussion) {
          assert.ok(["rules-initial", "rules-lost"].includes(outcome));
          assert.equal(params.ephemeral, false);
        }
        const reviewing = outcome.startsWith("review");
        assert.ok(process.argv.includes(reviewing ? 'web_search="disabled"' : 'web_search="live"'));
        assert.equal(params.permissions, undefined);
        assert.equal(params.sandbox, "read-only");
        assert.equal(params.developerInstructions.split("Default response language: ").length, 2);
        if (quota) {
          assert.notEqual(outcome, "quota-resume");
          assert.equal(params.ephemeral, false);
        }
        if (reviewing) {
          assert.equal(params.ephemeral, false, "the provider needs the review lead's rollout for native subagents");
          assert.match(params.developerInstructions, /Assigned review lead specialization: .*QA lead/);
          assert.match(params.developerInstructions, /Assigned review plan: .*check-api/);
          assert.ok(params.developerInstructions.indexOf("independent, read-only AI Taskboard reviewer") <
            params.developerInstructions.indexOf("Assigned review plan:"));
          assert.match(params.developerInstructions, /Native subagents are enabled/);
          assert.match(params.developerInstructions, /ready for acceptance in as few revision rounds as possible/);
          assert.match(params.developerInstructions, /Approve with an empty findings list/);
          assert.match(params.developerInstructions, /reuse evidence that is still valid for unaffected criteria/);
          assert.match(params.developerInstructions, /Report all material gaps together in a single return/);
          assert.match(params.developerInstructions, /check every criterion, even if you already found a defect/);
          assert.match(params.developerInstructions, /tested revision or provides concrete evidence that it still applies/);
          assert.match(params.developerInstructions, /These rules apply.*worklog_record/s);
          assert.match(params.developerInstructions, /You may mention skills and methods used when relevant to the work/);
          assert.doesNotMatch(params.developerInstructions, /Do not announce skill/i);
          assert.match(params.developerInstructions, /Internally verify recorded:true and staged:false/);
          assert.doesNotMatch(params.developerInstructions, /Ponytail|humanizer-ru|Codex Worklog/);
        } else {
          assert.match(params.developerInstructions, /Use built-in web search for relevant public sources/);
        }
        result = { thread: { id: thread }, model: "actual" };
      }
      if (method === "thread/resume") {
        const assert = require("node:assert/strict");
        assert.equal(params.sandbox, "read-only");
        if (outcome === "rules-lost") {
          send({ id, error: { code: -1, message: "no rollout found for thread id " + params.threadId } });
          return;
        }
        if (busy) {
          busy = false;
          send({ id, error: { code: -1, message: "thread already has an active writer" } });
          return;
        }
        assert.ok([
          "quota-resume", "rules-resume", "rules-handoff", "rules-dialogue",
          "review-resume", "review-recovered", "review-interrupted", "review-retry",
        ].includes(outcome));
        resumed = true;
        assert.equal(params.threadId, thread);
        assert.match(params.developerInstructions, /You may mention skills and methods used when relevant to the work/);
        assert.doesNotMatch(params.developerInstructions, /Do not announce skill/i);
        assert.match(params.developerInstructions, /Internally verify recorded:true and staged:false/);
        result = { thread: { id: thread }, model: "actual" };
      }
      if (method === "thread/turns/list" && ["review-recovered", "review-interrupted"].includes(outcome)) {
        require("node:assert/strict").equal(params.threadId, thread);
        result = { data: [{
          id: "recovered-turn", itemsView: "full",
          status: outcome === "review-interrupted" ? "interrupted" : "completed",
          completedAt: outcome === "review-interrupted" ? null : 1,
          items: [{ id: "recovered-answer", type: "agentMessage", phase: "final_answer", text: '{"evidence": [' }],
        }] };
      }
      if (method === "thread/turns/list" && outcome === "review-retry") {
        require("node:assert/strict").equal(params.threadId, thread);
        const clientId = require("node:fs").readFileSync("review-client-id", "utf8");
        result = { data: [{
          id: "accepted-before-close", itemsView: "full", status: "interrupted", completedAt: null,
          items: [{ type: "userMessage", clientId }],
        }] };
      }
      if (method === "turn/start") {
        if (discussion) {
          require("node:fs").writeFileSync(outcome + ".json", JSON.stringify({ ...params, resumed }), { flag: "wx" });
        }
        require("node:assert/strict").notEqual(outcome, "review-recovered");
        require("node:assert/strict").deepEqual(params.sandboxPolicy, { type: "readOnly", networkAccess: false });
        if (outcome.startsWith("review")) {
          const assert = require("node:assert/strict");
          assert.ok(params.outputSchema.required.includes("verifyRisk"));
          const rules = params.additionalContext.ai_taskboard_project_rules.value;
          assert.match(rules, /Reviewer CURRENT rule/);
          assert.doesNotMatch(rules, /Reviewer (OLD|DISABLED) rule/);
          assert.equal(typeof params.clientUserMessageId, "string");
          require("node:fs").writeFileSync("review-client-id", params.clientUserMessageId);
          if (outcome === "review-lost-start") {
            process.stdin.destroy();
            return;
          }
          if (outcome === "review-retry") {
            assert.equal(params.threadId, thread);
          }
        }
        send({ method: "turn/started", params: { threadId: thread, turn: { id: "turn-1" } } });
        const counts = { totalTokens: 120, inputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 10 };
        const notify = () => send({ method: "thread/tokenUsage/updated", params: { threadId: thread, turnId: "turn-1", tokenUsage: { total: counts, last: counts, modelContextWindow: 1000 } } });
        if (outcome !== "unknown") { notify(); notify(); }
        result = { turn: { id: "turn-1", status: "inProgress" } };
        send({ id, result });
        if (outcome === "quota-failed" || outcome === "quota-interrupted") {
          const error = { message: "Provider quota exhausted", codexErrorInfo: "usageLimitExceeded" };
          if (outcome === "quota-failed") {
            send({ method: "turn/completed", params: { threadId: thread,
              turn: { id: "turn-1", status: "failed", error } } });
          } else {
            send({ method: "error", params: { threadId: thread, turnId: "turn-1", willRetry: false, error } });
            send({ method: "turn/completed", params: { threadId: thread,
              turn: { id: "turn-1", status: "interrupted" } } });
          }
          return;
        }
        if (outcome === "review") {
          const url = process.argv.find(flag => flag.startsWith("mcp_servers=")).match(/http[^"]+/)[0];
          const entry = { title: "Reviewed the task", timeline: [{ time: null, items: ["Read the submission."] }] };
          for (const field of ["context", "changes", "decisions", "checks", "next_steps"]) entry[field] = ["Verified the criterion."];
          const args = { language: "en", entries: [entry] };
          const response = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "worklog_record", arguments: args } }) });
          const reply = JSON.parse((await response.json()).result.content[0].text);
          if (!reply.ok) throw new Error(JSON.stringify(reply));
          require("node:fs").writeFileSync("worklog-receipt.json", JSON.stringify(reply.data));
        }
        if (outcome === "closed") { process.stdin.destroy(); return; }
        if (outcome.startsWith("stop-")) return;
        if (outcome.startsWith("review")) {
          send({ method: "item/completed", params: { threadId: thread, item: {
            id: "commentary", type: "agentMessage", phase: "commentary", text: "Checking the criteria." } } });
          send({ method: "item/completed", params: { threadId: thread, item: {
            id: "tool", type: "dynamicToolCall", tool: "task_review_diff", status: "completed" } } });
        }
        send({ method: "thread/started", params: { thread: { id: "child", parentThreadId: thread, model: "child-model" } } });
        send({ method: "turn/started", params: { threadId: "child", turn: { id: "child-turn" } } });
        if (outcome !== "unknown") send({ method: "thread/tokenUsage/updated", params: { threadId: "child", turnId: "child-turn", tokenUsage: { total: counts, last: counts } } });
        send({ method: "turn/completed", params: { threadId: "child", turn: { id: "child-turn", status: "completed" } } });
        let text = JSON.stringify({ text: "Reply", awaitingAnswer: false });
        if (outcome === "rules-initial") {
          text = JSON.stringify({ questions: "", awaitingOwnerAnswer: false, dialogueAudience: "owner", awaitingExpertPlan: false });
        } else if (discussion) {
          text = JSON.stringify({
            text: "Reply", awaitingAnswer: false, awaitingOwnerAnswer: false,
            dialogueAudience: "owner", awaitingExpertPlan: false, confirmsDraft: false,
          });
        }
        if (outcome === "ok") {
          send({ method: "item/completed", params: { threadId: thread, item: { id: "image-1", type: "imageGeneration",
            status: "completed", result: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jM14AAAAASUVORK5CYII=" } } });
        }
        if (outcome === "review-malformed") {
          text = '{"evidence": [';
        } else if (outcome.startsWith("review")) {
          text = JSON.stringify({ summary: "Verified", findings: [], evidence: ["Checked"], needsHuman: false, verifyRisk: false });
        }
        send({ method: "item/completed", params: { threadId: thread, item: { id: "final", type: "agentMessage", phase: "final_answer", text } } });
        send({ method: "turn/completed", params: { threadId: thread, turn: { id: "turn-1", status: outcome === "failed" ? "failed" : "completed", error: { message: "Provider failed" } } } });
        return;
      }
      if (method === "turn/interrupt") {
        if (outcome === "stop-finished") {
          send({ id, error: { message: "No active turn" } });
        } else if (outcome !== "stop-no-ack") {
          send({ id, result });
        }
        if (outcome !== "stop-active") {
          send({ method: "item/completed", params: { threadId: thread, item: {
            id: "final", type: "agentMessage", phase: "final_answer",
            text: JSON.stringify({ text: "Reply won the race", awaitingAnswer: false }),
          } } });
        }
        send({ method: "turn/completed", params: { threadId: thread,
          turn: { id: params.turnId, status: outcome === "stop-active" ? "interrupted" : "completed" },
        } });
        return;
      }
      send({ id, result });
    });
  `);
  const source = readFileSync(new URL("../src/desktop/codex-chat.ts", import.meta.url), "utf8")
    .replace(/^import[\s\S]*?;\r?\n/gm, "").replace(/^export /gm, "");
  let discussionThreadId: string | undefined;
  let lostStart: ReviewTurn | undefined;
  for (const outcome of [
    "ok", "unknown", "failed", "closed", "storage-failed", "review", "review-resume", "review-storage-failed", "review-malformed",
    "review-recovered", "review-interrupted", "review-lost-start", "review-retry", "review-busy", "review-cancel",
    "quota-failed", "quota-interrupted", "quota-resume",
    "stop-active", "stop-finished", "stop-race", "stop-no-ack", "draft-checkpoint",
    "rules-initial", "rules-handoff", "rules-dialogue", "rules-resume", "rules-lost",
  ]) {
    const reports: TokenUsageReport[] = [];
    const registered: string[] = [];
    const runtime = runInNewContext(stripTypeScriptTypes(source) + "\n({ replyToTask, reviewWithCodex })", {
      boardProjectRulesPrompt, reviewModeInstruction, delay,
      registerReviewSkillAttempt: (_project: string, _task: string, revision: number, _target: unknown,
        attempt: { sessionId: string }) => {
        assert.equal(revision, 3);
        registered.push(attempt.sessionId);
      },
      randomUUID, stopCodexProcess, isRoutingDiscoveryFailure, findQueuedTurn, missingCodexThread, codexThreadPattern, threadAgentProvider, universalSessionHistory, withUniversalHistory,
      CodexQuotaExceeded, CodexRpcRejection, codexOverload, dailyBudgetInterruption, DesktopRestartInterruption, isCodexQuotaError, turnControl,
      executorExpertTools, expertCommands, trackActiveRun, trackProvider, claimDiscussion, spawn, codexRpc, CodexTokenUsage, manualContext: () => "", readBoardSettings: () => ({}), locateBoard: (path: string) => path, responseLanguageInstructions, boardAgentInstructions, boardCodexArgs, managerCodexArgs, providerActions, boardWorklog, worklogReminder, worklogTool, withBoardMcp, process, setTimeout, clearTimeout, runActivity, runLog,
      githubReadTool, reviewCheckTool, leadInstructions, AbortController, AbortSignal, performance, phaseStageReporter, subagentInstructions,
      leadSkillInstructions: async () => [], watchTeamMail: () => () => {},
      callCli: async (_project: string, args: string[]) => {
        assert.equal(args[0], "expert-context");
        return { ok: true, data: [{ prompt: "QA lead" }] };
      },
      configuredCodex: async () => ({ path: process.execPath, args: [stub, outcome] }),
      chatTools: [], saveChatImages,
      cliFailure: (code: string, message: string) => ({ ok: false, error: { code, message } }),
    });
    if (outcome.startsWith("review")) {
      let activity: RunActivity[] = [];
      const checkpoints: ReviewTurn[] = [];
      const recovering = outcome === "review-recovered";
      const retry = outcome === "review-retry";
      const interrupted = outcome === "review-interrupted" || retry;
      const resume = recovering || interrupted || outcome === "review-resume";
      const threadId = "01234567-1234-5678-1234-123456789012";
      let savedTurn: ReviewTurn | undefined;
      if (retry) {
        assert.ok(lostStart?.skillAttempt);
        savedTurn = lostStart;
      } else if (recovering || interrupted) {
        savedTurn = {
          clientId: "recover-request", turnId: "recovered-turn",
          skillAttempt: { agentId: threadId, sessionId: "previous" },
        };
      }
      let verified = 0;
      let bindings = 0;
      const controller = new AbortController();
      const pendingReview = runtime.reviewWithCodex("profile", folder, { model: "selected", effort: "low" },
        JSON.stringify({ revision: 3 }), [], async () => ({ ok: true }), controller.signal,
        async (report: TokenUsageReport) => {
          if (outcome === "review-storage-failed") throw new Error("Usage storage denied");
          reports.push(report);
        }, "T-0001", (items: RunActivity[]) => { activity = items; }, {
          skills: interrupted || recovering || outcome === "review-lost-start" ? ["workflow"] : [],
          lead: "qa-engineer", stages: [{ key: "check-api", expertId: "backend-developer", title: "Check API",
            description: "Verify the contract", criteria: ["Contract is compatible"], inputs: [], outputs: ["Evidence"], dependsOn: [] }],
        }, undefined, 0, {
          id: resume ? threadId : undefined,
          turn: savedTurn,
          beforeResumeInterrupted: async () => {
            verified++;
          },
          save: (id: string) => {
            assert.equal(resume, false);
            assert.equal(id, threadId);
            bindings++;
            if (outcome === "review-cancel") {
              queueMicrotask(() => controller.abort());
            }
            if (outcome === "review-busy" || outcome === "review-cancel" || (outcome === "review" && bindings <= 2)) {
              assert.equal(checkpoints.length, 0);
              throw Object.assign(new Error("Board locked"), { code: "BOARD_BUSY" });
            }
          },
          saveTurn: (turn?: ReviewTurn) => {
            assert.equal(verified, interrupted ? 1 : 0);
            assert.ok(turn);
            checkpoints.push(turn);
          },
        }, (attempt: { sessionId: string }) => {
          assert.equal(attempt.sessionId, recovering ? "previous" : registered[0]);
        });
      if (outcome === "review-busy" || outcome === "review-cancel") {
        const cancelled = outcome === "review-cancel";
        await assert.rejects(pendingReview, cancelled ? { name: "AbortError" } : { code: "BOARD_BUSY" });
        assert.equal(bindings, cancelled ? 1 : 4);
        assert.equal(checkpoints.length, 0);
        assert.equal(activeRunSummary().total, 0);
        continue;
      }
      if (outcome === "review-lost-start") {
        await assert.rejects(pendingReview, { code: "CODEX_START_UNCONFIRMED" });
        assert.equal(checkpoints.length, 1);
        lostStart = checkpoints[0]!;
        assert.equal(lostStart.turnId, undefined);
        assert.equal(lostStart.clientId, readFileSync(join(folder, "review-client-id"), "utf8"));
        assert.equal(lostStart.skillAttempt?.sessionId, registered[0]);
        assert.equal(activeRunSummary().total, 0);
        continue;
      }
      const review = await pendingReview;
      if (outcome === "review") {
        assert.equal(bindings, 3);
      }
      if (interrupted) {
        assert.equal(registered.length, 1);
        assert.ok(registered[0]);
        assert.notEqual(registered[0], savedTurn?.skillAttempt?.sessionId);
      }
      if (recovering) {
        assert.deepEqual(registered, []);
        assert.equal(review, '{"evidence": [');
        assert.deepEqual(checkpoints, []);
        assert.deepEqual(Array.from(activity, ({ id, text }) => [id, text]), [["recovered-answer", review]]);
        assert.equal(activeRunSummary().total, 0);
        continue;
      }
      const clientId = readFileSync(join(folder, "review-client-id"), "utf8");
      assert.notEqual(clientId, savedTurn?.clientId);
      assert.deepEqual(Array.from(checkpoints, ({ clientId, turnId }) => [clientId, turnId]), [
        [clientId, undefined],
        [clientId, "turn-1"],
      ]);
      if (outcome === "review-malformed") {
        assert.equal(review, '{"evidence": [');
        assert.equal(activity.find(item => item.id === "final")?.text, review);
      } else {
        assert.equal(review.summary, "Verified");
        assert.equal(review.verifyRisk, false);
      }
      assert.deepEqual(Array.from(activity, item => item.id), ["commentary", "tool", "final"]);
      assert.equal(activity[1]?.title, "task_review_diff");
      if (outcome === "review") {
        const receipt = JSON.parse(readFileSync(join(folder, "worklog-receipt.json"), "utf8"));
        assert.equal(receipt.recorded, true);
        assert.equal(receipt.staged, false);
        const authored = readProjectWorklog(folder, { taskId: "T-0001" });
        assert.equal(authored.length, 1);
        assert.deepEqual(authored.map(block => block.id), receipt.entry_ids);
        assert.match(authored[0]!.text, /Reviewed the task[\s\S]*<!-- ai-taskboard-role:reviewer T-0001 -->/);
        assert.equal(reports.length, 1);
        assert.deepEqual(Array.from(reports[0].records, record => record.totalTokens), [120, 120]);
      }
      assert.equal(activeRunSummary().total, 0);
      assert.ok(counts.includes(1));
      continue;
    }
    if (outcome.startsWith("rules-")) {
      const handoff = outcome === "rules-handoff" || outcome === "rules-lost";
      const mode = outcome === "rules-initial" ? "initial" : handoff ? "handoff" : undefined;
      const resume = outcome === "rules-resume";
      if (resume) {
        writeBoardProjectRules(folder, {
          revision: readBoardProjectRules(folder).revision,
          rules: [
            { text: "Updated discussion rule", enabled: true },
            { text: "Disabled discussion rule", enabled: false },
          ],
        });
      }
      const discussion = {
        id: resume ? discussionThreadId : undefined,
        accepted(threadId: string) {
          discussionThreadId = threadId;
        },
      };
      const binding = outcome === "rules-initial" || resume ? undefined : {
        id: outcome === "rules-lost" ? randomUUID() : discussionThreadId,
        fullPrompt: () => JSON.stringify({ ...JSON.parse(prompt), history: ["previous", "change"] }),
      };
      if (outcome === "rules-lost") {
        discussionThreadId = binding?.id;
      }
      const draft = {
        async prepare(id: string) {
          discussionThreadId = id;
        },
        async accepted() {},
        settled() {},
        trackWrites() {},
      };
      const prompt = JSON.stringify({
        history: binding ? ["change"] : ["previous", "change"],
        managerReplies: mode === "handoff" ? [{ text: "decision" }] : undefined,
      });
      await runtime.replyToTask("profile", folder, { model: "selected", effort: "low" }, prompt, [],
        () => {}, async () => ({ ok: true }), folder, 1024, undefined, undefined, undefined, "T-0001", undefined,
        mode, false, false, true, undefined, mode ? undefined : discussion, mode ? draft : undefined, false, binding);
      const request = JSON.parse(readFileSync(join(folder, outcome + ".json"), "utf8"));
      assert.equal(activeRunSummary().total, 0);
      const continued = outcome === "rules-handoff" || outcome === "rules-dialogue";
      assert.equal(request.resumed, continued || resume);
      assert.deepEqual(JSON.parse(request.input[0].text).history, continued ? ["change"] : ["previous", "change"]);
      if (mode === "handoff") {
        assert.equal(request.input[0].text.split("decision").length, 2);
      }
      if (outcome === "rules-lost") {
        assert.notEqual(discussionThreadId, binding?.id);
        assert.equal(discussionThreadId, request.threadId);
      }
      const rules = request.additionalContext?.ai_taskboard_project_rules?.value;
      assert.match(rules, resume || outcome === "rules-lost" ? /Updated discussion rule/ : /Reviewer CURRENT rule/, outcome);
      assert.doesNotMatch(JSON.stringify(request), /Reviewer (OLD|DISABLED) rule|Disabled discussion rule/);
      if (resume) {
        assert.equal(request.threadId, discussion.id);
        assert.doesNotMatch(JSON.stringify(request), /Reviewer CURRENT rule/);
      }
      continue;
    }
    if (outcome === "draft-checkpoint") {
      const events: string[] = [];
      const stopBeforeSend = new Error("Draft paused before dispatch");
      await assert.rejects(runtime.replyToTask("profile", folder, { model: "selected", effort: "low" }, "Prompt", [],
        () => {}, async () => ({ ok: true }), folder, 1024, undefined, undefined, undefined, undefined, undefined,
        "initial", false, false, true, () => { events.push("beforeStart"); throw stopBeforeSend; }, undefined, {
          async prepare() { events.push("prepared"); },
          async accepted() { assert.fail("The paused draft must not start"); },
          settled() {},
        }), error => error === stopBeforeSend);
      assert.deepEqual(events, ["prepared", "beforeStart"]);
      assert.equal(activeRunSummary().total, 0);
      continue;
    }
    const discussionThread = outcome.startsWith("quota") ? {
      id: outcome === "quota-resume" ? discussionThreadId : undefined,
      accepted: (threadId: string) => { discussionThreadId = threadId; },
    } : undefined;
    const control = Promise.withResolvers<AgentControl>();
    let imageDirectoryReads = 0;
    const reply = runtime.replyToTask("profile", folder, { model: "selected", effort: "low" }, "Prompt", [],
      () => {}, async () => ({ ok: true }), async () => { imageDirectoryReads++; return folder; }, 1024, async (report: TokenUsageReport) => {
        if (outcome === "storage-failed") throw new Error("Usage storage denied");
        reports.push(report);
      }, control.resolve, undefined, undefined, undefined, undefined, false, false, false, undefined, discussionThread);
    if (outcome.startsWith("stop-")) {
      const [answer] = await Promise.all([reply, control.promise.then(agent => agent.interrupt())]);
      if (outcome === "stop-active") {
        assert.equal(answer.interrupted, true, outcome);
      } else {
        assert.equal(answer.text, "Reply won the race", outcome);
      }
      assert.equal(activeRunSummary().total, 0, outcome);
      continue;
    }
    if (["failed", "closed"].includes(outcome)) {
      await assert.rejects(reply, /Provider failed|process closed/);
    } else if (outcome === "quota-failed" || outcome === "quota-interrupted") {
      await assert.rejects(reply, CodexQuotaExceeded);
      assert.match(discussionThreadId ?? "", codexThreadPattern);
    } else {
      const answer = await reply;
      assert.equal(answer.text, "Reply");
      assert.equal(answer.usage?.used, outcome === "unknown" ? undefined : 120);
      assert.deepEqual(Array.from(answer.attachmentSources, (source: { name: string }) => source.name),
        outcome === "ok" ? ["generated-1.png"] : []);
    }
    assert.equal(imageDirectoryReads, outcome === "ok" ? 1 : 0);
    assert.equal(activeRunSummary().total, 0);
    assert.ok(counts.includes(1));
    if (outcome === "storage-failed") continue;
    const report = reports.at(-1)!;
    assert.equal(new Set(reports.map(report => report.id)).size, 1);
    const rootId = outcome.startsWith("quota") ? discussionThreadId : "root";
    const root = report.records.find(record => record.threadId === rootId)!;
    assert.equal(root.model, "actual");
    assert.equal(root.totalTokens, outcome === "unknown" ? null : 120);
    assert.equal(root.incomplete, outcome !== "ok" && outcome !== "quota-resume");
    if (!["closed", "quota-failed", "quota-interrupted"].includes(outcome)) {
      const child = report.records.find(record => record.threadId === "child")!;
      assert.equal(child.model, "child-model");
      assert.equal(child.incomplete, outcome === "unknown");
    }
  }
});
