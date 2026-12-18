import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { keepCheckWindowsHidden } from "./electron-check.mjs";

const electron = createRequire(import.meta.url)("electron");
const { version } = createRequire(import.meta.url)("electron/package.json");
const title = "Private exit fixture";

if (!process.versions.electron) {
  const profile = mkdtempSync(join(tmpdir(), "ai-taskboard-exits-"));
  try {
    const project = join(profile, "board");
    mkdirSync(project);
    function cli(command, data) {
      execFileSync(process.execPath, ["src/cli/main.ts", "--project", project, command, "--stdin"], {
        input: JSON.stringify(data), windowsHide: true,
      });
    }
    cli("init", { git: false, boardType: "manual" });
    cli("create", { actor: "user", title });
    function run(phase) {
      const args = [fileURLToPath(import.meta.url), "--user-data-dir=" + profile];
      if (phase === "kill") {
        args.push("--project", project);
      }
      const child = spawnSync(electron, args, {
        env: { ...process.env, EXIT_PHASE: phase, EXIT_PROFILE: profile },
        timeout: 60000, windowsHide: true, encoding: "utf8",
      });
      if (child.error) {
        throw child.error;
      }
      if (phase === "kill") {
        assert.match(child.stdout, /ready-to-kill/, String(child.status) + child.stderr);
        assert.notEqual(child.status, 0);
      } else {
        assert.equal(child.status, 0, child.stderr);
      }
      const raw = readFileSync(join(profile, "desktop-exits.json"), "utf8");
      assert.ok(!raw.includes(title) && !raw.includes("secret-token"));
      const events = JSON.parse(raw);
      for (const entry of events) {
        assert.equal(entry.version, version);
        assert.ok(Number.isFinite(Date.parse(entry.time)));
      }
      return events;
    }
    assert.deepEqual(run("kill").map(e => e.event), ["start", "main-exception"]);
    const events = run("renderer");
    assert.deepEqual(events.map(e => e.event), [
      "start", "main-exception", "previous-main-interrupted", "start", "renderer-gone", "quit",
    ]);
    assert.equal(events[1].type, "TypeError");
    assert.equal(events[2].pid, events[0].pid);
    assert.equal(events[2].lastSeen, events[1].time);
    assert.equal(events[4].reason, "crashed");
    assert.ok(Number.isInteger(events[4].exitCode));
    assert.equal(events[5].exitCode, 0);
    assert.deepEqual(run("normal").map(e => e.event), [...events.map(e => e.event), "start", "quit"]);
    console.log("PASS", events);
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
} else {
  const { app, BrowserWindow } = electron;
  keepCheckWindowsHidden();
  app.setPath("userData", process.env.EXIT_PROFILE);
  app.setPath("appData", process.env.EXIT_PROFILE);
  app.disableHardwareAcceleration();
  async function check() {
    await import("../src/desktop/main.ts");
    for (let attempt = 0; attempt < 300; attempt++) {
      await delay(100);
      const window = BrowserWindow.getAllWindows()[0];
      if (!window || window.webContents.isLoading()) {
        continue;
      }
      const text = await window.webContents.executeJavaScript("document.body.innerText");
      if (!text.includes(title)) {
        continue;
      }
      if (process.env.EXIT_PHASE === "kill") {
        process.emit("uncaughtExceptionMonitor", new TypeError("secret-token"), "uncaughtException");
        await new Promise(resolve => process.stdout.write("ready-to-kill\n", resolve));
        process.kill(process.pid, "SIGKILL");
      }
      if (process.env.EXIT_PHASE === "renderer") {
        const gone = once(app, "render-process-gone");
        window.webContents.forcefullyCrashRenderer();
        await gone;
      }
      app.quit();
      return;
    }
    throw new Error("Saved board did not render");
  }
  void check().catch(error => {
    console.error(error);
    app.exit(1);
  });
}
