import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Intercept both spawn and execFile, including calls made by the CLI subprocess.
const original = ChildProcess.prototype.spawn;
export const probes = [];
const simulateExit = new URL(import.meta.url).search === "?early";
export const earlyExit = simulateExit ? Promise.withResolvers() : undefined;
let failAfterWait = simulateExit;
export function restore() {
  ChildProcess.prototype.spawn = original;
}

function snapshotInput(linux) {
  if (!linux) {
    return 'const input = require("node:fs").readFileSync(0, "utf8");';
  }
  return `
    const fs = require("node:fs");
    if (process.env.TEST_CHANGE_WHILE_WAITING) {
      fs.appendFileSync(process.env.TEST_CHANGE_WHILE_WAITING, "// changed during wait");
    }
    fs.writeSync(1, process.env.TEST_CHANGE_WHILE_WAITING ? "W" : "+");
    const buffer = Buffer.alloc(65536);
    let input = "";
    while (!input.endsWith("\\0")) {
      const count = fs.readSync(0, buffer);
      if (!count) {
        process.exit(127);
      }
      input += buffer.toString("utf8", 0, count);
    }
  `;
}
ChildProcess.prototype.spawn = function (options) {
  const { file, args, windowsHide, cwd } = options;
  if (/docker/i.test(file)) {
    appendFileSync(join(tmpdir(), "docker-called"), file);
    throw new Error("Docker is forbidden");
  }
  if (process.env.TEST_REAL_ARCHLINUX === "1" || (file !== "python.exe" && file !== "wsl.exe")) {
    return original.call(this, options);
  }
  assert.equal(windowsHide, true);
  const linux = file === "wsl.exe";
  if (linux) {
    assert.deepEqual(args.slice(1, 7), ["--distribution", process.env.TEST_WSL_DISTRO || "Arch", "--cd", cwd, "--exec", "python3"]);
  }
  if (args.at(-1).includes("json.dumps(versions())")) {
    if (linux) {
      probes.push(new WeakRef(this));
    }
    const host = linux ? "x86_64-unknown-linux-gnu" : "x86_64-pc-windows-msvc";
    const version = linux ? process.env.TEST_WSL_VERSION || "1.92" : "1.92";
    const tools = `
import subprocess
def version(args, **kwargs):
    if args[-1] == "-vV":
        return "host: ${host}"
    return ${JSON.stringify(version)}
subprocess.check_output = version
`;
    options.file = "python.exe";
    let probe = tools + args.at(-1);
    if (linux && process.env.TEST_WSL_MISSING) {
      probe = "raise SystemExit(1)";
    } else if (linux && process.env.TEST_WSL_FAULT) {
      const fault = process.env.TEST_WSL_FAULT;
      if (fault === "hang") {
        probe = "import time\ntime.sleep(60)";
      } else if (fault === "spawn") {
        options.file = join(cwd, "missing-wsl.exe");
      } else {
        if (fault === "once") {
          delete process.env.TEST_WSL_FAULT;
        }
        const stream = fault === "once" ? "stdout" : "stderr";
        probe = `
import sys
sys.${stream}.buffer.write("private-data Wsl/Service/E_UNEXPECTED".encode("utf-16le"))
raise SystemExit(1)
`;
      }
    }
    options.args = [options.file, "-I", "-X", "utf8", "-c", probe];
  } else if (linux && failAfterWait) {
    failAfterWait = false;
    this.once("close", earlyExit.resolve);
    options.file = process.execPath;
    options.args = [process.execPath, "-e", `
      const fs = require("node:fs");
      fs.writeSync(1, "W");
      fs.writeSync(2, "cannot create WSL scratch directory");
      process.exit(1);
    `];
  } else if (args.includes("clippy")) {
    const platform = linux ? "WSL" : "Windows";
    appendFileSync(join(tmpdir(), "clippy-runs"), platform + "\n");
    const script = `
      ${snapshotInput(linux)}
      if (${linux} && process.env.TEST_ADVANCE_TARGET) {
        require("node:child_process").execFileSync("git", ["commit", "--allow-empty", "-m", "advance"], {
          cwd: process.env.TEST_ADVANCE_TARGET, windowsHide: true,
        });
      }
      console.log(JSON.stringify({
        normal: "", complete: true, missing: [], strictExit: 101,
        visible: [{ lint: "clippy::example", key: "example", message: "existing finding" }],
        exceptions: [], count: 0, diagnostics: [], suppressed: 0,
      }));
      process.exitCode = 101;
    `;
    options.file = process.execPath;
    options.args = [process.execPath, "-e", script];
  } else {
    assert.deepEqual(args.slice(-3), [".", "cargo", "test"]);
    if (!simulateExit) {
      appendFileSync(join(tmpdir(), "runs"), cwd + "\n");
    }
    const script = `
      ${snapshotInput(linux)}
      require("node:assert")(input.includes("fn snapshot") && input.includes("toolchain changed"));
      console.log("checked snapshot");
      process.exit(${linux ? Number(process.env.TEST_WSL_EXIT || 0) : 0});
    `;
    options.file = process.execPath;
    options.args = [process.execPath, "-e", script];
  }
  return original.call(this, options);
};
