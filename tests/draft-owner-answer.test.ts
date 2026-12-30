import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { addChatMessage } from "../src/cli/archive.ts";
import { readBoardProjectRules, writeBoardProjectRules } from "../src/cli/board-agents.ts";
import { managerInbox, taskNoticeHistory, taskQuestionState } from "../src/cli/task-messages.ts";
import { OwnerNotifications } from "../src/desktop/owner-notifications.ts";
import { type Task, type TaskEvent } from "../src/cli/model.ts";
import { initializeBoard } from "../src/cli/storage.ts";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { saveManagerHistory } from "../src/desktop/manager-history.ts";
import { boardActions, boardMcpTools, reviewerTools } from "../src/desktop/board-actions.ts";

const id = "T-0110";
const question = "Сохранить вариант ПГР, перехватчик, сканер следа и помощь в суперкруизе из T-0060?";
const decision = "прежнее оснащение сохраняет функции и работает с новым двигателем. Основной дизайн-документ без упоминаний FSD";
const chat = { model: "fixture", effort: "low" };
const renderer = readFileSync(new URL("../src/desktop/chat.js", import.meta.url), "utf8");
const quoteMessage = runInNewContext(renderer.slice(renderer.indexOf("function quoteMessage("),
  renderer.indexOf("function chatQuoteDraft(")) + "\nquoteMessage");
const verdict = {
  ...chat, actor: "agent", draftDiscussion: true, awaitingAnswer: false,
  awaitingOwnerAnswer: false, dialogueAudience: "owner", text: "Функции сохранены. Ссылки проверены. Готово.",
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "draft-owner-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const store = initializeBoard({ root, directory: join(root, ".tasks"), repository: null }, value => value);
  const at = "2026-12-08T09:44:48.674Z";
  const event = (action: string): TaskEvent => ({ action, actor: "agent", at });
  const ask: TaskEvent = {
    ...event("chat"), ownerQuestion: true, text: question, chat: { ...chat, dialogueAudience: "owner" },
  };
  const draft = createTask(id, { title: "Прыжковый модуль", actor: "user" });
  draft.history.push(event("expert-plan"), event("draft-discussion-queued"), event("draft-discussion-running"), ask);
  draft.revision = 3;
  draft.awaitingOwnerAnswer = true;
  draft.awaitingAnswer = true;
  draft.draftConfirmed = false;
  const updated = changeTask(draft, "update", {
    actor: "manager", revision: 3, description: decision, note: "Ответ владельца: " + decision,
  });
  assert.equal(updated.revision, 4);
  assert.equal(updated.history.length, 6);
  updated.history[5].at = "2026-12-08T09:46:39.857Z";
  const task: Task = { ...updated, revision: 9, draftDiscussion: undefined };
  task.history.push(...["draft-discussion-running", "expert-plan", "expert-plan", "coordination", "coordination",
    "draft-discussion-queued", "draft-discussion-running"].map(action => ({
      ...event(action), at: "2026-12-08T09:47:00.000Z",
    })), { ...event("chat"), at: "2026-12-08T09:49:02.329Z", text: verdict.text,
      chat: { ...chat, dialogueAudience: "owner" } });
  assert.equal(task.history.length, 14);
  store.create(task);
  function reply(quote = question, answer = decision, card = id) {
    return saveReply(quoteMessage(card, [{ source: quote, comment: answer }]));
  }
  function saveReply(text: string) {
    const clientId = randomUUID();
    const at = "2026-12-08T09:46:38.000Z";
    saveManagerHistory(root, Date.parse(at), randomUUID(), {
      lane: "chat", message: { text, clientId, at, files: [] }, items: [],
    });
    return clientId;
  }
  function finish(revision = task.revision) {
    return addChatMessage(store, { ...task, draftDiscussion: { phase: "running" } }, { ...verdict, revision });
  }
  function cli(command: string, input: object, failure?: string): Task {
    const result = spawnSync(process.execPath, [resolve("src/cli/main.ts"), "--project", root, "--json",
      command, ...(command === "auto-queue" ? [] : [id]), "--stdin"],
    { input: JSON.stringify(input), encoding: "utf8", windowsHide: true });
    assert.ifError(result.error);
    const output = JSON.parse(result.stdout);
    assert.equal(output.error?.code, failure, result.stdout);
    return output.data;
  }
  return { task, store, reply, saveReply, finish, cli, ask, root };
}

