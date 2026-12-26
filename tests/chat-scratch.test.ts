import assert from "node:assert/strict";
import fs, { mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { test } from "node:test";
import { recoverAttachmentScratch } from "../src/desktop/attachment-scratch.ts";
import { fixture, lock, recoverInTemp, stagedChild } from "./attachment-scratch-fixture.ts";

for (const kind of ["chat", "orchestrator"] as const) {
  for (const releaseEarly of [true, false]) {
    const outcome = releaseEarly ? "unlock after first failure" : "unlock after retry budget";
    test(kind + " crash: " + outcome, { skip: process.platform !== "win32" }, async t => {
      const { root, profile } = await fixture(t);
      const unknown = await mkdtemp(join(root, "ai-taskboard-" + kind + "-"));
      const source = join(unknown, "source.png");
      await writeFile(source, "original");
      const live = await stagedChild(profile, root, kind);
      try {
        const owner = await stagedChild(profile, root, kind);
        await owner.kill();
        const file = join(owner.ready, "0.png");
        const registry = join(profile, "attachment-scratch");
        const receipt = join(registry, basename(owner.ready));
        const proof = await readFile(receipt, "utf8");
        assert.equal(JSON.parse(proof).pid, owner.pid);
        assert.deepEqual(await readdir(owner.ready), ["0.png"]);
        assert.equal((await stat(file)).size, 4096);

        // Observe real Windows sharing violations. Release deterministically before the next retry.
        const holder = await lock(file);
        const remove = fs.rm;
        const attempts: number[] = [];
        const start = performance.now();
        const spy = t.mock.method(fs, "rm", async (...args: Parameters<typeof remove>) => {
          if (args[0] !== owner.ready) return remove(...args);
          attempts.push(Math.round(performance.now() - start));
          try {
            await remove(...args);
          } catch (error) {
            if (releaseEarly && attempts.length === 1) await holder.kill();
            throw error;
          }
        });
        syncBuiltinESMExports();
        try {
          assert.equal(holder.ready, "locked");
          await recoverAttachmentScratch(profile);
          assert.equal(attempts.length, releaseEarly ? 2 : 4);
          if (releaseEarly) {
            await assert.rejects(stat(owner.ready), { code: "ENOENT" });
            await assert.rejects(stat(receipt), { code: "ENOENT" });
          } else {
            assert.equal((await stat(file)).size, 4096);
            assert.equal(await readFile(receipt, "utf8"), proof);
          }
        } finally {
          spy.mock.restore();
          syncBuiltinESMExports();
          await holder.kill();
        }

        if (!releaseEarly) {
          assert.equal(await readFile(receipt, "utf8"), proof);
          await recoverInTemp(profile, root);
        }
        await assert.rejects(stat(owner.ready), { code: "ENOENT" });
        assert.deepEqual(await readdir(registry), [basename(live.ready)]);
        process.kill(live.pid, 0);
        assert.deepEqual(await readFile(join(live.ready, "0.png")), Buffer.alloc(4096));
        assert.equal(await readFile(source, "utf8"), "original");
        t.diagnostic(kind + " " + outcome + ": attempts (ms) " + attempts.join(", ") +
          "; dead dirs/bytes 1/4096 -> " + (releaseEarly ? "0/0" : "1/4096 + receipt -> restart 0/0") +
          "; live PID and 4096 bytes, unknown directory and original intact");
      } finally {
        await live.kill();
      }
      await recoverAttachmentScratch(profile);
      assert.deepEqual((await readdir(root)).sort(), [basename(unknown), "profile"]);
      assert.deepEqual(await readdir(join(profile, "attachment-scratch")), []);
    });
  }
}
