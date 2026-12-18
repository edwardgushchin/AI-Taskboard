import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, statfs, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../cli/redact.ts";

const prefix = "ai-taskboard-executor-temp-";
const directoryName = /^ai-taskboard-executor-temp-[a-zA-Z0-9]{6}$/;
const receiptOffset = 512;
const windowsEpoch = 11644473600000n;
const filetime = (ms: number) => (BigInt(Math.floor(ms)) + windowsEpoch) * 10000n;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
// The Electron filesystem opens ASAR files while walking a tree, which can lock them on Windows.
const removeTree: typeof rm = process.versions.electron
  ? (createRequire(import.meta.url)("original-fs") as typeof import("original-fs")).promises.rm
  : rm;

export function executorTempRoots(hostTemp = tmpdir(), env = process.env) {
  if (process.platform !== "win32") return [hostTemp];
  const profile = env.LOCALAPPDATA || (env.USERPROFILE && join(env.USERPROFILE, "AppData", "Local"));
  return profile ? [hostTemp, join(profile, "Temp")] : [hostTemp];
}

function warn(operation: string, path: string, error: unknown) {
  const { syscall, path: failedPath } = error as NodeJS.ErrnoException;
  console.warn("Executor temporary files: %s %s (%s%s%s).", operation, path,
    errorCode(error), syscall ? ", " + syscall : "", failedPath && failedPath !== path ? ", " + failedPath : "");
}

export function executorSpaceError(error: unknown, path: string) {
  if (errorCode(error) !== "ENOSPC") return error;
  const target = (error as NodeJS.ErrnoException).path ?? path;
  const volume = parse(resolve(target)).root;
  return Object.assign(new Error("ENOSPC on volume " + volume + " while writing " + target, { cause: error }),
    { code: "ENOSPC" });
}

export async function checkExecutorSpace(path: string, bytes: number) {
  if (!isAbsolute(path) || !Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error("Use an absolute output path and a nonnegative integer byte count.");
  }
  let existing = resolve(path);
  for (;;) {
    try {
      existing = await realpath(existing);
      break;
    } catch (error) {
      const parent = dirname(existing);
      if (errorCode(error) !== "ENOENT" || existing === parent) throw error;
      existing = parent;
    }
  }
  const { bavail, bsize } = await statfs(existing, { bigint: true });
  const available = bavail * bsize;
  const volume = parse(existing).root;
  return {
    volume, requestedBytes: bytes, availableBytes: available.toString(),
    ...(BigInt(bytes) > available ? {
      warning: "Volume " + volume + " has " + available + " bytes available for a check requesting " + bytes + " bytes.",
    } : {}),
  };
}

type Owner = {
  version: 1;
  token: string;
  ownerPid: number;
  launched: string;
  birth: string;
  fileId: string;
  volumeId: string;
};

