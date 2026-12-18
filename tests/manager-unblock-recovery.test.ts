import assert from "node:assert/strict";
import { test } from "node:test";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { allowsSavedEdit, ownerManagerEdit, remainingBoardTagEdits } from "../src/desktop/manager-saved-edit.ts";
import { dependsOn, hasUntrackedTurnEffects, ownerDialogueUnblocks, ownerUnblockSteps } from "../src/desktop/manager-unblock-recovery.ts";

test("saved authorization requires explicit unblock commands with valid task references", () => {
  assert.deepEqual(ownerUnblockSteps("разблокируй т50; независимо разблокируй #T-0051"), [
    { id: "T-0050", independent: false },
    { id: "T-0051", independent: true },
  ]);
  assert.deepEqual(ownerUnblockSteps("unblock T-0050\nthen unblock T-0051"), [
    { id: "T-0050", independent: false },
    { id: "T-0051", independent: false },
  ]);
  for (const text of [
    "разблокируй т50a",
    "разблокируй т5e1",
    "разблокируй т0x32",
    "разблокируй т0",
    "разблокируй т9007199254740992",
    "разблокируй т50; разблокируй T-0050",
    "Можно ли разблокировать т50?",
    "> разблокируй т50",
  ]) {
    assert.equal(ownerUnblockSteps(text), undefined, text);
  }
  assert.deepEqual(ownerUnblockSteps("разблокируй т50"), [{ id: "T-0050", independent: false }]);
  assert.deepEqual(ownerUnblockSteps("сними блокировку с #T-0050"), [{ id: "T-0050", independent: false }]);
  assert.equal(ownerUnblockSteps("Обнови теги всей доски"), undefined);
  assert.deepEqual(ownerUnblockSteps("Пожалуйста, разблокируй T-0050"), [{ id: "T-0050", independent: false }]);
});

test("saved tag edits and pauses constrain the action, target, revision and fields", () => {
  const cards = [{ id: "T-0050", title: "Демо" }];
  assert.deepEqual(ownerManagerEdit("Исправь теги T-0050: обзор, Linux", cards),
    { kind: "tags", id: "T-0050", tags: ["обзор", "Linux"] });
  assert.deepEqual(ownerManagerEdit("Поставь работу над «Демо» на паузу", cards), { kind: "pause", id: "T-0050" });
  assert.deepEqual(ownerManagerEdit("Поставь работу над Другим проектом на паузу", cards),
    { kind: "pause", unresolved: "Другим проектом" });
  const tags = { kind: "tags" as const, id: "T-0050", tags: ["Linux"], revisions: { "T-0050": 3 }, queueRevision: 8 };
  const update = { id: "T-0050", revision: 3, tags: ["Linux"] };
  assert.equal(allowsSavedEdit(tags, "task_update", update), true);
  assert.equal(allowsSavedEdit(tags, "task_update", { ...update, title: "Подмена" }), false);
  assert.equal(allowsSavedEdit(tags, "task_update", { ...update, revision: 4 }), false);
  assert.equal(allowsSavedEdit(tags, "task_update", { ...update, tags: ["Другой тег"] }), false);
  const pause = { kind: "pause" as const, id: "T-0050", revisions: { "T-0050": 3 }, queueRevision: 8 };
  assert.equal(allowsSavedEdit(pause, "board_auto_queue", { revision: 8, hold: ["T-0050"] }), true);
  assert.equal(allowsSavedEdit(pause, "board_auto_queue", { revision: 8, hold: ["T-0051"] }), false);
  assert.equal(allowsSavedEdit(pause, "board_auto_queue", { revision: 8, paused: true }), false);
  assert.equal(allowsSavedEdit(pause, "task_set_executor_access", { revision: 8, hold: ["T-0050"] }), false);
});

