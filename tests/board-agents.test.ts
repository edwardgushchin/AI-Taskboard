import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { appendBoardProjectRule, boardProjectRuleRequestApplied, boardProjectRulesPrompt, migrateBoardProjectRules,
  projectRuleBlockFromMessage, readBoardProjectRules, writeBoardProjectRules } from "../src/cli/board-agents.ts";
import { initializeBoard, locateBoard, withProjectRulesLock } from "../src/cli/storage.ts";

function legacyWorkflow(version?: string) {
  return [
    "<!-- ai-taskboard:workflow:start -->",
    "## AI Taskboard workflow",
    ...(version ? ["<!-- ai-taskboard:rules-version:" + version + " -->"] : []),
    "<!-- ai-taskboard:workflow:end -->",
    "",
    "",
  ].join("\n");
}

test("initialization preserves CRLF Markdown and groups nested content with its rule", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-import-rules-"));
  t.after(() => rmSync(root, { recursive: true }));
  const first = [
    "- Проверяйте [справку](docs/guide.md).",
    "  - Вложенное пояснение.",
    "",
    "  ```sh",
    "  npm test",
    "  ```",
  ].join("\r\n");
  const second = "- Сохраняйте исходные формулировки.\r\n";
  const original = first + "\r\n" + second;
  const file = join(root, "AGENTS.md");
  writeFileSync(file, original);
  const location = locateBoard(root, true, false, true);
  const command = [
    fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
    "--project", root, "--json", "init", "--stdin",
  ];
  const init = () => JSON.parse(execFileSync(process.execPath, command, {
    input: JSON.stringify({ boardType: "manual" }), encoding: "utf8", windowsHide: true,
  }));
  assert.equal(init().ok, true);
  const imported = readBoardProjectRules(root);
  assert.equal(imported.text, original.replaceAll("\r\n", "\n"));
  assert.deepEqual(imported.rules.map(rule => rule.text), [first.replaceAll("\r\n", "\n"), second.replaceAll("\r\n", "\n")]);
  const published = readFileSync(file, "utf8");
  assert.ok(published.includes(original));
  assert.doesNotMatch(published, /ai-taskboard:workflow|AI Taskboard workflow/);
  assert.equal(published.replaceAll("\r\n", "").includes("\n"), false);

  // Simulate a process interrupted after publishing AGENTS.md and before publishing board.json.
  unlinkSync(join(location.directory, "board.json"));
  initializeBoard(location, () => {}, "manual");
  assert.equal(readFileSync(file, "utf8"), published);
  assert.deepEqual(readBoardProjectRules(root), imported);
});

test("imports sibling subsections separately under a common heading", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-import-subsections-"));
  t.after(() => rmSync(root, { recursive: true }));
  const file = join(root, "AGENTS.md");
  const entries = [
    "# Правила проекта\n\nОбщее пояснение.\n",
    "## Перед коммитом\n\nПроверьте [ссылки](./guide.md).\n\n### Пример\n\n```sh\nnpm test\n```\n",
    "## Перед выпуском\n\n- Обновите справку.\n  - Проверьте примеры.\n",
  ];
  const original = entries.join("\n");
  writeFileSync(file, original);
  const location = locateBoard(root, true, false, true);
  initializeBoard(location, () => {}, "manual");
  const imported = readBoardProjectRules(root);
  assert.deepEqual(imported.rules.map(rule => rule.text), entries);
  assert.equal(imported.text, original);

  const [preamble, commit, release] = imported.rules;
  const save = (revision: string, rules: typeof imported.rules) =>
    withProjectRulesLock(location, () => writeBoardProjectRules(root, { revision, rules }));
  const disabled = save(imported.revision, [preamble, release, { ...commit, enabled: false }]);
  assert.equal(disabled.text, entries[0] + "\n" + entries[2]);
  assert.deepEqual(readBoardProjectRules(root), disabled);
  const restored = save(disabled.revision, [preamble, commit, release]);
  assert.equal(restored.text, original);
  assert.equal(withProjectRulesLock(location, () => migrateBoardProjectRules(root)).changed, false);
});

