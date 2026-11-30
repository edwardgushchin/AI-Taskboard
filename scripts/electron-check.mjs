import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export function localizationFixture(locale = "ru") {
  const localization = createRequire(import.meta.url)("../src/desktop/localization.cjs");
  return readFileSync(new URL("../src/desktop/localization.cjs", import.meta.url), "utf8") +
    `\nObject.assign(window.taskboardLocalization.catalogs, ${JSON.stringify(localization.catalogs)});\nwindow.taskboardLocalization.select(${JSON.stringify(locale)});\n`;
}

const windows = process.platform === "win32";
const launcher = fileURLToPath(import.meta.url);
const workerFlag = "--electron-check-worker";
const cleanupFlag = "--electron-check-cleanup";
const supervisorFlag = "--electron-check-supervisor";

async function removeScratch(scratch) {
  if (!scratch || dirname(scratch) !== realpathSync(tmpdir()) || !basename(scratch).startsWith("ai-taskboard-")) {
    throw new Error("Unexpected Electron check directory: " + scratch);
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
}

function forwardOutput(destination, chunk, onError) {
  if (destination.destroyed) return;
  return new Promise(resolveWrite => {
    destination.write(chunk, error => {
      if (error) onError(error);
      resolveWrite();
    });
  });
}

async function relay(source, destination, onError) {
  for await (const chunk of source) {
    await forwardOutput(destination, chunk, onError);
  }
}

async function followOutput(file, destination, finished, onError) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  while (finished.reason !== "discard") {
    const bytes = readSync(file, buffer, 0, buffer.length, offset);
    if (bytes) {
      offset += bytes;
      await forwardOutput(destination, buffer.subarray(0, bytes), onError);
    } else if (finished.aborted) {
      return;
    } else {
      await delay(25);
    }
  }
}

function waitForChild(child, event) {
  return new Promise((resolveChild, reject) => {
    child.once("error", reject);
    child.once(event, (status, signal) => resolveChild({ status, signal }));
  });
}

