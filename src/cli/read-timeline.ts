import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readStageRunHistory } from "../desktop/stage-run-history.ts";
import { readTask } from "./archive.ts";
import { codexThreadPattern, taskIdPattern, TaskboardError } from "./model.ts";
import { BoardStore, exists, type BoardLocation } from "./storage.ts";
import { timelinePath } from "./timeline.ts";

interface Event {
  at: string;
  id: string;
  task?: string;
  attempt?: string;
  source: string;
  event: string;
  result: string;
  reason?: string;
}

const actions = new Set(("create update approve start resume progress pause block unblock cancel accept submit review " +
  "review-note review-approve request-changes return-to-draft comment message coordination chat checklist " +
  "expert-stage expert-plan archive restore cleanup run-log stop restart error attachment tag milestone " +
  "draft-discussion draft-discussion-queued draft-discussion-failed child-work").split(" "));
const types = new Set(["agentMessage", "userMessage", "commandExecution", "fileChange", "mcpToolCall",
  "reasoning", "webSearch", "turn", "error", "tool", "message", "plan"]);
const statuses = new Set(["completed", "failed", "interrupted", "inProgress", "running", "pending",
  "cancelled", "started", "error", "success", "stopped", "in_progress"]);

function timestamp(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) {
    return;
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time)) {
    return;
  }
  const canonical = new Date(time).toISOString();
  if (canonical === value || canonical.replace(".000Z", "Z") === value) {
    return canonical;
  }
}

export function readTimeline(location: BoardLocation, task: string | undefined, filter: Record<string, unknown>) {
  const { attempt } = filter;
  const from = timestamp(filter.from);
  const to = timestamp(filter.to);
  if ((task !== undefined && !taskIdPattern.test(task)) ||
      (attempt !== undefined && (typeof attempt !== "string" || !codexThreadPattern.test(attempt))) ||
      ("from" in filter && !from) || ("to" in filter && !to) || (from && to && from > to) ||
      Object.keys(filter).some(key => !["from", "to", "attempt"].includes(key))) {
    throw new TaskboardError("INVALID_INPUT", "Use a task ID, attempt UUID and ordered UTC from/to timestamps.");
  }

  const board = createHash("sha256").update(location.root).digest("hex").slice(0, 24);
  const events: Event[] = [];
  const queued = new Set<string>();
  const ranges: Record<string, { from: string; to: string }> = {};
  const gaps = new Set<string>();
  function compare(a: Event, b: Event) {
    if (a.at !== b.at) {
      return a.at < b.at ? -1 : 1;
    }
    if (a.id === b.id) {
      return 0;
    }
    return a.id < b.id ? -1 : 1;
  }
  function add(row: Event) {
    if ((task && row.task !== task) || (attempt && row.attempt !== attempt)) {
      return;
    }
    const at = timestamp(row.at);
    if (!at) {
      gaps.add(row.source + ":missing-time");
      return;
    }
    const range = ranges[row.source] ??= { from: at, to: at };
    if (at < range.from) {
      range.from = at;
    }
    if (at > range.to) {
      range.to = at;
    }
    if ((from && at < from) || (to && at > to)) {
      return;
    }
    events.push({ ...row, at });
    if (events.length >= 8192) {
      events.sort(compare).splice(0, 4096);
      gaps.add("result:limited");
    }
  }

  try {
    if (exists(join(location.directory, "timeline.gap"))) {
      gaps.add("runtime:write-failed");
    }
    const db = new DatabaseSync(timelinePath(location.root), { readOnly: true });
    try {
      for (const row of db.prepare("SELECT * FROM events ORDER BY seq").iterate()) {
        const { seq, event, task, attempt, at, result, reason } = row;
        if (Number(seq) > 4096) {
          gaps.add("runtime:rotated");
        }
        if (event === "review-queued") {
          queued.add(task + "/" + reason);
        }
        const source = event === "settings" || event === "goal" ? event : "runtime";
        add({ id: "runtime:" + String(seq).padStart(16, "0"), source, at, task, attempt, event, result,
          reason: event === "check" ? undefined : reason } as Event);
      }
    } finally {
      db.close();
    }
  } catch {
    gaps.add("runtime:unavailable");
  }

  const store = new BoardStore(location);
  const ids = task ? [task] : [...Object.keys(store.index.tasks), ...Object.keys(store.index.archive)];
  for (const id of ids) {
    if (!attempt) {
      try {
        const card = readTask(store, id);
        card.history.forEach((item, index) => {
          add({ task: id, source: "history", at: item.at, id: id + ":" + String(index + 1).padStart(10, "0"),
            event: actions.has(item.action) ? item.action : "change", result: "recorded",
            reason: item.action === "submit" && !queued.has(id + "/submit:" + (index + 1))
              ? "review-wait-unknown" : undefined });
        });
      } catch {
        gaps.add("history:unavailable");
      }
    }
    try {
      readStageRunHistory(location.root, id, (source, file, items) => {
        const session = basename(file, ".json");
        if (attempt && attempt !== session) {
          return;
        }
        if (!items?.length) {
          gaps.add(source + ":unavailable");
        }
        items?.forEach((item, index) => {
          add({ task: id, source, attempt: session, at: item.at ?? "",
            id: [id, source, session, String(index).padStart(10, "0")].join(":"),
            event: types.has(item.type) ? item.type : "activity",
            result: statuses.has(item.status) ? item.status : "unknown" });
        });
      });
    } catch {
      gaps.add("stage:unavailable");
    }
  }
  if (!ranges.work && !ranges.review) {
    gaps.add("stage:no-records");
  }
  if (ranges.history || ranges.work || ranges.review) {
    gaps.add("legacy:transitions-not-guaranteed");
  }
  if (events.length > 4096) {
    gaps.add("result:limited");
  }
  return { board, ranges, gaps: [...gaps].sort(), events: events.sort(compare).slice(-4096) };
}
