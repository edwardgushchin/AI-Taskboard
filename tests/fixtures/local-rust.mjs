import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Intercept both spawn and execFile, including calls made by the CLI subprocess.
const original = ChildProcess.prototype.spawn;
export function restore() {
  ChildProcess.prototype.spawn = original;
}
ChildProcess.prototype.spawn = function (options) {
  const { file, args, windowsHide, cwd } = options;
  if (/docker/i.test(file)) {
    appendFileSync(join(tmpdir(), "docker-called"), file);
    throw new Error("Docker is forbidden");
  }
  if (file !== "python.exe" && file !== "wsl.exe") {
    return original.call(this, options);
  }
  assert.equal(windowsHide, true);
  const linux = file === "wsl.exe";
  if (linux) {
    assert.deepEqual(args.slice(1, 7), ["--distribution", "Arch", "--cd", cwd, "--exec", "python3"]);
  }
  const versions = {
    rustc: linux ? process.env.TEST_WSL_VERSION || "1.92" : "1.92",
    cargo: "1.92", rustfmt: "1", "clippy-driver": "1", python: "3.13",
    host: linux ? "x86_64-unknown-linux-gnu" : "x86_64-pc-windows-msvc",
  };
  let script;
  if (args.at(-1).includes("json.dumps(versions())")) {
    script = linux && process.env.TEST_WSL_MISSING
      ? "process.exit(1)"
      : "console.log(" + JSON.stringify(JSON.stringify(versions)) + ")";
  } else {
    assert.deepEqual(args.slice(-3), [".", "cargo", "test"]);
    appendFileSync(join(tmpdir(), "runs"), cwd + "\n");
    script = `
      const input = require("node:fs").readFileSync(0, "utf8");
      require("node:assert")(input.includes("fn snapshot") && input.includes("toolchain changed"));
      console.log("checked snapshot");
      process.exit(${linux ? Number(process.env.TEST_WSL_EXIT || 0) : 0});
    `;
  }
  options.file = process.execPath;
  options.args = [process.execPath, "-e", script];
  return original.call(this, options);
};
