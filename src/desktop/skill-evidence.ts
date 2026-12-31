import { compareDocument } from "./document-scan.ts";
import type { DocumentScan } from "../cli/model.ts";
import { scansStdin } from "./skill-command.ts";
import { isDeepStrictEqual } from "node:util";
import { type BoardStore, locateBoard, onBoard } from "../cli/storage.ts";
import { matchesTimeoutSkill, requireRevision, requireState, TaskboardError } from "../cli/model.ts";
import type { ReviewSkillAttempt, SkillCheck, Task, TaskEvent } from "../cli/model.ts";
import { cargoManifestIssue, reviewSkillBinding, reviewSkillTools, requireReviewSkillActions, skillCommandArgs, skillCommandSeconds, skillProofScope, stageEpoch } from "../cli/expert-team.ts";
import { verifyReviewDecision } from "../cli/acceptance.ts";
import { reviewArtifactFiles } from "../cli/artifacts.ts";
import { cliFailure } from "./cli.ts";
import type { RpcMessage } from "./codex-rpc.ts";

type Request = <T>(method: string, params: object) => Promise<T>;
type ToolContent = { type: string; text?: string };
type EvidenceItem = { id: string; type: string; status?: string; command?: string; exitCode?: number;
  tool?: string; server?: string; arguments?: Record<string, unknown>; success?: boolean;
  result?: { isError?: boolean; content?: ToolContent[] } | null; contentItems?: ToolContent[];
  hasNonEmptyDiff?: boolean; error?: unknown; text?: string; phase?: string };
type Completion = { item: EvidenceItem; at: number };
type Observed = { startedAt?: number; completion?: Completion };

export const skillCommandTool = {
  name: "expert_run_skill_command",
  description: "Run an exact assigned work skill command in the current executor profile and directory. Supply the current card revision and, for a stage, its key after binding the responsible agent. For scan.py - supply the actual nonempty summary as stdin. Retry just this command and verification before submitting.",
  inputSchema: {
    type: "object",
    properties: { revision: { type: "integer" }, key: { type: "string" }, command: { type: "string" }, stdin: { type: "string" } },
    required: ["revision", "command"],
    additionalProperties: false,
  },
};

export function registerReviewSkillAttempt(project: string, id: string, revision: number, targetHead: string | null, attempt: ReviewSkillAttempt) {
  onBoard(locateBoard(project), store => {
    const task = store.card(id);
    requireState(task, ["review"]);
    requireRevision(task, revision, true);
    verifyReviewDecision(store, task, targetHead);
    requireReviewSkillActions(store, task);
    const event: TaskEvent = {
      at: new Date().toISOString(),
      action: "expert-review-attempt",
      actor: "reviewer",
      expertReviewAttempt: { ...attempt, revision, targetHead, binding: reviewSkillBinding(task, store.index.settings) },
    };
    store.save({ ...task, history: [...task.history, event] });
  });
}

function rejectedOption(command: string, result: { stdout: string; stderr: string }) {
  if (result.stdout.trim()) {
    return;
  }
  const diagnostic = /^(?:[^\r\n]*[/\\])?([\w.-]+): (?:bad|unknown|unrecognized) option: (--?[\w-]+)$/i.exec(result.stderr.trim());
  const words = skillCommandArgs(command);
  if (!diagnostic || !words?.length) {
    return;
  }
  const [program, ...args] = words;
  const executable = (name: string) => name.replace(/^.*[/\\]|\.exe$/gi, "").toLowerCase();
  if (executable(program) === executable(diagnostic[1]) && args.includes(diagnostic[2])) {
    return diagnostic[2];
  }
}

function commandMatches(item: EvidenceItem, command: string) {
  if (item.type !== "commandExecution" || typeof item.command !== "string") return false;
  const cmd = item.command.trim();
  const payload = /^(?:"?[^"\s]*[/\\]|"[^"]*[/\\])?(?:pwsh|powershell)(?:\.exe)?"?\s+(?:-\w+\s+)*?-Command\s+(.+)$/is.exec(cmd)?.[1] ??
    /^(?:"?[^"\s]*\/)?(?:bash|sh|zsh)"?\s+-[lc]+\s+(.+)$/s.exec(cmd)?.[1];
  return cmd === command || payload === command || payload === '"' + command + '"' || payload === "'" + command + "'";
}

