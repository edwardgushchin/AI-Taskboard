import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CheckSummary, duration as unionMs, type Span } from "./check-summary.ts";
import { readTask } from "./archive.ts";
import { TaskboardError, taskIdPattern } from "./model.ts";
import { BoardStore, exists, type BoardLocation } from "./storage.ts";
import { timelinePath } from "./timeline.ts";

const hour = 3_600_000;

function dayBounds(input: Record<string, unknown>) {
  const { date, timeZone } = input;
  const invalid = new TaskboardError("INVALID_INPUT", "Expected a calendar date YYYY-MM-DD and an IANA timeZone.");
  if (Object.keys(input).length !== 2 || typeof date !== "string" || !/^[1-9]\d{3}-\d\d-\d\d$/.test(date) ||
      typeof timeZone !== "string" || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(timeZone)) {
    throw invalid;
  }
  const midnight = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) {
    throw invalid;
  }
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" });
  } catch {
    throw invalid;
  }
  // Find local day boundaries even when midnight falls in a DST gap.
  const boundary = (after: boolean) => {
    let low = midnight - 24 * hour;
    let high = midnight + 48 * hour;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const local = format.format(mid);
      if (local < date || (after && local === date)) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return low;
  };
  const from = boundary(false);
  if (format.format(from) !== date) {
    throw invalid;
  }
  return { date, timeZone, from, to: boundary(true) };
}

function calendar(spans: Span[]) {
  return unionMs(spans) / hour;
}

function metrics() {
  return { work: 0, review: 0, checks: 0, waiting: 0, repair: 0, interventions: 0,
    same: 0, inputs: 0, environment: 0, both: 0, independent: 0, reused: 0 };
}

