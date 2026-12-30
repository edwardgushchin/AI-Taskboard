import { previewCheckTool, previewChecks } from "./project-check-runner.ts";
import { checkSkillEnvironment, skillShell } from "./skill-command.ts";
import { skillCommands } from "../cli/expert-team.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { stopChildProcess } from "./stop-child-process.ts";
import { boardProjectRulesPrompt } from "../cli/board-agents.ts";
import { boardReviewMode, kimiSessionPattern, TaskboardError } from "../cli/model.ts";
import type { BoardSettings, RunActivity } from "../cli/model.ts";
import type { Expert } from "../cli/experts.ts";
import type { KimiClient } from "./kimi.ts";
import { kimiSpawn } from "./kimi.ts";
import { acpAuthenticate, acpCancel, acpCloseSession, acpInitialize, acpNewSession, acpPrompt, acpSetConfigOption, acpSetMode, acpSetModel,
  approvePermissionOptions, kimiAcp, KimiAuthRequired, KimiQuotaRejection } from "./kimi-acp.ts";
import type { AcpSessionUpdate, AcpToolCall } from "./kimi-acp.ts";
import { trackActiveRun } from "./active-runs.ts";
import { boardAgentInstructions, boardWorklog, worklogReminder, worklogTool } from "./board-agent-hooks.ts";
import { checkWaitInstructions, checkWaitTool, executorToolTimeoutSeconds, waitForCheck } from "./check-wait.ts";
import { executorResultTool, recordExecutorResult } from "./executor-results.ts";
import { githubReadTool, readBoardGitHub } from "./github-read.ts";
import { githubCreateMilestoneTool, githubSetMilestoneDueTool, milestonesListTool, recurringChildTool } from "./board-actions.ts";
import { openBoardMcp } from "./board-mcp.ts";
import { checkExecutorSpace } from "./executor-temp.ts";
import { expertCommands, executorExpertTools, leadInstructions, leadSkillInstructions, phaseStageReporter, watchTeamMail } from "./expert-tools.ts";
import { skillCommandTool } from "./skill-evidence.ts";
import { executorCardReference, executorReviewModeInstructions } from "./codex-run.ts";
import type { ExecutorTask } from "./codex-run.ts";
import type { AgentControl } from "./codex-rpc.ts";
import { stopCodexProcess } from "./codex-rpc.ts";
import { callCli } from "./cli.ts";

export async function runKimiSkill(argv: string[], cwd: string, variables: Record<string, string>,
  timeoutMs: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const grouped = process.platform !== "win32";
  const child = spawn(argv[0], argv.slice(1), {
    cwd, env: { ...process.env, ...variables }, windowsHide: true, detached: grouped,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stopTree = stopChildProcess(child);
  let stopping: Promise<void> | undefined;
  let timedOut = false;
  let overflow = false;
  const stop = () => {
    if (stopping) return;
    if (grouped && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      stopping = Promise.resolve();
    } else {
      stopping = stopTree();
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);
  signal?.addEventListener("abort", stop, { once: true });
  const output = { stdout: "", stderr: "" };
  for (const stream of ["stdout", "stderr"] as const) {
    child[stream].setEncoding("utf8").on("data", (chunk: string) => {
      if (output[stream].length + chunk.length > 10 * 1024 * 1024) {
        overflow = true;
        stop();
      } else {
        output[stream] += chunk;
      }
    });
  }
  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => resolve(code ?? 1));
    });
    await stopping;
    signal?.throwIfAborted();
    if (overflow) {
      throw new Error("Skill command output exceeded the buffer limit.");
    }
    return { ...output, exitCode: timedOut ? 124 : exitCode, timedOut };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

export type KimiRun = AgentControl & { threadId: string; completion: Promise<KimiRunFailure | undefined>; recovered?: true };
export type KimiRunFailure = { reason: string; kimiQuota?: true; disconnected?: boolean; interrupted?: boolean; unconfirmed?: true;
  routingDiscoveryFailure?: boolean; malformedMessage?: true };

const requestTool = {
  name: "task_tool_request", description: "Request a missing provider MCP tool for this task. The manager receives a question. Assignment requires a restarted task run; provider permissions still apply.",
  inputSchema: {
    type: "object",
    properties: { server: { type: "string" }, tool: { type: "string" }, reason: { type: "string" } },
    required: ["server", "tool", "reason"],
    additionalProperties: false,
  },
};
const spaceTool = {
  name: "check_executor_space",
  description: "Before a check with a known output size, report available space and any warning for the output volume. Use the absolute output path. Checks without an estimate can run without this call.",
  inputSchema: {
    type: "object", required: ["path", "bytes"], additionalProperties: false,
    properties: { path: { type: "string" }, bytes: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } },
  },
};

