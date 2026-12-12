import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, write, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { Socket } from "node:net";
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
const outputFlag = "--electron-check-output";
const timeoutMarker = ".electron-check-timeout";

export function keepCheckWindowsHidden() {
  process.env.TASKBOARD_CHECK_WINDOW_MODE = "hidden";
  const { app, BrowserWindow } = createRequire(import.meta.url)("electron");
  const verifyHidden = window => {
    const fail = action => {
      console.error(`Electron check window ${window.id} ${action} (PID ${process.pid})`);
      app.exit(1);
    };
    window.on("show", () => fail("was shown"));
    window.on("focus", () => fail("took native focus"));
    window.webContents.setBackgroundThrottling(false);
    if (window.isVisible() || window.isFocused()) fail("was created visible or focused");
  };
  for (const window of BrowserWindow.getAllWindows()) verifyHidden(window);
  app.on("browser-window-created", (_event, window) => verifyHidden(window));
  if (process.platform === "darwin") app.setActivationPolicy("accessory");
}

async function removeScratch(scratch) {
  if (!scratch || dirname(scratch) !== realpathSync(tmpdir()) || !basename(scratch).startsWith("ai-taskboard-")) {
    throw new Error("Unexpected Electron check directory: " + scratch);
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
}

function writeStream(destination, chunk, onError) {
  if (destination.destroyed) return;
  return new Promise(resolveWrite => {
    destination.write(chunk, error => {
      if (error) onError(error);
      resolveWrite();
    });
  });
}

async function writeWorkerOutput(destination, chunk, onError) {
  if (!windows) return writeStream(destination, chunk, onError);
  // The wrapper can close these private pipes when a phase is interrupted.
  // Keep the Windows writes off the worker's deadline and cancellation thread.
  let offset = 0;
  while (offset < chunk.length) {
    const bytes = await new Promise(resolveWrite => {
      write(destination.fd, chunk, offset, chunk.length - offset, null, (error, written) => {
        if (error) onError(error);
        resolveWrite(error ? 0 : written);
      });
    });
    if (!bytes) return;
    offset += bytes;
  }
}

async function relay(source, destination, onError) {
  for await (const chunk of source) {
    await writeStream(destination, chunk, onError);
  }
}

async function followOutput(file, destination, outputState, onError) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  while (!outputState.discard) {
    const bytes = readSync(file, buffer, 0, buffer.length, offset);
    if (bytes) {
      offset += bytes;
      await writeWorkerOutput(destination, buffer.subarray(0, bytes), onError);
    } else if (outputState.finished) {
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
          stdout, stdoutReader, stderr, stderrReader, scratch,
          // Desktop helpers can briefly retain their inherited working directory after exit.
          cwd: windows || phases.length > 1 ? temp : scratch,
        });
        if ((basename(script) === "check-draft-discussion.mjs" && args.includes("--recovery-only")) ||
            basename(script) === "check-provider-limits-ipc.mjs") {
          const failed = ["stdout", "stderr"].some(stream =>
            /Error occurred in handler|Unexpected application frame|Error invoking remote method|UnhandledPromiseRejection|Frame property was accessed/i
              .test(readFileSync(join(scratch, ".electron-check-" + index + "-" + stream), "utf8")));
          const result = `Electron exit=${status}, IPC log=${failed ? "FAIL" : "OK"}\n`;
          await writeWorkerOutput(process.stdout, Buffer.from(result), cancel);
          if (failed && status === 0) {
            return 1;
          }
        }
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

async function runPhase({ electron, script, args, timeout, controller, stdout, stdoutReader, stderr, stderrReader, scratch, cwd }) {
  const child = spawn(electron, [script, ...args], {
    cwd, detached: !windows, windowsHide: true, stdio: ["ignore", stdout, stderr],
  });
  let requestStop;
  const interrupted = new Promise(resolveStop => { requestStop = resolveStop; });
  const outputState = { finished: false, discard: false };
  const onCancel = () => requestStop(1);
  const timer = setTimeout(() => {
    // On Windows even exiting Node may wait for a pending pipe write to return.
    // Notify the wrapper independently of the output so it can close the pipes.
    if (windows) writeFileSync(join(scratch, timeoutMarker), "");
    requestStop(124);
  }, timeout);
  controller.signal.addEventListener("abort", onCancel, { once: true });
  const exited = waitForChild(child, "exit");
  const output = Promise.all([
    followOutput(stdoutReader, process.stdout, outputState, onCancel),
    followOutput(stderrReader, process.stderr, outputState, onCancel),
  ]);
  const processResult = exited.then(result => {
    outputState.finished = true;
    return result;
  });
  const completed = Promise.all([processResult, output]).then(async ([{ status, signal }]) => {
    if (status !== 0) {
      await writeWorkerOutput(process.stderr, Buffer.from("Electron check failed: " + (signal ?? status) + "\n"), onCancel);
    }
    return status ?? 1;
  });
  try {
    return await Promise.race([completed, interrupted]);
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", onCancel);
    outputState.discard = true;
    // The Windows job owner terminates any processes still running when this worker exits.
    if (windows) child.unref();
    else {
      stopPosixGroup(child.pid);
      await exited.catch(() => {});
    }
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

function openOutput(destination, onError) {
  if (!windows || !(destination instanceof Socket) || destination.isTTY) {
    return { destination };
  }
  // Keep the Windows console's blocking pipe writes out of the wrapper process.
  const child = spawn(process.execPath, [launcher, outputFlag], {
    windowsHide: true,
    stdio: ["pipe", destination.fd, "ignore"],
  });
  const exited = waitForChild(child, "exit").then(({ status }) => {
    if (status !== 0) onError();
  }, onError);
  child.stdin.on("error", onError);
  return { destination: child.stdin, child, exited };
}

async function relayOutput(source, output, onError) {
  await relay(source, output.destination, onError);
  if (output.child) {
    output.destination.end();
    await output.exited;
  }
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
  let cancelOutput;
  const cancelled = new Promise(resolveCancel => { cancelOutput = resolveCancel; });
  const outputs = [];
  const stop = status => {
    if (interrupted !== undefined) return;
    interrupted = status;
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    for (const output of outputs) output.child?.kill();
    cancelOutput();
  };
  const outputError = () => stop(1);
  const onInterrupt = () => stop(130);
  const onTerminate = () => stop(143);
  const onBreak = () => stop(149);
  outputs.push(openOutput(process.stdout, outputError), openOutput(process.stderr, outputError));
  child.stdin.on("error", outputError);
  process.stdout.on("error", outputError);
  process.stderr.on("error", outputError);
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  if (windows) process.on("SIGBREAK", onBreak);
  const supervisorExit = waitForChild(child, "exit");
  const watchTimeout = windows ? setInterval(() => {
    if (existsSync(join(scratch, timeoutMarker))) stop(124);
  }, 25) : undefined;
  const forwarding = Promise.all([
    relayOutput(child.stdout, outputs[0], outputError),
    relayOutput(child.stderr, outputs[1], outputError),
  ]).catch(outputError);
  try {
    const { status } = await supervisorExit;
    if (status === 124 && interrupted === undefined) stop(124);
    // The last chunk can still be stuck outside the supervisor's pipes.
    const timer = setTimeout(() => stop(124), timeout);
    try {
      await Promise.race([forwarding, cancelled]);
    } finally {
      clearTimeout(timer);
    }
    return interrupted ?? status ?? 1;
  } finally {
    clearInterval(watchTimeout);
    process.removeListener("SIGINT", onInterrupt);
    process.removeListener("SIGTERM", onTerminate);
    if (windows) process.removeListener("SIGBREAK", onBreak);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    for (const output of outputs) output.child?.kill();
    await Promise.all(outputs.map(output => output.exited));
    // The supervisor normally removes the profile, including when this process is killed.
    // Also cover launch failure before the supervisor could take ownership.
    await supervisorExit.catch(() => {});
    await removeScratch(scratch);
  }
}

if (process.argv[1] === launcher && [workerFlag, cleanupFlag, supervisorFlag, outputFlag].includes(process.argv[2])) {
  try {
    if (process.argv[2] === workerFlag) {
      // A cancelled relay may still have a pending write to a non-reading pipe.
      process.exit(await runWorker());
    } else if (process.argv[2] === supervisorFlag) {
      process.exitCode = await superviseWindows();
    } else if (process.argv[2] === outputFlag) {
      // The wrapper translates console signals to status codes and stops its writers.
      process.on("SIGINT", () => {});
      process.on("SIGBREAK", () => {});
      process.stdout.on("error", () => process.exit(1));
      await relay(process.stdin, process.stdout, () => process.exit(1));
    } else {
      await removeScratch(process.env.TASKBOARD_CHECK_DIR);
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

export function nativeClipboardCheck() {
  if (!process.argv.includes("--native-clipboard")) return false;
  if (!windows || process.env.GITHUB_ACTIONS !== "true" ||
      process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
      process.env.GITHUB_JOB !== "windows-native-electron" ||
      process.env.TASKBOARD_NATIVE_DESKTOP_READY !== "1") {
    throw new Error("Native clipboard checks require the verified Windows Electron foreground job.");
  }
  return true;
}

export async function focusNativeClipboardWindow(window) {
  window.show();
  window.focus();
  const deadline = Date.now() + 5000;
  while (!window.isVisible() || !window.isFocused()) {
    if (Date.now() >= deadline) throw new Error("Clipboard window did not become visible and focused.");
    await delay(50);
  }
}

export async function electronCheck(script, name, timeout, phases = [[]], { nativeClipboard = false } = {}) {
  if (!process.versions.electron) {
    if (nativeClipboard) {
      throw new Error("Launch native clipboard checks through check-windows-native-electron.ps1.");
    }
    process.exit(await launchCheck(script, name, timeout, phases));
  }

  const scratch = process.env.TASKBOARD_CHECK_DIR;
  if (!scratch) throw new Error("Start this check with Node.js.");
  const { app } = await import("electron");
  app.setPath("appData", scratch);
  if (nativeClipboard) {
    delete process.env.TASKBOARD_CHECK_WINDOW_MODE;
  } else {
    keepCheckWindowsHidden();
  }
  const outputIndex = process.argv.indexOf("--artifacts", 2);
  if (outputIndex === -1) return { scratch, artifacts: scratch, keepArtifacts: false };
  const output = process.argv[outputIndex + 1];
  if (!output || output.startsWith("--")) throw new Error("Supply a directory after --artifacts.");
  const artifacts = resolve(output);
  mkdirSync(artifacts, { recursive: true });
  return { scratch, artifacts, keepArtifacts: true };
}
