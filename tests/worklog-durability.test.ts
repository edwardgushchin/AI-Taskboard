import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, unlinkSync, existsSync, rmdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { symlinkSync } from "node:fs";
import { cleanTemporaryDiaries } from "../src/cli/worklog-cleanup.ts";
import { setTimeout as wait } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { boardWorklog, worklogStorage } from "../src/desktop/board-worklog.ts";
import { migrateWorklog, readProjectWorklog, removeMigratedWorklog } from "../src/cli/worklog-migration.ts";
import { archiveWorklog, readWorklogBlocks, worklogHash, worklogMonth, writeWorklogBlocks } from "../src/cli/worklog-sqlite.ts";
import { backgroundWorklog } from "../src/desktop/worklog-background.ts";

function temporaryProject(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "taskboard-journal-"));
  // A background archive can still hold a file handle when the test returns.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}

function fixture(t: TestContext) {
  const root = temporaryProject(t);
  mkdirSync(join(root, ".tasks"));
  writeFileSync(join(root, ".tasks", "board.json"), JSON.stringify({ settings: { boardType: "manual" } }));
  return root;
}
test("temporary cleanup retains unverified files and retries after a concurrent change", async t => {
  const project = fixture(t);
  const root = join(project, ".tasks", "worklog");
  const folder = join(root, "2026", "11");
  mkdirSync(folder, { recursive: true });
  const day = "2026-11-12";
  const id = "1".repeat(24);
  const diary = legacy(id, "Verified");
  const file = () => join(folder, "." + day + ".md." + crypto.randomUUID() + ".tmp");
  const source = file();
  const unknown = join(folder, ".2026-11-12.md.bad.tmp");
  const linked = file();
  const corrupt = file();
  const mismatch = file();
  const missing = file();
  writeFileSync(source, diary);
  writeFileSync(unknown, diary);
  symlinkSync(folder, linked, "junction");
  writeFileSync(corrupt, diary + "\n## Broken");
  writeFileSync(mismatch, diary.replaceAll("\n", "\r\n"));
  writeFileSync(missing, diary.replace(id, "2".repeat(24)));
  const warnings = t.mock.method(console, "warn", (..._args: unknown[]) => {});
  await cleanTemporaryDiaries(project);
  assert.ok(existsSync(source));
  writeWorklogBlocks(root, [{ id, day, text: diary.slice(diary.indexOf("## ")) }]);
  await archiveWorklog(root);
  const lock = join(folder, "." + day + ".lock");
  writeFileSync(lock, "");
  await cleanTemporaryDiaries(project);
  assert.ok(existsSync(source));
  unlinkSync(lock);
  warnings.mock.resetCalls();

  // Change the source after SQLite has seen the original bytes.
  const get = StatementSync.prototype.get;
  const change = t.mock.method(StatementSync.prototype, "get", function (this: StatementSync, ...args: any[]) {
    const row = Reflect.apply(get, this, args);
    if (row && args[0] === id && Buffer.isBuffer(args[2])) {
      writeFileSync(source, diary + "\n");
    }
    return row;
  });
  await cleanTemporaryDiaries(project);
  change.mock.restore();
  assert.equal(readFileSync(source, "utf8"), diary + "\n");
  await cleanTemporaryDiaries(project);
  assert.ok(!existsSync(source));
  for (const path of [unknown, linked, corrupt, mismatch, missing]) {
    assert.ok(existsSync(path));
    assert.ok(warnings.mock.calls.some(call => call.arguments.includes(path)));
  }
  assert.equal(read(project), diary.slice(diary.indexOf("## ")));
});

function read(root: string) {
  return readWorklogBlocks(join(root, ".tasks", "worklog")).map(block => block.text).join("");
}

test("migration preserves a writer lock beside a temporary diary", t => {
  const project = fixture(t);
  const folder = join(project, ".tasks", "worklog", "2026", "11");
  mkdirSync(folder, { recursive: true });
  const lock = join(folder, ".2026-11-12.lock");
  writeFileSync(lock, "");
  writeFileSync(join(folder, ".2026-11-12.md." + crypto.randomUUID() + ".tmp"), "partial");
  migrateWorklog(project);
  assert.ok(existsSync(lock));
});
const legacy = (id: string, text: string) => `# Codex Worklog — 2026-11-12\n\n## 2026-11-12 19:48 +03:00 — ${text}\n\n<!-- codex-worklog-session:old turn:old -->\n\nOriginal content\n\n<!-- codex-worklog-entry:${id} -->\n`;

test("closing the same turn twice keeps a single final Worklog recovery pass", async t => {
  const root = fixture(t);
  const log = boardWorklog(root, "executor", "T-0042", true);
  log.start("thread", "turn-1");
  const initialWrite = log.drain();
  assert.ok(initialWrite, "starting a turn must still retry saved entries");
  log.observe({
    method: "turn/completed",
    params: { threadId: "thread", turn: { id: "turn-1", status: "completed" } },
  }, "thread");
  const finalWrite = log.drain();
  assert.ok(finalWrite);
  assert.notEqual(finalWrite, initialWrite);
  log.finish("completed");
  try {
    assert.equal(log.drain(), finalWrite);
  } finally {
    await log.drain();
  }
  // Entries arriving after the final pass must wait for the next turn.
  const storage = worklogStorage(root, false);
  const currentMonth = worklogMonth();
  const current = { ...delivery, turnId: "current", stamp: currentMonth + "-01 10:00 +00:00" };
  mkdirSync(join(root, ".tasks", "pending"), { recursive: true });
  for (const entry of [delivery, current]) {
    writeFileSync(storage.pendingPath(entry), JSON.stringify(entry));
  }
  log.finish();
  await log.drain();
  assert.equal(log.drain(), finalWrite);
  for (const entry of [delivery, current]) {
    assert.ok(existsSync(storage.pendingPath(entry)));
  }

  log.start("thread", "turn-2");
  assert.notEqual(log.drain(), finalWrite);
  await log.drain();
  for (const entry of [delivery, current]) {
    assert.equal(existsSync(storage.pendingPath(entry)), false);
    const month = entry.stamp.slice(0, 7);
    const blocks = readWorklogBlocks(join(root, ".tasks", "worklog"), { month, search: "Verified recovery result" });
    assert.equal(blocks.length, 1, month);
  }
});

const mixedDay = "2026-11-15";
const mixedHeader = "# Codex Worklog — " + mixedDay + "\n\n";

function identityMarker(id: string) {
  return "<!-- codex-worklog-entry:" + id + " -->\n";
}

function historicalEntry(turn: string, index: number, leading = false, board = false) {
  const id = worklogHash(["session", turn, index].join("\0")).slice(0, 24);
  const stamp = leading ? "" : mixedDay + " 19:48 +03:00 — ";
  const role = board ? "<!-- ai-taskboard-role:executor T-0042 -->\n" : "";
  const body = "## " + stamp + "Fixture " + turn + " " + index + "\n\n" +
    "<!-- codex-worklog-session:session turn:" + turn + " -->\n" +
    role + "\nBody for " + turn + " " + index + "\n";
  const text = leading ? identityMarker(id) + body : body + "\n" + identityMarker(id);
  return { id, day: mixedDay, text };
}

function checksumBackup(project: string, text: string, validChecksum = true) {
  const directory = join(project, ".tasks", "worklog", "markdown-backup");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, (validChecksum ? worklogHash(text) : "0".repeat(64)) + ".md");
  writeFileSync(path, text);
  return path;
}

function originalDiary(project: string, contents: string) {
  const month = join(project, ".tasks", "worklog", "2026", "11");
  const source = join(month, mixedDay + ".md");
  mkdirSync(month, { recursive: true });
  writeFileSync(source, contents);
  return source;
}

test("original and checksum diaries bind seven leading markers identically across retries", t => {
  const entries = Array.from({ length: 7 }, (_, i) => historicalEntry("early-" + i, 0, true));
  const contents = mixedHeader + entries.map(row => row.text + "\n").join("");
  for (const create of [originalDiary, checksumBackup]) {
    const project = fixture(t);
    const source = create(project, contents);
    const result = migrateWorklog(project);
    assert.deepEqual(result.issues, []);
    assert.equal(result.complete, true);
    assert.equal(result.sources[0]?.verified, entries.length);
    assert.deepEqual(readProjectWorklog(project), entries);
    assert.equal(existsSync(source), false);
    const retry = migrateWorklog(project);
    assert.equal(retry.complete, true);
    assert.deepEqual(retry.sources, []);
    assert.deepEqual(readProjectWorklog(project), entries);
  }
});

test("leading marker source and checksum copy survive through the verified SQLite commit", t => {
  const project = fixture(t);
  const contents = mixedHeader + historicalEntry("commit", 0, true).text;
  const source = originalDiary(project, contents);
  const backup = join(project, ".tasks", "worklog", "markdown-backup", worklogHash(contents) + ".md");
  const exec = DatabaseSync.prototype.exec;
  const prepare = DatabaseSync.prototype.prepare;
  let verified = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (sql === "PRAGMA journal.integrity_check") {
      assert.equal(readFileSync(backup, "utf8"), contents);
      const all = statement.all.bind(statement);
      t.mock.method(statement, "all", () => {
        const rows = all();
        verified = rows.length === 1 && rows[0]?.integrity_check === "ok";
        return rows;
      });
    }
    return statement;
  });
  let committed = false;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql === "COMMIT") {
      assert.equal(verified, true);
      assert.equal(readFileSync(source, "utf8"), contents);
      assert.equal(readFileSync(backup, "utf8"), contents);
      committed = true;
    }
  });
  const result = migrateWorklog(project);
  assert.deepEqual(result.issues, []);
  assert.equal(committed, true);
  assert.equal(result.sources[0]?.verified, 1);
  assert.equal(existsSync(source), false);
  assert.equal(existsSync(backup), false);
});

test("leading marker originals survive ambiguous boundaries and conflicting SQLite rows", t => {
  const confirmed = historicalEntry("confirmed", 0, true);
  const candidate = historicalEntry("shared-turn", 0, true);
  const contents = mixedHeader + confirmed.text + "\n" + candidate.text;
  const ambiguous = contents + identityMarker(historicalEntry("shared-turn", 1, true).id);
  const project = fixture(t);
  const source = originalDiary(project, ambiguous);
  assert.deepEqual(migrateWorklog(project).issues.map(issue => issue.reason), ["boundary"]);
  assert.deepEqual(readProjectWorklog(project), [confirmed]);
  assert.equal(readFileSync(source, "utf8"), ambiguous);

  const other = fixture(t);
  const conflict = originalDiary(other, contents);
  const stored = { ...candidate, text: candidate.text.replace("Body for", "Different body for") };
  writeWorklogBlocks(join(other, ".tasks", "worklog"), [stored]);
  assert.deepEqual(migrateWorklog(other).issues.map(issue => issue.reason), ["conflict"]);
  assert.deepEqual(readProjectWorklog(other), [stored]);
  assert.equal(readFileSync(conflict, "utf8"), contents);
});

