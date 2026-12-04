import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAttachment, readTask } from "./archive.ts";
import { managerGoalState } from "./manager-goal.ts";
import { TaskboardError, codexThreadPattern, maxAttachmentBytes } from "./model.ts";
import type { Task } from "./model.ts";
import { BoardStore, locateBoard, sha256, withLock } from "./storage.ts";

const segment = /^[a-z0-9_-]{1,64}$/i;
const localAddresses = ["127.0.0.1", "localhost", "[::1]"];

export async function sharedBoardRequest(route: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const configured = process.env.AI_TASKBOARD_SERVER_URL;
  const key = process.env.AI_TASKBOARD_SERVER_KEY;
  if (!configured || !key) {
    throw new TaskboardError("SERVER_CONFIGURATION", "Set AI_TASKBOARD_SERVER_URL and AI_TASKBOARD_SERVER_KEY.");
  }
  if (!route.split("/").every(part => segment.test(part))) {
    throw new TaskboardError("INVALID_INPUT", "Use a server route such as boards or boards/team/snapshot.");
  }
  let address: URL;
  try {
    address = new URL(configured);
  } catch {
    throw new TaskboardError("SERVER_CONFIGURATION", "Invalid server address.");
  }
  const secure = address.protocol === "https:" ||
    (address.protocol === "http:" && localAddresses.includes(address.hostname));
  if (!secure || address.username || address.password || address.search || address.hash || address.pathname !== "/") {
    throw new TaskboardError("SERVER_CONFIGURATION", "Use an HTTPS server origin or an HTTP loopback origin.");
  }
  let response: Response;
  let result: unknown;
  try {
    response = await fetch(new URL(route, address), {
      method: "POST",
      headers: { "Authorization": "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(input),
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(signal ? 5000 : 60_000), ...(signal ? [signal] : [])]),
    });
    result = await response.json();
  } catch {
    throw new TaskboardError("SERVER_UNAVAILABLE", "The shared board server did not return a valid response.");
  }
  if (!response.ok) {
    const reason = result && typeof result === "object" && "error" in result && typeof result.error === "string"
      ? result.error : "request rejected";
    const code = response.status === 409 && reason === "revision" ? "REVISION_CONFLICT" : "SERVER_REJECTED";
    throw new TaskboardError(code, `Server returned ${response.status} (${reason}).`, { status: response.status, reason });
  }
  return result;
}

function snapshotCard(store: BoardStore, card: Task, archived: boolean, scratch: string, objects: Set<string>) {
  const attachmentObjects = Object.fromEntries(card.attachments.map(attachment => {
    const resolved = readAttachment(store, card.id, { file: attachment.file });
    const bytes = "base64" in resolved
      ? Buffer.from(resolved.base64, "base64") : readFileSync(resolved.path);
    const checksum = sha256(bytes);
    if (bytes.length > maxAttachmentBytes || bytes.length !== attachment.bytes || checksum !== attachment.sha256) {
      throw new TaskboardError("ATTACHMENT_CHANGED", `Could not verify attachment ${attachment.file} on ${card.id}.`);
    }
    if (!objects.has(checksum)) {
      writeFileSync(join(scratch, checksum), bytes, { flag: "wx", mode: 0o600 });
      objects.add(checksum);
    }
    return [attachment.file, checksum];
  }));
  const {
    workingDirectory, codexThreadId, discussionThread, codexServiceThreads,
    codexArchivePending, codexArchiveRetry, codexArchiveReconciled,
    goalThreadId, managerGoalId,
    limitChatContinuation, toolGrants, artifacts, acceptanceWait, git, ...shared
  } = card;
  return {
    ...shared,
    git: git && { target: git.target, base: git.base, branch: git.branch, submission: git.submission, accepted: git.accepted },
    attachments: card.attachments.map(({ name, file, bytes, sha256 }) => ({ name, file, bytes, sha256 })),
    history: card.history.map(({ chat, previousCodexThreadId, runThreadId, run, expertSkillProof, expertStageRun, ...event }) => ({
      ...event,
      expertStageRun: expertStageRun && {
        phase: expertStageRun.phase,
        key: expertStageRun.key,
        state: expertStageRun.state,
        result: expertStageRun.result,
        fallback: expertStageRun.fallback,
        targetHead: expertStageRun.targetHead,
      },
      chat: chat && { model: chat.model, effort: chat.effort, usage: chat.usage, commentary: chat.commentary },
    })),
    attachmentObjects,
    archived,
    archivedAt: store.index.archive[card.id]?.archivedAt,
  };
}

