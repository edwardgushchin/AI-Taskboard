import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { skillCommandArgs } from "../cli/expert-team.ts";
import { git, gitBlob } from "../cli/git.ts";
import { TaskboardError, type DocumentScan, type TaskGit } from "../cli/model.ts";

type Result = { exitCode: number; stdout: string; stderr: string; timedOut?: boolean };
type Finding = DocumentScan["findings"][number];

function requireScan(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new TaskboardError("SKILL_COMMAND_FAILED", message);
  }
}

// Pin both the CLI contract and the rules it imports. Ignore checkout EOL differences.
function checkVersion(script: string) {
  const root = dirname(script);
  const modules = readdirSync(join(root, "humanizer_metrics")).filter(file => file.endsWith(".py")).sort();
  const hash = createHash("sha256");
  for (const name of ["scan.py", ...modules.map(file => "humanizer_metrics/" + file)]) {
    hash.update(name).update(readFileSync(join(root, name), "utf8").replaceAll("\r\n", "\n"));
  }
  requireScan(hash.digest("hex") === "dc40457fcc2ab9d33bbc39653eaf65d741a3537417e0c2263b05b9636d3cd81f",
    "Document comparison requires the unmodified humanizer-ru 3.34.0 scanner and rules.");
}

function decode(bytes: Buffer) {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n");
}

export function scanFindings(result: Result, text: string) {
  const invalid = "Incomplete or inconsistent humanizer-ru 3.34.0 report.";
  requireScan(!result.timedOut && !result.stderr.trim() && [0, 1].includes(result.exitCode), invalid);
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new TaskboardError("SKILL_COMMAND_FAILED", invalid);
  }
  requireScan(report?.genre === "marketing" && Number.isInteger(report.score) && report.score >= 0 && report.score <= 100 &&
    typeof report.band === "string" && Number.isInteger(report.words) && report.words === report.rhythm?.words &&
    [report.readiness, report.notes, report.penalties].every(Array.isArray) &&
    [report.muted_by_genre?.hard_bans, report.muted_by_genre?.markers, report.morph?.tokens,
      report.structure?.paragraphs, report.lexical?.tokens, report.repeats?.tokens, report.rhythm?.sentences]
      .every(count => Number.isSafeInteger(count) && count >= 0) && Array.isArray(report.repeats.phrases) &&
    result.exitCode === Number(report.hard_ban_count > 0), invalid);
  const positions: { rule: string; hard: boolean; offset: number }[] = [];
  for (const hard of [true, false]) {
    const hits = hard ? report.hard_bans : report.markers;
    requireScan(Array.isArray(hits), invalid);
    const start = positions.length;
    for (const hit of hits) {
      requireScan(typeof hit?.name === "string" && hit.name.trim() && typeof hit.category === "string" &&
        (hit.category === "HARD BAN") === hard && Array.isArray(hit.positions) &&
        hit.positions.length === hit.count && hit.count > 0, invalid);
      for (const offset of hit.positions) {
        requireScan(Number.isSafeInteger(offset) && offset >= 0, invalid);
        positions.push({ rule: hit.name, hard, offset });
      }
    }
    requireScan(positions.length - start === (hard ? report.hard_ban_count : report.marker_count), invalid);
  }
  // Python positions count Unicode code points, not UTF-16 units.
  positions.sort((a, b) => a.offset - b.offset);
  const findings: Finding[] = [];
  let line = 1;
  let column = 1;
  let offset = 0;
  for (const char of text) {
    while (positions[findings.length]?.offset === offset) {
      const { rule, hard } = positions[findings.length];
      findings.push({ rule, hard, line, column });
    }
    if (char === "\n") {
      line++;
      column = 1;
    } else {
      column++;
    }
    offset++;
  }
  requireScan(findings.length === positions.length, invalid);
  return findings;
}