test("checksum backups bind each mixed diary heading to its historical ID", t => {
  const project = fixture(t);
  const prefix = Array.from({ length: 46 }, (_, index) => historicalEntry("early-" + index, 0, true));
  const suffix = Array.from({ length: 144 }, (_, index) => historicalEntry("late-" + index, 0));
  suffix.splice(20, 0, historicalEntry("late-19", 1, false, true));
  suffix.splice(30, 0, historicalEntry("late-28", 1, false, true));
  const orphan = identityMarker(worklogHash("no recoverable entry").slice(0, 24));
  const entries = [...prefix, ...suffix];
  const contents = mixedHeader + prefix.map(row => row.text + "\n").join("") + orphan + "\n" +
    suffix.map(row => row.text + "\n").join("");
  assert.equal(contents.match(/^## /gm)?.length, 192);
  assert.equal(contents.match(/^<!-- codex-worklog-entry:/gm)?.length, 193);
  const source = checksumBackup(project, contents);
  for (const added of [192, 0]) {
    const result = migrateWorklog(project);
    assert.equal(result.complete, false);
    assert.deepEqual(result.issues.map(issue => issue.reason), ["boundary"]);
    assert.equal(result.months[0]?.added, added);
    assert.deepEqual(readProjectWorklog(project), entries);
    assert.equal(readFileSync(source, "utf8"), contents);
  }
});

test("a mixed archive needs both the original range and identity before repairing legacy shifts", async t => {
  const project = fixture(t);
  const journal = join(project, ".tasks", "worklog");
  const early = Array.from({ length: 46 }, (_, index) => historicalEntry("old-" + index, 0, true));
  const late = Array.from({ length: 146 }, (_, index) => historicalEntry("new-" + index, 0));
  const first = early[0]!;
  const separator = worklogHash("legacy boundary").slice(0, 24);
  const contents = mixedHeader + early.map(row => row.text + "\n").join("") +
    identityMarker(separator) + "\n" + late.map(row => row.text + "\n").join("");
  const copy = Buffer.from(contents);

  // The old importer took each heading through the next marker, including its newline.
  const shifted = early.map((row, index) => {
    const id = early[index + 1]?.id ?? separator;
    const start = contents.indexOf("## ", contents.indexOf(identityMarker(row.id)));
    const end = contents.indexOf(identityMarker(id), start) + identityMarker(id).length;
    return { id, day: row.day, text: contents.slice(start, end) };
  });
  const original = [...shifted, ...late];
  mkdirSync(journal);
  writeWorklogBlocks(journal, original);
  await archiveWorklog(journal, "2026-12");
  assert.ok(existsSync(join(journal, "2026-11.sqlite.gz")));

  function assertDeferred() {
    const rows = readProjectWorklog(project);
    assert.equal(rows.some(row => row.id === first.id), false);
    assert.deepEqual(rows, original);
  }

  assert.deepEqual(migrateWorklog(project).sources, []);
  assertDeferred();
  for (const [candidate, reason] of [
    [contents.replace("turn:old-0 ", "turn:unknown "), "boundary"],
    [contents.replace("Body for old-0", "## Another heading\nBody for old-0"), "boundary"],
    [contents.replace("Body for old-0", "Different body"), "conflict"],
  ] as const) {
    const source = checksumBackup(project, candidate);
    const result = migrateWorklog(project);
    assert.equal(result.complete, false);
    assert.ok(result.issues.some(issue => issue.reason === reason));
    assertDeferred();
    assert.deepEqual(readFileSync(source), Buffer.from(candidate));
    unlinkSync(source);
  }

  const expected = [...early, ...late];
  for (let pass = 0; pass < 2; pass++) {
    const source = checksumBackup(project, contents);
    const result = migrateWorklog(project);
    assert.deepEqual(result.issues, []);
    assert.equal(result.complete, true);
    assert.equal(existsSync(source), false);
    await archiveWorklog(journal, "2026-12");
    assert.ok(existsSync(join(journal, "2026-11.sqlite.gz")));
    const rows = readProjectWorklog(project);
    assert.deepEqual(rows.map(row => row.id), expected.map(row => row.id));
    for (const [index, row] of rows.entries()) {
      const block = expected[index]!;
      const start = copy.indexOf(block.text);
      assert.ok(start >= 0);
      assert.equal(row.day, block.day);
      assert.deepEqual(Buffer.from(row.text), copy.subarray(start, start + Buffer.byteLength(block.text)));
    }
  }
});

test("a mixed backup repairs archived rows imported with the following marker", async t => {
  const project = fixture(t);
  const journal = join(project, ".tasks", "worklog");
  const first = historicalEntry("first-legacy", 0, true);
  const second = historicalEntry("second-legacy", 0, true);
  const current = historicalEntry("current-writer", 0, false, true);
  const extraId = worklogHash("legacy boundary").slice(0, 24);
  const contents = mixedHeader + first.text + "\n" + second.text + "\n" +
    identityMarker(extraId) + "\n" + current.text;
  const wrongRows = [first, second].map((row, index) => {
    const id = index === 0 ? second.id : extraId;
    return { id, day: row.day, text: row.text.slice(identityMarker(row.id).length) + "\n" + identityMarker(id) };
  });
  checksumBackup(project, contents);
  writeWorklogBlocks(journal, [...wrongRows, current]);
  await archiveWorklog(journal, "2026-12");
  assert.ok(existsSync(join(journal, "2026-11.sqlite.gz")));
  for (let pass = 0; pass < 2; pass++) {
    const source = checksumBackup(project, contents);
    const result = migrateWorklog(project);
    assert.deepEqual(result.issues, []);
    assert.equal(result.complete, true);
    assert.deepEqual(readProjectWorklog(project), [first, second, current]);
    assert.equal(existsSync(source), false);
  }
});

test("verified checksum backup cleanup preserves CRLF text and verifies a previously imported entry", t => {
  const project = fixture(t);
  const entries = ["early-first", "early-last"].map(turn => {
    const row = historicalEntry(turn, 0, true);
    return { ...row, text: row.text.replaceAll("\n", "\r\n") };
  });
  const source = checksumBackup(project, mixedHeader.replaceAll("\n", "\r\n") +
    entries.map(row => row.text + "\r\n").join(""));
  writeWorklogBlocks(join(project, ".tasks", "worklog"), [entries[0]!]);
  const result = migrateWorklog(project);
  assert.equal(result.complete, true);
  assert.equal(result.months[0]?.added, 1);
  assert.equal(result.sources[0]?.verified, 2);
  assert.equal(existsSync(source), false);
  assert.deepEqual(readProjectWorklog(project), entries);
  assert.equal(migrateWorklog(project).complete, true);
  assert.deepEqual(readProjectWorklog(project), entries);
});

test("checksum backup retains both candidate IDs when their boundary cannot be proved", t => {
  const project = fixture(t);
  const confirmed = historicalEntry("confirmed", 0, true);
  const ambiguous = historicalEntry("shared-turn", 0, true);
  const other = historicalEntry("shared-turn", 1, true);
  const contents = mixedHeader + confirmed.text + "\n" + ambiguous.text + identityMarker(other.id);
  const source = checksumBackup(project, contents);
  const wrongHash = checksumBackup(project, contents, false);
  const unknown = checksumBackup(project, "Unknown content\n");
  const result = migrateWorklog(project);
  assert.equal(result.complete, false);
  assert.deepEqual(result.issues.map(issue => issue.reason).sort(), ["boundary", "checksum", "format"]);
  assert.deepEqual(readProjectWorklog(project), [confirmed]);
  assert.equal(readFileSync(source, "utf8"), contents);
  assert.equal(readFileSync(wrongHash, "utf8"), contents);
  assert.equal(readFileSync(unknown, "utf8"), "Unknown content\n");
});

test("a checksum backup ID conflict rolls back new entries in that month on every attempt", t => {
  const project = fixture(t);
  const conflicting = historicalEntry("conflict", 0, true);
  const stored = { ...conflicting, text: conflicting.text.replace("Body for", "Previously verified body for") };
  const pending = historicalEntry("new", 0, true);
  const independent = historicalEntry("independent", 0);
  const contents = mixedHeader + pending.text + "\n" + conflicting.text;
  const source = checksumBackup(project, contents);
  const otherSource = checksumBackup(project, mixedHeader + independent.text);
  writeWorklogBlocks(join(project, ".tasks", "worklog"), [stored]);
  for (let retry = 0; retry < 2; retry++) {
    const result = migrateWorklog(project);
    assert.equal(result.complete, false);
    assert.deepEqual(result.issues.map(issue => [issue.reason, issue.id]), [["conflict", conflicting.id]]);
    assert.deepEqual(readProjectWorklog(project), [stored, independent]);
    assert.equal(readFileSync(source, "utf8"), contents);
    assert.equal(existsSync(otherSource), false);
  }
});

test("daily parts migrate and preserve replay, corrections and later imports", t => {
  const root = fixture(t);
  const month = join(root, ".tasks", "worklog", "2026", "11");
  mkdirSync(month, { recursive: true });
  const day = join(month, "2026-11-12.md");
  const original = legacy("a".repeat(24), "Old result");
  writeFileSync(day, original);
  writeFileSync(join(month, "2026-11-12.part-2.md"), legacy("c".repeat(24), "Part two"));
  assert.equal(migrateWorklog(root).complete, true);
  assert.equal(existsSync(day), false);
  const storage = worklogStorage(root);
  const base = {
    threadId: "thread", turnId: "turn_fact_test", stamp: "2026-11-12 19:50 +03:00", role: "executor" as const,
    submission: { language: "en", entries: [{
      title: "New verified result", context: ["Context"], timeline: [{ time: null, items: ["Ran."] }],
      changes: ["Changed."], decisions: ["Chosen."], checks: ["Verified."], next_steps: ["Done."], artifacts: [], supersedes: [],
    }] },
  };
  const saved = storage.persist(base);
  assert.equal(saved.path, join(root, ".tasks", "worklog", "2026-11.sqlite"));
  assert.equal(storage.persist({ ...base, stamp: "2026-11-13 02:00 +03:00" }).path, saved.path);
  storage.persist({ ...base, turnId: "correction", stamp: "2026-11-13 02:00 +03:00",
    submission: { ...base.submission, entries: [{ ...base.submission.entries[0]!, supersedes: saved.entry_ids }] } });
  assert.match(read(root), new RegExp(saved.entry_ids[0]!));
  const source = join(root, ".dev-diary", "2026", "11", "2026-11-12.md");
  mkdirSync(join(root, ".dev-diary", "2026", "11"), { recursive: true });
  writeFileSync(source, legacy("b".repeat(24), "Migrated result"));
  assert.equal(migrateWorklog(root).months[0]?.destination, saved.path);
  assert.deepEqual(migrateWorklog(root).months, []);
  assert.match(read(root), /Old result[\s\S]*Part two[\s\S]*New verified result[\s\S]*Migrated result/);
  assert.throws(() => storage.persist({ ...base,
    submission: { ...base.submission, entries: [{ ...base.submission.entries[0]!, title: "Same ID, changed text" }] } }), /Conflicting Worklog event identity/);
});

test("a blocked background Worklog writer leaves the event loop free and saves the final facts in order", async t => {
  const root = fixture(t);
  const pending = join(root, ".tasks", "pending");
  mkdirSync(pending);
  const lock = new DatabaseSync(join(pending, ".lock.sqlite"));
  const log = boardWorklog(root, "executor", "T-0042", true);
  lock.exec("BEGIN IMMEDIATE");
  try {
    log.start("thread", "turn");
    log.fact("start", "Operation started.");
    log.fact("result", "Operation finished.");
    log.finish("completed");
    await wait(250);
    assert.equal(read(root), "");
  } finally {
    lock.close();
    await log.drain();
  }
  assert.match(read(root), /Operation started\.[\s\S]*Operation finished\.[\s\S]*turn: completed/);
  assert.ok(!readdirSync(pending).some(name => name.startsWith("worklog-")));
});

test("migration keeps exact blocks in archives and retains a conflicting source", async t => {
  const root = fixture(t);
  const source = join(root, ".dev-diary");
  mkdirSync(join(source, "2026", "11"), { recursive: true });
  const path = join(source, "2026", "11", "2026-11-12.md");
  const text = legacy("a".repeat(24), "Old result") + "Legacy text after the identity marker.\n";
  writeFileSync(path, text);
  const first = migrateWorklog(root);
  assert.equal(first.months[0]?.added, 1);
  assert.equal(read(root), text.slice(text.indexOf("\n\n") + 2));
  assert.equal(existsSync(source), false);
  assert.deepEqual(migrateWorklog(root).months, []);
  const journal = join(root, ".tasks", "worklog");
  await archiveWorklog(journal, "2026-12");
  const archivePath = join(journal, "2026-11.sqlite.gz");
  const deadline = Date.now() + 6000;
  while (existsSync(join(journal, "2026-11.sqlite")) && Date.now() < deadline) {
    await wait(20);
  }
  assert.equal(existsSync(archivePath), true);
  mkdirSync(join(source, "2026", "11"), { recursive: true });
  writeFileSync(path, text.replaceAll("\n", "\r\n"));
  const archived = migrateWorklog(root).months[0];
  assert.equal(archived?.added, 0);
  assert.equal(archived?.destination, archivePath);
  assert.equal(existsSync(path), false);
  const previous = read(root);
  assert.equal(previous, text.slice(text.indexOf("\n\n") + 2));
  mkdirSync(join(source, "2026", "11"), { recursive: true });
  writeFileSync(path, text.replace("Original content", "Conflicting content"));
  const conflict = migrateWorklog(root);
  assert.equal(conflict.complete, false);
  assert.match(conflict.issues[0]!.message, /WORKLOG_ID_CONFLICT/);
  assert.equal(read(root), previous);
  assert.match(readFileSync(path, "utf8"), /Conflicting content/);
  assert.throws(() => removeMigratedWorklog(root, source), /WORKLOG_ID_CONFLICT/);
  assert.match(readFileSync(path, "utf8"), /Conflicting content/);
  writeFileSync(path, text);
  writeFileSync(join(source, "unknown.txt"), "keep unknown data");
  removeMigratedWorklog(root, source);
  assert.equal(readFileSync(join(source, "unknown.txt"), "utf8"), "keep unknown data");
  assert.equal(read(root), previous);
});

test("migration preserves the first stored line endings and rejects genuine conflicts", t => {
  const root = fixture(t);
  const journal = join(root, ".tasks", "worklog");
  const dir = join(root, ".dev-diary", "2026", "11");
  const day = join(dir, "2026-11-12.md");
  const part = join(dir, "2026-11-12.part-2.md");
  const id = "a".repeat(24);
  const secondId = "b".repeat(24);
  const lf = legacy(id, "Historical result");
  const crlf = lf.replaceAll("\n", "\r\n");
  mkdirSync(dir, { recursive: true });
  writeFileSync(day, crlf);
  writeFileSync(part, lf);
  const initial = migrateWorklog(root);
  assert.deepEqual(initial.issues, []);
  assert.equal(initial.months[0]?.added, 1);
  assert.equal(existsSync(dir), false);
  const original = readWorklogBlocks(journal)[0]!;
  assert.equal(original.text, crlf.slice(crlf.indexOf("\r\n\r\n") + 4));

  const second = legacy(secondId, "New part").split("\n\n").slice(1).join("\n\n");
  mkdirSync(dir, { recursive: true });
  writeFileSync(day, lf + "\n" + second);
  const mixed = migrateWorklog(root);
  assert.deepEqual(mixed.issues, []);
  assert.equal(mixed.months[0]?.added, 1);
  assert.deepEqual(readWorklogBlocks(journal), [original, { id: secondId, day: "2026-11-12", text: second }]);

  const conflicting = lf.replace("Original content", "Changed content");
  mkdirSync(dir, { recursive: true });
  writeFileSync(day, crlf);
  writeFileSync(part, conflicting);
  const failed = migrateWorklog(root);
  assert.equal(failed.complete, false);
  assert.equal(failed.issues.length, 2);
  assert.ok(failed.issues.every(issue => issue.message.includes("WORKLOG_ID_CONFLICT")));
  assert.equal(readFileSync(day, "utf8"), crlf);
  assert.equal(readFileSync(part, "utf8"), conflicting);
  writeFileSync(part, lf);
  assert.equal(migrateWorklog(root).complete, true);
  assert.equal(existsSync(dir), false);
  assert.deepEqual(readWorklogBlocks(journal), [original, { id: secondId, day: "2026-11-12", text: second }]);
});

test("legacy sessions without turns keep one identity across checkout line endings", async t => {
  const day = "2026-11-12";
  const filename = day + "--194800--1234567890ab.md";
  const lf = [
    "# Codex Worklog",
    "",
    "- Started: 2026-11-12T19:48:00+03:00",
    "- Workspace: `fixture`",
    "",
    "## Timeline",
    "",
  ].join("\n");
  const crlf = lf.replaceAll("\n", "\r\n");
  const stableId = "session-" + worklogHash(lf);
  const oldId = "session-" + worklogHash(crlf);
  const cases = [
    { first: lf, checkout: crlf, id: stableId, previousMigration: false },
    { first: crlf, checkout: lf, id: stableId, previousMigration: false },
    { first: crlf, checkout: lf, id: oldId, previousMigration: true },
  ];
  for (const { first, checkout, id, previousMigration } of cases) {
    const root = fixture(t);
    const journal = join(root, ".tasks", "worklog");
    const month = join(root, ".dev-diary", "2026", "11");
    const source = join(month, filename);
    const expected = [{ id, day, text: first }];
    if (previousMigration) {
      mkdirSync(journal);
      writeWorklogBlocks(journal, expected);
      await archiveWorklog(journal, "2026-12");
      assert.equal(existsSync(join(journal, "2026-11.sqlite.gz")), true);
    } else {
      mkdirSync(month, { recursive: true });
      writeFileSync(source, first);
      const imported = migrateWorklog(root);
      assert.deepEqual(imported.issues, []);
      assert.equal(imported.months[0]?.added, 1);
      assert.equal(existsSync(source), false);
    }
    assert.deepEqual(readWorklogBlocks(journal), expected);

    mkdirSync(month, { recursive: true });
    writeFileSync(source, checkout);
    const repeated = migrateWorklog(root);
    assert.equal(repeated.complete, true);
    assert.deepEqual(repeated.issues, []);
    assert.equal(repeated.months[0]?.added, 0);
    assert.equal(existsSync(source), false);
    assert.deepEqual(readWorklogBlocks(journal), expected);
  }
});

test("mixed migration keeps rejected sources and imports historical turn formats across months", async t => {
  const project = fixture(t);
  const journal = join(project, ".tasks", "worklog");
  const worktree = join(project, ".worktrees", "T-0042");
  const root = join(project, ".dev-diary", "2026", "11");
  const legacyMonth = join(worktree, ".dev-diary", "2026", "10");
  for (const dir of [root, legacyMonth]) mkdirSync(dir, { recursive: true });

  const version02 = [
    "# Codex Worklog", "", "- Начат: 2026-10-31T23:45:17+03:00", "- Проект: `Sample`", "",
    "## Хронология", "", "### 2026-10-31T23:46+03:00 — Первый ход", "",
    "- Результат: Пример.", "", "<!-- codex-worklog-turn:3456789abcde1234 -->", "",
    "### 2026-11-01T00:07+03:00 — Второй ход", "", "- Результат: Ещё пример.", "",
    "<!-- codex-worklog-turn:486709abcde12345 -->", "",
  ].join("\n");
  const version01 = [
    "# Codex Worklog", "", "- Started: 2026-10-01T07:04:02+00:00", "- Workspace: `Example`", "",
    "## Timeline", "", "### 07:05 — Older entry", "", "- Outcome: Sample.", "",
    "<!-- codex-worklog-turn:123456789abcde12 -->", "",
  ].join("\r\n");
  writeFileSync(join(legacyMonth, "2026-10-31--234517--001122334455.md"), version02);
  writeFileSync(join(legacyMonth, "2026-10-01--070402--112233445566.md"), version01);
  const conflictRoot = join(root, "2026-11-12.md");
  const conflictWorktree = join(worktree, ".dev-diary", "2026", "11", "2026-11-12.md");
  mkdirSync(join(worktree, ".dev-diary", "2026", "11"), { recursive: true });
  const conflictingId = "c".repeat(24);
  const first = legacy(conflictingId, "First version");
  const second = legacy(conflictingId, "Second version");
  writeFileSync(conflictRoot, first);
  writeFileSync(conflictWorktree, second);
  const unknown = join(root, "2026-11-12--247000--001122334a55.md");
  const invalidDay = join(root, "2026-11-31.md");
  const damaged = join(root, "2026-11-13.md");
  writeFileSync(unknown, "Unknown");
  writeFileSync(invalidDay, "Invalid calendar date");
  writeFileSync(damaged, Buffer.from([0xff]));
  const valid = join(root, "2026-11-12.part-2.md");
  const dailyText = legacy("a".repeat(24), "Daily part");
  writeFileSync(valid, dailyText);

  const result = migrateWorklog(project);
  assert.equal(result.complete, false);
  assert.equal(result.issues.length, 5);
  assert.deepEqual(result.months.map(month => month.verified), [2, 2]);
  assert.equal(existsSync(valid), false);
  assert.equal(existsSync(legacyMonth), false);
  assert.equal(readFileSync(unknown, "utf8"), "Unknown");
  assert.equal(readFileSync(invalidDay, "utf8"), "Invalid calendar date");
  assert.deepEqual(readFileSync(damaged), Buffer.from([0xff]));
  assert.equal(readFileSync(conflictRoot, "utf8"), first);
  assert.equal(readFileSync(conflictWorktree, "utf8"), second);
  const secondTurn = version02.indexOf("\n### 2026-11-01") + 1;
  assert.deepEqual(readProjectWorklog(project), [
    { day: "2026-10-01", id: "123456789abcde12", text: version01 },
    { day: "2026-10-31", id: "3456789abcde1234", text: version02.slice(0, secondTurn - 1) },
    { day: "2026-11-01", id: "486709abcde12345", text: version02.slice(secondTurn) },
    { day: "2026-11-12", id: "a".repeat(24), text: dailyText.slice(dailyText.indexOf("\n\n") + 2) },
  ]);
  const beforeArchive = readWorklogBlocks(journal);
  await archiveWorklog(journal, "2026-12");
  const deadline = Date.now() + 6000;
  const packedMonths = ["2026-10", "2026-11"];
  while (packedMonths.some(month => existsSync(join(journal, month + ".sqlite"))) && Date.now() < deadline) {
    await wait(20);
    await archiveWorklog(journal, "2026-12");
  }
  assert.ok(packedMonths.every(month => !existsSync(join(journal, month + ".sqlite"))));
  assert.equal(existsSync(join(journal, "2026-10.sqlite.gz")), true);
  assert.equal(existsSync(join(journal, "2026-11.sqlite.gz")), true);
  assert.deepEqual(readWorklogBlocks(journal), beforeArchive);

  // The operator resolves the conflict and moves the rejected files aside.
  writeFileSync(conflictWorktree, first);
  writeFileSync(damaged, legacy("b".repeat(24), "Repaired diary").replaceAll("2026-11-12", "2026-11-13"));
  unlinkSync(unknown);
  unlinkSync(invalidDay);
  assert.equal(migrateWorklog(project).complete, true);
  assert.equal(existsSync(join(project, ".dev-diary")), false);
  assert.equal(existsSync(join(worktree, ".dev-diary")), false);
  assert.equal(existsSync(join(journal, "markdown-backup")), false);
  assert.equal(readWorklogBlocks(journal).length, 6);
});

test("migration removes verified Git-tracked Markdown from the root and linked worktrees", t => {
  const project = fixture(t);
  const worktree = join(project, ".worktrees", "tracked");
  const journal = join(project, ".tasks", "worklog");
  const directory = join(".dev-diary", "2026", "11");
  const daily = join(directory, "2026-11-12.md");
  const part = join(directory, "2026-11-12.part-2.md");
  const unknown = join(directory, "unknown.md");
  const rootText = legacy("a".repeat(24), "Tracked root");
  const partText = legacy("b".repeat(24), "Tracked worktree part");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });

  git(project, "init", "-q");
  git(project, "config", "user.name", "Worklog fixture");
  git(project, "config", "user.email", "worklog@example.invalid");
  git(project, "commit", "--no-gpg-sign", "--allow-empty", "-qm", "Fixture base");
  git(project, "worktree", "add", "--detach", worktree, "HEAD");
  mkdirSync(join(project, directory), { recursive: true });
  mkdirSync(join(worktree, directory), { recursive: true });
  writeFileSync(join(project, daily), rootText);
  writeFileSync(join(worktree, part), partText);
  writeFileSync(join(worktree, unknown), "Preserve tracked unknown Markdown.\n");
  git(project, "add", "-f", "--", daily);
  git(worktree, "add", "-f", "--", part, unknown);
  git(project, "commit", "--no-gpg-sign", "-qm", "Tracked root diary");
  git(worktree, "commit", "--no-gpg-sign", "-qm", "Tracked worktree diaries");

  const result = migrateWorklog(project);
  assert.equal(result.complete, false);
  assert.deepEqual(result.issues.map(issue => issue.source), [join(".worktrees", "tracked", unknown)]);
  assert.equal(result.sources.length, 2);
  assert.ok(result.sources.every(source => source.removed));
  assert.equal(existsSync(join(project, ".dev-diary")), false);
  assert.equal(existsSync(join(worktree, part)), false);
  assert.equal(readFileSync(join(worktree, unknown), "utf8"), "Preserve tracked unknown Markdown.\n");
  assert.equal(existsSync(join(journal, "markdown-backup")), false);
  assert.equal(git(project, "show", ":" + daily.replaceAll("\\", "/")).replaceAll("\r\n", "\n"), rootText);
  assert.equal(git(worktree, "show", ":" + part.replaceAll("\\", "/")).replaceAll("\r\n", "\n"), partText);
  assert.deepEqual(readProjectWorklog(project), [
    { id: "a".repeat(24), day: "2026-11-12", text: rootText.slice(rootText.indexOf("\n\n") + 2) },
    { id: "b".repeat(24), day: "2026-11-12", text: partText.slice(partText.indexOf("\n\n") + 2) },
  ]);

  const repaired = legacy("c".repeat(24), "Repaired tracked file");
  const repairedPath = join(directory, "2026-11-12.part-3.md");
  writeFileSync(join(worktree, repairedPath), repaired);
  git(worktree, "add", "-f", "--", repairedPath);
  unlinkSync(join(worktree, unknown));
  assert.equal(migrateWorklog(project).complete, true);
  assert.equal(existsSync(join(worktree, ".dev-diary")), false);
  assert.equal(existsSync(worktree), true);
  assert.deepEqual(migrateWorklog(project).months, []);
  assert.equal(readProjectWorklog(project).length, 3);
});

