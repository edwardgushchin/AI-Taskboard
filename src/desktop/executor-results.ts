import { member, object } from "../cli/model.ts";
import type { boardWorklog } from "./board-worklog.ts";
import { readProjectChecks } from "./project-check-settings.ts";
import { runPreviewChecks } from "./project-check-runner.ts";
import { callCli, cliFailure, type CliReply } from "./cli.ts";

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

type Preview = { base?: string; token: string; paths: string[]; head: string; tree?: string; targetHead: string | null };

async function checkSubmission(project: string, id: string, input: Record<string, unknown>, profile: string,
  signal: AbortSignal): Promise<Extract<CliReply, { ok: false }> | undefined> {
  const { rules } = readProjectChecks(profile, project);
  if (!rules.some(rule => rule.mode !== "off" && rule.stages.includes("review"))) {
    return;
  }
  const preview = await callCli<Preview>(project, ["preview", id, "--compact"], { reuseArtifacts: input.reuseArtifacts });
  if (!preview.ok) {
    if (preview.error.code === "PENDING_OPERATION") {
      return;
    }
    return preview;
  }
  const { head, token, paths, tree, targetHead } = preview.data;
  if (token !== input.token) {
    return cliFailure("STALE_SNAPSHOT", "The worktree changed. Prepare a new submission.");
  }
  if (tree && targetHead) {
    await runPreviewChecks(profile, project, { taskId: id, head, token, paths, tree, targetHead, stage: "review",
      ...(preview.data.base && { base: preview.data.base }) }, signal);
    signal.throwIfAborted();
  }
}

export async function recordExecutorResult(project: string, id: string, args: unknown,
  worklog?: ReturnType<typeof boardWorklog>, profile?: string, signal = new AbortController().signal,
  onSubmitted?: (revision: number) => void) {
  try {
    const value = object(args);
    const action = member(value.action, actions, "action");
    const input = object(value.input);
    const refusal = action === "submit" && profile ? await checkSubmission(project, id, input, profile, signal) : undefined;
    const reply = refusal ?? await callCli<{ status: string; revision: number }>(project, [action, id, "--compact"], input);
    if (action === "submit" && reply.ok && reply.data.status === "review") {
      onSubmitted?.(reply.data.revision);
    }
    return worklog ? worklog.remind(reply, action) : reply;
  } catch (error) {
    return cliFailure("INVALID_INPUT", (error as Error).message);
  }
}
