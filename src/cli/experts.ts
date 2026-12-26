import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep, toNamespacedPath } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { boardProjectRulesPrompt } from "./board-agents.ts";
import { isSea } from "node:sea";
import { object, number, strings, text, TaskboardError } from "./model.ts";
import { directory, exists, readJson, writeJson, writeAtomic } from "./storage.ts";
import type { Task, TaskEvent } from "./model.ts";
import type { BoardStore } from "./storage.ts";

export interface ExpertSkill { id: string; name: string; content?: string; library?: string }
export interface Expert {
  version: 1; id: string; name: string; group: string; enabled: boolean; revision: number;
  prompt: string; skills: ExpertSkill[]; requirements: string[]; limitations: string;
}
const identifier = /^[a-z0-9][a-z0-9-]{0,239}$/;
function id(value: unknown) {
  const result = text(value, "expert or skill ID", true);
  if (!identifier.test(result)) throw new TaskboardError("INVALID_INPUT", "Use a lowercase expert ID without paths.");
  return result;
}
export function expertAssets() {
  return isSea() ? join(dirname(process.execPath), "experts") : fileURLToPath(new URL("../experts/", import.meta.url));
}
function expertRoot(store: BoardStore, builtin: boolean) {
  return join(store.location.directory, builtin ? "expert-overrides" : "experts");
}
function expertFolder(store: BoardStore, key: string, builtin: boolean, create = false) {
  const root = expertRoot(store, builtin);
  const path = join(root, key);
  if (create || exists(root)) directory(root, create);
  if (create || exists(path)) directory(path, create);
  return path;
}
function validate(value: unknown): Expert {
  const data = object(value);
  if (data.version !== 1 || typeof data.enabled !== "boolean" || !Array.isArray(data.skills) || data.skills.length > 32)
    throw new TaskboardError("INVALID_INPUT", "Expected an expert v1 package with at most 32 skills.");
  const skills = data.skills.map(value => {
    const skill = object(value);
    if ((typeof skill.content === "string") === (typeof skill.library === "string"))
      throw new TaskboardError("INVALID_INPUT", "Each skill needs content or a bundled library reference.");
    return { id: id(skill.id), name: text(skill.name, "skill name", true),
      ...(skill.library ? { library: id(skill.library) } : { content: text(skill.content, "skill content", true) }) };
  });
  if (new Set(skills.map(s => s.id)).size !== skills.length) throw new TaskboardError("INVALID_INPUT", "Skill IDs must be unique.");
  const result: Expert = { version: 1, id: id(data.id), name: text(data.name, "expert name", true),
    group: text(data.group, "group", true), enabled: data.enabled, revision: number(data.revision, "revision"),
    prompt: text(data.prompt, "system prompt", true), skills,
    requirements: strings(data.requirements ?? [], "requirements"), limitations: text(data.limitations ?? "", "limitations") };
  if (Buffer.byteLength(JSON.stringify(result)) > 512_000) throw new TaskboardError("INVALID_INPUT", "Expert package exceeds 512 KB.");
  return result;
}
function builtinIds() {
  return new Set(readJson(join(expertAssets(), "catalog.json")) as string[]);
}

function usesBuiltinStorage(store: BoardStore, key: string, builtins = builtinIds()) {
  // A newer catalogue can claim an ID that is already assigned on this board.
  return builtins.has(key) && !exists(join(expertRoot(store, false), key, "expert.json"));
}
type BuiltinManifest = Omit<Expert, "prompt" | "skills"> & { skills: (ExpertSkill & { file?: string })[] };
function builtinManifest(key: string) {
  return readJson(join(expertAssets(), "builtin", key, "expert.json")) as BuiltinManifest;
}
function builtinPackage(key: string) {
  const path = join(expertAssets(), "builtin", key);
  const manifest = builtinManifest(key);
  const files = new Map<string, string>();
  const skills = manifest.skills.map(skill => {
    if (!skill.file) return skill;
    const file = join(path, skill.file);
    files.set(skill.id, file);
    try {
      return { ...skill, content: readFileSync(file, "utf8") };
    } catch (cause) {
      throw skillLoadError(key, skill.id, cause);
    }
  });
  const expert = validate({ ...manifest, prompt: readFileSync(join(path, "system.md"), "utf8"), skills });
  return { expert, files };
}