test("interrupted migration retains its backup until verification and removes it on retry", t => {
  const project = fixture(t);
  const month = join(project, ".dev-diary", "2026", "11");
  const journal = join(project, ".tasks", "worklog");
  mkdirSync(month, { recursive: true });
  const source = join(month, "2026-11-12.md");
  const contents = legacy("1".repeat(24), "Interrupted");
  writeFileSync(source, contents);
  const diaryLock = join(month, ".2026-11-12.lock");
  writeFileSync(diaryLock, "");
  const backup = join(journal, "markdown-backup", worklogHash(contents) + ".md");

  const migration = new URL("../src/cli/worklog-migration.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
    'import assert from "node:assert/strict";',
    'import { readFileSync } from "node:fs";',
    'import { DatabaseSync } from "node:sqlite";',
    "const [project, source, backup] = process.argv.slice(1);",
    "const exec = DatabaseSync.prototype.exec;",
    "DatabaseSync.prototype.exec = function (sql) {",
    "  if (sql === 'COMMIT') {",
    "    assert.deepEqual(readFileSync(source), readFileSync(backup));",
    "    exec.call(this, sql);",
    "    process.exit(46);",
    "  }",
    "  return exec.call(this, sql);",
    "};",
    "const { migrateWorklog } = await import(" + JSON.stringify(migration) + ");",
    "migrateWorklog(project);",
  ].join("\n"), project, source, backup], { encoding: "utf8" });

  assert.equal(child.status, 46, child.stderr);
  assert.equal(readFileSync(source, "utf8"), contents);
  assert.equal(readFileSync(backup, "utf8"), contents);
  assert.equal(existsSync(diaryLock), true);
  writeFileSync(join(journal, "markdown-backup", "." + worklogHash(contents) +
    ".md.01234567-0123-4123-8123-0123456789ab.tmp"), Buffer.from(contents).subarray(0, 13));
  const before = readWorklogBlocks(journal);
  assert.equal(before.length, 1);
  const result = migrateWorklog(project);
  assert.equal(result.complete, true);
  assert.equal(result.months[0]?.added, 0);
  assert.deepEqual(readWorklogBlocks(journal), before);
  assert.equal(existsSync(join(project, ".dev-diary")), false);
  assert.equal(existsSync(join(journal, "markdown-backup")), false);
});

