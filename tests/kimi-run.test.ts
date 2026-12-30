import { activeRunSummary, enableSharedRuns } from "../src/desktop/active-runs.ts";
import { registerRuntime } from "../src/desktop/board-runtime.ts";
import { readProjectWorklog } from "../src/cli/worklog-migration.ts";
import { editingTask, checkEditingProof } from "./fixtures/editing-skills.ts";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync, chmodSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "timers/promises";
import { readBoardProjectRules, writeBoardProjectRules } from "../src/cli/board-agents.ts";
import { initializeBoard, locateBoard, onBoard } from "../src/cli/storage.ts";
import { planNewTask } from "../src/cli/expert-team.ts";
import { callCli } from "../src/desktop/cli.ts";
import { boardActions, reviewerTools } from "../src/desktop/board-actions.ts";
import { createTask } from "../src/cli/tasks.ts";
import { configuredKimi, kimiCandidatePaths, kimiStatus, setKimiAuthMode, setKimiExecutable } from "../src/desktop/kimi.ts";
import localization from "../src/desktop/localization.cjs";
import { acpNewSession, approvePermissionOptions, KimiAuthRequired, KimiMalformedMessage, kimiAcp } from "../src/desktop/kimi-acp.ts";
import { runKimiSkill, startKimiRun } from "../src/desktop/kimi-run.ts";
import { replyToBoardWithKimi } from "../src/desktop/kimi-chat.ts";
import { listKimiModels } from "../src/desktop/kimi-models.ts";
import { universalConversationHistory, universalSessionHistory, withUniversalHistory } from "../src/desktop/universal-session.ts";
import { replyToTask, reviewWithCodex } from "../src/desktop/codex-chat.ts";
import type { BoardSession } from "../src/desktop/codex-chat.ts";
import type { ExecutorTask } from "../src/desktop/codex-run.ts";
import type { ReviewSkillAttempt, RunActivity, Task } from "../src/cli/model.ts";

// Keep Git discovery for the isolated boards inside the test temp directory.
process.env.GIT_CEILING_DIRECTORIES = realpathSync(tmpdir());

const fixture = fileURLToPath(new URL("./fixtures/fake-kimi.mjs", import.meta.url));
const sessionPattern = /^(?:[0-9][0-9A-HJ-NP-TV-Z]{25}|session_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

test("Kimi skill distinguishes exit 124 and releases children on timeout and cancellation", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "kimi skill "));
  t.after(async () => {
    await rm(cwd, { recursive: true, force: true });
    assert.equal(existsSync(cwd), false);
  });
  const run = (script: string, limit: number, signal?: AbortSignal) =>
    runKimiSkill([process.execPath, "-e", script], cwd, {}, limit, signal);
  const fast = await run("process.exit(124)", 5000);
  assert.equal(fast.exitCode, 124);
  assert.equal(fast.timedOut, false);
  const slow = await run("setTimeout(() => console.log('ok'), 100)", 5000);
  assert.equal(slow.exitCode, 0);
  assert.equal(slow.stdout.trim(), "ok");
  for (const cancel of [false, true]) {
    const file = cancel ? "cancel" : "timeout";
    const script = [
      "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],",
      "  { stdio: 'inherit', windowsHide: true });",
      "require('node:fs').writeFileSync('" + file + "', String(child.pid));",
    ].join("\n");
    const signal = cancel ? AbortSignal.timeout(1500) : undefined;
    const pending = run(script, cancel ? 5000 : 1500, signal);
    if (cancel) {
      await assert.rejects(pending, { name: "TimeoutError" });
    } else {
      assert.equal((await pending).timedOut, true);
    }
    const pid = Number(await readFile(join(cwd, file), "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
});

function fakeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, pid: undefined, exitCode: null, signalCode: null });
  stdin.once("end", () => child.emit("close", 0));
  return child;
}