test("reordering tight list items after prose preserves their Markdown boundaries", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-rule-boundaries-"));
  t.after(() => rmSync(root, { recursive: true }));
  const file = join(root, "AGENTS.md");
  const original = "1. Первое правило\n2. Второе правило\n";
  writeFileSync(file, original);
  const location = locateBoard(root, true, false, true);
  initializeBoard(location, () => {}, "manual");
  const imported = readBoardProjectRules(root);
  assert.equal(imported.text, original);
  const [first, second] = imported.rules;
  const prose = { text: "Отдельное текстовое правило.", enabled: true };
  const save = (revision: string, rules: typeof imported.rules) =>
    withProjectRulesLock(location, () => writeBoardProjectRules(root, { revision, rules }));

  const appended = save(imported.revision, [first, second, prose]);
  assert.equal(appended.text, original + "\n\n" + prose.text);
  const entries = [prose, second, first];
  const reordered = save(appended.revision, entries);
  const expected = prose.text + "\n\n" + second.text + "\n" + first.text;
  assert.equal(reordered.text, expected);
  assert.ok(readFileSync(file, "utf8").includes(expected));
  assert.ok(boardProjectRulesPrompt(root).includes(expected));
  assert.deepEqual(readBoardProjectRules(root).rules, entries);

  const olderProjection = expected.replace(prose.text + "\n\n", prose.text + "\n");
  writeFileSync(file, readFileSync(file, "utf8").replace(expected, olderProjection));
  const reopened = readBoardProjectRules(root);
  assert.deepEqual(reopened.rules, entries);
  assert.equal(save(reopened.revision, reopened.rules).text, expected);

  const disabled = save(readBoardProjectRules(root).revision, [prose, { ...second, enabled: false }, first]);
  assert.doesNotMatch(disabled.text, /Второе правило/);
  assert.equal(save(disabled.revision, [first, second]).text, original);
});

test("imports standalone list items under a common heading", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-heading-list-"));
  t.after(() => rmSync(root, { recursive: true }));
  const file = join(root, "AGENTS.md");
  const original = [
    "# Правила проекта",
    "",
    "- Запускайте тесты перед коммитом",
    "- Обновляйте журнал перед выпуском",
    "",
  ].join("\n");
  writeFileSync(file, original);
  initializeBoard(locateBoard(root, true, false, true), () => {}, "manual");

  const imported = readBoardProjectRules(root);
  assert.deepEqual(imported.rules.map(rule => rule.text), [
    "# Правила проекта\n",
    "- Запускайте тесты перед коммитом",
    "- Обновляйте журнал перед выпуском\n",
  ]);
  assert.equal(imported.text, original);
});

test("keeps introductory and nested Markdown when disabling or moving a headed list item", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-heading-list-edit-"));
  t.after(() => rmSync(root, { recursive: true }));
  const file = join(root, "AGENTS.md");
  const entries = [
    "# Правила проекта\n\nОбщее пояснение.\n",
    [
      "- Запускайте тесты перед коммитом.",
      "  - Сверьте [справку](./guide.md).",
      "",
      "  ```sh",
      "  npm test",
      "  ```",
    ].join("\n"),
    "- Обновляйте журнал перед выпуском.\n",
  ];
  const original = entries.join("\n");
  writeFileSync(file, original);
  const location = locateBoard(root, true, false, true);
  initializeBoard(location, () => {}, "manual");

  const imported = readBoardProjectRules(root);
  assert.deepEqual(imported.rules.map(rule => rule.text), entries);
  assert.equal(imported.text, original);
  const [preamble, commit, release] = imported.rules;
  const ordered = [preamble, release, { ...commit, enabled: false }];
  const save = (revision: string, rules: typeof imported.rules) =>
    withProjectRulesLock(location, () => writeBoardProjectRules(root, { revision, rules }));
  const disabled = save(imported.revision, ordered);
  assert.equal(disabled.text, entries[0] + "\n" + entries[2]);
  assert.deepEqual(readBoardProjectRules(root).rules, ordered);
  assert.doesNotMatch(readFileSync(file, "utf8"), /npm test/);
  assert.doesNotMatch(boardProjectRulesPrompt(root), /guide\.md/);

  const enabled = save(disabled.revision, [preamble, release, commit]);
  assert.equal(enabled.text, [entries[0], entries[2], entries[1]].join("\n"));
  assert.deepEqual(readBoardProjectRules(root).rules, [preamble, release, commit]);
  const restored = save(enabled.revision, [preamble, commit, release]);
  assert.equal(restored.text, original);
  assert.equal(withProjectRulesLock(location, () => migrateBoardProjectRules(root)).changed, false);
});

test("an unreadable AGENTS.md leaves initialization retryable", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-invalid-agents-"));
  t.after(() => rmSync(root, { recursive: true }));
  const location = locateBoard(root, true, false, true);
  const file = join(root, "AGENTS.md");
  const invalid = Buffer.from([0xC3, 0x28]);
  writeFileSync(file, invalid);
  const init = () => initializeBoard(location, () => {}, "manual");
  assert.throws(init, { code: "ERR_ENCODING_INVALID_ENCODED_DATA" });
  assert.deepEqual(readFileSync(file), invalid);
  writeFileSync(file, "Valid Markdown\n");
  init();
  assert.equal(readBoardProjectRules(root).text, "Valid Markdown\n");
});