async function readRecord(path: string) {
  const location = await lstat(path, { bigint: true });
  if (!location.isFile() || location.nlink !== 1n || location.size > 1024n) return;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await handle.stat({ bigint: true });
    if (actual.ino !== location.ino || actual.dev !== location.dev || actual.nlink !== 1n || actual.size > 1024n) return;
    const data = Buffer.alloc(1025);
    const { bytesRead } = await handle.read(data);
    if (bytesRead <= 1024) return data.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function parseReceipt(owner: Owner, receipt: string) {
  const line = receipt.replace(/\0+$/, "");
  if (!line.endsWith("\n")) return;
  const fields = line.slice(0, -1).split(" ");
  const [token, ownerPid, ownerBirth, launcherPid, launcherBirth, providerPid, providerBirth, recorded, phase] = fields;
  const pid = /^[1-9]\d{0,9}$/;
  const timestamp = /^\d{17,18}$/;
  if (!/^[0-9a-f-]{36}$/.test(token) || token !== owner.token ||
      !Number.isInteger(owner.ownerPid) || ownerPid !== String(owner.ownerPid)) return;
  if (!pid.test(ownerPid) || !pid.test(launcherPid) || ownerPid === launcherPid ||
      ![ownerBirth, owner.launched, launcherBirth, recorded].every(value =>
        typeof value === "string" && timestamp.test(value))) return;
  if (BigInt(ownerBirth) >= BigInt(owner.launched) || BigInt(owner.launched) > BigInt(launcherBirth) ||
      BigInt(launcherBirth) > BigInt(recorded) || BigInt(recorded) >= filetime(Date.now() + 1)) return;
  if (phase === "F") {
    const [stage, code, detail] = fields.slice(9);
    if (fields.length !== 12 || providerPid !== "0" || providerBirth !== "0" ||
        (stage !== "C" && stage !== "P") || !/^(0|[1-9]\d{0,9})$/.test(code) ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(detail)) return;
    const decoded = Buffer.from(detail, "base64");
    if (decoded.toString("base64") !== detail) return;
    return { phase: "F" as const, stage, code: Number(code), detail: decoded.toString("utf8") };
  }
  if (fields.length !== 9 || (phase !== "A" && phase !== "D") || !pid.test(providerPid) ||
      providerPid === ownerPid || providerPid === launcherPid || !timestamp.test(providerBirth)) return;
  if (BigInt(launcherBirth) > BigInt(providerBirth) || BigInt(providerBirth) > BigInt(recorded)) return;
  return { phase } as const;
}

async function readLaunchReceipt(path: string) {
  const record = await readRecord(path + ".owner");
  if (!record || record.length !== receiptOffset * 2) return;
  let owner: Owner;
  try {
    owner = JSON.parse(record.slice(0, receiptOffset).replace(/\0+$/, ""));
    if (owner?.version !== 1) return;
  } catch {
    return;
  }
  const receipt = parseReceipt(owner, record.slice(receiptOffset));
  if (receipt) return { owner, receipt };
}

type RetentionReason = "owner-missing" | "owner-unverified" | "identity-mismatch" | "unsupported-name";

async function matchesDirectory(path: string, directory: import("node:fs").BigIntStats,
  owner: Pick<Owner, "birth" | "fileId" | "volumeId">) {
  return directory.isDirectory() && directory.ino !== 0n && directory.birthtimeNs.toString() === owner.birth &&
    directory.ino.toString() === owner.fileId && directory.dev.toString() === owner.volumeId &&
    await realpath(path) === path;
}

type Recovery = "drained" | "removed" | "retry" | "absent" | RetentionReason | { token: string };

async function removeDrained(path: string, gone?: Set<string>, reportFailure = true, inspectOnly = false): Promise<Recovery> {
  try {
    const launch = await readLaunchReceipt(path);
    if (!launch) return "owner-unverified";
    const { owner, receipt } = launch;
    const directory = await lstat(path, { bigint: true }).catch(error => {
      if (errorCode(error) !== "ENOENT") throw error;
    });
    if (directory) {
      if (!await matchesDirectory(path, directory, owner)) return "identity-mismatch";
    }
    if (receipt.phase === "A" && !gone?.has(owner.token)) return { token: owner.token };
    if (inspectOnly) return "drained";
    if (directory) {
      // Node retries at each level of the tree. Retry the directory on the next sweep instead.
      await removeTree(path, { recursive: true, force: true });
    }
    for (const suffix of [".stop", ".owner"]) {
      await unlink(path + suffix).catch(error => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
    }
    return "removed";
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      const exists = await lstat(path).then(() => true, failure => errorCode(failure) !== "ENOENT");
      return exists ? "owner-missing" : "absent";
    }
    if (reportFailure) warn("cleanup failed", path, error);
    return "retry";
  }
}

let launcherPath: Promise<string> | undefined;

async function resolveLauncher() {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  if (process.versions.electron && root.endsWith("\\app.asar\\")) {
    return join(root, "..", "executor-temp-job.exe");
  }
  const source = fileURLToPath(new URL("./executor-temp-job.cs", import.meta.url));
  const hash = createHash("sha256").update(await readFile(source)).digest("hex");
  const directory = join(root, "dist", "executor");
  const output = join(directory, hash + ".exe");
  if (process.platform !== "win32") {
    return output;
  }
  try {
    await lstat(output);
    return output;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
  return buildExecutorJob(output, true);
}

export async function buildExecutorJob(output: string, concurrent = false) {
  const directory = dirname(output);
  const source = fileURLToPath(new URL("./executor-temp-job.cs", import.meta.url));
  const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const staging = join(directory, randomUUID() + ".exe");
  try {
    await mkdir(directory, { recursive: true });
    const child = spawn(compiler, ["/nologo", "/optimize+", "/utf8output", "/out:" + staging, source], {
      cwd: directory, windowsHide: true, env: { ...process.env, TEMP: directory, TMP: directory },
    });
    let detail = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", chunk => {
        detail = (detail + chunk).slice(-4096);
      });
    }
    const [code] = await once(child, "close");
    if (code !== 0) {
      const full = /ENOSPC|not enough (?:free )?space|disk (?:is )?full|недостаточно места/i.test(detail);
      throw Object.assign(new Error("Windows executor helper compilation failed: " + detail.trim()),
        { code: full ? "ENOSPC" : "CSC_" + code });
    }
    // Concurrent desktop processes may publish the same build. Never expose a partial EXE.
    try {
      await rename(staging, output);
    } catch (error) {
      if (!concurrent || errorCode(error) !== "EPERM" || !await lstat(output).catch(() => undefined)) {
        throw error;
      }
    }
    return output;
  } catch (error) {
    throw executorSpaceError(error, directory);
  } finally {
    await rm(staging, { force: true });
  }
}

