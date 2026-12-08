import { createReadStream, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { CodexRpcRejection } from "./codex-rpc.ts";

export function missingCodexThread(message: string | undefined, threadId: string | undefined) {
  return Boolean(threadId && message === "no rollout found for thread id " + threadId);
}

export function unloadedCodexThread(error: unknown, threadId: string) {
  return error instanceof CodexRpcRejection &&
    (error.message === "thread not loaded" || error.message === "thread not loaded: " + threadId);
}

type SavedTurn = {
  id: string;
  status: string;
  completedAt?: number | null;
  error?: { message?: string } | null;
  itemsView?: string;
  items: { type: string; clientId?: string; text?: string; phase?: string; tool?: string; server?: string; arguments?: unknown }[];
};

type TurnPage = { data: SavedTurn[]; nextCursor?: string | null };
type Request = <R>(method: string, params: object) => Promise<R>;
export type TurnReference = { threadId: string; clientId: string; turnId?: string };
export type RolloutEvidence = { path: string; stamp: string | undefined };

export class InterruptedCodexTurn extends Error {}
export const queuedRequestMissing = "The queued request was not found in the Codex turn history.";
export const lastTurnUnconfirmed = "Codex has not confirmed the last turn's completion.";

function latestExecutorTurns(request: Request, threadId: string, itemsView: "notLoaded" | "full") {
  return request<TurnPage>("thread/turns/list", {
    threadId, sortDirection: "desc", limit: 1, itemsView,
  });
}

async function latestExecutorTurn(request: Request, threadId: string, itemsView: "notLoaded" | "full") {
  const { data } = await latestExecutorTurns(request, threadId, itemsView);
  return data[0];
}

export async function confirmLatestExecutorTurn(request: Request, threadId: string, status?: string) {
  const turn = status === "idle" ? await latestExecutorTurn(request, threadId, "notLoaded") : undefined;
  if (!turn || !Number.isFinite(turn.completedAt) || !["completed", "failed", "interrupted"].includes(turn.status)) {
    throw Object.assign(new Error("Codex has not confirmed that the latest turn in the saved chat has ended."),
      { code: "CODEX_START_UNCONFIRMED" });
  }
}

function matchesQueuedRequest(turn: SavedTurn, queued: { clientId?: string; turnId?: string }) {
  if (queued.turnId && turn.id !== queued.turnId) return false;
  if (queued.clientId === undefined) return queued.turnId === turn.id;
  // Later user messages in this turn can have their own IDs from turn/steer.
  const origin = Array.isArray(turn.items) ? turn.items.find(item => item.type === "userMessage") : undefined;
  if (!queued.turnId) return origin?.clientId === queued.clientId;
  if (origin?.clientId && origin.clientId !== queued.clientId) {
    throw new Error("The queued turn belongs to another client request.");
  }
  return true;
}

export function rolloutStamp(path: string) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (stat?.isFile()) return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

export async function findQueuedTurn(request: Request,
  threadId: string, queued: { clientId?: string; turnId?: string; requireCompletion?: boolean; requireTerminal?: boolean },
  allowMissingThread = false, firstPage?: TurnPage): Promise<SavedTurn | undefined> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  let active = false;
  try {
    do {
      const page: TurnPage = firstPage ?? await request<TurnPage>("thread/turns/list", {
        threadId, cursor, sortDirection: "desc", limit: 10, itemsView: "full",
      });
      firstPage = undefined;
      for (const turn of page.data) {
        const completeItems = Array.isArray(turn.items) && turn.itemsView !== "summary" && turn.itemsView !== "notLoaded";
        if (!completeItems && (queued.requireCompletion || turn.id !== queued.turnId)) {
          throw new Error("Codex returned incomplete turn history.");
        }
        if (matchesQueuedRequest(turn, queued)) {
          if (queued.requireCompletion && turn.status !== "inProgress" && !Number.isFinite(turn.completedAt)) {
            if (turn.id === queued.turnId && turn.itemsView === "full" && turn.status === "interrupted" && turn.completedAt === null) {
              throw new InterruptedCodexTurn("Codex has not confirmed the queued turn's completion.");
            }
            throw new Error("Codex has not confirmed the queued turn's completion.");
          }
          return turn;
        }
        if (queued.requireTerminal && (!Number.isFinite(turn.completedAt) ||
            !["completed", "failed", "interrupted"].includes(turn.status))) {
          throw new Error("Codex has not confirmed the completion of a newer turn in the chat.");
        }
        active ||= turn.status === "inProgress";
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && seen.has(cursor)) throw new Error("Codex repeated a turn history cursor.");
      if (cursor) seen.add(cursor);
    } while (cursor);
    if (queued.turnId || active) throw new Error("Codex has not confirmed the queued turn in history.");
  } catch (error) {
    if (allowMissingThread && error instanceof CodexRpcRejection && missingCodexThread(error.message, threadId)) throw error;
    throw Object.assign(new Error((error as Error).message, { cause: error }), { code: "CODEX_START_UNCONFIRMED" });
  }
}

async function rolloutStartedTurn(path: string, reference: { threadId: string; turnId: string }, signal: AbortSignal) {
  const input = createReadStream(path, { encoding: "utf8", signal });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let sessionVerified = false;
  let lastStart: string | undefined;
  try {
    for await (const line of lines) {
      const { type, payload } = JSON.parse(line) as {
        type?: string;
        payload?: { id?: string; type?: string; turn_id?: string };
      };
      if (!sessionVerified) {
        if (type !== "session_meta" || payload?.id !== reference.threadId) return false;
        sessionVerified = true;
      } else if (type === "event_msg" && payload?.type === "task_started") {
        lastStart = payload.turn_id;
      }
    }
    return sessionVerified && lastStart === reference.turnId;
  } finally {
    lines.close();
    input.destroy();
  }
}