test("examples containing literal markers and unfinished Markdown survive import", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-literal-rules-"));
  t.after(() => rmSync(root, { recursive: true }));
  const source = [
    "# Markdown example", "", "```md",
    "<!-- ai-taskboard:project-rules:start -->",
    "<!-- ai-taskboard:workflow:end -->", "",
  ].join("\n");
  writeFileSync(join(root, "AGENTS.md"), source);
  const location = locateBoard(root, true, false, true);
  initializeBoard(location, () => {}, "manual");
  assert.equal(readBoardProjectRules(root).text, source);
  const repeat = withProjectRulesLock(location, () => migrateBoardProjectRules(root));
  assert.equal(repeat.changed, false);
});

test("saves ordered rules and keeps a disabled rule out of the file and role context", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-save-rules-"));
  t.after(() => rmSync(root, { recursive: true }));
  const location = locateBoard(root, true, false, true);
  initializeBoard(location, () => {}, "manual");
  const opened = readBoardProjectRules(root);
  const file = join(root, "AGENTS.md");
  assert.doesNotMatch(readFileSync(file, "utf8"), /ai-taskboard:workflow|AI Taskboard workflow/);
  assert.deepEqual(opened.rules, []);
  const rules = [
    { text: "Second", enabled: true },
    { text: "Disabled", enabled: false },
    { text: "First", enabled: true },
  ];
  const save = (revision: string, entries: typeof rules) =>
    withProjectRulesLock(location, () => writeBoardProjectRules(root, { revision, rules: entries }));
  const saved = save(opened.revision, rules);
  assert.deepEqual(readBoardProjectRules(root), saved);
  assert.equal(saved.text, "Second\n\nFirst");
  assert.doesNotMatch(readFileSync(file, "utf8"), /Disabled/);
  assert.match(boardProjectRulesPrompt(root), /Second\n\nFirst/);
  assert.doesNotMatch(boardProjectRulesPrompt(root), /Disabled/);
  assert.throws(() => save(opened.revision, []), { code: "PROJECT_RULES_CONFLICT", details: saved });

  const enabled = save(saved.revision, rules.map(rule => ({ ...rule, enabled: true })));
  assert.equal(enabled.text, "Second\n\nDisabled\n\nFirst");
  assert.equal(save(enabled.revision, rules.filter(rule => rule.enabled)).text, "Second\n\nFirst");
});

test("saving a legacy publication preserves manual text, ordered rules and request receipts after a failed replacement", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-legacy-rules-"));
  t.after(() => rmSync(root, { recursive: true }));
  const location = locateBoard(root, true, false, true);
  initializeBoard(location, () => {}, "manual");
  const file = join(root, "AGENTS.md");
  const rules = [
    { text: "First", enabled: true },
    { text: "Disabled", enabled: false },
    { text: "Last", enabled: true },
  ];
  const authorization = "Save this rule.";
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const publication = { rules, requests: [digest(authorization)] };
  const version = digest(JSON.stringify(publication));
  writeFileSync(join(location.directory, "project-rules.json"), JSON.stringify({ [version]: publication }));
  const beforeRules = "\uFEFF# Manual before\n\n";
  const afterRules = "\n\nManual after.\n";
  const projection = "<!-- ai-taskboard:project-rules:start -->\n## Project rules\n\nFirst\n\nLast\n" +
    "<!-- ai-taskboard:project-rules:end -->";
  const source = (legacyWorkflow(version) + projection + afterRules).replaceAll("\n", "\r\n");
  writeFileSync(file, beforeRules.replaceAll("\n", "\r\n") + source);
  const before = readBoardProjectRules(root);
  assert.deepEqual(before.rules, rules);
  const nextRules = [rules[0], rules[1], { text: "Updated", enabled: true }];
  const save = (revision: string, entries: typeof rules) =>
    withProjectRulesLock(location, () => writeBoardProjectRules(root, { revision, rules: entries }));
  const rename = renameSync;
  const intercepted = t.mock.method(fs, "renameSync", (...[from, to]: Parameters<typeof renameSync>) => {
    if (to === file) {
      throw Object.assign(new Error("Cannot replace AGENTS.md"), { code: "EIO" });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => save(before.revision, nextRules), { code: "EIO" });
    assert.equal(readFileSync(file, "utf8"), beforeRules.replaceAll("\n", "\r\n") + source);
    assert.deepEqual(readBoardProjectRules(root), before);
    assert.ok(boardProjectRuleRequestApplied(root, authorization));
  } finally {
    intercepted.mock.restore();
    syncBuiltinESMExports();
  }

  const saved = save(before.revision, nextRules);
  const updated = readFileSync(file, "utf8");
  assert.doesNotMatch(updated, /ai-taskboard:workflow|AI Taskboard workflow/);
  assert.ok(updated.startsWith(beforeRules.replaceAll("\n", "\r\n")));
  assert.ok(updated.endsWith(afterRules.replaceAll("\n", "\r\n")));
  assert.deepEqual(readBoardProjectRules(root).rules, nextRules);
  assert.ok(boardProjectRuleRequestApplied(root, authorization));
  assert.deepEqual(save(saved.revision, nextRules), saved);
  assert.equal(readFileSync(file, "utf8"), updated);
});

