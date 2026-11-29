import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, unlinkSync, existsSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { boardWorklog, worklogStorage } from "../src/desktop/board-worklog.ts";
import { migrateWorklog, removeMigratedWorklog } from "../src/cli/worklog-migration.ts";
import { archiveWorklog, readWorklogBlocks, worklogMonth } from "../src/cli/worklog-sqlite.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "taskboard-journal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".tasks"));
  writeFileSync(join(root, ".tasks", "board.json"), JSON.stringify({ settings: { boardType: "manual" } }));
  return root;
}
function read(root: string) {
  return readWorklogBlocks(join(root, ".tasks", "worklog")).map(block => block.text).join("");
}
const legacy = (id: string, text: string) => `# Codex Worklog — 2026-11-12\n\n## 2026-11-12 19:48 +03:00 — ${text}\n\n<!-- codex-worklog-session:old turn:old -->\n\nOriginal content\n\n<!-- codex-worklog-entry:${id} -->\n`;

test("daily parts migrate and preserve replay, corrections and later imports", t => {
  const root = fixture(t);
  const month = join(root, ".tasks", "worklog", "2026", "11");
  mkdirSync(month, { recursive: true });
  const day = join(month, "2026-11-12.md");
  const original = legacy("a".repeat(24), "Old result");
  writeFileSync(day, original);
  writeFileSync(join(month, "2026-11-12.part-2.md"), legacy("c".repeat(24), "Part two"));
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
  assert.equal(readFileSync(day, "utf8"), original);
  assert.equal(storage.persist({ ...base, stamp: "2026-11-13 02:00 +03:00" }).path, saved.path);
  storage.persist({ ...base, turnId: "correction", stamp: "2026-11-13 02:00 +03:00",
    submission: { ...base.submission, entries: [{ ...base.submission.entries[0]!, supersedes: saved.entry_ids }] } });
  assert.match(read(root), new RegExp(saved.entry_ids[0]!));
  const source = join(root, ".dev-diary", "2026", "11", "2026-11-12.md");
  mkdirSync(join(root, ".dev-diary", "2026", "11"), { recursive: true });
  writeFileSync(source, legacy("b".repeat(24), "Migrated result"));
  assert.equal(migrateWorklog(root).months[0]?.destination, saved.path);
  assert.equal(migrateWorklog(root).months[0]?.added, 0);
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

test("migration preserves bytes of blocks, current entries and sources; repeat and conflict", t => {
  const root = fixture(t);
  const source = join(root, ".dev-diary");
  mkdirSync(join(source, "2026", "11"), { recursive: true });
  const path = join(source, "2026", "11", "2026-11-12.md");
  const text = legacy("a".repeat(24), "Old result") + "Legacy text after the identity marker.\n";
  writeFileSync(path, text);
  const first = migrateWorklog(root);
  assert.equal(first.months[0]?.added, 1);
  assert.equal(read(root), text.slice(text.indexOf("\n\n") + 2));
  assert.equal(migrateWorklog(root).months[0]?.added, 0);
  assert.equal(readFileSync(path, "utf8"), text);
  const previous = read(root);
  writeFileSync(path, text.replace("Original content", "Conflicting content"));
  assert.throws(() => migrateWorklog(root), /WORKLOG_ID_CONFLICT/);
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
  rmdirSync(packed);

  const archiving = archiveWorklog(root, "2026-11");
  const current = storage.persist({ ...base, turnId: "current", stamp: "2026-11-01 00:01 +03:00" });
  await archiving;
  assert.ok(existsSync(current.path));
  assert.ok(existsSync(packed));
  assert.equal(existsSync(old.path), false);
  assert.deepEqual(readWorklogBlocks(root, options), before);

  storage.persist({ ...base, turnId: "late", stamp: "2026-10-31 23:59 +03:00" });
  await archiveWorklog(root, "2026-11");
  assert.equal(existsSync(old.path), false);
  const after = readWorklogBlocks(root, options);
  assert.equal(after.length, 2);
  assert.deepEqual(after[0], before[0]);
  assert.equal(storage.persist({ ...base, stamp: worklogMonth() + "-01 03:02 +03:00" }).path, packed);
});
