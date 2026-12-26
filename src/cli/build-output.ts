import { spawn } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, rmdirSync } from "node:fs";
import { basename, join } from "node:path";
import { git } from "./git.ts";
import { TaskboardError } from "./model.ts";
import { directory, exists, readJson, removeFile, writeJson } from "./storage.ts";

const outputArea = ".tasks/build-outputs";
const placeholder = "{output}";
const runName = /^run-[A-Za-z0-9]{6}$/;

type Output = { identity: string; children?: Record<string, Output> };
type Run = { directory: string; confirmed?: Output };

function outputIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.ino) return undefined;
  const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(":");
  if (stat.isDirectory()) return { identity, directory: true };
  if (stat.isFile() && stat.nlink === 1n) {
    return { identity: [identity, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"), directory: false };
  }
}

function snapshot(path: string, manifest: Record<string, unknown>, relative = ""): Output | undefined {
  const entry = outputIdentity(path);
  if (!entry) return undefined;
  if (!entry.directory) {
    if (Object.hasOwn(manifest, relative) && manifest[relative] === entry.identity) {
      return { identity: entry.identity };
    }
    return undefined;
  }
  const children: Record<string, Output> = Object.create(null);
  for (const name of readdirSync(path)) {
    const child = snapshot(join(path, name), manifest, relative ? relative + "/" + name : name);
    if (child) children[name] = child;
  }
  if (relative && !Object.keys(children).length) return undefined;
  return { identity: entry.identity, children };
}

export function prepareBuild(worktree: string, gitDir: string, input: Record<string, unknown>) {
  const { executable, args } = input;
  if (typeof executable !== "string" || !executable.trim() || /[\x00-\x1f]/.test(executable) ||
      !Array.isArray(args) || args.some(arg => typeof arg !== "string" || arg.includes("\0")) ||
      !args.some(arg => arg.includes(placeholder))) {
    throw new TaskboardError("INVALID_INPUT", "Provide an executable and an args array containing {output}.");
  }
  const area = join(worktree, outputArea);
  if (git(worktree, ["ls-files", "-z", "--", outputArea])) {
    throw new TaskboardError("BUILD_OUTPUT_TRACKED", "The reserved build output area contains tracked files.");
  }
  git(worktree, ["check-ignore", "--quiet", "--", outputArea + "/"]);
  directory(join(worktree, ".tasks"), true);
  directory(area, true);
  const records = join(gitDir, "ai-taskboard-builds");
  directory(records, true);
  const path = mkdtempSync(join(area, "run-"));
  const identity = outputIdentity(path);
  if (!identity?.directory) {
    rmdirSync(path);
    throw new TaskboardError("BUILD_OUTPUT_UNAVAILABLE", "The filesystem did not identify the build output directory.");
  }
  const record = join(records, basename(path) + ".json");
  const manifestPath = record + ".manifest";
  const run: Run = { directory: identity.identity };
  try {
    writeJson(record, run);
  } catch (error) {
    rmdirSync(path);
    throw error;
  }
  return async () => {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const child = spawn(executable, args.map(arg => arg.replaceAll(placeholder, () => path)), {
        cwd: worktree, stdio: ["ignore", process.stderr, process.stderr], windowsHide: true,
        env: { ...process.env, AI_TASKBOARD_BUILD_MANIFEST: manifestPath },
      });
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    }).catch(error => {
      // A spawn failure creates no build process. An unexpected file prevents removal.
      directory(join(worktree, ".tasks"));
      directory(area);
      if (outputIdentity(path)?.identity === run.directory) {
        rmdirSync(path);
        removeFile(record);
      }
      throw new TaskboardError("BUILD_FAILED", "Could not start the build command.", { code: error.code });
    });
    if (!result.signal) {
      directory(join(worktree, ".tasks"));
      directory(area);
      const manifest = exists(manifestPath) ? readJson(manifestPath) : {};
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
        throw new TaskboardError("INVALID_INPUT", "Expected a build manifest object.");
      }
      const confirmed = snapshot(path, manifest as Record<string, unknown>);
      if (!confirmed?.children || confirmed.identity !== run.directory) {
        throw new TaskboardError("BUILD_OUTPUT_CHANGED", "The build output directory was replaced.");
      }
      writeJson(record, { ...run, confirmed });
    }
    if (result.code !== 0) throw new TaskboardError("BUILD_FAILED", "The build command failed.", result);
    return { path };
  };
}

export function cleanBuildOutputs(worktree: string, gitDir: string, accepted: boolean): void {
  const records = join(gitDir, "ai-taskboard-builds");
  if (!exists(records)) return;
  directory(records);
  const runs = readdirSync(records)
    .map(name => name.endsWith(".json") ? name.slice(0, -5) : "")
    .filter(name => runName.test(name))
    .map(name => ({ name, run: readJson(join(records, name + ".json")) as Run }));
  if (runs.some(({ run }) => !run.confirmed)) {
    throw new TaskboardError("DIRTY_WORKTREE", "A build has no completion record.", { path: worktree });
  }
  if (!accepted || !runs.length) return;
  const area = join(worktree, outputArea);
  if (!exists(area)) return;
  directory(join(worktree, ".tasks"));
  directory(area);
  const ignored = new Set(git(worktree, [
    "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", outputArea,
  ]).split("\0"));
  for (const { name, run } of runs) {
    if (run.confirmed?.children && run.confirmed.identity === run.directory) {
      cleanOutput(worktree, outputArea + "/" + name, run.confirmed, ignored);
    }
  }
}

function cleanOutput(worktree: string, name: string, output: Output, ignored: Set<string>): void {
  const path = join(worktree, name);
  const current = outputIdentity(path);
  if (!current || current.identity !== output.identity) return;
  if (!output.children) {
    if (!current.directory && ignored.has(name)) removeFile(path);
    return;
  }
  if (!current.directory) return;
  for (const [child, entry] of Object.entries(output.children)) {
    if (!child || child === "." || child === ".." || /[\\/\0]/.test(child)) continue;
    cleanOutput(worktree, name + "/" + child, entry, ignored);
  }
  try {
    rmdirSync(path);
  } catch (error) {
    if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}
