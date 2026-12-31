import { readCheckLog } from "./check-log.ts";
import { checkProfile } from "../desktop/project-check-settings.ts";

export type Span = [number, number];
type Wait = { reason: string; cause: string; start: number; end: number | null; events: string[] };
type Attempt = {
  event: string;
  runId: string | null;
  command: string | null;
  result: string;
  repeat: boolean;
  at: number;
  beforeStartMs: number | null;
  execution: Span[];
};

function details() {
  return { attempts: [] as Attempt[], waits: [] as Wait[] };
}

const reasons = new Map([
  ["write-probe", "environment"], ["recovery", "environment"], ["maintenance", "environment"],
  ["STALE_SUBMISSION", "resubmission"], ["quota", "provider"], ["budget", "budget"],
  ["executor-busy", "executor"], ["reviewer-busy", "executor"], ["slot-limit", "executor"],
  ["queue-paused", "pause"], ["held", "pause"], ["schedule-paused", "pause"],
  ["AUTO_QUEUE_PAUSED", "pause"], ["TARGET_CHANGED", "decision"], ["REVIEW_REQUIRED", "decision"],
  ["dependencies", "dependencies"], ["routing", "connection"],
]);

function length([a, b]: Span) {
  return Math.max(0, b - a);
}

function union(spans: Span[]) {
  const merged: Span[] = [];
  for (const [a, b] of spans.sort((x, y) => x[0] - y[0])) {
    if (b <= a) {
      continue;
    }
    const last = merged.at(-1);
    if (last && last[1] >= a) {
      last[1] = Math.max(last[1], b);
    } else {
      merged.push([a, b]);
    }
  }
  return merged;
}

export function duration(spans: Span[]) {
  return union(spans).reduce((sum, span) => sum + length(span), 0);
}

function period(data: ReturnType<typeof details>, from: number, to: number) {
  const clip = ([a, b]: Span) => length([Math.max(a, from), Math.min(b, to)]);
  const inside = (at: number) => at >= from && at < to;
  const attempts = [];
  let runs = 0;
  let repeats = 0;
  let reused = 0;
  let executionMs = 0;
  for (const { execution, ...item } of data.attempts) {
    const elapsed = execution.reduce((sum, span) => sum + clip(span), 0);
    if (inside(item.at)) {
      if (item.result === "reused") {
        reused++;
      } else {
        runs++;
        repeats += Number(item.repeat);
      }
    } else if (!elapsed) {
      continue;
    }
    executionMs += elapsed;
    attempts.push({ ...item, executionMs: execution.length || item.result === "reused" ? elapsed : null });
  }
  const waits = [];
  const groups = new Map<string, Span[]>();
  const calendar: Span[] = [];
  for (const wait of data.waits) {
    if (wait.end === null) {
      if (inside(wait.start)) {
        waits.push({ ...wait, durationMs: null });
      }
      continue;
    }
    const span: Span = [Math.max(from, wait.start), Math.min(to, wait.end)];
    if (length(span)) {
      waits.push({ ...wait, durationMs: length(span) });
      const group = groups.get(wait.reason) ?? [];
      group.push(span);
      groups.set(wait.reason, group);
      calendar.push(span);
    }
  }
  const byReasonMs = Object.fromEntries(Array.from(groups, ([key, spans]) => [key, duration(spans)]));
  return { runs, repeats, reused, executionMs, waitingMs: duration(calendar), byReasonMs, attempts, waits };
}

export class CheckSummary {
  private readonly tasks = new Map<string, ReturnType<typeof details>>();
  private readonly pending = new Map<string, Wait>();
  private readonly logs = new Map<string, Map<string, Record<string, unknown>>>();
  private readonly project: string;
  private readonly profile: string;
  private readonly gaps: Set<string>;

  constructor(project: string, gaps: Set<string>, profile = checkProfile()) {
    this.project = project;
    this.gaps = gaps;
    this.profile = profile;
  }

  private task(id: string) {
    let data = this.tasks.get(id);
    if (!data) {
      data = details();
      this.tasks.set(id, data);
    }
    return data;
  }

  private metadata(task: string, id: string) {
    if (!this.logs.has(task)) {
      const index = new Map<string, Record<string, unknown>>();
      try {
        for (const row of readCheckLog(this.profile, this.project, task, {}).runs ?? []) {
          index.set(row.runId, row);
        }
      } catch {
        this.gaps.add("check-log");
      }
      this.logs.set(task, index);
    }
    return this.logs.get(task)?.get(id);
  }

