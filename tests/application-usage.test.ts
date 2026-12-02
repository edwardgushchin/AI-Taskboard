import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initializeBoard } from "../src/cli/storage.ts";
import { ApplicationUsage } from "../src/desktop/application-usage.ts";

test("application usage returns to the folder name when the project name is cleared", async t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-usage-name-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "Project folder");
  const profile = join(root, "Profile");
  mkdirSync(project);
  mkdirSync(profile);
  initializeBoard({ root: project, directory: join(project, ".tasks"), repository: null }, () => {});

  const usage = new ApplicationUsage(profile);
  await usage.refresh(project, "Custom name");
  assert.equal(usage.summary([project]).projects[0].name, "Custom name");
  await usage.refresh(project);
  assert.equal(usage.summary([project]).projects[0].name, "Custom name");
  await usage.refresh(project, null);
  assert.equal(new ApplicationUsage(profile).summary([project]).projects[0].name, "Project folder");

  const current = usage.refresh(project, "Original");
  const fromWatch = usage.refresh(project, "Intermediate", true);
  const fromRename = usage.refresh(project, null, true);
  const fromUsageReport = usage.refresh(project, undefined, true);
  await Promise.all([current, fromWatch, fromRename, fromUsageReport]);
  assert.equal(new ApplicationUsage(profile).summary([project]).projects[0].name, "Project folder");
  assert.equal(fromWatch, fromRename);
  assert.equal(fromRename, fromUsageReport);
});
