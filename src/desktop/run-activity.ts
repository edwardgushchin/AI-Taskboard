import type { RunActivity } from "../cli/model.ts";

type CommandResult = { output: string; snapshots?: string[]; exitCode?: number };
type ToolResult = { details?: Record<string, unknown>; progress?: string };

// Keep the provider data separate from the rendered text used by the journal.
const commandResults = new WeakMap<RunActivity, CommandResult>();
const toolResults = new WeakMap<RunActivity, ToolResult>();

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function bounded(value: string): string {
  return value.length > 24_000 ? value.slice(0, 24_000) + "\n[…]" : value;
}

export function runActivity(entries: Map<string, RunActivity>, method: string, params: Record<string, unknown>, at?: string,
  full = false): RunActivity | undefined {
  const limit = full ? (value: string) => value : bounded;
  const item = parseRunActivity(entries, method, params, limit, full);
  if (item) {
    const previous = entries.get(item.id);
    const firstAt = previous?.at ?? at;
    if (firstAt !== undefined) item.at = firstAt;
    const threadId = previous?.threadId ?? params.threadId;
    if (typeof threadId === "string" && threadId) item.threadId = threadId;
    const turnId = string(params.turnId) || previous?.providerTurnId;
    if (full && turnId) item.providerTurnId = turnId;
  }
  return item;
}

function parseRunActivity(entries: Map<string, RunActivity>, method: string, params: Record<string, unknown>,
  limit: (value: string) => string, full: boolean): RunActivity | undefined {
  if (method === "error" && full) {
    const details = JSON.stringify(params.error ?? params, null, 2);
    const id = "provider-error:" + entries.size;
    return { id, type: "error", title: "", text: details, status: params.willRetry ? "inProgress" : "failed" };
  }
  if (method === "item/autoApprovalReview/started" || method === "item/autoApprovalReview/completed") {
    const reviewId = string(params.reviewId);
    const review = params.review as Record<string, unknown> | undefined;
    const status = string(review?.status);
    if (!reviewId || !status) return;
    const action = params.action as Record<string, unknown> | undefined;
    const title = string(action?.command) || string(action?.target) || string(action?.toolName) ||
      string(action?.program) || (action?.permissions ? JSON.stringify(action.permissions) : string(action?.type));
    const text = [string(action?.reason), string(review?.rationale)].filter(Boolean).join("\n");
    return { id: "approval:" + reviewId, type: "autoApprovalReview", title: limit(title), text: limit(text), status };
  }
  if (method === "item/started" || method === "item/completed") {
    const item = params.item as Record<string, unknown> | undefined;
    const id = string(item?.id);
    const type = string(item?.type);
    if (!item || !id || !type || (type === "userMessage" && !full)) return;
    const previous = entries.get(id);
    const reportedStatus = string(item.status) || (method === "item/completed" ? "completed" : "inProgress");
    const lateStart = full && reportedStatus === "inProgress" && previous && previous.status !== "inProgress";
    const status = lateStart ? previous.status : reportedStatus;
    if (type === "userMessage") {
      const content = Array.isArray(item.content) ? item.content : [];
      const parts: string[] = [];
      const inputImages: NonNullable<RunActivity["inputImages"]> = [];
      for (const input of content) {
        if (input?.type === "text" && typeof input.text === "string") {
          parts.push(input.text);
        } else if (input?.type === "image" && typeof input.url === "string" &&
            /^data:image\/(png|jpeg|webp|gif);base64,/.test(input.url)) {
          inputImages.push({ url: input.url });
        } else if (input?.type === "localImage" && typeof input.path === "string" && input.path && !input.path.includes("\0")) {
          inputImages.push({ path: input.path });
        } else {
          parts.push(JSON.stringify(input, null, 2));
        }
      }
      return { id, type, title: "", text: parts.join("\n\n"), status,
        ...(inputImages.length ? { inputImages } : {}) };
    }
    if (type === "agentMessage" || type === "plan") {
      const phase = item.phase ?? previous?.phase;
      return { id, type, title: "", text: limit(string(item.text) || previous?.text || ""), status,
        ...(phase === "commentary" || phase === "final_answer" ? { phase } : {}) };
    }
    if (type === "reasoning") {
      const summary = Array.isArray(item.summary) ? item.summary.map(string).join("\n") : "";
      return { id, type, title: "", text: limit(summary || previous?.text || ""), status };
    }
    if (type === "commandExecution") {
      const prior = previous && commandResults.get(previous);
      const snapshot = string(item.aggregatedOutput);
      let output = prior?.output ?? "";
      let snapshots = prior?.snapshots ?? [];
      // A paged snapshot can trail the output already received from the same command.
      if (!output.startsWith(snapshot)) {
        if (snapshot.startsWith(output) || !full) {
          output = snapshot;
        } else if (!snapshots.some(saved => saved.startsWith(snapshot))) {
          snapshots = snapshots.filter(saved => !snapshot.startsWith(saved));
          snapshots.push(snapshot);
        }
      }
      const exitCode = !lateStart && typeof item.exitCode === "number" ? item.exitCode : prior?.exitCode;
      return commandResult({
        id, type, title: limit(string(item.command) || previous?.title || ""), text: "", status,
      }, { output, snapshots, exitCode }, limit);
    }
    const { id: _id, type: _type, status: _status, ...details } = item;
    if (type === "mcpToolCall" || type === "dynamicToolCall") {
      const prior = previous && toolResults.get(previous);
      const available = Object.entries(details).filter(([key, value]) =>
        value != null || !prior?.details || !Object.hasOwn(prior.details, key));
      const snapshot = { ...prior?.details, ...Object.fromEntries(available) };
      const title = [string(snapshot.server), string(snapshot.tool)].filter(Boolean).join(" / ") || string(snapshot.query);
      const result = snapshot.result as { isError?: boolean } | undefined;
      const failed = full && status !== "inProgress" && (snapshot.error != null || result?.isError === true || snapshot.success === false);
      return toolResult({ id, type, title: limit(title), text: "", status: failed ? "failed" : status },
        { details: snapshot, progress: prior?.progress }, limit);
    }
    const title = [string(item.server), string(item.tool)].filter(Boolean).join(" / ") || string(item.query);
    const result = JSON.stringify(details, null, 2);
    return { id, type, title: limit(title), text: limit(result), status };
  }
  const [itemType, update] = method.slice("item/".length).split("/");
  if (itemType === "reasoning" && update === "summaryPartAdded") {
    const previous = entries.get(string(params.itemId));
    if (previous?.text && !previous.text.endsWith("\n")) return { ...previous, text: limit(previous.text + "\n\n") };
    return;
  }
  if (!["delta", "outputDelta", "progress", "summaryTextDelta"].includes(update)) return;
  const id = string(params.itemId);
  if (!id || (itemType === "reasoning" && update !== "summaryTextDelta")) return;
  const delta = string(params.delta) || string(params.message);
  if (!delta) return;
  const previous = entries.get(id) ?? { id, type: itemType, title: "", text: "", status: "inProgress" };
  if (itemType === "commandExecution") {
    const prior = commandResults.get(previous);
    return commandResult({ ...previous }, { ...prior, output: (prior?.output ?? "") + delta }, limit);
  }
  if (update === "progress" && (itemType === "mcpToolCall" || itemType === "dynamicToolCall")) {
    const prior = toolResults.get(previous);
    const progress = limit(prior?.progress ? prior.progress + "\n" + delta : delta);
    return toolResult({ ...previous }, { details: prior?.details, progress }, limit);
  }
  const separator = update === "progress" && previous.text ? "\n" : "";
  return { ...previous, text: limit(previous.text + separator + delta) };
}

