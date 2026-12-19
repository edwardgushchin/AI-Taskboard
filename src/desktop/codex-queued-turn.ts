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
export const queuedRequestMissing = "Codex has no confirmed link between the queued request and a turn. Delivery is unknown.";
export const lastTurnUnconfirmed = "Codex has not confirmed the last turn's completion.";
const unreadableRollout = "The Codex session log could not be read completely. Request delivery is unknown.";

function latestExecutorTurns(request: Request, threadId: string, itemsView: "notLoaded" | "full") {
  return request<TurnPage>("thread/turns/list", {
    threadId, sortDirection: "desc", limit: 1, itemsView,
  });
}

async function latestExecutorTurn(request: Request, threadId: string, itemsView: "notLoaded" | "full") {
  const { data } = await latestExecutorTurns(request, threadId, itemsView);
  return data[0];
}

function terminalTurn(turn: SavedTurn | undefined) {
  return turn && Number.isFinite(turn.completedAt) && ["completed", "failed", "interrupted"].includes(turn.status);
}

export async function confirmResumedExecutorTurn(request: Request, threadId: string, status?: string, reference?: TurnReference) {
  if (reference) {
    if (status === "idle" && reference.threadId === threadId &&
        terminalTurn(await findQueuedTurn(request, threadId, { ...reference, requireCompletion: true, requireTerminal: true }))) {
      return;
    }
    throw Object.assign(new Error("Codex has not confirmed the queued turn's completion."), { code: "CODEX_START_UNCONFIRMED" });
  }
  const turn = status === "idle" ? await latestExecutorTurn(request, threadId, "notLoaded") : undefined;
  if (!terminalTurn(turn)) {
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
  threadId: string, queued: {
    clientId?: string; turnId?: string; requireCompletion?: boolean; requireTerminal?: boolean;
    resumedReviewer?: boolean;
    onMatch?: (turnId: string) => void;
  },
  allowMissingThread = false, firstPage?: TurnPage): Promise<SavedTurn | undefined> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  let active = false;
  let interruptedReview: SavedTurn | undefined;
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
          if (interruptedReview) {
            throw new Error("Multiple turns match the reviewer request.");
          }
          // A lost turn/start response leaves only the original user message ID.
          // Check older pages for a second match before starting another review.
          if (queued.resumedReviewer && !queued.turnId && queued.clientId && turn.id &&
              turn.status === "interrupted" && turn.itemsView === "full" &&
              (turn.completedAt === null || Number.isFinite(turn.completedAt))) {
            interruptedReview = turn;
            continue;
          }
          queued.onMatch?.(turn.id);
          if (queued.requireCompletion && turn.status !== "inProgress" && !Number.isFinite(turn.completedAt)) {
            if (turn.id === queued.turnId && turn.itemsView === "full" && turn.status === "interrupted" && turn.completedAt === null) {
              // Only the resumed reviewer owns the writer for this exact interrupted turn.
              if (queued.resumedReviewer) {
                return turn;
              }
              throw new InterruptedCodexTurn("Codex has not confirmed the queued turn's completion.");
            }
            throw new Error("Codex has not confirmed the queued turn's completion.");
          }
          return turn;
        }
        if (!interruptedReview && queued.requireTerminal && !terminalTurn(turn)) {
          throw new Error("Codex has not confirmed the completion of a newer turn in the chat.");
        }
        active ||= turn.status === "inProgress";
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && seen.has(cursor)) throw new Error("Codex repeated a turn history cursor.");
      if (cursor) seen.add(cursor);
    } while (cursor);
    if (interruptedReview) {
      queued.onMatch?.(interruptedReview.id);
      return interruptedReview;
    }
    if (queued.turnId || active) throw new Error("Codex has not confirmed the queued turn in history.");
  } catch (error) {
    if (allowMissingThread && error instanceof CodexRpcRejection && missingCodexThread(error.message, threadId)) throw error;
    throw Object.assign(new Error((error as Error).message, { cause: error }), { code: "CODEX_START_UNCONFIRMED" });
  }
}

