import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { legacyDraftTurn, recoveringLegacyDraftTurn, restoreUsageFailure, resumeLegacyDraft } from "../src/cli/legacy-draft-discussion.ts";
import { record, type Task } from "../src/cli/model.ts";
import { createTask } from "../src/cli/tasks.ts";

function oldDraft(): Task {
  const { task } = JSON.parse(readFileSync(new URL("./fixtures/electron2d-t0177-pre-retry.json", import.meta.url), "utf8"));
  return { ...createTask("T-0001", { actor: "user", title: "Review the edited description" }), ...task,
    draftDiscussion: { phase: "recovering", reason: "unlinked" } };
}

test("a saved recovering draft still links the failed attempt after an edit and a comment", () => {
  const card = oldDraft();
  const original = legacyDraftTurn(card);
  assert.ok(original?.first && original.terminal);
  assert.equal(original.revised, false);

  const updated = record({ ...card, description: "Export the current results." }, "update", "manager");
  const recovering = record(updated, "draft-discussion-recovering", "agent");
  const commented = record(recovering, "comment", "agent");
  assert.deepEqual(commented.history.slice(-5).map(event => event.action), [
    "draft-discussion-running",
    "draft-discussion-failed",
    "update",
    "draft-discussion-recovering",
    "comment",
  ]);
  assert.deepEqual(recoveringLegacyDraftTurn(commented), { ...original, revised: true });
});

test("uncertain usage, a newer attempt and a modern request cannot be rebound to an old turn", () => {
  const card = oldDraft();
  assert.ok(recoveringLegacyDraftTurn(card)?.terminal);
  const rows = card.tokenUsage!.reports[0].records;
  rows.push({ ...rows[0], turnId: randomUUID() });
  assert.equal(recoveringLegacyDraftTurn(card), undefined);
  rows.pop();
  const row = rows[0];
  rows[0] = { ...row, completedAt: undefined };
  assert.equal(recoveringLegacyDraftTurn(card), undefined);
  rows[0] = row;
  card.history.push({ at: card.updatedAt, action: "draft-discussion-running", actor: "agent" });
  assert.equal(recoveringLegacyDraftTurn(card), undefined);
  card.history.pop();
  card.draftDiscussion = { phase: "recovering", reason: "unconfirmed", request: {
    threadId: randomUUID(), clientId: randomUUID(), model: "test", effort: "medium", revision: card.revision,
  } };
  assert.equal(recoveringLegacyDraftTurn(card), undefined);
});

test("a question sent by the interrupted attempt waits for its manager and a later reply starts a new handoff", () => {
  const card = oldDraft();
  const failed = card.history.pop()!;
  const question = card.history.push({ at: failed.at, action: "coordination", actor: "agent", text: "Which format?",
    messageKind: "question", expertMessage: { from: card.id, to: "manager" } });
  card.history.push(failed);
  assert.equal(recoveringLegacyDraftTurn(card)?.first, true);
  const waiting = resumeLegacyDraft(card, true);
  assert.equal(waiting.draftDiscussion, undefined);
  assert.equal(waiting.awaitingAnswer, true);
  const managerReply = card.history.push({ at: failed.at, action: "coordination", actor: "manager", text: "CSV",
    messageKind: "decision", expertMessage: { from: "manager", to: card.id, replyTo: question } });
  card.draftDiscussion = { phase: "recovering", reason: "unlinked", managerReply };
  const turn = recoveringLegacyDraftTurn(card);
  assert.ok(turn?.first && turn.revised);
  const handoff = resumeLegacyDraft(card, turn.first);
  assert.equal(handoff.draftDiscussion?.phase, "queued");
  assert.equal(handoff.draftDiscussion.managerReply, managerReply);
  assert.equal(handoff.draftDiscussion.readOnlyReplay, undefined);
  assert.deepEqual(handoff.history.slice(0, -1), card.history);
});

test("a foreign usage failure checks the previous turn and respects owner questions and later activity", () => {
  const task = oldDraft();
  const reason = "Invalid token usage for T-0050.";
  task.draftDiscussion = { phase: "failed", reason };
  const turn = legacyDraftTurn(task);
  assert.ok(turn);
  const waiting = { ...task, awaitingOwnerAnswer: true };
  restoreUsageFailure(waiting);
  assert.equal(waiting.draftDiscussion?.phase, "failed");
  const edited = record(task, "update", "user");
  restoreUsageFailure(edited);
  assert.equal(edited.draftDiscussion?.phase, "failed");
  const ambiguous = structuredClone(task);
  const rows = ambiguous.tokenUsage!.reports[0].records;
  rows.push({ ...rows[0], turnId: randomUUID() });
  restoreUsageFailure(ambiguous);
  assert.equal(ambiguous.draftDiscussion?.phase, "recovering");
  assert.equal(recoveringLegacyDraftTurn(ambiguous), undefined);
  restoreUsageFailure(task);
  assert.equal(task.draftDiscussion?.phase, "recovering");
  assert.deepEqual(recoveringLegacyDraftTurn(task), turn);
});

test("draft retries respect quotas and only usage recovery waits an extra minute", async () => {
  const source = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
  const scheduler = source.slice(source.indexOf("function scheduleDraftDiscussions()"),
    source.indexOf("let checkingDraftDiscussions"));
  const now = Date.now();
  const draft = {
    id: "T-0001", status: "draft", updatedAt: new Date(now).toISOString(),
    draftDiscussion: { phase: "queued", usageRecovery: true },
  };
  const other = { ...draft, id: "T-0002", draftDiscussion: { phase: "queued", readOnlyReplay: true } };
  const tasks = [draft, other];
  const started: string[] = [];
  let elapsed = 0;
  let paused = true;
  let overBudget = false;
  const schedule = runInNewContext(scheduler + "\nscheduleDraftDiscussions", {
    subscriptions: new Map([["project", { board: { project: "project", tasks } }]]),
    restoredDraftDiscussions: 0,
    maxRestoredDraftDiscussions: 1,
    lastDraftDiscussionProject: undefined,
    agentSlots: { entries: () => [] },
    isManual: () => false,
    projectClosing: () => false,
    quotaPlanPaused: () => paused,
    boardBudgetFailure: () => overBudget,
    Date: { now: () => now + elapsed, parse: Date.parse },
    runDraftDiscussion: async (_project: string, id: string) => {
      started.push(id);
    },
  });
  schedule();
  assert.deepEqual(started, []);
  paused = false;
  overBudget = true;
  schedule();
  assert.deepEqual(started, []);
  overBudget = false;
  schedule();
  await new Promise(resolve => setImmediate(resolve));
  tasks.pop();
  for (elapsed = 0; elapsed < 60_000; elapsed += 1000) {
    schedule();
  }
  assert.deepEqual(started, [other.id]);
  schedule();
  assert.deepEqual(started, [other.id, draft.id]);
});
