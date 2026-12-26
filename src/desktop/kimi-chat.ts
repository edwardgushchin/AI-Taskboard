import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { boardAgentInstructions, boardWorklog, worklogTool } from "./board-agent-hooks.ts";
import { openBoardMcp } from "./board-mcp.ts";
import { runtimeTransaction } from "./board-runtime.ts";
import { trackProvider } from "./active-runs.ts";
import { withUniversalHistory } from "./universal-session.ts";
import { stopCodexProcess } from "./codex-rpc.ts";
import { cliFailure } from "./cli.ts";
import { kimiSpawn } from "./kimi.ts";
import type { KimiClient } from "./kimi.ts";
import { acpAuthenticate, acpCancel, acpCloseSession, acpInitialize, acpLoadSession, acpNewSession, acpPrompt,
  acpSetConfigOption, acpSetMode, acpSetModel, approvePermissionOptions, kimiAcp, KimiAuthRequired, KimiQuotaRejection } from "./kimi-acp.ts";
import type { AcpContentBlock, AcpSessionUpdate, AcpToolCall } from "./kimi-acp.ts";
import type { BoardActivity, BoardSession, RunAction } from "./codex-chat.ts";
import { kimiSessionPattern } from "../cli/model.ts";
import type { RunActivity } from "../cli/model.ts";

