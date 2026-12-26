import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { strToU8, zipSync } from "fflate";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";
import { saveManagerHistory } from "../src/desktop/manager-history.ts";
import { locateBoard, onBoard } from "../src/cli/storage.ts";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { plannedFields } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const baseline = process.argv.includes("--baseline");
const unblockOnly = process.argv.includes("--unblock");
const chronology = process.argv.includes("--chronology");
const phases = baseline || unblockOnly ? [["--first"]] : [["--first"], ["--restart"]];
const { scratch, artifacts } = await electronCheck(import.meta.url, "manager-recovery", unblockOnly ? 840_000 : 480_000, phases);
const { app, BrowserWindow, nativeImage } = await import("electron");
const require = createRequire(import.meta.url);
const node = process.env.TASKBOARD_CHECK_NODE;
const cliPath = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const project = join(scratch, "Проверка восстановления");
const other = join(scratch, "other-board");
const profile = join(scratch, "profile");
const transcript = join(scratch, "provider.jsonl");
const fake = join(scratch, "provider.cjs");
const terminalMarker = join(scratch, "overload-terminal");
const restartMarker = join(scratch, "restart-provider-ready");
const lateAnswerMarker = join(scratch, "late-answer-ready");
const restoreAnswerMarker = join(scratch, "saved-answer-ready");
const unknownTerminalMarker = join(scratch, "unknown-terminal");
const lateUnblockMarker = join(scratch, "late-unblock-terminal");
const repeatedUnblockMarker = join(scratch, "repeated-unblock-terminal");
const broadTagPlan = join(scratch, "broad-tag-plan.json");
const docxPath = join(scratch, "план.docx");
const pngName = "схема.png";
const pdfName = "проверка.pdf";
const pdfPath = join(scratch, pdfName);
const quote = 'Quote 1:\n```\nСверь строку «Связь восстановлена».\n```\nUser comment:\n```\nСохрани эту цитату.\n```';
const first = process.argv.includes("--first");
const revision = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8",
}).trim();
const timeout = "Codex did not respond in time.";
const capacity = "Selected model is at capacity. Please try a different model.";
const reconnecting = "Reconnecting... 2/5";
const waiting = "Ожидает восстановления ответа";
const stopRecovery = "Остановить повтор";
const stopped = "Ответ остановлен.";
const stopRisk = "Итог хода не подтверждён. Продолжение может повторить уже выполненное действие.";
const manualRecovery = "Восстановить ответ";
const messages = {
  overload: "Создай карточку для проверки очереди",
  restore: "Подведи итог проверки очереди",
  late: "Сохрани окончательный ответ после тайм-аута",
  denied: "Смоделируй окончательный отказ",
  drop: "Проверь варианты оптимизации кэша",
  delayed: "Ответь с задержкой",
  stop: "Дождись команды остановки",
  cancel: "Не повторяй после команды остановки",
  unknown: "Проверь ход с неизвестным исходом",
  goal: "Удерживай цель активной во время проверки диалога",
  next: "Ответь на следующее сообщение",
  afterLate: "Ответь после сохранённого итога",
  other: "Ответь в независимой очереди",
  legacy: "Проверь план по T-0001",
  cache: "Проверь оптимизацию кэша",
  fresh: "Разблокируй T-0013",
  direct: "Разблокируй T-0012",
  already: "Разблокируй карточку T-0012",
  ordinal: "разблокируй 14 таску",
  quoteOnly: "Цитата «Разблокируй T-0015»",
  ambiguous: "Разблокируй T-0014 или T-0015",
  unblock: "разблокируй т50",
  stopUnblock: "разблокируй т51",
  liveUnblock: "разблокируй т52",
  partial: "Пожалуйста, разблокируй т53; затем разблокируй т54",
  independent: "разблокируй т55; независимо разблокируй т56",
  dependent: "разблокируй т57; затем разблокируй т58",
  unclear: "разблокируй т59; разблокируй т60",
  lateUnblock: "разблокируй т61",
  tagsAfter: "Обнови теги всей доски",
  tagsBefore: "Обнови теги на доске",
  tagsWhileUnknown: "Обнови тематические теги на доске",
  recoverTags: "Исправь теги T-0062: новые, обзор",
  recoverPause: "Поставь работу над «Проверка разблокировки T-0063» на паузу",
  broadTags: "Исправь теги всей доски",
  compound: "Разблокируй T-0064 и покажи её статус",
  unknownFailed: "Разблокируй карточку T-0065",
  namedCard: "Разблокируй карточку T-0066",
};
const unblockCases = Object.fromEntries([
  [messages.unblock, { next: 50 }],
  [messages.stopUnblock, { live: true }],
  [messages.liveUnblock, { live: true }],
  [messages.partial, { first: 53, next: 54, revision: 2 }],
  [messages.independent, { first: 55, next: 56, revision: 1 }],
  [messages.dependent, { first: 57, next: 58, revision: 1 }],
  [messages.unclear, { first: 59, next: 60, revision: 1 }],
  [messages.lateUnblock, { next: 61, waitForTerminal: true }],
]);
const tagCases = {
  [messages.tagsAfter]: { card: 50, color: "#315C84" },
  [messages.tagsBefore]: { card: 61, color: "#437654" },
  [messages.tagsWhileUnknown]: { card: 52, color: "#70338A" },
};
const editCases = {
  [messages.recoverTags]: {
    tool: "task_update",
    args: { id: "T-0062", revision: 2, tags: ["новые", "обзор"], note: "Правка тегов по поручению владельца" },
  },
  [messages.recoverPause]: { tool: "board_auto_queue", args: { revision: 0, hold: ["T-0063"] } },
};
const title = "Проверка очереди";
const draft = plannedFields({
  title, description: "Карточка для проверки повторного действия.", criteria: ["Создана одна карточка."],
  tags: ["проверка"],
});
const cacheTitle = "Оптимизация кэша";
const cacheDraft = plannedFields({
  title: cacheTitle, description: "Сравнить варианты кэширования.", criteria: ["Оценены варианты."],
  tags: ["проверка"],
});
const success = "Ход проверен и завершён.";
const restored = "Сохранённый итог провайдера.";
const late = "Поздний итог прочитан из истории провайдера.";
const reconciled = "Текущее состояние подтверждено. Продолжение подготовлено.";
const rejected = "Провайдер окончательно отклонил запрос.";
const providerFailure = "App Server reported an internal failure after accepting the turn.";

function cli(root, args, input) {
  const reply = JSON.parse(execFileSync(node, [cliPath, "--project", root, "--json", ...args], {
    encoding: "utf8", windowsHide: true, timeout: 15_000, input: input && JSON.stringify(input),
  }));
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
}

