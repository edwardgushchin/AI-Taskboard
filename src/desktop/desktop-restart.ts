import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { createServer, request } from "node:http";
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
  previous?: { token: string; attempt: Attempt };
}

type RestartResult = { pid: number } | { code: string; message: string };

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

export function restartHandoff(profile: string, args: string[]): Attempt | undefined {
  const id = args.find(argument => argument.startsWith(restartArgument))?.slice(restartArgument.length);
  if (!id || !attemptPattern.test(id)) return;
  const attempt = readEndpoint(profile)?.attempt;
  if (validAttempt(attempt) && attempt.id === id) return attempt;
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

export function finishRestart(profile: string, attempt: Attempt, result: RestartResult) {
  writeJson(resultFile(profile, attempt.id), result);
}

export async function serveDesktopRestart(profile: string, restart: (attempt: Attempt) => Promise<void>, handoff?: Attempt) {
  mkdirSync(controlDirectory(profile), { recursive: true, mode: 0o700 });
  for (const name of readdirSync(controlDirectory(profile))) {
    if (!attemptPattern.test(name.slice(0, -5)) || !name.endsWith(".json")) continue;
    const path = join(controlDirectory(profile), name);
    if (Date.now() - statSync(path).mtimeMs > 2 * restartTimeout) removeFile(path);
  }
  const token = randomBytes(32).toString("hex");
  const replacedToken = handoff && readEndpoint(profile)?.token;
  let endpoint: Endpoint;
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/restart" ||
        request.headers.origin !== undefined || request.headers.authorization !== "Bearer " + token) {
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
        try {
          finishRestart(profile, current, { code, message: (error as Error).message });
          delete endpoint.attempt;
          writeJson(endpointFile(profile), endpoint);
        } catch (failure) {
          delete endpoint.attempt;
          console.error("Could not publish the desktop restart failure.", failure);
        }
      });
    }
    response.writeHead(202, { "Content-Type": "application/json", Connection: "close" }).end(JSON.stringify(attempt));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    endpoint = {
      port: (server.address() as AddressInfo).port,
      token,
      ...(handoff ? { attempt: handoff } : {}),
      ...(handoff && replacedToken ? { previous: { token: replacedToken, attempt: handoff } } : {}),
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

async function sendRestartRequest(endpoint: Endpoint) {
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    // Connect directly to the same machine, regardless of the CLI's proxy settings.
    const connection = request({
      host: "127.0.0.1", port: endpoint.port, path: "/restart", method: "POST", agent: false,
      headers: { Authorization: "Bearer " + endpoint.token },
      signal: AbortSignal.timeout(5_000),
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
  // A replacement endpoint joins the inherited attempt until its result is durable.
  // After publication, callers can use this endpoint even before another attempt is recorded.
  const completedHandoff = validAttempt(attempt) && endpoint.previous?.attempt.id === attempt.id &&
    optionalJson(resultFile(profile, attempt.id)) !== undefined;
  if (!validAttempt(attempt) || completedHandoff) {
    let response: Awaited<ReturnType<typeof sendRestartRequest>> | undefined;
    try {
      response = await sendRestartRequest(endpoint);
    } catch {
      // The old process may have exited after accepting another caller.
      const current = readEndpoint(profile);
      attempt = current?.token === endpoint.token ? current.attempt :
        current?.previous?.token === endpoint.token ? current.previous.attempt : undefined;
      if (!validAttempt(attempt)) throw unavailable();
    }
    if (response) {
      if (response.status === 503) {
        const { code, message } = JSON.parse(response.body) as { code: string; message: string };
        throw new TaskboardError(code, message);
      }
      if (response.status !== 202) throw unavailable();
      attempt = JSON.parse(response.body) as Attempt;
    }
  }
  if (!validAttempt(attempt)) throw unavailable();
  for (;;) {
    const result = optionalJson(resultFile(profile, attempt.id)) as RestartResult | undefined;
    if (result) {
      if ("code" in result) throw new TaskboardError(result.code, result.message);
      return result;
    }
    if (Date.now() >= attempt.deadline) break;
    await delay(100);
  }
  throw new TaskboardError("DESKTOP_RESTART_TIMEOUT", "The desktop did not confirm restart before the deadline.");
}