test("the chat rule includes every block after the introductory paragraph", () => {
  const block = "### First section\n\n1. Read [the guide](./guide.md).  \n   Keep the list.\n\n### Last section\n\n> Keep the quote.";
  const intro = "Please add the following to this project's rules.\nKeep it together.";
  const message = (intro + "\n \t\n\n" + block).replaceAll("\n", "\r\n");
  assert.equal(projectRuleBlockFromMessage(message), block);
  assert.equal(projectRuleBlockFromMessage(intro + "\n" + block), block);
  assert.equal(projectRuleBlockFromMessage(intro + "\n\n    Keep this code."), "    Keep this code.");
  assert.equal(projectRuleBlockFromMessage(intro + "\n\n"), undefined);
  assert.equal(projectRuleBlockFromMessage(block), undefined);
  const ruleWithReference = "**Правило** из сообщения выше действует только в черновиках.\n\n- Получите подтверждение перед публикацией.";
  assert.equal(projectRuleBlockFromMessage(intro + "\n\n" + ruleWithReference), ruleWithReference);
  const fencedRule = "```markdown\nПеред публикацией проверь, что вывод не содержит ключей.\n```";
  assert.equal(projectRuleBlockFromMessage(intro + "\n\n" + fencedRule), fencedRule);
  for (const marker of ["> ", "- ", "1. "]) {
    const rule = marker + "Перед публикацией проверьте CI.";
    assert.equal(projectRuleBlockFromMessage(intro + "\n\n" + rule), rule);
    assert.equal(projectRuleBlockFromMessage(intro + "\n\n" + marker + "Правило из сообщения выше."), undefined);
  }
});

test("a one-line request contributes only the owner's rule", () => {
  assert.equal(projectRuleBlockFromMessage("Разрешаю пушить всегда, запиши в правила проекта"), "Разрешаю пушить всегда");
  assert.equal(
    projectRuleBlockFromMessage("Сохрани в правила проекта: Запускай `npm test`, если менялся код."),
    "Запускай `npm test`, если менялся код.",
  );
  assert.equal(projectRuleBlockFromMessage("Run tests, save to project rules."), "Run tests");
  assert.equal(projectRuleBlockFromMessage("Add to the project rules: Run tests."), "Run tests.");
  assert.equal(
    projectRuleBlockFromMessage("Сохрани в правила проекта: Это правило действует только в черновиках."),
    "Это правило действует только в черновиках.",
  );
  const ruleWithReference = "Правило из предыдущего сообщения действует только в черновиках.";
  assert.equal(projectRuleBlockFromMessage("Запиши в правила проекта: " + ruleWithReference), ruleWithReference);
  const ruleWithMessageAbove = "**Правило** из сообщения выше применяется после проверки.";
  assert.equal(projectRuleBlockFromMessage("Запиши в правила проекта: " + ruleWithMessageAbove), ruleWithMessageAbove);
  const conditionalRule = "Если правило из сообщения выше устарело, обнови описание задачи.";
  assert.equal(projectRuleBlockFromMessage("Запиши в правила проекта: " + conditionalRule), conditionalRule);
  const englishRuleWithReference = "The rule from the previous message applies only to drafts.";
  assert.equal(
    projectRuleBlockFromMessage("Save to project rules: " + englishRuleWithReference),
    englishRuleWithReference,
  );
});

