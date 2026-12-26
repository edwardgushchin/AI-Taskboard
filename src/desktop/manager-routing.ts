import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readTask } from "../cli/archive.ts";
import { codexThreadPattern, TaskboardError } from "../cli/model.ts";
import { directory, exists, onBoard, readJson, writeJson } from "../cli/storage.ts";
import { runtimeLocation } from "./board-runtime.ts";
import { cliFailure, type CliReply } from "./cli.ts";
import { projectIdentity } from "./project-tabs.ts";

export const routedActions = new Set([
  "task_comment", "task_update", "task_cancel", "task_block", "task_unblock",
  "task_approve", "task_start", "task_return_to_draft",
]);

export function managerRoute(text: string) {
  const match = /^#([^\r\n]*?)\/(T-\d+)(?=[: \t\r\n]|$)[ \t]*([\s\S]*)$/u.exec(text.trim());
  if (!match) return;
  const [, name, task, tail] = match;
  return {
    name: name!.trim(),
    task: task!,
    action: tail?.startsWith(":") ? tail.slice(1).trim() : undefined,
    validName: Boolean(name?.trim()) && !/[\\/:<>|"\u0000-\u001f]/u.test(name!),
  };
}

export type ManagerRoute = {
  id: string;
  draft: string;
  created: number;
  name: string;
  task: string;
  target: string;
  targetIdentity: string;
};

type Attempt = { name: string; input: Record<string, unknown> };
export type RouteReceipt = {
  attempt?: Attempt;
  result?: CliReply;
  clarification?: string;
  unknown?: true;
};

function routeFolder(project: string, name: "outbox" | "receipts") {
  return join(project, ".tasks", "manager-route-" + name);
}

function routePath(project: string, name: "outbox" | "receipts", id: string) {
  if (!codexThreadPattern.test(id)) throw new Error("Invalid manager route ID.");
  return join(routeFolder(project, name), id + ".json");
}

export function saveManagerRoute(project: string, route: ManagerRoute) {
  directory(routeFolder(project, "outbox"), true);
  const path = routePath(project, "outbox", route.id);
  if (!exists(path)) writeJson(path, route);
}

export function pendingManagerRoutes(project: string): ManagerRoute[] {
  const folder = routeFolder(project, "outbox");
  if (!exists(folder)) return [];
  directory(folder);
  return readdirSync(folder).flatMap(name => {
    const id = name.slice(0, -5);
    if (!name.endsWith(".json") || !codexThreadPattern.test(id)) return [];
    const path = routePath(project, "outbox", id);
    if (!exists(path)) return [];
    const route = readJson(path) as ManagerRoute;
    return route.id === id ? [route] : [];
  });
}

export function forgetManagerRoute(project: string, id: string) {
  rmSync(routePath(project, "outbox", id), { force: true });
}

export function readRouteReceipt(project: string, id: string): RouteReceipt | undefined {
  const path = routePath(project, "receipts", id);
  if (!exists(path)) return;
  directory(routeFolder(project, "receipts"));
  return readJson(path) as RouteReceipt;
}

export function saveRouteReceipt(project: string, id: string, receipt: RouteReceipt) {
  directory(routeFolder(project, "receipts"), true);
  writeJson(routePath(project, "receipts", id), receipt);
}

export function routeSettled(receipt: RouteReceipt) {
  return Boolean(receipt.result || receipt.clarification || receipt.unknown);
}

export function routeTargetMatches(project: string, route: ManagerRoute) {
  return project === route.target && projectIdentity(project) === route.targetIdentity;
}

export function checkRouteAttempt(project: string, route: ManagerRoute, attempt: Attempt): RouteReceipt | undefined {
  // These commands record the request ID in the same persisted card as their effect.
  const action = attempt.name.slice("task_".length);
  if (action !== "comment" && action !== "unblock") return { attempt, unknown: true };
  try {
    return onBoard(runtimeLocation(project), store => {
      const task = readTask(store, route.task);
      const confirmed = task.history.some(event => event.action === action && event.managerRequestId === route.id);
      if (confirmed) {
        return { attempt, result: { ok: true, data: { id: task.id, title: task.title, status: task.status } } };
      }
      // A changed card, including a removed or restored card, is not a basis for replay.
      if (task.revision === attempt.input.revision) return;
      return { attempt, unknown: true };
    }, 0);
  } catch (error) {
    if (error instanceof TaskboardError && ["TASK_NOT_FOUND", "TASK_CLOSED"].includes(error.code)) {
      return { attempt, unknown: true };
    }
    throw error;
  }
}

export function routeActionAllowed(route: ManagerRoute, name: string, args: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const input = args as Record<string, unknown>;
  return input.id === route.task && !Object.hasOwn(input, "project") &&
    (name === "task_show" || routedActions.has(name));
}

export function routeScopeFailure() {
  return cliFailure("ROUTE_SCOPE", "Use only the tools offered for the addressed card on this board.");
}