function provider() {
  const { appendFileSync, existsSync, readFileSync } = require("node:fs");
  const { randomUUID } = require("node:crypto");
  const { spawnSync } = require("node:child_process");
  const { createInterface } = require("node:readline");
  const [log, inputs, ...flags] = process.argv.slice(2);
  const {
    messages, draft, cacheDraft, success, restored, late, reconciled, rejected, capacity, reconnecting, providerFailure,
    terminalMarker, restartMarker, lateAnswerMarker, restoreAnswerMarker, unknownTerminalMarker,
    lateUnblockMarker, repeatedUnblockMarker, broadTagPlan, pdfName,
    baseline, unblockCases, tagCases, editCases,
  } = JSON.parse(inputs);
  let threadId, turnId, clientId, interruptTimer, toolHeartbeat, mutation, prompt, goal;
  let broadBatch = [];
  let broadAttempt;
  let instructions;
  const send = event => console.log(JSON.stringify(event));
  const record = (event, details = {}) => appendFileSync(log, JSON.stringify({
    event, threadId, turnId, clientId, prompt, pid: process.pid, at: Date.now(), ...details,
  }) + "\n");
  const history = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : [];
  const savedGoal = id => history().findLast(event => event.event === "goal" && event.threadId === id)?.goal ?? null;
  function status(turn) {
    if (turn.prompt === messages.lateUnblock && turn.attempt === 2 && !existsSync(repeatedUnblockMarker)) {
      return "inProgress";
    }
    if (unblockCases[turn.prompt]?.waitForTerminal && turn.attempt === 1 && !existsSync(lateUnblockMarker)) {
      return "inProgress";
    }
    if (unblockCases[turn.prompt]?.live) {
      return history().some(event => event.event === "turn/interrupt" && event.turnId === turn.turnId)
        ? "interrupted" : "inProgress";
    }
    if (turn.prompt === messages.unknown && turn.attempt === 1) {
      return existsSync(unknownTerminalMarker) ? "interrupted" : "unknown";
    }
    if (turn.prompt === messages.overload && turn.attempt === 1 && !existsSync(terminalMarker)) return "inProgress";
    if (turn.prompt === messages.drop && turn.attempt === 1 && !existsSync(restartMarker)) return "inProgress";
    if (turn.prompt === messages.late) return existsSync(lateAnswerMarker) ? "completed" : "inProgress";
    if (turn.prompt === messages.restore) return existsSync(restoreAnswerMarker) ? "completed" : "inProgress";
    const terminal = history().findLast(event => event.event === "terminal" && event.turnId === turn.turnId);
    if (terminal?.status === "failed") return "failed";
    return "interrupted";
  }
  const notice = (method, params) => send({ method, params: { threadId, turnId, ...params } });
  const done = (status, error) => {
    clearTimeout(interruptTimer);
    record("terminal", { status, error });
    notice("turn/completed", { turn: { id: turnId, status, ...(error ? { error: { message: error } } : {}) } });
    if (unblockCases[prompt] || tagCases[prompt] || editCases[prompt]) setTimeout(() => process.exit(0), 100);
  };
  const final = text => notice("item/completed", {
    item: { type: "agentMessage", phase: "final_answer", id: randomUUID(), text },
  });
  const activity = () => {
    notice("item/completed", { item: {
      type: "agentMessage", phase: "commentary", id: randomUUID(), text: "Сверяю состояние очереди.",
    } });
    notice("item/completed", { item: {
      type: "mcpToolCall", id: randomUUID(), server: "ai_taskboard", tool: "expert_list",
      status: "completed", arguments: {}, result: { content: [] },
    } });
  };
  function callTool(id, tool, args) {
    send({ id, method: "item/tool/call", params: {
      threadId, turnId, callId: randomUUID(), tool, arguments: args,
    } });
  }
  function unblock(id, card, revision) {
    callTool(id, "task_unblock", {
      id: "T-" + String(card).padStart(4, "0"),
      revision,
      reason: "Сохранённое поручение владельца",
    });
    // The fixture leaves the provider connected while the real Windows CLI command runs.
    toolHeartbeat = setInterval(() => notice("turn/fixture-progress", {}), 2000);
  }
  async function boardRpc(method, params) {
    const flag = flags.find(value => value.includes("ai_taskboard") && value.includes("http"));
    const response = await fetch(flag.match(/http[^"]+/)[0], {
      method: "POST", headers: { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return (await response.json()).result;
  }
  async function reply(line) {
    const { id, method, params, result: rpcResult } = JSON.parse(line);
    if (id === 958 && method === undefined) {
      const current = broadBatch.shift();
      record("broad-tag", { card: current.id, success: rpcResult?.success });
      if (broadBatch.length) {
        callTool(958, "task_update", broadBatch[0]);
      } else {
        clearInterval(toolHeartbeat);
        if (broadAttempt === 1) {
          done("interrupted");
        } else {
          final("Все теги обновлены.");
          done("completed");
        }
      }
      return;
    }
    if (id === 959 && method === undefined) {
      clearInterval(toolHeartbeat);
      record("compound-status", { success: rpcResult?.success });
      final("Статус карточки проверен.");
      done("completed");
      return;
    }
    if (id === 957 && method === undefined) {
      clearInterval(toolHeartbeat);
      record("saved-edit", {
        success: rpcResult?.success,
        error: rpcResult?.success ? undefined : rpcResult?.contentItems?.[0]?.text,
      });
      if (prompt === messages.recoverTags) {
        done("failed", providerFailure);
      } else {
        final("Изменение сохранено.");
        done("completed");
      }
      return;
    }
    if (id === 955 && method === undefined) {
      clearInterval(toolHeartbeat);
      const result = JSON.parse(rpcResult.contentItems[0].text);
      record("stale-unblock", { success: rpcResult.success, code: result.error?.code });
      callTool(956, "tag_set_color", { name: "проверка", color: tagCases[prompt].color });
      toolHeartbeat = setInterval(() => notice("turn/fixture-progress", {}), 2000);
      return;
    }
    if (id === 956 && method === undefined) {
      clearInterval(toolHeartbeat);
      record("tag-update", { success: rpcResult?.success });
      final("Теги обновлены.");
      done("completed");
      return;
    }
    if ([952, 953, 954].includes(id) && method === undefined) {
      clearInterval(toolHeartbeat);
      record("unblockTool", { operation: id, success: rpcResult?.success });
      if (id === 952) {
        if (prompt === messages.partial) {
          done("failed", providerFailure);
        } else {
          done("interrupted");
        }
      } else if (id === 953) {
        unblock(954, unblockCases[prompt].next, 2);
      } else if (prompt === messages.lateUnblock) {
        record("continuation-disconnected");
        process.exit(0);
      } else if (prompt === messages.compound) {
        callTool(959, "task_show", { id: "T-0064" });
        toolHeartbeat = setInterval(() => notice("turn/fixture-progress", {}), 2000);
      } else {
        final(rpcResult?.success ? "Разблокировка сохранена." : "Разблокировка не сохранена.");
        done("completed");
      }
      return;
    }
    if (id === 951 && method === undefined) {
      record("mutation", { result: rpcResult, safe: mutation === "safe" });
      if (mutation === "safe") {
        final(reconciled);
        done("completed");
      }
      return;
    }
    if (id === undefined) return;
    let result = {};
    if (method === "command/exec") {
      const [exe, ...args] = params.command;
      const check = spawnSync(exe, args, { cwd: params.cwd, encoding: "utf8",
        windowsHide: true, env: { ...process.env, ...params.env } });
      result = { exitCode: check.status, stdout: check.stdout, stderr: check.stderr };
    } else if (method === "thread/start" || method === "thread/resume") {
      instructions = params.developerInstructions;
      threadId = params.threadId ?? randomUUID();
      record(method, { sandbox: params.sandbox, approvalPolicy: params.approvalPolicy });
      result = { thread: { id: threadId }, approvalPolicy: params.approvalPolicy,
        approvalsReviewer: params.approvalsReviewer, activePermissionProfile: { id: params.permissions } };
    } else if (method === "config/read") {
      result = { config: { mcp_servers: { ai_taskboard: { url: "http://127.0.0.1/mcp" } } } };
    } else if (method === "model/list") {
      result = { data: [{ id: "gpt-6.2-sol", model: "gpt-6.2-sol", isDefault: true,
        defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }], nextCursor: null };
    } else if (method === "mcpServerStatus/list") {
      const { tools } = await boardRpc("tools/list");
      result = { data: [{ name: "ai_taskboard", tools: Object.fromEntries(tools.map(tool => [tool.name, tool])) }] };
    } else if (method === "thread/goal/get") {
      result = { goal: savedGoal(params.threadId) };
    } else if (method === "thread/goal/set") {
      const previous = savedGoal(params.threadId);
      goal = {
        objective: params.objective ?? previous?.objective,
        status: params.status ?? previous?.status,
      };
      record("goal", { goal });
      result = { goal };
      if (goal.status === "paused" && prompt === messages.goal) {
        send({ id, result });
        done("interrupted");
        return;
      }
    } else if (method === "thread/read") {
      const last = history().findLast(event => event.event === "turn/start" && event.threadId === params.threadId);
      const active = last && status(last) === "inProgress";
      result = { thread: { id: params.threadId, status: { type: active ? "active" : "idle" } } };
    } else if (method === "thread/items/list") {
      result = { data: [], nextCursor: null };
    } else if (method === "thread/turns/list") {
      threadId = params.threadId;
      const turns = history().filter(event => event.event === "turn/start" && event.threadId === threadId).toReversed();
      record(method, { status: turns[0] && status(turns[0]), inspected: turns[0]?.prompt });
      result = {
        data: turns.map(turn => {
          const state = status(turn);
          const answer = turn.prompt === messages.restore && state === "completed" ? restored :
            turn.prompt === messages.broadTags && turn.attempt === 2 ? "Все теги обновлены." :
            turn.prompt === messages.late && state === "completed" ? late : undefined;
          const items = [{ type: "userMessage", clientId: turn.clientId }];
          if (turn.prompt === messages.unknownFailed) items.push({ type: "commandExecution" });
          if (answer) items.push({ type: "agentMessage", phase: "final_answer", text: answer });
          return {
            id: turn.turnId, status: state, completedAt: state === "inProgress" ? null : Date.now(),
            ...(state === "failed" ? { error: { message: turn.prompt === messages.denied ? rejected : providerFailure } } : {}),
            itemsView: "full", items,
          };
        }),
      };
    } else if (method === "turn/start") {
      const attachmentContext = params.additionalContext?.ai_taskboard_attachments?.value;
      const { attachments, quotedReferences } = attachmentContext ? JSON.parse(attachmentContext) : {};
      const requestText = params.input.find(item => item.type === "text")?.text ?? "";
      prompt = attachments?.some(file => file.name === pdfName) ? messages.late : requestText;
      const attempt = history().filter(event => event.event === method && event.prompt === prompt).length + 1;
      turnId = randomUUID();
      clientId = params.clientUserMessageId;
      record(method, {
        attempt, requestText, quotedReferences, sandbox: params.sandboxPolicy?.type,
        attachments: attachments?.map(({ name, image, path, error }) => ({
          name, image, path, error,
          localBytes: path ? readFileSync(path).length : undefined,
        })),
        images: params.input.filter(item => item.type === "image").map(item => item.url),
      });
      send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
      const target = new Map([
        [messages.fresh, "T-0013"], [messages.direct, "T-0012"], [messages.ordinal, "T-0014"],
        [messages.already, "T-0012"],
      ]).get(prompt);
      if (target || prompt === messages.quoteOnly || prompt === messages.ambiguous) {
        const { tools } = await boardRpc("tools/list");
        const available = tools.some(tool => tool.name === "task_unblock");
        record("scope", {
          available,
          clarify: instructions.includes("ambiguous unblock target, ask once"),
          refusal: instructions.includes("without asking to repeat the command"),
        });
        if (target && available) {
          const apply = async (card, revision = 2) => {
            const result = await boardRpc("tools/call", {
              name: "task_unblock", arguments: { id: card, revision, reason: "Команда владельца" },
            });
            return JSON.parse(result.content[0].text);
          };
          const denied = await apply("T-0015");
          const saved = await apply(target, prompt === messages.already ? 3 : 2);
          const duplicate = saved.ok ? await apply(target) : undefined;
          record("write", {
            denied: denied.error?.code, saved: saved.ok, duplicate: duplicate?.ok, reason: saved.error?.message,
          });
          final(saved.ok ? "Разблокировка сохранена." : saved.error.message);
        } else {
          final(prompt === messages.ambiguous ? "Какую карточку разблокировать?" : "Без изменений.");
        }
        done("completed");
        return;
      }
      const scenario = unblockCases[prompt];
      if (scenario) {
        if (scenario.live) {
          notice("item/completed", { item: { type: "agentMessage", phase: "commentary", id: randomUUID(), text: "Сверяю карточку." } });
        } else if (attempt === 1 && scenario.first) {
          unblock(952, scenario.first, scenario.revision);
        } else if (attempt === 1) {
          notice("item/completed", {
            item: { type: "agentMessage", phase: "commentary", id: randomUUID(), text: "Сверяю карточку." },
          });
          // Keep the accepted request and the system interruption observable as separate events.
          interruptTimer = setTimeout(() => done("interrupted"), 250);
        } else {
          callTool(953, "task_set_executor_access", { id: "T-0050", fullAccess: true });
        }
      } else if (prompt === messages.broadTags) {
        broadAttempt = attempt;
        const plan = JSON.parse(readFileSync(broadTagPlan, "utf8"));
        broadBatch = attempt <= 2 ? plan.slice(attempt - 1, attempt) : plan.slice(2);
        callTool(958, "task_update", broadBatch[0]);
        toolHeartbeat = setInterval(() => notice("turn/fixture-progress", {}), 2000);
      } else if (prompt === messages.compound) {
        unblock(954, 64, 2);
      } else if (prompt === messages.unknownFailed) {
        done("failed", providerFailure);
      } else if (prompt === messages.namedCard) {
        unblock(954, 66, 2);
      } else if (tagCases[prompt]) {
        unblock(955, tagCases[prompt].card, 2);
      } else if (editCases[prompt]) {
        if (prompt === messages.recoverPause && attempt === 1) {
          done("failed", providerFailure);
        } else {
          const { tool, args } = editCases[prompt];
          callTool(957, tool, args);
          toolHeartbeat = setInterval(() => notice("turn/fixture-progress", {}), 2000);
        }
      } else if (prompt === messages.overload || prompt === messages.drop) {
        activity();
        mutation = attempt === 1 ? "original" : "safe";
        send({ id: 951, method: "item/tool/call", params: {
          threadId, turnId, callId: randomUUID(), tool: "task_create",
          arguments: prompt === messages.drop ? cacheDraft : draft,
        } });
        if (attempt === 1 && prompt === messages.overload) {
          notice("error", { willRetry: true, error: { message: capacity } });
          if (baseline) {
            interruptTimer = setTimeout(() => {
              final(success);
              done("completed");
            }, 4200);
          }
        }
      } else if (prompt === messages.restore) {
        activity();
        const disconnect = setInterval(() => {
          if (existsSync(restoreAnswerMarker)) process.exit(0);
        }, 50);
        disconnect.unref();
      } else if (prompt === messages.denied) {
        activity();
        done("failed", rejected);
      } else if (prompt === messages.delayed) {
        notice("error", { willRetry: true, error: { message: capacity } });
        setTimeout(() => {
          final(success);
          done("completed");
        }, 1200);
      } else if (prompt === messages.late) {
        activity();
        record("retry-notice", { message: reconnecting });
        notice("error", { willRetry: true, error: { message: reconnecting } });
      } else if ([messages.stop, messages.cancel, messages.goal].includes(prompt) || (prompt === messages.unknown && attempt === 1)) {
        activity();
      } else {
        final(reconciled);
        done("completed");
      }
      return;
    } else if (method === "turn/interrupt") {
      record(method);
      send({ id, result });
      done("interrupted");
      return;
    }
    send({ id, result });
  }
  createInterface({ input: process.stdin }).on("line", line => {
    void reply(line).catch(error => {
      record("fixture-error", { error: error.message });
      process.exitCode = 1;
      process.stdin.destroy();
    });
  });
}

if (first) {
  mkdirSync(profile);
  for (const root of [project, other]) {
    mkdirSync(root);
    cli(root, ["init"]);
    cli(root, ["settings", "--stdin"], { autoMode: false });
  }
  if (unblockOnly) {
    onBoard(locateBoard(project), store => {
      for (const number of [12, 13, 14, 15, ...Array.from({ length: 17 }, (_, index) => 50 + index)]) {
        const id = "T-" + String(number).padStart(4, "0");
        const task = createTask(id, { ...draft, title: "Проверка разблокировки " + id });
        store.create(changeTask(task, "block", {
          revision: task.revision,
          allowUnstarted: true,
          reason: "Стенд",
          condition: "Команда владельца",
        }));
      }
    });
  }
  const contentTypes = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '</Types>';
  const relationships = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>';
  const document = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body><w:p><w:r><w:t>Контрольный документ</w:t></w:r></w:p></w:body></w:document>';
  writeFileSync(docxPath, zipSync({
    "[Content_Types].xml": strToU8(contentTypes),
    "_rels/.rels": strToU8(relationships),
    "word/document.xml": strToU8(document),
  }));
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += "xref\n0 4\n0000000000 65535 f \n";
  for (const offset of offsets) pdf += String(offset).padStart(10, "0") + " 00000 n \n";
  pdf += `trailer\n<< /Root 1 0 R /Size 4 >>\nstartxref\n${xref}\n%%EOF\n`;
  writeFileSync(pdfPath, pdf);
  writeFileSync(join(profile, "appearance.json"), JSON.stringify({ language: "ru" }));
  writeFileSync(fake, "(" + provider.toString() + ")();\n");
}

app.setPath("appData", scratch);
app.setPath("userData", profile);
app.disableHardwareAcceleration();
app.requestSingleInstanceLock = () => true;
globalThis.managerRecoveryClient = {
  path: node,
  args: [fake, transcript, JSON.stringify({
    messages, draft, cacheDraft, success, restored, late, reconciled, rejected, capacity, reconnecting, providerFailure,
    terminalMarker, restartMarker, lateAnswerMarker, restoreAnswerMarker, unknownTerminalMarker,
    lateUnblockMarker, repeatedUnblockMarker, broadTagPlan, pdfName,
    baseline, unblockCases, tagCases, editCases,
  })],
  windowsSandbox: "mxc",
};

function instrument(name, transform) {
  const source = new URL("../src/desktop/" + name + ".ts", import.meta.url);
  const code = transform(readFileSync(source, "utf8"))
    .replace('from "markdown-it"', "from " + JSON.stringify(pathToFileURL(require.resolve("markdown-it")).href))
    .replaceAll("import.meta.url", JSON.stringify(source.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, source).href));
  const output = join(scratch, name + ".mjs");
  writeFileSync(output, require("esbuild").transformSync(code, { loader: "ts", format: "esm" }).code);
  return output;
}

const chat = instrument("codex-chat", code => {
  assert.ok(code.includes("const idleTimeoutMs = 180_000;"));
  const startup = "let timeoutMs = idleTimeoutMs;";
  assert.ok(code.includes(startup));
  assert.ok(code.includes("let timeout = setTimeout(timeoutError, timeoutMs);"));
  return code.replace("configuredCodex, executorFullAccess", "executorFullAccess")
    // Initialization runs the real manager CLI probe. Accelerate only the turn's idle timeout.
    .replace(startup, "let timeoutMs = 30_000;")
    .replace("const idleTimeoutMs = 180_000;", "const idleTimeoutMs = " + (unblockOnly ? "20_000" : "2800") + ";")
    // Fake turns have no provider usage counters. Skip the unrelated stats writer in the focused scenario.
    .replace("onTokenUsage: session.onTokenUsage", unblockOnly ? "onTokenUsage: undefined" : "onTokenUsage: session.onTokenUsage")
    .concat("\nconst configuredCodex = async () => globalThis.managerRecoveryClient;");
});
const historyGate = chronology && first ? Promise.withResolvers() : undefined;
globalThis.managerHistoryGate = historyGate;
const entry = instrument("main", code => code
  .replace('const saved = readBoardThread(boardThreadPath(project));', `
    if (view === "chat" && globalThis.managerHistoryGate) {
      globalThis.managerHistoryGate.pending = true;
      await globalThis.managerHistoryGate.promise;
    }
    const saved = readBoardThread(boardThreadPath(project));`)
  .replace("const managerRecoveryRecheckMs = 60_000;", "const managerRecoveryRecheckMs = 25_000;")
  .replace("codexStatus, configuredCodex,", "codexStatus,")
  .replace("providerLimitSource, readCodexLimits,", "providerLimitSource,")
  .replaceAll('"./codex-chat.ts"', JSON.stringify(pathToFileURL(chat).href))
  .replace("shell.openPath(verifyFileLink(link))", "globalThis.managerRecoveryCheck.openFile(verifyFileLink(link))")
  .concat(`
const configuredCodex = async () => globalThis.managerRecoveryClient;
async function readCodexLimits() {
  return { provider: "Codex", state: "unknown", windows: [] };
}
globalThis.managerRecoveryCheck = {
  createWindow,
  hasProjectOperations(project) {
    return Boolean(projectOperations.get(project)?.size);
  },
  openFile(path) {
    this.openedFile = path;
    return "";
  },
};
`));
process.argv.push("--project", project);
require(entry);

const evaluate = (window, expression) => window.webContents.executeJavaScript(expression);
const api = (window, method, ...args) => evaluate(window, "window.taskboard." + method + "(..." + JSON.stringify(args) + ")");
const logSelector = "#board-draft .board-chat-log:not(.board-work)";
const history = (window, board = project) => api(window, "boardHistory", board, null, "chat");
const snapshot = () => existsSync(transcript) ? readFileSync(transcript, "utf8").trim().split("\n").map(JSON.parse) : [];
const starts = prompt => snapshot().filter(event => event.event === "turn/start" && event.prompt === prompt);
const text = window => evaluate(window, `document.querySelector(${JSON.stringify(logSelector)})?.innerText ?? ""`);
const contains = async (window, ...lines) => {
  const current = await text(window);
  return lines.every(line => current.includes(line));
};
async function until(read, description, duration = unblockOnly ? 150_000 : 45_000) {
  const started = Date.now();
  while (Date.now() - started < duration) {
    const value = await read();
    if (value) return value;
    await wait(50);
  }
  const recent = snapshot().slice(-10).map(({ images, ...event }) => event);
  throw new Error("Timed out: " + description + "\n" + JSON.stringify(recent));
}
async function pin(window) {
  await until(() => evaluate(window, "Boolean(document.querySelector('#board-draft textarea'))"), "manager composer");
  await evaluate(window, "document.querySelector('#board-draft:not([data-pinned]) .board-chat-pin')?.click()");
  await until(() => evaluate(window, "Boolean(document.querySelector('#board-draft[data-pinned]'))"), "pinned dialogue");
}
async function prepare(window) {
  window.webContents.setBackgroundThrottling(false);
  window.setContentSize(1440, 900);
  window.webContents.setZoomFactor(1);
  await until(async () => (await api(window, "bootstrap"))?.board?.project === project, "board loaded");
  await pin(window);
}
async function send(window, prompt) {
  return evaluate(window, `(() => {
    const form = document.querySelector("#board-draft");
    const input = form.querySelector("textarea[name=request]");
    input.value = ${JSON.stringify(prompt)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    form.requestSubmit();
  })()`);
}
async function sendWithAttachments(window, prompt, { image = true, localPath, references } = {}) {
  const png = image ? nativeImage.createFromPath(fileURLToPath(new URL("../docs/images/board.png", import.meta.url)))
    .resize({ width: 180 }).toPNG().toString("base64") : null;
  if (localPath) {
    await evaluate(window, `(() => {
      const file = document.createElement("input");
      file.type = "file";
      file.id = "qa-local-file";
      file.hidden = true;
      document.body.append(file);
    })()`);
    const debug = window.webContents.debugger;
    debug.attach("1.3");
    try {
      const { root } = await debug.sendCommand("DOM.getDocument");
      const { nodeId } = await debug.sendCommand("DOM.querySelector", {
        nodeId: root.nodeId, selector: "#qa-local-file",
      });
      assert.ok(nodeId);
      await debug.sendCommand("DOM.setFileInputFiles", { nodeId, files: [localPath] });
    } finally {
      debug.detach();
    }
  }
  const result = await evaluate(window, `(async () => {
    const input = document.getElementById("qa-local-file");
    const attachments = [];
    const png = ${JSON.stringify(png)};
    if (png) {
      const bytes = Uint8Array.from(atob(png), character => character.charCodeAt(0));
      attachments.push(new File([bytes], ${JSON.stringify(pngName)}, { type: "image/png" }));
    }
    if (input) attachments.push(input.files[0]);
    try {
      const files = await Promise.all(attachments.map(item => window.taskboard.filePayload(item)));
      return await window.taskboard.boardQueue(${JSON.stringify(project)}, "add", undefined,
        ${JSON.stringify(prompt)}, false, files, undefined, ${JSON.stringify(references)});
    } finally {
      input?.remove();
    }
  })()`);
  assert.ok(result.ok, JSON.stringify(result));
  return { id: result.data, png: png && "data:image/png;base64," + png };
}
async function clickRecovery(window) {
  return evaluate(window, `(() => {
    const controls = [...document.querySelectorAll(".manager-recovery button")].filter(button => !button.disabled);
    const button = controls.at(-1);
    button?.click();
    return Boolean(button);
  })()`);
}
async function recoveryAt(window, prompt, click = false) {
  return evaluate(window, `(() => {
    const log = document.querySelector(${JSON.stringify(logSelector)});
    const status = [...log?.querySelectorAll(".manager-recovery") ?? []].find(node => {
      const message = node.closest(".chat-run")?.previousElementSibling;
      return message?.innerText?.includes(${JSON.stringify(prompt)});
    });
    if (${JSON.stringify(click)}) status?.querySelector("button:not(:disabled)")?.click();
    return status?.innerText ?? "";
  })()`);
}
async function recoveryWaiting(window) {
  return evaluate(window, `document.querySelector("#board-draft")?.innerText?.includes(${JSON.stringify(waiting)})`);
}
async function queueSummary(window) {
  const queue = await api(window, "boardQueue", project, "list");
  assert.ok(queue.ok, JSON.stringify(queue));
  return queue.data.map(({ id, draft, recovery, retryAt, inFlight, failed }) => ({ id, draft, recovery, retryAt, inFlight, failed }));
}
async function dialogueState(window) {
  const dom = await evaluate(window, `(() => {
    const log = document.querySelector(${JSON.stringify(logSelector)});
    return {
      text: log?.innerText, top: log?.scrollTop, height: log?.clientHeight, scrollHeight: log?.scrollHeight,
      runs: [...log?.querySelectorAll(".chat-run-final, [data-actor]") ?? []].map(row => ({
        type: row.className, id: row.dataset.messageId ?? row.dataset.chatAnchor, hidden: row.hidden,
        text: row.innerText, content: row.textContent, deferred: row.closest(".chat-run")?.style.contentVisibility,
      })),
    };
  })()`);
  const turns = (await outcomes(window)).filter(turn => turn.messages.some(message => message.text === messages.overload));
  return {
    dom, queue: await queueSummary(window),
    history: turns.map(turn => ({
      users: turn.messages.map(({ clientId, text }) => ({ clientId, text })),
      finals: turn.items.filter(item => item.phase === "final_answer").map(({ id, text }) => ({ id, text })),
      outcome: turn.outcome,
    })),
  };
}
async function hasScheduledStop(window, click = false) {
  return evaluate(window, `(() => {
    const label = ${JSON.stringify(stopRecovery)};
    const button = [...document.querySelectorAll("#board-draft button")].find(button =>
      !button.disabled && [button.innerText, button.ariaLabel, button.title].includes(label));
    if (${JSON.stringify(click)}) button?.click();
    return Boolean(button);
  })()`);
}
async function openImage(window, prompt) {
  assert.ok(await evaluate(window, `(() => {
    const entry = [...document.querySelectorAll('#board-draft [data-actor="user"]')].find(entry =>
      entry.innerText.includes(${JSON.stringify(prompt)}));
    const image = entry?.querySelector('button.chat-attachment img');
    image?.closest("button").click();
    return Boolean(image);
  })()`));
  await until(() => evaluate(window,
    'document.querySelector(".image-preview[open] .image-preview-stage img")?.naturalWidth === 180'), "image opened");
  await evaluate(window, 'document.querySelector(".image-preview[open]").close()');
}
async function openDocument(window, path, name) {
  globalThis.managerRecoveryCheck.openedFile = undefined;
  assert.ok(await evaluate(window, `(() => {
    const attachment = [...document.querySelectorAll('button.chat-attachment')].find(button =>
      button.innerText.includes(${JSON.stringify(name)}));
    attachment?.click();
    return Boolean(attachment);
  })()`));
  await until(() => globalThis.managerRecoveryCheck.openedFile === path, "verified attachment path passed to shell");
}
async function capture(window, name) {
  await evaluate(window, `(async () => {
    const resize = document.querySelector("#board-draft .board-chat-resize");
    for (let i = 0; i < ${chronology ? 10 : 5}; i++) {
      resize?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 220));
    }
    const log = document.querySelector(${JSON.stringify(logSelector)});
    if (${chronology}) {
      for (const fold of log.querySelectorAll("details.chat-work")) {
        fold.open = Boolean(fold.querySelector("[data-item='item:show']"));
      }
      log.querySelector("[data-item='item:show']").scrollIntoView({ block: "center" });
    } else {
      log.scrollTo(0, 1000000);
    }
  })()`);
  await wait(120);
  if (chronology) {
    assert.ok(await contains(window, "16:07", "task_show", "16:09"));
  }
  const image = await window.webContents.capturePage();
  assert.deepEqual(image.getSize(), { width: 1440, height: 900 });
  writeFileSync(join(artifacts, name + ".png"), image.toPNG());
}
const settled = (board = project) => !runtimeEntries(board).some(entry => entry.task === "manager:dialogue");
const noProjectOperations = () => [project, other].every(board => !globalThis.managerRecoveryCheck.hasProjectOperations(board));
function providerExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return true;
  }
}
function released() {
  if (!settled() || !settled(other)) return false;
  const livePids = [...new Set(snapshot().map(event => event.pid))].filter(pid => !providerExited(pid));
  if (!livePids.length) return true;
  if (process.platform !== "win32") return false;
  // Once an App Server has exited, Windows can reuse its PID for another process.
  const filter = livePids.map(pid => "ProcessId = " + pid).join(" OR ");
  const liveFixturePids = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `Get-CimInstance Win32_Process -Filter '${filter}' | Where-Object {
      $_.CommandLine -and $_.CommandLine.Contains($env:TASKBOARD_CHECK_PROVIDER_PATH)
    } | ForEach-Object { $_.ProcessId }`,
  ], { encoding: "utf8", windowsHide: true,
    env: { ...process.env, TASKBOARD_CHECK_PROVIDER_PATH: fake },
  }).trim();
  return !liveFixturePids;
}
const outcomes = async (window, board) => (await history(window, board)).data.turns;
const replyCount = (turns, prompt) => turns.filter(turn => turn.messages.some(message => message.text === prompt))
  .flatMap(turn => turn.items.filter(item => item.phase === "final_answer" && item.status === "completed"));
