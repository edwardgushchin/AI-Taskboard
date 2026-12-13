import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("interrupted NSIS checks release only their own registration", { skip: process.platform !== "win32" }, t => {
  const fixture = "Software\\AI Taskboard registry test " + randomUUID();
  const root = "HKCU\\" + fixture;
  const run = (args: string[]) => execFileSync("reg.exe", args, { windowsHide: true });
  run(["add", root]);
  t.after(() => { run(["delete", root, "/f"]); });

  const exited = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.equal(exited.status, 0);
  const install = join(tmpdir(), "taskboard-update-install-a1B2c3", "Installed client with spaces");
  function register(pid: number, directory: string, uninstaller?: string) {
    const suffix = randomUUID().slice(0, 8);
    const key = root + "\\AI Taskboard Update QA " + pid + "-" + suffix;
    run(["add", key, "/v", "InstallLocation", "/d", directory]);
    if (uninstaller) {
      const command = '"' + join(directory, uninstaller.replace("{id}", suffix)) + '" /currentuser';
      run(["add", key + "\\Uninstall", "/v", "UninstallString", "/d", command]);
    }
    return key;
  }
  const executable = "Uninstall AI Taskboard QA {id}.exe";
  const complete = register(exited.pid, install, executable);
  const partial = register(exited.pid, install);
  const parallel = register(process.pid, install, executable);
  const otherProduct = register(exited.pid, install, "Uninstall some other app.exe");
  const otherDirectory = register(exited.pid, tmpdir(), executable);

  const cleanup = fileURLToPath(new URL("../scripts/update-qa-registration.ps1", import.meta.url));
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "& $env:QA_TEST_SCRIPT ([Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:QA_TEST_REGISTRY, $true))"], {
    windowsHide: true, env: { ...process.env, QA_TEST_SCRIPT: cleanup, QA_TEST_REGISTRY: fixture },
  });
  const remaining = run(["query", root]).toString();
  for (const key of [complete, partial]) assert.ok(!remaining.includes(key.slice(5)), key);
  for (const key of [parallel, otherProduct, otherDirectory]) assert.ok(remaining.includes(key.slice(5)), key);
});