test("an older receipt does not skip the legacy snapshot and an orphaned migration backup", t => {
  const project = fixture(t);
  const journal = join(project, ".tasks", "worklog");
  const backups = join(journal, "markdown-backup");
  const snapshots = join(journal, "archive");
  mkdirSync(backups, { recursive: true });
  mkdirSync(snapshots);
  writeFileSync(join(journal, "markdown-migration.json"), JSON.stringify({ version: 1 }));

  const backedUp = legacy("1".repeat(24), "Copy whose original was removed");
  const snapshot = legacy("2".repeat(24), "Legacy snapshot").replaceAll("2026-11-12", "2026-11-17");
  writeFileSync(join(backups, worklogHash(backedUp) + ".md"), backedUp);
  writeFileSync(join(snapshots, "2026-11-17.before-cleanup.md.gz"), gzipSync(snapshot));

  const result = migrateWorklog(project);
  assert.equal(result.complete, true);
  assert.equal(existsSync(backups), false);
  assert.equal(existsSync(snapshots), false);
  assert.deepEqual(readProjectWorklog(project).map(({ id, day, text }) => [id, day, text]), [
    ["1".repeat(24), "2026-11-12", backedUp.slice(backedUp.indexOf("\n\n") + 2)],
    ["2".repeat(24), "2026-11-17", snapshot.slice(snapshot.indexOf("\n\n") + 2)],
  ]);
});

const oldSessionName = "2026-11-12--194800--0123456789ab.md";
const oldSessionHeader = "# Codex Worklog\n\n- Started: 2026-11-12T19:48:00+03:00\n\n## Timeline\n\n";

function oldSessionTurn(id: string, title: string, stamp = "19:48") {
  return `### ${stamp} — ${title}\n\nFixture text\n\n<!-- codex-worklog-turn:${id} -->\n`;
}

function watchFixture(t: TestContext) {
  const project = temporaryProject(t);
  const args = ["src/cli/main.ts", "--project", project, "--json"];
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: project };
  function cli(command: string, input: object) {
    return JSON.parse(execFileSync(process.execPath, [...args, command, "--stdin"], {
      env, input: JSON.stringify(input), encoding: "utf8", windowsHide: true,
    })).data;
  }
  cli("init", { boardType: "manual" });
  const card = cli("create", { actor: "user", title: "Existing card" });

  async function openBoard() {
    const child = spawn(process.execPath, [...args, "watch", "--compact"], { env, windowsHide: true });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    try {
      const [line] = await once(lines, "line", { signal: AbortSignal.timeout(30000) });
      const board = JSON.parse(line).data;
      assert.equal(board.tasks[0].id, card.id);
      return board.worklogMigrationIssue;
    } finally {
      lines.close();
      child.kill();
      await closed;
    }
  }

  return { project, openBoard, cli };
}

function dailyConflict(t: TestContext) {
  const board = watchFixture(t);
  const { project } = board;
  const stored = historicalEntry("same-turn", 0);
  stored.text = stored.text.replace("19:48", "00:47");
  const before = historicalEntry("before", 0);
  const neighbor = historicalEntry("same-turn", 1);
  const alternate = stored.text.replace("00:47", "00:50").replace("Body", "Updated body");
  const journal = join(project, ".tasks", "worklog");
  mkdirSync(journal, { recursive: true });
  writeWorklogBlocks(journal, [stored]);
  const month = join(project, ".dev-diary", "2026", "11");
  const path = join(".dev-diary", "2026", "11", mixedDay + ".md");
  const source = join(project, path);
  const conflict = mixedHeader + [before.text, alternate, neighbor.text].join("\n");
  function restore(text = conflict) {
    mkdirSync(month, { recursive: true });
    writeFileSync(source, text);
  }
  restore();
  const variant = {
    id: "markdown-" + worklogHash([stored.id, mixedDay, alternate].join("\0")),
    day: mixedDay, text: alternate, originalId: stored.id, source: path,
  };
  const expected = [stored, before, neighbor, variant];
  function checkHistory() {
    const history = board.cli("worklog-read", { month: "2026-11" });
    assert.deepEqual(history.filter((row: { id: string }) =>
      expected.some(entry => entry.id === row.id) || row.id.startsWith("markdown-")), expected);
    assert.equal(existsSync(source), false);
    const report = JSON.parse(readFileSync(join(journal, "markdown-migration.json"), "utf8"));
    assert.equal(report.complete, true);
    assert.deepEqual(report.issues, []);
  }
  return { ...board, checkHistory, conflict, restore, source, stored, journal };
}

test("first board opening preserves both daily texts and neighbors without a warning", async t => {
  const { project, openBoard, checkHistory, conflict, restore } = dailyConflict(t);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await openBoard(), undefined);
    checkHistory();
  }
  const manager = boardWorklog(project, "manager", undefined, true);
  manager.start("thread", "new-turn");
  try {
    assert.equal((await manager.submit(delivery.submission)).ok, true);
  } finally {
    manager.finish("completed");
    await manager.drain();
  }
  restore(conflict.replaceAll("\n", "\r\n"));
  assert.equal(await openBoard(), undefined);
  checkHistory();
  assert.match(read(project), /ai-taskboard-role:manager/);
});