test("a one-line rule needs both explicit wording and a direct request", () => {
  const messages = [
    "Запиши в правила проекта",
    "Это, запиши в правила проекта",
    "Запиши в правила проекта: то же самое.",
    "Запиши в правила проекта: это правило.",
    "ЭТО  ПРАВИЛО, запиши в правила проекта",
    "Запиши в правила проекта: «это правило».",
    "Сохрани в правила проекта: **это же правило**.",
    "Сохрани в правила проекта: предыдущее правило.",
    "Запиши в правила проекта: правило из предыдущего сообщения.",
    "Запиши в правила проекта: правило из сообщения выше.",
    "Запиши в правила проекта: **Правило** из сообщения выше.",
    "Запиши в правила проекта:\n\n**Правило** из сообщения выше.",
    "Запиши в правила проекта:\n\n> **Правило** из сообщения выше.",
    "Запиши в правила проекта:\n\n- *Правило* из сообщения **выше**.",
    "Запиши в правила проекта:\n\n1. **Правило** из сообщения  \n   выше.",
    "Save to project rules: the [rule](#earlier) from the message *above*.",
    "Запиши в правила проекта:\n\nПравило из сообщения выше.",
    "Запиши в правила проекта:\r\n\r\n**Правило из сообщения\r\nвыше.**",
    "Запиши в правила проекта: правило, которое ты предложил выше.",
    "Запиши в правила проекта: правило, которое ты только что предложил.",
    "Запиши в правила проекта: то, что ты только что предложил.",
    "Запиши в правила проекта: то, что ты только что предложил про Git Push.",
    "Запиши в правила проекта: то, что ты только что предложил по Git Push.",
    "Запиши в правила проекта:\n\nТо, что ты только что предложил по **Git Push**.",
    "Запиши в правила проекта: то, что ты написал выше о повторе.",
    "Запиши в правила проекта:\n\n> То, что ты только что предложил про **Git Push**.",
    "Запиши в правила проекта: то, что ты написал выше.",
    "Запиши в правила проекта: то, что менеджер сказал в предыдущем сообщении.",
    "Запиши в правила проекта:\n\n> То, что ты только что предложил.",
    "То, что ты только что предложил, запиши в правила проекта",
    "Запиши в правила проекта: сформулированное выше правило.",
    "Запиши в правила проекта:\n\n```markdown\nПравило из сообщения выше.\n```",
    "Запиши в правила проекта:\n\n```md\n**Правило** из сообщения выше.\n```",
    "Запиши в правила проекта:\n\n    Правило из сообщения выше.",
    "Save to project rules: the rule you just proposed.",
    "Save to project rules: what you just proposed.",
    "Save to project rules: what you just proposed about Git Push.",
    "Save to project rules: what you just proposed about Git push permissions.",
    "Save to project rules: what you proposed about the policy that requires review.",
    "Save to project rules: what you proposed about branches that require review and allow signing.",
    "Save to project rules: what you proposed about Git Push, especially release branches.",
    "Save to project rules: what you proposed about Git Push (especially for release branches).",
    "Save to project rules: what you proposed about Git Push (where it becomes mandatory (for release/* branches)).",
    "Save to project rules: what you proposed about how Git Push applies to release branches.",
    "Save to project rules: what you proposed about how Git Push applies to release/v1.2 branches.",
    "Save to project rules: what you proposed about how Git Push applies to release/* branches.",
    "Save to project rules: what you proposed about how Git Push applies to `release/v1.*` branches.",
    "Save to project rules: what you proposed about whether Git Push is now our default policy.",
    "Save to project rules: what you proposed about when to push.",
    "Save to project rules: what you proposed about whether Git Push is now mandatory.",
    "Save to project rules:\n\n> What you proposed about **how Git Push applies** to release branches.",
    "Save to project rules:\n\n> What you proposed about **Git Push**, particularly branches that require review.",
    "Save to project rules: what you proposed about the policy which replaces manual checks.",
    "Save to project rules: what you wrote above regarding release branch signing procedures.",
    "Save to project rules: what you just proposed about retries.",
    "Save to project rules: What you proposed about branch protection.",
    "Save to project rules: What you wrote above regarding release checks.",
    "Формулировка, которую вы указали в последнем сообщении, добавь в правила проекта",
    "Текст из моего ответа ниже, добавь в правила проекта",
    "Сохрани в правила проекта: «формулировка из сообщения № 2».",
    "Текст из моего последнего ответа, добавь в правила проекта",
    "Сохрани в правила проекта: **формулировка из прошлого комментария**.",
    "Сохрани в правила проекта: как в предыдущем сообщении.",
    "Сохрани в правила проекта: правило из вложения.",
    "Add to project rules: this rule.",
    "Add to project rules: the rule from the previous message.",
    "Save to project rules: the rule from the message above.",
    "Save to project rules:\n\nThe rule you suggested above.",
    "Запиши в правила проекта:\n\n- Правило из сообщения выше.\n- Правило из предыдущего сообщения.",
    "Save to project rules:\n\n1. The rule from the previous message.\n2. What you proposed about Git Push (especially for release branches).",
    "Save to project rules:\n\n> The rule from the previous message.\n>\n> The rule you suggested above.",
    "The rule from message #2, save to project rules",
    "The wording from your last reply, save to project rules",
    "The same rule, save to project rules",
    "Какие тесты запускать?, запиши в правила проекта",
    "Запускай тесты, не записывай в правила проекта",
    "Запускай тесты, запиши в правила проекта StellarDown",
    "«Запускай тесты, запиши в правила проекта»",
    "> Запускай тесты, запиши в правила проекта",
    "Сохрани в правила проекта: ***",
    "Run tests, save to project rules?",
  ];
  for (const message of messages) {
    assert.equal(projectRuleBlockFromMessage(message), undefined, message);
  }
});

