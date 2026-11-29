import { dirname, isAbsolute, join } from "node:path";
import { codexThreadPattern } from "../cli/model.ts";
import { exists } from "../cli/storage.ts";
import { dailyWindow } from "./codex-daily-budget.ts";
import { projectPath } from "./project-tabs.ts";

type ThreadPage = {
  data: { id: string; cwd: string; updatedAt: number }[];
  nextCursor?: string | null;
};

function boardWithUsage(cwd: string) {
  if (!isAbsolute(cwd) || cwd.includes("\0")) return;
  for (let path = cwd; ; path = dirname(path)) {
    const storage = join(path, ".tasks");
    if (exists(join(storage, "board.json")) && exists(join(storage, "codex-daily-usage"))) return projectPath(path);
    if (dirname(path) === path) return;
  }
}

export async function discoverBudgetBoards(now: number,
  pageFor: (archived: boolean, cursor: string | null) => Promise<ThreadPage>,
  hasCharge: (project: string, threadId: string) => boolean) {
  const { startsAt } = dailyWindow(now);
  const found = new Set<string>();
  const byCwd = new Map<string, string | undefined>();
  for (const archived of [false, true]) {
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = await pageFor(archived, cursor);
      for (const { id, cwd, updatedAt } of page.data) {
        if (updatedAt < Math.floor(startsAt / 1000)) break;
        if (typeof cwd !== "string" || !codexThreadPattern.test(id)) continue;
        if (!byCwd.has(cwd)) byCwd.set(cwd, boardWithUsage(cwd));
        const project = byCwd.get(cwd);
        if (project && !found.has(project) && hasCharge(project, id)) found.add(project);
      }
      const last = page.data.at(-1);
      cursor = last && last.updatedAt >= Math.floor(startsAt / 1000) ? page.nextCursor ?? null : null;
      if (cursor) {
        if (cursors.has(cursor)) throw new Error("Codex returned a repeated thread list cursor.");
        cursors.add(cursor);
      }
    } while (cursor);
  }
  return [...found];
}
