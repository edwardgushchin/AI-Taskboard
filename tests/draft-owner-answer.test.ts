import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { addChatMessage } from "../src/cli/archive.ts";
import { type Task, type TaskEvent } from "../src/cli/model.ts";
import { initializeBoard } from "../src/cli/storage.ts";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { saveManagerHistory } from "../src/desktop/manager-history.ts";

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
      command, id, "--stdin"], { input: JSON.stringify(input), encoding: "utf8", windowsHide: true });
    const output = JSON.parse(result.stdout);
    assert.equal(output.error?.code, failure, result.stdout);
    return output.data;
  }
  return { task, store, reply, saveReply, finish, cli, ask };
}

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