async function readTurnRollout(path: string, reference: { threadId: string; clientId?: string; turnId?: string },
  signal: AbortSignal): Promise<{
  lastStart?: string; matchedTurn?: string; unreadable?: true; conflicting?: true;
} | undefined> {
  const input = createReadStream(path, { encoding: "utf8", signal });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let sessionVerified = false;
  let lastStart: string | undefined;
  let sawOrigin = false;
  let matchedTurn: string | undefined;
  try {
    for await (const line of lines) {
      const { type, payload } = JSON.parse(line) as {
        type?: string;
        payload?: {
          id?: string; type?: string; thread_id?: string; turn_id?: string;
          item?: { type?: string; client_id?: string };
        };
      };
      if (!sessionVerified) {
        if (type !== "session_meta" || payload?.id !== reference.threadId) return;
        sessionVerified = true;
      } else if (type === "event_msg" && payload?.type === "task_started" && typeof payload.turn_id === "string") {
        if (payload.turn_id !== lastStart) {
          lastStart = payload.turn_id;
          sawOrigin = false;
        }
      } else if (reference.clientId && !reference.turnId && type === "event_msg" && payload?.type === "item_completed" &&
          lastStart && payload.turn_id === lastStart && payload.thread_id === reference.threadId &&
          payload.item?.type === "UserMessage" && !sawOrigin) {
        sawOrigin = true;
        if (payload.item.client_id === reference.clientId) {
          if (matchedTurn && matchedTurn !== lastStart) {
            return { conflicting: true };
          }
          matchedTurn = lastStart;
        }
      }
    }
    if (sessionVerified) return { lastStart, matchedTurn };
  } catch {
    signal.throwIfAborted();
    return { unreadable: true };
  } finally {
    lines.close();
    input.destroy();
  }
}

