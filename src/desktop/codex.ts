import { execFile, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Task } from "../cli/model.ts";
import { taskIdPattern } from "../cli/model.ts";
import { directory, readJson, writeJson } from "../cli/storage.ts";
import { callCli, cliFailure } from "./cli.ts";
import { snapshotEndpoint } from "./cli-snapshot.ts";
import { executorPreload } from "./cli-preflight.ts";
import { codexRpc } from "./codex-rpc.ts";
import { projectIdentity } from "./project-tabs.ts";

const run = promisify(execFile);

interface Launch {
  path: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

interface Client extends Launch {
  version: string;
  windowsSandbox?: WindowsSandbox;
}

type WindowsSandbox = "mxc" | "elevated";
export type CodexAuthMode = "profile" | "api";
type CodexAccount = "chatgpt" | "apiKey" | "signedOut" | "unknown";
type CodexAuthResult = "verified" | "applied" | "savedApplied" | "invalidFormat" | "invalidKey" | "network" | "apiError" |
  "storageError" | "noKey" | "unavailable";

export interface CodexStatus {
  state: "unavailable" | "ready" | "error";
  selectedPath?: string;
  clientPath?: string;
  clientVersion?: string;
  windowsSandbox?: WindowsSandbox;
  authMode?: CodexAuthMode;
  account?: CodexAccount;
  error?: string;
}

function pathEntries(): string[] {
  return (process.env.PATH ?? "").split(delimiter).map(path => path.replace(/^"(.*)"$/, "$1"))
    .filter(isAbsolute);
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); }
  catch { return false; }
}

function preferences(directory: string) {
  const path = join(directory, "codex.json");
  const value = existsSync(path)
    ? readJson(path) as { executable?: unknown; windowsSandbox?: unknown; authMode?: unknown }
    : undefined;
  const executable = typeof value?.executable === "string" && isAbsolute(value.executable) ? value.executable : undefined;
  const windowsSandbox: WindowsSandbox = value?.windowsSandbox === "elevated" ? "elevated" : "mxc";
  return { executable, windowsSandbox: process.platform === "win32" ? windowsSandbox : undefined,
    authMode: value?.authMode === "api" ? "api" as const : "profile" as const };
}

export function executorFullAccess(dataDirectory: string, project: string, task: Pick<Task, "id" | "createdAt">, enabled?: boolean): boolean {
  return fullAccessSetting(dataDirectory, "executor-full-access.json", JSON.stringify([projectIdentity(project), task.id, task.createdAt]), enabled);
}

export type ManagerAccess = "ask" | "auto" | "full";

export function isManagerAccess(value: unknown): value is ManagerAccess {
  return value === "ask" || value === "auto" || value === "full";
}

export function managerAccess(dataDirectory: string, project: string, mode?: ManagerAccess): ManagerAccess {
  const file = join(dataDirectory, "manager-access.json");
  const legacy = join(dataDirectory, "manager-full-access.json");
  let selected: Map<string, ManagerAccess>;
  if (existsSync(file)) {
    const value = readJson(file);
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.values(value).every(isManagerAccess)) {
      throw new Error("Invalid manager access settings.");
    }
    selected = new Map(Object.entries(value));
  } else {
    const value = existsSync(legacy) ? readJson(legacy) : [];
    if (!Array.isArray(value) || value.some(entry => typeof entry !== "string")) {
      throw new Error("Invalid manager access settings.");
    }
    selected = new Map(value.map(key => [key, "full"]));
  }
  const key = projectIdentity(project);
  const current = selected.get(key) ?? "auto";
  if (mode === undefined || mode === current) return current;
  if (mode === "auto") selected.delete(key);
  else selected.set(key, mode);
  directory(dataDirectory, true);
  writeJson(file, Object.fromEntries(selected));
  return mode;
}

function fullAccessSetting(dataDirectory: string, filename: string, key: string, enabled?: boolean): boolean {
  const file = join(dataDirectory, filename);
  const value = existsSync(file) ? readJson(file) : [];
  if (!Array.isArray(value) || value.some(entry => typeof entry !== "string")) {
    throw new Error("Invalid access settings in " + filename + ".");
  }
  const selected = new Set<string>(value);
  if (enabled === undefined || enabled === selected.has(key)) return selected.has(key);
  if (enabled) selected.add(key);
  else selected.delete(key);
  directory(dataDirectory, true);
  writeJson(file, [...selected]);
  return enabled;
}

