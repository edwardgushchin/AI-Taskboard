import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

function alive(pid: number) {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The command in parentheses can itself contain spaces or parentheses.
      if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ")) {
        return false;
      }
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
    return false;
  }
}

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (condition()) {
      return;
    }
    await delay(50);
  }
  assert.fail("Timed out waiting for " + condition);
}

test("npm test recovers only finished runs", async t => {
  const base = mkdtempSync(join(tmpdir(), "recovery-"));
  const cleanups: Array<() => Promise<void>> = [];
  t.after(async () => {
    try {
      await Promise.all(cleanups.map(clean => clean()));
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const unknown = mkdirSync(join(base, "ai-taskboard-test-abcdef"), { recursive: true })!;
  const fixture = join(base, "probe.mjs");
  writeFileSync(fixture, `
    import { existsSync, mkdirSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    mkdirSync(join(tmpdir(), "project"));
    console.log("stdout-last");
    console.error("stderr-last");
    const ready = process.env.READY;
    writeFileSync(ready, tmpdir());
    const deadline = Date.now() + 60000;
    while (!existsSync(ready + ".stop") && Date.now() < deadline) {
      await delay(50);
    }
    process.exit(Number(process.env.RESULT));
  `);
  const cancel = join(base, "cancel.mjs");
  writeFileSync(cancel, `
    import { existsSync } from "node:fs";
    const timer = setInterval(() => {
      if (existsSync(process.env.READY + ".cancel")) {
        clearInterval(timer);
        process.emit("SIGINT", "SIGINT");
      }
    }, 50);
  `);

  async function start(name: string, result = 0) {
    const ready = join(base, name);
    const windows = process.platform === "win32";
    const args = name === "before" || name === "after" ? [fixture] : ["--test-isolation=none", fixture];
    const env = {
      ...process.env, TEMP: base, TMP: base, TMPDIR: base, READY: ready, RESULT: String(result),
      npm_config_offline: "true", npm_config_update_notifier: "false"
    };
    Reflect.deleteProperty(env, "NODE_TEST_CONTEXT");
    const preload = name === "cancel" ? ["--import", pathToFileURL(cancel).href] : [];
    const child = name === "cancel"
      ? spawn(process.execPath, [...preload, "scripts/run-tests.mjs", ...args], { env, windowsHide: true })
      : spawn(windows ? "cmd.exe" : "npm", [
        ...(windows ? ["/d", "/c", "npm.cmd"] : []), "test", "--", ...args
      ], { env, windowsHide: true });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", chunk => {
        output += chunk;
      });
    }
    const closed = once(child, "close");
    cleanups.push(async () => {
      writeFileSync(ready + ".stop", "");
      await closed;
    });
    await until(() => existsSync(ready) || child.exitCode !== null);
    assert.ok(existsSync(ready), output);
    const root = readFileSync(ready, "utf8");
    const { owner, child: pid } = JSON.parse(readFileSync(join(root, ".run.json"), "utf8"));
    const log = root + ".log";
    const stop = () => writeFileSync(ready + ".stop", "");
    cleanups.push(async () => {
      if (alive(pid)) {
        stop();
        await until(() => !alive(pid));
      }
    });
    t.diagnostic(name + " owner=" + owner + " pid=" + pid);
    async function finish(expected: number) {
      const [code] = await closed;
      t.diagnostic(name + " exit=" + code);
      assert.equal(code, expected, output);
      assert.equal(alive(pid), false);
      assert.equal(alive(owner), false);
      assert.equal(existsSync(root), false);
      assert.equal(existsSync(log), expected !== 0);
      if (expected !== 0) {
        assert.match(readFileSync(log, "utf8"), new RegExp("exit=" + expected + "\\b"));
      }
    }
    return { owner, pid, root, log, ready, closed, stop, finish };
  }

  const neighbor = await start("neighbor");
  const orphan = await start("orphan", 17);
  assert.notEqual(orphan.root, neighbor.root);
  const lines = /stdout-last[\s\S]*stderr-last/;
  assert.match(readFileSync(orphan.log, "utf8"), lines);
  process.kill(orphan.owner, "SIGKILL");
  await orphan.closed;
  assert.equal(alive(orphan.owner), false);
  for (const live of [true, false]) {
    if (!live) {
      orphan.stop();
      await until(() => !alive(orphan.pid));
    }
    assert.equal(alive(orphan.pid), live);
    const restart = await start(live ? "before" : "after");
    restart.stop();
    await restart.finish(0);
    assert.equal(alive(orphan.pid), live);
    assert.equal(existsSync(join(orphan.root, "project")), live);
    assert.equal(existsSync(orphan.root), live);
    assert.ok(alive(neighbor.owner) && alive(neighbor.pid));
    assert.ok(existsSync(join(neighbor.root, "project")) && existsSync(unknown));
    assert.match(readFileSync(orphan.log, "utf8"), lines);
  }
  assert.match(readFileSync(orphan.log, "utf8"), /exit=17\b/);
  neighbor.stop();
  await neighbor.finish(0);
  const error = await start("error", 19);
  error.stop();
  await error.finish(19);
  for (const name of ["kill1", "kill2", "cancel"]) {
    const run = await start(name);
    if (name === "cancel") {
      writeFileSync(run.ready + ".cancel", "");
    } else {
      process.kill(run.pid, "SIGKILL");
    }
    const killed = process.platform === "win32" ? 1 : 137;
    await run.finish(name === "cancel" ? 130 : killed);
    assert.deepEqual(readdirSync(base).filter(file => /^ai-taskboard-test-\w{6}$/.test(file)),
      ["ai-taskboard-test-abcdef"]);
  }
});
