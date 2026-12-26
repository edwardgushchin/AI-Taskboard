import { spawn } from "node:child_process";
import {
  appendFileSync, closeSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readSync, rmSync, writeFileSync
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const base = tmpdir();
const prefix = "ai-taskboard-test-";
const cleanup = { recursive: true, force: true, maxRetries: 5 };

function exited(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error.code === "ESRCH";
  }
  if (process.platform !== "linux") {
    return false;
  }
  // A container's PID 1 may leave exited orphans visible to kill(pid, 0).
  try {
    return /^State:\s+Z\b/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

for (const entry of readdirSync(base, { withFileTypes: true })) {
  if (!entry.isDirectory() || !/^ai-taskboard-test-[a-zA-Z0-9]{6}$/.test(entry.name)) {
    continue;
  }
  const path = join(base, entry.name);
  try {
    const marker = JSON.parse(readFileSync(join(path, ".run.json"), "utf8"));
    if (marker?.name !== entry.name || !exited(marker.owner) || !exited(marker.child)) {
      continue;
    }
    rmSync(path, cleanup);
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) {
      console.warn("Cannot recover", path, error.message);
    }
  }
}

const root = mkdtempSync(join(base, prefix));
const log = root + ".log";
const args = process.argv.slice(2);
if (!args.some(arg => !arg.startsWith("-"))) {
  args.push("tests/**/*.test.ts");
}

// Both descriptors survive the owner. Mirror the file without retaining test output.
let fd;
let timer;
let offset = 0;
function mirror() {
  const buffer = Buffer.allocUnsafe(65536);
  let size;
  while ((size = readSync(fd, buffer, 0, buffer.length, offset))) {
    process.stdout.write(Buffer.from(buffer.subarray(0, size)));
    offset += size;
  }
}

try {
  fd = openSync(log, "wx+", 0o600);
  const preload = process.platform === "win32"
    ? ["--require", fileURLToPath(new URL("./test-windows.cjs", import.meta.url))]
    : [];
  const child = spawn(process.execPath, [
    ...preload, "--import", new URL("./test-process.mjs", import.meta.url).href, "--test", ...args
  ], {
    // Keep libuv's Windows job from killing the test when only the owner crashes.
    detached: process.platform === "win32",
    windowsHide: true,
    env: { ...process.env, TEMP: root, TMP: root, TMPDIR: root, TEST_RUN_OWNER: String(process.pid) },
    stdio: ["inherit", fd, fd]
  });
  if (child.pid) {
    const marker = { name: basename(root), owner: process.pid, child: child.pid };
    try {
      writeFileSync(join(root, ".run.json"), JSON.stringify(marker), { flag: "wx" });
    } catch (error) {
      child.kill();
      throw error;
    }
  }
  let cancellation;
  function cancel(signal) {
    if (child.kill(signal)) {
      cancellation ??= signal;
    }
  }
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  timer = setInterval(mirror, 100);
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  mirror();
  // On Linux node:test can handle SIGINT and report a normal exit.
  const signal = result.code === 0 ? cancellation : result.signal;
  process.exitCode = signal ? 128 + constants.signals[signal] : result.code;
  if (process.exitCode !== 0) {
    appendFileSync(log, "\nnode:test exit=" + process.exitCode + "\n");
    console.error("Test log:", log);
  }
} finally {
  clearInterval(timer);
  if (fd !== undefined) {
    closeSync(fd);
    if (process.exitCode === 0) {
      rmSync(log);
    }
  }
  rmSync(root, cleanup);
}