test("daily migration retains the source when the stored version cannot be verified", t => {
  const { project, journal, stored, source, conflict, restore, checkHistory } = dailyConflict(t);
  const path = join(".dev-diary", "2026", "11", mixedDay + ".md");
  const ambiguous = conflict.replace(identityMarker(stored.id), identityMarker(stored.id) + "Unassigned text\n");
  restore(ambiguous);
  const issue = migrateWorklog(project).issues[0]!;
  assert.deepEqual([issue.source, issue.id, issue.reason], [path, stored.id, "conflict"]);
  assert.equal(readFileSync(source, "utf8"), ambiguous);
  restore();
  const database = join(journal, "2026-11.sqlite");
  function setText(text: string) {
    using db = new DatabaseSync(database);
    db.prepare("UPDATE blocks SET text = ? WHERE id = ?").run(text, stored.id);
  }
  setText("damaged");
  const failure = migrateWorklog(project).issues[0]!;
  assert.deepEqual([failure.source, failure.id, failure.reason], [path, stored.id, "verification"]);
  assert.equal(readFileSync(source, "utf8"), conflict);
  setText(stored.text);
  assert.equal(migrateWorklog(project).complete, true);
  checkHistory();
});

test("daily versions survive a stop after commit and concurrent CLI retries", async t => {
  const { project, source, journal, conflict, cli, checkHistory, restore } = dailyConflict(t);
  const exec = DatabaseSync.prototype.exec;
  const hook = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql === "COMMIT") {
      throw new Error("stop after commit");
    }
  });
  const interrupted = migrateWorklog(project);
  hook.mock.restore();
  assert.equal(interrupted.complete, false);
  assert.match(interrupted.issues[0]!.message, /stop after commit/);
  assert.equal(readFileSync(source, "utf8"), conflict);
  assert.equal(readFileSync(join(journal, "markdown-backup", worklogHash(conflict) + ".md"), "utf8"), conflict);
  assert.equal(cli("worklog-migrate", {}).months[0].added, 0);
  checkHistory();
  restore(conflict.replace("Updated body", "Another body"));
  const run = async () => {
    const child = spawn(process.execPath, ["src/cli/main.ts", "--project", project, "--json", "worklog-migrate"],
      { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", chunk => {
      output += chunk;
    });
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    const result = JSON.parse(output).data;
    assert.equal(result.complete, true);
    return result.months[0]?.added ?? 0;
  };
  assert.deepEqual((await Promise.all([run(), run()])).sort(), [0, 1]);
  assert.equal(cli("worklog-migrate", {}).complete, true);
  const variants = readProjectWorklog(project).filter(row => row.originalId);
  assert.equal(variants.length, 2);
  assert.equal(variants[1]!.text, variants[0]!.text.replace("Updated body", "Another body"));
});

test("board snapshots keep cards and verified history while a named session awaits correction", async t => {
  const { project, openBoard } = watchFixture(t);
  const previous = { id: "1".repeat(16), day: "2026-09-01", text: "Verified history" };
  const journal = join(project, ".tasks", "worklog");
  mkdirSync(journal, { recursive: true });
  writeWorklogBlocks(journal, [previous]);
  const month = join(project, ".dev-diary", "2026", "09");
  mkdirSync(month, { recursive: true });
  const name = "2026-09-06--110100--sdl3cs-milestone-2.md";
  const source = join(month, name);
  const id = "sdl3-cs-milestone-2-20260906-110100";
  const text = "# Codex Worklog\n\n- Начат: 2026-09-06T11:01:00+03:00\n\n## Хронология\n\n" +
    oldSessionTurn(id, "Пример", "11:01");

  writeFileSync(source, text.replace("11:01:00", "11:01:01"));
  const issue = await openBoard();
  assert.equal(issue.source, join(".dev-diary", "2026", "09", name));
  assert.equal(issue.reason, "format");
  assert.deepEqual(readProjectWorklog(project), [previous]);
  writeFileSync(source, text);
  assert.equal(await openBoard(), undefined);
  assert.equal(existsSync(source), false);
  const expected = [previous, { id, day: "2026-09-06", text }];
  assert.deepEqual(readProjectWorklog(project), expected);
  assert.equal(await openBoard(), undefined);
  assert.deepEqual(readProjectWorklog(project), expected);

  // Recreate the files left by a stop after SQLite commit but before cleanup.
  mkdirSync(month, { recursive: true });
  writeFileSync(source, text);
  const backups = join(journal, "markdown-backup");
  mkdirSync(backups, { recursive: true });
  writeFileSync(join(backups, worklogHash(text) + ".md"), text);
  writeFileSync(join(backups, name), text);
  const retry = migrateWorklog(project);
  assert.equal(retry.complete, true);
  assert.equal(retry.months[0]?.month, "2026-09");
  assert.equal(retry.months[0]?.added, 0);
  assert.equal(existsSync(source), false);
  assert.equal(existsSync(backups), false);
  assert.deepEqual(readProjectWorklog(project), expected);

  mkdirSync(month, { recursive: true });
  writeFileSync(source, text.replace("Пример", "Конфликт"));
  assert.equal((await openBoard()).reason, "conflict");
  assert.equal(readFileSync(source, "utf8"), text.replace("Пример", "Конфликт"));
  assert.deepEqual(readProjectWorklog(project), expected);
});

test("legacy turns require one intact marker per heading before importing the session", t => {
  const project = fixture(t);
  const month = join(project, ".dev-diary", "2026", "11");
  mkdirSync(month, { recursive: true });
  const source = join(month, oldSessionName);
  const first = oldSessionTurn("1234567890abcdef", "First");
  const id = "sample-20261112-194800";
  const second = oldSessionTurn(id, "Second");
  for (const damaged of [
    second.replace("codex-worklog-turn", "note"),
    second.replace(id, "some-comment"),
    second.replace(id, "sample-20261131-194800"),
    second.replace(id, "sample-20261112-19480a"),
    second.replace(" -->", ""),
    second + "<!-- codex-worklog-turn:broken\n",
    second + "<!-- codex-worklog-turn:1234567890abcdef -->\n",
  ]) {
    const contents = oldSessionHeader + first + damaged;
    writeFileSync(source, contents);
    assert.equal(migrateWorklog(project).issues[0]?.reason, "format");
    assert.equal(readFileSync(source, "utf8"), contents);
    assert.deepEqual(readProjectWorklog(project), []);
  }
  writeFileSync(source, oldSessionHeader + first + second);
  assert.equal(migrateWorklog(project).complete, true);
  assert.deepEqual(readProjectWorklog(project), [
    { id: "1234567890abcdef", day: "2026-11-12", text: oldSessionHeader + first },
    { id, day: "2026-11-12", text: second },
  ]);
});

test("named sessions reject invalid filenames and headers before importing any turns", t => {
  const project = fixture(t);
  const month = join(project, ".dev-diary", "2026", "11");
  mkdirSync(month, { recursive: true });
  for (const [day, time, header, reason] of [
    ["2026-11-31", "194800", oldSessionHeader, "filename"],
    ["2026-11-12", "194860", oldSessionHeader, "filename"],
    ["2026-11-12", "19480a", oldSessionHeader, "filename"],
    ["2026-11-12", "194800", oldSessionHeader.replace("Codex", "Other"), "format"],
    ["2026-11-13", "194800", oldSessionHeader, "format"],
    ["2026-11-12", "194801", oldSessionHeader, "format"],
  ] as const) {
    const name = day + "--" + time + "--sample-session.md";
    const source = join(month, name);
    const contents = header + oldSessionTurn("a".repeat(16), "Rejected");
    writeFileSync(source, contents);
    const result = migrateWorklog(project);
    assert.equal(result.issues[0]?.source, join(".dev-diary", "2026", "11", name));
    assert.equal(result.issues[0]?.reason, reason, name);
    assert.equal(readFileSync(source, "utf8"), contents);
    assert.deepEqual(readProjectWorklog(project), []);
    unlinkSync(source);
  }
});

test("session-named backups import missing turns and verify existing turns without duplicates", t => {
  const project = fixture(t);
  const journal = join(project, ".tasks", "worklog");
  const backups = join(journal, "markdown-backup");
  mkdirSync(backups, { recursive: true });
  const source = join(backups, oldSessionName);
  const blocks = [
    { id: "1".repeat(16), day: "2026-11-12", text: oldSessionHeader + oldSessionTurn("1".repeat(16), "Existing turn") },
    { id: "2".repeat(16), day: "2026-11-12", text: oldSessionTurn("2".repeat(16), "Missing turn") },
    { id: "3".repeat(16), day: "2026-11-13", text: oldSessionTurn("3".repeat(16), "Dated turn", "2026-11-13T08:00+03:00") },
  ];
  const contents = blocks.map(row => row.text).join("\n");
  writeWorklogBlocks(journal, [blocks[0]!]);
  writeFileSync(source, contents);
  writeFileSync(join(backups, worklogHash(contents) + ".md"), contents);

  const result = migrateWorklog(project);
  assert.equal(result.complete, true);
  assert.equal(result.months[0]?.added, 2);
  assert.equal(result.sources.length, 2);
  assert.ok(result.sources.every(row => row.verified === 3 && row.removed));
  assert.equal(existsSync(backups), false);
  assert.deepEqual(readProjectWorklog(project), blocks);

  mkdirSync(backups);
  writeFileSync(source, contents.replaceAll("\n", "\r\n"));
  const retry = migrateWorklog(project);
  assert.equal(retry.complete, true);
  assert.equal(retry.months[0]?.added, 0);
  assert.equal(existsSync(source), false);
  assert.deepEqual(readProjectWorklog(project), blocks);
  assert.deepEqual(migrateWorklog(project).months, []);
});