const defer = { actor: "manager", revision: 9, question: 5, reason: "До этапа 10" };
const resolution = { actor: "manager", kind: "decision", to: id, text: "Нужен ответ владельца." };

test("manager dialogue defers a held question and CLI sees the reason without an owner answer", async t => {
  const { root, cli } = fixture(t);
  const name = "task_defer_owner_question";
  assert.ok(boardMcpTools.some(tool => tool.name === name));
  assert.ok(!reviewerTools.some(tool => tool.name === name));
  const signal = new AbortController().signal;
  const act = boardActions(root, [], [], signal, async () => assert.fail("Unexpected launch"),
    () => undefined, () => false, () => () => {}, async () => false, undefined, () => signal);
  const fields = { id, revision: defer.revision, question: defer.question, reason: defer.reason };
  const denied = await act(name, fields);
  assert.ok(!denied.ok && denied.error.code === "INVALID_INPUT");
  cli("auto-queue", { revision: 0, hold: [id] });
  const result = await act(name, fields);
  assert.ok(result.ok, JSON.stringify(result));
  const task = cli("show", {});
  assert.deepEqual(task.deferredOwnerQuestions, [{ question: defer.question }]);
  assert.equal(task.history.at(-1)?.text, defer.reason);
  assert.equal(task.history.at(-1)?.actor, "manager");
  assert.equal(task.status, "draft");
});

test("held draft defers one question, persists notices and reopens once after manager review", t => {
  const { cli, root, ask, store, task } = fixture(t);
  task.history.push({ ...ask, text: "Допуск для четырёх пар?" });
  task.criteria = ["Проверить четыре пары."];
  store.save(task);
  const notices = () => new OwnerNotifications(join(root, "notices.json"));
  notices().observeBoard(root, root, "Board", []);
  function observe(card: Task) {
    return notices().observeBoard(root, root, "Board", [{ ...card, ownerNoticeHistory: taskNoticeHistory(card) }]);
  }
  assert.equal(observe(task).length, 2);
  cli("defer-owner-question", defer, "INVALID_INPUT");
  cli("auto-queue", { revision: 0, hold: [id] });
  for (const invalid of [{ actor: "agent" }, { question: "5e0" }, { question: "5x" }, { reason: " " }]) {
    cli("defer-owner-question", { ...defer, ...invalid }, "INVALID_INPUT");
  }
  const first = cli("defer-owner-question", defer);
  check(first, true);
  assert.deepEqual(first.history.slice(0, -1), task.history);
  const event = first.history.at(-1)!;
  assert.equal(event.actor, "manager");
  assert.equal(event.deferredQuestion, 5);
  assert.equal(event.text, defer.reason);
  assert.ok(Date.parse(event.at));
  assert.deepEqual(observe(first), []);
  assert.deepEqual(notices().unread.map(item => item.questionSequence), [15]);
  cli("defer-owner-question", defer, "REVISION_CONFLICT");
  cli("defer-owner-question", { ...defer, revision: 10 }, "INVALID_INPUT");
  cli("defer-owner-question", { ...defer, revision: 10, question: 15 });
  const held = cli("show", {});
  assert.equal(held.awaitingAnswer, false);
  assert.equal(held.awaitingOwnerAnswer, false);
  assert.equal(held.draftConfirmed, false);
  assert.equal(taskQuestionState(held).questionAudience, undefined);
  assert.deepEqual(observe(held), []);
  assert.deepEqual(notices().unread, []);
  cli("draft-discussion", { phase: "running", revision: held.revision }, "CHAT_CHANGED");
  cli("auto-queue", { revision: 1, release: [id] });
  cli("auto-queue", { revision: 2, release: [id] });
  const review = cli("show", {});
  assert.equal(taskQuestionState(review).questionAudience, "manager");
  const requests = (card: Task) => managerInbox([card]).filter(item => item.draftQuestion).map(item => item.sequence);
  assert.deepEqual(requests(review), [18, 19]);
  const input = { ...resolution, replyTo: 19, revision: review.revision };
  cli("expert-message", input, "INVALID_INPUT");
  cli("expert-message", { ...input, resolution: "withdraw", basis: task.criteria[0] }, "INVALID_INPUT");
  cli("expert-message", { ...input, resolution: "reopen" });
  const reopened = cli("show", {});
  check(reopened, true);
  assert.deepEqual(requests(reopened), [18]);
  assert.equal(reopened.history.at(-1)?.text, task.history[14].text);
  assert.deepEqual(reopened.criteria, task.criteria);
  assert.equal(observe(reopened).length, 1);
  assert.deepEqual(observe(cli("show", {})), []);
  cli("expert-message", { ...input, revision: reopened.revision, resolution: "reopen" }, "INVALID_INPUT");
  cli("expert-message", { ...input, revision: reopened.revision, replyTo: 18, resolution: "reopen" });
  const waiting = cli("show", {});
  assert.deepEqual(requests(waiting), []);
  assert.equal(waiting.deferredOwnerQuestions, undefined);
  assert.equal(taskQuestionState(waiting).questionAudience, "owner");
  assert.equal(observe(waiting).length, 1);
  cli("draft-discussion", { phase: "running", revision: waiting.revision }, "CHAT_CHANGED");
  assert.throws(() => changeTask(waiting, "approve", { actor: "user" }), /clarification/);
});