export function dailySummary(location: BoardLocation, input: Record<string, unknown>, now = Date.now(), profile?: string) {
  const { date, timeZone, from, to } = dayBounds(input);
  const end = Math.max(from, Math.min(now, to));
  const totals = metrics();
  const tasks: Record<string, typeof totals> = {};
  const gaps = new Set<string>();
  const checks = new CheckSummary(location.root, gaps, profile);
  const available: Span[] = [];
  const active: Span[] = [];
  const work: Span[] = [];
  const runs = new Map<string, { task: string; start: number; role: "work" | "review" }>();
  const byTask = new Map<string, Span[]>();
  const previous = new Map<string, { inputs: string; environment: string }>();
  let known = 0;
  let paused = 0;
  let idle = 0;
  let empty = 0;
  let queueKnown = false;
  let sample: { at: number; free: number; state: string } | undefined;

  function count(task: string, key: keyof typeof totals, value = 1) {
    if (value > 0) {
      totals[key] += value;
      (tasks[task] ??= metrics())[key] += value;
    }
  }
  function clip(a: number, b: number): Span {
    return [Math.max(from, a), Math.min(end, b)];
  }

  try {
    const db = new DatabaseSync(timelinePath(location.root), { readOnly: true });
    try {
      let seq = 0;
      const failed = exists(join(location.directory, "timeline.gap"));
      if (failed) {
        gaps.add("write-failed");
      }
      for (const row of db.prepare("SELECT * FROM events ORDER BY seq").iterate()) {
        const at = Date.parse(String(row.at));
        if (++seq !== row.seq || !Number.isFinite(at)) {
          gaps.add(seq === 1 ? "rotated" : "missing-event");
          seq = Number(row.seq);
          checks.interrupt();
          if (runs.size) {
            gaps.add("unpaired");
          }
          runs.clear();
          previous.clear();
          sample = undefined;
          if (!Number.isFinite(at)) {
            continue;
          }
        }
        const { task, attempt, event, result, reason } = row;
        if ((event === "capacity" || event === "capacity-start") && !failed) {
          if (event === "capacity" && sample && at >= sample.at && at - sample.at <= 180_000) {
            const [a, b] = clip(sample.at, at);
            const ms = Math.max(0, b - a);
            if (sample.state === "paused") {
              paused += ms;
            } else if (Number.isSafeInteger(sample.free)) {
              if (ms > 0 && (sample.state === "empty" || sample.state === "ready")) {
                queueKnown = true;
              }
              if (ms && sample.free > 0) {
                available.push([a, b]);
              }
              known += ms;
              idle += ms * sample.free;
              if (sample.state === "empty") {
                empty += ms * sample.free;
              }
            }
          }
          const free = typeof reason === "string" && /^\d+$/.test(reason) ? Number(reason) : NaN;
          sample = { at, free, state: String(result) };
        }
        if (typeof task !== "string" || !taskIdPattern.test(task)) {
          continue;
        }
        if (!failed) {
          checks.observe(task, seq, at, String(event), String(result), String(reason));
        }
        if (event === "check" && typeof reason === "string") {
          const [rule, tree, inputs, environment, duration, ...timing] = reason.split(":");
          if (![rule, tree, inputs, environment].every(part => /^[a-f0-9]{40,64}$/.test(part)) ||
              !/^\d+$/.test(duration) || !Number.isSafeInteger(Number(duration)) ||
              !["ran", "independent", "reused"].includes(String(result)) ||
              (timing.length && (timing.length !== 6 || timing.some(field => field &&
                (!/^\d+$/.test(field) || !Number.isSafeInteger(Number(field))))))) {
            gaps.add("check");
            continue;
          }
          const key = [task, rule, tree].join(":");
          const prior = previous.get(key);
          const execution = checks.check(task, seq, at, String(result), Number(duration), Boolean(prior) && result !== "reused",
            typeof attempt === "string" ? attempt : null, timing.map(value => value ? Number(value) : NaN));
          if (result !== "reused") {
            previous.set(key, { inputs, environment });
            for (const span of execution) {
              const [a, b] = clip(...span);
              if (b > a) {
                count(task, "checks", (b - a) / hour);
                active.push([a, b]);
              }
            }
          }
          if (at >= from && at < end) {
            if (result === "reused") {
              count(task, "reused");
            } else if (prior && result === "independent") {
              count(task, "independent");
            } else if (prior) {
              const changed = inputs !== prior.inputs;
              const env = environment !== prior.environment;
              count(task, changed ? (env ? "both" : "inputs") : (env ? "environment" : "same"));
            }
          }
        }
        if (typeof attempt !== "string") {
          continue;
        }
        if (event === "admission" && result === "granted" && (reason === "executor" || reason === "reviewer")) {
          runs.set(attempt, { task, start: at, role: reason === "executor" ? "work" : "review" });
        }
        if (event === "release") {
          const run = runs.get(attempt);
          runs.delete(attempt);
          if (!run || run.task !== task || at < run.start) {
            gaps.add("unpaired");
            continue;
          }
          const [a, b] = clip(run.start, at);
          if (b > a) {
            count(task, run.role, (b - a) / hour);
            active.push([a, b]);
            if (run.role === "work") {
              work.push([a, b]);
              const spans = byTask.get(task) ?? [];
              spans.push([a, b]);
              byTask.set(task, spans);
            }
          }
        }
      }
    } finally {
      db.close();
    }
  } catch {
    gaps.add("runtime");
  }
  if (runs.size) {
    gaps.add("unpaired");
  }

  const store = new BoardStore(location);
  for (const id of [...Object.keys(store.index.tasks), ...Object.keys(store.index.archive)]) {
    try {
      let blocked = false;
      let repair = false;
      let ownerAcceptancePending = false;
      let last = -Infinity;
      const advance = (at: number) => {
        const [a, b] = clip(last, at);
        if (b > a) {
          if (blocked) {
            count(id, "waiting", (b - a) / hour);
          } else if (repair) {
            const spans = byTask.get(id) ?? [];
            count(id, "repair", calendar(spans.map(([x, y]) => [Math.max(a, x), Math.min(b, y)])));
          }
        }
        last = at;
      };
      const draftQuestions = new Set<number>();
      const answer = (question: number, at: number, event: string) => {
        checks.transition(id, "question:" + question, at, event);
        draftQuestions.delete(question);
      };
      let sequence = 0;
      let previousAt = -Infinity;
      for (const item of readTask(store, id).history) {
        const event = id + ":" + String(++sequence).padStart(10, "0");
        const at = Date.parse(item.at);
        if (!Number.isFinite(at) || at < previousAt) {
          gaps.add("history");
          break;
        }
        previousAt = at;
        if (item.to === "draft") {
          draftQuestions.clear();
        }
        for (const linked of item.draftOwnerAnswers ?? []) {
          answer(linked.question, at, event);
        }
        if (item.ownerQuestionsResolved && item.action === "chat" && item.actor === "agent") {
          for (const question of draftQuestions) {
            answer(question, at, event);
          }
        }
        if (item.ownerQuestion && (item.reopenedQuestion || (item.action === "chat" && item.actor === "agent"))) {
          draftQuestions.add(sequence);
        }
        if (item.ownerQuestion || item.messageKind === "question") {
          checks.transition(id, "question:" + sequence, at, event, "question", "decision");
        }
        const reply = item.replyToMessage ?? item.expertMessage?.replyTo ?? item.managerResolution?.question;
        if (reply && item.messageKind !== "question") {
          answer(reply, at, event);
        }
        if (at >= end) {
          continue;
        }
        // Conflict retries and completion retain the original owner's identity.
        const continuation = ownerAcceptancePending &&
          (item.action === "acceptance-requested" || item.action === "accept");
        if (at >= from && item.actor === "user" && !continuation &&
            !item.consolidationSource && !["run-log", "error"].includes(item.action)) {
          count(id, "interventions");
        }
        if (item.action === "acceptance-requested") {
          ownerAcceptancePending = item.actor === "user";
        } else if (ownerAcceptancePending &&
            ["acceptance-cancelled", "request-changes", "cancel", "accept"].includes(item.action)) {
          ownerAcceptancePending = false;
        }
        if (item.to === "blocked" || item.action === "block") {
          advance(at);
          blocked = true;
          repair = false;
        } else if (item.to || (repair && item.action === "progress") ||
            ["resume", "unblock", "submit", "cancel", "pause", "return-to-draft"].includes(item.action)) {
          advance(at);
          repair = blocked && item.action === "resume" && (!item.to || item.to === "in_progress");
          blocked = false;
        }
      }
      advance(end);
    } catch {
      gaps.add("history");
    }
  }
  return {
    date, timeZone, from: new Date(from).toISOString(), to: new Date(to).toISOString(),
    checkDetails: checks.report(from, end, now),
    projectIdle: known && !runs.size && !gaps.has("unpaired") && !gaps.has("check") && !gaps.has("runtime")
      ? (unionMs([...available, ...active]) - unionMs(active)) / hour : null,
    totals, tasks, gaps: [...gaps], workCalendar: calendar(work), activeCalendar: calendar(active),
    idle: known ? idle / hour : null, empty: queueKnown ? empty / hour : null,
    paused: paused / hour, unknown: Math.max(0, end - from - known - paused) / hour,
  };
}