function kimiContextTools(recurring: boolean) {
  const tools = [
    worklogTool, checkWaitTool, spaceTool, requestTool, executorResultTool, previewCheckTool, githubReadTool,
    milestonesListTool, githubCreateMilestoneTool, githubSetMilestoneDueTool, ...executorExpertTools,
  ];
  if (recurring) tools.push(recurringChildTool);
  return tools;
}

// Kimi has no sandbox channel comparable to the Codex write probe, so the
// executor instructions are assembled locally instead of reading the shared file.
function kimiExecutorInstructions() {
  return boardAgentInstructions("executor", [
    "AI Taskboard has already started this card and assigned its working directory. Work there using the linked card. Pass --project with the board root in every CLI invocation.",
    "After edits or conflicts reread the card. If show fails, createdAt differs or revision regresses, report why and retry show on the assigned board before writing.",
    checkWaitInstructions,
    "Before starting a check with a known space requirement, call check_executor_space with the absolute output path and the estimated bytes. Without an estimate, run the check as usual.",
    "Board tools are attached through the ai_taskboard MCP server; their names carry the mcp__ai_taskboard__ prefix (for example mcp__ai_taskboard__task_record_result).",
  ].join("\n\n"));
}

const bounded = (value: string) => value.length > 100_000 ? value.slice(0, 100_000) + "\n[…]" : value;

function toolActivityType(kind: string): string {
  if (kind === "command") return "commandExecution";
  if (kind === "edit") return "fileChange";
  if (kind === "mcp") return "mcpToolCall";
  if (kind === "search") return "search";
  return kind || "tool";
}

function toolStatus(status: string | undefined): RunActivity["status"] {
  return status === "completed" ? "completed" : status === "failed" ? "failed" : "inProgress";
}

