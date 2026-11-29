import { createReadStream } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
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

async function boardFromRollout(thread: Thread) {
  const path = thread.path;
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) return;
  const input = createReadStream(path, { encoding: "utf8", end: 2 * 1024 * 1024 - 1 });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let verified = false;
  try {
    for await (const line of lines) {
      const { type, payload } = JSON.parse(line) as {
        type?: string;
        payload?: { id?: string; type?: string; message?: string; role?: string; content?: { type: string; text?: string }[] };
      };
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
      if (userEvent) return;
    }
    if (!verified) throw new Error("The local Codex session header is unavailable.");
  } finally {
    lines.close();
    input.destroy();
  }
}

export async function discoverBudgetBoards(now: number,
  pageFor: (archived: boolean, cursor: string | null) => Promise<ThreadPage>,
  hasCharge: (project: string, threadId: string) => boolean,
  register: (project: string) => void) {
  const { startsAt } = dailyWindow(now);
  const found = new Set<string>();
  const byCwd = new Map<string, string | undefined>();
  let complete = true;
  function confirm(project: string | undefined, id: string) {
    if (!project || found.has(project)) return Boolean(project);
    try {
      if (!hasCharge(project, id)) return false;
      register(project);
      found.add(project);
      return true;
    } catch {
      complete = false;
      return false;
    }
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
        if (!byCwd.has(cwd)) byCwd.set(cwd, boardWithUsage(cwd));
        const project = byCwd.get(cwd);
        // A task can run in another board's tree. An existing match only skips the rollout
        // when this exact thread is known to be charged there.
        if (project && !found.has(project) && confirm(project, id)) continue;
        try {
          confirm(await boardFromRollout(thread), id);
        } catch {
          complete = false;
        }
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