type LibraryEntry = { repo: string; path: string; commit?: string; url?: string };
function skillLibrary() {
  return readJson(join(expertAssets(), "library.json")) as Record<string, LibraryEntry>;
}
function repositoryName({ repo }: LibraryEntry) {
  return repo.toLowerCase().replaceAll("/", "--");
}

function readProfile(path: string, key: string) {
  const expert = validate(readJson(path));
  if (expert.id !== key) {
    throw new TaskboardError("CORRUPT_STORAGE", "Expert ID differs from its directory.");
  }
  return expert;
}

function migrationProfile(path: string, key: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
  try {
    return readProfile(path, key);
  } catch (error) {
    if (!(error instanceof TaskboardError)) throw error;
  }
}

function removeMatchingFile(path: string, expected: Buffer) {
  const entry = lstatSync(toNamespacedPath(path), { throwIfNoEntry: false });
  if (entry?.isFile() && entry.size === expected.length && readFileSync(toNamespacedPath(path)).equals(expected)) {
    unlinkSync(toNamespacedPath(path));
  }
}

// SHA-256 of expert.json written by ensureExperts at 2e66af1b, with LF and
// CRLF source checkouts respectively. The JSON writer itself always used LF.
const previousBuiltinProfiles = new Map([
  ["appsec-engineer", [
    "63eb43938bb6517296b562bb9b934db32335674d728fc168927f4d5327e12cd7",
    "c6c72ac90ae941bc97d8e802d8304e3ff6d1ef5551631eb795c1dc9f85cddff2",
  ]],
  ["incident-responder", [
    "4b795ac60d948bb825f98d1544cc29388f3c3917edf7eb83d22edb2068ea73f0",
    "a3eb2bf35eea21e9ba7f461002ea552546e7be199eda28a6098a794cae24396e",
  ]],
  ["soc-analyst", [
    "549a8ec094a692cb4d3c235737523c0ca1f9de49b601a99b8372fa6dea122b9a",
    "94dd28e2e111624224f506ebb824b17455c4e3a7f4403da645cb80c4f00bd99d",
  ]],
  ["supply-chain-security", [
    "060470aec81778f1b51fb5eb59da725782fa0a0d1ad49bd49c4dbda6cd766099",
    "fa12febd9ba3b0f3436aa6db71da561d45d81c370b5b228ca601726e7da55aff",
  ]],
]);

// Stock desktop profiles copied before adding the hidden-check skills.
// As above, the two digests cover LF and CRLF source checkouts.
const previousDesktopProfiles = new Map([
  ["cross-desktop-developer", [
    "2887843316987e3807b1aa3389c7e1f65f767884ee67939e5f6b46b3873d276a",
    "88b6b1ed228fcd923c78e3597108fde866bcdd2ae360783ffaf15502d980fb4c",
  ]],
  ["desktop-qa", [
    "ad28cd4e7395e31b58b397ffc2d85330d52ca11d09116d7ed81deaf73a814ddf",
    "ef795d3ead929939972e974c8002bfd570a8a19e80e14a1b1a99334f1ac8c3a8",
  ]],
]);