test("a read-only follow-up keeps the current dialogue's explicit unblock authority", () => {
  assert.deepEqual(ownerDialogueUnblocks("разблокируй 12 таску"), ["T-0012"]);
  for (const number of ["12x", "1e2", "0x12", "12.0", "0", "12 или 13", "9999999999999999"]) {
    assert.deepEqual(ownerDialogueUnblocks("разблокируй " + number + " таску"), []);
  }
  assert.deepEqual(ownerDialogueUnblocks("Разблокируй T-0050 и покажи её статус"), ["T-0050"]);
  assert.deepEqual(ownerDialogueUnblocks("Разблокируй карточку T-0050"), ["T-0050"]);
  assert.deepEqual(ownerDialogueUnblocks("Разблокируй карточку T-0050 и покажи её статус"), ["T-0050"]);
  assert.deepEqual(ownerDialogueUnblocks("Please unblock T-0050; show its status"), ["T-0050"]);
  assert.equal(ownerUnblockSteps("Разблокируй T-0050 и покажи её статус"), undefined);
  for (const request of [
    "Разблокируй T-0050x и покажи её статус",
    "Разблокируй карточку T-0050x",
    "Не разблокируй T-0050 и покажи её статус",
    "Покажи статус и процитируй «разблокируй T-0050»",
    "Обнови теги всей доски",
  ]) {
    assert.deepEqual(ownerDialogueUnblocks(request), [], request);
  }
});

test("board tag reconciliation requires one recorded review per card in the saved scope", () => {
  const requestId = "d57a1313-a5f9-4fe9-82d7-dce346d6bc00";
  const original = createTask("T-0050", { title: "Теги", tags: ["готово"] });
  const input = {
    actor: "manager",
    managerRequestId: requestId,
    revision: original.revision,
    preserveStatus: true,
    tags: original.tags,
  };
  const reviewed = changeTask(original, "update", input);
  assert.deepEqual(reviewed.tags, original.tags);
  assert.equal(reviewed.history.at(-1)?.managerRequestId, requestId);
  assert.equal(changeTask(reviewed, "update", input), reviewed);
  const revisions = { "T-0050": 1, "T-0051": 1, "T-0052": 1, "T-0053": 1 };
  const cards = {
    "T-0050": reviewed,
    "T-0051": original,
    "T-0052": { ...original, revision: 2 },
  } as Record<string, typeof original>;
  assert.deepEqual(remainingBoardTagEdits(revisions, requestId, id => cards[id]), {
    remaining: 3,
    eligible: { "T-0051": 1 },
  });
});

test("independence requires a complete dependency graph with no indirect connection", () => {
  const graph: Record<string, string[]> = {
    "T-0050": [],
    "T-0051": ["T-0052"],
    "T-0052": ["T-0050"],
    "T-0053": [],
    "T-0054": ["T-0055"],
  };
  const read = (id: string) => graph[id];
  assert.equal(dependsOn("T-0051", "T-0050", read), true);
  assert.equal(dependsOn("T-0053", "T-0050", read), false);
  assert.equal(dependsOn("T-0054", "T-0050", read), true);
});

test("provider history with untracked effects does not authorize another write", () => {
  assert.equal(hasUntrackedTurnEffects([
    { type: "reasoning" },
    { type: "dynamicToolCall", tool: "task_show" },
    { type: "mcpToolCall", tool: "board_auto_queue", server: "ai_taskboard", arguments: {} },
  ]), false);
  for (const item of [
    { type: "commandExecution" },
    { type: "mcpToolCall", tool: "task_unblock", server: "external" },
    { type: "mcpToolCall", tool: "board_auto_queue", server: "ai_taskboard", arguments: { paused: true } },
  ]) {
    assert.equal(hasUntrackedTurnEffects([item]), true);
  }
});

test("unblock records the originating manager request exactly once", () => {
  const task = createTask("T-0050", { title: "Восстановление", tags: ["проверка"] });
  const blocked = changeTask(task, "block", {
    reason: "Ожидает решения",
    condition: "Команда владельца",
    actor: "manager",
    allowUnstarted: true,
    revision: task.revision,
  });
  const input = {
    actor: "manager",
    reason: "Поручение владельца",
    revision: blocked.revision,
    managerRequestId: "568b2e36-97ce-4a36-a4c9-5452b1972387",
  };
  const applied = changeTask(blocked, "unblock", input);
  const repeated = changeTask(applied, "unblock", input);
  assert.equal(repeated, applied);
  assert.equal(applied.status, "draft");
  assert.equal(applied.history.filter(event => event.action === "unblock").length, 1);
  assert.equal(applied.history.at(-1)?.managerRequestId, input.managerRequestId);

  const blockedAgain = changeTask(applied, "block", {
    reason: "Новый блокер",
    condition: "Решение нового блокера",
    actor: "manager",
    allowUnstarted: true,
    revision: applied.revision,
  });
  assert.equal(changeTask(blockedAgain, "unblock", { ...input, revision: blockedAgain.revision }), blockedAgain);
});
