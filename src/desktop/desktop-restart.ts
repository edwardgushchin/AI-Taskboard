import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { createServer, request } from "node:http";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TaskboardError } from "../cli/model.ts";
import { readJson, removeFile, writeJson } from "../cli/storage.ts";

const restartTimeout = 60_000;
const restartArgument = "--taskboard-restart-id=";
const attemptPattern = /^[a-f0-9-]{36}$/;
const controlDirectory = (profile: string) => join(profile, "desktop-control");
const endpointFile = (profile: string) => join(controlDirectory(profile), "restart.json");
const resultFile = (profile: string, id: string) => join(controlDirectory(profile), id + ".json");

export interface Attempt {
  id: string;
  deadline: number;
}

interface Endpoint {
  port: number;
  token: string;
  attempt?: Attempt;
  previous?: { port?: number; token: string; attempt: Attempt };
}

interface Handoff extends Attempt {
  reportTo: Pick<Endpoint, "port" | "token">;
}

type RestartResult = { pid: number } | { code: string; message: string };
type RestartFailure = Extract<RestartResult, { code: string }>;

function reply(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", Connection: "close" }).end(JSON.stringify(value, (_key, item) =>
    item instanceof ArrayBuffer ? Buffer.from(item).toString("base64") : item));
}

function listen(server: Server, port = 0): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
}

function optionalJson(path: string): unknown {
  try {
    return readJson(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function readEndpoint(profile: string): Endpoint | undefined {
  const value = optionalJson(endpointFile(profile)) as Endpoint | undefined;
  if (!value || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 ||
      typeof value.token !== "string" || !/^[a-f0-9]{64}$/.test(value.token)) return;
  return value;
}

function validAttempt(attempt?: Attempt): attempt is Attempt {
  return typeof attempt?.id === "string" && attemptPattern.test(attempt.id) && Number.isSafeInteger(attempt.deadline);
}

export function restartHandoff(profile: string, args: string[]): Handoff | undefined {
  const id = args.find(argument => argument.startsWith(restartArgument))?.slice(restartArgument.length);
  if (!id || !attemptPattern.test(id)) return;
  const endpoint = readEndpoint(profile);
  if (endpoint && validAttempt(endpoint.attempt) && endpoint.attempt.id === id) {
    return { ...endpoint.attempt, reportTo: { port: endpoint.port, token: endpoint.token } };
  }
}

export function restartArguments(args: string[], id: string) {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--project") {
      index++;
    } else if (!argument.startsWith("--project=") && !argument.startsWith(restartArgument)) {
      result.push(argument);
    }
  }
  return [...result, restartArgument + id];
}

function finishRestart(profile: string, attempt: Attempt, result: RestartResult) {
  writeJson(resultFile(profile, attempt.id), result);
}

function publicationFailure(result: RestartFailure, error: unknown): RestartFailure {
  return { ...result, message: result.message + "\nCould not save the restart result: " + (error as Error).message };
}

export async function publishRestoreFailure(profile: string, attempt: Handoff, result: RestartFailure) {
  try {
    finishRestart(profile, attempt, result);
    return;
  } catch (error) {
    result = publicationFailure(result, error);
  }
  // The old port is already known to callers and needs no writable profile.
  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/restart/" + attempt.id ||
        request.headers.origin !== undefined || request.headers.authorization !== "Bearer " + attempt.reportTo.token) {
      response.writeHead(403, { Connection: "close" }).end();
      return;
    }
    reply(response, 200, result);
  });
  try {
    for (let retry = 0; ; retry++) {
      try {
        await listen(server, attempt.reportTo.port);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || retry === 4) throw error;
        await delay(50);
      }
    }
    await delay(Math.max(1_000, attempt.deadline - Date.now() + 1_000));
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export type DesktopControlAction =
  | { action: "desktop"; project: string; name: string; args: unknown[] }
  | { action: "launchTask"; project: string; id: string; options?: { retryRecovery?: string } }
  | { action: "retryReview"; project: string; id: string }
  | { action: "quotaPlan"; provider: "Codex" | "Kimi"; enabled: boolean };

