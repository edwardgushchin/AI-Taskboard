import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { gzipSync, gunzipSync } from "node:zlib";
import type { RunActivity } from "../src/cli/model.ts";
import { withRuntimeLock } from "../src/cli/storage.ts";
import { compactStageRunHistory } from "../src/desktop/stage-run-compaction.ts";
import { readStageRunHistory, stageRunJournal } from "../src/desktop/stage-run-history.ts";

test("tied and undated attempts keep their order when a publication changes the directory order", async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-stage-history-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const id = "T-0001";
  const sessions = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"];
  const readDirectory = fs.readdirSync;
  const listing = t.mock.method(fs, "readdirSync", (...args: Parameters<typeof readDirectory>) => {
    const entries = readDirectory(...args);
    const path = args[0];
    if (typeof path === "string" && path.startsWith(project) && entries.some(entry => String(entry).endsWith(".gz"))) {
      return entries.toReversed();
    }
    return entries;
  });
  syncBuiltinESMExports();
  try {
    for (const phase of ["work", "review"] as const) {
      const folder = join(project, ".tasks", "stage-run-history", id, phase);
      mkdirSync(folder, { recursive: true });
      for (const session of sessions) {
        const item: RunActivity = {
          id: session,
          threadId: session,
          type: "agentMessage",
          title: "Attempt",
          text: "  строка\r\n",
          status: "completed",
        };
        if (phase === "review") item.at = "2026-11-30T00:00:00.000Z";
        writeFileSync(join(folder, session + ".json"), JSON.stringify([item]));
      }
    }
    const before = readStageRunHistory(project, id);
    assert.deepEqual(before.work.map(item => item.id), sessions);
    assert.deepEqual(before.review.map(item => item.id), sessions);
    for (const phase of ["work", "review"] as const) {
      const original = join(project, ".tasks", "stage-run-history", id, phase, sessions[0] + ".json");
      writeFileSync(original + ".gz", gzipSync(readFileSync(original)));
    }
    assert.deepEqual(readStageRunHistory(project, id), before);
    await compactStageRunHistory(project);
    assert.deepEqual(readStageRunHistory(project, id), before);
    assert.ok(listing.mock.callCount() >= 6);
  } finally {
    listing.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a reconciliation keeps an open writer and compresses its exact history after close", async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-stage-history-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, ".tasks"));
  const id = "T-0001";
  const session = randomUUID();
  const journal = stageRunJournal(project, id, "work", session);
  t.after(() => journal.close());
  const source = join(project, ".tasks", "stage-run-history", id, "work", session + ".json");
  const item = {
    id: "command",
    threadId: randomUUID(),
    type: "commandExecution",
    title: "command",
    status: "completed",
    text: "Вывод\r\n  then 🙂\u0000",
  };
  journal.record(item);
  journal.flush();
  const history = readStageRunHistory(project, id);
  const running = compactStageRunHistory(project);
  assert.equal(compactStageRunHistory(project), running);
  await running;
  assert.equal(existsSync(source), true);
  assert.equal(existsSync(source + ".gz"), false);
  journal.close();
  await compactStageRunHistory(project);
  assert.equal(existsSync(source), false);
  assert.equal(existsSync(source + ".gz"), true);
  assert.deepEqual(readStageRunHistory(project, id), history);
});

