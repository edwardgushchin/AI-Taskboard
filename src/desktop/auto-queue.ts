import { priorities, taskReviewMode } from "../cli/model.ts";
import type { BoardSettings, Task } from "../cli/model.ts";
import { earliestOpenRelease, releaseWait } from "../cli/auto-queue.ts";

import { writeBlocker, type PlannedTask } from "../cli/write-plan.ts";

export type QueueTask = PlannedTask & Pick<Task, "id" | "status" | "priority" | "dueDate" | "milestone" | "schedule" | "launchRequested"> & {
  questionAudience?: "owner" | "manager";
  readySince?: string; unfinishedDependencies?: string[]; mergeRepair?: boolean;
};

export type DispatchTask = QueueTask & Pick<Task, "expertStage" | "reviewModeOverride"> & {
  expertPlanPending?: true;
  expertWorkPlanned?: boolean;
  expertReviewPlanned?: boolean;
};

export function hasDispatchPlan(task: DispatchTask, settings: BoardSettings) {
  return task.mergeRepair || task.expertStage || (!task.expertPlanPending && task.expertWorkPlanned &&
    (task.schedule || taskReviewMode(task, settings) === "human" || task.expertReviewPlanned));
}

type PlanningTask = QueueTask & Pick<Task, "expertLaunchRequested"> & { expertPlanPending?: true; expertPlanMissing?: string };

export function needsExpertReassessment(task: PlanningTask, settings: Pick<BoardSettings, "autoMode" | "autoQueue">,
  now: number, tasks: readonly QueueTask[]) {
  if (!task.expertPlanPending || task.expertPlanMissing) return false;
  if (["draft", "in_progress", "review"].includes(task.status)) return true;
  if (task.status !== "ready") return false;
  if (task.expertLaunchRequested) return true;
  if (!task.schedule && !settings.autoMode && !task.launchRequested) return false;
  const controls = settings.autoMode ? settings.autoQueue : undefined;
  return launchableTasks([task], now, controls, tasks).length > 0;
}

// Lexicographic order; dates are deadlines, never start times.
export function compareReadyTasks(a: QueueTask, b: QueueTask, milestoneDates: ReadonlyMap<number, string | null>) {
  const date = (value?: string | null) => value ? Date.parse(value) : Infinity;
  const compare = (left: number, right: number) => left === right ? 0 : left < right ? -1 : 1;
  return compare(date(a.dueDate), date(b.dueDate)) || priorities.indexOf(b.priority) - priorities.indexOf(a.priority) ||
    compare(date(a.milestone && milestoneDates.get(a.milestone.number)), date(b.milestone && milestoneDates.get(b.milestone.number))) ||
    compare(date(a.readySince), date(b.readySince)) || a.id.localeCompare(b.id, "en", { numeric: true });
}

export function launchObstacle(task: QueueTask, now: number, queue: BoardSettings["autoQueue"],
  release: ReturnType<typeof earliestOpenRelease>, tasks: readonly QueueTask[]) {
  if (queue?.paused) return "queue-paused";
  if (queue?.held.includes(task.id)) return "held";
  if (task.schedule?.paused) return "schedule-paused";
  if (task.questionAudience) return task.questionAudience;
  if (task.unfinishedDependencies?.length) return "dependencies";
  if (writeBlocker(task, tasks)) return "write-blocked";
  if (task.schedule && !(Date.parse(task.schedule.nextAt) <= now)) return "scheduled";
  if (releaseWait(task, release)) return "earlier-release";
}

export function launchableTasks<T extends QueueTask>(tasks: T[], now: number, queue?: BoardSettings["autoQueue"],
  boardTasks: readonly QueueTask[] = tasks) {
  if (queue?.paused) return [];
  const release = earliestOpenRelease(boardTasks);
  return tasks.filter(task => task.status === "ready" && !launchObstacle(task, now, queue, release, boardTasks));
}

export function nextReadyTask<T extends QueueTask>(tasks: T[], milestoneDates: ReadonlyMap<number, string | null>, busy: (id: string) => boolean,
  now = Date.now(), queue?: BoardSettings["autoQueue"], boardTasks: readonly QueueTask[] = tasks) {
  if (queue?.paused) return;
  const positions = new Map(queue?.order.map((id, index) => [id, index]));
  return launchableTasks(tasks, now, queue, boardTasks).filter(task => !busy(task.id))
    .sort((a, b) => {
      const urgency = Number(b.priority === "urgent") - Number(a.priority === "urgent");
      if (urgency) return urgency;
      const left = positions.get(a.id) ?? Infinity, right = positions.get(b.id) ?? Infinity;
      return left === right ? compareReadyTasks(a, b, milestoneDates) : left - right;
    })[0];
}