export async function confirmExecutorTurn(request: Request, reference: TurnReference | { threadId: string }, signal: AbortSignal,
  observeRollout: (evidence: RolloutEvidence) => void, allowCrashRecovery: boolean, allowActive = false) {
  const threadId = reference.threadId;
  const metadata = await request<{ thread: { id: string; path?: string | null } }>("thread/read", {
    threadId, includeTurns: false,
  });
  if (metadata.thread.id !== threadId) throw new Error("Codex returned an unexpected thread ID.");
  const path = metadata.thread.path;
  if (path && isAbsolute(path)) observeRollout({ path, stamp: rolloutStamp(path) });
  const terminal = (turn: SavedTurn | undefined) => turn && Number.isFinite(turn.completedAt) &&
    ["completed", "failed", "interrupted"].includes(turn.status);
  const interruptedWithoutCompletion = (turn: SavedTurn | undefined) =>
    turn?.status === "interrupted" && turn.completedAt === null;
  if (!("clientId" in reference)) {
    const previous = await latestExecutorTurn(request, threadId, "notLoaded").catch(error => {
      if (unloadedCodexThread(error, threadId)) return "unloaded" as const;
      throw error;
    });
    const canRecoverCrash = allowCrashRecovery && (previous === "unloaded" || interruptedWithoutCompletion(previous));
    if (previous !== "unloaded" && !terminal(previous) && !canRecoverCrash) {
      throw new Error(lastTurnUnconfirmed);
    }
    const { thread } = await request<{ thread: { id: string; path?: string | null; status?: { type: string } } }>(
      "thread/resume", { threadId, excludeTurns: true, permissions: ":read-only" });
    if (thread.id !== threadId || thread.status?.type !== "idle") {
      throw new Error("Codex did not confirm that the saved chat is idle.");
    }
    const current = await latestExecutorTurn(request, threadId, "notLoaded");
    if (previous === "unloaded" || current?.id === previous?.id) {
      if (terminal(current)) return "terminal";
      // Older queue entries have only the thread. Match its newest turn to the
      // local rollout while holding Codex's writer lock.
      if (canRecoverCrash && current?.id && interruptedWithoutCompletion(current) && thread.path && isAbsolute(thread.path)) {
        observeRollout({ path: thread.path, stamp: rolloutStamp(thread.path) });
        const confirmed = await latestExecutorTurn(request, threadId, "full");
        if (confirmed?.id === current.id && confirmed.itemsView === "full" && Array.isArray(confirmed.items) &&
            interruptedWithoutCompletion(confirmed) &&
            await rolloutStartedTurn(thread.path, { threadId, turnId: current.id }, signal)) return "crashed";
      }
    }
    throw new Error(lastTurnUnconfirmed);
  }
  const isCrash = (turn: SavedTurn | undefined): turn is SavedTurn => Boolean(turn?.id &&
    turn.itemsView === "full" && Array.isArray(turn.items) && interruptedWithoutCompletion(turn) &&
    matchesQueuedRequest(turn, reference));
  const firstPage = allowCrashRecovery && path && isAbsolute(path) ? await latestExecutorTurns(request, threadId, "full") : undefined;
  const latest = firstPage?.data[0];
  if (path && isCrash(latest) && await rolloutStartedTurn(path, { ...reference, turnId: latest.id }, signal)) {
    // A separate, read-only App Server can report a live writer's turn as
    // interrupted. Resume must acquire Codex's writer lock even without a turn.
    const { thread } = await request<{ thread: { id: string; path?: string | null; status?: { type: string } } }>(
      "thread/resume", { threadId, excludeTurns: true, permissions: ":read-only" });
    if (thread.id === threadId && thread.status?.type === "idle" && thread.path && isAbsolute(thread.path)) {
      observeRollout({ path: thread.path, stamp: rolloutStamp(thread.path) });
      const confirmed = await latestExecutorTurn(request, threadId, "full");
      if (isCrash(confirmed) && confirmed.id === latest.id &&
          await rolloutStartedTurn(thread.path, { ...reference, turnId: confirmed.id }, signal)) return "crashed";
    }
    throw new Error("Codex did not confirm the interrupted turn after acquiring the chat.");
  }
  const find = (page?: TurnPage) => findQueuedTurn(request, threadId, {
    ...reference, requireCompletion: true, requireTerminal: !allowActive,
  }, false, page);
  const turn = await find(firstPage).catch(async error => {
    if (!allowActive || !unloadedCodexThread(error.cause, threadId)) throw error;
    const { thread } = await request<{ thread: { id: string } }>(
      "thread/resume", { threadId, excludeTurns: true, permissions: ":read-only" });
    if (thread.id !== threadId) throw new Error("Codex returned an unexpected thread ID.");
    return find();
  });
  if (!turn) throw new Error(queuedRequestMissing);
  if (allowActive && turn.status === "inProgress") return "active" as const;
  if (!terminal(turn)) {
    throw new Error("Codex has not confirmed the queued turn's completion.");
  }
  if (allowActive && turn.items.every(item => item.type === "userMessage")) {
    if (turn.items[0]?.clientId !== reference.clientId) {
      throw new Error("Codex did not return the original user message for the queued turn.");
    }
    return "without-execution" as const;
  }
  return "terminal";
}