const savedMessage = (turns, id) => turns.flatMap(turn => turn.messages).filter(message => message.clientId === id);
const historyProbes = prompt => snapshot().filter(event => event.event === "thread/turns/list" && event.inspected === prompt);

async function checkUnblocks(window) {
  const twin = globalThis.managerRecoveryCheck.createWindow([project, other], project).window;
  await prepare(twin);
  const card = id => onBoard(locateBoard(project), store => store.card(id));
  const unblockEvents = id => card(id).history.filter(event => event.action === "unblock");
  const stopButton = 'document.querySelector("#board-draft .chat-send")';
  async function confirmTagTurn(prompt) {
    await until(async () => settled() && replyCount(await outcomes(window), prompt).length === 1, "separate tag reply");
    const attempted = snapshot().find(event => event.event === "stale-unblock" && event.prompt === prompt);
    assert.equal(attempted?.success, false);
    assert.equal(attempted?.code, "USER_DIRECTION_REQUIRED");
    assert.equal(snapshot().find(event => event.event === "tag-update" && event.prompt === prompt)?.success, true);
    const tags = cli(project, ["list", "--compact"]).tags;
    assert.equal(tags.find(tag => tag.name === "проверка")?.color.toUpperCase(), tagCases[prompt].color);
  }
  if (!baseline) {
    for (const [prompt, id] of [
      [messages.fresh, "T-0013"], [messages.quoteOnly], [messages.direct, "T-0012"],
      [messages.already, "T-0012"], [messages.ambiguous], [messages.ordinal, "T-0014"],
    ]) {
      await send(window, prompt);
      await until(async () => settled() && replyCount(await outcomes(window), prompt).length === 1, prompt);
      const event = name => snapshot().find(entry => entry.prompt === prompt && entry.event === name);
      assert.equal(event("scope")?.available, Boolean(id), prompt);
      assert.equal(starts(prompt)[0].threadId, starts(messages.fresh)[0].threadId);
      assert.equal(card("T-0015").status, "blocked");
      const [answer] = replyCount(await outcomes(window), prompt);
      if (prompt === messages.ambiguous) {
        assert.ok(event("scope").clarify);
        assert.equal(answer.text, "Какую карточку разблокировать?");
        assert.equal(card("T-0014").status, "blocked");
      }
      if (id) {
        assert.equal(event("write")?.denied, "USER_DIRECTION_REQUIRED");
        if (prompt === messages.already) {
          assert.ok(event("scope").refusal);
          assert.equal(event("write").saved, false);
          assert.equal(answer.text, event("write").reason);
          assert.doesNotMatch(answer.text, /повтор|repeat/i);
        } else {
          assert.equal(event("write").saved, true);
          assert.equal(event("write").duplicate, true);
          assert.equal(answer.text, "Разблокировка сохранена.");
        }
        assert.equal(card(id).revision, 3);
        assert.equal(card(id).status, "draft");
        assert.equal(unblockEvents(id).length, 1);
        assert.ok(unblockEvents(id)[0].managerRequestId);
      }
    }
    console.log("Fresh and resumed MCP unblocks passed, including duplicate, foreign ID, quote and ambiguous target.");
  }
  await send(window, messages.unblock);
  if (baseline) {
    const interrupted = await until(async () => {
      if (!settled()) return;
      return (await outcomes(window)).find(turn =>
        turn.recovery && turn.messages.some(message => message.text === messages.unblock));
    }, "manual recovery on the baseline");
    assert.equal(starts(messages.unblock).length, 1);
    assert.equal(unblockEvents("T-0050").length, 0);
    const result = await api(window, "boardQueue", project, "recover", undefined, interrupted.recovery);
    assert.equal(result.ok, true, JSON.stringify(result));
    await until(async () => settled() && replyCount(await outcomes(window), messages.unblock).length === 1,
      "baseline read-only recovery");
    assert.equal(starts(messages.unblock).length, 2);
    assert.equal(snapshot().find(event => event.prompt === messages.unblock && event.operation === 954)?.success, false);
    assert.equal(unblockEvents("T-0050").length, 0);
    assert.equal(card("T-0050").status, "blocked");
    await until(released, "baseline providers and writer released");
    console.log("Baseline: manual recovery denied task_unblock and left T-0050 blocked.");
    return;
  }
  await until(async () => settled() && replyCount(await outcomes(window), messages.unblock).length === 1,
    "recovered unblock");
  assert.equal(starts(messages.unblock).length, 2);
  assert.equal(unblockEvents("T-0050").length, 1);
  assert.equal(card("T-0050").status, "draft");
  await until(async () => replyCount(await outcomes(twin), messages.unblock).length === 1, "unblock in both windows");
  assert.equal(snapshot().find(event => event.prompt === messages.unblock && event.operation === 953)?.success, false);
  twin.close();
  await until(() => twin.isDestroyed(), "second window closed after recovery");
  const reopened = globalThis.managerRecoveryCheck.createWindow([project, other], project).window;
  await prepare(reopened);
  await until(async () => replyCount(await outcomes(reopened), messages.unblock).length === 1, "unblock after reopening");
  assert.equal(starts(messages.unblock).length, 2);
  assert.equal(unblockEvents("T-0050").length, 1);
  reopened.close();
  await until(() => reopened.isDestroyed(), "reopened window closed");
  console.log("T-0050: one unblock after interruption, with the same reply across two windows and reopening.");
  await send(window, messages.tagsAfter);
  await confirmTagTurn(messages.tagsAfter);
  assert.equal(unblockEvents("T-0050").length, 1);
  assert.equal(replyCount(await outcomes(window), messages.unblock).length, 1);
  if (process.argv.includes("--direct")) return;

  await send(window, messages.stopUnblock);
  await until(() => evaluate(window, stopButton + '?.ariaLabel?.includes("Остановить") && !' + stopButton + ".disabled"),
    "owner stop available");
  await evaluate(window, stopButton + ".click()");
  await until(async () => settled() && (await recoveryAt(window, messages.stopUnblock)).includes(stopped), "explicit stop");
  assert.equal(starts(messages.stopUnblock).length, 1);
  assert.equal(unblockEvents("T-0051").length, 0);

  await send(window, messages.liveUnblock);
  await until(() => contains(window, "Не удалось подтвердить результат разблокировки #T-0052"), "live turn waiting");
  assert.equal(starts(messages.liveUnblock).length, 1);
  await send(window, messages.tagsWhileUnknown);
  await until(async () => (await queueSummary(window)).some(job => job.draft === messages.tagsWhileUnknown && !job.inFlight),
    "tag request waits behind the unknown unblock");
  assert.equal(starts(messages.tagsWhileUnknown).length, 0);
  assert.equal(starts(messages.liveUnblock).length, 1);
  assert.equal(unblockEvents("T-0052").length, 0);
  assert.ok(await contains(window, "Не удалось подтвердить результат разблокировки #T-0052"));
  const liveJob = (await queueSummary(window)).find(job => job.recovery && job.draft === messages.liveUnblock);
  assert.ok(liveJob);
  await until(async () => (await api(window, "boardQueue", project, "remove", liveJob.id)).ok,
    "stop long reconciliation");
  await confirmTagTurn(messages.tagsWhileUnknown);

  await send(window, messages.lateUnblock);
  await until(() => contains(window, "Не удалось подтвердить результат разблокировки #T-0061"), "late unblock waiting");
  await send(window, messages.tagsBefore);
  await until(async () => (await queueSummary(window)).some(job => job.draft === messages.tagsBefore && !job.inFlight),
    "tag request waits behind late unblock");
  await until(async () => (await queueSummary(window)).some(job => job.draft === messages.lateUnblock &&
    job.retryAt > Date.now() + 10_000), "reconciliation persisted past the first three delays");
  assert.equal(unblockEvents("T-0061").length, 0);
  assert.equal(starts(messages.tagsBefore).length, 0);
  writeFileSync(lateUnblockMarker, "");
  await until(() => snapshot().some(event => event.event === "continuation-disconnected" && event.prompt === messages.lateUnblock),
    "second interruption after the write");
  await until(async () => settled() && (await queueSummary(window)).some(job => job.draft === messages.lateUnblock && job.retryAt),
    "repeat interruption preserved reconciliation");
  assert.equal(replyCount(await outcomes(window), messages.lateUnblock).length, 0);
  assert.equal(unblockEvents("T-0061").length, 1);
  assert.equal(starts(messages.tagsBefore).length, 0);
  writeFileSync(repeatedUnblockMarker, "");
  await until(async () => replyCount(await outcomes(window), messages.lateUnblock).length === 1,
    "late result resumed with no owner action");
  assert.equal(replyCount(await outcomes(window), messages.lateUnblock).length, 1);
  assert.equal(unblockEvents("T-0061").length, 1);
  assert.equal(starts(messages.lateUnblock).length, 2);
  await confirmTagTurn(messages.tagsBefore);
  const results = snapshot();
  const lateWrite = results.findIndex(event => event.prompt === messages.lateUnblock && event.operation === 954 && event.success);
  const tagDelivery = results.findIndex(event => event.prompt === messages.tagsBefore && event.event === "turn/start");
  assert.ok(lateWrite >= 0 && tagDelivery > lateWrite);
  console.log("Queued tag turns waited for reconciliation or explicit stop and rejected stale unblock requests.");
  console.log("A transport disconnect during the continuation left the request queued and the existing write was reconciled once.");

  await send(window, messages.compound);
  await until(async () => settled() && replyCount(await outcomes(window), messages.compound).length === 1,
    "explicit unblock with a status read");
  assert.equal(unblockEvents("T-0064").length, 1);
  assert.ok(snapshot().some(event => event.event === "compound-status" && event.success));

  await send(window, messages.namedCard);
  await until(async () => settled() && replyCount(await outcomes(window), messages.namedCard).length === 1, "explicit card unblock");
  assert.equal(starts(messages.namedCard).length, 1);
  assert.equal(unblockEvents("T-0066").length, 1);

  await send(window, messages.unknownFailed);
  await until(async () => settled() && await contains(window, "Не удалось подтвердить результат разблокировки #T-0065"),
    "terminal failure with an unknown effect remains queued");
  const unknownFailedJob = (await queueSummary(window)).find(job => job.draft === messages.unknownFailed && job.retryAt);
  assert.ok(unknownFailedJob);
  assert.equal(starts(messages.unknownFailed).length, 1);
  assert.equal(unblockEvents("T-0065").length, 0);
  await until(async () => (await api(window, "boardQueue", project, "remove", unknownFailedJob.id)).ok,
    "cancel waiting for unknown failed scope");

  for (const prompt of [messages.recoverTags, messages.recoverPause]) {
    await send(window, prompt);
    await until(async () => settled() && replyCount(await outcomes(window), prompt).length === 1, "recovered tag edit or pause");
    assert.equal(starts(prompt).length, prompt === messages.recoverTags ? 1 : 2);
    assert.equal(snapshot().filter(event => event.event === "saved-edit" && event.prompt === prompt && event.success).length, 1);
  }
  assert.deepEqual(card("T-0062").tags, ["новые", "обзор"]);
  assert.deepEqual(cli(project, ["auto-queue"]).held, ["T-0063"]);
  console.log("Saved tag replacement and card pause each made one write.");

  await send(window, messages.partial);
  await until(async () => settled() && replyCount(await outcomes(window), messages.partial).length === 1, "partial recovery");
  assert.equal(unblockEvents("T-0053").length, 1);
  assert.equal(unblockEvents("T-0054").length, 1);
  assert.ok(snapshot().some(event => event.event === "terminal" && event.prompt === messages.partial && event.status === "failed"));
  console.log("Terminal failed preserved the confirmed tag edit, resumed the pause and partial unblock, and kept unknown effects queued.");
  assert.equal(starts(messages.partial).length, 2);

  for (const [prompt, first, second, independent] of [
    [messages.independent, "T-0055", "T-0056", true],
    [messages.dependent, "T-0057", "T-0058", false],
    [messages.unclear, "T-0059", "T-0060", false],
  ]) {
    await send(window, prompt);
    const waitingReason = "Не удалось подтвердить результат разблокировки #" + first;
    await until(() => contains(window, waitingReason), "waiting for " + first);
    if (independent) {
      await until(() => unblockEvents(second).length === 1, "authorized independent unblock");
      await capture(window, "waiting-for-reconciliation");
    } else {
      await until(() => snapshot().some(event => event.event === "thread/turns/list" &&
        event.threadId === starts(prompt)[0]?.threadId), "checked unknown first result");
      assert.equal(starts(prompt).length, 1);
    }
    assert.equal(unblockEvents(first).length, 0);
    assert.equal(unblockEvents(second).length, independent ? 1 : 0);
    const folder = join(project, ".tasks", "manager-chat");
    const file = readdirSync(folder).find(name => JSON.parse(readFileSync(join(folder, name), "utf8")).message?.text === prompt);
    assert.ok(file);
    const requestId = file.slice(14, -5);
    // Deliver the delayed, authoritative board transition while the user message stays queued.
    cli(project, ["unblock", first, "--stdin"], { revision: 2, actor: "manager", managerRequestId: requestId, reason: "Сверено" });
    await until(async () => settled() && replyCount(await outcomes(window), prompt).length === 1, "reconciled " + first);
    assert.equal(unblockEvents(first).length, 1);
    assert.equal(unblockEvents(second).length, 1);
    assert.equal(starts(prompt).length, 2);
    console.log(first + " was uncertain. " + second + (independent ? " ran before reconciliation." : " waited for reconciliation."));
  }
  const plan = cli(project, ["list", "--compact"]).tasks.map((task, index) => ({
    id: task.id,
    revision: task.revision,
    tags: index < 2 ? ["проверено " + (index + 1)] : task.tags,
    note: "Проверка тегов по поручению владельца",
  }));
  assert.ok(plan.length > 2);
  writeFileSync(broadTagPlan, JSON.stringify(plan));
  await send(window, messages.broadTags);
  await until(async () => settled() && replyCount(await outcomes(window), messages.broadTags).length === 1, "all board tags reconciled");
  assert.equal(starts(messages.broadTags).length, 3);
  const tagWrites = snapshot().filter(event => event.event === "broad-tag");
  assert.equal(tagWrites.length, plan.length);
  for (const update of plan) {
    assert.equal(tagWrites.filter(event => event.card === update.id && event.success).length, 1);
    assert.deepEqual(card(update.id).tags, update.tags);
    assert.equal(card(update.id).history.filter(event => event.action === "update" && event.managerRequestId).length, 1);
  }
  console.log("The partial board-wide tag update was completed once per card across three attempts.");
  await until(released, "providers and writer released");
  console.log("Unblock recovery: all cases passed.");
}

