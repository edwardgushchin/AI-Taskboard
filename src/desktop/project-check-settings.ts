import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, matchesGlob } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { directory, readJson, removeFile, withLock, writeJson } from "../cli/storage.ts";
import { defaultDesktopProfile } from "./agent-limits.ts";
import { TaskboardError } from "../cli/model.ts";
import { defaultRustImage, localDocker, localImageId, type RustImage } from "./local-docker.ts";
import localization from "./localization.cjs";
import { probeRust } from "./local-rust.ts";

type Stage = "review" | "merge";
type Rule = {
  localPlatform?: string;
  trustedRustWsl?: string;
  name: string;
  mode: "off" | "advisory" | "required";
  stages: Stage[];
  reuseReview?: true;
  cwd: string;
  program: string;
  args: string[];
  seconds: number;
  patterns: string[];
};
type Settings = { version: number; rules: Rule[]; rustImage?: RustImage; trustedRustWsl?: string };

function distribution(value: unknown) {
  if (!line(value) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    invalid();
  }
  return value;
}

// Keep owner edits indexed by the original rule. Only execution expands the matrix.
export function executionSettings(settings: Settings): Settings {
  const distro = settings.trustedRustWsl;
  if (!distro) {
    return settings;
  }
  const rules = settings.rules.flatMap((rule): Rule[] => {
    if (rule.program === "deslop-please" || rule.mode === "off") {
      return [rule];
    }
    if (rule.program !== "cargo" && rule.program !== "rust-architecture") {
      throw new TaskboardError("INVALID_INPUT", "Disable container-only rules before enabling trusted Rust.");
    }
    return ["Windows", "WSL " + distro].map(localPlatform => ({
      ...rule, trustedRustWsl: distro, localPlatform, name: rule.name + " [" + localPlatform + "]",
    }));
  });
  if (new Set(rules.map(rule => rule.name)).size !== rules.length) {
    invalid();
  }
  return { ...settings, rules };
}

function invalid(key = "checks.invalid"): never {
  throw new TaskboardError("INVALID_INPUT", localization.text(key));
}

function fields(value: unknown, keys: string): asserts value is Record<string, unknown> {
  const expected = keys ? keys.split(" ") : [];
  if (!value || typeof value !== "object" || Object.keys(value).length !== expected.length ||
      !expected.every(key => Object.hasOwn(value, key))) {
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
  const hasReuse = input !== null && typeof input === "object" && Object.hasOwn(input, "reuseReview");
  const keys = "args cwd mode name patterns program seconds stages";
  fields(input, hasReuse ? keys + " reuseReview" : keys);
  const { name, mode, stages, cwd, program, args, seconds, patterns } = input;
  if (!line(name) || !name.trim() || (mode !== "off" && mode !== "advisory" && mode !== "required")) {
    invalid();
  }
  if (!Array.isArray(stages) || !stages.length || !Array.from(stages).every(s => s === "review" || s === "merge")) {
    invalid("checks.stageError");
  }
  if (hasReuse && typeof input.reuseReview !== "boolean") {
    invalid();
  }
  if (hasReuse && input.reuseReview && (mode !== "required" || !stages.includes("review") || !stages.includes("merge"))) {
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
    ...(hasReuse && input.reuseReview ? { reuseReview: true as const } : {}),
    name: name.trim(), mode, stages: [...new Set<Stage>(stages)],
    cwd: cwd.replaceAll("\\", "/"), program: program.trim(), args: [...args], seconds, patterns: [...patterns],
  };
}

function imageTag(value: unknown) {
  if (!line(value) || value.length > 255 || !/^[a-z0-9]+(?:[._/-][a-z0-9]+)*:[\w][\w.-]{0,127}$/.test(value)) {
    throw new TaskboardError("INVALID_INPUT", "Expected a local Rust image name:tag.");
  }
  return value;
}

function readSettings(file: string): Settings {
  if (existsSync(dirname(file))) {
    directory(dirname(file));
  }
  if (!existsSync(file)) {
    return { version: 0, rules: [] };
  }
  const data = readJson(file);
  fields(data, data && typeof data === "object" && Object.hasOwn(data, "rustImage")
    ? "rules version rustImage"
    : data && typeof data === "object" && Object.hasOwn(data, "trustedRustWsl")
      ? "rules version trustedRustWsl" : "rules version");
  const { version, rules } = data;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 || !Array.isArray(rules)) {
    invalid();
  }
  const settings: Settings = { version, rules: rules.map(parseRule) };
  if ("trustedRustWsl" in data) {
    settings.trustedRustWsl = distribution(data.trustedRustWsl);
  }
  if ("rustImage" in data) {
    fields(data.rustImage, "tag id");
    const { tag, id } = data.rustImage;
    if (!line(id) || !/^sha256:[0-9a-f]{64}$/.test(id)) {
      invalid();
    }
    settings.rustImage = { tag: imageTag(tag), id };
  }
  return settings;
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
    if (!settings.version || saved?.identity !== identity || saved.fingerprint !== reviewFingerprint(identity, settings)) {
      throw new TaskboardError("CHECKS_REQUIRED", "Use the desktop profile that saved the project checks. " +
        "Run project-checks with --project and inspect the profile before rebind.");
    }
  }
  return executionSettings(settings);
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