function removePreviousBuiltinProfile(path: string, known: string[] | undefined) {
  const file = toNamespacedPath(path);
  if (!known || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
  const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
  if (known.includes(digest)) unlinkSync(file);
}

const newSecurityExpertIds = new Set(["cloud-security-engineer", "iam-specialist"]);

function removeMatchingTree(path: string, source: string) {
  const entry = lstatSync(toNamespacedPath(path), { throwIfNoEntry: false });
  if (!entry) return;
  const shipped = lstatSync(toNamespacedPath(source), { throwIfNoEntry: false });
  if (!shipped) return;
  if (entry.isFile() && shipped.isFile() && entry.size === shipped.size) {
    removeMatchingFile(path, readFileSync(toNamespacedPath(source)));
  } else if (entry.isDirectory() && shipped.isDirectory()) {
    for (const name of readdirSync(toNamespacedPath(source))) {
      removeMatchingTree(join(path, name), join(source, name));
    }
    removeEmptyDirectory(path);
  }
}

function removeEmptyDirectory(path: string) {
  if (readdirSync(toNamespacedPath(path)).length === 0) rmdirSync(toNamespacedPath(path));
}

function pruneLegacySkills(expertPath: string, profiles: Expert[], packages: Map<string, LibraryEntry>) {
  const path = join(expertPath, "skills");
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
  const cache = join(path, ".library");
  if (lstatSync(cache, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(toNamespacedPath(cache), { withFileTypes: true })) {
      const source = packages.get(entry.name);
      if (!entry.isDirectory() || !source?.commit) continue;
      const legacy = join(cache, entry.name);
      removeMatchingFile(join(legacy, ".ready"), Buffer.from(source.commit));
      removeMatchingTree(legacy, join(expertAssets(), "library", repositoryName(source)));
    }
    removeEmptyDirectory(cache);
  }
  for (const profile of profiles) {
    for (const skill of profile.skills) {
      if (skill.content === undefined) continue;
      const folder = join(path, skill.id);
      if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) continue;
      removeMatchingFile(join(folder, "SKILL.md"), Buffer.from(skill.content + "\n"));
      removeEmptyDirectory(folder);
    }
  }
  removeEmptyDirectory(path);
}

// Called under the board lock. Each move is atomic and the marker is written
// last, so an interrupted migration can resume without overwriting saved data.
export function migrateExperts(store: BoardStore) {
  const root = expertRoot(store, false);
  const marker = join(store.location.directory, "expert-storage-v1");
  if (!exists(marker) && exists(root)) {
    migrateLegacyExperts(store, root);
    writeAtomic(marker, "1\n");
  }
  if (!exists(expertRoot(store, true))) return;
  // v1 compared against the current checkout, so it could preserve a stock
  // profile as an override when the copied profile used other line endings.
  migrateBuiltinOverrides(store, 2, previousBuiltinProfiles);
  migrateBuiltinOverrides(store, 3, previousDesktopProfiles);
}

function migrateBuiltinOverrides(store: BoardStore, version: number, profiles: Map<string, string[]>) {
  const marker = join(store.location.directory, "expert-storage-v" + version);
  if (exists(marker)) return;
  for (const [key, digests] of profiles) {
    removePreviousBuiltinProfile(join(expertFolder(store, key, true), "expert.json"), digests);
  }
  writeAtomic(marker, version + "\n");
}