test("session-named backups survive format, identity and SQLite failures until a verified retry", t => {
  const project = fixture(t);
  const journal = join(project, ".tasks", "worklog");
  const backups = join(journal, "markdown-backup");
  mkdirSync(backups, { recursive: true });
  const source = join(backups, oldSessionName);
  const id = "1".repeat(16);
  const text = oldSessionHeader + oldSessionTurn(id, "Only turn");
  const block = { id, day: "2026-11-12", text };
  const invalidSources = [
    { path: join(backups, oldSessionName.replace("194800", "19x800")), text, reason: "filename" },
    { path: join(backups, oldSessionName.replace("11-12", "11-31")), text, reason: "filename" },
    { path: source, text: text.replace("19:48:00", "19:49:00"), reason: "format" },
    { path: source, text: text.replace(id, id + "x"), reason: "format" },
    { path: join(backups, "f".repeat(64) + ".md"), text, reason: "checksum" },
  ];
  for (const invalid of invalidSources) {
    writeFileSync(invalid.path, invalid.text);
    const result = migrateWorklog(project);
    assert.equal(result.complete, false);
    assert.equal(result.issues[0]?.reason, invalid.reason);
    assert.equal(readFileSync(invalid.path, "utf8"), invalid.text);
    assert.deepEqual(readProjectWorklog(project), []);
    unlinkSync(invalid.path);
  }

  const database = writeWorklogBlocks(journal, [block]).path;
  const conflicts = [
    text.replace("Fixture text", "Different text"),
    text.replace("### 19:48", "### 2026-11-13T19:48+03:00"),
    text.replace("### 19:48", "### 2026-12-01T19:48+03:00"),
  ];
  for (const conflict of conflicts) {
    writeFileSync(source, conflict);
    const result = migrateWorklog(project);
    assert.equal(result.complete, false);
    assert.equal(result.issues[0]?.reason, "conflict");
    assert.equal(result.issues[0]?.id, id);
    assert.equal(readFileSync(source, "utf8"), conflict);
    assert.deepEqual(readProjectWorklog(project), [block]);
  }

  writeFileSync(source, text);
  {
    using db = new DatabaseSync(database);
    for (const [day, body] of [[block.day, "Damaged row"], ["2026-11-13", text]] as const) {
      db.prepare("UPDATE blocks SET day = ?, text = ? WHERE id = ?").run(day, body, id);
      const failed = migrateWorklog(project);
      assert.equal(failed.complete, false);
      assert.equal(failed.issues[0]?.reason, "verification");
      assert.equal(failed.issues[0]?.id, id);
      assert.match(failed.issues[0]!.message, /verification failed/);
      assert.equal(readFileSync(source, "utf8"), text);
      assert.deepEqual(readProjectWorklog(project), [{ id, day, text: body }]);
    }
    db.prepare("UPDATE blocks SET day = ?, text = ? WHERE id = ?").run(block.day, text, id);
  }
  const retry = migrateWorklog(project);
  assert.equal(retry.complete, true);
  assert.equal(retry.months[0]?.added, 0);
  assert.equal(existsSync(source), false);
  assert.deepEqual(readProjectWorklog(project), [block]);

  mkdirSync(backups);
  const sole = {
    id: "2".repeat(16),
    day: "2026-11-12",
    text: oldSessionHeader + oldSessionTurn("2".repeat(16), "Backup is the only copy"),
  };
  writeFileSync(source, sole.text);
  assert.equal(migrateWorklog(project).months[0]?.added, 1);
  assert.equal(existsSync(source), false);
  assert.deepEqual(readProjectWorklog(project), [block, sole]);
});

test("a partial backup without a verified source is reported and preserved until a matching source is verified", t => {
  const project = fixture(t);
  const journal = join(project, ".tasks", "worklog");
  const backups = join(journal, "markdown-backup");
  mkdirSync(backups, { recursive: true });
  const id = "1".repeat(16);
  const text = oldSessionHeader + oldSessionTurn(id, "Restored turn");
  const partial = Buffer.from(text).subarray(0, 40);
  const temporary = join(backups, "." + worklogHash(text) + ".md.01234567-0123-4123-8123-0123456789ab.tmp");
  writeFileSync(temporary, partial);
  const failed = migrateWorklog(project);
  assert.equal(failed.complete, false);
  assert.equal(failed.issues[0]?.reason, "orphaned_backup");
  assert.equal(join(project, failed.issues[0]!.source), temporary);
  assert.deepEqual(readFileSync(temporary), partial);
  assert.deepEqual(readProjectWorklog(project), []);

  const source = join(backups, oldSessionName);
  writeFileSync(source, text);
  const retry = migrateWorklog(project);
  assert.equal(retry.complete, true);
  assert.equal(existsSync(temporary), false);
  assert.equal(existsSync(source), false);
  assert.deepEqual(readProjectWorklog(project), [{ id, day: "2026-11-12", text }]);
});

test("mixed daily diaries keep dates and exact text for timestamped and historical headings", t => {
  const project = fixture(t);
  const journal = join(project, ".tasks", "worklog");
  const day = "2026-11-12";
  const directory = join(journal, "2026", "11");
  const file = join(directory, day + ".md");
  const first = legacy("a".repeat(24), "Timestamped entry");
  const second = legacy("b".repeat(24), "Historical entry").split("\n\n").slice(1).join("\n\n")
    .replace("## 2026-11-12 19:48 +03:00 — Historical entry", "## 2026 - 3 задачи") +
    "\n### Internal section\n\nOriginal text after the entry marker.\n";
  const third = legacy("c".repeat(24), "Quarterly plan").split("\n\n").slice(1).join("\n\n")
    .replace("## 2026-11-12 19:48 +03:00 — Quarterly plan", "## 2026 - Q1 - QA");
  const fourth = legacy("d".repeat(24), "Export notes").split("\n\n").slice(1).join("\n\n")
    .replace("## 2026-11-12 19:48 +03:00 — Export notes", "## 2026_11_13 — export notes");
  const fifth = legacy("e".repeat(24), "Release notes").split("\n\n").slice(1).join("\n\n")
    .replace("## 2026-11-12 19:48 +03:00 — Release notes", "## 2026 11 tasks for the 19:48 release");
  const sixth = legacy("f".repeat(24), "Export reference").split("\n\n").slice(1).join("\n\n")
    .replace("## 2026-11-12 19:48 +03:00 — Export reference", "## 202611-13 — export reference");
  const seventh = legacy("1".repeat(24), "Ticket reference").split("\n\n").slice(1).join("\n\n")
    .replace("## 2026-11-12 19:48 +03:00 — Ticket reference", "## 026-11-13 — ticket reference");
  const contents = [first, second, third, fourth, fifth, sixth, seventh].join("\n");
  mkdirSync(directory, { recursive: true });
  writeFileSync(file, contents);
  const initial = migrateWorklog(project);
  assert.equal(initial.complete, true);
  assert.equal(initial.months[0]?.added, 7);
  assert.equal(existsSync(file), false);
  const entries = [
    { id: "a".repeat(24), day, text: first.slice(first.indexOf("\n\n") + 2) },
    { id: "b".repeat(24), day, text: second },
    { id: "c".repeat(24), day, text: third },
    { id: "d".repeat(24), day, text: fourth },
    { id: "e".repeat(24), day, text: fifth },
    { id: "f".repeat(24), day, text: sixth },
    { id: "1".repeat(24), day, text: seventh },
  ];
  assert.deepEqual(readProjectWorklog(project), entries);

  mkdirSync(directory, { recursive: true });
  writeFileSync(file, contents.replaceAll("\n", "\r\n"));
  const retry = migrateWorklog(project);
  assert.equal(retry.complete, true);
  assert.equal(retry.months[0]?.added, 0);
  assert.equal(existsSync(file), false);
  assert.deepEqual(readProjectWorklog(project), entries);
});

test("an invalid daily timestamp or incomplete historical markers preserve the whole source", t => {
  const project = fixture(t);
  const journal = join(project, ".tasks", "worklog");
  const directory = join(journal, "2026", "11");
  const file = join(directory, "2026-11-12.md");
  mkdirSync(directory, { recursive: true });
  const prefix = legacy("a".repeat(24), "Valid entry") + "\n";
  const second = legacy("b".repeat(24), "Another entry").split("\n\n").slice(1).join("\n\n");
  const original = "## 2026-11-12 19:48 +03:00 — Another entry";
  const cases = [
    ["timestamp", second.replace(original, "## 2026-11-13 19:48 +03:00 — Wrong date")],
    ["timestamp", second.replace(original, "##  2026-11-13 19:48 +03:00 — Wrong date")],
    ["timestamp", second.replace(original, "## 2026- 11-13 19:48 +03:00 — Wrong date")],
    ["timestamp", second.replace(original, "## 2026 -11 - 13 19:48 +03:00 — Wrong date")],
    ["timestamp", second.replace(original, "## 2026–11–13 19:48 +03:00 — Typographic dashes")],
    ["timestamp", second.replace(original, "## 2026-11-1319:48 +03:00 — Missing space")],
    ["timestamp", second.replace(original, "## 2026-11-13_19:48 +03:00 — Underscore between date and time")],
    ["timestamp", second.replace(original, "## 2026-1l-13 19.48 +03:00 — Damaged date and clock")],
    ["timestamp", second.replace(original, "## 2026-1l-13_19.48 +03:00 — Combined damage")],
    ["timestamp", second.replace(original, "## 2026-1l-1319:48 +03:00 — Damaged month and missing space")],
    ["timestamp", second.replace(original, "## 2026-11_13 19:48 +03:00 — Underscore before day")],
    ["timestamp", second.replace(original, "## 2026-11 13 19:48 +03:00 — Space before day")],
    ["timestamp", second.replace(original, "## 2026 11-13 19:48 +03:00 — Space before month")],
    ["timestamp", second.replace(original, "## 202611-13 19:48 +03:00 — Joined year and month")],
    ["timestamp", second.replace(original, "## 026-11-13 19:48 +03:00 — Short year")],
    ["timestamp", second.replace(original, "## 26-11-13 19:48 +03:00 — Two-digit year")],
    ["timestamp", second.replace(original, "## 20266-11-13 19:48 +03:00 — Long year")],
    ["timestamp", second.replace(original, "## 02x 1l_1319.48 +03:00 — Damaged year and separators")],
    ["timestamp", second.replace(original, "## 2026-1113 19:48 +03:00 — Joined month and day")],
    ["timestamp", second.replace(original, "## 20261113 19:48 +03:00 — Joined date fields")],
    ["timestamp", second.replace(original, "## 2026111319.48 +03:00 — Joined date and clock")],
    ["timestamp", second.replace(original, "## 2026 1l\t1319.48 +03:00 — Mixed missing separators")],
    ["timestamp", second.replace(original, "## 2026_11-13 19:48 +03:00 — Underscore before month")],
    ["timestamp", second.replace(original, "## 2026_1l_1319.48 +03:00 — Mixed separator and field damage")],
    ["timestamp", second.replace(original, "## 2026–1l–1319.48 +03:00 — Damaged date and clock separators")],
    ["timestamp", second.replace(original, "## 2026–11–1219:48 +03:00 — Mixed defects")],
    ["timestamp", second.replace(original, "## 2026 — 11 − 12 19:48 +03:00 — Mixed separators")],
    ["timestamp", second.replace(original, "## 2026.11.13 19:48 +03:00 — Dots in date")],
    ["timestamp", second.replace(original, "## 2026-11 19:48 +03:00 — Missing day")],
    ["timestamp", second.replace(original, "## 19:xx +03:00 — Missing date and damaged time")],
    ["timestamp", second.replace(original, "##\u00a02026-11-12 19:48 +03:00 — Invalid separator")],
    ["timestamp", second.replace(original, "##\u00a02026- 11-13 19:48 +03:00 — Both defects")],
    ["timestamp", second.replace(original, "##\t2026-11-13 19:48 +03:00 — Wrong date")],
    ["timestamp", second.replace(original, "## \u00a02026-11-13 19:48 +03:00 — Invalid separator")],
    ["timestamp", second.replace(original, "## 2026-11-12 19:4x +03:00 — Damaged time")],
    ["timestamp", second.replace(original, "## \t 2026-11-12 19:4x +03:00 — Damaged time")],
    ["timestamp", second.replace(original, "## 2026-x1-12 19:48 +03:00 — Damaged date")],
    ["timestamp", second.replace(original, "## 2026-11-12 19:48 +0x:00 — Damaged offset")],
    ["format", second.replace(original, "## Historical").replace(" turn:old", "")],
    ["format", second.replace(original, "## Historical").replace("b".repeat(24), "bad-id")],
    ["format", second.replace(original, "## ")],
  ];
  for (const [reason, block] of cases) {
    const contents = Buffer.from((prefix + block).replaceAll("\n", "\r\n"));
    writeFileSync(file, contents);
    const result = migrateWorklog(project);
    const heading = block.split("\n", 1)[0];
    assert.equal(result.complete, false, heading);
    assert.equal(result.issues[0]?.reason, reason, heading);
    assert.deepEqual(readFileSync(file), contents);
    assert.deepEqual(readProjectWorklog(project), []);
  }
  const corrected = second.replace(original, "##  2026-11-12 19:48 +03:00 — Corrected date");
  const byTab = legacy("c".repeat(24), "Tab separator").split("\n\n").slice(1).join("\n\n")
    .replace("## ", "##\t");
  const historical = legacy("d".repeat(24), "Historical").split("\n\n").slice(1).join("\n\n")
    .replace("## 2026-11-12 19:48 +03:00 — ", "## \t ");
  const repaired = prefix + corrected + "\n" + byTab + "\n" + historical;
  writeFileSync(file, repaired);
  assert.equal(migrateWorklog(project).months[0]?.added, 4);
  assert.equal(existsSync(file), false);
  const entries = readProjectWorklog(project);
  assert.deepEqual(entries.slice(1), [
    { id: "b".repeat(24), day: "2026-11-12", text: corrected },
    { id: "c".repeat(24), day: "2026-11-12", text: byTab },
    { id: "d".repeat(24), day: "2026-11-12", text: historical },
  ]);

  mkdirSync(directory, { recursive: true });
  writeFileSync(file, repaired);
  const retry = migrateWorklog(project);
  assert.equal(retry.complete, true);
  assert.equal(retry.months[0]?.added, 0);
  assert.equal(retry.months[0]?.verified, 4);
  assert.equal(existsSync(file), false);
  assert.deepEqual(readProjectWorklog(project), entries);
});

