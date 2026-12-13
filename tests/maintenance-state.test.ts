import { cleanRuntimeSnapshots } from "../src/cli/runtime-snapshots.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, linkSync, mkdtempSync, readdirSync, symlinkSync, utimesSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { TaskboardError } from "../src/cli/model.ts";
import { maintainBoard } from "../src/cli/maintenance.ts";
import { initializeBoard, locateBoard, withRuntimeLock, writeAtomic, type BoardStore } from "../src/cli/storage.ts";
import { claimMaintenance, hasPendingMaintenance, maintenanceFailure, maintenanceQueue, maintenanceSuccess, releaseMaintenance } from "../src/cli/maintenance-state.ts";
import type { MaintenanceJob } from "../src/cli/maintenance-state.ts";

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "taskboard-maintenance-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = { location: { directory } } as BoardStore;
  const path = join(directory, "maintenance.json");
  const read = (): MaintenanceJob[] => JSON.parse(readFileSync(path, "utf8"));
  const due = () => {
    const jobs = read();
    for (const job of jobs) {
      job.retryAt = 0;
    }
    writeFileSync(path, JSON.stringify(jobs));
  };
  return { store, path, read, due };
}

const dirty = (changes = ["? unknown.txt"]) => new TaskboardError("DIRTY_WORKTREE", "Local changes remain.",
  { path: "managed/T-0001", changes });
const id = "T-0001:cleanup";

test("the scheduler reads external queue changes and leaves migration and diagnostics to the CLI", async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const pending = () => hasPendingMaintenance(f.store.location.directory);
  assert.equal(await pending(), false);
  writeFileSync(f.path, "[]");
  assert.equal(await pending(), false);
  maintenanceFailure(f.store, "cleanup", dirty(), "T-0001");
  assert.equal(await pending(), false);
  t.mock.timers.tick(15_000);
  assert.equal(await pending(), true);
  const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
  const exit = once(owner, "exit");
  t.after(async () => { owner.stdin.end(); await exit; });
  assert.ok(claimMaintenance(f.store, id, owner.pid!));
  assert.equal(await pending(), false);
  owner.stdin.end();
  await exit;
  assert.equal(await pending(), true);
  const [job] = f.read();
  writeFileSync(f.path, JSON.stringify([{ ...job, owner: undefined, repairFingerprint: undefined, attempts: 2 }]));
  assert.equal(await pending(), true);
  assert.deepEqual(maintenanceQueue(f.store), []);
  assert.equal(await pending(), false);
  for (const invalid of ["[", "[{}]"]) {
    writeFileSync(f.path, invalid);
    assert.equal(await pending(), true);
    assert.throws(() => maintenanceQueue(f.store), { code: "CORRUPT_STORAGE" });
  }
});

test("old repeated dirty faults stay excluded after reopen, expiry and stale claims", t => {
  const f = fixture(t);
  for (const old of [{ attempts: 59 }, { attempts: 1, repairAttempts: 2 }]) {
    writeFileSync(f.path, JSON.stringify([{ id, task: "T-0001", operation: "cleanup",
      error: { code: "DIRTY_WORKTREE", message: "Local changes remain.", details: dirty().details },
      retryAt: 0, ...old }]));
    assert.deepEqual(maintenanceQueue(f.store), []);
    const saved = f.read();
    assert.ok(saved[0].repairFingerprint);
    assert.deepEqual(maintenanceQueue(f.store), []);
    assert.equal(claimMaintenance(f.store, id, process.pid), false);
    maintenanceFailure(f.store, "cleanup", dirty(), "T-0001");
    f.due();
    assert.deepEqual(maintenanceQueue(f.store), []);
  }
});

test("new dirty fault allows one finished repair per diagnostic, not per cleanup probe", t => {
  const f = fixture(t);
  maintenanceFailure(f.store, "cleanup", dirty(), "T-0001");
  maintenanceFailure(f.store, "cleanup", dirty(), "T-0001");
  f.due();
  assert.equal(maintenanceQueue(f.store).length, 1);
  assert.equal(claimMaintenance(f.store, id, process.pid), true);
  assert.equal(claimMaintenance(f.store, id, process.pid), false);
  releaseMaintenance(f.store, id, process.pid + 1);
  assert.equal(f.read()[0].owner, process.pid);
  releaseMaintenance(f.store, id, process.pid);
  f.due();
  assert.deepEqual(maintenanceQueue(f.store), []);
  assert.equal(claimMaintenance(f.store, id, process.pid), false);
  maintenanceFailure(f.store, "cleanup", dirty(["? other.txt"]), "T-0001");
  f.due();
  assert.equal(maintenanceQueue(f.store).length, 1);
  assert.equal(claimMaintenance(f.store, id, process.pid), true);
  releaseMaintenance(f.store, id, process.pid);
  f.due();
  assert.deepEqual(maintenanceQueue(f.store), []);
  maintenanceSuccess(f.store, "cleanup", "T-0001");
  assert.deepEqual(f.read(), []);
});

test("a changed diagnostic during repair retains its own opportunity and key order is irrelevant", t => {
  const f = fixture(t);
  maintenanceFailure(f.store, "cleanup", dirty(), "T-0001");
  f.due();
  assert.equal(claimMaintenance(f.store, id, process.pid), true);
  maintenanceFailure(f.store, "cleanup", dirty(["? changed.txt"]), "T-0001");
  releaseMaintenance(f.store, id, process.pid);
  assert.equal(f.read()[0].repairAttempts, 0);
  f.due();
  assert.equal(claimMaintenance(f.store, id, process.pid), true);
  releaseMaintenance(f.store, id, process.pid);
  maintenanceFailure(f.store, "cleanup", new TaskboardError("DIRTY_WORKTREE", "Local changes remain.",
    { changes: ["? changed.txt"], path: "managed/T-0001" }), "T-0001");
  f.due();
  assert.deepEqual(maintenanceQueue(f.store), []);
});

