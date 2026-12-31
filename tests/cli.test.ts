import { confirmFixtureDraft, plannedDraft, plannedFields } from "./fixtures/planned-draft.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nextScheduledRun, record, taskAgentSettings } from "../src/cli/model.ts";
import { locateBoard, onBoard, writeAtomic } from "../src/cli/storage.ts";
import { readBoardProjectRules, writeBoardProjectRules } from "../src/cli/board-agents.ts";
import { applyAcceptance, applyDesktopAcceptance } from "../src/cli/acceptance.ts";
import { isMergeRepair, previewSubmission, submitTask } from "../src/cli/submission.ts";
import { reviewArtifactFiles } from "../src/cli/artifacts.ts";
import { currentReviewApproval } from "../src/cli/task-messages.ts";
import { createTask } from "../src/cli/tasks.ts";
import { restoreChangesOnStart, saveLocalChanges, inspectLocalChanges } from "../src/cli/saved-changes.ts";
import { readWorklogBlocks } from "../src/cli/worklog-sqlite.ts";
import { maintenanceFailure } from "../src/cli/maintenance-state.ts";
import { TaskboardError } from "../src/cli/model.ts";
import type { Task, TaskEvent } from "../src/cli/model.ts";
import { boardToolContent } from "../src/desktop/board-mcp.ts";
import { boardActions } from "../src/desktop/board-actions.ts";
import { setReviewModeFromChat, taskChatActions } from "../src/desktop/chat-actions.ts";
import { skillEvidence } from "../src/desktop/skill-evidence.ts";
import { resultFiles } from "../src/desktop/task-result.ts";
import { deferExecutor, matchesQueuedExecutor, registerRuntime, rememberExecutor, runtimeEntries, runtimeTransaction } from "../src/desktop/board-runtime.ts";

const entry = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
function worklogText(root: string) {
  return readWorklogBlocks(join(root, ".tasks", "worklog")).map(block => block.text).join("");
}
const env = {
  ...process.env,
  GIT_CEILING_DIRECTORIES: realpathSync(tmpdir()),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
};

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture(t: TestContext, repository = false, waitForWindowsHandles = false): string {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, "ai-taskboard-test-"));
  t.after(async () => {
    if (!existsSync(root)) return;
    assert.equal(dirname(realpathSync(root)), parent);
    if (waitForWindowsHandles) {
      // Watch aborts asynchronous Git requests on shutdown. Windows can keep
      // their directory handles briefly after the watch process has exited.
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } else {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  if (repository) {
    git(root, "init", "-b", "main");
    git(root, "config", "user.name", "Taskboard Tests");
    git(root, "config", "user.email", "test@example.invalid");
    git(root, "config", "maintenance.auto", "false");
    writeFileSync(join(root, ".gitignore"), "*.local\n");
    writeFileSync(join(root, "source.txt"), "baseline\n");
    writeBoardProjectRules(root);
    git(root, "add", ".gitignore", "source.txt", "AGENTS.md");
    git(root, "commit", "-m", "chore: initialize test repository");
  }
  return root;
}

test("atomic writes remove only an unpublished temporary file", t => {
  const root = fixture(t);
  const target = join(root, "state.json");
  const unlink = t.mock.method(fs, "unlinkSync");
  syncBuiltinESMExports();
  try {
    writeAtomic(target, "first");
    writeAtomic(target, "second");
    assert.equal(unlink.mock.callCount(), 0);
    const interrupted = new Error("interrupted before replacement");
    assert.throws(() => writeAtomic(target, "partial", () => { throw interrupted; }), error => error === interrupted);
    assert.equal(unlink.mock.callCount(), 1);
    assert.deepEqual(fs.readdirSync(root), ["state.json"]);
    assert.equal(readFileSync(target, "utf8"), "second");
  } finally {
    unlink.mock.restore();
    syncBuiltinESMExports();
  }
});

function approveFixture(root: string, args: string[], input?: unknown) {
  confirmFixtureDraft(root, args[1]);
  return cli(root, args, input);
}

function commandArgs(root: string, args: string[], input?: unknown): string[] {
  return ["--disable-warning=ExperimentalWarning", entry, "--project", root, "--json", ...args,
    ...(input === undefined ? [] : ["--stdin"])];
}

function cli(root: string, args: string[], input?: unknown, expectedCode?: string, spoofDesktopEnvironment = false) {
  if (args[0] === "create" && input && typeof input === "object" && !("initialStatus" in input)) {
    input = plannedDraft(input);
  }
  const result = spawnSync(process.execPath, commandArgs(root, args, input), {
    env: { ...env, TASKBOARD_DESKTOP_ACCEPTANCE: spoofDesktopEnvironment ? "1" : "" },
    encoding: "utf8", input: input === undefined ? undefined : JSON.stringify(input), windowsHide: true,
  });
  assert.ok(result.stdout, result.stderr);
  const payload = JSON.parse(result.stdout);
  if (expectedCode) {
    assert.equal(result.status, 1, result.stdout);
    assert.equal(payload.error?.code, expectedCode, result.stdout);
    return payload.error;
  }
  assert.equal(result.status, 0, result.stdout);
  assert.equal(payload.ok, true);
  return payload.data;
}

test("outcome planning preserves owner approval after a return to draft", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const ready = (title: string) => {
    const draft = cli(root, ["create"], { title, criteria: [title], workingDirectory: root });
    return approveFixture(root, ["approve", draft.id], { actor: "user" });
  };
  const source = ready("Sphere tests");
  const target = ready("Spatial search");
  const returned = cli(root, ["return-to-draft", source.id], { actor: "user", revision: source.revision });
  const merge = {
    actor: "manager", revision: returned.revision, mergedInto: target.id, targetRevision: target.revision,
    reason: "Same search result", transferred: "Sphere tests",
  };
  const show = (id: string) => cli(root, ["show", id]);
  const before = [show(source.id), show(target.id)];
  cli(root, ["cancel", source.id], merge, "USER_APPROVAL_REQUIRED");
  assert.deepEqual([show(source.id), show(target.id)], before);
  cli(root, ["approve", source.id], { actor: "manager", revision: returned.revision }, "USER_APPROVAL_REQUIRED");
  const approved = approveFixture(root, ["approve", source.id], { actor: "user", revision: returned.revision });
  cli(root, ["cancel", source.id], { ...merge, revision: approved.revision });
  assert.deepEqual(show(target.id).criteria, ["Spatial search", "Sphere tests"]);
});

test("outcome planning consolidates sphere checks once and preserves independent and protected work", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const show = (id: string) => cli(root, ["show", id]);
  const create = (title: string, dependencies: string[] = []) => cli(root, ["create"], {
    title, dependencies, criteria: [title], tags: ["search"], workingDirectory: root,
  });
  const data = create("Coordinates");
  const sphere = cli(root, ["create"], {
    title: "Point in sphere", description: "See https://example.org/sphere",
    criteria: ["Boundary test"], dependencies: [data.id], workingDirectory: root,
  });
  cli(root, ["comment", sphere.id], { text: "Include the boundary" });
  const approved = approveFixture(root, ["approve", sphere.id], { actor: "user" });
  const search = create("Spatial search", [sphere.id]);
  const map = create("Map", [sphere.id, data.id]);
  const name = create("Name search");
  const merge = {
    actor: "manager", revision: approved.revision, mergedInto: search.id, targetRevision: search.revision,
    dependentRevisions: { [map.id]: map.revision }, reason: "Spatial search consumes the sphere predicate",
    transferred: "Point in sphere and boundary tests",
  };
  const cancel = ["cancel", sphere.id];
  cli(root, cancel, { ...merge, targetRevision: search.revision + 1 }, "REVISION_CONFLICT");
  cli(root, cancel, { ...merge, dependentRevisions: { [map.id]: map.revision + 1 } }, "REVISION_CONFLICT");
  assert.equal(show(search.id).revision, search.revision);
  cli(root, cancel, merge);
  cli(root, cancel, merge, "REVISION_CONFLICT");
  const result = show(search.id);
  assert.deepEqual(result.criteria, ["Spatial search", "Boundary test"]);
  assert.ok(result.description.includes("https://example.org/sphere"));
  assert.deepEqual(result.dependencies, [data.id]);
  assert.deepEqual(show(map.id).dependencies, [search.id, data.id]);
  assert.equal(show(name.id).revision, name.revision);
  const original = show(sphere.id);
  assert.equal(original.status, "cancelled");
  assert.ok(original.history.some((event: TaskEvent) => event.text === "Include the boundary"));
  assert.equal(original.history.at(-1).mergedInto.id, search.id);

  // Replan from the persisted decision in a new CLI process, with current revisions.
  const snapshot = () => cli(root, ["list"]).tasks as Task[];
  const before = snapshot();
  const previous = show(sphere.id);
  const survivor = show(previous.history.at(-1).mergedInto.id);
  const replanned = cli(root, ["update", survivor.id], {
    actor: "manager", revision: survivor.revision, preserveStatus: true,
    note: "Spatial search still covers point containment",
    criteria: [...new Set([...survivor.criteria, ...previous.criteria])],
    dependencies: [...new Set([...survivor.dependencies, ...previous.dependencies])],
  });
  assert.equal(replanned.revision, survivor.revision);
  cli(root, cancel, {
    ...merge, revision: previous.revision, targetRevision: replanned.revision, dependentRevisions: {},
  }, "INVALID_TRANSITION");
  const after = snapshot();
  assert.deepEqual(after, before);
  assert.equal(after.length, 5);
  assert.deepEqual(show(sphere.id), original);
  assert.deepEqual(show(search.id), result);
  assert.equal(result.description.split("https://example.org/sphere").length, 2);

  const pin = cli(root, ["comment", name.id], {
    actor: "manager", revision: name.revision, keepSeparate: true, text: "Owner message 12: Keep name search separate",
  });
  assert.equal(show(name.id).keepSeparate.decision, pin.history[pin.keepSeparate.sequence - 1].text);
  cli(root, ["cancel", name.id], {
    ...merge, revision: pin.revision, targetRevision: result.revision,
  }, "PROTECTED_TASK");
  assert.equal(show(name.id).revision, pin.revision);
  assert.equal(show(search.id).revision, result.revision);
});

test("outcome planning rejects indirect cycles and started or submitted work before any transfer", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const create = (title: string, dependencies: string[] = []) => cli(root, ["create"], {
    title, dependencies, criteria: [title], workingDirectory: root,
  });
  const target = create("Search");
  const middle = create("Index", [target.id]);
  const source = create("UI", [middle.id]);
  const merge = {
    actor: "manager", revision: source.revision, mergedInto: target.id, targetRevision: target.revision,
    reason: "Combine", transferred: "UI",
  };
  cli(root, ["cancel", source.id], merge, "DEPENDENCY_CYCLE");
  assert.equal(cli(root, ["show", target.id]).revision, target.revision);
  assert.equal(cli(root, ["show", source.id]).revision, source.revision);
  approveFixture(root, ["approve", target.id]);
  cli(root, ["start", target.id]);
  const checkProtected = () => {
    const current = cli(root, ["show", target.id]);
    cli(root, ["cancel", source.id], { ...merge, targetRevision: current.revision }, "INVALID_TRANSITION");
    assert.equal(cli(root, ["show", target.id]).revision, current.revision);
  };
  checkProtected();
  cli(root, ["submit", target.id], {
    token: cli(root, ["preview", target.id]).token, noChanges: true, summary: "Search", checks: ["Verified"],
  });
  checkProtected();
});

test("draft dependency reads and writes require the owner's decision for the named prerequisite", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const expected = cli(root, ["create"], { title: "Account for managed heap" });
  const unrelated = cli(root, ["create"], { title: "Measure CPU allocations" });
  const chat = { model: "fixture", effort: "low" };
  const request = `Required dependency: ${expected.title}`;

  for (const autoMode of [false, true]) {
    cli(root, ["settings"], { autoMode });
    const source = cli(root, ["create"], { title: "Report memory usage", description: request });
    const ownerText = "Use bytes in the UI.";
    const owner = cli(root, ["chat", source.id], { ...chat, text: ownerText });
    const question = cli(root, ["expert-message", source.id], { actor: "agent", to: "manager", kind: "question", text: request });
    const command = ["draft-dependency", source.id];
    const reference = { revision: owner.revision, replyTo: question.sequence, ownerSequence: owner.history.length, ownerText };
    cli(root, command, { ...reference, authorizeOnly: true }, "USER_DIRECTION_REQUIRED");
    cli(root, command, { ...reference, existingId: expected.id }, "USER_DIRECTION_REQUIRED");
    assert.deepEqual(cli(root, ["show", source.id]).dependencies ?? [], []);

    const decision = cli(root, ["chat", source.id], { ...chat, text: request });
    const followUp = cli(root, ["expert-message", source.id], { actor: "agent", to: "manager", kind: "question", text: request });
    const authorized = {
      revision: decision.revision, replyTo: followUp.sequence, ownerSequence: decision.history.length, ownerText: request,
    };
    assert.deepEqual(cli(root, command, { ...authorized, authorizeOnly: true }), { subject: expected.title });
    cli(root, command, { ...authorized, existingId: unrelated.id }, "USER_DIRECTION_REQUIRED");
    cli(root, command, { ...authorized, draft: plannedDraft({ title: unrelated.title, tags: ["Memory"] }) }, "USER_DIRECTION_REQUIRED");
    const selection = { ...authorized, existingId: expected.id };
    cli(root, command, selection, "REVISION_CONFLICT");
    cli(root, command, { ...selection, reviewedMatches: { [expected.id]: String(expected.revision) } }, "REVISION_CONFLICT");
    const saved = cli(root, command, { ...selection, reviewedMatches: { [expected.id]: expected.revision } });
    assert.equal(saved.dependencyId, expected.id);
    assert.deepEqual(cli(root, ["show", source.id]).dependencies, [expected.id]);
  }
});

test("draft dependency can retry a rejected yes without treating the manager error as approval", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const target = cli(root, ["create"], { title: "Share retry counters" });
  const source = cli(root, ["create"], { title: "Recover planning" });
  const chat = { model: "fixture", effort: "low" };
  const opener = cli(root, ["chat", source.id], { ...chat, text: "Уточните порядок работ." });
  cli(root, ["chat", source.id], {
    ...chat, actor: "agent", replyTo: opener.history.length - 1, revision: opener.revision,
    awaitingAnswer: true, awaitingOwnerAnswer: true,
    text: `Вынести ${target.id} в отдельную обязательную зависимость? Рекомендую дождаться её завершения, ` +
      `чтобы ${source.id} использовала общий счётчик повторов. Другой вариант — реализовать общий механизм в рамках ${source.id}.`,
  });
  const owner = cli(root, ["chat", source.id], { ...chat, text: "Да" });
  const request = cli(root, ["expert-message", source.id], {
    actor: "agent", to: "manager", kind: "question", text: `Обязательная зависимость: ${target.id}`,
  });
  const command = ["draft-dependency", source.id];
  const reference = { revision: owner.revision, replyTo: request.sequence, ownerSequence: owner.history.length, ownerText: "Да" };
  cli(root, ["expert-message", source.id], {
    actor: "manager", to: source.id, kind: "update", replyTo: request.sequence,
    text: "Связь пока не сохранена. Доска отклонила поиск с кодом USER_DIRECTION_REQUIRED.",
  });
  cli(root, command, { ...reference, ownerText: "Yes", authorizeOnly: true }, "USER_DIRECTION_REQUIRED");
  cli(root, command, { ...reference, revision: owner.revision + 1, authorizeOnly: true }, "REVISION_CONFLICT");
  assert.deepEqual(cli(root, command, { ...reference, authorizeOnly: true }), { subject: target.id });
  cli(root, command, { ...reference, existingId: source.id }, "USER_DIRECTION_REQUIRED");
  const saved = cli(root, command, { ...reference, existingId: target.id });
  assert.equal(saved.dependencyId, target.id);
  assert.deepEqual(cli(root, command, { replyTo: request.sequence }), saved);
  const result = cli(root, ["show", source.id]);
  assert.deepEqual(result.dependencies, [target.id]);
  assert.equal(result.draftDiscussion.managerReply, saved.sequence);
  assert.equal(result.history[saved.sequence - 1].draftDependencyId, target.id);
});

test("a natural owner command preserves the selected ID and rejects ambiguous or quoted requests", async t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const expected = cli(root, ["create"], { title: "Migrate local profiles" });
  const prior = cli(root, ["create"], { title: "Ship the package" });
  const source = cli(root, ["create"], { title: "Check profile availability", dependencies: [prior.id] });
  const chat = { model: "fixture", effort: "low" };
  const command = ["draft-dependency", source.id];
  const request = `Обязательная зависимость: ${expected.id}`;
  const askManager = () => cli(root, ["expert-message", source.id], {
    actor: "agent", to: "manager", kind: "question", text: request,
  });
  const rejected = [
    `Сделать ${expected.id} или ${prior.id} обязательной зависимостью`,
    `Сделать ${expected.id}x обязательной зависимостью`,
    `Сделать ${expected.id} обязательной зависимостью?`,
    `> Сделать ${expected.id} обязательной зависимостью`,
    `«Сделать ${expected.id} обязательной зависимостью»`,
  ];
  for (const ownerText of rejected) {
    const owner = cli(root, ["chat", source.id], { ...chat, text: ownerText });
    const { sequence } = askManager();
    cli(root, command, {
      revision: owner.revision, replyTo: sequence, ownerSequence: owner.history.length, ownerText,
      authorizeOnly: true,
    }, "USER_DIRECTION_REQUIRED");
  }
  const unconfirmed = [
    `${expected.id} или ${prior.id}`,
    `${expected.id}, либо ${prior.id}`,
    `${expected.id} (миграция) или ${prior.id} (документация)`,
    `миграция (${expected.id}) или документация (${prior.id})`,
    `миграция (${expected.id}), документация (${prior.id})`,
    `миграция (${expected.id}) и документация (${prior.id})`,
    `миграция (${expected.id}), документация (API) (${prior.id})`,
    `миграция ${expected.id} (профили) и документация ${prior.id} (API)`,
    "миграция или документация",
    "миграция профилей, обновление справки",
    "миграция профилей; обновление справки",
    "миграция профилей и обновление справки",
    "Обновить справку и затем перенести профили",
    `${expected.id}?`,
  ];
  for (const title of unconfirmed) {
    const ownerText = `Обязательная зависимость: ${title}`;
    const owner = cli(root, ["chat", source.id], { ...chat, text: ownerText });
    const question = cli(root, ["expert-message", source.id], {
      actor: "agent", to: "manager", kind: "question", text: ownerText,
    });
    const reference = { revision: owner.revision, replyTo: question.sequence, ownerSequence: owner.history.length, ownerText };
    cli(root, command, { ...reference, authorizeOnly: true }, "USER_DIRECTION_REQUIRED");
    cli(root, command, { ...reference, draft: plannedDraft({ title, tags: ["Profiles"] }) }, "USER_DIRECTION_REQUIRED");
  }
  assert.equal(cli(root, ["list"]).tasks.some((card: Task) => unconfirmed.includes(card.title)), false);
  assert.deepEqual(cli(root, ["show", source.id]).dependencies, [prior.id]);

  const mixedText = `Обязательная зависимость: миграция профилей, обновление справки (${expected.id})`;
  const mixed = cli(root, ["chat", source.id], { ...chat, text: mixedText });
  const mixedReference = {
    revision: mixed.revision,
    replyTo: askManager().sequence,
    ownerSequence: mixed.history.length,
    ownerText: mixedText,
  };
  cli(root, command, { ...mixedReference, authorizeOnly: true }, "USER_DIRECTION_REQUIRED");
  cli(root, command, { ...mixedReference, existingId: expected.id }, "USER_DIRECTION_REQUIRED");
  assert.deepEqual(cli(root, ["show", source.id]).dependencies, [prior.id]);

  const directText = `Сделать \`#${expected.id}\` обязательной зависимостью.`;
  const direct = cli(root, ["chat", source.id], { ...chat, text: directText });
  cli(root, command, {
    revision: direct.revision, replyTo: askManager().sequence, ownerSequence: direct.history.length,
    ownerText: directText, authorizeOnly: true,
  });

  const ownerText = `Обязательная зависимость: миграция (${expected.id}).`;
  const owner = cli(root, ["chat", source.id], { ...chat, text: ownerText });
  const chatAction = taskChatActions(root, owner, ownerText, () => assert.fail("Draft link bypassed the manager"));
  const bypass = await chatAction("task_update", { authorization: ownerText, dependencies: [expected.id] });
  assert.equal(bypass.ok, false);
  const { sequence } = askManager();
  assert.equal(askManager().sequence, sequence);
  const reference = { revision: owner.revision, replyTo: sequence, ownerSequence: owner.history.length, ownerText };
  assert.deepEqual(cli(root, command, { ...reference, authorizeOnly: true }), { subject: expected.id });
  cli(root, command, {
    ...reference, draft: plannedDraft({ title: `миграция (${expected.id}).`, tags: ["Profiles"] }),
  }, "USER_DIRECTION_REQUIRED");
  cli(root, command, { ...reference, existingId: prior.id }, "USER_DIRECTION_REQUIRED");
  cli(root, ["update", expected.id], { revision: expected.revision, dependencies: [source.id] });
  cli(root, command, { ...reference, existingId: expected.id }, "DEPENDENCY_CYCLE");
  const blockedTarget = cli(root, ["show", expected.id]);
  cli(root, ["update", expected.id], { revision: blockedTarget.revision, dependencies: [] });
  const saved = cli(root, command, { ...reference, existingId: expected.id });
  assert.deepEqual(cli(root, command, { replyTo: sequence }), saved);
  assert.equal(askManager().sequence, sequence);
  const resolved = cli(root, ["show", source.id]);
  assert.deepEqual(resolved.dependencies, [prior.id, expected.id]);
  assert.equal(resolved.status, "draft");
  assert.equal(resolved.draftDiscussion.managerReply, saved.sequence);
  cli(root, ["approve", source.id], { revision: resolved.revision }, "TASK_AWAITING_ANSWER");
});

test("a clear answer about named separate work creates one draft after contradictory choices are corrected", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const source = cli(root, ["create"], { title: "Check profile availability" });
  const title = "Миграция локальных профилей";
  const chat = { model: "fixture", effort: "low" };
  const command = ["draft-dependency", source.id];
  const question = `Вынести «${title}» в отдельную обязательную зависимость?`;
  const request = `Обязательная зависимость: ${title}`;
  const prepare = (ownerText: string, prompt = question, managerRequest = request) => {
    const opener = cli(root, ["chat", source.id], { ...chat, text: "Уточните порядок работ." });
    cli(root, ["chat", source.id], {
      ...chat, actor: "agent", text: prompt, replyTo: opener.history.length - 1,
      revision: opener.revision, awaitingAnswer: true, awaitingOwnerAnswer: true,
    });
    const owner = cli(root, ["chat", source.id], { ...chat, text: ownerText });
    const mail = cli(root, ["expert-message", source.id], {
      actor: "agent", to: "manager", kind: "question", text: managerRequest,
    });
    return { revision: owner.revision, replyTo: mail.sequence, ownerSequence: owner.history.length, ownerText };
  };
  for (const ownerText of [
    "в этой задаче",
    "отдельной карточкой\nв этой задаче",
    "отдельной карточкой\nМиграцию не выносить.",
    "отдельной карточкой\nОставим миграцию в текущей задаче.",
    "> отдельной карточкой",
  ]) {
    cli(root, command, { ...prepare(ownerText), authorizeOnly: true }, "USER_DIRECTION_REQUIRED");
  }
  const ambiguous = `«отдельной карточкой» означает дождаться T-1234 (миграция) или T-5678 (документация).\n\n${question}`;
  const ambiguousReference = prepare("отдельной карточкой", ambiguous);
  cli(root, command, { ...ambiguousReference, authorizeOnly: true }, "USER_DIRECTION_REQUIRED");
  const existing = cli(root, ["create"], { title: "Load the built-in profiles" });
  const mixedOptions = [
    `дождаться миграции ${existing.id} и обновления справки`,
    `обновить справку и дождаться миграции ${existing.id}`,
    `обновить справку, затем дождаться миграции ${existing.id}`,
    `после проверки API, обновить справку, дождаться миграции ${existing.id}`,
    `после проверки API обновить справку, дождаться миграции ${existing.id}`,
    `учесть замечания, дождаться миграции ${existing.id}`,
    `после проверки API учесть замечания, дождаться миграции ${existing.id}`,
    `после проверки API соблюсти требования лицензии, дождаться миграции ${existing.id}`,
    `после проверки API приобрести лицензию, дождаться миграции ${existing.id}`,
  ];
  for (const option of mixedOptions) {
    const prompt = `«отдельной карточкой» означает «${option}».\n\n${question}`;
    const mixedReference = prepare("отдельной карточкой", prompt, `Обязательная зависимость: ${existing.id}`);
    cli(root, command, { ...mixedReference, authorizeOnly: true }, "USER_DIRECTION_REQUIRED");
    cli(root, command, { ...mixedReference, existingId: existing.id }, "USER_DIRECTION_REQUIRED");
  }
  const idQuestion = `Вынести «${existing.id}» в отдельную обязательную зависимость?`;
  const idRequest = `Обязательная зависимость: ${existing.id}`;
  for (const option of [
    `дождаться миграции ${existing.id}, а также обновить справку`,
    `после проверки API v2.0 приобрести лицензию, дождаться миграции ${existing.id}`,
    `дождаться миграции ${existing.id}. Затем обновить справку`,
    `дождаться миграции ${existing.id}.\n\nЗатем обновить справку`,
  ]) {
    const prompt = `«отдельной карточкой» означает ${option}. ${idQuestion}`;
    const reference = prepare("отдельной карточкой", prompt, idRequest);
    cli(root, command, { ...reference, authorizeOnly: true }, "USER_DIRECTION_REQUIRED");
    cli(root, command, { ...reference, existingId: existing.id }, "USER_DIRECTION_REQUIRED");
  }
  const versionedOption = `«отдельной карточкой» означает после проверки API v2.0 дождаться миграции ${existing.id}. ${idQuestion}`;
  const versionedReference = prepare("отдельной карточкой", versionedOption, idRequest);
  assert.deepEqual(cli(root, command, { ...versionedReference, authorizeOnly: true }), { subject: existing.id });
  for (const followUp of ["Когда миграция завершится, разбор продолжится", "После миграции продолжим разбор"]) {
    const continuation = `«отдельной карточкой» означает дождаться миграции ${existing.id}.\n\n${followUp}. ${idQuestion}`;
    const continuationReference = prepare("отдельной карточкой", continuation, idRequest);
    assert.deepEqual(cli(root, command, { ...continuationReference, authorizeOnly: true }), { subject: existing.id });
  }
  for (const option of [
    "обновить справку, затем перенести профили",
    "миграция профилей и обновление справки",
    "обновить справку, после чего перенести профили",
  ]) {
    const prompt = `«отдельной карточкой» означает «${option}».\n\n${question}`;
    const namedReference = prepare("отдельной карточкой", prompt);
    cli(root, command, { ...namedReference, authorizeOnly: true }, "USER_DIRECTION_REQUIRED");
    cli(root, command, { ...namedReference, draft: plannedDraft({ title }) }, "USER_DIRECTION_REQUIRED");
  }
  assert.equal(cli(root, ["list"]).tasks.some((task: Task) => task.title === title), false);
  assert.deepEqual(cli(root, ["show", source.id]).dependencies ?? [], []);
  for (const preamble of ["после проверки API,", "после проверки API"]) {
    const prompt = `«отдельной карточкой» означает «${preamble} дождаться миграции ${existing.id}».\n\n${question}`;
    const preambleReference = prepare("отдельной карточкой", prompt, `Обязательная зависимость: ${existing.id}`);
    assert.deepEqual(cli(root, command, { ...preambleReference, authorizeOnly: true }), { subject: existing.id });
  }
  const namedWithPreamble = `«отдельной карточкой» означает «после проверки API и отчёта, перенести профили».\n\n${question}`;
  const namedPreambleReference = prepare("отдельной карточкой", namedWithPreamble);
  assert.deepEqual(cli(root, command, { ...namedPreambleReference, authorizeOnly: true }), { subject: title });
  const newWork = `«отдельной карточкой» означает вынести миграцию из T-1234 в новый черновик.\n\n${question}`;
  const reference = prepare("должны появиться в этом выпуске\nотдельной карточкой", newWork);
  const draft = plannedFields({
    title,
    description: "Перенести сохранённые профили.",
    criteria: ["Изменения владельца сохраняются."],
    tags: ["Профили"],
  });
  assert.deepEqual(cli(root, command, { ...reference, authorizeOnly: true }), { subject: title });
  for (const tags of [undefined, [], [" "]]) {
    cli(root, command, { ...reference, draft: { ...draft, tags } }, "INVALID_INPUT");
  }
  const saved = cli(root, command, { ...reference, draft });
  assert.deepEqual(cli(root, ["show", saved.dependencyId]).tags, ["Профили"]);
  assert.deepEqual(cli(root, command, { replyTo: reference.replyTo }), saved);
  assert.equal(cli(root, ["show", saved.dependencyId]).status, "draft");
  assert.deepEqual(cli(root, ["show", source.id]).dependencies, [saved.dependencyId]);
  assert.equal(cli(root, ["list"]).tasks.filter((card: Task) => card.title === title).length, 1);
});

test("cancellation by the original title stops a pending ID handoff", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const target = cli(root, ["create"], { title: "Load built-in profiles" });
  const prior = cli(root, ["create"], { title: "Ship the package" });
  const source = cli(root, ["create"], { title: "Update profiles", dependencies: [prior.id] });
  const title = "Миграция профилей";
  const chat = { model: "fixture", effort: "low" };
  const opener = cli(root, ["chat", source.id], { ...chat, text: "Уточните порядок работ." });
  const explanation = `«отдельной карточкой» означает, что ${source.id} дождётся миграции ${target.id}.`;
  cli(root, ["chat", source.id], {
    ...chat, actor: "agent", text: `${explanation}\n\nВынести «${title}» в отдельную обязательную зависимость?`,
    replyTo: opener.history.length - 1, revision: opener.revision, awaitingAnswer: true, awaitingOwnerAnswer: true,
  });
  const ownerText = `Отчёт уже включён в ${prior.id}.\nотдельной карточкой`;
  const owner = cli(root, ["chat", source.id], { ...chat, text: ownerText });
  const question = cli(root, ["expert-message", source.id], {
    actor: "agent", to: "manager", kind: "question", text: `Обязательная зависимость: ${target.id}`,
  });
  const command = ["draft-dependency", source.id];
  const replyTo = question.sequence;
  const ownerSequence = owner.history.length;
  const reference = { replyTo, ownerSequence, ownerText, revision: owner.revision };
  assert.deepEqual(cli(root, command, { ...reference, authorizeOnly: true }), { subject: target.id });
  onBoard(locateBoard(root), store => {
    const pending = record(store.card(source.id), "draft-dependency-request", "manager");
    pending.history.at(-1)!.draftDependency = { subject: target.id, question: replyTo, ownerMessage: ownerSequence, existingId: target.id };
    store.save(pending);
  });
  cli(root, ["chat", source.id], { ...chat, text: `Отменить обязательную зависимость: ${title}` });
  const cancelled = cli(root, command, { replyTo });
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(cli(root, command, { replyTo }), cancelled);
  assert.deepEqual(cli(root, ["show", source.id]).dependencies, [prior.id]);
});

test("a named cancellation ends a saved draft dependency request after unrelated owner chat", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const source = cli(root, ["create"], { title: "Report memory usage" });
  const chat = { model: "fixture", effort: "low" };
  const subject = "Account for managed heap";
  const text = `Required dependency: ${subject}`;
  const owner = cli(root, ["chat", source.id], { ...chat, text });
  const question = cli(root, ["expert-message", source.id], { actor: "agent", to: "manager", kind: "question", text });
  onBoard(locateBoard(root), store => {
    const pending = record(store.card(source.id), "draft-dependency-request", "manager");
    pending.history.at(-1)!.draftDependency = {
      subject, question: question.sequence, ownerMessage: owner.history.length,
      draft: plannedDraft({ title: subject, tags: ["Memory"] }),
    };
    store.save(pending);
  });
  const inbox = () => cli(root, ["manager-inbox"]);
  cli(root, ["chat", source.id], { ...chat, text: "Use bytes in the UI." });
  assert.equal(inbox().find((entry: { sequence: number }) => entry.sequence === question.sequence)?.draftDependencyPending, true);
  cli(root, ["chat", source.id], { ...chat, text: `Cancel required dependency: ${subject}` });

  const command = ["draft-dependency", source.id];
  const replay = { replyTo: question.sequence };
  const cancelled = cli(root, command, replay);
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(cli(root, command, replay), cancelled);
  assert.equal(inbox().length, 0);
  const card = cli(root, ["show", source.id]);
  assert.deepEqual(card.dependencies ?? [], []);
  assert.equal(card.draftDiscussion.managerReply, cancelled.sequence);
  assert.equal(cli(root, ["list"]).tasks.length, 1);
});

test("draft dependency retry rechecks new matches and skips cancelled drafts", async t => {
  for (const { previouslyCreated, matchingCard } of [
    { previouslyCreated: false, matchingCard: true },
    { previouslyCreated: true, matchingCard: true },
    { previouslyCreated: true, matchingCard: false },
  ]) {
    await t.test(`previously created: ${previouslyCreated}, new match: ${matchingCard}`, subtest => {
      const root = fixture(subtest);
      cli(root, ["init"]);
      const prior = cli(root, ["create"], { title: "Measure CPU" });
      const source = cli(root, ["create"], { title: "Report memory", dependencies: [prior.id] });
      const subject = "Account for managed heap";
      const text = `Required dependency: ${subject}`;
      const owner = cli(root, ["chat", source.id], { model: "fixture", effort: "low", text });
      const question = cli(root, ["expert-message", source.id], {
        actor: "agent", to: "manager", kind: "question", text,
      });
      let cancelledId: string | undefined;
      if (previouslyCreated) {
        const dependency = cli(root, ["create"], { title: subject });
        cancelledId = dependency.id;
        onBoard(locateBoard(root), store => {
          const created = store.card(dependency.id);
          created.history[0].draftDependencySource = { id: source.id, question: question.sequence };
          store.save(created);
        });
        cli(root, ["cancel", dependency.id], { revision: dependency.revision, reason: "Use a different card." });
      }
      onBoard(locateBoard(root), store => {
        const pending = record(store.card(source.id), "draft-dependency-request", "manager");
        pending.history.at(-1)!.draftDependency = {
          subject, question: question.sequence, ownerMessage: owner.history.length,
          draft: plannedDraft({ title: subject, tags: ["Memory"] }),
        };
        store.save(pending);
      });
      const existing = matchingCard ? cli(root, ["create"], { title: subject }) : undefined;
      const command = ["draft-dependency", source.id];
      const replay = { replyTo: question.sequence };
      let saved;
      if (existing) {
        assert.deepEqual(cli(root, command, replay), { searchRequired: true });
        const before = cli(root, ["show", source.id]);
        assert.deepEqual(before.dependencies, [prior.id]);
        saved = cli(root, command, {
          ...replay, revision: before.revision, ownerSequence: owner.history.length, ownerText: text,
          existingId: existing.id,
          reviewedMatches: { [existing.id]: existing.revision },
        });
        assert.equal(saved.dependencyId, existing.id);
      } else {
        saved = cli(root, command, replay);
      }
      assert.notEqual(saved.dependencyId, cancelledId);
      assert.equal(cli(root, ["show", saved.dependencyId]).status, "draft");
      assert.deepEqual(cli(root, command, replay), saved);
      assert.deepEqual(cli(root, ["show", source.id]).dependencies, [prior.id, saved.dependencyId]);
      const available = cli(root, ["list"]).tasks.filter((card: Task) => card.title === subject && card.status !== "cancelled");
      assert.deepEqual(available.map((card: Task) => card.id), [saved.dependencyId]);
    });
  }
});

test("retry of a cancelled existing dependency respects title and ID authorizations", async t => {
  for (const scenario of ["title with replacement", "title without replacement", "specific ID"] as const) {
    await t.test(scenario, subtest => {
      const root = fixture(subtest);
      cli(root, ["init"]);
      const prior = cli(root, ["create"], { title: "Check allocations" });
      const source = cli(root, ["create"], { title: "Report memory", dependencies: [prior.id] });
      const selected = cli(root, ["create"], { title: "Account for managed heap" });
      const replacement = scenario === "title without replacement"
        ? undefined : cli(root, ["create"], { title: selected.title });
      const subject = scenario === "specific ID" ? selected.id : selected.title;
      const ownerText = `Required dependency: ${subject}`;
      const chat = { model: "fixture", effort: "low" };
      const owner = cli(root, ["chat", source.id], { ...chat, text: ownerText });
      const question = cli(root, ["expert-message", source.id], {
        actor: "agent", to: "manager", kind: "question", text: ownerText,
      });
      onBoard(locateBoard(root), store => {
        const pending = record(store.card(source.id), "draft-dependency-request", "manager");
        pending.history.at(-1)!.draftDependency = {
          subject, question: question.sequence, ownerMessage: owner.history.length, existingId: selected.id,
        };
        store.save(pending);
      });
      cli(root, ["cancel", selected.id], { revision: selected.revision, reason: "Cancelled while the write was unavailable." });
      const before = cli(root, ["show", source.id]);
      cli(root, ["approve", source.id], { revision: before.revision }, "PENDING_OPERATION");

      const command = ["draft-dependency", source.id];
      const replay = { replyTo: question.sequence };
      if (scenario === "specific ID") {
        const stopped = cli(root, command, replay);
        assert.equal(stopped.requiresChoice, true);
        assert.deepEqual(cli(root, command, replay), stopped);
        assert.equal(cli(root, ["manager-inbox"]).some((entry: { id: string }) => entry.id === source.id), false);
        const waiting = cli(root, ["show", source.id]);
        assert.deepEqual(waiting.dependencies, [prior.id]);
        assert.equal(waiting.draftDiscussion.managerReply, stopped.sequence);
        assert.equal(waiting.history.at(-1).draftDependencyRequiresChoice, true);
        assert.match(waiting.history.at(-1).text, new RegExp(selected.id + " was cancelled"));
        const running = cli(root, ["draft-discussion", source.id], { revision: waiting.revision, phase: "running" });
        const ask = cli(root, ["chat", source.id], {
          ...chat, actor: "agent", text: "Which dependency should replace the cancelled card?",
          revision: running.revision, draftDiscussion: true, managerReply: stopped.sequence, awaitingAnswer: false,
        });
        assert.equal(ask.awaitingAnswer, true);
        assert.equal(ask.draftConfirmed, false);
        cli(root, ["approve", source.id], { revision: ask.revision }, "TASK_AWAITING_ANSWER");

        const nextChoice = `Required dependency: ${replacement.id}`;
        const nextOwner = cli(root, ["chat", source.id], { ...chat, text: nextChoice });
        const nextQuestion = cli(root, ["expert-message", source.id], {
          actor: "agent", to: "manager", kind: "question", text: nextChoice,
        });
        const linked = cli(root, command, {
          revision: nextOwner.revision, ownerSequence: nextOwner.history.length, ownerText: nextChoice,
          replyTo: nextQuestion.sequence, existingId: replacement.id,
        });
        assert.equal(linked.dependencyId, replacement.id);
        assert.deepEqual(cli(root, ["show", source.id]).dependencies, [prior.id, replacement.id]);
      } else {
        assert.deepEqual(cli(root, command, replay), { searchRequired: true });
        const reference = {
          ...replay, revision: before.revision, ownerSequence: owner.history.length, ownerText,
        };
        cli(root, command, { ...reference, ownerSequence: String(reference.ownerSequence), authorizeOnly: true },
          "USER_DIRECTION_REQUIRED");
        assert.deepEqual(cli(root, command, { ...reference, authorizeOnly: true }), { subject });
        const target = replacement ? { existingId: replacement.id, reviewedMatches: { [replacement.id]: replacement.revision } } :
          { draft: plannedDraft({ title: subject, tags: ["Memory"] }) };
        const linked = cli(root, command, { ...reference, ...target });
        assert.notEqual(linked.dependencyId, selected.id);
        if (replacement) assert.equal(linked.dependencyId, replacement.id);
        assert.deepEqual(cli(root, command, replay), linked);
        assert.deepEqual(cli(root, ["show", source.id]).dependencies, [prior.id, linked.dependencyId]);
        const matchingCards = cli(root, ["list"]).tasks.filter((card: Task) =>
          card.title === subject && card.status !== "cancelled");
        assert.deepEqual(matchingCards.map((card: Task) => card.id), [linked.dependencyId]);
      }
    });
  }
});

test("draft dependency retry asks the manager to resolve changes in title matches", async t => {
  for (const scenario of [
    "renamed title",
    "edited brief",
    "unchanged",
    "legacy selection",
    "multiple matches",
    "renamed explicit ID",
    "unsuitable single match",
  ] as const) {
    await t.test(scenario, subtest => {
      const root = fixture(subtest);
      cli(root, ["init"]);
      const prior = cli(root, ["create"], { title: "Check allocations" });
      const source = cli(root, ["create"], { title: "Report memory", dependencies: [prior.id] });
      const title = "Account for managed heap";
      const needsDraft = scenario === "multiple matches" || scenario === "unsuitable single match";
      const selected = needsDraft ? undefined : cli(root, ["create"], { title });
      const subject = scenario === "renamed explicit ID" ? selected.id : title;
      const ownerText = `Required dependency: ${subject}`;
      const owner = cli(root, ["chat", source.id], { model: "fixture", effort: "low", text: ownerText });
      const question = cli(root, ["expert-message", source.id], {
        actor: "agent", to: "manager", kind: "question", text: ownerText,
      });
      onBoard(locateBoard(root), store => {
        const pending = record(store.card(source.id), "draft-dependency-request", "manager");
        pending.history.at(-1)!.draftDependency = {
          question: question.sequence, ownerMessage: owner.history.length, subject,
          ...(selected ? { existingId: selected.id } : { draft: plannedDraft({ title, tags: ["Memory"] }) }),
          ...(selected && scenario !== "legacy selection" ?
            { reviewedMatches: { [selected.id]: selected.revision } } : {}),
        };
        store.save(pending);
      });
      if (scenario === "renamed title" || scenario === "renamed explicit ID") {
        cli(root, ["update", selected.id], { revision: selected.revision, title: "Check garbage collection latency" });
      } else if (scenario === "edited brief") {
        cli(root, ["update", selected.id], {
          revision: selected.revision,
          description: "Changes a label.",
          criteria: ["The label fits in the dialog."],
        });
      } else if (scenario === "multiple matches") {
        cli(root, ["create"], { title, description: "Only measures allocation volume." });
      }
      const replacement = cli(root, ["create"], {
        title,
        description: scenario === "unsuitable single match" ? "Changes a label." : "Measures the managed heap and the peak.",
      });
      const before = cli(root, ["show", source.id]);
      const cardCount = cli(root, ["list"]).tasks.length;
      const command = ["draft-dependency", source.id];
      const replay = { replyTo: question.sequence };
      let linked;
      if (scenario === "renamed explicit ID" || scenario === "unchanged") {
        linked = cli(root, command, replay);
        assert.equal(linked.dependencyId, selected.id);
      } else {
        assert.deepEqual(cli(root, command, replay), { searchRequired: true });
        assert.deepEqual(cli(root, ["show", source.id]).dependencies, [prior.id]);
        const reference = {
          ...replay, revision: before.revision, ownerSequence: owner.history.length, ownerText,
        };
        assert.deepEqual(cli(root, command, { ...reference, authorizeOnly: true }), { subject: title });
        if (scenario === "unsuitable single match") {
          const draft = plannedDraft({ title, description: "Measures the managed heap and the peak.", tags: ["Memory"] });
          cli(root, command, { ...reference, draft }, "DEPENDENCY_MATCH_FOUND");
          const staleReview = { [replacement.id]: replacement.revision };
          const edited = cli(root, ["update", replacement.id], { revision: replacement.revision, description: "Changes a tooltip." });
          cli(root, command, { ...reference, draft, reviewedMatches: staleReview }, "DEPENDENCY_MATCH_FOUND");
          linked = cli(root, command, { ...reference, draft, reviewedMatches: { [edited.id]: edited.revision } });
          assert.notEqual(linked.dependencyId, replacement.id);
          assert.equal(cli(root, ["show", linked.dependencyId]).description, draft.description);
        } else {
          linked = cli(root, command, {
            ...reference, existingId: replacement.id,
            reviewedMatches: { [replacement.id]: replacement.revision },
          });
          assert.equal(linked.dependencyId, replacement.id);
        }
      }
      assert.deepEqual(cli(root, command, replay), linked);
      assert.equal(cli(root, ["list"]).tasks.length, cardCount + (scenario === "unsuitable single match" ? 1 : 0));
      const resolved = cli(root, ["show", source.id]);
      assert.deepEqual(resolved.dependencies, [prior.id, linked.dependencyId]);
      assert.equal(resolved.draftDiscussion.managerReply, linked.sequence);
    });
  }
});

test("approval waits for the last saved clarification to close", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft = cli(root, ["create"], { title: "Clarify the export format" });
  const chat = ["chat", draft.id];
  const approve = ["approve", draft.id];
  const discussion = { model: "fixture", effort: "low" };

  const prompt = cli(root, chat, { ...discussion, text: "What information do you need?" });
  const question = cli(root, chat, {
    ...discussion,
    actor: "agent",
    text: "Which format and destination?",
    replyTo: prompt.history.length - 1,
    awaitingAnswer: true,
  });
  cli(root, approve, { revision: draft.revision }, "REVISION_CONFLICT");
  cli(root, approve, undefined, "TASK_AWAITING_ANSWER");
  cli(root, approve, { actor: "manager", revision: question.revision }, "TASK_AWAITING_ANSWER");
  assert.equal(cli(root, ["show", draft.id, "--compact"]).revision, question.revision);

  const sample = join(root, "sample.csv");
  writeFileSync(sample, "id,name\n1,example\n");
  const answer = cli(root, chat, { ...discussion, text: "CSV.", attachmentSources: [{ path: sample }] });
  assert.equal(answer.awaitingAnswer, true);
  cli(root, approve, { revision: answer.revision }, "TASK_AWAITING_ANSWER");
  const followUp = cli(root, chat, {
    ...discussion,
    actor: "agent",
    text: "Which destination should I use?",
    replyTo: answer.history.length - 1,
    awaitingAnswer: true,
  });
  cli(root, approve, { actor: "manager", revision: followUp.revision }, "TASK_AWAITING_ANSWER");
  const pending = cli(root, ["show", draft.id, "--compact"]);
  assert.equal(pending.status, "draft");
  assert.equal(pending.awaitingAnswer, true);
  assert.ok(!cli(root, ["auto-queue"]).order.includes(draft.id));

  const finalAnswer = cli(root, chat, { ...discussion, text: "Download it locally." });
  const closed = cli(root, chat, {
    ...discussion,
    actor: "agent",
    text: "The clarification is complete.",
    replyTo: finalAnswer.history.length - 1,
    revision: finalAnswer.revision,
    awaitingAnswer: false,
    confirmsDraft: true,
  });
  assert.equal(closed.awaitingAnswer, false);
  assert.equal(cli(root, approve, { actor: "manager", revision: closed.revision }).status, "ready");

  const ordinary = cli(root, ["create"], { title: "A complete draft" });
  assert.equal(ordinary.awaitingAnswer, undefined);
  const ordinaryApproval = ["approve", ordinary.id];
  cli(root, ordinaryApproval, { revision: ordinary.revision }, "DRAFT_DISCUSSION_REQUIRED");
  const startDiscussion = (task: Task) => cli(root, ["draft-discussion", task.id], {
    revision: task.revision, phase: "running",
  });
  const saveConfirmation = (task: Task) => cli(root, ["chat", task.id], {
    ...discussion, actor: "agent", text: "Ready for approval.",
    draftDiscussion: true, revision: task.revision, awaitingAnswer: false,
  });
  const running = startDiscussion(ordinary);
  cli(root, ordinaryApproval, { revision: running.revision }, "DRAFT_DISCUSSION_REQUIRED");
  const failed = cli(root, ["draft-discussion", ordinary.id], {
    revision: running.revision, phase: "failed", reason: "Fixture provider unavailable",
  });
  cli(root, ordinaryApproval, { revision: failed.revision }, "DRAFT_DISCUSSION_REQUIRED");
  const retry = startDiscussion(failed);
  const confirmed = saveConfirmation(retry);
  assert.equal(confirmed.status, "draft");
  assert.equal(confirmed.awaitingAnswer, false);

  const edited = cli(root, ["update", ordinary.id], {
    revision: confirmed.revision, description: "A different export format.",
  });
  assert.equal(edited.awaitingAnswer, undefined);
  cli(root, ordinaryApproval, { revision: confirmed.revision }, "REVISION_CONFLICT");
  cli(root, ordinaryApproval, { revision: edited.revision }, "DRAFT_DISCUSSION_REQUIRED");
  const rerun = startDiscussion(edited);
  const latest = cli(root, ["update", ordinary.id], {
    revision: rerun.revision, description: "A third export format.",
  });
  const requeued = saveConfirmation(rerun);
  assert.equal(requeued.draftDiscussion.phase, "queued");
  assert.equal(requeued.awaitingAnswer, undefined);
  assert.equal(requeued.history.length, latest.history.length + 1);
  const current = saveConfirmation(startDiscussion(requeued));
  assert.equal(cli(root, ordinaryApproval, { revision: current.revision }).status, "ready");

  const existing = cli(root, ["create"], { title: "Older draft without a review request" });
  onBoard(locateBoard(root), store => {
    store.save({ ...store.card(existing.id), draftDiscussion: undefined });
  });
  cli(root, ["approve", existing.id], { revision: existing.revision }, "DRAFT_DISCUSSION_REQUIRED");
  const reviewed = saveConfirmation(startDiscussion(existing));
  assert.equal(cli(root, ["approve", existing.id], { revision: reviewed.revision }).status, "ready");
});

test("neutral draft replies cannot approve a draft before or after a failed review", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const settings = { model: "fixture", effort: "low" };
  for (const failed of [false, true]) {
    const draft = cli(root, ["create"], { title: failed ? "Retry draft" : "New draft" });
    const id = draft.id;
    const discuss = ["draft-discussion", id];
    if (failed) {
      const running = cli(root, discuss, { revision: draft.revision, phase: "running" });
      cli(root, discuss, { revision: running.revision, phase: "failed", reason: "Fixture unavailable" });
    }

    const owner = cli(root, ["chat", id], { ...settings, text: "Hello." });
    const reply = {
      ...settings, actor: "agent", text: "Hello!", replyTo: owner.history.length - 1,
      revision: owner.revision, awaitingAnswer: false,
    };
    for (const invalid of [{ confirmsDraft: "true" }, { confirmsDraft: true, awaitingAnswer: true }]) {
      cli(root, ["chat", id], { ...reply, ...invalid }, "INVALID_INPUT");
    }
    const neutral = cli(root, ["chat", id], failed ? { ...reply, confirmsDraft: false } : reply);
    assert.equal(neutral.awaitingAnswer, false);
    assert.equal(neutral.draftConfirmed, false);
    assert.equal(neutral.draftDiscussion?.phase, failed ? "failed" : undefined);
    cli(root, ["approve", id], { revision: neutral.revision }, "DRAFT_DISCUSSION_REQUIRED");

    const retry = cli(root, discuss, { revision: neutral.revision, phase: "running" });
    const confirmed = cli(root, ["chat", id], {
      ...settings, actor: "agent", text: "The brief is ready for approval.", awaitingAnswer: false,
      draftDiscussion: true, revision: retry.revision,
    });
    assert.equal(confirmed.draftConfirmed, true);
    assert.equal(cli(root, ["approve", id], { revision: confirmed.revision }).status, "ready");
  }
});

test("manual boards move tasks without draft discussion", t => {
  const root = fixture(t);
  const board = cli(root, ["init"], { boardType: "manual" });
  const [first, second] = board.settings.manualColumns;
  const card = cli(root, ["create"], { actor: "user", title: "Plan the week", initialStatus: first.id });
  const moved = cli(root, ["manual-move", card.id], { actor: "user", revision: card.revision, to: second.id });
  assert.equal(moved.status, second.id);
  assert.equal(moved.draftDiscussion, undefined);
});

for (const description of [
  "Решение принимает исключительно владелец.",
  "Решение остаётся только за владельцем.",
  "Для замера не требуется согласие владельца. Для изменения критерия требуется согласие владельца.",
  "Ответ владельца обязателен.",
  "Обязателен ответ владельца.",
]) {
  test("owner question rejects both manager resolutions — " + description, t => {
    const root = fixture(t);
    cli(root, ["init"], { git: false });
    const criterion = "Проверить оба режима.";
    const question = "Ослабить критерий 1?";
    const rule = "Менеджер решает: " + question;
    writeBoardProjectRules(root, { revision: readBoardProjectRules(root).revision, text: rule });
    const { id } = cli(root, ["create"], {
      title: "Проверка режимов",
      description,
      criteria: [criterion],
      workingDirectory: root,
    });
    approveFixture(root, ["approve", id]);
    cli(root, ["start", id]);
    const { sequence } = cli(root, ["expert-message", id], {
      actor: "agent", to: "owner", kind: "question", text: question,
    });
    const before = cli(root, ["show", id]);
    for (const [resolution, basis] of [["withdraw", criterion], ["delegated", rule]]) {
      const error = cli(root, ["expert-message", id], {
        actor: "manager", to: id, kind: "decision", revision: before.revision,
        replyTo: sequence, resolution, basis, text: "Сохраняем оба режима.",
      }, "INVALID_INPUT");
      assert.match(error.message, /reserved for the owner/);
      const saved = cli(root, ["show", id]);
      assert.deepEqual(saved.history, before.history);
      assert.equal(saved.questionAudience, "owner");
      assert.deepEqual(saved.openOwnerQuestionSequences, [sequence]);
    }
  });
}

test("blocked owner answer survives a stale window and permits one start after unblock", t => {
  const root = fixture(t);
  cli(root, ["init"], { git: false });
  const { id } = cli(root, ["create"], { title: "Report", criteria: ["Delivered"], workingDirectory: root });
  approveFixture(root, ["approve", id]);
  cli(root, ["start", id]);
  const show = () => cli(root, ["show", id]);
  const queue = () => cli(root, ["auto-queue"]);
  const ask = () => cli(root, ["expert-message", id], {
    actor: "agent", to: "owner", kind: "question", text: "Proceed?",
  }).sequence;
  const first = ask();
  const second = ask();
  const answer = {
    actor: "user", model: "fixture", effort: "low", text: "Yes", ownerQuestionSequence: first,
    revision: show().revision, requestId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  };
  cli(root, ["block", id], { reason: "Decision", condition: "Confirmed" });
  cli(root, ["chat", id], answer, "REVISION_CONFLICT");
  const blocked = show();
  assert.deepEqual(blocked.openOwnerQuestionSequences, [second, first]);
  const current = { ...answer, revision: blocked.revision };
  cli(root, ["chat", id], current);
  cli(root, ["chat", id], current);
  const saved = show();
  assert.equal(saved.history.length, blocked.history.length + 1);
  assert.equal(saved.history.at(-1).expertMessage.replyTo, first);
  assert.deepEqual(saved.openOwnerQuestionSequences, [second]);
  assert.equal(queue().plan.waiting[0].reason, "blocked");
  cli(root, ["unblock", id], { actor: "manager", reason: "Ready" });
  assert.deepEqual(queue().plan.waiting[0].openOwnerQuestionSequences, [second]);
  cli(root, ["auto-queue"], { revision: queue().revision, paused: true });
  cli(root, ["chat", id], { ...answer, ownerQuestionSequence: second, revision: show().revision, requestId: undefined });
  assert.equal(queue().plan.waiting[0].reason, "paused");
  cli(root, ["auto-queue"], { revision: queue().revision, paused: false });
  assert.equal(queue().plan.next.action, "start");
  cli(root, ["start", id]);
  assert.equal(queue().plan.next, null);
  assert.equal(show().history.slice(saved.history.length).filter((event: { action: string }) => event.action === "start").length, 1);
});

test("owner answer and proposal withdrawal serialize across CLI processes", async t => {
  const root = fixture(t);
  cli(root, ["init"], { git: false });
  const basis = "Keep both checks";
  const { id } = cli(root, ["create"], {
    title: "Verify report", criteria: [basis], workingDirectory: root,
  });
  approveFixture(root, ["approve", id]);
  cli(root, ["start", id]);
  const run = async (command: string, input: object) => {
    const child = spawn(process.execPath, commandArgs(root, [command, id], input), { env, windowsHide: true });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      output += chunk;
    });
    child.stdin.end(JSON.stringify(input));
    await once(child, "close");
    return JSON.parse(output);
  };
  for (const order of ["owner", "manager", "race"]) {
    const { sequence } = cli(root, ["expert-message", id], {
      actor: "agent", to: "owner", kind: "question", text: "Ослабить критерий 1?",
    });
    const before = cli(root, ["show", id]);
    const decision = {
      actor: "manager", to: id, kind: "decision", revision: before.revision,
      replyTo: sequence, resolution: "withdraw", basis, text: "Keep the checks.",
    };
    if (order === "owner") {
      const forged = await run("expert-message", {
        actor: "manager", to: id, kind: "decision", replyTo: sequence, text: "The owner confirmed: relax it.",
      });
      assert.equal(forged.error.code, "INVALID_INPUT");
      const unauthorized = await run("expert-message", { ...decision, actor: "agent" });
      assert.equal(unauthorized.error.code, "INVALID_INPUT");
    }
    const owner = () => run("chat", {
      actor: "user", model: "fixture", effort: "low", ownerQuestionSequence: sequence, text: "Both required.",
    });
    const manager = () => run("expert-message", decision);
    let answer;
    let withdrawal;
    if (order === "race") {
      [answer, withdrawal] = await Promise.all([owner(), manager()]);
    } else if (order === "owner") {
      answer = await owner();
      withdrawal = await manager();
      assert.ok(answer.ok);
    } else {
      withdrawal = await manager();
      answer = await owner();
      assert.ok(withdrawal.ok);
    }
    const saved = cli(root, ["show", id]);
    assert.equal(Number(answer.ok) + Number(withdrawal.ok), 1, JSON.stringify([answer.error, withdrawal.error]));
    assert.equal(saved.history.length, before.history.length + 1);
    assert.equal(saved.history.at(-1).actor, answer.ok ? "user" : "manager");
    assert.equal(saved.history.at(-1).expertMessage.replyTo, sequence);
    assert.deepEqual(saved.openOwnerQuestionSequences, []);
  }
});

test("a draft reply survives a brief change and a manager decision preserves the owner question", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const chat = { model: "fixture", effort: "low" };
  const draft = cli(root, ["create"], { title: "Reactor sizes" });
  const id = draft.id;
  const user = cli(root, ["chat", id], { ...chat, text: "Use the documented reactor sizes." });
  const revised = cli(root, ["update", id], { revision: user.revision, description: "Use the new size matrix." });
  const question = cli(root, ["expert-message", id], {
    actor: "agent", to: "manager", kind: "question", text: "Which matrix version applies?",
  });
  const decision = cli(root, ["expert-message", id], {
    actor: "manager", to: id, kind: "decision", replyTo: question.sequence, text: "Use the current matrix.",
  });

  const originalTime = "2026-12-01T12:41:18.055Z";
  const reply = {
    ...chat,
    actor: "agent",
    revision: user.revision,
    replyTo: user.history.length - 1,
    text: "Updated the sizes. Which limit should apply in overdrive?",
    at: originalTime,
    awaitingAnswer: true,
    awaitingOwnerAnswer: true,
    dialogueAudience: "owner",
  };
  const saved = cli(root, ["chat", id], reply);
  assert.equal(saved.revision, revised.revision + 1);
  assert.equal(saved.draftDiscussion.managerReply, decision.sequence);
  assert.equal(saved.history.at(-1).at, originalTime);
  assert.equal(saved.history.at(-1).ownerQuestion, true);
  cli(root, ["chat", id], reply, "CHAT_CHANGED");

  const running = cli(root, ["draft-discussion", id], { phase: "running", revision: saved.revision });
  const outcome = cli(root, ["chat", id], {
    ...chat,
    actor: "agent",
    draftDiscussion: true,
    revision: running.revision,
    managerReply: decision.sequence,
    text: "The latest size matrix applies.",
    dialogueAudience: "owner",
    awaitingAnswer: false,
    awaitingOwnerAnswer: false,
  });
  assert.equal(outcome.history.at(-1).text, "The latest size matrix applies.");
  assert.equal(outcome.history.at(-1).ownerQuestion, undefined);
  assert.equal(outcome.awaitingOwnerAnswer, true);
  assert.equal(outcome.draftConfirmed, false);
  assert.equal(outcome.draftDiscussion, undefined);
  cli(root, ["approve", id], { revision: outcome.revision }, "TASK_AWAITING_ANSWER");
});

test("an open manager question prevents premature draft confirmation", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft = cli(root, ["create"], { title: "Use existing method" });
  const id = draft.id;
  cli(root, ["draft-discussion", id], { phase: "running", revision: draft.revision });
  const question = cli(root, ["expert-message", id], {
    actor: "agent", to: "manager", kind: "question", text: "Is the prerequisite done?",
  });
  const result = {
    actor: "agent", model: "fixture", effort: "low", draftDiscussion: true,
    awaitingAnswer: false, awaitingOwnerAnswer: false, dialogueAudience: "owner",
  };
  const waiting: Task = cli(root, ["chat", id], {
    ...result, revision: cli(root, ["show", id]).revision, text: "Ready for approval.",
  });
  assert.equal(waiting.draftConfirmed, false);
  assert.equal(waiting.awaitingAnswer, true);
  assert.equal(waiting.history.some(event => event.text === "Ready for approval."), false);
  cli(root, ["approve", id], { revision: waiting.revision }, "TASK_AWAITING_ANSWER");
  const decision = cli(root, ["expert-message", id], {
    actor: "manager", to: id, kind: "update", replyTo: question.sequence, text: "Method added.",
  });
  const run = cli(root, ["draft-discussion", id], { phase: "running", revision: cli(root, ["show", id]).revision });
  const ready = cli(root, ["chat", id], {
    ...result, revision: run.revision, managerReply: decision.sequence, text: "Method available.",
  });
  assert.equal(ready.draftConfirmed, true);
  assert.equal(cli(root, ["approve", id], { revision: ready.revision }).status, "ready");
});

test("a manager decision arriving during initial draft review is explained before readiness", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft = cli(root, ["create"], { title: "Reactor sizes" });
  const id = draft.id;
  const run = cli(root, ["draft-discussion", id], { phase: "running", revision: draft.revision });
  const question = cli(root, ["expert-message", id], {
    actor: "agent", to: "manager", kind: "question", text: "Which matrix version applies?",
  });
  const decision = cli(root, ["expert-message", id], {
    actor: "manager", to: id, kind: "decision", replyTo: question.sequence, text: "Use the current matrix.",
  });
  const result = {
    model: "fixture",
    effort: "low",
    actor: "agent",
    draftDiscussion: true,
    awaitingAnswer: false,
    awaitingOwnerAnswer: false,
    dialogueAudience: "owner",
  };
  const queued: Task = cli(root, ["chat", id], { ...result, revision: run.revision, text: "Ready for approval." });
  assert.equal(queued.history.some(event => event.text === "Ready for approval."), false);
  assert.equal(queued.draftDiscussion?.managerReply, decision.sequence);
  assert.equal(queued.status, "draft");
  cli(root, ["approve", id], { revision: queued.revision }, "DRAFT_DISCUSSION_REQUIRED");

  const handoff = cli(root, ["draft-discussion", id], { phase: "running", revision: queued.revision });
  const explained = cli(root, ["chat", id], {
    ...result,
    revision: handoff.revision,
    managerReply: decision.sequence,
    text: "The latest size matrix applies. The draft is ready for approval.",
  });
  assert.equal(explained.status, "draft");
  assert.equal(explained.draftConfirmed, true);
  assert.equal(explained.draftManagerReplyThrough, decision.sequence);
  assert.equal(cli(root, ["approve", id], { revision: explained.revision }).status, "ready");
});

test("legacy draft confirmation survives metadata edits and expires on a brief change", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const legacy = cli(root, ["create"], { title: "Previously reviewed" });
  confirmFixtureDraft(root, legacy.id);
  const retagged = cli(root, ["update", legacy.id], { tags: ["Export"], revision: legacy.revision });
  assert.equal(retagged.awaitingAnswer, false);
  assert.equal(retagged.draftDiscussion, undefined);
  assert.equal(cli(root, ["approve", legacy.id], { revision: retagged.revision }).status, "ready");

  const discussion = { model: "fixture", effort: "low" };
  const clarified = cli(root, ["create"], { title: "Previously reviewed export" });
  confirmFixtureDraft(root, clarified.id);
  const message = cli(root, ["chat", clarified.id], { ...discussion, text: "Use XLSX instead of CSV." });
  assert.equal(message.awaitingAnswer, undefined);
  cli(root, ["approve", clarified.id], { revision: message.revision }, "DRAFT_DISCUSSION_REQUIRED");
  const confirmed = cli(root, ["chat", clarified.id], {
    ...discussion,
    actor: "agent",
    text: "The XLSX export is ready for approval.",
    awaitingAnswer: false,
    confirmsDraft: true,
    replyTo: message.history.length - 1,
    revision: message.revision,
  });
  assert.equal(cli(root, ["approve", clarified.id], { revision: confirmed.revision }).status, "ready");

  const other = cli(root, ["create"], { title: "Previously reviewed, then edited" });
  confirmFixtureDraft(root, other.id);
  const updated = cli(root, ["update", other.id], { title: "New brief", revision: other.revision });
  cli(root, ["approve", other.id], { revision: updated.revision }, "DRAFT_DISCUSSION_REQUIRED");

  const attachmentDraft = cli(root, ["create"], { title: "Previously reviewed without supporting data" });
  confirmFixtureDraft(root, attachmentDraft.id);
  const path = join(root, "sample.csv");
  writeFileSync(path, "id,name\n1,example\n");
  const attached = cli(root, ["chat", attachmentDraft.id], {
    ...discussion, text: "Use this sample.", attachmentSources: [{ path }],
  });
  assert.equal(attached.awaitingAnswer, undefined);
  cli(root, ["approve", attachmentDraft.id], { revision: attached.revision }, "DRAFT_DISCUSSION_REQUIRED");
});

test("a neutral dialogue preserves confirmation only for the unchanged draft", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const settings = { model: "fixture", effort: "low" };
  for (const legacy of [true, false]) {
    const draft = cli(root, ["create"], { title: legacy ? "Legacy export" : "Reviewed export" });
    const id = draft.id;
    if (legacy) {
      onBoard(locateBoard(root), store => {
        const task = store.card(id);
        store.save({ ...task, awaitingAnswer: false, draftConfirmed: undefined, draftDiscussion: undefined });
      });
      assert.equal(cli(root, ["show", id]).draftConfirmed, undefined);
    } else {
      const running = cli(root, ["draft-discussion", id], { revision: draft.revision, phase: "running" });
      cli(root, ["chat", id], {
        ...settings,
        actor: "agent",
        text: "The brief is ready.",
        draftDiscussion: true,
        revision: running.revision,
        awaitingAnswer: false,
      });
    }
    const send = (text: string) => cli(root, ["chat", id], { ...settings, text });
    const neutral = (message: Task, revision = message.revision, error?: string) => cli(root, ["chat", id], {
      ...settings,
      actor: "agent",
      text: "You're welcome.",
      replyTo: message.history.length - 1,
      revision,
      awaitingAnswer: false,
      confirmsDraft: false,
    }, error);

    const first = send("Thanks.");
    cli(root, ["approve", id], { revision: first.revision }, "DRAFT_DISCUSSION_REQUIRED");
    const second = send("That's all.");
    const unchanged = neutral(second);
    assert.equal(unchanged.draftConfirmed, true);
    assert.equal(unchanged.awaitingAnswer, false);
    assert.equal(unchanged.draftDiscussion, undefined);
    const approved = cli(root, ["approve", id], { revision: unchanged.revision });
    assert.equal(approved.status, "ready");

    const returned = cli(root, ["return-to-draft", id], { revision: approved.revision });
    assert.equal(returned.draftConfirmed, true);
    const newRequest = send("Use XLSX instead of CSV.");
    const edited = cli(root, ["update", id], { revision: newRequest.revision, description: "Export as XLSX." });
    neutral(newRequest, edited.revision + 1, "REVISION_CONFLICT");
    const afterEdit = neutral(newRequest);
    assert.equal(afterEdit.history.at(-1).text, "You're welcome.");
    assert.equal(afterEdit.draftConfirmed, false);
    assert.equal(afterEdit.draftDiscussion?.phase, "queued");
    neutral(newRequest, edited.revision, "CHAT_CHANGED");
    cli(root, ["approve", id], { revision: afterEdit.revision }, "DRAFT_DISCUSSION_REQUIRED");
  }
});

test("edits and attachments preserve an open question outside draft", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft = cli(root, ["create"], { title: "Export data", workingDirectory: root });
  const id = draft.id;
  approveFixture(root, ["approve", id]);
  cli(root, ["start", id]);

  const settings = { model: "fixture", effort: "low" };
  const prompt = cli(root, ["chat", id], { ...settings, text: "What do you need?" });
  const reply = cli(root, ["chat", id], {
    ...settings, actor: "agent", text: "Which locale should the export use?",
    replyTo: prompt.history.length - 1, awaitingAnswer: true, awaitingOwnerAnswer: true,
  });
  assert.deepEqual(cli(root, ["list", "--compact"]).tasks[0].ownerNoticeHistory,
    [{ kind: "taskQuestion", sequence: reply.history.length }]);

  const path = join(root, "sample.csv");
  writeFileSync(path, "id,name\n1,example\n");
  const checkQuestion = (status: string) => {
    const updated = cli(root, ["update", id], { title: "Export data in " + status });
    assert.equal(updated.status, status);
    assert.equal(updated.awaitingAnswer, true);

    const attached = cli(root, ["attachment", "add", id], { path, revision: updated.revision });
    assert.equal(attached.status, status);
    assert.equal(attached.awaitingAnswer, true);
  };
  checkQuestion("in_progress");
  const renamed = cli(root, ["show", id]);
  cli(root, ["expert-reassess", id], {
    revision: renamed.revision,
    outcome: "editorial",
    reason: "Only the fixture title changed. The export requirements are the same.",
  });

  const token = cli(root, ["preview", id]).token;
  cli(root, ["submit", id], { token, noChanges: true, summary: "Export ready", checks: ["Checked"] });
  checkQuestion("review");
});

test("a brief changed after approval needs a fresh review when returned to draft", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const path = join(root, "sample.csv");
  writeFileSync(path, "id,name\n1,example\n");

  for (const change of ["description", "attachment"]) {
    const draft = cli(root, ["create"], { title: "Export data", workingDirectory: root });
    const id = draft.id;
    approveFixture(root, ["approve", id]);
    cli(root, ["start", id]);
    assert.equal(cli(root, ["show", id]).awaitingAnswer, false);

    let changed: Task;
    if (change === "description") {
      changed = cli(root, ["update", id], {
        actor: "user", description: "Export XLSX instead of CSV.", note: "Use XLSX.",
      });
      assert.equal(changed.status, "in_progress");
    } else {
      const token = cli(root, ["preview", id]).token;
      const reviewed = cli(root, ["submit", id], {
        token, noChanges: true, summary: "Export ready", checks: ["Checked"],
      });
      changed = cli(root, ["attachment", "add", id], { path, revision: reviewed.revision });
      assert.equal(changed.status, "review");
    }

    assert.equal(changed.awaitingAnswer, undefined);
    const returned = cli(root, ["return-to-draft", id], { revision: changed.revision });
    cli(root, ["approve", id], { revision: returned.revision }, "DRAFT_DISCUSSION_REQUIRED");
    const started = cli(root, ["draft-discussion", id], { revision: returned.revision, phase: "running" });
    const confirmed = cli(root, ["chat", id], {
      actor: "agent", model: "fixture", effort: "low", text: "The current brief is ready for approval.",
      revision: started.revision, draftDiscussion: true, awaitingAnswer: false,
    });
    assert.equal(cli(root, ["approve", id], { revision: confirmed.revision }).status, "ready");
  }
});

test("draft edits recheck open questions without a new chat message", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const connectedRule = "При отказе обновления подключённого устройства сохрани прежнюю раскладку.";
  const deferredRule = "При отказе первого применения отложенной раскладки удали её из настроек.";
  const deferredQuestion = "При отказе первого применения отложенной раскладки удалить её или повторить попытку?";
  const draft = cli(root, ["create"], { title: "Сохранять рабочую раскладку", description: connectedRule });
  const id = draft.id;
  const start = (task: Task): Task => cli(root, ["draft-discussion", id], { revision: task.revision, phase: "running" });
  const finish = (task: Task, text: string, awaitingAnswer: boolean): Task => cli(root, ["chat", id], {
    actor: "agent", model: "fixture", effort: "low", draftDiscussion: true,
    revision: task.revision, text, awaitingAnswer,
  });
  const cannotApprove = (task: Task) =>
    cli(root, ["approve", id], { revision: task.revision }, "TASK_AWAITING_ANSWER");
  const initial = finish(start(draft), deferredQuestion, true);
  const partialEdit = cli(root, ["update", id], {
    revision: initial.revision,
    criteria: ["После отказа обновления логический ID подключённого устройства сохраняется."],
  });
  assert.equal(partialEdit.awaitingAnswer, true);
  assert.equal(partialEdit.draftDiscussion?.phase, "queued");
  cannotApprove(partialEdit);

  const partial = finish(start(partialEdit), connectedRule + " " + deferredQuestion, true);
  assert.equal(partial.awaitingAnswer, true);
  assert.equal(partial.draftDiscussion, undefined);
  cannotApprove(partial);

  const completeEdit = cli(root, ["update", id], {
    revision: partial.revision,
    description: connectedRule + " " + deferredRule,
  });
  assert.equal(completeEdit.awaitingAnswer, true);
  assert.equal(completeEdit.draftDiscussion?.phase, "queued");
  const running = start(completeEdit);
  const failed = cli(root, ["draft-discussion", id], {
    revision: running.revision, phase: "failed", reason: "Provider unavailable",
  });
  assert.equal(failed.awaitingAnswer, true);
  cannotApprove(failed);

  const retry = start(failed);
  const concurrentEdit = cli(root, ["update", id], {
    revision: retry.revision, criteria: [deferredRule],
  });
  assert.equal(concurrentEdit.awaitingAnswer, true);
  const requeued = finish(retry, "Устаревшее подтверждение.", false);
  assert.equal(requeued.draftDiscussion?.phase, "queued");
  assert.equal(requeued.awaitingAnswer, true);
  assert.ok(!requeued.history.some(event => event.text === "Устаревшее подтверждение."));
  cannotApprove(requeued);

  const complete = finish(start(requeued), "Задача готова к утверждению.", false);
  assert.equal(complete.awaitingAnswer, false);
  assert.equal(complete.draftConfirmed, true);
  assert.equal(complete.draftDiscussion, undefined);
  assert.ok(!complete.history.some(event => event.chat && event.actor === "user"));
  assert.equal(cli(root, ["approve", id], { revision: complete.revision }).status, "ready");
});

test("a draft keeps its discussion across CLI restarts and rejects duplicate deliveries", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft = cli(root, ["create"], { title: "T-0218" });
  const other = cli(root, ["create"], { title: "Independent draft" });
  const lifecycle = ["draft-discussion", draft.id];
  const running = cli(root, lifecycle, { revision: draft.revision, phase: "running", checkpoints: true });
  const threadId = "00000000-0000-4000-8000-000000000001";
  const clientId = "00000000-0000-4000-8000-000000000002";
  const turnId = "00000000-0000-4000-8000-000000000003";
  const prepare = {
    revision: running.revision,
    request: { threadId, clientId, model: "fixture", effort: "low" },
    snapshot: { prompt: "Review the draft", files: [], images: [] },
  };
  cli(root, lifecycle, prepare);
  cli(root, lifecycle, prepare, "CHAT_CHANGED");
  cli(root, lifecycle, { clientId, turnId });
  cli(root, lifecycle, { revision: running.revision, phase: "recovering", reason: "unconfirmed" });
  const answer = {
    actor: "agent", draftDiscussion: true, draftRequestId: clientId, revision: running.revision,
    model: "fixture", effort: "low", text: "Ready for approval.", awaitingAnswer: false,
  };
  cli(root, ["chat", draft.id], answer);
  cli(root, ["chat", draft.id], answer, "CHAT_CHANGED");
  const saved = cli(root, ["show", draft.id]);
  assert.deepEqual(saved.draftThread, { id: threadId, through: saved.history.length, turnId });
  assert.equal(saved.codexThreadId, undefined);
  assert.equal(saved.status, "draft");
  assert.equal(saved.draftConfirmed, true);
  assert.equal(cli(root, ["show", other.id]).draftThread, undefined);
  const settings = { model: "fixture", effort: "low", provider: "codex" };
  const owner = cli(root, ["chat", draft.id], { ...settings, actor: "user", text: "Keep the existing scope." });
  const draftTurnId = "00000000-0000-4000-8000-000000000004";
  const confirmed = cli(root, ["chat", draft.id], {
    ...settings, actor: "agent", text: "Ready.", replyTo: owner.history.length - 1,
    revision: owner.revision, awaitingAnswer: false, confirmsDraft: true, draftThreadId: threadId, draftTurnId,
  });
  assert.equal(confirmed.status, "draft");
  assert.deepEqual(confirmed.draftThread, { id: threadId, through: confirmed.history.length, turnId: draftTurnId });
  const approved = cli(root, ["approve", draft.id], { revision: confirmed.revision });
  assert.equal(approved.status, "ready");
  assert.equal(approved.draftThread, undefined);
});

test("an incomplete draft reply queues one read-only retry against the latest revision", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft: Task = cli(root, ["create"], { title: "Recover draft" });
  const transition = (card: Task, phase: string, reason?: string, error?: string): Task =>
    cli(root, ["draft-discussion", card.id], { revision: card.revision, phase, reason }, error);
  const reason = "Codex did not complete the reply.";
  const running = transition(draft, "running");
  const recovery = transition(running, "recovering", "unconfirmed");
  const updated = cli(root, ["update", draft.id], { actor: "user", revision: recovery.revision,
    title: "Updated brief", note: "New title" });
  transition(recovery, "failed", reason, "REVISION_CONFLICT");
  const retry = transition(updated, "failed", reason);
  assert.equal(retry.title, "Updated brief");
  assert.deepEqual(retry.draftDiscussion, { phase: "queued", readOnlyReplay: true });
  assert.equal(retry.draftConfirmed, false);
  const repeated = transition(transition(retry, "running"), "failed", reason);
  assert.equal(repeated.draftDiscussion?.phase, "failed");
  transition(repeated, "queued", undefined, "CHAT_CHANGED");
  const other = cli(root, ["create"], { title: "Stop draft" });
  const stopped = transition(transition(other, "running"), "failed", "Stopped by owner");
  assert.equal(stopped.draftDiscussion?.phase, "failed");
});

test("a saved incomplete draft reply resumes once or waits for the existing manager question", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  for (const asked of [false, true]) {
    const draft: Task = cli(root, ["create"], { title: "Export results" });
    const { id } = draft;
    cli(root, ["draft-discussion", id], { revision: draft.revision, phase: "running" });
    if (asked) {
      cli(root, ["expert-message", id], {
        actor: "agent", to: "manager", kind: "question", text: "Which format?",
      });
    }
    // Older versions persisted the terminal failure before scheduling a retry.
    onBoard(locateBoard(root), store => {
      store.save(record({
        ...store.card(id),
        draftDiscussion: { phase: "failed", reason: "Codex did not complete the reply." },
      }, "draft-discussion-failed", "agent"));
    });
    const saved: Task = cli(root, ["show", id]);
    const retry: Task = cli(root, ["draft-discussion", id], { revision: saved.revision, phase: "queued" });
    assert.equal(retry.status, "draft");
    assert.equal(retry.draftConfirmed, false);
    assert.deepEqual(retry.history.filter(event => event.expertMessage),
      saved.history.filter(event => event.expertMessage));
    if (asked) {
      assert.equal(retry.awaitingAnswer, true);
      assert.equal(retry.draftDiscussion, undefined);
    } else {
      assert.deepEqual(retry.draftDiscussion, { phase: "queued", readOnlyReplay: true });
    }
    cli(root, ["draft-discussion", id], { revision: retry.revision, phase: "queued" }, "CHAT_CHANGED");
  }
});

test("a timed-out draft can queue one retry while keeping saved plans", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft: Task = cli(root, ["create"], { title: "Draft recovery" });
  const { id } = draft;
  const lifecycle = (task: Task, input: object, error?: string): Task =>
    cli(root, ["draft-discussion", id], { revision: task.revision, ...input }, error);
  const reason = "Codex did not respond in time. (tool)";
  const checkpoint = (task: Task, clientId: string): Task => lifecycle(task, {
    request: { threadId: "00000000-0000-4000-8000-000000000001", clientId, model: "fixture", effort: "low" },
    snapshot: { prompt: "Review the current draft.", files: [], images: [] },
  });
  const firstId = "00000000-0000-4000-8000-000000000002";
  const running = lifecycle(draft, { phase: "running", checkpoints: true });
  const sent = checkpoint(running, firstId);
  const { parent: planned } = cli(root, ["expert-plan", id], {
    revision: sent.revision, phase: "work", lead: "independent-reviewer", reason: "Saved work plan",
    stages: [{ key: "verify", expertId: "independent-reviewer", title: "Verify the draft",
      criteria: ["Inspect the draft"], inputs: [], outputs: ["evidence"], dependsOn: [] }],
  });
  const recovering = lifecycle(planned, { phase: "recovering", reason });
  lifecycle(recovering, { phase: "queued", timeoutRequestId: "unrelated" }, "CHAT_CHANGED");
  const queued = lifecycle(recovering, { phase: "queued", timeoutRequestId: firstId });
  assert.equal(queued.draftDiscussion?.timeoutReplay, true);
  assert.deepEqual(queued.expertTeam?.work, planned.expertTeam.work);
  assert.deepEqual(queued.history.filter(event => event.action === "expert-plan"),
    planned.history.filter((event: Task["history"][number]) => event.action === "expert-plan"));
  const secondId = "00000000-0000-4000-8000-000000000003";
  const replay = checkpoint(lifecycle(queued, { phase: "running", checkpoints: true }), secondId);
  const exhausted = lifecycle(replay, { phase: "recovering", reason });
  lifecycle(exhausted, { phase: "queued", timeoutRequestId: secondId }, "CHAT_CHANGED");
  const failed = lifecycle(exhausted, { phase: "failed", reason });
  assert.equal(failed.draftDiscussion?.phase === "failed" && failed.draftDiscussion.reason, reason);
  const manualId = "00000000-0000-4000-8000-000000000004";
  const manual = checkpoint(lifecycle(failed, { phase: "running", checkpoints: true }), manualId);
  assert.equal(manual.draftDiscussion?.timeoutReplay, undefined);
  const changed = cli(root, ["update", id], { revision: manual.revision, title: "New draft requirements" });
  const stale = lifecycle(changed, { phase: "recovering", reason });
  lifecycle(stale, { phase: "queued", timeoutRequestId: manualId }, "CHAT_CHANGED");
});

test("ordinary replies outside draft leave approval tied to the last confirmed brief", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const settings = { model: "fixture", effort: "low" };
  const prerequisite = cli(root, ["create"], { title: "Export schema" });
  const path = join(root, "schema.csv");
  writeFileSync(path, "id,name\n1,example\n");

  for (const scenario of ["late execution reply", "review attachment", "changed dependencies", "same dependencies"]) {
    const draft = cli(root, ["create"], { title: scenario, workingDirectory: root });
    const id = draft.id;
    approveFixture(root, ["approve", id]);
    cli(root, ["start", id]);
    if (scenario === "review attachment") {
      const token = cli(root, ["preview", id]).token;
      cli(root, ["submit", id], { token, noChanges: true, summary: "Export ready", checks: ["Checked"] });
    }

    const prompt = cli(root, ["chat", id], { ...settings, text: "What information do you need?" });
    cli(root, ["chat", id], {
      ...settings, actor: "agent", text: "Which format?", replyTo: prompt.history.length - 1, awaitingAnswer: true,
    });
    const answer = { ...settings, text: "Use XLSX." };
    const sent = cli(root, ["chat", id], scenario === "review attachment"
      ? { ...answer, attachmentSources: [{ path }] } : answer);
    assert.equal(sent.awaitingAnswer, true);

    if (scenario === "late execution reply") {
      const updated = cli(root, ["update", id], {
        description: "Use XLSX instead of CSV.", actor: "user", note: "Use XLSX.",
      });
      assert.equal(updated.awaitingAnswer, true);
    }
    if (scenario === "changed dependencies" || scenario === "same dependencies") {
      const blocked = cli(root, ["block", id], { reason: "Waiting", condition: "Choose the prerequisites" });
      const dependencies = scenario === "changed dependencies" ? [prerequisite.id] : [];
      const unblocked = cli(root, ["unblock", id], { dependencies, revision: blocked.revision, reason: "Prerequisites recorded" });
      assert.deepEqual(unblocked.dependencies ?? [], dependencies);
      assert.equal(unblocked.awaitingAnswer, true);
      assert.equal(unblocked.history.at(-1).from, "blocked");
    }

    const closed = cli(root, ["chat", id], {
      ...settings, actor: "agent", text: "The question is closed.", replyTo: sent.history.length - 1, awaitingAnswer: false,
    });
    assert.equal(closed.awaitingAnswer, false);
    const returned = cli(root, ["return-to-draft", id], { revision: closed.revision });
    if (scenario === "same dependencies") {
      assert.equal(cli(root, ["approve", id], { revision: returned.revision }).status, "ready");
    } else {
      assert.equal(returned.awaitingAnswer, undefined);
      cli(root, ["approve", id], { revision: returned.revision }, "DRAFT_DISCUSSION_REQUIRED");
    }
  }
});

test("restoring an attachment to a dialogue invalidates the draft confirmation", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft = cli(root, ["create"], { title: "Export data" });
  const settings = { model: "fixture", effort: "low" };
  const user = cli(root, ["chat", draft.id], { ...settings, text: "Use XLSX." });
  const confirmed = cli(root, ["chat", draft.id], {
    ...settings, actor: "agent", text: "Ready for approval.", replyTo: user.history.length - 1,
    revision: user.revision, awaitingAnswer: false, confirmsDraft: true,
  });
  const image = join(root, "preview.png");
  writeFileSync(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64"));
  const attached = cli(root, ["attachment", "restore-reply", draft.id], {
    revision: confirmed.revision, replyAt: confirmed.history.length - 1, attachmentSources: [{ path: image }],
  });
  assert.equal(attached.awaitingAnswer, undefined);
  assert.equal(attached.draftDiscussion?.phase, "queued");
  cli(root, ["approve", draft.id], { revision: attached.revision }, "DRAFT_DISCUSSION_REQUIRED");
});

test("unblocking a draft cannot promote a non-draft dialogue reply to confirmation", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft = cli(root, ["create"], { title: "Blocked draft" });
  const blocked = cli(root, ["block", draft.id], {
    allowUnstarted: true, reason: "Waiting", condition: "Answer the question",
  });
  const settings = { model: "fixture", effort: "low" };
  const user = cli(root, ["chat", draft.id], { ...settings, text: "Use XLSX." });
  const answer = cli(root, ["chat", draft.id], {
    ...settings, actor: "agent", text: "The question is closed.", replyTo: user.history.length - 1, awaitingAnswer: false,
  });
  assert.equal(answer.status, blocked.status);
  assert.equal(answer.awaitingAnswer, false);
  const unblocked = cli(root, ["unblock", draft.id], {
    revision: answer.revision, reason: "Question closed", dependencies: [],
  });
  assert.equal(unblocked.status, "draft");
  assert.equal(unblocked.awaitingAnswer, undefined);
  cli(root, ["approve", draft.id], { revision: unblocked.revision }, "DRAFT_DISCUSSION_REQUIRED");
});

test("a late ordinary chat reply cannot confirm an edited draft", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft = cli(root, ["create"], { title: "Export data" });
  const settings = { model: "fixture", effort: "low" };
  const user = cli(root, ["chat", draft.id], { ...settings, text: "Use CSV." });
  const edited = cli(root, ["update", draft.id], { description: "Export only active rows.", revision: user.revision });
  const reply = cli(root, ["chat", draft.id], {
    ...settings,
    text: "Ready for approval.",
    actor: "agent",
    replyTo: user.history.length - 1,
    revision: user.revision,
    awaitingAnswer: false,
    confirmsDraft: true,
    queueUnsteered: true,
  });
  assert.equal(reply.history.at(-1).text, "Ready for approval.");
  assert.equal(reply.description, edited.description);
  assert.equal(reply.draftConfirmed, false);
  cli(root, ["approve", draft.id], { revision: reply.revision }, "DRAFT_DISCUSSION_REQUIRED");
});

test("repository Git menu lists commit metadata and changes only the main worktree", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const base = git(root, "rev-parse", "HEAD");
  git(root, "branch", "feature");
  git(root, "tag", "light");
  git(root, "tag", "-a", "release", "-m", "Release tag message");
  const snapshot = () => cli(root, ["git", "refs"]);
  const current = () => ({ head: snapshot().head, branch: snapshot().branch });
  const initial = snapshot();
  assert.deepEqual(initial.refs.map((ref: { name: string }) => ref.name).sort(), ["feature", "light", "main", "release"]);
  for (const ref of initial.refs) {
    assert.equal(ref.sha, base);
    assert.equal(ref.author, "Taskboard Tests");
    assert.equal(ref.subject, "chore: initialize test repository");
    assert.ok(Number.isFinite(Date.parse(ref.date)));
  }
  assert.equal(cli(root, ["git", "switch"], { ...current(), ref: "refs/heads/feature" }).branch, "feature");
  cli(root, ["git", "create"], { ...current(), name: "from-tag", ref: "refs/tags/release" });
  assert.equal(git(root, "rev-parse", "HEAD"), base);
  cli(root, ["git", "create"], { ...current(), name: "new-branch" });
  cli(root, ["git", "detach"], { ...current(), ref: "refs/heads/main" });
  assert.equal(snapshot().branch, undefined);
  assert.equal(snapshot().head, base);
  cli(root, ["git", "switch"], { ...current(), ref: "refs/heads/main" });
  cli(root, ["git", "switch"], { ...current(), ref: "refs/tags/light" });
  assert.equal(snapshot().branch, undefined);
  cli(root, ["git", "switch"], { ...current(), ref: "refs/heads/main" });

  const task = cli(root, ["create"], { title: "Active task", criteria: ["Checked"] });
  approveFixture(root, ["approve", task.id]);
  const { worktree } = cli(root, ["start", task.id]);
  cli(worktree, ["git", "switch"], { ...current(), ref: "refs/heads/feature" });
  assert.equal(git(root, "branch", "--show-current"), "feature");
  assert.equal(git(worktree, "branch", "--show-current"), "ai-taskboard/" + task.id);
  cli(root, ["git", "switch"], { ...current(), ref: "refs/heads/ai-taskboard/" + task.id }, "GIT_FAILED");
  assert.equal(git(worktree, "rev-parse", "HEAD"), base);
});

test("Git commit diff reads pinned revisions and literal paths in bounded pages", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const from = git(root, "rev-parse", "HEAD");
  const selected = "literal[1].txt";
  writeFileSync(join(root, selected), "Unicode " + "😀".repeat(10_000) + "\n");
  writeFileSync(join(root, "literal1.txt"), "Unselected committed change\n");
  git(root, "add", "--all");
  git(root, "commit", "-m", "test: add committed content");
  const to = git(root, "rev-parse", "HEAD");
  writeFileSync(join(root, selected), "Working tree edit\n");
  const args = { view: "commit_diff", from, to, paths: [selected] };
  const first = cli(root, ["git", "inspect"], args);
  assert.equal(first.truncated, true);
  assert.ok(first.nextOffset <= 16_000);
  assert.notEqual(first.output.at(-1)?.charCodeAt(0) ?? 0, 0xd83d);
  const last = cli(root, ["git", "inspect"], { ...args, offset: first.nextOffset });
  assert.equal(last.truncated, false);
  assert.equal(last.nextOffset, undefined);
  const output = first.output + last.output;
  assert.ok(output.includes("Unicode " + "😀".repeat(10_000)));
  assert.doesNotMatch(output, /Unselected committed change|Working tree edit/);
  cli(root, ["git", "inspect"], { ...args, from: "HEAD" }, "INVALID_INPUT");
  cli(root, ["git", "inspect"], { ...args, paths: ["../outside"] }, "INVALID_INPUT");
  cli(root, ["git", "inspect"], { ...args, offset: output.length + 1 }, "INVALID_INPUT");
});

test("review diff by line reads the hunk containing that line in the newer commit", t => {
  const root = fixture(t, true);
  const lines = Array.from({ length: 40 }, (_, index) => "line " + (index + 1));
  writeFileSync(join(root, "source.txt"), lines.join("\n") + "\n");
  const large = (prefix: string) => Array.from({ length: 210 }, (_, index) =>
    `${prefix} row ${index + 1} ${prefix.repeat(90)}\n`).join("");
  writeFileSync(join(root, "large.txt"), large("old"));
  git(root, "add", "source.txt", "large.txt");
  git(root, "commit", "-m", "test: create a multi-hunk source fixture");
  const targetHead = git(root, "rev-parse", "HEAD");
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Edit separated lines", criteria: ["Both changes are recorded"] });
  approveFixture(root, ["approve", task.id]);
  const { worktree } = cli(root, ["start", task.id]);
  lines.splice(2, 1, "first change");
  lines.splice(29, 1, "second change");
  writeFileSync(join(worktree, "source.txt"), lines.join("\n") + "\n");
  writeFileSync(join(worktree, "large.txt"), large("new").trimEnd());
  const preview = cli(root, ["preview", task.id]);
  const submitted = cli(root, ["submit", task.id], {
    token: preview.token, message: "test: edit separated lines", summary: "Edited lines", checks: ["Inspected diff"],
  });
  const input = { revision: submitted.revision, targetHead, paths: ["source.txt"], contextLines: 0 };
  const focused = cli(root, ["review", task.id], { ...input, line: 30 });
  assert.match(focused.diff, /\n@@ -30 \+30 @@/);
  assert.match(focused.diff, /\n\+second change\n/);
  assert.doesNotMatch(focused.diff, /first change/);
  assert.equal(cli(root, ["review", task.id], { ...input, line: 15 }).diff, "");
  assert.match(cli(root, ["review", task.id], input).diff, /\n\+first change\n/);
  const narrow = cli(root, ["review", task.id], { ...input, line: 30, lineRadius: 0 });
  assert.match(narrow.diff, /\n@@ -30,1 \+30,1 @@[^\n]*\n-line 30\n\+second change\n/);
  const window = { ...input, paths: ["large.txt"], line: 210 };
  const full = cli(root, ["review", task.id], window);
  assert.ok(full.nextOffset);
  assert.doesNotMatch(full.diff, /new row 210 /);
  const nearby = cli(root, ["review", task.id], { ...window, lineRadius: 2 });
  assert.match(nearby.diff, /\n@@ -210,0 \+208,3 @@/);
  assert.match(nearby.diff, /\n\+new row 210 .*\n\\ No newline at end of file\n/);
  assert.doesNotMatch(nearby.diff, /new row 207 /);
  assert.equal(nearby.nextOffset, undefined);
  cli(root, ["review", task.id], { ...input, line: 0 }, "INVALID_INPUT");
  cli(root, ["review", task.id], { ...input, lineRadius: 2 }, "INVALID_INPUT");
  cli(root, ["review", task.id], { ...input, line: 30, lineRadius: 101 }, "INVALID_INPUT");
  cli(root, ["review", task.id], { ...input, line: 30, paths: ["source.txt", "other.txt"] }, "INVALID_INPUT");
});

test("repository Git menu preserves conflicting edits and rejects invalid or stale actions", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const initial = cli(root, ["git", "refs"]);
  const current = () => {
    const { head, branch } = cli(root, ["git", "refs"]);
    return { head, branch };
  };
  git(root, "switch", "-c", "different");
  writeFileSync(join(root, "source.txt"), "different\n");
  git(root, "commit", "-am", "feat: different content");
  git(root, "switch", "main");
  writeFileSync(join(root, "source.txt"), "local edits\n");
  cli(root, ["git", "switch"], { ...current(), ref: "refs/heads/different" }, "GIT_FAILED");
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "local edits\n");
  assert.equal(git(root, "branch", "--show-current"), "main");
  cli(root, ["git", "create"], { ...current(), name: "--discard-changes" }, "INVALID_INPUT");
  cli(root, ["git", "create"], { ...current(), name: "bad name" }, "INVALID_INPUT");
  cli(root, ["git", "switch"], { ...current(), ref: "--discard-changes" }, "INVALID_INPUT");
  cli(root, ["git", "switch"], { ...current(), ref: "refs/heads/missing" }, "GIT_COMMIT_REQUIRED");
  cli(root, ["git", "create"], { ...current(), name: "main" }, "GIT_FAILED");
  cli(root, ["git", "create"], { head: "stale", branch: "main", name: "stale" }, "STALE_REPOSITORY");
  cli(root, ["git", "create"], { ...initial, branch: "other", name: "stale" }, "STALE_REPOSITORY");
  writeFileSync(join(root, ".git", "MERGE_HEAD"), initial.head + "\n");
  cli(root, ["git", "create"], { ...current(), name: "during-merge" }, "GIT_OPERATION_IN_PROGRESS");

  const plain = fixture(t);
  cli(plain, ["init"]);
  cli(plain, ["git", "refs"], undefined, "GIT_REQUIRED");
  const empty = fixture(t);
  git(empty, "init", "-b", "main");
  cli(empty, ["init"]);
  assert.deepEqual(cli(empty, ["git", "refs"]), { branch: "main", refs: [] });
  const created = cli(empty, ["git", "create"], { branch: "main", name: "first" });
  assert.equal(created.branch, "first");
  cli(empty, ["git", "detach"], { branch: "first" }, "GIT_COMMIT_REQUIRED");
});

test("GitHub publication validates input, preserves partial results and pins push arguments", async t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  let mode = "";
  const calls: { command: string; args: string[] }[] = [];
  const remote = "https://github.com/owner/repository.git";
  const fake = Object.assign(() => {}, { [promisify.custom]: async (command: string, args: string[], options: { cwd: string }) => {
    assert.equal(options.cwd, root);
    calls.push({ command, args });
    if (args[0] === "auth" && ["missing", "auth-failed"].includes(mode)) {
      throw Object.assign(new Error("Authentication failed"), { code: mode === "missing" ? "ENOENT" : 1 });
    }
    if (args[0] === "repo") {
      if (mode === "create-failed") throw Object.assign(new Error("Create failed"), { stderr: "Connection failed" });
      if (mode === "move-head") git(root, "switch", "other");
      git(root, "remote", "add", "origin", remote);
    }
    if (command === "git" && mode === "push-failed") throw Object.assign(new Error("Push failed"), { stderr: "Push rejected https://test-user:test-password@example.invalid/repo" });
    if (command === "git") {
      git(root, "update-ref", "refs/remotes/origin/main", git(root, "rev-parse", "refs/heads/main"));
      if (mode === "upstream-failed") writeFileSync(join(root, ".git", "config.lock"), "");
    }
    return { stdout: "", stderr: "" };
  } });
  const original = childProcess.execFile;
  childProcess.execFile = fake as unknown as typeof original;
  syncBuiltinESMExports();
  t.after(() => { childProcess.execFile = original; syncBuiltinESMExports(); });
  // repository.ts captures promisify(execFile) at module initialization.
  const { publishRepository } = await import(new URL("../src/cli/repository.ts?publication", import.meta.url).href);
  const { locateBoard } = await import("../src/cli/storage.ts");
  const location = locateBoard(root);
  const snapshot = cli(root, ["git", "refs"]);
  const input = { head: snapshot.head, branch: snapshot.branch, name: "owner/repository", visibility: "private" };
  const publish = async (nextMode: string, fields: Record<string, unknown>, code?: string) => {
    mode = nextMode;
    if (code) await assert.rejects(publishRepository(location, fields), (error: any) => {
      assert.equal(error.code, code);
      if (nextMode === "push-failed") {
        assert.match(error.details.output, /Push rejected/);
        assert.doesNotMatch(error.details.output, /test-user|test-password/);
      }
      return true;
    });
    else assert.equal((await publishRepository(location, fields)).remote, remote);
  };
  await publish("", { ...input, name: "--public" }, "INVALID_INPUT");
  await publish("", { ...input, visibility: "internal" }, "INVALID_INPUT");
  await publish("", { ...input, head: "stale" }, "STALE_REPOSITORY");
  await publish("missing", input, "GITHUB_UNAVAILABLE");
  await publish("auth-failed", input, "GITHUB_UNAVAILABLE");
  assert.equal(git(root, "remote"), "");
  await publish("create-failed", input, "GITHUB_PUBLISH_FAILED");
  await publish("push-failed", input, "GITHUB_PUSH_FAILED");
  assert.equal(git(root, "remote", "get-url", "origin"), remote);
  await publish("", input, "REMOTE_EXISTS");
  git(root, "remote", "remove", "origin");
  try { await publish("upstream-failed", input, "GIT_UPSTREAM_FAILED"); }
  finally { rmSync(join(root, ".git", "config.lock")); }
  assert.equal(git(root, "remote", "get-url", "origin"), remote);
  assert.equal(spawnSync("git", ["config", "--get", "branch.main.remote"], { cwd: root, env }).status, 1);
  git(root, "remote", "remove", "origin");
  git(root, "switch", "-c", "other");
  writeFileSync(join(root, "other.txt"), "other branch\n");
  git(root, "add", "other.txt");
  git(root, "commit", "-m", "feat: other branch");
  git(root, "switch", "main");
  await publish("move-head", input);
  assert.equal(git(root, "branch", "--show-current"), "other");
  assert.deepEqual(calls.findLast(call => call.command === "gh" && call.args[0] === "repo")?.args, [
    "repo", "create", "owner/repository", "--private", "--source", root, "--remote", "origin",
  ]);
  assert.equal(git(root, "config", "branch.main.remote"), "origin");
  assert.equal(git(root, "config", "branch.main.merge"), "refs/heads/main");
  assert.equal(spawnSync("git", ["config", "--get", "branch.other.remote"], {cwd: root, env}).status, 1);
  assert.deepEqual(calls.at(-1), { command: "git", args: ["push", "--porcelain", "--no-mirror", "--no-follow-tags", "--recurse-submodules=no", "--", "origin", input.head + ":refs/heads/main"] });
});

test("GitHub milestones can be listed, assigned and cleared on local tasks", t => {
  const root = fixture(t, true);
  const tools = fixture(t);
  const executable = join(tools, process.platform === "win32" ? "gh.exe" : "gh");
  writeFileSync(executable, "");
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Prepare the release" });
  cli(root, ["milestones"], undefined, "GITHUB_REMOTE_REQUIRED");
  git(root, "remote", "add", "origin", "git@github.com:Owner/Example.git");
  const mock = `
    import cp from 'node:child_process';
    import assert from 'node:assert/strict';
    import { syncBuiltinESMExports } from 'node:module';
    import { promisify } from 'node:util';
    let requests = 0;
    cp.execFile = Object.assign(() => {}, { [promisify.custom]: async (cmd, args) => {
      assert.equal(cmd, ${JSON.stringify(executable)});
      assert.equal(++requests, 1);
      assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
      const open = { number: 5, title: 'Версия 1.0', state: 'open', due_on: '2026-11-20T00:00:00Z' };
      const closed = { number: 3, title: 'Earlier release', state: 'closed' };
      switch (args.at(-1)) {
        case 'repos/owner/example/milestones?state=all&per_page=100':
          assert.deepEqual(args.slice(3, -1), ['--paginate', '--slurp']);
          return { stdout: JSON.stringify([[open], [closed]]) };
        case 'repos/owner/example/milestones/5':
          return { stdout: JSON.stringify(open) };
        default: throw new Error('Unknown milestone');
      }
    } });
    syncBuiltinESMExports();
  `;
  const call = (args: string[], input?: unknown) => {
    const result = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock),
      ...commandArgs(root, args, input)], {
      env: { ...env, PATH: tools + delimiter + process.env.PATH }, encoding: "utf8",
      input: input === undefined ? undefined : JSON.stringify(input), windowsHide: true,
    });
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(call(["milestones"]).data, { repository: "owner/example", milestones: [
    { number: 5, title: "Версия 1.0", state: "open", due_on: "2026-11-20T00:00:00Z" },
    { number: 3, title: "Earlier release", state: "closed", due_on: null },
  ] });
  const select = (number: number, revision = task.revision, repository = "owner/example") =>
    call(["milestone", task.id], { revision, milestone: { repository, number } });
  assert.equal(select(5, task.revision, "other/example").error.code, "GITHUB_REMOTE_REQUIRED");
  assert.equal(select(8).error.code, "GITHUB_MILESTONES_FAILED");
  const saved = select(5).data;
  assert.equal(saved.status, "draft");
  const milestone = { repository: "owner/example", number: 5, title: "Версия 1.0" };
  assert.deepEqual(cli(root, ["show", task.id]).milestone, milestone);
  assert.deepEqual(cli(root, ["list", "--compact"]).tasks[0].milestone, milestone);
  assert.equal(select(5).error.code, "REVISION_CONFLICT");
  const toArchive = cli(root, ["create"], { title: "An obsolete release task" });
  const closed = cli(root, ["cancel", toArchive.id], { revision: toArchive.revision, reason: "Obsolete" });
  const another = cli(root, ["create"], { title: "Prepare release notes" });
  const selection = { repository: "owner/example", number: 5 };
  const batch = call(["milestone-batch"], { tasks: [task, closed, another].map(({ id, revision }) => ({ id, revision })),
    milestone: selection, actor: "manager" });
  assert.equal(batch.ok, true, JSON.stringify(batch.error));
  assert.deepEqual(batch.data.milestone, milestone);
  assert.deepEqual(batch.data.tasks.map((item: { ok: boolean }) => item.ok), [false, true, true]);
  assert.equal(batch.data.tasks[0].error.code, "REVISION_CONFLICT");
  const updated = cli(root, ["show", toArchive.id]);
  assert.equal(updated.closedAt, closed.closedAt);
  assert.equal(updated.status, "cancelled");
  assert.equal(updated.history.at(-1).actor, "manager");
  const same = call(["milestone-batch"], { tasks: [{ id: another.id, revision: another.revision + 1 }],
    milestone: selection, actor: "manager" }).data.tasks[0].data;
  assert.equal(same.changed, false);
  assert.equal(same.revision, another.revision + 1);
  cli(root, ["settings"], { archiveAfterDays: 0 });
  assert.deepEqual(cli(root, ["archive", "sweep"]).archived, [toArchive.id]);
  assert.deepEqual(cli(root, ["show", toArchive.id]).milestone, milestone);
  assert.deepEqual(cli(root, ["list", "--compact"]).archived[0].milestone, milestone);
  assert.deepEqual(cli(root, ["show", another.id]).milestone, milestone);
  git(root, "remote", "remove", "origin");
  cli(root, ["milestone", task.id], { revision: saved.revision, milestone: null });
  assert.equal(cli(root, ["show", task.id]).milestone, undefined);
});

test("GitHub read uses fixed host requests and distinguishes credentials from repository access", t => {
  const project = fixture(t, true);
  const tools = fixture(t);
  const executable = join(tools, process.platform === "win32" ? "gh.exe" : "gh");
  writeFileSync(executable, "");
  writeFileSync(join(project, process.platform === "win32" ? "gh.exe" : "gh"), "");
  cli(project, ["init"]);
  git(project, "remote", "add", "origin", "git@github.com:Owner/Example.git");
  const worktree = join(tools, "linked");
  git(project, "worktree", "add", "-b", "linked", worktree);
  const mock = `
    import cp from 'node:child_process';
    import assert from 'node:assert/strict';
    import { syncBuiltinESMExports } from 'node:module';
    import { homedir } from 'node:os';
    import { join } from 'node:path';
    import { promisify } from 'node:util';
    const mode = process.env.TASKBOARD_TEST_GITHUB;
    let checkedIdentity = false;
    cp.execFile = Object.assign(() => {}, { [promisify.custom]: async (cmd, args, options) => {
      assert.equal(cmd, ${JSON.stringify(executable)});
      assert.equal(options.cwd, homedir());
      assert.equal(options.env.GH_CONFIG_DIR, join(homedir(), 'gh-test-profile'));
      assert.equal(options.env.GH_PROMPT_DISABLED, '1');
      assert.equal(options.env.GH_DEBUG, undefined);
      const fail = stderr => { throw Object.assign(new Error('fixture-output'), { stderr, stdout: 'fixture-output' }); };
      if (args[0] === 'auth') {
        assert.equal(checkedIdentity, true);
        assert.ok(args.includes('--json') && !args.includes('--show-token'));
        assert.ok(!mode.startsWith('override'));
        const source = ['keyring', 'unconfigured'].includes(mode) ? '' : 'keyring';
        return { stdout: JSON.stringify([{ configured: mode !== 'unconfigured', tokenSource: source }]) };
      }
      if (args[0] === 'run') {
        assert.deepEqual(args, ['run', 'view', '43816168554', '--repo', 'github.com/owner/example', '--log-failed']);
        if (mode === 'hidden') fail('gh: Not Found (HTTP 404)');
        return { stdout: 'token=fixture-output\\n' + 'x'.repeat(16_000) };
      }
      assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
      assert.equal(args.length, 4);
      if (args[3] === 'user') {
        checkedIdentity = true;
        if (['keyring', 'expired', 'override', 'override-legacy', 'unconfigured', 'hidden-and-unauthorized'].includes(mode)) {
          if (mode === 'override') assert.equal(options.env.GH_TOKEN, 'fixture-output');
          if (mode === 'override-legacy') assert.equal(options.env.GITHUB_TOKEN, 'fixture-output');
          fail('gh: Bad credentials (HTTP 401)');
        }
        return { stdout: JSON.stringify({ login: 'test-user', unrelated: 'fixture-output' }) };
      }
      assert.equal(args[3], 'repos/owner/example');
      if (['hidden', 'hidden-and-unauthorized'].includes(mode)) fail('gh: Not Found (HTTP 404)');
      if (mode === 'scope') fail('gh: Resource not accessible by personal access token (HTTP 403)');
      return { stdout: JSON.stringify({ full_name: 'Owner/Example', default_branch: 'main', private: true, unrelated: 'fixture-output' }) };
    } });
    syncBuiltinESMExports();
  `;
  const read = (input: unknown, mode = "success", selected = project) => {
    const child = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock),
      ...commandArgs(selected, ["github-read"], input)], {
      env: { ...env, PATH: [project, tools, process.env.PATH].join(delimiter), GH_CONFIG_DIR: "gh-test-profile",
        GH_DEBUG: "api", GH_TOKEN: mode === "override" ? "fixture-output" : "",
        GITHUB_TOKEN: mode === "override-legacy" ? "fixture-output" : "",
        TASKBOARD_TEST_GITHUB: mode },
      input: JSON.stringify(input), encoding: "utf8", windowsHide: true,
    });
    assert.ok(child.stdout, child.stderr);
    assert.doesNotMatch(child.stdout, /fixture-output/);
    return JSON.parse(child.stdout);
  };
  assert.deepEqual(read({ view: "account" }).data, { login: "test-user" });
  assert.deepEqual(read({ view: "repository" }, "success", worktree).data,
    { repository: "Owner/Example", defaultBranch: "main", private: true });
  assert.equal(read({ view: "repository", endpoint: "user/emails" }).error.code, "INVALID_INPUT");
  const runId = 43816168554;
  const latest = read({ view: "run-failed-log", runId }, "success", worktree).data;
  assert.deepEqual(latest, { repository: "owner/example", runId, log: "x".repeat(16_000), nextBefore: 17 });
  assert.deepEqual(read({ view: "run-failed-log", runId, before: latest.nextBefore }).data,
    { repository: "owner/example", runId, log: "token=[redacted]\n" });
  assert.equal(read({ view: "run-failed-log", runId, repository: "other/repo" }).error.code, "INVALID_INPUT");
  assert.equal(read({ view: "run-failed-log", runId: "--help" }).error.code, "INVALID_INPUT");
  assert.equal(read({ view: "run-failed-log", runId }, "hidden").error.code, "GITHUB_RESOURCE_ACCESS");
  assert.equal(read({ view: "account" }, "keyring").error.code, "GITHUB_AUTH_STORAGE");
  assert.equal(read({ view: "account" }, "unconfigured").error.code, "GITHUB_AUTH_REQUIRED");
  assert.equal(read({ view: "account" }, "expired").error.code, "GITHUB_AUTH_REJECTED");
  assert.equal(read({ view: "account" }, "override").error.code, "GITHUB_AUTH_OVERRIDE");
  const legacy = read({ view: "account" }, "override-legacy");
  assert.equal(legacy.error.code, "GITHUB_AUTH_OVERRIDE");
  assert.match(legacy.error.message, /^GITHUB_TOKEN /);
  assert.equal(read({ view: "repository" }, "scope").error.code, "GITHUB_AUTH_SCOPE");
  assert.equal(read({ view: "repository" }, "hidden").error.code, "GITHUB_RESOURCE_ACCESS");
  assert.equal(read({ view: "repository" }, "hidden-and-unauthorized").error.code, "GITHUB_AUTH_REJECTED");
});

test("GitHub milestone deadline is pinned to origin and verified after writing", t => {
  const root = fixture(t, true);
  const tools = fixture(t);
  const executable = join(tools, process.platform === "win32" ? "gh.exe" : "gh");
  writeFileSync(executable, "");
  cli(root, ["init"]);
  git(root, "remote", "add", "origin", "git@github.com:Owner/Example.git");
  const mock = `
    import cp from 'node:child_process';
    import assert from 'node:assert/strict';
    import { syncBuiltinESMExports } from 'node:module';
    import { promisify } from 'node:util';
    const mode = process.env.TASKBOARD_TEST_MILESTONE;
    const milestone = { number: 1, title: 'Existing', state: 'closed', due_on: null };
    if (mode === 'same') milestone.due_on = '2026-11-20T00:00:00Z';
    const base = ['api', '--hostname', 'github.com'];
    const endpoint = 'repos/owner/example/milestones/1';
    let reads = 0;
    let writes = 0;
    cp.execFile = Object.assign(() => {}, { [promisify.custom]: async (cmd, args) => {
      assert.equal(cmd, ${JSON.stringify(executable)});
      assert.ok(!['invalid', 'wrong-origin'].includes(mode));
      if (args.includes('PATCH')) {
        assert.deepEqual(args, [...base, '--method', 'PATCH', '-f', 'due_on=2026-11-20T00:00:00Z', endpoint]);
        writes++;
        assert.equal(reads, 1);
        if (mode === 'denied') {
          throw Object.assign(new Error('fixture-only'), { stderr: 'gh: Resource not accessible by personal access token (HTTP 403)' });
        }
        if (mode !== 'unverified') milestone.due_on = '2026-11-20T00:00:00Z';
        return { stdout: '{}' };
      }
      assert.deepEqual(args, [...base, endpoint]);
      reads++;
      return { stdout: JSON.stringify(milestone) };
    } });
    process.on('exit', () => {
      if (mode === 'same') assert.deepEqual([reads, writes], [1, 0]);
      if (['success', 'unverified'].includes(mode)) assert.deepEqual([reads, writes], [2, 1]);
      if (mode === 'denied') assert.deepEqual([reads, writes], [1, 1]);
      if (['invalid', 'wrong-origin'].includes(mode)) assert.deepEqual([reads, writes], [0, 0]);
    });
    syncBuiltinESMExports();
  `;
  const input = { repository: "OWNER/Example", number: 1, dueDate: "2026-11-20" };
  const run = (mode: string, args = input) => {
    const result = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock),
      ...commandArgs(root, ["github-milestone-due"], args)], {
      env: { ...env, PATH: tools + delimiter + process.env.PATH, TASKBOARD_TEST_MILESTONE: mode },
      input: JSON.stringify(args), encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /fixture-only/);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(run("success").data, { repository: "owner/example", number: 1, title: "Existing", state: "closed",
    dueDate: "2026-11-20", url: "https://github.com/owner/example/milestone/1", changed: true });
  assert.equal(run("same").data.changed, false);
  assert.equal(run("unverified").error.code, "GITHUB_MILESTONE_VERIFY_FAILED");
  assert.equal(run("denied").error.code, "GITHUB_AUTH_SCOPE");
  assert.equal(run("wrong-origin", { ...input, repository: "Other/Example" }).error.code, "GITHUB_REMOTE_REQUIRED");
  assert.equal(run("invalid", { ...input, dueDate: "2026-02-29" }).error.code, "INVALID_INPUT");
});

test("GitHub milestone creation is retryable and both deadlines can be read separately", t => {
  const root = fixture(t, true);
  const tools = fixture(t);
  const executable = join(tools, process.platform === "win32" ? "gh.exe" : "gh");
  writeFileSync(executable, "");
  cli(root, ["init"]);
  git(root, "remote", "add", "origin", "git@github.com:Owner/Example.git");
  const state = join(tools, "milestones.json");
  writeFileSync(state, JSON.stringify([{ number: 1, title: "First", state: "open", due_on: "2026-11-20T00:00:00Z" }]));
  const mock = `
    import cp from 'node:child_process';
    import assert from 'node:assert/strict';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { promisify } from 'node:util';
    const mode = process.env.TASKBOARD_TEST_MILESTONE;
    const path = ${JSON.stringify(state)};
    const base = ['api', '--hostname', 'github.com'];
    const endpoint = 'repos/owner/example/milestones';
    cp.execFile = Object.assign(() => {}, { [promisify.custom]: async (cmd, args) => {
      assert.equal(cmd, ${JSON.stringify(executable)});
      assert.deepEqual(args.slice(0, 3), base);
      const milestones = JSON.parse(readFileSync(path, 'utf8'));
      if (args.includes('POST')) {
        assert.ok(mode === 'create' || mode === 'race');
        assert.deepEqual(args, [...base, '--method', 'POST', '-f', 'title=Next', '-f', 'due_on=2026-11-27T00:00:00Z', endpoint]);
        assert.ok(!milestones.some(row => row.title === 'Next'));
        const next = { number: 2, title: 'Next', state: 'open', due_on: '2026-11-27T00:00:00Z' };
        writeFileSync(path, JSON.stringify([...milestones, next]));
        if (mode === 'race') throw Object.assign(new Error('fixture-only'), { stderr: 'gh: Validation Failed (HTTP 422)' });
        return { stdout: JSON.stringify({ number: next.number }) };
      }
      if (args.includes('--paginate')) {
        assert.deepEqual(args, [...base, '--paginate', '--slurp', endpoint + '?state=all&per_page=100']);
        return { stdout: JSON.stringify([milestones]) };
      }
      assert.equal(args.length, 4);
      const selected = milestones.find(row => args[3] === endpoint + '/' + row.number);
      assert.ok(selected);
      return { stdout: JSON.stringify(selected) };
    } });
    syncBuiltinESMExports();
  `;
  const run = (command: string, args: unknown, mode = "read") => {
    const result = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock),
      ...commandArgs(root, [command], args)], {
      env: { ...env, PATH: tools + delimiter + process.env.PATH, TASKBOARD_TEST_MILESTONE: mode },
      input: JSON.stringify(args), encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /fixture-only/);
    return JSON.parse(result.stdout);
  };
  const input = { repository: "owner/example", title: "Next", dueDate: "2026-11-27" };
  const first = readFileSync(state, "utf8");
  const created = run("github-milestone-create", input, "create");
  assert.deepEqual(created.data, { repository: "owner/example", number: 2, title: "Next", state: "open",
    dueDate: "2026-11-27", url: "https://github.com/owner/example/milestone/2", created: true });
  assert.deepEqual(run("github-milestone-create", { ...input, dueDate: "2026-12-01" }).data,
    { ...created.data, created: false });
  assert.equal(run("github-read", { view: "milestone", number: 1 }).data.dueDate, "2026-11-20");
  assert.equal(run("github-read", { view: "milestone", number: 2 }).data.dueDate, "2026-11-27");
  assert.equal(run("github-milestone-create", { ...input, repository: "other/repo" }).error.code, "GITHUB_REMOTE_REQUIRED");
  writeFileSync(state, first);
  assert.deepEqual(run("github-milestone-create", input, "race").data, { ...created.data, created: false });
});

test("GitHub milestone edits and confirmed deletion use current remote and board state", async t => {
  const root = fixture(t, true);
  const tools = fixture(t);
  const executable = join(tools, process.platform === "win32" ? "gh.exe" : "gh");
  const state = join(tools, "milestone.json");
  const phase = join(tools, "deletion-phase.txt");
  writeFileSync(executable, "");
  writeFileSync(state, JSON.stringify({ number: 1, title: "First", description: null, state: "open", due_on: null }));
  cli(root, ["init"]);
  git(root, "remote", "add", "origin", "git@github.com:Owner/Example.git");
  const mock = `
    import cp from 'node:child_process';
    import assert from 'node:assert/strict';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { promisify } from 'node:util';
    const path = ${JSON.stringify(state)};
    const endpoint = 'repos/owner/example/milestones/1';
    const mode = process.env.TASKBOARD_TEST_MILESTONE;
    const fail = stderr => { throw Object.assign(new Error('fixture'), { stderr }); };
    cp.execFile = Object.assign(() => {}, { [promisify.custom]: async (cmd, args, options) => {
      assert.equal(cmd, ${JSON.stringify(executable)});
      assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
      if (args[3] === 'user') return { stdout: '{"login":"fixture"}' };
      assert.equal(args.at(-1), endpoint);
      const row = JSON.parse(readFileSync(path, 'utf8'));
      if (!row) fail('gh: Not Found (HTTP 404)');
      const deleting = args.includes('DELETE');
      if (mode === 'cancel-read' || mode === 'cancel-delete') {
        if (mode === 'cancel-read') assert.equal(deleting, false);
        if (deleting === (mode === 'cancel-delete')) {
          globalThis.cancelFixture();
          options.signal.throwIfAborted();
        }
      }
      if (mode === 'slow') {
        writeFileSync(${JSON.stringify(phase)}, deleting ? 'delete' : 'read');
        await new Promise(resolve => setTimeout(resolve, 17000));
      }
      if (args.includes('PATCH')) {
        assert.notEqual(mode, 'no-write');
        if (mode === 'denied') fail('gh: Resource not accessible by personal access token (HTTP 403)');
        for (let i = 5; i < args.length - 1; i += 2) {
          assert.equal(args[i], '-f');
          const split = args[i + 1].indexOf('=');
          row[args[i + 1].slice(0, split)] = args[i + 1].slice(split + 1);
        }
        if (mode !== 'unverified') writeFileSync(path, JSON.stringify(row));
      }
      if (args.includes('DELETE')) {
        assert.deepEqual(args.slice(3), ['--method', 'DELETE', '--include', endpoint]);
        assert.notEqual(mode, 'no-write');
        if (mode === 'denied') fail('gh: Resource not accessible by personal access token (HTTP 403)');
        if (mode === 'unverified') return { stdout: 'HTTP/2 200 OK' };
        writeFileSync(path, 'null');
        return { stdout: 'HTTP/2 204 No Content' };
      }
      return { stdout: JSON.stringify(row) };
    } });
    syncBuiltinESMExports();
  `;
  const target = { repository: "owner/example", number: 1 };
  const run = (command: string, args: object = target, mode = "no-write", id?: string) => {
    const result = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock),
      ...commandArgs(root, [command, ...(id ? [id] : [])], args)], {
      env: { ...env, PATH: tools + delimiter + process.env.PATH, TASKBOARD_TEST_MILESTONE: mode },
      input: JSON.stringify(args), encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  };
  const update = "github-milestone-update";
  const remove = "github-milestone-delete";
  const deletionArgs = (input: object) => ["--disable-warning=ExperimentalWarning",
    "--import", "data:text/javascript," + encodeURIComponent(mock), "--input-type=module", "--eval", `
      import { deleteGitHubMilestone } from ${JSON.stringify(new URL("../src/cli/repository.ts", import.meta.url).href)};
      import { locateBoard } from ${JSON.stringify(new URL("../src/cli/storage.ts", import.meta.url).href)};
      const cancel = new AbortController();
      globalThis.cancelFixture = () => cancel.abort();
      try {
        const data = await deleteGitHubMilestone(locateBoard(${JSON.stringify(root)}), ${JSON.stringify(input)}, cancel.signal);
        process.stdout.write(JSON.stringify({ data }));
      } catch (error) {
        process.stdout.write(JSON.stringify({ error: { code: error.name === 'AbortError' ? error.name : error.code } }));
      }
    `];
  const runDeletion = (input: object = target, mode = "no-write") => {
    const result = spawnSync(process.execPath, deletionArgs(input), {
      env: { ...env, PATH: tools + delimiter + process.env.PATH, TASKBOARD_TEST_MILESTONE: mode },
      encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  };
  const changed = { ...target, title: "Renamed", description: "  Release notes\nLine 2", state: "closed" };
  assert.equal(run(update, changed, "unverified").error.code, "GITHUB_MILESTONE_VERIFY_FAILED");
  assert.equal(run(update, changed, "denied").error.code, "GITHUB_AUTH_SCOPE");
  assert.equal(run(update, { ...target, repository: "other/repo" }).error.code, "GITHUB_REMOTE_REQUIRED");
  assert.equal(run(update, target).error.code, "INVALID_INPUT");
  const beforeEdit = runDeletion().data.token;
  const result = run(update, changed, "success").data;
  assert.deepEqual({ ...result, dueDate: undefined, url: undefined }, { ...changed, changed: true, dueDate: undefined, url: undefined });
  assert.equal(run(update, changed).data.changed, false);
  assert.equal(runDeletion({ ...target, token: beforeEdit }).error.code, "GITHUB_MILESTONE_STALE");
  const reopened = run(update, { ...target, state: "open", description: "" }, "success").data;
  assert.equal(reopened.title, "Renamed");
  assert.equal(reopened.state, "open");
  assert.equal(reopened.description, "");
  assert.equal(run("github-read", { view: "milestone", number: 1 }).data.state, "open");

  const unlinked = runDeletion().data;
  assert.equal(unlinked.deleted, false);
  const active = cli(root, ["create"], { title: "Linked card" });
  const archived = cli(root, ["create"], { title: "Archived card" });
  for (const task of [active, archived]) {
    assert.equal(run("milestone", { revision: task.revision, milestone: target }, "no-write", task.id).ok, true);
  }
  cli(root, ["cancel", archived.id], { reason: "Archive fixture" });
  cli(root, ["settings"], { archiveAfterDays: 0 });
  cli(root, ["archive", "sweep"]);
  assert.equal(runDeletion({ ...target, token: unlinked.token }).error.code, "GITHUB_MILESTONE_STALE");
  assert.equal(run(remove, { ...target, repository: "other/repo" }).error.code, "GITHUB_REMOTE_REQUIRED");
  const linked = runDeletion().data;
  assert.deepEqual(linked.linkedCards.map((card: { id: string; archived: boolean }) => [card.id, card.archived]),
    [[active.id, false], [archived.id, true]]);
  assert.deepEqual(run(remove).data, { milestone: linked.milestone, linkedCards: linked.linkedCards, deleted: false });
  assert.equal(runDeletion({ ...target, token: linked.token }).error.code, "GITHUB_MILESTONE_LINKED");
  assert.equal(runDeletion({ ...target, token: linked.token, keepLinks: true }).error.code, "GITHUB_MILESTONE_STALE");
  const keepLinks = { ...target, keepLinks: true };
  const approved = { ...keepLinks, token: runDeletion(keepLinks).data.token };
  // Even the valid internal token cannot turn the public command into a write.
  assert.equal(run(remove, { ...target, token: approved.token }).error.code, "INVALID_INPUT");
  assert.equal(run(remove, keepLinks).error.code, "INVALID_INPUT");
  assert.equal(run(remove, approved).error.code, "INVALID_INPUT");
  assert.equal(runDeletion(approved, "denied").error.code, "GITHUB_AUTH_SCOPE");
  assert.equal(runDeletion(approved, "unverified").error.code, "GITHUB_MILESTONE_DELETE_FAILED");
  for (const [mode, expected] of [["cancel-read", "AbortError"], ["cancel-delete", "GITHUB_MILESTONE_DELETE_FAILED"]]) {
    assert.equal(runDeletion(approved, mode).error.code, expected);
    assert.equal(run(remove).data.deleted, false);
  }
  const child = spawn(process.execPath, deletionArgs(approved), {
    env: { ...env, PATH: tools + delimiter + process.env.PATH, TASKBOARD_TEST_MILESTONE: "slow" }, windowsHide: true,
  });
  const closed = once(child, "close");
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stderr.resume();
  child.stdin.end();
  try {
    for (const expected of ["read", "delete"]) {
      const deadline = Date.now() + 25_000;
      while (!existsSync(phase) || readFileSync(phase, "utf8") !== expected) {
        assert.ok(child.exitCode === null && Date.now() < deadline, output);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const other = cli(root, ["create"], { title: "Concurrent board write" });
      cli(root, ["milestone", other.id], { revision: other.revision, milestone: null }, "BOARD_BUSY");
      assert.equal(readFileSync(phase, "utf8"), expected);
      assert.equal(child.exitCode, null);
    }
    assert.deepEqual(await closed, [0, null], output);
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
  }
  assert.deepEqual(JSON.parse(output).data,
    { ...target, state: "deleted", deleted: true, linkedCards: linked.linkedCards });
  assert.equal(runDeletion(approved).error.code, "GITHUB_RESOURCE_ACCESS");
  assert.equal(cli(root, ["show", active.id]).milestone.number, 1);
  assert.equal(cli(root, ["list"]).archived[0].milestone.number, 1);
});

test("new boards use provider presets and one slot per role", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const codex = cli(root, ["settings"]);
  assert.deepEqual(codex.taskLimits, { executor: 1, reviewer: 1 });
  for (const role of ["manager", "executor", "reviewer"]) {
    assert.deepEqual(codex[role], { provider: "codex", model: "gpt-6.2-sol", effort: "medium" });
  }
  const kimiRoot = fixture(t, true);
  cli(kimiRoot, ["init"], { provider: "kimi" });
  const kimi = cli(kimiRoot, ["settings"]);
  assert.deepEqual(kimi.taskLimits, { executor: 1, reviewer: 1 });
  for (const role of ["manager", "executor", "reviewer"]) {
    assert.deepEqual(kimi[role], { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" });
  }
});

test("per-card agent assignments override board defaults and survive launch", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const task = cli(root, ["create"], {
    title: "Documentation",
    criteria: ["Verified"],
    agents: {
      manager: { provider: "codex", model: "manager-model", effort: "medium" },
      executor: { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" },
    },
  });
  cli(root, ["update", task.id], {
    revision: task.revision,
    agents: { manager: null, reviewer: { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "max" } },
  });
  const updated = cli(root, ["show", task.id]);
  assert.equal(updated.agents.manager, undefined);
  assert.deepEqual(updated.agents.executor, { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" });
  assert.deepEqual(updated.agents.reviewer, { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "max" });
  const settings = cli(root, ["settings"]);
  assert.equal(taskAgentSettings(updated, "manager", settings)?.model, settings.manager.model);
  assert.equal(taskAgentSettings(updated, "reviewer", settings)?.model, "kimi-code/k3.1-pro");
  cli(root, ["update", task.id], { revision: updated.revision, agents: { executor: { provider: "other", model: "x", effort: "high" } } }, "INVALID_INPUT");
  approveFixture(root, ["approve", task.id]);
  const started = cli(root, ["start", task.id, "--compact"], { launchDetails: true });
  assert.deepEqual(started.task.execution, updated.agents.executor);
});

test("manager assigns matching cards by tag without changing the others", async t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const documentation = cli(root, ["create"], { title: "Guide", criteria: ["Verified"], tags: ["documentation"] });
  const other = cli(root, ["create"], { title: "Feature", criteria: ["Verified"], tags: ["feature"] });
  const signal = new AbortController().signal;
  const act = boardActions(root, [], [], signal, async () => assert.fail("Unexpected launch"),
    () => undefined, () => false, () => () => {}, async () => false, undefined, () => signal);
  const result = await act("task_assign_agents", {
    tags: ["documentation"],
    agents: { executor: { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" } },
  });
  assert.equal(result.ok, true);
  assert.deepEqual((result.data as { updated: string[] }).updated, [documentation.id]);
  assert.deepEqual(cli(root, ["show", documentation.id]).agents.executor,
    { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" });
  assert.equal(cli(root, ["show", other.id]).agents, undefined);
});

test("write plans follow the effective working directory when returning to Git", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const path = "src/cli/model.ts";
  const files = [{ path, area: "commands" }];
  const peer = cli(root, ["create"], { title: "Peer", writePlan: { files } });
  const draft = cli(root, ["create"], { title: "Move", writePlan: { files } });
  const show = (id: string) => cli(root, ["show", id, "--compact"]);
  const update = (fields: object) => cli(root, ["update", draft.id], fields);
  const shared = update({ workingDirectory: root });
  assert.deepEqual(shared.writePlan, { files });
  assert.equal(show(peer.id).writeWarnings, undefined);
  assert.equal(show(draft.id).writeWarnings, undefined);

  const restored = update({ workingDirectory: null });
  assert.deepEqual(restored.writePlan, { target: "refs/heads/main", files });
  assert.deepEqual(show(peer.id).writeWarnings, [{ id: draft.id, ...files[0] }]);
  assert.deepEqual(show(draft.id).writeWarnings, [{ id: peer.id, ...files[0] }]);

  update({ workingDirectory: root });
  const changed = [{ path, area: "options" }];
  assert.deepEqual(update({ writePlan: { files: changed } }).writePlan, { files: changed });
  cli(root, ["update", draft.id], { writePlan: { files, target: "other" } }, "INVALID_INPUT");
  update({ workingDirectory: null, writePlan: { files: changed, target: "other" } });
  assert.equal(show(peer.id).writeWarnings, undefined);
  assert.equal(update({ workingDirectory: null }).writePlan.target, "refs/heads/other");
  update({ workingDirectory: root });
  const current = update({ workingDirectory: null });
  assert.deepEqual(current.writePlan, { target: "refs/heads/main", files: changed });
  assert.deepEqual(show(peer.id).writeWarnings, [{ id: draft.id, ...changed[0] }]);
  update({ workingDirectory: root });
  assert.equal(update({ workingDirectory: null, writePlan: null }).writePlan, undefined);
  assert.equal(show(peer.id).writeWarnings, undefined);
  assert.equal(update({ workingDirectory: null }).writePlan, undefined);
});

test("write plans warn across active Git tasks without blocking separate functions", t => {
  const root = fixture(t, true);
  const unrelated = fixture(t, true);
  for (const project of [root, unrelated]) {
    cli(project, ["init"]);
  }
  cli(root, ["settings"], { reviewMode: "human" });
  const path = "src/cli/model.ts";
  const writePlan = { files: [{ path, area: "parse" }] };
  const fields = { criteria: ["Verified"], writePlan };
  const old = cli(root, ["create"], { title: "Read source and generate report" });
  const source = cli(root, ["create"], { ...fields, title: "Parse" });
  const show = () => cli(root, ["show", source.id, "--compact"]);
  cli(unrelated, ["create"], { ...fields, title: "Separate project" });
  cli(root, ["create"], { title: "Other branch", writePlan: { ...writePlan, target: "next" } });
  assert.equal(show().writeWarnings, undefined);
  const peer = cli(root, ["create"], {
    title: "Print", criteria: ["Verified"],
    writePlan: { target: "refs/heads/main", files: [{ path: "src\\cli\\model.ts", area: "print" }] },
  });
  assert.deepEqual(show().writeWarnings, [{ id: peer.id, path, area: "print" }]);
  assert.equal(show().dependencies, undefined);
  const saved = cli(root, ["show", old.id]);
  assert.equal(saved.revision, old.revision);
  assert.equal(Object.hasOwn(saved, "writePlan"), false);
  for (const invalid of ["../file", "D:\\file", "/file", "a//b", "a/./b", "a\u0000b", "a\\..\\b"]) {
    cli(root, ["update", peer.id], {
      revision: peer.revision, writePlan: { files: [{ path: invalid }] },
    }, "INVALID_INPUT");
  }
  for (const target of [" main", "main ", "main\u0000"]) {
    cli(root, ["update", peer.id], {
      revision: peer.revision, writePlan: { ...writePlan, target },
    }, "INVALID_INPUT");
  }
  const commands = { files: [{ path: "src/desktop/board-actions.ts", area: "commands" }] };
  const changed = cli(root, ["update", peer.id], { revision: peer.revision, writePlan: commands });
  assert.equal(show().writeWarnings, undefined);
  cli(root, ["update", source.id], { revision: source.revision, writePlan: commands });
  assert.deepEqual(show().writeWarnings, [{ id: peer.id, ...commands.files[0] }]);
  const cleared = cli(root, ["update", peer.id], { revision: changed.revision, writePlan: null });
  assert.equal(show().writeWarnings, undefined);
  cli(root, ["update", peer.id], { revision: cleared.revision, writePlan });
  cli(root, ["update", source.id], { writePlan: { files: [{ path, area: "print" }] } });
  for (const task of [source, peer]) {
    approveFixture(root, ["approve", task.id]);
    cli(root, ["start", task.id]);
  }
  assert.deepEqual(show().writeWarnings, [{ id: peer.id, ...writePlan.files[0] }]);
  const preview = cli(root, ["preview", peer.id]);
  cli(root, ["submit", peer.id], { token: preview.token, noChanges: true, summary: "Checked", checks: ["Checked"] });
  assert.deepEqual(show().writeWarnings, [{ id: peer.id, ...writePlan.files[0] }]);
  const review = cli(root, ["review", peer.id]);
  cli(root, ["accept", peer.id], { revision: review.revision, targetHead: review.targetHead, message: review.message });
  assert.equal(show().writeWarnings, undefined);
});

test("planned writes serialize racing starts and leave a manual request ready until cancellation", async t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const files = [{ path: "visual/mod.rs", area: "commands" }];
  const ids = ["First", "Second"].map(title => {
    const { id } = cli(root, ["create"], { title, criteria: ["Verified"], writePlan: { files } });
    approveFixture(root, ["approve", id]);
    return id;
  });
  const results = await Promise.all(ids.map(async id => {
    const processHandle = spawn(process.execPath, commandArgs(root, ["start", id]), { env, windowsHide: true });
    let output = "";
    processHandle.stdout.on("data", data => {
      output += data;
    });
    await once(processHandle, "close");
    return JSON.parse(output);
  }));
  assert.equal(results.filter(result => result.ok).length, 1, JSON.stringify(results));
  const winner = results.find(result => result.ok).data.task;
  const loser = ids.find(id => id !== winner.id);
  assert.ok(loser);
  assert.equal(results.find(result => !result.ok).error.code, "WRITE_AREA_BUSY");
  const pending = cli(root, ["start", loser, "--compact"], { actor: "manager", launchDetails: true, queueExecutor: true });
  assert.equal(pending.queued, true);
  assert.equal(pending.task.status, "ready");
  const waiting = cli(root, ["show", loser]);
  assert.equal(waiting.git, undefined);
  assert.equal(waiting.launchRequested, true);
  assert.deepEqual(runtimeEntries(root), []);
  cli(root, ["cancel", winner.id], { actor: "user", revision: winner.revision, reason: "Withdrawn" });
  const released = cli(root, ["start", loser]).task;
  assert.equal(released.status, "in_progress");
  assert.equal(released.launchRequested, undefined);
});

test("planned writes keep the selected target and manual continuation across plan edits", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const files = [{ path: "visual/render.rs", area: "commands" }];
  const create = (title: string) => {
    const { id } = cli(root, ["create"], { title, criteria: ["Verified"], writePlan: { files } });
    approveFixture(root, ["approve", id]);
    return id;
  };
  const first = create("First");
  const second = create("Second");
  git(root, "switch", "-c", "other");
  const owner = cli(root, ["start", first]);
  assert.equal(owner.task.git.target, "refs/heads/main");
  cli(root, ["start", second], undefined, "WRITE_AREA_BUSY");
  const override = cli(root, ["start", second], { target: "other" });
  assert.equal(override.task.git.target, "refs/heads/other");
  const third = create("Third");
  cli(root, ["update", third], { writePlan: null });
  const { worktree } = cli(root, ["start", third]);
  for (const thread of [undefined, randomUUID()]) {
    const task = cli(root, ["update", third], { codexThreadId: thread, writePlan: { files } });
    const request = cli(root, ["start", third, "--compact"], {
      actor: "manager", revision: task.revision, launchDetails: true,
    });
    assert.equal(request.queued, true);
    const changed = cli(root, ["update", third], { writePlan: { files: [{ ...files[0], area: "help" }] } });
    const entry = runtimeEntries(root).find(item => matchesQueuedExecutor(item, changed));
    assert.ok(entry?.manualStart);
    assert.equal(entry.restart?.threadId, thread);
    assert.equal(entry.restart?.cwd ?? entry.earlyLaunch?.cwd, worktree);
    const resumed = cli(root, ["start", third, "--compact"], {
      actor: "agent", revision: changed.revision, queuedExecutor: true, launchDetails: true,
    });
    assert.equal(resumed.worktree, worktree);
    assert.equal(resumed.task.codexThreadId, thread);
    assert.ok(deferExecutor(root, third, undefined, entry.revision));

    // A slot can be unavailable before either executor declares the overlap.
    cli(root, ["start", third, "--compact"], {
      actor: "user", revision: resumed.task.revision, queueExecutor: true, launchDetails: true,
    });
    const overlap = cli(root, ["update", third], { writePlan: { files } });
    const waiting = runtimeEntries(root).find(item => matchesQueuedExecutor(item, overlap));
    assert.ok(waiting?.manualStart);
    assert.equal(waiting.restart?.threadId, thread);
    assert.equal(waiting.restart?.cwd ?? waiting.earlyLaunch?.cwd, worktree);
    const dispatch = (revision: number) => ({ actor: "agent", revision, queuedExecutor: true, launchDetails: true });
    cli(root, ["start", third, "--compact"], dispatch(overlap.revision), "WRITE_AREA_BUSY");
    const cleared = cli(root, ["update", third], { writePlan: null });
    const continued = cli(root, ["start", third, "--compact"], dispatch(cleared.revision));
    assert.equal(continued.worktree, worktree);
    assert.equal(continued.task.codexThreadId, thread);
    assert.ok(deferExecutor(root, third, undefined, waiting.revision));
  }
});

test("planned writes keep dirty work through late overlap, review return and integration", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  const files = ["visual/mod.rs", "visual/render.rs"].map(path => ({ path, area: "commands" }));
  const start = (title: string, area: string) => {
    const writePlan = { files: files.map(file => ({ ...file, area })) };
    const { id } = cli(root, ["create"], { title, criteria: ["Verified"], writePlan });
    approveFixture(root, ["approve", id]);
    return cli(root, ["start", id]);
  };
  const first = start("First", "commands");
  const second = start("Second", "help");
  const id = first.task.id;
  const other = second.task.id;
  const original = git(second.worktree, "rev-parse", "HEAD");
  for (const { worktree } of [first, second]) {
    mkdirSync(join(worktree, "visual"));
    writeFileSync(join(worktree, files[0].path), worktree === first.worktree ? "accepted" : "local");
  }
  cli(root, ["update", other], { writePlan: { files }, priority: "urgent" });
  assert.deepEqual(cli(root, ["show", other]).writeWarnings, files.map(file => ({ id, ...file })));
  const wait = () => cli(root, ["start", other], undefined, "WRITE_AREA_BUSY");
  wait();
  assert.equal(cli(root, ["start", id]).worktree, first.worktree);
  const submit = () => {
    const { token } = cli(first.worktree, ["preview", id]);
    return cli(first.worktree, ["submit", id], { token, message: "feat: register commands",
      summary: "Registered", checks: ["Verified"] });
  };
  submit();
  wait();
  const review = () => cli(root, ["review", id]);
  cli(root, ["request-changes", id], { revision: review().revision, reason: "Complete commands", actor: "user" });
  wait();
  cli(root, ["start", id]);
  writeFileSync(join(first.worktree, files[1].path), "registered");
  submit();
  const { revision, targetHead, message } = review();
  cli(root, ["accept", id], { revision, targetHead, message });
  const accepted = git(root, "rev-parse", "HEAD");
  git(root, "branch", "-m", "temporarily-renamed");
  cli(root, ["start", other], undefined, "GIT_FAILED");
  assert.equal(readFileSync(join(second.worktree, files[0].path), "utf8"), "local");
  git(root, "branch", "-m", "main");
  const resumed = cli(root, ["start", other, "--compact"], { launchDetails: true });
  assert.equal(resumed.worktree, second.worktree);
  assert.ok(resumed.task.feedback.includes(accepted));
  assert.ok(resumed.task.feedback.includes("visual/render.rs"));
  assert.equal(git(second.worktree, "rev-parse", "HEAD"), original);
  assert.equal(readFileSync(join(second.worktree, files[0].path), "utf8"), "local");
});

test("dependencies prevent worktree creation until every dependency is completed", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  const fields = { criteria: ["Verified"] };
  const first = cli(root, ["create"], { ...fields, title: "First" });
  const second = cli(root, ["create"], { ...fields, title: "Second" });
  const task = cli(root, ["create"], {
    ...fields, title: "Dependent", dependencies: [first.id, second.id],
    execution: { model: "test-model", effort: "high" },
  });
  cli(root, ["update", first.id], { dependencies: [task.id] }, "DEPENDENCY_CYCLE");
  cli(root, ["update", task.id], { dependencies: ["T-9999"] }, "TASK_NOT_FOUND");
  approveFixture(root, ["approve", task.id]);
  const manual = cli(root, ["block", task.id], {
    allowUnstarted: true, actor: "manager", reason: "Waiting for acceptance", condition: "Accept the prerequisites",
  });
  const unblock = { actor: "manager", revision: manual.revision, reason: "Track the prerequisites on the board" };
  cli(root, ["unblock", task.id], { ...unblock, dependencies: [task.id] }, "DEPENDENCY_CYCLE");
  assert.deepEqual(cli(root, ["show", task.id]).blocked, manual.blocked);
  const waiting = cli(root, ["unblock", task.id], { ...unblock, dependencies: [first.id, second.id] });
  assert.equal(waiting.status, "ready");
  assert.equal(waiting.blocked, undefined);
  const blocked = () => cli(root, ["start", task.id], undefined, "DEPENDENCIES_INCOMPLETE").details.dependencies;
  assert.deepEqual(blocked(), [first.id, second.id]);
  const summary = cli(root, ["list", "--compact"]).tasks.find((entry: { id: string }) => entry.id === task.id);
  assert.deepEqual(summary.unfinishedDependencies, [first.id, second.id]);
  assert.equal(cli(root, ["show", task.id]).status, "ready");
  assert.ok(!existsSync(join(root, ".worktrees", task.id)));

  function complete(dependency: string, file: string) {
    approveFixture(root, ["approve", dependency]);
    const { worktree } = cli(root, ["start", dependency]);
    writeFileSync(join(worktree, file), "dependency\n");
    const preview = cli(root, ["preview", dependency]);
    cli(root, ["submit", dependency], { token: preview.token, message: "feat: complete dependency", summary: "Complete", checks: ["Checked"] });
    const review = cli(root, ["review", dependency]);
    cli(root, ["accept", dependency], { revision: review.revision, targetHead: review.targetHead, message: review.message });
  }
  complete(first.id, "first.txt");
  assert.deepEqual(blocked(), [second.id]);
  cli(root, ["settings"], { archiveAfterDays: 0 });
  cli(root, ["archive", "sweep"]);
  assert.deepEqual(blocked(), [second.id]);
  complete(second.id, "second.txt");
  assert.deepEqual(cli(root, ["show", task.id]).unfinishedDependencies, []);
  const started = cli(root, ["start", task.id]);
  assert.equal(started.task.status, "in_progress");
  assert.deepEqual(started.task.execution, { model: "test-model", effort: "high" });
  assert.ok(existsSync(started.worktree));

  const third = cli(root, ["create"], { ...fields, title: "Discovered prerequisite" });
  const pause = { revision: started.task.revision, reason: "Wait for the new prerequisite" };
  cli(root, ["pause", task.id], { ...pause, dependencies: [task.id] }, "DEPENDENCY_CYCLE");
  assert.equal(cli(root, ["show", task.id]).status, "in_progress");
  const paused = cli(root, ["pause", task.id], { ...pause, dependencies: [first.id, third.id] });
  assert.equal(paused.status, "ready");
  assert.equal(paused.blocked, undefined);
  assert.deepEqual(paused.dependencies, [first.id, second.id, third.id]);
  assert.deepEqual(blocked(), [third.id]);
  complete(third.id, "third.txt");
  assert.equal(cli(root, ["start", task.id]).worktree, started.worktree);
});

test("cancelled dependencies keep an existing-directory task ready and unavailable, including after archival", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const dependency = cli(root, ["create"], { title: "Cancelled prerequisite", criteria: ["Verified"] });
  cli(root, ["cancel", dependency.id], { reason: "No longer planned" });
  const task = cli(root, ["create"], {
    title: "Waiting task", criteria: ["Verified"], workingDirectory: root, dependencies: [dependency.id],
  });
  const ready = approveFixture(root, ["approve", task.id]);
  for (const archived of [false, true]) {
    if (archived) {
      cli(root, ["settings"], { archiveAfterDays: 0 });
      cli(root, ["archive", "sweep"]);
    }
    for (const input of [undefined, { revision: ready.revision }]) {
      const error = cli(root, ["start", task.id], input, "DEPENDENCIES_INCOMPLETE");
      assert.deepEqual(error.details.dependencies, [dependency.id]);
    }
    const current = cli(root, ["show", task.id]);
    assert.equal(current.status, "ready");
    assert.equal(current.revision, ready.revision);
    assert.equal(current.blocked, undefined);
    assert.deepEqual(current.unfinishedDependencies, [dependency.id]);
  }
});

test("manual start respects the next scheduled time for both worktrees and existing directories", t => {
  for (const existingDirectory of [false, true]) {
    const root = fixture(t, true);
    cli(root, ["init"]);
    const task = cli(root, ["create"], {
      title: "Scheduled task", criteria: ["Verified"], schedule: { everyMinutes: 60 },
      ...(existingDirectory ? { workingDirectory: root } : {}),
    });
    let ready = approveFixture(root, ["approve", task.id]);
    cli(root, ["start", task.id], { revision: ready.revision }, "INVALID_TRANSITION");
    assert.equal(cli(root, ["show", task.id]).status, "ready");
    assert.ok(!existsSync(join(root, ".worktrees", task.id)));

    const blocked = cli(root, ["block", task.id], {
      reason: "Previous launch error", condition: "Retry after the scheduled time",
      allowUnstarted: true, retryExecutor: true,
    });
    cli(root, ["start", task.id], {
      revision: blocked.revision, actor: "user", queueExecutor: true, retryExecutor: true,
    }, "INVALID_TRANSITION");
    assert.equal(cli(root, ["show", task.id]).status, "blocked");
    assert.ok(!existsSync(join(root, ".worktrees", task.id)));
    ready = cli(root, ["unblock", task.id], { reason: "Resume the schedule" });
    ready.schedule.nextAt = "2000-01-01T00:00:00.000Z";
    writeFileSync(join(root, ".tasks", "tasks", task.id + ".json"), JSON.stringify(ready));
    const started = cli(root, ["start", task.id], { revision: ready.revision });
    assert.equal(started.task.status, "in_progress");
    const continued = cli(root, ["start", task.id]);
    assert.equal(continued.task.revision, started.task.revision);
    assert.equal(continued.worktree ?? continued.cwd, started.worktree ?? started.cwd);
  }
});

test("automatic settings and task deadlines survive CLI restarts and guard start and acceptance", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { autoMode: "true" }, "INVALID_INPUT");
  const task = cli(root, ["create"], { title: "External result", criteria: ["Verified"], workingDirectory: root, dueDate: "2026-11-20" });
  assert.equal(cli(root, ["list", "--compact"]).tasks[0].dueDate, "2026-11-20");
  for (const dueDate of ["2026-02-30", "tomorrow", 123]) cli(root, ["update", task.id], { dueDate }, "INVALID_INPUT");
  cli(root, ["update", task.id], { dueDate: null });
  assert.equal(cli(root, ["show", task.id]).dueDate, undefined);
  cli(root, ["update", task.id], { dueDate: "2028-02-29" });
  const ready = approveFixture(root, ["approve", task.id]);
  cli(root, ["start", task.id], { revision: ready.revision, autoMode: true }, "AUTO_MODE_DISABLED");
  cli(root, ["settings"], { autoMode: true, reviewMode: "human" });
  assert.equal(cli(root, ["settings"]).autoMode, true);
  cli(root, ["start", task.id], { revision: ready.revision, autoMode: true });
  const preview = cli(root, ["preview", task.id]);
  const submitted = cli(root, ["submit", task.id], { token: preview.token, noChanges: true, summary: "Verified external result", checks: ["Checked"] });
  const input = { revision: submitted.revision, targetHead: null, actor: "manager", reviewMode: "reviewer", autoMode: true };
  cli(root, ["accept", task.id], input, "AUTO_REVIEW_DISABLED");
  cli(root, ["settings"], { reviewMode: "reviewer" });
  cli(root, ["accept", task.id], input, "REVIEW_REQUIRED");
  cli(root, ["review-approve", task.id], { revision: submitted.revision, targetHead: null, summary: "Verified", evidence: ["External result checked"] });
  cli(root, ["settings"], { autoMode: false });
  cli(root, ["accept", task.id], input, "AUTO_MODE_DISABLED");
  assert.equal(cli(root, ["show", task.id]).status, "review");
  cli(root, ["settings"], { autoMode: true });
  assert.equal(cli(root, ["accept", task.id], input).status, "done");
});

for (const scenario of ["approved", "advanced", "conflict"] as const) {
  test("repair target recheck keeps only matching approval: " + scenario, async t => {
    const root = fixture(t, true);
    const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), "task\n"));
    const { id } = task;
    const dependent = cli(root, ["create"], { title: "After merge", criteria: ["Ready"], dependencies: [id] });
    approveFixture(root, ["approve", dependent.id]);
    const { reviewModeVersion } = cli(root, ["settings"], { reviewMode: "reviewer", autoMode: true });
    writeFileSync(join(root, "source.txt"), "A\n");
    git(root, "commit", "-am", "fix: update source");
    const a = git(root, "rev-parse", "HEAD");
    // Resume the persisted queue with one attempt already spent on A.
    const queued = onBoard(locateBoard(root), store => store.save(record({
      ...store.card(id),
      acceptanceRepair: { actor: "manager", phase: "queued", attempts: 1, targetHead: a, message: "fix: integrate" },
    }, "acceptance-requested", "manager")));
    cli(root, ["start", id], { revision: queued.revision, resolveConflicts: true });
    assert.throws(() => git(worktree, "merge", "--no-edit", a));
    writeFileSync(join(worktree, "source.txt"), "combined\n");
    git(worktree, "add", "source.txt");
    git(worktree, "commit", "-m", "fix: combine versions\n\nTask: " + id);
    const preview = cli(worktree, ["preview", id]);
    const repaired = cli(worktree, ["submit", id], {
      token: preview.token, message: preview.commitMessage, summary: "Combined", checks: ["Checked source"],
    });
    assert.equal(repaired.acceptanceRepair.attempts, 2);
    const submitted = repaired.git.submission.sha;
    const advance = (label: string) => {
      const file = scenario === "conflict" ? "source.txt" : "notes.md";
      writeFileSync(join(root, file), label + "\n");
      git(root, "add", file);
      git(root, "commit", "-m", "fix: advance to " + label);
      return git(root, "rev-parse", "HEAD");
    };
    const b = advance("B");
    const approval = {
      revision: repaired.revision, targetHead: b, reviewModeVersion, summary: "Verified", evidence: ["Checked B"],
    };
    cli(root, ["review-approve", id], approval);
    const accept = (revision: number, targetHead: string, recheck = false) => cli(root, ["accept", id], {
      revision, targetHead, recheckRepair: recheck, continueRepair: !recheck,
    });
    const waiting = accept(repaired.revision, b);
    assert.equal(waiting.acceptanceRepair.waitingTarget.head, b);
    assert.deepEqual(waiting.history.at(-1).repairTarget, {
      submitted, previousHead: a, targetHead: b, result: "waiting",
    });
    assert.equal(currentReviewApproval(waiting)?.reviewApproval?.targetHead, b);
    assert.equal(accept(waiting.revision, b, true).revision, waiting.revision);
    const finishWait = (revision: number, head: string) => {
      onBoard(locateBoard(root), store => {
        const saved = store.card(id);
        saved.acceptanceRepair!.waitingTarget!.notBefore = 0;
        store.save(saved);
      });
      return accept(revision, head, true);
    };
    const checked = finishWait(waiting.revision, b);
    assert.deepEqual(checked.history.at(-1).repairTarget, {
      submitted, previousHead: b, targetHead: b, result: scenario === "conflict" ? "conflict" : "checked",
    });
    assert.equal(checked.acceptanceRepair.targetHead, b);
    assert.equal(checked.acceptanceRepair.attempts, 0);
    if (scenario === "conflict") {
      assert.equal(currentReviewApproval(checked), undefined);
      assert.equal(checked.acceptanceRepair.phase, "queued");
      const run = cli(root, ["start", id], { revision: checked.revision, resolveConflicts: true });
      assert.equal(run.task.acceptanceRepair.phase, "running");
      return;
    }
    assert.equal(checked.acceptanceRepair.phase, "checking");
    const review = cli(root, ["review", id, "--compact"]);
    assert.equal(review.reviewerApproval?.targetHead, b);
    assert.equal(review.submitted, submitted);
    assert.equal(cli(root, ["list", "--compact"]).tasks.find((item: Task) => item.id === id).reviewApproved, true);
    if (scenario === "advanced") {
      const c = advance("C");
      const next = accept(checked.revision, c, true);
      const stale = finishWait(next.revision, c);
      cli(root, ["accept", id], { revision: stale.revision, targetHead: c, continueRepair: true }, "REVIEW_REQUIRED");
      assert.equal(git(root, "rev-parse", "HEAD"), c);
      return;
    }
    const older = structuredClone(checked);
    older.history.find((event: TaskEvent) => event.reviewApproval).reviewApproval.targetHead = a;
    assert.equal(currentReviewApproval(older), undefined);
    const changed = structuredClone(checked);
    changed.git.submission.sha = task.git.submission.sha;
    assert.equal(currentReviewApproval(changed), undefined);
    assert.equal(currentReviewApproval(record({ ...checked, criteria: ["New requirement"] }, "update", "user")), undefined);
    assert.equal(currentReviewApproval(checked, { reviewModeVersion: (reviewModeVersion ?? 0) + 1 }), undefined);
    cli(root, ["review-approve", id], { ...approval, revision: checked.revision });
    assert.deepEqual(cli(root, ["show", dependent.id]).unfinishedDependencies, [id]);
    const race = async () => {
      const input = { revision: checked.revision, targetHead: b, continueRepair: true };
      const child = spawn(process.execPath, commandArgs(root, ["accept", id], input), { env, windowsHide: true });
      let output = "";
      child.stdout.on("data", chunk => {
        output += chunk;
      });
      child.stdin.end(JSON.stringify(input));
      await once(child, "close");
      return JSON.parse(output);
    };
    const results = await Promise.all([race(), race()]);
    assert.ok(results.some(result => result.data?.status === "done"), JSON.stringify(results));
    const done = cli(root, ["show", id]);
    for (const action of ["review-approve", "resolve-conflicts", "acceptance-target-checked", "accept"]) {
      assert.equal(done.history.filter((event: TaskEvent) => event.action === action).length, 1, action);
    }
    assert.equal(git(root, "rev-list", "--count", "--first-parent", b + "..HEAD"), "1");
    assert.deepEqual(cli(root, ["show", dependent.id]).unfinishedDependencies, []);
  });
}

test("acceptance conflicts queue one executor repair and preserve its original actor", t => {
  for (const { reviewMode, autoMode } of [
    { reviewMode: "human", autoMode: false },
    { reviewMode: "reviewer", autoMode: false },
    { reviewMode: "reviewer", autoMode: true },
  ] as const) {
    const root = fixture(t, true);
    const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), "task version\n"));
    cli(root, ["settings"], { autoMode, reviewMode });
    writeFileSync(join(root, "source.txt"), "target version\n");
    git(root, "commit", "-am", "fix: update target");
    const head = git(root, "rev-parse", "HEAD");
    const approval = { revision: task.revision, targetHead: head, summary: "Verified", evidence: ["Checked task result"] };
    if (reviewMode === "reviewer") cli(root, ["review-approve", task.id], approval);
    const accept = {
      revision: task.revision,
      targetHead: head,
      ...(reviewMode === "reviewer" ? { actor: "manager", reviewMode, autoMode } : { actor: "user" }),
      ...(autoMode ? { message: "fix: integrate result" } : {}),
    };
    const queued = cli(root, ["accept", task.id], accept);
    assert.equal(queued.status, "review");
    assert.equal(queued.acceptanceRepair.phase, "queued");
    assert.equal(queued.acceptanceRepair.actor, reviewMode === "reviewer" ? "manager" : "user");
    assert.equal(queued.acceptanceRepair.autoMode, autoMode || undefined);
    assert.equal(queued.acceptanceRepair.message, accept.message ?? task.git.submission.message);
    const repeated = cli(root, ["accept", task.id], { ...accept, revision: queued.revision });
    assert.equal(repeated.revision, queued.revision);
    assert.equal(repeated.history.filter((event: TaskEvent) => event.action === "acceptance-requested").length, 1);
    assert.equal(cli(root, ["manager-inbox"]).filter((entry: any) => entry.id === task.id && entry.kind === "question").length, 0);
    const dependent = cli(root, ["create"], { title: "After integration", criteria: ["Verified"], dependencies: [task.id] });
    approveFixture(root, ["approve", dependent.id]);
    cli(root, ["start", dependent.id], undefined, "DEPENDENCIES_INCOMPLETE");
    const reopened = cli(root, ["start", task.id], { revision: queued.revision, resolveConflicts: true });
    assert.equal(reopened.worktree, worktree);
    assert.equal(reopened.task.status, "review");
    assert.equal(reopened.task.acceptanceRepair.phase, "running");
    assert.equal(reopened.task.mergeRepair, undefined);
    assert.throws(() => git(worktree, "merge", "--no-edit", head));
    writeFileSync(join(worktree, "source.txt"), "target version\ntask version\n");
    git(worktree, "add", "source.txt");
    git(worktree, "commit", "-m", "fix: resolve integration conflict\n\nTask: " + task.id);
    const preview = cli(worktree, ["preview", task.id]);
    const repaired = cli(worktree, ["submit", task.id], { token: preview.token, message: preview.commitMessage ?? "fix: combine task and target",
      summary: "Combined", checks: ["Checked combined result"] });
    assert.equal(repaired.acceptanceRepair.phase, "checking");
    const repairedInput = { ...accept, revision: repaired.revision, continueRepair: true };
    if (reviewMode === "reviewer") {
      cli(root, ["accept", task.id], repairedInput, "REVIEW_REQUIRED");
      cli(root, ["review-approve", task.id], { ...approval, revision: repaired.revision });
    }
    const accepted = cli(root, ["accept", task.id], repairedInput);
    assert.equal(accepted.status, "done");
    assert.equal(accepted.history.findLast((event: TaskEvent) => event.action === "accept").actor,
      reviewMode === "reviewer" ? "manager" : "user");
    assert.deepEqual(cli(root, ["show", dependent.id]).unfinishedDependencies, []);
    assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "target version\ntask version\n");
  }
});

test("linked attachments survive chat, restart and archive without copying large sources", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const path = join(root, "large.bin");
  writeFileSync(path, "selected part");
  truncateSync(path, 80 * 1024 * 1024);
  const task = cli(root, ["create"], { title: "Links", attachmentSources: [{ path, link: true }, { path, link: true }] });
  assert.equal(task.attachments.length, 2);
  assert.ok(task.attachments.every((file: Task["attachments"][number]) => file.bytes === 80 * 1024 * 1024 && file.link));
  for (const file of task.attachments) {
    assert.ok(!existsSync(join(root, ".tasks", "attachments", task.id, file.file)));
    const read = cli(root, ["attachment", "read", task.id], { file: file.file });
    assert.equal(read.path, realpathSync(path));
    assert.equal(read.base64, undefined);
  }
  const sent = cli(root, ["chat", task.id], { model: "fixture", effort: "medium", text: "Read part",
    attachmentSources: [{ path, link: true }] });
  assert.equal(cli(root, ["show", task.id]).attachments.length, 3);
  writeFileSync(path, "updated", { flag: "r+" });
  cli(root, ["attachment", "read", task.id], { file: sent.attachments[2].file }, "ATTACHMENT_CHANGED");
  renameSync(path, path + ".moved");
  cli(root, ["attachment", "read", task.id], { file: sent.attachments[2].file }, "ATTACHMENT_UNAVAILABLE");
  renameSync(path + ".moved", path);
  truncateSync(path, 81 * 1024 * 1024);
  cli(root, ["attachment", "read", task.id], { file: sent.attachments[2].file }, "ATTACHMENT_CHANGED");
  assert.equal(cli(root, ["show", task.id]).attachments.length, 3);
  rmSync(path);
  cli(root, ["attachment", "read", task.id], { file: sent.attachments[0].file }, "ATTACHMENT_UNAVAILABLE");
  const survivor = join(root, "keep.txt");
  writeFileSync(survivor, "keep source");
  const mixed = cli(root, ["chat", task.id], { model: "fixture", effort: "medium", text: "Mixed sources",
    attachmentSources: [{ path: survivor, link: true }, { path: survivor }] });
  const copied = mixed.attachments.at(-1);
  assert.equal(cli(root, ["attachment", "read", task.id], { file: copied.file }).base64,
    Buffer.from("keep source").toString("base64"));
  cli(root, ["cancel", task.id], { reason: "Archive links" });
  cli(root, ["settings"], { archiveAfterDays: 0 });
  cli(root, ["archive", "sweep"]);
  assert.equal(cli(root, ["show", task.id]).attachments.length, 5);
  assert.ok(existsSync(survivor));
  assert.equal(cli(root, ["attachment", "read", task.id], { file: mixed.attachments.at(-2).file }).path, realpathSync(survivor));
  assert.equal(cli(root, ["attachment", "read", task.id], { file: copied.file }).base64,
    Buffer.from("keep source").toString("base64"));
});

test("linked attachment snapshots preserve verified bytes and reject stale sources", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const source = join(root, "source.txt");
  const destination = join(root, "snapshot.txt");
  const original = Buffer.concat([Buffer.alloc(64 * 1024, 1), Buffer.alloc(256, 2)]);
  writeFileSync(source, original);
  const task = cli(root, ["create"], { title: "Draft", attachmentSources: [{ path: source, link: true }] });
  const args = ["attachment", "read", task.id];
  const file = task.attachments[0].file;
  cli(root, args, { file, destination }, "ATTACHMENT_LINK");
  assert.equal(cli(root, args, { file, destination, snapshot: true }).path, destination);
  assert.deepEqual(readFileSync(destination), original);
  cli(root, args, { file, destination, snapshot: true }, "IO_ERROR");
  writeFileSync(source, "changed");
  assert.deepEqual(readFileSync(destination), original);
  const rejected = join(root, "rejected.txt");
  cli(root, args, { file, destination: rejected, snapshot: true }, "ATTACHMENT_CHANGED");
  assert.equal(existsSync(rejected), false);
  rmSync(source);
  cli(root, args, { file, destination: rejected, snapshot: true }, "ATTACHMENT_UNAVAILABLE");
  assert.equal(existsSync(rejected), false);
});

test("create saves attachments with the draft and rejects incomplete batches", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const path = join(root, "screenshot.png");
  const bytes = Buffer.from([0, 255, 1]);
  writeFileSync(path, bytes);
  const source = { path, name: "Скриншот.png" };
  cli(root, ["create"], { title: "Draft", attachmentSources: [source, { path: root }] }, "INVALID_INPUT");
  assert.deepEqual(cli(root, ["list"]).tasks, []);
  assert.ok(!existsSync(join(root, ".tasks", "attachments", "T-0001")));

  const task = cli(root, ["create"], { title: "Draft", attachmentSources: [source, source] });
  assert.equal(task.id, "T-0001");
  assert.equal(task.status, "draft");
  assert.equal(task.attachments.length, 2);
  assert.notEqual(task.attachments[0].file, task.attachments[1].file);
  for (const attachment of task.attachments) {
    assert.equal(attachment.name, source.name);
    assert.equal(cli(root, ["attachment", "read", task.id], { file: attachment.file }).base64, bytes.toString("base64"));
  }
});

test("a card cover stores the selected image and rejects invalid attachments and stale revisions", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const path = join(root, "attachment");
  writeFileSync(path, "attachment contents");
  const task = cli(root, ["create"], { title: "Cover", attachmentSources: [
    { path, name: "notes.txt" }, { path, name: "first.png" }, { path, name: "second.JPEG" },
  ] });
  const [notes, first, second] = task.attachments;
  assert.equal(task.coverAttachment, undefined);
  cli(root, ["attachment", "cover", task.id], { file: notes.file, revision: task.revision }, "INVALID_INPUT");
  cli(root, ["attachment", "cover", task.id], { file: "missing", revision: task.revision }, "INVALID_INPUT");
  const chosen = cli(root, ["attachment", "cover", task.id], { file: second.file, revision: task.revision });
  assert.equal(chosen.coverAttachment, second.file);
  assert.equal(cli(root, ["list"]).tasks[0].coverAttachment, second.file);
  cli(root, ["attachment", "cover", task.id], { file: second.file, revision: task.revision }, "REVISION_CONFLICT");
  const closed = cli(root, ["cancel", task.id], { reason: "No longer needed" });
  const updated = cli(root, ["attachment", "cover", task.id], { file: first.file, revision: closed.revision });
  assert.equal(updated.coverAttachment, first.file);
  assert.equal(updated.status, "cancelled");
  assert.equal(updated.closedAt, closed.closedAt);
});

test("board settings can be read while an unrelated command holds the board lock", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const root = fixture(t);
  cli(root, ["init"]);
  const settings = cli(root, ["settings"], { reviewMode: "reviewer" });
  const lock = new DatabaseSync(join(root, ".tasks", ".lock.sqlite"));
  try {
    lock.exec("BEGIN IMMEDIATE");
    const read = spawnSync(process.execPath, commandArgs(root, ["settings"]), {
      env, encoding: "utf8", windowsHide: true, timeout: 7_000,
    });
    assert.ifError(read.error);
    assert.equal(read.status, 0, read.stdout + read.stderr);
    assert.deepEqual(JSON.parse(read.stdout).data, settings);
  } finally {
    lock.close();
  }
});

test("board agent defaults apply to new and unset roles while explicit choices keep priority", t => {
  const root = fixture(t);
  const initial = { provider: "codex", model: "gpt-6.2-sol", effort: "medium" };
  const expected = {
    boardType: "agent",
    archiveAfterDays: 90,
    integrationMode: "merge",
    reviewMode: "reviewer",
    codexDailyResetTime: "09:00",
    manager: initial,
    executor: initial,
    reviewer: initial,
    taskLimits: { executor: 1, reviewer: 1 },
  };
  assert.deepEqual(cli(root, ["init"]).settings, expected);
  assert.deepEqual(cli(root, ["settings"]), expected);
  for (const invalid of ["2x", "1e1", "0x2"]) {
    cli(root, ["settings"], { taskLimits: { executor: invalid } }, "INVALID_INPUT");
  }
  const editedLimits = { executor: 0, reviewer: 3 };
  assert.deepEqual(cli(root, ["settings"], { taskLimits: editedLimits }).taskLimits, editedLimits);
  assert.deepEqual(cli(root, ["settings"], { taskLimits: expected.taskLimits }), expected);
  const legacyRoles = {
    manager: { provider: "codex", model: "gpt-6.2-sol", effort: "medium" },
    executor: { provider: "codex", model: "gpt-6.1-sol", effort: "high" },
    reviewer: { provider: "codex", model: "gpt-6.1-terra", effort: "high" },
  };
  const path = join(root, ".tasks", "board.json");
  const index = JSON.parse(readFileSync(path, "utf8"));
  index.settings = { ...expected, ...legacyRoles, taskLimits: { executor: 0, reviewer: 4 }, codexDailyTokens: 20000 };
  const explicit = JSON.stringify(index);
  writeFileSync(path, explicit);
  assert.deepEqual(cli(root, ["init"]).settings, index.settings);
  assert.deepEqual(cli(root, ["list"]).settings, index.settings);
  assert.equal(readFileSync(path, "utf8"), explicit);
  index.settings = { archiveAfterDays: 90, integrationMode: "merge", manager: null,
    reviewer: { model: "gpt-6.1-sol", effort: "xhigh" } };
  const inherited = JSON.stringify(index);
  writeFileSync(path, inherited);
  const effective = { ...index.settings, codexDailyResetTime: "09:00", executor: initial };
  assert.deepEqual(cli(root, ["init"]).settings, effective);
  assert.deepEqual(cli(root, ["list"]).settings, effective);
  assert.equal(readFileSync(path, "utf8"), inherited);
});

test("normal commands enforce task state, criteria, and revisions", t => {
  const root = fixture(t);
  git(root, "init", "-b", "main");
  cli(root, ["list"], undefined, "BOARD_NOT_FOUND");
  cli(root, ["init"]);
  cli(root, ["create"], { title: "Build CSV export", criteria: [] }, "EXPERT_PLAN_REQUIRED");
  let task = cli(root, ["create"], { title: "Build CSV export" });
  assert.equal(task.id, "T-0001");
  cli(root, ["start", task.id], undefined, "INVALID_TRANSITION");
  task = cli(root, ["update", task.id], { revision: task.revision, criteria: [] });
  cli(root, ["approve", task.id], { revision: task.revision }, "EXPERT_PLAN_REQUIRED");
  task = cli(root, ["update", task.id], { criteria: ["A CSV file can be downloaded."], revision: task.revision });
  cli(root, ["approve", task.id], { revision: 1 }, "REVISION_CONFLICT");
  task = approveFixture(root, ["approve", task.id], { revision: task.revision });
  assert.equal(task.status, "ready");
  cli(root, ["return-to-draft", task.id], { revision: task.revision - 1 }, "REVISION_CONFLICT");
  task = cli(root, ["return-to-draft", task.id], { revision: task.revision });
  assert.equal(cli(root, ["show", task.id]).status, "draft");
  assert.equal(task.history.at(-1).from, "ready");
  assert.deepEqual(cli(root, ["return-to-draft", task.id], { revision: task.revision }), task);
  cli(root, ["approve", task.id], { actor: "manager", revision: task.revision }, "USER_APPROVAL_REQUIRED");
  task = approveFixture(root, ["approve", task.id], { revision: task.revision });
  cli(root, ["update", task.id], { criteria: ["Download XLSX."] }, "USER_REQUIREMENTS_REQUIRED");
  task = cli(root, ["update", task.id], { criteria: ["Download XLSX."], actor: "user", note: "Use XLSX" });
  assert.equal(task.status, "ready");
  assert.equal(cli(root, ["list"]).tasks.length, 1);
});

test("return to draft preserves the card and invalidates queued and late lifecycle operations", async t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  const restore = (task: Task) => {
    const draft = cli(root, ["return-to-draft", task.id], { revision: task.revision });
    assert.equal(draft.status, "draft");
    assert.equal(draft.id, task.id);
    assert.equal(draft.createdAt, task.createdAt);
    assert.equal(draft.closedAt, undefined);
    assert.equal(draft.blocked, undefined);
    assert.equal(draft.acceptanceRepair, undefined);
    assert.deepEqual(draft.history.slice(0, -1), task.history);
    for (const key of ["description", "criteria", "subtasks", "attachments", "dependencies", "result", "git"] as const) {
      assert.deepEqual(draft[key], task[key], key);
    }
    return draft;
  };
  const create = () => cli(root, ["create"], { title: "Fixture", description: "Keep this brief", criteria: ["Confirmed"], workingDirectory: root });
  const approve = (task: Task) => approveFixture(root, ["approve", task.id], { revision: task.revision });
  const start = (task: Task) => cli(root, ["start", task.id], { revision: task.revision }).task;
  const submit = (task: Task) => {
    const { token } = cli(root, ["preview", task.id]);
    return cli(root, ["submit", task.id], { token, noChanges: true, summary: "Test result", checks: ["Evidence"] });
  };
  restore(approve(create()));
  const running = start(approve(create()));
  runtimeTransaction(root, entries => entries.push({ id: "queue:" + running.id, owner: 0, kind: "queue",
    task: running.id, revision: running.revision }));
  const release = registerRuntime(root, { kind: "slot", role: "executor", task: running.id })!;
  try {
    cli(root, ["return-to-draft", running.id], { revision: running.revision }, "CHAT_BUSY");
    assert.deepEqual(cli(root, ["show", running.id]).history, running.history);
  } finally { release(); }
  const { token } = cli(root, ["preview", running.id]);
  restore(running);
  assert.ok(!runtimeEntries(root).some(entry => entry.task === running.id));
  cli(root, ["start", running.id], { revision: running.revision }, "INVALID_TRANSITION");
  cli(root, ["submit", running.id], { token, noChanges: true, summary: "Late", checks: ["Late"] }, "INVALID_TRANSITION");
  const interrupted = start(approve(create()));
  const thread = "10000000-0000-0000-0000-000000000001";
  const linked = cli(root, ["update", interrupted.id], { codexThreadId: thread });
  const interrupt = registerRuntime(root, { kind: "slot", role: "executor", task: linked.id })!;
  try {
    interrupt.run(() => rememberExecutor(root, linked, root, undefined));
    cli(root, ["return-to-draft", linked.id], { revision: linked.revision }, "CHAT_BUSY");
    assert.equal(runtimeEntries(root).find(entry => entry.task === linked.id)?.restart?.threadId, thread);
  } finally { interrupt(true); }
  const pending = runtimeEntries(root).find(entry => matchesQueuedExecutor(entry, linked));
  assert.ok(pending?.restart);
  cli(root, ["return-to-draft", linked.id], { revision: linked.revision - 1 }, "REVISION_CONFLICT");
  assert.deepEqual(runtimeEntries(root).find(entry => entry.task === linked.id), pending);
  const restarted = start(approve(restore(linked)));
  assert.equal(restarted.codexThreadId, thread);
  assert.ok(matchesQueuedExecutor(pending, restarted));
  assert.ok(!runtimeEntries(root).some(entry => entry.task === linked.id));
  cli(root, ["start", linked.id], { revision: restarted.revision, queuedExecutor: true }, "INVALID_TRANSITION");
  const blocked = start(approve(create()));
  restore(cli(root, ["block", blocked.id], { reason: "Fixture", condition: "Retry" }));
  const review = submit(start(approve(create())));
  restore(review);
  cli(root, ["accept", review.id], { actor: "user", revision: review.revision, message: "Late acceptance" }, "INVALID_TRANSITION");
  const cancelledReview = submit(start(approve(create())));
  const cancelled = cli(root, ["cancel", cancelledReview.id], { reason: "Fixture" });
  assert.deepEqual(cancelled.result, cancelledReview.result);
  restore(cancelled);
  const doneReview = submit(start(approve(create())));
  const done = cli(root, ["accept", doneReview.id], { actor: "user", revision: doneReview.revision });
  cli(root, ["return-to-draft", done.id], { revision: done.revision - 1 }, "REVISION_CONFLICT");
  assert.deepEqual(cli(root, ["show", done.id]).history, done.history);
  const file = join(root, "archive-evidence.txt");
  writeFileSync(file, "Keep archived bytes\n");
  const attached = cli(root, ["attachment", "add", create().id], { path: file });
  const archived = cli(root, ["cancel", approve(attached).id], { reason: "Archive fixture" });
  cli(root, ["settings"], { archiveAfterDays: 0 });
  const archivedIds = cli(root, ["archive", "sweep"]).archived;
  assert.ok(archivedIds.includes(archived.id));
  assert.ok(archivedIds.includes(done.id));
  const reopened = start(approve(restore(done)));
  assert.equal(reopened.id, done.id);
  assert.equal(reopened.status, "in_progress");
  restore(archived);
  assert.ok(cli(root, ["list"]).tasks.some((task: Task) => task.id === archived.id));
  const destination = join(root, "restored-evidence.txt");
  cli(root, ["attachment", "read", archived.id], { file: attached.attachments[0].file, destination });
  assert.equal(readFileSync(destination, "utf8"), "Keep archived bytes\n");
  const run = async (task: Task, command: string, input: object) => {
    const child = spawn(process.execPath, commandArgs(root, [command, task.id], input), { env, windowsHide: true });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stdin.end(JSON.stringify(input));
    await once(child, "close");
    return JSON.parse(output);
  };
  const racingReady = approve(create());
  const racingWork = start(approve(create()));
  const racingReview = submit(start(approve(create())));
  for (const [task, action, args, winnerState] of [
    [racingReady, "start", { revision: racingReady.revision }, "in_progress"],
    [racingWork, "submit", { token: cli(root, ["preview", racingWork.id]).token, noChanges: true, summary: "Racing", checks: ["Evidence"] }, "review"],
    [racingReview, "accept", { actor: "user", revision: racingReview.revision }, "done"],
  ] as const) {
    const [returned, competing] = await Promise.all([run(task, "return-to-draft", { revision: task.revision }), run(task, action, args)]);
    assert.notEqual(returned.ok, competing.ok, JSON.stringify({ returned, competing }));
    assert.equal(cli(root, ["show", task.id]).status, returned.ok ? "draft" : winnerState);
  }
});

test("task chat records a clarification once, with its sources and lifecycle intact", async t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  const draft: Task = cli(root, ["create"], {
    title: "Границы колонок", description: "Проверить раскладку доски.", criteria: ["Колонки помещаются в окно."],
    questions: ["На какой ширине?"],
  });
  const { id: otherId } = cli(root, ["create"], { title: "Другая карточка" });
  const other = cli(root, ["show", otherId]);
  const request = { model: "fixture-model", effort: "medium" };
  const clarification = "Карточки выходят за границу собственной колонки.";
  const description = draft.description + "\n\n" + clarification;
  const show = () => cli(root, ["show", draft.id]) as Task;
  const send = (text: string, sources?: { path: string }[]) => {
    cli(root, ["chat", draft.id], { ...request, text, attachmentSources: sources });
    return show();
  };
  let refreshes = 0;
  const action = (card: Task) => taskChatActions(root, card, card.history.findLast(event =>
    event.action === "chat" && event.actor === "user")?.text ?? "", () => refreshes++);

  const source = join(root, "layout.txt");
  writeFileSync(source, "The right card edge is outside its own column.");
  const sent = send(clarification, [{ path: source }]);
  const update = { authorization: clarification, description };
  const edit = action(sent);
  assert.deepEqual(await edit("task_update", { ...update, id: other.id }), {
    ok: false, error: { code: "INVALID_INPUT", message: "Use the parameters defined for this task action." },
  });
  const first = await edit("task_update", update);
  assert.ok(first.ok && (first.data as { changed: boolean }).changed);
  const edited = show();
  const { draftDiscussion, expertPlanReview, ...editedBrief } = edited;
  assert.deepEqual(expertPlanReview?.previous, {
    title: sent.title,
    description: sent.description,
    criteria: sent.criteria,
  });
  assert.deepEqual(editedBrief, {
    ...sent,
    description,
    history: edited.history,
    revision: sent.revision + 1,
    draftBriefRevision: edited.revision + 1,
    updatedAt: edited.updatedAt,
  });
  assert.equal(edited.description, description);
  assert.equal(draftDiscussion?.phase, "queued");
  assert.deepEqual(edited.history.slice(0, -1), sent.history);
  assert.equal(edited.history.at(-1)?.text, clarification);
  assert.equal(edited.attachments.length, 1);
  assert.deepEqual(edited.history.at(-2)?.chat?.files, edited.attachments.map(file => file.file));

  cli(root, ["chat", draft.id], { ...request, actor: "agent", replyTo: sent.history.length - 1,
    text: "Уточнение добавлено в описание." });
  const repeated = send(clarification);
  const second = await action(repeated)("task_update", update);
  assert.ok(second.ok && !(second.data as { changed: boolean }).changed);
  assert.deepEqual(show(), repeated);
  assert.equal(refreshes, 1);

  const continued = send("Это видно на ширине окна 1024 px.");
  const latestText = continued.history.at(-1)!.text;
  const criteria = [...draft.criteria, latestText!];
  const oldQuote = await action(continued)("task_update", update);
  assert.ok(!oldQuote.ok && oldQuote.error.code === "USER_DIRECTION_REQUIRED");
  cli(root, ["update", draft.id], { revision: continued.revision, questions: [] });
  const concurrent = show();
  const stale = await action(continued)("task_update", { authorization: latestText, criteria });
  assert.ok(!stale.ok && stale.error.code === "REVISION_CONFLICT");
  assert.deepEqual(show(), concurrent);
  const saved = await action(show())("task_update", { authorization: latestText, criteria });
  assert.ok(saved.ok && (saved.data as { changed: boolean }).changed);
  assert.deepEqual(show().criteria, criteria);
  assert.equal(show().status, "draft");
  assert.equal(show().history.some(event => event.action === "start"), false);
  assert.deepEqual(cli(root, ["show", other.id]), other);

  const current = show();
  cli(root, ["chat", draft.id], {
    ...request,
    actor: "agent",
    replyTo: current.history.findLastIndex(event => event.chat),
    revision: current.revision,
    text: "Постановка проверена, уточнений больше нет.",
    awaitingAnswer: false,
    confirmsDraft: true,
  });
  const approved: Task = cli(root, ["approve", draft.id]);
  cli(root, ["start", draft.id], { revision: approved.revision }, "EXPERT_PLAN_STALE");
  const reassessed: Task = cli(root, ["expert-reassess", draft.id], {
    revision: approved.revision,
    outcome: "reviewed",
    reason: "The same roles can verify the clarified column widths and layout.",
  });
  cli(root, ["start", draft.id], { revision: reassessed.revision });
  const token = cli(root, ["preview", draft.id]).token;
  cli(root, ["submit", draft.id], { token, noChanges: true, summary: "Layout checked", checks: ["Checked"] });
  for (const status of ["review", "done"]) {
    const card = send("Уточнение после сдачи.");
    assert.equal(card.status, status);
    const locked = await action(card)("task_update", { authorization: card.history.at(-1)!.text,
      ...(status === "review" ? { title: "Другой заголовок" } : { description: "Другие условия" }) });
    assert.ok(!locked.ok && locked.error.code === "REQUIREMENTS_LOCKED");
    assert.deepEqual(show(), card);
    if (status === "review") cli(root, ["accept", draft.id], { revision: card.revision });
  }
  assert.equal(refreshes, 2);
});

test("the exact reset-list clarification updates the brief in draft, work and review", async t => {
  const clarification = "Сбросы нужно писать под полосой лимитов и нужно перечислить их со сроком экспирации";
  const baseline = "Показывать число доступных сбросов Codex.";
  const chat = { model: "fixture-model", effort: "medium" };
  for (const phase of ["draft", "in_progress", "review"]) {
    await t.test(phase, async t => {
      const root = fixture(t);
      cli(root, ["init"]);
      cli(root, ["settings"], { reviewMode: "reviewer-human" });
      const { id } = cli(root, ["create"], {
        title: "Доступные сбросы Codex",
        description: baseline,
        criteria: [baseline],
      });
      const show = (): Task => cli(root, ["show", id]);
      const send = (text: string): Task => cli(root, ["chat", id], { ...chat, text });
      if (phase !== "draft") {
        approveFixture(root, ["approve", id]);
        cli(root, ["start", id]);
      }
      if (phase === "review") {
        cli(root, ["submit", id], {
          token: cli(root, ["preview", id]).token,
          noChanges: true,
          summary: "Счётчик показан.",
          checks: ["Счётчик виден под полосами."],
        });
      }

      const initial = show();
      const message = send(clarification);
      const review = () => cli(root, ["review", id], { compact: true, includeReviewerSettings: true });
      if (phase === "review") {
        const { revision, reviewMode, reviewModeVersion } = review();
        cli(root, ["review-approve", id], {
          revision, targetHead: null, reviewMode, reviewModeVersion,
          summary: "Счётчик показан.", evidence: [baseline],
        });
        assert.equal(review().awaitingHumanAcceptance, true);
      }
      const apply = (card: Task, source: string, description = clarification, criteria = [baseline, clarification]) =>
        taskChatActions(root, card, source, () => {})("task_update", { authorization: source, description, criteria });
      assert.ok((await apply(message, clarification)).ok);
      const updated = show();
      assert.equal(updated.status, phase);
      assert.equal(updated.description, clarification);
      assert.deepEqual(updated.criteria, [baseline, clarification]);
      if (phase === "review") {
        const current = review();
        assert.equal(current.reviewerApproval, undefined);
        assert.equal(current.awaitingHumanAcceptance, false);
        assert.equal(current.reviewDecision, updated.history.length);
        assert.equal(updated.history.find(event => event.action === "review-approve")?.reviewApproval?.revision, message.revision);
      }
      assert.ok((await apply(updated, clarification)).ok);
      assert.deepEqual(show(), updated);

      if (phase !== "draft") {
        const conflicting = await apply(updated, clarification, baseline, [baseline]);
        assert.ok(!conflicting.ok && conflicting.error.code === "USER_DIRECTION_REQUIRED");
        const ambiguous = "Может быть, список слишком длинный?";
        const recent = send(ambiguous);
        const staleSource = await apply(recent, clarification, baseline, [baseline]);
        assert.ok(!staleSource.ok && staleSource.error.code === "USER_DIRECTION_REQUIRED");
        const agentText = "Убрать список.";
        const agentReply: Task = cli(root, ["chat", id], {
          ...chat, actor: "agent", replyTo: recent.history.length - 1, text: agentText,
        });
        const unauthorized = await apply(agentReply, agentText);
        assert.ok(!unauthorized.ok && unauthorized.error.code === "USER_DIRECTION_REQUIRED");
        assert.deepEqual(show().criteria, updated.criteria);
      }

      if (phase === "review") {
        const snapshot = initial.history.find(event => event.action === "submit");
        assert.deepEqual(snapshot?.submissionBrief, {
          title: initial.title, description: baseline, criteria: [baseline],
        });
        assert.deepEqual(show().history.find(event => event.action === "submit"), snapshot);
        assert.deepEqual(show().result, initial.result);
        assert.deepEqual(review().criteria, updated.criteria);
        const { reviewMode, reviewModeVersion } = review();
        cli(root, ["review-approve", id], {
          revision: message.revision, targetHead: null, reviewMode, reviewModeVersion,
          summary: "Счётчик показан.", evidence: [baseline],
        }, "REVISION_CONFLICT");

        const replacement = "Показывай только счётчик сбросов под полосами лимитов.";
        assert.ok((await apply(send(replacement), replacement, replacement, [replacement])).ok);
        assert.deepEqual(review().criteria, [replacement]);
        assert.deepEqual(show().history.find(event => event.action === "submit"), snapshot);
        const changed = show();
        const obsolete = review();
        assert.equal(obsolete.expertPlanPending, true);
        assert.equal(obsolete.awaitingHumanAcceptance, false);
        cli(root, ["review-approve", id], {
          revision: obsolete.revision, targetHead: null, reviewDecision: obsolete.reviewDecision,
          reviewMode: obsolete.reviewMode, reviewModeVersion: obsolete.reviewModeVersion,
          summary: "Счётчик показан.", evidence: [replacement],
        }, "EXPERT_PLAN_STALE");
        const returned: Task = cli(root, ["expert-reassess", id], {
          revision: changed.revision, outcome: "reviewed", reason: "The QA assignment covers the updated display requirements.",
        });
        assert.equal(returned.status, "in_progress");
        assert.equal(returned.history.at(-1)?.action, "request-changes");
        assert.deepEqual(returned.result, initial.result);
        assert.deepEqual(returned.history.find(event => event.action === "submit"), snapshot);
        const restarted = cli(root, ["start", id], { revision: returned.revision, discussionReturn: returned.discussionReturn });
        assert.deepEqual(restarted.task.criteria, [replacement]);
        cli(root, ["submit", id], {
          token: cli(root, ["preview", id]).token,
          noChanges: true,
          summary: "Счётчик показан после доработки.",
          checks: [replacement],
        });
        const current = review();
        assert.equal(current.expertPlanPending, undefined);
        assert.equal(current.awaitingHumanAcceptance, false);
        const approval = {
          revision: current.revision, targetHead: null, reviewDecision: current.reviewDecision,
          reviewMode: current.reviewMode, reviewModeVersion: current.reviewModeVersion,
          summary: "Счётчик показан.", evidence: [replacement],
          ownerQuestion: "Счётчик соответствует постановке. Хотите вернуть список со сроками?",
        };
        cli(root, ["review-approve", id], approval);
        assert.equal(review().awaitingHumanAcceptance, true);
        const approved = show();
        const questions = approved.history.filter(event => event.expertMessage?.to === "owner" &&
          event.text === approval.ownerQuestion);
        assert.equal(questions.length, 1);
        assert.equal(approved.history.filter(event => event.reviewApproval?.revision === current.revision).length, 1);
        cli(root, ["review-approve", id], approval);
        assert.deepEqual(show().history, approved.history);
        assert.equal(review().awaitingHumanAcceptance, true);
        cli(root, ["accept", id], {
          revision: current.revision, targetHead: null, reviewModeVersion: current.reviewModeVersion, actor: "user",
        }, "HUMAN_ACCEPTANCE_REQUIRED");
        cli(root, ["chat", id], {
          ...chat, text: "Да, верните список со сроками.",
          ownerQuestionSequence: approved.history.indexOf(questions[0]) + 1,
        });
        assert.equal(review().awaitingHumanAcceptance, false);
      }
    });
  }
});

test("a draft plan wait survives an incomplete reassessment and queues a fresh confirmation after success", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft: Task = cli(root, ["create"], { title: "Export report" });
  const id = draft.id;
  const edited: Task = cli(root, ["update", id], { description: "Export the weekly report." });
  const question = {
    actor: "agent",
    to: "manager",
    kind: "question",
    text: "Please reassess the expert plan for the weekly report.",
  };
  const ask = ["expert-message", id];
  cli(root, ask, { ...question, expertPlanQuestion: "true" }, "INVALID_INPUT");
  const linked = cli(root, ask, { ...question, expertPlanQuestion: true });
  assert.deepEqual(cli(root, ask, { ...question, expertPlanQuestion: true }), linked);
  const start = (task: Task): Task => cli(root, ["draft-discussion", id], {
    revision: task.revision,
    phase: "running",
  });
  const reply = {
    actor: "agent",
    model: "fixture",
    effort: "low",
    text: "Waiting for the expert plan.",
    draftDiscussion: true,
    awaitingAnswer: true,
    awaitingOwnerAnswer: false,
  };
  const running = start(edited);
  cli(root, ["chat", id], {
    ...reply,
    revision: running.revision,
    awaitingExpertPlan: "true",
  }, "INVALID_INPUT");
  const waiting: Task = cli(root, ["chat", id], {
    ...reply,
    revision: running.revision,
    awaitingExpertPlan: true,
  });
  assert.equal(waiting.expertPlanReview?.awaitingDraftDiscussion, true);
  assert.equal(waiting.expertPlanReview?.question, linked.sequence);
  assert.equal(waiting.draftDiscussion, undefined);
  assert.equal(cli(root, ["show", id, "--compact"]).questionAudience, "manager");
  const reassess = ["expert-reassess", id];
  const missing: Task = cli(root, reassess, {
    revision: waiting.revision,
    outcome: "missing",
    reason: "Still waiting for a reviewer.",
  });
  assert.equal(missing.expertPlanReview?.awaitingDraftDiscussion, true);
  assert.equal(missing.expertPlanReview?.question, linked.sequence);
  assert.equal(missing.history.some(event => event.expertMessage?.replyTo === linked.sequence), false);
  assert.equal(missing.draftDiscussion, undefined);

  const decision = { outcome: "editorial", reason: "The existing plans already cover the weekly report." };
  cli(root, reassess, { ...decision, revision: waiting.revision }, "REVISION_CONFLICT");
  const queued: Task = cli(root, reassess, { ...decision, revision: missing.revision });
  assert.equal(queued.expertPlanReview, undefined);
  assert.equal(queued.draftDiscussion?.phase, "queued");
  const resolution = queued.history.filter(event => event.expertMessage?.replyTo === linked.sequence);
  assert.equal(resolution.length, 1);
  assert.equal(resolution[0].messageKind, "decision");
  assert.deepEqual(resolution[0].expertMessage, { from: "manager", to: id, replyTo: linked.sequence });
  cli(root, ["approve", id], { revision: queued.revision }, "TASK_AWAITING_ANSWER");
  cli(root, reassess, { ...decision, revision: queued.revision }, "INVALID_TRANSITION");
  const current = start(queued);
  const confirmed: Task = cli(root, ["chat", id], {
    ...reply,
    revision: current.revision,
    text: "Ready to approve the weekly report.",
    awaitingAnswer: false,
  });
  assert.equal(confirmed.status, "draft");
  assert.equal(confirmed.draftConfirmed, true);
  assert.equal(confirmed.draftDiscussion, undefined);
  assert.equal(cli(root, ["approve", id], { revision: confirmed.revision }).status, "ready");
});

test("a manager acknowledgement leaves plan review pending and an unrelated question still blocks approval", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const draft: Task = cli(root, ["create"], { title: "Export report" });
  const id = draft.id;
  const edited: Task = cli(root, ["update", id], { description: "Export the weekly report." });
  const discuss = ["draft-discussion", id];
  const running: Task = cli(root, discuss, { revision: edited.revision, phase: "running" });
  const mail = ["expert-message", id];
  const question = { actor: "agent", to: "manager", kind: "question" };
  const other = cli(root, mail, { ...question, text: "Which report format is already supported?" });
  cli(root, mail, {
    ...question,
    to: "owner",
    text: "Please reassess the plan.",
    expertPlanQuestion: true,
  }, "INVALID_INPUT");
  const linked = cli(root, mail, {
    ...question,
    text: "Please reassess the plan.",
    expertPlanQuestion: true,
  });
  const acknowledged = cli(root, mail, {
    actor: "manager",
    to: id,
    kind: "update",
    text: "I will review it.",
    replyTo: linked.sequence,
  });
  const waiting: Task = cli(root, ["show", id]);
  assert.equal(waiting.expertPlanReview?.question, linked.sequence);
  assert.equal(waiting.draftDiscussion?.phase, "running");
  assert.equal(waiting.draftDiscussion?.managerReply, undefined);
  const queued: Task = cli(root, ["expert-reassess", id], {
    revision: waiting.revision,
    outcome: "editorial",
    reason: "The current plan covers the weekly report.",
  });
  assert.equal(queued.draftDiscussion?.phase, "queued");
  assert.equal(queued.history.filter(event => event.expertMessage?.replyTo === linked.sequence).length, 1);
  assert.equal(queued.history[acknowledged.sequence - 1].text, "I will review it.");
  const reply = {
    actor: "agent",
    model: "fixture",
    effort: "low",
    text: "Reviewed the report brief.",
    draftDiscussion: true,
    awaitingAnswer: false,
    awaitingOwnerAnswer: false,
  };
  cli(root, ["chat", id], { ...reply, revision: running.revision }, "CHAT_CHANGED");
  const current: Task = cli(root, discuss, { revision: queued.revision, phase: "running" });
  const pending: Task = cli(root, ["chat", id], { ...reply, revision: current.revision });
  assert.equal(pending.draftConfirmed, false);
  assert.equal(pending.awaitingAnswer, true);
  assert.equal(pending.history.at(-1)?.action, "draft-discussion-settled");
  assert.equal(pending.history.some(event => event.expertMessage?.replyTo === other.sequence), false);
  assert.equal(cli(root, ["show", id, "--compact"]).questionAudience, "manager");
  cli(root, ["approve", id], { revision: pending.revision }, "TASK_AWAITING_ANSWER");
});

test("expert reassessment waits for the current brief and applies new assignments at the next start", async t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const local = "Synchronize local Git branches.";
  const card = cli(root, ["create"], {
    title: "Synchronize changes", description: local, criteria: [local], workingDirectory: root,
  });
  const id = card.id;
  const show = () => cli(root, ["show", id]);
  const edit = (value: string) => cli(root, ["update", id], {
    revision: show().revision, actor: "user", description: value, criteria: [value], note: value, preserveStatus: true,
  });
  const decide = (revision: number, outcome: string, reason: string, fields = {}, error?: string) =>
    cli(root, ["expert-reassess", id], { revision, outcome, reason, ...fields }, error);
  const draft = edit("Synchronize local Git brances.");
  assert.equal(draft.status, "draft");
  assert.deepEqual(draft.expertPlanReview.previous.criteria, [local]);
  const corrected = edit(local);
  const kept = decide(corrected.revision, "editorial", "The typo changes no requirement.");
  assert.deepEqual(kept.expertTeam, card.expertTeam);
  assert.equal(kept.expertPlanReview, undefined);
  approveFixture(root, ["approve", id]);
  const server = edit("Synchronize branches through the server API.");
  assert.equal(server.status, "ready");
  cli(root, ["start", id], { revision: server.revision }, "EXPERT_PLAN_STALE");
  const queued = cli(root, ["start", id], { revision: server.revision, actor: "manager", queueExpertPlan: true });
  assert.equal(queued.task.status, "ready");
  const latest = edit("Synchronize branches through the server API and report conflicts.");
  decide(queued.task.revision, "reviewed", "An obsolete result", {}, "REVISION_CONFLICT");
  const missing = decide(latest.revision, "missing", "Assign an expert in server API authentication.");
  assert.match(missing.expertPlanReview.missing, /server API authentication/);
  assert.deepEqual(decide(missing.revision, "missing", missing.expertPlanReview.missing), missing);
  const checkCommand = "node check-api.mjs";
  const stage = {
    key: "verify-conflicts",
    expertId: "backend-developer",
    title: "Verify API conflicts",
    criteria: ["The conflict response matches the agreed API format."],
    outputs: ["Conflict report"],
  };
  const work = {
    lead: stage.expertId,
    reason: "Implement synchronization in the server API.",
    skills: ["workflow"],
    skillChecks: { workflow: { command: checkCommand } },
    stages: [stage],
  };
  const reviewer = { lead: "api-qa", reason: "Verify API conflicts.", stages: [] };
  const assessed = decide(missing.revision, "reviewed", "The backend specialist covers the API.", { work, review: reviewer });
  assert.equal(assessed.expertLaunchRequested, true);
  assert.equal(assessed.expertPlanReview, undefined);
  const started = cli(root, ["start", id, "--compact"], { revision: assessed.revision, launchDetails: true });
  assert.equal(started.task.expertTeam.work.lead, work.lead);
  assert.equal(started.task.expertTeam.review.lead, reviewer.lead);
  assert.deepEqual(started.task.criteria, latest.criteria);
  assert.equal(show().expertLaunchRequested, undefined);

  const evidence = skillEvidence(root, "work", randomUUID(), id);
  const threadId = randomUUID();
  const observeCheck = (itemId: string, method: "item/started" | "item/completed" = "item/completed") => {
    const item = { id: itemId, type: "commandExecution", command: checkCommand };
    evidence.observe({
      method,
      params: {
        threadId,
        item: method === "item/started" ? { ...item, status: "inProgress" } : { ...item, status: "completed", exitCode: 0 },
      },
    }, threadId);
  };
  const finishStage = (revision: number, result: string) => {
    const assignment = { revision, actor: "agent", phase: "work", key: stage.key };
    cli(root, ["expert-stage", id], { ...assignment, state: "running" });
    cli(root, ["expert-stage", id], {
      ...assignment, state: "done", result, outputs: { "Conflict report": result },
    });
  };
  observeCheck("initial-check", "item/started");
  observeCheck("initial-check");
  assert.ok((await evidence.verify({ revision: started.task.revision })).ok);
  finishStage(started.task.revision, "The API reports a plain-text conflict.");
  const completed = show();
  assert.equal(completed.expertStageStatus.work[0].state, "done");
  const priorResult = completed.history.findLast((event: Task["history"][number]) => event.expertStageRun?.state === "done");

  const priority = cli(root, ["update", id], { revision: started.task.revision, priority: "high", tags: ["api"] });
  assert.equal(priority.expertPlanReview, undefined);
  assert.deepEqual(priority.expertTeam, assessed.expertTeam);
  const typo = edit("Synchronize brances through the server API and report conflicts.");
  decide(typo.revision, "editorial", "The typo changes no requirement.");
  assert.equal(show().expertStageStatus.work[0].state, "done");

  const sameTeam = edit("Synchronize branches through the server API and report conflicts in JSON.");
  observeCheck("pre-assessment-check", "item/started");
  observeCheck("pre-assessment-check");
  assert.ok((await evidence.verify({ revision: sameTeam.revision })).ok);
  observeCheck("still-running-old-check", "item/started");
  const confirmed = decide(sameTeam.revision, "reviewed", "The same team covers the JSON error format.");
  assert.deepEqual(confirmed.expertTeam, assessed.expertTeam);
  assert.equal(confirmed.discussionReturn, undefined);
  assert.equal(confirmed.nextExpertWork, undefined);
  const reopenedStage = show();
  assert.equal(reopenedStage.expertStageStatus.work[0].state, "ready");
  assert.deepEqual(reopenedStage.history.findLast((event: Task["history"][number]) => event.expertStageRun?.state === "done"),
    priorResult);

  const report = { summary: "Prepared changes", checks: ["API responds"], noChanges: true };
  const submit = (error?: string) => cli(root, ["submit", id], {
    ...report, token: cli(root, ["preview", id]).token,
  }, error);
  submit("SKILL_USE_REQUIRED");
  observeCheck("still-running-old-check", "item/started");
  observeCheck("still-running-old-check");
  const oldProof = await evidence.verify({ revision: confirmed.revision });
  assert.ok(!oldProof.ok && oldProof.error.code === "SKILL_USE_REQUIRED");
  observeCheck("completion-without-start");
  observeCheck("completion-without-start", "item/started");
  const unknownStart = await evidence.verify({ revision: confirmed.revision });
  assert.ok(!unknownStart.ok && unknownStart.error.code === "SKILL_USE_REQUIRED");
  observeCheck("json-check", "item/started");
  observeCheck("json-check");
  const freshProof = await evidence.verify({ revision: confirmed.revision });
  assert.ok(freshProof.ok && "skillItems" in freshProof.data);
  assert.deepEqual(freshProof.data.skillItems, { workflow: "json-check" });
  submit("EXPERT_STAGES_INCOMPLETE");
  finishStage(confirmed.revision, "The API reports a JSON conflict.");
  const submitted = submit();
  assert.equal(submitted.status, "review");
  cli(root, ["request-changes", id], { revision: submitted.revision, reason: "Continue work on the requested access check." });

  const incident = edit("Synchronize through the API and perform an independent security check.");
  const inbox = cli(root, ["expert-inbox", id], { actor: "agent" });
  assert.match(inbox.messages.at(-1).text, /current description and criteria/);
  const changedWork = { lead: work.lead, reason: "Implement the API and add an independent check.", stages: [{
    key: "security-check", expertId: "qa-engineer", title: "Verify API access", criteria: ["Access rules are checked."],
    outputs: ["Access report"],
  }] };
  const deferred = decide(incident.revision, "reviewed", "The new check requires a work stage.", { work: changedWork });
  assert.deepEqual(deferred.expertTeam.work, assessed.expertTeam.work);
  assert.equal(deferred.nextExpertWork.stages[0].key, "security-check");
  submit("EXPERT_RESTART_REQUIRED");
  writeFileSync(join(root, "work.txt"), "Saved during the previous run.");
  const next = cli(root, ["start", id], { revision: deferred.revision, discussionReturn: deferred.discussionReturn });
  assert.equal(next.cwd, started.cwd);
  assert.equal(readFileSync(join(next.cwd, "work.txt"), "utf8"), "Saved during the previous run.");
  assert.equal(next.task.expertTeam.work.stages[0].key, "security-check");
  const previousStage = assessed.expertTeam.work.stages[0];
  const reopened: Task = cli(root, ["show", id]);
  const appliedPlan = reopened.history.findLast(event => event.action === "expert-plan");
  assert.deepEqual(appliedPlan?.previousStageOutputs, {
    [previousStage.key]: { names: previousStage.outputs, artifacts: [] },
  });
  assert.deepEqual(next.task.criteria, incident.criteria);
  assert.equal(next.task.nextExpertWork, undefined);
});

test("run-log preserves a budget-interrupted turn in the history of a cancelled task", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Save an interrupted run" });
  const previousThreadId = "10000000-0000-0000-0000-000000000001";
  const currentThreadId = "10000000-0000-0000-0000-000000000002";
  cli(root, ["update", task.id], { codexThreadId: previousThreadId });
  cli(root, ["update", task.id], { actor: "user", previousCodexThreadId: previousThreadId, codexThreadId: currentThreadId });
  const cancelled = cli(root, ["cancel", task.id], { reason: "No longer needed" });
  const log = {
    entries: [{ id: "interrupted", type: "agentMessage", title: "", text: "Saved action", status: "completed" }],
    durationMs: 100,
    runThreadId: previousThreadId,
    budgetInterrupted: true,
  };
  for (const input of [
    { ...log, budgetInterrupted: undefined },
    { ...log, budgetInterrupted: "true" },
    { ...log, runThreadId: undefined },
    { ...log, runThreadId: previousThreadId + " " },
    { ...log, runThreadId: "10000000-0000-0000-0000-000000000003" },
  ]) {
    assert.equal(cli(root, ["run-log", task.id, "--compact"], input).runLogSequence, undefined);
  }
  const receipt = cli(root, ["run-log", task.id, "--compact"], log);
  assert.equal(receipt.runLogSequence, cancelled.history.length + 1);
  const saved = cli(root, ["show", task.id]);
  assert.equal(saved.status, "cancelled");
  assert.equal(saved.revision, cancelled.revision);
  assert.equal(saved.closedAt, cancelled.closedAt);
  assert.deepEqual(saved.history.slice(0, -1), cancelled.history);
  assert.deepEqual(saved.history.at(-1).run, log.entries);
  assert.equal(saved.history.at(-1).runThreadId, previousThreadId);
});

test("task chat stores messages and attachments together and archives the conversation", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Discuss export", questions: ["Which format?"] });
  const path = join(root, "sample.txt");
  const contents = "example attachment\n";
  writeFileSync(path, contents);
  const settings = { model: "fixture-model", effort: "medium" };
  const message = { ...settings, text: "Use this example.", attachmentSources: [{ path }] };
  cli(root, ["chat", task.id], { ...message, attachmentSources: [{ path }, { path: root }] }, "INVALID_INPUT");
  assert.equal(cli(root, ["show", task.id]).revision, task.revision);
  assert.ok(!existsSync(join(root, ".tasks", "attachments", task.id)));

  const sent = cli(root, ["chat", task.id], message);
  const file = sent.attachments[0].file;
  assert.deepEqual(sent.history[0], task.history[0]);
  assert.deepEqual(sent.history.at(-1).chat, { ...settings, files: [file] });
  const reply = { ...settings, actor: "agent", text: "Who should receive the export?", usage: { used: 32, limit: 256 },
    commentary: ["I have checked the export settings."], durationMs: 12_000,
    run: [{ id: "summary", type: "reasoning", title: "", text: "Checked the current export settings", status: "completed" }] };
  cli(root, ["chat", task.id], { ...reply, replyTo: 0 }, "CHAT_CHANGED");
  cli(root, ["chat", task.id], { ...reply, durationMs: -1, replyTo: sent.history.length - 1 }, "INVALID_INPUT");
  cli(root, ["chat", task.id], { ...reply, run: [{ ...reply.run[0], at: "invalid" }], replyTo: sent.history.length - 1 }, "INVALID_INPUT");
  const answered = cli(root, ["chat", task.id], { ...reply, replyTo: sent.history.length - 1 });
  assert.deepEqual(answered.history.at(-1).chat.usage, reply.usage);
  assert.deepEqual(answered.history.at(-1).chat.commentary, reply.commentary);
  assert.equal(answered.history.at(-1).durationMs, reply.durationMs);
  assert.deepEqual(answered.history.at(-1).run, reply.run);
  cli(root, ["chat", task.id], { ...reply, replyTo: sent.history.length - 1 }, "CHAT_CHANGED");
  const entries = [
    {
      id: "action", type: "commandExecution", title: "check", text: "Passed", status: "completed",
      at: "2026-11-20T12:00:00.000Z", threadId: "89a8fd97-2b31-4f76-b3e9-895bdc219a81",
      stageSessionId: "915f5a9d-9d17-4600-8d15-e20298d8ad01",
    },
    { id: "final", type: "agentMessage", phase: "final_answer", title: "", text: "Saved result", status: "completed" },
  ];
  cli(root, ["run-log", task.id], { entries, durationMs: -1 }, "INVALID_INPUT");
  cli(root, ["run-log", task.id], { entries: [{ ...entries[0], phase: "unknown" }] }, "INVALID_INPUT");
  cli(root, ["run-log", task.id], { entries: [{ ...entries[0], threadId: " " + entries[0].threadId }] }, "INVALID_INPUT");
  cli(root, ["run-log", task.id], { entries: [{ ...entries[0], stageSessionId: 12 }] }, "INVALID_INPUT");
  const runThreadId = "10000000-0000-0000-0000-000000000001";
  for (const invalid of [123, " " + runThreadId, runThreadId + "x", runThreadId.replace("10000000", "1000000z")]) {
    cli(root, ["run-log", task.id], { entries, runThreadId: invalid }, "INVALID_INPUT");
  }
  const loggedReceipt = cli(root, ["run-log", task.id, "--compact"], { entries, durationMs: 433_000, runThreadId });
  assert.equal(loggedReceipt.id, task.id);
  assert.equal(loggedReceipt.history, undefined);
  const logged = cli(root, ["show", task.id]);
  assert.equal(loggedReceipt.runLogSequence, logged.history.length);
  assert.equal(logged.history.length, answered.history.length + 1);
  assert.deepEqual(logged.history.at(-1).run, entries);
  assert.equal(logged.history.at(-1).runThreadId, runThreadId);
  const compact = cli(root, ["list", "--compact"]).tasks.find((entry: { id: string }) => entry.id === task.id);
  assert.equal(compact.revision, logged.revision);
  assert.equal(compact.historyLength, logged.history.length);
  assert.equal(compact.history, undefined);
  assert.deepEqual(cli(root, ["list"]).tasks.find((entry: { id: string }) => entry.id === task.id).history.at(-1).run, entries);
  assert.equal(logged.history.at(-1).durationMs, 433_000);

  const closing = cli(root, ["chat", task.id], { ...settings, text: "Cancel this task." });
  cli(root, ["cancel", task.id], { reason: "Archive the conversation" });
  let closed = cli(root, ["chat", task.id], { ...reply, text: "The task was cancelled.", replyTo: closing.history.length - 1 });
  assert.equal(closed.status, "cancelled");
  cli(root, ["chat", task.id], { ...reply, replyTo: closing.history.length - 1 }, "CHAT_CHANGED");
  const discussion = cli(root, ["chat", task.id], { ...settings, text: "Discuss the cancelled card." });
  assert.equal(discussion.status, "cancelled");
  closed = cli(root, ["chat", task.id], { ...reply, replyTo: discussion.history.length - 1 });
  cli(root, ["settings"], { archiveAfterDays: 0 });
  assert.deepEqual(cli(root, ["archive", "sweep"]).archived, [task.id]);
  assert.deepEqual(cli(root, ["show", task.id]).history, closed.history);
  assert.equal(cli(root, ["attachment", "read", task.id], { file }).base64, Buffer.from(contents).toString("base64"));
});

test("creating a board can initialize Git in the selected folder without changing its parent", t => {
  const parent = fixture(t, true);
  const selected = join(parent, "Selected board");
  mkdirSync(selected);
  const created = cli(selected, ["init"], { git: true });
  assert.equal(created.project, realpathSync(selected));
  assert.ok(existsSync(join(selected, ".git")));
  assert.ok(existsSync(join(selected, ".tasks", "board.json")));
  assert.ok(!existsSync(join(parent, ".tasks")));
  const task = cli(selected, ["create"], { title: "Keep this task" });
  assert.equal(cli(selected, ["init"], { git: true }).tasks[0].id, task.id);
  assert.equal(git(selected, "status", "--porcelain"), "?? AGENTS.md");
  const instructions = readFileSync(join(selected, "AGENTS.md"), "utf8");
  assert.match(instructions, /## Project rules/);
  assert.doesNotMatch(instructions, /ai-taskboard:workflow|AI Taskboard workflow/);
});

test("doctor restores an unindexed task with its tags and numbering does not reuse it", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Recover me", tags: ["Orphan"] });
  const indexPath = join(root, ".tasks", "board.json");
  const index = JSON.parse(readFileSync(indexPath, "utf8"));
  delete index.tasks[task.id];
  index.tags = [];
  index.nextId = 1;
  writeFileSync(indexPath, JSON.stringify(index));
  assert.equal(cli(root, ["create"], { title: "Next task" }).id, "T-0002");
  assert.deepEqual(cli(root, ["doctor"], { repair: true }).recovered, [task.id]);
  assert.equal(cli(root, ["show", task.id]).title, "Recover me");
  const snapshot = cli(root, ["list", "--tag", "orphan"]);
  assert.deepEqual(snapshot.tasks, [task]);
  assert.equal(snapshot.tags[0].name, "Orphan");
});

test("tag colors follow exact names only on first registration by a user or manager", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const card = cli(root, ["create"], {
    title: "Card editor",
    actor: "user",
    tags: ["КРИТИЧНО", "Важно", "В работе", "Критический путь", "Документация"],
  });
  const managed = cli(root, ["create"], plannedDraft({
    title: "Manager",
    actor: "manager",
    tags: ["critical", "High", "черновик", "Ready", "Blocked", "На проверке", "Done", "Отменено", "в РАБОТЕ"],
  }));
  assert.equal(managed.tags.at(-1), "В работе");
  const catalog = () => Object.fromEntries(cli(root, ["list"]).tags.map(
    ({ name, color }: { name: string; color: string }) => [name, color],
  ));
  const colors = catalog();
  assert.equal(colors.КРИТИЧНО, "#FF7466");
  assert.equal(colors.critical, colors.КРИТИЧНО);
  assert.equal(colors.Важно, "#EAC584");
  assert.equal(colors.High, colors.Важно);
  assert.equal(colors.черновик, "#A4ACC3");
  assert.equal(colors.Ready, "#C0A5F4");
  assert.equal(colors["В работе"], "#91B6F9");
  assert.equal(colors.Blocked, "#FF9BA6");
  assert.equal(colors["На проверке"], "#EAC584");
  assert.equal(colors.Done, "#86CFAD");
  assert.equal(colors.Отменено, "#A4ACC3");
  for (const name of ["Критический путь", "Документация"]) {
    assert.ok(["#7FC8D6", "#91B6F9", "#C0A5F4"].includes(colors[name]));
  }

  cli(root, ["tag", "set"], { name: "критично", color: "#123456" });
  const updated = cli(root, ["update", card.id], {
    revision: card.revision,
    priority: "low",
    tags: ["Критично", "Важно", "В работе"],
  });
  assert.equal(updated.priority, "low");
  const closed = cli(root, ["cancel", card.id], { reason: "Finished checking colors" });
  assert.equal(closed.status, "cancelled");
  assert.deepEqual(catalog(), { ...colors, КРИТИЧНО: "#123456" });
});

test("the board tag catalog migrates older tasks and shares names and colors across cards", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const active = cli(root, ["create"], { title: "Active task", tags: ["Интерфейс"] });
  const archived = cli(root, ["create"], { title: "Old task", tags: ["Отчёты"] });
  cli(root, ["cancel", archived.id], { reason: "Archive fixture" });
  cli(root, ["settings"], { archiveAfterDays: 0 });
  cli(root, ["archive", "sweep"]);
  const indexPath = join(root, ".tasks", "board.json");
  const index = JSON.parse(readFileSync(indexPath, "utf8"));
  delete index.tags;
  delete index.archive[archived.id].tags;
  const missingCatalog = JSON.stringify(index);
  writeFileSync(indexPath, missingCatalog);

  const snapshot = cli(root, ["list", "--tag", " ИНТЕРФЕЙС "]);
  assert.deepEqual(snapshot.tags.map((tag: { name: string }) => tag.name), ["Интерфейс", "Отчёты"]);
  assert.ok(snapshot.tags.every((tag: { color: string }) => /^#[0-9A-F]{6}$/.test(tag.color)));
  assert.deepEqual(snapshot.tasks, [active]);
  const matches = cli(root, ["list", "--archived", "--tag", "ОТЧЁТЫ"]).archived;
  assert.deepEqual(matches.map((task: { id: string }) => task.id), [archived.id]);
  assert.deepEqual(matches[0].tags, ["Отчёты"]);
  assert.equal(readFileSync(indexPath, "utf8"), missingCatalog);

  const name = "Ошибки";
  assert.deepEqual(cli(root, ["tag", "ensure"], { name, color: "#86cfad" }), { name, color: "#86CFAD" });
  assert.deepEqual(cli(root, ["tag", "ensure"], { name: "ОШИБКИ", color: "#F196B2" }), { name, color: "#86CFAD" });
  cli(root, ["tag", "set"], { name, color: "green" }, "INVALID_INPUT");
  const updated = cli(root, ["update", active.id], { tags: [" ошибки ", "ОШИБКИ"], revision: active.revision });
  assert.deepEqual(updated.tags, [name]);
  cli(root, ["update", active.id], { tags: ["Stale tag"], revision: active.revision }, "REVISION_CONFLICT");
  cli(root, ["tag", "set"], { name: "ошибки", color: "#91B6F9" });
  assert.deepEqual(cli(root, ["show", active.id]), { ...updated, artifacts: [], skillCommandLimits: [],
    approvalRequirements: [], openOwnerQuestionSequences: [], expertStageStatus: { work: [], review: [] } });
  cli(root, ["update", active.id], { tags: [], revision: updated.revision });
  const empty = cli(root, ["list", "--tag", name]);
  assert.deepEqual(empty.tasks, []);
  assert.ok(empty.tags.some((tag: { name: string; color: string }) => tag.name === name && tag.color === "#91B6F9"));
  assert.ok(!empty.tags.some((tag: { name: string }) => tag.name === "Stale tag"));
  assert.deepEqual(cli(root, ["tag", "set"], { name, color: "#12ab34" }), { name, color: "#12AB34" });
  assert.equal(cli(root, ["list"]).tags.find((tag: { name: string }) => tag.name === name).color, "#12AB34");
  cli(root, ["tag", "set"], { name, color: "#12AB34FF" }, "INVALID_INPUT");
  const closed = cli(root, ["cancel", active.id], { reason: "No longer needed" });
  const retagged = cli(root, ["tag", "assign", active.id], { tags: [name], revision: closed.revision });
  assert.equal(retagged.status, "cancelled");
  assert.equal(retagged.closedAt, closed.closedAt);
  assert.deepEqual(retagged.tags, [name]);
  cli(root, ["tag", "assign", active.id], { tags: [], revision: closed.revision }, "REVISION_CONFLICT");

  const legacyIndex = JSON.parse(readFileSync(indexPath, "utf8"));
  legacyIndex.tags = [
    { name: "Интерфейс", color: "blue" },
    { name: "Отчёты", color: "pink" },
    { name, color: "green", customColor: "#12ab34" },
  ];
  const legacyCatalog = JSON.stringify(legacyIndex);
  writeFileSync(indexPath, legacyCatalog);
  const migrated = [
    { name: "Интерфейс", color: "#91B6F9" },
    { name: "Отчёты", color: "#F196B2" },
    { name, color: "#12AB34" },
  ];
  assert.deepEqual(cli(root, ["list"]).tags, migrated);
  assert.deepEqual(cli(root, ["list", "--compact"]).tags, migrated);
  assert.equal(readFileSync(indexPath, "utf8"), legacyCatalog);
  cli(root, ["tag", "set"], { name, color: "#12AB34" });
  assert.deepEqual(JSON.parse(readFileSync(indexPath, "utf8")).tags, migrated);
});

test("automated creation requires topic tags before saving", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  for (const actor of ["agent", undefined, "manager"]) {
    const draft = { title: "Verify backups", actor };
    for (const tags of [undefined, [], [" "], ["Backups", "\t"]]) {
      const error = cli(root, ["create"], { ...draft, tags }, "TASK_TAGS_REQUIRED");
      assert.match(error.message, /non-blank tag/);
    }
  }
  const empty = cli(root, ["list"]);
  assert.deepEqual(empty.tasks, []);
  assert.deepEqual(empty.tags, []);
  for (const actor of ["agent", undefined, "manager"]) {
    const card = cli(root, ["create"], { title: "Verify backups", actor, tags: ["Backups", "backups"] });
    assert.deepEqual(card.tags, ["Backups"]);
    assert.equal(card.history[0].actor, actor ?? "agent");
  }
  assert.equal(cli(root, ["list"]).tags.length, 1);
  const manual = cli(root, ["create"], { title: "Personal notes", actor: "user" });
  const path = join(root, ".tasks", "tasks", manual.id + ".json");
  const legacy = JSON.parse(readFileSync(path, "utf8"));
  legacy.history[0].actor = "agent";
  const saved = JSON.stringify(legacy);
  writeFileSync(path, saved);
  assert.deepEqual(cli(root, ["show", manual.id]).tags, []);
  assert.equal(readFileSync(path, "utf8"), saved);
});

test("manager tags reuse exactly the known Russian names and preserve explicit names", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const tags = ["Performance", "Tests", "Codex", "storage"];
  const english = cli(root, ["create"], plannedDraft({ title: "English board", actor: "manager", tags }));
  assert.deepEqual(english.tags, tags);
  for (const name of ["Производительность", "Автоматические тесты"]) {
    cli(root, ["tag", "ensure"], { name, color: "#123456" });
  }
  const created = cli(root, ["create"], plannedDraft({
    title: "Russian catalog",
    actor: "manager",
    tags: [...tags, "автоматические тесты"],
  }));
  assert.deepEqual(created.tags, ["Производительность", "Автоматические тесты", "Codex", "storage"]);
  const updated = cli(root, ["update", created.id], {
    actor: "manager",
    revision: created.revision,
    tags,
    exactTags: ["Tests"],
    note: "Keep the owner's exact name.",
  });
  assert.deepEqual(updated.tags, ["Производительность", "Tests", "Codex", "storage"]);
  const manual = cli(root, ["create"], { title: "Explicit UI assignment", actor: "user", tags });
  assert.deepEqual(manual.tags, tags);

  const ordinary = fixture(t);
  cli(ordinary, ["init"], { boardType: "manual" });
  cli(ordinary, ["tag", "ensure"], { name: "Автоматические тесты", color: "#123456" });
  // Omit the agent plan injected by the fixture, and let the board choose its default column.
  const item = cli(ordinary, ["create"], {
    title: "Manual board",
    actor: "manager",
    tags: ["Tests"],
    initialStatus: undefined,
  });
  assert.deepEqual(item.tags, ["Автоматические тесты"]);
  const edited = cli(ordinary, ["update", item.id], {
    revision: item.revision,
    actor: "manager",
    tags: ["Tests", "Runtime"],
  });
  assert.deepEqual(edited.tags, ["Автоматические тесты", "Runtime"]);
  assert.equal(edited.status, item.status);
});

test("tag merge preview protects board scope and revisions and updates persisted filters", t => {
  const root = fixture(t);
  const other = fixture(t);
  const pair = { source: "tests", target: "Автотесты" };
  for (const board of [root, other]) {
    cli(board, ["init"]);
    cli(board, ["tag", "ensure"], { name: pair.target, color: "#123456" });
    cli(board, ["tag", "ensure"], { name: pair.source, color: "#ABCDEF" });
  }
  const foreign = cli(other, ["tag", "merge-preview"], pair);
  assert.equal(foreign.count, 0);
  cli(root, ["tag", "merge"], { ...pair, token: foreign.token }, "REVISION_CONFLICT");
  cli(root, ["tag", "merge-preview"], { ...pair, target: " TESTS " }, "INVALID_INPUT");
  const draft = cli(root, ["create"], { title: "Both tags", tags: [pair.source, pair.target, "Codex"] });
  const archived = cli(root, ["create"], { title: "Archived", tags: [pair.source] });
  cli(root, ["cancel", archived.id], { reason: "Archive fixture" });
  cli(root, ["archive", "cancelled"]);
  const cancelled = cli(root, ["create"], { title: "Cancelled", tags: [pair.source] });
  const closed = cli(root, ["cancel", cancelled.id], { reason: "Keep on board" });

  const before = cli(root, ["list"]);
  const preview = cli(root, ["tag", "merge-preview"], pair);
  assert.equal(preview.count, 3);
  assert.deepEqual(cli(root, ["list"]), before);
  cli(root, ["tag", "merge"], { ...pair, token: foreign.token }, "REVISION_CONFLICT");

  cli(root, ["update", draft.id], { revision: draft.revision, tags: [...draft.tags, "CLI"] });
  cli(root, ["tag", "merge"], { ...pair, token: preview.token }, "REVISION_CONFLICT");
  assert.equal(cli(root, ["list", "--tag", pair.source]).tasks.length, 2);
  const current = cli(root, ["tag", "merge-preview"], pair);
  assert.deepEqual(cli(root, ["tag", "merge"], { ...pair, token: current.token }), { count: 3 });
  cli(root, ["tag", "merge"], { ...pair, token: current.token }, "INVALID_INPUT");

  const result = cli(root, ["list", "--tag", pair.target]);
  assert.deepEqual(result.tags.find((tag: { name: string }) => tag.name === pair.target), {
    name: pair.target,
    color: "#123456",
  });
  assert.ok(!result.tags.some((tag: { name: string }) => tag.name === pair.source));
  assert.deepEqual(result.tasks.find((task: Task) => task.id === draft.id).tags, [pair.target, "Codex", "CLI"]);
  assert.deepEqual(cli(root, ["show", archived.id]).tags, [pair.target]);
  assert.equal(cli(root, ["show", cancelled.id]).closedAt, closed.closedAt);
  assert.deepEqual(cli(root, ["list", "--archived", "--tag", pair.target]).archived[0].tags, [pair.target]);
  assert.deepEqual(cli(root, ["list", "--archived", "--tag", pair.source]).archived, []);
  assert.deepEqual(cli(root, ["list", "--tag", pair.source]).tasks, []);
  assert.deepEqual(cli(other, ["tag", "merge-preview"], pair), foreign);
});

for (const legacyRoot of [".taskboard-worktrees", ".tasks/worktrees"]) test("worktree migration preserves files, isolates siblings and supports cleanup: " + legacyRoot, t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const legacy = cli(root, ["create"], { title: "Already started", criteria: ["Keep local files."] });
  const next = cli(root, ["create"], { title: "Start in Elevated", criteria: ["Create a worktree."] });
  approveFixture(root, ["approve", legacy.id]);
  approveFixture(root, ["approve", next.id]);
  const initial = cli(root, ["start", legacy.id]).worktree;
  const old = join(root, legacyRoot, legacy.id);
  mkdirSync(dirname(old), { recursive: true });
  git(root, "worktree", "move", initial, old);
  writeFileSync(join(old, "source.txt"), "staged\n");
  git(old, "add", "source.txt");
  writeFileSync(join(old, "notes.local"), "unsaved notes\n");
  const before = git(old, "status", "--porcelain", "--ignored");
  cli(root, ["pause", legacy.id]);

  const other = cli(root, ["start", next.id], { isolatedWorktree: true });
  const target = join(root, ".worktrees", legacy.id);
  mkdirSync(target);
  cli(root, ["start", legacy.id], { isolatedWorktree: true }, "WORKTREE_COLLISION");
  assert.equal(cli(root, ["show", legacy.id]).status, "ready");
  assert.equal(git(old, "status", "--porcelain", "--ignored"), before);
  rmdirSync(target);

  const moved = cli(root, ["start", legacy.id], { isolatedWorktree: true });
  assert.equal(moved.worktree, realpathSync(target));
  assert.equal(other.worktree, realpathSync(join(root, ".worktrees", next.id)));
  assert.ok(!existsSync(old));
  assert.equal(cli(moved.worktree, ["show", legacy.id]).git.worktree, moved.worktree);
  assert.equal(cli(root, ["start", legacy.id]).worktree, moved.worktree);
  assert.equal(git(moved.worktree, "status", "--porcelain", "--ignored"), before);
  assert.equal(readFileSync(join(moved.worktree, "notes.local"), "utf8"), "unsaved notes\n");
  assert.equal(git(root, "status", "--porcelain"), "");

  cli(root, ["cancel", next.id], { reason: "Check cleanup" });
  assert.equal(cli(root, ["cleanup", next.id]).removed, false);
  assert.ok(!existsSync(other.worktree));
  assert.ok(existsSync(moved.worktree));
});

test("migration waits for a live provider and retries after it releases the worktree", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const card = cli(root, ["create"], { title: "Protect a live provider", criteria: ["Keep its working directory."] });
  approveFixture(root, ["approve", card.id]);
  const started = cli(root, ["start", card.id]);
  const legacy = join(root, ".taskboard-worktrees", card.id);
  mkdirSync(dirname(legacy));
  git(root, "worktree", "move", started.worktree, legacy);
  const runtime = join(root, ".tasks", "runtime.json");
  writeFileSync(runtime, JSON.stringify([{ kind: "provider", task: card.id, pid: process.pid }]));
  assert.equal(cli(root, ["start", card.id]).worktree, realpathSync(legacy));
  assert.ok(existsSync(legacy));
  writeFileSync(runtime, "[]");
  assert.equal(cli(root, ["start", card.id]).worktree, realpathSync(join(root, ".worktrees", card.id)));
  assert.ok(!existsSync(legacy));
});

test("linked worktrees share the board and cleanup preserves local files and the branch", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Change source", criteria: ["Source changes."] });
  approveFixture(root, ["approve", task.id]);
  const started = cli(root, ["start", task.id]);
  const initialStart = cli(root, ["metrics", task.id]).starts[0];
  assert.deepEqual(initialStart, { at: started.task.history.at(-1).at, ...started.task.history.at(-1).startTiming });
  assert.ok(Number.isSafeInteger(initialStart.lockWaitMs) && initialStart.lockWaitMs >= 0);
  assert.ok(Number.isSafeInteger(initialStart.gitWorktreeAddMs) && initialStart.gitWorktreeAddMs >= 0);
  assert.ok(initialStart.prepareMs >= initialStart.gitWorktreeAddMs);
  let worktree = started.worktree;
  assert.equal(realpathSync(worktree), realpathSync(join(root, ".worktrees", task.id)));
  assert.equal(cli(worktree, ["show", task.id]).status, "in_progress");
  assert.equal(cli(worktree, ["start", task.id]).worktree, worktree);
  assert.equal(cli(root, ["metrics", task.id]).starts.length, 1);
  assert.equal(git(root, "status", "--porcelain"), "");
  const progress = cli(worktree, ["progress", task.id, "--compact"], { summary: "Started", nextStep: "Edit the source" });
  assert.equal(progress.summary, "Started");
  assert.equal(progress.nextStep, "Edit the source");
  assert.equal(progress.status, "in_progress");
  assert.equal(progress.history, undefined);
  assert.equal(cli(root, ["start", task.id]).worktree, worktree);
  const paused = cli(root, ["pause", task.id, "--compact"]);
  assert.equal(paused.status, "ready");
  assert.equal(paused.history, undefined);
  assert.equal(cli(root, ["start", task.id]).worktree, worktree);
  const blocked = cli(worktree, ["block", task.id, "--compact"], { reason: "Missing input", condition: "Receive input" });
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(blocked.blocked, { reason: "Missing input", condition: "Receive input" });
  assert.equal(blocked.history, undefined);
  const resumed = cli(worktree, ["resume", task.id, "--compact"], { reason: "Received input" });
  assert.equal(resumed.status, "in_progress");
  assert.equal(resumed.history, undefined);
  const stored = cli(worktree, ["show", task.id]);
  assert.equal(stored.revision, resumed.revision);
  assert.equal(stored.history.at(-1).text, "Received input");
  const moved = join(root, ".worktrees", "moved task worktree");
  git(root, "worktree", "move", worktree, moved);
  worktree = realpathSync(moved);
  assert.equal(cli(root, ["show", task.id]).git.worktree, worktree);
  assert.equal(cli(root, ["start", task.id]).worktree, worktree);
  writeFileSync(join(worktree, "notes.local"), "Local notes");
  cli(root, ["cancel", task.id], { reason: "No longer needed" });
  cli(root, ["cleanup", task.id], undefined, "DIRTY_WORKTREE");
  assert.ok(existsSync(join(worktree, "notes.local")));
  rmSync(join(worktree, "notes.local"));
  assert.equal(cli(root, ["cleanup", task.id]).removed, true);
  assert.ok(!existsSync(worktree));
  mkdirSync(started.worktree);
  assert.equal(cli(root, ["show", task.id]).git.worktree, undefined);
  assert.equal(git(root, "rev-parse", started.task.git.branch), started.task.git.base);
});

test("starting on a branch without commits creates an empty base and preserves the index", t => {
  const root = fixture(t);
  cli(root, ["init"], { git: true });
  git(root, "config", "user.useConfigOnly", "true");
  const branch = git(root, "symbolic-ref", "HEAD");
  writeFileSync(join(root, "staged.txt"), "staged contents\n");
  writeFileSync(join(root, "local.txt"), "local contents\n");
  git(root, "add", "staged.txt");
  const before = git(root, "status", "--porcelain");
  const draft = cli(root, ["create"], { title: "Start task", criteria: ["Task has its own worktree."] });
  const ready = approveFixture(root, ["approve", draft.id]);
  cli(root, ["start", ready.id], { target: "missing" }, "TARGET_HAS_NO_COMMIT");
  assert.equal(git(root, "for-each-ref"), "");

  const { task, worktree } = cli(root, ["start", ready.id], { target: branch });
  assert.equal(task.status, "in_progress");
  assert.equal(task.git.target, branch);
  assert.equal(git(root, "rev-parse", "HEAD"), task.git.base);
  assert.equal(git(worktree, "rev-parse", "HEAD"), task.git.base);
  assert.equal(git(root, "ls-tree", "-r", "HEAD"), "");
  assert.equal(git(root, "status", "--porcelain"), before);
  assert.equal(git(root, "show", ":staged.txt"), "staged contents");
  assert.equal(readFileSync(join(root, "local.txt"), "utf8"), "local contents\n");
  assert.equal(cli(root, ["start", ready.id]).worktree, worktree);
  assert.equal(git(root, "rev-list", "--count", "HEAD"), "1");
});

test("failed start without a branch or worktree keeps the ready task editable", t => {
  const root = fixture(t, true);
  git(root, "branch", "ai-taskboard");
  cli(root, ["init"]);
  const draft = cli(root, ["create"], { title: "Start task", criteria: ["Task has its own worktree."] });
  const ready = approveFixture(root, ["approve", draft.id]);
  cli(root, ["start", ready.id], undefined, "GIT_FAILED");
  assert.equal(cli(root, ["show", ready.id]).status, "ready");
  assert.equal(git(root, "branch", "--list", "ai-taskboard/" + ready.id), "");
  assert.ok(!existsSync(join(root, ".tasks", "worktrees", ready.id)));
  assert.equal(cli(root, ["cancel", ready.id], { reason: "The task is no longer needed" }).status, "cancelled");
  assert.ok(!existsSync(join(root, ".tasks", "pending", ready.id + ".json")));
});

for (const restoring of [false, true]) test(
  (restoring ? "a restored worktree checkout" : "a new worktree checkout") + " releases the board while its own start remains reserved", t => {
  const root = fixture(t, true);
  const restored = restoring ? returnedWorktree(root) : undefined;
  if (!restored) cli(root, ["init"]);
  const ready = (title: string) => approveFixture(root, ["approve", cli(root, ["create"], {
    title, criteria: ["The worktree was created."],
  }).id]);
  const task = restored?.ready ?? ready("Slow checkout");
  const other = ready("Independent checkout");
  cli(root, ["settings"], { autoMode: true });
  const pending = join(root, ".tasks", "pending", task.id + ".json");
  const startLock = join(root, ".tasks", "pending", task.id + ".start.sqlite");
  const preload = `
    import assert from "node:assert/strict";
    import child from "node:child_process";
    import { existsSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { DatabaseSync } from "node:sqlite";
    const spawnSync = child.spawnSync;
    const run = (args, input) => {
      const result = spawnSync(process.execPath, args, {
        input: JSON.stringify(input), encoding: "utf8", windowsHide: true, timeout: 18000,
      });
      assert.ifError(result.error);
      return JSON.parse(result.stdout);
    };
    child.spawnSync = (command, args, options) => {
      const gitArgs = args?.[0] === "-c" ? args.slice(2) : args;
      if (command === "git" && gitArgs[0] === "worktree" && gitArgs[1] === "add") {
        const independent = run(${JSON.stringify(commandArgs(root, ["start", other.id]))});
        assert.equal(independent.data?.task.status, "in_progress", JSON.stringify(independent));
        assert.ok(existsSync(${JSON.stringify(pending)}));
        const lock = new DatabaseSync(${JSON.stringify(startLock)});
        try { assert.throws(() => lock.exec("BEGIN IMMEDIATE"), { errcode: 5 }); }
        finally { lock.close(); }
        const cancelled = run(${JSON.stringify(commandArgs(root, ["cancel", task.id], {}))}, { reason: "Concurrent cancellation" });
        assert.equal(cancelled.error?.code, "PENDING_OPERATION");
        const sent = run(${JSON.stringify(commandArgs(root, ["manager-message", task.id], {}))}, { text: "Arrived during checkout" });
        assert.equal(sent.ok, true, JSON.stringify(sent));
        const off = run(${JSON.stringify(commandArgs(root, ["settings"], {}))}, { autoMode: false });
        assert.equal(off.data.autoMode, false);
      }
      return spawnSync(command, args, options);
    };
    syncBuiltinESMExports();
  `;
  const result = spawnSync(process.execPath, [
    "--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64"),
    ...commandArgs(root, ["start", task.id], {}),
  ], { env, input: JSON.stringify({ autoMode: true, revision: task.revision }), encoding: "utf8", windowsHide: true, timeout: 40_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).error.code, "AUTO_MODE_DISABLED");
  assert.equal(cli(root, ["show", task.id]).status, "ready");
  assert.ok(existsSync(pending));
  const started = cli(root, ["start", task.id]);
  assert.equal(started.task.status, "in_progress");
  assert.ok(started.task.history.some((event: { action: string; text?: string }) =>
    event.action === "coordination" && event.text === "Arrived during checkout"));
  assert.equal(cli(root, ["start", task.id]).worktree, started.worktree);
  assert.equal(cli(root, ["metrics", task.id]).starts.length, restoring ? 2 : 1);
  assert.ok(!existsSync(pending));
});

test("new worktrees use the Windows checkout default and honor an explicit Git setting", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  for (const configured of [false, true]) {
    if (configured) git(root, "config", "--local", "checkout.workers", "1");
    const draft = cli(root, ["create"], { title: "Verify checkout options", criteria: ["Worktree ready"] });
    const ready = approveFixture(root, ["approve", draft.id]);
    const trace = join(root, ".tasks", ready.id + "-checkout.jsonl");
    const started = spawnSync(process.execPath, commandArgs(root, ["start", ready.id]), {
      env: { ...env, GIT_TRACE2_EVENT: trace }, encoding: "utf8", windowsHide: true,
    });
    assert.ifError(started.error);
    assert.equal(started.status, 0, started.stdout + started.stderr);
    const worktree = JSON.parse(started.stdout).data.worktree;
    const events = readFileSync(trace, "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as { event: string; argv?: string[] });
    const checkout = events.find(event => event.event === "start" &&
      event.argv?.includes("worktree") && event.argv.includes("add"));
    assert.ok(checkout?.argv);
    assert.equal(checkout.argv.includes("checkout.workers=4"),
      process.platform === "win32" && availableParallelism() >= 4 && !configured);
    assert.equal(git(worktree, "status", "--porcelain"), "");
  }
  assert.equal(git(root, "config", "--get", "checkout.workers"), "1");
});

test("parallel processes receive unique task IDs and share one catalog entry per tag", async t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const tasks = await Promise.all(Array.from({ length: 8 }, async (_, index) => {
    const input = plannedDraft({ title: "Parallel " + index, tags: [index % 2 ? "Shared" : "SHARED", "Tag " + index] });
    const child = spawn(process.execPath, commandArgs(root, ["create"], input), {
      env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    child.stdin.end(JSON.stringify(input));
    let out = "";
    let err = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { err += chunk; });
    const [code] = await once(child, "close");
    assert.equal(code, 0, out || err);
    return JSON.parse(out).data;
  }));
  assert.equal(new Set(tasks.map(task => task.id)).size, 8);
  assert.equal(new Set(tasks.map(task => task.tags[0])).size, 1);
  const snapshot = cli(root, ["list", "--tag", "shared"]);
  assert.equal(snapshot.tasks.length, 8);
  assert.equal(snapshot.tags.length, 9);
});

test("schedule pause persists across CLI processes, rejects stale automatic starts and survives manual completion", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { autoMode: true });
  for (const rule of [{ everyMinutes: 60 }, { time: "09:00" }, { time: "09:00", weekday: 1 },
    { time: "09:00", dayOfMonth: 31 }, { time: "09:00", dayOfMonth: 29, month: 2 }]) {
    const created = cli(root, ["create"], { title: "Recurring", criteria: ["Checked"], schedule: rule, workingDirectory: root });
    let task = approveFixture(root, ["approve", created.id]);
    task.schedule.nextAt = "2000-01-01T00:00:00.000Z";
    const path = join(root, ".tasks", "tasks", task.id + ".json");
    writeFileSync(path, JSON.stringify(task));
    const paused = cli(root, ["update", task.id], { revision: task.revision, schedulePaused: true });
    assert.deepEqual(paused.schedule, { ...task.schedule, paused: true });
    assert.equal(cli(root, ["list", "--compact"]).tasks.find((entry: Task) => entry.id === task.id).schedule.paused, true);
    cli(root, ["start", task.id], { revision: paused.revision, scheduled: true }, "INVALID_TRANSITION");
    cli(root, ["start", task.id], { revision: paused.revision, autoMode: true }, "INVALID_TRANSITION");
    cli(root, ["update", task.id], { revision: task.revision, schedulePaused: false }, "REVISION_CONFLICT");
    const started = cli(root, ["start", task.id], { revision: paused.revision }).task;
    assert.equal(started.schedule.paused, true);
    const changed = cli(root, ["update", task.id], { revision: started.revision, schedulePaused: false });
    const runningPaused = cli(root, ["update", task.id], { revision: changed.revision, schedulePaused: true });
    assert.equal(runningPaused.status, "in_progress");
    const completed = cli(root, ["progress", task.id], { summary: "Pass finished", nextStep: "Wait" });
    assert.equal(completed.status, "ready");
    assert.equal(completed.schedule.paused, true);
    const resumed = cli(root, ["update", task.id], { revision: completed.revision, schedulePaused: false });
    assert.equal(resumed.schedule.paused, false);
    assert.ok(Date.parse(resumed.schedule.nextAt) > Date.now());
    const expectedNext = nextScheduledRun(rule, new Date(resumed.updatedAt));
    assert.ok(Math.abs(Date.parse(resumed.schedule.nextAt) - Date.parse(expectedNext)) < 100);
    assert.deepEqual({ ...resumed.schedule, nextAt: expectedNext }, { ...rule, paused: false, nextAt: expectedNext });
    cli(root, ["start", task.id], { revision: resumed.revision, scheduled: true }, "INVALID_TRANSITION");
    cli(root, ["start", task.id], { revision: resumed.revision }, "INVALID_TRANSITION");
    cli(root, ["update", task.id], { schedulePaused: "true" }, "INVALID_INPUT");
  }
  const plain = cli(root, ["create"], { title: "Plain" });
  cli(root, ["update", plain.id], { schedulePaused: true }, "INVALID_INPUT");
  const dependent = cli(root, ["create"], { title: "Dependent", criteria: ["Checked"], schedule: { everyMinutes: 60 }, dependencies: [plain.id], workingDirectory: root });
  approveFixture(root, ["approve", dependent.id]);
  const paused = cli(root, ["update", dependent.id], { schedulePaused: true });
  cli(root, ["start", dependent.id], { revision: paused.revision }, "DEPENDENCIES_INCOMPLETE");
  const changed = cli(root, ["update", dependent.id], { schedule: { time: "10:00" } });
  assert.equal(changed.schedule.paused, true);
  assert.deepEqual(changed.dependencies, [plain.id]);
});

test("concurrent scheduler start and pause serialize on the board lock", async t => {
  const root = fixture(t);
  cli(root, ["init"]);
  for (const schedule of [{ everyMinutes: 1 }, { time: "09:00" }]) {
    const created = cli(root, ["create"], { title: "Race", criteria: ["Checked"], schedule, workingDirectory: root });
    const task = approveFixture(root, ["approve", created.id]);
    task.schedule.nextAt = "2000-01-01T00:00:00Z";
    writeFileSync(join(root, ".tasks/tasks", task.id + ".json"), JSON.stringify(task));
    const run = async (args: string[], input: object) => {
      const child = spawn(process.execPath, commandArgs(root, args, input), { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", chunk => { output += chunk; });
      child.stdin.end(JSON.stringify(input));
      await once(child, "close");
      return JSON.parse(output);
    };
    const [start, pause] = await Promise.all([
      run(["start", task.id], { revision: task.revision, scheduled: true }),
      run(["update", task.id], { revision: task.revision, schedulePaused: true }),
    ]);
    assert.ok(start.ok || pause.ok);
    if (pause.ok) assert.equal(start.ok, false);
    else {
      assert.equal(pause.error.code, "REVISION_CONFLICT");
      const current = cli(root, ["show", task.id]);
      cli(root, ["update", task.id], { revision: current.revision, schedulePaused: true });
    }
    const current = cli(root, ["show", task.id]);
    assert.equal(current.schedule.paused, true);
    assert.equal(current.status, start.ok ? "in_progress" : "ready");
    cli(root, ["start", task.id], { revision: current.revision, scheduled: true }, "INVALID_TRANSITION");
  }
});

test("a recurring card starts only when due and approved and keeps its history for the next pass", t => {
  const monday = new Date(2026, 10, 16, 9);
  assert.equal(nextScheduledRun({ time: "09:00" }, monday), new Date(2026, 10, 17, 9).toISOString());
  assert.equal(nextScheduledRun({ time: "09:00", weekday: 1 }, monday), new Date(2026, 10, 23, 9).toISOString());
  assert.equal(nextScheduledRun({ everyMinutes: 90 }, monday), new Date(2026, 10, 16, 10, 30).toISOString());
  assert.equal(nextScheduledRun({ everyMinutes: 30 }, new Date(2026, 10, 16, 10, 1), monday.toISOString()), new Date(2026, 10, 16, 10, 30).toISOString());
  const monthly = { time: "09:00", dayOfMonth: 31 };
  assert.equal(nextScheduledRun(monthly, new Date(2027, 0, 30)), new Date(2027, 0, 31, 9).toISOString());
  assert.equal(nextScheduledRun(monthly, new Date(2027, 0, 31, 9)), new Date(2027, 1, 28, 9).toISOString());
  assert.equal(nextScheduledRun(monthly, new Date(2027, 1, 28, 9)), new Date(2027, 2, 31, 9).toISOString());
  assert.equal(nextScheduledRun(monthly, new Date(2027, 11, 31, 9)), new Date(2028, 0, 31, 9).toISOString());
  const yearly = { time: "09:00", dayOfMonth: 29, month: 2 };
  assert.equal(nextScheduledRun(yearly, new Date(2026, 11, 1)), new Date(2027, 1, 28, 9).toISOString());
  assert.equal(nextScheduledRun(yearly, new Date(2027, 1, 28, 9)), new Date(2028, 1, 29, 9).toISOString());
  const root = fixture(t, true);
  assert.equal(cli(root, ["init"]).project.toLowerCase(), root.toLowerCase());
  const schedule = { time: "09:00", weekday: 1 };
  const task = cli(root, ["create"], { title: "Run the weekly check", criteria: ["Report the check result."], workingDirectory: root, schedule });
  cli(root, ["start", task.id], { revision: task.revision, scheduled: true }, "INVALID_TRANSITION");
  const ready = approveFixture(root, ["approve", task.id]);
  cli(root, ["start", task.id], { revision: ready.revision, scheduled: true }, "INVALID_TRANSITION");
  cli(root, ["update", task.id], { schedule: { time: "25:00" } }, "INVALID_INPUT");
  cli(root, ["update", task.id], { schedule: { time: "09:00", weekday: 7 } }, "INVALID_INPUT");
  cli(root, ["update", task.id], { schedule: { everyMinutes: 0 } }, "INVALID_INPUT");
  cli(root, ["update", task.id], { schedule: { everyMinutes: 60, time: "09:00" } }, "INVALID_INPUT");
  const file = join(root, ".tasks", "tasks", task.id + ".json");
  ready.schedule.nextAt = new Date(2000, 0, 1).toISOString();
  writeFileSync(file, JSON.stringify(ready));
  assert.deepEqual(cli(root, ["list", "--compact"]).tasks[0].schedule, ready.schedule);
  const started = cli(root, ["start", task.id, "--compact"], { revision: ready.revision, scheduled: true, launchDetails: true }).task;
  assert.equal(started.status, "in_progress");
  assert.deepEqual(started.schedule, ready.schedule);
  cli(root, ["start", task.id], { revision: ready.revision, scheduled: true }, "REVISION_CONFLICT");
  cli(root, ["submit", task.id], {}, "INVALID_TRANSITION");
  const completed: Task = cli(root, ["progress", task.id], { summary: "The check passed." });
  assert.equal(completed.status, "ready");
  assert.equal(completed.summary, "The check passed.");
  assert.deepEqual(completed.schedule, { ...schedule, nextAt: nextScheduledRun(schedule, new Date(completed.updatedAt)) });
  assert.deepEqual(completed.history.map(event => event.action), ["create", "expert-plan", "expert-plan", "approve", "start", "progress"]);
  cli(root, ["start", task.id], { revision: completed.revision, scheduled: true }, "INVALID_TRANSITION");
  const interval: Task = cli(root, ["update", task.id], { schedule: { everyMinutes: 180 } });
  assert.equal(interval.schedule?.everyMinutes, 180);
  assert.equal(cli(root, ["show", task.id]).schedule.nextAt, interval.schedule.nextAt);
  cli(root, ["update", task.id], { schedule: { ...monthly, dayOfMonth: 32 } }, "INVALID_INPUT");
  cli(root, ["update", task.id], { schedule: { ...yearly, dayOfMonth: 30 } }, "INVALID_INPUT");
  cli(root, ["update", task.id], { schedule: { ...yearly, month: 13 } }, "INVALID_INPUT");
  cli(root, ["update", task.id], { schedule: { ...monthly, weekday: 1 } }, "INVALID_INPUT");
  for (const calendar of [monthly, yearly]) {
    const saved: Task = cli(root, ["update", task.id], { schedule: calendar });
    assert.deepEqual(cli(root, ["list", "--compact"]).tasks[0].schedule, saved.schedule);
    assert.deepEqual(saved.schedule, { ...calendar, nextAt: nextScheduledRun(calendar, new Date(saved.updatedAt)) });
  }
  assert.equal(cli(root, ["update", task.id], { schedule: null }).schedule, undefined);
});

test("compact snapshots report an indexed missing card as corrupt storage", { timeout: 20000 }, t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Indexed card", criteria: ["Read the saved card."] });
  rmSync(join(root, ".tasks", "tasks", task.id + ".json"));
  for (const args of [["list"], ["list", "--compact"], ["watch", "--compact"]]) {
    const error = cli(root, args, undefined, "CORRUPT_STORAGE");
    assert.deepEqual(error.details, { id: task.id });
  }
});

test("compact snapshots check the task directory once, including cache misses", { timeout: 45000 }, async t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const cards = [];
  for (let number = 1; number <= 4; number++) {
    cards.push(cli(root, ["create"], { title: "Indexed card " + number }));
  }
  const card = cards[0];
  const cardPath = join(root, ".tasks", "tasks", card.id + ".json");
  const preload = `
    import { BoardStore } from ${JSON.stringify(new URL("../src/cli/storage.ts", import.meta.url).href)};
    const { archivedCards, subdirectory } = BoardStore.prototype;
    let snapshotStore;
    let directoryChecks;
    // A snapshot reads the archive before it visits active cards. Watch maintenance
    // uses other stores and may do its own directory checks before emitting a frame.
    BoardStore.prototype.archivedCards = function () {
      snapshotStore = this;
      directoryChecks = 0;
      return archivedCards.call(this);
    };
    BoardStore.prototype.subdirectory = function (name, create) {
      if (this === snapshotStore && name === "tasks") directoryChecks++;
      return subdirectory.call(this, name, create);
    };
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = function (line, ...options) {
      const frame = JSON.parse(line);
      frame.directoryChecks = directoryChecks;
      return write(JSON.stringify(frame) + "\\n", ...options);
    };
  `;
  const probe = "--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64");
  const listed = spawnSync(process.execPath, [probe, ...commandArgs(root, ["list", "--compact"])], {
    env, encoding: "utf8", windowsHide: true, timeout: 15_000,
  });
  assert.ifError(listed.error);
  assert.equal(listed.status, 0, listed.stderr);
  const list = JSON.parse(listed.stdout);
  assert.equal(list.ok, true, listed.stdout);
  assert.equal(list.data.tasks.length, cards.length);

  const child = spawn(process.execPath, [probe, ...commandArgs(root, ["watch", "--compact"])], {
    env, stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  const closed = once(child, "close");
  const reader = createInterface({ input: child.stdout });
  t.signal.addEventListener("abort", () => child.kill(), { once: true });
  const lines = reader[Symbol.asyncIterator]();
  const frame = async () => {
    const { value } = await lines.next();
    assert.ok(value, "watch exited before sending the expected frame");
    return JSON.parse(value);
  };
  try {
    const initial = await frame();
    assert.equal(initial.ok, true, JSON.stringify(initial.error));
    assert.equal(initial.data.tasks.length, cards.length);
    const changed = cli(root, ["update", card.id], { title: "Updated indexed card" });
    const updated = await frame();
    assert.equal(updated.ok, true, JSON.stringify(updated.error));
    assert.equal(updated.data.tasks.find((task: Task) => task.id === card.id)?.title, changed.title);
    assert.equal(updated.data.tasks.length, cards.length);
    const saved = readFileSync(cardPath);
    rmSync(cardPath);
    const missing = await frame();
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, "CORRUPT_STORAGE");
    assert.deepEqual(missing.error.details, { id: card.id });
    writeFileSync(cardPath, saved);
    const restored = await frame();
    assert.equal(restored.ok, true, JSON.stringify(restored.error));
    assert.equal(restored.data.tasks.find((task: Task) => task.id === card.id)?.title, changed.title);

    const counts = {
      list: list.directoryChecks,
      initial: initial.directoryChecks,
      updated: updated.directoryChecks,
    };
    t.diagnostic(JSON.stringify({ cards: cards.length, directoryChecks: counts }));
    assert.deepEqual(counts, { list: 1, initial: 1, updated: 1 });
  } finally {
    reader.close();
    child.kill();
    await closed;
  }
});

test("watch streams compact cards and sees new messages without a revision change", { timeout: 45000 }, async t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const indexPath = join(root, ".tasks", "board.json");
  const index = JSON.parse(readFileSync(indexPath, "utf8"));
  const legacyTag = { name: "Existing", color: "green", customColor: "#12ab34" };
  const legacyIndex = JSON.stringify({ ...index, tags: [legacyTag] });
  writeFileSync(indexPath, legacyIndex);
  const child = spawn(process.execPath, commandArgs(root, ["watch", "--compact"]), {
    env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
  const closed = once(child, "close");
  const reader = createInterface({ input: child.stdout });
  t.signal.addEventListener("abort", () => child.kill(), { once: true });
  const lines = reader[Symbol.asyncIterator]();
  const frame = async () => {
    const { value } = await lines.next();
    assert.ok(typeof value === "string", "watch exited before sending a snapshot");
    return JSON.parse(value);
  };
  try {
    const initial = (await frame()).data;
    assert.deepEqual(initial.tasks, []);
    const hexTag = { name: legacyTag.name, color: "#12AB34" };
    assert.deepEqual(initial.tags, [hexTag]);
    assert.equal(readFileSync(indexPath, "utf8"), legacyIndex);
    const name = "Общая доска";
    assert.equal(cli(root, ["settings"], { name: "  " + name + "  " }).name, name);
    assert.equal((await frame()).data.settings.name, name);
    cli(root, ["settings"], { name: 42 }, "INVALID_INPUT");
    cli(root, ["settings"], { name: "two\nlines" }, "INVALID_INPUT");
    assert.equal(cli(root, ["list", "--compact"]).settings.name, name);
    cli(root, ["settings"], { name: "   " });
    assert.deepEqual((await frame()).data.settings, initial.settings);
    assert.equal(initial.settings.showCardPreviews, undefined);
    assert.deepEqual(initial.settings.taskLimits, { executor: 1, reviewer: 1 });
    const taskLimits = { executor: 0, reviewer: 2 };
    cli(root, ["settings"], { taskLimits });
    assert.deepEqual((await frame()).data.settings.taskLimits, taskLimits);
    for (const invalid of [{ executor: -1 }, { manager: 1.5 }, { reviewer: "2" }, { unknown: 1 }, null]) {
      cli(root, ["settings"], { taskLimits: invalid }, "INVALID_INPUT");
    }
    assert.deepEqual(cli(root, ["list"]).settings.taskLimits, taskLimits);
    cli(root, ["settings"], { taskLimits: {} });
    assert.equal((await frame()).data.settings.taskLimits, undefined);
    cli(root, ["settings"], { taskLimits: initial.settings.taskLimits });
    assert.deepEqual((await frame()).data.settings.taskLimits, initial.settings.taskLimits);
    cli(root, ["settings"], { showCardPreviews: false });
    assert.deepEqual((await frame()).data.settings, { ...initial.settings, showCardPreviews: false });
    cli(root, ["settings"], { showCardPreviews: "false" }, "INVALID_INPUT");
    assert.equal(cli(root, ["list"]).settings.showCardPreviews, false);
    cli(root, ["settings"], { showCardPreviews: true });
    assert.equal((await frame()).data.settings.showCardPreviews, true);
    const manager = { model: "test-manager", effort: "high" };
    cli(root, ["settings"], { manager });
    assert.deepEqual((await frame()).data.settings.manager, manager);
    cli(root, ["settings"], { manager: { ...manager, effort: "bad effort" } }, "INVALID_INPUT");
    assert.deepEqual(cli(root, ["list"]).settings.manager, manager);
    cli(root, ["settings"], { manager: null });
    assert.equal((await frame()).data.settings.manager, null);
    const task = cli(root, ["create"], { title: "Visible to watcher", criteria: ["Git is available."] });
    const preview = (await frame()).data.tasks[0];
    assert.equal(preview.id, task.id);
    assert.deepEqual(preview.criteria, task.criteria);
    const tag = cli(root, ["tag", "ensure"], { name: "Watched", color: "#F196B2" });
    assert.deepEqual((await frame()).data.tags, [hexTag, tag]);
    const recolored = cli(root, ["tag", "set"], { name: tag.name, color: "#91B6F9" });
    assert.deepEqual((await frame()).data.tags, [hexTag, recolored]);
    const ready = approveFixture(root, ["approve", task.id]);
    let approved = (await frame()).data.tasks[0];
    if (approved.status === "draft" && approved.draftConfirmed) {
      approved = (await frame()).data.tasks[0];
    }
    assert.equal(approved.status, "ready");
    cli(root, ["start", task.id], { revision: ready.revision - 1 }, "REVISION_CONFLICT");
    assert.ok(!existsSync(join(root, ".git")));
    const started = cli(root, ["start", task.id]);
    let updated = (await frame()).data;
    while (updated.tasks[0].status === "ready") updated = (await frame()).data;
    assert.equal(updated.tasks[0].status, "in_progress");
    while (!updated.gitInfo.head) {
      updated = (await frame()).data;
    }
    assert.equal(updated.tasks[0].status, "in_progress");
    assert.equal(updated.gitInfo.head, started.task.git.base);
    assert.equal(updated.gitInfo.branch, git(root, "branch", "--show-current"));
    assert.equal(cli(started.worktree, ["show", task.id]).git.worktree, started.worktree);
    cli(root, ["run-log", task.id], { entries: [{ id: "check", type: "commandExecution",
      title: "Verification", text: "x".repeat(50_000), status: "completed" }] });
    const inputPath = join(root, "сообщение.json");
    const question = "Какое решение выбрать?";
    writeFileSync(inputPath, JSON.stringify({ kind: "question", text: question }));
    cli(root, ["message", task.id, "--input-file", inputPath]);
    let messaged;
    do { messaged = (await frame()).data; }
    while (messaged.managerInbox[0]?.text !== question);
    assert.equal(messaged.tasks[0].revision, updated.tasks[0].revision);
    assert.equal(messaged.tasks[0].historyLength, updated.tasks[0].historyLength + 2);
    assert.equal(messaged.tasks[0].history, undefined);
    assert.ok(JSON.stringify(messaged).length < 5000);
    assert.equal(cli(root, ["show", task.id]).history.findLast((event: { action: string }) => event.action === "run-log").run[0].text.length, 50_000);
    const compact = cli(root, ["show", task.id, "--compact"]);
    assert.equal(compact.historyLength, messaged.tasks[0].historyLength);
    assert.equal(compact.history, undefined);
    const externalBranch = "external-branch";
    git(root, "switch", "-c", externalBranch);
    git(root, "config", "user.name", "Updated Git Author");
    git(root, "-c", "user.email=watch@example.invalid", "commit", "--allow-empty", "-m", "chore: advance HEAD externally");
    const externalHead = git(root, "rev-parse", "HEAD");
    let external;
    do { external = await frame(); }
    while (external.data?.gitInfo.head !== externalHead || external.data.gitInfo.user !== "Updated Git Author");
    assert.equal(external.data.gitInfo.branch, externalBranch);
    assert.equal(external.data.tasks[0].revision, compact.revision);
  } finally {
    reader.close();
    child.kill();
    await closed;
  }
});

test("watch usage stamp changes only for inputs to project statistics", { timeout: 45_000 }, async t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { archiveAfterDays: 0 });
  const child = spawn(process.execPath, commandArgs(root, ["watch", "--compact"]), {
    env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
  const closed = once(child, "close");
  const reader = createInterface({ input: child.stdout });
  t.signal.addEventListener("abort", () => child.kill(), { once: true });
  const lines = reader[Symbol.asyncIterator]();
  const frame = async () => {
    const { value } = await lines.next();
    assert.ok(value, "watch exited before sending a snapshot");
    return JSON.parse(value).data;
  };
  try {
    const initial = await frame();
    cli(root, ["settings"], { showCardPreviews: false });
    assert.equal((await frame()).cardUsageStamp, initial.cardUsageStamp);
    const task = cli(root, ["create"], { title: "Card without a token report" });
    const added = await frame();
    assert.notEqual(added.cardUsageStamp, initial.cardUsageStamp);
    cli(root, ["update", task.id], { revision: task.revision, title: "Different card title" });
    assert.equal((await frame()).cardUsageStamp, added.cardUsageStamp);
    assert.equal(cli(root, ["project-usage"]).missingTasks, 1);
    const record = {
      threadId: "thread",
      turnId: "turn",
      model: null,
      incomplete: true,
      totalTokens: 7,
      inputTokens: 7,
      outputTokens: 0,
      cachedInputTokens: null,
      cacheWriteInputTokens: null,
      reasoningOutputTokens: null,
    };
    cli(root, ["token-usage", task.id], { id: "usage", sequence: 1, records: [record] });
    const reported = await frame();
    assert.notEqual(reported.cardUsageStamp, added.cardUsageStamp);
    const usage = cli(root, ["project-usage"]);
    assert.equal(usage.missingTasks, 0);
    const queue = cli(root, ["auto-queue"]);
    cli(root, ["auto-queue"], { revision: queue.revision, paused: !queue.paused });
    const changedQueue = await frame();
    assert.equal(changedQueue.settings.autoQueue.paused, !queue.paused);
    assert.equal(changedQueue.cardUsageStamp, reported.cardUsageStamp);
    assert.deepEqual(cli(root, ["project-usage"]), usage);
    cli(root, ["settings"], { name: "Renamed project" });
    const renamed = await frame();
    assert.notEqual(renamed.cardUsageStamp, reported.cardUsageStamp);
    cli(root, ["cancel", task.id], { reason: "Archive fixture" });
    assert.equal((await frame()).cardUsageStamp, renamed.cardUsageStamp);
    cli(root, ["archive", "sweep"]);
    const archived = await frame();
    assert.equal(archived.archived[0].id, task.id);
    assert.notEqual(archived.cardUsageStamp, renamed.cardUsageStamp);
    assert.deepEqual(cli(root, ["project-usage"]), usage);
    cli(root, ["token-usage", task.id], {
      id: "usage",
      sequence: 2,
      records: [record, { ...record, turnId: "second" }],
    });
    assert.notEqual((await frame()).cardUsageStamp, archived.cardUsageStamp);
    assert.equal(cli(root, ["project-usage"]).total, 14);
  } finally {
    reader.close();
    child.kill();
    await closed;
  }
});

test("Git publication state and safe push are independent of tracking counts", async t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const { boardGitInfo } = await import(new URL("../src/cli/repository.ts?git-info", import.meta.url).href);
  const info = () => boardGitInfo(locateBoard(root));
  const head = git(root, "rev-parse", "HEAD");
  assert.deepEqual((await info()).remotes, []);
  assert.equal((await boardGitInfo({ ...locateBoard(root), root: join(root, "missing") })).gitError, true);
  const remote = fixture(t);
  git(remote, "init", "--bare");
  git(root, "remote", "add", "origin", remote);
  assert.equal((await info()).githubRepository, undefined);
  assert.equal((await info()).tracking, undefined);
  assert.deepEqual((await info()).pushTarget, { remote: "origin", remoteRef: "refs/heads/main" });
  const pushed = cli(root, ["git", "push"], { branch: "main", head });
  assert.equal(pushed.gitInfo.head, head);
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), head);
  assert.equal((await info()).upstream, "refs/heads/main");
  assert.equal(git(root, "config", "branch.main.remote"), "origin");
  git(root, "branch", "--set-upstream-to", "origin/main");
  assert.deepEqual((await info()).tracking, { ahead: 0, behind: 0 });
  git(root, "commit", "--allow-empty", "-m", "Local advance");
  assert.deepEqual((await info()).tracking, { ahead: 1, behind: 0 });
  cli(root, ["git", "push"], { branch: "main", head }, "STALE_REPOSITORY");
  git(root, "update-ref", "-d", "refs/remotes/origin/main");
  assert.equal((await info()).trackingError, true);
  assert.ok((await info()).pushTarget);
  git(root, "config", "--unset", "branch.main.merge");
  assert.equal((await info()).pushError, "destination");
  cli(root, ["git", "push"], { branch: "main", head: git(root, "rev-parse", "HEAD") }, "GIT_REMOTE_REQUIRED");
  git(root, "remote", "set-url", "origin", "https://github.com/example/published.git");
  assert.equal((await info()).githubRepository, "example/published");
  cli(root, ["git", "publish"], { branch: "main", head: git(root, "rev-parse", "HEAD"), name: "duplicate", visibility: "private" }, "REMOTE_EXISTS");
  git(root, "switch", "--detach");
  assert.equal((await info()).branch, undefined);
  assert.equal((await info()).pushTarget, undefined);
  git(root, "switch", "--orphan", "unborn");
  assert.equal((await info()).branch, "unborn");
  assert.equal((await info()).head, undefined);
  assert.equal((await info()).pushTarget, undefined);
});

test("Git summary follows the current branch and HEAD and distinguishes late failures", async t => {
  const { boardGitInfo } = await import("../src/cli/repository.ts");
  const { invokeGit } = await import("../src/cli/git.ts");
  const root = fixture(t, true);
  cli(root, ["init"]);
  const location = locateBoard(root);
  const head = git(root, "rev-parse", "HEAD");
  git(root, "remote", "add", "origin", ".");
  git(root, "update-ref", "refs/remotes/origin/main", head);
  git(root, "branch", "--set-upstream-to", "origin/main");
  const revisions: unknown[] = [];
  const info = await boardGitInfo(location, undefined, async (cwd, args) => {
    const result = invokeGit(cwd, args);
    if (args[0] === "rev-list" && revisions.length === 1) {
      git(root, "switch", "-c", "side", "--track", "origin/main");
    } else if (args[0] === "rev-list" && revisions.length === 2) {
      git(root, "commit", "--allow-empty", "-m", "Advance HEAD");
    }
    return result;
  }, revision => revisions.push(revision));
  const tip = git(root, "rev-parse", "HEAD");
  assert.deepEqual(revisions, [
    { branch: "main", head },
    { branch: "side", head },
    { branch: "side", head: tip },
  ]);
  assert.ok("tracking" in info);
  assert.deepEqual(info.tracking, { ahead: 1, behind: 0 });
  assert.deepEqual(info.pushTarget, { remote: "origin", remoteRef: "refs/heads/main" });
  const fail = (command: string) => boardGitInfo(location, undefined, async (cwd, args) => {
    if (args[0] === command) {
      throw new Error("Git unavailable");
    }
    return invokeGit(cwd, args);
  });
  assert.deepEqual(await fail("symbolic-ref"), { gitError: true });
  assert.deepEqual(await fail("remote"), { branch: "side", head: tip, gitError: true });
  assert.deepEqual(await boardGitInfo(location), info);
  git(root, "switch", "--detach");
  const detached = await boardGitInfo(location);
  assert.ok("head" in detached);
  assert.equal(detached.head, tip);
  assert.equal(detached.branch, undefined);
  assert.equal(detached.pushTarget, undefined);
  assert.deepEqual(await boardGitInfo({ ...location, repository: null }), {});
});

test("watch reports Git tracking counts when only the upstream reference moves", { timeout: 20000 }, async t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const base = git(root, "rev-parse", "HEAD");
  git(root, "commit", "--allow-empty", "-m", "Local change");
  const head = git(root, "rev-parse", "HEAD");
  const remoteCommit = git(root, "commit-tree", "HEAD^{tree}", "-p", base, "-m", "First upstream change");
  const remoteTip = git(root, "commit-tree", "HEAD^{tree}", "-p", remoteCommit, "-m", "Second upstream change");
  const upstream = "refs/remotes/upstream/main";
  git(root, "remote", "add", "upstream", ".");
  git(root, "update-ref", upstream, remoteTip);
  git(root, "branch", "--set-upstream-to", "upstream/main");

  const child = spawn(process.execPath, commandArgs(root, ["watch", "--compact"]), {
    env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
  const closed = once(child, "close");
  const reader = createInterface({ input: child.stdout });
  t.signal.addEventListener("abort", () => child.kill(), { once: true });
  const lines = reader[Symbol.asyncIterator]();
  const gitInfo = async () => {
    const { value } = await lines.next();
    assert.ok(value, "watch exited before sending a snapshot");
    const result = JSON.parse(value);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.data.gitInfo.head, head);
    return result.data.gitInfo;
  };
  try {
    assert.deepEqual(await gitInfo(), { branch: "main", head, loading: true });
    assert.deepEqual((await gitInfo()).tracking, { ahead: 1, behind: 2 });
    git(root, "update-ref", upstream, head);
    assert.deepEqual((await gitInfo()).tracking, { ahead: 0, behind: 0 });
    git(root, "update-ref", "-d", upstream);
    const missing = await gitInfo();
    assert.equal(missing.tracking, undefined);
    assert.equal(missing.trackingError, true);
    assert.ok(missing.pushTarget);
    git(root, "branch", "--unset-upstream");
    const untracked = await gitInfo();
    assert.equal(untracked.upstream, undefined);
    assert.equal(untracked.pushError, "destination");
    git(root, "remote", "add", "origin", "https://github.com/example/published.git");
    const published = await gitInfo();
    assert.equal(published.githubRepository, "example/published");
    assert.equal(published.pushTarget.remote, "origin");
    git(root, "remote", "remove", "origin");
    assert.equal((await gitInfo()).githubRepository, undefined);
  } finally {
    reader.close();
    child.kill();
    await closed;
  }
});

test("submission detects a same-size edit at the Git index timestamp", t => {
  const root = fixture(t, true);
  git(root, "config", "core.autocrlf", "false");
  git(root, "config", "core.trustctime", "false");
  writeFileSync(join(root, "source.txt"), "base\n");
  git(root, "commit", "-am", "test: prepare source");
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Replace base with task" });
  approveFixture(root, ["approve", task.id]);
  const { worktree } = cli(root, ["start", task.id]);
  const source = join(worktree, "source.txt");
  const index = git(worktree, "rev-parse", "--path-format=absolute", "--git-path", "index");
  // Reproduce checkout and rewrite in one filesystem tick without relying on clock resolution.
  const tick = 1_700_000_000;
  utimesSync(source, tick, tick);
  git(worktree, "add", "source.txt");
  utimesSync(index, tick, tick);
  writeFileSync(source, "task\n");
  utimesSync(source, tick, tick);
  const preview = cli(root, ["preview", task.id, "--compact"]);
  assert.deepEqual(preview.paths, ["source.txt"]);
  const input = { message: "fix: replace base", summary: "Changed source", checks: [] };
  const submitted = cli(root, ["submit", task.id], { ...input, token: preview.token });
  assert.equal(git(root, "show", submitted.git.submission.sha + ":source.txt"), "task");
});

test("submission rejects a rewrite with unchanged content", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Check unchanged source" });
  approveFixture(root, ["approve", task.id]);
  const { worktree } = cli(root, ["start", task.id]);
  const source = join(worktree, "source.txt");
  writeFileSync(source, readFileSync(source));
  const preview = cli(root, ["preview", task.id]);
  assert.deepEqual(preview.paths, []);
  cli(root, ["submit", task.id], {
    token: preview.token, message: "fix: replace base", summary: "Changed source", checks: [],
  }, "NO_CHANGES");
});

test("submission commits the confirmed snapshot and rejects changed or incomplete inputs", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Update source", criteria: ["Source is updated."] });
  approveFixture(root, ["approve", task.id]);
  const { worktree, task: started } = cli(root, ["start", task.id, "--compact"]);
  assert.equal(started.status, "in_progress");
  assert.equal(started.git.worktree, worktree);
  assert.equal(started.history, undefined);
  writeFileSync(join(worktree, "source.txt"), "first attempt\n");
  writeFileSync(join(worktree, "new [report].csv"), "id\n42\n");
  writeFileSync(join(worktree, "ignored.local"), "keep local");
  const original = cli(worktree, ["preview", task.id]);
  assert.deepEqual(original.paths, ["new [report].csv", "source.txt"]);
  const compact = cli(worktree, ["preview", task.id, "--compact"]);
  assert.equal(compact.diff, undefined);
  assert.deepEqual(compact.paths, original.paths);
  assert.equal(compact.token, original.token);
  assert.equal(compact.targetHead, original.targetHead);
  const page = { token: compact.token, paths: ["new [report].csv"] };
  const selected = cli(worktree, ["preview", task.id], page);
  assert.match(selected.diff, /\+42/);
  assert.doesNotMatch(selected.diff, /source\.txt/);
  cli(worktree, ["preview", task.id], { ...page, paths: ["ignored.local"] }, "INVALID_INPUT");
  assert.equal(git(worktree, "diff", "--cached", "--name-only"), "");
  writeFileSync(join(worktree, "source.txt"), "new content for the same path\n");
  cli(worktree, ["preview", task.id], page, "STALE_SNAPSHOT");
  const input = { token: original.token, message: "feat: update the source", summary: "Updated source",
    checks: ["Build — passed; no errors\nCommand: dotnet build -c Release"] };
  cli(worktree, ["submit", task.id], input, "STALE_SNAPSHOT");
  assert.equal(cli(root, ["show", task.id]).status, "in_progress");
  const current = cli(worktree, ["preview", task.id]);
  cli(worktree, ["submit", task.id], { ...input, token: current.token, message: "changes" }, "INVALID_COMMIT_MESSAGE");
  const submitted = cli(worktree, ["submit", task.id, "--compact"], { ...input, token: current.token });
  assert.equal(submitted.status, "review");
  assert.equal(submitted.history, undefined);
  assert.equal(submitted.tokenUsage, undefined);
  assert.deepEqual(cli(root, ["review", task.id]).result, submitted.result);
  assert.equal(git(worktree, "rev-parse", "HEAD"), submitted.git.submission.sha);
  assert.equal(git(worktree, "log", "-1", "--format=%B"), "feat: update the source\n\nTask: " + task.id);
  assert.deepEqual(readdirSync(join(root, ".tasks", "pending")).filter(name => name.startsWith(".index-")), []);
  assert.ok(!existsSync(join(root, "new [report].csv")));
  assert.equal(git(worktree, "ls-files", "--", "ignored.local"), "");
  const requirements = { actor: "user", criteria: ["Review the updated source and CSV."], note: "Add CSV to acceptance" };
  cli(root, ["update", task.id], { ...requirements, revision: submitted.revision, preserveStatus: true }, "STATUS_CHANGE_REQUIRED");
  const unchanged = cli(root, ["show", task.id]);
  assert.equal(unchanged.status, "review");
  assert.equal(unchanged.revision, submitted.revision);
  assert.deepEqual(unchanged.criteria, task.criteria);
  const edited = cli(root, ["update", task.id], { title: "Review source", revision: submitted.revision, preserveStatus: true });
  assert.equal(edited.title, "Review source");
  assert.equal(edited.status, "review");
  const launchState = cli(root, ["show", task.id, "--compact"], { launchDetails: true });
  assert.equal(launchState.revision, edited.revision);
  assert.equal(launchState.history, undefined);
  cli(root, ["settings"], { reviewMode: "human" });
  const returned = cli(root, ["request-changes", task.id, "--compact"], {
    revision: edited.revision, reason: "Verify the CSV header", actor: "manager", launchDetails: true,
    reviewMode: "human", targetHead: cli(root, ["review", task.id]).targetHead,
  });
  assert.equal(returned.status, "in_progress");
  assert.equal(returned.history, undefined);
  const resumedStart = { revision: returned.revision, launchDetails: true };
  cli(root, ["start", task.id, "--compact"], resumedStart, "EXPERT_PLAN_STALE");
  const reassessed: Task = cli(root, ["expert-reassess", task.id], {
    revision: returned.revision,
    outcome: "editorial",
    reason: "The title changed while the source and CSV requirements remained the same.",
  });
  const launched = cli(root, ["start", task.id, "--compact"], {
    ...resumedStart,
    revision: reassessed.revision,
  });
  assert.equal(launched.worktree, worktree);
  assert.deepEqual(launched.task.criteria, task.criteria);
  assert.equal(launched.task.feedback, "Verify the CSV header");
  assert.equal(launched.task.history, undefined);
  assert.equal(launched.task.tokenUsage, undefined);
  const again = cli(worktree, ["preview", task.id, "--compact"]);
  cli(worktree, ["submit", task.id, "--compact"], { ...input, token: again.token, message: again.commitMessage });
  const updated: Task = cli(root, ["update", task.id], requirements);
  assert.equal(updated.status, "ready");
  cli(root, ["start", task.id], { revision: updated.revision }, "EXPERT_PLAN_STALE");
  const rechecked: Task = cli(root, ["expert-reassess", task.id], {
    revision: updated.revision,
    outcome: "reviewed",
    reason: "The assigned roles can verify both the source and the CSV header.",
  });
  assert.equal(cli(root, ["start", task.id], { revision: rechecked.revision }).worktree, worktree);
});

test("submission preview pages reconstruct a long diff for an existing commit", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Add long report", criteria: ["Report is visible."] });
  approveFixture(root, ["approve", task.id]);
  const { worktree } = cli(root, ["start", task.id]);
  const path = "long.txt";
  writeFileSync(join(worktree, path), "😀".repeat(9_000) + "\n");
  git(worktree, "add", path);
  git(worktree, "commit", "-m", "docs: add long report", "-m", "Task: " + task.id);
  const full = cli(worktree, ["preview", task.id]);
  const request = { token: full.token, paths: [path] };
  const first = cli(worktree, ["preview", task.id], request);
  assert.ok(first.nextOffset <= 16_000);
  const last = cli(worktree, ["preview", task.id], { ...request, offset: first.nextOffset });
  assert.equal(first.diff + last.diff, full.diff);
  assert.equal(last.nextOffset, undefined);
  assert.equal(cli(worktree, ["preview", task.id, "--compact"]).commitMessage, full.commitMessage);

  const preload = `
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { DatabaseSync } from "node:sqlite";
    const spawnSync = child.spawnSync;
    child.spawnSync = (command, args, options) => {
      const result = spawnSync(command, args, options);
      if (args.includes("submission-index-worker")) {
        const lock = new DatabaseSync(${JSON.stringify(join(root, ".tasks", ".lock.sqlite"))});
        try { lock.exec("BEGIN IMMEDIATE"); }
        finally { lock.close(); }
        if (process.env.TASKBOARD_TEST_EDIT_DURING_PREVIEW) {
          const update = spawnSync(process.execPath, ${JSON.stringify(commandArgs(root, ["update", task.id], {}))}, {
            input: JSON.stringify({ title: "Updated during preview" }), encoding: "utf8", windowsHide: true,
          });
          if (update.status !== 0) throw new Error(update.stdout + update.stderr);
        }
      }
      return result;
    };
    syncBuiltinESMExports();
  `;
  const args = ["--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64"),
    ...commandArgs(worktree, ["preview", task.id, "--compact"])];
  const available = spawnSync(process.execPath, args, { env, encoding: "utf8", windowsHide: true });
  assert.equal(available.status, 0, available.stdout + available.stderr);
  assert.equal(JSON.parse(available.stdout).data.token, full.token);
  const changed = spawnSync(process.execPath, args, {
    env: { ...env, TASKBOARD_TEST_EDIT_DURING_PREVIEW: "1" }, encoding: "utf8", windowsHide: true,
  });
  assert.equal(changed.status, 1, changed.stdout + changed.stderr);
  assert.equal(JSON.parse(changed.stdout).error.code, "REVISION_CONFLICT");
});

test("maintenance preserves a legacy index when given an unrelated exited PID", { timeout: 60_000 }, async t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const source = join(root, ".git", "index");
  const temporary = join(root, ".tasks", "pending", ".index-" + randomUUID());
  const writer = `
    const { copyFileSync, utimesSync } = require("node:fs");
    const [source, index] = process.argv.slice(1);
    const lock = index + ".lock";
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    copyFileSync(source, index);
    copyFileSync(source, lock);
    utimesSync(index, old, old);
    utimesSync(lock, old, old);
    console.log("paused");
    process.stdin.on("end", () => copyFileSync(index, lock));
    process.stdin.resume();
  `;
  const child = spawn(process.execPath, ["-e", writer, source, temporary], {
    env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
  });
  const closed = once(child, "close");
  const reader = createInterface({ input: child.stdout });
  try {
    const line = await reader[Symbol.asyncIterator]().next();
    assert.equal(line.value, "paused");
    const unrelated = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
    assert.equal(unrelated.status, 0);
    cli(root, ["maintain"]);
    cli(root, ["maintain"], {
      legacySubmissionIndex: { name: basename(temporary), writerPids: [unrelated.pid] },
    }, "INVALID_INPUT");
    const index = readFileSync(source);
    assert.deepEqual(readFileSync(temporary), index);
    assert.deepEqual(readFileSync(temporary + ".lock"), index);

    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    cli(root, ["maintain"]);
    assert.deepEqual(readFileSync(temporary), index);
    assert.deepEqual(readFileSync(temporary + ".lock"), index);
  } finally {
    reader.close();
    child.kill();
    await closed;
  }
});

for (const { name, interruptGit, interruptedObserver, earlierBoot, sameBoot, backgroundWatch } of [
  { name: "maintenance protects the submission index while Git outlives the CLI", interruptGit: false },
  { name: "maintenance waits for a filter after Git dies with the submission index locked", interruptGit: true },
  { name: "maintenance recovers a submission index after the job watcher dies", interruptGit: true, interruptedObserver: ".job-ready" },
  { name: "maintenance recovers a submission index after the job guard dies", interruptGit: true, interruptedObserver: ".job-guard" },
  { name: "maintenance recovers a submission index from an earlier Windows boot", interruptGit: true, earlierBoot: true },
  { name: "maintenance recovers a submission index after both observers die in the same boot", interruptGit: true, sameBoot: true },
  { name: "watch maintenance recovers a submission index after both observers die", interruptGit: true, sameBoot: true, backgroundWatch: true },
]) test(
  name,
  { timeout: 300_000, skip: interruptGit && process.platform !== "win32" }, async t => {
  const root = fixture(t, true, backgroundWatch);
  cli(root, ["init"]);
  const card = cli(root, ["create"], { title: "Exercise submission index cleanup" });
  approveFixture(root, ["approve", card.id]);
  const { worktree } = cli(root, ["start", card.id]);
  const pending = join(root, ".tasks", "pending");
  const index = readFileSync(join(root, ".git", "index"));
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const marker = join(root, "filter-ready.local");
  const release = join(root, "filter-release.local");
  // With no shell metacharacters in the filter command, Git executes Node
  // directly. Node reads this fixture program from Git's filter input.
  const filter = `
    const { existsSync, writeFileSync } = require("node:fs");
    const marker = process.env.TASKBOARD_TEST_FILTER_STARTED;
    const release = process.env.TASKBOARD_TEST_FILTER_RELEASE;
    const index = process.env.GIT_INDEX_FILE;
    if (index) {
      writeFileSync(marker, JSON.stringify({ index, filter: process.pid, git: process.ppid }));
      const limit = Date.now() + 120_000;
      const gate = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(release) && Date.now() < limit) {
        Atomics.wait(gate, 0, 0, 25);
      }
      if (!existsSync(release)) process.exit(1);
    }
    process.stdout.write("changed\\n");
  `;
  git(worktree, "config", "filter.taskboard-test.clean", "node");
  git(worktree, "config", "filter.taskboard-test.required", "true");
  writeFileSync(join(worktree, ".gitattributes"), "source.txt filter=taskboard-test\n");
  writeFileSync(join(worktree, "source.txt"), filter);

  const waitFor = async (predicate: () => boolean, message: string, timeout = 100_000) => {
    const limit = Date.now() + timeout;
    while (!predicate() && Date.now() < limit) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(predicate(), message);
  };
  const checkedProcesses = join(root, "watch-checked-processes.local");
  let stopWatcher: (() => Promise<void>) | undefined;
  if (backgroundWatch) {
    const preload = join(root, "watch-process-probe.mjs");
    writeFileSync(preload, `
      import childProcess from "node:child_process";
      import { writeFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const spawnSync = childProcess.spawnSync;
      childProcess.spawnSync = (...args) => {
        const result = spawnSync(...args);
        const command = args[1]?.at(-1);
        if (result.status === 0 && result.stdout?.trim() && args[1]?.includes("-EncodedCommand") &&
            Buffer.from(command, "base64").toString("utf16le").includes("[TaskboardWindowsProcesses]::Read(0)")) {
          setImmediate(() => writeFileSync(${JSON.stringify(checkedProcesses)}, ""));
        }
        return result;
      };
      syncBuiltinESMExports();
      process.once("message", () => {
        process.emit("SIGTERM");
        process.disconnect();
      });
    `);
    const watcher = spawn(process.execPath, ["--import", pathToFileURL(preload).href, ...commandArgs(root, ["watch", "--compact"])], {
      env, stdio: ["ignore", "pipe", "inherit", "ipc"], windowsHide: true,
    });
    const stopped = once(watcher, "close");
    assert.ok(watcher.stdout);
    const frames = createInterface({ input: watcher.stdout });
    stopWatcher = async () => {
      const deadline = setTimeout(() => watcher.kill(), 15_000).unref();
      try {
        if (watcher.connected) {
          watcher.send("stop");
        }
        const [code] = await stopped;
        assert.equal(code, 0, "watch should release its handles and exit normally");
      } finally {
        clearTimeout(deadline);
        frames.close();
      }
    };
    try {
      const [initial] = await once(frames, "line");
      assert.equal(JSON.parse(initial).ok, true);
    } catch (error) {
      await stopWatcher();
      throw error;
    }
  }
  const child = spawn(process.execPath, commandArgs(root, ["preview", card.id, "--compact"]), {
    env: { ...env, TASKBOARD_TEST_FILTER_STARTED: marker, TASKBOARD_TEST_FILTER_RELEASE: release },
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", data => {
    output += data;
  });
  const closed = once(child, "close");
  let active: string | undefined;
  let filterPid: number | undefined;
  const exited = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  };
  try {
    await waitFor(() => child.exitCode !== null || existsSync(marker) && readFileSync(marker, "utf8").endsWith("}"),
      "git add did not start the filter");
    assert.equal(child.exitCode, null, output);
    const writer = JSON.parse(readFileSync(marker, "utf8")) as { index: string; filter: number; git: number };
    active = writer.index;
    filterPid = writer.filter;
    const owner = JSON.parse(readFileSync(active + ".owner.json", "utf8"));
    const lock = active + ".lock";
    assert.equal(dirname(active), pending);
    assert.ok(basename(active).startsWith(".index-" + child.pid + "-"));
    const activeBytes = readFileSync(active);
    const lockBytes = readFileSync(lock);
    assert.equal(activeBytes.subarray(0, 4).toString(), "DIRC");

    const observers = new Map<string, number>();
    if (interruptGit) {
      assert.equal(owner.job, true, "The Windows job must be registered before Git starts");
      for (const suffix of [".job-ready", ".job-guard"]) {
        const registration = readFileSync(active + suffix, "utf8");
        const observer = Number(/^pid: ([1-9][0-9]*)$/m.exec(registration)?.[1]);
        assert.ok(Number.isSafeInteger(observer), "The registration must identify the process holding the handle");
        observers.set(suffix, observer);
      }
      // Keep the process objects alive through both maintenance passes. Otherwise
      // Windows can recycle a PID between an observed exit and maintain's probe.
      const pids = [child.pid, owner.worker, writer.git, writer.filter, ...observers.values()];
      assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 2_147_483_647));
      const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
        $ErrorActionPreference = 'Stop'
        $processes = Get-Process -Id ${pids.join(",")}
        foreach ($p in $processes) {
          $null = $p.Handle
        }
        [Console]::WriteLine('ready')
        [Console]::ReadLine() | Out-Null
        foreach ($p in $processes) {
          $p.Dispose()
        }
      `], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
      const stopped = once(holder, "close");
      t.after(async () => {
        holder.stdin.end();
        const [code] = await stopped;
        assert.equal(code, 0, "Failed to release the Windows process handles");
      });
      const lines = createInterface({ input: holder.stdout });
      const ready = await lines[Symbol.asyncIterator]().next();
      lines.close();
      assert.equal(ready.value, "ready");
      t.diagnostic("Pinned CLI, worker, Git, filter, watcher, guard: " + pids.join(", "));
    }
    child.kill();
    await closed;
    if (interruptGit) {
      t.diagnostic("CLI exited");
      const stoppedObservers = earlierBoot || sameBoot ? [".job-ready", ".job-guard"] :
        interruptedObserver ? [interruptedObserver] : [];
      for (const suffix of stoppedObservers) {
        const observer = observers.get(suffix)!;
        process.kill(observer, "SIGKILL");
        await waitFor(() => exited(observer), "The Windows job observer did not exit");
        t.diagnostic(suffix + " exited");
      }
      process.kill(owner.worker, "SIGKILL");
      try {
        process.kill(writer.git, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          throw error;
        }
      }
      await waitFor(() => exited(owner.worker) && exited(writer.git), "Worker or Git still running");
      process.kill(writer.filter, 0);
      assert.equal(existsSync(active + ".job-exited"), false, "The job ended while the filter was alive");
    }
    utimesSync(active, old, old);
    utimesSync(lock, old, old);
    const intent = join(pending, card.id + ".json");
    const saved = join(pending, "T-9999.json.saved");
    const unknown = join(pending, ".index-" + child.pid + "-" + randomUUID());
    const legacy = join(pending, ".index-" + randomUUID());
    const preserved = new Map([
      [intent, Buffer.from(JSON.stringify({ action: "submit", revision: 1 }))],
      [saved, Buffer.from("saved changes")],
      [unknown, index],
      [legacy, index],
    ]);
    for (const [path, bytes] of preserved) {
      writeFileSync(path, bytes);
      utimesSync(path, old, old);
    }

    if (backgroundWatch) {
      await waitFor(() => existsSync(checkedProcesses), "watch did not check the live process tree");
    } else {
      cli(root, ["maintain"]);
    }
    assert.deepEqual(readFileSync(active), activeBytes);
    assert.deepEqual(readFileSync(lock), lockBytes);
    if (interruptedObserver || earlierBoot || sameBoot) {
      process.kill(writer.filter, 0);
      assert.equal(existsSync(active + ".job-exited"), false);
    }

    writeFileSync(release, "");
    const receipt = active + ".finished";
    if (interruptGit) {
      t.diagnostic("Worker and Git exited, live filter protected during maintenance");
      await waitFor(() => exited(writer.filter), "The Git filter did not exit");
      await waitFor(() => [...observers.values()].every(exited), "Windows job observers still running");
      t.diagnostic("Filter and both observers exited");
    }
    if (earlierBoot) {
      assert.equal(existsSync(active + ".job-exited"), false);
      const ready = active + ".job-ready";
      const guard = active + ".job-guard";
      const readyRecord = readFileSync(ready, "utf8");
      const guardRecord = readFileSync(guard, "utf8");
      const bootLine = /^boot: [a-f0-9-]{36}$/m;
      const current = bootLine.exec(readyRecord)?.[0];
      assert.ok(current, "Registration must contain the Windows boot identifier");
      assert.equal(bootLine.exec(guardRecord)?.[0], current);
      const prior = "boot: " + randomUUID();
      // Simulate the same index on disk after a full restart of the current host.
      writeFileSync(ready, readyRecord.replace(bootLine, prior));
      cli(root, ["maintain"]);
      assert.deepEqual(readFileSync(active), activeBytes);
      assert.deepEqual(readFileSync(lock), lockBytes);
      writeFileSync(guard, guardRecord.replace(bootLine, prior + "x"));
      cli(root, ["maintain"]);
      assert.deepEqual(readFileSync(active), activeBytes);
      assert.deepEqual(readFileSync(lock), lockBytes);
      writeFileSync(guard, guardRecord.replace(bootLine, prior));
    } else if (sameBoot) {
      assert.equal(existsSync(active + ".job-exited"), false);
    } else {
      const evidence = interruptGit ? active + ".job-exited" : receipt;
      await waitFor(() => existsSync(evidence) && readFileSync(evidence, "utf8").endsWith("\n"), "No exit record for the writer");
      const mismatchedReceipt = unknown + (interruptGit ? ".job-exited" : ".finished");
      const record = readFileSync(evidence);
      writeFileSync(mismatchedReceipt, record);
      preserved.set(mismatchedReceipt, record);
    }
    assert.equal(existsSync(lock), interruptGit, "Only interrupted Git should leave its lock");
    if (interruptGit) {
      assert.equal(existsSync(receipt), false);
    } else if (owner.job) {
      await waitFor(() => existsSync(active + ".job-exited"), "The Windows job still has live processes");
    }
    const leftovers = [active, lock, receipt, active + ".job-ready", active + ".job-guard", active + ".job-exited",
      active + ".owner.json", active + ".git-trace"];
    for (let pass = 0; pass < 2; pass++) {
      if (backgroundWatch) {
        await waitFor(() => leftovers.every(path => !existsSync(path)), "watch did not clear the orphaned submission index", 45_000);
      } else {
        cli(root, ["maintain"]);
      }
      for (const path of leftovers) {
        assert.equal(existsSync(path), false, path);
      }
      for (const [path, bytes] of preserved) {
        assert.deepEqual(readFileSync(path), bytes, path);
      }
    }
  } finally {
    writeFileSync(release, "");
    child.kill();
    await closed;
    await stopWatcher?.();
    const pid = filterPid;
    if ((earlierBoot || sameBoot) && pid !== undefined) {
      await waitFor(() => exited(pid), "The Git filter did not release its process");
    } else if (active) {
      const lock = active + ".lock";
      await waitFor(() => !existsSync(lock) || existsSync(active + ".finished") || existsSync(active + ".job-exited"),
        "git add did not release its lock or exit");
    }
  }
  assert.deepEqual(readFileSync(join(root, ".git", "index")), index);
});

test("maintenance removes a real Git index lock from a large trace after the snapshot process crashes", { timeout: 180_000 }, async t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const card = cli(root, ["create"], { title: "Exercise recovery after the snapshot process crashes" });
  approveFixture(root, ["approve", card.id]);
  const { worktree } = cli(root, ["start", card.id]);
  writeFileSync(join(worktree, "source.txt"), "changed\n");
  const request = join(root, "writer-request.local");
  const preload = `
    import child from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const spawnSync = child.spawnSync;
    const spawn = child.spawn;
    child.spawn = (command, args, options) => {
      // This case exercises Trace2 recovery without a Windows Job Object.
      if (options?.env?.TASKBOARD_SUBMISSION_JOB) {
        return spawn(process.execPath, ["-e", "process.exit(1)"], options);
      }
      return spawn(command, args, options);
    };
    child.spawnSync = (command, args, options) => {
      if (command === "git" && args[0] === "add" && options.env.GIT_INDEX_FILE) {
        writeFileSync(process.env.TASKBOARD_TEST_WRITER_REQUEST, JSON.stringify({
          worker: process.pid,
          index: options.env.GIT_INDEX_FILE,
          flight: options.env.GIT_TRACE2_PARENT_SID,
        }));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
        throw new Error("Test did not stop the snapshot worker");
      }
      return spawnSync(command, args, options);
    };
    syncBuiltinESMExports();
  `;
  const preview = spawn(process.execPath, commandArgs(root, ["preview", card.id, "--compact"]), {
    env: { ...env, NODE_OPTIONS: "--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64"),
      TASKBOARD_TEST_WRITER_REQUEST: request },
    stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
  });
  const previewClosed = once(preview, "close");
  const waitFor = async (predicate: () => boolean, message: string) => {
    const limit = Date.now() + 40_000;
    while (!predicate() && Date.now() < limit) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(predicate(), message);
  };
  let workerPid: number | undefined;
  let gitPid: number | undefined;
  let writer: ReturnType<typeof spawn> | undefined;
  let writerClosed: Promise<unknown> | undefined;
  try {
    await waitFor(() => existsSync(request) && readFileSync(request, "utf8").endsWith("}"), "Snapshot did not start a writer");
    const { index, worker, flight } = JSON.parse(readFileSync(request, "utf8"));
    workerPid = worker;
    const trace = flight ? index + ".git-trace" : join(root, "test-git-trace.local");
    // Give real Git an input pipe held by the test so it can keep its own
    // lock open even after the snapshot worker that requested it has died.
    writer = spawn("git", ["update-index", "--stdin"], {
      cwd: worktree, env: { ...env, GIT_INDEX_FILE: index, GIT_TRACE2_EVENT: trace, GIT_TRACE2_PARENT_SID: flight },
      stdio: ["pipe", "ignore", "inherit"], windowsHide: true,
    });
    writerClosed = once(writer, "close");
    const lock = index + ".lock";
    await waitFor(() => existsSync(lock), "git update-index did not create its lock");
    const start = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .find(event => event.event === "start" && event.argv.includes("--stdin"));
    assert.ok(start);
    gitPid = Number.parseInt(/-P([a-fA-F0-9]{8})$/.exec(start.sid)![1], 16);
    process.kill(workerPid!, "SIGKILL");
    await previewClosed;
    workerPid = undefined;
    assert.equal(existsSync(index + ".finished"), false);
    cli(root, ["maintain"]);
    assert.equal(readFileSync(index).subarray(0, 4).toString(), "DIRC");
    assert.equal(existsSync(lock), true);

    process.kill(gitPid, "SIGKILL");
    await writerClosed;
    gitPid = undefined;
    assert.equal(existsSync(lock), true, "The interrupted Git must leave its own lock");
    assert.equal(existsSync(index + ".finished"), false);
    const padding = JSON.stringify({ event: "data", sid: start.sid, value: "x".repeat(4096) }) + "\n";
    const traceBytes = readFileSync(trace, "utf8") + padding.repeat(300);
    assert.ok(Buffer.byteLength(traceBytes) > 1024 * 1024);
    if (flight) {
      writeFileSync(trace, traceBytes.replaceAll(flight, randomUUID().replaceAll("-", "")));
      cli(root, ["maintain"]);
      assert.equal(existsSync(index), true);
      assert.equal(existsSync(lock), true);
      writeFileSync(trace, traceBytes);
    }
    cli(root, ["maintain"]);
    for (const path of [index, lock, index + ".owner.json", index + ".git-trace"]) {
      assert.equal(existsSync(path), false, path);
    }
  } finally {
    writer?.stdin?.end();
    for (const pid of [gitPid, workerPid]) {
      if (pid !== undefined) {
        try { process.kill(pid, "SIGKILL"); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
    preview.kill();
    await Promise.all([previewClosed, writerClosed]);
  }
});

test("maintenance migrates idle legacy worktrees and repeatedly removes only project legacy attachments", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  git(root, "branch", "side");
  const card = cli(root, ["create"], { title: "Idle migration", criteria: ["Keep the index"] });
  approveFixture(root, ["approve", card.id]);
  const started = cli(root, ["start", card.id], { target: "side" });
  const integration = join(root, ".tasks", "worktrees", ".accept-" + card.id);
  mkdirSync(dirname(integration), { recursive: true });
  git(root, "worktree", "add", integration, "side");
  writeFileSync(join(integration, "kept.local"), "integration data");
  cli(root, ["pause", card.id]);
  const legacy = join(root, ".taskboard-worktrees", card.id);
  mkdirSync(dirname(legacy));
  git(root, "worktree", "move", started.worktree, legacy);
  writeFileSync(join(legacy, "source.txt"), "staged\n"); git(legacy, "add", "source.txt");
  writeFileSync(join(legacy, "notes.local"), "preserved\n");
  const before = git(legacy, "status", "--porcelain", "--ignored");
  const ownAttachment = join(root, ".tasks", "attachments", "owned.txt");
  writeFileSync(ownAttachment, "board attachment");
  for (let pass = 0; pass < 2; pass++) {
    mkdirSync(join(root, ".codex-attachments"));
    writeFileSync(join(root, ".codex-attachments", "legacy.jpg"), "legacy");
    cli(root, ["maintain"]);
    assert.ok(!existsSync(join(root, ".codex-attachments")));
    assert.equal(readFileSync(ownAttachment, "utf8"), "board attachment");
  }
  const current = cli(root, ["show", card.id]);
  assert.equal(current.status, "ready");
  assert.equal(readFileSync(join(root, ".worktrees", ".accept-" + card.id, "kept.local"), "utf8"), "integration data");
  assert.equal(current.git.worktree, realpathSync(join(root, ".worktrees", card.id)));
  assert.equal(git(current.git.worktree, "status", "--porcelain", "--ignored"), before);
  assert.ok(!existsSync(join(root, ".taskboard-worktrees")));
  assert.ok(!existsSync(join(root, ".tasks", "worktrees")));
  const outside = fixture(t);
  writeFileSync(join(outside, "keep"), "outside");
  symlinkSync(outside, join(root, ".codex-attachments"), process.platform === "win32" ? "junction" : "dir");
  cli(root, ["maintain"]);
  assert.equal(readFileSync(join(outside, "keep"), "utf8"), "outside");
  assert.ok(JSON.parse(readFileSync(join(root, ".tasks", "maintenance.json"), "utf8")).some((job: { operation: string }) => job.operation === "attachments"));
});

test("watch cleans an active cancelled task after its session releases the worktree", { timeout: 90_000 }, async t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  cli(root, ["settings"], { autoMode: false });
  const start = (title: string) => {
    const card = cli(root, ["create"], { title });
    approveFixture(root, ["approve", card.id]);
    return cli(root, ["start", card.id]);
  };
  const { task, worktree } = start("Cancelled while active");
  const neighbor = start("Neighbor");
  git(root, "worktree", "add", "--detach", join(root, "external"));
  const head = git(worktree, "rev-parse", "HEAD");
  const registrations = () => git(root, "worktree", "list", "--porcelain");
  const before = registrations();
  writeFileSync(join(worktree, "source.txt"), "staged change\n");
  git(worktree, "add", "source.txt");
  writeFileSync(join(worktree, "source.txt"), "working change\n");
  writeFileSync(join(worktree, "user.txt"), "untracked data\n");
  const release = registerRuntime(root, { kind: "slot", role: "executor", task: task.id })!;
  let closed;
  try {
    closed = cli(root, ["cancel", task.id], { reason: "Stop active work" });
    assert.equal(closed.status, "cancelled");
    assert.equal(existsSync(worktree), true);
    assert.equal(registrations(), before);
    assert.equal(readFileSync(join(worktree, "user.txt"), "utf8"), "untracked data\n");
    assert.equal(existsSync(join(root, ".tasks", "maintenance.json")), false);
    // A job persisted by an older version must not prevent cleanup on watch startup.
    onBoard(locateBoard(root), store => maintenanceFailure(store, "cleanup",
      new TaskboardError("WORKTREE_IN_USE", "A live agent still uses the task resources."), task.id));
    assert.deepEqual(cli(root, ["maintain"]).cleaned, []);
    assert.equal(registrations(), before);
  } finally {
    release();
  }
  const watcher = spawn(process.execPath, commandArgs(root, ["watch"]), {
    env, stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  const exited = once(watcher, "close");
  const reader = createInterface({ input: watcher.stdout });
  const frames = reader[Symbol.asyncIterator]();
  t.signal.addEventListener("abort", () => watcher.kill(), { once: true });
  try {
    const { value } = await frames.next();
    assert.equal(typeof value, "string");
    assert.deepEqual(JSON.parse(value!).data.cleanedTasks, [task.id]);
  } finally {
    reader.close();
    watcher.kill();
    await exited;
  }
  assert.equal(existsSync(worktree), false);
  assert.equal(registrations().includes("branch " + task.git.branch), false);
  assert.deepEqual(cli(root, ["maintain"]).cleaned, []);
  assert.equal(registrations().includes("branch " + neighbor.task.git.branch), true);
  assert.equal(existsSync(neighbor.worktree), true);
  assert.equal(existsSync(join(root, "external", "source.txt")), true);
  assert.equal(git(root, "rev-parse", task.git.branch), head);

  const draft = cli(root, ["return-to-draft", task.id], { revision: closed.revision });
  assert.deepEqual(draft.history.slice(0, closed.history.length), closed.history);
  approveFixture(root, ["approve", draft.id], { revision: draft.revision });
  const resumed = cli(root, ["start", draft.id]);
  assert.equal(git(resumed.worktree, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(resumed.worktree, "source.txt"), "utf8"), "working change\n");
  assert.equal(readFileSync(join(resumed.worktree, "user.txt"), "utf8"), "untracked data\n");
  assert.equal(git(resumed.worktree, "show", ":source.txt"), "staged change");
});

test("start restores cancelled edits in a retained worktree with ignored files", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const card = cli(root, ["create"], { title: "Resume with local cache" });
  approveFixture(root, ["approve", card.id]);
  const { task, worktree } = cli(root, ["start", card.id]);
  const head = git(worktree, "rev-parse", "HEAD");
  const registrations = git(root, "worktree", "list", "--porcelain");
  const cached = join(worktree, "local.cache");
  const tracked = join(worktree, "source.txt");
  const untracked = join(worktree, "user.txt");
  const exclude = join(root, ".git", "info", "exclude");
  writeFileSync(exclude, "local.cache\n");
  writeFileSync(cached, "cache data\n");
  writeFileSync(tracked, "staged change\n");
  git(worktree, "add", "source.txt");
  writeFileSync(tracked, "working change\n");
  writeFileSync(untracked, "untracked data\n");

  cli(root, ["cancel", task.id], { reason: "Resume the same card later" });
  const closed = cli(root, ["show", task.id]);
  assert.equal(closed.status, "cancelled");
  assert.match(closed.savedChanges.sha, /^[0-9a-f]{40}$/);
  assert.equal(closed.savedChanges.restored, undefined);
  assert.equal(git(root, "worktree", "list", "--porcelain"), registrations);
  assert.equal(readFileSync(cached, "utf8"), "cache data\n");
  assert.equal(readFileSync(tracked, "utf8"), "baseline\n");
  assert.equal(existsSync(untracked), false);

  const draft = cli(root, ["return-to-draft", task.id], { revision: closed.revision });
  assert.deepEqual(draft.history.slice(0, closed.history.length), closed.history);
  const ready = approveFixture(root, ["approve", draft.id], { revision: draft.revision });
  writeFileSync(exclude, "local.cache\nuser.txt\n");
  writeFileSync(untracked, "new ignored data\n");
  cli(root, ["start", ready.id], { revision: ready.revision }, "PROTECTED_PATH_COLLISION");
  assert.equal(readFileSync(untracked, "utf8"), "new ignored data\n");
  assert.equal(git(worktree, "show", ":source.txt"), "baseline");
  const afterConflict = cli(root, ["show", task.id]);
  assert.equal(afterConflict.revision, ready.revision);
  assert.deepEqual(afterConflict.savedChanges, closed.savedChanges);
  rmSync(untracked);
  writeFileSync(exclude, "local.cache\n");

  const resumed = cli(root, ["start", ready.id], { revision: ready.revision });
  assert.equal(resumed.worktree, worktree);
  assert.equal(git(root, "worktree", "list", "--porcelain"), registrations);
  assert.equal(git(root, "rev-parse", task.git.branch), head);
  assert.equal(git(worktree, "show", ":source.txt"), "staged change");
  assert.equal(readFileSync(tracked, "utf8"), "working change\n");
  assert.equal(readFileSync(untracked, "utf8"), "untracked data\n");
  assert.equal(readFileSync(cached, "utf8"), "cache data\n");
  assert.deepEqual(cli(root, ["show", task.id]).savedChanges.restored, { destination: "worktree", path: worktree });
  assert.equal(cli(root, ["start", task.id]).worktree, worktree);
  assert.equal(git(worktree, "show", ":source.txt"), "staged change");
});

test("cancelled task maintenance preserves staged and untracked edits in the existing saved-changes mechanism", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const card = cli(root, ["create"], { title: "Cancelled local edits", criteria: ["Keep edits"] });
  approveFixture(root, ["approve", card.id]);
  const { worktree } = cli(root, ["start", card.id]);
  writeFileSync(join(worktree, "source.txt"), "staged change\n"); git(worktree, "add", "source.txt");
  writeFileSync(join(worktree, "user.txt"), "untracked user data\n");
  cli(root, ["cancel", card.id], { reason: "No longer needed" });
  assert.ok(!existsSync(worktree));
  const closed = cli(root, ["show", card.id]);
  assert.equal(closed.status, "cancelled");
  assert.match(closed.savedChanges.sha, /^[0-9a-f]{40}$/);
  const restored = cli(root, ["restore-changes", card.id], { revision: closed.revision, destination: "worktree" });
  assert.equal(readFileSync(join(restored.path, "source.txt"), "utf8"), "staged change\n");
  assert.equal(readFileSync(join(restored.path, "user.txt"), "utf8"), "untracked user data\n");
  assert.equal(git(restored.path, "diff", "--cached", "--name-only"), "source.txt");
  const legacy = join(root, ".tasks", "worktrees", restored.path.split(/[\\/]/).at(-1)!);
  mkdirSync(dirname(legacy), { recursive: true });
  git(root, "worktree", "move", restored.path, legacy);
  const backupPath = join(root, ".tasks", "pending", card.id + ".json.saved");
  const backup = JSON.parse(readFileSync(backupPath, "utf8"));
  backup.restored.path = legacy; writeFileSync(backupPath, JSON.stringify(backup));
  git(root, "worktree", "lock", legacy);
  cli(root, ["maintain"]);
  assert.ok(existsSync(legacy));
  git(root, "worktree", "unlock", legacy);
  cli(root, ["maintain"]);
  const recovered = cli(root, ["restore-changes", card.id], { revision: closed.revision, destination: "worktree" });
  assert.equal(recovered.path, restored.path);
  assert.equal(readFileSync(join(recovered.path, "user.txt"), "utf8"), "untracked user data\n");
  assert.equal(git(recovered.path, "diff", "--cached", "--name-only"), "source.txt");
  assert.deepEqual(JSON.parse(readFileSync(join(root, ".tasks", "maintenance.json"), "utf8")), []);
});

test("Windows watch retries cancelled cleanup after a file lock is released", {
  skip: process.platform !== "win32",
  timeout: 75_000,
}, async t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const card = cli(root, ["create"], { title: "Cancelled with an open file" });
  approveFixture(root, ["approve", card.id]);
  const { task, worktree } = cli(root, ["start", card.id]);
  const file = join(worktree, "source.txt");
  const registrations = () => git(root, "worktree", "list", "--porcelain");
  const before = registrations();
  const script = [
    "$file = [IO.File]::Open($env:TASKBOARD_TEST_LOCKED_FILE, 'Open', 'Read', 'Read')",
    "try { [Console]::WriteLine('locked'); [Console]::ReadLine() } finally { $file.Dispose() }",
  ].join("\n");
  const holder = spawn("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    env: { ...env, TASKBOARD_TEST_LOCKED_FILE: file },
    windowsHide: true,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const released = once(holder, "close");
  try {
    const lock = await Promise.race([once(holder.stdout, "data"), released]);
    assert.equal(String(lock[0]).trim(), "locked");
    cli(root, ["cancel", task.id], { reason: "Retry after the handle closes" });
    assert.equal(existsSync(worktree), true);
    assert.equal(registrations(), before);
    assert.equal(readFileSync(file, "utf8"), "baseline\n");
    const jobs = JSON.parse(readFileSync(join(root, ".tasks", "maintenance.json"), "utf8"));
    assert.equal(jobs.find((job: { task?: string }) => job.task === task.id)?.error.code, "WORKTREE_ACCESS_DENIED");
    assert.deepEqual(cli(root, ["maintain"]).cleaned, []);
  } finally {
    holder.stdin.end();
    await released;
  }
  const watcher = spawn(process.execPath, commandArgs(root, ["watch"]), {
    env, stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  const exited = once(watcher, "close");
  const reader = createInterface({ input: watcher.stdout });
  t.signal.addEventListener("abort", () => watcher.kill(), { once: true });
  try {
    let cleaned = false;
    for await (const line of reader) {
      if (JSON.parse(line).data?.cleanedTasks.includes(task.id)) {
        cleaned = true;
        break;
      }
    }
    assert.equal(cleaned, true);
  } finally {
    reader.close();
    watcher.kill();
    await exited;
  }
  assert.equal(existsSync(worktree), false);
  assert.equal(registrations().includes("branch " + task.git.branch), false);
});

test("cleanup preserves unregistered QA, queues dependency repair and closes its internal fault after retry", t => {
  const root = fixture(t, true);
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "result\n"));
  const exclude = join(root, ".git", "info", "exclude");
  writeFileSync(exclude, readFileSync(exclude, "utf8") + "\n/node_modules/\n");
  mkdirSync(join(worktree, "node_modules", "fixture-dependency"), { recursive: true });
  writeFileSync(join(worktree, "node_modules", "fixture-dependency", "index.js"), "export default 1;\n");
  mkdirSync(join(worktree, ".tasks", "qa"), { recursive: true });
  writeFileSync(join(worktree, ".tasks", "qa", "required.png"), "review evidence");
  writeFileSync(join(worktree, "unknown.local"), "user data");
  const done = cli(root, ["accept", task.id], { revision: task.revision });
  assert.equal(done.status, "done"); assert.equal(done.cleanupWarning, undefined);
  const fault = join(root, ".tasks", "maintenance.json");
  assert.equal(JSON.parse(readFileSync(fault, "utf8")).filter((job: { operation: string }) => job.operation === "cleanup").length, 1);
  const qaSource = ".tasks/qa/required.png";
  assert.equal(readFileSync(join(worktree, qaSource), "utf8"), "review evidence");
  const readCleanupFacts = () => worklogText(root).match(/^  - worktree cleanup:.*$/gm) ?? [];
  const originalJobs = JSON.parse(readFileSync(fault, "utf8"));
  const cleanup = originalJobs.find((job: { operation: string }) => job.operation === "cleanup");
  const beforeRetry = readCleanupFacts();
  assert.match(beforeRetry.at(-1)!, /failed; resources retained for retry/);
  cli(root, ["maintain"]); cli(root, ["maintain"]);
  assert.deepEqual(JSON.parse(readFileSync(fault, "utf8")), originalJobs);
  assert.deepEqual(readCleanupFacts(), beforeRetry);
  cleanup.cleanupRetryAt = 0;
  writeFileSync(fault, JSON.stringify(originalJobs));
  cli(root, ["maintain"]);
  const afterRetry = JSON.parse(readFileSync(fault, "utf8"));
  assert.equal(afterRetry.length, 1);
  assert.equal(afterRetry[0].attempts, cleanup.attempts + 1);
  assert.ok(afterRetry[0].cleanupRetryAt > Date.now());
  assert.deepEqual(readCleanupFacts().slice(beforeRetry.length), [
    "  - worktree cleanup: started; outcome unknown",
    "  - worktree cleanup: failed; resources retained for retry",
  ]);
  assert.equal(readFileSync(join(worktree, "unknown.local"), "utf8"), "user data");
  // The diagnostic agent removes only independently reproduced dependency bytes.
  assert.equal(readFileSync(join(worktree, "node_modules", "fixture-dependency", "index.js"), "utf8"), "export default 1;\n");
  rmSync(join(worktree, "node_modules"), { recursive: true });
  cli(root, ["cleanup", task.id], undefined, "DIRTY_WORKTREE");
  cli(root, ["cleanup", task.id], { artifacts: ["unknown.local", qaSource] });
  assert.ok(!existsSync(worktree));
  assert.deepEqual(JSON.parse(readFileSync(fault, "utf8")), []);
  const closed = cli(root, ["show", task.id]);
  assert.equal(closed.status, "done");
  const artifact = closed.artifacts.find((item: { source: string }) => item.source === qaSource);
  assert.match(artifact.file, /saved-artifacts/);
  assert.equal(readFileSync(artifact.file, "utf8"), "review evidence");
});

function submitFixture(root: string, edit: (worktree: string) => void, target?: string, artifacts?: string[]) {
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  const task = cli(root, ["create"], { title: "Deliver result", criteria: ["Result is delivered."] });
  approveFixture(root, ["approve", task.id]);
  const { worktree } = cli(root, ["start", task.id], target ? { target } : undefined);
  edit(worktree);
  const { token } = cli(worktree, ["preview", task.id]);
  const reviewed = cli(worktree, ["submit", task.id], {
    token, message: "feat: deliver result", summary: "Delivered", checks: ["Read the result"], artifacts,
  });
  return { task: reviewed, worktree };
}

test("tool requests survive reading and unblocking until individually answered", { timeout: 120_000 }, t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const { id } = cli(root, ["create"], { title: "Check tools", criteria: ["Check the API"] });
  approveFixture(root, ["approve", id]);
  cli(root, ["start", id]);
  // Reproduce the original sequence numbers without launching a process for every prior event.
  onBoard(locateBoard(root), store => {
    const task = store.card(id);
    while (task.history.length < 120) {
      task.history.push({ at: task.updatedAt, action: "coordination", actor: "manager", text: "Earlier update" });
    }
    store.save(task);
  });
  cli(root, ["tool-request", id], { server: "docs", tool: "read", reason: "Read API" });
  const other = cli(root, ["message", id], { kind: "question", text: "Keep the defaults?" });
  cli(root, ["manager-message", id], { text: "Use the local fixture instead" });
  const update = cli(root, ["message", id], { text: "Tool request is obsolete" });
  const blocked = cli(root, ["block", id], { reason: "Waiting for a decision", condition: "Confirm plan" });
  cli(root, ["manager-ack", id], { through: update.sequence });
  const questions = (messages: { kind: string; sequence: number; text: string }[]) =>
    messages.filter(item => item.kind === "question").map(item => [item.sequence, item.text]);
  const request = [121, 'Tool requested: {"server":"docs","tool":"read"}. Read API'];
  const remaining = [other.sequence, "Keep the defaults?"];
  assert.deepEqual(questions(cli(root, ["manager-inbox"])), [request, remaining]);
  cli(root, ["unblock", id], { revision: blocked.revision, reason: "Local fixture available" });

  function check(expected: (string | number)[][]) {
    const snapshot = cli(root, ["list", "--compact"]);
    for (const messages of [snapshot.managerInbox, cli(root, ["manager-inbox"])]) {
      assert.deepEqual(questions(messages), expected);
    }
    const card = cli(root, ["show", id]);
    assert.deepEqual(card.toolGrants ?? [], []);
    for (const view of [snapshot.tasks[0], cli(root, ["show", id, "--compact"])]) {
      assert.equal(view.status, "ready");
      assert.equal(view.questionAudience, expected.length ? "manager" : undefined);
    }
    const plan = cli(root, ["auto-queue"]).plan;
    assert.deepEqual(plan.waiting, expected.length ? [{ id, reason: "answer-required" }] : []);
    assert.equal(plan.next?.action, expected.length ? undefined : "start");
  }

  check([request, remaining]);
  cli(root, ["manager-message", id], { kind: "decision", replyTo: 121, text: "Close without access" });
  check([remaining]);
  cli(root, ["manager-message", id], { replyTo: other.sequence, text: "Keep defaults" });
  check([]);
});

test("queue plan binds one submission reminder to executor revision and HEAD", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const { id } = cli(root, ["create"], { title: "Finish", criteria: ["Delivered"] });
  approveFixture(root, ["approve", id]);
  const { worktree } = cli(root, ["start", id]);
  const { revision } = cli(root, ["show", id]);
  const head = git(worktree, "rev-parse", "HEAD");
  const plan = () => cli(root, ["auto-queue"]).plan;
  const message = { text: "Ready", readyToSubmit: { revision, head } };
  writeFileSync(join(worktree, "pending.txt"), "unfinished");
  cli(root, ["message", id], { text: "Ready" });
  assert.equal(plan().next, null);
  cli(root, ["manager-message", id], message, "INVALID_INPUT");
  cli(root, ["message", id], { ...message, readyToSubmit: { revision: revision - 1, head } }, "REVISION_CONFLICT");
  const first = cli(root, ["message", id], message);
  assert.equal(plan().next.replyTo, first.sequence);
  git(worktree, "commit", "--allow-empty", "-m", "test: move head");
  assert.equal(plan().next, null);
  cli(root, ["manager-message", id], { text: "Submit", replyTo: first.sequence }, "INVALID_TRANSITION");
  message.readyToSubmit.head = git(worktree, "rev-parse", "HEAD");
  const second = cli(root, ["message", id], message);
  const reminder = { text: "Submit", replyTo: second.sequence };
  assert.equal(plan().next.action, "remind");
  cli(root, ["manager-message", id], reminder);
  cli(root, ["manager-message", id], reminder, "INVALID_TRANSITION");
  cli(root, ["message", id], message, "INVALID_INPUT");
  assert.equal(plan().waiting[0].reason, "awaiting-submission");
  assert.equal(cli(root, ["show", id]).status, "in_progress");
});

test("queue plan separates busy roles and rechecks approved integrations", t => {
  const root = fixture(t, true);
  const { task } = submitFixture(root, folder => writeFileSync(join(folder, "result.txt"), "ok"));
  cli(root, ["settings"], { reviewMode: "reviewer", taskLimits: { executor: 1, reviewer: 1 } });
  const draft = cli(root, ["create"], { title: "New" });
  const other = cli(root, ["create"], { title: "Independent", criteria: ["Delivered"] });
  approveFixture(root, ["approve", other.id]);
  const plan = () => cli(root, ["auto-queue"]).plan;
  assert.equal(plan().next.action, "review");
  const release = registerRuntime(root, { kind: "slot", role: "reviewer", task: draft.id })!;
  try {
    const available = plan();
    assert.equal(available.next.id, other.id);
    assert.equal(available.waiting.find((item: { id: string }) => item.id === task.id).reason, "reviewer-busy");
    assert.deepEqual(plan(), available);
  } finally {
    release();
  }
  const targetHead = git(root, "rev-parse", "HEAD");
  cli(root, ["review-approve", task.id], {
    revision: task.revision, targetHead, summary: "Verified", evidence: ["Result checked"],
  });
  const confirmed = cli(root, ["create"], { title: "Finish the correction", criteria: ["Corrected"] });
  approveFixture(root, ["approve", confirmed.id]);
  const { worktree } = cli(root, ["start", confirmed.id]);
  const { revision } = cli(root, ["show", confirmed.id]);
  cli(root, ["message", confirmed.id], {
    text: "Corrected", readyToSubmit: { revision, head: git(worktree, "rev-parse", "HEAD") },
  });
  const approved = plan();
  assert.deepEqual(approved.alternatives.map((item: { action: string }) => item.action), ["remind", "start", "plan"]);
  assert.equal(approved.next.action, "integrate");
  assert.equal(approved.next.targetHead, targetHead);
  assert.deepEqual(plan(), approved);
  assert.equal(git(root, "rev-parse", "HEAD"), targetHead);
  cli(root, ["auto-queue"], { revision: 0, order: [other.id] });
  assert.equal(plan().next.id, other.id);
  cli(root, ["auto-queue"], { revision: 1, order: [] });
  cli(root, ["manager-message", confirmed.id], { text: "Submit", replyTo: approved.alternatives[0].replyTo });
  git(root, "commit", "--allow-empty", "-m", "test: advance target");
  assert.equal(plan().next.action, "review");
  const executor = registerRuntime(root, { kind: "slot", role: "executor", task: other.id })!;
  try {
    assert.equal(plan().next.action, "review");
  } finally {
    executor();
  }
  cli(root, ["settings"], { reviewMode: "human" });
  assert.equal(plan().next.id, other.id);
});

test("retry-review rejects malformed or stale requests without changing either project", t => {
  const roots = [fixture(t, true), fixture(t, true)];
  const [first, other] = roots.map(root => {
    const { task } = submitFixture(root, folder => writeFileSync(join(folder, "file.txt"), "text"));
    cli(root, ["settings"], { reviewMode: "reviewer" });
    return task;
  });
  assert.equal(first.id, other.id);
  const args = ["retry-review", first.id];
  const { revision, submission } = cli(roots[0], args);
  for (const invalid of ["12x", "1e2", "0x10", false, 1.5, null]) {
    cli(roots[0], args, { revision, submission: invalid }, "INVALID_INPUT");
  }
  cli(roots[0], args, { revision: revision + 1, submission }, "REVISION_CONFLICT");
  cli(roots[0], args, { revision, submission: submission + 1 }, "REVISION_CONFLICT");
  cli(roots[0], args, { revision, submission }, "INVALID_STATE");
  for (const root of roots) {
    assert.equal(cli(root, args).state, "idle");
  }
});

test("build output cleanup isolates sequential and parallel acceptance cycles", { timeout: 240_000 }, async t => {
  const root = fixture(t, true);
  const delay = promisify(setTimeout);
  const buildBytes = 1024 * 1024;
  const buildScript = `
    const fs = require("node:fs");
    const path = require("node:path");
    const [output, release] = process.argv.slice(1);
    fs.mkdirSync(path.join(output, "bin"));
    const manifest = {};
    function produce(name, content) {
      const file = path.join(output, name);
      fs.writeFileSync(file, content, { flag: "wx" });
      const s = fs.statSync(file, { bigint: true });
      manifest[name] = [s.dev, s.ino, s.birthtimeNs, s.size, s.mtimeNs, s.ctimeNs].join(":");
    }
    if (release) {
      produce("bin/edit.txt", "original");
    }
    produce("bin/result.bin", Buffer.alloc(${buildBytes}, 23));
    fs.writeFileSync(process.env.AI_TASKBOARD_BUILD_MANIFEST, JSON.stringify(manifest), { flag: "wx" });
    if (release) {
      const timer = setInterval(() => {
        if (fs.existsSync(release)) clearInterval(timer);
      }, 20);
    }
  `;
  const status = (id: string) => cli(root, ["cleanup-status", id]);
  const prepare = (label: string) => submitFixture(root, worktree => {
    writeFileSync(join(worktree, label + ".txt"), label);
  });
  const input = (release = "") => ({
    executable: process.execPath,
    args: ["-e", buildScript, "{output}", release],
  });
  const measure = (path: string) => existsSync(path) ? fs.statSync(path).size : 0;
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 20_000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, "Timed out waiting for build output");
      await delay(25);
    }
  };
  const watchCleanup = async (id: string) => {
    const watcher = spawn(process.execPath, commandArgs(root, ["watch"]), {
      env, stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
    });
    const exited = once(watcher, "close");
    const reader = createInterface({ input: watcher.stdout });
    const stop = () => watcher.kill();
    t.signal.addEventListener("abort", stop, { once: true });
    try {
      for await (const line of reader) {
        if (JSON.parse(line).data?.cleanedTasks.includes(id)) return;
      }
      assert.fail("Board watcher exited without cleaning " + id);
    } finally {
      t.signal.removeEventListener("abort", stop);
      reader.close();
      watcher.kill();
      await exited;
    }
  };

  // Two serial builds on the same board. The second cleanup encounters a temporary Git lock.
  for (const locked of [false, true]) {
    const { task, worktree } = prepare(locked ? "deferred" : "direct");
    const before = cli(root, ["cleanup-status", task.id], undefined, "INVALID_TRANSITION");
    assert.equal(existsSync(join(worktree, ".tasks", "build-outputs")), false);
    if (!locked) {
      cli(root, ["build", task.id], { ...input(), args: ["-v"] }, "INVALID_INPUT");
      cli(root, ["build", task.id], { ...input(), executable: "node\0" }, "INVALID_INPUT");
    }
    const started = performance.now();
    const { path } = cli(root, ["build", task.id], input());
    const output = join(path, "bin", "result.bin");
    assert.equal(measure(output), buildBytes);
    const built = performance.now();
    if (locked) git(root, "worktree", "lock", worktree);
    const accepted = cli(root, ["accept", task.id], { revision: task.revision });
    const afterAccept = status(task.id);
    const acceptedBytes = measure(output);
    assert.equal(accepted.status, "done");
    assert.equal(afterAccept.pending, locked);
    if (locked) {
      assert.equal(afterAccept.reason, "WORKTREE_LOCKED");
      assert.equal(acceptedBytes, buildBytes);
      assert.deepEqual(cli(root, ["maintain"]).cleaned, []);
      git(root, "worktree", "unlock", worktree);
      await watchCleanup(task.id);
    }
    const afterCleanup = status(task.id);
    assert.deepEqual(afterCleanup, { pending: false, entries: [] });
    assert.equal(measure(output), 0);
    assert.equal(existsSync(worktree), false);
    t.diagnostic(JSON.stringify({
      condition: locked ? "temporary Git lock" : "free at acceptance",
      bytes: [0, buildBytes, acceptedBytes, 0],
      before: before.code,
      accepted: afterAccept,
      cleaned: afterCleanup,
      buildMs: Math.round(built - started),
    }));
  }

  // Keep both producers live until both have written their respective output.
  const parallel = [prepare("parallel-a"), prepare("parallel-b")].map(({ task, worktree }) => {
    const release = join(root, ".git", task.id + ".release");
    const child = spawn(process.execPath, commandArgs(root, ["build", task.id], input(release)), {
      env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
    });
    child.stdin.end(JSON.stringify(input(release)));
    let stdout = "";
    child.stdout.on("data", chunk => {
      stdout += chunk;
    });
    const closed = once(child, "close");
    const area = join(worktree, ".tasks", "build-outputs");
    const run = () => join(area, fs.readdirSync(area)[0]!);
    return { task, worktree, area, run, release, closed, response: () => JSON.parse(stdout) };
  });
  try {
    for (const { area, run } of parallel) {
      await waitFor(() => existsSync(area) && fs.readdirSync(area).length === 1 &&
        measure(join(run(), "bin", "result.bin")) === buildBytes);
    }
    const [first, second] = parallel;
    assert.ok(first && second);
    const qa = join(second.worktree, ".tasks", "qa");
    mkdirSync(qa);
    writeFileSync(join(qa, "keep.txt"), "needed QA");
    const outputFirst = join(first.run(), "bin", "result.bin");
    const outputSecond = join(second.run(), "bin", "result.bin");
    for (const { task } of parallel) {
      assert.equal(cli(root, ["accept", task.id], { revision: task.revision }).status, "done");
      assert.equal(status(task.id).reason, "DIRTY_WORKTREE");
    }
    assert.deepEqual(cli(root, ["maintain"]).cleaned, []);
    assert.deepEqual([measure(outputFirst), measure(outputSecond)], [buildBytes, buildBytes]);
    writeFileSync(first.release, "");
    assert.equal((await first.closed)[0], 0, JSON.stringify(first.response()));
    await watchCleanup(first.task.id);
    assert.equal(measure(outputSecond), buildBytes);
    const userFile = join(second.run(), "bin", "user-notes.txt");
    const edited = join(second.run(), "bin", "edit.txt");
    writeFileSync(edited, "changed by user");
    writeFileSync(userFile, "keep handwritten notes");
    assert.equal(readFileSync(userFile, "utf8"), "keep handwritten notes");
    writeFileSync(second.release, "");
    assert.equal((await second.closed)[0], 0, JSON.stringify(second.response()));
    assert.deepEqual(cli(root, ["maintain"]).cleaned, []);
    assert.deepEqual([measure(outputFirst), measure(outputSecond)], [0, 0]);
    const residual = status(second.task.id);
    assert.equal(residual.reason, "DIRTY_WORKTREE");
    assert.equal(readFileSync(edited, "utf8"), "changed by user");
    assert.equal(readFileSync(userFile, "utf8"), "keep handwritten notes");
    assert.equal(readFileSync(join(qa, "keep.txt"), "utf8"), "needed QA");
    assert.match(worklogText(root), /worktree cleanup: worktree removed/);
    t.diagnostic(JSON.stringify({
      condition: "two active builds",
      perBuildBytes: [0, buildBytes, buildBytes, 0],
      firstPending: status(first.task.id).pending,
      secondPending: residual.pending,
      secondReason: residual.reason,
    }));
  } finally {
    for (const { release } of parallel) writeFileSync(release, "");
    await Promise.allSettled(parallel.map(build => build.closed));
  }
});

test("review return transfers link feedback to the same Git worktree", t => {
  const root = fixture(t, true);
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), "See # T-0096\n"));
  cli(root, ["settings"], { reviewMode: "human" });
  const before = cli(root, ["chat", task.id], { text: "Решетка должна быть частью гиперссылки", model: "test", effort: "low" });
  const review = cli(root, ["review", task.id], { compact: true, includeReviewerSettings: true });
  const reason = "Включить решётку и номер задачи в одну гиперссылку с общим подчёркиванием при наведении и фокусе.";
  const decision = { reason, actor: "manager", revision: review.revision, targetHead: review.targetHead, reviewMode: review.settings.reviewMode };
  cli(root, ["accept", task.id], decision, "AUTO_REVIEW_DISABLED");
  const fromDiscussion = { ...decision, actor: "discussion" };
  const returned = cli(root, ["request-changes", task.id], fromDiscussion);
  cli(root, ["request-changes", task.id], fromDiscussion, "REVISION_CONFLICT");
  assert.equal(returned.status, "in_progress");
  assert.deepEqual(returned.history.slice(0, -1), before.history);
  assert.equal(returned.history.at(-1).text, reason);
  const { discussionReturn } = returned;
  assert.equal(discussionReturn, returned.revision);
  const posted = cli(root, ["chat", task.id], { text: "Возвращено", model: "test", effort: "low" });
  const start = { discussionReturn, revision: returned.revision, launchDetails: true };
  cli(root, ["start", task.id, "--compact"], start, "REVISION_CONFLICT");
  assert.equal(cli(root, ["show", task.id]).discussionReturn, discussionReturn);
  const started = cli(root, ["start", task.id, "--compact"], { ...start, revision: posted.revision });
  cli(root, ["start", task.id, "--compact"], { ...start, revision: started.task.revision }, "INVALID_TRANSITION");
  assert.equal(started.task.id, task.id);
  assert.equal(started.worktree, worktree);
  assert.equal(started.task.feedback, reason);
  assert.equal(started.task.handoff.version, 1);
  assert.equal(started.task.handoff.submitted, review.submitted);
  assert.equal(started.task.handoff.targetHead, review.targetHead);
  assert.deepEqual(started.task.handoff.questions, []);
  assert.deepEqual(started.task.handoff.trackedChanges, []);
});

test("restoring a removed worktree consumes its discussion return exactly once", t => {
  const root = fixture(t, true);
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), "See # T-0096\n"));
  const review = cli(root, ["review", task.id], { compact: true });
  const reason = "Include the # in the link";
  const returned = cli(root, ["request-changes", task.id], { actor: "discussion", reason, revision: review.revision, targetHead: review.targetHead });
  git(root, "worktree", "remove", worktree);
  const request = { revision: returned.revision, discussionReturn: returned.discussionReturn, launchDetails: true };
  const started = cli(root, ["start", task.id, "--compact"], request);
  assert.equal(started.worktree, worktree);
  assert.equal(started.task.feedback, reason);
  assert.equal(started.task.discussionReturn, undefined);
  assert.equal(readFileSync(join(worktree, "source.txt"), "utf8"), "See # T-0096\n");
  const restored = cli(root, ["show", task.id]);
  assert.equal(restored.discussionReturn, undefined);
  assert.equal(restored.history.at(-1).action, "start");
  cli(root, ["start", task.id, "--compact"], { ...request, revision: restored.revision }, "INVALID_TRANSITION");
});

test("discussion return does not decide the manager's independent review", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "manager", autoMode: false });
  const { id } = cli(root, ["create"], { title: "Correct link", criteria: ["One link"], workingDirectory: root, expertTeam: {
    work: plannedDraft({}).expertTeam.work,
    review: { lead: "qa-engineer", reason: "Independent verification", stages: [{
      key: "verify", expertId: "qa-engineer", title: "Verify", criteria: ["Checked"], outputs: ["Decision"],
    }] },
  } });
  approveFixture(root, ["approve", id]);
  cli(root, ["start", id]);
  const { token } = cli(root, ["preview", id]);
  const submitted = cli(root, ["submit", id], { token, noChanges: true, summary: "Submitted", checks: ["Checked"] });
  const decision = { revision: submitted.revision, targetHead: null, reviewMode: "manager", reason: "Include the # in the link" };
  cli(root, ["request-changes", id], { ...decision, actor: "manager" }, "EXPERT_STAGES_INCOMPLETE");
  const returned = cli(root, ["request-changes", id], { ...decision, actor: "discussion" });
  assert.equal(returned.status, "in_progress");
  assert.equal(returned.discussionReturn, returned.revision);
  assert.equal(returned.history.at(-1).actor, "agent");
});

test("a large Markdown Worklog stays separate from start, submit and accept", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const now = new Date();
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = year + "-" + month + "-" + String(now.getDate()).padStart(2, "0");
  const folder = join(root, ".tasks", "worklog", year, month);
  mkdirSync(folder, { recursive: true });
  const header = "# Codex Worklog — " + day + "\n";
  const full = Buffer.concat([Buffer.from(header), Buffer.alloc(32 * 1024 * 1024 - Buffer.byteLength(header), 10)]);
  const original = join(folder, day + ".md");
  writeFileSync(original, full);
  const { task } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "result\n"));
  const done = cli(root, ["accept", task.id], { revision: task.revision });
  assert.equal(done.status, "done");
  assert.ok(readFileSync(original).equals(full));
  assert.match(worklogText(root), /start: started[\s\S]*submit: started[\s\S]*accept: started/);
  assert.equal(cli(root, ["worklog-migrate"]).complete, true);
  assert.equal(existsSync(original), false);
});

test("acceptance publishes completion and releases the board before worktree cleanup", t => {
  const root = fixture(t, true);
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  const checked = join(root, ".git", "cleanup-locks-checked");
  const preload = `
    import assert from "node:assert/strict";
    import child from "node:child_process";
    import { readFileSync, writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { DatabaseSync } from "node:sqlite";
    const spawnSync = child.spawnSync;
    child.spawnSync = (command, args, options) => {
      if (command === "git" && args[0] === "worktree" && args[1] === "remove") {
        const card = JSON.parse(readFileSync(${JSON.stringify(join(root, ".tasks", "tasks", task.id + ".json"))}, "utf8"));
        assert.equal(card.status, "done");
        const board = new DatabaseSync(${JSON.stringify(join(root, ".tasks", ".lock.sqlite"))});
        try { board.exec("BEGIN IMMEDIATE"); }
        finally { board.close(); }
        const taskLock = new DatabaseSync(${JSON.stringify(join(root, ".tasks", "pending", task.id + ".start.sqlite"))});
        try { assert.throws(() => taskLock.exec("BEGIN IMMEDIATE"), { errcode: 5 }); }
        finally { taskLock.close(); }
        writeFileSync(${JSON.stringify(checked)}, "");
      }
      return spawnSync(command, args, options);
    };
    syncBuiltinESMExports();
  `;
  const input = { revision: task.revision };
  const result = spawnSync(process.execPath, [
    "--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64"),
    ...commandArgs(root, ["accept", task.id], input),
  ], { env, encoding: "utf8", input: JSON.stringify(input), windowsHide: true, timeout: 40_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const accepted = JSON.parse(result.stdout).data;
  assert.equal(accepted.status, "done");
  assert.equal(accepted.cleanupWarning, undefined);
  assert.ok(existsSync(checked));
  assert.ok(!existsSync(worktree));
});

test("acceptance releases the board while Git automatic maintenance is still running", { timeout: 90_000 }, async t => {
  const root = fixture(t, true);
  const { task } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  git(root, "repack", "-d");
  writeFileSync(join(root, "source.txt"), "new base\n");
  git(root, "commit", "-am", "chore: advance target");
  git(root, "repack", "-d");
  git(root, "config", "gc.autoPackLimit", "1");
  // The synchronization hook belongs to gc, not to other automatic maintenance tasks.
  git(root, "config", "maintenance.gc.enabled", "true");
  git(root, "config", "maintenance.autoDetach", "false");
  git(root, "config", "gc.autoDetach", "false");
  git(root, "config", "maintenance.auto", "true");
  const gitDir = join(root, ".git");
  const started = join(gitDir, "maintenance-started");
  const release = join(gitDir, "maintenance-release");
  const trace = join(gitDir, "maintenance-trace.jsonl");
  writeFileSync(join(gitDir, "hooks", "pre-auto-gc"), [
    "#!/bin/sh",
    "touch .git/maintenance-started",
    "for i in $(seq 450); do",
    "  if test -f .git/maintenance-release; then break; fi",
    "  sleep 0.05",
    "done",
    "exit 1",
    "",
  ].join("\n"), { mode: 0o755 });
  const waitFor = async (predicate: () => boolean, message: string) => {
    const deadline = Date.now() + 25_000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(predicate(), message);
  };
  const finished = () => {
    if (!existsSync(trace)) return false;
    const events = readFileSync(trace, "utf8").trimEnd().split("\n");
    const launch = events.find(line => line.includes('"event":"start"') && line.includes('"maintenance","run","--auto"'));
    if (!launch) return false;
    const { sid } = JSON.parse(launch);
    return events.some(line => line.includes('"event":"atexit"') && line.includes('"sid":' + JSON.stringify(sid)));
  };
  try {
    const input = { revision: task.revision };
    const result = spawnSync(process.execPath, commandArgs(root, ["accept", task.id], input), {
      env: { ...env, GIT_TRACE2_EVENT: trace }, encoding: "utf8", input: JSON.stringify(input), windowsHide: true, timeout: 20_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).data.status, "done");
    await waitFor(() => existsSync(started), "Git did not start automatic maintenance");
    const otherTask = cli(root, ["create"], { title: "Write while maintenance is running" });
    assert.equal(otherTask.status, "draft");
    assert.equal(finished(), false);
  } finally {
    writeFileSync(release, "");
    if (existsSync(started)) await waitFor(finished, "Git did not finish automatic maintenance");
  }
});

test("an existing working directory supports start, resume, review and acceptance without a task branch", t => {
  const root = fixture(t, true);
  const cwd = fixture(t);
  const head = git(root, "rev-parse", "HEAD");
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  cli(root, ["create"], { title: "Invalid path", workingDirectory: "relative" }, "INVALID_INPUT");
  const executor = { provider: "codex", model: "board-executor", effort: "low" };
  cli(root, ["settings"], { executor });
  const task = cli(root, ["create"], { title: "Check external files", criteria: ["A report was saved."], workingDirectory: cwd });
  approveFixture(root, ["approve", task.id]);
  const started = cli(root, ["start", task.id, "--compact"], { launchDetails: true });
  assert.equal(started.cwd, cwd);
  assert.equal(started.task.workingDirectory, cwd);
  assert.deepEqual(started.task.execution, executor);
  assert.equal(started.worktree, undefined);
  assert.equal(started.task.git, undefined);
  const old = cli(root, ["preview", task.id]);
  cli(root, ["progress", task.id], { summary: "Checked files", nextStep: "Save the report" });
  cli(root, ["update", task.id], { workingDirectory: root }, "INVALID_TRANSITION");
  assert.equal(cli(root, ["start", task.id]).cwd, cwd);
  const result = { noChanges: true, summary: "Saved the report", checks: ["Report exists in the requested directory"] };
  cli(root, ["submit", task.id], { ...result, token: old.token }, "STALE_SNAPSHOT");
  writeFileSync(join(cwd, "report.txt"), "Verified\n");
  const preview = cli(root, ["preview", task.id]);
  assert.deepEqual(preview.paths, []);
  cli(root, ["submit", task.id], { ...result, token: preview.token, artifacts: ["report.txt"] });
  const review = cli(root, ["review", task.id], { compact: true });
  assert.equal(review.noChanges, true);
  assert.equal(review.targetHead, null);
  assert.equal(review.stale, false);
  assert.equal(review.artifacts[0].source, "report.txt");
  const done = cli(root, ["accept", task.id], { revision: review.revision });
  assert.equal(done.status, "done");
  assert.deepEqual(cli(root, ["list", "--compact"]).tasks[0].ownerNoticeHistory,
    [{ kind: "done", sequence: cli(root, ["show", task.id]).history.findIndex((event: TaskEvent) => event.to === "done") + 1 }]);
  assert.equal(done.git, undefined);
  assert.equal(done.cleanupWarning, undefined);
  assert.equal(readFileSync(join(cwd, "report.txt"), "utf8"), "Verified\n");
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(git(root, "branch", "--list", "ai-taskboard/*"), "");
});

test("completed work outside Git can be submitted and accepted without a commit", t => {
  const root = fixture(t, true);
  const head = git(root, "rev-parse", "HEAD");
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  const task = cli(root, ["create"], { title: "Remove local data", criteria: ["The old local file is absent."] });
  approveFixture(root, ["approve", task.id]);
  const { worktree } = cli(root, ["start", task.id]);
  const local = join(root, "old.local");
  writeFileSync(local, "old data");
  rmSync(local);
  const { token } = cli(worktree, ["preview", task.id]);
  const input = { token, noChanges: true, summary: "Removed the old local file", checks: ["Verified old.local is absent"] };
  cli(worktree, ["submit", task.id], { ...input, checks: [] }, "CHECKS_REQUIRED");

  const source = join(worktree, "source.txt");
  writeFileSync(source, "unexpected change\n");
  cli(worktree, ["submit", task.id], input, "STALE_SNAPSHOT");
  const dirty = cli(worktree, ["preview", task.id]);
  cli(worktree, ["submit", task.id], { ...input, token: dirty.token }, "CHANGES_PRESENT");
  writeFileSync(source, "baseline\n");

  cli(worktree, ["block", task.id], { reason: "Old CLI required changes", condition: "Support submission outside Git" });
  cli(worktree, ["resume", task.id], { reason: "Submission outside Git is supported" });
  const resumed = cli(worktree, ["preview", task.id]);
  const submitted = cli(worktree, ["submit", task.id], { ...input, token: resumed.token });
  assert.equal(submitted.status, "review");
  assert.equal(submitted.git.submission, undefined);
  assert.equal(git(worktree, "rev-parse", "HEAD"), head);
  const review = cli(root, ["review", task.id]);
  const ownerReady = () => cli(root, ["list", "--compact"]).tasks[0].ownerAcceptanceReady;
  assert.equal(review.noChanges, true);
  assert.equal(review.targetHead, null);
  assert.equal(review.stale, false);
  assert.equal(ownerReady(), true);
  assert.deepEqual(review.result.checks, input.checks);

  const log = join(worktree, "debug.log");
  writeFileSync(log, "local verification output\n");
  assert.equal(cli(root, ["review", task.id]).stale, false);
  writeFileSync(source, "modified after submission\n");
  assert.equal(cli(root, ["review", task.id]).stale, true);
  assert.equal(ownerReady(), undefined);
  cli(root, ["accept", task.id], { revision: review.revision }, "STALE_SUBMISSION");
  writeFileSync(source, "baseline\n");
  assert.equal(ownerReady(), true);
  cli(root, ["accept", task.id], { revision: review.revision - 1 }, "REVISION_CONFLICT");
  const done = cli(root, ["accept", task.id], { revision: review.revision });
  assert.equal(done.status, "done");
  assert.equal(done.cleanupWarning, undefined);
  assert.equal(readFileSync(log, "utf8"), "local verification output\n");
  assert.equal(done.git.accepted, undefined);
  assert.equal(Object.hasOwn(done, "acceptedTreeMatchesSubmission"), false);
  assert.equal(Object.hasOwn(cli(root, ["show", task.id, "--compact"]), "acceptedTreeMatchesSubmission"), false);
  const metrics = cli(root, ["metrics", task.id]);
  assert.equal(metrics.completedAt, done.closedAt);
  assert.equal(metrics.cycleMs, Date.parse(done.closedAt) - Date.parse(task.createdAt));
  assert.equal(metrics.submissions, 1);
  assert.equal(metrics.returns, 0);
  rmSync(log);
  const retried = cli(root, ["accept", task.id], { revision: review.revision });
  assert.equal(retried.cleanupWarning, undefined);
  assert.equal(retried.revision, done.revision);
  assert.equal(existsSync(worktree), false);
  assert.equal(git(root, "branch", "--list", "ai-taskboard/" + task.id), "");
  assert.equal(git(root, "rev-parse", "HEAD"), head);
});

test("interrupted start and submit recover the existing worktree and commit", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const draft = cli(root, ["create"], { title: "Recover a task", criteria: ["A result is delivered."] });
  const ready = approveFixture(root, ["approve", draft.id]);
  const pending = join(root, ".tasks", "pending", ready.id + ".json");
  let worktree = join(root, ".tasks", "worktrees", ready.id);
  const base = git(root, "rev-parse", "HEAD");
  writeFileSync(pending, JSON.stringify({ action: "start", revision: ready.revision, target: "refs/heads/main", base }));
  git(root, "worktree", "add", "-b", "ai-taskboard/" + ready.id, worktree, base);
  cli(root, ["maintain"]);
  assert.equal(JSON.parse(readFileSync(pending, "utf8")).action, "start");
  cli(root, ["cancel", ready.id], { reason: "Check that partial Git state is preserved" }, "PENDING_OPERATION");

  const started = cli(root, ["start", ready.id]);
  const recoveredStart = cli(root, ["metrics", ready.id]).starts[0];
  assert.ok(Number.isSafeInteger(recoveredStart.prepareMs) && recoveredStart.prepareMs >= 0);
  assert.equal(recoveredStart.gitWorktreeAddMs, undefined);
  assert.ok(!existsSync(worktree));
  worktree = join(root, ".worktrees", ready.id);
  assert.equal(started.worktree, realpathSync(worktree));
  assert.equal(started.task.status, "in_progress");
  assert.ok(!existsSync(pending));
  const resultFile = join(worktree, "result.txt");
  writeFileSync(resultFile, "delivered\n");
  const snapshot = cli(worktree, ["preview", ready.id]);
  const message = "feat: deliver result\n\nTask: " + ready.id;
  const result = { summary: "Delivered", checks: [], limitations: [] };
  const hook = join(root, ".git", "hooks", "pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  cli(worktree, ["submit", ready.id], { ...result, token: snapshot.token, message }, "GIT_FAILED");
  assert.equal(cli(root, ["show", ready.id]).status, "in_progress");
  assert.equal(git(worktree, "diff", "--cached", "--name-only"), "");
  assert.equal(readFileSync(resultFile, "utf8"), "delivered\n");
  assert.ok(!existsSync(pending));
  rmSync(hook);

  const intent = JSON.stringify({ action: "submit", revision: started.task.revision, snapshot, message, result });
  writeFileSync(pending, intent);
  git(worktree, "add", "result.txt");
  git(worktree, "commit", "--cleanup=verbatim", "-m", message);
  const sha = git(worktree, "rev-parse", "HEAD");
  const submitted = cli(worktree, ["submit", ready.id]);
  assert.equal(submitted.status, "review");
  assert.equal(submitted.git.submission.sha, sha);
  assert.ok(!existsSync(pending));
  writeFileSync(pending, intent);
  assert.equal(cli(worktree, ["submit", ready.id]).revision, submitted.revision);
  assert.ok(!existsSync(pending));
});

function returnedWorktree(root: string) {
  cli(root, ["init"]);
  const card = cli(root, ["create"], { title: "Recover a worktree", criteria: ["Keep the branch tip."] });
  approveFixture(root, ["approve", card.id]);
  const { task, worktree } = cli(root, ["start", card.id]);
  const codexThreadId = "10000000-0000-0000-0000-000000000001";
  cli(root, ["update", card.id], { codexThreadId });
  writeFileSync(join(worktree, "source.txt"), "committed work\n");
  git(worktree, "commit", "-am", "fix: preserve a task commit");
  const head = git(worktree, "rev-parse", "HEAD");
  writeFileSync(join(worktree, "source.txt"), "uncommitted work\n");
  writeFileSync(join(worktree, "untracked.txt"), "keep this too\n");
  const cancelled = cli(root, ["cancel", card.id], { reason: "Exercise normal cleanup" });
  assert.equal(existsSync(worktree), false);
  assert.doesNotMatch(git(root, "worktree", "list", "--porcelain"), new RegExp(task.git.branch));
  const saved = cli(root, ["show", card.id]).savedChanges.sha;
  const draft = cli(root, ["return-to-draft", card.id], { revision: cancelled.revision });
  const ready = approveFixture(root, ["approve", card.id], { revision: draft.revision, actor: "user" });
  return { ready, worktree, head, branch: task.git.branch, saved, codexThreadId };
}

test("a returned task recovers its worktree during concurrent starts and keeps its saved edits", async t => {
  const root = fixture(t, true);
  const { ready, worktree, head, branch, saved, codexThreadId } = returnedWorktree(root);
  const args = ["start", ready.id, "--compact"];
  const input = { revision: ready.revision, launchDetails: true };
  const start = () => promisify(childProcess.execFile)(process.execPath, commandArgs(root, args), { env, windowsHide: true });
  const results = await Promise.all([start(), start()]);
  for (const result of results) assert.equal(JSON.parse(result.stdout).data.worktree, worktree);
  const started = cli(root, args, { ...input, revision: ready.revision + 1 });
  assert.equal(started.task.id, ready.id);
  assert.equal(started.task.codexThreadId, codexThreadId);
  assert.equal(git(worktree, "rev-parse", "HEAD"), head);
  assert.equal(git(worktree, "symbolic-ref", "HEAD"), branch);
  assert.equal(git(root, "worktree", "list", "--porcelain").split("branch " + branch).length, 2);
  const card = cli(root, ["show", ready.id]);
  assert.equal(card.git.base, ready.git.base);
  assert.equal(card.history.filter((event: { action: string }) => event.action === "start").length, 2);
  assert.equal(card.savedChanges.sha, saved);
  assert.deepEqual(card.savedChanges.restored, { destination: "worktree", path: worktree });
  assert.equal(git(worktree, "show", "HEAD:source.txt"), "committed work");
  assert.equal(readFileSync(join(worktree, "source.txt"), "utf8").trim(), "uncommitted work");
  assert.equal(readFileSync(join(worktree, "untracked.txt"), "utf8").trim(), "keep this too");
  const restored = cli(root, ["restore-changes", card.id], { revision: card.revision, destination: "worktree" });
  assert.equal(readFileSync(join(restored.path, "source.txt"), "utf8").trim(), "uncommitted work");
  assert.equal(readFileSync(join(restored.path, "untracked.txt"), "utf8").trim(), "keep this too");
});

test("an interrupted worktree recovery can retry before checkout, after checkout or after saving the card", t => {
  const root = fixture(t, true);
  const { ready, worktree, head, branch, codexThreadId } = returnedWorktree(root);
  const pending = join(root, ".tasks", "pending", ready.id + ".json");
  const interrupted = (revision: number) =>
    writeFileSync(pending, JSON.stringify({ action: "start", restore: true, revision, target: ready.git.target, base: head }));

  interrupted(ready.revision);
  const started = cli(root, ["start", ready.id]);
  assert.equal(started.worktree, worktree);
  assert.equal(started.task.codexThreadId, codexThreadId);
  assert.equal(existsSync(pending), false);
  const untracked = join(worktree, "untracked.txt");
  assert.equal(readFileSync(untracked, "utf8").trim(), "keep this too");

  interrupted(ready.revision);
  cli(root, ["manager-message", ready.id], { text: "Arrived after the card was saved" });
  const source = join(worktree, "source.txt");
  writeFileSync(source, "edits after the card was saved\n");
  const saved = cli(root, ["start", ready.id]);
  assert.equal(saved.task.revision, started.task.revision);
  assert.equal(readFileSync(source, "utf8").trim(), "edits after the card was saved");
  assert.equal(existsSync(pending), false);
  git(worktree, "restore", "--", "source.txt");
  rmSync(untracked);

  git(root, "worktree", "remove", worktree);
  const continued = cli(root, ["start", ready.id]);
  assert.equal(continued.worktree, worktree);
  assert.equal(continued.task.revision, started.task.revision);
  assert.equal(continued.task.git.base, ready.git.base);

  git(root, "worktree", "remove", worktree);
  interrupted(continued.task.revision);
  git(root, "worktree", "add", worktree, branch.slice("refs/heads/".length));
  writeFileSync(join(worktree, "local.txt"), "edits after checkout\n");
  const resumed = cli(root, ["start", ready.id]);
  assert.equal(resumed.worktree, worktree);
  assert.equal(resumed.task.revision, continued.task.revision);
  assert.equal(readFileSync(join(worktree, "local.txt"), "utf8").trim(), "edits after checkout");
  assert.equal(git(worktree, "rev-parse", "HEAD"), head);
  assert.equal(existsSync(pending), false);
});

test("an interrupted worktree recovery refuses a registered but incomplete checkout", t => {
  const root = fixture(t, true);
  const { ready, worktree, head, branch, saved } = returnedWorktree(root);
  const pending = join(root, ".tasks", "pending", ready.id + ".json");
  const intent = JSON.stringify({ action: "start", restore: true, revision: ready.revision, target: ready.git.target, base: head });
  const source = join(worktree, "source.txt");
  const local = join(worktree, "local.txt");
  writeFileSync(pending, intent);
  git(root, "worktree", "add", "--no-checkout", worktree, branch.slice("refs/heads/".length));
  writeFileSync(local, "preserve this file");

  const refuse = () => {
    const error = cli(root, ["start", ready.id], { revision: ready.revision }, "WORKTREE_CHECKOUT_INCOMPLETE");
    assert.equal(error.details.path, worktree);
    assert.equal(git(worktree, "symbolic-ref", "HEAD"), branch);
    assert.equal(git(worktree, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(local, "utf8"), "preserve this file");
    assert.equal(readFileSync(pending, "utf8"), intent);
    const current = cli(root, ["show", ready.id]);
    assert.equal(current.status, "ready");
    assert.equal(current.revision, ready.revision);
    assert.equal(current.savedChanges.sha, saved);
  };
  assert.equal(existsSync(source), false);
  refuse();
  cli(root, ["cancel", ready.id], { reason: "Keep the interrupted checkout intact" }, "PENDING_OPERATION");

  // Model an interruption after the index was written but before the file was fully populated.
  git(worktree, "read-tree", "HEAD");
  git(worktree, "restore", "--source=HEAD", "--", ".gitignore", "AGENTS.md");
  writeFileSync(source, "partial");
  assert.equal(git(worktree, "status", "--porcelain", "--untracked-files=no"), "M source.txt");
  refuse();
  assert.equal(readFileSync(source, "utf8"), "partial");

  git(worktree, "restore", "--source=HEAD", "--", ".");
  const started = cli(root, ["start", ready.id]);
  assert.equal(started.worktree, worktree);
  assert.equal(started.task.status, "in_progress");
  assert.equal(existsSync(pending), false);
  assert.equal(readFileSync(local, "utf8"), "preserve this file");
  assert.equal(readFileSync(source, "utf8").trim(), "uncommitted work");
  assert.equal(readFileSync(join(worktree, "untracked.txt"), "utf8").trim(), "keep this too");
});

test("an interrupted worktree recovery trusts only the current restore attempt", t => {
  const root = fixture(t, true);
  const { ready, worktree, head, branch, saved } = returnedWorktree(root);
  const pending = join(root, ".tasks", "pending", ready.id + ".json");
  const writeIntent = (revision: number, base: string, restoreAttempt: string) => {
    writeFileSync(pending, JSON.stringify({
      action: "start", restore: true, revision, target: ready.git.target, base, restoreAttempt,
    }));
  };
  const name = branch.slice("refs/heads/".length);
  const firstAttempt = randomUUID();
  writeIntent(ready.revision, head, firstAttempt);
  git(root, "worktree", "add", worktree, name);
  // Model an interruption after applying the backup but before saving the start.
  onBoard(locateBoard(root), store => {
    restoreChangesOnStart(store, store.card(ready.id), worktree, firstAttempt);
  });
  const first = cli(root, ["start", ready.id]);
  assert.equal(first.task.status, "in_progress");
  assert.equal(existsSync(pending), false);
  assert.equal(git(worktree, "status", "--porcelain"), "M source.txt\n?? untracked.txt");
  git(worktree, "add", "--all");
  git(worktree, "commit", "-m", "fix: keep recovered edits");
  const nextHead = git(worktree, "rev-parse", "HEAD");
  const closed = cli(root, ["cancel", ready.id], { reason: "Test another checkout" });
  assert.equal(existsSync(worktree), false);
  const draft = cli(root, ["return-to-draft", ready.id], { revision: closed.revision });
  const again = approveFixture(root, ["approve", draft.id], { revision: draft.revision });
  const backup = cli(root, ["show", ready.id]).savedChanges;
  assert.equal(backup.sha, saved);
  assert.deepEqual(backup.restored, { destination: "worktree", path: worktree });

  writeIntent(again.revision, nextHead, randomUUID());
  git(root, "worktree", "add", "--no-checkout", worktree, name);
  const source = join(worktree, "source.txt");
  assert.equal(existsSync(source), false);
  cli(root, ["start", ready.id], { revision: again.revision }, "WORKTREE_CHECKOUT_INCOMPLETE");
  assert.equal(existsSync(source), false);
  assert.equal(existsSync(pending), true);
  assert.equal(cli(root, ["show", ready.id]).revision, again.revision);

  git(worktree, "read-tree", "HEAD");
  git(worktree, "restore", "--source=HEAD", "--", ".");
  const second = cli(root, ["start", ready.id]);
  assert.equal(second.task.status, "in_progress");
  assert.equal(existsSync(pending), false);
  assert.equal(git(worktree, "rev-parse", "HEAD"), nextHead);
  assert.equal(readFileSync(source, "utf8").trim(), "uncommitted work");
  assert.equal(git(worktree, "status", "--porcelain"), "");
});

test("worktree recovery refuses occupied paths, stale or ambiguous Git registrations and unfinished operations", t => {
  const root = fixture(t, true);
  const { ready, worktree, head, branch, saved } = returnedWorktree(root);
  const fail = (code: string) => {
    const error = cli(root, ["start", ready.id], { revision: ready.revision }, code);
    assert.equal(git(root, "rev-parse", branch), head);
    assert.equal(cli(root, ["show", ready.id]).savedChanges.sha, saved);
    return error;
  };
  mkdirSync(worktree);
  writeFileSync(join(worktree, "local.txt"), "keep");
  assert.equal(fail("WORKTREE_COLLISION").details.path, worktree);
  assert.equal(readFileSync(join(worktree, "local.txt"), "utf8"), "keep");
  rmSync(join(worktree, "local.txt"));
  rmdirSync(worktree);
  const previous = join(root, "previous");
  git(root, "worktree", "add", previous, branch.slice("refs/heads/".length));
  git(root, "worktree", "add", "--force", worktree, branch.slice("refs/heads/".length));
  // show itself rejects ambiguous registrations.
  cli(root, ["start", ready.id], { revision: ready.revision }, "AMBIGUOUS_WORKTREE");
  assert.equal(git(previous, "rev-parse", "HEAD"), head);
  assert.equal(git(worktree, "rev-parse", "HEAD"), head);
  git(root, "worktree", "remove", worktree);
  renameSync(previous, previous + "-offline");
  assert.match(fail("WORKTREE_MISSING").details.path, /previous$/);
  renameSync(previous + "-offline", previous);
  git(root, "worktree", "remove", previous);
  const merge = join(root, ".git", "MERGE_HEAD");
  writeFileSync(merge, head + "\n");
  assert.equal(fail("GIT_OPERATION_IN_PROGRESS").details.operation, "MERGE_HEAD");
  rmSync(merge);
  git(root, "tag", branch.slice("refs/heads/".length), head);
  git(root, "update-ref", "-d", branch);
  assert.equal(cli(root, ["start", ready.id], undefined, "TASK_BRANCH_MISSING").details.branch, branch);
  assert.equal(cli(root, ["show", ready.id]).savedChanges.sha, saved);
  assert.equal(existsSync(worktree), false);
});

test("an executor can resume its own unfinished rebase in the registered worktree", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const card = cli(root, ["create"], { title: "Resume a rebase", criteria: ["Resolve the source change."] });
  approveFixture(root, ["approve", card.id]);
  const { task, worktree } = cli(root, ["start", card.id]);
  git(worktree, "switch", "--detach");
  cli(root, ["start", card.id], { revision: task.revision }, "WORKTREE_COLLISION");
  git(worktree, "switch", task.git.branch.slice("refs/heads/".length));
  writeFileSync(join(worktree, "source.txt"), "task version\n");
  git(worktree, "commit", "-am", "fix: update task source");
  writeFileSync(join(root, "source.txt"), "target version\n");
  git(root, "commit", "-am", "fix: update target source");
  assert.throws(() => git(worktree, "rebase", "main"), /CONFLICT|could not apply/);

  const status = git(worktree, "status", "--porcelain");
  assert.match(status, /^UU source\.txt$/);
  const resumed = cli(root, ["start", card.id, "--compact"], { revision: task.revision, launchDetails: true });
  assert.equal(resumed.worktree, worktree);
  assert.equal(resumed.task.revision, task.revision);
  assert.equal(cli(root, ["show", card.id]).git.worktree, worktree);
  cli(root, ["preview", card.id], undefined, "GIT_OPERATION_IN_PROGRESS");
  assert.equal(git(worktree, "status", "--porcelain"), status);

  // Git finished the move, but the task still records the legacy location.
  const relocated = join(root, ".worktrees", card.id);
  const legacyPath = join(root, ".taskboard-worktrees", card.id);
  mkdirSync(dirname(legacyPath), { recursive: true });
  git(root, "worktree", "move", worktree, legacyPath);
  const cardPath = join(root, ".tasks", "tasks", card.id + ".json");
  const savedCard = JSON.parse(readFileSync(cardPath, "utf8"));
  savedCard.git.worktree = legacyPath;
  writeFileSync(cardPath, JSON.stringify(savedCard));
  git(root, "worktree", "move", legacyPath, relocated);
  const recovered = cli(root, ["start", card.id, "--compact"], { revision: task.revision, isolatedWorktree: true, launchDetails: true });
  assert.equal(recovered.worktree, realpathSync(relocated));
  assert.equal(recovered.task.git.worktree, recovered.worktree);
  assert.equal(git(relocated, "status", "--porcelain"), status);
  git(relocated, "rebase", "--abort");
});

test("resubmission verifies the actual Conventional Commit after an external rebase", t => {
  const root = fixture(t, true);
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  writeFileSync(join(root, "unrelated.txt"), "target only\n");
  git(root, "add", "unrelated.txt");
  git(root, "commit", "-m", "chore: advance target");
  git(worktree, "rebase", "main");
  const head = git(worktree, "rev-parse", "HEAD");
  assert.notEqual(head, task.git.submission.sha);
  assert.equal(cli(root, ["review", task.id]).stale, true);
  cli(root, ["accept", task.id], { revision: task.revision }, "STALE_SUBMISSION");
  const returned = cli(root, ["request-changes", task.id], { reason: "Review the rebased result" });
  assert.equal(returned.status, "in_progress");
  assert.equal(returned.history.at(-1).text, "Review the rebased result");
  const restarted = cli(root, ["start", task.id], { revision: returned.revision });
  assert.equal(restarted.worktree, worktree);
  assert.equal(restarted.task.git.branch, task.git.branch);
  assert.equal(restarted.task.status, "in_progress");

  const preview = cli(worktree, ["preview", task.id]);
  assert.deepEqual(preview.paths, ["result.txt"]);
  assert.match(preview.diff, /\+delivered/);
  assert.equal(preview.commitMessage, task.git.submission.message);
  const input = { token: preview.token, message: preview.commitMessage, summary: "Rebased", checks: [] };
  cli(worktree, ["submit", task.id], { ...input, message: "fix: different message" }, "INVALID_COMMIT_MESSAGE");
  assert.equal(cli(root, ["show", task.id]).status, "in_progress");
  const submitted = cli(worktree, ["submit", task.id], input);
  assert.equal(submitted.status, "review");
  assert.equal(submitted.git.submission.sha, head);
  assert.equal(submitted.git.submission.base, git(root, "rev-parse", "main"));
  assert.deepEqual(resultFiles(locateBoard(root).repository, submitted), [
    { path: "result.txt", status: "A", added: 1, removed: 0 },
  ]);
  assert.equal(git(worktree, "rev-parse", "HEAD"), head);
  assert.equal(cli(root, ["accept", task.id], { revision: submitted.revision }).status, "done");
});

const crashpadOutput = "[1116/134653.421:ERROR:third_party\\crashpad\\crashpad\\util\\win\\registration_protocol_win.cc:108] CreateFile: Access is denied. (0x5)\r\n";

test("noChanges review and acceptance discount only verified Worklog deletions", t => {
  const root = fixture(t, true);
  const diary = ".dev-diary/2025/02/2025-02-22.md";
  const path = join(root, diary);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, [
    "# Codex Worklog — 2025-02-22",
    "",
    "## 2025-02-22 10:18 +03:00 — Fixture",
    "",
    "Historical text.",
    "",
    "<!-- codex-worklog-entry:" + "a".repeat(24) + " -->",
    "",
  ].join("\n"));
  git(root, "add", "-f", "--", diary);
  git(root, "commit", "-m", "test: add legacy journal to the base");
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  const draft = cli(root, ["create"], { title: "Verify an external result" });
  approveFixture(root, ["approve", draft.id]);
  const { worktree } = cli(root, ["start", draft.id]);
  const index = git(worktree, "write-tree");
  const head = git(worktree, "rev-parse", "HEAD");
  const preview = cli(worktree, ["preview", draft.id, "--compact"]);
  const submitted = cli(worktree, ["submit", draft.id], {
    token: preview.token, noChanges: true, summary: "Verified", checks: ["Check the external result"],
  });
  const review = () => cli(root, ["review", draft.id, "--compact"]);
  assert.equal(review().stale, false);
  const migration = cli(root, ["worklog-migrate"]);
  assert.deepEqual(migration.issues, []);
  assert.equal(existsSync(join(worktree, diary)), false);
  assert.equal(git(worktree, "write-tree"), index);
  assert.equal(review().stale, false);
  assert.notEqual(cli(root, ["review-queue"])[0].status, "stale");

  const source = join(worktree, "source.txt");
  writeFileSync(source, "unrelated local edit\n");
  assert.equal(review().stale, true);
  assert.equal(cli(root, ["review-queue"])[0].status, "stale");
  cli(root, ["accept", draft.id], { revision: submitted.revision }, "STALE_SUBMISSION");
  assert.equal(readFileSync(source, "utf8"), "unrelated local edit\n");
  git(worktree, "restore", "--", "source.txt");
  assert.equal(review().stale, false);
  const done = cli(root, ["accept", draft.id], { revision: submitted.revision });
  assert.equal(done.status, "done");
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(existsSync(worktree), false);
});

test("review and cleanup discount only the verified Worklog deletion in a submitted worktree", t => {
  const root = fixture(t, true);
  git(root, "config", "core.autocrlf", "true");
  const diary = ".dev-diary/2025/02/2025-02-22.md";
  const diaryPart = ".dev-diary/2025/02/2025-02-22.part-2.md";
  const history = (id: string) => [
    "# Codex Worklog — 2025-02-22",
    "",
    "## 2025-02-22 10:18 +03:00 — Fixture",
    "",
    "Historical text.",
    "",
    "<!-- codex-worklog-entry:" + id + " -->",
    "",
  ].join("\n");
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  const draft = cli(root, ["create"], { title: "Deliver result with a historical journal" });
  approveFixture(root, ["approve", draft.id]);
  const { worktree } = cli(root, ["start", draft.id]);
  const file = join(worktree, diary);
  const part = join(worktree, diaryPart);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, history("a".repeat(24)).replaceAll("\n", "\r\n"));
  writeFileSync(part, history("b".repeat(24)));
  writeFileSync(join(worktree, "result.txt"), "delivered\n");
  git(worktree, "add", "-f", "--", diary, diaryPart, "result.txt");
  git(worktree, "commit", "-m", "feat: include historical fixture", "-m", "Task: " + draft.id);
  const preview = cli(worktree, ["preview", draft.id, "--compact"]);
  const task = cli(worktree, ["submit", draft.id], {
    token: preview.token, message: preview.commitMessage, summary: "Delivered", checks: ["Read the result"],
  });
  const blob = git(worktree, "rev-parse", ":" + diary);
  const index = git(worktree, "write-tree");
  const submitted = git(worktree, "rev-parse", "HEAD");
  const review = () => cli(root, ["review", task.id, "--compact"]);
  rmSync(file);
  assert.equal(review().stale, true);
  git(worktree, "checkout-index", "--", diary);
  const result = cli(root, ["worklog-migrate"]);
  assert.deepEqual(result.issues, []);
  assert.equal(result.complete, true);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(part), false);
  assert.equal(git(worktree, "rev-parse", ":" + diary), blob);
  assert.equal(git(worktree, "write-tree"), index);
  assert.equal(git(worktree, "rev-parse", "HEAD"), submitted);
  assert.match(worklogText(root), /Historical text/);
  assert.equal(review().stale, false);
  assert.equal(cli(root, ["review-queue"])[0].status, "clean");

  git(worktree, "add", "-u", "--", diary);
  assert.equal(review().stale, true);
  git(worktree, "reset", "HEAD", "--", diary);
  assert.equal(git(worktree, "write-tree"), index);
  assert.equal(review().stale, false);

  const other = join(worktree, "result.txt");
  writeFileSync(other, "local edit before acceptance\n");
  assert.equal(review().stale, true);
  cli(root, ["accept", task.id], { revision: task.revision }, "STALE_SUBMISSION");
  assert.equal(readFileSync(other, "utf8"), "local edit before acceptance\n");
  git(worktree, "restore", "--", "result.txt");

  // Keep the accepted worktree available so a separate cleanup attempt sees the edit.
  const retained = join(worktree, "retain.local");
  writeFileSync(retained, "retain for a second cleanup\n");
  const done = cli(root, ["accept", task.id], { revision: task.revision });
  assert.equal(done.status, "done");
  assert.equal(existsSync(file), false);
  assert.equal(git(worktree, "write-tree"), index);
  assert.match(readFileSync(join(root, "result.txt"), "utf8"), /^delivered\r?\n$/);
  rmSync(retained);

  writeFileSync(other, "local edit after acceptance\n");
  const cleanupStatus = cli(root, ["cleanup-status", task.id]);
  assert.equal(cleanupStatus.reason, "DIRTY_WORKTREE");
  assert.deepEqual(cleanupStatus.entries, [" M result.txt"]);
  const rejected = cli(root, ["cleanup", task.id], undefined, "DIRTY_WORKTREE");
  assert.equal(rejected.details.count, 1);
  assert.equal(readFileSync(other, "utf8"), "local edit after acceptance\n");
  assert.equal(existsSync(file), false);
  git(worktree, "restore", "--", "result.txt");
  assert.deepEqual(cli(root, ["cleanup-status", task.id]).entries, []);
  assert.equal(cli(root, ["cleanup", task.id]).removed, true);
  assert.equal(existsSync(worktree), false);
});

test("review and acceptance preserve a local file that became untracked after submission", t => {
  const root = fixture(t, true);
  const exclude = join(root, ".git", "info", "exclude");
  let original = "";
  const log = "debug.log";
  const { task, worktree } = submitFixture(root, path => {
    original = readFileSync(exclude, "utf8");
    writeFileSync(exclude, original + "\n/" + log + "\n");
    writeFileSync(join(path, log), crashpadOutput + "local verification output\n");
    writeFileSync(join(path, "result.txt"), "verified result\n");
  });
  writeFileSync(exclude, original);
  assert.equal(git(root, "status", "--porcelain"), "");
  cli(root, ["settings"], { reviewMode: "reviewer" });

  const review = cli(root, ["review", task.id]);
  assert.equal(review.stale, false);
  assert.deepEqual(review.paths, ["result.txt"]);
  const [queued] = cli(root, ["review-queue"]);
  assert.equal(queued.status, "clean");
  cli(root, ["review-approve", task.id], { revision: task.revision, targetHead: review.targetHead,
    summary: "Reviewed the submitted result.", evidence: task.criteria.map(() => "Verified result.txt.") });
  const done = cli(root, ["accept", task.id], { revision: task.revision, targetHead: review.targetHead });
  assert.equal(done.status, "done");
  assert.equal(done.cleanupWarning, undefined);
  assert.equal(readFileSync(join(root, "result.txt"), "utf8"), "verified result\n");
  assert.equal(existsSync(join(root, log)), false);
  assert.equal(readFileSync(join(worktree, log), "utf8"), crashpadOutput + "local verification output\n");
  assert.deepEqual(cli(root, ["cleanup-status", task.id]).entries, ["?? " + log]);
});

test("accept creates a merge commit and protects the source and ignored files", t => {
  const root = fixture(t, true);
  const initial = git(root, "rev-parse", "HEAD");
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "protected.txt"),
    "delivered\n" + "Дополнение к сдаче\n".repeat(1000)));
  const review = cli(root, ["review", task.id]);
  assert.deepEqual(review.paths, ["protected.txt"]);
  assert.match(review.diff, /\+delivered/);
  assert.equal(review.targetHead, initial);
  const compact = cli(root, ["review", task.id], { compact: true });
  assert.equal(compact.diff, undefined);
  assert.deepEqual(compact.criteria, task.criteria);
  assert.deepEqual(compact.paths, review.paths);
  assert.equal(compact.mergeBase, initial);
  assert.deepEqual(compact.targetOverlaps, []);
  const diffInput = { revision: compact.revision, targetHead: compact.targetHead, paths: compact.paths };
  const logged = cli(root, ["run-log", task.id], { entries: [{ id: "saved", type: "agentMessage", title: "",
    text: "The executor finished.", status: "completed" }] });
  assert.equal(logged.revision, compact.revision);
  assert.equal(logged.history.at(-1).action, "run-log");
  const firstPage = cli(root, ["review", task.id], diffInput);
  assert.equal(firstPage.nextOffset, 16_000);
  const secondPage = cli(root, ["review", task.id], { ...diffInput, offset: firstPage.nextOffset });
  assert.equal(firstPage.diff + secondPage.diff, review.diff);
  assert.equal(secondPage.nextOffset, undefined);
  cli(root, ["review", task.id], { ...diffInput, paths: ["*.txt"] }, "INVALID_INPUT");
  cli(root, ["review", task.id], { ...diffInput, targetHead: task.git.submission.sha }, "TARGET_CHANGED");
  cli(root, ["review", task.id], { ...diffInput, revision: compact.revision - 1 }, "REVISION_CONFLICT");
  cli(root, ["accept", task.id], undefined, "INVALID_INPUT");
  cli(root, ["accept", task.id], { revision: task.revision - 1 }, "REVISION_CONFLICT");
  cli(root, ["accept", task.id], { revision: task.revision, targetHead: task.git.submission.sha }, "TARGET_CHANGED");
  cli(root, ["settings"], { reviewMode: "reviewer" });
  const decision = { revision: task.revision, targetHead: initial, summary: "Reviewed.",
    evidence: task.criteria.map(() => "Checked the submitted change.") };
  cli(root, ["review-approve", task.id], { ...decision, revision: task.revision - 1 }, "REVISION_CONFLICT");
  cli(root, ["review-approve", task.id], { ...decision, targetHead: task.git.submission.sha }, "TARGET_CHANGED");
  writeFileSync(join(worktree, "unsubmitted.txt"), "new edit");
  git(worktree, "add", "--", "unsubmitted.txt");
  assert.equal(cli(root, ["review", task.id]).stale, true);
  cli(root, ["review-approve", task.id], decision, "STALE_SUBMISSION");
  cli(root, ["accept", task.id], { revision: task.revision }, "STALE_SUBMISSION");
  git(worktree, "reset", "--", "unsubmitted.txt");
  rmSync(join(worktree, "unsubmitted.txt"));
  const approved = cli(root, ["review-approve", task.id], decision);
  assert.equal(approved.revision, task.revision);
  assert.equal(approved.history.at(-1).reviewApproval.targetHead, initial);
  cli(root, ["accept", task.id], {
    actor: "manager", reviewMode: "reviewer", revision: task.revision, targetHead: task.git.submission.sha,
  }, "REVIEW_REQUIRED");

  const exclude = join(root, ".git", "info", "exclude");
  writeFileSync(exclude, readFileSync(exclude, "utf8") + "\n/protected.txt\n");
  writeFileSync(join(root, "protected.txt"), "keep this local file\n");
  assert.equal(git(root, "status", "--porcelain"), "");
  cli(root, ["accept", task.id], { revision: task.revision }, "PROTECTED_PATH_COLLISION");
  assert.equal(readFileSync(join(root, "protected.txt"), "utf8"), "keep this local file\n");
  assert.equal(git(root, "rev-parse", "HEAD"), initial);
  assert.equal(cli(root, ["show", task.id]).status, "review");
  rmSync(join(root, "protected.txt"));

  git(root, "worktree", "lock", worktree);
  const done = cli(root, ["accept", task.id], { revision: task.revision, targetHead: review.targetHead });
  assert.equal(done.status, "done");
  assert.equal(done.git.accepted, git(root, "rev-parse", "HEAD"));
  assert.equal(done.acceptedTreeMatchesSubmission, true);
  assert.equal(git(root, "show", "-s", "--format=%P"), initial + " " + task.git.submission.sha);
  assert.equal(git(root, "show", "-s", "--format=%B"), "feat: deliver result\n\nTask: " + task.id);
  assert.equal(existsSync(worktree), true);
  cli(root, ["return-to-draft", task.id], { revision: done.revision }, "PENDING_OPERATION");
  assert.equal(cli(root, ["show", task.id]).status, "done");
  assert.equal(git(root, "rev-parse", "HEAD^2"), task.git.submission.sha);
  git(root, "worktree", "unlock", worktree);
  const retried = cli(root, ["accept", task.id], { revision: task.revision });
  assert.equal(retried.git.accepted, done.git.accepted);
  assert.equal(retried.acceptedTreeMatchesSubmission, true);
  assert.equal(existsSync(worktree), false);
  assert.equal(git(root, "branch", "--list", "ai-taskboard/" + task.id), "");

  const reopened = cli(root, ["return-to-draft", task.id], { revision: done.revision });
  assert.equal(reopened.status, "draft");
  assert.equal(reopened.git, undefined);
  const ready = approveFixture(root, ["approve", task.id], { revision: reopened.revision });
  const started = cli(root, ["start", task.id], { revision: ready.revision });
  assert.equal(started.task.status, "in_progress");
  assert.equal(git(started.worktree, "rev-parse", "HEAD"), done.git.accepted);
});

test("review pages can omit unchanged context without losing edits", t => {
  const root = fixture(t, true);
  const source = "before\noriginal\nafter\n";
  writeFileSync(join(root, "source.txt"), source);
  git(root, "commit", "-am", "test: add diff context");
  const { task } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), source.replace("original", "changed")));
  const { reviewModeVersion } = cli(root, ["settings"], { reviewMode: "reviewer" });
  writeFileSync(join(root, "target-only.txt"), "Independent target edit\n");
  git(root, "add", "target-only.txt");
  git(root, "commit", "-m", "test: advance target after submission");
  const review = cli(root, ["review", task.id], { compact: true });
  assert.equal(review.merge.status, "clean");
  const input = { revision: review.revision, targetHead: review.targetHead, paths: ["source.txt"] };
  assert.match(cli(root, ["review", task.id], input).diff, /\n before\n-original\n\+changed\n after/);
  const narrow = cli(root, ["review", task.id], { ...input, contextLines: 0 });
  assert.match(narrow.diff, /\n-original\n\+changed\n/);
  assert.doesNotMatch(narrow.diff, /\n (before|after)\n/);
  assert.equal(narrow.nextOffset, undefined);
  cli(root, ["review", task.id], { ...input, contextLines: 101 }, "INVALID_INPUT");

  // Acquire the lock from a separate SQLite connection during Git inspection.
  const lockPath = join(root, ".tasks", ".lock.sqlite");
  const preload = `
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { DatabaseSync } from "node:sqlite";
    const spawnSync = child.spawnSync;
    child.spawnSync = (command, args, options) => {
      if (command === "git" && (args.includes("--literal-pathspecs") || ["merge-base", "merge-tree"].includes(args[0]))) {
        const lock = new DatabaseSync(${JSON.stringify(lockPath)});
        try { lock.exec("BEGIN IMMEDIATE"); }
        finally { lock.close(); }
        process.stderr.write((args.includes("--literal-pathspecs") ? "diff" : args[0]) + " runs outside board lock\\n");
        if (args[0] === "merge-tree" && process.env.TASKBOARD_TEST_CHANGE_DURING_REVIEW === "1") {
          const updated = spawnSync(process.execPath, ${JSON.stringify(commandArgs(root, ["comment", task.id], { text: "Changed during inspection." }))}, {
            input: '{"text":"Changed during inspection."}', encoding: "utf8", windowsHide: true,
          });
          if (updated.status !== 0) throw new Error(updated.stdout + updated.stderr);
        }
      }
      return spawnSync(command, args, options);
    };
    syncBuiltinESMExports();
  `;
  const result = spawnSync(process.execPath, [
    "--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64"),
    ...commandArgs(root, ["review", task.id], input),
  ], { env, encoding: "utf8", input: JSON.stringify(input), windowsHide: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /diff runs outside board lock/);
  assert.match(JSON.parse(result.stdout).data.diff, /\+changed/);
  const summaryInput = { compact: true, includeReviewerSettings: true };
  const summary = spawnSync(process.execPath, [
    "--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64"),
    ...commandArgs(root, ["review", task.id], summaryInput),
  ], { env, encoding: "utf8", input: JSON.stringify(summaryInput), windowsHide: true });
  assert.equal(summary.status, 0, summary.stdout + summary.stderr);
  assert.match(summary.stderr, /merge-base runs outside board lock/);
  assert.match(summary.stderr, /merge-tree runs outside board lock/);
  assert.deepEqual(JSON.parse(summary.stdout).data, { ...review, reviewTeam: task.expertTeam.review, settings: {
    reviewMode: "reviewer", reviewModeVersion, reviewer: cli(root, ["settings"]).reviewer,
  } });

  const full = spawnSync(process.execPath, [
    "--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64"),
    ...commandArgs(root, ["review", task.id]),
  ], { env, encoding: "utf8", windowsHide: true });
  assert.equal(full.status, 0, full.stdout + full.stderr);
  assert.match(full.stderr, /merge-base runs outside board lock/);
  assert.match(full.stderr, /merge-tree runs outside board lock/);
  const data = JSON.parse(full.stdout).data;
  assert.equal(data.revision, review.revision);
  assert.equal(data.targetHead, review.targetHead);
  assert.equal(data.merge.status, "clean");
  assert.match(data.diff, /\+changed/);

  const changed = spawnSync(process.execPath, [
    "--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64"),
    ...commandArgs(root, ["review", task.id]),
  ], { env: { ...env, TASKBOARD_TEST_CHANGE_DURING_REVIEW: "1" }, encoding: "utf8", windowsHide: true });
  assert.equal(JSON.parse(changed.stdout).error?.code, "REVISION_CONFLICT", changed.stdout + changed.stderr);
});

test("accepted task cleanup removes legacy attachments, keeps unknown QA and refuses to delete a changed branch", t => {
  const root = fixture(t, true);
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  const exclude = join(root, ".git", "info", "exclude");
  writeFileSync(exclude, readFileSync(exclude, "utf8") + "\n/.codex-attachments/\n");
  const sibling = join(worktree, ".codex-attachments", "another-session");
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(sibling, "old.png"), "legacy attachment");
  const ignored = join(worktree, "keep.local");
  writeFileSync(ignored, "keep this file");
  mkdirSync(join(worktree, ".tasks", "qa"), { recursive: true });
  writeFileSync(join(worktree, ".tasks", "qa", "report.txt"), "keep this report");
  const done = cli(root, ["accept", task.id], { revision: task.revision });
  assert.equal(done.status, "done");
  assert.equal(done.cleanupWarning, undefined);
  assert.equal(readFileSync(ignored, "utf8"), "keep this file");
  assert.ok(!existsSync(join(worktree, ".codex-attachments")));
  const unregistered = join(worktree, ".tasks", "qa", "report.txt");
  assert.equal(readFileSync(unregistered, "utf8"), "keep this report");
  assert.deepEqual(cli(root, ["show", task.id]).artifacts, []);
  assert.equal(git(root, "rev-parse", task.git.branch), task.git.submission.sha);

  git(worktree, "commit", "--allow-empty", "-m", "chore: save further work");
  const extra = git(worktree, "rev-parse", "HEAD");
  cli(root, ["cleanup", task.id], undefined, "TASK_BRANCH_CHANGED");
  assert.equal(git(worktree, "rev-parse", "HEAD"), extra);
  git(worktree, "reset", "--hard", task.git.submission.sha);
  rmSync(ignored);
  rmSync(unregistered);
  assert.equal(cli(root, ["cleanup", task.id]).branchRemoved, true);
  assert.equal(git(root, "branch", "--list", "ai-taskboard/" + task.id), "");
  assert.equal(existsSync(worktree), false);
  assert.equal(existsSync(join(root, ".tasks", "artifacts", task.id)), false);
  assert.equal(cli(root, ["cleanup", task.id]).removed, false);
});

test("required stage artifacts are pinned to the submitted snapshot and available in review", { timeout: 90_000 }, t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  const stage = {
    key: "verify", expertId: "qa-engineer", title: "Verify the visible result",
    criteria: ["Inspect the screen and exercise the action."], outputs: ["Screen", "Scenario"],
    artifactOutputs: { Screen: "png", Scenario: "text" },
  };
  const task = cli(root, ["create"], { title: "Verify the screen", criteria: stage.criteria, expertTeam: {
    review: plannedDraft({}).expertTeam.review,
    work: { lead: "qa-engineer", reason: "Verify the screen and the action from the same version.", stages: [stage] },
  } });
  approveFixture(root, ["approve", task.id]);
  const { task: active, worktree } = cli(root, ["start", task.id]);
  const args = { revision: active.revision, key: stage.key, phase: "work", actor: "agent" };
  cli(root, ["expert-stage", task.id], { ...args, state: "running" });
  const startedStage = (cli(root, ["show", task.id]) as Task).history
    .findLast(event => event.action === "expert-stage")?.expertStageStart;
  assert.ok(startedStage);
  assert.deepEqual(startedStage.outputSchema, { names: stage.outputs, artifacts: stage.outputs });
  const scenarioSource = "docs/proof.md";
  const record = {
    ...args,
    state: "done",
    result: "Checked",
    outputs: { Screen: "screen.local", Scenario: "docs\\proof.md" },
  };
  cli(root, ["expert-stage", task.id], { ...record, outputs: { ...record.outputs, Screen: "../screen.png" } }, "INVALID_ARTIFACT_PATH");
  cli(root, ["expert-stage", task.id], { ...record, outputs: { ...record.outputs, Screen: scenarioSource } }, "ARTIFACT_OUTPUT_CONFLICT");
  cli(root, ["expert-stage", task.id], record);
  assert.equal(cli(root, ["show", task.id]).history.at(-1).expertStageRun.outputs.Scenario, scenarioSource);
  writeFileSync(join(worktree, "source.txt"), "Visible change\n");
  const preview = () => cli(root, ["preview", task.id]);
  cli(root, ["preview", task.id], undefined, "ARTIFACT_NOT_FOUND");
  writeFileSync(join(worktree, "screen.local"), "Renamed text");
  cli(root, ["preview", task.id], undefined, "ARTIFACT_NOT_PNG");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  writeFileSync(join(worktree, "screen.local"), png);
  mkdirSync(join(worktree, "docs"));
  writeFileSync(join(worktree, scenarioSource), "Action produced the expected state");
  const stale = preview();
  writeFileSync(join(worktree, scenarioSource), "Action still passes after rechecking");
  const submission = { token: stale.token, message: "feat: change visible result", summary: "Verified UI", checks: ["Action passed"] };
  cli(root, ["submit", task.id], submission, "STALE_SNAPSHOT");
  const fresh = preview();
  writeFileSync(join(worktree, "source.txt"), "More visible changes\n");
  cli(root, ["submit", task.id], { ...submission, token: fresh.token }, "STALE_SNAPSHOT");
  const expected = preview();
  const submitted = cli(root, ["submit", task.id], { ...submission, token: expected.token });
  const review = cli(root, ["review", task.id]);
  assert.equal(review.submitted, submitted.git.submission.sha);
  assert.deepEqual(review.result.artifactEvidence, expected.artifactEvidence);
  const [screen, scenario] = review.result.artifactEvidence;
  const reply = (file: { source: string; sha256: string; kind: string }) => cli(root, ["review-artifact", task.id], {
    revision: review.revision, source: file.source, sha256: file.sha256, format: file.kind,
  });
  const image = reply(screen);
  assert.deepEqual(Buffer.from(image.pngBase64, "base64"), png);
  assert.equal(image.width, 1);
  const content = boardToolContent("task_review_artifact", { ok: true, data: image });
  assert.equal(content.pngBase64, png.toString("base64"));
  assert.equal(JSON.parse(content.text).data.pngBase64, undefined);
  assert.equal(reply(scenario).text, "Action still passes after rechecking");
  assert.equal(cli(root, ["accept", task.id], { revision: review.revision, targetHead: review.targetHead }).status, "done");
  const metrics = cli(root, ["metrics", task.id]);
  assert.ok(metrics.readyToAcceptanceMs >= 0 && metrics.readyToAcceptanceMs <= metrics.cycleMs);
  assert.equal(metrics.acceptedOnFirstSubmission, true);
});

test("registered QA waits for a successful submission and the active writer, then remains readable in review", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human", autoMode: false });
  const task = cli(root, ["create"], { title: "Check transient QA" });
  approveFixture(root, ["approve", task.id]);
  const { worktree } = cli(root, ["start", task.id]);
  const source = ".tasks/qa/report.txt";
  mkdirSync(join(worktree, ".tasks", "qa"), { recursive: true });
  const unknown = join(worktree, ".tasks", "qa", "personal.txt");
  writeFileSync(unknown, "Personal notes");
  writeFileSync(join(worktree, source), "QA evidence");
  writeFileSync(join(worktree, "source.txt"), "Changed\n");
  const { token } = cli(root, ["preview", task.id]);
  const submission = { token, message: "feat: verify result", summary: "Verified", checks: ["Inspect results"], artifacts: [source] };
  cli(root, ["submit", task.id], { ...submission, token: "stale" }, "STALE_SNAPSHOT");
  assert.equal(readFileSync(join(worktree, source), "utf8"), "QA evidence");
  const release = registerRuntime(root, { kind: "slot", role: "executor", task: task.id });
  assert.ok(release);
  let submitted;
  try {
    submitted = cli(root, ["submit", task.id], submission);
    cli(root, ["maintain"]);
    assert.equal(readFileSync(join(worktree, source), "utf8"), "QA evidence");
  } finally {
    release();
  }
  cli(root, ["maintain"]);
  cli(root, ["maintain"]);
  assert.equal(existsSync(join(worktree, source)), false);
  assert.equal(readFileSync(unknown, "utf8"), "Personal notes");
  const [saved] = cli(root, ["review", task.id, "--compact"]).artifacts;
  const opened = cli(root, ["review-artifact", task.id], { source, sha256: saved.sha256, revision: submitted.revision });
  assert.equal(opened.text, "QA evidence");
  cli(root, ["accept", task.id], { revision: submitted.revision });
  assert.equal(existsSync(saved.file), false);
  assert.equal(readFileSync(unknown, "utf8"), "Personal notes");
});

test("closed artifacts respect live operations, cancelled-to-draft, unknown files and archive state", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { autoMode: false, archiveAfterDays: null });
  const report = "report.txt";
  const attachment = join(root, "attachment.txt");
  writeFileSync(join(root, report), "Review evidence");
  writeFileSync(attachment, "Persistent attachment");
  const submit = (title: string) => {
    const task = cli(root, ["create"], { title, workingDirectory: root, attachmentSources: [{ path: attachment }] });
    approveFixture(root, ["approve", task.id]);
    cli(root, ["start", task.id]);
    const { token } = cli(root, ["preview", task.id]);
    const card = cli(root, ["submit", task.id], { token, noChanges: true, summary: title, checks: ["Read report"], artifacts: [report] });
    return { id: card.id, file: cli(root, ["show", card.id]).artifacts[0].file as string };
  };
  const archived = submit("Archive evidence");
  const reopened = submit("Preserve evidence after reopening");
  const closed = submit("Clean immediately");
  const unknown = join(dirname(archived.file), "personal.txt");
  writeFileSync(unknown, "Personal storage");
  const releaseArchive = registerRuntime(root, { kind: "slot", role: "reviewer", task: "review:" + archived.id });
  const releaseReopen = registerRuntime(root, { kind: "slot", role: "executor", task: reopened.id });
  assert.ok(releaseArchive && releaseReopen);
  try {
    for (const task of [archived, reopened, closed]) cli(root, ["cancel", task.id], { reason: "Close fixture" });
    assert.equal(existsSync(closed.file), false);
    const current = cli(root, ["show", reopened.id]);
    releaseReopen();
    assert.equal(cli(root, ["return-to-draft", reopened.id], { revision: current.revision }).status, "draft");
    assert.ok(cli(root, ["archive", "cancelled"]).archived.includes(archived.id));
    cli(root, ["maintain"]);
    assert.equal(existsSync(archived.file), true);
    assert.equal(existsSync(reopened.file), true);
    const card = cli(root, ["show", archived.id]);
    assert.ok(card.history.some((event: { action: string }) => event.action === "submit"));
    assert.equal(cli(root, ["attachment", "read", archived.id], { file: card.attachments[0].file }).name, "attachment.txt");
  } finally {
    releaseArchive();
    releaseReopen();
  }
  cli(root, ["maintain"]);
  cli(root, ["maintain"]);
  assert.equal(existsSync(archived.file), false);
  assert.equal(readFileSync(unknown, "utf8"), "Personal storage");
  assert.equal(readFileSync(reopened.file, "utf8"), "Review evidence");
  assert.equal(readFileSync(join(root, report), "utf8"), "Review evidence");
  assert.match(worklogText(root), /archive card/);
});

test("Windows artifact cleanup retries a blocked unlink and preserves a bucket junction", {
  skip: process.platform !== "win32",
  timeout: 60_000,
}, async t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { autoMode: false, archiveAfterDays: null });
  const source = "report.txt";
  writeFileSync(join(root, source), "Review evidence");
  // Prepare both review copies in process so CLI startup does not consume the lock test's deadline.
  const submit = (title: string) => onBoard(locateBoard(root), store => {
    const draft = createTask(store.allocateId(), plannedDraft({ title, workingDirectory: root }));
    const active = store.create(record(draft, "start", "user", "in_progress"));
    const { token } = previewSubmission(store, active, true, {}).preview;
    const reviewed = submitTask(store, active, {
      token, noChanges: true, summary: title, checks: ["Read report"], artifacts: [source],
    });
    return { id: reviewed.id, file: reviewArtifactFiles(store, reviewed)[0].file };
  });
  const locked = submit("Locked copy");
  const linked = submit("Linked bucket");
  const outside = join(root, "external");
  renameSync(dirname(linked.file), outside);
  symlinkSync(outside, dirname(linked.file), "junction");
  const script = [
    "$file = [IO.File]::Open($env:TASKBOARD_TEST_LOCKED_FILE, 'Open', 'Read', 'Read')",
    "try { [Console]::WriteLine('locked'); [Console]::ReadLine() } finally { $file.Dispose() }",
  ].join("\n");
  const holder = spawn("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    env: { ...env, TASKBOARD_TEST_LOCKED_FILE: locked.file },
    windowsHide: true,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const released = once(holder, "close");
  try {
    const lock = await Promise.race([once(holder.stdout, "data"), released]);
    assert.equal(String(lock[0]).trim(), "locked");
    assert.equal(cli(root, ["cancel", locked.id], { reason: "Close while locked" }).status, "cancelled");
    cli(root, ["maintain"]);
    assert.equal(readFileSync(locked.file, "utf8"), "Review evidence");
    const release = registerRuntime(root, { kind: "slot", role: "executor", task: linked.id });
    assert.ok(release);
    try {
      cli(root, ["cancel", linked.id], { reason: "Archive before deleting" });
    } finally {
      release();
    }
    assert.ok(cli(root, ["archive", "cancelled"]).archived.includes(linked.id));
    assert.equal(readFileSync(join(outside, source), "utf8"), "Review evidence");
    assert.equal(realpathSync(dirname(linked.file)), realpathSync(outside));
  } finally {
    holder.stdin.end();
    await released;
  }
  cli(root, ["maintain"]);
  cli(root, ["maintain"]);
  assert.equal(existsSync(locked.file), false);
  assert.equal(readFileSync(join(outside, source), "utf8"), "Review evidence");
});

test("artifact cleanup preserves an old manifest record shared by a new submission", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { autoMode: false, archiveAfterDays: null });
  const task = cli(root, ["create"], { title: "Results saved before upgrade", workingDirectory: root });
  approveFixture(root, ["approve", task.id]);
  cli(root, ["start", task.id]);
  const source = "report.txt";
  const alias = "other/report.txt";
  const fresh = "new-report.txt";
  const contents = "Legacy result";
  writeFileSync(join(root, source), contents);
  mkdirSync(join(root, "other"));
  writeFileSync(join(root, alias), contents);
  writeFileSync(join(root, fresh), "Temporary evidence");
  const sha256 = createHash("sha256").update(contents).digest("hex");
  const folder = join(root, ".tasks", "artifacts", task.id);
  const legacyFile = join(folder, sha256, source);
  mkdirSync(dirname(legacyFile), { recursive: true });
  writeFileSync(legacyFile, contents);
  writeFileSync(join(folder, "manifest.json"), JSON.stringify([{ source, sha256 }]));

  const { token } = cli(root, ["preview", task.id]);
  cli(root, ["submit", task.id], {
    token, noChanges: true, summary: "Check both formats", checks: ["Read results"], artifacts: [source, alias, fresh],
  });
  const evidence = cli(root, ["show", task.id]).artifacts;
  const freshFile = evidence.find((entry: { source: string }) => entry.source === fresh).file;
  cli(root, ["cancel", task.id], { reason: "Close fixture" });
  cli(root, ["archive", "cancelled"]);
  cli(root, ["maintain"]);
  cli(root, ["maintain"]);

  assert.equal(readFileSync(legacyFile, "utf8"), contents);
  assert.equal(existsSync(freshFile), false);
  const archived = cli(root, ["show", task.id]);
  assert.ok(archived.artifacts.some((entry: { source: string; sha256: string }) =>
    entry.source === source && entry.sha256 === sha256));
  assert.ok(archived.artifacts.every((entry: { file: string }) => entry.file === legacyFile));
});

test("acceptance repair verifies missing QA copies and retains reused files", t => {
  verifyRepairMaterials(t, false);
});

test("acceptance repair requires confirmation for changed selected files", t => {
  verifyRepairMaterials(t, true);
});

function verifyRepairMaterials(t: TestContext, selectAffected: boolean) {
  const root = fixture(t, true);
  const stable = ".tasks/qa/stable.png";
  const affected = ".tasks/qa/affected.png";
  const original = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==", "base64");
  const before = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGOoBwAAgQCA05RTSgAAAABJRU5ErkJggg==", "base64");
  const after = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==", "base64");
  const { task, worktree } = submitFixture(root, path => {
    mkdirSync(join(path, ".tasks", "qa"), { recursive: true });
    writeFileSync(join(path, stable), original);
    writeFileSync(join(path, affected), before);
    writeFileSync(join(path, "source.txt"), "Task change\n");
  }, undefined, [stable, affected]);
  const stored = cli(root, ["show", task.id]).artifacts;
  const saved = stored.find((file: { source: string }) => file.source === stable);
  const select = ["retain-artifacts", task.id];
  const sources = selectAffected ? [stable, affected] : [stable];
  const parameters = { seed: 42, samples: 128 };
  const calculation = {
    parameters,
    generation: 2,
    configHash: createHash("sha256").update(JSON.stringify(parameters)).digest("hex"),
    command: "python plot.py --seed 42 --samples 128",
  };
  const selected = cli(root, select, { revision: task.revision, sources, calculation });
  assert.equal(existsSync(join(worktree, stable)), false);
  assert.equal(existsSync(join(worktree, affected)), false);
  cli(root, ["settings"], { autoMode: false, reviewMode: "human" });
  writeFileSync(join(root, "source.txt"), "Target change\n");
  git(root, "commit", "-am", "fix: update target");
  const targetHead = git(root, "rev-parse", "HEAD");
  const queued = cli(root, ["accept", task.id], {
    actor: "user", revision: selected.revision, targetHead, message: "fix: accept checked repair",
  });
  cli(root, ["start", task.id], { revision: queued.revision, resolveConflicts: true });
  assert.throws(() => git(worktree, "merge", "--no-edit", targetHead));
  writeFileSync(join(worktree, "source.txt"), "Combined\n");
  git(worktree, "add", "source.txt");
  git(worktree, "commit", "-m", "fix: combine versions\n\nTask: " + task.id);
  const reuse = { reuseArtifacts: [stable] };
  cli(root, ["preview", task.id], { reuseArtifacts: ["../stable.txt"] }, "INVALID_ARTIFACT_PATH");
  writeFileSync(saved.file, "Altered copy");
  cli(root, ["preview", task.id], reuse, "ARTIFACT_CHANGED");
  writeFileSync(saved.file, original);
  const preview = cli(root, ["preview", task.id], reuse);
  const submit = { ...reuse, token: preview.token, message: preview.commitMessage, summary: "Combined", checks: ["Reran affected check"] };
  cli(root, ["submit", task.id], submit, "ARTIFACT_NOT_FOUND");
  writeFileSync(join(worktree, affected), after);
  cli(root, ["preview", task.id], { reuseArtifacts: [stable, affected] }, "INVALID_INPUT");
  const checked = cli(root, ["submit", task.id], submit);
  const refreshed = checked.result.qaArtifacts.find((file: { source: string }) => file.source === affected);
  const reused = checked.result.qaArtifacts.find((file: { source: string }) => file.source === stable);
  assert.equal(reused.sha256, saved.sha256);
  assert.equal(reused.reused, true);
  const opened = cli(root, ["review-artifact", task.id], {
    ...refreshed, revision: checked.revision, format: "png",
  });
  assert.deepEqual(Buffer.from(opened.pngBase64, "base64"), after);
  const outdated = stored.find((file: { source: string }) => file.source === affected);
  cli(root, ["review-artifact", task.id], { ...outdated, revision: checked.revision }, "ARTIFACT_NOT_FOUND");
  const current = cli(root, ["review", task.id, "--compact"]).artifacts;
  assert.equal(current.find((file: { source: string }) => file.source === affected).sha256, refreshed.sha256);
  assert.equal(existsSync(join(worktree, affected)), false);
  const retained = checked.result.retention;
  assert.equal(retained.submitted, checked.git.submission.sha);
  assert.equal(retained.revision, checked.revision);
  assert.deepEqual(retained.calculation, calculation);
  assert.deepEqual(retained.files, selected.result.retention.files.slice(0, 1));
  assert.equal(retained.uniqueBytes, original.length);
  const resume = { actor: "user", continueRepair: true, targetHead, revision: checked.revision };
  if (selectAffected) {
    assert.equal(retained.needsConfirmation, true);
    cli(root, ["accept", task.id], resume, "REPAIR_UNFINISHED");
    assert.equal(git(root, "rev-parse", "HEAD"), targetHead);
    assert.deepEqual(readFileSync(saved.file), original);
    assert.deepEqual(readFileSync(outdated.file), before);
    cli(root, select, { sources, revision: selected.revision }, "REVISION_CONFLICT");
    const confirmed = cli(root, select, { sources, revision: checked.revision, calculation });
    assert.equal(confirmed.acceptanceRepair.phase, "checking");
    assert.equal(confirmed.result.retention.needsConfirmation, undefined);
    resume.revision = confirmed.revision;
  }
  const accepted = cli(root, ["accept", task.id], resume);
  assert.equal(accepted.status, "done");
  cli(root, ["maintain"]);
  assert.equal(existsSync(saved.file), false);
  const done = cli(root, ["show", task.id]);
  const provenance = done.result.retention;
  assert.equal(provenance.project, root);
  assert.equal(provenance.task, task.id);
  assert.equal(provenance.revision, checked.revision);
  assert.equal(provenance.submitted, checked.git.submission.sha);
  assert.notEqual(provenance.submitted, task.git.submission.sha);
  assert.equal(provenance.accepted, accepted.git.accepted);
  assert.equal(provenance.treeMatches, true);
  assert.deepEqual(provenance.calculation, calculation);
  assert.equal(done.result.retention.files.length, sources.length);
  for (const file of done.result.retention.files) {
    const expected = file.source === stable ? original : after;
    assert.equal(file.sha256, createHash("sha256").update(expected).digest("hex"));
    assert.equal(file.bytes, expected.length);
    const material = done.materials.find((entry: { source: string }) => entry.source === file.source);
    assert.deepEqual(material, { ...file, retained: true, available: true });
    const restored = cli(root, ["accepted-artifact", task.id], {
      revision: done.revision, source: file.source, sha256: file.sha256, format: "png",
    });
    assert.deepEqual(Buffer.from(restored.pngBase64, "base64"), expected);
  }
}

test("confirmed findings can be reused from another card after archiving the source", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  const source = cli(root, ["create"], { title: "Diagnose a Windows failure" });
  const input = { finding: {
    symptom: "Electron exits with 0x80000003", environment: "Windows with MXC",
    cause: "CreateWindowStationW returns ERROR_ACCESS_DENIED",
    verification: "Repeat the same probe inside and outside MXC.",
  } };
  cli(root, ["findings", source.id], { ...input, actor: "agent" }, "INVALID_TRANSITION");
  const saved = cli(root, ["findings", source.id], input);
  assert.equal(saved.revision, source.revision);
  assert.deepEqual(cli(root, ["findings", source.id], input), saved);
  cli(root, ["cancel", source.id], { reason: "Archive the diagnostic card" });
  cli(root, ["settings"], { archiveAfterDays: 0 });
  cli(root, ["archive", "sweep"]);
  const next = cli(root, ["create"], { title: "Verify another Electron launch" });
  assert.deepEqual(cli(root, ["findings", next.id], { query: "electron  MXC", actor: "agent" }), [saved]);
  assert.deepEqual(cli(root, ["findings"], { query: "linux MXC" }), []);
});

test("artifact retention verifies the selected submission before merging and survives archive", t => {
  const root = fixture(t, true);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const files = new Map([
    ["chart.png", png], ["numbers.csv", Buffer.from("x,y\n1,2")], ["passport.json", Buffer.from('{"generation":3}')],
    ["protocol.txt", Buffer.from("Verified")], ["repeat.py", Buffer.from("print(2)")], ["copy.txt", Buffer.from("Verified")],
  ]);
  const sources = [...files.keys()].map(name => ".tasks/qa/" + name);
  const { task, worktree } = submitFixture(root, path => {
    mkdirSync(join(path, ".tasks", "qa"), { recursive: true });
    for (const [name, data] of files) writeFileSync(join(path, ".tasks", "qa", name), data);
    writeFileSync(join(path, ".tasks/qa/temp.txt"), "Disposable");
    writeFileSync(join(path, "source.txt"), "New result");
  }, undefined, [...sources, ".tasks/qa/temp.txt"]);
  const { id, revision } = task;
  const calculation = { parameters: { x: 1 }, generation: 3, configHash: "abc", command: "python repeat.py" };
  const select = ["retain-artifacts", id];
  cli(root, select, { revision, sources: ["../chart.png"] }, "ARTIFACT_NOT_FOUND");
  cli(root, select, { revision, sources, calculation: [] }, "INVALID_INPUT");
  const selected = cli(root, select, { revision, sources, calculation });
  cli(root, select, { revision, sources }, "REVISION_CONFLICT");
  writeFileSync(join(root, "parallel.txt"), "Independent change");
  git(root, "add", "parallel.txt");
  git(root, "commit", "-m", "feat: independent work");
  const targetHead = git(root, "rev-parse", "HEAD");
  const decision = { revision: selected.revision, targetHead };
  const copies = cli(root, ["show", id]).artifacts;
  const report = copies.find((entry: { source: string }) => entry.source === ".tasks/qa/protocol.txt");
  const pool = join(root, ".tasks", "accepted-artifacts");
  symlinkSync(worktree, pool, process.platform === "win32" ? "junction" : "dir");
  cli(root, ["accept", id], decision, "INVALID_STORAGE_PATH");
  rmSync(pool);
  writeFileSync(report.file, "Mismatch");
  cli(root, ["accept", id], decision, "ARTIFACT_CHANGED");
  assert.equal(git(root, "rev-parse", "HEAD"), targetHead);
  assert.equal(cli(root, ["show", id]).status, "review");
  assert.ok(copies.every((entry: { file: string }) => existsSync(entry.file)));
  writeFileSync(report.file, "Verified");
  const done = cli(root, ["accept", id], decision);
  assert.equal(done.status, "done");
  assert.equal(existsSync(worktree), false);
  assert.equal(readdirSync(pool).length, 5);
  assert.equal(copies.some((entry: { file: string }) => existsSync(entry.file)), false);
  const before = cli(root, ["show", id]);
  const retained = before.result.retention;
  assert.deepEqual(retained.calculation, calculation);
  assert.equal(retained.project, root);
  assert.equal(retained.task, id);
  assert.equal(retained.revision, revision);
  assert.equal(retained.treeMatches, false);
  assert.equal(retained.submitted, task.git.submission.sha);
  assert.equal(retained.accepted, done.git.accepted);
  assert.equal(retained.uniqueBytes, [...files.values()].reduce((sum, file) => sum + file.length, 0) - 8);
  cli(root, ["settings"], { archiveAfterDays: 0 });
  assert.deepEqual(cli(root, ["archive", "sweep"]).archived, [id]);
  const archived = cli(root, ["show", id, "--compact"]);
  assert.deepEqual(archived.materials, before.materials);
  assert.deepEqual(archived.result.retention, retained);
  const read = ["accepted-artifact", id];
  for (const file of archived.materials) {
    const input = { revision: archived.revision, source: file.source, sha256: file.sha256 };
    const expected = files.get(file.source.split("/").at(-1));
    if (!expected) {
      assert.equal(file.available, false);
      cli(root, read, input, "ARTIFACT_NOT_FOUND");
      continue;
    }
    assert.equal(file.available, true);
    assert.equal(file.bytes, expected.length);
    const output = cli(root, read, { ...input, format: "base64" });
    assert.deepEqual(Buffer.from(output.base64, "base64"), expected);
    const preview = cli(root, read, { ...input, format: expected === png ? "png" : "text" });
    if (expected === png) {
      assert.equal(preview.pngBase64, png.toString("base64"));
    } else {
      assert.equal(preview.text, expected.toString());
    }
  }
  const first = archived.materials.find((file: { retained: boolean }) => file.retained);
  cli(root, read, { ...first, revision: archived.revision, source: "../chart.png" }, "ARTIFACT_NOT_FOUND");
  cli(root, read, { ...first, revision }, "REVISION_CONFLICT");
});

test("artifact retention resets on resubmission and shares identical bytes between cards", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  const source = "report.txt";
  const cards = [];
  for (const title of ["First", "Second"]) {
    const { id } = cli(root, ["create"], { title, workingDirectory: root });
    approveFixture(root, ["approve", id]);
    cli(root, ["start", id]);
    const submit = (contents: string) => {
      writeFileSync(join(root, source), contents);
      const { token } = cli(root, ["preview", id]);
      return cli(root, ["submit", id], { token, summary: "Saved", noChanges: true, checks: ["Checked"], artifacts: [source] });
    };
    const pick = (revision: number) => cli(root, ["retain-artifacts", id], { revision, sources: [source] });
    if (!cards.length) {
      const previous = pick(submit("Old").revision);
      cli(root, ["request-changes", id], { revision: previous.revision, reason: "Replace report" });
    }
    const current = submit("Shared");
    assert.equal(current.result.retention, undefined);
    const selected = pick(current.revision);
    if (cards.length === 0) {
      const failure = Object.assign(new Error("No space for the accepted file"), { code: "ENOSPC" });
      const write = t.mock.method(fs, "fsyncSync", () => { throw failure; });
      syncBuiltinESMExports();
      try {
        assert.throws(() => onBoard(locateBoard(root), store =>
          applyAcceptance(store, store.card(id), { revision: selected.revision })), { code: "ENOSPC" });
      } finally {
        write.mock.restore();
        syncBuiltinESMExports();
      }
      const pending = cli(root, ["show", id]);
      assert.equal(pending.status, "review");
      assert.equal(readFileSync(pending.artifacts.at(-1).file, "utf8"), "Shared");
      const hash = selected.result.retention.files[0].sha256;
      assert.deepEqual(readdirSync(join(root, ".tasks", "accepted-artifacts", hash)), []);
    }
    const done = cli(root, ["accept", id], { revision: selected.revision });
    assert.equal(done.result.retention.accepted, null);
    cards.push(done);
  }
  const [first, second] = cards;
  const hash = first.result.retention.files[0].sha256;
  const bucket = join(root, ".tasks", "accepted-artifacts", hash);
  assert.equal(fs.statSync(join(bucket, first.id)).ino, fs.statSync(join(bucket, second.id)).ino);
  rmSync(join(bucket, first.id));
  assert.equal(cli(root, ["show", first.id]).materials[0].available, false);
  const input = { revision: second.revision, source, sha256: hash };
  assert.equal(cli(root, ["accepted-artifact", second.id], input).text, "Shared");
});

test("artifact retention is bounded until cleanup and changed or unknown originals stay put", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "human" });
  const draft = cli(root, ["create"], { title: "Preserve reports", criteria: ["Report is saved."] });
  approveFixture(root, ["approve", draft.id]);
  const started = cli(root, ["start", draft.id]);
  const { worktree } = started;
  const report = join(worktree, "report.local");
  const buildDirectory = join(worktree, "build.local");
  const packageFile = join(buildDirectory, "package.bin");
  const unknown = join(worktree, "unknown.local");
  writeFileSync(join(worktree, "result.txt"), "result\n");
  const reportText = "a".repeat(15_999) + "🙂\nПроверка пройдена";
  writeFileSync(report, reportText);
  mkdirSync(buildDirectory);
  writeFileSync(packageFile, "checked build");
  writeFileSync(unknown, "keep this");
  symlinkSync(root, join(worktree, "outside.local"), process.platform === "win32" ? "junction" : "dir");
  const preview = cli(root, ["preview", draft.id]);
  const submission = { token: preview.token, message: "feat: add result", summary: "Delivered", checks: ["Verified"] };
  const tooLarge = join(worktree, "too-large.local");
  writeFileSync(tooLarge, "");
  truncateSync(tooLarge, 64 * 1024 * 1024 + 1);
  cli(root, ["submit", draft.id], { ...submission, artifacts: ["too-large.local"] }, "ARTIFACT_LIMIT");
  assert.equal(existsSync(join(root, ".tasks", "artifacts")), false);
  rmSync(tooLarge);
  cli(root, ["submit", draft.id], { ...submission, artifacts: ["../source.txt"] }, "INVALID_ARTIFACT_PATH");
  cli(root, ["submit", draft.id], { ...submission, artifacts: ["outside.local/source.txt"] }, "INVALID_STORAGE_PATH");
  rmSync(join(worktree, "outside.local"));
  cli(root, ["submit", draft.id], { ...submission, artifacts: ["build.local/"] }, "ARTIFACT_DIRECTORY");
  const entries = Array.from({ length: 64 }, (_, index) => "extra-" + index + ".local");
  for (const name of entries) writeFileSync(join(worktree, name), "");
  cli(root, ["submit", draft.id], { ...submission, artifacts: [...entries, "report.local"] }, "ARTIFACT_LIMIT");
  assert.equal(existsSync(join(root, ".tasks", "artifacts")), false);
  for (const name of entries) rmSync(join(worktree, name));
  const submitted = cli(root, ["submit", draft.id], { ...submission, artifacts: ["report.local", "build.local/package.bin"] });
  assert.equal(existsSync(report), true);
  const reviewing = cli(root, ["show", draft.id]);
  assert.equal(reviewing.artifacts.length, 2);
  const savedReport = reviewing.artifacts.find((artifact: { source: string }) => artifact.source === "report.local");
  assert.equal(readFileSync(savedReport.file, "utf8"), reportText);
  const material = { revision: submitted.revision, source: savedReport.source, sha256: savedReport.sha256 };
  const preload = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { DatabaseSync } from "node:sqlite";
    const { openSync, readSync } = fs;
    const lockPath = ${JSON.stringify(join(root, ".tasks", ".lock.sqlite"))};
    let descriptor;
    fs.openSync = (path, ...args) => {
      const opened = openSync(path, ...args);
      if (path === ${JSON.stringify(savedReport.file)}) {
        descriptor = opened;
        const lock = new DatabaseSync(lockPath);
        try { assert.throws(() => lock.exec("BEGIN IMMEDIATE"), /locked/); }
        finally { lock.close(); }
      }
      return opened;
    };
    fs.readSync = (fd, ...args) => {
      if (fd === descriptor) {
        const lock = new DatabaseSync(lockPath);
        try { lock.exec("BEGIN IMMEDIATE"); }
        finally { lock.close(); }
        process.stderr.write("Read artifact outside board lock\\n");
      }
      return readSync(fd, ...args);
    };
    syncBuiltinESMExports();
  `;
  const read = spawnSync(process.execPath, ["--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64"),
    ...commandArgs(root, ["review-artifact", draft.id], material)],
  { env, encoding: "utf8", input: JSON.stringify(material), windowsHide: true });
  assert.equal(read.status, 0, read.stdout + read.stderr);
  assert.match(read.stderr, /Read artifact outside board lock/);
  const first = JSON.parse(read.stdout).data;
  assert.equal(first.nextOffset, 15_999);
  const last = cli(root, ["review-artifact", draft.id], { ...material, offset: first.nextOffset });
  assert.equal(first.text + last.text, reportText);
  assert.equal(last.nextOffset, undefined);
  cli(root, ["review-artifact", draft.id], { ...material, offset: 16_000 }, "INVALID_INPUT");
  cli(root, ["review-artifact", draft.id], { ...material, source: "../source.txt" }, "ARTIFACT_NOT_FOUND");
  cli(root, ["review-artifact", draft.id], { ...material, revision: submitted.revision - 1 }, "REVISION_CONFLICT");
  writeFileSync(savedReport.file, "tampered");
  cli(root, ["review-artifact", draft.id], material, "ARTIFACT_CHANGED");
  writeFileSync(savedReport.file, reportText);
  writeFileSync(packageFile, "new build");
  const accepted = cli(root, ["accept", draft.id], { revision: submitted.revision });
  assert.equal(accepted.status, "done");
  assert.equal(accepted.cleanupWarning, undefined);
  assert.equal(existsSync(savedReport.file), false);
  assert.equal(existsSync(report), false);
  assert.equal(readFileSync(packageFile, "utf8"), "new build");
  assert.equal(readFileSync(unknown, "utf8"), "keep this");
  const status = cli(root, ["cleanup-status", draft.id]);
  assert.equal(status.pending, true);
  assert.equal(status.reason, "DIRTY_WORKTREE");
  assert.deepEqual(status.entries, ["!! build.local/", "!! unknown.local"]);
  cli(root, ["cleanup", draft.id], { artifacts: ["report.local", "removed.local/report.txt", "build.local/package.bin"] }, "DIRTY_WORKTREE");
  assert.equal(existsSync(packageFile), false);
  assert.equal(readFileSync(unknown, "utf8"), "keep this");
  const cleaned = cli(root, ["cleanup", draft.id], { artifacts: ["unknown.local"] });
  assert.equal(cleaned.branchRemoved, true);
  assert.equal(existsSync(worktree), false);
  assert.equal(cli(root, ["cleanup-status", draft.id]).pending, false);
  const final = cli(root, ["show", draft.id]);
  assert.equal(final.status, "done");
  assert.deepEqual(final.artifacts.map((artifact: { source: string }) => artifact.source), ["build.local/package.bin", "unknown.local"]);
  assert.ok(final.artifacts.every((artifact: { file: string }) => artifact.file.includes("saved-artifacts")));
  assert.deepEqual(final.result.checks, []);
  assert.equal(existsSync(savedReport.file), false);
  cli(root, ["settings"], { archiveAfterDays: 0 });
  cli(root, ["archive", "sweep"]);
  assert.equal(cli(root, ["list"], undefined).archived.some((task: { id: string }) => task.id === draft.id), true);
  assert.deepEqual(cli(root, ["show", draft.id]).artifacts, final.artifacts);
});

test("accept discards Crashpad and temporary worktree attachments and preserves the project diary and task attachments", t => {
  const root = fixture(t, true);
  const exclude = join(root, ".git", "info", "exclude");
  writeFileSync(exclude, readFileSync(exclude, "utf8") + "\n/.dev-diary/\n/.codex-attachments/\n");
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  writeFileSync(join(worktree, "debug.log"), crashpadOutput + crashpadOutput);
  const diary = join(".dev-diary", "2026", "11");
  const qa = join(".tasks", "qa");
  const projectDiary = join(root, diary, "2026-11-12.md");
  mkdirSync(dirname(projectDiary), { recursive: true });
  writeFileSync(projectDiary, "Project diary\n");
  mkdirSync(join(worktree, diary), { recursive: true });
  mkdirSync(join(worktree, qa), { recursive: true });
  writeFileSync(join(worktree, diary, "2026-11-12.md"), "# Codex Worklog — 2026-11-12\n\n## 2026-11-12 19:48 +03:00 — Task diary\n\n<!-- codex-worklog-entry:aaaaaaaaaaaaaaaaaaaaaaaa -->\n");
  writeFileSync(join(worktree, qa, "check.log"), "Temporary check output\n");
  const stagedAttachments = join(worktree, ".codex-attachments", task.id);
  mkdirSync(stagedAttachments, { recursive: true });
  writeFileSync(join(stagedAttachments, "startup-error.txt"), "Earlier startup failure\n");
  const report = join(stagedAttachments, "results.bin");
  const bytes = Buffer.from([0, 255, 128]);
  writeFileSync(report, bytes);
  if (process.platform === "win32") chmodSync(report, 0o444);
  symlinkSync(dirname(projectDiary), join(worktree, qa, "linked-diary"), process.platform === "win32" ? "junction" : "dir");
  const attached = cli(root, ["chat", task.id], {
    text: "Keep the QA result.", model: "fixture-model", effort: "medium", attachmentSources: [{ path: report }],
  });

  const done = cli(root, ["accept", task.id], { revision: attached.revision });
  assert.equal(done.status, "done");
  assert.equal(done.cleanupWarning, undefined);
  assert.equal(readFileSync(join(worktree, qa, "check.log"), "utf8"), "Temporary check output\n");
  assert.equal(readFileSync(join(worktree, qa, "linked-diary", "2026-11-12.md"), "utf8"), "Project diary\n");
  cli(root, ["cleanup", task.id], undefined, "DIRTY_WORKTREE");
  rmSync(join(worktree, qa, "check.log"));
  rmSync(join(worktree, qa, "linked-diary"));
  cli(root, ["cleanup", task.id]);
  assert.equal(existsSync(worktree), false);
  assert.equal(git(root, "branch", "--list", "ai-taskboard/" + task.id), "");
  assert.equal(readFileSync(projectDiary, "utf8"), "Project diary\n");
  assert.match(worklogText(root), /Task diary/);
  const file = done.attachments[0].file;
  assert.equal(cli(root, ["attachment", "read", task.id], { file }).base64, bytes.toString("base64"));
});

test("Windows cleanup recovers a worktree left unregistered by a directory lock", {
  skip: process.platform !== "win32",
  // Synchronous CLI setup can itself exceed 90 seconds on a busy Windows host.
  timeout: 540_000,
}, async t => {
  const started = performance.now();
  const root = fixture(t, true, true);
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  const holder = spawn(process.execPath, ["-e", "console.log('ready'); process.stdin.resume()"], {
    cwd: worktree, windowsHide: true,
  });
  const closed = once(holder, "close");
  try {
    await once(holder.stdout, "data");
    const done = cli(root, ["accept", task.id], { revision: task.revision });
    assert.equal(done.status, "done");
    assert.equal(done.cleanupWarning, undefined);
    assert.equal(existsSync(worktree), true);
    assert.ok(!git(root, "worktree", "list", "--porcelain").includes(task.git.branch));
    assert.equal(cli(root, ["show", task.id]).cleanupAvailable, true);
    cli(root, ["cleanup", task.id], undefined, "WORKTREE_ACCESS_DENIED");
    assert.equal(git(root, "rev-parse", task.git.branch), task.git.submission.sha);
  } finally {
    holder.stdin.end();
    await closed;
  }

  const local = join(worktree, "keep.local");
  assert.equal(holder.exitCode, 0);
  writeFileSync(local, "local data");
  cli(root, ["cleanup", task.id], undefined, "DIRTY_WORKTREE");
  assert.equal(readFileSync(local, "utf8"), "local data");
  assert.equal(git(root, "rev-parse", task.git.branch), task.git.submission.sha);
  const watching = performance.now();
  t.diagnostic(`Setup and dirty worktree checks: ${Math.round(watching - started)} ms`);
  const watcher = spawn(process.execPath, commandArgs(root, ["watch"]), {
    env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
  const watcherClosed = once(watcher, "close");
  const deadline = setTimeout(() => watcher.kill(), 90_000);
  const reader = createInterface({ input: watcher.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const nextFrame = async () => {
    const { value } = await lines.next();
    assert.equal(typeof value, "string", "watch exited before sending a snapshot");
    const frame = JSON.parse(value!);
    assert.equal(frame.ok, true);
    t.diagnostic(`watch +${Math.round(performance.now() - watching)} ms: ${JSON.stringify(frame.data.cleanedTasks)}`);
    return frame.data;
  };
  t.signal.addEventListener("abort", () => watcher.kill(), { once: true });
  try {
    const initial = await nextFrame();
    assert.deepEqual(initial.cleanedTasks, []);
    assert.equal(readFileSync(local, "utf8"), "local data");
    assert.equal(git(root, "rev-parse", task.git.branch), task.git.submission.sha);
    rmSync(local);
    // Git status can publish snapshots before the next maintenance pass.
    let updated = await nextFrame();
    while (updated.cleanedTasks.length === 0) {
      assert.deepEqual(updated.cleanedTasks, []);
      updated = await nextFrame();
    }
    assert.deepEqual(updated.cleanedTasks, [task.id]);
    assert.equal(existsSync(worktree), false);
    assert.ok(!git(root, "worktree", "list", "--porcelain").includes(task.git.branch));
    assert.equal(git(root, "branch", "--list", "ai-taskboard/" + task.id), "");

    // Force a later snapshot and check that watch retains exactly one entry.
    const name = "After cleanup";
    cli(root, ["settings"], { name });
    do {
      updated = await nextFrame();
      assert.deepEqual(updated.cleanedTasks, [task.id]);
    } while (updated.settings.name !== name);
  } finally {
    clearTimeout(deadline);
    reader.close();
    watcher.kill();
    await watcherClosed;
  }
  assert.equal(cli(root, ["show", task.id]).cleanupAvailable, false);
});

test("Windows can accept and clean up while the host process runs in the board root", {
  skip: process.platform !== "win32",
}, async t => {
  const root = fixture(t, true);
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  const holder = spawn(process.execPath, ["-e", "console.log('ready'); process.stdin.resume()"], {
    cwd: root, windowsHide: true,
  });
  const closed = once(holder, "close");
  try {
    await once(holder.stdout, "data");
    const done = cli(root, ["accept", task.id], { revision: task.revision });
    assert.equal(done.status, "done");
    assert.equal(done.cleanupWarning, undefined);
    assert.equal(existsSync(worktree), false);
    assert.equal(git(root, "branch", "--list", "ai-taskboard/" + task.id), "");
  } finally {
    holder.stdin.end();
    await closed;
  }
});

test("accept saves confirmed local edits and restores them in the target", t => {
  const root = fixture(t, true);
  const { task } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  cli(root, ["settings"], { integrationMode: "squash" });
  writeFileSync(join(root, "source.txt"), "staged\n");
  git(root, "add", "source.txt");
  writeFileSync(join(root, "source.txt"), "working\n");
  writeFileSync(join(root, "new file.txt"), "untracked\n");
  writeFileSync(join(root, "secret.local"), "ignored\n");
  const first = cli(root, ["review", task.id]);
  assert.deepEqual(first.localChanges.paths, ["source.txt", "new file.txt"]);
  assert.deepEqual(first.localChanges.overlaps, []);
  writeFileSync(join(root, "additional.txt"), "appeared after review\n");
  const input = { revision: task.revision, targetHead: first.targetHead, saveLocalChanges: first.localChanges.token };
  cli(root, ["accept", task.id], input, "LOCAL_CHANGES_CHANGED");
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "working\n");
  assert.equal(readFileSync(join(root, "additional.txt"), "utf8"), "appeared after review\n");
  const review = cli(root, ["review", task.id]);
  const done = cli(root, ["accept", task.id], { ...input, saveLocalChanges: review.localChanges.token });
  assert.equal(done.status, "done");
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.equal(readFileSync(join(root, "secret.local"), "utf8"), "ignored\n");
  const ref = git(root, "for-each-ref", "--format=%(refname)", "refs/ai-taskboard/saved/" + task.id);
  const sha = git(root, "rev-parse", ref);
  assert.equal(cli(root, ["show", task.id]).savedChanges.sha, sha);
  git(root, "stash", "drop");
  const restored = cli(root, ["restore-changes", task.id], { revision: done.revision, destination: "target" });
  assert.equal(restored.destination, "target");
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "working\n");
  assert.equal(git(root, "show", ":source.txt"), "staged");
  assert.equal(readFileSync(join(root, "new file.txt"), "utf8"), "untracked\n");
  assert.equal(readFileSync(join(root, "additional.txt"), "utf8"), "appeared after review\n");
  assert.equal(git(root, "show", "HEAD:source.txt"), "baseline");
  assert.equal(git(root, "rev-parse", ref), sha);
  assert.deepEqual(cli(root, ["restore-changes", task.id], { revision: done.revision, destination: "target" }), restored);
});

test("restore checks conflicts away from the target and can recover in a separate worktree", t => {
  const root = fixture(t, true);
  const { task } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), "task change\n"));
  writeFileSync(join(root, "source.txt"), "local change\n");
  writeFileSync(join(root, "new.txt"), "keep me\n");
  const review = cli(root, ["review", task.id]);
  assert.deepEqual(review.localChanges.overlaps, ["source.txt"]);
  const done = cli(root, ["accept", task.id], {
    revision: task.revision, targetHead: review.targetHead, saveLocalChanges: review.localChanges.token,
  });
  assert.equal(done.status, "done");
  const target = { revision: done.revision, destination: "target" };
  const error = cli(root, ["restore-changes", task.id], target, "RESTORE_CONFLICT");
  assert.deepEqual(error.details.paths, ["source.txt"]);
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.equal(git(root, "rev-parse", "HEAD"), done.git.accepted);
  assert.equal(readFileSync(join(root, "source.txt"), "utf8").trim(), "task change");
  assert.ok(!existsSync(join(root, "new.txt")));
  assert.doesNotMatch(git(root, "worktree", "list", "--porcelain"), /\.restore-check-/);
  const recovery = cli(root, ["restore-changes", task.id], { ...target, destination: "worktree" });
  assert.equal(git(recovery.path, "rev-parse", "HEAD"), review.targetHead);
  assert.equal(readFileSync(join(recovery.path, "source.txt"), "utf8"), "local change\n");
  assert.equal(readFileSync(join(recovery.path, "new.txt"), "utf8"), "keep me\n");
  assert.deepEqual(cli(root, ["show", task.id]).savedChanges.restored, recovery);
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("a failed acceptance keeps the saved edits recoverable", t => {
  const root = fixture(t, true);
  const { task } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  writeFileSync(join(root, "source.txt"), "local changes\n");
  const review = cli(root, ["review", task.id]);
  const hooks = join(root, ".git", "hooks");
  writeFileSync(join(hooks, "pre-merge-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  cli(root, ["accept", task.id], {
    revision: task.revision, targetHead: review.targetHead, saveLocalChanges: review.localChanges.token,
  }, "GIT_FAILED");
  assert.equal(git(root, "rev-parse", "HEAD"), review.targetHead);
  const pending = cli(root, ["show", task.id]);
  assert.equal(pending.status, "review");
  const ref = git(root, "for-each-ref", "--format=%(refname)", "refs/ai-taskboard/saved/" + task.id);
  assert.equal(pending.savedChanges.sha, git(root, "rev-parse", ref));
  git(root, "update-ref", "-d", ref);
  assert.equal(cli(root, ["show", task.id]).savedChanges.sha, pending.savedChanges.sha);
  const restored = cli(root, ["restore-changes", task.id], { revision: task.revision, destination: "worktree" });
  assert.equal(readFileSync(join(restored.path, "source.txt"), "utf8"), "local changes\n");
});

test("ordinary acceptance leaves disjoint edits and new files in place", t => {
  const root = fixture(t, true);
  const { task } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  cli(root, ["settings"], { integrationMode: "squash" });
  writeFileSync(join(root, "source.txt"), "local\n");
  writeFileSync(join(root, "launch.json"), "untracked\n");
  const hook = join(root, ".git", "hooks", "pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  cli(root, ["accept", task.id], { revision: task.revision }, "GIT_FAILED");
  rmSync(hook);
  const done = cli(root, ["accept", task.id]);
  assert.equal(done.status, "done");
  assert.equal(git(root, "show", "HEAD:result.txt"), "delivered");
  assert.equal(git(root, "show", "HEAD:source.txt"), "baseline");
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "local\n");
  assert.equal(readFileSync(join(root, "launch.json"), "utf8"), "untracked\n");
  assert.equal(git(root, "stash", "list"), "");
});

test("ordinary acceptance reapplies compatible edits including the index", t => {
  const root = fixture(t, true);
  const original = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
  const write = (path: string, lines: string[]) => writeFileSync(join(path, "source.txt"), lines.join("\n") + "\n");
  write(root, original);
  git(root, "add", "source.txt");
  git(root, "commit", "-m", "chore: extend fixture");
  const delivered = ["task change", ...original.slice(1)];
  const { task } = submitFixture(root, path => write(path, delivered));
  const staged = [...original.slice(0, -1), "staged local change"];
  write(root, staged);
  git(root, "add", "source.txt");
  write(root, [...staged, "unstaged local change"]);
  writeFileSync(join(root, "launch.json"), "untracked\n");
  const done = cli(root, ["accept", task.id], { revision: task.revision });
  assert.equal(done.status, "done");
  assert.equal(done.localChangesWarning, undefined);
  assert.equal(git(root, "show", "HEAD:source.txt"), delivered.join("\n"));
  const restoredIndex = [delivered[0], ...staged.slice(1)];
  assert.equal(git(root, "show", ":source.txt"), restoredIndex.join("\n"));
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), [...restoredIndex, "unstaged local change"].join("\n") + "\n");
  assert.equal(readFileSync(join(root, "launch.json"), "utf8"), "untracked\n");
  assert.equal(cli(root, ["show", task.id]).savedChanges.restored.destination, "target");
});

test("ordinary acceptance reports local conflicts before changing the target", t => {
  const root = fixture(t, true);
  const { task } = submitFixture(root, path => {
    writeFileSync(join(path, "source.txt"), "task change\n");
    writeFileSync(join(path, "new.txt"), "task file\n");
  });
  const head = git(root, "rev-parse", "HEAD");
  writeFileSync(join(root, "source.txt"), "local change\n");
  const input = { revision: task.revision };
  const conflict = cli(root, ["accept", task.id], input, "LOCAL_CHANGES_CONFLICT");
  assert.deepEqual(conflict.details.paths, ["source.txt"]);
  writeFileSync(join(root, "new.txt"), "untracked\n");
  const collision = cli(root, ["accept", task.id], input, "LOCAL_CHANGES_CONFLICT");
  assert.deepEqual(collision.details.paths, ["new.txt"]);
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "local change\n");
  assert.equal(readFileSync(join(root, "new.txt"), "utf8"), "untracked\n");
  assert.equal(git(root, "stash", "list"), "");
  assert.equal(cli(root, ["show", task.id]).status, "review");
});

function handoffFixture(t: TestContext) {
  const root = fixture(t, true);
  // Keep separate CLI processes for restart coverage without recompiling every module.
  const childEnv: NodeJS.ProcessEnv = env;
  const previous = childEnv.NODE_COMPILE_CACHE;
  childEnv.NODE_COMPILE_CACHE = join(root, ".git", "compile-cache");
  t.after(() => {
    if (previous === undefined) {
      delete childEnv.NODE_COMPILE_CACHE;
    } else {
      childEnv.NODE_COMPILE_CACHE = previous;
    }
  });
  return root;
}

test("target changed handoff requires confirmed delivery for the current target", { timeout: 180_000 }, t => {
  const root = handoffFixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { reviewMode: "reviewer", autoMode: true });
  const draft = cli(root, ["create"], { title: "Review the source", criteria: ["Document the source"] });
  const { id } = draft;
  cli(root, ["expert-plan", id], {
    phase: "review", revision: draft.revision, lead: "independent-reviewer", reason: "Verify documentation",
    stages: [{
      key: "docs", expertId: "independent-reviewer", title: "Documentation",
      criteria: ["Read source"], inputs: [], outputs: ["source"], dependsOn: [],
    }],
  });
  approveFixture(root, ["approve", id]);
  const { worktree } = cli(root, ["start", id]);
  writeFileSync(join(worktree, "source.txt"), "delivered\n");
  const { token } = cli(root, ["preview", id]);
  const { revision } = cli(root, ["submit", id], {
    token, message: "docs: document source", summary: "Documented", checks: ["Read source"],
  });
  const completeStage = (targetHead: string) => {
    const stage = { actor: "reviewer", phase: "review", key: "docs", targetHead, revision };
    cli(root, ["expert-stage", id], { ...stage, state: "running" });
    cli(root, ["expert-stage", id], {
      ...stage, state: "done", result: "Verified source", outputs: { source: "Read source.txt" },
    });
  };
  const original = git(root, "rev-parse", "HEAD");
  completeStage(original);
  const decision = { revision, targetHead: original, summary: "Checked source", evidence: ["Read source.txt"] };
  cli(root, ["review-approve", id], decision);
  git(root, "commit", "--allow-empty", "-m", "advance target");
  cli(root, ["accept", id], { actor: "manager", revision, targetHead: original, autoMode: true }, "TARGET_CHANGED");
  const board = () => cli(root, ["list", "--compact"]);
  const show = () => cli(root, ["show", id, "--compact"]);
  const questions = () => cli(root, ["manager-inbox"]).filter((item: { kind: string }) => item.kind === "question");
  const [{ sequence: replyTo, targetHead }] = questions();
  assert.equal(targetHead, git(root, "rev-parse", "HEAD"));
  const message = ["expert-message", id];
  const request = { actor: "manager", to: "reviewer", text: "Check #" + replyTo };
  const reserve = () => cli(root, ["expert-notify", id], { actor: "reviewer", afterSequence: 0, reserve: true });
  const finish = (token: string, outcome: string) =>
    cli(root, ["expert-notify-result", id], { actor: "reviewer", token, outcome });
  cli(root, message, request);
  finish(reserve().token, "confirmed");
  assert.equal(show().questionAudience, "manager");
  cli(root, message, { ...request, replyTo, targetHead: original }, "TARGET_CHANGED");
  const send = (head: string) => cli(root, message, { ...request, replyTo, targetHead: head });
  const sent = send(targetHead);
  assert.equal(send(targetHead).sequence, sent.sequence);
  finish(reserve().token, "retry");
  assert.equal(show().questionAudience, "manager");
  assert.equal(questions().length, 1);
  const retry = reserve();
  assert.equal(retry.sequence, sent.sequence);
  finish(retry.token, "confirmed");
  finish(retry.token, "confirmed");
  assert.equal(reserve().sequence, null);
  const snapshot = board();
  const expected = { question: replyTo, sequence: sent.sequence, targetHead, responsible: "reviewer" };
  for (const card of [show(), snapshot.tasks[0], cli(root, ["review", id, "--compact"])]) {
    assert.equal(card.questionAudience, undefined);
    assert.deepEqual(card.reviewHandoff, expected);
  }
  assert.equal(questions().length, 0);
  assert.equal(snapshot.tasks[0].reviewApproved, false);
  cli(root, ["accept", id], { actor: "manager", revision, targetHead }, "REVIEW_REQUIRED");
  cli(root, message, { actor: "reviewer", to: "manager", replyTo: sent.sequence, text: "Checking" });
  assert.deepEqual(show().reviewHandoff, expected);
  cli(root, ["review-approve", id], { ...decision, targetHead, pauseForStages: true });
  assert.equal(show().expertStageStatus.review[0].state, "ready");
  for (const paused of [board().tasks[0], cli(root, ["review", id, "--compact"], { includeReviewerSettings: true })]) {
    assert.equal(paused.reviewStagePause.targetHead, targetHead);
    assert.deepEqual(paused.reviewStagePause.missingStages, [{ key: "docs", title: "Documentation" }]);
    assert.equal(paused.reviewStagePause.continueStages, true);
    assert.deepEqual(paused.reviewHandoff, expected);
    assert.equal(paused.questionAudience, undefined);
  }
  git(root, "commit", "--allow-empty", "-m", "advance again");
  assert.equal(show().questionAudience, "manager");
  assert.equal(board().tasks[0].reviewHandoff, undefined);
  const next = git(root, "rev-parse", "HEAD");
  assert.equal(questions()[0].targetHead, next);
  const second = send(next);
  finish(reserve().token, "confirmed");
  assert.equal(show().reviewHandoff.targetHead, next);
  // Both commits are empty and belong to this disposable repository.
  git(root, "update-ref", "HEAD", targetHead, next);
  assert.equal(questions()[0].previousTargetResponse, second.sequence);
  const returned = send(targetHead);
  assert.ok(returned.sequence > second.sequence);
  assert.equal(send(targetHead).sequence, returned.sequence);
  assert.equal(board().tasks[0].questionAudience, "manager");
  const delivery = reserve();
  assert.equal(delivery.sequence, returned.sequence);
  finish(delivery.token, "confirmed");
  assert.equal(reserve().sequence, null);
  assert.equal(questions().length, 0);
  assert.deepEqual(show().reviewHandoff, { ...expected, sequence: returned.sequence });
  git(root, "update-ref", "HEAD", next, targetHead);
  assert.equal(questions()[0].previousTargetResponse, returned.sequence);
  const failed = send(next);
  assert.ok(failed.sequence > returned.sequence);
  finish(reserve().token, "retry");
  assert.equal(questions()[0].previousTargetResponse, returned.sequence);
  assert.equal(send(next).sequence, failed.sequence);
  git(root, "update-ref", "HEAD", targetHead, next);
  const waiting = () => {
    const snapshot = board();
    for (const card of [show(), snapshot.tasks[0], cli(root, ["review", id, "--compact"])]) {
      assert.equal(card.questionAudience, "manager");
      assert.equal(card.reviewHandoff, undefined);
    }
    for (const inbox of [questions(), snapshot.managerInbox]) {
      const open = inbox.filter((item: { targetChanged?: boolean }) => item.targetChanged);
      assert.equal(open.length, 1);
      assert.equal(open[0].sequence, replyTo);
      assert.equal(open[0].targetHead, targetHead);
      assert.equal(open[0].previousTargetResponse, failed.sequence);
    }
  };
  waiting();
  const replacement = send(targetHead);
  assert.ok(replacement.sequence > failed.sequence);
  waiting();
  const retryA = reserve();
  assert.equal(retryA.sequence, replacement.sequence);
  finish(retryA.token, "confirmed");
  assert.equal(questions().length, 0);
  assert.deepEqual(show().reviewHandoff, { ...expected, sequence: replacement.sequence });
  assert.equal(reserve().sequence, null);
  git(root, "update-ref", "HEAD", next, targetHead);
  assert.ok(send(next).sequence > replacement.sequence);
  cli(root, ["message", id], { kind: "question", text: "Separate question" });
  finish(reserve().token, "confirmed");
  assert.equal(show().reviewHandoff.targetHead, next);
  assert.equal(show().questionAudience, "manager");
  assert.deepEqual(questions().map((item: { text: string }) => item.text), ["Separate question"]);
  const owner = cli(root, message, { actor: "reviewer", to: "owner", kind: "question", text: "Owner decision" });
  assert.equal(show().questionAudience, "owner");
  assert.deepEqual(show().openOwnerQuestionSequences, [owner.sequence]);
  assert.equal(show().reviewHandoff.targetHead, next);
  cli(root, ["review-approve", id], { ...decision, targetHead: next, evidence: [null] }, "VERIFICATION_REQUIRED");
  completeStage(next);
  cli(root, ["review-approve", id], { ...decision, targetHead: next });
  assert.equal(board().tasks[0].reviewApproved, true);
  assert.equal(show().reviewHandoff, undefined);
});

test("target changed handoff scopes a direct manager reply to the current commit", { timeout: 120_000 }, t => {
  const root = handoffFixture(t);
  const { task } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), "result\n"));
  const { id, revision } = task;
  cli(root, ["settings"], { reviewMode: "reviewer", autoMode: true });
  const advance = () => {
    const targetHead = git(root, "rev-parse", "HEAD");
    cli(root, ["review-approve", id], { revision, targetHead, summary: "Verified", evidence: ["Read source"] });
    git(root, "commit", "--allow-empty", "-m", "advance target");
    cli(root, ["accept", id], { actor: "manager", revision, targetHead, autoMode: true }, "TARGET_CHANGED");
  };
  const check = (open: boolean) => {
    const board = cli(root, ["list", "--compact"]);
    const inbox = cli(root, ["manager-inbox"]);
    for (const messages of [board.managerInbox, inbox]) {
      assert.equal(messages.filter((item: { targetChanged?: boolean }) => item.targetChanged).length, open ? 1 : 0);
    }
    for (const card of [board.tasks[0], cli(root, ["show", id, "--compact"]), cli(root, ["review", id, "--compact"])]) {
      assert.equal(card.questionAudience, open ? "manager" : undefined);
      assert.equal(card.reviewHandoff, undefined);
    }
    return inbox.find((item: { targetChanged?: boolean }) => item.targetChanged);
  };
  advance();
  const question = check(true);
  const answer = { replyTo: question.sequence, text: "Handled this target" };
  cli(root, ["manager-message", id], answer);
  check(false);
  advance();
  const reopened = check(true);
  assert.equal(reopened.sequence, question.sequence);
  assert.notEqual(reopened.targetHead, question.targetHead);
  cli(root, ["manager-message", id], answer);
  check(false);
});

test("reviewer acceptance waits without changing the target or invalidating approval", t => {
  const root = fixture(t, true);
  const { task } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), "delivered\n"));
  cli(root, ["settings"], { reviewMode: "reviewer", autoMode: true });
  const originalHead = git(root, "rev-parse", "HEAD");
  const accept = { actor: "manager", autoMode: true, revision: task.revision, targetHead: originalHead };
  const approve = (targetHead: string) => cli(root, ["review-approve", task.id], {
    revision: task.revision,
    targetHead,
    summary: "Reviewed the submission",
    evidence: ["Read source.txt"],
  });
  approve(originalHead);
  const source = join(root, "source.txt");
  const index = join(root, ".git", "index");
  // A text patch for this change is larger than the Git command's 64 MiB output buffer.
  const line = "x".repeat(1023) + "\n";
  writeFileSync(source, line.repeat(65 * 1024));
  const indexBefore = readFileSync(index);
  const fileBefore = git(root, "hash-object", "--no-filters", "--", source);
  const waiting = cli(root, ["accept", task.id, "--compact"], accept);
  assert.equal(waiting.status, "review");
  assert.equal(waiting.revision, task.revision);
  assert.equal(waiting.acceptanceWait.error.code, "LOCAL_CHANGES_CONFLICT");
  assert.deepEqual(waiting.acceptanceWait.paths, ["source.txt"]);
  const phases = () => cli(root, ["timeline", task.id]).events.filter(
    (entry: { event: string }) => entry.event === "acceptance");
  const deferred = phases().at(-1);
  assert.equal(deferred.result, "deferred");
  assert.equal(deferred.reason, "r" + task.revision + " LOCAL_CHANGES_CONFLICT retry when local changes or target HEAD change");
  t.diagnostic(deferred.at + " " + deferred.result + " " + deferred.reason);
  assert.deepEqual(readFileSync(index), indexBefore);
  assert.equal(git(root, "hash-object", "--no-filters", "--", source), fileBefore);
  assert.equal(git(root, "rev-parse", "HEAD"), originalHead);
  const card = () => cli(root, ["list", "--compact"]).tasks.find((entry: Task) => entry.id === task.id);
  assert.equal(card().acceptanceWaitUnchanged, true);
  assert.equal(card().reviewApproved, true);
  const beforeRetry = cli(root, ["show", task.id]);
  assert.deepEqual(cli(root, ["accept", task.id, "--compact"], accept).acceptanceWait, waiting.acceptanceWait);
  assert.equal(cli(root, ["show", task.id]).history.length, beforeRetry.history.length);
  assert.deepEqual(readFileSync(index), indexBefore);

  writeFileSync(source, "new local content\n");
  assert.equal(card().acceptanceWaitUnchanged, false);
  const changed = cli(root, ["accept", task.id, "--compact"], accept);
  assert.equal(changed.status, "review");
  assert.notEqual(changed.acceptanceWait.fingerprint, waiting.acceptanceWait.fingerprint);
  assert.equal(phases().at(-1).reason, deferred.reason);
  git(root, "stash", "push", "-m", "Keep local content");
  git(root, "commit", "--allow-empty", "-m", "chore: advance target");
  const newHead = git(root, "rev-parse", "HEAD");
  assert.equal(card().acceptanceWaitUnchanged, false);
  cli(root, ["accept", task.id], accept, "TARGET_CHANGED");
  cli(root, ["accept", task.id], { ...accept, targetHead: newHead }, "REVIEW_REQUIRED");
  approve(newHead);

  cli(root, ["settings"], { autoMode: false });
  cli(root, ["accept", task.id], { ...accept, targetHead: newHead }, "AUTO_MODE_DISABLED");
  const manualQueueInput = { ...accept, autoMode: false, targetHead: newHead };
  const done = cli(root, ["accept", task.id], manualQueueInput);
  assert.equal(done.status, "done");
  assert.equal(done.acceptanceWait, undefined);
  assert.equal(readFileSync(source, "utf8"), "delivered\n");
  assert.equal(git(root, "show", "stash:source.txt"), "new local content");
  assert.equal(cli(root, ["accept", task.id], manualQueueInput).git.accepted, done.git.accepted);
  assert.equal(git(root, "rev-list", "--count", newHead + "..HEAD"), "2");
});

test("squash accepts into a local branch that was not checked out", t => {
  const root = fixture(t, true);
  const initial = git(root, "rev-parse", "HEAD");
  git(root, "branch", "release");
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"), "release");
  cli(root, ["settings"], { integrationMode: "squash" });
  const done = cli(root, ["accept", task.id], {
    revision: task.revision, message: "feat: release the result",
  });
  assert.equal(done.status, "done");
  assert.equal(git(root, "rev-parse", "HEAD"), initial);
  assert.equal(git(root, "rev-parse", "release"), done.git.accepted);
  assert.equal(git(root, "show", "-s", "--format=%P", "release"), initial);
  assert.equal(git(root, "show", "-s", "--format=%B", "release"), "feat: release the result\n\nTask: " + task.id);
  assert.equal(git(root, "show", "release:result.txt"), "delivered");
  assert.equal(existsSync(worktree), false);
  assert.equal(git(root, "branch", "--list", "ai-taskboard/" + task.id), "");
  const ref = "refs/ai-taskboard/submissions/" + task.id + "/" + task.git.submission.sha;
  assert.equal(git(root, "rev-parse", ref), task.git.submission.sha);
  git(root, "switch", "release");
  assert.equal(git(root, "rev-parse", "HEAD"), done.git.accepted);
});

test("accept preserves local files created in the temporary target checkout", t => {
  const root = fixture(t, true);
  git(root, "branch", "release");
  const { task } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"), "release");
  cli(root, ["settings"], { integrationMode: "squash" });
  writeFileSync(join(root, ".git", "hooks", "post-commit"), "#!/bin/sh\nprintf 'keep me' > notes.local\n", { mode: 0o755 });
  assert.equal(cli(root, ["accept", task.id], { revision: task.revision }).status, "done");
  const target = join(root, ".worktrees", ".accept-" + task.id);
  assert.equal(readFileSync(join(target, "notes.local"), "utf8"), "keep me");
  assert.equal(git(target, "branch", "--show-current"), "release");
});

test("submission checks for conflicts against changes accepted after preview", t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const task = cli(root, ["create"], { title: "Edit source", criteria: ["Source is updated."] });
  approveFixture(root, ["approve", task.id]);
  const { worktree } = cli(root, ["start", task.id]);
  const source = join(worktree, "source.txt");
  writeFileSync(source, "task version\n");
  const preview = cli(worktree, ["preview", task.id]);
  writeFileSync(join(root, "source.txt"), "target version\n");
  git(root, "commit", "-am", "fix: edit target independently");
  const targetHead = git(root, "rev-parse", "HEAD");
  const input = { token: preview.token, message: "fix: update source", summary: "Updated", checks: [] };
  const stale = cli(worktree, ["submit", task.id], input, "STALE_SNAPSHOT");
  assert.deepEqual(stale.details, { paths: ["source.txt"], targetChanged: true, target: git(root, "symbolic-ref", "HEAD") });
  const conflict = cli(worktree, ["preview", task.id], undefined, "MERGE_CONFLICT");
  assert.deepEqual(conflict.details, { paths: ["source.txt"], targetHead });
  assert.equal(cli(root, ["show", task.id]).status, "in_progress");
  assert.equal(git(worktree, "rev-parse", "HEAD"), preview.head);
  assert.equal(git(worktree, "diff", "--cached", "--name-only"), "");
  assert.equal(readFileSync(source, "utf8"), "task version\n");
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("mergeRepair respects status and the latest repair boundary in saved history", () => {
  const task = createTask("T-0001", { actor: "user", title: "Repair" });
  task.git = {
    target: "refs/heads/main", branch: "refs/heads/ai-taskboard/T-0001", base: "a".repeat(40),
    submission: { sha: "b".repeat(40), message: "fix: conflict" },
  };
  let review = record(task, "submit", "agent", "review");
  for (let attempt = 0; attempt < 2; attempt++) {
    const running = record(review, "resolve-conflicts", "agent");
    assert.equal(isMergeRepair(running), false);
    review = record(running, "submit", "agent");
    assert.equal(review.history.at(-1)?.to, undefined);
    assert.equal(isMergeRepair(record(review, "resume", "agent", "in_progress")), false);
  }
  const returned = record(review, "request-changes", "reviewer", "in_progress");
  assert.equal(isMergeRepair(returned), false);
  const active = record(returned, "resolve-conflicts", "agent");
  for (const status of ["ready", "in_progress", "blocked"] as const) {
    assert.equal(isMergeRepair({ ...active, status }), true);
  }
  assert.equal(isMergeRepair({ ...active, git: undefined }), false);
  assert.equal(isMergeRepair(record(active, "request-changes", "reviewer")), false);
});

test("executor resumes after repeated review-only submissions and reviewer feedback", t => {
  const root = fixture(t, true);
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), "task\n"));
  const { id } = task;
  const { reviewModeVersion } = cli(root, ["settings"], {
    reviewMode: "reviewer",
    executor: { provider: "codex", model: "executor-model", effort: "high" },
  });
  const compact = () => cli(root, ["list", "--compact"]).tasks.find((card: Task) => card.id === id);
  let current = task;
  for (const attempt of [1, 2]) {
    writeFileSync(join(root, "source.txt"), "target " + attempt + "\n");
    git(root, "commit", "-am", "fix: update target");
    const targetHead = git(root, "rev-parse", "HEAD");
    const approved = cli(root, ["review-approve", id], {
      revision: current.revision, targetHead, reviewModeVersion, summary: "Checked", evidence: ["Read source"],
    });
    const acceptance = { actor: "manager", targetHead, reviewModeVersion, continueRepair: attempt === 2 };
    let queued = cli(root, ["accept", id], { ...acceptance, revision: approved.revision });
    if (attempt === 2) {
      assert.equal(queued.acceptanceRepair.waitingTarget.head, targetHead);
      onBoard(locateBoard(root), store => {
        const saved = store.card(id);
        saved.acceptanceRepair!.waitingTarget!.notBefore = 0;
        store.save(saved);
      });
      queued = cli(root, ["accept", id], { ...acceptance, revision: queued.revision });
    }
    assert.equal(queued.acceptanceRepair.phase, "queued");
    assert.equal(queued.acceptanceRepair.targetHead, targetHead);
    const run = cli(root, ["start", id, "--compact"], {
      revision: queued.revision, resolveConflicts: true, launchDetails: true,
    });
    assert.equal(run.task.status, "review");
    assert.equal(run.task.execution.model, "executor-model");
    assert.throws(() => git(worktree, "merge", "--no-edit", targetHead));
    writeFileSync(join(worktree, "source.txt"), "combined " + attempt + "\n");
    git(worktree, "add", "source.txt");
    git(worktree, "commit", "-m", "fix: combine versions\n\nTask: " + id);
    const preview = cli(root, ["preview", id]);
    current = cli(root, ["submit", id], {
      token: preview.token, message: preview.commitMessage, summary: "Combined", checks: ["Checked source"],
    });
    assert.equal(current.history.at(-1).action, "submit");
    assert.equal(current.history.at(-1).to, undefined);
    assert.equal(compact().reviewApproved, false);
  }
  const reason = "Correct the documentation";
  const returned = cli(root, ["request-changes", id], {
    actor: "reviewer", revision: current.revision, targetHead: git(root, "rev-parse", "HEAD"), reviewModeVersion, reason,
  });
  const card = compact();
  assert.equal(card.status, "in_progress");
  assert.equal(card.reviewReturn, returned.revision);
  assert.equal(card.mergeRepair, undefined);
  const launch = cli(root, ["show", id, "--compact"], { launchDetails: true });
  assert.equal(launch.mergeRepair, undefined);
  const run = cli(root, ["start", id, "--compact"], {
    revision: returned.revision, queuedExecutor: true, launchDetails: true,
  });
  assert.equal(run.worktree, worktree);
  assert.equal(run.task.execution.model, "executor-model");
  assert.equal(run.task.feedback, reason);
  assert.equal(run.task.mergeRepair, undefined);
  writeFileSync(join(worktree, "docs.txt"), "corrected\n");
  const { token } = cli(root, ["preview", id]);
  cli(root, ["submit", id], { token, message: "docs: correct result", summary: "Corrected", checks: ["Read docs"] });
  assert.equal(compact().status, "review");
  assert.equal(compact().reviewApproved, false);
});

test("accept reports conflicts and an agent can reopen and resubmit the task", t => {
  const root = fixture(t, true);
  const base = git(root, "rev-parse", "HEAD");
  const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), "task version\n"));
  const resolve = { revision: task.revision, resolveConflicts: true };
  cli(root, ["start", task.id], resolve, "NO_MERGE_CONFLICT");
  writeFileSync(join(root, "target-only.txt"), "target-only version\n");
  git(root, "add", "target-only.txt");
  git(root, "commit", "-m", "fix: add a separate target file");
  const cleanObjects = git(root, "count-objects", "-v");
  assert.deepEqual(cli(root, ["review", task.id]).merge, { status: "clean" });
  assert.equal(git(root, "count-objects", "-v"), cleanObjects);

  writeFileSync(join(root, "source.txt"), "target version\n");
  git(root, "commit", "-am", "fix: edit target independently");
  const head = git(root, "rev-parse", "HEAD");
  const objects = git(root, "count-objects", "-v");
  const review = cli(root, ["review", task.id], { compact: true });
  assert.equal(review.targetHead, head);
  assert.equal(review.mergeBase, base);
  assert.deepEqual(review.targetOverlaps, ["source.txt"]);
  assert.deepEqual(review.merge, { status: "conflict", paths: ["source.txt"] });
  assert.deepEqual(cli(root, ["review", task.id]).merge, review.merge);
  const [queued] = cli(root, ["review-queue"]);
  assert.deepEqual(queued, {
    id: task.id, title: task.title, revision: task.revision, target: "refs/heads/main", targetHead: head,
    submittedAt: task.history.findLast((event: { action: string }) => event.action === "submit").at,
    summary: task.result.summary, ...review.merge,
  });
  assert.equal(git(root, "count-objects", "-v"), objects);
  git(root, "config", "merge.custom.driver", "exit 1");
  assert.deepEqual(cli(root, ["review", task.id], { compact: true }).merge, { status: "unchecked" });
  git(root, "config", "--unset", "merge.custom.driver");
  const conflict = cli(root, ["accept", task.id], { revision: task.revision }, "MERGE_CONFLICT");
  assert.deepEqual(conflict.details, { paths: ["source.txt"], targetHead: head });
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.equal(cli(root, ["show", task.id]).status, "review");

  const reopened = cli(root, ["start", task.id], resolve);
  assert.equal(reopened.worktree, worktree);
  assert.equal(reopened.task.status, "in_progress");
  assert.equal(cli(root, ["show", task.id, "--compact"], { launchDetails: true }).mergeRepair, true);
  assert.equal(reopened.task.history.at(-1).actor, "agent");
  assert.equal(reopened.targetHead, head);
  assert.equal(git(worktree, "rev-parse", "HEAD"), task.git.submission.sha);
  assert.throws(() => git(worktree, "rebase", reopened.targetHead));
  writeFileSync(join(worktree, "source.txt"), "target version\ntask version\n");
  git(worktree, "add", "source.txt");
  git(worktree, "-c", "core.editor=true", "rebase", "--continue");
  const preview = cli(worktree, ["preview", task.id]);
  const resubmitted = cli(worktree, ["submit", task.id], {
    revision: reopened.task.revision, token: preview.token, message: preview.commitMessage, summary: "Combined", checks: [],
  });
  assert.notEqual(resubmitted.git.submission.sha, task.git.submission.sha);
  assert.equal(resubmitted.status, "review");
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  cli(root, ["accept", task.id], { revision: resubmitted.revision, targetHead: head });
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "target version\ntask version\n");
  assert.deepEqual(cli(root, ["review-queue"]), []);
});

test("accept retries a prepared squash with a staged rename after a hook refusal", t => {
  const root = fixture(t, true);
  const { task } = submitFixture(root, path => {
    const original = join(path, "source.txt");
    writeFileSync(join(path, "renamed.txt"), readFileSync(original));
    rmSync(original);
  });
  cli(root, ["settings"], { integrationMode: "squash" });
  const head = git(root, "rev-parse", "HEAD");
  const hook = join(root, ".git", "hooks", "pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  cli(root, ["accept", task.id], { revision: task.revision }, "GIT_FAILED");
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.match(git(root, "status", "--porcelain=v2", "--renames"), /^2 R\. /m);
  assert.equal(cli(root, ["show", task.id]).status, "review");

  rmSync(hook);
  writeFileSync(join(root, "renamed.txt"), "unsaved follow-up\n");
  cli(root, ["accept", task.id], undefined, "DIRTY_TARGET");
  assert.equal(readFileSync(join(root, "renamed.txt"), "utf8"), "unsaved follow-up\n");
  git(root, "restore", "--", "renamed.txt");
  const done = cli(root, ["accept", task.id]);
  assert.equal(done.status, "done");
  assert.equal(git(root, "rev-parse", "HEAD"), done.git.accepted);
  assert.equal(git(root, "show", "-s", "--format=%P"), head);
  assert.match(git(root, "show", "-s", "--format=%B"), /Task: T-0001$/);
});

test("external acceptance requires the selected commit to integrate the task", t => {
  const root = fixture(t, true);
  const { task } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  git(root, "merge", "--ff-only", task.git.submission.sha);
  git(root, "commit", "--allow-empty", "-m", task.git.submission.message);
  const head = git(root, "rev-parse", "HEAD");
  cli(root, ["accept", task.id], { revision: task.revision, commit: head }, "ACCEPTANCE_MISMATCH");
  assert.equal(cli(root, ["show", task.id]).status, "review");
  assert.equal(git(root, "rev-parse", "HEAD"), head);

  git(root, "reset", "--hard", task.git.base);
  writeFileSync(join(root, "target-only.txt"), "Independent target edit\n");
  git(root, "add", "target-only.txt");
  git(root, "commit", "-m", "test: advance target before the external squash");
  git(root, "merge", "--squash", task.git.submission.sha);
  git(root, "commit", "-m", task.git.submission.message);
  const squash = git(root, "rev-parse", "HEAD");
  const accepted = cli(root, ["accept", task.id], { revision: task.revision, commit: squash });
  assert.equal(accepted.status, "done");
  assert.equal(accepted.git.accepted, squash);
  assert.equal(accepted.acceptedTreeMatchesSubmission, false);
  assert.equal(cli(root, ["show", task.id, "--compact"]).acceptedTreeMatchesSubmission, false);
});

test("accept recovers an interrupted merge even after the target advanced", t => {
  const root = fixture(t, true);
  const { task } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
  const parent = git(root, "rev-parse", "HEAD");
  const submitted = task.git.submission.sha;
  const message = task.git.submission.message;
  const tree = git(root, "merge-tree", "--write-tree", "--no-messages", parent, submitted);
  const pending = join(root, ".tasks", "pending", task.id + ".json");
  writeFileSync(pending, JSON.stringify({
    action: "accept", revision: task.revision, target: "refs/heads/main", parent, submitted, tree, mode: "merge", message,
  }));
  git(root, "merge", "--no-ff", "-m", message, submitted);
  const accepted = git(root, "rev-parse", "HEAD");
  writeFileSync(join(root, "target-only.txt"), "A later target change\n");
  git(root, "add", "target-only.txt");
  git(root, "commit", "-m", "chore: advance target");
  const advanced = git(root, "rev-parse", "HEAD");
  const recovered = cli(root, ["accept", task.id]);
  assert.equal(recovered.status, "done");
  assert.equal(recovered.git.accepted, accepted);
  assert.equal(cli(root, ["show", task.id, "--compact"]).acceptedTreeMatchesSubmission, true);
  assert.equal(git(root, "rev-parse", "HEAD"), advanced);
  assert.ok(!existsSync(pending));
});

test("sweep archives only due tasks and reads gzip and ZIP by their original IDs", t => {
  const root = fixture(t);
  const inputFile = join(root, "attachment.bin");
  const bytes = Buffer.from([0, 1, 2, 128, 255]);
  writeFileSync(inputFile, bytes);
  cli(root, ["init"]);
  const plain = cli(root, ["create"], { title: "Text only" });
  const zipped = cli(root, ["create"], { title: "With attachment" });
  const attached = cli(root, ["attachment", "add", zipped.id], { path: inputFile, revision: zipped.revision });
  const attachment = attached.attachments[0];
  assert.equal(attachment.name, "attachment.bin");
  assert.equal(attachment.bytes, bytes.length);
  assert.equal(cli(root, ["attachment", "read", zipped.id], { file: attachment.file }).base64, bytes.toString("base64"));
  cli(root, ["cancel", plain.id], { reason: "Complete archive fixture" });
  cli(root, ["cancel", zipped.id], { reason: "Complete archive fixture" });
  const active = cli(root, ["create"], { title: "Still active" });
  assert.deepEqual(cli(root, ["archive", "sweep"]).archived, []);
  cli(root, ["settings"], { archiveAfterDays: null });
  assert.deepEqual(cli(root, ["archive", "sweep"]).archived, []);
  cli(root, ["settings"], { archiveAfterDays: 0 });
  assert.deepEqual(cli(root, ["archive", "sweep"]).archived, [plain.id, zipped.id]);
  assert.deepEqual(cli(root, ["list"]).tasks.map((entry: { id: string }) => entry.id), [active.id]);
  assert.deepEqual(cli(root, ["list", "--archived"]).archived.map((entry: { path: string }) => entry.path), [
    "archive/" + plain.id + ".json.gz", "archive/" + zipped.id + ".zip",
  ]);
  assert.equal(cli(root, ["show", plain.id]).title, plain.title);
  assert.equal(cli(root, ["show", zipped.id]).history.at(-1).action, "cancel");
  const archived = cli(root, ["show", zipped.id]);
  assert.equal(cli(root, ["list", "--archived"]).archived.find((entry: { id: string }) => entry.id === zipped.id).updatedAt, archived.updatedAt);
  const gzip = cli(root, ["show", plain.id]);
  const zipPath = join(root, ".tasks", "archive", zipped.id + ".zip");
  const originalZip = readFileSync(zipPath);
  const edited = cli(root, ["update", zipped.id], {
    tags: ["Проверено"], revision: archived.revision, actor: "manager", note: "Classify the task",
  });
  assert.equal(edited.status, "cancelled");
  assert.equal(edited.closedAt, archived.closedAt);
  assert.equal(edited.revision, archived.revision + 1);
  assert.deepEqual(edited.history.slice(0, -1), archived.history);
  assert.equal(edited.history.at(-1).actor, "manager");
  assert.equal(edited.history.at(-1).text, "Classify the task");
  assert.deepEqual(cli(root, ["show", zipped.id]).tags, ["Проверено"]);
  assert.equal(cli(root, ["show", zipped.id]).revision, edited.revision);
  assert.deepEqual(cli(root, ["list", "--archived", "--tag", "проверено"]).archived.map((entry: { id: string }) => entry.id), [zipped.id]);
  assert.equal(cli(root, ["list", "--archived", "--tag", "проверено"]).archived[0].updatedAt, edited.updatedAt);
  cli(root, ["tag", "assign", zipped.id], { tags: [], revision: archived.revision }, "REVISION_CONFLICT");
  cli(root, ["tag", "assign", zipped.id], { tags: [], revision: edited.revision });
  assert.deepEqual(cli(root, ["show", zipped.id]).tags, []);
  assert.deepEqual(cli(root, ["list", "--archived", "--tag", "проверено"]).archived, []);
  cli(root, ["tag", "assign", plain.id], { tags: ["Обычный архив"], revision: gzip.revision });
  assert.deepEqual(cli(root, ["show", plain.id]).tags, ["Обычный архив"]);
  assert.deepEqual(readFileSync(zipPath), originalZip);
  assert.ok(!existsSync(join(root, ".tasks", "tasks", plain.id + ".json")));
  assert.ok(!existsSync(join(root, ".tasks", "attachments", zipped.id)));
  const destination = join(root, "restored.bin");
  assert.equal(cli(root, ["attachment", "read", zipped.id], { file: attachment.file, destination }).path, destination);
  assert.deepEqual(readFileSync(destination), bytes);
  assert.equal(cli(root, ["create"], { title: "Next" }).id, "T-0004");
});

test("manual cancellation archive ignores age and retries individual failures", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { archiveAfterDays: null });
  const archive = () => cli(root, ["archive", "cancelled"]);
  assert.deepEqual(archive(), { count: 0, archived: [], issues: [] });

  const cancel = (title: string) => {
    const task = cli(root, ["create"], { title });
    return cli(root, ["cancel", task.id], { reason: "Archive fixture" });
  };
  const old = cancel("Old cancellation");
  const fresh = cancel("Recent cancellation");
  const retry = cancel("Cancellation with an attachment error");
  const reopened = cancel("Reopened before transfer");
  cli(root, ["return-to-draft", reopened.id], { revision: reopened.revision });
  const oldPath = join(root, ".tasks", "tasks", old.id + ".json");
  const oldCard = JSON.parse(readFileSync(oldPath, "utf8"));
  oldCard.closedAt = "2000-01-01T00:00:00.000Z";
  writeFileSync(oldPath, JSON.stringify(oldCard));

  const retryFolder = join(root, ".tasks", "attachments", retry.id);
  mkdirSync(retryFolder, { recursive: true });
  const unindexed = join(retryFolder, "unindexed.txt");
  writeFileSync(unindexed, "Unexpected file");
  const partial = archive();
  assert.equal(partial.count, 2);
  assert.deepEqual(partial.archived, [old.id, fresh.id]);
  assert.deepEqual(partial.issues, [{
    id: retry.id,
    problem: "A local attachment is missing from the task index.",
  }]);
  assert.equal(cli(root, ["show", reopened.id]).status, "draft");
  assert.equal(cli(root, ["show", old.id]).history.at(-1).action, "cancel");
  assert.equal(readFileSync(unindexed, "utf8"), "Unexpected file");

  rmSync(unindexed);
  assert.deepEqual(archive(), { count: 1, archived: [retry.id], issues: [] });
  assert.deepEqual(archive(), { count: 0, archived: [], issues: [] });
  const snapshot = cli(root, ["list"]);
  assert.deepEqual(snapshot.archived.map((entry: { id: string }) => entry.id), [old.id, fresh.id, retry.id]);
  assert.deepEqual(snapshot.tasks.map((entry: { id: string }) => entry.id), [reopened.id]);
  assert.equal(snapshot.settings.archiveAfterDays, null);
});

test("doctor recovers archive cleanup after an index switch and preserves changed originals", t => {
  const root = fixture(t);
  cli(root, ["init"]);
  cli(root, ["settings"], { archiveAfterDays: 0 });
  const task = cli(root, ["create"], { title: "Recover archive" });
  const inputFile = join(root, "reference.txt");
  const data = "Read me\n";
  writeFileSync(inputFile, data);
  const attached = cli(root, ["attachment", "add", task.id], { path: inputFile });
  const attachment = attached.attachments[0];
  cli(root, ["cancel", task.id], { reason: "Test recovery" });
  const card = join(root, ".tasks", "tasks", task.id + ".json");
  const original = readFileSync(card);
  const folder = join(root, ".tasks", "attachments", task.id);
  assert.deepEqual(cli(root, ["archive", "sweep"]).archived, [task.id]);
  writeFileSync(card, original);
  mkdirSync(folder);
  const local = join(folder, attachment.file);
  writeFileSync(local, "Local edit\n");
  const blocked = cli(root, ["doctor"], { repair: true });
  assert.deepEqual(blocked.cleanedArchives, []);
  assert.ok(blocked.issues.some((issue: { id: string }) => issue.id === task.id));
  assert.equal(readFileSync(local, "utf8"), "Local edit\n");
  assert.ok(existsSync(card));
  writeFileSync(local, data);
  const repaired = cli(root, ["doctor"], { repair: true });
  assert.deepEqual(repaired.cleanedArchives, [task.id]);
  assert.deepEqual(repaired.issues, []);
  assert.ok(!existsSync(card));
  assert.ok(!existsSync(folder));
  assert.equal(cli(root, ["show", task.id]).status, "cancelled");
});


test("card review mode validates owner scope and preserves other cards", async t => {
  const root = fixture(t);
  cli(root, ["init"], { git: false });
  const card: Task = cli(root, ["create"], { title: "Pinned review", criteria: ["One result"] });
  const { id: otherId } = cli(root, ["create"], { title: "Board default" });
  const other: Task = cli(root, ["show", otherId]);
  const authorization = "Set " + card.id + " to reviewer-human";
  const input = { id: card.id, revision: card.revision, mode: "reviewer-human", authorization };
  const errorCode = (reply: ReturnType<typeof setReviewModeFromChat>) => reply.ok ? undefined : reply.error.code;
  assert.equal(errorCode(setReviewModeFromChat(root, "", input)), "USER_DIRECTION_REQUIRED");
  assert.equal(errorCode(setReviewModeFromChat(root, authorization, { ...input, mode: "unknown" })), "INVALID_INPUT");
  assert.equal(errorCode(setReviewModeFromChat(root, authorization, { ...input, id: other.id })), "USER_DIRECTION_REQUIRED");
  const before = cli(root, ["show", card.id]);
  const negative = [
    { message: `What is the review mode of ${card.id}?`, mode: "reviewer-human" },
    { message: `Set ${card.id} to reviewer-human or manager`, mode: "reviewer-human" },
    { message: authorization, mode: "manager" },
    { message: authorization, mode: null },
    { message: `Restore board inheritance for ${card.id}`, mode: "reviewer-human" },
    { message: `Before we decide, consider: ${authorization}`, mode: "reviewer-human", quote: authorization },
    { message: `Не назначай ${card.id} режим «Ревью + человек»`, mode: "reviewer-human" },
  ];
  for (const { message, mode, quote } of negative) {
    const authorization = quote ?? message;
    assert.equal(errorCode(setReviewModeFromChat(root, message, { ...input, mode, authorization })), "USER_DIRECTION_REQUIRED", message);
    const reply = await taskChatActions(root, before, message, () => assert.fail("Unexpected card write"))(
      "task_set_review_mode", { mode, authorization });
    assert.ok(!reply.ok && reply.error.code === "USER_DIRECTION_REQUIRED", message);
  }
  assert.deepEqual(cli(root, ["show", card.id]), before);

  const set = setReviewModeFromChat(root, authorization, input);
  assert.ok(set.ok);
  assert.equal(set.data.effectiveReviewMode, "reviewer-human");
  assert.deepEqual(set.data.history.slice(0, -1), card.history);
  assert.equal(set.data.history.at(-1)?.actor, "user");
  assert.equal(errorCode(setReviewModeFromChat(root, authorization, input)), "REVISION_CONFLICT");

  cli(root, ["settings"], { reviewMode: "human" });
  const cards = cli(root, ["list", "--compact"]).tasks;
  assert.equal(cards.find((task: Task) => task.id === card.id).reviewModeOverride.mode, "reviewer-human");
  assert.equal(cards.find((task: Task) => task.id === other.id).reviewModeOverride, undefined);
  const restore = "Restore board inheritance";
  const restored = await taskChatActions(root, set.data, restore, () => {})("task_set_review_mode", { mode: null, authorization: restore });
  assert.ok(restored.ok);
  assert.deepEqual(restored.data, { id: card.id, revision: set.data.revision + 1, reviewMode: "human", inherited: true });
  assert.deepEqual(cli(root, ["show", other.id]), other);

  const ready = approveFixture(root, ["approve", card.id]);
  cli(root, ["start", card.id], { revision: ready.revision });
  const preview = cli(root, ["preview", card.id]);
  const submission = cli(root, ["submit", card.id], { token: preview.token, noChanges: true, summary: "Result", checks: ["Checked"] });
  const done = cli(root, ["accept", card.id], { revision: submission.revision });
  assert.equal(done.status, "done");
  assert.equal(errorCode(setReviewModeFromChat(root, authorization, { ...input, revision: done.revision })), "INVALID_TRANSITION");

  const ordinary = fixture(t);
  cli(ordinary, ["init"], { boardType: "manual" });
  const personal = cli(ordinary, ["create"], { title: "Personal card", expertTeam: undefined });
  const personalRequest = "Set " + personal.id + " to reviewer-human";
  assert.equal(errorCode(setReviewModeFromChat(ordinary, personalRequest, { ...input, id: personal.id, authorization: personalRequest, revision: personal.revision })), "MANUAL_BOARD");
});

test("reviewer-human requires fresh reviewer approval and desktop acceptance", async t => {
  const root = fixture(t);
  cli(root, ["init"]);
  let settings = cli(root, ["settings"], { reviewMode: "reviewer-human", autoMode: true });
  assert.equal(cli(root, ["settings"]).reviewMode, "reviewer-human");
  const draft = cli(root, ["create"], { title: "External result", criteria: ["Result is checked"] });
  const task = cli(root, ["start", approveFixture(root, ["approve", draft.id]).id]).task;
  const dependent = cli(root, ["create"], { title: "Dependent work", dependencies: [task.id] });
  const submit = () => cli(root, ["submit", task.id], { token: cli(root, ["preview", task.id]).token,
    noChanges: true, summary: "External result", checks: ["Checked"] });
  let submission = submit();
  const input = () => ({ revision: submission.revision, targetHead: null, actor: "user", reviewModeVersion: settings.reviewModeVersion });
  const approve = () => cli(root, ["review-approve", task.id], { ...input(), actor: "reviewer", reviewMode: "reviewer-human",
    summary: "Verified", evidence: ["Checked result"] });
  const review = () => cli(root, ["review", task.id, "--compact"]);
  await assert.rejects(applyDesktopAcceptance(locateBoard(root), task.id, input(), null!, task.title, () => true),
    { code: "HUMAN_ACCEPTANCE_REQUIRED" });
  approve();
  assert.equal(review().awaitingHumanAcceptance, true);
  const compact = cli(root, ["list", "--compact"]).tasks.find((card: Task) => card.id === task.id);
  assert.equal(compact.reviewApproved, true);
  assert.equal(compact.ownerNoticeHistory, undefined);
  assert.equal(cli(root, ["show", task.id]).status, "review");
  assert.deepEqual(cli(root, ["show", dependent.id]).unfinishedDependencies, [task.id]);
  cli(root, ["accept", task.id], { ...input(), userAcceptance: true }, "HUMAN_ACCEPTANCE_REQUIRED", true);
  cli(root, ["accept", task.id], { ...input(), actor: "manager", autoMode: true }, "AUTO_MODE_DISABLED");
  const previous = input();
  cli(root, ["settings"], { reviewMode: "reviewer" });
  cli(root, ["accept", task.id], { ...previous, actor: "manager" }, "REVIEW_REQUIRED");
  settings = cli(root, ["settings"], { reviewMode: "reviewer-human", autoMode: false });
  assert.equal(review().awaitingHumanAcceptance, false);
  cli(root, ["accept", task.id], previous, "REVIEW_MODE_CHANGED", true);
  approve();
  const returned = cli(root, ["request-changes", task.id], { ...input(), reason: "Recheck the result" });
  assert.equal(returned.id, task.id);
  assert.equal(returned.status, "in_progress");
  submission = submit();
  assert.equal(review().awaitingHumanAcceptance, false);
  approve();
  cli(root, ["accept", task.id], input(), "HUMAN_ACCEPTANCE_REQUIRED", true);
  assert.deepEqual(cli(root, ["show", dependent.id]).unfinishedDependencies, [task.id]);
});

for (const recover of [false, true]) test("reviewer-human repeats approval after target movement and conflict repair" + (recover ? " and recovers a saved integration" : ""), t => {
  const root = fixture(t, true);
  const { task: original, worktree } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), "task version\n"));
  let task = original;
  const { reviewModeVersion } = cli(root, ["settings"], { reviewMode: "reviewer-human", autoMode: recover });
  const initial = git(root, "rev-parse", "HEAD");
  const approve = (revision: number, targetHead: string) => cli(root, ["review-approve", task.id], {
    revision, targetHead, reviewModeVersion, summary: "Verified", evidence: ["Checked result"],
  });
  const acceptance = { actor: "user", reviewModeVersion, revision: task.revision,
    targetHead: initial, message: "feat: integrate checked result" };
  const compactReview = () => cli(root, ["list", "--compact"]).tasks.find((card: Task) => card.id === task.id);
  assert.equal(compactReview().ownerAcceptanceReady, undefined);
  approve(task.revision, initial);
  assert.equal(compactReview().ownerAcceptanceReady, true);
  writeFileSync(join(worktree, "source.txt"), "local change after approval\n");
  assert.equal(cli(root, ["review", task.id, "--compact"]).stale, true);
  assert.equal(compactReview().reviewApproved, false);
  assert.equal(compactReview().ownerAcceptanceReady, undefined);
  writeFileSync(join(worktree, "source.txt"), "task version\n");
  assert.equal(compactReview().ownerAcceptanceReady, true);
  cli(root, ["request-changes", task.id], {
    ...acceptance, actor: "reviewer", staleSubmission: true, submitted: task.git!.submission!.sha,
    reason: "Return only if still stale",
  }, "REVIEW_REQUIRED");
  onBoard(locateBoard(root), store => {
    const saved = store.card(task.id);
    store.save({ ...saved, expertTeam: { work: saved.expertTeam?.work } });
  });
  const firstPlan = { phase: "review", revision: task.revision, lead: "qa-engineer", reason: "Review the changed target.", stages: [] };
  cli(root, ["expert-plan", task.id], firstPlan, "INVALID_TRANSITION");
  writeFileSync(join(root, "source.txt"), "target version\n");
  git(root, "commit", "-am", "fix: update target");
  const head = git(root, "rev-parse", "HEAD");
  assert.equal(cli(root, ["review", task.id, "--compact"]).awaitingHumanAcceptance, false);
  cli(root, ["accept", task.id], acceptance, "HUMAN_ACCEPTANCE_REQUIRED", true);
  task = cli(root, ["expert-plan", task.id], firstPlan).parent;
  acceptance.revision = task.revision;
  approve(task.revision, head);
  cli(root, ["accept", task.id], { ...acceptance, targetHead: head, userAcceptance: true }, "HUMAN_ACCEPTANCE_REQUIRED", true);
  const queued = onBoard(locateBoard(root), store => store.save(record({ ...store.card(task.id), acceptanceRepair: {
    phase: "queued", targetHead: head, attempts: 0, message: acceptance.message, reviewModeVersion,
  } }, "acceptance-requested", "user")));
  assert.equal(queued.acceptanceRepair?.phase, "queued");
  cli(root, ["start", task.id], { revision: queued.revision, resolveConflicts: true });
  assert.throws(() => git(worktree, "merge", "--no-edit", head));
  writeFileSync(join(worktree, "source.txt"), "combined\n");
  git(worktree, "add", "source.txt");
  git(worktree, "commit", "-m", "fix: combine versions\n\nTask: " + task.id);
  const preview = cli(root, ["preview", task.id]);
  let repaired = cli(root, ["submit", task.id], { token: preview.token, message: preview.commitMessage,
    summary: "Combined", checks: ["Checked merged source"] });
  assert.equal(repaired.acceptanceRepair.phase, "checking");
  onBoard(locateBoard(root), store => {
    const saved = store.card(task.id);
    store.save({ ...saved, expertTeam: { work: saved.expertTeam?.work } });
  });
  const reviewPlan = { phase: "review", lead: "qa-engineer", reason: "Review the repaired submission.",
    revision: repaired.revision, stages: [{ key: "verify", expertId: "qa-engineer", title: "Verify repair",
      criteria: ["Both edits preserved"], outputs: ["verification"] }] };
  const decision = { revision: repaired.revision, targetHead: head, reviewModeVersion, summary: "Verified", evidence: ["Checked result"] };
  cli(root, ["review-approve", task.id], decision, "EXPERT_PLAN_REQUIRED");
  cli(root, ["expert-plan", task.id], { ...reviewPlan, phase: "work" }, "INVALID_TRANSITION");
  const savedRepair = repaired.acceptanceRepair;
  repaired = cli(root, ["expert-plan", task.id], reviewPlan).parent;
  assert.deepEqual(repaired.acceptanceRepair, savedRepair);
  cli(root, ["expert-plan", task.id], { ...reviewPlan, revision: repaired.revision, reason: "Replace the checking plan" }, "INVALID_TRANSITION");
  const stage = { phase: "review", actor: "reviewer", key: "verify", revision: repaired.revision, targetHead: head };
  cli(root, ["expert-stage", task.id], { ...stage, state: "running" });
  cli(root, ["expert-stage", task.id], { ...stage, state: "done", result: "Checked", outputs: { verification: "Both edits preserved" } });
  const continuation = { revision: repaired.revision, targetHead: head, continueRepair: true };
  cli(root, ["accept", task.id], continuation, "REVIEW_REQUIRED");
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  approve(repaired.revision, head);
  if (recover) {
    const submitted = repaired.git.submission.sha;
    const tree = git(root, "merge-tree", "--write-tree", "--no-messages", head, submitted);
    const message = acceptance.message + "\n\nTask: " + task.id;
    writeFileSync(join(root, ".tasks", "pending", task.id + ".json"), JSON.stringify({
      action: "accept", revision: repaired.revision, target: "refs/heads/main", parent: head, submitted, tree,
      mode: "merge", message, reviewModeVersion,
    }));
    git(root, "merge", "--no-ff", "-m", message, submitted);
    continuation.targetHead = git(root, "rev-parse", "HEAD");
  }
  const accepted = cli(root, ["accept", task.id], continuation);
  const integrated = git(root, "rev-parse", "HEAD");
  assert.equal(git(root, "rev-list", "--first-parent", "--count", head + "..HEAD"), "1");
  assert.equal(accepted.status, "done");
  assert.equal(accepted.git.accepted, integrated);
  cli(root, ["accept", task.id], continuation, "REPAIR_CANCELLED");
  assert.equal(git(root, "rev-parse", "HEAD"), integrated);
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "combined\n");
});

for (const scenario of ["before-write", "prepared-merge", "prepared-squash", "merged", "advanced"]) {
  test("reviewer-human recovers stale pending acceptance: " + scenario, t => {
    const root = fixture(t, true);
    git(root, "config", "core.autocrlf", "false");
    const { task } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
    const { reviewModeVersion } = cli(root, ["settings"], { reviewMode: "reviewer-human" });
    const parent = git(root, "rev-parse", "HEAD");
    const submitted = task.git.submission.sha;
    const tree = git(root, "merge-tree", "--write-tree", "--no-messages", parent, submitted);
    const message = task.git.submission.message;
    const pending = join(root, ".tasks", "pending", task.id + ".json");
    const squash = scenario === "prepared-squash";
    const prepared = squash || scenario === "prepared-merge";
    writeFileSync(pending, JSON.stringify({
      action: "accept", revision: task.revision, target: "refs/heads/main", parent, submitted, tree,
      mode: squash ? "squash" : "merge", message, reviewModeVersion,
      ...(prepared ? { restoreLocalChanges: true } : {}),
    }));
    if (scenario !== "merged") {
      writeFileSync(join(root, "source.txt"), "user staged content\n");
      git(root, "add", "source.txt");
      writeFileSync(join(root, "source.txt"), "user working content\n");
      writeFileSync(join(root, "untracked.txt"), "preserve me\n");
    }
    if (prepared) {
      onBoard(locateBoard(root), store => {
        const local = inspectLocalChanges(root, parent);
        assert.ok(local?.token);
        saveLocalChanges(store, store.card(task.id), root, parent, local.token, false);
      });
      git(root, "merge", ...(squash ? ["--squash"] : ["--no-ff", "--no-commit"]), submitted);
      assert.equal(git(root, "write-tree"), tree);
    }
    if (scenario === "merged") git(root, "merge", "--no-ff", "-m", message, submitted);
    if (scenario === "advanced") git(root, "commit", "--allow-empty", "--only", "-m", "fix: advance independently");
    const head = git(root, "rev-parse", "HEAD");
    cli(root, ["settings"], { reviewMode: "reviewer" });
    const current = cli(root, ["settings"], { reviewMode: "reviewer-human" });
    assert.equal(cli(root, ["review", task.id]).pendingModeChanged, true);
    const recovered = cli(root, ["accept", task.id], { revision: task.revision, cancelPending: true });
    assert.equal(recovered.status, scenario === "merged" ? "done" : "review");
    assert.equal(recovered.localChangesWarning, undefined, JSON.stringify(recovered.localChangesWarning));
    assert.equal(git(root, "rev-parse", "HEAD"), head);
    assert.equal(existsSync(pending), false);
    if (scenario !== "merged") {
      assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "user working content\n");
      assert.equal(git(root, "show", ":source.txt"), "user staged content");
      assert.equal(readFileSync(join(root, "untracked.txt"), "utf8"), "preserve me\n");
      assert.equal(existsSync(join(root, "result.txt")), false);
      const approve = { revision: recovered.revision, targetHead: head, reviewModeVersion: current.reviewModeVersion,
        summary: "Verified again", evidence: ["Result checked"] };
      assert.equal(cli(root, ["review", task.id, "--compact"]).awaitingHumanAcceptance, false);
      cli(root, ["review-approve", task.id], approve);
      assert.equal(cli(root, ["review", task.id, "--compact"]).awaitingHumanAcceptance, true);
    }
  });
}

for (const localEdits of [false, true]) {
  test("reviewer-human recovers prepared merge with clean index" + (localEdits ? " and local edits" : ""), t => {
    const root = fixture(t, true);
    git(root, "config", "core.autocrlf", "false");
    const { task } = submitFixture(root, path => writeFileSync(join(path, "result.txt"), "delivered\n"));
    const { reviewModeVersion } = cli(root, ["settings"], { reviewMode: "reviewer-human" });
    const submitted = task.git.submission.sha;
    writeFileSync(join(root, "result.txt"), "delivered\n");
    git(root, "add", "result.txt");
    git(root, "commit", "-m", "fix: deliver the same content independently");
    const parent = git(root, "rev-parse", "HEAD");
    const tree = git(root, "merge-tree", "--write-tree", "--no-messages", parent, submitted);
    assert.equal(git(root, "rev-parse", "HEAD^{tree}"), tree);
    const pending = join(root, ".tasks", "pending", task.id + ".json");
    const intent = { action: "accept", revision: task.revision, target: "refs/heads/main",
      parent, submitted, tree, mode: "merge", message: task.git.submission.message, reviewModeVersion };
    writeFileSync(pending, JSON.stringify(intent));
    git(root, "merge", "--no-ff", "--no-commit", submitted);
    assert.equal(git(root, "rev-parse", "MERGE_HEAD"), submitted);
    assert.equal(git(root, "rev-parse", "ORIG_HEAD"), parent);
    assert.equal(git(root, "diff", "--cached", "--name-only"), "");
    if (localEdits) {
      writeFileSync(join(root, "source.txt"), "local working content\n");
      writeFileSync(join(root, "untracked.txt"), "preserve me\n");
    }
    const status = git(root, "status", "--porcelain");
    cli(root, ["settings"], { reviewMode: "human" });
    const current = cli(root, ["settings"], { reviewMode: "reviewer-human" });
    const cancel = { revision: task.revision, cancelPending: true };
    if (localEdits) {
      writeFileSync(pending, JSON.stringify({ ...intent, tree: git(root, "rev-parse", "HEAD^1^{tree}") }));
      cli(root, ["accept", task.id], cancel, "GIT_OPERATION_IN_PROGRESS");
      assert.equal(git(root, "rev-parse", "MERGE_HEAD"), submitted);
      assert.ok(existsSync(pending));
      writeFileSync(pending, JSON.stringify(intent));
    }
    const recovered = cli(root, ["accept", task.id], cancel);
    assert.equal(recovered.status, "review");
    assert.equal(git(root, "rev-parse", "HEAD"), parent);
    assert.equal(git(root, "status", "--porcelain"), status);
    assert.equal(readFileSync(join(root, "result.txt"), "utf8"), "delivered\n");
    if (localEdits) {
      assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "local working content\n");
      assert.equal(readFileSync(join(root, "untracked.txt"), "utf8"), "preserve me\n");
    }
    assert.equal(existsSync(join(root, ".git", "MERGE_HEAD")), false);
    assert.equal(existsSync(pending), false);
    assert.equal(cli(root, ["review", task.id, "--compact"]).awaitingHumanAcceptance, false);
    cli(root, ["review-approve", task.id], { revision: recovered.revision, targetHead: parent,
      reviewModeVersion: current.reviewModeVersion, summary: "Verified again", evidence: ["Result checked"] });
    assert.equal(cli(root, ["review", task.id, "--compact"]).awaitingHumanAcceptance, true);
  });
}

test("user acceptance repairs remain review and continue only after checked submission", t => {
  for (const outcome of ["accept", "cancel", "advance", "fail", "return-queued", "return-running"]) {
    const root = fixture(t, true);
    const { task, worktree } = submitFixture(root, path => writeFileSync(join(path, "source.txt"), "task version\n"));
    cli(root, ["settings"], { autoMode: false, reviewMode: "human", executor: { provider: "codex", model: "executor-model", effort: "high" } });
    writeFileSync(join(root, "source.txt"), "target version\n");
    git(root, "commit", "-am", "fix: update target");
    const head = git(root, "rev-parse", "HEAD");
    const input = { actor: "user", revision: task.revision, targetHead: head, message: "fix: integrate checked result" };
    const queued = cli(root, ["accept", task.id], input);
    assert.equal(queued.status, "review"); assert.equal(queued.acceptanceRepair.phase, "queued");
    const repeated = cli(root, ["accept", task.id], { ...input, revision: queued.revision });
    assert.equal(repeated.revision, queued.revision);
    const returnRepair = (current: Task) => {
      writeFileSync(join(worktree, "uncommitted.txt"), "Do not discard");
      const branchHead = git(worktree, "rev-parse", "HEAD");
      const draft = cli(root, ["return-to-draft", task.id], { revision: current.revision });
      assert.equal(draft.status, "draft");
      assert.equal(draft.acceptanceRepair, undefined);
      assert.deepEqual(draft.result, current.result);
      assert.equal(git(worktree, "rev-parse", "HEAD"), branchHead);
      assert.equal(readFileSync(join(worktree, "uncommitted.txt"), "utf8"), "Do not discard");
      cli(root, ["accept", task.id], { ...input, continueRepair: true, revision: draft.revision }, "REPAIR_CANCELLED");
      assert.equal(git(root, "rev-parse", "HEAD"), head);
    };
    if (outcome === "return-queued") { returnRepair(queued); continue; }
    const run = cli(root, ["start", task.id, "--compact"], { revision: queued.revision, resolveConflicts: true, launchDetails: true });
    assert.equal(run.worktree, worktree); assert.equal(run.task.status, "review");
    assert.equal(run.task.execution.model, "executor-model");
    const running = cli(root, ["show", task.id]);
    if (outcome === "return-running") { returnRepair(running); continue; }
    cli(root, ["start", task.id], { revision: running.revision, resolveConflicts: true }, "REPAIR_UNFINISHED");
    if (outcome === "fail") {
      const failed = cli(root, ["block", task.id], { reason: "Required check failed", condition: "Fix check" });
      assert.equal(failed.status, "review");
      assert.equal(cli(root, ["show", task.id]).acceptanceRepair.phase, "failed");
      assert.ok(cli(root, ["manager-inbox"]).some((item: any) => item.kind === "question"));
      continue;
    }
    assert.throws(() => git(worktree, "merge", "--no-edit", head));
    writeFileSync(join(worktree, "source.txt"), "combined\n");
    git(worktree, "add", "source.txt"); git(worktree, "commit", "-m", "fix: combine versions\n\nTask: " + task.id);
    const preview = cli(root, ["preview", task.id]);
    const submit = { token: preview.token, message: preview.commitMessage, summary: "Combined", checks: ["Required checks passed"] };
    cli(root, ["submit", task.id], { ...submit, limitations: ["Failed test"] }, "CHECKS_REQUIRED");
    const checked = cli(root, ["submit", task.id], submit);
    const current = cli(root, ["show", task.id]);
    assert.equal(current.status, "review"); assert.equal(current.acceptanceRepair.phase, "checking");
    if (outcome === "cancel") {
      const cancelled = cli(root, ["accept", task.id], { actor: "user", revision: checked.revision, cancelRepair: true });
      cli(root, ["accept", task.id], { actor: "user", revision: cancelled.revision, continueRepair: true, targetHead: head }, "REPAIR_CANCELLED");
      assert.equal(cli(root, ["show", task.id]).status, "review");
    } else if (outcome === "advance") {
      writeFileSync(join(root, "other.txt"), "new target\n");
      git(root, "add", "other.txt");
      git(root, "commit", "-m", "fix: advance target");
      const targetHead = git(root, "rev-parse", "HEAD");
      const continuation = { actor: "user", continueRepair: true, targetHead };
      const waiting = cli(root, ["accept", task.id], { ...continuation, revision: checked.revision });
      assert.equal(waiting.status, "review");
      assert.equal(waiting.acceptanceRepair.waitingTarget.head, targetHead);
      onBoard(locateBoard(root), store => {
        const saved = store.card(task.id);
        saved.acceptanceRepair!.waitingTarget!.notBefore = 0;
        store.save(saved);
      });
      const next = cli(root, ["accept", task.id], { ...continuation, revision: waiting.revision });
      assert.equal(next.status, "review");
      assert.equal(next.acceptanceRepair.phase, "checking");
      assert.equal(next.acceptanceRepair.targetHead, targetHead);
      assert.equal(next.acceptanceRepair.attempts, 0);
      const accepted = cli(root, ["accept", task.id], { ...continuation, revision: next.revision });
      assert.equal(accepted.status, "done");
    } else {
      const accepted = cli(root, ["accept", task.id], { actor: "user", revision: checked.revision, continueRepair: true, targetHead: head });
      assert.equal(accepted.status, "done"); assert.equal(accepted.acceptanceRepair, undefined);
      assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "combined\n");
    }
  }
});

test("recurring child work deduplicates local and external occurrences and recovers creation", async t => {
  const root = fixture(t); cli(root, ["init"]);
  const p = cli(root, ["create"], { title: "Local and issue checks", criteria: ["Inspect sources"], schedule: { everyMinutes: 5 }, workingDirectory: root });
  let parent = approveFixture(root, ["approve", p.id], { revision: p.revision });
  const parentPath = join(root, ".tasks", "tasks", p.id + ".json");
  const due = JSON.parse(readFileSync(parentPath, "utf8")); due.schedule.nextAt = "2020-01-01T00:00:00Z";
  writeFileSync(parentPath, JSON.stringify(due));
  cli(root, ["start", p.id], { revision: parent.revision });
  const localResult = join(root, "check-result.json");
  writeFileSync(localResult, JSON.stringify({ check: "local:check:file:event1", error: "Local check found a failure" }));
  const finding = JSON.parse(readFileSync(localResult, "utf8"));
  const scope = { title: "Repair finding", description: "Fix the observed problem", criteria: ["Check succeeds"], basis: finding.error, key: finding.check };
  for (const tags of [undefined, [], [" "]]) {
    cli(root, ["spawn-child", p.id], { ...scope, tags }, "TASK_TAGS_REQUIRED");
  }
  assert.equal(cli(root, ["list"]).tasks.length, 1);
  const tagged = { ...scope, tags: ["Diagnostics", "diagnostics"] };
  cli(root, ["spawn-child", p.id], tagged, "EXPERT_PLAN_REQUIRED");
  const brief = plannedFields(tagged);
  cli(root, ["spawn-child", p.id], { ...brief, criteria: [] }, "INVALID_INPUT");
  const first = cli(root, ["spawn-child", p.id], brief);
  assert.deepEqual(first.tags, ["Diagnostics"]);
  assert.deepEqual(cli(root, ["list"]).tags.map((tag: { name: string }) => tag.name), ["Diagnostics"]);
  assert.equal(first.status, "ready"); assert.equal(first.launchRequested, true);
  assert.equal(first.origin.parent, p.id); assert.deepEqual(first.dependencies, undefined);
  const repeat = cli(root, ["spawn-child", p.id], brief); assert.equal(repeat.id, first.id);
  // A saved card with an interrupted index write must be recovered, not duplicated.
  const indexPath = join(root, ".tasks", "board.json");
  const index = JSON.parse(readFileSync(indexPath, "utf8")); delete index.tasks[first.id];
  writeFileSync(indexPath, JSON.stringify(index));
  assert.equal(cli(root, ["spawn-child", p.id], brief).id, first.id);
  assert.ok(cli(root, ["list"]).tasks.some((task: any) => task.id === first.id));
  const beforeReadFailure = cli(root, ["list"]).tasks.length;
  assert.throws(() => JSON.parse("temporarily unavailable"));
  assert.equal(cli(root, ["list"]).tasks.length, beforeReadFailure);
  const issue = JSON.parse('{"repository":"org/repo","number":42,"title":"Repair an Issue"}');
  const external = { ...brief, key: "issue:" + issue.repository + ":" + issue.number, basis: issue.title };
  const replies = await Promise.all(Array.from({ length: 3 }, () => new Promise<any>((resolve, reject) => {
    const child = spawn(process.execPath, commandArgs(root, ["spawn-child", p.id], external), { env, windowsHide: true });
    let output = ""; child.stdout.on("data", data => output += data); child.on("error", reject);
    child.on("close", code => { try { assert.equal(code, 0, output); resolve(JSON.parse(output).data); } catch (error) { reject(error); } });
    child.stdin.end(JSON.stringify(external));
  })));
  assert.equal(new Set(replies.map(reply => reply.id)).size, 1);
  assert.notEqual(replies[0].id, first.id);
  const next = cli(root, ["spawn-child", p.id], { ...brief, key: "local:check:file:event2" }); assert.notEqual(next.id, first.id);
  cli(root, ["spawn-child", p.id], { ...brief, key: "bad", dependencies: [p.id] }, "INVALID_INPUT");
  const intermediate = cli(root, ["create"], { title: "Wait for parent", criteria: ["Ready"], dependencies: [p.id] });
  cli(root, ["spawn-child", p.id], { ...brief, key: "transitive", dependencies: [intermediate.id] }, "INVALID_INPUT");
  const match = cli(root, ["spawn-child", p.id], { ...brief, tags: undefined, key: "semantic", existingId: first.id });
  assert.equal(match.id, first.id);
  assert.equal(cli(root, ["spawn-child", p.id], { ...brief, tags: undefined, key: "semantic" }).id, first.id);
  const compactChild = cli(root, ["list", "--compact"]).tasks.find((task: any) => task.id === first.id);
  assert.equal(compactChild.origin.key, brief.key); assert.equal(compactChild.launchRequested, true);
  const firstPath = join(root, ".tasks", "tasks", first.id + ".json");
  const finished = JSON.parse(readFileSync(firstPath, "utf8")); finished.status = "done"; finished.closedAt = "2020-01-01T00:00:00Z";
  writeFileSync(firstPath, JSON.stringify(finished));
  assert.equal(cli(root, ["spawn-child", p.id], brief).id, first.id);
  cli(root, ["settings"], { archiveAfterDays: 0 }); cli(root, ["archive", "sweep"]);
  assert.equal(cli(root, ["spawn-child", p.id], brief).id, first.id);
  const linkedParent = cli(root, ["show", p.id]);
  assert.equal(linkedParent.childWork[0].id, first.id);
  assert.equal(linkedParent.childWork[0].basis, brief.basis);
  const ordinary = cli(root, ["create"], { title: "Ordinary", criteria: ["Done"], workingDirectory: root });
  const approved = approveFixture(root, ["approve", ordinary.id], { revision: ordinary.revision });
  cli(root, ["start", ordinary.id], { revision: approved.revision });
  cli(root, ["spawn-child", ordinary.id], brief, "INVALID_TRANSITION");
  parent = cli(root, ["show", p.id]);
  const parentFile = JSON.parse(readFileSync(parentPath, "utf8")); parentFile.schedule.paused = true;
  writeFileSync(parentPath, JSON.stringify(parentFile));
  cli(root, ["progress", p.id], { summary: "Checked sources", nextStep: "Repeat checks", revision: parent.revision });
  const completed = cli(root, ["show", p.id]); assert.equal(completed.status, "ready"); assert.ok(completed.schedule.nextAt); assert.equal(completed.schedule.paused, true);
  cli(root, ["spawn-child", p.id], brief, "INVALID_TRANSITION");
});

test("recurring children use independent Git worktrees and ordinary review modes", t => {
  const root = fixture(t, true); cli(root, ["init"]);
  const created = cli(root, ["create"], { title: "Inspect local results", criteria: ["Record pass"], schedule: { everyMinutes: 5 }, workingDirectory: root });
  const approved = approveFixture(root, ["approve", created.id], { revision: created.revision });
  const parentPath = join(root, ".tasks", "tasks", created.id + ".json");
  const saved = JSON.parse(readFileSync(parentPath, "utf8")); saved.schedule.nextAt = "2020-01-01T00:00:00Z";
  writeFileSync(parentPath, JSON.stringify(saved)); cli(root, ["start", created.id], { revision: approved.revision });
  const directories = new Set<string>();
  for (const mode of ["human", "reviewer"]) {
    cli(root, ["settings"], { reviewMode: mode, autoMode: false });
    const child = cli(root, ["spawn-child", created.id], plannedDraft({ tags: ["Diagnostics"], key: mode, basis: "Local finding " + mode, title: "Repair " + mode, description: "Fix local finding", criteria: ["Finding resolved"] }));
    const started = cli(root, ["start", child.id], { revision: child.revision });
    assert.ok(started.worktree); assert.notEqual(started.worktree, root); directories.add(started.worktree);
    const current = cli(root, ["show", child.id]);
    const repeat = cli(root, ["start", child.id], { revision: current.revision });
    assert.equal(repeat.worktree, started.worktree);
    const preview = cli(root, ["preview", child.id, "--compact"]);
    const submitted = cli(root, ["submit", child.id, "--compact"], { token: preview.token, noChanges: true, summary: "Verified existing fix", checks: ["Local finding resolved"] });
    assert.equal(submitted.status, "review");
    const detail = cli(root, ["show", child.id]); assert.equal(detail.origin.parent, created.id);
    if (mode === "human") cli(root, ["accept", child.id], { revision: submitted.revision, actor: "manager", reviewMode: "human", targetHead: git(root, "rev-parse", "HEAD") }, "AUTO_REVIEW_DISABLED");
  }
  assert.equal(directories.size, 2);
  assert.equal(cli(root, ["show", created.id]).status, "in_progress");
});


test("canonical journal survives cancellation, worktree cleanup, archival and physical card deletion", async t => {
  const root = fixture(t, true);
  cli(root, ["init"]);
  const card = cli(root, ["create"], { title: "Preserve interrupted journal", criteria: ["History survives"] });
  approveFixture(root, ["approve", card.id]);
  const { worktree } = cli(root, ["start", card.id]);
  const { boardWorklog } = await import("../src/desktop/board-worklog.ts");
  const log = boardWorklog(worktree, "executor", card.id);
  log.start("interrupted", "before-cancel");
  log.fact("edit", "fileChange: completed; final report not submitted");
  log.finish();
  const read = () => worklogText(root);
  assert.deepEqual(cli(root, ["worklog-migrate"]), { complete: true, issues: [], sources: [], months: [] });
  const before = read();
  assert.match(before, /fileChange: completed/);
  assert.equal(existsSync(join(worktree, ".dev-diary")), false);
  const journal = join(root, ".tasks", "worklog");
  const heldJournal = join(root, ".tasks", "held-journal");
  renameSync(journal, heldJournal); writeFileSync(journal, "blocked storage");
  cli(root, ["cancel", card.id], { reason: "Test storage failure" }, "INVALID_STORAGE_PATH");
  assert.equal(cli(root, ["show", card.id]).status, "in_progress");
  assert.equal(existsSync(worktree), true);
  rmSync(journal); renameSync(heldJournal, journal);
  cli(root, ["cancel", card.id], { reason: "Test interruption before final report" });
  assert.equal(existsSync(worktree), false);
  assert.ok(read().includes(before.trim()));
  const afterCancel = read();
  cli(root, ["maintain"]); cli(root, ["maintain"]);
  assert.equal(read(), afterCancel, "a retained cancelled branch with no worktree adds no cleanup audit");
  cli(root, ["settings"], { archiveAfterDays: 0 });
  cli(root, ["archive", "sweep"]);
  assert.equal(existsSync(join(root, ".tasks", "tasks", card.id + ".json")), false);
  const indexPath = join(root, ".tasks", "board.json");
  const index = JSON.parse(readFileSync(indexPath, "utf8"));
  const archive = join(root, ".tasks", index.archive[card.id].path);
  rmSync(archive); delete index.archive[card.id]; writeFileSync(indexPath, JSON.stringify(index));
  const afterDelete = boardWorklog(root, "reviewer", card.id);
  afterDelete.start("reviewer", "deleted-card"); afterDelete.fact("review", "card absent; earlier operations remain available");
  assert.match(read(), /fileChange: completed/);
  assert.match(read(), /card absent/);
});
