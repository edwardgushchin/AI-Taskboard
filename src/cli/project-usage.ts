import { captureArchivedCard } from "./archive.ts";
import { captureManagerUsage } from "./manager-usage.ts";
import { migrateImplicitWorkflow, onBoard } from "./storage.ts";
import type { BoardLocation } from "./storage.ts";
import { selectTaskUsage, summarizeTokenUsage, totalTokenUsage } from "./token-usage.ts";
import type { ModelTokenUsage } from "./token-usage.ts";

export function projectUsage(location: BoardLocation) {
  // An archive transition or report write must not change the captured inputs.
  const { active, archived } = onBoard(location, store => ({
    active: Object.keys(store.index.tasks).map(id => store.captureCard(id)),
    archived: Object.keys(store.index.archive).map(id => captureArchivedCard(store, id)),
  }));
  // Manager reports have their own writers and lock. Do not hold up card writes while waiting for them.
  const readManager = captureManagerUsage(location.directory);
  const migrations: string[] = [];
  const roles = new Map<string, ModelTokenUsage[]>();
  let missingTasks = 0;
  const tasks = active.concat(archived);
  for (const [index, read] of tasks.entries()) {
    const task = read();
    if (index < active.length && migrateImplicitWorkflow(task)) {
      migrations.push(task.id);
    }
    const reports = task.tokenUsage?.reports ?? [];
    if (!reports.length) missingTasks++;
    for (const { role, record } of selectTaskUsage(task.tokenUsage)) {
      const group = roles.get(role) ?? [];
      if (!group.length) roles.set(role, group);
      group.push(record);
    }
  }
  if (migrations.length) {
    onBoard(location, store => {
      // Re-read current cards through the normal locked migration path.
      for (const id of migrations) {
        if (Object.hasOwn(store.index.tasks, id)) {
          store.card(id);
        }
      }
    });
  }
  const manager = readManager();
  const byRole: Record<string, ModelTokenUsage[]> = { manager: manager.byModel };
  for (const role of ["executor", "reviewer", "discussion", "unattributed"]) byRole[role] = totalTokenUsage(roles.get(role) ?? []);
  // Aggregate the disjoint role totals once. Cache and reasoning remain subsets.
  const byModel = totalTokenUsage(Object.values(byRole).flat());
  const summary = summarizeTokenUsage(byModel);
  return { ...summary, byModel, byRole, tasks: tasks.length, missingTasks,
    managerReports: manager.reports, incomplete: summary.incomplete || missingTasks > 0 || !manager.reports };
}
