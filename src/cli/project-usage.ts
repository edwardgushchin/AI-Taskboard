import { readTask } from "./archive.ts";
import { managerUsage } from "./manager-usage.ts";
import type { BoardStore } from "./storage.ts";
import { selectTaskUsage, summarizeTokenUsage, totalTokenUsage } from "./token-usage.ts";
import type { ModelTokenUsage } from "./token-usage.ts";

export function projectUsage(store: BoardStore) {
  const taskIds = [...Object.keys(store.index.tasks), ...Object.keys(store.index.archive)];
  const roles = new Map<string, ModelTokenUsage[]>();
  let missingTasks = 0;
  for (const id of taskIds) {
    const usage = readTask(store, id).tokenUsage;
    if (!usage?.reports?.length) missingTasks++;
    for (const { role, record } of selectTaskUsage(usage)) {
      const group = roles.get(role) ?? [];
      if (!group.length) roles.set(role, group);
      group.push(record);
    }
  }
  const manager = managerUsage(store.location.directory, {});
  if (!("reports" in manager)) throw new Error("Expected manager usage summary.");
  const byRole: Record<string, ModelTokenUsage[]> = { manager: manager.byModel };
  for (const role of ["executor", "reviewer", "discussion", "unattributed"]) byRole[role] = totalTokenUsage(roles.get(role) ?? []);
  // Aggregate the disjoint role totals once. Cache and reasoning remain subsets.
  const byModel = totalTokenUsage(Object.values(byRole).flat());
  const summary = summarizeTokenUsage(byModel);
  return { ...summary, byModel, byRole, tasks: taskIds.length, missingTasks,
    managerReports: manager.reports, incomplete: summary.incomplete || missingTasks > 0 || !manager.reports };
}
