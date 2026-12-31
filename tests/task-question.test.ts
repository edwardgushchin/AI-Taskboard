import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { addChatMessage, readTask } from "../src/cli/archive.ts";
import { reviewDecisionSequence, sendTeamMessage, teamInbox } from "../src/cli/expert-team.ts";
import { TaskboardError } from "../src/cli/model.ts";
import { planQueue } from "../src/cli/queue-plan.ts";
import { BoardStore, initializeBoard, validateCard } from "../src/cli/storage.ts";
import { acknowledgeTaskMessages, draftDependencyDecision, draftDependencyRequest, draftDependencySubject, managerInbox,
  currentReviewApproval, sendTaskMessage, taskQuestionAudience, taskQuestionState } from "../src/cli/task-messages.ts";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { providerResult } from "./fixtures/task-provider.ts";

const migration = "Миграция профилей";
const migrationQuestion = `Вынести «${migration}» в отдельную обязательную зависимость?`;

function dependencyDialogue(question: string, answer: string) {
  const task = createTask("T-0395", { actor: "user", title: "Выпуск" });
  const chat = { at: task.createdAt, action: "chat", chat: { model: "fixture", effort: "low" } } as const;
  task.history.push({ ...chat, actor: "agent", text: question }, { ...chat, actor: "user", text: answer });
  return task;
}

test("draft dependency accepts a bare yes only for one direct owner question naming the prerequisite", () => {
  const prompt = "Вынести T-0902 в отдельную обязательную зависимость?";
  const explanation = " Рекомендую дождаться её завершения, чтобы T-0395 использовала общий счётчик повторов. " +
    "Другой вариант — реализовать общий механизм в рамках T-0395.";
  function dialogue(question: string, answer = "Да") {
    const task = dependencyDialogue(question, answer);
    task.history[1].ownerQuestion = true;
    return task;
  }
  for (const [question, answer] of [
    [prompt + explanation, "Да"], [prompt, "да!"], [prompt.replace("T-0902", "«#T-0902»"), "Да."],
    [prompt + " Другой вариант — реализовать счётчик в рамках T-0395.", "Да"],
    [prompt.replace("T-0902", "“T-0902”"), "Да"],
    [prompt, "отдельной карточкой"],
    ['Make "T-0902" a separate required dependency?', "Yes"],
  ]) {
    const task = dialogue(question, answer);
    assert.equal(draftDependencyDecision(task, "T-0902").sequence, 3, question);
    assert.equal(draftDependencyDecision(task, task.id).sequence, 0);
    assert.equal(draftDependencyDecision(task, "T-0901").sequence, 0);
  }
  for (const question of [
    migrationQuestion, "> " + prompt, "Пример. " + prompt, prompt + " Запустить сборку?",
    prompt + " Затем обновить справку.", prompt + explanation.replace("T-0395", "T-0904"),
    prompt + explanation.replace("повторов.", "повторов и затем изменила настройки."),
    prompt + " Другой вариант — реализовать счётчик в рамках T-0904.",
    prompt + " Другой вариант — реализовать счётчик в рамках T-0395x.",
    prompt.replace("T-0902", "«T-0902”"),
    prompt.replace("T-0902", "T-0902 или T-0904"), prompt.replace("T-0902", "T-0902x"),
  ]) assert.equal(draftDependencyDecision(dialogue(question), "T-0902").sequence, 0, question);
  for (const answer of ["Нет", "Да?", "Да, но позже", "Да\nОставим в этой задаче", "> Да"]) {
    assert.equal(draftDependencyDecision(dialogue(prompt, answer), "T-0902").sequence, 0, answer);
  }
  assert.equal(draftDependencyDecision(dependencyDialogue(prompt, "Да"), "T-0902").sequence, 0);
  const cancelled = dialogue(prompt, "Да");
  cancelled.history.push({ ...cancelled.history[2], text: "Отменить обязательную зависимость: T-0902" });
  assert.equal(draftDependencyDecision(cancelled, "T-0902", false, 4).cancellation, 4);
  const unrelated = dialogue(prompt, "Да");
  unrelated.history[2].expertMessage = { from: "owner", to: "manager", replyTo: 1 };
  assert.equal(draftDependencyDecision(unrelated, "T-0902").sequence, 0);
});

test("draft dependency distinguishes the origin of new work from an explicitly selected existing card", () => {
  const newDraft = dependencyDialogue(
    `„отдельной карточкой“ означает вынести миграцию из T-1234 в новый черновик.\n\n${migrationQuestion}`,
    "отдельной карточкой",
  );
  assert.equal(draftDependencyDecision(newDraft, migration).subject, migration);
  assert.equal(draftDependencyDecision(newDraft, migration).sequence, 3);
  assert.equal(draftDependencyDecision(newDraft, "T-1234").sequence, 0);

  const existing = dependencyDialogue(
    `Отчёт находится в T-1234.\n\n«отдельной карточкой» означает, что T-0395 дождётся миграции T-0387, а «в этой задаче» — обновим копии сами.\n\n${migrationQuestion}`,
    "Отчёт уже включён в T-1234.\nотдельной карточкой",
  );
  assert.deepEqual(draftDependencyDecision(existing, migration), { subject: "T-0387", sequence: 3, cancellation: 0 });
  existing.history[2].text = "Сделать T-1234 обязательной зависимостью.\nотдельной карточкой";
  assert.equal(draftDependencyDecision(existing, migration).sequence, 0);
});

test("draft dependency rejects alternative IDs in the canonical command and in the chosen option", () => {
  for (const alternatives of ["T-1234 или T-5678", "T-1234, либо T-5678", "T-1234 (или T-5678)", "T-1234?", "`#T-1234` ?", "T-1234x"]) {
    const request = `Обязательная зависимость: ${alternatives}`;
    const task = dependencyDialogue(migrationQuestion, request);
    assert.equal(draftDependencySubject(request), undefined, request);
    assert.equal(draftDependencyRequest(task, 3), undefined, request);
    assert.equal(draftDependencyDecision(task, alternatives).sequence, 0, request);
    assert.equal(draftDependencyDecision(task, "T-1234").sequence, 0, request);
  }
  assert.equal(draftDependencySubject("Required dependency: `#T-1234` or `T-5678`"), undefined);
  assert.equal(draftDependencySubject("Required dependency: Assess T-1234 after T-5678"), "Assess T-1234 after T-5678");
  assert.equal(draftDependencySubject("Required dependency: `#t-1234`"), "T-1234");

  for (const options of ["T-1234 или T-5678", "T-1234, либо T-5678", "T-1234; либо T-5678", "T-1234?", "T-1234 (или T-5678)"]) {
    const question = `«отдельной карточкой» означает дождаться ${options}.\n\n${migrationQuestion}`;
    const task = dependencyDialogue(question, "отдельной карточкой");
    assert.equal(draftDependencyDecision(task, migration).sequence, 0, question);
  }
});

test("labels between dependency IDs do not turn alternatives into one authorised target", () => {
  const alternatives = "T-1234 (миграция) или T-5678 (документация)";
  const command = `Обязательная зависимость: ${alternatives}`;
  assert.equal(draftDependencySubject(command), undefined);
  const direct = dependencyDialogue(migrationQuestion, command);
  assert.equal(draftDependencyDecision(direct, alternatives).sequence, 0);
  assert.equal(draftDependencyDecision(direct, "T-1234").sequence, 0);
  assert.equal(draftDependencySubject("Required dependency: T-1234 (migration) or T-5678 (docs)"), undefined);
  assert.equal(draftDependencySubject("Обязательная зависимость: T-1234 — перенос или перенести документацию в T-5678"), undefined);

  const option = dependencyDialogue(
    `«отдельной карточкой» означает, что T-0395 должна дождаться ${alternatives}.\n\n${migrationQuestion}`,
    "отдельной карточкой",
  );
  assert.equal(draftDependencyDecision(option, migration).sequence, 0);
  assert.equal(draftDependencyDecision(option, "T-1234").sequence, 0);

  const unique = "T-1234 (миграция)";
  assert.equal(draftDependencySubject(`Обязательная зависимость: ${unique}`), "T-1234");
  const confirmed = dependencyDialogue(
    `«отдельной карточкой» означает, что T-0395 должна дождаться ${unique}.\n\n${migrationQuestion}`,
    "отдельной карточкой",
  );
  assert.equal(draftDependencyDecision(confirmed, migration).subject, "T-1234");
  assert.equal(draftDependencyDecision(confirmed, migration).sequence, 3);

  const question = "Какую карточку сделать обязательной зависимостью: T-1234 (миграция по T-9876) или T-5678 (документация)?";
  const reply = dependencyDialogue(question, "T-5678");
  assert.equal(draftDependencyDecision(reply, "T-5678").sequence, 3);
  reply.history[2].text = "T-9876";
  assert.equal(draftDependencyDecision(reply, "T-9876").sequence, 0);
});

test("named dependency alternatives are rejected before falling back to a draft title", () => {
  const alternatives = [
    "миграция T-1234 (профили) и документация T-5678 (API)",
    "migration `#T-1234` (profiles and API (v2)) and documentation T-5678 (API)",
    "миграция T-1234 (см. T-5678), документация T-5678 (API)",
    "миграция (T-1234) и документация (T-5678)",
    "миграция (T-1234), документация (API) (T-5678)",
    "migration (`#T-1234`) and documentation (API v2) (T-5678).",
    "миграция (T-1234); документация (формат (API)) (T-5678)",
    "миграция (T-1234), документация (T-5678)",
    "migration ( `#t-1234` ); documentation ( `T-5678` ).",
    "миграция (T-1234), T-5678",
    "миграция (T-1234), документация (T-5678).",
    "миграция или документация",
    "migration or documentation",
    "миграция (T-1234), либо документация",
    "миграция или документация (T-5678)",
    "миграция (T-1234) или документация (T-5678)",
    "миграция (`#t-1234`), либо документация (T-5678)",
    "migration (T-1234) or documentation (T-5678)",
    "миграция (T-1234) / документация (T-5678)",
  ];
  for (const subject of alternatives) {
    const text = `Обязательная зависимость: ${subject}`;
    const task = dependencyDialogue(migrationQuestion, text);
    assert.equal(draftDependencySubject(text), undefined, text);
    assert.equal(draftDependencyRequest(task, 3), undefined, text);
    assert.equal(draftDependencyDecision(task, subject).sequence, 0, text);
    assert.equal(draftDependencyDecision(task, "T-1234").sequence, 0, text);
  }
  assert.equal(draftDependencySubject("Обязательная зависимость: Сверить миграцию (T-1234) после выпуска (T-5678)"),
    "Сверить миграцию (T-1234) после выпуска (T-5678)");
  const title = "Обновить API и документацию";
  assert.equal(draftDependencySubject(`Обязательная зависимость: ${title}`), title);
  const contextual = "Сверить миграцию T-1234 (профили и API) после выпуска T-5678";
  assert.equal(draftDependencySubject(`Обязательная зависимость: ${contextual}`), contextual);

  const ambiguousOptions = [
    "миграции или документации",
    "миграции (T-1234), документации (T-5678)",
    "миграции (T-1234) и документации (T-5678)",
    "миграции (T-1234), документации (API) (T-5678)",
    "миграции T-1234 (профили) и документации T-5678 (API)",
  ];
  for (const alternatives of ambiguousOptions) {
    const option = dependencyDialogue(
      `«отдельной карточкой» означает дождаться ${alternatives}.\n\n${migrationQuestion}`,
      "отдельной карточкой",
    );
    assert.equal(draftDependencyDecision(option, migration).sequence, 0);
  }

  const option = dependencyDialogue(
    `«отдельной карточкой» означает дождаться T-1234, или «в текущей задаче» — выпустить самим.\n\n${migrationQuestion}`,
    "отдельной карточкой",
  );
  assert.equal(draftDependencyDecision(option, "T-1234").sequence, 3);
});