test("closing work and review keeps the final snapshot when the original cannot be replaced", async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-stage-history-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, ".tasks"));
  const id = "T-0001";
  for (let cycle = 0; cycle < 2; cycle++) {
    const sources: string[] = [];
    for (const phase of ["work", "review"] as const) {
      const session = randomUUID();
      const journal = stageRunJournal(project, id, phase, session);
      const source = join(project, ".tasks", "stage-run-history", id, phase, session + ".json");
      sources.push(source);
      const item = { id: "first", stageSessionId: session, type: "agentMessage", title: "", text: "", status: "completed" };
      journal.record(item);
      journal.flush();
      fs.renameSync(source, source + ".saved");
      mkdirSync(source);
      journal.record({ ...item, id: "last" });
      journal.close();
      journal.record({ ...item, id: "late" });
      journal.close();
    }
    await compactStageRunHistory(project, false);
    const historyModule = new URL("../src/desktop/stage-run-history.ts", import.meta.url).href;
    const reopened = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { readStageRunHistory } from ${JSON.stringify(historyModule)};
      console.log(JSON.stringify(readStageRunHistory(process.argv[1], process.argv[2])));
    `, project, id], { encoding: "utf8", windowsHide: true }));
    for (const phase of ["work", "review"] as const) {
      assert.deepEqual(reopened[phase].map((item: RunActivity) => item.id),
        Array.from({ length: cycle + 1 }).flatMap(() => ["first", "last"]));
    }
    for (const source of sources) {
      assert.equal(JSON.parse(readFileSync(source + ".writer", "utf8")), process.pid);
      assert.equal(existsSync(source + ".gz"), false);
      fs.rmdirSync(source);
      fs.renameSync(source + ".saved", source);
    }
    await compactStageRunHistory(project, false);
    for (const source of sources) {
      assert.deepEqual(JSON.parse(gunzipSync(readFileSync(source + ".gz")).toString()).map((item: RunActivity) => item.id),
        ["first", "last"]);
      assert.deepEqual(fs.readdirSync(dirname(source)).filter(name => name.startsWith(basename(source))),
        [basename(source) + ".gz"]);
    }
  }
});

test("an unavailable journal directory retains one final snapshot and backs off until it can be saved", async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-stage-history-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const board = join(project, ".tasks");
  mkdirSync(board);
  const root = join(board, "stage-run-history");
  writeFileSync(root, "occupied");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warnings = t.mock.method(console, "warn", () => {});
  const id = "T-0001";
  const journal = stageRunJournal(project, id, "work", randomUUID());
  journal.record({ id: "last", type: "agentMessage", title: "", text: "", status: "completed" });
  journal.close();
  const initial = warnings.mock.callCount();
  assert.ok(initial > 0);
  for (let second = 0; second < 120; second++) t.mock.timers.tick(1000);
  assert.ok(warnings.mock.callCount() > initial && warnings.mock.callCount() <= initial + 3);
  rmSync(root);
  t.mock.timers.tick(60_000);
  await compactStageRunHistory(project, false);
  assert.deepEqual(readStageRunHistory(project, id).work.map(item => item.id), ["last"]);
  rmSync(join(root, id), { recursive: true });
  t.mock.timers.tick(120_000);
  assert.deepEqual(readStageRunHistory(project, id).work, []);
  assert.equal(existsSync(join(root, id)), false);
});

test("a dead reporter can be compacted while a recovered chat writes a new journal", async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-stage-history-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, ".tasks"));
  const id = "T-0001";
  const session = randomUUID();
  const threadId = randomUUID();
  const source = new URL("../src/desktop/stage-run-history.ts", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { stageRunJournal } from ${JSON.stringify(source)};
    const [project, id, session, threadId] = process.argv.slice(1);
    const journal = stageRunJournal(project, id, "work", session);
    for (let index = 0; index < 4; index++) {
      journal.record({
        id: String(index),
        threadId,
        type: "commandExecution",
        title: "command",
        status: "completed",
        text: "строка 🚀\\r\\n  ".repeat(8192) + index,
      });
    }
    journal.flush();
    process.exit(0);
  `, project, id, session, threadId], { windowsHide: true });
  const folder = join(project, ".tasks", "stage-run-history", id, "work");
  const original = join(folder, session + ".json");
  const bytes = readFileSync(original);
  assert.ok(existsSync(original + ".writer"));

  const resumedSession = randomUUID();
  const resumed = stageRunJournal(project, id, "work", resumedSession);
  t.after(() => resumed.close());
  resumed.record({
    id: "resumed",
    threadId,
    type: "commandExecution",
    title: "resumed",
    status: "completed",
    text: "new event",
  });
  resumed.flush();
  const before = readStageRunHistory(project, id);
  let finished = false;
  const compacting = compactStageRunHistory(project).finally(() => { finished = true; });
  try {
    while (!finished) {
      assert.deepEqual(readStageRunHistory(project, id), before);
      await delay(15);
    }
  } finally {
    await compacting;
  }
  assert.equal(existsSync(original), false);
  assert.equal(existsSync(original + ".writer"), false);
  assert.deepEqual(gunzipSync(readFileSync(original + ".gz")), bytes);
  const resumedSource = join(folder, resumedSession + ".json");
  assert.equal(existsSync(resumedSource), true);
  assert.equal(existsSync(resumedSource + ".gz"), false);
  resumed.close();
});

test("compaction retries after uncertain ownership, a busy snapshot and an interrupted publication", async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-stage-history-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const board = join(project, ".tasks");
  const id = "T-0001";
  const folder = join(board, "stage-run-history", id, "review");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(board, "board.json"), "{}");
  const session = randomUUID();
  const source = join(folder, session + ".json");
  const archive = source + ".gz";
  const scratch = join(folder, "." + session + ".json.gz." + randomUUID() + ".tmp");
  const original = Buffer.from(JSON.stringify([{ id: "one", type: "agentMessage", text: "  история\r\n🙂" }]));
  writeFileSync(source, original);
  writeFileSync(scratch, "partial");
  writeFileSync(archive, "corrupted");
  const history = readStageRunHistory(project, id);
  const runtime = join(board, "runtime.json");
  const uncertainTurn = { id: "unconfirmed", owner: 0, kind: "queue", task: id, confirmPreviousTurn: true };
  writeFileSync(runtime, JSON.stringify([uncertainTurn]));
  await compactStageRunHistory(project);
  assert.ok(existsSync(source));
  assert.equal(readFileSync(scratch, "utf8"), "partial");
  assert.deepEqual(readStageRunHistory(project, id), history);
  writeFileSync(runtime, "[]");
  await withRuntimeLock(board, () => compactStageRunHistory(project), 0);
  assert.ok(existsSync(source));
  assert.equal(readFileSync(archive, "utf8"), "corrupted");

  const duplicate = join(folder, randomUUID() + ".json");
  writeFileSync(duplicate, "[]");
  writeFileSync(duplicate + ".gz", gzipSync("[]"));
  writeFileSync(source + ".writer", JSON.stringify("123m"));
  assert.deepEqual(readStageRunHistory(project, id), history);
  await compactStageRunHistory(project);
  assert.ok(existsSync(source));
  assert.equal(existsSync(duplicate), false);
  assert.equal(readFileSync(archive, "utf8"), "corrupted");

  writeFileSync(source + ".writer", JSON.stringify("closed"));
  await compactStageRunHistory(project);
  assert.equal(existsSync(source), false);
  assert.deepEqual(gunzipSync(readFileSync(archive)), original);
  assert.deepEqual(readStageRunHistory(project, id), history);
});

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
