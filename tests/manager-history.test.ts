import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { BoardActivity } from "../src/desktop/codex-chat.ts";
import { initializeBoard, withRuntimeLock, writeJson } from "../src/cli/storage.ts";
import { sweepArchives } from "../src/cli/archive.ts";
import { createTask } from "../src/cli/tasks.ts";
import { statusNotice } from "../src/cli/task-messages.ts";
import type { Task } from "../src/cli/model.ts";
import { goalActivityItems, hasManagerImageView, managerChatItems, managerUnread, managerUnreadSnapshot, managerWorkItems, readManagerDialogue, readManagerHistory, readManagerMessages, readManagerProviderHistory, readManagerView, saveManagerHistory } from "../src/desktop/manager-history.ts";
import { readReviewReports, saveReviewReports } from "../src/desktop/review-history.ts";
import type { ReviewedSubmission } from "../src/desktop/board-actions.ts";
import { backgroundManagerPage, backgroundDialogueHistory, backgroundGoalHistory } from "../src/desktop/goal-history-background.ts";
import { backgroundManagerUnread } from "../src/desktop/manager-unread-background.ts";

function fixture(t: import("node:test").TestContext) {
  const project = mkdtempSync(join(tmpdir(), "ai-taskboard-local-history-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, ".tasks"));
  return project;
}

test("saved manager views authorize exact completed paths only on their board", t => {
  const project = fixture(t);
  const otherProject = fixture(t);
  const started = Date.now();
  const viewed = (path: string, status = "completed", type = "imageView") => ({
    id: randomUUID(), type, status, title: "", text: JSON.stringify({ path }),
  });
  saveManagerHistory(project, started, randomUUID(), { lane: "chat", items: [
    viewed("dialogue.png"),
    viewed("running.png", "inProgress"),
    viewed("failed.png", "failed"),
    viewed("mentioned.png", "completed", "agentMessage"),
  ] });
  writeFileSync(join(project, ".tasks", "manager-chat", (started + 100) + "-" + randomUUID() + ".json"), "{");
  saveManagerHistory(project, started + 1, randomUUID(), { lane: "work", goalId: randomUUID(),
    items: [viewed("work.png")] });
  saveManagerHistory(project, started + 2, randomUUID(), { items: [viewed("unscoped.png")] });
  saveManagerHistory(otherProject, started, randomUUID(), { lane: "chat", items: [viewed("other.png")] });

  assert.equal(hasManagerImageView(project, "dialogue.png"), true);
  assert.equal(hasManagerImageView(project, "work.png"), true);
  for (const path of ["./dialogue.png", "running.png", "failed.png", "mentioned.png", "unscoped.png", "other.png"]) {
    assert.equal(hasManagerImageView(project, path), false, path);
  }
  assert.equal(hasManagerImageView(otherProject, "dialogue.png"), false);
  assert.equal(hasManagerImageView(otherProject, "other.png"), true);
});

test("goal events and interleaved notices remain chronological across page boundaries", t => {
  const project = fixture(t);
  const at = Date.now();
  const goalId = randomUUID();
  const events = Array.from({ length: 65 }, (_, index) => ({
    id: "event-" + index, at: new Date(at + index * 2).toISOString(),
    type: "agentMessage", title: "", text: "Event " + index, status: "completed",
  }));
  saveManagerHistory(project, at, randomUUID(), { lane: "work", goalId, items: events });
  for (let index = 0; index < 65; index++) {
    saveManagerHistory(project, at + index * 2 + 1, randomUUID(), {
      lane: "notice", goalId, items: [{ ...events[index]!, id: "notice-" + index, at: new Date(at + index * 2 + 1).toISOString() }],
    });
  }
  const pages = [];
  let cursor: string | null = null;
  do {
    const page: NonNullable<ReturnType<typeof readManagerHistory>> = readManagerHistory(project, cursor, "work")!;
    pages.unshift(page);
    cursor = page.nextCursor;
  } while (cursor);
  const ids = pages.flatMap(page => page.turns.flatMap(turn => turn.items.map(item => item.id)));
  assert.deepEqual(ids, Array.from({ length: 65 }, (_, index) => ["event-" + index, "notice-" + index]).flat());
});

test("goal history skips ordinary dialogue pages and finds saved goal events", t => {
  const project = fixture(t);
  const at = Date.now();
  saveManagerHistory(project, at, randomUUID(), { lane: "work", goalId: randomUUID(), items: [
    { id: "saved-work", type: "agentMessage", title: "", text: "Saved work", status: "completed" },
  ] });
  for (let i = 1; i <= 41; i++) saveManagerHistory(project, at + i, randomUUID(), {
    lane: "chat", message: { text: "Dialogue", files: [] }, items: [],
  });
  const first = readManagerHistory(project, null, "work")!;
  assert.deepEqual(first.turns.flatMap(turn => turn.items.map(item => item.id)), ["saved-work"]);
  assert.equal(first.nextCursor, null);
  assert.ok(!readManagerHistory(project, null, "chat")!.turns.some(turn => turn.items.some(item => item.id === "saved-work")));
});

test("background goal pages preserve cursors and retry after an external replacement", async t => {
  const project = fixture(t);
  const folder = join(project, ".tasks", "manager-chat");
  mkdirSync(folder);
  const at = Date.now();
  const dialogue = JSON.stringify({ lane: "chat", items: [{ text: "Dialogue".repeat(1000) }] });
  for (let index = 0; index < 1161; index++) {
    writeFileSync(join(folder, at + index + "-" + randomUUID() + ".json"), dialogue);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const empty = await backgroundGoalHistory(project, null, false);
    assert.equal(empty.goalLogAvailable, false);
    assert.deepEqual(empty.local?.turns, []);
  }

  const goalRun = randomUUID();
  const goalId = randomUUID();
  const items = Array.from({ length: 45 }, (_, index) => ({
    id: "event-" + index,
    type: "agentMessage",
    title: "",
    text: "Work " + index,
    status: "completed",
    at: new Date(at + index).toISOString(),
  }));
  saveManagerHistory(project, at, goalRun, { goalId, items });
  const first = readManagerHistory(project, null, "work")!;
  assert.ok(first.nextCursor);
  assert.deepEqual((await backgroundGoalHistory(project, null, false)).local, first);
  const older = readManagerHistory(project, first.nextCursor, "work")!;
  assert.deepEqual((await backgroundGoalHistory(project, first.nextCursor, false)).local, older);
  await assert.rejects(backgroundGoalHistory(project, 'goal:[1,"id","123abc",0]', false), /Invalid goal history cursor/);

  const path = join(folder, at + "-" + goalRun + ".json");
  writeFileSync(path, "{");
  await assert.rejects(backgroundGoalHistory(project, null, false), /Invalid JSON/);
  saveManagerHistory(project, at, goalRun, { goalId, items: [items[0]!] });
  assert.deepEqual((await backgroundGoalHistory(project, null, false)).local, readManagerHistory(project, null, "work"));
  rmSync(path);
  assert.equal((await backgroundGoalHistory(project, null, false)).goalLogAvailable, false);
});

test("goal history releases page payloads while keeping two project indexes warm", t => {
  const projects = [fixture(t), fixture(t)];
  const at = Date.now();
  const text = "Saved output".repeat(50_000);
  for (const project of projects) {
    saveManagerHistory(project, at, randomUUID(), { goalId: randomUUID(), items: [
      { id: "output", type: "commandExecution", title: "Fixture command", text, status: "completed" },
    ] });
  }
  const source = new URL("../src/desktop/manager-history.ts", import.meta.url).href;
  execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { setImmediate } from "node:timers/promises";
    import { GoalHistoryIndex } from ${JSON.stringify(source)};

    const projects = process.argv.slice(1);
    const index = new GoalHistoryIndex();
    const output = project => index.read(project, null, false).local.turns[0].items[0];
    for (let cycle = 0; cycle < 3; cycle++) {
      const refs = projects.map(project => new WeakRef(output(project)));
      await setImmediate();
      global.gc();
      assert.ok(refs.every(ref => ref.deref() === undefined), "the cached indexes still hold page payloads");
      assert.ok(projects.every(project => output(project).text.length === ${text.length}));
    }
  `, ...projects], { windowsHide: true });
});

test("provider goal history keeps the legacy cutoff and crosses empty pages", async t => {
  const project = fixture(t);
  const at = Date.now();
  const goalId = randomUUID();
  const item = (id: string, time: number): BoardActivity => ({
    id, at: new Date(time).toISOString(), type: "agentMessage", title: "", text: id, status: "completed",
  });
  saveManagerHistory(project, at - 1000, randomUUID(), { lane: "notice", items: [item("notice", at - 1000)] });
  saveManagerHistory(project, at, randomUUID(), { items: [item("legacy local", at)] });
  saveManagerHistory(project, at + 5, randomUUID(), { goalId, items: [item("local", at + 5)] });
  const calls: (string | null)[] = [];
  const provider = async (cursor: string | null) => {
    calls.push(cursor);
    return {
      model: "saved model",
      goal: undefined,
      turns: [{
        goalId, messages: [], durationMs: undefined,
        items: cursor === null ? [item("overlap", at)] : [item("older", at - 1)],
      }],
      nextCursor: "older-page",
    };
  };
  const laterRun = randomUUID();
  const laterPath = join(project, ".tasks", "manager-chat", (at + 10) + "-" + laterRun + ".json");
  writeFileSync(laterPath, "{");
  const readOlderPage = async () => {
    const cursor = "provider:";
    const history = await backgroundGoalHistory(project, cursor, true);
    assert.equal(history.providerCutoff, at);
    const page = await readManagerProviderHistory(cursor, "work", history.providerCutoff!, provider);
    const availability = await backgroundGoalHistory(project, null, false, true);
    assert.equal(availability.goalLogAvailable, true);
    return page;
  };
  const beforeRepair = await readOlderPage();
  assert.deepEqual(calls, [null, "older-page"]);
  assert.deepEqual(beforeRepair, await readManagerView(project, "provider:", "work", provider));
  await assert.rejects(backgroundGoalHistory(project, null, true), /Invalid JSON/);

  saveManagerHistory(project, at + 10, laterRun, { lane: "chat", items: [item("dialogue", at + 10)] });
  assert.deepEqual(await readOlderPage(), beforeRepair);
  calls.length = 0;
  const local = (await backgroundGoalHistory(project, null, true)).local!;
  assert.equal(local.nextCursor, "provider:");
  assert.deepEqual(local, await readManagerView(project, null, "work", provider));
  const history = await backgroundGoalHistory(project, local.nextCursor, true);
  assert.equal(history.providerCutoff, at);
  const page = await readManagerProviderHistory(local.nextCursor, "work", history.providerCutoff!, provider);
  assert.deepEqual(calls, [null, "older-page"]);
  assert.deepEqual(page?.turns.flatMap(turn => turn.items.map(entry => entry.id)), ["older"]);
  assert.equal(page?.nextCursor, null);
  assert.deepEqual(page, await readManagerView(project, local.nextCursor, "work", provider));
});

test("goal timeline merges late messages by original time and keeps stable IDs through save and pagination", t => {
  const project = fixture(t);
  const at = (clock: string) => "2026-11-20T" + clock + "Z";
  const later = at("01:25:00.017");
  const earliest = at("01:17:00.012");
  const goalId = randomUUID();
  const activity = (id: string, time: string): BoardActivity => ({
    id, at: time, type: "agentMessage", title: "", text: id, status: "completed",
  });
  const reply = activity("z-reply", later);
  const tie = activity("a-reply", later);
  const first = activity("before-tie", at("01:25:00.005"));
  const packet: BoardActivity = {
    ...activity("packet", at("01:28:00.000")),
    type: "dynamicToolCall",
    messagesOnly: true,
    messages: [{ id: "T-0123", sequence: 1, actor: "agent", text: "Early update", at: earliest }],
  };
  const run = randomUUID();
  const started = Date.parse(earliest);
  const message = { text: "Goal request", files: [], clientId: "owner", at: at("01:16:00.000") };
  const save = (items: BoardActivity[]) => saveManagerHistory(project, started, run, { lane: "work", goalId, message, items });
  const renderer = readFileSync(new URL("../src/desktop/chat.js", import.meta.url), "utf8");
  type Turns = NonNullable<ReturnType<typeof readManagerHistory>>["turns"];
  const timeline: (turns: Turns, live: BoardActivity[], pending?: BoardActivity[]) => BoardActivity[] =
    runInNewContext(renderer + "\n goalTimeline", { IntersectionObserver: class {} });
  const visible = (turns: Turns, live: BoardActivity[], pending?: BoardActivity[]) =>
    Array.from(timeline(turns, live, pending), ({ id, at }) => [id, at]);
  save([reply, first]);
  const initial = readManagerHistory(project, null, "work")!.turns;
  assert.deepEqual(visible(initial, goalActivityItems([tie])), [
    ["owner", message.at], [first.id, first.at], [tie.id, later], [reply.id, later],
  ]);
  const expected = [
    ["owner", message.at], ["coordination:T-0123/1", earliest], [first.id, first.at], [tie.id, later], [reply.id, later],
  ];
  assert.deepEqual(visible(initial, goalActivityItems([tie, packet, reply, packet])), expected);
  save([reply, tie, packet, first]);
  const restored = readManagerHistory(project, null, "work")!.turns;
  assert.deepEqual(visible(restored, goalActivityItems([packet, reply])), expected);
  assert.deepEqual(visible(restored, []), expected);

  const newer = Array.from({ length: 39 }, (_, index) =>
    activity("new-" + index, new Date(Date.parse(later) + index + 1).toISOString()));
  save([reply, tie, packet, first, ...newer]);
  const head = readManagerHistory(project, null, "work")!;
  const newerRows = newer.map(({ id, at }) => [id, at]);
  assert.deepEqual(visible(head.turns, []), [expected[4], ...newerRows]);
  assert.deepEqual(visible(head.turns, [], goalActivityItems([packet, first, tie, reply])),
    [...expected.slice(1), ...newer.map(({ id, at }) => [id, at])]);
  assert.ok(head.nextCursor);
  const older = readManagerHistory(project, head.nextCursor, "work")!;
  assert.deepEqual(visible(older.turns, []), expected.slice(0, 4));
  assert.equal(older.nextCursor, null);
  assert.deepEqual(visible([...older.turns, ...head.turns], goalActivityItems([packet])),
    [...expected, ...newer.map(({ id, at }) => [id, at])]);
});

test("manager history preserves steering order and pages through locally saved runs", t => {
  const project = fixture(t);
  const started = Date.now();
  for (let i = 0; i < 21; i++) {
    saveManagerHistory(project, started + i, randomUUID(), { message: { text: String(i), files: [] }, items: [] });
  }
  const run = randomUUID();
  const steer = randomUUID();
  const edit = randomUUID();
  const source = { dialogueId: randomUUID(), goalId: randomUUID(), text: "Уточни цель" };
  const file = { name: "example.png", url: "data:image/png;base64,AA==" };
  const line = (id: string, text: string) => ({ id, text, title: "", type: "agentMessage", status: "completed" });
  const message = { text: "Исходный запрос", files: [file] };
  saveManagerHistory(project, started + 21, run, { message, items: [] });
  saveManagerHistory(project, started + 21, run, { message, model: "test", steeredGoalEdits: { [edit]: source }, items: [
    line("first", "Checking."),
    { id: edit, text: source.text, title: "", type: "userMessage", status: "completed", userMessage: { text: source.text, files: [] } },
    { id: steer, text: "Уточнение", title: "", type: "userMessage", status: "completed", userMessage: { text: "Уточнение", files: [] } },
    line("last", "Done."),
  ] });
  const recent = readManagerHistory(project)!;
  assert.equal(recent.model, "test");
  assert.deepEqual(recent.turns.slice(-3), [
    { messages: [message], items: [line("first", "Checking.")] },
    { messages: [{ clientId: edit, text: source.text, files: [], goalEditSource: source }], items: [] },
    { messages: [{ clientId: steer, text: "Уточнение", files: [] }], items: [line("last", "Done.")], durationMs: undefined },
  ]);
  assert.ok(recent.nextCursor);
  const older = readManagerHistory(project, recent.nextCursor)!;
  assert.deepEqual(older.turns.map(turn => turn.messages[0]?.text), ["0", "1"]);
  assert.equal(older.nextCursor, null);
  assert.throws(() => readManagerHistory(project, "local:../project"), /Invalid manager history cursor/);
});

for (const pausedGoal of [false, true]) test(`dialogue reload preserves saved replies ${pausedGoal ? "with the paused legacy goal" : "without a goal"}`, async t => {
  const project = fixture(t);
  const start = Date.now();
  const at = (offset: number) => new Date(start + offset).toISOString();
  const answer = (id: string, text: string, offset: number) => ({
    id, text, at: at(offset), title: "", type: "agentMessage", status: "completed", phase: "final_answer" as const,
  });
  const chat = (id: string, offset: number, text: string) => ({
    lane: "chat" as const, message: { clientId: id, text: id, files: [], at: at(offset) },
    items: text ? [answer(id + "-answer", text, offset + 30)] : [],
  });
  for (let i = 0; i < 22; i++) saveManagerHistory(project, start + i, randomUUID(), chat(`prior-${i}`, i, "Previous reply"));
  const run = randomUUID();
  saveManagerHistory(project, start + 100, run, chat("question", 100, ""));
  const duringStream = await readManagerDialogue(project, null);
  assert.equal(duringStream?.turns.at(-1)?.messages[0]?.text, "question");
  assert.deepEqual(duringStream?.turns.at(-1)?.items, []);
  for (let i = 101; i < 125; i++) saveManagerHistory(project, start + i, randomUUID(), {
    lane: "notice", items: [answer(`notice-${i}`, "Status changed", i)],
  });
  saveManagerHistory(project, start + 100, run, chat("question", 100, "Full streamed answer"));
  let providerCalls = 0;
  const readLegacy = pausedGoal ? async () => {
    providerCalls++;
    return { goal: undefined, model: undefined, nextCursor: null, turns: [{
      messages: [{ text: "Legacy question", at: at(-10), files: [] }],
      items: [answer("legacy", "Legacy reply", -5), answer("question-answer", "Full streamed answer", 130)],
      durationMs: undefined,
    }] };
  } : undefined;
  const first = await readManagerDialogue(project, null, readLegacy);
  assert.equal(providerCalls, 0);
  assert.deepEqual(first?.turns.flatMap(turn => turn.messages.map(message => message.text)).slice(-2), ["prior-21", "question"]);
  assert.equal(first?.turns.find(turn => turn.messages[0]?.text === "question")?.items[0]?.text, "Full streamed answer");
  assert.equal(first?.turns.filter(turn => turn.lane === "notice").length, 0);
  assert.deepEqual(await readManagerDialogue(project, null, readLegacy), first);
  const pages = [first!];
  while (pages[0]?.nextCursor) pages.unshift((await readManagerDialogue(project, pages[0].nextCursor, readLegacy))!);
  const turns = pages.flatMap(page => page.turns);
  const questions = turns.flatMap(turn => turn.messages.map(message => message.text));
  assert.deepEqual(questions, [...Array.from({ length: 22 }, (_, i) => `prior-${i}`), "question"]);
  const ids = turns.flatMap(turn => turn.items.map(item => item.id));
  assert.equal(ids.length, new Set(ids).size);
  assert.equal(ids.length, 23);
});

test("the newest question with a 4 MiB image stays on the first page after status notices", async t => {
  const project = fixture(t);
  const start = Date.now();
  const image = { name: "image.png", url: "data:image/png;base64," + Buffer.alloc(4 * 1024 * 1024).toString("base64") };
  const item = (id: string) => ({ id, type: "agentMessage", title: "", status: "completed", phase: "final_answer" as const, text: id });
  for (const [offset, id] of ["prior", "latest"].entries()) {
    saveManagerHistory(project, start + offset, randomUUID(), {
      lane: "chat", message: { text: id, files: [image] }, items: [item(id + "-answer")],
    });
  }
  saveManagerHistory(project, start + 2, randomUUID(), { lane: "notice", items: [item("notice")] });
  const first = (await readManagerDialogue(project, null))!;
  assert.deepEqual(first.turns.flatMap(turn => turn.items.map(item => item.id)), ["latest-answer"]);
  assert.deepEqual(first.turns[0]?.messages[0]?.files, [image]);
  assert.deepEqual((await readManagerDialogue(project, first.nextCursor))?.turns.map(turn => turn.messages[0]?.text), ["prior"]);
  assert.deepEqual(await readManagerDialogue(project, null), first);
});

test("only delivered dialogue replies become unread and repeated saves preserve read status", t => {
  const project = fixture(t);
  const other = fixture(t);
  const at = Date.now();
  const id = randomUUID();
  const reply = { id: "first", type: "agentMessage", title: "", text: "Первый ответ.", phase: "final_answer", status: "completed" } as const;
  const run = { lane: "chat", items: [reply] } as const;
  assert.deepEqual(managerUnread(project), []);
  saveManagerHistory(project, at, id, { ...run, items: [{ ...reply, status: "inProgress" }] });
  saveManagerHistory(project, at + 1, randomUUID(), { lane: "work", items: [reply] });
  assert.deepEqual(managerUnread(project), []);
  assert.equal(saveManagerHistory(project, at, id, { ...run, items: [reply] }), true);
  const statusId = randomUUID();
  const text = "T-0042 «Работа» — отменена.";
  saveManagerHistory(project, at + 2, statusId, { lane: "notice", items: [{ ...reply, id: statusId, text }] });
  assert.deepEqual(managerUnread(project), ["first"]);
  const unreadPath = join(project, ".tasks", "manager-unread.json");
  writeJson(unreadPath, ["first", statusId]);
  assert.deepEqual(managerUnread(project), ["first"]);
  saveManagerHistory(project, at + 3, randomUUID(), {
    lane: "notice", goalId: randomUUID(), items: [{ ...reply, id: "second", text }],
  });
  assert.deepEqual(managerUnread(project), ["first"]);
  assert.deepEqual(managerUnread(other), []);
  assert.equal(readManagerMessages(project, ["unknown", "first"]), true);
  assert.equal(saveManagerHistory(project, at, id, { ...run, items: [reply] }), false);
  assert.deepEqual(managerUnread(project), []);
  assert.deepEqual(readManagerHistory(project, null, "chat")!.turns.flatMap(turn => turn.items.map(item => item.id)), ["first"]);
  assert.deepEqual(readManagerHistory(project, null, "work")!.turns.flatMap(turn => turn.items.map(item => item.id)), ["second"]);
});

test("only service notices are hidden, even with identical user and agent text", t => {
  const project = fixture(t);
  const start = Date.now();
  const titles = ["FirstSecond", "First\nSecond", "First\r\nSecond", "First\rSecond",
    "Релиз «Клиент» — v2.1\nПроверка", "Release «Client» — preview» — cancelled.\nCheck"];
  const notices = titles.map((title, index) => {
    const task = { id: "T-0042", title } as Task;
    const at = new Date(start + index).toISOString();
    const text = statusNotice(task, { action: "cancel", actor: "manager", from: "ready", to: "cancelled", at }, index % 2 ? "ru" : "en");
    assert.ok(text?.includes(title));
    const item = { id: randomUUID(), text: text!, at, title: "", type: "agentMessage", status: "completed", phase: "final_answer" as const };
    saveManagerHistory(project, start + index, item.id, { lane: "notice", items: [item] });
    return item;
  });
  const reply = { ...notices[1]!, id: randomUUID() };
  const message = { text: reply.text, files: [] };
  saveManagerHistory(project, start + notices.length, randomUUID(), { lane: "chat", message, items: [reply] });
  saveManagerHistory(project, start + notices.length + 1, randomUUID(), { lane: "work", goalId: randomUUID(), items: [reply] });
  assert.deepEqual(readManagerHistory(project, null, "work")!.turns.flatMap(turn => turn.items), [reply]);
  assert.deepEqual(readManagerHistory(project, null, "chat")!.turns.flatMap(turn => turn.messages), [message]);
  assert.deepEqual(readManagerHistory(project)!.turns.filter(turn => turn.lane === "notice").flatMap(turn => turn.items), notices);
  assert.deepEqual(readManagerHistory(project, null, "chat")!.turns.flatMap(turn => turn.items), [reply]);
  assert.deepEqual(managerUnread(project), [reply.id]);
});

test("saved status notices stay hidden before and after the card is archived", t => {
  const project = fixture(t);
  const start = Date.now();
  const store = initializeBoard({ root: project, directory: join(project, ".tasks"), repository: null }, store => store);
  const task = createTask("T-0042", { actor: "user", title: "Release «Client» — preview" });
  const reasons = ["Retry «client» — v2.1.\nCheck access", "Review «previous attempt» — cancelled.",
    "Review «previous attempt» — cancelled."];
  const events: Task["history"] = [];
  const changeAt = new Date(start + 10).toISOString();
  const items = reasons.map((reason, index) => {
    const at = new Date(start + index).toISOString();
    const event = { action: "block", actor: "manager", from: "in_progress", to: "blocked", at, text: reason } as const;
    if (index !== 2) events.push(event);
    const text = statusNotice(task, event, "en")!;
    const item = { id: randomUUID(), text, at, title: "", type: "agentMessage", status: "completed" };
    saveManagerHistory(project, start + index, item.id, { lane: "notice", items: [item] });
    return item;
  });
  store.create({ ...task, title: "Renamed after the block", status: "cancelled", updatedAt: changeAt, closedAt: changeAt,
    history: [...task.history, ...events, { action: "cancel", actor: "manager", from: "blocked", to: "cancelled", at: changeAt }] });
  const work = () => readManagerHistory(project, null, "work")!.turns.flatMap(turn => turn.items);
  assert.deepEqual(work(), []);
  assert.deepEqual(readManagerHistory(project)!.turns.flatMap(turn => turn.items), items);
  store.index.settings.archiveAfterDays = 0;
  store.saveIndex();
  assert.deepEqual(sweepArchives(store, new Date(start + 20)).archived, [task.id]);
  assert.deepEqual(work(), []);
  assert.deepEqual(readManagerHistory(project)!.turns.flatMap(turn => turn.items), items);
  assert.deepEqual(managerUnread(project), []);
});

test("status notices do not consume work pages or hide older real activity", t => {
  const project = fixture(t);
  const at = Date.now();
  for (let i = 0; i < 89; i++) {
    saveManagerHistory(project, at + i, randomUUID(), {
      lane: i % 2 ? "notice" : "work", ...(i % 2 ? {} : { goalId: "test-goal" }),
      items: [{ id: String(i), type: "agentMessage", title: "", text: String(i), status: "completed" }],
    });
  }
  const recent = readManagerHistory(project, null, "work")!;
  const older = readManagerHistory(project, recent.nextCursor!, "work")!;
  assert.equal(older.nextCursor, null);
  assert.deepEqual([...older.turns, ...recent.turns].map(turn => turn.items[0]!.text), Array.from({ length: 45 }, (_, i) => String(i * 2)));
});

test("live and saved service operations use their Board tool identity before any result arrives", t => {
  const project = fixture(t);
  const call = (id: string, type: string, title: string) => ({ id, type, title, text: "", status: "inProgress" });
  const work = [
    call("cancel", "mcpToolCall", "ai_taskboard / task_cancel"),
    call("block", "dynamicToolCall", "task_block"),
    call("team", "mcpToolCall", "ai_taskboard / team_message"),
  ];
  const chat = [
    call("other", "mcpToolCall", "other / task_cancel"),
    { ...call("reply", "agentMessage", ""), text: "T-0042 отменена.", status: "completed" },
  ];
  const items = [...work, ...chat];
  assert.deepEqual(managerChatItems(items), chat);
  assert.deepEqual(managerWorkItems(items), work);
  saveManagerHistory(project, Date.now(), randomUUID(), { lane: "chat", items });
  assert.deepEqual(readManagerHistory(project, null, "chat")!.turns[0]!.items, chat);
  assert.deepEqual(readManagerHistory(project, null, "work")!.turns, []);
});

test("review reports move into board storage and a cleared board cache supersedes old profile data", t => {
  const project = fixture(t);
  const profile = join(project, "old-profile");
  const other = join(project, "another-profile");
  mkdirSync(join(profile, "review-history"), { recursive: true });
  const report = {
    submitted: "123", description: "Task", criteria: [], artifacts: [], snapshot: "old",
    report: { summary: "Reviewed", findings: [], evidence: [], needsHuman: false },
  } as unknown as ReviewedSubmission;
  const file = createHash("sha256").update(project).digest("hex") + ".json";
  writeJson(join(profile, "review-history", file), [["T-0001", report]]);
  const live = readReviewReports(profile, project);
  assert.equal(live.get("T-0001")?.report.summary, "Reviewed");
  assert.equal(live.get("T-0001")?.snapshot, undefined);
  saveReviewReports(project, live);
  assert.equal(readReviewReports(other, project).get("T-0001")?.report.summary, "Reviewed");
  saveReviewReports(project, new Map());
  assert.equal(readReviewReports(profile, project).size, 0);
});

test("unclassified shared turns and background reviews are hidden in both views", t => {
  const project = fixture(t);
  const at = Date.now();
  const prompt = "AI Taskboard: ревьюер согласовал следующие сдачи. Открой их через task_review. Сдачи: T-0035 (133)";
  const review = { id: "review", type: "agentMessage", title: "", text: "Задача принята.", status: "completed" };
  saveManagerHistory(project, at, randomUUID(), { message: { text: prompt, files: [] }, items: [review] });
  const question = { text: "Что проверил ревьюер?", files: [] };
  saveManagerHistory(project, at + 1, randomUUID(), { lane: "chat", message: question, items: [] });
  saveManagerHistory(project, at + 2, randomUUID(), {
    message: { text: prompt, files: [], clientId: randomUUID() }, items: [],
  });
  const chat = readManagerHistory(project, null, "chat")!.turns;
  assert.deepEqual(chat.map(turn => turn.messages[0]?.text), [question.text]);
  assert.deepEqual(readManagerHistory(project, null, "work")!.turns, []);
});


test("background dialogue reads current and older pages and preserves provider fallback", async t => {
  const project = fixture(t);
  const other = fixture(t);
  const start = 1_760_000_000_000;
  for (let index = 0; index < 22; index++) {
    saveManagerHistory(project, start + index, randomUUID(), {
      lane: "chat", message: { text: "Message " + index, files: [] }, items: [],
    });
  }
  const [recent, empty] = await Promise.all([
    backgroundDialogueHistory(project, null, true),
    backgroundDialogueHistory(other, null, false),
  ]);
  assert.equal(empty.local, undefined);
  assert.deepEqual(recent.local, readManagerHistory(project, null, "chat"));
  const older = (await backgroundDialogueHistory(project, recent.local!.nextCursor, true)).local!;
  assert.equal(older.turns[0]!.messages[0]!.text, "Message 0");
  assert.equal(older.nextCursor, "provider:");
  assert.deepEqual(await backgroundDialogueHistory(project, older.nextCursor, true), { providerCutoff: start });
  await assert.rejects(backgroundDialogueHistory(project, "invalid", false), /Invalid manager history cursor/);
  assert.deepEqual((await backgroundDialogueHistory(project, null, false)).local, recent.local);
});

test("message timestamps survive saved streaming updates, reopening and older pages", t => {
  const project = fixture(t);
  const at = "2026-11-14T21:59:00.000Z";
  const id = randomUUID();
  const message = { text: "Request", files: [], at };
  const item = { id: "answer", type: "agentMessage", title: "", text: "Part", status: "inProgress", at };
  saveManagerHistory(project, 1, id, { message, items: [item] });
  saveManagerHistory(project, 1, id, { message, items: [{ ...item, text: "Done", status: "completed" }] });
  for (let i = 0; i < 21; i++) saveManagerHistory(project, 2 + i, randomUUID(), {
    message: { text: "Legacy", files: [] }, items: [],
  });
  const recent = readManagerHistory(project)!;
  assert.equal(recent.turns.at(-1)!.messages[0]!.at, undefined);
  const older = readManagerHistory(project, recent.nextCursor)!;
  assert.equal(older.turns[0]!.messages[0]!.at, at);
  assert.equal(older.turns[0]!.items[0]!.at, at);
  assert.equal(older.turns[0]!.items[0]!.text, "Done");
  assert.deepEqual(readManagerHistory(project, recent.nextCursor), older);
});


test("failed unread persistence retries without losing a concurrent arrival", t => {
  const project = fixture(t);
  const reply = (id: string) => ({ id, type: "agentMessage", title: "", text: "Fixture", phase: "final_answer", status: "completed" } as const);
  saveManagerHistory(project, 1, randomUUID(), { lane: "chat", items: [reply("seen")] });
  const path = join(project, ".tasks", "manager-unread.json");
  const backup = path + ".backup";
  renameSync(path, backup);
  mkdirSync(path);
  assert.throws(() => readManagerMessages(project, ["seen"]));
  assert.deepEqual(managerUnread(project), ["seen"]);
  rmSync(path, { recursive: true });
  renameSync(backup, path);
  saveManagerHistory(project, 2, randomUUID(), { lane: "chat", items: [reply("arrival")] });
  assert.equal(readManagerMessages(project, ["seen"]), true);
  assert.deepEqual(managerUnread(project), ["arrival"]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).unread, ["arrival"]);
});

test("read position covers unloaded pages, late delivery and restart but preserves newer replies", t => {
  const project = fixture(t);
  const other = fixture(t);
  const reply = (id: string) => ({ id, type: "agentMessage", title: "", text: id, phase: "final_answer", status: "completed" } as const);
  const run = randomUUID();
  for (let i = 1; i <= 25; i++) saveManagerHistory(project, i, randomUUID(), { lane: "chat", items: [reply(String(i))] });
  saveManagerHistory(project, 26, run, { lane: "chat", items: [reply("seen"), reply("newer")] });
  saveManagerHistory(other, 1, randomUUID(), { lane: "chat", items: [reply("other")] });
  assert.ok(readManagerHistory(project)!.nextCursor);
  assert.equal(readManagerMessages(project, ["unknown", "other"]), false);
  assert.equal(managerUnread(project).length, 27);
  readManagerMessages(project, ["seen"]);
  assert.deepEqual(managerUnread(project), ["newer"]);
  saveManagerHistory(project, 100, randomUUID(), { lane: "notice", goalId: randomUUID(), items: [{ ...reply("late-old"), at: new Date(10).toISOString() }] });
  saveManagerHistory(project, 26, run, { lane: "chat", items: [reply("seen"), reply("newer"), reply("arrival")] });
  readManagerMessages(project, ["1"]);
  assert.deepEqual(managerUnread(project), ["newer", "arrival"]);
  assert.deepEqual(managerUnread(other), ["other"]);
  const module = new URL("../src/desktop/manager-history.ts", import.meta.url).href;
  const result = execFileSync(process.execPath, ["--input-type=module", "-e",
    `import {managerUnread, saveManagerHistory} from ${JSON.stringify(module)}; const project = ${JSON.stringify(project)};
     saveManagerHistory(project, 0, ${JSON.stringify(randomUUID())}, {lane:'chat',items:[${JSON.stringify(reply("late-after-restart"))}]});
     console.log(JSON.stringify(managerUnread(project)));`], { encoding: "utf8", windowsHide: true });
  assert.deepEqual(JSON.parse(result), ["newer", "arrival"]);
  readManagerMessages(project, ["arrival"]);
  assert.deepEqual(managerUnread(project), []);
  assert.equal(readManagerMessages(project, ["seen"]), false);
});

test("legacy unread arrays migrate when a later reply is read", t => {
  const project = fixture(t);
  writeJson(join(project, ".tasks", "manager-unread.json"), ["legacy"]);
  const reply = (id: string) => ({ id, type: "agentMessage", title: "", text: id, phase: "final_answer", status: "completed" } as const);
  saveManagerHistory(project, 1, randomUUID(), { lane: "notice", goalId: randomUUID(), items: [reply("legacy")] });
  saveManagerHistory(project, 2, randomUUID(), { lane: "chat", items: [reply("later")] });
  readManagerMessages(project, ["later"]);
  const saved = JSON.parse(readFileSync(join(project, ".tasks", "manager-unread.json"), "utf8"));
  assert.deepEqual(saved.unread, []);
  assert.equal(saved.through.at, 2);
});

test("legacy receipts use the position of a visible reply absent from unread", async t => {
  const reply = (id: string) => ({
    id, type: "agentMessage", title: "", text: id, phase: "final_answer", status: "completed",
  } as const);
  for (const preparation of ["direct", "unknown first", "background normalization"]) {
    await t.test(preparation, async t => {
      const project = fixture(t);
      const path = join(project, ".tasks", "manager-unread.json");
      for (const [time, id] of [[1, "earlier"], [2, "visible"], [3, "newer"]] as const) {
        saveManagerHistory(project, time, randomUUID(), { lane: "chat", items: [reply(id)] });
      }
      writeJson(path, preparation === "background normalization"
        ? ["earlier", "newer"]
        : { unread: ["earlier", "newer"], dialogueOnly: true });
      if (preparation === "unknown first") {
        assert.equal(await backgroundManagerUnread(project, ["unknown"]), false);
      }
      if (preparation === "background normalization") {
        assert.equal(await backgroundManagerUnread(project), true);
      }
      assert.equal(await backgroundManagerUnread(project, ["visible"]), true);
      assert.deepEqual(managerUnreadSnapshot(project), ["newer"]);
      const saved = JSON.parse(readFileSync(path, "utf8"));
      assert.equal(saved.through.at, 2);
      assert.deepEqual(Object.keys(saved.positions), ["newer"]);
    });
  }
});

test("board snapshots normalize legacy unread markers without losing the read position", async t => {
  const project = fixture(t);
  const path = join(project, ".tasks", "manager-unread.json");
  const run = randomUUID();
  const notice = randomUUID();
  const reply = (id: string) => ({
    id, type: "agentMessage", title: "", text: id, phase: "final_answer", status: "completed",
  } as const);
  saveManagerHistory(project, 1, run, { lane: "chat", items: [reply("seen"), reply("pending")] });
  saveManagerHistory(project, 2, notice, { lane: "notice", items: [reply(notice), reply("pending")] });
  const through = { at: 1, file: "0000000000001-" + run + ".json", index: 0 };
  writeJson(path, { unread: ["pending", notice, "interrupted-delivery"], through });

  assert.equal(managerUnreadSnapshot(project), undefined);
  await assert.rejects(backgroundManagerUnread(project, undefined, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(managerUnreadSnapshot(project), undefined);
  assert.equal(await backgroundManagerUnread(project), true);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(saved, {
    unread: ["pending", "interrupted-delivery"],
    through,
    dialogueOnly: true,
    positions: { pending: { ...through, index: 1 } },
  });

  // An unrelated unreadable history entry must not affect a normalized counter.
  writeFileSync(join(project, ".tasks", "manager-chat", "0000000000003-" + randomUUID() + ".json"), "{");
  assert.deepEqual(managerUnreadSnapshot(project), ["pending", "interrupted-delivery"]);
  assert.equal(saveManagerHistory(project, 4, randomUUID(), { lane: "chat", items: [reply("new")] }), true);
  assert.deepEqual(managerUnreadSnapshot(project), ["pending", "interrupted-delivery", "new"]);
});

test("the receipt worker retries a locked legacy state and keeps new and interrupted replies", async t => {
  const project = fixture(t);
  const board = join(project, ".tasks");
  const path = join(board, "manager-unread.json");
  const reply = (id: string, at: number) => ({
    id, at: new Date(at).toISOString(), type: "agentMessage", title: "", text: id,
    phase: "final_answer", status: "completed",
  } as const);
  saveManagerHistory(project, 2, randomUUID(), { lane: "chat", items: [reply("seen", 20)] });
  saveManagerHistory(project, 3, randomUUID(), { lane: "chat", items: [reply("earlier-event", 10)] });
  writeJson(path, { unread: ["interrupted", "seen", "earlier-event"], dialogueOnly: true });

  await withRuntimeLock(board, async () => {
    await assert.rejects(backgroundManagerUnread(project, ["seen"]), { code: "BOARD_BUSY" });
  });
  assert.deepEqual(managerUnreadSnapshot(project), ["interrupted", "seen", "earlier-event"]);
  saveManagerHistory(project, 1, randomUUID(), { lane: "chat", items: [reply("arrival", 30)] });
  assert.equal(await backgroundManagerUnread(project, ["seen"]), true);
  assert.deepEqual(managerUnreadSnapshot(project), ["interrupted", "arrival"]);

  writeFileSync(join(board, "manager-chat", "0000000000004-" + randomUUID() + ".json"), "{");
  assert.equal(await backgroundManagerUnread(project, ["arrival"]), true);
  assert.deepEqual(managerUnreadSnapshot(project), ["interrupted"]);
});

test("a background answer can still be followed by a provider error", async t => {
  const project = fixture(t);
  const start = Date.now();
  const id = randomUUID();
  const run = {
    lane: "work" as const,
    background: { reason: "review" as const, tasks: ["T-0001"] },
    items: [{
      id: randomUUID(), type: "agentMessage", title: "", text: "Done",
      status: "completed", phase: "final_answer" as const,
    }],
  };
  saveManagerHistory(project, start, id, run);
  const pending = await backgroundManagerPage(project, null);
  assert.deepEqual(pending?.turns.map(turn => [turn.runId, turn.outcome]), [[id, undefined]]);
  const outcome = { status: "interrupted" as const, reason: "Offline" };
  saveManagerHistory(project, start, id, { ...run, outcome });
  const failed = await backgroundManagerPage(project, null);
  assert.deepEqual(failed?.turns.map(turn => [turn.runId, turn.outcome]), [[id, outcome]]);
});

test("background pages isolate boards and skip dialogue, goal and notices across page boundaries", async t => {
  const project = fixture(t);
  const other = fixture(t);
  const start = Date.now();
  const id = randomUUID();
  const item: BoardActivity = { id, type: "agentMessage", title: "", text: "Done", status: "completed", phase: "final_answer" };
  saveManagerHistory(other, start, randomUUID(), { lane: "work", items: [item] });
  saveManagerHistory(project, start, id, { lane: "work", items: [item] });
  for (let i = 1; i <= 20; i++) {
    saveManagerHistory(project, start + i, randomUUID(), {
      lane: "work", background: { reason: "acceptance", tasks: ["T-0001"] },
      outcome: { status: "interrupted", reason: "Offline" }, items: [],
    });
    saveManagerHistory(project, start + i + 50, randomUUID(), { lane: "work", goalId: "goal", items: [item] });
  }
  for (const lane of ["chat", "notice"] as const) {
    saveManagerHistory(project, start + 100, randomUUID(), { lane, items: [item] });
  }
  const first = await backgroundManagerPage(project, null);
  assert.equal(first?.turns.length, 20);
  assert.ok(first?.turns.every(turn => turn.background?.reason === "acceptance" && turn.outcome?.reason === "Offline"));
  assert.ok(first?.nextCursor);
  const older = await backgroundManagerPage(project, first.nextCursor);
  assert.deepEqual(older?.turns.map(turn => [turn.runId, turn.startedAt, turn.outcome?.status]), [[id, start, "completed"]]);
  assert.equal(older?.nextCursor, null);
  await assert.rejects(backgroundManagerPage(project, "local:../other"), /Invalid manager history cursor/);
});