test("named lists require a choice regardless of how entries are joined", () => {
  for (const subject of [
    "миграция профилей, обновление справки",
    "миграция профилей; обновление справки",
    "миграция профилей и обновление справки",
    "profile migration and documentation update",
    "Обновить справку и перенести профили",
    "Обновить справку и затем перенести профили",
    "Обновить справку, затем перенести профили",
    "Update the guide and then migrate profiles",
  ]) {
    const text = `Обязательная зависимость: ${subject}`;
    const task = dependencyDialogue(migrationQuestion, text);
    assert.equal(draftDependencySubject(text), undefined, text);
    assert.equal(draftDependencyDecision(task, subject).sequence, 0, text);
  }
  assert.equal(draftDependencySubject("Обязательная зависимость: Справка (схемы; примеры)"),
    "Справка (схемы; примеры)");
});

test("accepting a separate card does not choose one of the works in the explanation", () => {
  const task = dependencyDialogue(
    `«отдельной карточкой» означает «дождаться миграции T-1234 и обновления справки».\n\n${migrationQuestion}`,
    "отдельной карточкой",
  );
  assert.equal(draftDependencyDecision(task, "T-1234").sequence, 0);
  assert.equal(draftDependencyDecision(task, migration).sequence, 0);

  task.history[1].text =
    `«отдельной карточкой» означает «обновить справку и дождаться миграции T-1234».\n\n${migrationQuestion}`;
  assert.equal(draftDependencyDecision(task, "T-1234").sequence, 0);
  assert.equal(draftDependencyDecision(task, migration).sequence, 0);

  for (const option of [
    "обновить справку, затем дождаться миграции T-1234",
    "обновить справку и затем дождаться миграции T-1234",
    "обновить справку, дождаться миграции T-1234",
    "обновить справку, затем перенести профили",
    "обновить справку и затем перенести профили",
    "обновить справку, а затем перенести профили",
    "обновить справку, а  затем перенести профили",
    "обновить справку и перенести профили",
  ]) {
    task.history[1].text = `«отдельной карточкой» означает «${option}».\n\n${migrationQuestion}`;
    assert.equal(draftDependencyDecision(task, "T-1234").sequence, 0, option);
    assert.equal(draftDependencyDecision(task, migration).sequence, 0, option);
  }

  task.history[1].text =
    `«отдельной карточкой» означает, что после проверки API и отчёта, как обсуждали, выпуск дождётся миграции T-1234 (профили и настройки).\n\n${migrationQuestion}`;
  assert.equal(draftDependencyDecision(task, "T-1234").sequence, 3);
  task.history[1].text =
    `«отдельной карточкой» означает, что после проверки API, выпуск дождётся миграции T-1234.\n\n${migrationQuestion}`;
  assert.equal(draftDependencyDecision(task, "T-1234").sequence, 3);
  task.history[1].text =
    `«отдельной карточкой» означает, что после проверки API и отчёта, как обсуждали, мы перенесём профили.\n\n${migrationQuestion}`;
  assert.equal(draftDependencyDecision(task, migration).sequence, 3);
});

test("separate-card explanations with several named targets require an explicit choice", () => {
  for (const [option, target] of [
    ["миграция профилей и обновление справки", migration],
    ["миграция профилей, обновление справки", migration],
    ["после проверки API и отчёта, миграция профилей и обновление справки", migration],
    ["после проверки API, обновить справку, дождаться миграции T-1234", "T-1234"],
    ["после проверки API обновить справку, дождаться миграции T-1234", "T-1234"],
    ["учесть замечания, дождаться миграции T-1234", "T-1234"],
    ["после проверки API учесть замечания, дождаться миграции T-1234", "T-1234"],
    ["после проверки API прочесть отчёт, дождаться миграции T-1234", "T-1234"],
    ["после проверки API перенести профили, дождаться миграции T-1234", "T-1234"],
    ["соблюсти требования лицензии, дождаться миграции T-1234", "T-1234"],
    ["после проверки API соблюсти требования лицензии, дождаться миграции T-1234", "T-1234"],
    ["приобрести лицензию, дождаться миграции T-1234", "T-1234"],
    ["после проверки API приобрести лицензию, дождаться миграции T-1234", "T-1234"],
    ["после проверки API обновить справку, как обсуждали, дождаться миграции T-1234", "T-1234"],
    ["после проверки API обновить справку, перенести профили", migration],
    ["после проверки API, как обсуждали, обновить справку, дождаться миграции T-1234", "T-1234"],
    ["после проверки API, обновление справки, дождаться миграции T-1234", "T-1234"],
    ["после проверки API дождаться миграции T-1234 и обновления справки", "T-1234"],
    ["обновить справку, после чего перенести профили", migration],
    ["обновить справку, после чего дождаться миграции T-1234", "T-1234"],
  ]) {
    const task = dependencyDialogue(
      `«отдельной карточкой» означает «${option}».\n\n${migrationQuestion}`,
      "отдельной карточкой",
    );
    assert.equal(draftDependencyDecision(task, target).sequence, 0, option);
    assert.equal(draftDependencyDecision(task, migration).sequence, 0, option);
  }

  for (const option of [
    "«после проверки API и отчёта, перенести профили»",
    "что после проверки API и отчёта, как обсуждали, мы перенесём профили",
    "«Обновить API и документацию»",
  ]) {
    const task = dependencyDialogue(
      `«отдельной карточкой» означает ${option}.\n\n${migrationQuestion}`,
      "отдельной карточкой",
    );
    assert.equal(draftDependencyDecision(task, migration).sequence, 3, option);
  }

  for (const option of [
    "после проверки API, дождаться миграции T-1234",
    "после проверки API и отчёта, как обсуждали, дождаться миграции T-1234 (API, SDK)",
    "после проверки API и отчёта дождаться миграции T-1234",
    "после проверки API дождаться миграции T-1234",
    "после проверки части API, дождаться миграции T-1234",
    "после проверки области действия API, дождаться миграции T-1234",
    "после проверки API и требований лицензии дождаться миграции T-1234",
    "если нужно учесть замечания, дождаться миграции T-1234",
    "после проверки API (пример: обновить справку), дождаться миграции T-1234",
    "если нужно обновить стенд, дождаться миграции T-1234",
  ]) {
    const task = dependencyDialogue(
      `«отдельной карточкой» означает «${option}».\n\n${migrationQuestion}`,
      "отдельной карточкой",
    );
    assert.equal(draftDependencyDecision(task, "T-1234").sequence, 3, option);
  }
});

test("the entire separate-card option is checked before using an ID from the question", () => {
  const question = "Вынести «T-1234» в отдельную обязательную зависимость?";
  const ambiguousOptions = [
    "дождаться миграции T-1234, а также обновить справку",
    "дождаться миграции T-1234,\nа также обновить справку",
    "после проверки API v2.0 приобрести лицензию, дождаться миграции T-1234",
  ];
  const singleOptions = [
    "дождаться миграции T-1234, а «в этой задаче» — обновить справку",
    "после проверки API v2.0 дождаться миграции T-1234",
  ];
  for (const [options, expected] of [[ambiguousOptions, 0], [singleOptions, 3]] as const) {
    for (const option of options) {
      for (const quote of [false, true]) {
        const explanation = quote ? `«${option}»` : option;
        for (const separator of [" ", "\n\n"]) {
          const task = dependencyDialogue(
            `«отдельной карточкой» означает ${explanation}.${separator}${question}`,
            "отдельной карточкой",
          );
          assert.equal(draftDependencyDecision(task, "T-1234").sequence, expected, task.history[1].text);
        }
      }
    }
  }
});

test("a following work item requires a choice but a discussion update preserves the chosen ID", () => {
  const question = "Вынести «T-1234» в отдельную обязательную зависимость?";
  for (const [sentence, expected] of [
    ["Затем обновить справку.", 0],
    ["Обновить справку.", 0],
    ["Когда миграция завершится, разбор продолжится.", 3],
    ["После миграции продолжим разбор.", 3],
    ["После обновления справки продолжим разбор.", 0],
    ["Когда обновится справка, разбор продолжится.", 0],
  ] as const) {
    for (const separator of [" ", "\n", "\n\n", "\r\n  \r\n"]) {
      const task = dependencyDialogue(
        `«Отдельной карточкой» означает дождаться миграции T-1234.${separator}${sentence} ${question}`,
        "отдельной карточкой",
      );
      assert.equal(draftDependencyDecision(task, "T-1234").sequence, expected, task.history[1].text);
    }
  }
});

test("one ID in a list does not choose a dependency", () => {
  const subjects = [
    "миграция профилей, обновление справки (T-5678)",
    "обновление справки (T-5678), миграция профилей",
    "миграция профилей и обновление справки (T-5678)",
    "миграция профилей / обновление справки (T-5678)",
    "profile migration; documentation (`#t-5678`)",
  ];
  for (const subject of subjects) {
    const text = `Обязательная зависимость: ${subject}`;
    const task = dependencyDialogue(migrationQuestion, text);
    assert.equal(draftDependencySubject(text), undefined, text);
    assert.equal(draftDependencyDecision(task, "T-5678").sequence, 0, text);
    task.history[2].text = "Сделать T-5678 обязательной зависимостью.";
    assert.equal(draftDependencyDecision(task, "T-5678").sequence, 3);
  }
  assert.equal(draftDependencySubject("Обязательная зависимость: Сверить профили (локальные, общие)"),
    "Сверить профили (локальные, общие)");
  assert.equal(draftDependencySubject("Обязательная зависимость: Справка (схемы, примеры и API) (T-5678)"),
    "T-5678");
  assert.equal(draftDependencySubject("Обязательная зависимость: Справка API/SDK (T-5678)"),
    "T-5678");
});

