import { git } from "./git.ts";
import { TaskboardError } from "./model.ts";

export const reviewDiffOptions = ["--no-ext-diff", "--no-textconv"];

export type ReviewDiffFilter = { line?: number; lineRadius?: number; contextLines?: number };
export type ReviewDiffSnapshot = { base: string; paths: string[] };

export function readReviewPatch(root: string, base: string, compared: string, paths: string[],
  { line, lineRadius, contextLines }: ReviewDiffFilter, compareTarget = false) {
  const context = contextLines === undefined ? [] : ["--unified=" + contextLines];
  const format = line !== undefined ? ["--no-renames", "--submodule=short"] : compareTarget ? [] : ["--binary"];
  const diff = git(root, ["--literal-pathspecs", "diff", ...reviewDiffOptions, ...format, "--no-color", ...context,
    base, compared, "--", ...paths]);
  return line === undefined ? diff : reviewHunkAtLine(diff, line, lineRadius);
}

function reviewHunkAtLine(diff: string, line: number, radius?: number): string {
  if ([...diff.matchAll(/^diff --git /gm)].length > 1) {
    throw new TaskboardError("INVALID_INPUT", "Select a single file diff when reading by line.");
  }
  const hunks = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@([^\r\n]*)$/gm)];
  const selected = hunks.findIndex(([, , , start, count]) => {
    const first = Number(start);
    return line >= first && line < first + Math.max(1, Number(count ?? 1));
  });
  if (selected < 0) return "";
  const header = diff.slice(0, hunks[0].index);
  const hunk = hunks[selected];
  const end = hunks[selected + 1]?.index;
  if (radius === undefined) return header + diff.slice(hunk.index, end);

  const [, oldStart, oldCount, newStart, newCount, label] = hunk;
  let oldLine = Number(oldStart) + (oldCount === "0" ? 1 : 0);
  let newLine = Number(newStart) + (newCount === "0" ? 1 : 0);
  let beginning: { old: number; new: number } | undefined;
  let oldLines = 0;
  let newLines = 0;
  const rows: string[] = [];
  let keep = false;
  for (const text of diff.slice(hunk.index + hunk[0].length + 1, end).split(/(?<=\n)/)) {
    const kind = text[0];
    if (kind === " " || kind === "-" || kind === "+") {
      const anchor = newCount === "0" ? Number(newStart) : newLine;
      if (anchor > line + radius) break;
      keep = anchor >= line - radius;
      if (keep) {
        beginning ??= { old: oldLine, new: newLine };
        oldLines += kind === "+" ? 0 : 1;
        newLines += kind === "-" ? 0 : 1;
      }
      oldLine += kind === "+" ? 0 : 1;
      newLine += kind === "-" ? 0 : 1;
    }
    if (keep && text) rows.push(text);
  }
  if (!beginning) return "";
  const oldRange = oldLines ? beginning.old : beginning.old - 1;
  const newRange = newLines ? beginning.new : beginning.new - 1;
  return header + `@@ -${oldRange},${oldLines} +${newRange},${newLines} @@${label}\n` + rows.join("");
}
