import { createHash } from "node:crypto";
import type { integrationCheck } from "../desktop/project-check-runner.ts";
import { git } from "./git.ts";
import { object, TaskboardError, text } from "./model.ts";
import type { BoardStore } from "./storage.ts";

type Report = Awaited<ReturnType<typeof integrationCheck>>;
type Finding = { lint: string; file: string; line: number; message: string; isNew?: boolean };

export interface LintException {
  id: string;
  reason: string;
  reference: string;
  removeWhen: string;
}

export function parseExceptions(input: unknown): LintException[] {
  if (!Array.isArray(input) || !input.length) {
    throw new TaskboardError("INVALID_INPUT", "Supply one lintExceptions entry per diagnostic.");
  }
  const seen = new Set<string>();
  return input.map(value => {
    const item = object(value);
    const { id, reference } = item;
    const reason = text(item.reason, "reason", true);
    const removeWhen = text(item.removeWhen, "removeWhen", true);
    if (Object.keys(item).length !== 4 || typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) || seen.has(id) ||
        typeof reference !== "string" || !/^(?:T-\d{4,}|docs\/[\w/-]+\.md#[\p{L}\d_-]+)$/u.test(reference) ||
        !/\p{L}/u.test(reason) || !/\p{L}/u.test(removeWhen)) {
      throw new TaskboardError("INVALID_INPUT", "Supply a unique diagnostic id, reason, T-xxxx or docs/...md#decision reference and removeWhen.");
    }
    seen.add(id);
    return { id, reason, reference, removeWhen };
  });
}

export function requireOpenReferences(store: BoardStore, taskId: string, exceptions: LintException[]) {
  for (const { reference } of exceptions) {
    if (reference.startsWith("T-") && (reference === taskId || !Object.hasOwn(store.index.tasks, reference) ||
        ["done", "cancelled"].includes(store.card(reference).status))) {
      throw new TaskboardError("CHECKS_REQUIRED", "Remove or reassess the exception linked to " + reference);
    }
  }
}

export function verifyDecisionLinks(project: string, tree: string, exceptions: LintException[]) {
  for (const reference of new Set(exceptions.map(item => item.reference))) {
    if (!reference.startsWith("docs/")) {
      continue;
    }
    const [path, anchor] = reference.split("#");
    const headings = git(project, ["ls-tree", tree, "--", path])
      ? git(project, ["show", tree + ":" + path]).split("\n").filter(line => /^#{1,6} /.test(line))
      : [];
    if (!headings.some(line => line.toLowerCase().replace(/[^\p{L}\d_ -]/gu, "").trim().replace(/ /g, "-") === anchor)) {
      throw new TaskboardError("INVALID_INPUT", "Missing architecture decision in the submitted tree: " + reference);
    }
  }
}

function eslintJson(rule: Report["rule"]) {
  return (rule.program === "eslint" || rule.program === "node" && rule.args[0] === "node_modules/eslint/bin/eslint.js") &&
    rule.args.some((arg, i) => (arg === "--format" || arg === "-f") && rule.args[i + 1] === "json");
}

function findings(run: Report): Finding[] {
  const { rule, exitCode, snapshot } = run;
  if (run.outcome !== (exitCode === 0 ? "passed" : "failed")) {
    return [];
  }
  const data = JSON.parse(run.output);
  const base = snapshot.base ?? snapshot.targetHead;
  if (rule.program === "deslop-please" && data.complete === true && data.status === "findings" &&
      data.tree === snapshot.tree && data.base === base && data.withoutLocation === 0 &&
      data.total === data.allFindings.length && data.technicalDebt + data.newCount === data.total &&
      exitCode === Math.max(0, ...data.exitCodes) && data.exitCodes.every((code: number) => code === 0 || code === 1)) {
    return newFindings(data.allFindings, data.newCount);
  }
  if (rule.program === "cargo" && rule.args[0] === "clippy" && exitCode === 101 &&
      data.strictExit === 101 && data.complete === true && data.missing.length === 0 &&
      Array.isArray(data.exceptions) && Array.isArray(data.diagnostics) && typeof data.normal === "string" &&
      data.count === data.exceptions.length && data.suppressed === data.diagnostics.length &&
      data.configTree === snapshot.tree && data.base === base && data.technicalDebt + data.newCount === data.visible.length) {
    return newFindings(data.visible, data.newCount);
  }
  if (eslintJson(rule) && Array.isArray(data) && (exitCode === 0 || exitCode === 1)) {
    const result: Finding[] = [];
    let errors = 0;
    for (const file of data) {
      if (file.fatalErrorCount || !Array.isArray(file.messages) ||
          file.errorCount !== file.messages.filter((m: { severity: number }) => m.severity === 2).length ||
          file.warningCount + file.errorCount !== file.messages.length) {
        return [];
      }
      errors += file.errorCount;
      for (const m of file.messages) {
        if (m.fatal || m.ruleId !== "@typescript-eslint/no-unused-vars" || ![1, 2].includes(m.severity)) {
          return [];
        }
        result.push({ ...m, lint: m.ruleId, file: file.filePath });
      }
    }
    return errors && exitCode !== 1 ? [] : result;
  }
  return [];
}

function newFindings(items: Finding[], count: number) {
  const added = items.filter(item => item.isNew === true);
  return added.length === count && items.every(item => typeof item.isNew === "boolean") ? added : [];
}

export function lintCandidates(run: Report) {
  if (run.truncated !== false || run.pending !== false || run.rule.mode !== "required" ||
      !(run.outcome === "failed" || run.outcome === "passed" && run.exitCode === 0)) {
    return [];
  }
  try {
    const items = findings(run);
    return items.map((item, index) => {
      const { lint, file, line, message } = item;
      if (![lint, file, message].every(value => typeof value === "string" && value.trim()) ||
          !Number.isSafeInteger(line) || line < 1) {
        throw new Error("Incomplete diagnostic");
      }
      const identity = [run.snapshot.taskId, run.snapshot.tree, run.version, run.rule, run.environment, index, item];
      const id = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
      return { id, rule: lint, file, line, message };
    });
  } catch {
    return [];
  }
}