function executorJobLauncher() {
  launcherPath ??= resolveLauncher().catch(error => {
    launcherPath = undefined;
    throw error;
  });
  return launcherPath;
}

function spawnLauncher(path: string, cwd: string, env: NodeJS.ProcessEnv) {
  return spawn(path, [], { cwd, windowsHide: true, stdio: "pipe", env });
}

async function goneJobs(tokens: string[], reportFailure = true) {
  try {
    const child = spawnLauncher(await executorJobLauncher(), process.cwd(), { ...process.env, TASKBOARD_EXECUTOR_JOB_PROBE: "1" });
    const timer = setTimeout(() => child.kill(), 15_000);
    let diagnosticOutput = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { diagnosticOutput = (diagnosticOutput + chunk).slice(-4096); });
    child.stdin.on("error", () => {});
    let output = "";
    child.stdout.on("data", chunk => { output += String(chunk); });
    try {
      child.stdin.end(tokens.join("\n") + "\n");
      const [code] = await once(child, "close");
      if (code !== 0) {
        const jobQueryError = redactSecrets(diagnosticOutput).trim().slice(0, 512) || "EXIT_" + code;
        if (reportFailure) console.warn("Executor temporary files: job query failed (%s). %s", "EXIT_" + code, jobQueryError);
        return { gone: new Set<string>(), present: new Set<string>(), jobQueryError };
      }
      const reported = new Set(output.split(/\r?\n/));
      return { gone: new Set(tokens.filter(token => reported.has(token))),
        present: new Set(tokens.filter(token => reported.has("present " + token))) };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    if (errorCode(error) === "ENOSPC" && error instanceof Error) {
      if (reportFailure) {
        console.warn("Executor job query failed: %s", error.message);
      }
      return { gone: new Set<string>(), present: new Set<string>(), jobQueryError: error.message };
    }
    if (reportFailure) {
      warn("job query failed", "executor-temp-job.exe", error);
    }
    return { gone: new Set<string>(), present: new Set<string>(), jobQueryError: errorCode(error) };
  }
}