test("a name followed by a single card ID authorizes the card rather than a new title", () => {
  const references = [
    "миграция (T-1234)",
    "миграция (T-1234).",
    "migration ( `#t-1234` )!",
    "T-1234.",
    "T-1234 (миграция).",
  ];
  for (const subject of references) {
    const text = `Обязательная зависимость: ${subject}`;
    const task = dependencyDialogue(migrationQuestion, text);
    assert.equal(draftDependencySubject(text), "T-1234");
    assert.equal(draftDependencyRequest(task, 3)?.subject, "T-1234");
    assert.equal(draftDependencyDecision(task, "T-1234").sequence, 3);
    assert.equal(draftDependencyDecision(task, subject).sequence, 0);
  }
  for (const invalid of ["T-123", "T-1234x", "T-1e4", "`T-1234"]) {
    assert.equal(draftDependencySubject(`Обязательная зависимость: миграция (${invalid})`), undefined);
    assert.equal(draftDependencySubject(`Обязательная зависимость: миграция (${invalid}).`), undefined);
  }
  assert.equal(draftDependencySubject("Обязательная зависимость: миграция (T-1234)?"), undefined);
  assert.equal(draftDependencySubject("Обязательная зависимость: Подготовить отчёт."), "Подготовить отчёт.");
});

test("a conflicting instruction on a separate line requires a new owner choice", () => {
  for (const contradiction of [
    "отдельной карточкой\nОставим миграцию в текущей задаче.",
    "Миграцию не выносить.\nотдельной карточкой",
    "separate card\nKeep the migration in the current task.",
  ]) {
    const task = dependencyDialogue(migrationQuestion, contradiction);
    assert.equal(draftDependencyDecision(task, migration).sequence, 0, contradiction);
  }

  const task = dependencyDialogue(migrationQuestion, "Документацию не обновляем в этом выпуске.\nотдельной карточкой");
  assert.equal(draftDependencyDecision(task, migration).sequence, 3);
});

test("a bare ID selects only an option named in the immediately preceding dependency question", () => {
  const question = "Контекст — T-9876.\n\nКакую карточку сделать обязательной зависимостью: T-1234, либо T-5678?";
  const task = dependencyDialogue(question, "`#t-5678`");
  assert.deepEqual(draftDependencyDecision(task, "T-5678"), { subject: "T-5678", sequence: 3, cancellation: 0 });
  assert.equal(draftDependencyDecision(task, "T-1234").sequence, 0);
  for (const answer of ["T-9876", "T-5678?", "T-5678x", "> T-5678", "T-5678 или T-1234"]) {
    task.history[2].text = answer;
    assert.equal(draftDependencyDecision(task, "T-5678").sequence, 0, answer);
  }
  task.history[2].text = "T-9876";
  assert.equal(draftDependencyDecision(task, "T-9876").sequence, 0);
  assert.equal(draftDependencyDecision(dependencyDialogue("Какую карточку обсудим: T-1234 или T-5678?", "T-5678"), "T-5678").sequence, 0);
  assert.equal(draftDependencyDecision(dependencyDialogue("Which card should be a required dependency: T-1234 or T-5678?", "T-1234"), "T-1234").sequence, 3);
});

test("draft dependency cancellation recognises the original title after an ID handoff", () => {
  for (const cancelled of [migration, "#T-0387"]) {
    const task = dependencyDialogue(
      `«отдельной карточкой» означает дождаться миграции T-0387.\n\n${migrationQuestion}`,
      "отдельной карточкой",
    );
    task.history.push({ at: task.createdAt, action: "coordination", actor: "agent", text: "Обязательная зависимость: T-0387" });
    task.history.push({ at: task.createdAt, action: "chat", actor: "user", chat: { model: "fixture", effort: "low" },
      text: `Отменить обязательную зависимость: ${cancelled}` });
    assert.deepEqual(draftDependencyDecision(task, "T-0387", false, 4), { subject: "T-0387", sequence: 3, cancellation: 5 });
  }
});

