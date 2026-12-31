import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixture, skip } from "./fixtures/integration.ts";
import { projectChecks } from "../src/desktop/project-check-settings.ts";
import { readCheckLog } from "../src/cli/check-log.ts";
import { locateBoard, onBoard } from "../src/cli/storage.ts";

const child = fileURLToPath(new URL("./fixtures/interrupt-preview.mjs", import.meta.url));
const names = ["First", "Second", "Third"];

for (const stop of ["board", "agent"]) {
  test("resume preview after stopping " + stop, { skip }, async t => {
    const { setup, project, env, cli } = fixture(t);
    const { id, worktree, submit } = await setup();
    writeFileSync(join(worktree, "submitted.ts"), "void 42;\n");
    const profile = env.AI_TASKBOARD_CHECK_PROFILE;
    const location = locateBoard(project);
    const spent = { command: "deslop-please", state: "spent" as const, reason: "Timeout", condition: "Reviewed" };
    onBoard(location, store => {
      store.save({ ...store.card(id), skillTimeouts: [spent] });
    });
    for (const [index, name] of names.entries()) {
      await projectChecks(profile, () => project, project, {
        version: index, index, rule: {
          name, program: "deslop-please", args: [], cwd: ".", patterns: [],
          stages: ["review"], mode: "required", seconds: 30,
        },
      }, async () => true);
    }
    const preview = ["preview", id, "--compact"];
    const { head, tree, targetHead, token, paths, base } = await cli(preview);
    const snapshot = JSON.stringify({ taskId: id, head, tree, targetHead, token, paths, base, stage: "review" });
    function run(mode = "") {
      return spawnSync(process.execPath, [child, project, snapshot, mode], {
        env, windowsHide: true, encoding: "utf8", timeout: 60000,
      });
    }
    const stopped = run(stop);
    assert.equal(stopped.status, stop === "board" ? 42 : 43, stopped.stderr);
    const log = () => readCheckLog(profile, project, id, {}).runs;
    const [second, first] = log();
    assert.equal(first.outcome, "passed");
    assert.equal(second.outcome, stop === "board" ? "unfinished" : "cancelled");
    assert.equal(second.attempt, first.attempt);
    assert.deepEqual(second.remaining, names.slice(1));
    const resumed = run();
    assert.equal(resumed.status, 0, resumed.stderr);
    const results = JSON.parse(resumed.stdout);
    assert.deepEqual(results.map(({ data }: any) => data.outcome), ["passed", "passed", "passed"]);
    assert.equal(results[0].data.reuse.source, first.runId);
    assert.equal(results[0].data.attempt, first.attempt);
    assert.equal(results[1].data.attempt, results[2].data.attempt);
    assert.notEqual(results[1].data.attempt, first.attempt);
    assert.notEqual(results[1].data.runId, second.runId);
    const launches = readFileSync(join(env.TMP, "launches"), "utf8").trim().split("\n");
    assert.deepEqual(launches, ["First", "Second", "Second", "Third"]);
    assert.deepEqual(onBoard(location, store => store.card(id).skillTimeouts), [spent]);
    const history = await cli(["check-log", id]);
    assert.deepEqual(history.runs, log());
    assert.equal(history.runs.length, 5);
    assert.deepEqual(history.runs[0].remaining, []);
    assert.equal(history.runs[2].sourceRunId, first.runId);
    assert.equal(history.runs[2].sourceAttempt, first.attempt);
    assert.notEqual(history.runs[2].attempt, first.attempt);
    assert.equal(history.runs[3].passed, false);

    const task = await submit();
    assert.equal(task.status, "review");
    assert.equal(task.result.boardChecks.length, names.length);
    for (const [index, check] of task.result.boardChecks.entries()) {
      const { source, sha256 } = check;
      const artifact = await cli(["review-artifact", id], {
        revision: task.revision, source, sha256, format: "text",
      });
      const saved = JSON.parse(artifact.text);
      assert.equal(saved.name, names[index]);
      assert.equal(saved.outcome, "passed");
      assert.equal(saved.runId, results[index].data.runId);
      assert.equal(saved.attempt, index === 0 ? first.attempt : history.runs[0].attempt);
      assert.ok(saved.attempt);
    }
  });
}