async function checkChronology(window) {
  const at = minute => new Date(2026, 11, 2, 16, minute).toISOString();
  const note = {
    id: "note", type: "agentMessage", phase: "commentary", status: "completed",
    text: "Проверю состояние карточки.", title: "", at: at(7),
  };
  const tool = {
    id: "show", type: "mcpToolCall", status: "inProgress",
    title: "ai_taskboard / task_show", text: "", at: at(7),
  };
  const answer = {
    ...note, id: "result", phase: "final_answer", text: "Проверка завершена.", at: at(9),
  };
  const update = (type, data) => window.webContents.send("chat:update", { type, project, ...data });
  const replay = () => update("orchestrator", { items: [note, tool] });
  const report = join(artifacts, "manager-chronology-check.txt");
  const rows = [];
  async function verify(view, stage) {
    await until(() => contains(view, "Второй ответ."), "saved dialogue");
    const state = await evaluate(view, `(() => {
      const log = document.querySelector(${JSON.stringify(logSelector)});
      for (const fold of log.querySelectorAll("details.chat-work")) fold.open = true;
      return {
        order: [...log.querySelectorAll(".board-manager-message, [data-item='item:show']")]
          .map(node => node.dataset.item),
        times: [...log.querySelectorAll(".board-manager-message time")].map(time => time.textContent),
        tool: log.querySelector("[data-item='item:show']")?.dataset.state,
        active: log.querySelectorAll("[data-state='running'], .chat-thinking:not([hidden])").length,
        text: log.innerText,
      };
    })()`);
    console.log(stage, JSON.stringify(state));
    assert.deepEqual(state.order, ["message:note", "item:show", "final:result", "message:next-note", "final:next-result"]);
    assert.deepEqual(state.times, ["16:07", "16:09", "16:10", "16:11"]);
    assert.equal(state.tool, "completed");
    assert.equal(state.active, 0);
    assert.doesNotMatch(state.text, /Выполняется/);
    assert.equal(state.text.split(note.text).length - 1, 2);
    assert.equal(state.text.split(answer.text).length - 1, 1);
    rows.push(stage + " — " + JSON.stringify(state));
  }
  if (first) {
    await until(() => historyGate.pending, "pending history read");
    const run = randomUUID();
    const clientId = randomUUID();
    rows.push("run " + run + ", clientId " + clientId);
    update("orchestrator-run", { managerRun: { id: run, phase: "running" } });
    replay();
    await until(() => contains(window, note.text), "live commentary");
    saveManagerHistory(project, Date.parse(at(6)), run, {
      message: { text: "Проверь карточку", files: [], clientId, at: at(6) },
      items: [note, tool, answer], lane: "chat", outcome: { status: "completed" },
    });
    saveManagerHistory(project, Date.parse(at(10)), randomUUID(), {
      message: { text: "Проверь ещё раз", files: [], clientId: randomUUID(), at: at(10) },
      items: [
        { ...note, id: "next-note", at: at(10) },
        { ...answer, id: "next-result", text: "Второй ответ.", at: at(11) },
      ],
      lane: "chat", outcome: { status: "completed" },
    });
    historyGate.resolve();
    await verify(window, "Завершение при загрузке истории");
    update("orchestrator", { items: [tool] });
    await verify(window, "Запоздалое действие");
    replay();
    replay();
    await verify(window, "Повторная доставка, note и show в 16:07");
    await capture(window, "manager-chronology-live");
    update("orchestrator-run", { managerRun: null });
    const reopened = globalThis.managerRecoveryCheck.createWindow([project, other], project).window;
    await prepare(reopened);
    await verify(reopened, "Повторное открытие");
    await capture(reopened, "manager-chronology-reopened");
    reopened.webContents.send("chat:update", { type: "orchestrator-run", project, managerRun: { id: run, phase: "running" } });
    reopened.webContents.send("chat:update", { type: "orchestrator", project, items: [tool] });
    await verify(reopened, "Начало хода получено после истории");
    writeFileSync(join(scratch, "chronology.json"), JSON.stringify(rows));
    return;
  }
  await verify(window, "Перезапуск Electron");
  const source = path => readFileSync(new URL("../" + path, import.meta.url));
  assert.match(source("docs/explanation/architecture.md").toString(), /сохраняет порядок журнала/);
  const paths = [
    "scripts/check-manager-recovery.mjs", "scripts/electron-check.mjs", "src/desktop/renderer.js",
    "src/desktop/main.ts", "src/desktop/chat.js", "src/desktop/manager-history.ts", "docs/explanation/architecture.md",
  ];
  writeFileSync(report, [
    `${process.platform} ${process.arch}, Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, 1440 × 900, zoom 1.`,
    "node scripts/check-manager-recovery.mjs --chronology --artifacts .tasks/qa/T-0573",
    "Скрытые окна. Локальная история и события chat:update. Внешний провайдер не запускался для отправки сообщений.",
    "Журнал completed, show сохранил inProgress. Архитектура подтверждает сохранение порядка журнала.",
    ...JSON.parse(readFileSync(join(scratch, "chronology.json"), "utf8")), ...rows,
    "База " + revision + ". SHA-256 байтов рабочего дерева и снимков",
    ...paths.map(path => createHash("sha256").update(source(path)).digest("hex") + "  " + path),
    ...["manager-chronology-live.png", "manager-chronology-reopened.png"].map(name =>
      createHash("sha256").update(readFileSync(join(artifacts, name))).digest("hex") + "  " + name),
  ].join("\n"));
}

