import { compareLint } from "./lint-comparison.ts";
import { artifactTextPage } from "../cli/artifacts.ts";
import { planProjectChecks, readProjectChecks } from "./project-check-settings.ts";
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
type Rule = Parameters<typeof planProjectChecks>[0][number];
type Review = {
  id: string;
  revision?: number;
  paths?: string[];
  targetHead: string | null;
  submitted?: string;
  mergeBase?: string;
  tree?: string;
  stage?: "review" | "merge";
  rule?: Rule;
};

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

async function lint(executable: string, cwd: string, language: Language, signal: AbortSignal, codes?: number[]) {
  let code = 0;
  const options = { cwd, windowsHide: true, signal, maxBuffer: 8 * 1024 * 1024 };
  const { stdout } = await run(executable, ["--lang", language, "--json"], options).catch(error => {
    if (error.code !== 1) {
      throw error;
    }
    code = error.code;
    return error;
  });
  if ((code === 1) !== (diagnostics(stdout).length > 0)) {
    throw new Error("Inconsistent deslop exit code");
  }
  codes?.push(code);
  return stdout;
}

function diagnostics(stdout: string): Diagnostic[] {
  const result = JSON.parse(stdout);
  if (!Array.isArray(result.diagnostics) || result.count !== result.diagnostics.length) {
    throw new Error("Invalid deslop output");
  }
  for (const diagnostic of result.diagnostics) {
    if (typeof diagnostic?.key !== "string" || !diagnostic.key.trim() || typeof diagnostic.lint !== "string" ||
        typeof diagnostic.message !== "string" || (diagnostic.file != null && typeof diagnostic.file !== "string") ||
        (diagnostic.line != null && (!Number.isSafeInteger(diagnostic.line) || diagnostic.line < 1))) {
      throw new Error("Invalid deslop diagnostic");
    }
  }
  return result.diagnostics;
}

