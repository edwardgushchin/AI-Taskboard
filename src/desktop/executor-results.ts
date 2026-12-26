import { member, object } from "../cli/model.ts";
import type { boardWorklog } from "./board-worklog.ts";
import { deslopReview, deslopRules } from "./deslop-please.ts";
import { callCli, cliFailure, type CliReply } from "./cli.ts";

const actions = ["progress", "checklist", "pause", "block", "message", "submit"] as const;

// Keep executor writes on the existing UTF-8 process boundary. PowerShell 5.1
// string pipelines can replace Unicode with ASCII '?' before the CLI sees it.
export const executorResultTool = {
  name: "task_record_result",
  description: "Record progress, mark a checklist item, wait for prerequisites, report a blocker, message the manager, or submit the assigned task. When only waiting for other cards on this board, use pause with input {revision, dependencies: [task IDs], reason}. It adds prerequisites, keeps existing ones and returns the card to Ready until the prerequisites are accepted. Use block for a separate obstacle. For checklist use input {revision, index, done}, with the 1-based item number from the current card. Report each completed item promptly and reread after a revision conflict. Submit requires a fresh reviewed preview token. For extra review files, set input.artifacts to the individual paths relative to the task worktree. Any PNG needed as evidence must be registered for review, including PNGs committed to Git. The board fixes the project and task ID.",
  inputSchema: { type: "object", properties: {
    action: { type: "string", enum: actions },
    input: { type: "object", additionalProperties: true },
  }, required: ["action", "input"], additionalProperties: false },
};

type Preview = { token: string; paths: string[]; tree?: string; targetHead: string | null };

async function checkSubmission(project: string, id: string, input: Record<string, unknown>, profile: string,
  signal: AbortSignal): Promise<Extract<CliReply, { ok: false }> | undefined> {
  const rules = deslopRules(project, profile).filter(rule =>
    rule.mode === "required" && rule.stages.includes("review"));
  if (!rules.length) {
    return;
  }
  const preview = await callCli<Preview>(project, ["preview", id, "--compact"], { reuseArtifacts: input.reuseArtifacts });
  if (!preview.ok) {
    return preview;
  }
  const { token, paths, tree, targetHead } = preview.data;
  if (token !== input.token) {
    return cliFailure("STALE_SNAPSHOT", "The worktree changed. Prepare a new submission.");
  }
  const reports = [];
  for (const rule of rules) {
    const result = await deslopReview(project, { id, paths, targetHead, tree, rule }, signal);
    if (result.blocking) {
      reports.push("text" in result ? JSON.parse(result.text) : result);
    }
  }
  signal.throwIfAborted();
  if (reports.length) {
    const message = reports.map(report => report.name + ": " +
      (report.complete ? "findings remaining: " + report.total : "incomplete (" + report.status + ")")).join(", ");
    return { ok: false, error: { code: "DESLOP_REQUIRED", message, details: { reports } } };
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
