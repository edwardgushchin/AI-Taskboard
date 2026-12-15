import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

export function editingTask(t: TestContext, root: string, work: string) {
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
  writeBoardProjectRules(root, {
    revision: readBoardProjectRules(root).revision,
    text: "Документы дизайн-документа, карточки заданий, и техническую документацию писать с использованием навыка humanizer и humanizer-ru",
  });
  const base = join(home, "skills", "humanizer");
  const ru = join(home, "plugins", "cache", "ilyautov-plugins", "humanizer-ru", "3.34.0", "skills", "humanizer-ru");
  mkdirSync(base, { recursive: true });
  mkdirSync(ru, { recursive: true });
  writeFileSync(join(base, "SKILL.md"), "Remove empty introductions.");
  writeFileSync(join(ru, "SKILL.md"), "Замените «осуществляет проверку» на «проверяет».");
  writeFileSync(join(work, "guide.md"), "Важно отметить, что доска осуществляет проверку.");
  const draft = plannedDraft({ title: "Редактура документации StellarDown", workingDirectory: work });
  const workPlan = {
    ...draft.expertTeam.work,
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

export function checkEditingPrompt(prompt: string, work: string) {
  assert.match(prompt, /Loaded board skill humanizer \(.*?Remove empty introductions\./s);
  assert.match(prompt, /Loaded board skill humanizer-ru \(.*?Замените «осуществляет проверку» на «проверяет»/s);
  const plan = JSON.parse(prompt.match(/Assigned work plan: (\{.*\})/)![1]);

  // Apply the fixture procedures from the actual provider payload to the isolated document.
  const [, original, replacement] = prompt.match(/Замените «([^»]+)» на «([^»]+)»/) ?? [];
  const file = join(work, "guide.md");
  const input = readFileSync(file, "utf8");
  const edited = input.replace("Важно отметить, что д", "Д").replace(original, replacement);
  writeFileSync(file, edited);
  assert.equal(readFileSync(file, "utf8"), "Доска проверяет.");
  for (const [id, pattern] of [["humanizer", "^Доска"], ["humanizer-ru", "проверяет"]]) {
    const check = editingCheck(pattern);
    assert.equal(plan.skillChecks[id].command, `node -e "${check}"`);
    execFileSync(process.execPath, ["-e", check], { cwd: work, windowsHide: true });
  }
}
