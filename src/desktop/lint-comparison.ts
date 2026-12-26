import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
type Finding = {
  lint: string;
  file?: string | null;
  line?: number | null;
  key: string;
  message: string;
  severity?: string;
};

// A replaced declaration can match only at the same hunk boundary with a named function key.
export async function compareLint(project: string, base: string, tree: string, before: Finding[],
  after: Finding[], signal: AbortSignal) {
  const git = async (...args: string[]) => (await execute("git", [
    "--no-replace-objects", "diff", "--no-ext-diff", "--no-textconv", ...args,
  ], { cwd: project, signal, windowsHide: true, maxBuffer: 16 << 20 })).stdout;
  const changes = new Map<string, { old: string; from: string; to: string }>();
  if (before.length && after.length && base !== tree) {
    const records = (await git("--raw", "--no-abbrev", "-z", "-M", base, tree)).split("\0");
    for (let i = 0; records[i];) {
      const [, , from, to, status] = records[i++].split(" ");
      const old = records[i++];
      const file = status.startsWith("R") ? records[i++] : old;
      if (status !== "D") {
        changes.set(file, { old, from, to });
      }
    }
  }
  const hunks = new Map<string, RegExpMatchArray[]>();
  async function originalLine(file: string, line: number, namedDeclaration: boolean) {
    const change = changes.get(file);
    if (!change || change.from === change.to) {
      return line;
    }
    if (/^0+$/.test(change.from)) {
      return -1;
    }
    let ranges = hunks.get(file);
    if (!ranges) {
      const patch = await git("--text", "-U0", change.from, change.to);
      ranges = [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)];
      hunks.set(file, ranges);
    }
    let offset = 0;
    for (const [, oldStart, removed, start, added] of ranges) {
      const count = Number(added ?? 1);
      const first = Number(start) + Number(!count);
      if (line < first) {
        break;
      }
      if (line < first + count) {
        if (namedDeclaration && line === first && removed !== "0") {
          return Number(oldStart);
        }
        return -1;
      }
      offset += Number(removed ?? 1) - count;
    }
    return line + offset;
  }

  const pool = new Map<string, number[]>();
  async function identity(d: Finding, current: boolean) {
    const path = d.file?.replaceAll("\\", "/") ?? "";
    const file = current ? changes.get(path)?.old ?? path : path;
    const whole = d.lint === "long-file";
    let line = whole ? null : d.line;
    if (current && path && line) {
      const named = d.lint === "clippy::too_many_arguments" && d.key.includes(":");
      line = await originalLine(path, line, named);
    }
    const normalize = (value: string) => path ? value.replaceAll(path, "<file>") : value;
    const message = normalize(d.message);
    let metric;
    if (whole) {
      metric = /it has (\d+) lines/.exec(message);
    } else if (d.lint === "clippy::too_many_arguments" || d.lint === "clippy::too_many_lines") {
      metric = /\((\d+)\/\d+\)$/.exec(message);
    }
    // Ignore only the measured count. A different threshold must never match.
    const template = metric ? message.replace(metric[0], metric[0].replace(metric[1], "#")) : message;
    const key = JSON.stringify([d.lint, file, line, normalize(d.key), d.severity, template]);
    return { key, value: metric ? Number(metric[1]) : 0 };
  }
  for (const item of before) {
    const { key, value } = await identity(item, false);
    const values = pool.get(key) ?? [];
    values.push(value);
    pool.set(key, values);
  }
  const result = [];
  for (const item of after) {
    const { key, value } = await identity(item, true);
    const values = pool.get(key);
    const index = values?.findIndex(old => old >= value) ?? -1;
    if (index >= 0) {
      values!.splice(index, 1);
    }
    result.push(index < 0);
  }
  return result;
}