void app.whenReady().then(async () => {
  console.log(baseline ? "Manager recovery: baseline check." : first
    ? "Manager recovery: live check." : "Manager recovery: restart check.");
  const window = await until(() => BrowserWindow.getAllWindows()[0], "first window");
  await prepare(window);
  if (chronology) {
    await checkChronology(window);
    app.quit();
    return;
  }
  if (unblockOnly) {
    try {
      await checkUnblocks(window);
      saveUnblockReport("Все сценарии завершились успешно.");
    } catch (error) {
      saveUnblockReport(error.message.split("\n")[0]);
      if (!window.isDestroyed()) {
        const turns = (await outcomes(window)).filter(turn => turn.messages.length);
        console.error("Recovery state:", JSON.stringify({
          queue: await queueSummary(window),
          turns: turns.map(({ messages, outcome }) => ({ messages: messages.map(({ text }) => text), outcome })),
        }));
      }
      throw error;
    }
    app.quit();
    return;
  }
  if (first) {
    const twin = globalThis.managerRecoveryCheck.createWindow([project, other], project).window;
    await prepare(twin);
    const settings = cli(project, ["settings"]);
    assert.equal(settings.autoMode, false);
    const activeGoal = baseline ? undefined : api(window, "boardRequest", messages.goal, [], project, true)
      .catch(error => ({ ok: false, error: error.message }));
    const goalRunning = async () => (await api(window, "boardHistory", project, null, "work")).data.goalRunning;
    if (activeGoal) {
      await until(goalRunning, "active goal");
      assert.equal(starts(messages.goal).length, 1);
    }

    const { png } = await sendWithAttachments(window, messages.overload, { localPath: docxPath });
    const providerAttachments = parts => {
      assert.deepEqual(parts.images, [png]);
      assert.deepEqual(parts.attachments, [
        { name: pngName, image: true },
        { name: "план.docx", image: false, path: docxPath, localBytes: readFileSync(docxPath).length },
      ]);
    };
    await until(() => starts(messages.overload).length === 1, "first provider attempt");
    providerAttachments(starts(messages.overload)[0]);
    await until(() => contains(window, "Сверяю состояние очереди."), "live commentary");
    assert.equal(await contains(window, manualRecovery), false);
    const originalMutation = () => cli(project, ["list", "--compact"]).tasks.filter(task => task.title === title);
    if (baseline) {
      await until(() => contains(window, timeout, capacity, manualRecovery), "baseline timeout and manual recovery action");
      await until(() => contains(twin, timeout, capacity, manualRecovery), "baseline timeout in second window");
      assert.equal(await recoveryWaiting(window), false);
      assert.equal(starts(messages.overload).length, 1);
      assert.equal(originalMutation().length, 1);
      await capture(window, "before");
      await openImage(window, messages.overload);
      await openDocument(window, docxPath, "план.docx");
      await until(released, "provider and writer released on baseline");
      console.log("Baseline: the same text, image and DOCX produced a visible timeout and manual recovery.");
      app.exit(0);
      return;
    }

    await until(() => recoveryWaiting(window), "scheduled recovery in original window");
    await until(() => recoveryWaiting(twin), "scheduled recovery in second window");
    for (const view of [window, twin]) {
      assert.equal(await contains(view, timeout), false);
      assert.equal(await contains(view, manualRecovery), false);
    }
    const original = starts(messages.overload)[0];
    await until(() => snapshot().some(event => event.event === "thread/turns/list" &&
      event.threadId === original.threadId && event.status === "inProgress"), "read in-progress provider history");
    await until(() => hasScheduledStop(window), "cancellable wait after first history check");
    assert.equal(starts(messages.overload).length, 1);
    assert.equal(originalMutation().length, 1);
    await api(twin, "selectTab", other);
    await until(async () => (await api(twin, "bootstrap")).board?.project === other, "other board selected");
    await api(twin, "selectTab", project);
    await until(async () => (await api(twin, "bootstrap")).board?.project === project, "original board selected again");
    await pin(twin);
    assert.equal(starts(messages.overload).length, 1);
    writeFileSync(terminalMarker, "");

    try {
      await until(async () => settled() && await contains(window, reconciled), "automatically recovered reply");
    } catch (error) {
      const jobs = await queueSummary(window);
      console.error("Recovery state:", JSON.stringify({ now: Date.now(), jobs, dialogue: await text(window) }));
      throw error;
    }
    try {
      for (const view of [window, twin]) {
        await until(async () => {
          const snapshot = await dialogueState(view);
          return snapshot.history.length === 1 && snapshot.history[0].finals.length === 1 &&
            snapshot.dom.runs.some(row => row.content.includes(reconciled));
        }, "one persisted answer mounted in each window");
        view.webContents.focus();
        await until(async () => {
          const visible = await text(view);
          return visible.split(messages.overload).length === 2 && visible.split(reconciled).length === 2;
        }, "one visible owner message and one answer in the foreground window");
      }
    } catch (error) {
      console.error("Dialogue states:", JSON.stringify(await Promise.all([window, twin].map(dialogueState))));
      throw error;
    }
    const turns = await outcomes(window);
    const saved = turns.flatMap(turn => turn.messages).filter(message => message.text === messages.overload);
    assert.equal(saved.length, 1);
    assert.equal(replyCount(turns, messages.overload).length, 1);
    assert.equal(saved[0].files[0].url, png);
    assert.equal(saved[0].files[1].link.path, docxPath);
    const attempts = starts(messages.overload);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].sandbox, "readOnly");
    assert.notEqual(attempts[1].clientId, attempts[0].clientId);
    providerAttachments(attempts[1]);
    const recoveryMutations = snapshot().filter(event => event.event === "mutation" && event.safe);
    assert.equal(recoveryMutations.length, 1);
    assert.equal(recoveryMutations[0].result?.success, false);
    assert.equal(originalMutation().length, 1);
    assert.ok(await goalRunning());
    assert.equal(starts(messages.goal).length, 1);
    assert.ok(!snapshot().some(event => event.event === "turn/interrupt"));
    await openImage(window, messages.overload);
    await openDocument(window, docxPath, "план.docx");
    const pause = await api(window, "boardGoal", "pause");
    assert.ok(pause.ok, JSON.stringify(pause));
    const endedGoal = await activeGoal;
    assert.ok(endedGoal.ok, JSON.stringify(endedGoal));
    await until(released, "providers and writer released after goal and recovery");
    console.log("Recovery: attachments, one guarded retry, both windows, active goal and manual board mode passed.");

    const quoted = await sendWithAttachments(window, messages.restore, { references: quote });
    const quotedText = messages.restore + "\n\n" + quote;
    const originalWithQuote = await until(async () => {
      const [message] = savedMessage(await outcomes(window), quoted.id);
      return message;
    }, "original message with text and quote before disconnect");
    assert.equal(originalWithQuote.text, quotedText);
    assert.deepEqual(originalWithQuote.files, [{ name: pngName, url: quoted.png }]);
    assert.equal(starts(messages.restore)[0].quotedReferences, quote);
    assert.deepEqual(starts(messages.restore)[0].images, [quoted.png]);
    writeFileSync(restoreAnswerMarker, "");
    await until(async () => settled() && await contains(window, restored), "saved answer recovered after transport loss");
    assert.equal(starts(messages.restore).length, 1);
    assert.equal(replyCount(await outcomes(window), quotedText).length, 1);
    assert.deepEqual(savedMessage(await outcomes(window), quoted.id), [originalWithQuote]);
    await openImage(window, messages.restore);
    await until(released, "providers and writer released after provider history lookup");

    const pdf = await sendWithAttachments(window, "", { image: false, localPath: pdfPath });
    await until(() => snapshot().some(event => event.event === "retry-notice" && event.message === reconnecting),
      "provider reports Reconnecting... 2/5 before losing the response");
    const pdfStart = starts(messages.late)[0];
    assert.deepEqual(pdfStart.attachments, [
      { name: pdfName, image: false, path: pdfPath, localBytes: readFileSync(pdfPath).length },
    ]);
    assert.deepEqual(pdfStart.images, []);
    await until(() => recoveryWaiting(window), "PDF waiting for a late answer");
    await send(window, messages.afterLate);
    const followUp = await until(async () => (await queueSummary(window)).find(job => job.draft === messages.afterLate && !job.inFlight),
      "follow-up queued behind the PDF");
    const direct = await until(async () => {
      if (!settled()) return;
      const result = await api(window, "boardRequest", messages.afterLate, [], project, false, false, followUp.id);
      if (result.error?.code !== "BOARD_REQUEST_IN_PROGRESS") return result;
    }, "direct send cannot bypass reconciliation");
    assert.equal(direct.error?.code, "BOARD_QUEUE_CHANGED");
    await until(() => evaluate(window, `(() => {
      const row = [...document.querySelectorAll(".board-queued-row")].find(row =>
        row.textContent.includes(${JSON.stringify(messages.afterLate)}));
      const button = [...row?.querySelectorAll("button") ?? []].find(button => button.textContent === "Отправить сейчас");
      if (!button) return false;
      button.click();
      return true;
    })()`), "send now button exercised while reconciliation holds the queue");
    await api(twin, "selectTab", other);
    await until(async () => (await api(twin, "bootstrap")).board?.project === other, "opened the other board");
    await pin(twin);
    await send(twin, messages.other);
    await until(async () => settled(other) && replyCount(await outcomes(twin, other), messages.other).length === 1,
      "the other board completed an independent request");
    assert.equal(starts(messages.other).length, 1);
    assert.notEqual(starts(messages.other)[0].threadId, pdfStart.threadId);
    assert.equal(starts(messages.afterLate).length, 0);
    await api(twin, "selectTab", project);
    await until(async () => (await api(twin, "bootstrap")).board?.project === project, "reopened the PDF board");
    await pin(twin);
    await until(() => recoveryWaiting(twin), "PDF still waiting after the board reopened");
    const slow = await until(async () => (await queueSummary(window)).find(job =>
      job.recovery && job.draft === "" && !job.inFlight && job.retryAt > Date.now() + 10_000), "PDF reached delayed checks", 60_000);
    const quick = historyProbes(messages.late).filter(event => event.status === "inProgress");
    assert.ok(quick.length >= 3);
    assert.equal(starts(messages.late).length, 1);
    assert.equal(starts(messages.afterLate).length, 0);
    assert.ok(!await contains(window, manualRecovery));
    await capture(window, "manager-reconnect-wait");
    writeFileSync(lateAnswerMarker, "");
    await until(() => contains(window, late), "late answer restored without a new turn", 40_000);
    await until(() => contains(twin, late), "late answer visible in both windows");
    const complete = historyProbes(messages.late).find(event => event.status === "completed");
    assert.ok(complete.at >= slow.retryAt - 50, "first long probe ran before its scheduled delay");
    const [pdfMessage] = savedMessage(await outcomes(window), pdf.id);
    assert.equal(pdfMessage.text, "");
    assert.equal(pdfMessage.files.length, 1);
    assert.equal(pdfMessage.files[0].link.path, pdfPath);
    for (const view of [window, twin]) {
      assert.deepEqual(savedMessage(await outcomes(view), pdf.id), [pdfMessage]);
      assert.equal(replyCount(await outcomes(view), "").filter(item => item.text === late).length, 1);
    }
    assert.equal(starts(messages.late).length, 1);
    await openDocument(window, pdfPath, pdfName);
    await capture(window, "manager-reconnect-result");
    await until(async () => settled() && replyCount(await outcomes(window), messages.afterLate).length === 1,
      "queued follow-up delivered once after reconciliation");
    assert.equal(starts(messages.afterLate).length, 1);
    assert.ok(starts(messages.afterLate)[0].at >= complete.at);
    await until(released, "providers and both dialogue writers released after late answer");
    console.log("PDF-only reconnect, quoted text with image, per-board queue isolation and delayed history lookup passed.");

    await send(window, messages.delayed);
    await until(() => starts(messages.delayed).length === 1, "delayed provider turn");
    const delayed = (await outcomes(window)).find(turn => turn.messages.some(message => message.text === messages.delayed));
    assert.equal(delayed?.outcome?.status, "running");
    await until(async () => settled() && await contains(window, success), "provider recovered before timeout");
    assert.equal(starts(messages.delayed).length, 1);

    await send(window, messages.stop);
    await until(() => evaluate(window,
      'document.querySelector("#board-draft .chat-send")?.ariaLabel?.includes("Остановить") && !document.querySelector("#board-draft .chat-send").disabled'),
    "active stop button enabled");
    await evaluate(window, 'document.querySelector("#board-draft .chat-send").click()');
    await until(async () => settled() && snapshot().some(event => event.event === "turn/interrupt"), "interrupted by user");
    await until(released, "providers and writer released after active stop");
    assert.equal(starts(messages.stop).length, 1);

    await send(window, messages.cancel);
    await until(() => recoveryWaiting(window), "scheduled stop control");
    const cancelJob = await until(async () => (await queueSummary(window)).find(job =>
      job.draft === messages.cancel && job.retryAt && !job.inFlight), "cancelable queue entry");
    await until(() => hasScheduledStop(window, true), "scheduled stop clicked");
    try {
      await until(async () => !(await recoveryWaiting(window)) && !(await recoveryWaiting(twin)), "scheduled stop in both windows");
      await until(async () => (await recoveryAt(window, messages.cancel)).includes(stopped), "cancellation in original history");
      await until(async () => (await recoveryAt(twin, messages.cancel)).includes(stopped), "cancellation in second window history");
    } catch (error) {
      const progress = await evaluate(window, 'document.querySelector("#board-draft .draft-progress")?.textContent');
      console.error("Cancellation state:", JSON.stringify({ cancelJob, jobs: await queueSummary(window), progress }));
      throw error;
    }
    assert.ok(!(await queueSummary(window)).some(job => job.id === cancelJob.id));
    await wait(Math.max(0, cancelJob.retryAt - Date.now()) + 200);
    assert.equal(starts(messages.cancel).length, 1);
    assert.equal(replyCount(await outcomes(window), messages.cancel).length, 0);
    await until(released, "providers and writer released after scheduled stop");

    await send(window, messages.unknown);
    await until(() => recoveryWaiting(window), "unknown outcome queued");
    await send(window, messages.next);
    await until(async () => (await queueSummary(window)).some(job => job.draft === messages.next && !job.inFlight),
      "later message is held while history remains unknown");
    await until(() => historyProbes(messages.unknown).some(event => event.status === "unknown"), "unknown history observed");
    assert.equal(starts(messages.next).length, 0);
    const unknown = starts(messages.unknown);
    assert.equal(unknown.length, 1);
    await until(() => hasScheduledStop(window, true), "owner stops checking the unknown turn");
    await until(async () => {
      const status = await recoveryAt(window, messages.unknown);
      return status.includes(stopRisk) && status.includes(manualRecovery);
    }, "warning and manual action after stopping an unknown turn");
    await until(async () => settled() && replyCount(await outcomes(window), messages.next).length === 1,
      "queued follow-up delivered once after the owner stops reconciliation");
    assert.equal(starts(messages.next).length, 1);
    writeFileSync(unknownTerminalMarker, "");
    await wait(2200);
    assert.equal(starts(messages.unknown).length, 1);
    assert.equal(replyCount(await outcomes(window), messages.unknown).length, 0);
    assert.ok((await recoveryAt(window, messages.unknown, true)).includes(manualRecovery));
    await until(async () => settled() && replyCount(await outcomes(window), messages.unknown).length === 1,
      "the owner's explicit recovery action continued the original turn");
    assert.equal(starts(messages.unknown).length, 2);
    assert.equal(starts(messages.unknown)[1].sandbox, "readOnly");

    await send(window, messages.denied);
    await until(async () => {
      if (!settled()) return false;
      const status = await recoveryAt(window, messages.denied);
      return status.includes(rejected) && status.includes(manualRecovery);
    }, "provider rejection and manual recovery in saved dialogue");
    assert.equal(starts(messages.denied).length, 1);
    assert.equal(await recoveryWaiting(window), false);

    assert.equal(starts(messages.cancel).length, 1);
    await until(released, "providers and writer released after next request");

    const folder = join(project, ".tasks", "manager-chat");
    const legacyExamples = [
      [1, messages.legacy, "2026-11-23T20:27:00+03:00", 180000],
      [2, messages.legacy, "2026-11-23T20:30:00+03:00", 355000],
      [3, messages.cache, "2026-11-24T00:24:00+03:00", 231153],
    ];
    for (const [offset, prompt, at, durationMs] of legacyExamples) {
      const items = offset === 2 ? [{
        id: randomUUID(), type: "mcpToolCall", title: "ai_taskboard / expert_list", status: "completed", text: "",
      }] : [];
      writeFileSync(join(folder, (Date.now() + 100 * offset) + "-" + randomUUID() + ".json"), JSON.stringify({
        lane: "chat", message: { text: prompt, files: [], at }, items, durationMs,
        ...(offset === 3 ? { outcome: { status: "interrupted", reason: timeout } } : {}),
      }));
    }
    await send(window, messages.drop);
    await until(() => recoveryWaiting(window), "automatic job persisted before exit");
    assert.equal(starts(messages.drop).length, 1);
    assert.equal(starts(messages.legacy).length, 0);
    assert.equal(starts(messages.cache).length, 0);
    await until(async () => {
      const job = (await queueSummary(window)).find(job => job.draft === messages.drop);
      return job?.retryAt > Date.now() + 10_000 && !job.inFlight && noProjectOperations() && released();
    }, "both projects are idle with the next recovery probe scheduled", 60_000);
    console.log("Recovery: retained answer, provider wait, active stop, queued stop, unknown outcome, denial and next request passed.");
  } else {
    assert.equal(starts(messages.drop).length, 1);
    assert.equal(starts(messages.cancel).length, 1);
    assert.equal(starts(messages.legacy).length, 0);
    assert.equal(starts(messages.cache).length, 0);
    await until(() => recoveryWaiting(window), "pending automatic job restored after restart");
    writeFileSync(restartMarker, "");
    await until(async () => settled() && replyCount(await outcomes(window), messages.drop).length === 1,
      "one answer after automatic recovery across restart");
    const cacheTurns = (await outcomes(window)).filter(turn => turn.messages.some(message => message.text === messages.drop));
    assert.equal(cacheTurns.flatMap(turn => turn.messages).length, 1);
    assert.equal(cacheTurns[0].outcome.status, "completed");
    assert.equal(cacheTurns[0].recovery, undefined);
    assert.equal(starts(messages.drop).length, 2);
    assert.equal(starts(messages.drop)[1].sandbox, "readOnly");
    const blocked = snapshot().filter(event => event.event === "mutation" && event.prompt === messages.drop && event.safe);
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].result?.success, false);
    assert.equal(cli(project, ["list", "--compact"]).tasks.filter(task => task.title === cacheTitle).length, 1);

    const turns = await outcomes(window);
    assert.equal(replyCount(turns, messages.restore + "\n\n" + quote).length, 1);
    assert.equal(replyCount(turns, messages.overload).length, 1);
    assert.equal(starts(messages.cancel).length, 1);
    const legacy = turns.filter(turn => turn.messages.some(message => [messages.legacy, messages.cache].includes(message.text)));
    assert.equal(legacy.length, 3);
    assert.ok(legacy.every(turn => turn.recovery));
    assert.ok(legacy.some(turn => turn.outcome?.reason === timeout));
    assert.ok(await contains(window, "Итог хода не подтверждён."));
    assert.equal(starts(messages.legacy).length, 0);
    assert.equal(starts(messages.cache).length, 0);
    for (const [index, turn] of legacy.entries()) {
      const id = turn.recovery;
      const result = await api(window, "boardQueue", project, "recover", undefined, id);
      assert.ok(result.ok, JSON.stringify(result));
      await until(async () => settled() && !(await outcomes(window)).some(row => row.recovery === id),
        "legacy recovery " + index);
    }
    assert.equal(starts(messages.legacy).length, 2);
    assert.equal(starts(messages.cache).length, 1);
    const recoveredLegacy = await outcomes(window);
    assert.equal(replyCount(recoveredLegacy, messages.legacy).length, 2);
    assert.equal(replyCount(recoveredLegacy, messages.cache).length, 1);
    await until(() => noProjectOperations() && released(), "all providers and project operations released");
    assert.equal(cli(project, ["list", "--compact"]).tasks.filter(task => task.title === title).length, 1);
    console.log("Recovery: pending and canceled jobs, previous errors and resource release after restart passed.");
    saveReport();
  }
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});