function commandResult(item: RunActivity, { output, snapshots, exitCode }: CommandResult, limit: (value: string) => string) {
  const alternatives = snapshots?.filter(saved => !output.startsWith(saved));
  const renderedExit = exitCode === undefined ? "" : "\nExit code: " + exitCode;
  const details = [output, ...(alternatives ?? [])].join("\n\n--- Provider output snapshot ---\n");
  item.text = limit(details + renderedExit);
  if (exitCode !== undefined) item.exitCode = exitCode;
  if (exitCode !== undefined && exitCode !== 0) item.status = "failed";
  commandResults.set(item, { output: limit(output), snapshots: alternatives, exitCode });
  return item;
}

function toolResult(item: RunActivity, state: ToolResult, limit: (value: string) => string) {
  const snapshot = state.details && JSON.stringify(state.details, null, 2);
  item.text = limit([snapshot, state.progress].filter(Boolean).join("\n"));
  toolResults.set(item, state);
  return item;
}

export function runLog(entries: Map<string, RunActivity>, maxBytes = 900_000, includeEmpty = false): RunActivity[] {
  const result: RunActivity[] = [];
  const items = [...entries.values()].reverse().filter(item => includeEmpty || item.text || item.title);
  let remaining = maxBytes;
  for (const item of items) {
    remaining -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (remaining < 0) {
      result.push({ id: "truncated", type: "truncated", title: "", text: "", status: "",
        ...(item.stageSessionId ? { stageSessionId: item.stageSessionId } : {}) });
      break;
    }
    result.push(item);
  }
  return result.reverse();
}
