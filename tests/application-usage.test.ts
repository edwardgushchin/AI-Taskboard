import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { managerUsage } from "../src/cli/manager-usage.ts";
import { initializeBoard, locateBoard, onBoard } from "../src/cli/storage.ts";
import { createTask } from "../src/cli/tasks.ts";
import { emptyTokenCounts, recordTokenUsage } from "../src/cli/token-usage.ts";
import { ApplicationUsage } from "../src/desktop/application-usage.ts";
import { callCli } from "../src/desktop/cli.ts";

function usageFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "taskboard-usage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = realpathSync(root);
  t.after(() => {
    if (previous === undefined) {
      delete process.env.GIT_CEILING_DIRECTORIES;
    } else {
      process.env.GIT_CEILING_DIRECTORIES = previous;
    }
  });
  const project = join(root, "Project folder");
  const profile = join(root, "Profile");
  mkdirSync(project);
  mkdirSync(profile);
  return { project, profile, location: locateBoard(project, true) };
}

test("application usage returns to the folder name when the project name is cleared", async t => {
  const { project, profile, location } = usageFixture(t);
  initializeBoard(location, () => {});

  const usage = new ApplicationUsage(profile);
  await usage.refresh(project, "Custom name");
  assert.equal(usage.summary([project]).projects[0].name, "Custom name");
  await usage.refresh(project);
  assert.equal(usage.summary([project]).projects[0].name, "Custom name");
  await usage.refresh(project, null);
  assert.equal(new ApplicationUsage(profile).summary([project]).projects[0].name, "Project folder");

  const spawn = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  for (const [first, last, expected] of [
    ["Intermediate", null, "Project folder"],
    [null, "Final", "Final"],
  ] as const) {
    spawn.mock.resetCalls();
    const current = usage.refresh(project, "Original");
    const fromWatch = usage.refresh(project, first, true);
    const fromRename = usage.refresh(project, last, true);
    const fromUsageReport = usage.refresh(project, undefined, true);
    await Promise.all([current, fromWatch, fromRename, fromUsageReport]);
    assert.equal(fromWatch, fromRename);
    assert.equal(fromRename, fromUsageReport);
    const scans = spawn.mock.calls.filter(({ arguments: args }) => {
      const commandArgs = args[1];
      return Array.isArray(commandArgs) && commandArgs.includes("project-usage");
    });
    assert.equal(scans.length, 2);
    const saved = new ApplicationUsage(profile).summary([project]).projects[0];
    assert.equal(saved.unavailable, false);
    assert.equal(saved.name, expected);
  }
});

test("duplicate receipts reuse only a verified summary after a restart", async t => {
  const { project, profile, location } = usageFixture(t);
  const task = initializeBoard(location, store => store.create(createTask(store.allocateId(), { actor: "user", title: "Report" })));
  const report = (sequence: number) => ({ id: "card", sequence, records: [
    { ...emptyTokenCounts(), totalTokens: sequence, threadId: "thread", turnId: "turn", model: "fixture", incomplete: true },
  ] });
  const deliver = async (sequence: number) => {
    const result = await callCli<{ usageChanged: boolean }>(project, ["token-usage", task.id, "--compact"], report(sequence));
    assert.ok(result.ok, JSON.stringify(result));
    return result.data.usageChanged;
  };
  let scans = 0;
  let afterCapture: (() => void) | undefined;
  const spawn = childProcess.spawn;
  const mock = t.mock.method(childProcess, "spawn", (file: string, args: string[], options: SpawnOptions) => {
    const child = spawn(file, args, options);
    if (args.includes("project-usage")) {
      scans++;
      child.once("close", () => afterCapture?.());
    }
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });

  let usage = new ApplicationUsage(profile);
  assert.equal(await deliver(1), true);
  await usage.refresh(project, undefined, true);
  assert.equal(usage.summary([]).total, 1);
  assert.equal(await deliver(2), true); // The card committed, but the desktop lost the receipt.
  usage = new ApplicationUsage(profile);
  assert.equal(usage.summary([]).total, 1);
  assert.equal(await deliver(2), false);
  await usage.refresh(project, undefined, "if-stale");
  assert.equal(usage.summary([]).total, 2);
  assert.equal(scans, 2);
  usage = new ApplicationUsage(profile);
  assert.equal(await deliver(1), false);
  await usage.refresh(project, undefined, "if-stale");
  assert.equal(scans, 2);

  const managerReport = (sequence: number) => ({ ...report(sequence), id: "0722789f-53f5-4468-a963-8c11ca266485" });
  managerUsage(location.directory, managerReport(3));
  const managerStamp = () => statSync(join(location.directory, "manager-usage"), { bigint: true }).mtimeNs;
  const published = managerStamp();
  const managerNotification = () => usage.refresh(project, undefined, "if-stale");
  await Promise.all([managerNotification(), managerNotification()]);
  assert.equal(usage.summary([]).total, 5);
  assert.equal(managerStamp(), published, "reading manager reports must not wake the project usage watcher");
  assert.equal(scans, 3);
  usage = new ApplicationUsage(profile);
  managerUsage(location.directory, managerReport(2));
  await managerNotification();
  assert.equal(usage.summary([]).total, 5);
  assert.equal(scans, 3);
  afterCapture = () => {
    afterCapture = undefined;
    onBoard(location, store => store.save(recordTokenUsage(store.card(task.id), report(4))));
  };
  await usage.refresh(project);
  assert.equal(usage.summary([]).total, 5);
  await usage.refresh(project, undefined, "if-stale");
  assert.equal(usage.summary([]).total, 7);
  assert.equal(scans, 5);

  const summaryFile = join(profile, "application-usage.json");
  rmSync(summaryFile);
  await usage.refresh(project, undefined, "if-stale");
  assert.ok(existsSync(summaryFile));
  assert.equal(new ApplicationUsage(profile).summary([]).total, 7);
  assert.equal(scans, 6);
  const duplicate = usage.refresh(project, undefined, "if-stale");
  const repeated = usage.refresh(project, undefined, "if-stale");
  const opened = usage.refresh(project);
  await Promise.all([duplicate, repeated, opened]);
  assert.equal(scans, 7);

  managerUsage(location.directory, managerReport(5));
  afterCapture = () => {
    afterCapture = undefined;
    managerUsage(location.directory, managerReport(6));
  };
  await Promise.all([managerNotification(), managerNotification()]);
  assert.equal(new ApplicationUsage(profile).summary([]).total, 10);
  assert.equal(scans, 9, "the follow-up must collect a report published during the first scan");
});
