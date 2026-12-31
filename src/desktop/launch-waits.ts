import { earliestOpenRelease } from "../cli/auto-queue.ts";
import type { BoardSettings, Task } from "../cli/model.ts";
import { recordLaunchChanges } from "../cli/timeline.ts";
import { hasDispatchPlan, launchObstacle, type DispatchTask } from "./auto-queue.ts";

type Candidate = DispatchTask & Pick<Task, "dependencies">;
type Observation = { task: string; event: "dispatch" | "dependencies"; result: string; reason?: string; at?: string };

// Only the current ready set lives as long as the board subscription.
export class LaunchWaits {
  current = new Map<string, Observation>();
  private dependencies = new Map<string, string>();

  private reviews = new Map<string, Map<string, string>>();
  private readonly project: string;

  retainReviews(ids: Set<string>) {
    for (const id of this.reviews.keys()) {
      if (!ids.has(id)) this.reviews.delete(id);
    }
  }

  reviewHandoff(task: string, revision: number, code: string) {
    recordLaunchChanges(this.project, [{
      task, event: "review-handoff", result: "waiting", reason: "r" + revision + " " + code,
    }]);
  }

  review(task: { id: string; reviewSubmissionSequence?: number },
    result: "queued" | "waiting" | "attempt" | "started", obstacle?: string) {
    const sequence = task.reviewSubmissionSequence;
    if (!sequence) return;
    const reason = "submit:" + sequence + (obstacle ? " " + obstacle : "");
    const phases = this.reviews.get(task.id) ?? new Map<string, string>();
    if (phases.get(result) === reason) return;
    phases.set(result, reason);
    this.reviews.set(task.id, phases);
    recordLaunchChanges(this.project, [{ task: task.id, event: "review-" + result, result, reason }]);
  }

  constructor(project: string) {
    this.project = project;
  }

  update<T extends Candidate>(tasks: T[], settings: BoardSettings, now: number,
    resourceWait: (task: T) => string | undefined) {
    const changes: Observation[] = [];
    const queue = settings.autoMode ? settings.autoQueue : undefined;
    const release = earliestOpenRelease(tasks);
    const current = new Map<string, Observation>();
    const dependencies = new Map<string, string>();
    for (const task of tasks) {
      if (task.status !== "ready" || !(settings.autoMode || task.launchRequested || task.schedule)) {
        continue;
      }
      const id = task.id;
      if (task.dependencies?.length || this.dependencies.has(id)) {
        const remaining = task.unfinishedDependencies?.join(",") ?? "";
        if (this.dependencies.get(id) !== remaining) {
          changes.push({ task: id, event: "dependencies", result: remaining ? "waiting" : "satisfied",
            reason: remaining || task.dependencies?.join(",") });
        }
        if (task.dependencies?.length) {
          dependencies.set(id, remaining);
        }
      }
      const reason = launchObstacle(task, now, queue, release, tasks) ??
        (hasDispatchPlan(task, settings) ? resourceWait(task) : "expert-plan");
      const previous = this.current.get(id);
      if (previous && previous.reason === reason) {
        current.set(id, previous);
        continue;
      }
      const entry: Observation = { task: id, event: "dispatch", result: reason ? "waiting" : "eligible", reason };
      current.set(id, entry);
      changes.push(entry);
    }
    for (const id of this.current.keys()) {
      if (!current.has(id)) {
        changes.push({ task: id, event: "dispatch", result: "left" });
      }
    }
    this.current = current;
    this.dependencies = dependencies;
    recordLaunchChanges(this.project, changes);
    for (const change of changes) {
      change.at ??= new Date(now).toISOString();
    }
    return changes.length > 0;
  }
}
