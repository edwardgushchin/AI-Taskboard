import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { git, useWatchGitInvoker } from "../src/cli/git.ts";
import { initializeBoard, locateBoard, withLock } from "../src/cli/storage.ts";
import { readTaskDetails } from "../src/cli/task-details.ts";

test("task details release the board lock before checking the Git worktree", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-details-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ["init", "-b", "main"]);
  const location = locateBoard(root, true);
  const taskId = "T-0001";
  const branch = "refs/heads/ai-taskboard/" + taskId;
  const base = "a".repeat(40);
  const time = "2026-12-01T12:00:00Z";
  initializeBoard(location, store => {
    store.create({
      id: taskId, title: "Worktree check", description: "", criteria: [], questions: [],
      tags: [], subtasks: [], attachments: [], status: "in_progress", priority: "normal",
      revision: 1, createdAt: time, updatedAt: time, summary: "", nextStep: "", history: [],
      git: { target: "refs/heads/main", base, branch },
    });
  });

  let worktreeChecks = 0;
  useWatchGitInvoker((cwd, args) => {
    assert.equal(cwd, root);
    assert.deepEqual(args, ["worktree", "list", "--porcelain", "-z"]);
    // A second connection to the real SQLite lock can write while Git is running.
    withLock(location.directory, () => {
      worktreeChecks++;
    }, 0);
    return {
      code: 0,
      stdout: [`worktree ${root}`, `HEAD ${base}`, `branch ${branch}`, "", ""].join("\0"),
      stderr: "",
    };
  });

  const task = readTaskDetails(location, taskId);
  assert.equal(worktreeChecks, 1);
  assert.equal(task.git?.worktree, root);
});