function saveReport() {
  const paths = [
    "scripts/check-manager-recovery.mjs", "scripts/electron-check.mjs", "tests/fixtures/planned-draft.ts",
    "docs/images/board.png", "src/desktop/main.ts", "src/desktop/codex-chat.ts", "src/desktop/codex-queued-turn.ts",
    "src/desktop/manager-history.ts", "src/desktop/renderer.js", "src/desktop/chat.js", "src/desktop/styles.css",
    "src/desktop/locales/en.json", "src/desktop/locales/ru.json", "docs/reference/agents.md", "docs/explanation/architecture.md",
  ];
  const source = path => readFileSync(new URL("../" + path, import.meta.url));
  const guide = source("docs/reference/agents.md").toString("utf8");
  for (const phrase of ["с минутной задержкой", "Следующие реплики этого диалога ждут.",
    "Диалоги других досок продолжают работу.", "Остановить повтор", "может повторить уже выполненное действие",
    "Восстановить ответ"]) {
    assert.ok(guide.includes(phrase), "manager guide: " + phrase);
  }
  const probes = historyProbes(messages.late);
  const completed = probes.findIndex(event => event.status === "completed");
  const intervalMs = probes.slice(1, completed + 1).map((probe, index) => probe.at - probes[index].at);
  writeFileSync(join(artifacts, "manager-reconnect-check.txt"), [
    "# Автоматическое восстановление ответа менеджера в Windows",
    "",
    process.platform + " " + process.arch + ", Electron " + process.versions.electron +
      ", Chromium " + process.versions.chrome + ", Node Electron " + process.versions.node + ".",
    "HEAD проверенного снимка " + revision + ". Ниже SHA-256 сырых байтов файлов рабочего дерева.",
    "",
    "Команда",
    "",
    "```powershell",
    "node scripts/check-manager-recovery.mjs --artifacts .tasks/qa/T-0574",
    "```",
    "",
    "- PDF без текста. После `Reconnecting... 2/5` осталась автоматическая сверка, прошли короткие попытки и началась длинная задержка. " +
      `Интервалы между чтениями до результата (мс) — ${intervalMs.join(", ")}. На обоих окнах и после повторного открытия ` +
      `одна реплика и один сохранённый итог. Запусков исходного хода — ${starts(messages.late).length}. ` +
      "Провайдер прочитал локальный PDF, после восстановления проверенный путь PDF дошёл до обработчика открытия.",
    "- Текст, цитата с комментарием и PNG. До обрыва и после восстановления совпали исходная запись, текст, цитата и байты PNG. " +
      `Цитата и PNG также проверены на входе провайдера. Запусков — ${starts(messages.restore).length}, реплик — 1, итогов — 1. ` +
      "Снимок открылся в просмотрщике.",
    "- Очередь. Следующее сообщение оставалось в очереди до позднего итога PDF, пока другая доска закончила своё сообщение. " +
      "Кнопка «Отправить сейчас» не обошла ожидание, а прямой запрос к очереди вернул BOARD_QUEUE_CHANGED. " +
      `На обеих досках эти сообщения доставлены по одному разу (${starts(messages.afterLate).length} и ${starts(messages.other).length} запуска).`,
    "- Неизвестный исход. До команды остановки следующее сообщение ждало, исходный ход запустился один раз. " +
      "После остановки появился текст риска и кнопка «Восстановить ответ». Следующее сообщение дошло один раз, " +
      "автоматического продолжения исходного хода не было. Нажатие кнопки после подтверждения исхода запустило одно продолжение с доступом только для чтения.",
    "- Подтверждённый ход без ответа дал одно продолжение с доступом только для чтения. Попытка снова создать карточку отклонена. " +
      `Одна карточка и один итог в двух окнах, запусков — ${starts(messages.overload).length}. ` +
      "Цель оставалась активной, авторежим доски был выключен.",
    "- Окончательный отказ сохранился со штатной кнопкой ручного восстановления. Проверены также завершение хода после короткого ожидания " +
      "провайдера, явная остановка активного хода и отмена запланированной сверки.",
    "- Electron перезапущен с записанной очередью. Повтор в новом процессе подтвердил завершение и вернул один итог без повторной записи. " +
      `Запусков — ${starts(messages.drop).length}. Отменённая запись осталась отменённой, три старых прерванных запроса ждали ручного восстановления.`,
    "- Проверены выход всех процессов тестового App Server, освобождение `manager:dialogue` обеих досок и справка в `docs/reference/agents.md`. " +
      "Штатная обёртка удаляет профиль и временные файлы.",
    "- Запуск скрытый, 1440 × 900. Стенд ускоряет локальный тайм-аут до 2,8 с и минутную сверку до 25 с. " +
      "Использован изолированный провайдер. Открытие документа проверено до передачи пути оболочке. Linux, macOS и установленная сборка не запускались.",
    "",
    ...paths.map(path => "- " + createHash("sha256").update(source(path)).digest("hex") + "  " + path),
    "",
    "- manager-reconnect-wait.png — ожидание после коротких сверок.",
    "- manager-reconnect-result.png — поздний сохранённый итог.",
    "",
  ].join("\n"));
}

