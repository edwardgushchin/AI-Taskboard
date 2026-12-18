import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { initializeBoard, sha256, withRuntimeLock } from "../src/cli/storage.ts";
import { createTask } from "../src/cli/tasks.ts";
import { callCli } from "../src/desktop/cli.ts";
import { recoverStageJournal } from "../src/desktop/stage-run-recovery.ts";
import { compactStageRunHistory } from "../src/desktop/stage-run-compaction.ts";

function fixture(t: TestContext) {
  const project = mkdtempSync(join(tmpdir(), "taskboard-atomic-recovery-"));
  t.after(() => rmSync(project, { recursive: true }));
  const board = join(project, ".tasks");
  const folder = join(board, "stage-run-history", "T-0001", "work");
  mkdirSync(folder, { recursive: true });
  const session = randomUUID();
  const name = session + ".json";
  const source = join(folder, name);
  const data = JSON.stringify([{ id: "result", stageSessionId: session, type: "agentMessage",
    title: "", text: "Единственная копия", status: "completed" }]);
  return { project, board, folder, session, name, source, data };
}

test("reopening after fsync prunes only published copies of interrupted writes", async t => {
  const { project, folder, name, source, data } = fixture(t);
  const storage = new URL("../src/cli/storage.ts", import.meta.url).href;
  const interrupt = () => {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e",
      `import { writeAtomic } from ${JSON.stringify(storage)};
       writeAtomic(process.argv[1], process.argv[2], () => process.exit(73));`, source, data],
    { windowsHide: true, encoding: "utf8" });
    assert.equal(child.status, 73, child.stderr);
  };
  interrupt();
  const [only] = readdirSync(folder);
  await compactStageRunHistory(project);
  assert.deepEqual(readdirSync(folder), [only]);
  assert.equal(readFileSync(join(folder, only), "utf8"), data);

  const archive = source + ".gz";
  writeFileSync(archive, gzipSync(data));
  for (let cycle = 0; cycle < 3; cycle++) {
    interrupt();
    await compactStageRunHistory(project);
    assert.deepEqual(readdirSync(folder), [name + ".gz"]);
  }
});

test("reopening preserves divergent, incomplete and sole compressed journals", async t => {
  const { project, folder, name, source, data } = fixture(t);
  const scratch = (base: string) => join(folder, "." + base + "." + randomUUID() + ".tmp");
  const soleSession = randomUUID();
  const sole = scratch(soleSession + ".json.gz");
  const partial = scratch(name + ".gz");
  const divergent = scratch(name);
  const duplicate = scratch(name + ".gz");
  const live = scratch(name);
  const lookalike = join(folder, "." + name + ".not-a-uuid.tmp");
  writeFileSync(sole, gzipSync(data.replace(name.slice(0, -5), soleSession)));
  writeFileSync(partial, "partial");
  writeFileSync(divergent, data + "\n");
  writeFileSync(duplicate, gzipSync(data, { level: 1 }));
  writeFileSync(live, data);
  writeFileSync(lookalike, data);
  writeFileSync(source + ".gz", gzipSync(data));
  writeFileSync(source + ".writer", JSON.stringify(process.pid));
  await compactStageRunHistory(project);
  assert.ok(existsSync(live));
  writeFileSync(source + ".writer", JSON.stringify("closed"));
  await compactStageRunHistory(project);
  assert.ok(existsSync(sole));
  assert.equal(readFileSync(partial, "utf8"), "partial");
  assert.equal(readFileSync(divergent, "utf8"), data + "\n");
  assert.equal(readFileSync(lookalike, "utf8"), data);
  assert.ok(!existsSync(duplicate));
  assert.ok(!existsSync(live));
});