test("replacing a hold checks the current delegation for the original question", t => {
  const { cli, root, store } = fixture(t);
  const dependency = "T-0111";
  store.create(createTask(dependency, { title: "Этап 10", actor: "user" }));
  cli("auto-queue", { revision: 0, hold: [id] });
  cli("defer-owner-question", defer);
  cli("auto-queue", { revision: 1, replaceHold: { id, revision: 10, dependency } });
  const review = cli("show", {});
  assert.deepEqual(review.dependencies, [dependency]);
  const basis = "Менеджер решает: " + question;
  const input = {
    ...resolution, revision: review.revision, replyTo: review.history.length,
    resolution: "delegated", basis, text: "Сохраняем.",
  };
  cli("expert-message", input, "INVALID_INPUT");
  writeBoardProjectRules(root, { revision: readBoardProjectRules(root).revision, text: basis });
  cli("expert-message", input);
  const saved = cli("show", {});
  assert.equal(saved.history.at(-1)?.managerResolution?.question, 5);
  assert.equal(saved.draftDiscussion?.phase, "queued");
  assert.equal(saved.awaitingAnswer, false);
  assert.deepEqual(taskNoticeHistory(saved), []);
});

for (const { timing, quoted } of [
  { timing: "before", quoted: true },
  { timing: "after", quoted: true },
  { timing: "before", quoted: false },
  { timing: "after", quoted: false },
]) {
  const mode = quoted ? "with a quote" : "without a quote";
  test("owner answers the second question " + mode + " " + timing + " deferring the first", t => {
    const { cli, root, store, task, ask } = fixture(t);
    const second = "Включить проверку четырёх пар?";
    task.history.push({ ...ask, text: second });
    store.save(task);
    const basis = "Менеджер решает: " + question;
    writeBoardProjectRules(root, { revision: readBoardProjectRules(root).revision, text: basis });
    cli("auto-queue", { revision: 0, hold: [id] });
    if (timing === "after") {
      cli("defer-owner-question", defer);
    }
    const text = quoted ? quoteMessage("", [{ source: second, comment: "Да" }]) : "Да";
    const answered = cli("chat", {
      ...chat, actor: "user", text, revision: timing === "before" ? 9 : 10,
    });
    cli("defer-owner-question", { ...defer, revision: answered.revision, question: 15 }, "INVALID_INPUT");
    if (timing === "before") {
      cli("defer-owner-question", defer, "REVISION_CONFLICT");
      cli("defer-owner-question", { ...defer, revision: answered.revision });
    }
    cli("auto-queue", { revision: 1, release: [id] });
    const review = cli("show", {});
    cli("expert-message", {
      ...resolution, revision: review.revision, replyTo: review.history.length,
      resolution: "delegated", basis, text: "Сохраняем.",
    });
    const saved = cli("show", {});
    assert.equal(saved.history.at(-1)?.managerResolution?.question, 5);
    assert.deepEqual(saved.history[answered.history.length - 1], answered.history.at(-1));
    assert.equal(saved.deferredOwnerQuestions, undefined);
  });
}

