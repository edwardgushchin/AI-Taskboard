import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAttachmentScratch, recoverAttachmentScratch, removeAttachmentScratch } from "../src/desktop/attachment-scratch.ts";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "board-scratch-check-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return { root, profile: join(root, "profile") };
}

async function childReady(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, windowsHide: true, stdio: "pipe" });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  try {
    const [ready] = await Promise.race([once(lines, "line"), closed.then(([code]) => {
      throw new Error("Fixture exited before staging: " + code);
    })]);
    return {
      ready: String(ready),
      async kill() {
        child.kill("SIGKILL");
        await closed;
      }
    };
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  } finally {
    lines.close();
  }
}

const moduleUrl = new URL("../src/desktop/attachment-scratch.ts", import.meta.url).href;
function scratchEnv(profile: string, root: string) {
  return { BOARD_TEST_PROFILE: profile, TEMP: root, TMP: root, TMPDIR: root };
}

async function recoverInTemp(profile: string, root: string) {
  return promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { tmpdir } from "node:os";
    import { recoverAttachmentScratch } from ${JSON.stringify(moduleUrl)};
    assert.equal(tmpdir(), process.env.TEMP);
    await recoverAttachmentScratch(process.env.BOARD_TEST_PROFILE);
  `], { windowsHide: true, env: { ...process.env, ...scratchEnv(profile, root) } });
}

async function stagedChild(profile: string, root: string) {
  return childReady(process.execPath, ["--input-type=module", "-e", `
    import { createAttachmentScratch } from ${JSON.stringify(moduleUrl)};
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    const directory = await createAttachmentScratch(process.env.BOARD_TEST_PROFILE, "orchestrator");
    await writeFile(join(directory, "0.png"), Buffer.alloc(4096));
    console.log(directory);
    setInterval(() => {}, 60_000);
  `], scratchEnv(profile, root));
}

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
  async function lock(path: string) {
    return childReady("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference = 'Stop'
      $h = [IO.File]::Open($env:BOARD_TEST_FILE, 'Open', 'Read', 'None')
      [Console]::WriteLine('locked')
      [Console]::ReadLine() | Out-Null
      $h.Dispose()
    `], { BOARD_TEST_FILE: path });
  }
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