const mimeTypes = new Map([[".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".gif", "image/gif"], [".webp", "image/webp"]]);

async function contentBlocks(text: string, images: string[]): Promise<AcpContentBlock[]> {
  const blocks: AcpContentBlock[] = [{ type: "text", text }];
  for (const path of images) {
    const mimeType = mimeTypes.get(extname(path).toLowerCase());
    if (!mimeType) continue;
    blocks.push({ type: "image", mimeType, data: (await readFile(path)).toString("base64") });
  }
  return blocks;
}

export function isKimiQuotaError(error: unknown): boolean {
  if (error instanceof KimiQuotaRejection) return true;
  const value = error as { dataCode?: unknown; message?: string };
  return /quota|rate.?limit|usage.?limit|429|insufficient/i.test(String(value?.dataCode ?? "") + " " + String(value?.message ?? ""));
}

export async function replyToBoardWithKimi(
  project: string, prompt: string, images: string[], runAction: RunAction,
  tools: object[], instructions: string, signal: AbortSignal, session: BoardSession, client: KimiClient,
): Promise<{ text: string; model?: string; interrupted?: true;
  goalStatus?: "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete" | "cleared" }> {
  const discussion = session.taskDiscussion;
  const role = discussion ? "executor" : session.role ?? "manager";
  const worklog = boardWorklog(project, role, discussion?.taskId);
  const dispatch: RunAction = (name, args, toolSignal) => !session.recovery &&
      (name === "provider_tools" || name === "task_tool_grant" || name === "task_tool_revoke")
    ? Promise.resolve(cliFailure("PROVIDER_TOOLS_UNAVAILABLE", "Provider MCP catalogs are not available in the Kimi manager session."))
    : runAction(name, args, toolSignal);
  const dialogue = !session.goal && !session.resumeGoal && !session.iterativeGoal && !session.separateTurn;
  const roleInstructions = discussion ? instructions : boardAgentInstructions(role, instructions + "\n" + (dialogue ? "Work in the current manager dialogue." : ""));
  const mcpTools = discussion ? session.mcpTools : [...session.mcpTools, worklogTool];
  const mcp = await openBoardMcp(mcpTools, async (name, args, toolSignal) =>
    discussion ? dispatch(name, args, toolSignal) :
    name === worklogTool.name ? worklog.submit(args) : worklog.remind(await dispatch(name, args, toolSignal)));
  const env = { ...(client.env ?? process.env), ...mcp.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("KIMI_MODEL_")) delete env[name];
  }
  const model = session.settings?.model;
  if (client.authMode === "api") {
    env.KIMI_MODEL_NAME = model ?? "kimi-for-coding";
    env.KIMI_MODEL_API_KEY = client.apiKey!;
    env.KIMI_MODEL_PROVIDER_TYPE = "kimi";
    env.KIMI_MODEL_BASE_URL = "https://api.moonshot.ai/v1";
  }
  const launch = kimiSpawn(client);
  const child = spawn(launch.command, launch.args, { cwd: project, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr?.resume();
  const exited = new Promise<void>(resolve => child.once("close", resolve));
  const releaseProvider = trackProvider(project, child.pid);
  const boardToken = Object.values(mcp.env)[0];
  const activity = new Map<string, BoardActivity>();
  let sessionId = session.id && kimiSessionPattern.test(session.id) ? session.id : "";
  const resuming = Boolean(sessionId);
  let replyText = "";
  let messageId: string | undefined;
  let stopRequested = false;
  const pending: AcpContentBlock[][] = [];
  const emit = (item: RunActivity) => {
    activity.set(item.id, item);
    session.onActivity([...activity.values()]);
  };
  session.stageReporter?.listen(emit);
  const handleUpdate = (params: Record<string, unknown>) => {
    if (params.sessionId !== sessionId) return;
    const update = params.update as AcpSessionUpdate | undefined;
    if (!update) return;
    if (update.sessionUpdate === "agent_message_chunk") {
      const chunk = (update.content as { text?: string } | undefined)?.text;
      if (!chunk) return;
      if (role === "reviewer" && "messageId" in update && typeof update.messageId === "string" && update.messageId !== messageId) {
        messageId = update.messageId;
        replyText = "";
      }
      replyText = (replyText + chunk).slice(-100_000);
      emit({ id: "kimi:manager:reply", type: "agentMessage", title: "", text: replyText, status: "inProgress", phase: "final_answer" });
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      if (role === "reviewer" && update.sessionUpdate === "tool_call") {
        replyText = "";
      }
      const call = update.toolCall as AcpToolCall | undefined;
      if (!call?.id) return;
      const previous = activity.get("kimi:manager:tool:" + call.id);
      const status = call.status === "completed" ? "completed" : call.status === "failed" ? "failed" : "inProgress";
      emit({ id: "kimi:manager:tool:" + call.id, type: call.kind === "command" ? "commandExecution" : call.kind === "edit" ? "fileChange" : "mcpToolCall",
        title: call.title || previous?.title || "", text: [previous?.text, call.content].filter(Boolean).join("\n").slice(-100_000), status });
    }
  };
  const rpc = kimiAcp(child, {
    onNotification(method, params) {
      if (method === "session/update") handleUpdate(params);
    },
    async onRequest(method, params) {
      if (method === "session/request_permission") {
        if (discussion) {
          return { outcome: "cancelled" };
        }
        const options = (params.options as { optionId?: string; kind?: string }[] | undefined) ?? [];
        return approvePermissionOptions(options.filter(option => typeof option.optionId === "string") as { optionId: string; kind?: string }[]);
      }
      return undefined;
    },
  });
  const stop = async () => {
    await stopCodexProcess(child)();
    await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 5_000))]);
  };
  const interrupt = async () => {
    stopRequested = true;
    pending.length = 0;
    if (sessionId) await acpCancel(rpc, sessionId);
  };
  signal.addEventListener("abort", interrupt, { once: true });
  try {
    await acpInitialize(rpc, "ai_taskboard", "0.1.0");
    if (client.authMode !== "api") {
      try {
        await acpAuthenticate(rpc);
      } catch (error) {
        if (error instanceof KimiAuthRequired) throw new Error("Sign in to Kimi Code before running the manager. Run `kimi login` in a terminal, then retry.");
        throw error;
      }
    }
    if (!boardToken) throw new Error("The board MCP configuration is unavailable for the Kimi manager.");
    let currentModel: unknown;
    if (sessionId) {
      const loaded = await acpLoadSession(rpc, sessionId, project, {
        ai_taskboard: { type: "http", url: mcp.url, headers: { Authorization: "Bearer " + boardToken } },
      });
      currentModel = loaded?.configOptions?.find(option => option.id === "model")?.currentValue;
    } else {
      const created = await acpNewSession(rpc, project, {
        ai_taskboard: { type: "http", url: mcp.url, headers: { Authorization: "Bearer " + boardToken } },
      });
      currentModel = created.configOptions?.find(option => option.id === "model")?.currentValue;
      sessionId = created.sessionId;
      if (!kimiSessionPattern.test(sessionId)) throw new Error("Kimi returned an unexpected session ID.");
      session.save(sessionId);
    }
    await acpSetMode(rpc, sessionId, "auto");
    if (model && client.authMode !== "api") {
      try {
        await acpSetModel(rpc, sessionId, model);
      } catch (error) {
        throw new Error(`Kimi model ${model}: ${error instanceof Error ? error.message : error}`, { cause: error });
      }
    }
    const effort = session.settings?.effort;
    if (effort) {
      try {
        await acpSetConfigOption(rpc, sessionId, "thinking", effort);
      } catch (error) {
        throw new Error(`Kimi thinking ${effort}: ${error instanceof Error ? error.message : error}`, { cause: error });
      }
    }
    session.bindProvider?.((method, params) => rpc.request(method, params), sessionId);
    session.reviewSkill?.select({ agentId: sessionId, sessionId: session.reviewSkill.sessionId }, false);
    const control = {
      async steer(text: string, steeringImages: string[]) {
        pending.push(await contentBlocks(text, steeringImages));
      },
      interrupt,
    };
    // Chat has a provider lease but no separate turn lease.
    if ("id" in releaseProvider) {
      runtimeTransaction(project, entries => {
        const provider = entries.find(entry => entry.id === releaseProvider.id);
        if (provider) {
          provider.session = {
            provider: "kimi",
            model: env.KIMI_MODEL_NAME ?? model ?? (typeof currentModel === "string" ? currentModel : undefined),
          };
        }
      });
    }
    session.onControl(control, model);
    session.onWaiting(false);
    const initialPrompt = (resuming ? "" : roleInstructions + "\n\n") + prompt;
    let next = await contentBlocks(resuming ? initialPrompt : withUniversalHistory(initialPrompt, session.universalHistory), images);
    for (;;) {
      session.onTurnStarting?.();
      if (role === "reviewer") {
        // Loading a session can replay chunks from earlier turns.
        replyText = "";
      }
      const result = await acpPrompt(rpc, sessionId, next);
      emit({ id: "kimi:manager:reply", type: "agentMessage", title: "", text: replyText, status: "completed", phase: "final_answer" });
      if (result.stopReason === "refusal") {
        throw new Error(discussion ? "Kimi refused the task discussion request." : "Kimi refused the manager request.");
      }
      if (!pending.length) break;
      if (stopRequested || signal.aborted) break;
      if (discussion) {
        replyText = "";
      }
      next = pending.shift()!;
    }
    if (stopRequested || signal.aborted) {
      session.onTurnInterrupted?.();
      return { text: replyText, interrupted: true, model };
    }
    return { text: replyText, model,
      ...(session.goal || session.resumeGoal || session.iterativeGoal ? { goalStatus: "active" as const } : {}) };
  } finally {
    signal.removeEventListener("abort", interrupt);
    await acpCloseSession(rpc, sessionId).catch(() => {});
    await mcp.close().catch(() => {});
    rpc.close();
    child.stdin.end();
    await stop();
    releaseProvider();
  }
}