function snapshot(root: string, base: string, path: string) {
  // Include untracked rename destinations without staging anything in the user's index.
  const directory = mkdtempSync(join(tmpdir(), "taskboard-scan-"));
  try {
    const env = { GIT_INDEX_FILE: join(directory, "index"), GIT_LITERAL_PATHSPECS: "1" };
    git(root, ["read-tree", base], env);
    const existsInBase = git(root, ["ls-files", "-z", "--", path], env) === path + "\0";
    git(root, ["add", "--", path], env);
    const blob = git(root, ["rev-parse", "--verify", ":" + path], env).trim();
    if (existsInBase) {
      const previous = git(root, ["rev-parse", "--verify", base + ":" + path]).trim();
      return { blob, previous, previousPath: path };
    }
    const removed = git(root, ["ls-files", "--deleted", "-z"], env).split("\0").filter(Boolean);
    for (let i = 0; i < removed.length; i += 32) {
      git(root, ["update-index", "--remove", "--", ...removed.slice(i, i + 32)], env);
    }
    const changes = git(root, ["diff", "--cached", "--name-status", "-z", "-M", base], env).split("\0");
    let previousPath = path;
    for (let i = 0; i < changes.length - 1;) {
      const status = changes[i++];
      const source = changes[i++];
      if (status.startsWith("R")) {
        if (changes[i++] === path) {
          previousPath = source;
        }
      } else if (status === "A" && source === path) {
        return { blob };
      }
    }
    const previous = git(root, ["rev-parse", "--verify", base + ":" + previousPath]).trim();
    return { blob, previous, previousPath };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function matchFindings(before: string, after: string, old: Finding[], current: Finding[], diff: string) {
  const lines = after.split("\n");
  const original = before.split("\n");
  const mapped = new Map<number, number>();
  let left = 1;
  let right = 1;
  for (const hunk of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(hunk[1]) + Number(hunk[2] === "0");
    while (left < start) {
      mapped.set(right++, left++);
    }
    left += Number(hunk[2] ?? 1);
    right += Number(hunk[4] ?? 1);
  }
  while (right <= lines.length && left <= original.length) {
    mapped.set(right++, left++);
  }
  // Reserve unchanged lines first. A duplicate inserted earlier must not consume their evidence.
  const available = new Map<string, number[]>();
  const key = (f: Finding, content: string) => JSON.stringify([f.rule, f.hard, f.column, content]);
  for (const finding of old) {
    const id = key(finding, original[finding.line - 1]);
    const matches = available.get(id) ?? [];
    matches.push(finding.line);
    available.set(id, matches);
  }
  for (const finding of current) {
    const matches = available.get(key(finding, lines[finding.line - 1]));
    const line = mapped.get(finding.line);
    if (line && matches?.includes(line)) {
      finding.previousLine = matches.splice(matches.indexOf(line), 1)[0];
    }
  }
  for (const finding of current) {
    if (!finding.previousLine && !mapped.has(finding.line)) {
      const moved = available.get(key(finding, lines[finding.line - 1]))?.pop();
      if (moved) {
        finding.previousLine = moved;
      }
    }
  }
}

// Feed the exact base blob on stdin in the executor profile, without shell transcoding.
const scanBase = [
  "import subprocess,sys",
  "data=subprocess.check_output(['git','cat-file','blob',sys.argv[2]])",
  "sys.exit(subprocess.run([sys.executable,sys.argv[1],'-','--json'],input=data).returncode)",
].join("\n");

export async function compareDocument(context: TaskGit | undefined, command: string, policy: DocumentScan["policy"],
  execute: (argv: string[]) => Promise<Result>) {
  const args = skillCommandArgs(command);
  requireScan(context?.worktree && context.base && args && args.length === 4 &&
    /^python3?(?:\.exe)?$/.test(args[0]) && /(?:^|[\\/])scan\.py$/.test(args[1]) &&
    !args[2].startsWith("-") && args[3] === "--json",
    "Assign python scan.py <file> --json with a Git base for document comparison.");
  const { worktree: root, base } = context;
  const script = resolve(root, args[1]);
  const file = resolve(root, args[2]);
  const path = relative(root, file).split(sep).join("/");
  requireScan(path && !isAbsolute(path) && !path.startsWith("../") && file === realpathSync(file),
    "Use an original document inside the task worktree.");
  checkVersion(script);
  const { blob, previous, previousPath } = snapshot(root, base, path);
  const text = decode(readFileSync(file));
  const submitted = gitBlob(root, blob);
  requireScan(submitted && text === decode(submitted), "Git filters changed the document.");
  const result = await execute(args);
  const findings = scanFindings(result, text);
  if (previous) {
    const bytes = gitBlob(root, previous);
    requireScan(bytes, "Missing document base.");
    const before = decode(bytes);
    const old = scanFindings(await execute([args[0], "-c", scanBase, args[1], previous]), before);
    const diff = git(root, ["diff", "--no-ext-diff", "--no-textconv", "--text", "-U0", previous, blob]);
    matchFindings(before, text, old, findings, diff);
  }
  checkVersion(script);
  requireScan(text === decode(readFileSync(file)), "The document changed during analysis.");
  const document: DocumentScan = { policy, scanner: "humanizer-ru 3.34.0", base, path, blob, previousPath, findings };
  return { ...result, document };
}