function stopPosixGroup(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

async function runWorker() {
  const { electron, script, args, phases, timeout, temp, scratch } = JSON.parse(process.env.TASKBOARD_CHECK_LAUNCH);
  delete process.env.TASKBOARD_CHECK_LAUNCH;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.stdout.on("error", cancel);
  process.stderr.on("error", cancel);
  try {
    if (windows) {
      // The job owner releases the worker only after attaching it to the job.
      const { done } = await process.stdin.iterator().next();
      process.stdin.destroy();
      if (done) return 1;
    } else {
      process.stdin.on("end", cancel);
      process.stdin.on("error", cancel);
      process.stdin.resume();
    }
    for (const [index, phase] of phases.entries()) {
      if (controller.signal.aborted) return 1;
      const files = [];
      try {
        // Real files keep Chromium independent from pipes and their downstream readers.
        for (const stream of ["stdout", "stderr"]) {
          const path = join(scratch, ".electron-check-" + index + "-" + stream);
          files.push(openSync(path, "w"));
          files.push(openSync(path, "r"));
        }
        const [stdout, stdoutReader, stderr, stderrReader] = files;
        const status = await runPhase({
          electron, script, args: [...args, ...phase], timeout, controller,
          stdout, stdoutReader, stderr, stderrReader,
          // Desktop helpers can briefly retain their inherited working directory after exit.
          cwd: windows || phases.length > 1 ? temp : scratch,
        });
        if (status !== 0) return status;
      } finally {
        for (const file of files) closeSync(file);
      }
    }
    return 0;
  } finally {
    process.stdin.destroy();
    if (!windows) await removeScratch(scratch);
  }
}

async function runPhase({ electron, script, args, timeout, controller, stdout, stdoutReader, stderr, stderrReader, cwd }) {
  const child = spawn(electron, [script, ...args], {
    cwd, detached: !windows, windowsHide: true, stdio: ["ignore", stdout, stderr],
  });
  let requestStop;
  const interrupted = new Promise(resolveStop => { requestStop = resolveStop; });
  const finished = new AbortController();
  const onCancel = () => requestStop(1);
  const timer = setTimeout(() => {
    console.error("Electron check timed out after " + timeout + " ms");
    requestStop(124);
  }, timeout);
  controller.signal.addEventListener("abort", onCancel, { once: true });
  const exited = waitForChild(child, "exit");
  const output = Promise.all([
    followOutput(stdoutReader, process.stdout, finished.signal, onCancel),
    followOutput(stderrReader, process.stderr, finished.signal, onCancel),
  ]);
  try {
    const result = await Promise.race([exited, interrupted, output]);
    if (typeof result === "number") return result;
    if (result.status !== 0) console.error("Electron check failed: " + (result.signal ?? result.status));
    return result.status ?? 1;
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", onCancel);
    // The Windows job owner terminates any processes still running when this worker exits.
    if (windows) child.unref();
    else stopPosixGroup(child.pid);
    finished.abort(child.exitCode === null ? "discard" : "drain");
    await output;
  }
}

async function superviseWindows() {
  const program = join(process.env.SystemRoot ?? "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const source = readFileSync(new URL("./electron-check-windows.ps1", import.meta.url), "utf8");
  const encoded = Buffer.from(source, "utf16le").toString("base64");
  const child = spawn(program, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    windowsHide: true,
    stdio: "inherit",
  });
  const { status } = await waitForChild(child, "exit");
  return status ?? 1;
}

async function launchCheck(script, name, timeout, phases) {
  const electron = createRequire(script)("electron");
  const args = process.argv.slice(2);
  const outputIndex = args.indexOf("--artifacts");
  const output = args[outputIndex + 1];
  if (outputIndex >= 0 && output && !output.startsWith("--")) args[outputIndex + 1] = resolve(output);
  const temp = realpathSync(tmpdir());
  const scratch = mkdtempSync(join(temp, "ai-taskboard-" + name + "-"));
  const launch = { electron, script: fileURLToPath(script), args, phases, timeout, temp, scratch };
  const env = {
    ...process.env,
    TASKBOARD_CHECK_DIR: scratch,
    TASKBOARD_CHECK_NODE: process.execPath,
    TASKBOARD_CHECK_LAUNCH: JSON.stringify(launch),
    TASKBOARD_CHECK_LAUNCHER: launcher,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  // On Windows, libuv puts attached children in a job tied to this process.
  // A detached Node process can keep PowerShell alive for cleanup after the wrapper dies.
  const child = spawn(process.execPath, [launcher, windows ? supervisorFlag : workerFlag], {
    cwd: temp, detached: true, windowsHide: true, env, stdio: ["pipe", "pipe", "pipe"],
  });
  let interrupted;
  const stop = status => {
    interrupted ??= status;
    child.stdin.destroy();
  };
  const outputError = () => stop(1);
  const onInterrupt = () => stop(130);
  const onTerminate = () => stop(143);
  const onBreak = () => stop(149);
  child.stdin.on("error", outputError);
  process.stdout.on("error", outputError);
  process.stderr.on("error", outputError);
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  if (windows) process.on("SIGBREAK", onBreak);
  const supervisorExit = waitForChild(child, "close");
  try {
    const [{ status }] = await Promise.all([
      supervisorExit,
      relay(child.stdout, process.stdout, outputError),
      relay(child.stderr, process.stderr, outputError),
    ]);
    return interrupted ?? status ?? 1;
  } finally {
    process.removeListener("SIGINT", onInterrupt);
    process.removeListener("SIGTERM", onTerminate);
    if (windows) process.removeListener("SIGBREAK", onBreak);
    child.stdin.destroy();
    // The supervisor normally removes the profile, including when this process is killed.
    // Also cover launch failure before the supervisor could take ownership.
    await supervisorExit.catch(() => {});
    await removeScratch(scratch);
  }
}

if (process.argv[1] === launcher && [workerFlag, cleanupFlag, supervisorFlag].includes(process.argv[2])) {
  try {
    if (process.argv[2] === workerFlag) {
      process.exitCode = await runWorker();
    } else if (process.argv[2] === supervisorFlag) {
      process.exitCode = await superviseWindows();
    } else {
      await removeScratch(process.env.TASKBOARD_CHECK_DIR);
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

export async function electronCheck(script, name, timeout, phases = [[]]) {
  if (!process.versions.electron) {
    process.exit(await launchCheck(script, name, timeout, phases));
  }

  const scratch = process.env.TASKBOARD_CHECK_DIR;
  if (!scratch) throw new Error("Start this check with Node.js.");
  const outputIndex = process.argv.indexOf("--artifacts", 2);
  if (outputIndex === -1) return { scratch, artifacts: scratch, keepArtifacts: false };
  const output = process.argv[outputIndex + 1];
  if (!output || output.startsWith("--")) throw new Error("Supply a directory after --artifacts.");
  const artifacts = resolve(output);
  mkdirSync(artifacts, { recursive: true });
  return { scratch, artifacts, keepArtifacts: true };
}
