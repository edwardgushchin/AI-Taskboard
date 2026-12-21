import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { initializeBoard, locateBoard } from "../../src/cli/storage.ts";
import { createTask } from "../../src/cli/tasks.ts";

export function reviewBoard(project: string, count = 2) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: project, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(project, "tracked"), "original");
  git("add", "tracked");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "Initial");
  const base = git("rev-parse", "HEAD");
  const location = locateBoard(project, true);
  assert.ok(location.repository);
  initializeBoard(location, store => {
    for (let index = 0; index < count; index++) {
      const task = createTask(store.allocateId(), { actor: "user", title: "Card " + index });
      if (index < 2) {
        const worktree = join(project, ".worktrees", task.id);
        const branch = "ai-taskboard/" + task.id;
        git("worktree", "add", "-q", "-b", branch, worktree);
        task.status = "review";
        task.git = {
          target: "refs/heads/main", branch: "refs/heads/" + branch, base, worktree,
          submission: { sha: base, message: "Initial" },
        };
        task.history.push({
          ...task.history[0], actor: "reviewer", action: "review-approve", to: "review",
          reviewApproval: { revision: task.revision, targetHead: base, evidence: [] },
        });
      }
      store.create(task);
    }
  });
  return { location, git, base };
}

export function observedBroker() {
  // Instrument the broker only. Workers still use the production IPC and Git commands.
  const preload = `
    import threads from "node:worker_threads";
    import { ChildProcess } from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    function send(message) {
      if (process.connected) {
        process.send(message, () => {});
      }
    }
    const spawn = ChildProcess.prototype.spawn;
    ChildProcess.prototype.spawn = function(options) {
      const result = spawn.call(this, options);
      if (options.file === "git") {
        send({ command: options.args.slice(1), cwd: options.cwd, pid: this.pid });
        this.once("close", () => send({ closed: this.pid }));
      }
      return result;
    };
    threads.Worker = class extends threads.Worker {
      constructor(url, options) {
        super(url, options);
        this.once("exit", () => send({ released: options.workerData.boardWatchProject }));
      }
    };
    syncBuiltinESMExports();
  `;
  return fork(new URL("../../src/desktop/board-watch-broker.ts", import.meta.url), [], {
    execArgv: ["--import=data:text/javascript;base64," + Buffer.from(preload).toString("base64")],
  });
}