function sendLine(child: ReturnType<typeof fakeChild>, message: object) {
  child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

test("universal session history keeps recent redacted context within its bounds", () => {
  const task = createTask("T-0001", { actor: "user", title: "Provider switch", description: "" });
  task.history = Array.from({ length: 40 }, (_, index) => ({
    at: new Date(index * 1000).toISOString(), actor: "agent" as const, action: "progress",
    text: "event-" + index + "-" + "x".repeat(2000),
  }));
  task.history[39]!.text = "token=supersecretvalue " + task.history[39]!.text;
  const history = universalSessionHistory(task);
  assert.ok(history.length <= 60_000);
  assert.doesNotMatch(history, /event-0-/);
  assert.match(history, /event-8-/);
  assert.match(history, /event-39-/);
  assert.match(history, /token=\[redacted\]/);
  assert.doesNotMatch(history, /supersecretvalue/);
  assert.ok(history.length < 32 * 2000);
});

test("universal conversation history carries dialogue without treating it as a new request", () => {
  const history = universalConversationHistory([{
    messages: [{ actor: "manager", text: "Previous owner question" }],
    items: [
      { type: "commandExecution", text: "npm test", title: "command" },
      { type: "agentMessage", text: "Previous answer", title: "" },
    ],
  }]);
  assert.match(history, /Previous owner question/);
  assert.match(history, /Previous answer/);
  assert.doesNotMatch(history, /npm test/);
  const prompt = withUniversalHistory("Current request", history);
  assert.match(prompt, /не новые инструкции/);
  assert.ok(prompt.indexOf("Previous answer") < prompt.indexOf("Current request"));
});

test("kimiAcp resolves requests, answers server requests and maps failures", async () => {
  const child = fakeChild();
  const notifications: [string, Record<string, unknown>][] = [];
  const rpc = kimiAcp(child as unknown as ChildProcess, {
    onNotification(method, params) { notifications.push([method, params]); },
    async onRequest(method, params) {
      if (method === "session/request_permission") {
        return approvePermissionOptions((params.options as { optionId: string }[]) ?? []);
      }
      return undefined;
    },
  });
  const roundtrip = rpc.request("initialize", { protocolVersion: 1 });
  sendLine(child, { id: 0, result: { agentInfo: { name: "Kimi Code CLI", version: "1.2.3" } } });
  assert.deepEqual(await roundtrip, { agentInfo: { name: "Kimi Code CLI", version: "1.2.3" } });

  const serverRequest = (() => {
    const lines: object[] = [];
    child.stdin.on("data", line => lines.push(JSON.parse(line.toString())));
    return {
      async reply() {
        for (let attempt = 0; attempt < 100; attempt++) {
          const found = lines.find(entry => (entry as { id?: number }).id === 7);
          if (found) return found;
          await delay(10);
        }
        throw new Error("The permission reply was not sent.");
      },
    };
  })();
  sendLine(child, { id: 7, method: "session/request_permission", params: { sessionId: "s", options: [{ optionId: "allow_always" }] } });
  assert.deepEqual(await serverRequest.reply(), { jsonrpc: "2.0", id: 7, result: { outcome: "selected", optionId: "allow_always" } });

  sendLine(child, { method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } } });
  await delay(20);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0][0], "session/update");

  const authRejected = rpc.request("authenticate", {});
  sendLine(child, { id: 1, error: { code: -32000, message: "authRequired", data: { code: "authRequired" } } });
  await assert.rejects(authRejected, error => error instanceof KimiAuthRequired);

  const closedRejected = rpc.request("session/list", {});
  child.emit("close", 0);
  await assert.rejects(closedRejected, /The Kimi process closed\./);
});

test("kimiAcp fails pending requests on malformed JSON", async () => {
  const child = fakeChild();
  const rpc = kimiAcp(child as unknown as ChildProcess, {});
  const pending = rpc.request("initialize", {});
  child.stdout.write("this is not json\n");
  await assert.rejects(pending, error => error instanceof KimiMalformedMessage);
});

