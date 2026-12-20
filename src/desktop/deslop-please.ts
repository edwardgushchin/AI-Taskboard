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
const sources = {
  typescript: /(?:\.[cm]?js|(?<!\.d)\.[cm]?ts|\.[jt]sx)$/i,
  rust: /\.rs$/,
  go: /\.go$/,
  python: /\.py$/,
  swift: /\.swift$/,
  java: /\.java$/,
  kotlin: /\.kt$/,
  cpp: /\.(?:cpp|cc|cxx|hpp|hh|hxx|h)$/,
};
type Language = keyof typeof sources;
type Blob = { oid: string; path: string };

// Supply discovery markers only inside the snapshot. In particular, never import
// Cargo configuration, dependencies or project-specified build/target paths.
async function prepare(root: string, language: Language, files: Blob[]) {
  const marker = (name: string, content = "") => writeFile(join(root, name), content, { flag: "wx" });
  switch (language) {
    case "typescript":
      if (!files.some(file => file.path === "package.json")) {
        await marker("package.json", "{}");
      }
      break;
    case "rust": {
      const targets = files.map(({ path }) => '[[bin]]\npath = ' + JSON.stringify(path));
      await marker("Cargo.toml", '[package]\nname = "review"\n' + targets.join("\n"));
      break;
    }
    case "go":
      await marker("go.mod", "module review\n");
      break;
    case "python":
      await marker("pyproject.toml");
      break;
    case "swift":
      await mkdir(join(root, "review.xcodeproj"), { recursive: true });
      break;
    case "java":
    case "kotlin":
      await marker("build.gradle");
      break;
  }
}

type Diagnostic = { lint: string; key: string; file: string | null; line: number | null; message: string };
type Review = { id: string; revision: number; paths?: string[]; targetHead: string | null; submitted?: string };

// Read raw blobs without checkout filters, hooks, symlinks or submitted build scripts.
async function tree(project: string, commit: string, signal: AbortSignal) {
  const options = { cwd: project, windowsHide: true, signal, maxBuffer: 64 * 1024 * 1024 };
  const { stdout } = await run("git", ["ls-tree", "-rz", commit], options);
  const files = [];
  for (const record of stdout.split("\0")) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/s.exec(record);
    if (match) {
      files.push({ oid: match[1], path: match[2] });
    }
  }
  return files;
}

async function materialize(project: string, root: string, files: Blob[], signal: AbortSignal) {
  for (const { path } of files) {
    if (path.split("/").some(part => !part || /^\.{1,2}$|[\\:\x00-\x1f]|[. ]$/.test(part))) {
      throw new Error("Unsafe Git path");
    }
  }
  const options = { cwd: project, windowsHide: true, signal, maxBuffer: 64 * 1024 * 1024 };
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
    if (hash !== oid || type !== "blob" || !/^\d+$/.test(size)) {
      throw new Error("Invalid Git blob");
    }
    start = end + 1;
    const output = join(root, path);
    const directory = dirname(output);
    if (!directories.has(directory)) {
      await mkdir(directory, { recursive: true });
      directories.add(directory);
    }
    await writeFile(output, bytes.subarray(start, start + Number(size)), { flag: "wx" });
    start += Number(size) + 1;
  }
}

async function scan(cwd: string, language: Language, executable: string, signal: AbortSignal): Promise<Diagnostic[]> {
  const options = { cwd, windowsHide: true, signal, maxBuffer: 8 * 1024 * 1024 };
  const { stdout } = await run(executable, ["--lang", language, "--json"], options).catch(error => {
    if (error.code !== 1) {
      throw error;
    }
    return error;
  });
  const result = JSON.parse(stdout);
  if (!Array.isArray(result.diagnostics) || result.count !== result.diagnostics.length) {
    throw new Error("Invalid deslop output");
  }
  for (const diagnostic of result.diagnostics) {
    if (typeof diagnostic?.key !== "string" || typeof diagnostic.lint !== "string" ||
        typeof diagnostic.message !== "string" || (diagnostic.file != null && typeof diagnostic.file !== "string") ||
        (diagnostic.line != null && (!Number.isSafeInteger(diagnostic.line) || diagnostic.line < 1))) {
      throw new Error("Invalid deslop diagnostic");
    }
  }
  return result.diagnostics;
}

async function analyzeTree(project: string, root: string, treeFiles: Blob[], language: Language,
  executable: string, signal: AbortSignal): Promise<Diagnostic[]> {
  const files = treeFiles.filter(({ path }) => sources[language].test(path) ||
    (language === "typescript" && /(^|\/)(package\.json|pnpm-workspace\.yaml)$/.test(path)));
  if (!files.some(({ path }) => sources[language].test(path) &&
      (language !== "cpp" || !path.endsWith(".h")))) {
    return [];
  }
  // Stable directory name on both sides: some diagnostic keys include it.
  const cwd = join(root, language);
  await mkdir(cwd);
  try {
    await materialize(project, cwd, files, signal);
    await prepare(cwd, language, files);
    return await scan(cwd, language, executable, signal);
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function deslopReview(project: string, review: Review, parent: AbortSignal,
  executable = deslopBinary, timeout = 60_000) {
  const { targetHead, submitted, id, revision } = review;
  const languages = (Object.keys(sources) as Language[]).filter(language =>
    review.paths?.some(path => sources[language].test(path)));
  if (!targetHead || !submitted || !languages.length) {
    return;
  }
  const deadline = AbortSignal.timeout(timeout);
  const signal = AbortSignal.any([parent, deadline]);
  const identity = { version, targetHead, submitted };
  try {
    const { stdout } = await run(executable, ["--version"], { windowsHide: true, signal });
    if (stdout.trim() !== "deslop-please " + version) {
      return { ...identity, status: "version-mismatch" };
    }
    const root = await mkdtemp(join(tmpdir(), "deslop-"));
    try {
      const target = await tree(project, targetHead, signal);
      const submission = await tree(project, submitted, signal);
      const failures: Partial<Record<Language, string>> = {};
      const findings = [];
      let withoutLocation = 0;
      let completed = 0;
      for (const language of languages) {
        const analyze = (files: Blob[]) => analyzeTree(project, root, files, language, executable, signal);
        try {
          signal.throwIfAborted();
          const key = (d: Diagnostic) => JSON.stringify([d.lint, d.key, d.file]);
          const seen = new Set((await analyze(target)).map(key));
          for (const d of await analyze(submission)) {
            const fingerprint = key(d);
            if (seen.has(fingerprint)) {
              continue;
            }
            seen.add(fingerprint);
            const { lint, file, line, message } = d;
            if (file && line) {
              const label = language === "typescript" && /\.[cm]?jsx?$/i.test(file) ? "javascript" : language;
              findings.push({ language: label, lint, file, line, message });
            } else {
              withoutLocation++;
            }
          }
          completed++;
        } catch {
          parent.throwIfAborted();
          failures[language] = deadline.aborted ? "timeout" : "failed";
        }
      }
      parent.throwIfAborted();
      const status = deadline.aborted ? "timeout" : completed === languages.length ? "informational" : "failed";
      if (!completed) {
        return { ...identity, status, failures };
      }
      const text = JSON.stringify({ ...identity, findings, withoutLocation, failures }, null, 2);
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
      return { ...identity, status, failures, artifact, read };
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  } catch (error) {
    parent.throwIfAborted();
    const failure = error as NodeJS.ErrnoException;
    const missing = failure.code === "ENOENT" && failure.path === executable;
    return { ...identity, status: deadline.aborted ? "timeout" : missing ? "unavailable" : "failed" };
  }
}
