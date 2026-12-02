import { isDeepStrictEqual } from "node:util";
import { locateBoard, onBoard } from "../cli/storage.ts";
import { requireRevision, requireState, TaskboardError } from "../cli/model.ts";
import type { ReviewSkillAttempt, SkillCheck, Task, TaskEvent } from "../cli/model.ts";
import { reviewSkillBinding, reviewSkillTools, requireReviewSkillActions, skillProofScope, stageEpoch } from "../cli/expert-team.ts";
import { verifyReviewDecision } from "../cli/acceptance.ts";
import { cliFailure } from "./cli.ts";
import type { RpcMessage } from "./codex-rpc.ts";

type Request = <T>(method: string, params: object) => Promise<T>;
type EvidenceItem = { id: string; type: string; status?: string; command?: string; exitCode?: number;
  tool?: string; server?: string; arguments?: Record<string, unknown>; success?: boolean;
  result?: { isError?: boolean } | null; error?: unknown; text?: string; phase?: string };
type Completion = { item: EvidenceItem; at: number };
type Observed = { startedAt?: number; completion?: Completion };

export function registerReviewSkillAttempt(project: string, id: string, revision: number, targetHead: string | null, attempt: ReviewSkillAttempt) {
  onBoard(locateBoard(project), store => {
    const task = store.card(id);
    requireState(task, ["review"]);
    requireRevision(task, revision, true);
    verifyReviewDecision(store, task, targetHead);
    requireReviewSkillActions(task, store.index.settings);
    const event: TaskEvent = {
      at: new Date().toISOString(),
      action: "expert-review-attempt",
      actor: "reviewer",
      expertReviewAttempt: { ...attempt, revision, targetHead, binding: reviewSkillBinding(task, store.index.settings) },
    };
    store.save({ ...task, history: [...task.history, event] });
  });
}

function actionMatches(item: EvidenceItem, check: SkillCheck) {
  if ("command" in check) {
    if (item.type !== "commandExecution" || item.status !== "completed" || item.exitCode !== 0 || typeof item.command !== "string") return false;
    const cmd = item.command.trim();
    const payload = /^(?:"?[^"\s]*[/\\]|"[^"]*[/\\])?(?:pwsh|powershell)(?:\.exe)?"?\s+(?:-\w+\s+)*?-Command\s+(.+)$/is.exec(cmd)?.[1] ??
      /^(?:"?[^"\s]*\/)?(?:bash|sh|zsh)"?\s+-[lc]+\s+(.+)$/s.exec(cmd)?.[1];
    return cmd === check.command || payload === check.command || payload === '"' + check.command + '"' || payload === "'" + check.command + "'";
  }
  const successful = item.type === "dynamicToolCall" ? item.success === true :
    item.type === "mcpToolCall" && item.status === "completed" && !!item.result && !item.error && item.result.isError !== true;
  return successful && item.tool === check.tool && item.server === check.server &&
    Object.entries(check.arguments ?? {}).every(([name, value]) => isDeepStrictEqual(item.arguments?.[name], value));
}