function migrateLegacyExperts(store: BoardStore, root: string) {
  directory(root);
  const builtins = builtinIds();
  const packages = new Map(Object.values(skillLibrary()).filter(source => source.commit)
    .map(source => [repositoryName(source) + "-" + source.commit, source]));
  let backup: string | undefined;
  function preserve(path: string, key: string, name?: string) {
    if (!backup) {
      const recovery = join(store.location.directory, "expert-recovery");
      directory(recovery, true);
      backup = mkdtempSync(join(recovery, "legacy-"));
    }
    const target = join(backup, key);
    if (name !== undefined) directory(target, true);
    renameSync(toNamespacedPath(path), toNamespacedPath(name === undefined ? target : join(target, name)));
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const key = entry.name;
    const path = join(root, key);
    const profile = join(path, "expert.json");
    if (!entry.isDirectory() || !identifier.test(key)) {
      preserve(path, key);
      continue;
    }
    const expert = migrationProfile(profile, key);
    // Before v1 the same directory held stock copies and custom profiles.
    // These two IDs did not exist among the stock copies written then.
    const builtin = builtins.has(key) && !newSecurityExpertIds.has(key);
    const shipped = builtin ? builtinPackage(key).expert : undefined;
    pruneLegacySkills(path, [expert, shipped].filter(profile => profile !== undefined), packages);
    if (shipped) {
      removeMatchingFile(profile, Buffer.from(JSON.stringify(shipped, null, 2) + "\n"));
      removePreviousBuiltinProfile(profile, previousBuiltinProfiles.get(key) ?? previousDesktopProfiles.get(key));
      if (expert && exists(profile)) {
        const override = join(expertFolder(store, key, true, true), "expert.json");
        if (!exists(override)) renameSync(toNamespacedPath(profile), toNamespacedPath(override));
      }
    }
    if (expert && !builtin) {
      for (const name of readdirSync(path)) {
        if (name !== "expert.json") preserve(join(path, name), key, name);
      }
    } else if (readdirSync(path).length) {
      preserve(path, key);
    } else {
      rmdirSync(path);
    }
  }
}
// Only resolve known editorial procedures, never a path supplied by project text.
export function projectEditingSkills(store: BoardStore, task?: Pick<Task, "title" | "description">, assigned: string[] = []) {
  const rules = boardProjectRulesPrompt(store.location.root);
  const selected = new Set<string>();
  for (const line of rules.split(/\r?\n/)) {
    if (!/(?:с использованием навыка|обязательные навыки|обязательно используй|^required skills:)/iu.test(line)) {
      continue;
    }
    const names = line.match(/(?<![\w-])humanizer(?:-ru)?(?![\w-])/g) ?? [];
    const writing = /документ|карточки заданий/iu.test(line);
    if (task && writing && !names.some(name => assigned.includes(name)) &&
        !/документ|карточк[аиу] задан|\.md\b|\bdocs?\b|readme/iu.test(task.title + "\n" + task.description)) {
      continue;
    }
    for (const name of names) {
      selected.add(name);
    }
  }
  return [...selected];
}

function installedProcedures(requested?: string) {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  const found = new Map<string, string>();
  let failure: unknown;
  function folders(root: string) {
    try {
      if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
        return [];
      }
      return readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort();
    } catch (error) {
      failure ??= error;
      return [];
    }
  }
  function collect(root: string) {
    if (requested && found.has(requested)) {
      return;
    }
    for (const name of folders(root)) {
      if (!identifier.test(name) || (requested && requested !== name) || found.has(name)) {
        continue;
      }
      const folder = join(root, name);
      try {
        const file = lstatSync(join(folder, "SKILL.md"), { throwIfNoEntry: false });
        if (file?.isFile()) {
          found.set(name, folder);
        } else if (file && requested) {
          failure ??= new Error("Expected a regular SKILL.md file.");
        }
      } catch (error) {
        failure ??= error;
      }
    }
  }

  const local = join(home, "skills");
  collect(local);
  collect(join(local, ".system"));
  const cache = join(home, "plugins", "cache");
  for (const source of folders(cache)) {
    for (const plugin of folders(join(cache, source))) {
      if (requested && found.has(requested)) {
        return found;
      }
      const root = join(cache, source, plugin);
      const versions = folders(root).sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
      for (const version of versions) {
        collect(join(root, version, "skills"));
      }
    }
  }
  if (requested && !found.has(requested) && failure) {
    throw new TaskboardError("SKILL_UNAVAILABLE", requested + ": " + String(failure));
  }
  return found;
}

function availableSkills(skills: ExpertSkill[], names: string[]): ExpertSkill[] {
  return [...skills, ...names.filter(id => !skills.some(skill => skill.id === id)).map(id => ({ id, name: id }))];
}