test("a draft chat question survives comments and restart and queues only one current review", t => {
  const root = mkdtempSync(join(tmpdir(), "draft-chat-mail-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0001";
  const read = () => readTask(new BoardStore(location), id);
  const card = createTask(id, { actor: "user", title: "Replay", criteria: ["Replay nine snapshots"] });
  const at = card.createdAt;
  const text = "Where are the nine original snapshots?";
  card.history.push(
    { at, action: "draft-discussion-running", actor: "agent" },
    { at, action: "chat", actor: "agent", text, chat: { model: "fixture", effort: "low", dialogueAudience: "manager" } },
    { at, action: "comment", actor: "manager", text: "Checking." },
    { at, action: "comment", actor: "manager", text: "Looks good." },
  );
  const replyTo = card.history.length - 2;
  store.create({
    ...card,
    revision: 13,
    awaitingAnswer: true,
    awaitingOwnerAnswer: false,
    draftConfirmed: false,
    managerReadThrough: card.history.length,
  });
  const state = taskQuestionState(read());
  assert.equal(state.questionAudience, "manager");
  assert.equal(state.draftManagerQuestionText, text);
  const renderer = readFileSync(new URL("../src/desktop/renderer.js", import.meta.url), "utf8");
  const start = renderer.indexOf("    const approval = draftApprovalState(task);");
  const approval = renderer.slice(renderer.indexOf("function draftApprovalState("), renderer.indexOf("function taskStatusBadge("));
  const end = renderer.indexOf('  if (["ready", "in_progress"', start);
  const chat = readFileSync(new URL("../src/desktop/chat.js", import.meta.url), "utf8");
  const phase = chat.slice(chat.indexOf("function draftDiscussionPhase("), chat.indexOf("function taskChat("));
  const confirmation = renderer.match(/^const hasDraftConfirmation = .*$/m)![0];
  const render = (task = read()) => {
    const visible: string[] = [];
    runInNewContext(phase + confirmation + "\n" + approval + "{" + renderer.slice(start, end), {
      task: { ...task, ...taskQuestionState(task) },
      manualBoard: () => false,
      body: { append: (value: string) => visible.push(value) },
      actions: { append: (button: { id: string }) => visible.push(button.id) },
      button: (label: () => string) => ({ id: label() }),
      element: (_tag: string, value: string | (() => string)) => typeof value === "function" ? value() : value,
      t: (key: string) => key,
    });
    return visible;
  };
  assert.deepEqual(render(), ["task_question.approval_waiting_for_manager", text]);
  assert.throws(() => changeTask(read(), "approve", { actor: "user" }), { code: "TASK_AWAITING_ANSWER" });
  const inbox = () => managerInbox([read()]).filter(mail => mail.draftQuestion);
  assert.deepEqual(inbox().map(mail => mail.sequence), [replyTo]);
  assert.equal(teamInbox(store, id, "manager").messages.at(-1)?.text, text);
  assert.equal(read().history.length, card.history.length);
  assert.equal(read().draftDiscussion, undefined);
  const mailed = read();
  mailed.history.splice(replyTo - 1, 0, {
    at, action: "coordination", actor: "agent", text, messageKind: "question",
    expertMessage: { from: id, to: "manager" },
  });
  assert.deepEqual(managerInbox([mailed]).map(mail => mail.sequence), [replyTo]);
  assert.deepEqual(managerInbox([{ ...read(), awaitingOwnerAnswer: true }]), []);
  assert.deepEqual(managerInbox([{ ...read(), awaitingAnswer: false }]), []);
  const answer = { to: id, replyTo, kind: "decision", text: "Use the fixture." };
  const send = () => sendTeamMessage(new BoardStore(location), id, "manager", answer);
  const saved = send();
  assert.deepEqual(send(), saved);
  assert.deepEqual(inbox(), []);
  assert.deepEqual(read().draftDiscussion, { phase: "queued", managerReply: saved.sequence });
  const failure = {
    phase: "failed" as const, reason: "Codex returned an invalid task discussion result.", managerReply: saved.sequence,
  };
  assert.deepEqual(render(), ["draft_discussion.queued", "task_question.open_dialogue_button"]);
  assert.deepEqual(render({ ...read(), draftDiscussion: failure }), render());
  assert.deepEqual(render({ ...read(), draftDiscussion: { ...failure, readOnlyReplay: true } }),
    ["draft_discussion.interrupted", "task_question.open_dialogue_button"]);
  assert.equal(read().draftConfirmed, false);
  const startReview = () => store.save({
    ...read(),
    draftDiscussion: { phase: "running", managerReply: saved.sequence },
  });
  const running = startReview();
  store.save(changeTask(running, "update", {
    actor: "manager", revision: running.revision, description: "Replay from the fixture.",
  }));
  const finish = (revision: number) => addChatMessage(store, read(), {
    actor: "agent", model: "fixture", effort: "low", draftDiscussion: true,
    revision, managerReply: saved.sequence, text: "Verified.", awaitingAnswer: false,
  });
  assert.equal(finish(running.revision).draftDiscussion?.phase, "queued");
  assert.equal(read().draftConfirmed, false);
  assert.equal(finish(startReview().revision).draftConfirmed, true);
  assert.deepEqual(render(), ["task-approve"]);
  assert.deepEqual(send(), saved);
  assert.equal(read().draftDiscussion, undefined);
  assert.deepEqual(read().criteria, card.criteria);
});

test("draft manager replies are linked, persisted once, and survive a concurrent discussion", t => {
  const root = mkdtempSync(join(tmpdir(), "draft-manager-reply-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0001";
  const read = () => readTask(store, id);
  store.create({
    ...createTask(id, { actor: "user", title: "Publication format" }),
    draftDiscussion: { phase: "running" },
    awaitingAnswer: true,
  });

  const ask = (to: string, text: string) => sendTeamMessage(store, id, id, { to, text, kind: "question" });
  const format = ask("manager", "Which format is used?");
  const owner = ask("owner", "Who signs off?");
  assert.deepEqual(managerInbox([read()]).filter(mail => mail.draftQuestion).map(mail => mail.sequence), [format.sequence]);

  const answer = { to: id, text: "Use CSV.", replyTo: format.sequence };
  for (const replyTo of [String(format.sequence), "2x", "0x2", null, 0]) {
    assert.throws(() => sendTeamMessage(store, id, "manager", { ...answer, replyTo }), { code: "INVALID_INPUT" });
  }
  assert.equal(read().draftDiscussion?.managerReply, undefined);
  sendTeamMessage(store, id, "manager", { ...answer, to: "team" });
  assert.equal(read().draftDiscussion?.managerReply, undefined);
  const first = sendTeamMessage(store, id, "manager", answer);
  assert.deepEqual(sendTeamMessage(store, id, "manager", answer), first);
  assert.deepEqual(readTask(new BoardStore(location), id).draftDiscussion, { phase: "running", managerReply: first.sequence });
  assert.equal(managerInbox([read()]).some(mail => mail.sequence === format.sequence), false);
  assert.equal(managerInbox([read()]).some(mail => mail.sequence === owner.sequence), true);

  const finish = (text: string, awaitingAnswer: boolean, managerReply?: number) => addChatMessage(store, read(), {
    model: "fixture", effort: "low", actor: "agent", draftDiscussion: true,
    revision: read().revision, text, awaitingAnswer, managerReply,
  });
  assert.deepEqual(finish("Waiting for clarifications.", true).draftDiscussion, { phase: "queued", managerReply: first.sequence });
  store.save({ ...read(), draftDiscussion: { phase: "running", managerReply: first.sequence } });
  const delimiter = ask("manager", "Which delimiter?");
  const second = sendTeamMessage(store, id, "manager", { to: id, replyTo: delimiter.sequence, text: "Use comma." });
  const partial = finish("The owner still needs to confirm who signs off.", true, first.sequence);
  assert.equal(partial.draftManagerReplyThrough, first.sequence);
  assert.deepEqual(partial.draftDiscussion, { phase: "queued", managerReply: second.sequence });

  store.save({ ...read(), draftDiscussion: { phase: "running", managerReply: second.sequence } });
  assert.throws(() => finish("Duplicate response.", false, first.sequence), { code: "CHAT_CHANGED" });
  assert.throws(() => finish("Unlinked response.", false, delimiter.sequence), { code: "CHAT_CHANGED" });
  sendTeamMessage(store, id, "owner", { to: id, replyTo: owner.sequence, text: "The owner signs off." });
  const ready = finish("The draft is ready for approval.", false, second.sequence);
  assert.equal(ready.status, "draft");
  assert.equal(ready.awaitingAnswer, false);
  assert.equal(ready.draftConfirmed, true);
  assert.equal(ready.draftManagerReplyThrough, second.sequence);
  assert.equal(ready.draftDiscussion, undefined);
});

test("saved owner and manager questions resolve independently", t => {
  const root = mkdtempSync(join(tmpdir(), "task-question-audience-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0001";
  const read = () => readTask(new BoardStore(location), id);
  const audience = () => taskQuestionAudience(read());
  store.create({
    ...createTask(id, { actor: "user", title: "Publication format", criteria: ["Publish the report."] }),
    awaitingAnswer: true,
    draftDiscussion: { phase: "running" },
  });
  assert.equal(audience(), "owner");

  const question = sendTeamMessage(store, id, id, { to: "manager", kind: "question", text: "Which format?" });
  assert.equal(audience(), "manager");
  assert.throws(() => changeTask(read(), "approve", {}), { code: "TASK_AWAITING_ANSWER" });
  sendTeamMessage(store, id, "manager", { to: id, text: "Checking the format." });
  assert.equal(audience(), "manager");
  const answer = sendTeamMessage(store, id, "manager", { to: id, text: "Use CSV.", replyTo: question.sequence });
  // The legacy owner wait predates the manager question.
  assert.equal(audience(), "owner");

  const input = {
    actor: "agent", model: "fixture", effort: "low", draftDiscussion: true, revision: read().revision,
    text: "Who signs off on the CSV?", awaitingAnswer: true, managerReply: answer.sequence,
  };
  for (const invalid of ["true", 1, null]) {
    assert.throws(() => addChatMessage(store, read(), { ...input, awaitingOwnerAnswer: invalid }), { code: "INVALID_INPUT" });
  }
  addChatMessage(store, read(), { ...input, awaitingOwnerAnswer: true });
  assert.equal(audience(), "owner");

  const destination = sendTeamMessage(store, id, id, { to: "manager", kind: "question", text: "Which destination?" });
  assert.equal(audience(), "owner");
  assert.equal(taskQuestionAudience({ ...read(), status: "cancelled" }), undefined);
  const destinationReply = sendTeamMessage(store, id, "manager", { to: id, text: "Use the shared folder.", replyTo: destination.sequence });
  store.save({ ...read(), draftDiscussion: { phase: "running", managerReply: destinationReply.sequence } });
  addChatMessage(store, read(), {
    actor: "agent", model: "fixture", effort: "low", draftDiscussion: true,
    revision: read().revision, managerReply: destinationReply.sequence,
    text: "Both clarifications are complete.", awaitingAnswer: false, awaitingOwnerAnswer: false,
  });
  // The destination reply does not identify who signs off on the CSV.
  assert.equal(audience(), "owner");
  assert.equal(read().draftConfirmed, false);
  assert.throws(() => changeTask(read(), "approve", {}), { code: "TASK_AWAITING_ANSWER" });
});

test("an active task waits only for explicitly linked manager answers", () => {
  const task = { ...createTask("T-0001", { actor: "user", title: "Report" }), status: "in_progress" as const };
  const update = sendTaskMessage(task, { text: "Do we have a format? I will check." }, "agent");
  assert.equal(taskQuestionAudience(update), undefined);

  const question = sendTaskMessage(update, { kind: "question", text: "Which format?" }, "agent");
  assert.equal(taskQuestionAudience(question), "manager");
  const unrelated = sendTaskMessage(question, { text: "I have an update." }, "manager");
  assert.equal(taskQuestionAudience(unrelated), "manager");

  const answer = sendTaskMessage(unrelated, { text: "Use CSV.", replyTo: question.history.length }, "manager");
  assert.equal(taskQuestionAudience(answer), undefined);
});

test("team questions use the saved recipient and close only on a linked reply from that recipient", t => {
  const root = mkdtempSync(join(tmpdir(), "task-team-question-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0001";
  const read = () => readTask(new BoardStore(location), id);
  const audience = () => taskQuestionAudience(read());
  store.create({ ...createTask(id, { actor: "user", title: "Report" }), status: "review" });
  const ask = (sender: string, to: string, text: string) =>
    sendTeamMessage(store, id, sender, { kind: "question", to, text });

  const owner = ask(id, "owner", "Who should receive the report?");
  const manager = ask("reviewer", "manager", "Which format is approved?");
  const secondManager = ask(id, "manager", "Where should we publish it?");
  assert.equal(audience(), "owner");

  sendTeamMessage(store, id, "manager", { to: id, replyTo: owner.sequence, text: "The team." });
  sendTeamMessage(store, id, "owner", { to: "reviewer", replyTo: owner.sequence, text: "The team." });
  sendTeamMessage(store, id, "owner", { to: id, text: "Thanks." });
  sendTeamMessage(store, id, "owner", { kind: "question", to: id, replyTo: owner.sequence, text: "Which report?" });
  assert.equal(audience(), "owner");
  assert.deepEqual(taskQuestionState(read()).openOwnerQuestionSequences, [owner.sequence]);
  assert.deepEqual(taskQuestionState({ ...read(), status: "cancelled" }).openOwnerQuestionSequences, []);

  sendTeamMessage(store, id, "owner", { to: id, replyTo: owner.sequence, text: "The team." });
  assert.equal(audience(), "manager");
  assert.deepEqual(taskQuestionState(read()).openOwnerQuestionSequences, []);
  sendTeamMessage(store, id, "manager", { to: id, replyTo: secondManager.sequence, text: "Use the shared folder." });
  assert.equal(audience(), "manager");
  sendTeamMessage(store, id, "manager", { to: "reviewer", replyTo: manager.sequence, text: "Use CSV." });
  assert.equal(audience(), undefined);
});

test("manager relay saves the owner chat source and closes only the quoted question", t => {
  const root = mkdtempSync(join(tmpdir(), "task-owner-answer-relay-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0001";
  store.create({ ...createTask(id, { actor: "user", title: "Report" }), status: "in_progress" });
  const read = () => readTask(new BoardStore(location), id);
  const open = () => taskQuestionState(read()).openOwnerQuestionSequences;
  const prompt = "Publish the verified report?";
  const question = sendTeamMessage(store, id, id, { to: "owner", kind: "question", text: prompt });
  const other = sendTeamMessage(store, id, "reviewer", { to: "owner", kind: "question", text: "Keep the draft?" });
  assert.deepEqual(open(), [other.sequence, question.sequence]);

  const chat = (text: string) => addChatMessage(store, read(), { model: "fixture", effort: "low", text }).history.length;
  const ordinary = chat("Thanks for the update.");
  const quoteOnly = chat(["Quote 1:", "```", prompt, "```"].join("\n"));
  const ownerAnswerSequence = chat(["Quote 1:", "```", prompt, "```", "User comment:", "```", "Yes", "```"].join("\n"));
  const relay = { to: id, kind: "decision", replyTo: question.sequence, text: "The owner approved publication." };
  assert.deepEqual(open(), [other.sequence, question.sequence]);
  sendTeamMessage(store, id, "manager", relay);
  assert.deepEqual(open(), [other.sequence, question.sequence]);

  function reject(sender: string, input: Record<string, unknown>) {
    assert.throws(() => sendTeamMessage(store, id, sender, { ...relay, ownerAnswerSequence, ...input }),
      (error: unknown) => error instanceof TaskboardError && error.code === "INVALID_INPUT");
  }
  reject("manager", { to: "reviewer" });
  reject("manager", { to: "reviewer", replyTo: other.sequence });
  reject("manager", { kind: "question" });
  reject("owner", {});
  for (const invalid of [ordinary, quoteOnly, question.sequence, read().history.length + 1, "3letters", "0x3", "3e0", 3.5]) {
    reject("manager", { ownerAnswerSequence: invalid });
  }
  assert.deepEqual(open(), [other.sequence, question.sequence]);

  const sent = sendTeamMessage(store, id, "manager", { ...relay, ownerAnswerSequence });
  assert.deepEqual(open(), [other.sequence]);
  assert.equal(read().history[sent.sequence - 1].expertMessage?.ownerAnswerSequence, ownerAnswerSequence);
  assert.deepEqual(sendTeamMessage(store, id, "manager", { ...relay, ownerAnswerSequence }), sent);
  sendTeamMessage(store, id, "owner", { to: "reviewer", replyTo: other.sequence, text: "Keep the draft." });
  assert.deepEqual(taskQuestionState(read()), { openOwnerQuestionSequences: [] });
});

test("ready card links an unquoted answer only on the owner's exact instruction", t => {
  const root = mkdtempSync(join(tmpdir(), "task-owner-link-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0001";
  store.create({ ...createTask(id, { actor: "user", title: "Report" }), status: "ready" });
  const read = () => readTask(new BoardStore(location), id);
  const ask = (text: string) => sendTeamMessage(store, id, id, { to: "owner", kind: "question", text }).sequence;
  const first = ask("Publish?");
  const second = ask("Keep draft?");
  const chat = (text: string) => addChatMessage(store, read(), { model: "fixture", effort: "low", text }).history.length;
  const answer = chat("Yes");
  const comment = chat("Thanks.");
  const order = chat(`Ответ #${answer} на вопрос #${first}`);
  const link = { to: id, kind: "decision", text: "See saved answer", replyTo: first,
    ownerAnswerSequence: answer, ownerConfirmationSequence: order };
  const send = (fields = {}) => sendTeamMessage(store, id, "manager", { ...link, ...fields });
  for (const invalid of [comment, answer, undefined, "3x", "3e0", "0x3", 1.5]) {
    assert.throws(() => send({ ownerConfirmationSequence: invalid }), TaskboardError);
  }
  assert.throws(() => send({ replyTo: second }), TaskboardError);
  assert.throws(() => send({ ownerAnswerSequence: comment }), TaskboardError);
  assert.throws(() => sendTeamMessage(store, id, id, link), TaskboardError);
  assert.deepEqual(taskQuestionState(read()).openOwnerQuestionSequences, [second, first]);
  const sent = send();
  assert.deepEqual(send({ text: "Retry" }), sent);
  assert.deepEqual(taskQuestionState(read()).openOwnerQuestionSequences, [second]);
  assert.throws(() => send({
    replyTo: second, ownerConfirmationSequence: chat(`Ответ #${answer} на вопрос #${second}`),
  }), TaskboardError);
  const saved = addChatMessage(store, read(), {
    model: "fixture", effort: "low", text: "Keep it", ownerQuestionSequence: second,
  });
  assert.deepEqual(taskQuestionState(saved).openOwnerQuestionSequences, []);

  const limits = { manager: 0, executor: 1, reviewer: 1 };
  const occupied = { id: "slot", kind: "slot" as const, role: "executor" as const, owner: 1, task: "T-0002" };
  store.index.settings.autoQueue = { paused: true, order: [], held: [], revision: 1 };
  assert.equal(planQueue(store, [saved], [], limits).waiting[0].reason, "paused");
  store.index.settings.autoQueue.paused = false;
  const dependent = { ...saved, dependencies: ["T-0002"] };
  assert.equal(planQueue(store, [dependent], [], limits).waiting[0].reason, "dependencies");
  assert.equal(planQueue(store, [saved], [occupied], limits).waiting[0].reason, "executor-busy");
  assert.equal(planQueue(store, [saved], [], limits).next?.action, "start");
});

test("dialogue retains the selected question on block and reconciles a lost save receipt", () => {
  const source = readFileSync(new URL("../src/desktop/chat.js", import.meta.url), "utf8");
  const select = source.slice(source.indexOf("const canAnswer ="), source.indexOf("composer.append(quoteDraft.root, pendingFiles"));
  const draft = { text: "Yes", files: [], ownerQuestionSequence: 2, error: "Disconnected" };
  const message = {
    id: "request", draftText: draft.text, ownerQuestionSequence: 2, files: [], quotes: [], error: draft.error,
  };
  const outgoing = new Map([[message.id, message]]);
  Object.assign(draft, { outgoing, waitingForSave: message });
  const history = [{}, { text: "Proceed?" }, { text: "Keep?" }];
  function render(status: string, open: number[]) {
    const options: { value: string; disabled?: boolean }[] = [];
    const target = {
      value: "", style: {}, setAttribute() {}, addEventListener() {},
      add: (option: { value: string }) => options.push(option),
    };
    runInNewContext(select, {
      draft, task: { status, history }, openOwnerQuestions: new Set(open),
      composer: { append() {} }, element: () => target, t: String,
      Option: class {
        value: string;
        constructor(_label: string, value: string) {
          this.value = value;
        }
      },
    });
    assert.equal(target.value, "2");
    assert.equal(draft.text, "Yes");
    return options.find(option => option.value === "2");
  }
  for (const status of ["in_progress", "review", "blocked", "ready"]) {
    assert.ok(render(status, [3, 2]));
  }
  assert.equal(render("blocked", [3])?.disabled, true);
  const confirm = source.slice(source.indexOf("function confirmTaskChatMessage"), source.indexOf("let lastTaskReview"));
  const reconcile = source.slice(source.indexOf("const outgoing = draft.outgoing"), source.indexOf("const savedRuns = draft.savedRuns"));
  const task = { history: [{ actor: "user", chat: { requestId: message.id } }] };
  runInNewContext(confirm + reconcile, { draft, task });
  assert.equal(outgoing.size, 0);
  assert.equal(draft.text, "");
  assert.equal(draft.error, "");
  assert.equal(draft.ownerQuestionSequence, undefined);
});

test("blocked task keeps owner replies linked across restart and manual queue pause", t => {
  const root = mkdtempSync(join(tmpdir(), "task-owner-blocked-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0001";
  store.create({ ...createTask(id, { actor: "user", title: "Report" }), status: "in_progress" });
  const read = () => readTask(new BoardStore(location), id);
  const ask = { to: "owner", kind: "question", text: "Proceed?" };
  const first = sendTeamMessage(store, id, id, ask).sequence;
  const second = sendTeamMessage(store, id, "reviewer", ask).sequence;
  const revision = read().revision;
  store.save(changeTask(read(), "block", { reason: "Decision", condition: "Answer" }));
  const input = {
    text: "Yes", model: "fixture", effort: "low", ownerQuestionSequence: first,
    requestId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  };
  const saved = addChatMessage(store, read(), input);
  assert.deepEqual(taskQuestionState(read()).openOwnerQuestionSequences, [second]);
  assert.equal(saved.history.at(-1)?.expertMessage?.to, id);
  const replay = addChatMessage(new BoardStore(location), read(), { ...input, revision });
  assert.equal(replay.history.length, saved.history.length);
  const answer = { ...input, requestId: undefined, ownerQuestionSequence: second };
  assert.throws(() => addChatMessage(store, { ...read(), status: "draft" }, answer), { code: "INVALID_TRANSITION" });
  assert.throws(() => addChatMessage(store, read(), { ...answer, revision }), { code: "REVISION_CONFLICT" });
  assert.throws(() => addChatMessage(store, read(), { ...answer, actor: "agent" }), { code: "INVALID_INPUT" });
  assert.throws(() => addChatMessage(store, read(), { ...input, requestId: undefined }), { code: "CHAT_CHANGED" });
  const plan = () => planQueue(store, [read()], [], { manager: 0, executor: 1, reviewer: 1 });
  assert.equal(plan().waiting[0].reason, "blocked");
  const complete = addChatMessage(store, read(), { ...answer, revision: read().revision });
  assert.equal(complete.history.at(-1)?.expertMessage?.to, "reviewer");
  assert.deepEqual(taskQuestionState(read()).openOwnerQuestionSequences, []);
  assert.equal(plan().waiting[0].reason, "blocked");
  store.index.settings.autoQueue = { paused: true, order: [], held: [], revision: 1 };
  store.save(changeTask(read(), "unblock", { actor: "manager", reason: "Confirmed" }));
  assert.equal(plan().waiting[0].reason, "paused");
  store.index.settings.autoQueue.paused = false;
  assert.equal(plan().next?.action, "start");
});

test("owner reply in the dialogue reaches only the selected sender once", t => {
  const root = mkdtempSync(join(tmpdir(), "task-owner-selection-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0001";
  store.create({ ...createTask(id, { actor: "user", title: "Report" }), status: "review" });
  const read = () => readTask(new BoardStore(location), id);
  const ask = { to: "owner", kind: "question", text: "Достаточно кода?" };
  const first = sendTeamMessage(store, id, "reviewer", ask).sequence;
  const second = sendTeamMessage(store, id, id, ask).sequence;
  const input = {
    text: "можно по коду", model: "fixture", effort: "low", ownerQuestionSequence: first,
    requestId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  };
  for (const invalid of [0, "2e0", "2x", 1.5, 999]) {
    assert.throws(() => addChatMessage(store, read(), { ...input, ownerQuestionSequence: invalid }));
  }
  const saved = addChatMessage(store, read(), input);
  const repeated = addChatMessage(store, read(), { ...input, ownerQuestionSequence: second });
  assert.equal(repeated.history.length, saved.history.length);
  assert.deepEqual(taskQuestionState(read()).openOwnerQuestionSequences, [second]);
  const mail = teamInbox(new BoardStore(location), id, "reviewer", second).messages;
  assert.equal(mail.length, 1);
  assert.equal(mail[0].replyTo, first);
  assert.equal(mail[0].text, input.text);
  const relay = sendTeamMessage(store, id, "manager", {
    kind: "decision", to: "reviewer", replyTo: first, ownerAnswerSequence: saved.history.length, text: input.text,
  });
  assert.equal(relay.sequence, saved.history.length);
  assert.equal(read().history.length, saved.history.length);
});

test("legacy manager confirmation closes #79 without #103, a brief edit alone cannot bind an answer", () => {
  const task = createTask("T-0001", { actor: "user", title: "Review" });
  const at = task.createdAt;
  const pad = (to: number) => {
    while (task.history.length < to) {
      task.history.push({ at, action: "comment", actor: "agent" });
    }
  };
  const question = {
    at, action: "coordination", actor: "reviewer", messageKind: "question",
    expertMessage: { from: "reviewer", to: "owner" }, text: "Достаточно кода и проверок?",
  } as const;
  const answer = { at, action: "chat", actor: "user", text: "можно по коду", chat: { model: "fixture", effort: "low" } } as const;
  pad(78);
  task.history.push(question);
  pad(81);
  task.history.push(answer);
  pad(83);
  const decision = {
    at, action: "coordination", actor: "manager", messageKind: "decision",
    expertMessage: { from: "manager", to: "reviewer", replyTo: 79 },
    text: "Владелец подтвердил через форму ответа AI Taskboard: достаточно кода и сохранённых проверок.",
  } as const;
  for (const status of ["in_progress", "review"] as const) {
    const open = (history = task.history) => taskQuestionState({ ...task, status, history }).openOwnerQuestionSequences;
    assert.deepEqual(open(), [79]);
    assert.deepEqual(open([...task.history, { ...decision, text: "Владелец не подтвердил решение." }]), [79]);
    assert.deepEqual(open([...task.history, { ...decision, messageKind: "update" }]), [79]);
    assert.deepEqual(open([...task.history, decision]), []);
  }
  task.history.push(decision);
  assert.equal(reviewDecisionSequence(task), 84);
  pad(180);
  task.history.push(question, answer, { at, action: "update", actor: "user", ownerBriefSource: 182, text: answer.text });
  pad(236);
  const reviewApproval = { revision: task.revision, targetHead: null, evidence: [] };
  task.history.push({ at, action: "review-approve", actor: "reviewer", reviewApproval });
  const review = { ...task, status: "review" as const };
  assert.deepEqual(taskQuestionState(review).openOwnerQuestionSequences, [181]);
  assert.equal(currentReviewApproval(review)?.reviewApproval, reviewApproval);
});

test("legacy owner relay requires an unambiguous quotation and a prior accepted chat source", t => {
  const root = mkdtempSync(join(tmpdir(), "task-owner-legacy-relay-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0001";
  const task = { ...createTask(id, { actor: "user", title: "Report" }), status: "in_progress" as const };
  const at = task.createdAt;
  const quote = "Publish the report in the shared folder?";
  const answer = ["Quote 1:", "```", quote, "```", "User comment:", "```", "Yes", "```"].join("\n");
  const question = {
    at, action: "coordination", actor: "agent", messageKind: "question",
    expertMessage: { from: id, to: "owner" }, text: `${quote} The report is ready.`,
  } as const;
  task.history.push(...Array.from({ length: 68 }, () => ({ at, action: "comment", actor: "agent" } as const)));
  task.history.push(
    question,
    { at, action: "comment", actor: "agent" },
    { at, action: "comment", actor: "agent" },
    { at, action: "chat", actor: "user", text: answer, chat: { model: "fixture", effort: "low" } },
    { at, action: "update", actor: "user", text: answer, ownerBriefSource: 73 },
    { at, action: "comment", actor: "agent" },
    { at, action: "coordination", actor: "manager", messageKind: "decision", text: "Publish it.",
      expertMessage: { from: "manager", to: id, replyTo: 70 } },
  );
  assert.equal(task.history.length, 76);
  store.create(task);
  const saved = readTask(new BoardStore(location), id);
  const open = (history = saved.history) => taskQuestionState({ ...saved, history }).openOwnerQuestionSequences;
  assert.deepEqual(open(), []);
  assert.deepEqual(open(saved.history.slice(0, 75)), [70]);

  const update = saved.history[73];
  const relay = saved.history[75];
  for (const [index, event] of [
    [72, { ...saved.history[72], actor: "agent" }],
    [73, { ...update, ownerBriefSource: 72 }],
    [73, { ...update, text: "Unrelated brief edit." }],
    [75, { ...relay, expertMessage: { from: "manager", to: "reviewer", replyTo: 70 } }],
  ] as const) {
    const history = [...saved.history];
    history[index] = event;
    assert.deepEqual(open(history), [70]);
  }
  const ambiguous = [...saved.history];
  ambiguous[70] = { ...question, text: `${quote} The draft also needs approval.` };
  assert.deepEqual(open(ambiguous), [71, 70]);

  const beforeRelay = saved.history.slice(0, 75);
  store.save({ ...saved, history: beforeRelay });
  const result = sendTeamMessage(store, id, "manager", { to: id, kind: "decision", replyTo: 70, text: "Publish it." });
  const reloaded = readTask(new BoardStore(location), id);
  assert.equal(reloaded.history[result.sequence - 1].expertMessage?.ownerAnswerSequence, 73);
  assert.deepEqual(open(reloaded.history), []);
});

test("manager inbox keeps read team questions replyable and delivers one linked answer to each sender", t => {
  const root = mkdtempSync(join(tmpdir(), "active-manager-reply-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const id = "T-0001";
  const read = () => readTask(new BoardStore(location), id);
  store.create({ ...createTask(id, { actor: "user", title: "Report" }), status: "in_progress" });
  const executor = sendTeamMessage(store, id, id, { to: "manager", kind: "question", text: "May I use the fixture?" });
  const reviewer = sendTeamMessage(store, id, "reviewer", { to: "manager", kind: "question", text: "Which result is required?" });
  store.save(sendTaskMessage(read(), { text: "You have access." }, "manager"));
  store.save(acknowledgeTaskMessages(read(), { through: reviewer.sequence }));

  const questions = () => managerInbox([read()]).map(entry => entry.sequence);
  assert.deepEqual(questions(), [executor.sequence, reviewer.sequence]);
  assert.equal(taskQuestionAudience(read()), "manager");
  assert.throws(() => sendTaskMessage(read(), { replyTo: executor.sequence, text: "Yes." }, "manager"), {
    code: "INVALID_INPUT",
    message: `Use team_message with id ${id}, to ${id}, and replyTo ${executor.sequence}.`,
  });
  const answer = { to: id, replyTo: executor.sequence, text: "Yes." };
  for (const replyTo of [String(executor.sequence), "2x", "0x2", null, 0]) {
    assert.throws(() => sendTeamMessage(store, id, "manager", { ...answer, replyTo }), { code: "INVALID_INPUT" });
  }
  assert.throws(() => sendTeamMessage(store, id, "manager", { ...answer, to: "reviewer" }), { code: "INVALID_INPUT" });
  assert.throws(() => sendTeamMessage(store, id, "manager", { ...answer, kind: "question" }), { code: "INVALID_INPUT" });
  assert.deepEqual(questions(), [executor.sequence, reviewer.sequence]);

  const saved = sendTeamMessage(store, id, "manager", answer);
  const reopened = new BoardStore(location);
  assert.deepEqual(sendTeamMessage(reopened, id, "manager", answer), saved);
  const executorMail = teamInbox(reopened, id, id, reviewer.sequence).messages;
  assert.equal(executorMail.length, 1);
  assert.equal(executorMail[0].replyTo, executor.sequence);
  assert.equal(executorMail[0].text, answer.text);
  assert.deepEqual(questions(), [reviewer.sequence]);
  assert.equal(taskQuestionAudience(read()), "manager");

  sendTeamMessage(reopened, id, "manager", { to: "reviewer", replyTo: reviewer.sequence, text: "The CSV." });
  const reviewerMail = teamInbox(reopened, id, "reviewer", saved.sequence).messages;
  assert.equal(reviewerMail.length, 1);
  assert.equal(reviewerMail[0].replyTo, reviewer.sequence);
  assert.deepEqual(questions(), []);
  assert.equal(taskQuestionAudience(read()), undefined);
});

test("T-0140 question reconciliation uses the same rules in auto review and draft dialogue", async () => {
  const connectedRule = "При отказе обновления подключённого устройства сохрани прежнюю раскладку.";
  const deferredRule = "При отказе первого применения отложенной раскладки удали её из настроек.";
  const question = "При отказе первого применения отложенной раскладки удалить её или повторить попытку?";
  for (const mode of ["initial", undefined] as const) {
    for (const answerSource of ["description", "criteria", "subtasks", "history", undefined] as const) {
      const gap = answerSource === undefined;
      const task = {
        id: "T-0140",
        status: "draft",
        description: answerSource === "description" ? connectedRule + " " + deferredRule : connectedRule,
        criteria: answerSource === "criteria" ? [deferredRule] : [],
        subtasks: answerSource === "subtasks" ? [{ title: deferredRule, done: false }] : [],
        awaitingAnswer: mode === undefined,
      };
      const history = [
        ...(mode === undefined ? [{ actor: "agent", action: "chat", text: question }] : []),
        ...(answerSource === "history" ? [{ actor: "user", action: "chat", text: deferredRule }] : []),
      ];
      const latestUserMessage = mode === undefined ? { text: "Это уже в задаче." } : undefined;
      const prompt = JSON.stringify({ task, history, latestUserMessage });
      const questionText = gap ? connectedRule + " " + question : "";
      const output = mode === "initial"
        ? { questions: questionText }
        : { text: questionText || "Уточнение снято. Задача готова к утверждению.", awaitingAnswer: gap, confirmsDraft: !gap };
      const fixture = providerResult({ text: JSON.stringify(output) }, mode, undefined, true, prompt);

      const result = await fixture.pending;
      assert.equal(result.awaitingAnswer, gap);
      assert.equal(result.text.includes(question), gap);
      assert.match(fixture.options().instructions, /current description, acceptance criteria, subtasks, and relevant answers/);
      assert.match(fixture.options().instructions, /reread the current brief/);
      assert.match(fixture.options().instructions, /only resolves another when the brief makes it applicable/);
    }
  }
});

test("clarification instructions reach automatic review, manager handoff and resumed draft dialogue", async () => {
  const initial = { questions: "", awaitingOwnerAnswer: false };
  const reply = { text: "The draft is ready.", awaitingAnswer: false, awaitingOwnerAnswer: false };
  for (const [mode, draft, answer] of [
    ["initial", true, initial],
    ["handoff", true, reply],
    [undefined, true, { ...reply, confirmsDraft: true }],
    [undefined, false, reply],
  ] as const) {
    const fixture = providerResult({ text: JSON.stringify(answer) }, mode, undefined, draft);
    await fixture.pending;
    const instructions = fixture.options().instructions;
    const usesDraftClarification = Boolean(mode || draft);
    assert.equal(instructions.includes("Verify relevant attachments and available project files before asking"), usesDraftClarification);
    assert.equal(instructions.includes("recommend a specific option and briefly explain what choosing it would change"), usesDraftClarification);
    assert.equal(instructions.includes("If a question depends on a decision still open, wait for that answer before asking it"), usesDraftClarification);
  }
});

test("draft review checks expensive requirements before confirming the saved brief", async () => {
  for (const [mode, answer] of [
    ["initial", { questions: "" }],
    ["handoff", { text: "The draft is ready.", awaitingAnswer: false }],
    [undefined, { text: "The draft is ready.", awaitingAnswer: false, confirmsDraft: true }],
  ] as const) {
    const fixture = providerResult({ text: JSON.stringify(answer) }, mode, undefined, true);
    await fixture.pending;
    assert.ok(fixture.tools().includes("team_message"));
    assert.match(fixture.options().instructions, /Apply Ponytail before the first save/);
    assert.match(fixture.options().instructions, /disproportionate mandatory check.*team_message/);
  }
});

test("both discussion modes return explicit question state without parsing punctuation", async () => {
  for (const questions of ["Which format and destination?", ""]) {
    const awaitingOwnerAnswer = Boolean(questions);
    const f = providerResult({ text: JSON.stringify({ questions, awaitingOwnerAnswer }), commentary: ["hidden"] }, "initial");
    const result = await f.pending;
    assert.equal(result.text, questions);
    assert.equal(result.awaitingAnswer, awaitingOwnerAnswer);
    assert.equal(result.awaitingOwnerAnswer, awaitingOwnerAnswer);
    assert.deepEqual([...result.commentary], []);
  }
  for (const [text, awaitingAnswer] of [
    ["Which format?", true], ["Destination still needs clarification.", true],
    ["Ready. Questions? Optional help is available.", false], ["All received.", false],
    ["The remaining question is no longer needed.", false],
  ] as const) {
    const f = providerResult({
      text: JSON.stringify({ text, awaitingAnswer, awaitingOwnerAnswer: awaitingAnswer }),
      attachmentSources: [{ name: "result.png" }],
    });
    const result = await f.pending;
    assert.equal(result.text, text);
    assert.equal(result.awaitingAnswer, awaitingAnswer);
    assert.equal(result.awaitingOwnerAnswer, awaitingAnswer);
    assert.equal(result.attachmentSources[0].name, "result.png");
    assert.ok(f.options().finalAnswerSchema.required.includes("awaitingOwnerAnswer"));
  }
  const manager = providerResult({ text: '{"text":"Waiting for the manager.","awaitingAnswer":true,"awaitingOwnerAnswer":false}' });
  assert.equal((await manager.pending).awaitingOwnerAnswer, false);
});

test("draft dialogue requires explicit confirmation independently of open questions", async () => {
  const response = { text: "Hello!", awaitingAnswer: false };
  for (const variant of [response, { ...response, confirmsDraft: "true" },
    { ...response, awaitingAnswer: true, confirmsDraft: true }]) {
    const malformed = providerResult({ text: JSON.stringify(variant) }, undefined, undefined, true);
    await assert.rejects(malformed.pending, /invalid task discussion result/);
  }

  const neutral = providerResult({ text: JSON.stringify({ ...response, confirmsDraft: false }) }, undefined, undefined, true);
  assert.equal((await neutral.pending).confirmsDraft, false);
  assert.ok(neutral.options().finalAnswerSchema.required.includes("confirmsDraft"));
  const confirmed = providerResult({
    text: JSON.stringify({ text: "The draft is ready for approval.", awaitingAnswer: false, confirmsDraft: true }),
  }, undefined, undefined, true);
  assert.equal((await confirmed.pending).confirmsDraft, true);
});

test("automatic discussion modes can use team mail and require a concrete handoff reply", async () => {
  const initial = providerResult({ text: '{"questions":""}' }, "initial");
  const handoff = providerResult({ text: '{"text":"Ready for approval.","awaitingAnswer":false}' }, "handoff");
  await initial.pending;
  assert.equal((await handoff.pending).awaitingAnswer, false);
  const pattern = new RegExp(handoff.options().finalAnswerSchema.properties.text.pattern);
  assert.equal(pattern.test(" \n "), false);
  assert.equal(pattern.test("Готово."), true);
  assert.match(handoff.options().instructions, /releaseDependency/);
  for (const session of [initial, handoff]) {
    assert.deepEqual(Array.from(session.tools()), ["team_inbox", "team_message"]);
    assert.equal(session.options().tools.length, 0);
  }
  await assert.rejects(providerResult({ text: '{"text":" ","awaitingAnswer":true}' }, "handoff").pending,
    /invalid task discussion result/);
});

test("discussion streaming decodes JSON strings and saves the first reply timestamp", async () => {
  const at = "2026-11-19T12:34:56.789Z";
  let visible: any[] = [];
  const text = 'Принято: "узкое окно".\nПуть C:\\temp\\new, цвет #FFFFFF.';
  const encoded = JSON.stringify({ text, awaitingAnswer: false });
  const f = providerResult({ text: encoded }, undefined, items => { visible = items; }, false, "{}", false);
  const publish = (value: string) => f.options().onActivity([
    { id: "reply", type: "agentMessage", phase: "final_answer", text: value, at, status: "inProgress" },
  ]);
  for (let length = 1; length <= encoded.length; length++) {
    publish(encoded.slice(0, length));
    assert.ok(text.startsWith(visible[0].text), JSON.stringify(visible[0].text));
    assert.equal(visible[0].at, at);
  }
  assert.equal(visible[0].text, text);
  publish(String.raw`{"text":"Уже видно\u04`);
  assert.equal(visible[0].text, "Уже видно");
  publish(String.raw`{"awaitingAnswer":false,"dialogueAudience":"owner","text":"Уже видно\u0434"}`);
  assert.equal(visible[0].text, "Уже виднод");
  const result = await f.pending;
  assert.equal(result.at, at);
  assert.equal(result.text, text);
});

test("a manager handoff waits for the saved dialogue reply and keeps its source timestamp", async () => {
  const at = "2026-11-19T12:34:56.789Z";
  const summary = "Ready for approval.";
  const encoded = JSON.stringify({ text: summary, awaitingAnswer: false });
  const snapshots: any[][] = [];
  const fixture = providerResult({ text: encoded }, "handoff", items => snapshots.push(Array.from(items)));
  const progress = { id: "private-note", type: "agentMessage", phase: "commentary", text: "The manager wrote…" };
  const final = { id: "reply", type: "agentMessage", phase: "final_answer", text: encoded, at };
  fixture.options().onActivity([progress, final]);

  assert.deepEqual(snapshots, [[]]);
  const result = await fixture.pending;
  assert.equal(result.at, at);
  assert.equal(result.text, summary);
});

test("a normal discussion with team mail holds text before the first tool call", async () => {
  const at = "2026-11-19T12:34:56.789Z";
  const text = "Уточните у менеджера, сколько мест предусмотрено для сенсоров.";
  const encoded = JSON.stringify({
    text,
    dialogueAudience: "manager",
    awaitingAnswer: true,
    awaitingOwnerAnswer: false,
    confirmsDraft: false,
  });
  let itemsPublished: number | undefined;
  const fixture = providerResult({ text: encoded }, undefined, items => {
    itemsPublished = items.length;
  }, true);
  assert.equal(fixture.options().onCommentary, undefined);
  fixture.options().onActivity([
    { type: "agentMessage", phase: "commentary", text, at },
    { type: "agentMessage", phase: "final_answer", text: encoded, at },
  ]);
  assert.equal(itemsPublished, 0);
  assert.equal((await fixture.pending).dialogueAudience, "manager");
});

test("a saved agent reply keeps its dialogue audience independent of the text", t => {
  const root = mkdtempSync(join(tmpdir(), "task-chat-audience-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const store = initializeBoard({ root, directory: join(root, ".tasks"), repository: null }, store => store);
  const model = "fixture";
  const effort = "low";
  let task = store.create(createTask("T-0001", { actor: "user", title: "Dialogue audience" }));
  for (const [dialogueAudience, text] of [
    ["manager", "Уточните у менеджера, сколько мест предусмотрено для сенсоров."],
    ["owner", "Итог: см. https://example.invalid/spec?size=1"],
  ] as const) {
    task = addChatMessage(store, task, { text: "Продолжи разбор.", model, effort });
    const reply = { text, model, effort, actor: "agent", replyTo: task.history.length - 1 };
    for (const invalid of [" manager", "owner2", null, 1]) {
      assert.throws(() => addChatMessage(store, task, { ...reply, dialogueAudience: invalid }), { code: "INVALID_INPUT" });
    }
    task = addChatMessage(store, task, { ...reply, dialogueAudience });
    const saved = readTask(store, task.id).history.at(-1);
    assert.equal(saved?.chat?.dialogueAudience, dialogueAudience);
    assert.equal(saved?.text, text);
  }
});

test("an owner question takes precedence over a contradictory provider audience", async () => {
  const question = "Which sensor slot should we use?";
  const fixture = providerResult({
    text: JSON.stringify({
      text: question,
      awaitingAnswer: true,
      awaitingOwnerAnswer: true,
      dialogueAudience: "manager",
      confirmsDraft: false,
    }),
  }, undefined, undefined, true);
  const reply = await fixture.pending;
  assert.equal(reply.text, question);
  assert.equal(reply.awaitingAnswer, true);
  assert.equal(reply.awaitingOwnerAnswer, true);
  assert.equal(reply.dialogueAudience, "owner");
});

test("saving an ordinary reply keeps its owner question visible", t => {
  const root = mkdtempSync(join(tmpdir(), "task-chat-owner-question-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const store = initializeBoard({ root, directory: join(root, ".tasks"), repository: null }, store => store);
  let task = store.create(createTask("T-0001", { actor: "user", title: "Sensor slot" }));
  const model = "fixture";
  const effort = "low";
  task = addChatMessage(store, task, { text: "Review the sensor placement.", model, effort });

  const question = "Which sensor slot should we use?";
  addChatMessage(store, task, {
    actor: "agent",
    model,
    effort,
    text: question,
    replyTo: task.history.length - 1,
    awaitingAnswer: true,
    awaitingOwnerAnswer: true,
    dialogueAudience: "manager",
  });

  const restored = readTask(store, task.id);
  assert.equal(restored.awaitingOwnerAnswer, true);
  assert.equal(taskQuestionAudience(restored), "owner");
  assert.equal(restored.history.at(-1)?.ownerQuestion, true);
  assert.equal(restored.history.at(-1)?.chat?.dialogueAudience, "owner");
  assert.equal(restored.history.at(-1)?.text, question);
});

test("a dependency handoff that requires an owner choice saves a visible owner question", t => {
  const root = mkdtempSync(join(tmpdir(), "task-chat-owner-choice-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const store = initializeBoard({ root, directory: join(root, ".tasks"), repository: null }, store => store);
  const id = "T-0001";
  const read = () => readTask(store, id);
  store.create(createTask(id, { actor: "user", title: "Dependency choice" }));
  const request = sendTeamMessage(store, id, id, {
    to: "manager", kind: "question", text: "Can the chosen dependency be linked?",
  });
  const response = sendTeamMessage(store, id, "manager", {
    to: id, replyTo: request.sequence, text: "The dependency is unavailable. Ask the owner to choose.",
  }, { parent: read(), requiresChoice: true });
  store.save({ ...read(), draftDiscussion: { phase: "running", managerReply: response.sequence } });

  const question = "Which dependency should replace the unavailable one?";
  addChatMessage(store, read(), {
    actor: "agent", model: "fixture", effort: "low", draftDiscussion: true,
    revision: read().revision, managerReply: response.sequence, text: question,
    awaitingAnswer: false, awaitingOwnerAnswer: false, dialogueAudience: "manager",
  });
  const restored = read();
  assert.equal(restored.awaitingOwnerAnswer, true);
  assert.equal(taskQuestionAudience(restored), "owner");
  assert.equal(restored.draftManagerReplyThrough, response.sequence);
  assert.equal(restored.history.at(-1)?.ownerQuestion, true);
  assert.equal(restored.history.at(-1)?.chat?.dialogueAudience, "owner");
  assert.equal(restored.history.at(-1)?.text, question);
});

test("agent reply timestamps reject malformed input before saving and accept a corrected value", t => {
  const root = mkdtempSync(join(tmpdir(), "task-chat-time-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  const settings = { model: "fixture", effort: "low" };
  let task = store.create(createTask("T-0001", { actor: "user", title: "Timestamp" }));
  task = addChatMessage(store, task, { ...settings, text: "Answer" });
  const pending = { ...settings, actor: "agent", text: "Received.", replyTo: task.history.length - 1 };
  const at = "2026-11-19T12:34:56.789Z";
  for (const value of [null, 123, "", "2026-02-30T12:34:56.789Z", at + "junk", " " + at, "2026-11-19"]) {
    assert.throws(() => addChatMessage(store, task, { ...pending, at: value }), (error: unknown) =>
      error instanceof TaskboardError && error.code === "INVALID_INPUT");
    assert.equal(readTask(store, task.id).history.length, task.history.length);
  }
  assert.throws(() => addChatMessage(store, task, { ...settings, text: "User", at }), /Only an agent/);
  task = addChatMessage(store, task, { ...pending, at });
  assert.equal(readTask(new BoardStore(location), task.id).history.at(-1)!.at, at);
});

test("invalid or interrupted provider results cannot silently close a question", async () => {
  for (const questions of [undefined, null, 0, {}, []]) {
    await assert.rejects(providerResult({ text: JSON.stringify({ questions }) }, "initial").pending,
      /invalid draft discussion result/);
  }
  for (const value of [undefined, "false", 0, null]) {
    await assert.rejects(providerResult({ text: JSON.stringify({ text: "Reply", awaitingAnswer: value }) }).pending,
      /invalid task discussion result/);
  }
  const result = await providerResult({ interrupted: true }).pending;
  assert.equal(result.interrupted, true);
  assert.equal(result.awaitingAnswer, undefined);
  const initial = await providerResult({ interrupted: true }, "initial").pending;
  assert.equal(initial.interrupted, true);
  assert.equal(initial.text, undefined);
});

test("question state persists with replies, survives reads and partial answers, and is isolated per task", t => {
  const root = mkdtempSync(join(tmpdir(), "task-question-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const store = initializeBoard(location, store => store);
  let task = store.create(createTask("T-0001", { actor: "user", title: "Question" }));
  const neighbor = store.create(createTask("T-0002", { actor: "user", title: "Old question", questions: ["An old question?"] }));
  task = store.save({ ...task, draftDiscussion: { phase: "running" } });
  const settings = { model: "fixture", effort: "low" };
  task = addChatMessage(store, task, { ...settings, actor: "agent", text: "Format? Destination?",
    draftDiscussion: true, revision: task.revision, awaitingAnswer: true });
  assert.equal(task.awaitingAnswer, true);
  assert.equal(readTask(new BoardStore(location), task.id).awaitingAnswer, true);
  assert.equal(readTask(store, neighbor.id).awaitingAnswer, undefined);
  for (const [text, awaitingAnswer] of [["Destination still needed?", true], ["Received both answers.", false]] as const) {
    task = addChatMessage(store, task, { ...settings, text: "Answer" });
    assert.equal(task.awaitingAnswer, true, "user sends do not clear state");
    task = addChatMessage(store, task, {
      ...settings, actor: "agent", text, awaitingAnswer, replyTo: task.history.length - 1, revision: task.revision,
    });
    assert.equal(readTask(new BoardStore(location), task.id).awaitingAnswer, awaitingAnswer);
  }
  // A legacy reply and a plain question mark do not retroactively mark a card.
  let old = addChatMessage(store, neighbor, { ...settings, text: "Explain" });
  old = addChatMessage(store, old, { ...settings, actor: "agent", text: "Old question?", replyTo: old.history.length - 1 });
  assert.equal(old.awaitingAnswer, undefined);
});

test("state validation and stale reply protection preserve the last saved state", t => {
  const root = mkdtempSync(join(tmpdir(), "task-question-validation-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const store = initializeBoard({ root, directory: join(root, ".tasks"), repository: null }, store => store);
  let task = store.create({ ...createTask("T-0001", { actor: "user", title: "Question" }), awaitingAnswer: true });
  const settings = { model: "fixture", effort: "low" };
  task = addChatMessage(store, task, { ...settings, text: "Answer" });
  for (const value of ["false", 0, null, {}]) {
    assert.throws(() => addChatMessage(store, task, { ...settings, actor: "agent", text: "Reply",
      replyTo: task.history.length - 1, awaitingAnswer: value }), (error: unknown) =>
      error instanceof TaskboardError && error.code === "INVALID_INPUT");
  }
  assert.throws(() => addChatMessage(store, task, { ...settings, text: "Clear it", awaitingAnswer: false }), /Only an agent/);
  assert.throws(() => addChatMessage(store, task, { ...settings, actor: "agent", text: "Stale", replyTo: 0,
    awaitingAnswer: false }), (error: unknown) => error instanceof TaskboardError && error.code === "CHAT_CHANGED");
  assert.equal(readTask(store, task.id).awaitingAnswer, true);
  assert.throws(() => validateCard({ ...task, awaitingAnswer: "false" }, task.id), /Invalid card/);
  // Correcting a rejected value succeeds on the same pending user turn.
  task = addChatMessage(store, task, { ...settings, actor: "agent", text: "The question is no longer needed.",
    replyTo: task.history.length - 1, revision: task.revision, awaitingAnswer: false });
  assert.equal(task.awaitingAnswer, false);
});

test("an active draft reply can finish once while newer messages wait for limits", t => {
  const root = mkdtempSync(join(tmpdir(), "draft-limit-queue-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const settings = { model: "test", effort: "low" };
  const store = initializeBoard({ root, directory: join(root, ".tasks"), repository: null }, store => store);
  let task = store.create(createTask("T-0001", { actor: "user", title: "Discussion" }));
  task = addChatMessage(store, task, { ...settings, text: "First" });
  const active = task.history.length - 1;
  const revision = task.revision;
  task = addChatMessage(store, task, { ...settings, text: "Second", waitForLimit: true });
  task = addChatMessage(store, task, { ...settings, text: "Third", waitForLimit: true });
  const pending = [active + 1, active + 2];
  const answer = {
    ...settings,
    actor: "agent",
    text: "Answer to first",
    replyTo: active,
    revision,
    awaitingAnswer: false,
  };
  assert.deepEqual(task.pendingLimitChat, pending);
  assert.throws(() => addChatMessage(store, task, { ...answer, revision: revision - 1 }), { code: "REVISION_CONFLICT" });
  task = addChatMessage(store, task, answer);
  assert.deepEqual(task.pendingLimitChat, pending);
  assert.throws(() => addChatMessage(store, task, answer), { code: "CHAT_CHANGED" });
  const update = {
    actor: "user",
    preserveStatus: true,
    ownerChatSequence: pending[0] + 1,
    authorization: "Second",
    description: "Second requirement",
    revision: task.revision,
  };
  assert.throws(() => changeTask(task, "update", {
    ...update, ownerChatSequence: pending[1] + 1, authorization: "Third",
  }), { code: "USER_DIRECTION_REQUIRED" });
  task = store.save(changeTask(task, "update", update));
  assert.equal(changeTask(task, "update", { ...update, revision: task.revision }), task);
  assert.throws(() => changeTask(task, "update", {
    ...update, revision: task.revision, description: "Second requirement repeated",
  }), { code: "USER_DIRECTION_REQUIRED" });
  task = addChatMessage(store, task, { ...answer, revision: task.revision, replyTo: pending[0], text: "Answer to second" });
  assert.deepEqual(task.pendingLimitChat, pending.slice(1));
  assert.equal(task.description, "Second requirement");
  assert.equal(task.history.filter(event => event.chat && event.actor === "agent").length, 2);
});

test("saving an owner reply queues later unsteered messages without accepting a stale edit", t => {
  const root = mkdtempSync(join(tmpdir(), "draft-unsteered-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const settings = { model: "test", effort: "low" };
  const store = initializeBoard({ root, directory: join(root, ".tasks"), repository: null }, store => store);
  let task = store.create(createTask("T-0001", { actor: "user", title: "Discussion" }));
  task = addChatMessage(store, task, { ...settings, text: "First" });
  const active = task.history.length - 1;
  const revision = task.revision;
  task = addChatMessage(store, task, { ...settings, text: "Still preparing" });
  task = addChatMessage(store, task, { ...settings, text: "Waiting for limits", waitForLimit: true });
  assert.deepEqual(task.pendingLimitChat, [active + 2]);

  const answer = {
    ...settings,
    actor: "agent",
    text: "Answer to first",
    replyTo: active,
    revision,
    awaitingAnswer: false,
  };
  const before = readTask(store, task.id);
  assert.throws(() => addChatMessage(store, task, answer), { code: "CHAT_CHANGED" });
  assert.throws(() => addChatMessage(store, task, {
    ...answer, queueUnsteered: true, revision: revision - 1,
  }), { code: "REVISION_CONFLICT" });
  assert.deepEqual(readTask(store, task.id), before);
  task = addChatMessage(store, task, { ...answer, queueUnsteered: true });
  assert.deepEqual(readTask(store, task.id).pendingLimitChat, [active + 1, active + 2]);
  assert.throws(() => addChatMessage(store, task, {
    ...answer, queueUnsteered: true,
  }), { code: "CHAT_CHANGED" });
  task = addChatMessage(store, task, {
    ...answer, text: "Answer to second", replyTo: active + 1, revision: task.revision, queueUnsteered: true,
  });
  assert.deepEqual(task.pendingLimitChat, [active + 2]);
  const lastAnswer = {
    ...answer,
    text: "Answer to third",
    replyTo: active + 2,
    queueUnsteered: true,
  };
  assert.throws(() => addChatMessage(store, task, {
    ...lastAnswer, revision: task.revision - 1,
  }), { code: "REVISION_CONFLICT" });
  task = addChatMessage(store, task, { ...lastAnswer, revision: task.revision });
  const saved = readTask(store, task.id);
  assert.equal(saved.pendingLimitChat, undefined);
  assert.deepEqual(saved.history.filter(event => event.chat && event.actor === "agent").map(event => event.text),
    ["Answer to first", "Answer to second", "Answer to third"]);
});

test("loading a cancelled card removes only the pre-cancellation queue", () => {
  const task = createTask("T-0001", { actor: "user", title: "Discussion" });
  const message = {
    at: task.createdAt, actor: "user" as const, action: "chat", text: "Before",
    chat: { model: "old", effort: "low" },
  };
  const index = task.history.length;
  task.history.push(message);
  task.pendingLimitChat = [index];
  task.limitChatContinuation = { index, threadId: "old" };
  const cancelled = changeTask(task, "cancel", { reason: "Stop" });
  assert.equal(cancelled.pendingLimitChat, undefined);
  assert.equal(cancelled.limitChatContinuation, undefined);
  assert.deepEqual(cancelled.history[index], message);

  const later = cancelled.history.length;
  cancelled.history.push({ ...message, text: "After" });
  const restored = validateCard({
    ...cancelled,
    pendingLimitChat: [index, later],
    limitChatContinuation: task.limitChatContinuation,
  }, task.id);
  assert.deepEqual(restored.pendingLimitChat, [later]);
  assert.equal(restored.limitChatContinuation, undefined);
  assert.deepEqual(restored.history.filter(event => event.chat).map(event => event.text), ["Before", "After"]);
});
