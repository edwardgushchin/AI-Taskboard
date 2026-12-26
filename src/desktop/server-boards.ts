import { app, BrowserWindow, ipcMain as nativeIpc, safeStorage } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAtomic } from "../cli/storage.ts";
import { replyToSharedBoard } from "./codex-chat.ts";
import localization from "./localization.cjs";
import { checkWebPreferences, checkWindowOptions, hiddenCheckWindows } from "./check-window-mode.ts";

interface Connection {
  address: string;
  key: string;
}

interface Actor {
  user: string;
  client: string;
}

interface LocalExecution extends Actor {
  address: string;
  board: string;
  id: string;
  run: string;
  fence?: number;
}

const page = new URL("./server-boards.html", import.meta.url);
let currentWindow: BrowserWindow | undefined;
let requests: AbortController | undefined;

function credentialsPath(): string {
  return join(app.getPath("userData"), "server-board-credentials");
}

function executionPath(): string {
  return join(app.getPath("userData"), "server-board-executions.json");
}

function executions(): LocalExecution[] {
  try {
    return JSON.parse(readFileSync(executionPath(), "utf8")) as LocalExecution[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function findExecution(address: string, board: string, id: string, actor: Actor) {
  return executions().find(row => row.address === address && row.board === board &&
    row.id === id && row.user === actor.user && row.client === actor.client);
}

function saveExecution(execution: LocalExecution, remove = false): void {
  const rows = executions().filter(row => row.run !== execution.run);
  if (!remove) rows.push(execution);
  writeAtomic(executionPath(), JSON.stringify(rows));
}

function secureStorageAvailable(): boolean {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
}

export function normalizeBoardServerAddress(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) throw new Error("address");
  const url = new URL(value.trim());
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (!(url.protocol === "https:" || local && url.protocol === "http:") ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("address");
  }
  return url.href.replace(/\/+$/, "");
}

function loadConnection(): Connection | undefined {
  let contents: Buffer;
  try {
    contents = readFileSync(credentialsPath());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!secureStorageAvailable()) throw new Error("storage");
  const stored: unknown = JSON.parse(safeStorage.decryptString(contents));
  if (!stored || typeof stored !== "object" || !("address" in stored) || !("key" in stored) ||
      typeof stored.key !== "string") {
    throw new Error("storage");
  }
  return { address: normalizeBoardServerAddress(stored.address), key: stored.key };
}

class ServerResponseError extends Error {
  status: number;

  constructor(status: number) {
    super("server response");
    this.status = status;
  }
}

const managerUpdates = new Set(["new", "edit", "assign", "cancel"]);

async function sendToManager(connection: Connection, path: string, data: unknown, signal: AbortSignal) {
  if (!data || typeof data !== "object" || !("body" in data) ||
      typeof data.body !== "string" || !data.body.trim() || data.body.length > 4000) {
    throw new ServerResponseError(400);
  }
  const prompt = data.body;
  const [recent, sharedChatContext] = await Promise.all([
    post(connection, path + "/private/recent", {}, signal) as Promise<Array<{
      body: string; sender_kind?: string;
    }>>,
    post(connection, path + "/private/shared-context", {}, signal).catch(error => {
      // Older servers have a private dialogue but cannot supply saved shared-chat context.
      if (error instanceof ServerResponseError && error.status === 404) return [];
      throw error;
    }),
  ]);
  const saved = await post(connection, path + "/private/append", { body: prompt }, signal);
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-shared-manager-"));
  try {
    const context = recent.map(row => [row.sender_kind ?? "user", row.body.slice(0, 4000)]);
    const turnSignal = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    const result = await replyToSharedBoard(app.getPath("userData"), scratch, JSON.stringify({
      recentMessages: context,
      savedSharedChatMessages: sharedChatContext,
      currentUserMessage: prompt,
    }), async (name, args) => {
      const update = args && typeof args === "object" ? args as Record<string, unknown> : {};
      const operation = update.action;
      let route: string | undefined;
      if (name === "shared_board_read") {
        route = "/snapshot";
      } else if (name === "shared_chat_read") {
        route = "/public/remember";
      } else if (name === "shared_card_update" && typeof operation === "string" && managerUpdates.has(operation)) {
        route = "/tasks/" + operation;
      }
      if (!route) return { ok: false, error: { code: "MANAGER_SCOPE", message: "Unknown board action." } };
      try {
        // Reissue on each call so a long model turn still uses current membership and permissions.
        const { key } = await post(connection, path + "/manager/open", {}, turnSignal) as { key: string };
        const payload = route === "/snapshot" ? {} : update;
        return { ok: true, data: await post({ ...connection, key }, path + route, payload, turnSignal) };
      } catch (error) {
        const code = error instanceof ServerResponseError ? String(error.status) : "SERVER_UNAVAILABLE";
        return { ok: false, error: { code, message: "The shared board rejected the request." } };
      }
    }, turnSignal);
    if ("text" in result && result.text.trim()) {
      await post(connection, path + "/private/append", { body: result.text.slice(0, 65536), sender: "manager" }, signal);
      return { ok: true, data: saved };
    }
    return { ok: true, data: saved, managerFailed: true };
  } catch {
    return { ok: true, data: saved, managerFailed: true };
  } finally {
    rmSync(scratch, { recursive: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function post(connection: Connection, path: string, data: unknown, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(connection.address + path, {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: "Bearer " + connection.key,
      "content-type": "application/json",
    },
    body: JSON.stringify(data),
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ServerResponseError(response.status);
  }
  return response.json();
}

function serverWindow(event: IpcMainInvokeEvent): AbortController {
  if (!currentWindow || !requests || event.sender !== currentWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== page.href) {
    throw new Error("Unknown application frame.");
  }
  return requests;
}

function status(error: unknown) {
  return { ok: false, status: error instanceof ServerResponseError ? error.status : 0 };
}

function boardPath(id: unknown): string {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new ServerResponseError(400);
  return "/boards/" + id;
}

interface Card {
  id: string;
  state: string;
  holder: string | null;
  execution_user: string | null;
  execution_client: string | null;
}

interface Overview {
  actor: Actor;
}

function matchingExecutions(connection: Connection, board: string, actor: Actor): LocalExecution[] {
  return executions().filter(row => row.address === connection.address && row.board === board &&
    row.user === actor.user && row.client === actor.client);
}

let renewing = false;
async function renewExecutions(
  connection: Connection,
  board: string,
  actor: Actor,
  cards: Card[],
  signal: AbortSignal,
): Promise<void> {
  if (renewing) return;
  renewing = true;
  try {
    await Promise.all(matchingExecutions(connection, board, actor).map(async execution => {
      const card = cards.find(card => card.id === execution.id);
      if (!card || card.state !== "in_progress" || card.execution_user !== actor.user ||
          card.execution_client !== actor.client) return;
      const { id, run, fence } = execution;
      try {
        if (card.holder && fence) {
          await post(connection, boardPath(board) + "/tasks/renew", { id, run, fence }, signal);
        } else if (!card.holder) {
          const next = await post(connection, boardPath(board) + "/tasks/resume", { id, run }, signal) as { fence: number };
          signal.throwIfAborted();
          if (findExecution(connection.address, board, id, actor)?.run === run) {
            saveExecution({ ...execution, fence: next.fence });
          }
        }
      } catch (error) {
        if (!(error instanceof ServerResponseError && error.status === 409)) throw error;
      }
    }));
  } finally {
    renewing = false;
  }
}

const handlers = new Map<string, Parameters<typeof nativeIpc.handle>[1]>();
const ipcMain: Pick<typeof nativeIpc, "handle"> = {
  handle(channel, handler) {
    handlers.set(channel, handler);
    nativeIpc.handle(channel, handler);
  },
};

export function controlServerBoards(channel: string, args: unknown[],
  view: (sender: IpcMainInvokeEvent["sender"], project: undefined, args: unknown[]) => Promise<unknown>) {
  const sender = currentWindow?.webContents;
  if (!sender || sender.isDestroyed()) {
    throw new Error("Open server boards first.");
  }
  const event = { sender, senderFrame: sender.mainFrame } as IpcMainInvokeEvent;
  serverWindow(event);
  if (channel === "serverBoards:view") {
    if (args[0] === "connect" || args[0] === "disconnect" || args[0] === "cancel") {
      throw new Error("Unknown view operation.");
    }
    return view(sender, undefined, args);
  }
  if (channel === "serverBoards:connect" || channel === "serverBoards:disconnect") {
    return view(sender, undefined, [channel.split(":")[1], ...args]);
  }
  if (channel === "serverBoards:action" && args[1] === "cancel") {
    return view(sender, undefined, ["cancel", args[0], args[2]]);
  }
  const handler = handlers.get(channel);
  if (!handler) {
    throw new Error("Unknown server action.");
  }
  return handler(event, ...args);
}

ipcMain.handle("serverBoards:bootstrap", event => {
  serverWindow(event);
  try {
    return { language: localization.state(), address: loadConnection()?.address, storageError: false };
  } catch {
    return { language: localization.state(), storageError: true };
  }
});

ipcMain.handle("serverBoards:connect", async (event, address: unknown, key: unknown) => {
  const controller = serverWindow(event);
  if (typeof key !== "string" || !/^[\x21-\x7e]{1,512}$/.test(key)) {
    return { ok: false, status: 400 };
  }
  let connection: Connection;
  try {
    connection = { address: normalizeBoardServerAddress(address), key };
  } catch {
    return { ok: false, status: 400 };
  }
  if (!secureStorageAvailable()) return { ok: false, status: "storage" };
  try {
    const boards = await post(connection, "/boards", {}, controller.signal);
    controller.signal.throwIfAborted();
    writeAtomic(credentialsPath(), safeStorage.encryptString(JSON.stringify(connection)));
    controller.abort();
    requests = new AbortController();
    return { ok: true, boards, address: connection.address };
  } catch (error) {
    return status(error);
  }
});

ipcMain.handle("serverBoards:disconnect", event => {
  const controller = serverWindow(event);
  try {
    rmSync(credentialsPath(), { force: true });
    controller.abort();
    requests = new AbortController();
    return { ok: true };
  } catch {
    return { ok: false, status: "storage" };
  }
});

ipcMain.handle("serverBoards:refresh", async (event, id: unknown, after: unknown) => {
  const { signal } = serverWindow(event);
  try {
    const connection = loadConnection();
    if (!connection) return { ok: false, status: 401 };
    const boards = await post(connection, "/boards", {}, signal);
    if (id === null) return { ok: true, boards };
    const path = boardPath(id);
    if (!Array.isArray(boards) || !boards.some(board => board.board_id === id)) {
      return { ok: true, boards, removed: true };
    }
    const [overview, cards, messages] = await Promise.all([
      post(connection, path + "/overview", {}, signal),
      post(connection, path + "/snapshot", {}, signal),
      post(connection, path + "/private/poll", { after }, signal),
    ]);
    const actor = (overview as Overview).actor;
    await renewExecutions(connection, String(id), actor, cards as Card[], signal);
    const localExecutions = matchingExecutions(connection, String(id), actor).map(row => row.id);
    return { ok: true, boards, overview, cards, messages, localExecutions };
  } catch (error) {
    return status(error);
  }
});

const activeExecutionRequests = new Set<string>();
ipcMain.handle("serverBoards:execution", async (event, board: unknown, action: unknown, task: unknown) => {
  const { signal } = serverWindow(event);
  if (typeof board !== "string" || !task || typeof task !== "object" ||
      !("id" in task) || typeof task.id !== "string" ||
      !("revision" in task) || !Number.isSafeInteger(task.revision) ||
      !(action === "start" || action === "finish")) {
    return { ok: false, status: 400 };
  }
  const request = JSON.stringify([board, task.id]);
  if (activeExecutionRequests.has(request)) return { ok: false, status: 409 };
  activeExecutionRequests.add(request);
  try {
    const connection = loadConnection();
    if (!connection) return { ok: false, status: 401 };
    const path = boardPath(board);
    const { actor } = await post(connection, path + "/overview", {}, signal) as Overview;
    const existing = findExecution(connection.address, board, task.id, actor);
    if (action === "finish") {
      if (!existing?.fence) return { ok: false, status: 409 };
      if (!("result" in task) || typeof task.result !== "string" || !task.result.trim() || task.result.length > 4000) {
        return { ok: false, status: 400 };
      }
      const data = await post(connection, path + "/tasks/finish", {
        id: task.id, revision: task.revision, run: existing.run, fence: existing.fence,
        result: { summary: task.result.trim() },
      }, signal);
      saveExecution(existing, true);
      return { ok: true, data };
    }
    const execution: LocalExecution = {
      address: connection.address, board, id: task.id, ...actor,
      run: existing && !existing.fence ? existing.run : randomUUID(),
    };
    if (existing?.fence) {
      const cards = await post(connection, path + "/snapshot", {}, signal) as Card[];
      if (!cards.some(card => card.id === task.id && card.state === "ready")) {
        return { ok: false, status: 409 };
      }
      saveExecution(existing, true);
    }
    saveExecution(execution);
    try {
      const data = await post(connection, path + "/tasks/start", {
        id: task.id, revision: task.revision, run: execution.run,
      }, signal) as { fence: number };
      saveExecution({ ...execution, fence: data.fence });
      return { ok: true, data };
    } catch (error) {
      if (!existing && error instanceof ServerResponseError && error.status >= 400 && error.status < 500) {
        saveExecution(execution, true);
      }
      throw error;
    }
  } catch (error) {
    return status(error);
  } finally {
    activeExecutionRequests.delete(request);
  }
});

const routes = {
  create: "/tasks/new",
  approve: "/tasks/approve",
  edit: "/tasks/edit",
  assign: "/tasks/assign",
  cancel: "/tasks/cancel",
  acquire: "/auto/acquire",
  transfer: "/auto/transfer",
  renewAutomation: "/auto/renew",
  send: "/private/append",
  sharedChatHistory: "/public/poll",
  sharedChatSend: "/public/append",
  sharedChatPermission: "/policy/manager-chat",
  history: "/history",
} as const;

ipcMain.handle("serverBoards:action", async (event, id: unknown, action: unknown, data: unknown) => {
  const { signal } = serverWindow(event);
  if (typeof action !== "string" || !Object.hasOwn(routes, action)) {
    return { ok: false, status: 400 };
  }
  try {
    const connection = loadConnection();
    if (!connection) return { ok: false, status: 401 };
    if (action === "send") return await sendToManager(connection, boardPath(id), data, signal);
    const path = boardPath(id) + routes[action as keyof typeof routes];
    return { ok: true, data: await post(connection, path, data, signal) };
  } catch (error) {
    return status(error);
  }
});

export async function showServerBoards(): Promise<void> {
  if (currentWindow) {
    if (hiddenCheckWindows) currentWindow.webContents.focus();
    else currentWindow.focus();
    return;
  }
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 720,
    minHeight: 540,
    title: localization.text("server.title"),
    autoHideMenuBar: true,
    ...checkWindowOptions,
    webPreferences: {
      preload: fileURLToPath(new URL("./server-boards-preload.cjs", import.meta.url)),
      contextIsolation: true,
      sandbox: true,
      ...checkWebPreferences,
      nodeIntegration: false,
    },
  });
  currentWindow = window;
  requests = new AbortController();
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.once("closed", () => {
    requests?.abort();
    requests = undefined;
    currentWindow = undefined;
  });
  try {
    await window.loadFile(fileURLToPath(page));
  } catch (error) {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  }
}