  check(task: string, seq: number, at: number, result: string, elapsed: number, repeat: boolean, runId: string | null, timing: number[]) {
    const log = runId ? this.metadata(task, runId) : undefined;
    const data = this.task(task);
    const event = "runtime:" + String(seq).padStart(16, "0");
    const reused = result === "reused";
    const [requested, started, queued, admitted, lock, lockMs] = timing;
    const finish = requested + elapsed;
    const valid = Number.isSafeInteger(requested) && requested >= 0 && requested <= at &&
      (reused || (Number.isSafeInteger(started) && requested <= started && started <= finish && finish <= at));
    if (!valid && timing.length && !reused) {
      this.gaps.add("check");
    }
    if (runId && log?.started !== requested) {
      this.gaps.add("check-log");
    }
    const execution: Span[] = [];
    const beforeStartMs = valid && !reused ? started - requested : null;
    const wait = (start: number, end: number, cause: string) => {
      if (end > start) {
        data.waits.push({ reason: "checkQueue", cause, start, end, events: [event, "check-log:" + runId] });
      }
    };
    if (Number.isSafeInteger(queued) && Number.isSafeInteger(admitted) && queued <= admitted && admitted <= at &&
        (!Number.isFinite(requested) || queued >= requested) && (reused || admitted <= started)) {
      wait(queued, admitted, "shared");
    }
    if (valid) {
      if (!reused) {
        const ready = lock + lockMs;
        if (Number.isSafeInteger(lock) && Number.isSafeInteger(ready) && started <= lock && lock < ready && ready <= finish) {
          wait(lock, ready, "wsl");
          execution.push([started, lock], [ready, finish]);
        } else {
          execution.push([started, finish]);
        }
      }
    } else if (!reused && !timing.length) {
      // Legacy rows only recorded a completion timestamp and elapsed time.
      execution.push([at - elapsed, at]);
    }
    const command = typeof log?.command === "string" && log.started === requested ? log.command : null;
    data.attempts.push({ event, runId, command, result, repeat, at, beforeStartMs, execution });
    return execution;
  }

  interrupt() {
    this.pending.clear();
  }

  transition(task: string, channel: string, at: number, event: string, cause?: string, reason = reasons.get(cause ?? "")) {
    const key = task + ":" + channel;
    const prior = this.pending.get(key);
    if (prior) {
      if (at < prior.start) {
        this.gaps.add("wait");
        this.pending.delete(key);
        return;
      }
      if (prior.cause === cause && prior.reason === reason) {
        return;
      }
      prior.end = at;
      prior.events.push(event);
      this.pending.delete(key);
    }
    if (reason && cause) {
      const entry = { reason, cause, start: at, end: null, events: [event] };
      this.task(task).waits.push(entry);
      this.pending.set(key, entry);
    }
  }

  observe(task: string, seq: number, at: number, event: string, result: string, cause: string) {
    const id = "runtime:" + String(seq).padStart(16, "0");
    if (event === "delivery" && (result === "retry" || result === "confirmed") && /^message:\d+$/.test(cause)) {
      this.transition(task, cause, at, id, result === "retry" ? cause : undefined, "connection");
    } else if (event === "dispatch" || event === "dependencies") {
      this.transition(task, event, at, id, result === "waiting" ? (event === "dependencies" ? event : cause) : undefined);
    } else if (event === "acceptance") {
      this.transition(task, event, at, id, result === "deferred" ? cause.split(" ")[1] : undefined);
    } else if (event === "retry" || event === "admission" || event === "queue" || event === "review-retry") {
      if (result !== "queued" || event === "retry") {
        this.transition(task, "launch", at, id, ["waiting", "queued", "busy", "deferred"].includes(result) ? cause : undefined);
      }
    }
  }

  report(from: number, to: number, now: number) {
    const reports = new Map();
    for (const [id, data] of this.tasks) {
      const day = period(data, from, to);
      const lifetime = period(data, -Infinity, now);
      // Neither journal attributes usage or billing to a check run.
      const cost = { tokens: null, amount: null, currency: null, source: null, completeness: "unknown" };
      reports.set(id, { day, lifetime, cost });
    }
    return Object.fromEntries(reports);
  }
}
