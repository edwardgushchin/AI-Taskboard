import { open } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { codexThreadPattern } from "../cli/model.ts";
import { exists } from "../cli/storage.ts";
import { dailyWindow } from "./codex-daily-budget.ts";
import { projectPath } from "./project-tabs.ts";

type Thread = { id: string; cwd: string; updatedAt: number; path?: string | null };
type ThreadPage = {
  data: Thread[];
  nextCursor?: string | null;
};
const executorPrompt = /^Выполни задачу AI Taskboard T-\d+ в назначенной рабочей папке\.\r?\nКорень доски: ([^\r\n]+)\r?\n/;
const rolloutPrefixBytes = 2 * 1024 * 1024;

function hasJournal(project: string) {
  const storage = join(project, ".tasks");
  return exists(join(storage, "board.json")) && exists(join(storage, "codex-daily-usage"));
}

function boardWithUsage(cwd: string) {
  if (!isAbsolute(cwd) || cwd.includes("\0")) return;
  for (let path = cwd; ; path = dirname(path)) {
    if (hasJournal(path)) return projectPath(path);
    if (dirname(path) === path) return;
  }
}

async function boardFromRollout(thread: Thread, prefix: Buffer) {
  const path = thread.path;
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) return;
  const file = await open(path, "r");
  let length = 0;
  try {
    while (length < prefix.length) {
      const { bytesRead } = await file.read(prefix, length, prefix.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
  } finally {
    await file.close();
  }
  const truncated = length > rolloutPrefixBytes && prefix[rolloutPrefixBytes] !== 0x0a;
  if (truncated) {
    // Only the line crossing the byte limit is incomplete. Keep real EOF lines without LF.
    length = prefix.lastIndexOf(0x0a, rolloutPrefixBytes - 1) + 1;
  }
  let verified = false;
  const bytes = prefix.subarray(0, length);
  for (let offset = 0; offset < bytes.length;) {
    const newline = bytes.indexOf(0x0a, offset);
    const end = newline === -1 ? bytes.length : newline;
    const { type, payload } = JSON.parse(bytes.toString("utf8", offset, end)) as {
      type?: string;
      payload?: { id?: string; type?: string; message?: string; role?: string; content?: { type: string; text?: string }[] };
    };
    offset = end + 1;
    if (!verified) {
      if (type !== "session_meta" || payload?.id !== thread.id) {
        throw new Error("The local Codex session does not match the indexed thread.");
      }
      verified = true;
      continue;
    }
    let prompt: string | undefined;
    const userEvent = type === "event_msg" && payload?.type === "user_message";
    if (userEvent) {
      prompt = payload?.message;
    } else if (type === "response_item" && payload?.type === "message" && payload.role === "user") {
      prompt = payload.content?.find(item => item.type === "input_text")?.text;
    }
    const project = typeof prompt === "string" ? executorPrompt.exec(prompt)?.[1] : undefined;
    if (project && isAbsolute(project) && !project.includes("\0") && hasJournal(project)) {
      return projectPath(project);
    }
    // User-role response items can contain generated context before the first actual input.
    if (userEvent) return typeof prompt === "string" && !project ? null : undefined;
  }
  if (!verified && !truncated) throw new Error("The local Codex session header is unavailable.");
}

export async function discoverBudgetBoards(now: number,
  pageFor: (archived: boolean, cursor: string | null) => Promise<ThreadPage>,
  hasCharge: (project: string, threadId: string) => boolean | { unverified: Error },
  register: (project: string) => void,
  reportIssue?: (issue: { threadId: string; project?: string; path?: string | null; error: unknown }) => void) {
  const { startsAt } = dailyWindow(now);
  const found = new Set<string>();
  const byCwd = new Map<string, string | undefined>();
  let rolloutPrefix: Buffer | undefined;
  let complete = true;
  function incomplete(thread: Thread, error: unknown, project?: string) {
    complete = false;
    reportIssue?.({ threadId: thread.id, project, path: thread.path, error });
  }
  function saveCharge(project: string, thread: Thread, charge: ReturnType<typeof hasCharge>) {
    if (!charge) return;
    if (!found.has(project)) {
      register(project);
      found.add(project);
    }
    if (typeof charge === "object") incomplete(thread, charge.unverified, project);
  }
  async function inspectThread(thread: Thread) {
    let cwdBoard: string | undefined;
    let charge: ReturnType<typeof hasCharge> | undefined;
    let cwdIssue: { error: unknown } | undefined;
    try {
      if (!byCwd.has(thread.cwd)) byCwd.set(thread.cwd, boardWithUsage(thread.cwd));
      cwdBoard = byCwd.get(thread.cwd);
      if (cwdBoard) charge = hasCharge(cwdBoard, thread.id);
    } catch (error) {
      cwdIssue = { error };
    }
    let project = cwdBoard;
    try {
      if (cwdBoard && charge) {
        saveCharge(cwdBoard, thread, charge);
        return;
      }
      rolloutPrefix ??= Buffer.allocUnsafe(rolloutPrefixBytes + 1);
      const rolloutBoard = await boardFromRollout(thread, rolloutPrefix);
      if (rolloutBoard === null) return;
      if (rolloutBoard && rolloutBoard !== cwdBoard) {
        project = rolloutBoard;
        saveCharge(project, thread, hasCharge(project, thread.id));
        return;
      }
    } catch (error) {
      incomplete(thread, error, project);
    }
    // A failed lookup is still material if the rollout points to the same board
    // or did not resolve whether the directory belongs to this thread.
    if (cwdIssue && project === cwdBoard) incomplete(thread, cwdIssue.error, cwdBoard);
  }
  for (const archived of [false, true]) {
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = await pageFor(archived, cursor);
      for (const thread of page.data) {
        const { id, cwd, updatedAt } = thread;
        if (updatedAt < Math.floor(startsAt / 1000)) break;
        if (typeof cwd !== "string" || !codexThreadPattern.test(id)) continue;
        await inspectThread(thread);
      }
      const last = page.data.at(-1);
      cursor = last && last.updatedAt >= Math.floor(startsAt / 1000) ? page.nextCursor ?? null : null;
      if (cursor) {
        if (cursors.has(cursor)) throw new Error("Codex returned a repeated thread list cursor.");
        cursors.add(cursor);
      }
    } while (cursor);
  }
  return complete;
}
