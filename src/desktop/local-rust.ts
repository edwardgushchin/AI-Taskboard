import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { TaskboardError } from "../cli/model.ts";
import { stopChildProcess } from "./stop-child-process.ts";

// Run from a neutral directory. WSL --cd translates the absolute Windows path.
export function startRustPython(platform: string, cwd: string, args: string[]) {
  const python = ["-I", "-X", "utf8", ...args];
  const options = { cwd, windowsHide: true };
  if (platform === "Windows") {
    return spawn("python.exe", python, options);
  }
  return spawn("wsl.exe", ["--distribution", platform.slice(4), "--cd", cwd,
    "--exec", "python3", ...python], options);
}

export const rustTools = String.raw`
import json, os, pathlib, subprocess, sys, tomllib
if os.name == "posix":
    os.environ["PATH"] = str(pathlib.Path.home() / ".cargo/bin") + ":" + os.environ["PATH"]
def versions():
    tools = ["rustc", "cargo", "rustfmt", "clippy-driver"]
    result = {tool: subprocess.check_output([tool, "-V"], text=True).strip() for tool in tools}
    result["host"] = subprocess.check_output(["rustc", "-vV"], text=True).split("host: ")[1].splitlines()[0]
    result["python"] = sys.version.split()[0]
    return result
`;

export async function rustEnvironment(platform: string) {
  const hint = "Check Python 3.11+, rustc, cargo, rustfmt and Clippy in " + platform + ".";
  if (process.platform !== "win32") {
    throw new TaskboardError("CHECKS_REQUIRED", "Trusted Windows + WSL checks require Windows.");
  }
  const child = startRustPython(platform, tmpdir(), ["-c", rustTools + "print(json.dumps(versions()))"]);
  const stop = stopChildProcess(child);
  const timer = setTimeout(stop, 30000);
  try {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", chunk => {
      if (output.length < 8192) {
        output += chunk;
      }
    });
    child.stdin.end();
    child.stderr.resume();
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const versions: Record<string, string> = JSON.parse(output);
    const expected = platform === "Windows" ? "-windows-" : "-linux-";
    if (code !== 0 || !versions.host.includes(expected) ||
        !["rustc", "cargo", "rustfmt", "clippy-driver", "python"].every(tool => typeof versions[tool] === "string" && versions[tool].trim())) {
      throw new Error(hint);
    }
    return { host: platform, docker: "", image: "", versions };
  } catch {
    throw new TaskboardError("CHECKS_REQUIRED", hint);
  } finally {
    clearTimeout(timer);
    await stop();
  }
}

export function probeRust(distro: string) {
  return Promise.all(["Windows", "WSL " + distro].map(rustEnvironment));
}