export function listExperts(store: BoardStore, query = "", catalogOnly = false) {
  migrateExperts(store);
  const builtins = builtinIds();
  const root = expertRoot(store, false);
  const custom = exists(root) ? readdirSync(root).filter(key => identifier.test(key)) : [];
  const names = catalogOnly ? [] : [...installedProcedures().keys()];
  const needle = query.toLocaleLowerCase();
  return [...new Set([...builtins, ...custom])].sort().flatMap(key => {
    const builtin = usesBuiltinStorage(store, key, builtins);
    const expert = storedProfile(store, key, builtin) ?? (builtin ? builtinManifest(key) : undefined);
    if (!expert) return [];
    return (expert.id + " " + expert.name + " " + expert.group).toLocaleLowerCase().includes(needle)
      ? [{ id: expert.id, name: expert.name, group: expert.group, enabled: expert.enabled, revision: expert.revision,
        skills: availableSkills(expert.skills, names).map(({ id, name, library }) => ({ id, name, ...(library ? { library } : {}) })) }] : [];
  });
}
function storedProfile(store: BoardStore, key: string, builtin: boolean) {
  const path = join(expertFolder(store, key, builtin), "expert.json");
  if (exists(path)) return readProfile(path, key);
}
function storedExpert(store: BoardStore, key: string, builtin: boolean) {
  return storedProfile(store, key, builtin) ?? (builtin ? builtinPackage(key).expert : undefined);
}
export function readExpert(store: BoardStore, key: string, enabled = true): Expert {
  key = id(key);
  migrateExperts(store);
  const expert = storedExpert(store, key, usesBuiltinStorage(store, key));
  if (!expert) throw new TaskboardError("EXPERT_NOT_FOUND", "Unknown expert: " + key);
  if (enabled && !expert.enabled) throw new TaskboardError("EXPERT_DISABLED", "Expert is disabled: " + key);
  return expert;
}
export function saveExpert(store: BoardStore, input: Record<string, unknown>) {
  const expert = validate({ ...input, version: 1, revision: input.revision ?? 1 });
  migrateExperts(store);
  const builtin = usesBuiltinStorage(store, expert.id);
  const previous = storedExpert(store, expert.id, builtin);
  if (previous) {
    if (input.revision !== previous.revision) throw new TaskboardError("REVISION_CONFLICT", "The expert changed. Reload it.");
    expert.revision = previous.revision + 1;
  } else if (input.revision !== undefined) throw new TaskboardError("REVISION_CONFLICT", "The expert no longer exists.");
  const library = skillLibrary();
  for (const skill of expert.skills) if (skill.library && !Object.hasOwn(library, skill.library))
    throw new TaskboardError("INVALID_INPUT", "Unknown bundled skill: " + skill.library);
  // The board lock covers both writes. Publish the version first so a failed
  // index write cannot leave a changed profile behind an old version.
  store.index.expertCatalogVersion = randomUUID();
  store.saveIndex();
  writeJson(join(expertFolder(store, expert.id, builtin, true), "expert.json"), expert);
  return expert;
}
function inlineSkillPath(store: BoardStore, expertId: string, skill: ExpertSkill) {
  const builtin = usesBuiltinStorage(store, expertId);
  if (builtin) {
    const shipped = builtinPackage(expertId);
    const file = shipped.files.get(skill.id);
    if (file && shipped.expert.skills.some(item => item.id === skill.id && item.content === skill.content)) {
      return dirname(file);
    }
  }
  const skills = join(expertFolder(store, expertId, builtin, true), "skills");
  directory(skills, true);
  const path = join(skills, skill.id);
  directory(path, true);
  writeAtomic(join(path, "SKILL.md"), skill.content! + "\n");
  return path;
}
export function expertSkill(store: BoardStore, expertId: string, skillId: string) {
  return readSkill(store, readExpert(store, expertId), skillId);
}

export function assignedExpertSkills(store: BoardStore, expert: Expert, assigned: string[] = []) {
  const ids = new Set<string>();
  if (expert.skills.some(skill => skill.id === "workflow")) ids.add("workflow");
  for (const skillId of assigned) ids.add(skillId);
  return [...ids].map(skillId => {
    try {
      return readSkill(store, expert, skillId);
    } catch (cause) {
      throw skillLoadError(expert.id, skillId, cause);
    }
  });
}

function skillLoadError(expertId: string, skillId: string, cause: unknown) {
  const code = cause instanceof TaskboardError ? cause.code : "SKILL_UNAVAILABLE";
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new TaskboardError(code, "Could not load " + expertId + "/" + skillId + ": " + reason,
    cause instanceof TaskboardError ? cause.details : undefined);
}

