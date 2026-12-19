import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fixture, interruptedChild, lock, recoverInTemp, stagedChild } from "./attachment-scratch-fixture.ts";
import { setTimeout as delay } from "node:timers/promises";
import { createAttachmentScratch, recoverAttachmentScratch, removeAttachmentScratch } from "../src/desktop/attachment-scratch.ts";

test("restart reclaims only the previous owner's registered scratch", async t => {
  const { profile, root } = await fixture(t);
  const foreign = await mkdtemp(join(root, "ai-taskboard-chat-"));
  const original = join(foreign, "source.png");
  await writeFile(original, "original");
  const live = await stagedChild(profile, root);
  try {
    for (let cycle = 0; cycle < 2; cycle++) {
      const child = await stagedChild(profile, root);
      await child.kill();
      await recoverAttachmentScratch(profile);
      assert.deepEqual(await readdir(join(profile, "attachment-scratch")), [basename(live.ready)]);
      await assert.rejects(stat(child.ready), { code: "ENOENT" });
      assert.equal((await stat(join(live.ready, "0.png"))).size, 4096);
      assert.equal(await readFile(original, "utf8"), "original");
    }
  } finally { await live.kill(); }
  await recoverAttachmentScratch(profile);
  assert.deepEqual(await readdir(join(profile, "attachment-scratch")), []);
  assert.deepEqual((await readdir(root)).sort(), [basename(foreign), "profile"].sort());
});

test("cleanup preserves a replacement directory even when its name matches a dead owner's receipt", async t => {
  const { profile, root } = await fixture(t);
  const child = await stagedChild(profile, root);
  await child.kill();
  await rename(child.ready, join(root, "original"));
  await mkdir(child.ready);
  await writeFile(join(child.ready, "user-file"), "keep");
  await recoverAttachmentScratch(profile);
  assert.equal(await readFile(join(child.ready, "user-file"), "utf8"), "keep");
});

test("restart reclaims registered scratch after the temporary directory changes", async t => {
  const { profile, root } = await fixture(t);
  const previousTemp = await mkdtemp(join(root, "previous-"));
  const nextTemp = await mkdtemp(join(root, "next-"));
  const owner = await stagedChild(profile, previousTemp);
  await owner.kill();
  const unrelated = join(nextTemp, basename(owner.ready));
  await mkdir(unrelated);

  await recoverInTemp(profile, nextTemp);
  await assert.rejects(stat(owner.ready), { code: "ENOENT" });
  assert.ok((await stat(unrelated)).isDirectory());
  assert.deepEqual(await readdir(join(profile, "attachment-scratch")), []);
});

test("a locked attachment is retried and its receipt survives until cleanup succeeds", { skip: process.platform !== "win32" }, async t => {
  for (let cycle = 1; cycle <= 2; cycle++) {
    const { profile, root } = await fixture(t);
    const path = await createAttachmentScratch(profile, "chat", root);
    const file = join(path, "attachment-0.png");
    await writeFile(file, "image");
    const first = await lock(file);
    try {
      await Promise.all([removeAttachmentScratch(profile, path), delay(150).then(first.kill)]);
      await assert.rejects(stat(path), { code: "ENOENT" });
    } finally {
      await first.kill();
    }
    const previousTemp = await mkdtemp(join(root, "previous-"));
    const nextTemp = await mkdtemp(join(root, "next-"));
    const owner = await stagedChild(profile, previousTemp);
    await owner.kill();
    const receipt = join(profile, "attachment-scratch", basename(owner.ready));
    const registered = await readFile(receipt, "utf8");
    assert.equal(JSON.parse(registered).parent, previousTemp);
    const second = await lock(join(owner.ready, "0.png"));
    try {
      assert.equal(second.ready, "locked");
      const { stderr } = await recoverInTemp(profile, nextTemp);
      assert.match(stderr, /Attachment scratch recovery: .*\((EBUSY|EPERM|EACCES|ENOTEMPTY)\)/);
      assert.equal((await stat(join(owner.ready, "0.png"))).size, 4096);
      assert.equal(await readFile(receipt, "utf8"), registered);
      t.diagnostic(`Cycle ${cycle}: TEMP changed, locked file and unchanged receipt retained`);
    } finally {
      await second.kill();
    }
    await recoverInTemp(profile, nextTemp);
    assert.deepEqual(await readdir(previousTemp), []);
    assert.deepEqual(await readdir(join(profile, "attachment-scratch")), []);
    t.diagnostic(`Cycle ${cycle}: directory and receipt removed after unlock`);
  }
});

for (const phase of ["open", "prefix", "identity", "full"]) {
  test("interrupted registration: " + phase, async t => {
    const { profile, root } = await fixture(t);
    const registry = join(profile, "attachment-scratch");
    const live = await stagedChild(profile, root);
    try {
      for (let cycle = 1; cycle <= 2; cycle++) {
        const owner = await interruptedChild(profile, root, phase);
        try {
          if (phase === "identity") {
            await recoverAttachmentScratch(profile);
            assert.equal((await readdir(registry)).length, 2);
            assert.equal((await readdir(root)).length, 3);
          }
        } finally {
          await owner.kill();
        }
        assert.equal(owner.ready, phase === "full" ? "ENOSPC" : phase);
        if (phase === "full") {
          assert.deepEqual(await readdir(registry), [basename(live.ready)]);
          assert.equal((await readdir(root)).length, 2);
        }
        await recoverInTemp(profile, root);
        assert.deepEqual((await readdir(root)).sort(), [basename(live.ready), "profile"]);
        assert.deepEqual(await readdir(registry), [basename(live.ready)]);
        assert.deepEqual(await readFile(join(live.ready, "0.png")), Buffer.alloc(4096));
        t.diagnostic(phase + " cycle " + cycle + " dead dirs/receipts/bytes 0/0/0, live 1/1/4096");
      }
    } finally {
      await live.kill();
    }
    await recoverAttachmentScratch(profile);
  });
}

test("an incomplete receipt cannot authorize recursive deletion", async t => {
  const { profile, root } = await fixture(t);
  const owner = await interruptedChild(profile, root, "identity");
  await owner.kill();
  assert.equal(owner.ready, "identity");
  const [name] = await readdir(join(profile, "attachment-scratch"));
  const file = join(root, name, "source.png");
  await writeFile(file, "keep");
  await recoverAttachmentScratch(profile);
  assert.equal(await readFile(file, "utf8"), "keep");
});

for (const copyMarker of [false, true]) {
  const scenario = copyMarker ? "a replacement with a copied marker" : "an empty replacement directory";
  test("an incomplete receipt preserves " + scenario, async t => {
    const { profile, root } = await fixture(t);
    const owner = await interruptedChild(profile, root, "identity");
    await owner.kill();
    assert.equal(owner.ready, "identity");
    const registry = join(profile, "attachment-scratch");
    const [name] = await readdir(registry);
    const path = join(root, name);
    const original = join(root, "original");
    await rename(path, original);
    await mkdir(path);
    const [marker] = await readdir(original);
    if (copyMarker) {
      await mkdir(join(path, marker));
    }
    const replacement = await stat(path, { bigint: true });
    await recoverInTemp(profile, root);
    assert.equal((await stat(path, { bigint: true })).ino, replacement.ino);
    assert.deepEqual(await readdir(path), copyMarker ? [marker] : []);
    assert.deepEqual(await readdir(original), [marker]);
    assert.deepEqual(await readdir(registry), []);
  });
}
