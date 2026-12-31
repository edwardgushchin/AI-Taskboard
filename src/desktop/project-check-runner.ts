import { rustArchitecture } from "./rust-architecture.ts";
import { compareLint } from "./lint-comparison.ts";
import { rustLint } from "./rust-lint.ts";
import { execFile, spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync, createReadStream, readdirSync, statSync } from "node:fs";
import { once } from "node:events";
import { defaultRustImage, localDocker, localImageId, type RustImage } from "./local-docker.ts";
export { localDocker };
import { tmpdir } from "node:os";
import { probeRust, rustEnvironment, rustTools, startRustPython, wslSnapshot } from "./local-rust.ts";
import { stopChildProcess } from "./stop-child-process.ts";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual, promisify, stripVTControlCharacters } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { TaskboardError } from "../cli/model.ts";
import { saveCheckLog } from "../cli/check-log.ts";
import { recordCheck } from "../cli/timeline.ts";
import { readSavedText } from "../cli/artifacts.ts";
import { redactSecrets } from "../cli/redact.ts";
import { directory, readJson, removeFile, withLock, writeJson } from "../cli/storage.ts";
import { executionSettings, checkSettingsKey, planProjectChecks, readProjectChecks } from "./project-check-settings.ts";
import { deslopBinary, deslopReview } from "./deslop-please.ts";

export type Snapshot = {
  taskId: string;
  head: string;
  targetHead: string;
  tree: string;
  base?: string;
  paths: string[];
} & ({ stage: "review"; token: string } | { stage: "merge" });

type Rule = ReturnType<typeof planProjectChecks>["applicable"][number];
type Step = { attempt: string; remaining: string[] };
type Outcome = "passed" | "failed" | "start-error" | "cancelled" | "timeout" | "interrupted";
const runtime = { node: process.version, platform: process.platform, arch: process.arch };

type Result = {
  id: string;
  attempt?: string;
  runtime?: typeof runtime;
  forced?: boolean;
  snapshot: Snapshot;
  version: number;
  rule: Rule;
  environment: { host: string; endpoint?: string; image: string; docker: string; versions?: Record<string, string> };
  reuse?: { source: string; head: string; tree: string; started: number; reason: string };
  started: number;
  durationMs: number;
  executionStart?: number;
  queueStart?: number;
  queueEnd?: number;
  wslWaitStart?: number;
  wslWaitMs?: number;
  outcome: Outcome;
  resourceHint?: string;
  exitCode: number | null;
  output: string;
  sha256: string;
  truncated: boolean;
  pending: boolean;
};

const execute = promisify(execFile);
const options = { windowsHide: true, timeout: 30000 };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const running = new Set<string>();
const active = new Map<string, Promise<Result>>();
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const limit = 65536;

function runsAffectedTests(rule: Rule) {
  return rule.program === "node" && rule.cwd === "." && isDeepStrictEqual(rule.args, ["/opt/check/headless.mjs"]);
}

export function affectedTests(files: string[], changes: string[]) {
  const tests = files.filter(path => /^tests\/.*\.test\.[cm]?[jt]s$/.test(path));
  // Only narrow standalone renderer scripts with known consumers. Shared modules,
  // unknown inputs and deleted paths (including rename sources) need all suites.
  const components = new Map([
    ["src/desktop/keyboard-focus.js", ["keyboard-focus"]],
    ["src/desktop/image-preview.js", ["image-preview", "localization"]],
    ["src/desktop/markdown.js", ["markdown", "chat-activity", "localization"]],
  ]);
  const selected = new Set<string>();
  for (const path of changes) {
    if (tests.includes(path)) {
      selected.add(path);
      continue;
    }
    const suites = components.get(path);
    if (!suites || !files.includes(path)) {
      return tests;
    }
    for (const suite of suites) {
      const file = "tests/" + suite + ".test.ts";
      if (!tests.includes(file)) {
        return tests;
      }
      selected.add(file);
    }
  }
  return selected.size ? [...selected] : tests;
}

// The board supplies the image. No checkout, attributes, filters or host mounts.
// The manifest is followed by git cat-file --batch records in the same order.
const bootstrap = String.raw`
import json, os, pathlib, sys
interfaces = pathlib.Path("/sys/class/net").glob("*/flags")
if {p.parent.name for p in interfaces if int(p.read_text(), 16) & 1} != {"lo"}:
    print("Expected loopback only", file=sys.stderr)
    sys.exit(127)
root = pathlib.Path("/tmp/source")
`;

function unpack(wsl: boolean) {
  const end = wsl ? String.raw`if stream.read(1) != b"\0":
    sys.exit("Invalid snapshot end")
with open(os.devnull, "rb") as empty:
    os.dup2(empty.fileno(), 0)` : `if stream.read(1):
    sys.exit("Unexpected data")`;
  return String.raw`
stream = sys.stdin.buffer
root.mkdir()
names = []
base = {}
records, tests = json.loads(stream.readline())
for name, oid, mode in records:
    header = stream.readline().split()
    if header[:2] != [oid.encode(), b"blob"]:
        sys.exit("Invalid Git blob")
    if mode == 0:
        base[name] = stream.read(int(header[2])).decode()
        if stream.read(1) != b"\n":
            sys.exit("Invalid base framing")
        continue
    names.append(name)
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    remaining = int(header[2])
    with path.open("xb") as file:
        while remaining:
            chunk = stream.read(min(remaining, 65536))
            if not chunk:
                sys.exit("Incomplete Git blob")
            file.write(chunk)
            remaining -= len(chunk)
    path.chmod(mode)
    if stream.read(1) != b"\n":
        sys.exit("Invalid Git framing")
${end}
os.chdir(root / sys.argv[1])
if sys.argv[2] in ("npm", "node"):
    deps = pathlib.Path("/opt/check")
    for name in ("package-lock.json", "package.json"):
        path = pathlib.Path(name)
        if not path.is_file() or path.read_bytes().replace(b"\r\n", b"\n") != (deps / name).read_bytes().replace(b"\r\n", b"\n"):
            print("Rebuild ai-taskboard-node:24 for " + name, file=sys.stderr)
            sys.exit(127)
    pathlib.Path("node_modules").symlink_to(deps / "node_modules")
    os.environ.update(CI="true", npm_config_offline="true", npm_config_update_notifier="false")
    if sys.argv[2:] == ["npm", "run", "check"]:
        os.environ["NODE_OPTIONS"] = "--max-old-space-size=768"
    if tests is not None:
        if not tests:
            sys.exit("No matching headless tests in snapshot. Add coverage or explain the omission to the owner.")
        print("Headless tests:", *tests, flush=True)
        os.environ["NODE_COMPILE_CACHE"] = "/tmp/node-compile-cache"
        sys.argv.extend(tests)
if sys.argv[2] == "cargo":
    import shutil
    if sys.argv[3:4] == ["test"]:
        # A fresh tmpfs cannot reuse incremental builds. Leave room for test binaries.
        os.environ["CARGO_INCREMENTAL"] = "0"
        os.environ["CARGO_PROFILE_TEST_DEBUG"] = "0"
    components = {"fmt": ["cargo-fmt", "rustfmt"], "clippy": ["cargo-clippy", "clippy-driver"]}
    for tool in components.get(sys.argv[3] if len(sys.argv) > 3 else "", []):
        if not shutil.which(tool):
            print("Missing Rust component: " + tool, file=sys.stderr)
            sys.exit(127)
`;

}