export async function setTaskExecutorAccess(dataDirectory: string, project: string, args: unknown, signal?: AbortSignal) {
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some(key => !["id", "revision", "fullAccess"].includes(key))) {
    return cliFailure("INVALID_INPUT", "Use id, revision and fullAccess.");
  }
  const { id, revision, fullAccess } = args as Record<string, unknown>;
  if (typeof id !== "string" || !taskIdPattern.test(id) || typeof revision !== "number" ||
      !Number.isSafeInteger(revision) || revision < 1 || typeof fullAccess !== "boolean") {
    return cliFailure("INVALID_INPUT", "Choose a task, its current revision and an executor access mode.");
  }
  const current = await callCli<Task>(project, ["show", id, "--compact"]);
  if (!current.ok) return current;
  if (current.data.revision !== revision) return cliFailure("REVISION_CONFLICT", "Read the current revision before changing access.");
  if (["done", "cancelled"].includes(current.data.status)) return cliFailure("INVALID_TRANSITION", "Choose an open task.");
  signal?.throwIfAborted();
  executorFullAccess(dataDirectory, project, current.data, fullAccess);
  return { ok: true as const, data: { id, revision, fullAccess, appliesOn: "next-run" } };
}

export function setCodexExecutable(dataDirectory: string, path?: string): void {
  if (path && (!isAbsolute(path) || !isFile(path) || (process.platform === "win32" && !/\.exe$/i.test(path)))) {
    throw new Error("Select the Codex executable.");
  }
  directory(dataDirectory, true);
  writeJson(join(dataDirectory, "codex.json"), { ...preferences(dataDirectory), executable: path });
  configuredClients.delete(dataDirectory);
}

export function setCodexWindowsSandbox(dataDirectory: string, value: unknown): void {
  if (process.platform !== "win32" || (value !== "mxc" && value !== "elevated")) {
    throw new Error("Select MXC or Elevated for the Windows sandbox.");
  }
  directory(dataDirectory, true);
  writeJson(join(dataDirectory, "codex.json"), { ...preferences(dataDirectory), windowsSandbox: value });
  configuredClients.delete(dataDirectory);
}

function desktopPackage(path: string) {
  if (process.platform !== "win32") return;
  return /^([a-z]):\\Program Files\\WindowsApps\\OpenAI\.Codex_(\d+\.\d+\.\d+\.\d+)_(x64|arm64)__2p2nqsd0c76g0\\app\\resources\\codex\.exe$/i.exec(path);
}

export function codexPackageUnavailable(dataDirectory: string) {
  const { executable } = preferences(dataDirectory);
  return Boolean(executable && desktopPackage(executable) && !isFile(executable));
}

async function windowsDesktopClients(): Promise<Launch[]> {
  try {
    const shell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const { stdout } = await run(shell, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); " +
      "Get-AppxPackage -Name OpenAI.Codex | Where-Object { " +
      "$_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' -and $_.SignatureKind -eq 'Store' " +
      "-and $_.Status -eq 'Ok' } | ForEach-Object { $_.InstallLocation }",
    ], { encoding: "utf8", timeout: 5000, windowsHide: true });
    return stdout.split(/\r?\n/).map(line => line.trim()).filter(isAbsolute)
      .map(path => ({ path: join(path, "app", "resources", "codex.exe"), args: [] }));
  } catch {
    return [];
  }
}

function windowsNpmClient(root: string): Launch[] {
  const packageRoot = join(root, "node_modules", "@openai", "codex");
  const entry = join(packageRoot, "bin", "codex.js");
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const triple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  let vendor = join(packageRoot, "vendor");
  try {
    const manifest = createRequire(entry).resolve("@openai/codex-win32-" + arch + "/package.json");
    vendor = join(dirname(manifest), "vendor");
  } catch {
    // Older npm releases shipped their native binaries in the main package.
  }
  // The npm shim spawns a console executable without windowsHide.
  const path = join(vendor, triple, "bin", "codex.exe");
  return isFile(path) ? [{
    path, args: [], env: { ...process.env, CODEX_MANAGED_BY_NPM: "1", CODEX_MANAGED_PACKAGE_ROOT: packageRoot },
  }] : [];
}

function candidates(): Launch[] {
  const path = pathEntries();
  if (process.platform === "win32") {
    return [
      ...path.map(root => ({ path: join(root, "codex.exe"), args: [] })),
      ...path.filter(root => isFile(join(root, "codex.cmd"))).flatMap(windowsNpmClient),
    ];
  }
  const home = homedir();
  const dirs = [...path, join(home, ".local", "bin"), join(home, ".cargo", "bin"), "/usr/local/bin"];
  const found: Launch[] = dirs.map(root => ({ path: join(root, "codex"), args: [] }));
  if (process.platform === "darwin") {
    found.push({ path: "/opt/homebrew/bin/codex", args: [] });
    for (const applications of ["/Applications", join(home, "Applications")]) {
      for (const name of ["Codex.app", "ChatGPT.app"]) {
        found.push({ path: join(applications, name, "Contents", "Resources", "codex"), args: [] });
      }
    }
  }
  return found;
}