test("explicit restoration rechecks the session, snapshot and digest under the writer lock", async t => {
  const { project, board, folder, session, name, source, data } = fixture(t);
  const location = { root: project, directory: board, repository: null };
  const task = createTask("T-0001", { actor: "user", title: "Recovered activity" });
  task.history.push({ at: new Date().toISOString(), action: "expert-stage", actor: "agent",
    expertStageRun: { phase: "work", key: "verify", state: "done", sessionId: session } });
  initializeBoard(location, store => store.create(task));
  const file = "." + name + "." + randomUUID() + ".tmp";
  const candidate = join(folder, file);
  writeFileSync(candidate, data);
  const fields = { phase: "work", file };
  const args = ["doctor", "stage-journal", task.id];
  const preview = await callCli<{ sha256: string; restored: boolean }>(project, args, fields);
  assert.ok(preview.ok, JSON.stringify(preview));
  assert.equal(preview.data.restored, false);
  assert.equal(preview.data.sha256, sha256(Buffer.from(data)));
  const apply = { ...fields, apply: true, sha256: preview.data.sha256 };
  const restore = () => recoverStageJournal(location, task, apply);
  assert.throws(() => withRuntimeLock(board, restore), { code: "BOARD_BUSY" });
  writeFileSync(source + ".writer", JSON.stringify(process.pid));
  assert.throws(restore, { code: "BOARD_BUSY" });
  unlinkSync(source + ".writer");
  const other = join(folder, "." + name + "." + randomUUID() + ".tmp");
  writeFileSync(other, data);
  assert.throws(restore, { code: "TARGET_CHANGED" });
  unlinkSync(other);
  writeFileSync(candidate, data + "\n");
  assert.throws(restore, { code: "TARGET_CHANGED" });
  writeFileSync(candidate, JSON.stringify([{ stageSessionId: session }]));
  assert.throws(restore, { code: "CORRUPT_STORAGE" });
  writeFileSync(candidate, data.replace(session, randomUUID()));
  assert.throws(restore, { code: "CORRUPT_STORAGE" });
  writeFileSync(candidate, data);
  assert.throws(() => recoverStageJournal(location, { ...task, history: [] }, apply), { code: "INVALID_INPUT" });
  writeFileSync(source + ".gz", gzipSync("newer"));
  writeFileSync(source + ".writer", JSON.stringify(process.pid));
  assert.throws(restore, { code: "TARGET_CHANGED" });
  unlinkSync(source + ".writer");
  assert.equal(readFileSync(candidate, "utf8"), data);
  unlinkSync(source + ".gz");
  assert.equal(existsSync(source), false);
  const denied = t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("access denied"), { code: "EACCES" }); });
  syncBuiltinESMExports();
  try {
    assert.throws(restore, { code: "EACCES" });
    assert.equal(existsSync(source), false);
    assert.equal(readFileSync(candidate, "utf8"), data);
  } finally {
    denied.mock.restore();
    syncBuiltinESMExports();
  }
  const restored = await callCli<{ restored: boolean }>(project, args, apply);
  assert.ok(restored.ok, JSON.stringify(restored));
  assert.equal(restored.data.restored, true);
  assert.equal(readFileSync(source, "utf8"), data);
  assert.equal(existsSync(candidate), false);
  unlinkSync(source);
  const gzFile = "." + name + ".gz." + randomUUID() + ".tmp";
  const gzBytes = gzipSync(data);
  writeFileSync(join(folder, gzFile), gzBytes);
  const compressed = recoverStageJournal(location, task, { phase: "work", file: gzFile, apply: true, sha256: sha256(gzBytes) });
  assert.equal(compressed.restored, true);
  assert.deepEqual(readFileSync(source + ".gz"), gzBytes);
  assert.equal(existsSync(join(folder, gzFile)), false);
});

test("runtime reconciliation defers to a live transaction and keeps distinct or sole snapshots", async t => {
  const { project, board } = fixture(t);
  const target = join(board, "runtime.json");
  const duplicate = join(board, ".runtime.json." + randomUUID() + ".tmp");
  const distinct = join(board, ".runtime.json." + randomUUID() + ".tmp");
  const partial = join(board, ".runtime.json." + randomUUID() + ".tmp");
  writeFileSync(duplicate, "[]");
  writeFileSync(distinct, JSON.stringify([{ kind: "queue", owner: 0, id: "queue:T-0001" }]));
  writeFileSync(partial, "[");
  await compactStageRunHistory(project);
  assert.equal(existsSync(target), false);
  assert.equal(readFileSync(duplicate, "utf8"), "[]");
  writeFileSync(target, "[]");
  assert.equal(await withRuntimeLock(board, () => compactStageRunHistory(project), 0), false);
  assert.equal(existsSync(duplicate), true);
  assert.equal(await compactStageRunHistory(project), true);
  assert.equal(existsSync(duplicate), false);
  assert.equal(existsSync(distinct), true);
  assert.equal(readFileSync(partial, "utf8"), "[");
  assert.equal(readFileSync(target, "utf8"), "[]");
});

test("recovery leaves a linked history directory outside the board alone", async t => {
  const { project, board, session, name, data } = fixture(t);
  const outside = mkdtempSync(join(tmpdir(), "taskboard-recovery-boundary-"));
  t.after(() => rmSync(outside, { recursive: true }));
  const file = "." + name + "." + randomUUID() + ".tmp";
  writeFileSync(join(outside, file), data);
  writeFileSync(join(outside, name), data);
  const link = join(board, "stage-run-history", "T-0001", "review");
  symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  await compactStageRunHistory(project);
  assert.equal(readFileSync(join(outside, file), "utf8"), data);
  const task = createTask("T-0001", { actor: "user", title: session });
  assert.throws(() => recoverStageJournal({ root: project, directory: board, repository: null }, task,
    { phase: "review", file }), { code: "INVALID_STORAGE_PATH" });
});