test("a plain answer targets the remaining first question when the second is deferred", t => {
  const { cli, root, task, store, ask } = fixture(t);
  const second = "Когда выпуск?";
  task.history.push({ ...ask, text: second });
  store.save(task);
  const basis = "Менеджер решает: " + second;
  writeBoardProjectRules(root, { revision: readBoardProjectRules(root).revision, text: basis });
  cli("auto-queue", { revision: 0, hold: [id] });
  const held = cli("defer-owner-question", { ...defer, question: 15 });
  const answered = cli("chat", { ...chat, actor: "user", text: "Да", revision: held.revision });
  cli("defer-owner-question", { ...defer, revision: answered.revision }, "INVALID_INPUT");
  cli("auto-queue", { revision: 1, release: [id] });
  const review = cli("show", {});
  cli("expert-message", {
    ...resolution, revision: review.revision, replyTo: review.history.length,
    resolution: "delegated", basis, text: "После проверки.",
  });
  assert.equal(cli("show", {}).history.at(-1)?.managerResolution?.question, 15);
});

test("a quote of the first question protects it even after a newer question", t => {
  const { cli, root, task, store, ask } = fixture(t);
  task.history.push({ ...ask, text: "Когда выпуск?" });
  store.save(task);
  const basis = "Менеджер решает: " + question;
  writeBoardProjectRules(root, { revision: readBoardProjectRules(root).revision, text: basis });
  cli("auto-queue", { revision: 0, hold: [id] });
  const text = quoteMessage("Да", [{ source: question }]);
  const answered = cli("chat", { ...chat, actor: "user", text, revision: 9 });
  cli("defer-owner-question", { ...defer, revision: answered.revision }, "INVALID_INPUT");
  cli("expert-message", {
    ...resolution, revision: answered.revision, replyTo: 5, resolution: "delegated", basis,
  }, "INVALID_INPUT");
  cli("defer-owner-question", { ...defer, revision: answered.revision, question: 15 });
});

test("an owner reply between read and defer survives stale and refreshed attempts", t => {
  const { cli } = fixture(t);
  cli("auto-queue", { revision: 0, hold: [id] });
  const answered = cli("chat", { ...chat, actor: "user", text: "Да", revision: 9 });
  cli("defer-owner-question", defer, "REVISION_CONFLICT");
  cli("defer-owner-question", { ...defer, revision: answered.revision }, "INVALID_INPUT");
  assert.deepEqual(cli("show", {}).history, answered.history);
});

function check(task: Task, waiting: boolean) {
  assert.equal(task.status, "draft");
  assert.equal(task.awaitingAnswer, waiting);
  assert.equal(task.awaitingOwnerAnswer, waiting);
  assert.equal(task.draftConfirmed, !waiting);
}