export function runsEslint(rule: Rule) {
  return rule.program === "eslint" || rule.program === "node" && rule.args[0] === "node_modules/eslint/bin/eslint.js";
}

function clippy(rule: Rule) {
  return rule.program === "cargo" && rule.args[0] === "clippy";
}

function wslCargo(rule: Rule) {
  return rule.localPlatform?.startsWith("WSL ") && rule.program === "cargo";
}

export function wslCargoWait(ready: unknown, start: number, end: number) {
  const marker = Buffer.isBuffer(ready) ? ready.toString() : undefined;
  switch (marker) {
    case "+":
      return;
    case "W":
      return { wslWaitStart: start, wslWaitMs: end - start };
    default:
      throw new Error("WSL Cargo supervisor failed to acquire the lock");
  }
}

function lintBase(snapshot: Snapshot) {
  return snapshot.base ?? snapshot.targetHead;
}

function containerScript(rule: Rule) {
  let prefix = bootstrap;
  if (rule.localPlatform) {
    prefix = rustTools + String.raw`
root = pathlib.Path.cwd() / "source"
expected = json.loads(sys.stdin.buffer.readline())
`;
  }
  const verify = rule.localPlatform ? String.raw`
if versions() != expected:
    sys.exit("Rust toolchain changed in the snapshot")
` : "";
  const action = rule.program === "rust-architecture" ? rustArchitecture : clippy(rule) ? rustLint : launch;
  return prefix + unpack(!!rule.localPlatform?.startsWith("WSL ")) + verify + action;
}

const launch = String.raw`
try:
    if os.name == "nt":
        import subprocess
        sys.exit(subprocess.call(sys.argv[2:]))
    os.execvp(sys.argv[2], sys.argv[2:])
except OSError as error:
    print(error, file=sys.stderr)
    sys.exit(127)
`;

async function manifest(project: string, snapshot: Snapshot, baseline = false) {
  const { tree, head, targetHead, base } = snapshot;
  for (const id of [tree, head, targetHead, base ?? head]) {
    if (!oid.test(id)) {
      throw new Error("Expected full Git object IDs");
    }
  }
  const git = ["--no-replace-objects"];
  const config = { ...options, cwd: project };
  const type = await execute("git", [...git, "cat-file", "-t", tree], config);
  if (type.stdout.trim() !== "tree" && !(baseline && type.stdout.trim() === "commit")) {
    throw new Error("Expected a Git tree");
  }
  const { stdout } = await execute("git", [...git, "ls-tree", "-rz", tree], {
    ...config, maxBuffer: 16 << 20, encoding: "buffer",
  });
  const records = new TextDecoder("utf8", { fatal: true }).decode(stdout).split("\0");
  records.pop();
  return records.map(record => {
    const [mode, kind, hash] = record.slice(0, record.indexOf("\t")).split(" ");
    const name = record.slice(record.indexOf("\t") + 1);
    if (kind !== "blob" || !oid.test(hash) || !["100644", "100755"].includes(mode) ||
        name.includes("\\") || name.split("/").some(part => !part || [".", "..", ".git"].includes(part))) {
      throw new Error("Unsupported link, submodule or unsafe path");
    }
    return [name, hash, mode === "100755" ? 0o755 : 0o644] as const;
  });
}

type Docker = Awaited<ReturnType<typeof localDocker>>;

export function usesRust(rule: Rule) {
  return rule.program === "cargo" || rule.program === "rust-architecture";
}

async function dockerEnvironment(client: Docker, rule: Rule, rustImage?: RustImage) {
  const environment = { host: process.platform, endpoint: client.endpoint, image: "", docker: "" };
  environment.docker = await client.command("version", "--format", "{{.Server.Os}}/{{.Server.Arch}} {{.Server.Version}}");
  if (!environment.docker.startsWith("linux/")) {
    throw new Error("Linux Docker Engine required");
  }
  const cargo = usesRust(rule);
  const pin = cargo ? rustImage : undefined;
  const node = rule.program === "node" || rule.program === "npm";
  const image = runsEslint(rule) ? "ai-taskboard-eslint:9"
    : node ? "ai-taskboard-node:24"
    : cargo ? defaultRustImage : "python:3.12-slim";
  environment.image = await localImageId(client, pin?.tag ?? image, pin?.id);
  return environment;
}

async function remove(docker: Docker, id: string) {
  try {
    await docker.command("rm", "-fv", "taskboard-" + id);
  } catch (error) {
    if (!/No such container/.test(String(error))) {
      throw error;
    }
  }
}

type Manifest = Awaited<ReturnType<typeof manifest>>;
const clippyConfig = ([path]: Manifest[number]) => /(?:^|\/)\.?clippy\.toml$/.test(path);

export class StaleAcceptance extends TaskboardError {}

