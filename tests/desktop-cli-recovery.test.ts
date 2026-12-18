import assert from "node:assert/strict";
import childProcess from "node:child_process";
import type { SpawnOptions } from "node:child_process";
import fs, { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import timers, { setTimeout as wait } from "node:timers/promises";
import { after, test } from "node:test";
import type { Task } from "../src/cli/model.ts";
import { archiveCancelled, archiveDiagnostics, captureArchivedCard, createWithAttachments, readTask, saveArchivedUsage } from "../src/cli/archive.ts";
import { initializeBoard, locateBoard, onBoard } from "../src/cli/storage.ts";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { emptyTokenCounts, maxTokenUsageBatch, recordTokenUsage } from "../src/cli/token-usage.ts";
import { callCli } from "../src/desktop/cli.ts";
import { ApplicationUsage } from "../src/desktop/application-usage.ts";
import { TokenUsageQueue } from "../src/desktop/token-usage-queue.ts";
import { plannedDraft } from "./fixtures/planned-draft.ts";

const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync(tmpdir());
after(() => {
  if (previousCeiling === undefined) {
    delete process.env.GIT_CEILING_DIRECTORIES;
  } else {
    process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
  }
});

const nativeSpawn = childProcess.spawn;
const unknownSpawn = () => Object.assign(new Error("spawn UNKNOWN private-path"), {
  code: "UNKNOWN", errno: -4094, syscall: "spawn",
});

async function successful<T = unknown>(board: string, args: string[], input?: unknown): Promise<T> {
  const result = await callCli<T>(board, args, input);
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}

async function until(predicate: () => boolean, timeoutMs = 25_000) {
  const deadline = performance.now() + timeoutMs;
  do {
    if (predicate()) return;
    await wait(25);
  } while (performance.now() < deadline);
  assert.fail("Timed out waiting for token usage recovery");
}

test("CLI reports synchronous UNKNOWN and asynchronous launch failure, and maintenance can try again", async t => {
  const board = mkdtempSync(join(tmpdir(), "taskboard-cli-recovery-"));
  t.after(() => rmSync(board, { recursive: true }));
  childProcess.execFileSync("git", ["init", "--quiet"], { cwd: board });
  await successful(board, ["init"]);
  let failures = 0;
  const mock = t.mock.method(childProcess, "spawn", (file: string, args: string[], options: SpawnOptions) => {
    if (!args.includes("maintenance")) return nativeSpawn(file, args, options);
    failures++;
    if (failures === 1) throw unknownSpawn();
    if (failures === 2) return nativeSpawn(join(board, "missing-executable"), args, options);
    return nativeSpawn(file, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const sync = await callCli(board, ["maintenance"]);
  assert.ok(!sync.ok);
  assert.equal(sync.error.code, "CLI_UNAVAILABLE");
  assert.deepEqual(sync.error.details, {
    operation: "maintenance", phase: "spawn", platform: process.platform,
    runtime: "source", code: "UNKNOWN", errno: -4094, syscall: "spawn",
  });
  assert.doesNotMatch(JSON.stringify(sync), /private-path/);
  const async = await callCli(board, ["maintenance"]);
  assert.ok(!async.ok);
  assert.equal(async.error.code, "CLI_UNAVAILABLE");
  assert.match(JSON.stringify(async.error.details), /"phase":"error".*"code":"ENOENT"/);
  assert.doesNotMatch(JSON.stringify(async), /missing-executable/);
  await successful(board, ["maintenance"]);
  assert.equal(failures, 3);
});

test("missing CLI import reports the filename without disclosing paths or replaying a write", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-import-"));
  t.after(() => rmSync(scratch, { recursive: true }));
  const entry = join(scratch, "private-entry.mjs");
  writeFileSync(entry, 'import "./legacy-draft-discussion.ts";');
  const launch = t.mock.method(childProcess, "spawn", () =>
    nativeSpawn(process.execPath, [entry], { windowsHide: true, stdio: "pipe" }));
  syncBuiltinESMExports();
  t.after(() => {
    launch.mock.restore();
    syncBuiltinESMExports();
  });
  const reply = await callCli(scratch, ["create"]);
  assert.equal(launch.mock.callCount(), 1);
  assert.ok(!reply.ok);
  assert.equal(reply.error.code, "CLI_UNAVAILABLE");
  assert.match(reply.error.message, /ERR_MODULE_NOT_FOUND.*legacy-draft-discussion\.ts/);
  assert.doesNotMatch(JSON.stringify(reply), /taskboard-import-|private-entry/);
});

test("CLI handles EMFILE and ENFILE from a child without stdio", async t => {
  const mock = t.mock.method(childProcess, "spawn", () => {
    const child = new childProcess.ChildProcess();
    const code = mock.mock.callCount() === 0 ? "EMFILE" : "ENFILE";
    assert.equal(child.stdin, undefined);
    assert.equal(child.stdout, undefined);
    assert.equal(child.stderr, undefined);
    process.nextTick(() => {
      child.emit("error", Object.assign(new Error("spawn " + code), { code, syscall: "spawn" }));
      child.emit("close", -1, null);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  for (const code of ["EMFILE", "ENFILE"]) {
    const result = await callCli(process.cwd(), ["token-usage", "T-0001"], {});
    assert.ok(!result.ok);
    assert.equal(result.error.code, "CLI_UNAVAILABLE");
    assert.deepEqual(result.error.details, {
      operation: "token-usage", phase: "error", platform: process.platform,
      runtime: "source", code, errno: undefined, syscall: "spawn",
    });
  }
  assert.equal(mock.mock.callCount(), 2);
});

test("a compact list returns a complete reply while its process is still closing", async t => {
  const child = new childProcess.ChildProcess();
  const stdout = new PassThrough();
  child.stdout = stdout;
  const mock = t.mock.method(childProcess, "spawn", () => child);
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  let settled = false;
  const reply = callCli(process.cwd(), ["list", "--compact"]).then(result => {
    settled = true;
    return result;
  });
  try {
    stdout.write('{"ok":true,"data":');
    await wait(0);
    assert.equal(settled, false);
    stdout.write('{"cards":[]}}\n');
    await wait(0);
    assert.equal(settled, true);
    assert.deepEqual(await reply, { ok: true, data: { cards: [] } });
  } finally {
    child.emit("close", 0, null);
    stdout.end();
  }
});

test("CLI still checks process closure for a malformed compact reply and for mutations", async t => {
  let child: childProcess.ChildProcess;
  let stdout: PassThrough;
  const mock = t.mock.method(childProcess, "spawn", () => {
    child = new childProcess.ChildProcess();
    stdout = new PassThrough();
    child.stdout = stdout;
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  const valid = { ok: true, data: { cards: [] } };
  const cases = [
    { args: ["list", "--compact"], line: '{"ok":true,}\n', expected: undefined },
    { args: ["list", "--compact"], line: JSON.stringify(valid), expected: valid },
    { args: ["init", "--compact"], line: JSON.stringify(valid) + "\n", expected: valid },
  ];
  for (const { args, line, expected } of cases) {
    let settled = false;
    const reply = callCli(process.cwd(), args).then(result => {
      settled = true;
      return result;
    });
    try {
      stdout!.write(line);
      await wait(0);
      assert.equal(settled, false);
    } finally {
      child!.emit("close", expected ? 0 : 1, null);
      stdout!.end();
    }
    const result = await reply;
    if (expected) {
      assert.deepEqual(result, expected);
    } else {
      assert.ok(!result.ok);
      assert.equal(result.error.code, "CLI_UNAVAILABLE");
    }
  }
});

test("task token usage survives temporary failures writing and removing its journal", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-token-journal-"));
  t.after(() => rmSync(scratch, { recursive: true }));
  const board = join(scratch, "board");
  mkdirSync(board);
  childProcess.execFileSync("git", ["init", "--quiet"], { cwd: board, windowsHide: true });
  await successful(board, ["init"]);
  const task = await successful<Task>(board, ["create"], plannedDraft({ title: "Report" }));
  const profile = join(scratch, "profile");
  const pending = join(profile, "pending-token-usage");
  const report = {
    id: "journal-retry", sequence: 1, records: [
      { ...emptyTokenCounts(), totalTokens: 17, threadId: "thread", turnId: "turn", model: "model", incomplete: true },
    ],
  };
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  let writes = 0;
  let removals = 0;
  const mock = t.mock.method(fs, "renameSync", (source: string, target: string) => {
    if (target.startsWith(pending) && ++writes === 1) {
      throw Object.assign(new Error("Temporary journal failure"), { code: "ENOSPC" });
    }
    rename(source, target);
  });
  const cleanup = t.mock.method(fs, "unlinkSync", (path: string) => {
    if (path.startsWith(pending) && path.endsWith(".json") && ++removals === 1) {
      throw Object.assign(new Error("Temporary removal failure"), { code: "EBUSY" });
    }
    unlink(path);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    cleanup.mock.restore();
    syncBuiltinESMExports();
  });
  let saved = 0;
  const queue = new TokenUsageQueue(profile, [25], undefined, undefined, () => saved++);
  const accepted = queue.enqueue(board, task.id, report);
  assert.equal(writes, 1);
  await accepted;
  assert.equal(writes, 2);
  assert.equal(saved, 0, "the journal accepts the report before the CLI delivers it");
  const [file] = readdirSync(pending);
  assert.deepEqual(JSON.parse(readFileSync(join(pending, file), "utf8")).report, report);
  await until(() => saved === 1);
  await until(() => readdirSync(pending).length === 0);
  assert.equal(removals, 2);
  assert.equal(saved, 1);
  assert.deepEqual(readdirSync(pending), []);
  const card = await successful<Task>(board, ["show", task.id]);
  assert.equal(card.tokenUsage?.reports.length, 1);
  assert.equal(card.tokenUsage?.byModel[0].totalTokens, 17);
});

test("delivered task usage stops retrying a locked journal until restart", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-token-locked-journal-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const board = join(scratch, "board");
  mkdirSync(board);
  childProcess.execFileSync("git", ["init", "--quiet"], { cwd: board, windowsHide: true });
  await successful(board, ["init"]);
  const task = await successful<Task>(board, ["create"], plannedDraft({ title: "Locked report" }));
  const profile = join(scratch, "profile");
  const pending = join(profile, "pending-token-usage");
  const report = {
    id: "journal-locked",
    sequence: 1,
    records: [
      { ...emptyTokenCounts(), totalTokens: 17, threadId: "thread", turnId: "turn", model: "model", incomplete: true },
    ],
  };
  const unlink = fs.unlinkSync;
  let blocked = true;
  let removals = 0;
  const cleanup = t.mock.method(fs, "unlinkSync", (path: string) => {
    if (blocked && path.startsWith(pending) && path.endsWith(".json")) {
      removals++;
      throw Object.assign(new Error("Persistent removal failure"), { code: "EBUSY" });
    }
    unlink(path);
  });
  syncBuiltinESMExports();
  t.after(() => {
    cleanup.mock.restore();
    syncBuiltinESMExports();
  });
  let saved = 0;
  const queue = new TokenUsageQueue(profile, [10, 20], undefined, undefined, () => saved++);
  await queue.enqueue(board, task.id, report);
  await until(() => saved === 1);
  assert.equal(readdirSync(pending).length, 1);
  await until(() => removals === 3);
  await wait(50);
  assert.equal(removals, 3);
  assert.equal(saved, 1);
  const before = await successful<Task>(board, ["show", task.id]);
  assert.equal(before.tokenUsage?.reports.length, 1);
  assert.equal(before.tokenUsage?.byModel[0].totalTokens, 17);
  assert.equal(readdirSync(pending).length, 1);

  blocked = false;
  const delivered: boolean[] = [];
  const restored = new TokenUsageQueue(profile, [], undefined, undefined, (_project, changed) => delivered.push(changed));
  restored.restore();
  await until(() => readdirSync(pending).length === 0);
  const after = await successful<Task>(board, ["show", task.id]);
  assert.equal(after.tokenUsage?.reports.length, 1);
  assert.equal(after.tokenUsage?.byModel[0].totalTokens, 17);
  assert.deepEqual(delivered, [false]);
});

test("queued duplicates reuse current totals across open and closed boards", async t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-usage-replay-"));
  t.after(() => rmSync(root, { recursive: true }));
  const profile = join(root, "profile");
  const journal = join(profile, "pending-token-usage");
  mkdirSync(journal, { recursive: true });
  const boards = ["open", "open-archive", "closed", "closed-archive"].map(name => {
    const project = join(root, name);
    mkdirSync(project);
    const task = initializeBoard(locateBoard(project, true), store => {
      const card = store.create(createTask(store.allocateId(), { actor: "user", title: name }));
      if (name.endsWith("-archive")) {
        store.save(changeTask(card, "cancel", { reason: "Fixture" }));
        assert.deepEqual(archiveCancelled(store).archived, [card.id]);
      }
      return card.id;
    });
    return { project, task };
  });
  const open = boards.slice(0, 2).map(board => board.project);
  const report = (sequence: number) => ({
    id: "sample",
    sequence,
    records: [{
      ...emptyTokenCounts(), totalTokens: 15 + sequence, threadId: "thread", turnId: "turn",
      model: "fixture", incomplete: true,
    }],
  });
  const spawn = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  const count = (command: string) => spawn.mock.calls.filter(call => {
    const args = call.arguments[1];
    return Array.isArray(args) && args.includes(command);
  }).length;
  const deliver = async ({ project, task }: typeof boards[number], sequence: number, restore = false) => {
    const usage = new ApplicationUsage(profile);
    const ready = Promise.withResolvers<void>();
    const queue = new TokenUsageQueue(profile, [], undefined, undefined, (path, changed) => {
      ready.resolve(usage.refresh(path, open.includes(path) ? null : undefined, changed ? true : "if-stale"));
    });
    if (restore) {
      queue.restore();
    } else {
      await queue.enqueue(project, task, report(sequence));
    }
    await ready.promise;
    assert.deepEqual(readdirSync(journal), []);
  };
  const checkTotals = (expected: number[]) => {
    const summary = new ApplicationUsage(profile).summary(open);
    assert.equal(summary.total, expected.reduce((sum, value) => sum + value, 0));
    for (const [index, board] of boards.entries()) {
      const entry = summary.projects.find(item => item.path === board.project);
      assert.equal(entry?.open, open.includes(board.project));
      assert.equal(entry?.total, expected[index]);
    }
  };
  for (const board of boards) {
    await deliver(board, 2);
  }
  checkTotals([17, 17, 17, 17]);
  assert.equal(count("project-usage"), 4);
  spawn.mock.resetCalls();
  const durations = [];
  for (const sequence of [2, 1, 2]) {
    for (const board of boards) {
      const start = performance.now();
      await deliver(board, sequence);
      durations.push(Math.round(performance.now() - start));
    }
    checkTotals([17, 17, 17, 17]);
  }
  t.diagnostic(JSON.stringify({ durations, writes: count("token-usage"), scans: count("project-usage") }));
  assert.equal(count("token-usage"), 12);
  assert.equal(count("project-usage"), 0);

  await deliver(boards[1], 3);
  checkTotals([17, 18, 17, 17]);
  assert.equal(count("project-usage"), 1);
  // Simulate a committed write whose receipt never reached the queue.
  const { project, task } = boards[2];
  writeFileSync(join(journal, "lost.json"), JSON.stringify({ project, task, report: report(4) }));
  await successful(project, ["token-usage", task, "--compact"], report(4));
  await deliver(boards[2], 4, true);
  checkTotals([17, 18, 19, 17]);
  assert.equal(count("project-usage"), 2);

  rmSync(join(profile, "application-usage.json"));
  const archived = boards[3];
  writeFileSync(join(journal, "lost.json"), JSON.stringify({ ...archived, report: report(5) }));
  await successful(archived.project, ["token-usage", archived.task, "--compact"], report(5));
  await deliver(archived, 5, true);
  const recovered = new ApplicationUsage(profile).summary(open);
  assert.equal(recovered.projects.length, 1);
  assert.equal(recovered.projects[0].path, archived.project);
  assert.equal(recovered.total, 20);
  assert.equal(count("project-usage"), 3);
});

test("deferred usage survives archiving, duplicate delivery, failed publication and reopening", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-archived-usage-"));
  t.after(() => {
    rmSync(scratch, { recursive: true });
    assert.equal(fs.existsSync(scratch), false);
  });
  const project = join(scratch, "project");
  const profile = join(scratch, "profile");
  const journal = join(profile, "pending-token-usage");
  mkdirSync(project);
  mkdirSync(journal, { recursive: true });
  const attachment = join(project, "sample.txt");
  writeFileSync(attachment, "preserved");
  const location = locateBoard(project, true);
  const queueSnapshot = (task: string, sequence: number) => {
    const id = sequence <= 5 ? "early" : "late";
    const report = {
      id,
      sequence,
      records: [{
        ...emptyTokenCounts(),
        totalTokens: sequence * 10,
        threadId: "thread",
        turnId: id,
        model: "model",
        incomplete: true,
      }],
    };
    writeFileSync(join(journal, `t-${sequence}.json`), JSON.stringify({ project, task, report }));
    return report;
  };
  const { id, revision, history } = initializeBoard(location, store => {
    const task = createWithAttachments(store, createTask(store.allocateId(), { actor: "user", title: "Archive" }), [{ path: attachment }]);
    for (const sequence of [1, 2, 3, 4, 5]) {
      queueSnapshot(task.id, sequence);
    }
    const closed = store.save(changeTask(task, "cancel", { reason: "Fixture" }));
    assert.deepEqual(archiveCancelled(store).archived, [task.id]);
    return closed;
  });
  const archive = join(location.directory, "archive", id + ".zip");
  const original = readFileSync(archive);
  const snapshot = onBoard(location, store => captureArchivedCard(store, id));
  for (const sequence of [6, 7, 8, 9]) {
    queueSnapshot(id, sequence);
  }
  assert.equal(readdirSync(journal).length, 9);
  for (let pass = 0; pass < 2; pass++) {
    if (pass) {
      // Commit the update but leave its journal file as if the acknowledgement was lost.
      const update = queueSnapshot(id, 10);
      await successful(project, ["token-usage", id, "--compact"], update);
      queueSnapshot(id, 6);
      assert.equal(readdirSync(journal).length, 2);
    }
    new TokenUsageQueue(profile, []).restore();
    await until(() => readdirSync(journal).length === 0);
    const shown = await successful<Task>(project, ["show", id]);
    assert.deepEqual(shown.tokenUsage?.reports.map(entry => [entry.id, entry.sequence]), [
      ["early", 5], ["late", 9 + pass],
    ]);
    assert.equal(shown.status, "cancelled");
    assert.deepEqual(shown.history, history);
    const usage = await successful<{ total: number }>(project, ["project-usage"]);
    assert.equal(usage.total, pass ? 150 : 140);
    assert.equal(onBoard(location, store => store.index.archive[id].usageVersion), pass + 1);
  }
  assert.equal(snapshot().tokenUsage, undefined);
  const archived = onBoard(location, store => readTask(store, id));
  assert.equal(archived.tokenUsage?.reports.length, 2);
  assert.deepEqual(archived.history, history);
  assert.equal(archived.revision, revision);
  assert.equal(archived.status, "cancelled");
  onBoard(location, store => {
    const old = store.index.archive[id].usageVersion!;
    assert.equal(old, 2);
    const fault = t.mock.method(store, "saveIndex", () => { throw new Error("index unavailable"); });
    assert.throws(() => saveArchivedUsage(store, archived), /index unavailable/);
    fault.mock.restore();
    assert.equal(store.index.archive[id].usageVersion, old);
    assert.equal(fs.existsSync(store.archivedUsagePath(id, old + 1)), false);
    writeFileSync(store.archivedUsagePath(id, old + 1), "{}");
    assert.equal(archiveDiagnostics(store, true).issues.length, 0);
    assert.equal(fs.existsSync(store.archivedUsagePath(id, old + 1)), false);
  });
  assert.deepEqual(readFileSync(archive), original);
  const restored = await successful<Task>(project, ["return-to-draft", id], { revision });
  assert.equal(restored.status, "draft");
  const reopened = await successful<Task>(project, ["show", id]);
  assert.deepEqual(reopened.tokenUsage, archived.tokenUsage);
  const stats = await successful<{ total: number }>(project, ["project-usage"]);
  assert.equal(stats.total, 150);
  assert.equal(readFileSync(join(location.directory, "attachments", id, restored.attachments[0].file), "utf8"), "preserved");
  assert.equal(readdirSync(join(location.directory, "archive")).some(name => name.includes(".usage-")), false);
  const missing = await callCli(project, ["token-usage", "T-9999", "--compact"], archived.tokenUsage!.reports[0]);
  assert.ok(!missing.ok);
  assert.equal(missing.error.code, "TASK_NOT_FOUND");
});

test("ordered batches survive a lost acknowledgement and isolate an invalid report", async t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-token-batch-"));
  t.after(() => rmSync(root, { recursive: true }));
  const project = join(root, "board");
  const profile = join(root, "profile");
  const pending = join(profile, "pending-token-usage");
  mkdirSync(project);
  mkdirSync(pending, { recursive: true });
  const location = locateBoard(project, true);
  const task = initializeBoard(location, store => store.create(createTask(store.allocateId(), { actor: "user", title: "Batch" })));
  const report = (id: string, sequence: number, totalTokens: number | null) => ({
    id, sequence, records: [{ ...emptyTokenCounts(), totalTokens, threadId: "thread", turnId: "turn", model: "model", incomplete: true }],
  });
  const terminal = report("terminal", 1, 41);
  const reports = [
    report("A", 1, 10), report("B", 1, 20), report("A", 2, 30), report("B", 0, 3),
    { ...report("review", 1, null), role: "reviewer" },
    { ...report("review", 2, 52), role: "reviewer" },
    { ...terminal, role: "discussion", records: [{ ...terminal.records[0], inputTokens: 40, outputTokens: 1,
      cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0, incomplete: false, completedAt: 10 }] },
  ];
  const expected = reports.reduce((card, item) => recordTokenUsage(card, item), task).tokenUsage!;
  assert.equal(expected.byModel.some(row => row.conflict), true);
  const conflict = reports.slice(0, 3).reduce((card, item) => recordTokenUsage(card, item), task);
  assert.equal(conflict.tokenUsage!.byModel[0].totalTokens, 10);
  const invalid = { ...report("bad", 1, 7), role: "reviewer",
    reviewTiming: { submissionSequence: 1, startedAtMs: 100, durationMs: 2 } };
  for (const input of [{ reports: [] }, { reports: Array(maxTokenUsageBatch + 1).fill(reports[0]) },
    { reports: [reports[0], invalid] }]) {
    const result = await callCli(project, ["token-usage", task.id, "--compact"], input);
    assert.ok(!result.ok && result.error.code === "INVALID_INPUT");
    assert.equal(onBoard(location, store => readTask(store, task.id)).tokenUsage, undefined);
  }
  const writeEntry = (name: string, item: unknown) =>
    writeFileSync(join(pending, name + ".json"), JSON.stringify({ project, task: task.id, report: item }));
  const launches = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  t.after(() => {
    launches.mock.restore();
    syncBuiltinESMExports();
  });
  for (let pass = 0; pass < 2; pass++) {
    reports.forEach((item, i) => writeEntry(String(i), item));
    if (pass === 0) {
      writeEntry("2a", invalid);
      writeFileSync(join(pending, "broken.json"), "{");
    }
    new TokenUsageQueue(profile, [10, 20]).restore();
    await until(() => readdirSync(pending).length === 2 &&
      JSON.parse(readFileSync(join(pending, "2a.json"), "utf8")).failure?.code === "INVALID_INPUT", 60_000);
    const attempts = launches.mock.callCount();
    await wait(100);
    assert.equal(launches.mock.callCount(), attempts);
    assert.deepEqual(onBoard(location, store => readTask(store, task.id)).tokenUsage, expected);
  }
});

test("active and archived cards preserve sequential usage across a batch boundary", async t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-usage-boundary-"));
  t.after(() => rmSync(root, { recursive: true }));
  const project = join(root, "board");
  const pending = join(root, "pending-token-usage");
  mkdirSync(project);
  mkdirSync(pending);
  const location = locateBoard(project, true);
  const cards = initializeBoard(location, store => {
    const active = store.create(createTask(store.allocateId(), { actor: "user", title: "Active" }));
    const other = store.create(createTask(store.allocateId(), { actor: "user", title: "Archive" }));
    const closed = store.save(changeTask(other, "cancel", { reason: "Fixture" }));
    assert.deepEqual(archiveCancelled(store).archived, [closed.id]);
    return [active, closed];
  });
  const snapshot = (id: string, sequence: number, totalTokens: number | null) => ({
    id, sequence, role: "executor",
    records: [{
      ...emptyTokenCounts(), threadId: "thread", turnId: "work", model: "one", incomplete: true, totalTokens,
    }],
  });
  const review = {
    id: "review", sequence: 1, role: "reviewer",
    records: [{
      ...emptyTokenCounts(), threadId: "thread", turnId: "check", model: "two", incomplete: true, totalTokens: 7,
    }],
  };
  const reports = [
    snapshot("A", 1, null), snapshot("A", 2, 10),
    ...Array(maxTokenUsageBatch - 3).fill(review),
    snapshot("B", 1, 20),
    snapshot("A", 3, 30), snapshot("A", 2, 10), review,
    { ...review, sequence: 2, records: [{ ...review.records[0], dailyTerminal: true, completedAt: 1000 }] },
  ];
  for (const card of cards) {
    reports.forEach((report, index) => {
      const name = "t-" + String(index).padStart(16, "0") + "-" + card.id + ".json";
      writeFileSync(join(pending, name), JSON.stringify({ project, task: card.id, report }));
    });
  }
  const launches = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  t.after(() => {
    launches.mock.restore();
    syncBuiltinESMExports();
  });
  new TokenUsageQueue(root).restore();
  await until(() => readdirSync(pending).length === 0);
  assert.equal(launches.mock.callCount(), 4);
  for (const card of cards) {
    const expected = reports.reduce((task, report) => recordTokenUsage(task, report), card);
    const saved = onBoard(location, store => readTask(store, card.id));
    assert.deepEqual(saved.tokenUsage, expected.tokenUsage);
  }
});

test("a locked board does not hold the token delivery queue", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-token-lock-"));
  t.after(() => rmSync(scratch, { recursive: true }));
  const first = join(scratch, "first");
  const second = join(scratch, "second");
  const [blockedCard, freeCard] = await Promise.all([first, second].map(async board => {
    mkdirSync(board);
    childProcess.execFileSync("git", ["init", "--quiet"], { cwd: board, windowsHide: true });
    await successful(board, ["init"]);
    return successful<Task>(board, ["create"], plannedDraft({ title: "Report" }));
  }));
  const profile = join(scratch, "profile");
  const pending = join(profile, "pending-token-usage");
  const queue = new TokenUsageQueue(profile, [100, 500, 1_000, 3_000]);
  const directCard = await successful<Task>(first, ["create"], plannedDraft({ title: "Direct" }));
  const report = {
    id: "lock", sequence: 1, records: [
      { ...emptyTokenCounts(), totalTokens: 17, threadId: "thread", turnId: "turn", model: "model", incomplete: true },
    ],
  };
  const lock = new DatabaseSync(join(first, ".tasks", ".lock.sqlite"));
  lock.exec("BEGIN IMMEDIATE");
  const started = performance.now();
  const direct = callCli(first, ["token-usage", directCard.id], report, { retryBusy: false });
  let result;
  try {
    await Promise.all([
      queue.enqueue(first, blockedCard.id, report),
      queue.enqueue(second, freeCard.id, report),
    ]);
    await until(() => readdirSync(pending).length === 1, 12_000);
    const [file] = readdirSync(pending);
    const entry = JSON.parse(readFileSync(join(pending, file), "utf8"));
    assert.equal(entry.failure.code, "BOARD_BUSY");
    t.diagnostic("Free board delivered while the lock was held in " + Math.round(performance.now() - started) + " ms");
    const free = await successful<Task>(second, ["show", freeCard.id]);
    assert.equal(free.tokenUsage?.byModel[0].totalTokens, 17);
  } finally {
    lock.close();
    result = await direct;
  }
  await until(() => readdirSync(pending).length === 0);
  assert.ok(result.ok, JSON.stringify(result));
  const directSaved = await successful<Task>(first, ["show", directCard.id]);
  assert.equal(directSaved.tokenUsage?.byModel[0].totalTokens, 17);
  const saved = await successful<Task>(first, ["show", blockedCard.id]);
  assert.equal(saved.tokenUsage?.reports.length, 1);
  assert.equal(saved.tokenUsage?.byModel[0].totalTokens, 17);
});

test("one probe per busy board resumes delivery after its fast retries run out", async t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-busy-recovery-"));
  t.after(() => rmSync(root, { recursive: true }));
  const boards = ["busy", "free-a", "free-b", "free-c"].map(name => {
    const project = join(root, name);
    mkdirSync(project);
    const location = locateBoard(project, true);
    const cards = initializeBoard(location, store => ["first", "second"].map(title =>
      store.create(createTask(store.allocateId(), { actor: "user", title })).id));
    return { project, location, cards };
  });
  const [busy, ...free] = boards;
  const sleeps = t.mock.method(timers, "setTimeout");
  const retries = () => sleeps.mock.calls
    .filter(call => call.arguments[2]?.ref === false)
    .map(call => call.arguments[0]);
  const probes: number[] = [];
  const starts: string[] = [];
  let concurrent = 0;
  let peak = 0;
  const spawn = t.mock.method(childProcess, "spawn", (file: string, args: string[], options: SpawnOptions) => {
    const child = nativeSpawn(file, args, options);
    if (args.includes("token-usage")) {
      peak = Math.max(peak, ++concurrent);
      if (args.includes(busy.project)) {
        starts.push(args[args.indexOf("token-usage") + 1]);
        probes.push(performance.now());
      }
      child.once("close", () => {
        concurrent--;
      });
    }
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    sleeps.mock.restore();
    syncBuiltinESMExports();
  });
  const profile = join(root, "profile");
  const pending = join(profile, "pending-token-usage");
  const queue = new TokenUsageQueue(profile, [40, 80]);
  const report = (sequence: number) => ({ id: "snapshot", sequence, records: [
    { ...emptyTokenCounts(), totalTokens: sequence, threadId: "thread", turnId: "turn", model: "model", incomplete: true },
  ] });
  for (const firstSequence of [1, 4]) {
    const offset = starts.length;
    const timerOffset = retries().length;
    const extra = firstSequence === 1 ? 0 : 2 * maxTokenUsageBatch;
    const lock = new DatabaseSync(join(busy.location.directory, ".lock.sqlite"));
    lock.exec("BEGIN IMMEDIATE");
    try {
      await queue.enqueue(busy.project, busy.cards[0], report(firstSequence));
      await Promise.all([
        queue.enqueue(busy.project, busy.cards[1], report(firstSequence)),
        queue.enqueue(busy.project, busy.cards[0], report(firstSequence + 1)),
        queue.enqueue(busy.project, busy.cards[0], report(firstSequence)),
        ...free.map(board => queue.enqueue(board.project, board.cards[0], report(firstSequence))),
      ]);
      await until(() => retries().length >= timerOffset + 3, 60_000);
      for (let i = 0; i < extra; i++) {
        await queue.enqueue(busy.project, busy.cards[0], report(firstSequence + 1));
      }
      await until(() => retries().length >= timerOffset + 4 && concurrent === 0, 60_000);
      assert.deepEqual(retries().slice(timerOffset), [40, 80, 80, 80]);
      assert.equal(starts.length - offset, 4);
      assert.ok(starts.slice(offset).every(id => id === busy.cards[0]));
      for (const board of free) {
        assert.equal(onBoard(board.location, store => readTask(store, board.cards[0])).tokenUsage?.byModel[0].totalTokens, firstSequence);
      }
      const names = readdirSync(pending).sort();
      assert.equal(names.length, 4 + extra);
      const journal = readFileSync(join(pending, names[0]), "utf8");
      assert.equal(JSON.parse(journal).failure.code, "BOARD_BUSY");
      if (!extra) {
        writeFileSync(join(root, "snapshot.json"), journal);
      }
    } finally {
      lock.close();
    }
    const released = performance.now();
    await until(() => readdirSync(pending).length === 0, 60_000);
    const gaps = probes.slice(offset + 1, offset + 4).map((time, i) => Math.round(time - probes[offset + i]));
    t.diagnostic(`${4 + extra} files, probe intervals ${gaps} ms, drained in ${Math.round(performance.now() - released)} ms`);
    const saved = onBoard(busy.location, store => busy.cards.map(id => readTask(store, id).tokenUsage!));
    assert.deepEqual(saved.map(usage => usage.reports.length), [1, 1]);
    assert.deepEqual(saved.map(usage => usage.byModel[0].totalTokens), [firstSequence + 1, firstSequence]);
    const attempts = starts.length;
    await wait(200);
    assert.equal(starts.length, attempts);
    assert.equal(retries().length, timerOffset + 4);
    assert.equal(concurrent, 0);
  }
  // Replay a pre-acknowledgement journal after newer snapshots have arrived.
  fs.renameSync(join(root, "snapshot.json"), join(pending, "snapshot.json"));
  new TokenUsageQueue(profile).restore();
  await until(() => readdirSync(pending).length === 0);
  const replayed = onBoard(busy.location, store => readTask(store, busy.cards[0]).tokenUsage!);
  assert.equal(replayed.reports.length, 1);
  assert.equal(replayed.byModel[0].totalTokens, 5);
  assert.equal(peak, 1);
});

test("token reports survive bounded retries and replay once after reopening the queue", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-token-recovery-"));
  t.after(() => rmSync(scratch, { recursive: true }));
  const board = join(scratch, "board");
  mkdirSync(board);
  childProcess.execFileSync("git", ["init", "--quiet"], { cwd: board });
  await successful(board, ["init"]);
  const first = await successful<Task>(board, ["create"], plannedDraft({ title: "First report" }));
  const second = await successful<Task>(board, ["create"], plannedDraft({ title: "Second report" }));
  const profile = join(scratch, "profile");
  const pending = join(profile, "pending-token-usage");
  const report = {
    id: "stable-id", sequence: 1, records: [
      { ...emptyTokenCounts(), totalTokens: 17, threadId: "thread", turnId: "turn", model: "model", incomplete: true },
    ],
  };
  let temporaryAttempts = 0;
  let permanentAttempts = 0;
  let rejectDiagnosticWrite = false;
  let rejectedDiagnosticWrites = 0;
  let recovered = false;
  const mock = t.mock.method(childProcess, "spawn", (file: string, args: string[], options: SpawnOptions) => {
    if (args.includes("token-usage") && !recovered) {
      if (args.includes(second.id)) {
        permanentAttempts++;
        throw unknownSpawn();
      }
      if (++temporaryAttempts === 1) {
        rejectDiagnosticWrite = true;
        throw unknownSpawn();
      }
    }
    return nativeSpawn(file, args, options);
  });
  const rename = fs.renameSync;
  const journalMock = t.mock.method(fs, "renameSync", (source: string, target: string) => {
    if (target.startsWith(pending) && rejectDiagnosticWrite) {
      rejectDiagnosticWrite = false;
      rejectedDiagnosticWrites++;
      throw Object.assign(new Error("Temporary diagnostic write failure"), { code: "ENOSPC" });
    }
    rename(source, target);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    journalMock.mock.restore();
    syncBuiltinESMExports();
  });
  const queue = new TokenUsageQueue(profile, [10, 20]);
  await Promise.all([queue.enqueue(board, first.id, report), queue.enqueue(board, second.id, report)]);
  await until(() => permanentAttempts === 3 && readdirSync(pending).length === 1);
  await wait(100);
  assert.equal(permanentAttempts, 3);
  assert.equal(temporaryAttempts, 2);
  assert.equal(rejectedDiagnosticWrites, 1);
  const saved = JSON.parse(readFileSync(join(pending, readdirSync(pending)[0]), "utf8"));
  assert.equal(saved.report.id, report.id);
  assert.equal(saved.report.sequence, report.sequence);
  assert.equal(saved.failure.code, "CLI_UNAVAILABLE");
  assert.equal(saved.failure.details.code, "UNKNOWN");
  assert.equal((await successful<Task>(board, ["show", second.id])).tokenUsage, undefined);
  recovered = true;
  const restarted = new TokenUsageQueue(profile);
  restarted.restore();
  await restarted.enqueue(board, second.id, report);
  await restarted.enqueue(board, first.id, report);
  await until(() => readdirSync(pending).length === 0);
  for (const task of [first, second]) {
    const result = await successful<Task>(board, ["show", task.id]);
    assert.equal(result.tokenUsage?.reports.length, 1);
    assert.equal(result.tokenUsage?.byModel[0].totalTokens, 17);
  }

  const config = join(board, ".git", "config");
  const original = readFileSync(config);
  try {
    appendFileSync(config, "\n[broken\n");
    const git = await callCli(board, ["token-usage", first.id], report);
    assert.ok(!git.ok);
    assert.equal(git.error.code, "GIT_FAILED");
    const details = git.error.details as { operation: string; exitCode: number; output: string };
    assert.equal(details.operation, "worktree list");
    assert.equal(details.exitCode, 128);
    assert.match(details.output, /fatal: bad config line/);
    await new TokenUsageQueue(profile, []).enqueue(board, first.id, report);
    await until(() => readdirSync(pending).some(file =>
      JSON.parse(readFileSync(join(pending, file), "utf8")).failure?.code === "GIT_FAILED"));
    const files = readdirSync(pending);
    assert.equal(files.length, 1);
    const deferred = JSON.parse(readFileSync(join(pending, files[0]), "utf8"));
    const configLine = /^fatal: bad config line ([0-9]+) in file /m.exec(details.output)?.[1];
    assert.ok(configLine);
    assert.deepEqual(deferred.failure, {
      code: "GIT_FAILED",
      message: "Invalid Git configuration at line " + configLine + ".",
      details: { operation: "worktree list", exitCode: 128 },
    });
  } finally {
    writeFileSync(config, original);
  }
  new TokenUsageQueue(profile, []).restore();
  await until(() => readdirSync(pending).length === 0);
  const afterGitRecovery = await successful<Task>(board, ["show", first.id]);
  assert.equal(afterGitRecovery.tokenUsage?.reports.length, 1);
  assert.equal(afterGitRecovery.tokenUsage?.byModel[0].totalTokens, 17);
});
