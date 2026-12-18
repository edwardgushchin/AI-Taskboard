import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { TaskEvent } from "../src/cli/model.ts";
import { taskNoticeHistory } from "../src/cli/task-messages.ts";
import { boardIsVisible, OwnerNotifications, windowsOwnerNoticeId, windowsOwnerToast } from "../src/desktop/owner-notifications.ts";
import { codexLimitSnapshot } from "../src/desktop/provider-limits.ts";

function profile(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "owner-notifications-"));
  t.after(() => rmSync(folder, { recursive: true }));
  return () => new OwnerNotifications(join(folder, "notifications.json"));
}

test("a Windows toast binds native activation to the saved notice and escapes XML text", () => {
  const id = "a7c3a320-8eb4-4bb2-bf02-fd08996b2592";
  const title = 'Доска "А & Б"';
  const body = "T-0001 · <вопрос>\n emoji 🙂 &amp;\u0000";
  const toast = windowsOwnerToast(id, title, body);

  assert.equal(toast.id, id);
  assert.equal(toast.title, title);
  assert.equal(toast.body, body);
  assert.ok(toast.toastXml.startsWith(`<toast launch="type=click&amp;tag=${id}">`));
  assert.ok(toast.toastXml.includes("<text>Доска &quot;А &amp; Б&quot;</text>"));
  assert.ok(toast.toastXml.includes("<text>T-0001 · &lt;вопрос&gt;\n emoji 🙂 &amp;amp;</text>"));
});

test("Windows activation accepts only a complete saved notice ID on a body click", () => {
  const id = "a7c3a320-8eb4-4bb2-bf02-fd08996b2592";
  const args = "type=click&tag=" + id;
  assert.equal(windowsOwnerNoticeId({ type: "click", arguments: args }), id);
  assert.equal(windowsOwnerNoticeId({ type: "action", arguments: args }), undefined);
  for (const malformed of [
    "",
    "type=click&tag=transient-" + id,
    "type=click&tag=z" + id.slice(1),
    args + "\n",
    args + "&tag=" + id,
  ]) {
    assert.equal(windowsOwnerNoticeId({ type: "click", arguments: malformed }), undefined);
  }
  assert.equal(windowsOwnerNoticeId({ type: "click", arguments: args }), id);
});

test("confirmed resets persist across restart and detect new IDs at any balance", t => {
  const open = profile(t);
  const snapshot = (account: string, count: unknown, ids: string[] = []) => ({
    ...codexLimitSnapshot({
      rateLimitResetCredits: {
        availableCount: count,
        credits: ids.map(id => ({ id, status: "available", expiresAt: null })),
      },
    }),
    resetObservationAccount: account,
  });

  let notices = open();
  assert.equal(notices.observeReset(snapshot("a", 0)), undefined);
  assert.equal(notices.observeReset(snapshot("a", "1x")), undefined);
  assert.equal(notices.observeReset(snapshot("a", "0x1")), undefined);
  assert.equal(notices.observeReset({ ...snapshot("a", 5), state: "error" }), undefined);

  notices = open();
  assert.equal(notices.observeReset(snapshot("a", 1))?.kind, "codexReset");
  assert.equal(notices.observeReset(snapshot("a", 1, ["first"])), undefined);
  assert.equal(notices.observeReset(snapshot("a", 1, ["first"])), undefined);
  assert.equal(notices.observeReset(snapshot("a", 1, ["second"]))?.kind, "codexReset");
  assert.equal(notices.observeReset(snapshot("a", 0)), undefined);
  assert.equal(notices.observeReset(snapshot("b", 2, ["one", "two"])), undefined);
  assert.equal(notices.observeReset(snapshot("b", 2, ["two", "one"])), undefined);
  assert.equal(notices.observeReset(snapshot("b", 1, ["two"])), undefined);
  assert.equal(notices.observeReset(snapshot("b", 2, ["two", "three"]))?.kind, "codexReset");
  notices = open();
  assert.equal(notices.observeReset(snapshot("b", 1, ["four"]))?.kind, "codexReset");
  assert.equal(notices.observeReset(snapshot("b", 1, ["four"])), undefined);
  assert.equal(notices.observeReset(snapshot("a", 1)), undefined);
  assert.equal(notices.unread.length, 4);
  assert.equal(notices.markRead(notices.unread[0].id), true);
  assert.equal(open().unread.length, 3);
});