async function analyzeTree(project: string, root: string, treeFiles: Blob[], language: Language,
  executable: string, signal: AbortSignal, scan: typeof lint): Promise<Diagnostic[]> {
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
    return diagnostics(await scan(executable, cwd, language, signal));
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function deslopRules(project: string, profile: string) {
  return readProjectChecks(profile, project).rules.filter(rule => rule.program === "deslop-please");
}

export async function deslopChecks(project: string, review: Review, signal: AbortSignal, profile?: string) {
  const rules = profile ? deslopRules(project, profile) : [];
  if (!rules.length) {
    return review.stage === "merge" ? [] : [await deslopReview(project, review, signal)];
  }
  const results = [];
  for (const rule of rules) {
    if (rule.stages.includes(review.stage ?? "review")) {
      results.push(await deslopReview(project, { ...review, rule }, signal));
    }
  }
  return results;
}

export async function probeDeslop(signal: AbortSignal, executable = deslopBinary) {
  const { stdout } = await run(executable, ["--version"], { windowsHide: true, signal });
  return stdout.trim() === "deslop-please " + version;
}

export async function deslopReview(project: string, review: Review, parent: AbortSignal,
  executable = deslopBinary, timeout = 60_000, scan = lint) {
  const { targetHead, submitted, id, revision, rule, stage = "review", paths = [] } = review;
  const mode = rule?.mode ?? "advisory";
  const required = mode === "required";
  const identity = { id, revision, version, targetHead, submitted, stage, mode, name: rule?.name };
  const skip = (reason: string) => ({ ...identity, status: "skipped", reason, blocking: false });
  if (rule) {
    const [ignored] = planProjectChecks([rule], paths.map(path => ({ path }))).skipped;
    if (ignored) {
      return skip(ignored.reason);
    }
  }
  const allLanguages = Object.keys(sources) as Language[];
  const changed = allLanguages.filter(language => paths.some(path => sources[language].test(path)));
  if (!required && !changed.length) {
    return skip("no-source");
  }
  const snapshot = review.tree ?? submitted;
  const failure = (status: string) => ({ ...identity, status, blocking: required, complete: false });
  if (!targetHead || !snapshot || (stage === "merge" && !review.tree) || rule?.args.length) {
    return failure("failed");
  }
  const deadline = AbortSignal.timeout(rule ? Math.min(rule.seconds * 1000, 2_147_483_647) : timeout);
  const signal = AbortSignal.any([parent, deadline]);
  try {
    if (!await probeDeslop(signal, executable)) {
      return failure("version-mismatch");
    }
    const resolved = await run("git", ["rev-parse", "--verify", "--end-of-options", snapshot + "^{tree}"],
      { cwd: project, windowsHide: true, signal });
    const treeId = resolved.stdout.trim();
    const exitCodes: number[] = [];
    const capture: typeof lint = (bin, cwd, lang, abort) => scan(bin, cwd, lang, abort, exitCodes);
    const root = await mkdtemp(join(tmpdir(), "deslop-"));
    try {
      const prefix = rule && rule.cwd !== "." ? rule.cwd + "/" : "";
      const scoped = async (ref: string) => (await tree(project, ref, signal)).filter(file => file.path.startsWith(prefix));
      const base = stage === "review" ? review.mergeBase ?? targetHead : targetHead;
      const target = await scoped(base);
      const submission = await scoped(treeId);
      const languages = required ? allLanguages.filter(language =>
        submission.some(file => sources[language].test(file.path)) ||
        target.some(file => sources[language].test(file.path))) : changed;
      const failures: Partial<Record<Language, string>> = {};
      const findings = [];
      const allFindings = [];
      let withoutLocation = 0;
      let completed = 0;
      for (const language of languages) {
        const analyze = (files: Blob[], scanner: typeof lint) =>
          analyzeTree(project, root, files, language, executable, signal, scanner);
        try {
          signal.throwIfAborted();
          const baseline = await analyze(target, scan);
          const current = await analyze(submission, capture);
          const added = await compareLint(project, base, treeId, baseline, current, signal);
          for (const [index, d] of current.entries()) {
            const { lint, file, line, message } = d;
            const label = language === "typescript" && file && /\.[cm]?jsx?$/i.test(file) ? "javascript" : language;
            const isNew = added[index];
            allFindings.push({ language: label, lint, key: d.key, file, line, message, isNew });
            if (isNew) {
              if (file && line) {
                findings.push({ language: label, lint, file, line, message });
              } else {
                withoutLocation++;
              }
            }
          }
          completed++;
        } catch {
          parent.throwIfAborted();
          failures[language] = deadline.aborted ? "timeout" : "failed";
        }
      }
      parent.throwIfAborted();
      const complete = !deadline.aborted && completed === languages.length;
      const total = allFindings.length;
      const newCount = findings.length + withoutLocation;
      const blocking = required && (!complete || newCount > 0);
      let status = "informational";
      if (!complete) {
        status = deadline.aborted ? "timeout" : "failed";
      } else if (required) {
        status = newCount ? "findings" : "passed";
      }
      const summary = { ...identity, base, tree: treeId, status, exitCodes, complete, blocking, total, newCount, technicalDebt: total - newCount, failures };
      if (!completed && !complete) {
        return summary;
      }
      const text = JSON.stringify({ ...summary, findings, withoutLocation, allFindings }, null, 2);
      const source = "deslop-please.json";
      const sha256 = createHash("sha256").update(text).digest("hex");
      const artifact = { source, sha256, format: "text" };
      const read = (args: Record<string, unknown>) => {
        if (revision === undefined || args.id !== id || args.revision !== revision || args.source !== source ||
            args.sha256 !== sha256 || args.format !== "text") {
          return;
        }
        const offset = args.offset ?? 0;
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
            offset > text.length || /[\uDC00-\uDFFF]/.test(text.charAt(offset))) {
          return;
        }
        return artifactTextPage(source, sha256, text, offset);
      };
      return { ...summary, artifact, read, text };
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  } catch (error) {
    parent.throwIfAborted();
    const cause = error as NodeJS.ErrnoException;
    const missing = cause.code === "ENOENT" && cause.path === executable;
    return failure(deadline.aborted ? "timeout" : missing ? "unavailable" : "failed");
  }
}