export async function migrateSharedBoard(project: string, board: string): Promise<unknown> {
  if (!segment.test(board)) {
    throw new TaskboardError("INVALID_INPUT", "Provide the destination board ID.");
  }
  const location = locateBoard(project);
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-server-import-"));
  try {
    const snapshot = withLock(location.directory, () => {
      const store = new BoardStore(location);
      const objects = new Set<string>();
      const cards = [
        ...Object.keys(store.index.tasks).sort().map(id => snapshotCard(store, readTask(store, id), false, scratch, objects)),
        ...Object.keys(store.index.archive).sort().map(id => snapshotCard(store, readTask(store, id), true, scratch, objects)),
      ];
      const goal = managerGoalState(location.root);
      return {
        version: 1,
        settings: store.index.settings,
        tags: store.index.tags ?? [],
        cards,
        objects: [...objects].sort(),
        goal: goal?.status === "active" ? goal.objective : undefined,
      };
    });
    const bytes = Buffer.from(JSON.stringify(snapshot));
    const checksum = sha256(bytes);
    for (const object of snapshot.objects) {
      await sharedBoardRequest(`boards/${board}/stage-object`, {
        sha256: object,
        content: readFileSync(join(scratch, object)).toString("base64"),
      });
    }
    const receipt = await sharedBoardRequest(`boards/${board}/import`, {
      sha256: checksum,
      manifest: bytes.toString("base64"),
    });
    if (!receipt || typeof receipt !== "object" || !("sha256" in receipt) || receipt.sha256 !== checksum) {
      throw new TaskboardError("SERVER_IMPORT", "The server did not confirm the expected manifest hash.");
    }
    return { board, sha256: checksum, cards: snapshot.cards.length, attachments: snapshot.objects.length };
  } finally {
    rmSync(scratch, { recursive: true });
  }
}

interface SavedManagerMessage {
  text?: string;
}

interface SavedManagerRun {
  lane?: string;
  message?: SavedManagerMessage;
  items?: Array<{
    type?: string;
    status?: string;
    phase?: string;
    text?: string;
    userMessage?: SavedManagerMessage;
  }>;
}

export async function migrateSharedBoardChat(project: string, board: string, input: Record<string, unknown>) {
  const { source, user, client, consent } = input;
  if (!segment.test(board) || typeof source !== "string" || !codexThreadPattern.test(source) ||
      typeof user !== "string" || !segment.test(user) || typeof client !== "string" || !segment.test(client) ||
      (consent !== undefined && (typeof consent !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(consent)))) {
    throw new TaskboardError("INVALID_INPUT", "Provide a source UUID and the destination user and client IDs.");
  }
  const { directory } = locateBoard(project);
  const location = join(directory, "manager-chat");
  let messages = 0;
  if (!existsSync(location)) return { board, user, client, messages };
  for (const file of readdirSync(location).filter(name => /^\d{13}-[0-9a-f-]{36}\.json$/i.test(name)).sort()) {
    const run = JSON.parse(readFileSync(join(location, file), "utf8")) as SavedManagerRun;
    if (run.lane && run.lane !== "chat") continue;
    const rows = [{ sender: "user", body: run.message?.text }];
    for (const item of run.items ?? []) {
      if (item.userMessage) {
        rows.push({ sender: "user", body: item.userMessage.text });
      } else if (item.type === "agentMessage" && item.status === "completed" && item.phase === "final_answer") {
        rows.push({ sender: "manager", body: item.text });
      }
    }
    for (const [index, row] of rows.entries()) {
      if (typeof row.body !== "string" || !row.body.trim()) continue;
      const points = Array.from(row.body);
      for (let offset = 0; offset < points.length; offset += 65536) {
        await sharedBoardRequest(`boards/${board}/private/import`, {
          user, client, consent, sender: row.sender,
          source: sha256(Buffer.from(JSON.stringify([source, file, index, offset]))),
          body: points.slice(offset, offset + 65536).join(""),
        });
        messages++;
      }
    }
  }
  return { board, user, client, messages };
}