export async function serveDesktopRestart(profile: string, restart: (attempt: Attempt) => Promise<void>, handoff?: Handoff,
  execute?: (action: DesktopControlAction) => Promise<unknown>) {
  mkdirSync(controlDirectory(profile), { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(controlDirectory(profile), { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || !attemptPattern.test(entry.name.slice(0, -5))) continue;
    const path = join(controlDirectory(profile), entry.name);
    if (Date.now() - statSync(path).mtimeMs > 2 * restartTimeout) removeFile(path);
  }
  const token = randomBytes(32).toString("hex");
  const inherited = handoff && { id: handoff.id, deadline: handoff.deadline };
  const failures = new Map<string, RestartFailure>();
  let endpoint: Endpoint;
  const server = createServer((request, response) => {
    if (request.headers.origin !== undefined || request.headers.authorization !== "Bearer " + token) {
      response.writeHead(403).end();
      return;
    }
    if (request.method === "GET" && request.url?.startsWith("/restart/")) {
      const failure = failures.get(request.url.slice("/restart/".length));
      if (failure) {
        reply(response, 200, failure);
      } else {
        response.writeHead(404, { Connection: "close" }).end();
      }
      return;
    }
    if (request.method === "POST" && request.url === "/control") {
      if (!execute) {
        response.writeHead(404, { Connection: "close" }).end();
        return;
      }
      void (async () => {
        let body = "";
        request.setEncoding("utf8");
        for await (const chunk of request) {
          body += chunk;
          if (body.length > 96 * 1024 * 1024) {
            reply(response, 413, { code: "INVALID_INPUT", message: "The desktop control request is too large." });
            return;
          }
        }
        try {
          const action = JSON.parse(body) as DesktopControlAction;
          const result = await execute(action);
          reply(response, 200, result ?? null);
        } catch (error) {
          reply(response, 500, { code: error instanceof TaskboardError ? error.code : "DESKTOP_CONTROL_FAILED",
            message: (error as Error).message });
        }
      })();
      return;
    }
    if (request.method !== "POST" || request.url !== "/restart") {
      response.writeHead(403).end();
      return;
    }
    let attempt = endpoint.attempt;
    if (!attempt) {
      attempt = { id: randomUUID(), deadline: Date.now() + restartTimeout };
      try {
        writeJson(endpointFile(profile), { ...endpoint, attempt });
      } catch (error) {
        response.writeHead(503).end(JSON.stringify({
          code: "DESKTOP_RESTART_REFUSED",
          message: "Could not save the restart request: " + (error as Error).message,
        }));
        return;
      }
      endpoint.attempt = attempt;
      const current = attempt;
      void restart(current).catch(error => {
        const code = error instanceof TaskboardError ? error.code : "DESKTOP_RESTART_REFUSED";
        const result = { code, message: (error as Error).message };
        try {
          finishRestart(profile, current, result);
        } catch (failure) {
          failures.set(current.id, publicationFailure(result, failure));
          setTimeout(() => failures.delete(current.id), 2 * restartTimeout).unref();
        } finally {
          delete endpoint.attempt;
          try {
            writeJson(endpointFile(profile), endpoint);
          } catch (failure) {
            console.warn("Could not clear the completed desktop restart from the endpoint.", failure);
          }
        }
      });
    }
    reply(response, 202, attempt);
  });
  try {
    await listen(server);
    endpoint = {
      port: (server.address() as AddressInfo).port,
      token,
      ...(handoff && inherited ? { attempt: inherited, previous: { ...handoff.reportTo, attempt: inherited } } : {}),
    };
    writeJson(endpointFile(profile), endpoint);
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    completeHandoff() {
      if (!handoff) return;
      if (Date.now() >= handoff.deadline) {
        throw new TaskboardError("DESKTOP_RESTART_TIMEOUT", "The new desktop did not restore the session before the deadline.");
      }
      finishRestart(profile, handoff, { pid: process.pid });
      delete endpoint.attempt;
      try {
        writeJson(endpointFile(profile), endpoint);
      } catch (error) {
        console.warn("Could not clear the completed desktop restart from the endpoint.", error);
      }
    },
    close() {
      server.close();
      server.closeAllConnections();
      if (!endpoint.attempt) removeFile(endpointFile(profile));
    },
  };
}

async function sendRestartRequest(endpoint: Pick<Endpoint, "port" | "token">, attempt?: Attempt) {
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    // Connect directly to the same machine, regardless of the CLI's proxy settings.
    const connection = request({
      host: "127.0.0.1", port: endpoint.port,
      path: attempt ? "/restart/" + attempt.id : "/restart", method: attempt ? "GET" : "POST", agent: false,
      headers: { Authorization: "Bearer " + endpoint.token },
      signal: AbortSignal.timeout(attempt ? 250 : 5_000),
    }, resolve);
    connection.on("error", reject);
    connection.end();
  });
  let body = "";
  response.setEncoding("utf8");
  for await (const chunk of response) {
    body += chunk;
    if (body.length > 16_384) throw new Error("Invalid desktop restart response.");
  }
  return { status: response.statusCode, body };
}

