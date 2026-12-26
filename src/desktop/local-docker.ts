import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { TaskboardError } from "../cli/model.ts";
import { promisify } from "node:util";

const execute = promisify(execFile);
const options = { windowsHide: true, timeout: 30000 };

// Only context metadata is read with the user's CLI settings. Every daemon
// request, including attach and crash recovery, uses the same local endpoint.
export async function localDocker(saved?: string) {
  const endpoint: string = saved ?? JSON.parse((await execute("docker",
    ["context", "inspect", "--format", "{{json .Endpoints.docker.Host}}"], options)).stdout);
  const allowed = process.platform === "win32"
    ? ["npipe:////./pipe/docker_engine", "npipe:////./pipe/dockerDesktopLinuxEngine"]
    : ["unix:///var/run/docker.sock", "unix:///run/docker.sock",
      "unix:///run/user/" + process.getuid?.() + "/docker.sock",
      "unix://" + join(homedir(), ".docker", "run", "docker.sock"),
      "unix://" + join(homedir(), ".docker", "desktop", "docker.sock")];
  if (!allowed.includes(endpoint)) {
    throw new Error("Local Docker socket or named pipe required. Remote contexts are not allowed.");
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^DOCKER_/i.test(key)));
  const prefix = ["--host", endpoint];
  return {
    endpoint,
    async command(...args: string[]) {
      return (await execute("docker", [...prefix, ...args], { ...options, env })).stdout.trim();
    },
    start(name: string, signal: AbortSignal) {
      return spawn("docker", [...prefix, "start", "-ai", name], { windowsHide: true, signal, env });
    },
  };
}

export const defaultRustImage = "ai-taskboard-rust:1.92";
export type RustImage = { tag: string; id: string };

export async function localImageId(client: Awaited<ReturnType<typeof localDocker>>, tag: string, expected?: string) {
  let id;
  try {
    id = await client.command("image", "inspect", "--format", "{{.Id}}", tag);
  } catch (cause) {
    throw new TaskboardError("CHECKS_REQUIRED", "Cannot inspect local check image " + tag + ": " + String(cause));
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) {
    throw new Error("Local check image unavailable: " + tag);
  }
  if (expected && id !== expected) {
    throw new TaskboardError("CHECKS_REQUIRED", "Local image ID mismatch for " + tag + ": expected " + expected + ", found " + id);
  }
  return id;
}