test("migration identifies the affected SQLite month and preserves the source until retry", t => {
  const project = fixture(t);
  const journal = join(project, ".tasks", "worklog");
  const backups = join(journal, "markdown-backup");
  mkdirSync(backups, { recursive: true });
  const source = join(backups, oldSessionName);
  const contents = oldSessionHeader + oldSessionTurn("1".repeat(16), "Only copy");
  writeFileSync(source, contents);
  const database = join(journal, "2026-11.sqlite");
  mkdirSync(database);
  const inaccessible = migrateWorklog(project);
  assert.equal(inaccessible.complete, false);
  assert.equal(inaccessible.issues[0]?.reason, "database_failed");
  assert.equal(inaccessible.issues[0]?.month, "2026-11");
  assert.match(inaccessible.issues[0]!.message, /Expected a regular Worklog file/);
  assert.equal(readFileSync(source, "utf8"), contents);
  rmdirSync(database);
  const damaged = Buffer.alloc(256, 0x41);
  writeFileSync(database, damaged);
  const failed = migrateWorklog(project);
  assert.equal(failed.complete, false);
  assert.equal(failed.issues[0]?.reason, "database_invalid");
  assert.equal(failed.issues[0]?.month, "2026-11");
  assert.equal(readFileSync(source, "utf8"), contents);
  assert.deepEqual(readFileSync(database), damaged);
  unlinkSync(database);
  assert.equal(migrateWorklog(project).months[0]?.added, 1);
  assert.equal(existsSync(source), false);
});

test("operation facts survive interruption, missing card, restart and delivery failures without raw data", async t => {
  const root = fixture(t);
  const log = boardWorklog(root, "executor", "T-0042");
  log.start("thread", "turn");
  const event = { method: "item/completed", params: { threadId: "thread", turnId: "turn", item: {
    id: "failed-command", type: "commandExecution", status: "completed", exitCode: 7,
    command: "secret-command", aggregatedOutput: "secret-output",
  } } };
  log.observe(event, "thread"); log.observe(event, "thread");
  log.finish();
  const text = read(root);
  assert.equal(text.match(/exitCode=7/g)?.length, 1);
  assert.match(text, /interrupted or disconnected/);
  assert.doesNotMatch(text, /secret-command|secret-output/);
  // There never was a physical card: its identity remains a label.
  assert.match(text, /executor T-0042/);
  const reopened = boardWorklog(root, "executor", "T-0042");
  reopened.start("thread", "turn"); reopened.observe(event, "thread");
  assert.equal(read(root), text);
  const changed = structuredClone(event); changed.params.item.exitCode = 8;
  assert.throws(() => reopened.observe(changed, "thread"), /Conflicting Worklog event identity/);
  assert.equal(read(root), text);
  assert.equal(readdirSync(join(root, ".tasks", "pending")).filter(file => file.endsWith(".json")).length, 1);

  const blocked = fixture(t);
  writeFileSync(join(blocked, ".tasks", "worklog"), "unavailable");
  const failed = boardWorklog(blocked, "manager"); failed.start("manager", "failed");
  assert.throws(() => failed.fact("operation", "operation completed; outcome observed"));
  assert.equal(readdirSync(join(blocked, ".tasks", "pending")).filter(file => file.endsWith(".json")).length, 1);
  unlinkSync(join(blocked, ".tasks", "worklog"));
  boardWorklog(blocked, "reviewer").start("next", "next");
  assert.match(read(blocked), /operation completed/);
  assert.equal(readdirSync(join(blocked, ".tasks", "pending")).filter(file => file.endsWith(".json")).length, 0);
});

test("parallel role processes append to one project journal", async t => {
  const root = fixture(t);
  const module = new URL("../src/desktop/board-worklog.ts", import.meta.url).href;
  await Promise.all(["manager", "executor", "reviewer"].map(role => new Promise<void>((resolve, reject) => {
    const code = `import {boardWorklog} from ${JSON.stringify(module)}; const log=boardWorklog(${JSON.stringify(root)},${JSON.stringify(role)}); log.start(${JSON.stringify(role)},'parallel'); log.fact('check','completed');`;
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", code], { windowsHide: true });
    let error = ""; child.stderr.on("data", chunk => error += chunk);
    child.on("error", reject); child.on("exit", status => status === 0 ? resolve() : reject(new Error(error)));
  })));
  assert.equal(read(root).match(/codex-worklog-entry:/g)?.length, 3);
  for (const role of ["manager", "executor", "reviewer"]) assert.match(read(root), new RegExp("ai-taskboard-role:" + role));
});

test("archive publication preserves both months across interruption and a late delivery", async t => {
  const project = fixture(t);
  const root = join(project, ".tasks", "worklog");
  const storage = worklogStorage(project, false);
  const base = {
    threadId: "archive", turnId: "old", stamp: "2026-10-31 23:58 +03:00", role: "reviewer" as const, taskId: "T-0042",
    submission: { language: "ru", entries: [{
      title: "Проверили журнал доски", context: ["Контекст"], timeline: [{ time: null, items: ["Проверили."] }],
      changes: ["Изменили."], decisions: ["Решили."], checks: ["Сверили."], next_steps: ["Завершили."],
      artifacts: [], supersedes: [],
    }] },
  };
  const old = storage.persist(base);
  const options = { month: "2026-10", taskId: "T-0042", search: "ЖУРНАЛ" };
  const before = readWorklogBlocks(root, options);
  const packed = old.path + ".gz";
  await archiveWorklog(root, "2026-10");
  assert.equal(existsSync(packed), false);

  mkdirSync(packed);
  await assert.rejects(archiveWorklog(root, "2026-11"), /Expected a regular Worklog file/);
  assert.ok(existsSync(old.path));
  assert.deepEqual(readWorklogBlocks(root, options), before);
  assert.equal(readdirSync(root).some(name => name.includes(".sqlite.gz.") && name.includes(".tmp")), false);
  rmdirSync(packed);

  const abandoned = join(root, ".2026-10.sqlite.gz.00000000-0000-4000-8000-000000000000.tmp.sqlite");
  writeFileSync(abandoned, "interrupted verification");
  const archiving = archiveWorklog(root, "2026-11");
  const current = storage.persist({ ...base, turnId: "current", stamp: "2026-11-01 00:01 +03:00" });
  await archiving;
  assert.ok(existsSync(current.path));
  assert.ok(existsSync(packed));
  assert.equal(existsSync(old.path), false);
  assert.equal(existsSync(abandoned), false);
  assert.deepEqual(readWorklogBlocks(root, options), before);

  storage.persist({ ...base, turnId: "late", stamp: "2026-10-31 23:59 +03:00" });
  const previousArchive = readFileSync(packed);
  const racingArchive = archiveWorklog(root, "2026-11");
  storage.persist({ ...base, turnId: "racing", stamp: "2026-10-31 23:59 +03:00" });
  await racingArchive;
  assert.ok(existsSync(old.path));
  assert.deepEqual(readFileSync(packed), previousArchive);
  assert.equal(readWorklogBlocks(root, options).length, 3);

  await archiveWorklog(root, "2026-11");
  assert.equal(existsSync(old.path), false);
  const after = readWorklogBlocks(root, options);
  assert.equal(after.length, 3);
  assert.deepEqual(after[0], before[0]);
  assert.equal(storage.persist({ ...base, stamp: worklogMonth() + "-01 03:02 +03:00" }).path, packed);
});

const delivery = {
  threadId: "recovery", turnId: "before-crash", stamp: "2000-01-02 10:00 +00:00",
  role: "executor" as const,
  submission: { language: "en", entries: [{
    title: "Verified recovery result",
    context: ["Context."],
    timeline: [{ time: null, items: ["Recovered."] }],
    changes: ["Changed."],
    decisions: ["Decided."],
    checks: ["Checked."],
    next_steps: ["Complete."],
    artifacts: [],
    supersedes: [],
  }] },
};

for (const background of [false, true]) {
  test(`pending Worklog conflict preserves both texts and retries only the first (background=${background})`, async t => {
    const project = fixture(t);
    const root = join(project, ".tasks", "worklog");
    const pending = join(project, ".tasks", "pending");
    const path = worklogStorage(project).pendingPath(delivery);
    const log = boardWorklog(project, "executor", undefined, background);
    writeFileSync(root, "unavailable");
    log.start(delivery.threadId, delivery.turnId);
    const first = delivery.submission;
    const second = structuredClone(first);
    second.entries[0]!.title = "Alternative recovery result";
    const failed = await log.submit(first);
    assert.ok(!failed.ok && failed.error.code === "WORKLOG_WRITE_FAILED");
    const bytes = readFileSync(path, "utf8");
    assert.equal((await log.submit(first)).ok, false);
    const conflict = await log.submit(second);
    assert.ok(!conflict.ok && conflict.error.code === "INVALID_WORKLOG");
    assert.match(conflict.error.message, /WORKLOG_STAGED_CONFLICT.*retry/i);
    const files = readdirSync(pending).filter(file => file.endsWith(".json"));
    assert.equal(files.length, 2);
    const alternate = files.find(file => file.startsWith("worklog-conflict-"));
    assert.ok(alternate && conflict.error.message.includes(alternate));
    const readAlternate = () => JSON.parse(readFileSync(join(pending, alternate), "utf8")).submission;
    assert.deepEqual(readAlternate(), second);
    assert.equal(readFileSync(path, "utf8"), bytes);
    assert.deepEqual(JSON.parse(bytes).submission, first);
    assert.equal(readFileSync(root, "utf8"), "unavailable");
    unlinkSync(root);
    const next = boardWorklog(project, "executor", undefined, background);
    next.start("next", "independent");
    assert.ok((await next.submit(first)).ok);
    next.finish();
    await next.drain();
    const rows = readProjectWorklog(project);
    assert.equal(rows.length, 2);
    assert.equal(rows.filter(row => row.text.includes("turn:before-crash ")).length, 1);
    assert.ok(rows.every(row => row.text.includes(first.entries[0]!.title) && !row.text.includes(second.entries[0]!.title)));
    assert.equal(existsSync(path), false);
    assert.deepEqual(readAlternate(), second);
    const receipt = await log.submit(first);
    assert.ok(receipt.ok);
    assert.partialDeepStrictEqual(receipt.data, { recorded: true, staged: false });
    assert.deepEqual(readProjectWorklog(project), rows);
  });
}