export async function requestDesktopRestart(profile: string): Promise<{ pid: number }> {
  const unavailable = () => new TaskboardError("DESKTOP_RESTART_UNAVAILABLE",
    "No running desktop with restart support was found for this profile. Start the desktop manually. " +
    "For the first upgrade from an older version, quit it normally before installing and starting the new version.");
  const endpoint = readEndpoint(profile);
  if (!endpoint) throw unavailable();
  let attempt = endpoint.attempt;
  // The server owns admission. The on-disk attempt can outlive an earlier refusal.
  const response = await sendRestartRequest(endpoint).catch(() => undefined);
  if (response?.status === 503) {
    const { code, message } = JSON.parse(response.body) as RestartFailure;
    throw new TaskboardError(code, message);
  }
  if (response?.status === 202) {
    attempt = JSON.parse(response.body) as Attempt;
  } else {
    // The old process may have exited after accepting another caller.
    const current = readEndpoint(profile);
    attempt = current?.token === endpoint.token ? current.attempt ?? attempt :
      current?.previous?.token === endpoint.token ? current.previous.attempt : attempt;
    if (!validAttempt(attempt) || Date.now() > attempt.deadline) {
      throw unavailable();
    }
  }
  if (!validAttempt(attempt)) throw unavailable();
  const previous = endpoint.previous;
  const failureEndpoint = previous?.port && validAttempt(previous.attempt) && previous.attempt.id === attempt.id
    ? { port: previous.port, token: previous.token } : endpoint;
  for (;;) {
    let result: RestartResult | undefined;
    try {
      result = optionalJson(resultFile(profile, attempt.id)) as RestartResult | undefined;
    } catch {
      // A blocked result path is also reported by the live process.
    }
    if (result) {
      if ("code" in result) throw new TaskboardError(result.code, result.message);
      return result;
    }
    const feedback = await sendRestartRequest(failureEndpoint, attempt).catch(() => undefined);
    if (feedback?.status === 200) {
      const { code, message } = JSON.parse(feedback.body) as RestartFailure;
      throw new TaskboardError(code, message);
    }
    if (Date.now() >= attempt.deadline + 750) break;
    await delay(100);
  }
  throw new TaskboardError("DESKTOP_RESTART_TIMEOUT", "The desktop did not confirm restart before the deadline.");
}

export async function requestDesktopControl(profile: string, action: DesktopControlAction): Promise<unknown> {
  const endpoint = readEndpoint(profile);
  if (!endpoint) {
    throw new TaskboardError("DESKTOP_CONTROL_UNAVAILABLE", "No running desktop with control support was found for this profile.");
  }
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const connection = request({
      host: "127.0.0.1", port: endpoint.port, path: "/control", method: "POST", agent: false,
      headers: { Authorization: "Bearer " + endpoint.token, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(30 * 60_000),
    }, resolve);
    connection.on("error", reject);
    connection.end(JSON.stringify(action));
  });
  let body = "";
  response.setEncoding("utf8");
  for await (const chunk of response) {
    body += chunk;
    if (body.length > 128 * 1024 * 1024) throw new Error("Invalid desktop control response.");
  }
  const result = body ? JSON.parse(body) : undefined;
  if (response.statusCode !== 200) {
    const failure = result as { code?: string; message?: string };
    throw new TaskboardError(failure.code ?? "DESKTOP_CONTROL_FAILED", failure.message ?? "The desktop control request failed.");
  }
  return result;
}
