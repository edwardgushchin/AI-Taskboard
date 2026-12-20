import { artifactTextPage } from "../cli/artifacts.ts";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const version = "0.3.0";
export const deslopBinary = join(homedir(), ".local", "share", "ai-taskboard", "deslop-" + version, "bin",
  process.platform === "win32" ? "deslop-please.exe" : "deslop-please");
const script = /\.[cm]?[jt]sx?$/i;

type Diagnostic = { lint: string; key: string; file: string | null; line: number | null; message: string };
type Review = { id: string; revision: number; paths?: string[]; targetHead: string | null; submitted?: string };

// Read raw blobs without checkout filters, hooks, symlinks or submitted build scripts.
async function materialize(project: string, commit: string, root: string, signal: AbortSignal) {
  const options = { cwd: project, windowsHide: true, signal, maxBuffer: 64 * 1024 * 1024 };
  const { stdout } = await run("git", ["ls-tree", "-rz", commit], options);
  const files = [];
  for (const record of stdout.split("\0")) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/s.exec(record);
    if (!match) continue;
    const [, oid, path] = match;
    if (!script.test(path) && !/\.(json|yaml)$|(^|\/)\.gitignore$/i.test(path)) continue;
    if (path.split("/").some(part => !part || /^\.{1,2}$|[\\:\x00-\x1f]|[. ]$/.test(part))) {
      throw new Error("Unsafe Git path");
    }
    files.push({ oid, path: join(root, path) });
  }
  const batch = run("git", ["cat-file", "--batch"], { ...options, encoding: "buffer" });
  batch.child.stdin?.on("error", () => batch.child.kill());
  batch.child.stdin?.end(files.map(file => file.oid + "\n").join(""));
  const { stdout: bytes } = await batch;
  const directories = new Set<string>();
  let start = 0;
  for (const { oid, path } of files) {
    signal.throwIfAborted();
    const end = bytes.indexOf(10, start);
    const [hash, type, size] = bytes.toString("ascii", start, end).split(" ");
    if (hash !== oid || type !== "blob" || !/^\d+$/.test(size)) throw new Error("Invalid Git blob");
    start = end + 1;
    const directory = dirname(path);
    if (!directories.has(directory)) {
      await mkdir(directory, { recursive: true });
      directories.add(directory);
    }
    await writeFile(path, bytes.subarray(start, start + Number(size)), { flag: "wx" });
    start += Number(size) + 1;
  }
}

async function scan(cwd: string, executable: string, signal: AbortSignal): Promise<Diagnostic[]> {
  const options = { cwd, windowsHide: true, signal, maxBuffer: 8 * 1024 * 1024 };
  const { stdout } = await run(executable, ["--lang", "typescript", "--json"], options).catch(error => {
    if (error.code !== 1) throw error;
    return error;
  });
  const result = JSON.parse(stdout);
  if (!Array.isArray(result.diagnostics) || result.count !== result.diagnostics.length) {
    throw new Error("Invalid deslop output");
  }
  return result.diagnostics;
}

export async function deslopReview(project: string, review: Review, parent: AbortSignal,
  executable = deslopBinary, timeout = 60_000) {
  const { targetHead, submitted, id, revision } = review;
  if (!targetHead || !submitted || !review.paths?.some(path => script.test(path))) return;
  const deadline = AbortSignal.timeout(timeout);
  const signal = AbortSignal.any([parent, deadline]);
  const identity = { version, targetHead, submitted };
  try {
    const manifest = await run("git", ["cat-file", "blob", targetHead + ":package.json"], {
      cwd: project, windowsHide: true, signal,
    }).catch(error => {
      if (error.code !== 128) throw error;
    });
    if (!manifest) return;
    if (JSON.parse(manifest.stdout).name !== "ai-taskboard") return;
    const { stdout } = await run(executable, ["--version"], { windowsHide: true, signal });
    if (stdout.trim() !== "deslop-please " + version) return { ...identity, status: "version-mismatch" };
    const root = await mkdtemp(join(tmpdir(), "deslop-"));
    try {
      const analyze = async (commit: string) => {
        const cwd = join(root, commit === targetHead ? "target" : "submission");
        await mkdir(cwd);
        await materialize(project, commit, cwd, signal);
        return scan(cwd, executable, signal);
      };
      const key = (d: Diagnostic) => JSON.stringify([d.lint, d.key]);
      const old = new Set((await analyze(targetHead)).map(key));
      const added = (await analyze(submitted)).filter(d => !old.has(key(d)));
      const findings = added
        .filter(d => d.file && d.line)
        .map(({ lint, file, line, message }) => ({ lint, file, line, message }));
      const text = JSON.stringify({ ...identity, findings, withoutLocation: added.length - findings.length }, null, 2);
      const source = "deslop-please.json";
      const sha256 = createHash("sha256").update(text).digest("hex");
      const artifact = { source, sha256, format: "text" };
      const read = (args: Record<string, unknown>) => {
        if (args.id !== id || args.revision !== revision || args.source !== source ||
            args.sha256 !== sha256 || args.format !== "text") return;
        const offset = args.offset ?? 0;
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
            offset > text.length || /[\uDC00-\uDFFF]/.test(text.charAt(offset))) return;
        return artifactTextPage(source, sha256, text, offset);
      };
      return { ...identity, status: "informational", artifact, read };
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  } catch (error) {
    parent.throwIfAborted();
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { ...identity, status: deadline.aborted ? "timeout" : missing ? "unavailable" : "failed" };
  }
}