async function run(project: string, file: string, report: Result, rustImage: RustImage | undefined,
  signal?: AbortSignal, baselineConfig?: Manifest, ensureCurrent?: () => void) {
  report.executionStart = Date.now();
  let config: Manifest = [];
  const { rule, id, environment } = report;
  const name = "taskboard-" + id;
  const output: Buffer[] = [];
  let size = 0;
  const wsl = rule.localPlatform?.startsWith("WSL ");
  let tail = "";
  let storageFull = false;
  function collect(chunk: Buffer) {
    // Cargo may print the failure after the report limit or across two chunks.
    if (wsl && !storageFull) {
      const text = tail + chunk.toString();
      storageFull = /\bStorageFull\b|No space left on device/.test(text);
      tail = text.slice(-32);
    }
    if (size < limit) {
      output.push(chunk.subarray(0, limit - size));
      size += chunk.length;
    } else {
      report.truncated = true;
    }
  }
  let timer: NodeJS.Timeout | undefined;
  let docker: Docker | undefined;
  let scratch: string | undefined;
  let stopped: "timeout" | "cancelled" | undefined;
  const controller = new AbortController();
  function cancel() {
    stopped ??= "cancelled";
    controller.abort();
  }
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    if (rule.program === "deslop-please") {
      if (!environment.image) {
        Object.assign(environment, await checkEnvironment(rule));
      }
      if (!environment.image) {
        throw new Error("deslop-please unavailable");
      }
      const snapshot = report.snapshot;
      const analysis = await deslopReview(project, {
        id: snapshot.taskId, targetHead: lintBase(snapshot), tree: snapshot.tree,
        paths: snapshot.paths, stage: snapshot.stage, rule,
      }, controller.signal);
      const text = "text" in analysis ? analysis.text : JSON.stringify(analysis);
      if (snapshot.stage === "review" && analysis.blocking) {
        // Preserve the complete list of outstanding diagnostics for the executor.
        report.output = redactSecrets(text);
      } else {
        collect(Buffer.from(text));
      }
      if (analysis.status === "passed" || analysis.status === "informational") {
        report.outcome = "passed";
      } else if (analysis.status === "findings") {
        report.outcome = "failed";
      } else if (analysis.status === "timeout") {
        report.outcome = "timeout";
      }
      if ("exitCodes" in analysis) {
        report.exitCode = analysis.status === "passed" ? 0 : Math.max(0, ...analysis.exitCodes);
      }
    } else {
      await runSnapshot();
    }
  } catch (error) {
    if (error instanceof StaleAcceptance) {
      throw error;
    }
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    const detail = failure.stderr || failure.message;
    const missing = failure.code === "ENOENT" && failure.path === deslopBinary || /No such image/i.test(detail);
    collect(Buffer.from(missing ? rule.program + " unavailable: " + detail : detail));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    if (scratch) {
      await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
    if (docker) {
      await remove(docker, id);
    }
  }

  async function runSnapshot() {
    let files = await manifest(project, report.snapshot);
    if (baselineConfig) {
      // Replace the entire set, including nested additions, renames and deletions.
      files = files.filter(entry => !clippyConfig(entry)).concat(baselineConfig);
    } else if (clippy(rule)) {
      config = files.filter(clippyConfig);
    }
    const previous = clippy(rule) ? await manifest(project, {
      ...report.snapshot, tree: lintBase(report.snapshot),
    }, true) : [];
    const records = [...files, ...previous.filter(([path]) =>
      /(?:\.rs|(?:^|\/)(?:Cargo\.toml|\.cargo\/config(?:\.toml)?))$/.test(path)
    ).map(([path, hash]) => [path, hash, 0] as const)];
    if (rule.cwd !== "." && (rule.cwd.split("/").some(p => !p || p === "." || p === ".." || p.includes("\\")) ||
        !files.some(([path]) => path.startsWith(rule.cwd + "/")))) {
      throw new Error("Invalid check directory");
    }
    if (rule.seconds > 2147483) {
      throw new Error("Timeout exceeds timer range");
    }
    if (rule.localPlatform && rule.trustedRustWsl) {
      if (records.some(([path]) => /[:<>"|?*]|[. ](?:\/|$)|(?:^|\/)(?:con|prn|aux|nul|com\d|lpt\d)(?:[./]|$)/i.test(path))) {
        throw new Error("Unsafe Windows snapshot path");
      }
      const platforms = await probeRust(rule.trustedRustWsl);
      const selected = platforms.find(item => item.host === rule.localPlatform);
      if (!selected) {
        throw new Error("Unknown local Rust platform");
      }
      Object.assign(environment, selected);
      controller.signal.throwIfAborted();
      if (!wsl) {
        scratch = await mkdtemp(join(tmpdir(), "taskboard-rust-"));
      }
      const script = Buffer.from(containerScript(rule));
      // Clippy's audit exceeds the Windows command-line limit. Frame it before the manifest.
      const child = startRustPython(rule.localPlatform, scratch ?? tmpdir(), [
        "-c", ...(wsl ? [wslSnapshot] : []), "import sys; exec(sys.stdin.buffer.read(" + script.length + "))",
        rule.cwd, rule.program, ...rule.args,
      ]);
      const stop = stopChildProcess(child);
      let fallback: NodeJS.Timeout | undefined;
      const abort = () => {
        if (wsl) {
          child.stdin.destroy();
          fallback = setTimeout(stop, 30_000);
          return;
        }
        void stop();
      };
      controller.signal.addEventListener("abort", abort, { once: true });
      // The supervisor can close while we revalidate the snapshot after waiting.
      const exit = closed(child);
      child.stderr.on("data", collect);
      try {
        if (wslCargo(rule)) {
          const start = Date.now();
          const ready = await Promise.race([once(child.stdout, "data").then(([data]) => data), exit]);
          controller.signal.throwIfAborted();
          const waited = wslCargoWait(ready, start, Date.now());
          if (waited) {
            Object.assign(report, waited);
            await ensureCurrent?.();
            controller.signal.throwIfAborted();
          }
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          await exit;
          return;
        }
        const code = await transferSnapshot(child, records, script, exit);
        if (code !== null && code !== 127) {
          report.exitCode = code;
          report.outcome = code === 0 ? "passed" : "failed";
        }
      } finally {
        controller.signal.removeEventListener("abort", abort);
        if (wsl && child.exitCode === null && child.signalCode === null) {
          if (!fallback) {
            abort();
          }
          await exit;
        }
        clearTimeout(fallback);
        await stop();
      }
      return;
    }
    const client = await localDocker();
    environment.endpoint = client.endpoint;
    const cargo = usesRust(rule);
    const eslint = runsEslint(rule);
    const command = eslint
      ? ["/usr/local/bin/node", "/opt/eslint/node_modules/eslint/bin/eslint.js",
        "--no-config-lookup", "--config", "/opt/eslint/eslint.config.mjs", "--no-inline-config",
        ...rule.args.slice(rule.program === "node" ? 1 : 0)]
      : [rule.program, ...rule.args];
    Object.assign(environment, await dockerEnvironment(client, rule, rustImage));
    controller.signal.throwIfAborted();
    writeJson(file + ".pending", report);
    docker = client;
    // Git workers can outlive their parents. Reap them without raising the PID limit.
    const init = runsAffectedTests(rule) ? ["--init"] : [];
    await client.command("create", "-i", "--name", name, "--pull=never", "--network=none", "--read-only",
      ...init,
      "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=65534:65534", "--log-driver=none",
      "--pids-limit=128", "--memory=1g", "--cpus=2", "--tmpfs=/tmp:rw,exec,nosuid,nodev,size=512m",
      "--entrypoint=/usr/bin/env", environment.image, "-i", cargo
        ? "PATH=/opt/rust-bin:/usr/local/bin:/usr/bin:/bin"
        : "PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp",
      cargo || eslint || rule.program === "node" || rule.program === "npm" ? "python3" : "python",
      "-I", "-c", containerScript(rule), rule.cwd, ...command);
    controller.signal.throwIfAborted();
    const child = client.start(name, controller.signal);
    const code = await transferSnapshot(child, records);
    if (code !== null) {
      const state = JSON.parse(await client.command("inspect", "--format", "{{json .State}}", name));
      if (state.OOMKilled) {
        report.resourceHint = "Docker reported an out-of-memory kill.";
      }
      if (state.Status === "exited" && state.ExitCode === code && !state.Error && !state.OOMKilled) {
        report.exitCode = code;
        if (code !== 127) {
          report.outcome = code === 0 ? "passed" : "failed";
        }
      }
    }
  }

  function closed(child: ReturnType<typeof startRustPython>) {
    return new Promise<number | null>(resolve => {
      child.on("error", error => collect(Buffer.from(error.message)));
      child.once("close", resolve);
    });
  }

  async function transferSnapshot(child: ReturnType<typeof startRustPython>,
    records: readonly (readonly (string | number)[])[], script?: Buffer, exit = closed(child)) {
    const blobs = spawn("git", ["--no-replace-objects", "cat-file", "--batch"], {
      cwd: project, windowsHide: true, signal: controller.signal,
    });
    child.stdout.on("data", collect);
    if (!script) {
      child.stderr.on("data", collect);
    }
    blobs.stderr.on("data", collect);
    timer = setTimeout(() => {
      stopped ??= "timeout";
      controller.abort();
    }, rule.seconds * 1000);
    child.stdin.on("error", () => blobs.kill());
    if (script) {
      child.stdin.write(script);
      child.stdin.write(JSON.stringify(environment.versions) + "\n");
    }
    const tests = runsAffectedTests(rule) ? affectedTests(records.map(([name]) => String(name)), report.snapshot.paths) : null;
    child.stdin.write(JSON.stringify([records, tests]) + "\n");
    // In WSL a NUL after the final framed blob replaces EOF. Closing the pipe
    // signals cancellation to the supervisor, including on abrupt CLI exit.
    const sent = pipeline(blobs.stdout, child.stdin, { end: !wsl }).then(() => {
      if (wsl) {
        child.stdin.write("\0");
      }
    }).catch(() => false);
    blobs.stdin.on("error", () => blobs.kill());
    blobs.stdin.end(records.map(([, hash]) => hash + "\n").join(""));
    const [code, gitCode, transfer] = await Promise.all([exit, closed(blobs), sent]);
    clearTimeout(timer);
    return !stopped && gitCode === 0 && transfer !== false ? code : null;
  }
  report.outcome = stopped ?? (signal?.aborted ? "cancelled" : report.outcome);
  report.truncated ||= size > limit;
  report.output ||= redactSecrets(stripVTControlCharacters(Buffer.concat(output).toString()).replace(/[^\P{Cc}\n\t]/gu, ""));
  if (storageFull && report.outcome !== "passed") {
    report.resourceHint = "WSL reported StorageFull. Check the filesystem containing /var/tmp.";
    if (report.truncated) {
      report.output = report.resourceHint + "\n" + report.output;
    }
  }
  if (!rule.localPlatform && rule.program === "cargo" && report.outcome === "failed" && !report.output.includes("test result: FAILED")) {
    if (report.output.includes("No space left on device")) {
      report.resourceHint = "Cargo output reports no space left. Check the container tmpfs.";
    } else if (report.output.includes("ld terminated with signal 7")) {
      report.resourceHint = "Linker SIGBUS. Check tmpfs usage before diagnosing a test failure.";
    }
  }
  if (rule.program !== "deslop-please" || report.snapshot.stage !== "review") {
    report.truncated ||= report.output.length > limit;
    report.output = report.output.slice(0, limit);
  }
  if (clippy(rule) && !baselineConfig && !report.truncated && report.outcome === "failed" && report.exitCode === 101) {
    try {
      // The first container has released its abort listener. Follow the caller through the second run.
      await compareClippy(project, file, report, signal ?? controller.signal, config, rustImage, ensureCurrent);
      signal?.throwIfAborted();
    } catch (error) {
      if (error instanceof StaleAcceptance) {
        removeFile(file + ".pending");
        throw error;
      }
      report.outcome = signal?.aborted ? "cancelled" : "start-error";
      report.output = redactSecrets(String(error));
    }
  }
  if (clippy(rule) && !report.output.startsWith('{"normal":')) {
    report.output = JSON.stringify({ complete: false, suppressed: null, unavailable: report.output });
  }
  report.durationMs = Date.now() - report.started;
  report.sha256 = digest(report.output);
  report.pending = false;
  writeJson(file, report);
  removeFile(file + ".pending");
  return report;
}

async function compareClippy(project: string, file: string, report: Result, signal: AbortSignal,
  config: Manifest, rustImage?: RustImage, ensureCurrent?: () => void) {
  const current = JSON.parse(report.output);
  if (!current.complete || current.missing.length || current.strictExit !== 101 || !current.visible.length) {
    return;
  }
  const { snapshot, rule, version } = report;
  const base = lintBase(snapshot);
  const tree = (await execute("git", ["--no-replace-objects", "rev-parse", "--verify", base + "^{tree}"],
    { ...options, cwd: project, signal })).stdout.trim();
  const previous = newReport({ ...snapshot, tree }, rule, version);
  const path = file.replace(report.id, previous.id);
  running.add(previous.id);
  try {
    await ensureCurrent?.();
    await run(project, path, previous, rustImage, signal, config, ensureCurrent);
    signal.throwIfAborted();
    if (previous.truncated || !isDeepStrictEqual(previous.environment, report.environment) ||
        ![0, 101].includes(previous.exitCode ?? -1)) {
      throw new Error("Cannot verify Clippy baseline: " + previous.output);
    }
    const prior = JSON.parse(previous.output);
    if (!prior.complete || prior.strictExit !== previous.exitCode || !Array.isArray(prior.visible)) {
      throw new Error("Incomplete Clippy baseline: " + previous.output);
    }
    const added = await compareLint(project, tree, snapshot.tree, prior.visible, current.visible, signal);
    current.visible.forEach((item: { isNew: boolean }, index: number) => {
      item.isNew = added[index];
    });
    current.newCount = added.filter(Boolean).length;
    current.technicalDebt = added.length - current.newCount;
    current.base = base;
    current.configTree = snapshot.tree;
    report.output = JSON.stringify(current);
    report.truncated = report.output.length > limit;
    if (!current.newCount && !report.truncated) {
      report.outcome = "passed";
      report.exitCode = 0;
    }
  } finally {
    running.delete(previous.id);
    removeFile(path);
  }
}

export function reports(profile: string, project: string, create = true) {
  const root = join(profile, "check-results");
  directory(root, create);
  const dir = join(root, checkSettingsKey(project));
  directory(dir, create);
  return dir;
}

function resultFile(dir: string, id: string) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
    throw new Error("Invalid run ID");
  }
  return join(dir, id + ".json");
}

