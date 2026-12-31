import { createHash } from "node:crypto";
import { lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { codexThreadPattern, taskIdPattern } from "./model.ts";
import type { RuntimeEntry } from "../desktop/board-runtime.ts";

interface Change {
  task?: string;
  attempt?: string;
  event: string;
  result: string;
  reason?: string;
  at?: string;
}

export function timelinePath(project: string) {
  const path = join(project, ".tasks", "timeline.sqlite");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw Error("Invalid journal");
  }
  return path;
}

// Never hold a connection between dispatcher passes or wait for a board lock here.
function append(project: string, changes: Change[]) {
  if (!changes.length) {
    return;
  }
  try {
    const db = new DatabaseSync(timelinePath(project));
    try {
      db.exec(`PRAGMA busy_timeout=25;
        PRAGMA synchronous=NORMAL;
        PRAGMA trusted_schema=OFF;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT, attempt TEXT,
          event TEXT, result TEXT, reason TEXT, at TEXT
        );
        CREATE INDEX IF NOT EXISTS attempt_events ON events(attempt, event);
        CREATE INDEX IF NOT EXISTS task_events ON events(task, event);`);
      const insert = db.prepare("INSERT INTO events(task,attempt,event,result,reason,at) VALUES(?,?,?,?,?,?)");
      const latest = db.prepare("SELECT result, reason, at FROM events WHERE task IS ? AND event=? ORDER BY seq DESC LIMIT 1");
      const outcome = db.prepare("SELECT result FROM events WHERE attempt=? AND event='provider' ORDER BY seq DESC LIMIT 1");
      const at = new Date().toISOString();
      for (const change of changes) {
        const task = change.task?.replace(/^(review|draft|review-retry):/, "");
        const key = task && taskIdPattern.test(task) ? task : null;
        const attempt = change.attempt && codexThreadPattern.test(change.attempt) ? change.attempt : null;
        const { event, result } = change;
        if (event === "dispatch" || event === "dependencies" ||
            ["review-handoff", "review-queued", "review-waiting", "review-attempt", "review-started"].includes(event)) {
          const previous = latest.get(key, event);
          if (previous?.result === result && previous.reason === (change.reason ?? null)) {
            change.at = String(previous.at);
            continue;
          }
          change.at = at;
        }
        if (event === "admission") {
          const previous = result === "granted" ? undefined : latest.get(key, event);
          if (previous?.result === result && previous.reason === change.reason) {
            continue;
          }
          insert.run(key, attempt, "request", "received", change.reason ?? null, at);
        }
        const provider = attempt && (event === "provider" || event === "release") ? outcome.get(attempt)?.result : undefined;
        if (event === "release" && (!provider || provider === "running")) {
          insert.run(key, attempt, "provider", "unknown", "no-confirmation", at);
        }
        if (event === "provider" && attempt && provider === result) {
          continue;
        }
        insert.run(key, attempt, event, result, change.reason ?? null, at);
        if (event === "admission" && result !== "granted") {
          insert.run(key, attempt, "retry", result === "rejected" ? "none" : "waiting", change.reason ?? null, at);
        }
      }
      db.exec("DELETE FROM events WHERE seq <= (SELECT max(seq) FROM events) - 4096; COMMIT");
    } finally {
      db.close();
    }
  } catch {
    try {
      writeFileSync(join(project, ".tasks", "timeline.gap"), new Date().toISOString(), { flag: "wx" });
    } catch {
      // A read-only board can also prevent creation of the first gap marker.
    }
  }
}

export function recordLaunchChanges(project: string, changes: Change[]) {
  append(project, changes);
}

export function recordAcceptancePhase(project: string, task: { id: string; revision: number },
  result: "queued" | "deferred" | "started" | "checking" | "checks-passed" | "checks-failed" | "merging" | "accepted" | "failed",
  reason?: string) {
  append(project, [{ task: task.id, event: "acceptance", result,
    reason: "r" + task.revision + (reason ? " " + reason : "") }]);
}

export function recordProvider(project: string, task: string, attempt: string | undefined, result: string) {
  const status = ["completed", "failed", "interrupted", "running", "rejected"].includes(result) ? result : "unknown";
  append(project, [{ task, attempt, event: "provider", result: status }]);
}

export function recordCheck(project: string, task: string, result: "ran" | "independent" | "reused",
  tree: string, rule: string, inputs: unknown, environment: unknown, durationMs: number, comparison?: string,
  origin?: { stage: string; id: string; started: number }, timing?: {
    id: string;
    started: number;
    executionStart?: number;
    queueStart?: number;
    queueEnd?: number;
    wslWaitStart?: number;
    wslWaitMs?: number;
  }) {
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const fields = [hash(rule), tree, hash(inputs), hash(environment), durationMs];
  if (timing) {
    fields.push(timing.started, timing.executionStart ?? "", timing.queueStart ?? "", timing.queueEnd ?? "",
      timing.wslWaitStart ?? "", timing.wslWaitMs ?? "");
  }
  const reason = fields.join(":");
  const changes = [{ event: "check", task, attempt: timing?.id, result, reason }] as Change[];
  if (comparison) {
    const source = origin ? [hash(rule), origin.stage, origin.id, origin.started].join(":") : hash(rule);
    changes.push({ event: "review-merge", task, result: comparison, reason: source });
  }
  append(project, changes);
}