function journalCli(project: string, preload: string[] = []) {
  return (...args: string[]) => {
    const result = spawnSync(process.execPath, [
      "--disable-warning=ExperimentalWarning", ...preload, "src/cli/main.ts", "--project", project, "--json", ...args,
    ], { encoding: "utf8", windowsHide: true, env: { ...process.env, GIT_CEILING_DIRECTORIES: project } });
    assert.ifError(result.error);
    return { status: result.status, reply: JSON.parse(result.stdout), warnings: result.stderr };
  };
}

test("CLI retains the pending operation result when reporting a SQLite failure and retries it on restart", t => {
  const project = temporaryProject(t);
  const cli = journalCli(project);
  assert.equal(cli("init").status, 0);
  const fault = `
    import { StatementSync } from "node:sqlite";
    const run = StatementSync.prototype.run;
    StatementSync.prototype.run = function (...args) {
      if (String(args[3]).includes("archive: completed")) {
        throw new Error("simulated disk failure");
      }
      return run.apply(this, args);
    };
  `;
  const blocked = journalCli(project, ["--import", "data:text/javascript," + encodeURIComponent(fault)]);
  const result = blocked("archive", "sweep");
  assert.equal(result.status, 1);
  assert.match(result.reply.error.message, /simulated disk failure/);
  assert.match(result.warnings, /WORKLOG_STAGED_CONFLICT/);
  const pending = join(project, ".tasks", "pending");
  const files = readdirSync(pending).filter(name => name.endsWith(".json"));
  assert.equal(files.length, 2);
  const original = files.find(name => /^worklog-[a-f0-9]{24}\.json$/.test(name));
  const alternate = files.find(name => name.startsWith("worklog-conflict-"));
  assert.ok(original && alternate);
  assert.match(readFileSync(join(pending, original), "utf8"), /archive: completed/);
  const bytes = readFileSync(join(pending, alternate), "utf8");
  assert.match(bytes, /archive: failed/);
  assert.doesNotMatch(read(project), /archive: (completed|failed)/);
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = cli("submit", "T-9999");
    assert.equal(retry.warnings, "");
    assert.equal(existsSync(join(pending, original)), false);
    assert.equal(readFileSync(join(pending, alternate), "utf8"), bytes);
    const text = read(project);
    assert.equal(text.match(/archive: completed/g)?.length, 1);
    assert.doesNotMatch(text, /archive: failed/);
    assert.match(text, /submit: started/);
  }
});

test("CLI retries isolate a conflicting fact once and recover the next delivery across restarts", t => {
  const project = temporaryProject(t);
  const cli = journalCli(project);
  assert.equal(cli("init").status, 0);
  const submit = () => cli("submit", "T-9999");
  const baseline = submit();
  assert.equal(baseline.status, 1);
  assert.equal(baseline.warnings, "");
  const storage = worklogStorage(project, false);
  const fact = { ...delivery, turnId: "turn_fact_operation", stamp: worklogMonth() + "-01 10:00 +00:00" };
  const saved = storage.persist(fact);
  const original = readProjectWorklog(project).find(block => block.id === saved.entry_ids[0]);
  assert.ok(original);
  const conflict = structuredClone(fact);
  conflict.submission.entries[0]!.title = "Conflicting operation result";
  const pending = join(project, ".tasks", "pending");
  const bytes = JSON.stringify(conflict, null, 2);
  writeFileSync(storage.pendingPath(fact), bytes);
  writeFileSync(storage.pendingPath(delivery), JSON.stringify(delivery));

  const first = submit();
  assert.deepEqual({ ...first, warnings: "" }, baseline);
  assert.match(first.warnings, new RegExp("Conflicting Worklog event identity. WORKLOG_ID_CONFLICT: " + original.id));
  assert.equal(first.warnings.match(/WORKLOG_ID_CONFLICT/g)?.length, 1);
  assert.deepEqual(submit(), baseline);
  const files = readdirSync(pending).filter(name => name.endsWith(".json"));
  assert.equal(files.length, 1);
  assert.equal(readFileSync(join(pending, files[0]!), "utf8"), bytes);
  assert.equal(existsSync(storage.pendingPath(fact)), false);
  assert.deepEqual(storage.persist(fact).entry_ids, saved.entry_ids);
  const rows = readProjectWorklog(project);
  assert.deepEqual(rows.filter(block => block.id === original.id), [original]);
  assert.equal(rows.filter(block => block.text.includes("turn:before-crash ")).length, 1);
});

test("a crash after SQLite ATTACH leaves accepted history readable and other months archivable", async t => {
  const project = fixture(t);
  const root = join(project, ".tasks", "worklog");
  const storage = worklogStorage(project, false);
  const accepted = storage.persist({ ...delivery, turnId: "accepted", stamp: "2000-02-02 10:00 +00:00" });
  const worklog = new URL("../src/desktop/board-worklog.ts", import.meta.url).href;
  const script = [
    'import { DatabaseSync } from "node:sqlite";',
    'const exec = DatabaseSync.prototype.exec;',
    'DatabaseSync.prototype.exec = function (sql) {',
    '  if (sql.includes("CREATE TABLE IF NOT EXISTS journal.blocks")) process.exit(77);',
    '  return exec.call(this, sql);',
    '};',
    'const { worklogStorage } = await import(' + JSON.stringify(worklog) + ');',
    'worklogStorage(' + JSON.stringify(project) + ', false).persist(' + JSON.stringify(delivery) + ');',
  ].join("\n");
  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], {
    encoding: "utf8", windowsHide: true,
  });
  assert.equal(child.status, 77, child.stderr);
  assert.equal(readFileSync(join(root, "2000-01.sqlite")).length, 0);
  assert.deepEqual(readWorklogBlocks(root).map(block => block.id), accepted.entry_ids);
  assert.equal(readWorklogBlocks(root, { search: "RECOVERY" }).length, 1);

  await archiveWorklog(root, "2000-03");
  assert.equal(existsSync(join(root, "2000-01.sqlite")), false);
  assert.equal(existsSync(accepted.path + ".gz"), true);
  assert.deepEqual(readWorklogBlocks(root).map(block => block.id), accepted.entry_ids);

  const restarted = worklogStorage(project, false);
  restarted.retry();
  const recovered = restarted.persist(delivery);
  assert.deepEqual(readWorklogBlocks(root).map(block => block.id), [...recovered.entry_ids, ...accepted.entry_ids]);
  assert.equal(existsSync(restarted.pendingPath(delivery)), false);
});

test("current Worklog submissions commit while a closed month waits for its restoration file", async t => {
  const project = fixture(t);
  const root = join(project, ".tasks", "worklog");
  const storage = worklogStorage(project, false);
  const original = storage.persist(delivery);
  await archiveWorklog(root);
  assert.equal(existsSync(original.path + ".gz"), true);

  const control = join(root, ".restore-work", "2000-01");
  mkdirSync(control, { recursive: true });
  const lock = new DatabaseSync(join(control, ".lock.sqlite"));
  lock.exec("BEGIN IMMEDIATE");
  const late = { ...delivery, turnId: "late" };
  const lateReceipt = backgroundWorklog({ project, staged: late });
  let lateFinished = false;
  void lateReceipt.then(() => { lateFinished = true; }, () => { lateFinished = true; });
  const current = boardWorklog(project, "manager", undefined, true);
  try {
    const deadline = Date.now() + 6000;
    while (!existsSync(storage.pendingPath(late)) && Date.now() < deadline) {
      await wait(20);
    }
    assert.equal(existsSync(storage.pendingPath(late)), true);
    assert.equal(existsSync(original.path), false);
    current.start("concurrent", "current");
    const timeout = new AbortController();
    try {
      const receipt = await Promise.race([
        current.submit(delivery.submission),
        wait(6000, undefined, { signal: timeout.signal }).then(() => {
          throw new Error("Current Worklog writer waited for the closed month.");
        }),
      ]);
      assert.equal(receipt.ok, true);
      current.fact("checked", "Current turn verification finished");
      current.finish("completed");
      await Promise.race([
        current.drainTurn(),
        wait(6000, undefined, { signal: timeout.signal }).then(() => {
          throw new Error("Finishing the turn waited for unrelated Worklog recovery.");
        }),
      ]);
      assert.equal(lateFinished, false);
      assert.equal(readWorklogBlocks(root, { month: worklogMonth() }).length, 3);
    } finally {
      timeout.abort();
    }
  } finally {
    lock.close();
    await lateReceipt;
    await current.drain();
  }
  assert.equal(existsSync(storage.pendingPath(late)), false);
  assert.equal(readWorklogBlocks(root, { month: "2000-01" }).length, 2);
  assert.deepEqual(readdirSync(control), [".lock.sqlite"]);
});

test("synchronizing the restored SQLite image leaves the shared Worklog lock free", async t => {
  const project = fixture(t);
  const root = join(project, ".tasks", "worklog");
  const storage = worklogStorage(project, false);
  storage.persist(delivery);
  await archiveWorklog(root);
  const release = join(project, "release-fsync");
  const worklog = new URL("../src/desktop/board-worklog.ts", import.meta.url).href;
  const script = [
    'import fs from "node:fs";',
    'import { basename } from "node:path";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const open = fs.openSync;',
    'const sync = fs.fsyncSync;',
    'let image;',
    'fs.openSync = function (path, ...args) {',
    '  const fd = open(path, ...args);',
    '  if (typeof path === "string" && basename(path).startsWith(".month.sqlite.")) image = fd;',
    '  return fd;',
    '};',
    'fs.fsyncSync = function (fd) {',
    '  if (fd === image) {',
    '    fs.writeSync(1, "restoring\\n");',
    '    const signal = new Int32Array(new SharedArrayBuffer(4));',
    '    const deadline = Date.now() + 12000;',
    '    while (!fs.existsSync(' + JSON.stringify(release) + ')) {',
    '      if (Date.now() > deadline) process.exit(78);',
    '      Atomics.wait(signal, 0, 0, 20);',
    '    }',
    '    image = undefined;',
    '  }',
    '  return sync(fd);',
    '};',
    'syncBuiltinESMExports();',
    'const { worklogStorage } = await import(' + JSON.stringify(worklog) + ');',
    'worklogStorage(' + JSON.stringify(project) + ', false).persist(' +
      JSON.stringify({ ...delivery, turnId: "late-at-fsync" }) + ');',
  ].join("\n");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], {
    windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "close");
  try {
    const [message] = await Promise.race([once(child.stdout, "data"), exited]);
    assert.equal(String(message).trim(), "restoring");
    const current = storage.persist({
      ...delivery, turnId: "current-at-fsync", stamp: worklogMonth() + "-01 10:00 +00:00",
    });
    assert.deepEqual(readWorklogBlocks(root, { month: worklogMonth() }).map(block => block.id), current.entry_ids);
    assert.equal(child.exitCode, null);
  } finally {
    writeFileSync(release, "");
    const [code] = await exited;
    assert.equal(code, 0);
  }
  assert.equal(readWorklogBlocks(root, { month: "2000-01" }).length, 2);
});
