import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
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

// Keep the supervisor outside the worker's session. Killing wsl.exe alone
// does not reliably stop Cargo or release its Linux working directory.
export const wslSnapshot = String.raw`
import fcntl, os, select, signal, subprocess, sys, tempfile
# Windows keeps the input pipe open until exit. Even a killed CLI drops its end.
owner = select.poll()
owner.register(0, select.POLLHUP)
def check_owner(*_):
    if owner.poll(0):
        sys.exit(127)

if sys.argv[3:4] == ["cargo"]:
    # Advisory lock on a stable inode in this distribution. No lock file to
    # replace or reap. Only the supervisor holds it, through directory cleanup.
    gate = os.open("/var/tmp", os.O_DIRECTORY)
    try:
        fcntl.flock(gate, fcntl.LOCK_EX | fcntl.LOCK_NB)
        ready = b"+"
    except BlockingIOError:
        signal.signal(signal.SIGALRM, check_owner)
        signal.setitimer(signal.ITIMER_REAL, 0.2, 0.2)
        fcntl.flock(gate, fcntl.LOCK_EX)
        signal.setitimer(signal.ITIMER_REAL, 0)
        ready = b"W"
    check_owner()
    os.write(1, ready)

with tempfile.TemporaryDirectory(prefix="taskboard-rust-", dir="/var/tmp") as work:
    scratch = os.path.join(work, "tmp")
    os.mkdir(scratch)
    os.environ.update(TMPDIR=scratch, TMP=scratch, TEMP=scratch)
    worker = subprocess.Popen([sys.executable, "-I", "-X", "utf8", "-c", *sys.argv[1:]],
                              cwd=work, start_new_session=True)
    try:
        while not owner.poll(0):
            try:
                sys.exit(worker.wait(timeout=0.2))
            except subprocess.TimeoutExpired:
                pass
        sys.exit(127)
    finally:
        try:
            os.killpg(worker.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        worker.wait()
`;

export const rustTools = String.raw`
import hashlib, json, os, pathlib, subprocess, sys, tomllib
if os.name == "posix":
    os.environ["PATH"] = str(pathlib.Path.home() / ".cargo/bin") + ":" + os.environ["PATH"]
# Apply the same environment inside each platform for probing and execution.
# Exclude task/session variables and never store the values in a check report.
system = {
    "PATH", "PATHEXT", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
    "SYSTEMROOT", "WINDIR", "COMSPEC", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
    "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "INCLUDE", "LIB", "LIBPATH",
    "CC", "CXX", "AR", "CFLAGS", "CXXFLAGS", "LDFLAGS", "LD_LIBRARY_PATH", "PKG_CONFIG_PATH",
}
for key in list(os.environ):
    if key not in system and not key.startswith(("CARGO_", "RUST", "CLIPPY_", "CC_", "CXX_", "AR_")):
        del os.environ[key]
# The WSL supervisor owns these paths. The launcher itself is part of the cache key.
identity = dict(os.environ)
if os.name == "posix":
    for key in ("TMPDIR", "TMP", "TEMP"):
        identity.pop(key, None)
build_environment = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
def versions():
    tools = ["rustc", "cargo", "rustfmt", "clippy-driver"]
    result = {tool: subprocess.check_output([tool, "-V"], text=True).strip() for tool in tools}
    result["host"] = subprocess.check_output(["rustc", "-vV"], text=True).split("host: ")[1].splitlines()[0]
    result["python"] = sys.version.split()[0]
    result["buildEnvironment"] = build_environment
    return result
`;

async function probeVersions(platform: string) {
  const launchError = platform === "Windows"
    ? "Could not start python.exe on Windows."
    : "Could not start wsl.exe. Check WSL availability.";
  let child;
  try {
    child = startRustPython(platform, tmpdir(), ["-c", rustTools + "print(json.dumps(versions()))"]);
  } catch {
    throw new TaskboardError("CHECKS_REQUIRED", launchError);
  }
  const stop = stopChildProcess(child);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void stop();
  }, 30_000);
  try {
    let output = "";
    let diagnostic = "";
    child.stdout.setEncoding("utf8").on("data", chunk => {
      output += chunk.slice(0, 8192 - output.length);
    });
    child.stderr.setEncoding("utf8").on("data", chunk => {
      diagnostic += chunk.slice(0, 8192 - diagnostic.length);
    });
    child.stdin.end();
    let failed = false;
    const code = await new Promise<number | null>(resolve => {
      child.once("error", () => {
        failed = true;
      });
      child.once("close", resolve);
    });
    if (timedOut) {
      return { transient: platform + " tool probe timed out after 30 seconds." };
    }
    if (failed) {
      throw new TaskboardError("CHECKS_REQUIRED", launchError);
    }
    // wsl.exe can write UTF-16LE diagnostics to either stream. Never expose their contents.
    if (platform !== "Windows" && code !== 0 && /Wsl\/Service\//i.test((diagnostic + "\n" + output).replaceAll("\0", ""))) {
      return { transient: "WSL service failed to start the tool probe. Check WSL availability." };
    }
    return { code, output };
  } finally {
    clearTimeout(timer);
    await stop();
  }
}

export async function rustEnvironment(platform: string) {
  if (process.platform !== "win32") {
    throw new TaskboardError("CHECKS_REQUIRED", "Trusted Windows + WSL checks require Windows.");
  }
  let result = await probeVersions(platform);
  if (result.transient && platform !== "Windows") {
    await delay(1000);
    result = await probeVersions(platform);
  }
  if (result.transient !== undefined) {
    throw new TaskboardError("CHECKS_REQUIRED", result.transient);
  }
  const hint = "Check Python 3.11+, rustc, cargo, rustfmt and Clippy in " + platform + ".";
  try {
    const { code, output } = result;
    const versions: Record<string, string> = JSON.parse(output);
    const expected = platform === "Windows" ? "-windows-" : "-linux-";
    if (code !== 0 || !versions.host.includes(expected) || !/^[0-9a-f]{64}$/.test(versions.buildEnvironment) ||
        !["rustc", "cargo", "rustfmt", "clippy-driver", "python"].every(tool => typeof versions[tool] === "string" && versions[tool].trim())) {
      throw new Error(hint);
    }
    return { host: platform, docker: "", image: "", versions };
  } catch {
    throw new TaskboardError("CHECKS_REQUIRED", hint);
  }
}

export async function probeRust(distro: string) {
  const results = await Promise.allSettled(["Windows", "WSL " + distro].map(rustEnvironment));
  return results.map(result => {
    if (result.status === "rejected") {
      throw result.reason;
    }
    return result.value;
  });
}