function binding(marker: string) {
  if (!existsSync(marker)) {
    return null;
  }
  const saved = readJson(marker);
  fields(saved, "fingerprint identity");
  if (typeof saved.identity !== "string" || typeof saved.fingerprint !== "string") {
    invalid();
  }
  return { identity: saved.identity, fingerprint: saved.fingerprint };
}

function literalGlobPrefix(folder: string) {
  // matchesGlob accepts single-character classes on both Windows and POSIX.
  return folder.replace(/[[\]*?()#]/g, "[$&]");
}

function relocate(rules: Rule[], request: unknown) {
  fields(request, "from indices to version");
  const { from, to, indices } = request;
  if (!line(from) || !from || !line(to) || !to || to.includes("\\") || from === to || !Array.isArray(indices) ||
      !indices.length || new Set(indices).size !== indices.length ||
      !indices.every(i => Number.isSafeInteger(i) && rules[i]?.cwd === from)) {
    invalid();
  }
  const previous = literalGlobPrefix(from);
  const next = literalGlobPrefix(to);
  return rules.map((rule, i) => {
    if (!indices.includes(i)) {
      return rule;
    }
    const patterns = rule.patterns.map(pattern => {
      // Accept both prefixes generated by earlier moves and manually entered paths.
      const prefix = [previous, from].find(path => pattern === path || pattern.startsWith(path + "/"));
      if (!prefix) {
        return pattern;
      }
      if (/[{}]/.test(to)) {
        throw new TaskboardError("INVALID_INPUT", "Choose a folder without braces or edit the rule patterns manually.");
      }
      const suffix = pattern.slice(prefix.length);
      return to === "." && suffix ? suffix.slice(1) : next + suffix;
    });
    return parseRule({ ...rule, cwd: to, patterns });
  });
}

function diagnostics(project: string, settings: Settings, paths: unknown) {
  if (paths !== undefined && (!Array.isArray(paths) || !paths.every(line))) {
    invalid();
  }
  const missing = settings.rules.flatMap(rule => {
    try {
      validateFolder(project, rule.cwd);
      return [];
    } catch {
      return [{ name: rule.name, cwd: rule.cwd, hint: "Check the folder or preview a move with from, to and indices." }];
    }
  });
  const { rules } = executionSettings(settings);
  const plan = paths === undefined ? undefined : planProjectChecks(rules, paths.map(path => ({ path })));
  return { missing, plan };
}

type Confirmation = (detail: string) => Promise<boolean>;

async function inspectImage(tag: string) {
  return localImageId(await localDocker(), tag);
}

export function projectCheckState(profile: string, project: string) {
  const identity = checkSettingsKey(project);
  const file = join(profile, "project-checks", identity + ".json");
  const marker = join(project, ".tasks", "review-checks.json");
  const current = readSettings(file);
  const saved = binding(marker);
  const fingerprint = reviewFingerprint(identity, current);
  let status = "bound";
  let hint;
  if (!saved) {
    status = current.version ? "unbound" : "unconfigured";
    hint = current.version ? "Verify all rules, then preview rebind." : "Preview a rule or preset.";
  } else if (!current.version) {
    status = "missing-profile";
    hint = "Select the original desktop --profile.";
  } else if (saved.identity !== identity || saved.fingerprint !== fingerprint) {
    status = saved.identity !== identity ? "different-project" : "mismatch";
    hint = "Verify the project, profile and all rules, then preview rebind.";
  }
  const effectiveRustImage = current.trustedRustWsl ? null : current.rustImage ?? { tag: defaultRustImage };
  const state = { effectiveRustImage, project, profile, identity, fingerprint, saved, status, ...current };
  return { state, hint, current };
}

export async function cliProjectChecks(profile: string, project: string, action: string,
  input: Record<string, unknown>, confirm: Confirmation, inspect = inspectImage, checkActive?: () => void,
  verifyOrder?: () => void) {
  const { state, hint, current } = projectCheckState(profile, project);
  const { identity, saved, status, effectiveRustImage } = state;
  if (action === "show") {
    fields(input, Object.hasOwn(input, "paths") ? "paths" : "");
    return { ...state, ...diagnostics(project, current, input.paths), hint };
  }
  if (action !== "preview" && action !== "apply") {
    throw new TaskboardError("INVALID_INPUT", "Use project-checks show, preview or apply.");
  }
  if (saved && !current.version) {
    throw new TaskboardError("CHECKS_REQUIRED", "Select the original desktop --profile.");
  }
  const { token, ...request } = input;
  let edit;
  if (Object.hasOwn(request, "trustedRustWsl")) {
    fields(request, "trustedRustWsl version");
    if (request.version !== current.version || !Number.isSafeInteger(current.version + 1)) {
      throw new TaskboardError("STALE_SNAPSHOT", localization.text("checks.stale"));
    }
    const settings: Settings = { version: current.version + 1, rules: current.rules };
    if (request.trustedRustWsl !== null) {
      settings.trustedRustWsl = distribution(request.trustedRustWsl);
    }
    edit = { settings, changed: [], detail: "" };
  } else if (Object.hasOwn(request, "rustImage")) {
    if (current.trustedRustWsl) {
      throw new TaskboardError("INVALID_INPUT", "Disable trusted Rust before changing the image.");
    }
    fields(request, "rustImage version");
    if (request.version !== current.version || !Number.isSafeInteger(current.version + 1)) {
      throw new TaskboardError("STALE_SNAPSHOT", localization.text("checks.stale"));
    }
    const settings: Settings = { version: current.version + 1, rules: current.rules };
    if (request.rustImage !== null) {
      const tag = imageTag(request.rustImage);
      settings.rustImage = { tag, id: await inspect(tag) };
    }
    edit = { settings, changed: [], detail: "" };
  } else {
    edit = prepare(project, current, request, true);
  }
  const after = edit.settings;
  const local = after.trustedRustWsl && Object.hasOwn(request, "trustedRustWsl")
    ? {
      warning: "Only trust reviewed projects. All task builds and tests run with your account and network access.",
      platforms: await probeRust(after.trustedRustWsl),
    } : undefined;
  const preview = { before: state, after, ...(local && { local }),
    effectiveRustImage: after.trustedRustWsl ? null : after.rustImage ?? { tag: defaultRustImage },
    binding: { identity, fingerprint: reviewFingerprint(identity, after) },
    ...diagnostics(project, after, undefined) };
  const previewToken = (snapshot: typeof preview) => createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  const expected = previewToken(preview);
  if (action === "preview") {
    return { ...preview, token: expected };
  }
  if (token !== expected) {
    throw new TaskboardError("STALE_SNAPSHOT", "Repeat project-checks preview for this project and profile.");
  }
  let detail;
  let target = after.rustImage;
  if (checkActive) {
    if (status !== "bound" && status !== "unconfigured") {
      throw new TaskboardError("STALE_SNAPSHOT", hint ?? localization.text("checks.stale"));
    }
    target ??= { tag: defaultRustImage, id: await inspect(defaultRustImage) };
    detail = JSON.stringify({
      project, profile, before: effectiveRustImage, after: target,
      reset: !after.rustImage, scope: "All tasks in this project (Cargo and rust-architecture)",
    }, null, 2);
    checkActive();
  } else {
    detail = JSON.stringify(preview, null, 2);
  }
  const accepted = await confirm(detail);
  checkActive?.();
  if (!accepted) {
    return null;
  }
  if (target && await inspect(target.tag) !== target.id) {
    throw new TaskboardError("STALE_SNAPSHOT", "Local image ID changed. Repeat preview.");
  }
  checkActive?.();
  // The lock protects settings and the board binding, but folders can change during the dialog.
  if (checkActive && input.token !== previewToken({ ...preview, ...diagnostics(project, after, undefined) })) {
    throw new TaskboardError("STALE_SNAPSHOT", localization.text("checks.stale"));
  }
  if (!existsSync(join(project, ".tasks", "board.json"))) {
    throw new TaskboardError("STALE_SNAPSHOT", localization.text("checks.stale"));
  }
  mkdirSync(profile, { recursive: true });
  return commit(profile, project, identity, current, saved, edit, verifyOrder);
}

// Only the main process supplies the active tab, profile and native confirmation.
export async function projectChecks(profile: string, active: () => string | undefined, project: unknown,
  request: unknown, confirm: Confirmation, inspect = inspectImage) {
  if (request && typeof request === "object" && Object.hasOwn(request, "rustImage")) {
    fields(request, "version rustImage token");
    if (typeof project !== "string" || !project || typeof request.token !== "string") {
      invalid();
    }
    const checkActive = () => {
      const selected = active();
      if (selected === undefined) {
        throw new TaskboardError("WINDOW_CLOSED", "The project window closed.");
      }
      if (selected !== project) {
        throw new TaskboardError("BOARD_CHANGED", "The active board changed.");
      }
    };
    checkActive();
    const result = await cliProjectChecks(profile, project, "apply", request, confirm, inspect, checkActive);
    if (result && "token" in result) {
      invalid();
    }
    return result;
  }
  if (typeof project !== "string" || !project || active() !== project) {
    invalid();
  }
  const identity = checkSettingsKey(project);
  if (request === undefined) {
    return readProjectChecks(profile, project);
  }
  const current = readSettings(join(profile, "project-checks", identity + ".json"));
  const saved = binding(join(project, ".tasks", "review-checks.json"));
  const edit = prepare(project, current, request, false);
  if (edit.sample) {
    return edit.sample;
  }
  if (!await confirm(edit.detail)) {
    return null;
  }
  if (active() !== project) {
    invalid("checks.stale");
  }
  return commit(profile, project, identity, current, saved, edit);
}

function prepare(project: string, current: Settings, request: unknown, cli: boolean) {
  if (!Number.isSafeInteger(current.version + 1)) {
    invalid();
  }
  if (cli && request && typeof request === "object") {
    if (!("version" in request) || request.version !== current.version) {
      throw new TaskboardError("STALE_SNAPSHOT", "Read project-checks show and preview the current version.");
    }
    if ("rebind" in request) {
      fields(request, "rebind version");
      if (request.rebind !== true || !current.version) {
        invalid();
      }
      return { settings: current, changed: current.rules, detail: "" };
    }
    if ("indices" in request) {
      const rules = relocate(current.rules, request);
      const changed = rules.filter((rule, i) => rule !== current.rules[i]);
      for (const rule of changed) {
        validateFolder(project, rule.cwd);
      }
      return { settings: { ...current, version: current.version + 1, rules }, changed, detail: "" };
    }
  }
  let index: number;
  let next: Rule[];
  if (request && typeof request === "object" && Object.hasOwn(request, "preset")) {
    fields(request, cli ? "cwd extra preset version" : "cwd extra preset save version");
    next = presetRules(request.preset, request.cwd, request.extra);
    if (!cli && request.save === false) {
      return { sample: { version: current.version, rules: next }, settings: current, changed: [], detail: "" };
    }
    if (!cli && request.save !== true) {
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
  const rules = current.rules.slice();
  rules.splice(index, 1, ...next);
  return { settings: { ...current, version: version + 1, rules }, changed: next, detail };
}

function commit(profile: string, project: string, identity: string, current: Settings,
  saved: ReturnType<typeof binding>, edit: ReturnType<typeof prepare>, verifyOrder?: () => void) {
  const dir = join(profile, "project-checks");
  const file = join(dir, identity + ".json");
  const board = join(project, ".tasks");
  const marker = join(board, "review-checks.json");
  const { settings } = edit;
  executionSettings(settings);
  directory(dir, true);
  function save() {
    if (checkSettingsKey(project) !== identity || !isDeepStrictEqual(readSettings(file), current) ||
        !isDeepStrictEqual(binding(marker), saved)) {
      throw new TaskboardError("STALE_SNAPSHOT", localization.text("checks.stale"));
    }
    for (const rule of edit.changed) {
      validateFolder(project, rule.cwd);
    }
    if (verifyOrder) {
      directory(board);
      if (!existsSync(join(board, "board.json"))) {
        throw new TaskboardError("STALE_SNAPSHOT", localization.text("checks.stale"));
      }
      verifyOrder();
    }
    const attached = existsSync(join(board, "board.json"));
    if (attached) {
      writeJson(marker, { identity, fingerprint: reviewFingerprint(identity, settings) });
    }
    try {
      if (settings !== current) {
        writeJson(file, settings);
      }
    } catch (error) {
      if (attached) {
        if (saved) {
          writeJson(marker, saved);
        } else {
          removeFile(marker);
        }
      }
      throw error;
    }
    return settings;
  }
  return withLock(dir, () => {
    if (!existsSync(join(board, "board.json"))) {
      return save();
    }
    directory(board);
    return withLock(board, save, 0);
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