export function readProjectCheck(profile: string, project: string, id: string) {
  const result = readJson(resultFile(reports(profile, project, false), id)) as Result;
  if (result.id !== id || digest(result.output) !== result.sha256) {
    throw new Error("Invalid check report");
  }
  return result;
}

// One desktop owner per profile. Recover on board open before accepting work.
const recoveries = new Map<string, Promise<void>>();

export async function recoverProjectChecks(profile: string, project: string) {
  const dir = join(profile, "check-results", checkSettingsKey(project));
  if (!existsSync(dir)) {
    return;
  }
  if (readProjectChecks(profile, project).trustedRustWsl) {
    return;
  }
  const current = recoveries.get(dir);
  if (current) {
    return current;
  }
  const recovery = recoverPending(reports(profile, project, false)).finally(() => recoveries.delete(dir));
  recoveries.set(dir, recovery);
  return recovery;
}

async function recoverPending(dir: string) {
  for (const file of await readdir(dir)) {
    if (!file.endsWith(".json.pending")) {
      continue;
    }
    const id = file.slice(0, -".json.pending".length);
    if (running.has(id)) {
      continue;
    }
    const path = resultFile(dir, id);
    const report = readJson(path + ".pending") as Result;
    if (report.id === id && report.pending) {
      await remove(await localDocker(report.environment.endpoint), report.id);
      report.pending = false;
      report.outcome = "interrupted";
      writeJson(path, report);
      removeFile(path + ".pending");
    }
  }
}