export function recordCapacity(project: string, free: number | null, state: "paused" | "empty" | "ready" | "unknown",
  initial = false) {
  append(project, [{ event: initial ? "capacity-start" : "capacity", result: state, reason: free === null ? "unknown" : String(free) }]);
}

export function recordBoardChange(project: string, event: "goal" | "settings") {
  append(project, [{ event, result: "saved" }]);
}

export function recordRecovery(project: string, task: string, attempt: string) {
  append(project, [{ task, attempt, event: "recovery", result: "requested" }]);
}

export function recordDelivery(project: string, task: string, sequence: number, result: "confirmed" | "retry") {
  append(project, [{ task, event: "delivery", result, reason: "message:" + sequence }]);
}

const admissionResults = {
  "revision-mismatch": "rejected",
  denied: "rejected",
  "write-probe": "deferred",
  routing: "deferred",
  "queue-paused": "deferred",
  "auto-disabled": "deferred",
  maintenance: "busy",
  "draft-busy": "busy",
  "task-busy": "busy",
  "slot-limit": "busy",
};

export type AdmissionFailure = keyof typeof admissionResults;

export function recordAdmissionFailure(project: string, task: string | undefined, attempt: string, reason: AdmissionFailure) {
  append(project, [{ task, attempt, event: "admission", result: admissionResults[reason], reason }]);
}

function stoppedReason(queue: RuntimeEntry) {
  if (queue.stoppedTurn) {
    return "stopped";
  }
  if (queue.reviewRetry?.exhausted) {
    return "review-exhausted";
  }
}

function pendingReason(queue: RuntimeEntry) {
  if (queue.budgetPaused) {
    return "budget";
  }
  if (queue.quotaPaused) {
    return "quota";
  }
  if (queue.resumeOnReopen) {
    return "reopen";
  }
  if (queue.turnRecovery) {
    return "recovery";
  }
  if (queue.writerRetryAt) {
    return "writer-busy";
  }
  if (queue.routingRetryAt) {
    return "routing";
  }
  if (queue.writeProbeRetry) {
    return "write-probe";
  }
  return "pending-request";
}

export function recordTransitions(project: string, before: RuntimeEntry[], after: RuntimeEntry[]) {
  const changes: Change[] = [];
  for (const entry of before) {
    if (after.some(item => item.id === entry.id && item.kind === entry.kind)) {
      continue;
    }
    const { task, id: attempt } = entry;
    if (entry.kind === "slot") {
      const queue = after.find(item => (item.kind === "queue" && item.task === task) ||
        (item.kind === "review-retry" && item.task === task?.replace(/^review:/, "review-retry:")));
      changes.push({ task, attempt, event: "release", result: "released" });
      const stopped = queue ? stoppedReason(queue) : undefined;
      if (queue && !stopped) {
        changes.push({ task, attempt, event: "retry", result: "queued", reason: pendingReason(queue) });
      } else {
        const reason = stopped ?? (entry.launchStopped || entry.stoppedTurn ? "stopped" : "no-pending-request");
        changes.push({ task, attempt, event: "retry", result: "none", reason });
      }
    } else if (entry.kind === "queue" || entry.kind === "review-retry") {
      changes.push({ task, event: entry.kind, result: "removed" });
    }
  }
  for (const entry of after) {
    const previous = before.find(item => item.id === entry.id && item.kind === entry.kind);
    const { task } = entry;
    const attempt = entry.kind === "queue"
      ? after.find(item => item.kind === "slot" && item.task === task && item.owner === process.pid)?.id
      : entry.id;
    if (!previous && entry.kind === "slot") {
      const role = entry.role === "executor" || entry.role === "reviewer" ? entry.role : undefined;
      changes.push({ task, attempt, event: "admission", result: "granted", reason: role });
    }
    if (entry.kind === "queue" || entry.kind === "review-retry") {
      const reason = stoppedReason(entry);
      if (!previous || previous.revision !== entry.revision || stoppedReason(previous) !== reason) {
        changes.push({ task, event: entry.kind, result: reason ? "stopped" : "queued", reason });
      }
    }
    if (entry.resumeOnReopen && !previous?.resumeOnReopen) {
      changes.push({ task, event: "restart", result: "pending", reason: "reopen" });
    }
    if (entry.stoppedTurn && !previous?.stoppedTurn) {
      changes.push({ task, attempt, event: "stop", result: "requested" });
    }
    if (entry.turnRequest?.turnId && previous?.turnRequest?.turnId !== entry.turnRequest.turnId) {
      changes.push({ task, attempt, event: "turn", result: "bound" });
    }
  }
  append(project, changes);
}
