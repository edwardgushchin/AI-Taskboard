import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { legacyDraftTurn, recoveringLegacyDraftTurn, resumeLegacyDraft } from "../src/cli/legacy-draft-discussion.ts";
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