async function invoke(client: Launch, args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await run(client.path, [...client.args, ...args], {
      cwd, env: client.env, encoding: "utf8", timeout: 20000,
      maxBuffer: 2 * 1024 * 1024, windowsHide: true,
    });
    return stdout;
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(failure.stderr?.trim().slice(0, 1500) || failure.message);
  }
}

async function findClient(dataDirectory: string, selectedPath?: string, windowsSandbox?: WindowsSandbox): Promise<Client | undefined> {
  const probe = async (choices: Launch[]) => {
    const checked = new Set<string>();
    for (const choice of choices) {
      const key = choice.path + "\0" + choice.args.join("\0");
      if (checked.has(key) || !isFile(choice.path)) continue;
      checked.add(key);
      try {
        const version = /^codex-cli (\S+)/m.exec(await invoke(choice, ["--version"], dataDirectory))?.[1];
        if (!version) continue;
        await invoke(choice, ["app-server", "--help"], dataDirectory);
        return { ...choice, version, windowsSandbox };
      } catch {
        // A stale wrapper or old binary should not hide a working installation.
      }
    }
    return undefined;
  };
  if (selectedPath) {
    const previous = desktopPackage(selectedPath);
    if (!previous || isFile(selectedPath)) {
      return probe([{ path: selectedPath, args: [] }]);
    }
    const replacements = (await windowsDesktopClients()).filter(choice => {
      const current = desktopPackage(choice.path);
      return current && current[1].toLowerCase() === previous[1].toLowerCase() &&
        current[3].toLowerCase() === previous[3].toLowerCase() &&
        current[2].localeCompare(previous[2], "en", { numeric: true }) > 0;
    });
    const client = await probe(replacements);
    if (!client || preferences(dataDirectory).executable !== selectedPath) return;
    setCodexExecutable(dataDirectory, client.path);
    return client;
  }
  return await probe(candidates()) ?? (process.platform === "win32" ? await probe(await windowsDesktopClients()) : undefined);
}

const configuredClients = new Map<string, { selected?: string; windowsSandbox?: WindowsSandbox; expires: number; client: Promise<Client | undefined> }>();

function detectedCodex(dataDirectory: string): Promise<Client | undefined> {
  const { executable: selected, windowsSandbox } = preferences(dataDirectory);
  const cached = configuredClients.get(dataDirectory);
  if (cached && cached.selected === selected && cached.windowsSandbox === windowsSandbox && cached.expires > Date.now()) {
    return cached.client.then(client => {
      if (!client || isFile(client.path)) return client;
      if (configuredClients.get(dataDirectory) === cached) {
        configuredClients.delete(dataDirectory);
      }
      return detectedCodex(dataDirectory);
    });
  }
  const client = findClient(dataDirectory, selected, windowsSandbox);
  const entry = { selected, windowsSandbox, expires: Date.now() + 60_000, client };
  configuredClients.set(dataDirectory, entry);
  const forget = () => { if (configuredClients.get(dataDirectory) === entry) configuredClients.delete(dataDirectory); };
  void client.then(found => { if (!found) forget(); }, forget);
  return client;
}

function withAuthMode(client: Client, dataDirectory: string, mode: CodexAuthMode): Client {
  if (mode === "profile") return client;
  const home = join(dataDirectory, "codex-api");
  directory(home, true);
  const env = { ...(client.env ?? process.env) };
  for (const name of Object.keys(env)) {
    if (/^(CODEX_HOME|OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN)$/i.test(name)) delete env[name];
  }
  env.CODEX_HOME = home;
  return { ...client, env, args: [...client.args, "-c", 'cli_auth_credentials_store="keyring"', "-c", 'forced_login_method="api"'] };
}

export function codexAuthMode(dataDirectory: string): CodexAuthMode {
  return preferences(dataDirectory).authMode;
}

export async function configuredCodex(dataDirectory: string) {
  const mode = codexAuthMode(dataDirectory);
  const client = await detectedCodex(dataDirectory);
  return client && withAuthMode(client, dataDirectory, mode);
}