async function discoverExecutorTemps(roots: string[]) {
  const retained: Record<string, RetentionReason> = {};
  const canonical = new Set<string>();
  const candidates: string[] = [];
  for (const root of roots) {
    try {
      const directory = await realpath(root);
      if (canonical.has(directory)) continue;
      canonical.add(directory);
      const children = await readdir(directory, { withFileTypes: true });
      const names = new Set(children.map(child => child.name));
      for (const child of children) {
        const ownerRecord = child.name.endsWith(".owner");
        const name = ownerRecord ? child.name.slice(0, -6) : child.name;
        if (!name.startsWith(prefix) || !(child.isDirectory() || child.isSymbolicLink() || ownerRecord)) continue;
        const path = join(directory, name);
        if (ownerRecord && directoryName.test(name)) candidates.push(path);
        else if (ownerRecord || !names.has(name + ".owner")) {
          retained[path] = directoryName.test(name) ? "owner-missing" : "unsupported-name";
        }
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") warn("inventory failed", root, error);
    }
  }
  return { retained, candidates };
}

async function recoverExecutorTempPaths(candidates: string[], reportFailure = true) {
  const retained: Record<string, RetentionReason> = {};
  const removed: string[] = [];
  const retry: string[] = [];
  const waiting: string[] = [];
  const waitingReasons: Record<string, "job-present" | "job-unverified"> = {};
  const pending = new Map<string, string>();
  let jobQueryError: string | undefined;
  for (const path of candidates) {
    const result = await removeDrained(path, undefined, reportFailure);
    if (result === "removed") removed.push(path);
    else if (result === "retry") retry.push(path);
    else if (typeof result === "object") pending.set(path, result.token);
    else if (result !== "absent" && result !== "drained") retained[path] = result;
  }
  if (pending.size) {
    const result = await goneJobs([...pending.values()], reportFailure);
    const { gone, present } = result;
    jobQueryError = result.jobQueryError;
    for (const [path, token] of pending) {
      if (!gone.has(token)) {
        waiting.push(path);
        waitingReasons[path] = present.has(token) ? "job-present" : "job-unverified";
        continue;
      }
      const result = await removeDrained(path, gone, reportFailure);
      if (result === "removed") removed.push(path);
      else if (result === "retry") retry.push(path);
      else if (typeof result === "object") {
        waiting.push(path);
        waitingReasons[path] = "job-unverified";
      } else if (result !== "absent" && result !== "drained") retained[path] = result;
    }
  }
  return { retained, removed, retry, waiting, waitingReasons, pending: pending.size, ...(jobQueryError && { jobQueryError }) };
}

export async function recoverExecutorTemps(roots = executorTempRoots()) {
  const discovered = await discoverExecutorTemps(roots);
  const { retained, waiting, waitingReasons, ...result } = await recoverExecutorTempPaths(discovered.candidates);
  const reasons = { ...discovered.retained, ...retained, ...waitingReasons };
  return { ...result, inventory: Object.keys(reasons), reasons };
}

const proofRequired = "An independent launch log or manifest must link the exact path and current file ID, volume and creation time to a completed attempt and its Job Object token.";

type Completion = Pick<Owner, "birth" | "fileId" | "volumeId" | "token"> & {
  path: string;
  status: "completed";
};

async function treeBytes(path: string): Promise<number> {
  const stat = await lstat(path);
  if (!stat.isDirectory()) return stat.isFile() ? stat.size : 0;
  let bytes = 0;
  for (const name of await readdir(path)) {
    bytes += await treeBytes(join(path, name));
  }
  return bytes;
}

type InspectionOptions = {
  readManifest?: (path: string) => Promise<Completion | undefined>;
  apply?: boolean;
};

async function inspectLegacy(path: string, bytes: number | null, options: InspectionOptions) {
  let previous: Completion | undefined;
  while (true) {
    const source = await options.readManifest?.(path);
    const record = source && { ...source };
    if (!record || record.status !== "completed" || record.path !== path ||
        typeof record.token !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(record.token)) {
      return "owner-missing";
    }
    if (previous && (previous.token !== record.token || previous.birth !== record.birth ||
        previous.volumeId !== record.volumeId || previous.fileId !== record.fileId)) {
      return "manifest-changed";
    }
    const jobs = await goneJobs([record.token], false);
    if (!jobs.gone.has(record.token)) {
      return jobs.present.has(record.token) ? "job-present" : "job-unverified";
    }
    const ownerExists = await lstat(path + ".owner").then(() => true, error => errorCode(error) !== "ENOENT");
    if (ownerExists) {
      return "owner-unverified";
    }
    if (!await matchesDirectory(path, await lstat(path, { bigint: true }), record)) {
      return "identity-mismatch";
    }
    if (bytes === null) {
      return "size-unavailable";
    }
    if (options.apply !== true) {
      return "eligible";
    }
    if (previous) {
      await removeTree(path, { recursive: true });
      return "removed";
    }
    previous = record;
  }
}

// The caller supplies a trusted, independent launch history. Never infer proof from the scan.
export async function inspectExecutorTemps(roots = executorTempRoots(), options: InspectionOptions = {}) {
  const { candidates, retained } = await discoverExecutorTemps(roots);
  const entries: Record<string, { bytes: number | null; reason: string; condition?: string }> = {};
  let freedBytes = 0;
  for (const path of [...candidates, ...Object.keys(retained)]) {
    const entry = {
      bytes: await treeBytes(path).catch(() => null),
      reason: String(retained[path] ?? "owner-unverified"),
      condition: retained[path] ? proofRequired : undefined,
    };
    entries[path] = entry;
    try {
      if (!retained[path]) {
        const result = await removeDrained(path, undefined, false, true);
        if (typeof result === "object") {
          const jobs = await goneJobs([result.token], false);
          entry.reason = jobs.present.has(result.token) ? "job-present" :
            jobs.gone.has(result.token) ? "drained" : "job-unverified";
        } else {
          entry.reason = result;
          if (result === "owner-missing") entry.condition = proofRequired;
        }
        continue;
      }
      if (entry.reason !== "owner-missing" || process.platform !== "win32") continue;
      entry.reason = await inspectLegacy(path, entry.bytes, options);
      if (entry.reason === "removed") {
        freedBytes += entry.bytes ?? 0;
      }
    } catch (error) {
      entry.reason = errorCode(error);
    }
  }
  return { entries, freedBytes };
}

const cleanupRetryDelay = 35_000;
const nextCleanupDelay = (delay: number) => Math.min(delay * 2, 300_000);

async function cleanupExecutorTemp(path: string, retryDelay = cleanupRetryDelay, first = true) {
  const result = await recoverExecutorTempPaths([path], first);
  if (result.retry.length || result.waiting.length) {
    setTimeout(() => void cleanupExecutorTemp(path, nextCleanupDelay(retryDelay), false), retryDelay).unref();
  } else if (result.retained[path]) {
    console.warn("Executor temporary files retained (%s): %s", result.retained[path], path);
  }
}

let startupRegistration: Promise<string[]> | undefined;

export async function recoverExecutorTempsOnStartup(report: string, currentRoots = executorTempRoots()) {
  const storage = import("../cli/storage.ts");
  const registration = startupRegistration = (async () => {
    let saved: { roots?: unknown } | undefined;
    try { saved = JSON.parse(await readFile(report, "utf8")); }
    catch (error) { if (errorCode(error) !== "ENOENT") warn("inventory read failed", report, error); }
    const previous = Array.isArray(saved?.roots)
      ? saved.roots.filter((root): root is string => typeof root === "string" && isAbsolute(root)) : [];
    const roots = [...new Set([...currentRoots, ...previous])];
    try {
      if (roots.length !== previous.length || roots.some((root, index) => root !== previous[index])) {
        await mkdir(dirname(report), { recursive: true });
        (await storage).writeJson(report, { ...saved, roots });
      }
    } catch (error) { warn("inventory roots could not be saved", report, error); }
    return roots;
  })();
  const roots = await registration;
  const { writeJson } = await storage;
  const { retained, candidates } = await discoverExecutorTemps(roots);
  const removed: string[] = [];
  let jobQueryError: string | undefined;
  async function sweep(paths: string[], delay: number, first: boolean) {
    const result = await recoverExecutorTempPaths(paths, first);
    Object.assign(retained, result.retained);
    removed.push(...result.removed);
    jobQueryError = result.jobQueryError ?? jobQueryError;
    try {
      await mkdir(dirname(report), { recursive: true });
      const reasons = { ...retained, ...result.waitingReasons };
      writeJson(report, { time: new Date().toISOString(), roots,
        inventory: Object.keys(reasons), reasons, removed, retry: result.retry,
        pending: result.pending, jobQueryError });
    } catch (error) {
      warn("inventory report failed", report, error);
    }
    const outstanding = [...result.retry, ...result.waiting];
    if (!outstanding.length) return;
    setTimeout(() => void sweep(outstanding, nextCleanupDelay(delay), false), delay).unref();
  }
  await sweep(candidates, cleanupRetryDelay, true);
}

// Match the command-line representation Node supplies to Windows executables without verbatim arguments.
function windowsArgument(value: string) {
  if (value && !/[\s"]/.test(value)) return value;
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1") + '"';
}

export async function withSkillCommandTemp<T>(
  root: string | undefined,
  execute: (env?: Record<string, string>) => Promise<T>,
) {
  if (!root) {
    return execute();
  }
  const path = await mkdtemp(join(root, "cmd-"));
  try {
    return await execute({ TEMP: path, TMP: path, TMPDIR: path });
  } finally {
    // An external timeout can kill the entire tree, including Electron's cleanup supervisor.
    await removeTree(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
      .catch(error => warn("skill command cleanup failed", path, error));
  }
}

export async function createExecutorTemp(root = tmpdir()) {
  // Record the current root before any new run can leave files there.
  await startupRegistration;
  const directory = await realpath(root);
  const path = await mkdtemp(join(directory, prefix)).catch(error => { throw executorSpaceError(error, directory); });
  const token = randomUUID();
  const sidecars: string[] = [];
  let started = false;
  async function reserve(suffix: string, data: Buffer) {
    const file = path + suffix;
    const handle = await open(file, "wx");
    sidecars.push(file);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
  }
  try {
    const launcher = await executorJobLauncher();
    const identity = await lstat(path, { bigint: true });
    return {
      path,
      async startupFailure() {
        const launch = await readLaunchReceipt(path).catch(() => undefined);
        if (launch?.owner.token !== token || launch.receipt.phase !== "F") return;
        const { stage, code, detail } = launch.receipt;
        if (stage === "C") return detail;
        return "Could not launch Codex (CreateProcess, Win32 error " + code + "): " + detail;
      },
      async start(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<ChildProcessWithoutNullStreams> {
        const launched = filetime(Date.now()).toString();
        const owner: Owner = {
          version: 1, token, ownerPid: process.pid, launched,
          birth: identity.birthtimeNs.toString(), fileId: identity.ino.toString(), volumeId: identity.dev.toString(),
        };
        try {
          // Reserve the receipt and stop signal before starting a writer on this volume.
          const record = Buffer.alloc(receiptOffset * 2);
          record.write(JSON.stringify(owner), 0, receiptOffset);
          await reserve(".owner", record);
          await reserve(".stop", Buffer.alloc(1));
        } catch (error) {
          throw executorSpaceError(error, path);
        }
        const child = spawnLauncher(launcher, cwd, {
          ...env, TEMP: directory, TMP: directory, TMPDIR: directory, TASKBOARD_EXECUTOR_JOB_PROBE: "0",
          TASKBOARD_RUN_TEMP: path, TASKBOARD_RUN_EXE: executable,
          TASKBOARD_RUN_COMMAND: [executable, ...args].map(windowsArgument).join(" "),
          TASKBOARD_RUN_OWNER: String(process.pid), TASKBOARD_RUN_LAUNCHED: launched, TASKBOARD_RUN_TOKEN: token,
        });
        started = child.pid !== undefined;
        return child;
      },
      async stop(child: ChildProcess, exited: Promise<void>) {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
        try {
          const handle = await open(path + ".stop", "r+");
          try {
            await handle.write(Buffer.from([1]), 0, 1, 0);
          } finally {
            await handle.close();
          }
        } catch (error) {
          warn("stop signal failed", path, error);
          child.kill();
          return;
        }
        const timer = setTimeout(() => child.kill(), 35_000);
        try {
          await exited;
        } finally {
          clearTimeout(timer);
        }
      },
      async cleanup() {
        if (started) {
          await cleanupExecutorTemp(path);
        } else {
          await removeTree(path, { recursive: true, force: true });
          for (const file of sidecars) {
            await unlink(file).catch(error => {
              if (errorCode(error) !== "ENOENT") throw error;
            });
          }
        }
      },
      async [Symbol.asyncDispose]() {
        await this.cleanup();
      },
    };
  } catch (error) {
    await removeTree(path, { recursive: true, force: true }).catch(failure => warn("cleanup failed", path, failure));
    throw error;
  }
}