export function skillEvidence(project: string, phase: "work" | "review", sessionId: string, assignedTask?: string, head?: string | null) {
  const observed = new Map<string, Map<string, Observed>>();
  const latestAnswers = new Map<string, string>();
  let provider: Request | undefined;
  let lead: string | undefined;
  const bind = (request: Request, threadId: string) => { provider = request; lead = threadId; };
  const observe = (event: RpcMessage, leadId: string) => {
    const data = event.params as { threadId?: string; item?: EvidenceItem } | undefined;
    if (!data?.threadId || !data.item?.id || !["item/started", "item/completed"].includes(event.method ?? "")) return;
    if (data.item.type === "agentMessage" && (event.method !== "item/completed" ||
        data.threadId === leadId || data.item.phase === "commentary")) return;
    const { id, type, status, command, exitCode, tool, server, arguments: args, success, result, error, text, phase } = data.item;
    if (!["commandExecution", "mcpToolCall", "dynamicToolCall", "agentMessage"].includes(type)) return;
    if (!lead) lead = leadId;
    const items = observed.get(data.threadId) ?? new Map<string, Observed>();
    const previous = items.get(id);
    if (event.method === "item/started") {
      // Repeated or late start notifications cannot move the recorded start forward.
      if (!previous) items.set(id, { startedAt: Date.now() });
    } else {
      const at = previous?.completion?.at ?? Date.now();
      if (type === "agentMessage" && !previous?.completion) {
        const lastId = latestAnswers.get(data.threadId);
        const last = lastId === undefined ? undefined : items.get(lastId)?.completion;
        if (!last || at >= last.at) {
          if (lastId !== undefined && last) {
            // Replace the entry so an in-flight verification keeps its snapshot.
            items.set(lastId, { completion: { ...last, item: { ...last.item, text: undefined } } });
          }
          latestAnswers.set(data.threadId, id);
        }
      }
      const completion = {
        item: { id, type, status, command, exitCode, tool, server, arguments: args, success,
          result: result ? { isError: result.isError } : result, error: !!error,
          text: type === "agentMessage" && latestAnswers.get(data.threadId) === id ? text : undefined, phase },
        at,
      };
      if (!previous?.completion) items.delete(id);
      items.set(id, { startedAt: previous?.startedAt, completion });
    }
    observed.set(data.threadId, items);
  };
  async function itemsFor(id: string, since: number, delegated: boolean) {
    const liveItems = observed.get(id);
    const items = new Map(liveItems);
    let cursor: string | null = null;
    while (delegated && provider) {
      const page: { data: { item: EvidenceItem; startedAtMs?: number | null; completedAtMs?: number | null }[]; nextCursor: string | null } =
        await provider("thread/items/list", { threadId: id, cursor, limit: 100, sortDirection: "desc" });
      let older = page.data.length > 0;
      for (const entry of page.data) {
        const providerStart = entry.startedAtMs;
        const at = entry.completedAtMs;
        const eventTime = providerStart ?? at;
        if (typeof eventTime !== "number" || !Number.isFinite(eventTime)) {
          older = false;
          continue;
        }
        older &&= eventTime < since;
        if (entry.item.type === "agentMessage" && entry.item.phase === "commentary") continue;
        const previous = items.get(entry.item.id);
        const startedAt = providerStart == null ? previous?.startedAt : Math.min(providerStart, previous?.startedAt ?? Infinity);
        const live = liveItems?.get(entry.item.id);
        if (live && startedAt !== undefined && startedAt < (live.startedAt ?? Infinity)) {
          // Keep the historical start if the provider no longer returns this item on a later read.
          liveItems?.set(entry.item.id, { ...live, startedAt });
        }
        items.set(entry.item.id, {
          startedAt,
          completion: previous?.completion ?? (typeof at === "number" && Number.isFinite(at) ? { item: entry.item, at } : undefined),
        });
      }
      if (older || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return [...items.values()].flatMap(({ startedAt, completion }) => {
      if (!completion || completion.at < since) return [];
      if (completion.item.type !== "agentMessage" &&
          (startedAt === undefined || startedAt < since || startedAt > completion.at)) return [];
      return [completion];
    }).sort((a, b) => a.at - b.at).map(entry => entry.item);
  }
  const verify = async (input: Record<string, unknown>, key?: string, child?: string) => {
    const id = assignedTask ?? input.id;
    const agentId = child ?? lead;
    const targetHead = phase === "review" ? (assignedTask ? head : input.targetHead) as string | null : undefined;
    if (typeof id !== "string") return cliFailure("INVALID_INPUT", "Supply the card being verified.");
    const location = locateBoard(project);
    const attempt = (task: Task) => {
      const epoch = stageEpoch(task, phase);
      const stageAttempt = key ? task.history.findLast((event, index) => {
        const run = event.expertStageRun;
        return index > epoch && run?.key === key && run.phase === phase &&
          run.targetHead === targetHead && run.state !== "done";
      }) : undefined;
      return { boundary: task.history[epoch], stageAttempt };
    };
    const snapshot = () => onBoard(location, store => {
      const task = store.card(id);
      requireState(task, phase === "work" ? ["in_progress"] : ["review"]);
      requireRevision(task, input.revision, true);
      if (phase === "review") verifyReviewDecision(store, task, targetHead);
      const scope = skillProofScope(store, task, phase, key);
      const current = attempt(task);
      const run = current.stageAttempt?.expertStageRun;
      if (scope && key && (run?.state !== "running" || run.sessionId !== sessionId ||
          run.threadId !== lead || run.agentId !== child)) {
        throw new TaskboardError("EXPERT_STAGE_NOT_RUNNING", "Bind the responsible agent to the current stage attempt before verifying its actions.");
      }
      return { scope, current, since: Date.parse((current.stageAttempt ?? current.boundary)?.at ?? task.createdAt) };
    });
    try {
      const { scope, current, since } = snapshot();
      if (!scope) return { ok: true as const, data: { required: false } };
      if (!agentId) return cliFailure("SKILL_USE_REQUIRED", "The responsible Codex thread is unavailable.");
      const currentReview = !assignedTask && phase === "review" && lead ? [...observed.get(lead)?.values() ?? []]
        .map(entry => entry.completion)
        .findLast(entry => entry && actionMatches(entry.item, { server: "ai_taskboard", tool: "task_review" })) : undefined;
      if (!assignedTask && phase === "review" && currentReview?.item.arguments?.id !== id) {
        return cliFailure("REVIEW_REQUIRED", "Open this card with task_review before verifying skill actions.");
      }
      const available = await itemsFor(agentId, Math.max(since, currentReview?.at ?? 0), !!child);
      const items = Object.fromEntries(Object.entries(scope.skillChecks).flatMap(([skill, check]) => {
        const scopedRead = assignedTask && phase === "review" && "tool" in check &&
          reviewSkillTools.some(tool => tool === check.tool);
        const match = available.find(item => {
          if (scopedRead) {
            const args = item.arguments;
            if (args?.id !== id || args.revision !== input.revision ||
                (check.tool === "task_review_diff" && (args.targetHead !== targetHead || args.comparison !== undefined))) {
              return false;
            }
            if (item.type === "mcpToolCall") return actionMatches(item, { ...check, server: "ai_taskboard" });
          }
          return actionMatches(item, check);
        });
        return match ? [[skill, match.id]] : [];
      }));
      const missing = Object.keys(scope.skillChecks).filter(id => !Object.hasOwn(items, id));
      if (missing.length) return cliFailure("SKILL_USE_REQUIRED", "No successful assigned action by this agent for: " + missing.join(", ") + ".");
      let outputs: Record<string, string> | undefined;
      if (child && scope.outputs) {
        const answer = available.findLast(item => item.type === "agentMessage" && item.phase !== "commentary")?.text;
        try {
          const reported = JSON.parse(answer ?? "").outputs;
          if (!reported || Object.keys(reported).length !== scope.outputs.length ||
              scope.outputs.some(name => !Object.hasOwn(reported, name) || typeof reported[name] !== "string" || !reported[name].trim())) {
            throw new Error();
          }
          outputs = Object.fromEntries(scope.outputs.map(name => [name, reported[name].trim()]));
        } catch {
          return cliFailure("EXPERT_RESULT_MISMATCH", "The assigned specialist must return its outputs as a JSON object named outputs.");
        }
        const claimed = input.outputs as Record<string, string> | undefined;
        if (scope.outputs.some(name => outputs![name] !== claimed?.[name]?.trim())) {
          return cliFailure("EXPERT_RESULT_MISMATCH", "The reported outputs differ from the specialist's own answer.");
        }
      }
      const proof: NonNullable<TaskEvent["expertSkillProof"]> = {
        phase, key, targetHead, agentId, sessionId, expertId: scope.expertId, expertRevision: scope.expertRevision, items, outputs,
      };
      return onBoard(location, store => {
        const task = store.card(id);
        requireState(task, phase === "work" ? ["in_progress"] : ["review"]);
        requireRevision(task, input.revision, true);
        if (phase === "review") verifyReviewDecision(store, task, targetHead);
        if (!isDeepStrictEqual(skillProofScope(store, task, phase, key), scope) || !isDeepStrictEqual(attempt(task), current))
          throw new TaskboardError("REVISION_CONFLICT", "The skill assignment changed while verifying it. Reload the assignment.");
        store.save({ ...task, history: [...task.history, { at: new Date().toISOString(), action: "expert-skill-proof",
          actor: phase === "work" ? "agent" : assignedTask ? "reviewer" : "manager", expertSkillProof: proof }] });
        return { ok: true as const, data: { agentId, skillItems: items } };
      });
    } catch (error) {
      return cliFailure(error instanceof TaskboardError ? error.code : "SKILL_EVIDENCE_UNAVAILABLE", (error as Error).message);
    }
  };
  return { bind, observe, verify };
}
