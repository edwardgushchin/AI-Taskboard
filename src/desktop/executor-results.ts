import { matchingReceipt, prepareSubmission } from "../cli/submission-recovery.ts";
import { locateBoard, onBoard } from "../cli/storage.ts";
import { TaskboardError, member, object } from "../cli/model.ts";
import type { boardWorklog } from "./board-worklog.ts";
import { readProjectChecks } from "./project-check-settings.ts";
import { runPreviewChecks } from "./project-check-runner.ts";
import { callCli, cliFailure, withTargetTurn, type CliReply } from "./cli.ts";

const actions = ["progress", "checklist", "pause", "block", "message", "submit"] as const;

// Keep executor writes on the existing UTF-8 process boundary. PowerShell 5.1
// string pipelines can replace Unicode with ASCII '?' before the CLI sees it.
export const executorResultTool = {
  name: "task_record_result",
  description: "Record progress, mark a checklist item, wait for prerequisites, report a blocker, message the manager, or submit the assigned task. When only waiting for other cards on this board, use pause with input {revision, dependencies: [task IDs], reason}. It adds prerequisites, keeps existing ones and returns the card to Ready until the prerequisites are accepted. Use block for a separate obstacle. For checklist use input {revision, index, done}, with the 1-based item number from the current card. Report each completed item promptly and reread after a revision conflict. Submit requires a fresh reviewed preview token. For CHECKS_REQUIRED reports with lintExceptions, fix the code or request independent review with input.lintExceptions entries containing exactly id, reason, reference (open T-xxxx or docs/...md#decision), removeWhen. For extra review files, set input.artifacts to the individual paths relative to the task worktree. Any PNG needed as evidence must be registered for review, including PNGs committed to Git. The board fixes the project and task ID.",
  inputSchema: { type: "object", properties: {
    action: { type: "string", enum: actions },
    input: { type: "object", additionalProperties: true },
  }, required: ["action", "input"], additionalProperties: false },
};

type Preview = {
  base?: string;
  token: string;
  paths: string[];
  head: string;
  tree?: string;
  target?: string;
  targetHead: string | null;
  retryIdentity?: string;
  targetChanged?: boolean;
};
type Result = { status: string; revision: number };

async function checkSubmission(project: string, id: string, input: Record<string, unknown>, profile: string,
  signal: AbortSignal): Promise<CliReply<Result>> {
  signal.throwIfAborted();
  const location = locateBoard(project);
  function receipt(request: Record<string, unknown>): CliReply<Result> | undefined {
    return onBoard(location, store => {
      const task = store.card(id);
      if (matchingReceipt(task, request)) {
        return { ok: true, data: { status: task.status, revision: task.revision } };
      }
    });
  }
  const delivered = receipt(input);
  if (delivered) {
    return delivered;
  }
  const { rules } = readProjectChecks(profile, project);
  async function submit(token: unknown): Promise<CliReply<Result>> {
    const request = { ...input, token };
    const saved = onBoard(location, store => prepareSubmission(store, store.card(id), request, input));
    const reply = await callCli<Result>(project, ["submit", id, "--compact"], request);
    if (!reply.ok && saved.submissionRecovery?.phase === "waiting" &&
        ["CLI_UNAVAILABLE", "BOARD_BUSY"].includes(reply.error.code)) {
      return receipt(request) ?? reply;
    }
    return reply;
  }
  const checks = rules.some(rule => rule.mode !== "off" && rule.stages.includes("review"));
  let previous: Preview | undefined;
  let previousToken = input.token;
  async function attempt(): Promise<CliReply<Result>> {
    signal.throwIfAborted();
    const preview = await callCli<Preview>(project, ["preview", id, "--compact"], {
      artifacts: input.artifacts,
      reuseArtifacts: input.reuseArtifacts,
      previousToken,
    });
    if (!preview.ok) {
      if (!previous && preview.error.code === "PENDING_OPERATION") {
        return submit(input.token);
      }
      return receipt(input) ?? preview;
    }
    const { head, token, paths, tree, targetHead, base, retryIdentity } = preview.data;
    const valid = previous
      ? retryIdentity === previous.retryIdentity && targetHead !== previous.targetHead &&
        (base ?? targetHead) === (previous.base ?? previous.targetHead)
      : token === previousToken || preview.data.targetChanged;
    if (!valid) {
      return cliFailure("STALE_SNAPSHOT", "The worktree changed. Prepare a new submission.");
    }
    signal.throwIfAborted();
    if (checks && tree && targetHead) {
      await runPreviewChecks(profile, project, { taskId: id, head, token, paths, tree, targetHead, stage: "review",
        ...(base && { base }) }, signal, false, undefined, true);
      signal.throwIfAborted();
    }
    previous = preview.data;
    return submit(token);
  }

  let reply = checks ? await attempt() : await submit(input.token);
  // Rejoin the tail after each race, including a second external ref update.
  for (let retry = 0; retry < 2 && !reply.ok && reply.error.code === "STALE_SNAPSHOT"; retry++) {
    // Direct submits and interrupted operations can fail before the first preview.
    const details = reply.error.details as { targetChanged?: boolean; target?: string; retryToken?: string } | undefined;
    const target = previous?.target ?? (details?.targetChanged ? details.target : undefined);
    if (!target || (previous && (!previous.targetHead || !previous.retryIdentity))) {
      break;
    }
    if (details?.retryToken) {
      // The CLI verified the commit against the intent. Pin the next preview to that commit.
      previousToken = details.retryToken;
      previous = undefined;
    }
    const before = previous;
    reply = await withTargetTurn(project, target, attempt);
    if (before === previous) {
      break;
    }
  }
  return reply;
}

export async function recordExecutorResult(project: string, id: string, args: unknown,
  worklog?: ReturnType<typeof boardWorklog>, profile?: string, signal = new AbortController().signal,
  onSubmitted?: (revision: number) => void) {
  try {
    const value = object(args);
    const action = member(value.action, actions, "action");
    const input = object(value.input);
    const reply = action === "submit" && profile
      ? await checkSubmission(project, id, input, profile, signal)
      : await callCli<Result>(project, [action, id, "--compact"], input);
    if (action === "submit" && reply.ok && reply.data.status === "review") {
      onSubmitted?.(reply.data.revision);
    }
    return worklog ? worklog.remind(reply, action) : reply;
  } catch (error) {
    return cliFailure(error instanceof TaskboardError ? error.code : "INVALID_INPUT", (error as Error).message);
  }
}
