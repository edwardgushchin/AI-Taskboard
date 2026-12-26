import { captureArchivedCard } from "./archive.ts";
import { captureManagerUsage } from "./manager-usage.ts";
import { migrateImplicitWorkflow, onBoard } from "./storage.ts";
import type { BoardLocation } from "./storage.ts";
import { selectTaskUsage, summarizeTokenUsage, TokenUsageTotals, totalTokenUsage } from "./token-usage.ts";
import type { ModelTokenUsage } from "./token-usage.ts";

export function projectUsage(location: BoardLocation) {
  // An archive transition or report write must not change the captured inputs.
  const { tasks, activeCount } = onBoard(location, store => {
    const tasks = Object.keys(store.index.tasks).map(id => store.captureCard(id));
    const activeCount = tasks.length;
    for (const id of Object.keys(store.index.archive)) {
      tasks.push(captureArchivedCard(store, id));
    }
    return { tasks, activeCount };
  });
  // Manager reports have their own writers and lock. Do not hold up card writes while waiting for them.
  const readManager = captureManagerUsage(location.directory);
  const migrations: string[] = [];
  const roles = {
    executor: new TokenUsageTotals(),
    reviewer: new TokenUsageTotals(),
    discussion: new TokenUsageTotals(),
    unattributed: new TokenUsageTotals(),
  };
  let missingTasks = 0;
  const taskCount = tasks.length;
  // Consume snapshots in index order and release each reader with its captured bytes.
  tasks.reverse();
  for (let index = 0; index < taskCount; index++) {
    const read = tasks.pop()!;
    const task = read();
    if (index < activeCount && migrateImplicitWorkflow(task)) {
      migrations.push(task.id);
    }
    if (!task.tokenUsage?.reports.length) {
      missingTasks++;
    }
    for (const { role, record } of selectTaskUsage(task.tokenUsage)) {
      roles[role].add(record);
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
  for (const [role, totals] of Object.entries(roles)) {
    byRole[role] = totals.byModel();
  }
  // Aggregate the disjoint role totals once. Cache and reasoning remain subsets.
  const byModel = totalTokenUsage(Object.values(byRole).flat());
  const summary = summarizeTokenUsage(byModel);
  return {
    ...summary,
    byModel,
    byRole,
    tasks: taskCount,
    missingTasks,
    managerReports: manager.reports,
    incomplete: summary.incomplete || missingTasks > 0 || !manager.reports,
  };
}