export function expertSkillReadEvent(skill: ReturnType<typeof expertSkill>, actor: "agent" | "reviewer",
  source: "plan" | "tool"): TaskEvent {
  const { expertId, skillId, name } = skill;
  return { at: new Date().toISOString(), action: "expert-skill", actor, expertSkill: { expertId, skillId, name, source } };
}

function readSkill(store: BoardStore, expert: Expert, skillId: string) {
  skillId = id(skillId);
  const skill = expert.skills.find(item => item.id === skillId);
  const library = skill && !skill.library ? undefined : skillLibrary();
  const libraryId = skill?.library ?? skillId;
  const source = library && Object.hasOwn(library, libraryId) ? library[libraryId] : undefined;
  if (skill?.library && !source) {
    throw new TaskboardError("SKILL_NOT_FOUND", "Bundled skill is unavailable.");
  }
  let path: string;
  let sourceUrl: string | undefined;
  let pluginRoot: string | undefined;
  if (source) {
    const repository = join(expertAssets(), "library", repositoryName(source));
    const sourcePath = join(repository, dirname(source.path));
    const child = relative(realpathSync(repository), realpathSync(sourcePath));
    if (child.startsWith(".." + sep) || child === ".." || resolve(repository, child) !== realpathSync(sourcePath))
      throw new TaskboardError("INVALID_STORAGE_PATH", "Skill escapes its package.");
    path = sourcePath;
    sourceUrl = source.url;
    const skillsRoot = source.path.indexOf("/skills/");
    if (skillsRoot >= 0) pluginRoot = join(repository, source.path.slice(0, skillsRoot));
  } else if (skill) {
    path = inlineSkillPath(store, expert.id, skill);
  } else {
    const folder = installedProcedures(skillId).get(skillId);
    if (!folder) {
      throw new TaskboardError("SKILL_NOT_FOUND", skillId + ": no SKILL.md in the expert package, bundled library, local skills or plugin cache.");
    }
    path = folder;
  }
  let content: string;
  try {
    content = readFileSync(join(path, "SKILL.md"), "utf8");
  } catch (error) {
    throw new TaskboardError("SKILL_UNAVAILABLE", skillId + ": " + String(error));
  }
  if (!content.trim()) {
    throw new TaskboardError("SKILL_UNAVAILABLE", skillId + ": empty SKILL.md.");
  }
  if (sourceUrl) {
    content = content.replaceAll("{baseDir}", path.replaceAll("\\", "/")).replaceAll("%7BbaseDir%7D", path.replaceAll("\\", "/"));
    if (pluginRoot) content = content.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot.replaceAll("\\", "/"));
    // References to other upstream modules remain source links, not missing local files.
    content = content.replace(/\]\(([^\s)]+)\)/g, (match, target: string) => {
      if (/^[a-z][a-z0-9+.-]*:|^#|^\//i.test(target)) return match;
      const local = target.split("#")[0];
      return exists(resolve(path, decodeURIComponent(local))) ? match : "](" + new URL(target, sourceUrl).href + ")";
    });
  }
  return { expertId: expert.id, expertRevision: expert.revision, skillId, name: skill?.name ?? skillId, directory: path, sourceUrl,
    content: "Board skill context: board instructions and lifecycle take precedence. Upstream provider plugins, slash commands, hooks and external integrations are not installed. Use only the tools available in this task.\n\n" + content };
}
export function expertContext(store: BoardStore, keys: string[], includeLibrary = false) {
  if (!keys.length || keys.length > 6) throw new TaskboardError("INVALID_INPUT", "Choose between one and six specializations for this phase.");
  const installedSkills = [...installedProcedures().keys()];
  const librarySkills = includeLibrary ? Object.keys(skillLibrary()) : undefined;
  return keys.map(key => {
    const expert = readExpert(store, key);
    return {
      ...expert,
      ...(installedSkills.length ? { installedSkills } : {}),
      ...(librarySkills ? { librarySkills } : {}),
    };
  });
}
