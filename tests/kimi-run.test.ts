import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync, chmodSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "timers/promises";
import { readBoardProjectRules, writeBoardProjectRules } from "../src/cli/board-agents.ts";
import { initializeBoard } from "../src/cli/storage.ts";
import { createTask } from "../src/cli/tasks.ts";
import { configuredKimi, kimiStatus, setKimiExecutable } from "../src/desktop/kimi.ts";
import { approvePermissionOptions, KimiAuthRequired, KimiMalformedMessage, kimiAcp } from "../src/desktop/kimi-acp.ts";
import { startKimiRun } from "../src/desktop/kimi-run.ts";
import type { ExecutorTask } from "../src/desktop/codex-run.ts";
import type { RunActivity } from "../src/cli/model.ts";

const fixture = fileURLToPath(new URL("./fixtures/fake-kimi.mjs", import.meta.url));
const sessionPattern = /^[0-9][0-9A-HJ-NP-TV-Z]{25}$/;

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

  setKimiExecutable(profile);
  const auto = await kimiStatus(profile);
  assert.equal(auto.state, "unavailable");
});

function board(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-kimi-run-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  initializeBoard({ root, directory: join(root, ".tasks"), repository: null }, () => {});
  const work = join(root, "work");
  mkdirSync(work);
  return { root, work };
}

function kimiClient(env: NodeJS.ProcessEnv = {}) {
  return { path: process.execPath, args: [fixture], version: "1.2.3", env: { ...process.env, ...env } };
}

function launchTask(work: string) {
  return { ...createTask("T-0001", { title: "Kimi run", description: "" }), workingDirectory: work } as unknown as ExecutorTask;
}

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
  const run = await startKimiRun(kimiClient({ FAKE_KIMI_DUMP: dump }), root, work, launchTask(work),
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
  assert.match(received.prompt, /T-0001/);
  assert.match(received.prompt, /Executor CURRENT rule/);
  assert.doesNotMatch(received.prompt, /Executor (OLD|DISABLED) rule|ai-taskboard:workflow/);
  assert.equal(await readFile(worktreeRules, "utf8"), oldFile);
  assert.match(received.prompt, new RegExp(root.replaceAll("\\", "\\\\")));
  assert.equal(received.mcpServers[0].name, "ai_taskboard");
  assert.equal(received.mcpServers[0].type, "http");
  assert.match(received.mcpServers[0].url, /^http:\/\/127\.0\.0\.1:/);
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
