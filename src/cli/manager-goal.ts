import { join } from "node:path";
import { codexThreadPattern } from "./model.ts";
import { exists, readJson } from "./storage.ts";

export function managerGoalBinding(project: string) {
  const legacy = join(project, ".tasks", "orchestrator.json");
  return exists(legacy) ? legacy : join(project, ".tasks", "manager-dialog.json");
}

// Read the atomic snapshot without creating the inbox directory or acquiring its writer lock.
export function readGoalMessages(project: string, goalId: string) {
  const path = join(project, ".tasks", "goal-messages.json");
  if (!exists(path)) return [];
  const saved = readJson(path) as { goalId: string; messages: import("../desktop/manager-history.ts").GoalMessage[] };
  return saved?.goalId === goalId ? saved.messages : [];
}

export function managerGoalState(project: string) {
  const path = managerGoalBinding(project);
  if (!exists(path)) return;
  const saved = readJson(path) as {
    provider?: string;
    id?: string;
    goalId?: string;
    dailySharePaused?: boolean;
    goal?: { status?: string; objective?: unknown };
  } | null;
  if (saved?.provider !== "codex" || !saved.goal ||
      typeof saved.id !== "string" || !codexThreadPattern.test(saved.id)) return;
  const id = saved.goalId ?? saved.id;
  const status = saved.goal.status;
  const iterativeGoalId = status === "active" && typeof id === "string" && codexThreadPattern.test(id) ? id : undefined;
  const objective = typeof saved.goal.objective === "string" ? saved.goal.objective : undefined;
  return { status, iterativeGoalId, id, threadId: saved.id, objective, ...(saved.dailySharePaused === true ? { dailySharePaused: true } : {}) };
}

export function managerPlanning(project: string) {
  const path = join(project, ".tasks", "iterative-goal.json");
  if (!exists(path)) return;
  const state = readJson(path) as { goalId?: string; planningWait?: unknown; planningProblem?: string };
  if (!state?.goalId || state.goalId !== managerGoalState(project)?.id) return;
  if (state.planningWait || state.planningProblem) {
    return { planningWait: state.planningWait, planningProblem: state.planningProblem };
  }
}

export function activeManagerGoal(project: string): string | undefined {
  return managerGoalState(project)?.iterativeGoalId;
}