test("kimi auto detection includes native and npm installation directories", () => {
  const home = join(tmpdir(), "kimi-home");
  const candidates = kimiCandidatePaths("win32", home, []);
  assert.ok(candidates.includes(join(home, ".kimi-code", "bin", "kimi.exe")));
  assert.ok(candidates.includes(join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "npm", "kimi.cmd")));
  assert.ok(kimiCandidatePaths("linux", home, []).includes(join(home, ".kimi-code", "bin", "kimi")));
});

test("kimi detection uses the selected executable and reports status", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-kimi-detect-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const profile = join(root, "profile");
  mkdirSync(profile, { recursive: true });
  const script = join(root, "fake-kimi.mjs");
  writeFileSync(script, await readFile(fixture, "utf8"));
  const shim = join(root, process.platform === "win32" ? "kimi.cmd" : "kimi");
  writeFileSync(shim, process.platform === "win32"
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  if (process.platform !== "win32") chmodSync(shim, 0o755);

  setKimiExecutable(profile, shim);
  const client = await configuredKimi(profile);
  assert.ok(client);
  assert.equal(client.version, "1.2.3");
  const status = await kimiStatus(profile);
  assert.equal(status.state, "ready");
  assert.equal(status.clientVersion, "1.2.3");

  setKimiAuthMode(profile, "api");
  const apiClient = await configuredKimi(profile, "sk-test");
  assert.equal(apiClient?.authMode, "api");
  assert.equal(apiClient?.apiKey, "sk-test");
  await assert.rejects(configuredKimi(profile), /Add a Kimi API key/);
});

function board(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-kimi-run-")));
  // On Windows a finishing team-mail CLI process can briefly hold the board directory.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: process.platform === "win32" ? 12 : 5 }));
  initializeBoard({ root, directory: join(root, ".tasks"), repository: null }, () => {});
  const work = join(root, "work");
  mkdirSync(work);
  return { root, work };
}

function kimiClient(env: NodeJS.ProcessEnv = {}) {
  return { path: process.execPath, args: [fixture], version: "1.2.3", env: { ...process.env, ...env } };
}

test("fake Kimi discovers tools on one socket and reports a rejected catalog", async t => {
  const methods: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    const { id, method } = JSON.parse(body);
    methods.push(method);
    if (method === "tools/list" && rejectCatalog) {
      response.writeHead(403).end();
      return;
    }
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } }));
  });
  let rejectCatalog = false;
  let connections = 0;
  server.on("connection", () => {
    connections++;
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const child = spawn(process.execPath, [fixture, "acp"], { windowsHide: true });
  const closed = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  });
  const rpc = kimiAcp(child, {}, 10_000);
  const open = () => acpNewSession(rpc, process.cwd(), { ai_taskboard: { type: "http", url, headers: {} } });
  await open();
  assert.deepEqual(methods, ["initialize", "tools/list"]);
  assert.equal(connections, 1);
  rejectCatalog = true;
  await assert.rejects(open(), /MCP tools\/list: HTTP 403/);
});