function hasReviewDiff(item: EvidenceItem) {
  if (item.hasNonEmptyDiff !== undefined) return item.hasNonEmptyDiff;
  const mcp = item.type === "mcpToolCall";
  const parts = mcp ? item.result?.content : item.contentItems;
  if (!Array.isArray(parts)) return false;
  const text = parts.find(part => part?.type === (mcp ? "text" : "inputText"))?.text;
  if (typeof text !== "string") return false;
  try {
    const reply = JSON.parse(text);
    return reply?.ok === true && typeof reply.data?.diff === "string" && reply.data.diff.trim().length > 0;
  } catch {
    return false;
  }
}

function actionMatches(item: EvidenceItem, check: SkillCheck) {
  if ("command" in check) return commandMatches(item, check.command) && item.status === "completed" && item.exitCode === 0;
  const successful = item.type === "dynamicToolCall" ? item.success === true :
    item.type === "mcpToolCall" && item.status === "completed" && !!item.result && !item.error && item.result.isError !== true;
  return successful && item.tool === check.tool && item.server === check.server &&
    (check.tool !== "task_review_diff" || hasReviewDiff(item)) &&
    Object.entries(check.arguments ?? {}).every(([name, value]) => isDeepStrictEqual(item.arguments?.[name], value));
}

export function skillEvidence(project: string, phase: "work" | "review", sessionId: string, assignedTask?: string, head?: string | null) {
  const observed = new Map<string, Map<string, Observed>>();
  const latestAnswers = new Map<string, string>();
  let provider: Request | undefined;
  let lead: string | undefined;
  const bind = (request: Request | undefined, threadId: string) => {
    provider = request;
    lead = threadId;
  };
  const documents = new Map<string, DocumentScan>();
  const running = new Set<string>();
  const completedAcrossRevisions = new Map<string, { started: number; finished: number }>();
  const runCommand = async (input: Record<string, unknown>, execute: (command: string, stdin?: string, argv?: string[], timeoutMs?: number) => Promise<{
    exitCode: number; stdout: string; stderr: string; timedOut?: boolean;
  }>) => {
    const { key, command, revision } = input ?? {};
    if (!assignedTask || phase !== "work" || !lead || typeof command !== "string" ||
        typeof revision !== "number" || !Number.isSafeInteger(revision) || (key !== undefined && (typeof key !== "string" || !key))) {
      return cliFailure("INVALID_INPUT", "Supply the current revision and exact command in the assigned executor run.");
    }
    const scan = scansStdin(command);
    const identity = JSON.stringify([key, command]);
    if (running.has(identity)) {
      return cliFailure("SKILL_COMMAND_BUSY", "The assigned command is still running.");
    }
    running.add(identity);
    try {
      const assignment = onBoard(locateBoard(project), store => {
        const task = store.card(assignedTask);
        requireState(task, ["in_progress"]);
        requireRevision(task, revision, true);
        const scope = skillProofScope(store, task, phase, key);
        const matches = Object.entries(scope?.skillChecks ?? {}).flatMap(([id, check]) =>
          "command" in check && check.command === command ? [id] : []);
        if (!matches.length) {
          throw new TaskboardError("SKILL_COMMAND_NOT_ASSIGNED", "Copy the exact command from the current skillChecks.");
        }
        if (key) {
          const run = task.history.slice(stageEpoch(task, phase) + 1).findLast(({ expertStageRun }) =>
            expertStageRun?.key === key && expertStageRun.phase === phase)?.expertStageRun;
          if (run?.state !== "running" || run.sessionId !== sessionId || run.threadId !== lead) {
            throw new TaskboardError("EXPERT_STAGE_NOT_RUNNING", "Bind the responsible agent to the current stage before running the command.");
          }
        }
        const policies = new Set(matches.map(id => {
          const check = scope!.skillChecks[id];
          return "command" in check ? check.documentPolicy : undefined;
        }));
        if (policies.size > 1) {
          throw new TaskboardError("INVALID_INPUT", "Assign one policy per command.");
        }
        if (scan && (typeof input.stdin !== "string" || !input.stdin.trim() || input.stdin.includes("\0"))) {
          throw new TaskboardError("INVALID_INPUT", "Supply the nonempty summary in stdin for scan.py -.");
        }
        const timeouts = task.skillTimeouts?.filter(item => item.command === command && item.key === key);
        const timeout = timeouts?.[0];
        if (timeouts && (timeouts.length > 1 ||
            (timeout?.state === "approved" && !matches.some(id => matchesTimeoutSkill(timeout, id))))) {
          throw new TaskboardError("INVALID_INPUT", "The timeout does not uniquely match the assigned skill command.");
        }
        const issue = cargoManifestIssue(command, task.git?.worktree ?? task.workingDirectory ?? project, key) ??
          (timeout?.state !== "approved" ? timeout : undefined);
        if (issue) {
          const { reason, condition } = issue;
          const block = { reason, condition };
          store.save({ ...task, skillCommandFailure: { ...block, key, command, skill: matches[0] } });
          return { blocked: block };
        }
        if (timeout || task.skillCommandFailure) {
          // Spend approval under the board lock before dispatch, even if the host restarts.
          store.save({ ...task, skillCommandFailure: undefined,
            skillTimeouts: task.skillTimeouts?.map(item => item === timeout
              ? { ...item, state: "spent", condition: "Повтор уже назначен. Проверьте результат запуска." }
              : item) });
        }
        return {
          seconds: skillCommandSeconds(scope!.skillChecks[matches[0]]),
          skills: matches, context: task.git, policy: [...policies][0], retry: !!timeout,
          scope, createdAt: task.createdAt, historyLength: task.history.length, thread: lead,
        };
      });
      if (assignment.blocked) {
        const reply = cliFailure("SKILL_COMMAND_FAILED", assignment.blocked.reason + "\n" + assignment.blocked.condition);
        reply.error.details = { block: assignment.blocked };
        return reply;
      }
      const { skills, context, policy, retry } = assignment;
      if (policy) {
        const identity = JSON.stringify([revision, key, command]);
        documents.delete(identity);
        const data = await compareDocument(context, command, policy, argv => execute(command, undefined, argv));
        documents.set(identity, data.document);
        return { ok: true as const, data };
      }
      const currentAttempt = (store: BoardStore) => {
        const task = store.card(assignedTask);
        requireState(task, ["in_progress"]);
        // Progress may advance the revision without replacing the assignment or the running stage.
        if (task.createdAt !== assignment.createdAt || task.revision < revision ||
            lead !== assignment.thread || task.history.length < assignment.historyLength ||
            stageEpoch(task, phase) >= assignment.historyLength ||
            task.history.slice(assignment.historyLength).some(event => event.to ||
              (key && event.expertStageRun?.phase === phase && event.expertStageRun.key === key)) ||
            !isDeepStrictEqual(skillProofScope(store, task, phase, key), assignment.scope)) {
          throw new TaskboardError("REVISION_CONFLICT", "The skill assignment or attempt changed during execution.");
        }
        return task;
      };
      completedAcrossRevisions.delete(identity);
      const timeoutMs = retry ? 600_000 : assignment.seconds * 1000;
      const started = performance.now();
      const result = await execute(command, scan ? input.stdin as string : undefined, undefined, timeoutMs);
      const durationMs = Math.round(performance.now() - started);
      if (!result.timedOut && scan && (/^\s*Текст пуст(?:,|\s*$)/im.test(result.stdout + "\n" + result.stderr) ||
          /^\s*\{\s*"empty"\s*:\s*true\s*\}\s*$/.test(result.stdout))) {
        return cliFailure("SKILL_COMMAND_FAILED", "scan.py received empty input. Retry with the summary in stdin.");
      }
      if (result.timedOut || result.exitCode !== 0) {
        const reply = cliFailure("SKILL_COMMAND_FAILED", "The assigned command exited with code " + result.exitCode +
          ". Correct the command's execution conditions and retry only the check.\n" + result.stderr.slice(-4000));
        // Exit status alone cannot distinguish a broken invocation from a failed test.
        const invalidOption = result.timedOut ? undefined : rejectedOption(command, result);
        if (result.timedOut || (skills.length === 1 && invalidOption)) {
          const name = key ? key + "/" + skills[0] : skills[0];
          const block = {
            reason: result.timedOut
              ? "Команда навыка " + name + " превысила лимит времени " + timeoutMs / 1000 +
                " с. Длительность " + durationMs + " мс. Команда " + command
              : "Команда навыка " + name + " содержит недопустимый параметр " + invalidOption + ".",
            condition: result.timedOut
              ? retry
                ? "Повтор исчерпан. Проверьте журнал и причину задержки. Сдача заблокирована."
                : "Проверьте побочные эффекты. Менеджер может снять блокировку с retrySkillCommand: true для одного повтора с лимитом 600 с."
              : "Менеджер исправляет команду навыка " + name + " в рабочем плане.",
          };
          if (result.timedOut) {
            reply.error.message = block.reason + "\n" + block.condition + "\n" + (result.stderr || result.stdout).slice(-4000);
          }
          onBoard(locateBoard(project), store => {
            const task = currentAttempt(store);
            const skillTimeouts = task.skillTimeouts?.filter(item => item.command !== command || item.key !== key) ?? [];
            if (result.timedOut) {
              skillTimeouts.push({ ...block, command, key, skill: skills[0], state: retry ? "spent" : "waiting" });
            }
            store.save({ ...task, skillTimeouts: result.timedOut ? skillTimeouts : task.skillTimeouts, skillCommandFailure: {
              ...block, key, skill: skills[0], command, invalidOption,
            } });
            reply.error.details = { block };
            reply.error.message += "\nIf the command itself is the only blocker, pass details.block unchanged to block. Otherwise describe all blockers.";
          });
        }
        return reply;
      }
      const finished = onBoard(locateBoard(project), store => {
        const task = currentAttempt(store);
        if (retry) {
          const remaining = task.skillTimeouts?.filter(item => item.key !== key || item.command !== command);
          const failure = task.skillCommandFailure;
          store.save({
            ...task,
            skillTimeouts: remaining?.length ? remaining : undefined,
            skillCommandFailure: failure?.command === command && failure.key === key ? undefined : failure,
          });
        }
        return task.revision;
      });
      if (finished !== revision) {
        completedAcrossRevisions.set(identity, { started: revision, finished });
      }
      return { ok: true as const, data: result };
    } catch (error) {
      return cliFailure(error instanceof TaskboardError ? error.code : "SKILL_COMMAND_UNAVAILABLE", (error as Error).message);
    } finally {
      running.delete(identity);
    }
  };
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
          hasNonEmptyDiff: tool === "task_review_diff" ? hasReviewDiff(data.item) : undefined,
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
    const available = [...items.values()].flatMap(({ startedAt, completion }) => {
      if (!completion || completion.at < since) return [];
      if (completion.item.type !== "agentMessage" &&
          (startedAt === undefined || startedAt < since || startedAt > completion.at)) return [];
      return [completion];
    }).sort((a, b) => a.at - b.at).map(entry => entry.item);
    return { available, items };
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
      if (phase === "work" && scope && task.skillTimeouts?.some(item => item.key === key &&
          Object.values(scope.skillChecks).some(check => "command" in check && check.command === item.command))) {
        throw new TaskboardError("SKILL_USE_REQUIRED", "The timed-out skill command has not succeeded.");
      }
      if (scope && key && (run?.state !== "running" || run.sessionId !== sessionId ||
          run.threadId !== lead || run.agentId !== child)) {
        throw new TaskboardError("EXPERT_STAGE_NOT_RUNNING", "Bind the responsible agent to the current stage attempt before verifying its actions.");
      }
      const artifacts = assignedTask && phase === "review" &&
        Object.values(scope?.skillChecks ?? {}).some(check => "tool" in check && check.tool === "task_review_artifact")
        ? reviewArtifactFiles(store, task) : [];
      return { scope, current, artifacts, revision: task.revision, since: Date.parse((current.stageAttempt ?? current.boundary)?.at ?? task.createdAt) };
    });
    try {
      const { scope, current, artifacts, revision, since } = snapshot();
      if (!scope) return { ok: true as const, data: { required: false } };
      if (!agentId) return cliFailure("SKILL_USE_REQUIRED", "The responsible Codex thread is unavailable.");
      const currentReview = !assignedTask && phase === "review" && lead ? [...observed.get(lead)?.values() ?? []]
        .map(entry => entry.completion)
        .findLast(entry => entry && actionMatches(entry.item, { server: "ai_taskboard", tool: "task_review" })) : undefined;
      if (!assignedTask && phase === "review" && currentReview?.item.arguments?.id !== id) {
        return cliFailure("REVIEW_REQUIRED", "Open this card with task_review before verifying skill actions.");
      }
      const { available, items: observedForAgent } = await itemsFor(agentId, Math.max(since, currentReview?.at ?? 0), !!child);
      const failures: string[] = [];
      const reports: Record<string, DocumentScan> = {};
      const items = Object.fromEntries(Object.entries(scope.skillChecks).flatMap(([skill, check]) => {
        // Only a successful command observed here can bridge its exact start and finish revisions.
        const completed = "command" in check && completedAcrossRevisions.get(JSON.stringify([key, check.command]));
        const routed = "command" in check && assignedTask && phase === "work" ? {
          server: "ai_taskboard", tool: skillCommandTool.name,
          arguments: { command: check.command, revision: completed && completed.finished === revision ? completed.started : revision },
        } : undefined;
        const scopedRead = assignedTask && phase === "review" && "tool" in check &&
          reviewSkillTools.some(tool => tool === check.tool);
        const candidates = "command" in check && check.documentPolicy ? available.toReversed() : available;
        const match = candidates.find(item => {
          if (scopedRead) {
            const args = item.arguments;
            if (args?.id !== id || args.revision !== input.revision ||
                (check.tool === "task_review_diff" && (args.targetHead !== targetHead || args.comparison !== undefined))) {
              return false;
            }
            if (check.tool === "task_review_artifact" &&
                !artifacts.some(({ source, sha256 }) => args.source === source && args.sha256 === sha256)) {
              return false;
            }
            if (item.type === "mcpToolCall") return actionMatches(item, { ...check, server: "ai_taskboard" });
          }
          if ("command" in check && check.documentPolicy) {
            const report = documents.get(JSON.stringify([revision, key, check.command]));
            if (!report || !routed || item.type !== "mcpToolCall" || item.arguments?.key !== key ||
                !actionMatches(item, routed)) {
              return false;
            }
            reports[skill] = report;
            return true;
          }
          if ("command" in check && scansStdin(check.command)) {
            const stdin = item.arguments?.stdin;
            return !!routed && item.type === "mcpToolCall" && item.arguments?.key === key &&
              typeof stdin === "string" && !!stdin.trim() && actionMatches(item, routed);
          }
          return actionMatches(item, check) || (item.type === "mcpToolCall" && !!routed &&
            item.arguments?.key === key && actionMatches(item, routed));
        });
        if (!match && "command" in check) {
          const candidate = (item: EvidenceItem) => commandMatches(item, check.command) ||
            (item.type === "mcpToolCall" && item.server === "ai_taskboard" && item.tool === skillCommandTool.name &&
              item.arguments?.command === check.command && item.arguments?.key === key);
          const current = available.findLast(candidate);
          const own = [...observedForAgent.values()].findLast(entry => entry.completion && candidate(entry.completion.item));
          let reason = "no matching command execution event";
          if (current?.type === "mcpToolCall" && current.arguments?.revision !== revision) {
            reason = "command belongs to a different card revision";
          } else if (current?.type === "commandExecution" && typeof current.exitCode === "number" && current.exitCode !== 0) {
            reason = "command exited with code " + current.exitCode;
          } else if (current?.status === "failed" || current?.error || current?.result?.isError === true) {
            reason = "provider reported that the command failed";
          } else if (current) {
            reason = "provider did not confirm successful command completion";
          } else if (own && own.startedAt === undefined) {
            reason = "provider did not confirm the command start";
          } else if (own) {
            reason = "command is outside this attempt";
          } else if ([...observed].some(([thread, entries]) => thread !== agentId &&
              [...entries.values()].some(entry => entry.completion && candidate(entry.completion.item)))) {
            reason = "command belongs to another agent";
          }
          failures.push(skill + ": " + reason + ". " + (routed
            ? "Call " + skillCommandTool.name + " with " + JSON.stringify({ ...routed.arguments, key, stdin: scansStdin(check.command) ? "<summary text>" : undefined }) +
              " as the assigned agent, then retry verification."
            : "Repeat the exact command with the provider's direct command tool, then retry verification."));
        }
        return match ? [[skill, match.id]] : [];
      }));
      const missing = Object.keys(scope.skillChecks).filter(id => !Object.hasOwn(items, id));
      if (missing.length) return cliFailure("SKILL_USE_REQUIRED", "No successful assigned action by this agent for: " +
        missing.join(", ") + ". " + failures.join(" "));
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
        ...(Object.keys(reports).length ? { documents: reports } : {}),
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
  return { bind, observe, verify, runCommand };
}