export async function codexSupportsResetCredit(client: Client): Promise<boolean> {
  const folder = await mkdtemp(join(tmpdir(), "codex-reset-schema-"));
  try {
    await run(client.path, [...client.args, "app-server", "generate-json-schema", "--out", folder], {
      env: client.env, windowsHide: true, timeout: 10_000,
    });
    const schema = JSON.parse(await readFile(join(folder, "ClientRequest.json"), "utf8")) as {
      oneOf?: { properties?: { method?: { enum?: string[] } } }[];
    };
    return schema.oneOf?.some(request =>
      request.properties?.method?.enum?.includes("account/rateLimitResetCredit/consume")) ?? false;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export async function withAccountServer<T>(client: Client, action: (rpc: ReturnType<typeof codexRpc>) => Promise<T>): Promise<T> {
  const child = spawn(client.path, [...client.args, "app-server"], {
    env: client.env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<void>(resolve => child.once("close", resolve));
  const rpc = codexRpc(child, () => {});
  const timeout = setTimeout(() => rpc.fail(new Error("Codex account request timed out.")), 10_000);
  try {
    await rpc.request("initialize", { clientInfo: { name: "ai_taskboard", version: "0.1.0" } });
    rpc.send({ method: "initialized" });
    return await action(rpc);
  } finally {
    clearTimeout(timeout);
    rpc.close();
    child.stdin.end();
    child.kill();
    await closed;
  }
}

async function readAccount(rpc: ReturnType<typeof codexRpc>): Promise<CodexAccount> {
  const { account, requiresOpenaiAuth } = await rpc.request<{
    account: { type: string } | null;
    requiresOpenaiAuth: boolean;
  }>("account/read", {});
  if (account?.type === "apiKey" || account?.type === "chatgpt") return account.type;
  return account === null && requiresOpenaiAuth ? "signedOut" : "unknown";
}

export async function setCodexAuth(dataDirectory: string, mode: CodexAuthMode, key: string): Promise<CodexAuthResult> {
  if (mode === "api" && key !== "") {
    if (key.length < 4 || key.length > 512 || !key.startsWith("sk-") || /[^A-Za-z0-9_-]/.test(key)) {
      return "invalidFormat";
    }
    try {
      const response = await fetch("https://api.openai.com/v1/models", {
        headers: { Authorization: "Bearer " + key },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      if (response.status === 401) return "invalidKey";
      if (!response.ok) return "apiError";
    } catch {
      return "network";
    }
  }
  const client = await detectedCodex(dataDirectory);
  if (!client) return "unavailable";
  try {
    if (mode === "api") {
      const apiClient = withAuthMode(client, dataDirectory, mode);
      if (key) {
        await withAccountServer(apiClient, async rpc => {
          const result = await rpc.request<{ type: string }>("account/login/start", { type: "apiKey", apiKey: key });
          if (result.type !== "apiKey") throw new Error("Codex did not accept API-key login.");
        });
      }
      // Read a fresh process to confirm the credential survived shutdown.
      if (await withAccountServer(apiClient, readAccount) !== "apiKey") return key ? "storageError" : "noKey";
    }
    directory(dataDirectory, true);
    writeJson(join(dataDirectory, "codex.json"), { ...preferences(dataDirectory), authMode: mode });
    if (mode === "profile") return "applied";
    return key ? "verified" : "savedApplied";
  } catch {
    // Credential operations can contain provider diagnostics. Do not forward them to IPC or logs.
    return "storageError";
  }
}

export async function codexStatus(dataDirectory: string): Promise<CodexStatus> {
  let selectedPath: string | undefined;
  let windowsSandbox: WindowsSandbox | undefined;
  try {
    const settings = preferences(dataDirectory);
    ({ executable: selectedPath, windowsSandbox } = settings);
    const { authMode } = settings;
    const client = await configuredCodex(dataDirectory);
    if (!client) return { state: "unavailable", selectedPath, windowsSandbox, authMode };
    if (selectedPath) selectedPath = client.path;
    const account = await withAccountServer(client, readAccount).catch(() => "unknown" as const);
    return { state: "ready", selectedPath, clientPath: client.path, clientVersion: client.version, windowsSandbox, authMode, account };
  } catch (error) {
    return { state: "error", selectedPath, windowsSandbox, error: (error as Error).message };
  }
}

export function taskboardCliLaunch(native: string, entry: string, channel?: { requests: string; replies: string }) {
  if (isFile(native)) return [native];
  if (!isFile(entry)) return [];
  const node = process.platform === "win32" ? "node.exe" : "node";
  const developerNode = [process.env.npm_node_execpath, ...pathEntries().map(root => join(root, node))]
    .find((path): path is string => Boolean(path && isAbsolute(path) && isFile(path)));
  if (!developerNode) return [];
  const launch = [developerNode, "--disable-warning=ExperimentalWarning"];
  if (snapshotEndpoint) {
    launch.push("--import", executorPreload(channel ?? snapshotEndpoint));
  }
  return [...launch, entry];
}