// Runs one executor turn through `kimi acp`. Mirrors the external contract of
// startCodexRun where the surrounding dispatcher is provider-agnostic: it links
// the returned threadId through the board CLI and persists the published activity.
export async function startKimiRun(client: KimiClient, project: string, cwd: string, task: ExecutorTask,
  onActivity?: (item: RunActivity, currentTurn: boolean) => void, signal?: AbortSignal,
  beforeTurn?: (threadId: string, created: boolean) => Promise<unknown>, desktopProfile?: string,
  onSubmitted?: (revision: number) => void): Promise<KimiRun> {
  signal?.throwIfAborted();
  const apiKey = client.apiKey;
  if (client.authMode === "api" && !apiKey) throw new Error("Add a Kimi API key in AI Taskboard settings.");
  if (!task.git && !task.workingDirectory) throw new Error("The task has no prepared working directory.");
  const runDirectory = realpathSync(cwd);
  if (task.workingDirectory && runDirectory !== task.workingDirectory) {
    throw new Error("The task's working directory now points somewhere else.");
  }
  const settings = await callCli<BoardSettings>(project, ["settings"], undefined, { retryBusy: false });
  if (!settings.ok) throw new TaskboardError(settings.error.code, settings.error.message, settings.error.details);
  const plan = task.expertTeam?.work;
  const commands = skillCommands(plan, runDirectory);
  const hasSkillCommand = commands.length > 0;
  function executeSkill(argv: string[], variables: Record<string, string>, timeoutMs = 120_000) {
    return runKimiSkill(argv, runDirectory, variables, timeoutMs, signal);
  }
  await checkSkillEnvironment(commands, executeSkill);
  const stages = phaseStageReporter(project, "work", task.id);
  const lead = plan?.lead === undefined ? task.expertId : plan.lead;
  const assigned = new Set([lead, ...(plan?.stages.map(stage => stage.expertId) ?? [])].filter(Boolean));
  const specialization = lead ? await callCli<Expert[]>(project, ["expert-context"], { ids: [lead] }, { retryBusy: false }) : undefined;
  if (specialization && !specialization.ok) {
    throw new TaskboardError(specialization.error.code, specialization.error.message, specialization.error.details);
  }
  const skills = specialization?.ok
    ? await leadSkillInstructions(project, task.id, specialization.data[0], plan, "agent") : [];
  // No native subagent channel exists on the Kimi provider: the responsible
  // expert performs the stages itself, which is the board's existing fallback.
  const developerInstructions = kimiExecutorInstructions() + (specialization?.ok ? "\nAssigned expert package for this run:\n" + JSON.stringify(specialization.data) : "") +
    (skills.length ? "\n" + skills.join("\n\n") : "") +
    (plan ? "\n" + leadInstructions + "\nAssigned work plan: " + JSON.stringify(plan) +
      "\nNo native specialist delegation is available in this provider run: perform every stage of the plan yourself in this session and report each stage through expert_stage without an agentId." : "") +
    (hasSkillCommand ? "\nFor a command in skillChecks, call expert_run_skill_command with its exact text and the current revision. If verification rejects the proof, retry only the assigned check and verify again before submitting." : "") +
    (task.expertStage ? "\nAssigned stage: " + JSON.stringify(task.expertStage) + ". Read team_inbox for prerequisite results and peer questions. Produce the declared outputs before submitting." : "") +
    (task.schedule ? "\n" + recurringChildTool.description : "") +
    executorReviewModeInstructions(boardReviewMode(settings.data));
  const worklog = boardWorklog(project, "executor", task.id, undefined, onActivity);
  const tools = kimiContextTools(Boolean(task.schedule));
  if (hasSkillCommand) tools.push(skillCommandTool);
  const checkPreview = desktopProfile && previewChecks(desktopProfile, project, task.id);
  const mcp = await openBoardMcp(tools, async (name, args, requestSignal) => {
    if (name === "expert_stage") return worklog.remind(await stages.report(args));
    if (name === "expert_verify_skills") return worklog.remind(await stages.verify(args));
    if (name === skillCommandTool.name && hasSkillCommand) {
      // ACP does not provide Codex item events. Observe the board's own MCP execution.
      const item = { id: randomUUID(), type: "mcpToolCall", server: "ai_taskboard", tool: name, arguments: args };
      stages.observe({ method: "item/started", params: { threadId: sessionId, item } }, sessionId);
      const commandSignal = signal ? AbortSignal.any([signal, requestSignal]) : requestSignal;
      const reply = await stages.runCommand(args as Record<string, unknown>, (command, stdin, direct, timeoutMs) => {
        if (direct) {
          return executeSkill(direct, { PYTHONIOENCODING: "utf-8" });
        }
        const { argv, env } = skillShell(command, stdin);
        return runKimiSkill(argv, runDirectory, env, timeoutMs ?? 120_000, commandSignal);
      });
      stages.observe({
        method: "item/completed",
        params: {
          threadId: sessionId,
          item: { ...item, status: "completed", result: { isError: !reply.ok } },
        },
      }, sessionId);
      return worklog.remind(reply);
    }
    if (Object.hasOwn(expertCommands, name)) {
      const input = args as Record<string, unknown>;
      if (assigned.size && ((name === "expert_context" && (!Array.isArray(input.ids) || input.ids.some(id => !assigned.has(id)))) ||
          (name === "expert_skill" && !assigned.has(input.expertId as string)))) return { ok: false, error: { code: "EXPERT_SCOPE", message: "Use the assigned specializations or ask the manager to change them." } };
      return worklog.remind(await callCli(project, [expertCommands[name], ...(name.startsWith("team_") || name === "expert_skill" ? [task.id] : [])],
        { ...input, actor: "agent", ...(name === "expert_skill" ? { source: "tool" } : {}),
          ...(name === "expert_list" ? { catalogOnly: true } : {}) }));
    }
    if (name === recurringChildTool.name && task.schedule) return worklog.remind(await callCli(project, ["spawn-child", task.id, "--compact"], args));
    if (name === previewCheckTool.name && checkPreview) {
      return checkPreview(args,
        signal ? AbortSignal.any([signal, requestSignal]) : requestSignal);
    }
    if (name === executorResultTool.name) {
      return recordExecutorResult(project, task.id, args, worklog, desktopProfile,
        signal ? AbortSignal.any([signal, requestSignal]) : requestSignal, onSubmitted);
    }
    if (name === requestTool.name) return worklog.remind(await callCli(project, ["tool-request", task.id, "--compact"], args));
    if (name === checkWaitTool.name) {
      return worklog.remind(await waitForCheck(runDirectory, args, signal ? AbortSignal.any([signal, requestSignal]) : requestSignal));
    }
    if (name === spaceTool.name) {
      const { path, bytes } = args as { path: string; bytes: number };
      return worklog.remind({ ok: true, data: await checkExecutorSpace(path, bytes) });
    }
    if (name === githubReadTool.name) return worklog.remind(await readBoardGitHub(project, args));
    if (name === milestonesListTool.name) return worklog.remind(await callCli(project, ["milestones"]));
    if (name === githubCreateMilestoneTool.name) return worklog.remind(await callCli(project, ["github-milestone-create"], args));
    if (name === githubSetMilestoneDueTool.name) return worklog.remind(await callCli(project, ["github-milestone-due"], args));
    return worklog.submit(args);
  }, executorToolTimeoutSeconds);

  const env = { ...(client.env ?? process.env), ...mcp.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("KIMI_MODEL_")) delete env[name];
  }
  const model = task.execution?.model;
  if (client.authMode === "api") {
    env.KIMI_MODEL_NAME = model ?? "kimi-for-coding";
    env.KIMI_MODEL_API_KEY = apiKey!;
    env.KIMI_MODEL_PROVIDER_TYPE = "kimi";
    env.KIMI_MODEL_BASE_URL = "https://api.moonshot.ai/v1";
  }
  const launch = kimiSpawn(client);
  const child = spawn(launch.command, launch.args, {
    cwd: runDirectory, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr?.resume();
  const exited = new Promise<void>(resolve => child.once("close", resolve));
  const stop = stopCodexProcess(child);
  let stopRequested = false;

  const activity = new Map<string, RunActivity>();
  const emit = (item: RunActivity) => {
    activity.set(item.id, item);
    onActivity?.(item, true);
  };
  let mcpStatus: string | undefined;
  let replyText = "";
  let replySequence = 0;
  let turnFailure: KimiRunFailure | undefined;
  let sessionId = "";
  let promptRunning = false;
  let stopMail: (() => void) | undefined;
  const pendingSteers: { text: string; resolve: () => void; reject: (error: Error) => void }[] = [];

  const handleUpdate = (params: Record<string, unknown>) => {
    if (params.sessionId !== sessionId) return;
    const update = params.update as AcpSessionUpdate | undefined;
    if (!update) return;
    if (update.sessionUpdate === "agent_message_chunk") {
      const chunk = (update.content as { text?: string } | undefined)?.text;
      if (!chunk) return;
      if (mcpStatus !== undefined) {
        mcpStatus = bounded(mcpStatus + chunk);
        return;
      }
      replyText = bounded(replyText + chunk);
      emit({ id: "kimi:reply:" + replySequence, type: "agentMessage", title: "", text: replyText, status: "inProgress", phase: "final_answer" });
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const call = update.toolCall as AcpToolCall | undefined;
      if (!call?.id) return;
      const previous = activity.get("kimi:tool:" + call.id);
      const text = bounded([previous?.text, call.content].filter(Boolean).join("\n"));
      emit({ id: "kimi:tool:" + call.id, type: toolActivityType(call.kind), title: call.title || previous?.title || "",
        text, status: toolStatus(call.status) });
    }
  };

  const rpc = kimiAcp(child, {
    onNotification(method, params) {
      if (method === "session/update") handleUpdate(params);
    },
    async onRequest(method, params) {
      if (method === "session/request_permission") {
        const options = (params.options as { optionId?: string; kind?: string }[] | undefined) ?? [];
        return approvePermissionOptions(options.filter(option => typeof option.optionId === "string") as { optionId: string; kind?: string }[]);
      }
      return undefined;
    },
  });

  let cancelDeadline: NodeJS.Timeout | undefined;
  const cancel = () => {
    if (cancelDeadline) {
      return;
    }
    // Acknowledging session/cancel does not guarantee session/prompt will settle.
    cancelDeadline = setTimeout(() => {
      rpc.fail(new Error("Kimi did not finish cancellation in time."));
      void stop();
    }, 1_000);
    if (sessionId) {
      void acpCancel(rpc, sessionId);
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });

  const close = async () => {
    stopMail?.();
    for (const steer of pendingSteers.splice(0)) {
      steer.reject(new Error("The Kimi session closed."));
    }
    if (sessionId) {
      await acpCloseSession(rpc, sessionId);
    }
    await mcp.close().catch(error => console.warn("Could not close the board MCP server for a Kimi run.", error));
    signal?.removeEventListener("abort", cancel);
    clearTimeout(cancelDeadline);
    rpc.close();
    // Keep the parent alive until Windows has resolved its descendants.
    await stop();
    child.stdin.end();
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([exited, new Promise<void>(resolve => {
        timeout = setTimeout(resolve, 5_000);
      })]);
    } finally {
      clearTimeout(timeout);
      stages.close();
    }
  };

  try {
    signal?.throwIfAborted();
    await acpInitialize(rpc, "ai_taskboard", "0.1.0");
    if (client.authMode !== "api") {
      try {
        await acpAuthenticate(rpc);
      } catch (error) {
        if (error instanceof KimiAuthRequired) {
          throw new Error("Sign in to Kimi Code before running tasks. Run `kimi login` in a terminal, then retry.");
        }
        throw error;
      }
    }
    signal?.throwIfAborted();
    const boardToken = Object.values(mcp.env)[0];
    if (!boardToken) throw new Error("The board MCP configuration is unavailable for the Kimi run.");
    const session = await acpNewSession(rpc, runDirectory, {
      ai_taskboard: { type: "http", url: mcp.url, headers: { Authorization: "Bearer " + boardToken } },
    });
    sessionId = session.sessionId;
    if (!kimiSessionPattern.test(sessionId)) throw new Error("Kimi returned an unexpected session ID.");
    signal?.throwIfAborted();
    const listed = mcp.listedTools();
    if (!listed) {
      throw new TaskboardError("KIMI_MCP_UNAVAILABLE",
        "Kimi did not load ai_taskboard tools (tools/list). Check the local MCP connection and retry.");
    }
    const required = [executorResultTool.name, worklogTool.name, "expert_stage", "expert_verify_skills"];
    if (hasSkillCommand) required.push(skillCommandTool.name);
    const missing = required.filter(name => !listed.has(name));
    if (missing.length) {
      throw new TaskboardError("KIMI_MCP_UNAVAILABLE",
        "Missing ai_taskboard tools: " + missing.join(", ") + ". Restore the tools and retry.");
    }
    // Kimi reports a per-server count, not the names it kept after discovery.
    mcpStatus = "";
    const status = await acpPrompt(rpc, sessionId, "/mcp", 10_000).catch(() => undefined);
    signal?.throwIfAborted();
    const count = /^- ai_taskboard \(http\): connected, (\d+) tools?\s*$/m.exec(mcpStatus)?.[1];
    mcpStatus = undefined;
    if (status?.stopReason !== "end_turn" || count !== String(listed.size)) {
      throw new TaskboardError("KIMI_MCP_UNAVAILABLE",
        `Kimi connected ${count ?? "an unknown number"} of ${listed.size} ai_taskboard tools. Check /mcp and retry.`);
    }
    stages.bind(undefined, sessionId);
    await acpSetMode(rpc, sessionId, "auto").catch(() => {});
    if (model && client.authMode !== "api") await acpSetModel(rpc, sessionId, model);
    if (task.execution?.effort) await acpSetConfigOption(rpc, sessionId, "thinking", task.execution.effort);
    signal?.throwIfAborted();
    await beforeTurn?.(sessionId, true);
    signal?.throwIfAborted();

    const prompt = [
      "Выполни задачу AI Taskboard " + task.id + " в назначенной рабочей папке.",
      "Корень доски: " + project,
      ...(task.universalHistory ? ["Продолжение предыдущей сессии. История карточки и предыдущей работы:\n" + task.universalHistory] : []),
      "Папка задачи: " + runDirectory,
      executorCardReference(task, false),
      ...(task.workingDirectory ? [
        "У задачи нет отдельной ветки или worktree. Используй сценарий сдачи результата вне Git из инструкции.",
      ] : []),
      "Для чтения истории используй show --compact с historyLimit. Повторно используй прочитанные изменения, если снимок совпадает.",
      "Команды, которые должен запускать читатель, оформляй отдельными блоками кода Markdown. Пояснения пиши отдельными абзацами.",
      "Если продолжение зависит только от результата другой карточки этой доски, сохрани прогресс и вызови task_record_result с action pause и input {revision, dependencies, reason}. Укажи ID предварительных карточек и закончи ход после сохранения.",
      task.schedule
        ? "Это очередной запуск повторяющейся задачи. Выполни один проход по текущим условиям и запиши результат через progress с summary и nextStep. Карточка вернётся в готовые до следующего запуска. Не используй submit. Если без посторонней помощи выполнить задачу нельзя, используй block."
        : "Продолжай работу по всем критериям до сдачи через submit. Если сохранён прогресс, возобнови работу с указанного следующего шага и проверь актуальное состояние. Запись progress сохраняет промежуточный результат. Заверши ход только после сдачи, при блокировке с конкретным условием продолжения или по команде пользователя.",
      worklogReminder + " Команды Worklog из истории относятся к прошлым ходам. Объедини изменения и проверки в одну запись.",
      "Перед сдачей сопоставь каждый критерий с результатом в diff или проверке. Для изменённого поведения перечисли существенно разные условия, в которых действует один критерий, и проверь сочетания, где результат может различаться. После возврата проверь другие затронутые сценарии того же критерия.",
      "Для сдачи через Git проверь пробельные ошибки командой git diff --check от базы карточки до сданных изменений.",
      "Если доступ к инструменту отклонён, продолжай разрешённым способом. При исчерпании доступных способов заблокируй задачу: в причине укажи шаг, нужный ресурс и причину отказа, в условии разблокировки — конкретное действие для продолжения.",
      "Use the current description and criteria as active requirements. Resolve confirmed defects in the feedback within that scope. If a remark conflicts with an explicit requirement, preserve the requirement and ask the owner to decide.",
      "If you are continuing after asking a question through team_message, read team_inbox for the linked reply before proceeding.",
      ...(task.feedback ? ["Замечание к последней сдаче: " + task.feedback] : []),
      developerInstructions,
      boardProjectRulesPrompt(project),
    ].join("\n");

    worklog.start(sessionId, "kimi-turn");
    const completion = (async (): Promise<KimiRunFailure | undefined> => {
      const current = session.configOptions?.find(option => option.id === "model")?.currentValue;
      const finishRun = trackActiveRun(project, "executor", {
        provider: "kimi",
        model: env.KIMI_MODEL_NAME ?? model ?? (typeof current === "string" ? current : undefined),
      });
      try {
        for (;;) {
          replyText = "";
          replySequence += 1;
          promptRunning = true;
          const result = await acpPrompt(rpc, sessionId, prompt);
          promptRunning = false;
          const stopReason = result?.stopReason;
          if (stopReason && stopReason !== "end_turn") {
            turnFailure = {
              reason: stopReason === "refusal" ? "Kimi refused the response."
                : stopReason === "max_tokens" ? "Kimi stopped on the model token limit."
                : stopReason === "cancelled" ? "The Kimi turn was cancelled."
                : "Kimi ended the turn: " + stopReason + ".",
              ...(stopReason === "cancelled" ? { interrupted: true } : {}),
            };
          }
          emit({ id: "kimi:reply:" + replySequence, type: "agentMessage", title: "", text: replyText,
            status: turnFailure ? "failed" : "completed", phase: "final_answer" });
          if (cancelDeadline) {
            break;
          }
          const steer = pendingSteers.shift();
          if (!steer) break;
          try {
            promptRunning = true;
            await acpPrompt(rpc, sessionId, steer.text);
            steer.resolve();
            if (cancelDeadline) {
              break;
            }
          } catch (error) {
            steer.reject(error as Error);
            break;
          }
        }
      } catch (error) {
        const message = (error as Error).message;
        const disconnected = !signal?.aborted && message === "The Kimi process closed.";
        turnFailure ??= error instanceof KimiQuotaRejection
          ? { reason: message, kimiQuota: true }
          : { reason: message, disconnected, unconfirmed: true };
      } finally {
        finishRun();
        promptRunning = false;
        worklog.finish(turnFailure ? "failed" : "completed");
        await worklog.drain();
        await close().catch(error => console.warn("Could not close a Kimi run cleanly.", error));
      }
      if (signal?.aborted && !stopRequested && turnFailure) {
        return { reason: signal.reason instanceof Error ? signal.reason.message : "The task run was interrupted.",
          ...(turnFailure.unconfirmed ? { unconfirmed: true } : {}), ...(turnFailure.interrupted ? { interrupted: true } : {}) };
      }
      return turnFailure;
    })();
    const control = {
      async steer(text: string) {
        if (cancelDeadline) {
          throw new Error("The Kimi session is closing.");
        }
        // ACP rejects prompts while a turn is running; queue the message and
        // deliver it as the follow-up prompt once the current turn completes.
        if (!promptRunning) {
          await acpPrompt(rpc, sessionId, text);
          return;
        }
        await new Promise<void>((resolve, reject) => pendingSteers.push({ text, resolve, reject }));
      },
      async interrupt() {
        if (promptRunning) {
          stopRequested = true;
          cancel();
        }
        await completion;
      },
    };
    stopMail = watchTeamMail(project, task.id, control, "agent");
    return { threadId: sessionId, completion, ...control };
  } catch (error) {
    try { worklog.finish(); }
    finally {
      await close().catch(() => {});
      await worklog.drain();
    }
    throw error;
  }
}