test("a complete rule can refer to previous review or suggestions", () => {
  const rules = [
    "Что изменилось с прошлого ревью, фиксируй в отчёте.",
    "Если менеджер предложил изменить правила, запроси согласование.",
    "То, что менеджер сказал в предыдущем сообщении, процитируй в отчёте.",
    "То, что ты предложил про Git Push, проверь в отдельном профиле.",
    "То, что ты предложил по Git Push, проверь на тестовой ветке.",
  ];
  for (const rule of rules) {
    assert.equal(projectRuleBlockFromMessage("Запиши в правила проекта: " + rule), rule);
  }
  const englishRules = [
    "What you just proposed must be approved before implementation.",
    "What you proposed about Git Push must pass the review before release.",
    "What you proposed about Git push permissions must pass review first.",
    "What you proposed about Git push permissions governs release branches.",
    "what you proposed about Git signing replaces the current policy.",
    "What you proposed about branches that require review supersedes the current policy.",
    "What you proposed about branches that require review and allow signing must pass review first.",
    "What you proposed about Git Push, especially release branches, must pass review first.",
    "What you proposed about Git Push is now mandatory.",
    "What you proposed about Git Push becomes mandatory on Monday.",
    "What you proposed about Git Push (especially for release/* branches) becomes mandatory on Monday.",
    "What you proposed about whether Git Push becomes mandatory on Monday must pass review first.",
    "What you proposed about Git Push is now our default policy.",
    "What you proposed about how Git Push applies to release/* branches is now our default policy.",
    "What you proposed about how Git Push applies to release branches is now mandatory.",
    "What you proposed about how Git Push applies to release/v1.2 branches must pass review first.",
    "What you proposed about when to push must pass review first.",
    "What you proposed about how to sign releases must pass review first.",
    "What you proposed about branch signing is required before release.",
    "What you proposed about Git signing replaces the policy that requires manual checks.",
    "What you proposed about that policy replaces manual checks.",
    "What you proposed about Git Push applies only to drafts.",
    "What you proposed about Git Push takes effect immediately.",
    "What you proposed about Git Push supersedes the old procedure.",
    "What you proposed about Git Push governs release branches.",
    "What you proposed about branch protection takes effect immediately.",
    "What you wrote above regarding release checks supersedes the old procedure.",
  ];
  for (const rule of englishRules) {
    assert.equal(projectRuleBlockFromMessage("Save to project rules: " + rule), rule);
  }
});

test("chat append publishes one Markdown block and remembers the request across settings saves", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-append-rule-"));
  t.after(() => rmSync(root, { recursive: true }));
  const location = locateBoard(root, true, false, true);
  initializeBoard(location, () => {}, "manual");
  const save = (input: Parameters<typeof writeBoardProjectRules>[1]) =>
    withProjectRulesLock(location, () => writeBoardProjectRules(root, input));
  const rules = [
    { text: "First", enabled: true },
    { text: "Disabled", enabled: false },
  ];
  const opened = save({ revision: readBoardProjectRules(root).revision, rules });
  const markdown = "## Редактор\r\n\r\n1. Откройте [справку](./guide.md).  \r\n   Проверьте пример.";
  const request = "Сохрани эти правила проекта.\r\n\r\n" + markdown;
  const append = (text = markdown) =>
    withProjectRulesLock(location, () => appendBoardProjectRule(root, text, request));
  const applied = () => withProjectRulesLock(location, () => boardProjectRuleRequestApplied(root, request));
  assert.equal(applied(), false);
  assert.deepEqual(append(), { added: true });
  assert.equal(applied(), true);
  const published = readBoardProjectRules(root);
  const block = markdown.replaceAll("\r\n", "\n");
  assert.deepEqual(published.rules, [...rules, { text: block, enabled: true }]);
  assert.equal(published.text, "First\n\n" + block);
  assert.ok(boardProjectRulesPrompt(root).includes(published.text));
  assert.throws(() => save({ revision: opened.revision, rules: [] }), {
    code: "PROJECT_RULES_CONFLICT",
    details: published,
  });
  assert.deepEqual(append("## Редактор"), { added: false });
  assert.deepEqual(readBoardProjectRules(root), published);

  const cleared = save({ revision: published.revision, rules: [] });
  assert.equal(applied(), true);
  assert.deepEqual(append(), { added: false });
  assert.deepEqual(readBoardProjectRules(root), cleared);
});

