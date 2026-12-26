import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { readBoardProjectRules, writeBoardProjectRules } from "../../src/cli/board-agents.ts";
import { planNewTask } from "../../src/cli/expert-team.ts";
import { locateBoard, onBoard } from "../../src/cli/storage.ts";
import { createTask } from "../../src/cli/tasks.ts";
import { plannedDraft } from "./planned-draft.ts";

function editingCheck(pattern: string) {
  return `require('node:assert').match(require('node:fs').readFileSync('guide.md','utf8'), /${pattern}/)`;
}

export function useSkillHome(t: TestContext, root: string) {
  const previous = process.env.CODEX_HOME;
  const home = join(root, "local skills");
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = previous;
    }
  });
  return home;
}

export function installEditingSkills(t: TestContext, root: string) {
  const home = useSkillHome(t, root);
  const base = join(home, "skills", "humanizer");
  const ru = join(home, "plugins", "cache", "ilyautov-plugins", "humanizer-ru", "3.34.0", "skills", "humanizer-ru");
  mkdirSync(base, { recursive: true });
  mkdirSync(ru, { recursive: true });
  writeFileSync(join(base, "SKILL.md"), "Remove empty introductions.");
  writeFileSync(join(ru, "SKILL.md"), "Замените «осуществляет проверку» на «проверяет».");
  return home;
}

export function editingTask(t: TestContext, root: string, work: string, required = false) {
  installEditingSkills(t, root);
  if (required) {
    writeBoardProjectRules(root, {
      revision: readBoardProjectRules(root).revision,
      text: "Документы дизайн-документа, карточки заданий, и техническую документацию писать с использованием навыка humanizer и humanizer-ru",
    });
  }
  writeFileSync(join(work, "guide.md"), "Важно отметить, что доска осуществляет проверку.");
  const draft = plannedDraft({ title: "Редактура документации StellarDown", workingDirectory: work });
  const workPlan = {
    ...draft.expertTeam.work,
    lead: "backend-developer",
    skills: ["humanizer", "humanizer-ru"],
    skillChecks: {
      humanizer: { command: `node -e "${editingCheck("^Доска")}"` },
      "humanizer-ru": { command: `node -e "${editingCheck("проверяет")}"` },
    },
  };
  return onBoard(locateBoard(root), store => {
    const task = createTask(store.allocateId(), draft);
    planNewTask(store, task, { ...draft.expertTeam, work: workPlan });
    return store.create({ ...task, status: "in_progress" });
  });
}

export function checkEditingProof(root: string, work: string, taskId: string, agentId: string) {
  const reply = JSON.parse(readFileSync(join(work, "verified.json"), "utf8"));
  assert.equal(reply.ok, true);
  assert.equal(reply.data.agentId, agentId);
  assert.deepEqual(Object.keys(reply.data.skillItems).sort(), ["humanizer", "humanizer-ru"]);
  assert.equal(new Set(Object.values(reply.data.skillItems)).size, 2);
  assert.equal(readFileSync(join(work, "guide.md"), "utf8"), "Доска проверяет.");
  onBoard(locateBoard(root), store => {
    const proofs = store.card(taskId).history.filter(event => event.expertSkillProof);
    assert.equal(proofs.length, 1);
    const proof = proofs[0].expertSkillProof!;
    assert.equal(proof.phase, "work");
    assert.ok(proof.sessionId);
    assert.equal(proof.agentId, agentId);
    assert.deepEqual(proof.items, reply.data.skillItems);
  });
}
