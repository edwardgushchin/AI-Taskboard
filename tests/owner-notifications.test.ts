import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { BoardSettings, Task, TaskEvent } from "../src/cli/model.ts";
import { taskNoticeHistory } from "../src/cli/task-messages.ts";
import { boardIsVisible, OwnerNotifications } from "../src/desktop/owner-notifications.ts";
import { codexLimitSnapshot } from "../src/desktop/provider-limits.ts";

function profile(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "owner-notifications-"));
  t.after(() => rmSync(folder, { recursive: true }));
  return () => new OwnerNotifications(join(folder, "notifications.json"));
}

test("confirmed resets persist across restart and identify a replacement at the same count", t => {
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
  assert.equal(notices.observeReset(snapshot("a", 1)), undefined);
  assert.equal(notices.unread.length, 2);
  assert.equal(notices.markRead(notices.unread[0].id), true);
  assert.equal(open().unread.length, 1);
});

test("board snapshots baseline history, preserve offline events, and apply the effective acceptance mode", t => {
  const open = profile(t);
  const done: TaskEvent = { at: "2026-01-01", action: "accept", actor: "user", from: "review", to: "done" };
  const question: TaskEvent = {
    at: "2026-01-01", action: "coordination", actor: "manager", messageKind: "question",
    expertMessage: { from: "manager", to: "owner" },
  };
  const settings = { reviewMode: "human" } as BoardSettings;
  const human = {
    id: "T-0001", createdAt: "2026-01-01", title: "Human", status: "review" as const, reviewSubmissionSequence: 1,
  };
  const hybrid = {
    ...human, id: "T-0002", title: "Hybrid", reviewModeOverride: { mode: "reviewer-human" } as Task["reviewModeOverride"],
  };
  const reviewer = {
    ...human, id: "T-0003", title: "Reviewer", reviewModeOverride: { mode: "reviewer" } as Task["reviewModeOverride"],
  };
  const historical = { ...human, id: "T-0004", status: "done" as const, ownerNoticeHistory: taskNoticeHistory({ history: [done] }) };
  let notices = open();
  const observe = (tasks: Parameters<OwnerNotifications["observeBoard"]>[4]) =>
    notices.observeBoard("board", "project", "Board name", settings, tasks);

  assert.deepEqual(observe([historical]), []);
  assert.deepEqual(observe([historical, human, hybrid, { ...reviewer, reviewApproved: true }]).map(item => item.task?.id),
    ["T-0001"]);
  assert.deepEqual(observe([human, { ...hybrid, reviewApproved: true }]).map(item => item.kind), ["acceptance"]);
  assert.deepEqual(observe([human, { ...hybrid, reviewApproved: true }]), []);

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
  assert.ok(entries.every(item => item.task?.id === reviewer.id && item.task.title === reviewer.title && item.board === "Board name"));
  notices.boardQuestion("manager-question", "project", "Board name");
  assert.equal(notices.markRead("manager-question"), true);
  assert.equal(notices.markRead("manager-question"), false);
  notices = open();
  assert.deepEqual(observe([completed, historical]), []);
  assert.equal(notices.unread.length, 5);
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
