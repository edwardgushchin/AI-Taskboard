import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { directory, readJson, withLock, writeJson } from "../cli/storage.ts";
import { defaultDesktopProfile } from "./agent-limits.ts";
import { TaskboardError } from "../cli/model.ts";
import localization from "./localization.cjs";

type Stage = "review" | "merge";
type Rule = {
  name: string;
  mode: "off" | "advisory" | "required";
  stages: Stage[];
  cwd: string;
  program: string;
  args: string[];
  seconds: number;
  patterns: string[];
};
type Settings = { version: number; rules: Rule[] };

function invalid(key = "checks.invalid"): never {
  throw new Error(localization.text(key));
}

function fields(value: unknown, keys: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Object.keys(value).sort().join(" ") !== keys ||
      !keys.split(" ").every(key => Object.hasOwn(value, key))) {
    invalid();
  }
}

function line(value: unknown): value is string {
  return typeof value === "string" && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

function validateFolder(project: string, cwd: string) {
  let folder = project;
  if (cwd === ".") {
    return;
  }
  for (const part of cwd.split("/")) {
    if (!part || /[:\\]|[. ]$/.test(part)) {
      invalid("checks.folderError");
    }
    folder = join(folder, part);
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) {
      invalid("checks.folderError");
    }
  }
}

function parseRule(input: unknown): Rule {
  fields(input, "args cwd mode name patterns program seconds stages");
  const { name, mode, stages, cwd, program, args, seconds, patterns } = input;
  if (!line(name) || !name.trim() || (mode !== "off" && mode !== "advisory" && mode !== "required")) {
    invalid();
  }
  if (!Array.isArray(stages) || !stages.length || !Array.from(stages).every(s => s === "review" || s === "merge")) {
    invalid("checks.stageError");
  }
  if (!line(program) || !program.trim()) {
    invalid("checks.programError");
  }
  if (!line(cwd) || !cwd.trim()) {
    invalid("checks.folderError");
  }
  if (!Array.isArray(args) || !Array.from(args).every(line)) {
    invalid("checks.argsError");
  }
  if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0) {
    invalid("checks.timeError");
  }
  if (!Array.isArray(patterns) || !Array.from(patterns).every(p => line(p) && p.trim() && !p.includes("\\"))) {
    invalid();
  }
  return {
    name: name.trim(), mode, stages: [...new Set<Stage>(stages)],
    cwd: cwd.replaceAll("\\", "/"), program: program.trim(), args: [...args], seconds, patterns: [...patterns],
  };
}

function readSettings(file: string): Settings {
  if (!existsSync(file)) {
    return { version: 0, rules: [] };
  }
  const data = readJson(file);
  fields(data, "rules version");
  const { version, rules } = data;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 || !Array.isArray(rules)) {
    invalid();
  }
  return { version, rules: rules.map(parseRule) };
}

export function checkSettingsKey(project: string) {
  const root = realpathSync.native(project);
  const stat = statSync(root, { bigint: true });
  if (!stat.isDirectory()) {
    invalid("checks.folderError");
  }
  // Neither a reused inode nor a replacement directory at the old path is sufficient.
  return createHash("sha256").update([root, stat.dev, stat.ino].join("\0")).digest("hex");
}

export function checkProfile() {
  return process.env.AI_TASKBOARD_CHECK_PROFILE || defaultDesktopProfile();
}

// The board stores only a fingerprint. Never use a project-supplied path or command.
function reviewFingerprint(identity: string, settings: Settings) {
  return createHash("sha256").update(JSON.stringify([identity, settings])).digest("hex");
}

export function submissionSettings(project: string) {
  const profile = checkProfile();
  const settings = readProjectChecks(profile, project);
  const marker = join(project, ".tasks", "review-checks.json");
  if (!existsSync(marker) && profile !== defaultDesktopProfile()) {
    // A direct CLI invocation can precede the first desktop launch after upgrade.
    readProjectChecks(defaultDesktopProfile(), project);
  }
  if (existsSync(marker)) {
    const identity = checkSettingsKey(project);
    const saved = readJson(marker) as { identity: string; fingerprint: string };
    if (saved.identity === identity && saved.fingerprint !== reviewFingerprint(identity, settings)) {
      throw new TaskboardError("CHECKS_REQUIRED", "Use the desktop profile that saved the project checks.");
    }
  }
  return settings;
}

export function readProjectChecks(profile: string, project: string) {
  const identity = checkSettingsKey(project);
  const dir = join(profile, "project-checks");
  const file = join(dir, identity + ".json");
  const settings = readSettings(file);
  const board = join(project, ".tasks");
  const marker = join(board, "review-checks.json");
  if (settings.version && !existsSync(marker) && existsSync(join(board, "board.json"))) {
    directory(board);
    return withLock(dir, () => {
      const current = readSettings(file);
      if (current.version && !existsSync(marker)) {
        writeJson(marker, { identity, fingerprint: reviewFingerprint(identity, current) });
      }
      return current;
    }, 0);
  }
  return settings;
}