test("releasing a claim before starting allows another repair immediately", t => {
  const f = fixture(t);
  maintenanceFailure(f.store, "cleanup", dirty(), "T-0001");
  f.due();
  const pending = f.read()[0];
  assert.equal(claimMaintenance(f.store, id, process.pid), true);
  releaseMaintenance(f.store, id, process.pid, false);
  assert.deepEqual(f.read()[0], pending);
  assert.equal(claimMaintenance(f.store, id, process.pid), true);
  releaseMaintenance(f.store, id, process.pid);
  assert.equal(claimMaintenance(f.store, id, process.pid), false);
});

test("temporary faults back off, allow three repairs and reset after a reason change", t => {
  const f = fixture(t);
  maintenanceFailure(f.store, "cleanup", new TaskboardError("WORKTREE_ACCESS_DENIED", "Busy"), "T-0001");
  assert.deepEqual(maintenanceQueue(f.store), []);
  for (let attempt = 1; attempt <= 3; attempt++) {
    f.due();
    assert.equal(claimMaintenance(f.store, id, process.pid), true);
    releaseMaintenance(f.store, id, process.pid);
    assert.equal(f.read()[0].repairAttempts, attempt);
    assert.ok(f.read()[0].retryAt > Date.now());
  }
  f.due();
  assert.equal(claimMaintenance(f.store, id, process.pid), false);
  maintenanceFailure(f.store, "cleanup", dirty(), "T-0001");
  f.due();
  assert.equal(maintenanceQueue(f.store).length, 1);
});

test("malformed persisted repair state is rejected before use and valid correction recovers", t => {
  const f = fixture(t);
  maintenanceFailure(f.store, "cleanup", dirty(), "T-0001");
  const valid = f.read();
  const invalid = [
    { repairAttempts: "1x" },
    { repairAttempts: "1e0" },
    { repairAttempts: -1 },
    { repairAttempts: 1.5 },
    { repairFingerprint: "a".repeat(63) + "g" },
    { claimedFingerprint: 1 },
  ];
  for (const fields of invalid) {
    writeFileSync(f.path, JSON.stringify([{ ...valid[0], ...fields }]));
    assert.throws(() => maintenanceQueue(f.store), { code: "CORRUPT_STORAGE" });
  }
  writeFileSync(f.path, JSON.stringify([{ ...valid[0], repairAttempts: 0, retryAt: 0 }]));
  assert.equal(maintenanceQueue(f.store).length, 1);
});

test("maintenance collects interrupted runtime duplicates only after the writer releases its lock", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-runtime-maintenance-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  const location = locateBoard(project, true);
  initializeBoard(location, () => {});
  const board = location.directory;
  const target = join(board, "runtime.json");
  const scratch = () => readdirSync(board).filter(name => name.startsWith(".runtime.json."));
  const snapshot = "[]\n";
  writeFileSync(target, snapshot);
  const interrupt = `
    import { withRuntimeLock, writeAtomic } from "./src/cli/storage.ts";
    withRuntimeLock(process.argv[1], () => {
      writeAtomic(process.argv[2], "[]\\n", () => process.exit(73));
    });
  `;
  for (let cycle = 0; cycle < 3; cycle++) {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", interrupt, board, target],
      { windowsHide: true, encoding: "utf8", timeout: 20_000 });
    assert.equal(child.status, 73, child.stderr);
    assert.equal(scratch().length, 1);
    const path = join(board, scratch()[0]);
    assert.equal(readFileSync(path, "utf8"), snapshot);
    utimesSync(path, 1, 1);
    maintainBoard(location);
    assert.deepEqual(scratch(), []);
    assert.equal(readFileSync(target, "utf8"), snapshot);
  }

  withRuntimeLock(board, () => {
    writeAtomic(target, snapshot, () => {
      const [name] = scratch();
      const path = join(board, name);
      utimesSync(path, 1, 1);
      assert.equal(cleanRuntimeSnapshots(board), false);
      assert.equal(readFileSync(path, "utf8"), snapshot);
    });
  });
  assert.deepEqual(scratch(), []);
});

test("maintenance preserves runtime recovery files, unrelated names and links", t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-runtime-recovery-"));
  t.after(() => rmSync(project, { recursive: true, maxRetries: 5 }));
  const location = locateBoard(project, true);
  initializeBoard(location, () => {});
  const board = location.directory;
  const target = join(board, "runtime.json");
  const temporary = () => join(board, ".runtime.json." + crypto.randomUUID() + ".tmp");
  const sole = temporary();
  writeFileSync(sole, "[]");
  maintainBoard(location);
  assert.equal(readFileSync(sole, "utf8"), "[]");
  writeFileSync(target, "[");
  maintainBoard(location);
  assert.equal(readFileSync(sole, "utf8"), "[]");
  writeFileSync(target, "[]");
  const distinct = temporary();
  const partial = temporary();
  const unrelated = join(board, ".runtime.json.other.tmp");
  const hardLink = temporary();
  const junction = temporary();
  writeFileSync(distinct, JSON.stringify([{ id: "queue:T-0001", kind: "queue", owner: 0 }]));
  writeFileSync(partial, "[");
  writeFileSync(unrelated, "[]");
  linkSync(unrelated, hardLink);
  symlinkSync(project, junction, "junction");
  maintainBoard(location);
  assert.equal(existsSync(sole), false);
  for (const path of [distinct, partial, unrelated, hardLink, junction]) {
    assert.ok(existsSync(path), path);
  }
});
