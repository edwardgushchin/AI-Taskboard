import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunActivity } from "../src/cli/model.ts";
import { createTask, recordRunLog } from "../src/cli/tasks.ts";
import { runActivity, runLog } from "../src/desktop/run-activity.ts";

test("a reviewer tool keeps its turn, error status, arguments and result after completion", () => {
  const entries = new Map<string, RunActivity>();
  const item = {
    id: "diff",
    type: "mcpToolCall",
    server: "ai_taskboard",
    tool: "task_review_diff",
    arguments: { offset: 20 },
  };
  const started = runActivity(entries, "item/started", { item, turnId: "turn-1" }, undefined, true)!;
  entries.set(started.id, started);
  const result = { isError: true, content: [{ type: "text", text: "Diff page failed" }] };
  const completed = runActivity(entries, "item/completed", { item: { ...item, result } }, undefined, true)!;
  assert.equal(completed.providerTurnId, "turn-1");
  assert.equal(completed.status, "failed");
  assert.deepEqual(JSON.parse(completed.text), { server: item.server, tool: item.tool, arguments: item.arguments, result });
});

test("nonzero command exit codes remain visible as failures in collapsed activity groups", () => {
  const item = { id: "command", type: "commandExecution", command: "npm test", status: "completed", aggregatedOutput: "failed", exitCode: 1 };
  const failed = runActivity(new Map(), "item/completed", { item })!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.title, "npm test");
  assert.equal(failed.text, "failed\nExit code: 1");
  assert.equal(runActivity(new Map(), "item/completed", { item: { ...item, exitCode: 0 } })!.status, "completed");
});

test("repeated command snapshots render one exit code and keep streamed output", () => {
  const entries = new Map();
  const command = { id: "command", type: "commandExecution", command: "npm test" };
  const update = (method: string, params: Record<string, unknown>) => {
    const item = runActivity(entries, method, params)!;
    entries.set(item.id, item);
    return item;
  };
  update("item/started", { item: command });
  update("item/commandExecution/outputDelta", { itemId: command.id, delta: "Exit code: 42\nExample output" });
  const completed = { ...command, aggregatedOutput: "", exitCode: 42 };
  const expected = "Exit code: 42\nExample output\nExit code: 42";
  for (let poll = 0; poll < 3; poll++) {
    const item = update("item/completed", { item: completed });
    assert.equal(item.text, expected);
    assert.equal(item.status, "failed");
  }
  const replaced = { ...completed, aggregatedOutput: "Full output", exitCode: 0 };
  assert.equal(update("item/completed", { item: replaced }).text, "Full output\nExit code: 0");
  assert.equal(update("item/completed", { item: { ...replaced, aggregatedOutput: "" } }).status, "completed");
});

test("a complete command snapshot extends the streamed prefix without duplicating it", () => {
  const entries = new Map();
  const command = { id: "command", type: "commandExecution", command: "npm test" };
  const partial = runActivity(entries, "item/commandExecution/outputDelta", {
    itemId: command.id, delta: "first line\n",
  })!;
  entries.set(partial.id, partial);
  const result = runActivity(entries, "item/completed", {
    item: { ...command, aggregatedOutput: "first line\nsecond line", exitCode: 0 },
  })!;
  assert.equal(result.text, "first line\nsecond line\nExit code: 0");
  assert.equal(result.status, "completed");
});

test("agent message phases survive streaming updates and completion", () => {
  const entries = new Map();
  const started = runActivity(entries, "item/started", { item: { id: "answer", type: "agentMessage", phase: "final_answer" } })!;
  entries.set(started.id, started);
  const delta = runActivity(entries, "item/agentMessage/delta", { itemId: "answer", delta: "Done" })!;
  entries.set(delta.id, delta);
  const completed = runActivity(entries, "item/completed", { item: { id: "answer", type: "agentMessage", text: "Done" } })!;
  assert.equal(completed.phase, "final_answer");
  assert.equal(completed.text, "Done");
  assert.equal(completed.status, "completed");
});

test("streamed reasoning keeps new summary sections on separate lines", () => {
  const entries = new Map();
  const update = (method: string, params: object) => {
    const item = runActivity(entries, "item/reasoning/" + method, { itemId: "summary", ...params })!;
    entries.set(item.id, item);
    return item;
  };
  update("summaryTextDelta", { summaryIndex: 0, delta: "**Checking the board**" });
  update("summaryPartAdded", { summaryIndex: 1 });
  const next = update("summaryTextDelta", { summaryIndex: 1, delta: "**Preparing the answer**" });
  assert.equal(next.text, "**Checking the board**\n\n**Preparing the answer**");
});


test("bounded activity previews mark older omitted events", () => {
  const entries = new Map();
  const add = (id: string, type: string, text: string) =>
    entries.set(id, { id, type, title: "", text, status: "completed" });
  add("start", "commandExecution", "before");
  add("summary", "reasoning", "Provider summary");
  for (let index = 0; index < 6; index++) add("tool" + index, "dynamicToolCall", "x".repeat(200));
  add("final", "agentMessage", "Review outcome");
  assert.deepEqual(runLog(entries, 700).map(item => item.id), ["truncated", "tool4", "tool5", "final"]);
});

test("a late running snapshot adds output without changing a completed command's status", () => {
  const entries = new Map<string, RunActivity>();
  const completed = { id: "check", type: "commandExecution", command: "check", aggregatedOutput: "first", exitCode: 0 };
  const item = runActivity(entries, "item/completed", { item: completed }, undefined, true)!;
  entries.set(item.id, item);
  const late = { ...completed, status: "inProgress", aggregatedOutput: "second", exitCode: undefined };
  const merged = runActivity(entries, "item/started", { item: late }, undefined, true);
  assert.equal(merged?.status, "completed");
  assert.match(merged?.text ?? "", /first[\s\S]+second\nExit code: 0$/);
});

test("first event time survives deltas, completion and journal validation", () => {
  const entries = new Map();
  const at = "2026-11-14T21:59:00.000Z";
  const update = (method: string, params: Record<string, unknown>, time?: string) => {
    const item = runActivity(entries, method, params, time)!;
    entries.set(item.id, item);
    return item;
  };
  update("item/started", { item: { id: "message", type: "agentMessage" } }, at);
  assert.equal(update("item/agentMessage/delta", { itemId: "message", delta: "Part" }, "2026-11-14T22:00:00.000Z").at, at);
  const completed = update("item/completed", { item: { id: "message", type: "agentMessage", text: "Done" } }, "2026-11-14T22:01:00.000Z");
  assert.equal(completed.at, at);
  const task = createTask("T-0001", { actor: "user", title: "Timestamp" });
  const saved = JSON.parse(JSON.stringify(recordRunLog(task, { entries: [completed] })));
  assert.equal(saved.history.at(-1).run[0].at, at);
  const deltaFirst = runActivity(new Map(), "item/agentMessage/delta", { itemId: "delta-first", delta: "First" }, at)!;
  assert.equal(deltaFirst.at, at);
  const completedFirst = runActivity(new Map(), "item/completed", { item: { id: "complete-first", type: "agentMessage", text: "Only completion" } }, at)!;
  assert.equal(completedFirst.at, at);
  const legacy = { ...completed, at: undefined };
  assert.equal(recordRunLog(task, { entries: [legacy] }).history.at(-1)!.run![0]!.at, undefined);
  for (const invalid of [null, 123, "", "invalid"]) assert.throws(() => recordRunLog(task, {
    entries: [{ ...completed, at: invalid }],
  }), /valid item timestamp/);
});
