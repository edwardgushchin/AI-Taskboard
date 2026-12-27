import { member, object } from "../cli/model.ts";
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
  targetChanged?: boolean;
};
type Result = { status: string; revision: number };

async function submitChecked(project: string, id: string, input: Record<string, unknown>, profile: string,
  signal: AbortSignal, retry = false): Promise<CliReply<Result>> {
  signal.throwIfAborted();
  const preview = await callCli<Preview>(project, ["preview", id, "--compact"], {
    reuseArtifacts: input.reuseArtifacts, previousToken: input.token,
  });
  signal.throwIfAborted();
  if (!preview.ok) {
    if (preview.error.code === "PENDING_OPERATION" && !retry) {
      return callCli(project, ["submit", id, "--compact"], input);
    }
    return preview;
  }
  const { head, token, paths, tree, target, targetHead, targetChanged } = preview.data;
  if (token !== input.token && !targetChanged) {
    return cliFailure("STALE_SNAPSHOT", "The worktree changed. Prepare a new submission.");
  }
  if (targetChanged && !retry) {
    return { ok: false, error: {
      code: "STALE_SNAPSHOT", message: "Target changed.", details: { targetChanged: true, target },
    } };
  }
  if (tree && targetHead) {
    await runPreviewChecks(profile, project, { taskId: id, head, token, paths, tree, targetHead, stage: "review",
      ...(preview.data.base && { base: preview.data.base }) }, signal);
    signal.throwIfAborted();
  }
  return callCli(project, ["submit", id, "--compact"], { ...input, token });
}

async function submitResult(project: string, id: string, input: Record<string, unknown>, profile: string,
  signal: AbortSignal) {
  signal.throwIfAborted();
  const { rules } = readProjectChecks(profile, project);
  let reply = rules.some(rule => rule.mode !== "off" && rule.stages.includes("review"))
    ? await submitChecked(project, id, input, profile, signal)
    : await callCli<Result>(project, ["submit", id, "--compact"], input);

  // Let merges proceed during the first check. Each retry takes a fresh turn,
  // so an external writer cannot starve queued acceptances.
  for (let retry = 0; retry < 2 && !reply.ok && reply.error.code === "STALE_SNAPSHOT"; retry++) {
    const details = reply.error.details as { targetChanged?: boolean; target?: string } | undefined;
    if (!details?.targetChanged || !details.target) {
      break;
    }
    signal.throwIfAborted();
    reply = await withTargetTurn(project, details.target, () => submitChecked(project, id, input, profile, signal, true));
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
      ? await submitResult(project, id, input, profile, signal)
      : await callCli<Result>(project, [action, id, "--compact"], input);
    if (action === "submit" && reply.ok && reply.data.status === "review") {
      onSubmitted?.(reply.data.revision);
    }
    return worklog ? worklog.remind(reply, action) : reply;
  } catch (error) {
    return cliFailure("INVALID_INPUT", (error as Error).message);
  }
}
