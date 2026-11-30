import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { RunActivity } from "../src/cli/model.ts";
import { readStageRunHistory, stageRunJournal } from "../src/desktop/stage-run-history.ts";

test("work and review keep all sessions and their event IDs in a new process", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-stage-history-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, ".tasks"));
  const id = "T-0001";
  const threadId = randomUUID();
  const expected: Record<"work" | "review", string[]> = { work: [], review: [] };
  for (const phase of ["work", "review"] as const) {
    for (let attempt = 0; attempt < 12; attempt++) {
      const stageSessionId = randomUUID();
      const journal = stageRunJournal(project, id, phase, stageSessionId);
      const item = {
        threadId,
        stageSessionId,
        id: "deliberately-reused",
        type: "commandExecution",
        title: "npm test",
        text: "",
        status: "inProgress",
        at: new Date(attempt * 1000).toISOString(),
      };
      journal.record(item);
      journal.record({ ...item, text: "All checks passed.", status: "completed" });
      expected[phase].push(stageSessionId);
      journal.close();
    }
  }
  const source = new URL("../src/desktop/stage-run-history.ts", import.meta.url).href;
  const reopened = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { readStageRunHistory } from ${JSON.stringify(source)};
    console.log(JSON.stringify(readStageRunHistory(process.argv[1], process.argv[2])));
  `, project, id], { encoding: "utf8" })) as ReturnType<typeof readStageRunHistory>;
  assert.deepEqual(reopened, readStageRunHistory(project, id));
  assert.deepEqual(readStageRunHistory(project, "T-0002"), { work: [], review: [] });
  for (const phase of ["work", "review"] as const) {
    assert.deepEqual(reopened[phase].map(item => item.stageSessionId), expected[phase]);
    assert.ok(reopened[phase].every(item =>
      item.threadId === threadId && item.id === "deliberately-reused" && item.status === "completed"));
  }
});

test("a specialist attempt follows its confirmed session across executor threads", () => {
  const source = readFileSync(new URL("../src/desktop/chat.js", import.meta.url), "utf8");
  const stageWork = runInNewContext(source + "\nstageWork", {
    IntersectionObserver: class {},
    frame: { project: "fixture" },
    api: {},
  });
  const oldThread = randomUUID();
  const newThread = randomUUID();
  const sessionId = randomUUID();
  const agentId = randomUUID();
  const time = (seconds: number) => new Date(seconds * 1000).toISOString();
  const run = { phase: "work", key: "verify", state: "running", sessionId, agentId, threadId: oldThread };
  const start = { expertName: "Desktop QA", stageTitle: "Verify the feed" };
  const stage = (seconds: number, binding: typeof run, expertStageStart?: typeof start) => ({
    action: "expert-stage",
    actor: "agent",
    at: time(seconds),
    expertStageRun: binding,
    expertStageStart,
  });
  const replacement = { action: "update", actor: "user", at: time(3), previousCodexThreadId: oldThread };
  const rebound = { ...run, threadId: newThread };
  const events = (binding: typeof run) => [
    stage(1, run, start),
    replacement,
    stage(4, binding),
    stage(6, { ...binding, state: "done" }),
  ];
  const item = (seconds: number, id: string, stageSessionId = sessionId): RunActivity => ({
    id, at: time(seconds), stageChild: true, stageSessionId,
    threadId: agentId, type: "agentMessage", title: "", text: id, status: "completed",
  });
  const before = item(2, "before");
  const after = item(5, "after");
  const track = (history: object[], items: RunActivity[]) => {
    const tracker = stageWork({
      id: "T-0001",
      codexThreadId: newThread,
      codexServiceThreads: [oldThread, newThread],
      history,
    });
    const groups: string[][] = [];
    tracker.onChange = (changes: Map<string, { items: Map<string, RunActivity> }>) => {
      for (const { items } of changes.values()) groups.push(Array.from(items.keys()));
    };
    tracker.update("work", items);
    return { attempts: tracker.attempts, groups };
  };

  const bridged = track(events(rebound), [before, after, after, item(7, "after-done")]);
  assert.equal(bridged.attempts.length, 1);
  assert.equal(bridged.attempts[0].start, start);
  assert.equal(bridged.attempts[0].finish.at, time(6));
  assert.deepEqual(bridged.groups, [["before", "after", "after-done"]]);

  const legacyReplacement = {
    action: "update", actor: "user", at: time(3), text: "Previous chat: `" + oldThread + "`",
  };
  const finishedAfterRebind = track([
    stage(1, run, start),
    legacyReplacement,
    stage(6, { ...rebound, state: "done" }),
  ], [before, after]);
  assert.equal(finishedAfterRebind.attempts.length, 1);
  assert.equal(finishedAfterRebind.attempts[0].finish.at, time(6));
  assert.deepEqual(finishedAfterRebind.groups, [["before", "after"]]);

  const interrupted = track([stage(1, run, start), replacement], [before, after]);
  assert.deepEqual(interrupted.groups, [["before", "after"]]);

  const retry = { ...rebound, sessionId: randomUUID() };
  const repeated = track(events(retry), [before, after, item(5, "new attempt", retry.sessionId)]);
  assert.equal(repeated.attempts.length, 2);
  assert.deepEqual(repeated.groups, [["before", "after"], ["new attempt"]]);

  const attemptItems = [
    { ...before, id: "prompt-1", type: "userMessage" },
    before,
    { ...after, id: "prompt-2", type: "userMessage" },
    after,
  ];
  const sameSession = [
    stage(1, run, start),
    stage(3, { ...run, state: "done" }),
    stage(4, run, start),
    stage(6, { ...run, state: "done" }),
  ];
  const assignment: RunActivity = {
    id: "retry-assignment",
    at: time(4),
    threadId: oldThread,
    stageSessionId: sessionId,
    type: "collabAgentToolCall",
    title: "followupTask",
    status: "completed",
    text: JSON.stringify({ tool: "followupTask", receiverThreadIds: [agentId], prompt: "Retry the verification" }),
  };
  attemptItems[2].text = "Retry the verification";
  for (const items of [
    attemptItems,
    attemptItems.map(item => ({ ...item, at: undefined })),
    attemptItems.map(item => item.type === "userMessage" ? { ...item, at: undefined } : item),
  ]) {
    assert.deepEqual(track(sameSession, [...items, assignment]).groups, [["prompt-1", "before"], ["prompt-2", "after"]]);
  }
  const clarification = { ...before, id: "clarification", type: "userMessage" };
  const reply = { ...before, id: "clarification-reply" };
  const undated = [...attemptItems.slice(0, 2), clarification, reply, ...attemptItems.slice(2)]
    .map(item => ({ ...item, at: undefined }));
  assert.deepEqual(track(sameSession, [...undated, assignment]).groups, [
    ["prompt-1", "before", "clarification", "clarification-reply"],
    ["prompt-2", "after"],
  ]);
  assert.deepEqual(track(sameSession, undated).groups, [undated.map(item => item.id)]);
});

test("the specialist journal keeps local notifications between provider records after reopening", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-stage-notice-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, ".tasks"));
  const task = "T-0001";
  const threadId = randomUUID();
  const journal = stageRunJournal(project, task, "work", randomUUID());
  const record = (id: string, type: string) => journal.record({
    id, type, title: "", text: id, threadId, status: type === "error" ? "failed" : "completed",
  });
  record("first", "agentMessage");
  record("notice", "error");
  record("second", "agentMessage");
  const ids = () => readStageRunHistory(project, task).work.map(item => item.id);
  assert.deepEqual(ids(), ["first", "notice", "second"]);
  journal.order(threadId, ["prompt", "first", "second"]);
  record("prompt", "userMessage");
  assert.deepEqual(ids(), ["prompt", "first", "notice", "second"]);
  journal.close();
  assert.deepEqual(ids(), ["prompt", "first", "notice", "second"]);
});

test("finishing the parent review refreshes the matching specialist log without new messages", () => {
  const source = readFileSync(new URL("../src/desktop/chat.js", import.meta.url), "utf8");
  const stageWork = runInNewContext(source + "\nstageWork", {
    IntersectionObserver: class {},
    frame: { project: "fixture" },
    api: {},
  });
  const at = (seconds: number) => new Date(seconds * 1000).toISOString();
  const sessionId = randomUUID();
  const agentId = randomUUID();
  const tracker = stageWork({
    id: "T-0001",
    history: [{
      action: "expert-stage",
      actor: "reviewer",
      at: at(3),
      expertStageRun: { phase: "review", key: "verify", state: "running", sessionId, agentId },
    }],
  });
  const updates: boolean[] = [];
  tracker.onChange = (changes: Map<string, { items: Map<string, RunActivity> }>) => {
    assert.equal(changes.size, 1);
    for (const { items } of changes.values()) {
      assert.deepEqual(Array.from(items.keys()), ["answer"]);
    }
    updates.push(tracker.attempts[0].runEnded);
  };
  const answer: RunActivity = {
    id: "answer", at: at(4), stageChild: true, stageSessionId: sessionId, threadId: agentId,
    type: "agentMessage", title: "", text: '{"outputs":{"Report":"Done"}}', phase: "final_answer", status: "completed",
  };
  const olderReview = { at: at(1), finishedAt: at(2), durationMs: 1000, items: [] };
  const review = { at: at(2), items: [answer] };
  tracker.updateReview([olderReview, review]);
  tracker.updateReview([olderReview, { ...review, interrupted: true }]);
  tracker.updateReview([olderReview, { ...review, interrupted: true }]);
  assert.deepEqual(updates, [false, true, true]);
});