function presetRules(preset: unknown, cwd: unknown, extra: unknown): Rule[] {
  if (preset === "taskboard") {
    if (cwd !== "." || !Array.isArray(extra) || extra.length) {
      invalid();
    }
    const common = { cwd, patterns: [], mode: "required", stages: ["review", "merge"], seconds: 3600 };
    return [
      parseRule({ ...common, name: "npm run check", program: "npm", args: ["run", "check"] }),
      parseRule({ ...common, name: "Node.js · headless", program: "node", args: ["/opt/check/headless.mjs"] }),
    ];
  }
  if ((preset !== "rust" && preset !== "stellar") || !Array.isArray(extra)) {
    invalid();
  }
  const patterns = [
    "**/*.rs", "**/Cargo.toml", "**/Cargo.lock", "**/.cargo/**",
    "**/rust-toolchain", "**/rust-toolchain.toml", "**/rustfmt.toml", "**/.rustfmt.toml",
    "**/clippy.toml", "**/.clippy.toml", ...extra,
  ];
  const commands = [
    "cargo fmt --all --check",
    "cargo clippy --workspace --all-targets --locked -- -D warnings",
    "cargo test --workspace --locked",
  ];
  if (preset === "stellar") {
    commands.push("deslop-please");
  }
  return commands.map(command => {
    const [program, ...args] = command.split(" ");
    return parseRule({
      name: command, program, args, cwd, patterns,
      mode: "required", stages: ["review", "merge"], seconds: 300,
    });
  });
}

// Only the main process supplies the active tab, profile and native confirmation.
export async function projectChecks(profile: string, active: () => string | undefined, project: unknown,
  request: unknown, confirm: (detail: string) => Promise<boolean>) {
  if (typeof project !== "string" || !project || active() !== project) {
    invalid();
  }
  const identity = checkSettingsKey(project);
  const dir = join(profile, "project-checks");
  const file = join(dir, identity + ".json");
  const current = readProjectChecks(profile, project);
  if (request === undefined) {
    return current;
  }
  let index: number;
  let next: Rule[];
  if (request && typeof request === "object" && Object.hasOwn(request, "preset")) {
    fields(request, "cwd extra preset save version");
    next = presetRules(request.preset, request.cwd, request.extra);
    if (request.save === false) {
      return { version: current.version, rules: next };
    }
    if (request.save !== true) {
      invalid();
    }
    index = current.rules.length;
  } else {
    fields(request, "index rule version");
    if (typeof request.index !== "number" || !Number.isSafeInteger(request.index) ||
        request.index < 0 || request.index > current.rules.length) {
      invalid();
    }
    index = request.index;
    next = request.rule === null ? [] : [parseRule(request.rule)];
  }
  const version = current.version;
  if (request.version !== version) {
    invalid("checks.stale");
  }
  const previous = current.rules[index];
  if (!previous && !next.length) {
    invalid();
  }
  for (const rule of next) {
    validateFolder(project, rule.cwd);
    if (current.rules.some((r, i) => i !== index && r.name === rule.name)) {
      invalid();
    }
  }
  const after = next.length > 1 ? {
    cwd: next[0].cwd, mode: next[0].mode, stages: next[0].stages, seconds: next[0].seconds,
    commands: next.map(rule => rule.name), patterns: next[0].patterns,
  } : next[0] ?? null;
  const detail = JSON.stringify({ project, before: previous ?? null, after }, null, next.length > 1 ? 0 : 2);
  if (!await confirm(detail)) {
    return null;
  }
  directory(dir, true);
  return withLock(dir, () => {
    if (active() !== project || checkSettingsKey(project) !== identity || readSettings(file).version !== version) {
      invalid("checks.stale");
    }
    for (const rule of next) {
      validateFolder(project, rule.cwd);
    }
    current.rules.splice(index, 1, ...next);
    current.version++;
    const board = join(project, ".tasks");
    if (existsSync(join(board, "board.json"))) {
      directory(board);
      writeJson(join(board, "review-checks.json"), { identity, fingerprint: reviewFingerprint(identity, current) });
    }
    writeJson(file, current);
    return current;
  }, 0);
}

export function planProjectChecks(rules: Rule[], changes: { path: string; oldPath?: string }[]) {
  const paths = changes.flatMap(change => change.oldPath ? [change.oldPath, change.path] : [change.path]);
  const applicable: Rule[] = [];
  const skipped: { name: string; reason: "disabled" | "no-match" }[] = [];
  for (const rule of rules) {
    if (rule.mode === "off") {
      skipped.push({ name: rule.name, reason: "disabled" });
    } else if (rule.patterns.length && !paths.some(path => rule.patterns.some(pattern => matchesGlob(path, pattern)))) {
      skipped.push({ name: rule.name, reason: "no-match" });
    } else {
      applicable.push(rule);
    }
  }
  return { applicable, skipped };
}