test("T-0110 3 → 4 → 9 needs linked evidence and a fresh verdict", t => {
  const { task, cli, reply } = fixture(t);
  check(task, true);
  const retry = { phase: "queued", revision: 9 };
  cli("draft-discussion", retry, "CHAT_CHANGED");
  const messageId = reply();
  const queued = cli("draft-discussion", retry);
  check(queued, true);
  const started = cli("draft-discussion", { phase: "running", revision: queued.revision });
  const ready = cli("chat", { ...verdict, revision: started.revision });
  check(ready, false);
  assert.deepEqual(ready.history.at(-1)?.draftOwnerAnswers,
    [{ question: 5, messageId, update: 6, revision: started.revision }]);
});

test("foreign, unrelated, ambiguous and service messages preserve the wait", t => {
  const { task, reply, finish } = fixture(t);
  reply(question, decision, "T-0002");
  reply("Другой вопрос");
  check(finish(), true);
  reply();
  task.history[5].text = "Проверка ссылок завершена";
  check(finish(), true);
  task.history[5].text = "Ответ владельца: " + decision;
  task.description = "Изменённые требования";
  check(finish(), true);
  task.description = decision;
  reply(question, "Отменить");
  check(finish(), true);
});

test("a stale verdict cannot apply a decision and a second question stays open", t => {
  const { task, ask, reply, finish } = fixture(t);
  const messageId = reply();
  const stale = finish(8);
  check(stale, true);
  assert.equal(stale.draftDiscussion?.phase, "queued");
  task.history.push({ ...ask, text: "Когда выпуск?" });
  const partial = finish();
  check(partial, true);
  assert.deepEqual(partial.history.at(-1)?.draftOwnerAnswers, [{ question: 5, messageId, update: 6, revision: 9 }]);
});

test("an unrelated comment between questions cannot release the first owner wait", t => {
  const { task, ask, finish, reply } = fixture(t);
  task.history.splice(4, 0,
    { ...ask, text: "Когда выпуск?" },
    { action: "chat", actor: "user", at: ask.at, chat, text: "Добавлю ссылку позже." });
  const messageId = reply();
  const partial = finish();
  check(partial, true);
  assert.deepEqual(partial.history.at(-1)?.draftOwnerAnswers,
    [{ question: 7, messageId, update: 8, revision: 9 }]);
});

test("recovery accepts the renderer's independent question and comment fences", t => {
  const { task, store, reply, cli } = fixture(t);
  const source = question + "\n```ts\nconst count = 4;\n```";
  const comment = "Сохраняем последовательность ```` в примере.";
  task.history[4].text = source;
  task.history[5].text = "Ответ владельца: " + comment;
  task.description = comment;
  store.save(task);
  const messageId = reply(source, comment);
  const queued = cli("draft-discussion", { phase: "queued", revision: task.revision });
  const started = cli("draft-discussion", { phase: "running", revision: queued.revision });
  const ready = cli("chat", { ...verdict, revision: started.revision });
  check(ready, false);
  assert.deepEqual(ready.history.at(-1)?.draftOwnerAnswers,
    [{ question: 5, messageId, update: 6, revision: started.revision }]);
});

test("mismatched quote fences do not prove an owner decision", t => {
  const { saveReply, finish } = fixture(t);
  const text = quoteMessage(id, [{ source: question, comment: decision }]);
  saveReply(text + "`");
  check(finish(), true);
});

test("direct owner dialogue still confirms the draft", t => {
  const { task, store, ask, reply } = fixture(t);
  const user = addChatMessage(store, task, { ...chat, actor: "user", text: decision });
  const ready = addChatMessage(store, user, {
    ...verdict, draftDiscussion: false, confirmsDraft: true, revision: user.revision, replyTo: user.history.length - 1,
  });
  check(ready, false);
  assert.equal(ready.history.at(-1)?.ownerQuestionsResolved, true);
  const next = "Сохранить документацию?";
  ready.history.push({ ...ask, text: next }, { ...task.history[5] });
  reply(next);
  const reviewed = addChatMessage(store, {
    ...ready, awaitingAnswer: true, awaitingOwnerAnswer: true, draftConfirmed: false,
    draftDiscussion: { phase: "running" },
  }, { ...verdict, revision: ready.revision });
  check(reviewed, false);
});