test("board snapshots baseline history, preserve offline events, and deduplicate actionable acceptance", t => {
  const open = profile(t);
  const done: TaskEvent = { at: "2026-01-01", action: "accept", actor: "user", from: "review", to: "done" };
  const question: TaskEvent = {
    at: "2026-01-01", action: "coordination", actor: "manager", messageKind: "question",
    expertMessage: { from: "manager", to: "owner" },
  };
  const waiting = {
    id: "T-0001", createdAt: "2026-01-01", title: "Waiting", reviewSubmissionSequence: 1,
  };
  const ready = { ...waiting, id: "T-0002", title: "Ready", ownerAcceptanceReady: true as const };
  const reviewer = { ...waiting, id: "T-0003", title: "Reviewer" };
  const historical = { ...waiting, id: "T-0004", ownerNoticeHistory: taskNoticeHistory({ history: [done] }) };
  let notices = open();
  const observe = (tasks: Parameters<OwnerNotifications["observeBoard"]>[3]) =>
    notices.observeBoard("board", "project", "Board name", tasks);

  assert.deepEqual(observe([historical]), []);
  assert.deepEqual(observe([historical, waiting, ready, reviewer]).map(item => item.task?.id), ["T-0002"]);
  const current = { ...waiting, ownerAcceptanceReady: true as const };
  assert.deepEqual(observe([current, ready]).map(item => item.kind), ["acceptance"]);
  assert.deepEqual(observe([current, ready]), []);

  notices = open();
  const completed = {
    ...reviewer,
    status: "done" as const,
    ownerNoticeHistory: taskNoticeHistory({ history: [
      { ...done, action: "review-approve", to: "review" },
      { ...question, expertMessage: { from: "agent", to: "manager" } },
      question,
      { ...question, action: "chat", actor: "agent", ownerQuestion: true },
      done,
    ] }),
  };
  const entries = observe([completed, historical]);
  assert.deepEqual(entries.map(item => item.kind), ["done", "taskQuestion", "taskQuestion"]);
  assert.deepEqual(entries.map(item => item.questionSequence), [undefined, 4, 3]);
  assert.ok(entries.every(item => item.task?.id === reviewer.id && item.task.title === reviewer.title && item.board === "Board name"));
  assert.deepEqual(open().unread.slice(0, 3), entries);
  notices.boardQuestion("manager-question", "project", "Board name", "Which board should open?");
  assert.equal(open().source("manager-question")?.boardQuestionText, "Which board should open?");
  assert.equal(notices.markRead("manager-question"), true);
  assert.equal(notices.markRead("manager-question"), false);
  notices = open();
  assert.deepEqual(observe([completed, historical]), []);
  assert.equal(notices.unread.length, 5);
});

test("legacy question notices resolve only when a single history key identifies the question", t => {
  const folder = mkdtempSync(join(tmpdir(), "owner-notifications-legacy-"));
  t.after(() => rmSync(folder, { recursive: true }));
  const file = join(folder, "notifications.json");
  const first = { id: "first", project: "project", kind: "taskQuestion", task: { id: "T-0001", title: "First" } };
  const second = { id: "second", project: "project", kind: "taskQuestion", task: { id: "T-0002", title: "Second" } };
  const createdAt = "2026-01-01";
  writeFileSync(file, JSON.stringify({
    boards: {
      board: [
        ["T-0001", createdAt, "taskQuestion", 21],
        ["T-0002", createdAt, "taskQuestion", 23],
        ["T-0002", createdAt, "taskQuestion", 26],
      ].map(event => JSON.stringify(event)),
    },
    unread: [first, second],
  }));
  const notices = new OwnerNotifications(file);
  assert.deepEqual(notices.source("first", "board"), {
    ...first, task: { ...first.task, createdAt }, questionSequence: 21,
  });
  assert.deepEqual(notices.source("second", "board"), second);
  assert.deepEqual(notices.source("first", "unavailable"), first);
  assert.equal(notices.markRead("first"), true);
  assert.equal(notices.markRead("first"), false);
  assert.deepEqual(new OwnerNotifications(file).unread, [second]);
});

test("only a focused, visible window showing the relevant active board suppresses the toast", () => {
  const active = { focused: true, visible: true, minimized: false, project: "a", codexBoard: true };
  const inactive = { ...active, focused: false };
  const otherTab = { ...active, project: "b" };
  const manual = { ...otherTab, codexBoard: false };
  assert.equal(boardIsVisible([inactive, active], "a"), true);
  assert.equal(boardIsVisible([inactive, otherTab], "a"), false);
  assert.equal(boardIsVisible([inactive, otherTab]), true);
  assert.equal(boardIsVisible([inactive, manual]), false);
  assert.equal(boardIsVisible([{ ...active, minimized: true }], "a"), false);
  assert.equal(boardIsVisible([{ ...active, visible: false }]), false);
  assert.equal(boardIsVisible([inactive], "a"), false);
});