export async function confirmExecutorTurn(request: Request, reference: TurnReference | { threadId: string }, signal: AbortSignal,
  observeRollout: (evidence: RolloutEvidence) => void, allowCrashRecovery: boolean, allowActive = false,
  bindTurn?: (turnId: string) => void) {
  const threadId = reference.threadId;
  const legacy = !("clientId" in reference);
  const metadata = await request<{ thread: { id: string; path?: string | null; status?: { type: string } } }>(
    "thread/read", { threadId, includeTurns: false }).catch(error => {
    if (legacy && (unloadedCodexThread(error, threadId) ||
        (error instanceof CodexRpcRejection && missingCodexThread(error.message, threadId)))) {
      return undefined;
    }
    throw error;
  });
  if (metadata && metadata.thread.id !== threadId) throw new Error("Codex returned an unexpected thread ID.");
  const path = metadata?.thread.path;
  const rolloutPath = path && isAbsolute(path) ? path : undefined;
  const stamp = rolloutPath ? rolloutStamp(rolloutPath) : undefined;
  if (rolloutPath) observeRollout({ path: rolloutPath, stamp });
  const interruptedWithoutCompletion = (turn: SavedTurn | undefined) =>
    turn?.status === "interrupted" && turn.completedAt === null;
  if (legacy) {
    if (metadata?.thread.status?.type === "active") {
      throw new Error(lastTurnUnconfirmed);
    }
    const previous = !metadata ? "unloaded" : await latestExecutorTurn(request, threadId, "notLoaded").catch(error => {
      if (unloadedCodexThread(error, threadId)) return "unloaded" as const;
      throw error;
    });
    const canRecoverCrash = allowCrashRecovery && (previous === "unloaded" || interruptedWithoutCompletion(previous));
    if (previous !== "unloaded" && !terminalTurn(previous) && !canRecoverCrash) {
      throw new Error(lastTurnUnconfirmed);
    }
    const resumed = await request<{ thread: { id: string; path?: string | null; status?: { type: string } } }>(
      "thread/resume", { threadId, excludeTurns: true, permissions: ":read-only" }).catch(error => {
      // Only a rejection from resume for this exact ID establishes a missing session.
      if (allowCrashRecovery && previous === "unloaded" && !stamp && (!path || (rolloutPath && !rolloutStamp(rolloutPath))) &&
          error instanceof CodexRpcRejection && missingCodexThread(error.message, threadId)) {
        return "missing" as const;
      }
      throw error;
    });
    if (resumed === "missing") {
      return resumed;
    }
    const { thread } = resumed;
    if (thread.id !== threadId || thread.status?.type !== "idle") {
      throw new Error("Codex did not confirm that the saved chat is idle.");
    }
    const current = await latestExecutorTurn(request, threadId, "notLoaded");
    if (previous === "unloaded" || current?.id === previous?.id) {
      if (terminalTurn(current)) return "terminal";
      // Older queue entries have only the thread. Match its newest turn to the
      // local rollout while holding Codex's writer lock.
      if (canRecoverCrash && current?.id && interruptedWithoutCompletion(current) && thread.path && isAbsolute(thread.path)) {
        observeRollout({ path: thread.path, stamp: rolloutStamp(thread.path) });
        const confirmed = await latestExecutorTurn(request, threadId, "full");
        if (confirmed?.id === current.id && confirmed.itemsView === "full" && Array.isArray(confirmed.items) &&
            interruptedWithoutCompletion(confirmed) &&
            (await readTurnRollout(thread.path, { threadId, turnId: current.id }, signal))?.lastStart === current.id) return "crashed";
      }
    }
    throw new Error(lastTurnUnconfirmed);
  }
  const rollout = !reference.turnId && rolloutPath && stamp
    ? await readTurnRollout(rolloutPath, reference, signal) : undefined;
  if (rollout?.conflicting) throw new Error("Codex recorded the queued request as the origin of multiple turns.");
  const resolved = rollout?.matchedTurn ? { ...reference, turnId: rollout.matchedTurn } : reference;
  const onMatch = reference.turnId ? undefined : bindTurn;
  const isCrash = (turn: SavedTurn | undefined): turn is SavedTurn => Boolean(turn?.id &&
    turn.itemsView === "full" && Array.isArray(turn.items) && interruptedWithoutCompletion(turn) &&
    matchesQueuedRequest(turn, resolved));
  const firstPage = allowCrashRecovery && rolloutPath ? await latestExecutorTurns(request, threadId, "full") : undefined;
  const latest = firstPage?.data[0];
  if (rolloutPath && isCrash(latest) &&
      (rollout ?? await readTurnRollout(rolloutPath, { ...reference, turnId: latest.id }, signal))?.lastStart === latest.id) {
    onMatch?.(latest.id);
    // A separate, read-only App Server can report a live writer's turn as
    // interrupted. Resume must acquire Codex's writer lock even without a turn.
    const { thread } = await request<{ thread: { id: string; path?: string | null; status?: { type: string } } }>(
      "thread/resume", { threadId, excludeTurns: true, permissions: ":read-only" });
    if (thread.id === threadId && thread.status?.type === "idle" && thread.path && isAbsolute(thread.path)) {
      observeRollout({ path: thread.path, stamp: rolloutStamp(thread.path) });
      const confirmed = await latestExecutorTurn(request, threadId, "full");
      if (isCrash(confirmed) && confirmed.id === latest.id &&
          (await readTurnRollout(thread.path, { ...resolved, turnId: confirmed.id }, signal))?.lastStart === confirmed.id) return "crashed";
    }
    throw new Error("Codex did not confirm the interrupted turn after acquiring the chat.");
  }
  const find = (page?: TurnPage) => findQueuedTurn(request, threadId, {
    ...resolved, requireCompletion: true, requireTerminal: !allowActive, onMatch,
  }, false, page);
  const turn = await find(firstPage).catch(async error => {
    if (!allowActive || !unloadedCodexThread(error.cause, threadId)) throw error;
    const { thread } = await request<{ thread: { id: string } }>(
      "thread/resume", { threadId, excludeTurns: true, permissions: ":read-only" });
    if (thread.id !== threadId) throw new Error("Codex returned an unexpected thread ID.");
    return find();
  });
  if (!turn) throw new Error(rollout?.unreadable ? unreadableRollout : queuedRequestMissing);
  if (allowActive && turn.status === "inProgress") return "active" as const;
  if (!terminalTurn(turn)) {
    throw new Error("Codex has not confirmed the queued turn's completion.");
  }
  if (allowActive && turn.items.every(item => item.type === "userMessage")) {
    if (turn.items[0]?.clientId === reference.clientId) return "without-execution" as const;
    // A prior recovery can have saved the turn ID while the history still
    // omits the origin's client ID. Recheck the durable origin in that case.
    const evidence = rollout ?? (reference.turnId && rolloutPath && stamp && turn.items.length
      ? await readTurnRollout(rolloutPath, { threadId, clientId: reference.clientId }, signal) : undefined);
    if (turn.items.length && evidence?.matchedTurn === turn.id) return "without-execution" as const;
    throw new Error("Codex did not return the original user message for the queued turn.");
  }
  return "terminal";
}