test("a conflict while publishing a chat rule preserves the file and allows the same request to retry", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-append-conflict-"));
  t.after(() => rmSync(root, { recursive: true }));
  const location = locateBoard(root, true, false, true);
  initializeBoard(location, () => {}, "manual");
  const file = join(root, "AGENTS.md");
  const before = readBoardProjectRules(root);
  const external = "Manual note\n\n" + readFileSync(file, "utf8");
  const rename = renameSync;
  const intercepted = t.mock.method(fs, "renameSync", (...[from, to]: Parameters<typeof renameSync>) => {
    rename(from, to);
    if (to === join(location.directory, "project-rules.json")) {
      writeFileSync(file, external);
    }
  });
  syncBuiltinESMExports();
  const append = () => withProjectRulesLock(location, () =>
    appendBoardProjectRule(root, "New rule", "Add to project rules: New rule"));
  try {
    assert.throws(append, { code: "PROJECT_RULES_CONFLICT" });
    assert.equal(readFileSync(file, "utf8"), external);
    assert.deepEqual(readBoardProjectRules(root).rules, before.rules);
  } finally {
    intercepted.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(append(), { added: true });
  assert.match(readFileSync(file, "utf8"), /^Manual note\n\n/);
  assert.equal(readBoardProjectRules(root).text, "New rule");
  assert.deepEqual(append(), { added: false });
});

test("opening a board does not migrate it and a failed import can be retried", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-retry-rules-"));
  t.after(() => rmSync(root, { recursive: true }));
  const location = locateBoard(root, true, false, true);
  initializeBoard(location, () => {}, "manual");
  const file = join(root, "AGENTS.md");
  const managed = readFileSync(file, "utf8").replace("## Project rules\n", "## Project rules\n\nManaged text\n");
  const source = legacyWorkflow() + "Manual before\n\n" + managed + "\nManual after\n";
  writeFileSync(file, source);
  initializeBoard(location, () => {}, "manual");
  assert.equal(readFileSync(file, "utf8"), source);

  const sidecar = join(location.directory, "project-rules.json");
  mkdirSync(sidecar);
  const migrate = () => withProjectRulesLock(location, () => migrateBoardProjectRules(root));
  assert.throws(migrate, { code: "INVALID_STORAGE_PATH" });
  assert.equal(readFileSync(file, "utf8"), source);
  rmdirSync(sidecar);
  const imported = migrate();
  assert.equal(imported.imported, 2);
  assert.equal(imported.text, "Manual before\n\nManaged text\n\nManual after");
  assert.doesNotMatch(readFileSync(file, "utf8"), /ai-taskboard:workflow|AI Taskboard workflow/);
  assert.equal(migrate().changed, false);
  assert.equal(readBoardProjectRules(root).revision, imported.revision);
});

test("migration detects an external edit before replacing AGENTS.md", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-conflict-rules-"));
  t.after(() => rmSync(root, { recursive: true }));
  const location = locateBoard(root, true, false, true);
  initializeBoard(location, () => {}, "manual");
  const file = join(root, "AGENTS.md");
  const original = "- Keep this rule.\n";
  const external = original + "- Keep the external change.\n";
  writeFileSync(file, original);
  const rename = renameSync;
  const intercepted = t.mock.method(fs, "renameSync", (...[from, to]: Parameters<typeof renameSync>) => {
    rename(from, to);
    if (to === join(location.directory, "project-rules.json")) writeFileSync(file, external);
  });
  syncBuiltinESMExports();
  const migrate = () => withProjectRulesLock(location, () => migrateBoardProjectRules(root));
  try {
    assert.throws(migrate, { code: "PROJECT_RULES_CONFLICT" });
    assert.equal(readFileSync(file, "utf8"), external);
  } finally {
    intercepted.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(migrate().text, external);
});

test("explicit migration detaches one board from a shared AGENTS.md", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-shared-rules-"));
  t.after(() => rmSync(root, { recursive: true }));
  const target = join(root, "shared.md");
  const source = "- Shared instruction\n- Second instruction\n";
  writeFileSync(target, source);
  const left = join(root, "left");
  const right = join(root, "right");
  for (const board of [left, right]) {
    mkdirSync(board);
    initializeBoard(locateBoard(board, true, false, true), () => {}, "manual");
    const entry = join(board, "AGENTS.md");
    unlinkSync(entry);
    try {
      symlinkSync(target, entry, "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        t.skip("Windows account cannot create a native file symlink.");
        return;
      }
      throw error;
    }
  }
  const rightBefore = readBoardProjectRules(right);
  const migrate = () => withProjectRulesLock(locateBoard(left), () => migrateBoardProjectRules(left));
  assert.equal(migrate().imported, 2);
  assert.ok(lstatSync(join(left, "AGENTS.md")).isFile());
  assert.doesNotMatch(readFileSync(join(left, "AGENTS.md"), "utf8"), /ai-taskboard:workflow|AI Taskboard workflow/);
  assert.equal(readBoardProjectRules(left).text, source);
  assert.equal(readlinkSync(join(right, "AGENTS.md")), target);
  assert.equal(readFileSync(target, "utf8"), source);
  assert.deepEqual(readBoardProjectRules(right), rightBefore);
  assert.equal(migrate().changed, false);
});