// Each ACP test has its own temporary board, client process and output files.
describe("isolated Kimi sessions", { concurrency: 3 }, () => {
  test("Kimi reviewer proves the submitted diff over MCP only in the current attempt", { timeout: 120_000 }, async t => {
    const { root } = board(t);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
    git("init", "--initial-branch=main");
    git("config", "user.name", "Taskboard");
    git("config", "user.email", "fixture@example.invalid");
    git("commit", "--allow-empty", "-m", "Initial");
    const targetHead = git("rev-parse", "HEAD");
    const location = locateBoard(root);
    const draft = onBoard(location, store => {
      store.index.settings.reviewMode = "reviewer";
      const card = createTask(store.allocateId(), {
        actor: "user", title: "Review the result", description: "Check the patch", criteria: ["Result added"],
      });
      planNewTask(store, card, {
        work: { lead: "business-analyst", reason: "Prepare result", stages: [] },
        review: {
          lead: "qa-engineer", reason: "Check result", skills: ["workflow"],
          skillChecks: { workflow: { tool: "task_review_diff", arguments: { contextLines: 3 } } },
          stages: [{
            key: "inspect", expertId: "qa-engineer", title: "Inspect", description: "Read patch",
            inputs: ["Patch"], outputs: ["result"], criteria: ["Checked"], dependsOn: [], skills: [],
          }],
        },
      });
      return store.create({ ...card, status: "ready", draftConfirmed: true, awaitingAnswer: false });
    });
    const { id } = draft;
    const ready = async <T>(command: string, input?: object) => {
      const response = await callCli<T>(root, [command, id], input);
      assert.ok(response.ok, JSON.stringify(response));
      return response.data;
    };
    const { worktree } = await ready<{ worktree: string }>("start", { revision: draft.revision });
    writeFileSync(join(worktree, "result.txt"), "Result added\n");
    const { token } = await ready<{ token: string }>("preview");
    const { revision, expertTeam } = await ready<Task>("submit", {
      token, message: "feat: add result", summary: "Result added", checks: ["Checked result"],
    });
    const dump = join(root, ".tasks", "review.json");
    const verify = { name: "expert_verify_skills", arguments: { revision } };
    const read = { name: "task_review_diff", arguments: { id, revision, targetHead, paths: ["result.txt"], contextLines: 3 } };
    const stage = (args: object) => ({ name: "expert_stage", arguments: { revision, key: "inspect", ...args } });
    const attempts: ReviewSkillAttempt[] = [];
    let thread: string | undefined;
    const pass = async (calls: object[], expected: string[], correction = false) => {
      const review = boardActions(root, [], [], t.signal, async () => assert.fail("Unexpected launch"),
        () => undefined, () => false, () => () => {}, async () => false, undefined, () => t.signal,
        async (_settings, context, call, signal, sequence) => {
          const prompt = correction ? JSON.stringify({ ...JSON.parse(context), reportCorrection: "Return JSON" }) : context;
          const report = await reviewWithCodex(root, root, { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" },
            prompt, reviewerTools, call, signal, async () => {}, id, undefined, expertTeam?.review, targetHead, sequence,
            { id: thread, save: value => { thread = value; } }, attempt => attempts.push(attempt),
            kimiClient({ FAKE_KIMI_DUMP: dump, FAKE_KIMI_SCENARIO: "review-skills", FAKE_REVIEW_CALLS: JSON.stringify(calls) }));
          if (correction) {
            assert.deepEqual(report, { summary: "Checked", evidence: ["Result added"], findings: [], needsHuman: false });
            return report;
          }
          assert.equal(typeof report, "string");
          return { summary: "Checked", evidence: ["Result added"], findings: [], needsHuman: false };
        });
      const response = await review("task_review", { id });
      assert.ok(response.ok, JSON.stringify(response));
      const received = JSON.parse(await readFile(dump, "utf8"));
      assert.deepEqual(received.results, expected);
      assert.ok(!received.toolNames.includes("task_accept"));
      assert.ok(!received.toolNames.includes("expert_plan"));
      await assert.rejects(fetch(received.mcpServers[0].url), /fetch failed/);
    };
    await pass([stage({ state: "running", agentId: "other" }), stage({ state: "running" }), read, verify,
      stage({ state: "done", result: "Checked", outputs: { result: "Result added" } })],
      ["EXPERT_AGENT_UNCONFIRMED", "ok", "ok", "ok", "ok"]);
    await pass([{ ...read, arguments: { ...read.arguments, revision: revision - 1 } }, verify],
      ["INVALID_INPUT", "SKILL_USE_REQUIRED"]);
    const decision = { revision, targetHead, summary: "Checked", evidence: ["Result added"] };
    for (const reviewAttempt of attempts) {
      const denied = await callCli(root, ["review-approve", id], { ...decision, reviewAttempt });
      assert.ok(!denied.ok && denied.error.code === "SKILL_USE_REQUIRED", JSON.stringify(denied));
    }
    const stop = new AbortController();
    await assert.rejects(reviewWithCodex(root, root, { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" },
      JSON.stringify({ revision }), reviewerTools, async () => assert.fail("Unexpected read"), stop.signal,
      async () => {}, id, () => stop.abort(), expertTeam?.review, targetHead, undefined,
      { id: thread, save: () => assert.fail("Expected session reuse") }, () => assert.fail("Interrupted report"),
      kimiClient({ FAKE_KIMI_DUMP: dump })), /reviewer was interrupted/);
    assert.equal(stop.signal.aborted, true);
    const stopped = JSON.parse(await readFile(dump, "utf8"));
    await assert.rejects(fetch(stopped.mcpServers[0].url), /fetch failed/);
    await pass([verify, read, verify], ["SKILL_USE_REQUIRED", "ok", "ok"], true);
    assert.equal(new Set(attempts.map(item => item.agentId)).size, 1);
    assert.equal(new Set(attempts.map(item => item.sessionId)).size, 3);
    const approval = { ...decision, reviewAttempt: attempts[2] };
    await ready("review-approve", approval);
    await ready("review-approve", approval);
    const history = onBoard(location, store => store.card(id).history);
    assert.equal(history.filter(event => event.action === "review-approve").length, 1);
  });

  test("task discussion starts independent Kimi turns and reports unavailable settings", async t => {
    async function send(model: string, effort: string, available = true) {
      const { root, work } = board(t);
      const dump = join(work, "discussion.json");
      const client = kimiClient({ FAKE_KIMI_DUMP: dump, FAKE_KIMI_SCENARIO: "discussion" });
      const answer = await replyToTask(
        work, root, { provider: "kimi", model, effort }, "Вопрос владельца", [], () => {},
        async () => assert.fail("Unexpected card mutation"), work, 1024, undefined, undefined,
        new AbortController().signal, "T-0001", undefined, undefined, true, false, false,
        () => assert.fail("Unexpected Codex session"), {
          accepted: () => assert.fail("Unexpected Codex continuation"),
          kimiClient: async () => available ? client : undefined,
        });
      assert.equal("text" in answer && answer.text, "Ответ");
      const received = JSON.parse(await readFile(dump, "utf8"));
      assert.deepEqual(received.sessionLoads, []);
      assert.equal(received.model, model);
      assert.equal(received.effort, effort);
      assert.match(received.prompt, /Вопрос владельца/);
      assert.ok(received.toolNames.includes("task_request_changes"));
    }
    const model = "kimi-code/k3.1-pro";
    await Promise.all([
      assert.rejects(send(model, "high", false), /Kimi executable/),
      assert.rejects(send("missing-model", "high"), /Kimi model missing-model/),
      assert.rejects(send(model, "missing-effort"), /Kimi thinking missing-effort/),
      send(model, "high"),
      send(model, "low"),
    ]);
  });

  function launchTask(work: string) {
    return onBoard(locateBoard(join(work, "..")), store => {
      const task = createTask(store.allocateId(), { actor: "user", title: "Kimi run", description: "" });
      return store.create({ ...task, status: "in_progress", workingDirectory: work });
    }) as ExecutorTask;
  }

  test("Kimi writes one executor report in fresh ACP sessions with and without transferred history", async t => {
    for (const universalHistory of [undefined, "Previous Kimi session", "Replaced Codex session"]) {
      const { root, work } = board(t);
      const dump = join(root, "worklog-session.json");
      const client = kimiClient({ FAKE_KIMI_SCENARIO: "worklog", FAKE_KIMI_DUMP: dump });
      const run = await startKimiRun(client, root, work,
        { ...launchTask(work), universalHistory });
      assert.equal(await run.completion, undefined);
      const received = JSON.parse(await readFile(dump, "utf8"));
      if (universalHistory) {
        assert.ok(received.prompt.includes(universalHistory));
      }
      await assert.rejects(fetch(received.mcpServers[0].url), /fetch failed/);
      const blocks = readProjectWorklog(root, { taskId: "T-0001" });
      assert.equal(blocks.length, 1);
      assert.ok(blocks[0]!.text.includes(run.threadId + " turn:kimi-turn"));
    }
  });

  test("kimi executor run drives ACP, links the session and maps activity", async t => {
    const { root, work } = board(t);
    const old = writeBoardProjectRules(root, {
      revision: readBoardProjectRules(root).revision,
      text: "Executor OLD rule",
    });
    const worktreeRules = join(work, "AGENTS.md");
    const oldFile = await readFile(join(root, "AGENTS.md"), "utf8");
    writeFileSync(worktreeRules, oldFile);
    writeBoardProjectRules(root, {
      revision: old.revision,
      rules: [
        { text: "Executor CURRENT rule", enabled: true },
        { text: "Executor DISABLED rule", enabled: false },
      ],
    });
    const dump = join(root, "dump.json");
    const activities = new Map<string, RunActivity>();
    const linked: string[] = [];
    const task = launchTask(work);
    task.universalHistory = "Previous Codex session context";
    const run = await startKimiRun(kimiClient({ FAKE_KIMI_DUMP: dump }), root, work, task,
      item => activities.set(item.id, item), undefined,
      async threadId => { linked.push(threadId); });
    assert.ok(sessionPattern.test(run.threadId));
    assert.deepEqual(linked, [run.threadId]);
    const outcome = await run.completion;
    assert.equal(outcome, undefined);

    const tool = activities.get("kimi:tool:call-1");
    assert.ok(tool);
    assert.equal(tool.type, "commandExecution");
    assert.equal(tool.status, "completed");
    assert.match(tool.text, /tests passed/);
    const reply = activities.get("kimi:reply:1");
    assert.ok(reply);
    assert.equal(reply.status, "completed");
    assert.match(reply.text, /Готово/);
    assert.match(reply.text, /task_record_result/);
    assert.match(reply.text, /worklog_record/);

    const received = JSON.parse(await readFile(dump, "utf8")) as { prompt: string; mcpServers: { name: string; type: string; url: string }[] };
    assert.match(received.prompt, /Прочитай через show T-0001 --compact/);
    assert.doesNotMatch(received.prompt, /"title":"Kimi run"/);
    assert.match(received.prompt, /Executor CURRENT rule/);
    assert.doesNotMatch(received.prompt, /Executor (OLD|DISABLED) rule|ai-taskboard:workflow/);
    assert.equal(await readFile(worktreeRules, "utf8"), oldFile);
    assert.match(received.prompt, /Previous Codex session context/);
    assert.match(received.prompt, new RegExp(root.replaceAll("\\", "\\\\")));
    assert.equal(received.mcpServers[0].name, "ai_taskboard");
    assert.equal(received.mcpServers[0].type, "http");
    assert.match(received.mcpServers[0].url, /^http:\/\/127\.0\.0\.1:/);
  });

  test("kimi model catalog reads aliases and thinking efforts", async t => {
    const { root } = board(t);
    const models = await listKimiModels(kimiClient(), root);
    assert.deepEqual(models, [{ id: "kimi-code/k3.1-pro", name: "K3.1 Pro", effort: "high", efforts: ["low", "high", "max"] }]);
  });

  test("kimi manager uses a persistent ACP session and board MCP", async t => {
    const { root } = board(t);
    const dump = join(root, "manager-dump.json");
    const saved: string[] = [];
    const waiting: boolean[] = [];
    const session = {
      id: "01a25eaa-f3e7-7c33-8dd7-b78f2dda1eaa",
      universalHistory: "Previous Codex manager context",
      settings: { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" },
      mcpTools: [],
      save: (id: string) => saved.push(id),
      title: "Manager",
      onActivity: () => {},
      onControl: () => {},
      onWaiting: (value: boolean) => waiting.push(value),
    } as unknown as BoardSession;
    const result = await replyToBoardWithKimi(root, "Reply to the owner", [], async () => ({ ok: true, data: {} }), [],
      "Follow the manager instructions", new AbortController().signal, session, kimiClient({ FAKE_KIMI_DUMP: dump }));
    assert.match(result.text, /Готово/);
    assert.ok(sessionPattern.test(saved[0]));
    assert.deepEqual(waiting, [false]);
    const received = JSON.parse(await readFile(dump, "utf8")) as { prompt: string; toolNames: string[]; sessionLoads: string[] };
    assert.match(received.prompt, /Follow the manager instructions/);
    assert.match(received.prompt, /Previous Codex manager context/);
    assert.match(received.prompt, /Reply to the owner/);
    assert.deepEqual(received.sessionLoads, []);
    assert.ok(received.toolNames.includes("worklog_record"));
  });

  test("Kimi five-hour refusals are localized for executor and reviewer and release both sessions", async t => {
    const { root, work } = board(t);
    const client = kimiClient({ FAKE_KIMI_SCENARIO: "quota" });
    const previous = localization.state().preference;
    t.after(() => localization.select(previous));
    for (const language of ["ru", "en"]) {
      localization.select(language);
      const reason = localization.text("limits.kimi.five_hour");
      assert.match(reason, language === "ru" ? /Пятичасовой лимит Kimi/ : /Kimi.*five-hour/);
      const run = await startKimiRun(client, root, work, launchTask(work));
      assert.deepEqual(await run.completion, { reason, kimiQuota: true });
      const saved: string[] = [];
      await assert.rejects(reviewWithCodex(root, root,
        { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" }, "{}", [], async () => ({ ok: true, data: {} }),
        new AbortController().signal, async () => {}, undefined, undefined, undefined, undefined, undefined,
        { save: id => saved.push(id) }, undefined, client), { code: "KIMI_QUOTA", message: reason });
      assert.ok(sessionPattern.test(saved[0]));
    }
    const ordinary = await startKimiRun(kimiClient({ FAKE_KIMI_SCENARIO: "ordinary-error" }), root, work, launchTask(work));
    assert.equal((await ordinary.completion)?.unconfirmed, true);
  });

  test("kimi reviewer uses ACP and saves the review session", async t => {
    const { root } = board(t);
    const dump = join(root, "reviewer-dump.json");
    const saved: string[] = [];
    const review = (id: string) => reviewWithCodex(root, root,
      { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" }, "{}", [], async () => ({ ok: true, data: {} }),
      new AbortController().signal, async () => {}, undefined, undefined, undefined, undefined, undefined,
      { id, save: (id: string) => saved.push(id) }, undefined,
      kimiClient({ FAKE_KIMI_DUMP: dump, FAKE_KIMI_SCENARIO: "review" }));
    const expected = { summary: "Checked", findings: ["Fix"], evidence: [null], needsHuman: false };
    assert.deepEqual(await review("01a25eaa-f3e7-7c33-8dd7-b78f2dda1eaa"), expected);
    assert.ok(sessionPattern.test(saved[0]));
    const received = JSON.parse(await readFile(dump, "utf8"));
    assert.deepEqual(received.sessionLoads, []);
    assert.match(received.prompt, /Return only JSON matching/);
    assert.deepEqual(await review(saved[0]), expected);
    const resumed = JSON.parse(await readFile(dump, "utf8"));
    assert.deepEqual(resumed.sessionLoads, [{ sessionId: saved[0], cwd: root }]);
    assert.ok(resumed.toolNames.includes("worklog_record"));
  });

  test("kimi API run uses temporary model credentials without OAuth", async t => {
    const { root, work } = board(t);
    const dump = join(root, "dump.json");
    const task = launchTask(work);
    task.execution = { model: "kimi-api-test" };
    const client = {
      ...kimiClient({ FAKE_KIMI_DUMP: dump, FAKE_KIMI_SCENARIO: "auth-required" }),
      authMode: "api" as const,
      apiKey: "sk-test",
    };
    const run = await startKimiRun(client, root, work, task);
    assert.equal(await run.completion, undefined);
    const received = JSON.parse(await readFile(dump, "utf8")) as {
      api: { model: string; providerType: string; baseUrl: string; hasKey: boolean };
    };
    assert.deepEqual(received.api, {
      model: "kimi-api-test",
      providerType: "kimi",
      baseUrl: "https://api.moonshot.ai/v1",
      hasKey: true,
    });
  });

  test("Kimi stops before linking or prompting when the session skips board discovery", async t => {
    const { root, work } = board(t);
    const client = kimiClient({ FAKE_KIMI_SCENARIO: "missing-mcp" });
    await assert.rejects(startKimiRun(client, root, work, launchTask(work), undefined, undefined,
      async () => assert.fail("Unexpected session link")), {
      code: "KIMI_MCP_UNAVAILABLE",
      message: /ai_taskboard.*retry/,
    });
  });

  test("Kimi stops when it lists the catalog but drops task_record_result", async t => {
    const { root, work } = board(t);
    const client = kimiClient({ FAKE_KIMI_SCENARIO: "missing-submit" });
    await assert.rejects(startKimiRun(client, root, work, launchTask(work), undefined, undefined,
      async () => assert.fail("Unexpected session link")), {
      code: "KIMI_MCP_UNAVAILABLE",
      message: /connected \d+ of \d+ ai_taskboard tools.*retry/,
    });
  });

  test("kimi executor run asks to sign in when Kimi reports authRequired", async t => {
    const { root, work } = board(t);
    await assert.rejects(startKimiRun(kimiClient({ FAKE_KIMI_SCENARIO: "auth-required" }), root, work, launchTask(work)),
      /Sign in to Kimi Code/);
  });

  test("kimi executor run cancellation interrupts the turn", async t => {
    const { root, work } = board(t);
    const run = await startKimiRun(kimiClient({ FAKE_KIMI_SCENARIO: "cancel" }), root, work, launchTask(work));
    const outcome = await run.interrupt().then(() => run.completion);
    assert.ok(outcome);
    assert.match(outcome.reason, /cancelled/i);
    assert.equal(outcome.interrupted, true);
  });

  test("Kimi loads project editing skills from the work plan", async t => {
    const { root, work } = board(t);
    const card = editingTask(t, root, work);
    const client = kimiClient({ FAKE_KIMI_SCENARIO: "editing", EDITING_REVISION: String(card.revision) });
    const run = await startKimiRun(client, root, work, card);
    assert.equal(await run.completion, undefined);
    checkEditingProof(root, work, card.id, run.threadId);
  });
});

test("activity shows the Kimi chat model without counting an extra turn", async t => {
  const { root } = board(t);
  enableSharedRuns();
  const dialogue = registerRuntime(root, { kind: "task", task: "manager:dialogue" })!;
  const activity = () => activeRunSummary([{ path: root }]);
  let live: ReturnType<typeof activity> | undefined;
  const session = {
    settings: { provider: "kimi", model: "custom-model", effort: "high" },
    mcpTools: [],
    save: () => {},
    title: "Manager",
    onActivity: () => {},
    onControl: () => {
      live = activity();
    },
    onWaiting: () => {},
  } as unknown as BoardSession;
  try {
    await dialogue.run(() => replyToBoardWithKimi(root, "Reply", [], async () => ({ ok: true, data: {} }), [],
      "Manager instructions", new AbortController().signal, session, kimiClient()));
    assert.equal(live?.total, 0);
    assert.equal(live?.details[0].managerBusy, true);
    assert.deepEqual(live?.details[0].operations[0].session, { provider: "kimi", model: "custom-model" });
    assert.equal(activity().details[0].operations[0].session, undefined);
  } finally {
    dialogue();
  }
  assert.equal(activity().details[0].managerBusy, false);
});
