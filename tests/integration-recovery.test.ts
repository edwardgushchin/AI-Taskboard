import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { suite, test } from "node:test";
import { addition, fixture, middle, skip } from "./fixtures/integration.ts";
import { locateBoard, onBoard, writeJson } from "../src/cli/storage.ts";

suite("integration recovery", { concurrency: true }, () => {
  for (const scenario of ["noChanges", "conflict"]) {
    test("pause and hold prevent automatic " + scenario + " transitions", async t => {
      const { setup, project, git, cli, disposed } = fixture(t, true);
      const noChanges = scenario === "noChanges";
      const { id, submit } = await setup(!noChanges);
      let task;
      if (noChanges) {
        const { token } = await cli(["preview", id, "--compact"]);
        task = await cli(["submit", id], { token, noChanges, summary: "Verified", checks: ["Checked"] });
      } else {
        task = await submit();
        writeFileSync(join(project, "app.ts"), "conflicting edit\n");
        git("commit", "-am", "target");
      }
      const head = git("rev-parse", "HEAD");
      const targetHead = noChanges ? null : head;
      const revision = task.revision;
      await cli(["review-approve", id], { revision, targetHead, summary: "Verified", evidence: ["Checked"] });
      const input = { revision, targetHead, actor: "manager", autoMode: true };
      const before = await cli(["show", id]);
      for (const paused of [true, false]) {
        if (!paused) {
          await cli(["auto-queue"], { revision: 1, paused: false });
        }
        await cli(["accept", id], input, "AUTO_QUEUE_PAUSED");
        const current = await cli(["show", id]);
        assert.equal(current.status, "review");
        assert.equal(current.acceptanceRepair, undefined);
        assert.deepEqual(current.history, before.history);
        assert.equal(git("rev-parse", "HEAD"), head);
      }
      await cli(["auto-queue"], { revision: 2, release: [id] });
      const accepted = await cli(["accept", id], input);
      if (noChanges) {
        assert.equal(accepted.status, "done");
      } else {
        assert.equal(accepted.acceptanceRepair.phase, "queued");
        assert.equal(accepted.acceptanceRepair.autoMode, true);
      }
      disposed(0);
    });
  }

  for (const route of ["retry", "repair"]) {
    test("automatic " + route + " retains holds and returns a merge-only failure", { skip }, async t => {
      const { setup, project, git, cli, rule, saved, disposed } = fixture(t, true);
      const { id, submit } = await setup();
      await rule();
      const task = await submit();
      writeFileSync(join(project, "app.ts"), middle + addition);
      git("add", "app.ts");
      git("commit", "-m", "target");
      const targetHead = git("rev-parse", "HEAD");
      const { sha: submitted, message } = task.git.submission;
      const tree = git("merge-tree", "--write-tree", targetHead, submitted);
      const revision = task.revision;
      await cli(["review-approve", id], { revision, targetHead, summary: "Verified", evidence: ["Checked"] });
      const original = git("status", "--porcelain");
      const board = locateBoard(project);
      const pending = onBoard(board, store => {
        if (route === "retry") {
          writeJson(store.pendingPath(id), {
            action: "accept", revision, target: "refs/heads/main", parent: targetHead, submitted, tree,
            mode: "merge", message, actor: "manager", autoMode: true,
          });
        } else {
          store.save({ ...store.card(id), acceptanceRepair: {
            phase: "checking", actor: "manager", attempts: 1, autoMode: true, targetHead, message,
          } });
        }
        return store.pendingPath(id);
      });
      if (route === "retry") {
        git("merge", "--no-commit", "--no-ff", submitted);
      }
      const input = { revision, targetHead, actor: "manager", continueRepair: route === "repair" };
      await cli(["accept", id], input, "AUTO_QUEUE_PAUSED");
      await cli(["auto-queue"], { revision: 1, paused: false });
      await cli(["accept", id], input, "AUTO_QUEUE_PAUSED");
      disposed(0);
      await cli(["auto-queue"], { revision: 2, release: [id] });
      const returned = await cli(["accept", id], input);
      assert.equal(returned.status, "in_progress");
      assert.equal(returned.reviewReturn, returned.revision);
      assert.equal(returned.acceptanceRepair, undefined);
      assert.ok(returned.history.at(-1).text.includes(tree));
      assert.equal(existsSync(pending), false);
      assert.equal(git("status", "--porcelain"), original);
      assert.equal(git("rev-parse", "HEAD"), targetHead);
      assert.deepEqual(saved().map(x => x.item.report.exitCode).sort(), [0, 0, 1]);
      disposed(3);
    });
  }

  for (const integrationMode of ["merge", "squash"]) {
    test(integrationMode + " requires approval and rejects late hook changes outside initial masks", async t => {
      const { setup, project, git, cli, rule, disposed } = fixture(t, true);
      const { id, submit } = await setup();
      const task = await submit();
      const targetHead = git("rev-parse", "HEAD");
      const input = { revision: task.revision, targetHead, integrationMode };
      await cli(["accept", id], input, "REVIEW_REQUIRED");
      await rule(30, ["merge"], ["extra"]);
      await cli(["accept", id], input, "REVIEW_REQUIRED");
      await cli(["review-approve", id], {
        revision: task.revision, targetHead, summary: "Verified", evidence: ["Checked"],
      });
      const hook = join(project, ".git", "hooks", "pre-commit");
      writeFileSync(hook, "#!/bin/sh\necho unexpected > extra\ngit add extra\n", { mode: 0o755 });
      await cli(["accept", id], input, "ACCEPTANCE_MISMATCH");
      assert.equal(git("rev-parse", "HEAD"), targetHead);
      git("rm", "-f", "extra");
      writeFileSync(hook, "#!/bin/sh\nexit 0\n");
      const tree = git("write-tree");
      if (integrationMode === "merge") {
        const sha = git("commit-tree", tree, "-p", targetHead, "-p", task.git.submission.sha,
          "-m", task.git.submission.message);
        git("update-ref", "refs/heads/main", sha, targetHead);
        assert.equal(git("rev-parse", "MERGE_HEAD"), task.git.submission.sha);
      }
      assert.equal((await cli(["accept", id], input)).status, "done");
      assert.equal(existsSync(join(project, ".git", "MERGE_HEAD")), false);
      assert.equal(git("rev-parse", "HEAD^{tree}"), tree);
      assert.equal(git("rev-list", "--first-parent", "--count", targetHead + "..HEAD"), "1");
      disposed(0);
    });
  }
});