test("board initialization and saves preserve a linked AGENTS.md and its target's manual text", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-linked-rules-"));
  t.after(() => rmSync(root, { recursive: true, maxRetries: 5, retryDelay: 100 }));

  const link = join(root, "AGENTS.md");
  const targetName = "project instructions.md";
  const target = join(root, targetName);
  const manual = "\uFEFF# Manual notes\r\n\r\nKeep this Markdown.\r\n";
  writeFileSync(target, manual);
  try {
    symlinkSync(targetName, link, "file");
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("Windows account cannot create a native file symlink.");
      return;
    }
    throw error;
  }

  assert.equal(boardProjectRulesPrompt(root), "");
  initializeBoard(locateBoard(root, true, false, true), () => {}, "manual");
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readlinkSync(link), targetName);
  assert.doesNotMatch(readFileSync(target, "utf8"), /ai-taskboard:workflow|AI Taskboard workflow/);

  const opened = readBoardProjectRules(root);
  const saved = writeBoardProjectRules(root, { text: "### Current linked rules", revision: opened.revision });
  assert.deepEqual(readBoardProjectRules(root), saved);
  assert.match(boardProjectRulesPrompt(root), /Current linked rules/);
  assert.equal(readlinkSync(link), targetName);
  const original = readFileSync(target, "utf8");
  assert.ok(original.startsWith(manual));

  const replacementName = "second instructions.md";
  const replacement = join(root, replacementName);
  writeFileSync(replacement, original);
  unlinkSync(link);
  symlinkSync(replacementName, link, "file");
  const latest = readBoardProjectRules(root);
  assert.notEqual(latest.revision, saved.revision);
  assert.throws(
    () => writeBoardProjectRules(root, { text: "Stale draft", revision: saved.revision }),
    { code: "PROJECT_RULES_CONFLICT", details: latest },
  );
  assert.equal(readFileSync(replacement, "utf8"), original);

  writeBoardProjectRules(root, { text: "", revision: latest.revision });
  assert.equal(readBoardProjectRules(root).text, "");
  assert.doesNotMatch(boardProjectRulesPrompt(root), /Current linked rules/);
  assert.equal(readFileSync(target, "utf8"), original);
  assert.ok(readFileSync(replacement, "utf8").startsWith(manual));
  assert.equal(readlinkSync(link), replacementName);
});

test("linked legacy workflow stays in the shared file until a board migrates its own copy", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-shared-legacy-rules-"));
  t.after(() => rmSync(root, { recursive: true }));
  const target = join(root, "shared.md");
  const version = "a".repeat(64);
  const original = legacyWorkflow(version) + "Manual instructions\n\n" +
    "<!-- ai-taskboard:project-rules:start -->\n## Project rules\n\nShared rule\n" +
    "<!-- ai-taskboard:project-rules:end -->\n";
  writeFileSync(target, original);
  const left = join(root, "left");
  const right = join(root, "right");
  for (const board of [left, right]) {
    mkdirSync(board);
    const location = locateBoard(board, true, false, true);
    initializeBoard(location, () => {}, "manual");
    const entry = join(board, "AGENTS.md");
    unlinkSync(entry);
    try {
      symlinkSync(target, entry, "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        t.skip("Windows account cannot create a native file symlink.");
        return;
      }
      throw error;
    }
    initializeBoard(location, () => {}, "manual");
    assert.equal(readFileSync(entry, "utf8"), original);
    assert.equal(readlinkSync(entry), target);
  }

  const location = locateBoard(left);
  const entry = join(left, "AGENTS.md");
  const rules = [{ text: "Shared rule", enabled: true }, { text: "Disabled rule", enabled: false }];
  const save = (entries: typeof rules) => withProjectRulesLock(location, () =>
    writeBoardProjectRules(left, { revision: readBoardProjectRules(left).revision, rules: entries }));
  save(rules);
  assert.deepEqual(readBoardProjectRules(left).rules, rules);
  assert.equal(readlinkSync(entry), target);
  save([]);
  assert.deepEqual(readBoardProjectRules(left).rules, []);
  assert.equal(readlinkSync(entry), target);
  save(rules);
  const shared = readFileSync(target, "utf8");
  assert.ok(shared.startsWith(legacyWorkflow(version) + "Manual instructions\n\n"));
  const migrated = withProjectRulesLock(location, () => migrateBoardProjectRules(left));
  assert.ok(lstatSync(entry).isFile());
  assert.equal(migrated.text, "Manual instructions\n\nShared rule");
  assert.deepEqual(migrated.rules.slice(1), rules);
  assert.doesNotMatch(readFileSync(entry, "utf8"), /ai-taskboard:workflow|AI Taskboard workflow/);
  assert.equal(readFileSync(target, "utf8"), shared);
  assert.equal(readlinkSync(join(right, "AGENTS.md")), target);
  assert.equal(readFileSync(join(right, "AGENTS.md"), "utf8"), shared);
});
