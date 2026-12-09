import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { directory, readJson, writeJson } from "../cli/storage.ts";

const run = promisify(execFile);

interface Launch {
  path: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface KimiClient extends Launch {
  version: string;
}

export interface KimiStatus {
  state: "unavailable" | "ready" | "error";
  selectedPath?: string;
  clientPath?: string;
  clientVersion?: string;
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

function preferences(dataDirectory: string) {
  const path = join(dataDirectory, "kimi.json");
  const value = existsSync(path) ? readJson(path) as { executable?: unknown } : undefined;
  const executable = typeof value?.executable === "string" && isAbsolute(value.executable) ? value.executable : undefined;
  return { executable };
}

export function setKimiExecutable(dataDirectory: string, path?: string): void {
  if (path && (!isAbsolute(path) || !isFile(path) || (process.platform === "win32" && !/\.(exe|cmd|bat)$/i.test(path)))) {
    throw new Error("Select the Kimi executable.");
  }
  directory(dataDirectory, true);
  writeJson(join(dataDirectory, "kimi.json"), { ...preferences(dataDirectory), executable: path });
  configuredClients.delete(dataDirectory);
}

function candidates(): Launch[] {
  const path = pathEntries();
  if (process.platform === "win32") {
    return [
      ...path.flatMap(root => [{ path: join(root, "kimi.exe"), args: [] }, { path: join(root, "kimi.cmd"), args: [] }]),
    ];
  }
  const home = homedir();
  const dirs = [...path, join(home, ".local", "bin"), "/usr/local/bin", "/opt/homebrew/bin"];
  return dirs.map(root => ({ path: join(root, "kimi"), args: [] }));
}

async function invoke(client: Launch, args: string[], cwd: string): Promise<string> {
  try {
    // Node cannot spawn .cmd/.bat shims directly on Windows; route them through cmd.exe.
    const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(client.path);
    const { stdout } = await run(shell ? "cmd.exe" : client.path,
      shell ? ["/d", "/c", "call", client.path, ...args] : [...client.args, ...args], {
        cwd, env: client.env, encoding: "utf8", timeout: 20_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
      });
    return stdout;
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(failure.stderr?.trim().slice(0, 1500) || failure.message);
  }
}

// Windows npm shims are .cmd files that Node cannot spawn directly.
export function kimiSpawn(client: KimiClient): { command: string; args: string[] } {
  const args = [...client.args, "acp"];
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(client.path)) {
    return { command: "cmd.exe", args: ["/d", "/c", "call", client.path, ...args] };
  }
  return { command: client.path, args };
}

async function findClient(dataDirectory: string, selectedPath?: string): Promise<KimiClient | undefined> {
  const probe = async (choices: Launch[]) => {
    const checked = new Set<string>();
    for (const choice of choices) {
      const key = choice.path + "\0" + choice.args.join("\0");
      if (checked.has(key) || !isFile(choice.path)) continue;
      checked.add(key);
      try {
        const output = await invoke(choice, ["--version"], dataDirectory);
        const version = /\d+\.\d+\.\d+/.exec(output)?.[0];
        if (!version) continue;
        return { ...choice, version };
      } catch {
        // A stale wrapper or old binary should not hide a working installation.
      }
    }
    return undefined;
  };
  if (selectedPath) return probe([{ path: selectedPath, args: [] }]);
  return await probe(candidates());
}

const configuredClients = new Map<string, { selected?: string; expires: number; client: Promise<KimiClient | undefined> }>();

export function detectedKimi(dataDirectory: string) {
  const { executable: selected } = preferences(dataDirectory);
  const cached = configuredClients.get(dataDirectory);
  if (cached && cached.selected === selected && cached.expires > Date.now()) return cached.client;
  const client = findClient(dataDirectory, selected);
  const entry = { selected, expires: Date.now() + 60_000, client };
  configuredClients.set(dataDirectory, entry);
  const forget = () => { if (configuredClients.get(dataDirectory) === entry) configuredClients.delete(dataDirectory); };
  void client.then(found => { if (!found) forget(); }, forget);
  return client;
}

export async function configuredKimi(dataDirectory: string) {
  return await detectedKimi(dataDirectory);
}

export async function kimiStatus(dataDirectory: string): Promise<KimiStatus> {
  let selectedPath: string | undefined;
  try {
    selectedPath = preferences(dataDirectory).executable;
    const client = await configuredKimi(dataDirectory);
    if (!client) return { state: "unavailable", selectedPath };
    return { state: "ready", selectedPath, clientPath: client.path, clientVersion: client.version };
  } catch (error) {
    return { state: "error", selectedPath, error: (error as Error).message };
  }
}