function saveUnblockReport(outcome) {
  const paths = [
    "scripts/check-manager-recovery.mjs", "scripts/electron-check.mjs", "src/cli/main.ts", "src/cli/model.ts", "src/cli/tasks.ts",
    "src/desktop/main.ts", "src/desktop/codex-chat.ts", "src/desktop/codex-queued-turn.ts", "src/desktop/board-actions.ts",
    "src/desktop/manager-history.ts", "src/desktop/manager-request-context.ts", "src/desktop/manager-unblock-recovery.ts",
    "src/desktop/manager-saved-edit.ts",
    "src/desktop/renderer.js", "src/desktop/locales/en.json", "src/desktop/locales/ru.json",
    "docs/reference/agents.md", "docs/explanation/architecture.md",
  ];
  writeFileSync(join(artifacts, baseline ? "baseline.md" : "unblock-report.md"), [
    "# Скрытая проверка восстановления разблокировки",
    "",
    "База " + revision + ". Ниже SHA-256 базового блоба и проверенных байтов рабочего дерева.",
    "Для изменённых файлов результат относится к рабочему дереву.",
    process.platform + " " + process.arch + ", Electron " + process.versions.electron + ", Chromium " + process.versions.chrome + ".",
    "",
    "Исход проверки — " + outcome,
    "",
    "Команда",
    "",
    "```powershell",
    "node scripts/check-manager-recovery.mjs --unblock" + (baseline ? " --baseline" : "") +
      (process.argv.includes("--direct") ? " --direct" : "") + " --artifacts .tasks/qa/unblock",
    "```",
    "",
    ...paths.flatMap(path => {
      const file = fileURLToPath(new URL("../" + path, import.meta.url));
      if (!existsSync(file)) return [];
      const checkout = readFileSync(file);
      const blob = baseline && path === "scripts/check-manager-recovery.mjs" ? checkout :
        execFileSync("git", ["show", revision + ":" + path], { cwd: fileURLToPath(new URL("..", import.meta.url)) });
      const digest = bytes => createHash("sha256").update(bytes).digest("hex");
      const equal = checkout.equals(blob);
      const normalized = Buffer.from(checkout.toString("utf8").replaceAll("\r\n", "\n"));
      const mode = equal ? "identical" : normalized.equals(blob) ? "CRLF → LF" : "working tree";
      return ["- `" + path + "` — `" + digest(blob) + "`, `" + digest(checkout) + "` (" + mode + ")"];
    }),
    "",
  ].join("\n"));
}