function latestFile(dir: string, snapshot: Snapshot, name: string) {
  return join(dir, digest(JSON.stringify([snapshot.taskId, snapshot.stage, name])) + ".latest");
}

function fresh(report: Result) {
  const age = Date.now() - report.started;
  return Number.isSafeInteger(report.started) && age >= 0 && age < 24 * 60 * 60 * 1000;
}

export function latestCheck(profile: string, project: string, snapshot: Snapshot, rule: Rule, version: number) {
  const dir = reports(profile, project);
  const file = latestFile(dir, snapshot, rule.name);
  if (!existsSync(file)) return;
  try {
    const { id, signature } = readJson(file) as { id: string; signature?: string };
    const result = readProjectCheck(profile, project, id);
    if (result.pending === false && fresh(result) && result.version === version && isDeepStrictEqual(result.rule, rule) &&
        isDeepStrictEqual(result.snapshot, snapshot) && signature &&
        signature === cacheBucket(dir, snapshot, rule, version).sign(result)) {
      return result;
    }
  } catch {
    // An interrupted writer or an invalid report never authorizes submission.
  }
}

// A profile-local signature binds the complete outcome, including its exit status.
// Sharded SQLite locks also coalesce requests from independent CLI processes.
function cacheBucket(dir: string, snapshot: Snapshot, rule: Rule, version: number, launcher = runtime) {
  const comparison = rule.program === "deslop-please" || clippy(rule) ? lintBase(snapshot) : null;
  const key = digest(JSON.stringify([
    dir, snapshot.tree, comparison, version, rule, containerScript(rule), launcher.node, launcher.platform, launcher.arch, 3,
    snapshot.stage === "review" ? [snapshot.taskId, snapshot.head, snapshot.targetHead, snapshot.base,
      snapshot.token, snapshot.paths] : null,
    runsAffectedTests(rule) ? snapshot.paths : null,
    ...(rule.localPlatform?.startsWith("WSL ") ? [wslSnapshot] : []),
  ]));
  const folder = join(dir, "merge-" + key[0]);
  directory(folder, true);
  const file = join(folder, "results.json");
  const secret = join(folder, "key.json");
  type Entry = { key: string; report: Result; signature: string };
  function entries(): Entry[] {
    try {
      const saved = readJson(file);
      if (Array.isArray(saved)) return saved.filter(item => item?.key).slice(0, 8);
    } catch {
      // Missing or damaged storage requires a fresh run.
    }
    return [];
  }
  function sign(report: Result, create = false) {
    let salt;
    try {
      salt = readJson(secret);
    } catch {
      // A lost key invalidates all previous signatures in this bucket.
    }
    if (typeof salt !== "string" || salt.length !== 36) {
      if (!create) {
        throw new Error("Missing check signing key");
      }
      salt = randomUUID();
      writeJson(secret, salt);
    }
    return createHmac("sha256", salt).update(JSON.stringify([key, report])).digest("hex");
  }
  return {
    folder,
    key,
    sign,
    find() {
      const entry = entries().find(item => item.key === key);
      if (entry?.report && entry.signature === sign(entry.report, true) && fresh(entry.report) && passedCheck(entry.report)) {
        return entry.report;
      }
    },
    save(report?: Result) {
      const keep = entries().filter(item => item.key !== key && item.report && fresh(item.report));
      if (report && passedCheck(report)) {
        keep.unshift({ key, report, signature: sign(report, true) });
      }
      writeJson(file, keep.slice(0, 8));
    },
  };
}

