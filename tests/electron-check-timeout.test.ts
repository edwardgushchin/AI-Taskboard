import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withSkillCommandTemp } from "../src/desktop/executor-temp.ts";

test("external Windows timeout disposes only the interrupted Electron command", {
  skip: process.platform !== "win32",
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "timeout-"));
  const cleanup: Array<() => Promise<void>> = [];
  t.after(async () => {
    try {
      await Promise.all(cleanup.map(stop => stop()));
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const outside = join(root, "keep");
  writeFileSync(outside, "intact");

  async function launch(id: string, env?: Record<string, string>) {
    const ready = join(root, id);
    const child = spawn(process.execPath, ["tests/fixtures/electron-timeout.mjs"], {
      windowsHide: true, stdio: "inherit", env: { ...process.env, ...env, READY_FILE: ready },
    });
    const exit = once(child, "exit").then(([code]) => code);
    const killTree = () => execFileSync("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
      windowsHide: true,
    });
    cleanup.push(async () => {
      if (child.exitCode === null && !child.signalCode) {
        killTree();
      }
      await exit;
    });
    const deadline = Date.now() + 20_000;
    while (!existsSync(ready)) {
      assert.equal(child.exitCode, null, "Electron exited before readiness");
      assert.ok(Date.now() < deadline, "Electron did not become ready");
      await delay(50);
    }
    const { scratch, pids } = JSON.parse(readFileSync(ready, "utf8")) as { scratch: string; pids: number[] };
    return { ready, exit, killTree, scratch, pids: [child.pid!, ...pids] };
  }

  const parallel = await withSkillCommandTemp(root, async env => {
    const other = await launch("parallel", env);
    for (let cycle = 1; cycle <= 3; cycle++) {
      let profile = "";
      const result = await withSkillCommandTemp(root, async commandEnv => {
        const check = await launch(String(cycle), commandEnv);
        profile = check.scratch;
        symlinkSync(root, join(profile, "junction"), "junction");
        // Model command/exec's external deadline after readiness, before the worker's timer.
        await delay(100);
        check.killTree();
        assert.notEqual(await check.exit, 0);
        for (const pid of check.pids) {
          assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        }
        return { exitCode: 124 };
      });
      assert.equal(result.exitCode, 124);
      assert.equal(existsSync(profile), false);
      assert.equal(readFileSync(outside, "utf8"), "intact");
      assert.ok(existsSync(other.scratch));
      process.kill(other.pids[0], 0);
      t.diagnostic(`cycle ${cycle}: 124, profiles=0, live tracked PIDs=0, parallel alive`);
    }
    writeFileSync(other.ready + ".stop", "");
    assert.equal(await other.exit, 0);
    assert.equal(existsSync(other.scratch), false);
    return other;
  });
  for (const pid of parallel.pids) {
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith("cmd-")), []);
});
