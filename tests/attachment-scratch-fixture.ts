import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type TestContext } from "node:test";

export async function fixture(t: TestContext) {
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
      pid: child.pid!,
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

export async function recoverInTemp(profile: string, root: string) {
  return promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { tmpdir } from "node:os";
    import { recoverAttachmentScratch } from ${JSON.stringify(moduleUrl)};
    assert.equal(tmpdir(), process.env.TEMP);
    await recoverAttachmentScratch(process.env.BOARD_TEST_PROFILE);
  `], { windowsHide: true, env: { ...process.env, ...scratchEnv(profile, root) } });
}

export async function stagedChild(profile: string, root: string, kind: "chat" | "orchestrator" = "orchestrator") {
  return childReady(process.execPath, ["--input-type=module", "-e", `
    import { createAttachmentScratch } from ${JSON.stringify(moduleUrl)};
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    const directory = await createAttachmentScratch(process.env.BOARD_TEST_PROFILE, ${JSON.stringify(kind)});
    await writeFile(join(directory, "0.png"), Buffer.alloc(4096));
    console.log(directory);
    setInterval(() => {}, 60_000);
  `], scratchEnv(profile, root));
}

export async function lock(path: string) {
  return childReady("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $h = [IO.File]::Open($env:BOARD_TEST_FILE, 'Open', 'Read', 'None')
    [Console]::WriteLine('locked')
    [Console]::ReadLine() | Out-Null
    $h.Dispose()
  `], { BOARD_TEST_FILE: path });
}