export async function checkEnvironment(rule: Rule, rustImage?: RustImage): Promise<Result["environment"]> {
  if (rule.program === "deslop-please") {
    const hash = createHash("sha256");
    try {
      for await (const chunk of createReadStream(deslopBinary)) {
        hash.update(chunk);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      // A missing tool invalidates a cached success before the run reports its absence.
      return { host: process.platform, docker: "", image: "" };
    }
    const image = hash.digest("hex");
    return { host: process.platform, docker: "", image };
  }
  if (rule.localPlatform) {
    return rustEnvironment(rule.localPlatform);
  }
  return dockerEnvironment(await localDocker(), rule, rustImage);
}

// Keep recent runs readable by ID. Submitted evidence lives in board artifacts.
function pruneReports(dir: string, current: string) {
  const files = readdirSync(dir);
  const candidates = files.filter(name => /^[0-9a-f-]{36}\.json$/.test(name) && name !== current + ".json");
  if (candidates.length < 128) {
    return;
  }
  const expired = candidates.map(name => ({ name, time: statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.time - a.time).slice(127);
  for (const { name } of expired) {
    const path = join(dir, name);
    if (!existsSync(path + ".pending")) {
      removeFile(path);
    }
  }
}

function trackCheck(dir: string, project: string, request: Result, result: Result, force = false,
  comparison?: string, submission = false, step?: Step) {
  const { snapshot, rule, version } = request;
  const { taskId, tree, stage, paths, head, targetHead, base } = snapshot;
  const inputs = { version, rule, paths, head, targetHead, base, token: stage === "review" ? snapshot.token : undefined };
  const environment = { ...result.environment, node: process.version, arch: process.arch };
  const reused = request.id !== result.id || result.reuse !== undefined;
  const kind = reused ? "reused" : force || stage === "merge" ? "independent" : "ran";
  const origin = comparison ? { stage: result.snapshot.stage, id: result.id, started: result.started } : undefined;
  const passed = passedCheck(result);
  const { outcome, exitCode, resourceHint } = result;
  const reason = resourceHint ?? (passed ? null : outcome === "passed"
    ? (result.truncated ? "Incomplete output" : "Check policy failed")
    : outcome + (exitCode === null ? "" : " exit=" + exitCode));
  saveCheckLog(dir, taskId, {
    runId: request.id,
    ...(step && {
      attempt: step.attempt,
      sourceAttempt: result.attempt,
      decision: result.reuse?.reason ?? (reused ? "Shared concurrent run" :
        force ? "Forced run" : "No matching verified result"),
      remaining: result.outcome === "cancelled" ? [rule.name, ...step.remaining] : step.remaining,
    }),
    ...(reused && { sourceRunId: result.id }),
    stage: submission ? "submit" : stage,
    started: request.started,
    executionStart: reused ? undefined : request.executionStart,
    queueStart: request.queueStart,
    queueEnd: request.queueEnd,
    wslWaitStart: request.wslWaitStart,
    wslWaitMs: request.wslWaitMs,
    durationMs: reused ? 0 : result.durationMs,
    name: redactSecrets(rule.name),
    command: redactSecrets([rule.program, ...rule.args].join(" ")),
    platform: rule.localPlatform ?? (rule.program === "deslop-please" ? environment.host : "Docker"),
    environment,
    outcome, passed, exitCode, reason, targetHead, submitted: head, tree, truncated: result.truncated,
  }, result.output);
  recordCheck(project, taskId, kind, tree, rule.name, inputs, environment, reused ? 0 : result.durationMs, comparison, origin, request);
  return result;
}

async function sharedCheck(dir: string, project: string, report: Result, rustImage: RustImage | undefined,
  signal?: AbortSignal, force = false, ensureCurrent?: () => void) {
  const { id, snapshot, version, rule } = report;
  const file = resultFile(dir, id);
  const cache = cacheBucket(dir, snapshot, rule, version);
  function publish(result: Result) {
    if (snapshot.stage === "review") {
      const signature = cache.sign(result, true);
      withLock(dir, () => {
        const latest = latestFile(dir, snapshot, rule.name);
        if (result.reuse) {
          writeJson(resultFile(dir, result.id), result);
        }
        if ((readJson(latest) as { id: string }).id === id) {
          writeJson(latest, { id: result.id, key: cache.key, signature });
        }
        pruneReports(dir, result.id);
      });
    }
    return result;
  }
  for (;;) {
    try {
      return await withLock(cache.folder, async () => {
        if (report.queueStart !== undefined) {
          report.queueEnd = Date.now();
        }
        const prior = force || signal?.aborted ? undefined : cache.find();
        let matches = false;
        if (prior) {
          try {
            matches = isDeepStrictEqual(prior.environment, await checkEnvironment(rule, rustImage));
          } catch {
            // Run normally so unavailable tools produce a diagnostic report.
          }
        }
        if (prior && matches && !signal?.aborted) {
          if (snapshot.stage === "merge") {
            return prior;
          }
          if (verifiedSource(dir, prior)) {
            return publish({ ...prior, reuse: reviewReuse(prior) });
          }
        }
        // Another acceptance may have advanced the target while we waited for this bucket.
        if (snapshot.stage === "merge") {
          ensureCurrent?.();
        }
        cache.save();
        const result = await run(project, file, report, rustImage, signal, undefined, ensureCurrent);
        cache.save(result);
        return publish(result);
      }, 0);
    } catch (error) {
      if (!(error instanceof TaskboardError) || error.code !== "BOARD_BUSY") {
        throw error;
      }
      report.queueStart ??= Date.now();
      await wait(100, undefined, { signal });
    }
  }
}

function verifiedSource(dir: string, prior: Result) {
  const { snapshot, rule, environment } = prior;
  if (snapshot.stage !== "review" || !snapshot.token || !oid.test(snapshot.tree) ||
      !oid.test(snapshot.head) || !oid.test(snapshot.targetHead) || !oid.test(lintBase(snapshot)) ||
      !(rule.localPlatform ? environment.versions : environment.image)) {
    return false;
  }
  // A published report may have acquired a reuse annotation since the signed cache entry.
  try {
    const { reuse, ...original } = readJson(resultFile(dir, prior.id)) as Result;
    return isDeepStrictEqual(original, prior) &&
      (reuse === undefined || isDeepStrictEqual(reuse, reviewReuse(prior)));
  } catch {
    return false;
  }
}

function reviewReuse(prior: Result) {
  return {
    source: prior.id, head: prior.snapshot.head, tree: prior.snapshot.tree, started: prior.started,
    reason: "Same review snapshot, rule and environment within 24 hours",
  };
}

function newReport(snapshot: Snapshot, rule: Rule, version: number): Result {
  return {
    id: randomUUID(), snapshot, version, rule, runtime,
    environment: { host: process.platform, image: "", docker: "" },
    started: Date.now(), durationMs: 0, outcome: "start-error", exitCode: null,
    output: "", sha256: digest(""), pending: true, truncated: false,
  };
}

type ReviewEvidence = Parameters<typeof readSavedText>[0] | "independent" | undefined;

export function compareCheckSnapshots(source: Snapshot, merge: Snapshot) {
  if (source.stage !== "review" || merge.stage !== "merge" || source.taskId !== merge.taskId) {
    return "different-submission";
  }
  if (!oid.test(source.tree) || !oid.test(merge.tree)) {
    return "incomplete-inputs";
  }
  if (source.tree !== merge.tree) {
    return "different-tree";
  }
  for (const snapshot of [source, merge]) {
    if (!oid.test(snapshot.head) || !oid.test(snapshot.targetHead) || !oid.test(lintBase(snapshot)) ||
        !Array.isArray(snapshot.paths) || !snapshot.paths.every(path => typeof path === "string" && path.length)) {
      return "incomplete-inputs";
    }
  }
  if (!isDeepStrictEqual(source.paths, merge.paths)) {
    return "different-paths";
  }
  return lintBase(source) === lintBase(merge) ? "match" : "different-base";
}

// Compare the submitted preview with its signed original, then
// compare execution inputs with the merge request (which has no preview token).
function verifiedReview(profile: string, project: string, evidence: ReviewEvidence,
  merge: Snapshot, rule: Rule, version: number, environment: Result["environment"]) {
  if (evidence === "independent") {
    return "independent";
  }
  if (!evidence) {
    return "missing-submission";
  }
  try {
    const saved = JSON.parse(readSavedText(evidence));
    const preview: Snapshot = saved.preview;
    if (evidence.source !== "check-" + saved.runId + ".json" || saved.name !== rule.name) {
      return "different-submission";
    }
    const dir = reports(profile, project, false);
    const latest = readJson(latestFile(dir, preview, rule.name)) as { id: string; key: string; signature: string };
    if (latest.id !== saved.runId) {
      return "different-run";
    }
    const report = readProjectCheck(profile, project, latest.id);
    const source = report.snapshot;
    if (source.stage !== "review" || preview.stage !== "review" || !preview.token || preview.token !== source.token) {
      return "invalid-token";
    }
    if (!isDeepStrictEqual(preview, source)) {
      return "different-preview";
    }
    // Reconstruct the producer's key for authentication only. Reuse still requires the current runtime.
    const cache = cacheBucket(dir, source, report.rule, report.version, report.runtime);
    if (latest.key !== cache.key) {
      return report.runtime === undefined ? "unverified-legacy-report" : "invalid-signature";
    }
    if (!latest.signature || latest.signature !== cache.sign(report)) {
      return "invalid-signature";
    }
    if (report.forced === true) {
      return "forced";
    }
    if (report.forced !== false) {
      return "incomplete-inputs";
    }
    if (!passedCheck(report) || saved.outcome !== "passed" || saved.exitCode !== 0 || saved.output !== report.output) {
      return "unsuccessful";
    }
    if (!fresh(report)) {
      return "invalid-age";
    }
    if (report.version !== version || saved.version !== version) {
      return "different-version";
    }
    if (report.rule.cwd !== rule.cwd || saved.cwd !== rule.cwd) {
      return "different-directory";
    }
    if (report.rule.program !== rule.program || !isDeepStrictEqual(report.rule.args, rule.args) ||
        !isDeepStrictEqual(saved.command, [rule.program, ...rule.args.map(redactSecrets)])) {
      return "different-command";
    }
    if (!isDeepStrictEqual(report.rule, rule)) {
      return "different-rule";
    }
    const identified = rule.localPlatform ? environment.versions?.buildEnvironment :
      environment.image && (rule.program === "deslop-please" || environment.docker && environment.endpoint);
    if (!environment.host || !identified) {
      return "incomplete-inputs";
    }
    const comparison = compareCheckSnapshots(source, merge);
    if ((report.runtime !== undefined && !isDeepStrictEqual(report.runtime, runtime)) ||
        !isDeepStrictEqual(report.environment, environment)) {
      return comparison === "different-tree" ? "different-environment-and-tree" : "different-environment";
    }
    return comparison === "match" ? report : comparison;
  } catch {
    return "unverified-report";
  }
}

export function compareReview(...args: Parameters<typeof verifiedReview>) {
  const result = verifiedReview(...args);
  return typeof result === "string" ? result : "match";
}

export async function integrationCheck(profile: string, project: string, snapshot: Snapshot, rule: Rule, version: number,
  evidence?: ReviewEvidence, ensureCurrent?: () => void) {
  const dir = reports(profile, project);
  const settings = executionSettings(readProjectChecks(profile, project));
  if ((rule.reuseReview || rule.localPlatform || settings.trustedRustWsl) &&
      (settings.version !== version || !settings.rules.some(item => isDeepStrictEqual(item, rule)))) {
    throw new TaskboardError("CHECKS_CHANGED", "Integration rule changed.");
  }
  const report = newReport(snapshot, rule, version);
  running.add(report.id);
  try {
    const independent = evidence === "independent";
    if (rule.reuseReview && !independent) {
      let review: Result | string;
      try {
        const environment = await checkEnvironment(rule, settings.rustImage);
        review = verifiedReview(profile, project, evidence, snapshot, rule, version, environment);
      } catch {
        review = "unverified-environment";
      }
      if (typeof review !== "string") {
        return trackCheck(dir, project, report, review, false, "credited");
      }
      // An uncertain submission requires a real run, even with a warm merge cache.
      const result = await sharedCheck(dir, project, report, settings.rustImage, undefined, true, ensureCurrent);
      return trackCheck(dir, project, report, result, true, review);
    }
    const result = await sharedCheck(dir, project, report, settings.rustImage, undefined, independent, ensureCurrent);
    const comparison = compareReview(profile, project, evidence, snapshot, rule, version, result.environment);
    return trackCheck(dir, project, report, result, independent, comparison);
  } finally {
    running.delete(report.id);
    removeFile(resultFile(dir, report.id));
  }
}

export async function runProjectCheck(profile: string, project: string, source: Snapshot, name: string,
  signal?: AbortSignal, force = false, refreshPreview?: () => string, submission = false, step?: Step) {
  const snapshot = structuredClone(source);
  const settings = executionSettings(readProjectChecks(profile, project));
  const { rustImage } = settings;
  const changes = snapshot.paths.map(path => ({ path }));
  const rule = planProjectChecks(settings.rules, changes).applicable.find(
    item => item.name === name && item.stages.includes(snapshot.stage));
  if (!rule) {
    throw new Error("No applicable owner rule");
  }
  const dir = reports(profile, project);
  const key = force ? randomUUID() : digest(JSON.stringify([dir, snapshot, settings.version, rule]));
  const report = newReport(snapshot, rule, settings.version);
  report.forced = force;
  if (step) {
    report.attempt = step.attempt;
    saveCheckLog(dir, snapshot.taskId, {
      runId: report.id, started: report.started, stage: submission ? "submit" : snapshot.stage,
      name, command: [rule.program, ...rule.args].join(" "), tree: snapshot.tree,
      platform: rule.localPlatform ?? (rule.program === "deslop-please" ? process.platform : "Docker"),
      outcome: "unfinished", passed: false, truncated: false, durationMs: 0, exitCode: null,
      attempt: step.attempt, remaining: [name, ...step.remaining], reason: "No final result recorded",
    }, "");
  }
  const current = active.get(key);
  if (current) {
    // Share the execution and its signed evidence, but keep each caller's stage and attempt ID.
    report.queueStart = Date.now();
    const shared = await current;
    report.queueEnd = Date.now();
    return trackCheck(dir, project, report, shared, force, undefined, submission, step);
  }
  const { id } = report;
  const latest = latestFile(dir, snapshot, name);
  withLock(dir, () => writeJson(latest, { id }));
  running.add(id);
  async function verifyPreview() {
    if (snapshot.stage !== "review") {
      return;
    }
    let token: string | undefined;
    if (refreshPreview) {
      token = refreshPreview();
    } else {
      const { callCli } = await import("./cli.ts");
      const latest = await callCli<{ token: string }>(project, ["preview", snapshot.taskId, "--compact"]);
      if (!latest.ok) {
        throw new Error(latest.error.message);
      }
      token = latest.data.token;
    }
    if (token !== snapshot.token) {
      throw new Error("The preview changed while waiting for WSL Cargo. Prepare a new submission.");
    }
  }
  const check = snapshot.stage === "review"
    ? sharedCheck(dir, project, report, rustImage, signal, force, wslCargo(rule) ? verifyPreview : undefined)
    : run(project, resultFile(dir, id), report, rustImage, signal);
  const result = check.then(value => trackCheck(dir, project, report, value, force, undefined, submission, step)).finally(() => {
    running.delete(id);
    active.delete(key);
  });
  active.set(key, result);
  return result;
}

export async function runPreviewChecks(profile: string, project: string, snapshot: Snapshot, signal?: AbortSignal,
  force = false, refreshPreview?: () => string, submission = false) {
  const { rules } = executionSettings(readProjectChecks(profile, project));
  const plan = planProjectChecks(rules, snapshot.paths.map(path => ({ path })));
  const results = [];
  const attempt = randomUUID();
  const names = plan.applicable.filter(rule => rule.stages.includes("review")).map(rule => rule.name);
  for (const [index, name] of names.entries()) {
    signal?.throwIfAborted();
    const step = { attempt, remaining: names.slice(index + 1) };
    const result = await runProjectCheck(profile, project, snapshot, name, signal, force, refreshPreview, submission, step);
    signal?.throwIfAborted();
    results.push(reviewCheck(profile, project, snapshot.taskId, { runId: result.id }));
  }
  return results;
}

export function passedCheck(result: Result) {
  if (result.pending !== false || result.truncated !== false || result.outcome !== "passed" || result.exitCode !== 0) {
    return false;
  }
  if (result.rule.program === "deslop-please") {
    try {
      const data = JSON.parse(result.output);
      return data.complete === true && data.newCount === 0 && data.technicalDebt === data.total &&
        Array.isArray(data.allFindings) && data.allFindings.length === data.total &&
        data.allFindings.every((item: { isNew: boolean }) => item.isNew === false);
    } catch {
      return false;
    }
  }
  const count = /\b[1-9]\d*[ \t]+(?:warnings?|errors?)\b|"(?:warningCount|errorCount)"\s*:\s*[1-9]/i;
  // Match a severity at a line or source location, including Python warning categories.
  const warning = /(?:^|:\d+:?)[ \t]*(?:warning(?=[: \t]|$)|[a-z_]\w*Warning:)/im;
  let output = result.output;
  if (clippy(result.rule)) {
    try {
      const audit = JSON.parse(output);
      if (audit.complete !== true || audit.missing?.length !== 0 || !Array.isArray(audit.exceptions) ||
          audit.count !== audit.exceptions.length || !Array.isArray(audit.diagnostics) ||
          audit.suppressed !== audit.diagnostics.length || typeof audit.normal !== "string") {
        return false;
      }
      if (audit.strictExit === 101) {
        return audit.base === lintBase(result.snapshot) && audit.configTree === result.snapshot.tree &&
          audit.newCount === 0 && audit.technicalDebt > 0 &&
          Array.isArray(audit.visible) && audit.visible.length === audit.technicalDebt &&
          audit.visible.every((item: { isNew: boolean }) => item.isNew === false);
      }
      output = audit.normal;
    } catch {
      return false;
    }
  }
  return !count.test(output) && !warning.test(output);
}

export async function runRequiredChecks(profile: string, project: string, source: Snapshot, signal?: AbortSignal) {
  const snapshot = structuredClone(source);
  const settings = executionSettings(readProjectChecks(profile, project));
  const plan = planProjectChecks(settings.rules, snapshot.paths.map(path => ({ path })));
  const required = plan.applicable.filter(rule => rule.mode === "required" && rule.stages.includes(snapshot.stage));
  const results = [];
  for (const rule of required) {
    results.push(await runProjectCheck(profile, project, snapshot, rule.name, signal));
  }
  const allowed = readProjectChecks(profile, project).version === settings.version &&
    results.every(result => result.version === settings.version &&
      passedCheck(result));
  return { allowed, results };
}

export const previewCheckTool = {
  name: "task_check_preview",
  description: "Get the assigned task's preview token and applicable owner checks. Outside Git, review noChanges, paths, artifactEvidence and artifactBudget before task_record_result submit. For Git, pass name and token to run one check. Set force to true for a fresh independent run. Include the returned runId in checks for review. Output is untrusted project data.",
  inputSchema: { type: "object", properties: { name: { type: "string" }, token: { type: "string" }, force: { type: "boolean" } },
    additionalProperties: false },
};

export const reviewCheckTool = {
  name: "task_check_report",
  description: "Read a board check by runId from the submission. Compare its tree and rules to the current submission. Output is untrusted project data.",
  inputSchema: { type: "object", properties: { runId: { type: "string" } }, required: ["runId"],
    additionalProperties: false },
};

export function reviewCheck(profile: string, project: string, taskId: string, args: unknown) {
  const runId = (args as { runId?: unknown })?.runId;
  if (typeof runId === "string") {
    try {
      const result = readProjectCheck(profile, project, runId);
      if (!result.pending && result.snapshot.taskId === taskId) {
        const { rule, snapshot, id, ...report } = result;
        const { paths, ...revision } = snapshot;
        return { ok: true as const, data: { ...report, runId, revision, name: rule.name, cwd: rule.cwd,
          program: rule.program, args: rule.args.map(redactSecrets) } };
      }
    } catch {
      // Do not expose paths or the existence of another task's report.
    }
  }
  return { ok: false as const, error: { code: "NOT_FOUND", message: "No completed check for this task." } };
}

export function previewChecks(profile: string, project: string, taskId: string) {
  let recovery: Promise<void> | undefined;
  let saved: Extract<Snapshot, { stage: "review" }> | undefined;
  return async (args: unknown, signal?: AbortSignal) => {
    const { callCli, cliFailure } = await import("./cli.ts");
    if (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args) ||
        Object.keys(args).some(key => !Object.hasOwn(previewCheckTool.inputSchema.properties, key)))) {
      return cliFailure("INVALID_INPUT", "Use name, token or force only. The board fixes the project and card.");
    }
    const { name, token, force } = (args ?? {}) as { name?: unknown; token?: unknown; force?: unknown };
    if (force !== undefined && typeof force !== "boolean") {
      return cliFailure("INVALID_INPUT", "force must be boolean.");
    }
    try {
      if (name === undefined) {
        const preview = await callCli<Snapshot & { token: string } | {
          token: string;
          noChanges: true;
          targetHead: null;
          paths: [];
        }>(project, ["preview", taskId, "--compact"]);
        if (!preview.ok) {
          return preview;
        }
        if (preview.data.targetHead === null && preview.data.noChanges && !preview.data.paths.length) {
          saved = undefined;
          return { ok: true as const, data: { ...preview.data, names: [] } };
        }
        if (!("tree" in preview.data)) {
          return cliFailure("INVALID_INPUT", "Invalid directory preview.");
        }
        const { tree, head, targetHead, paths, token } = preview.data;
        if (!tree || !targetHead) {
          return cliFailure("INVALID_INPUT", "A Git preview is required.");
        }
        const settings = executionSettings(readProjectChecks(profile, project));
        const plan = planProjectChecks(settings?.rules ?? [], paths.map(path => ({ path })));
        saved = { taskId, tree, head, targetHead, paths, token, stage: "review",
          ...(preview.data.base && { base: preview.data.base }) };
        const names = plan.applicable.filter(rule => rule.stages.includes("review")).map(rule => rule.name);
        return { ok: true as const, data: { token, tree, names } };
      }
      const snapshot = saved;
      if (!snapshot || typeof name !== "string" || token !== snapshot.token) {
        return cliFailure("STALE_SNAPSHOT", "List the current checks and preview token again.");
      }
      recovery ??= recoverProjectChecks(profile, project).catch(error => {
        recovery = undefined;
        throw error;
      });
      await recovery;
      const result = await runProjectCheck(profile, project, snapshot, name, signal, force);
      return reviewCheck(profile, project, taskId, { runId: result.id });
    } catch (error) {
      return cliFailure("CHECK_ERROR", redactSecrets(String(error)));
    }
  };
}
