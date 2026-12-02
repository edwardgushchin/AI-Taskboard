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
import { locateBoard, onBoard } from "../src/cli/storage.ts";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const baseline = process.argv.includes("--baseline");
const unblockOnly = process.argv.includes("--unblock");
const phases = baseline || unblockOnly ? [["--first"]] : [["--first"], ["--restart"]];
const { scratch, artifacts } = await electronCheck(import.meta.url, "manager-recovery", unblockOnly ? 840_000 : 110_000, phases);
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
const lateUnblockMarker = join(scratch, "late-unblock-terminal");
const repeatedUnblockMarker = join(scratch, "repeated-unblock-terminal");
const broadTagPlan = join(scratch, "broad-tag-plan.json");
const docxPath = join(scratch, "план.docx");
const pngName = "схема.png";
const first = process.argv.includes("--first");
const revision = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8",
}).trim();
const timeout = "Codex did not respond in time.";
const capacity = "Selected model is at capacity. Please try a different model.";
const waiting = "Ожидает восстановления ответа";
const stopRecovery = "Остановить повтор";
const stopped = "Ответ остановлен.";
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
  legacy: "Проверь план по T-0001",
  cache: "Проверь оптимизацию кэша",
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
const draft = plannedDraft({
  title, description: "Карточка для проверки повторного действия.", criteria: ["Создана одна карточка."],
  tags: ["проверка"],
});
const cacheTitle = "Оптимизация кэша";
const cacheDraft = plannedDraft({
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
    messages, draft, cacheDraft, success, restored, late, reconciled, rejected, capacity, providerFailure,
    terminalMarker, restartMarker, lateAnswerMarker, lateUnblockMarker, repeatedUnblockMarker, broadTagPlan,
    baseline, unblockCases, tagCases, editCases,
  } = JSON.parse(inputs);
  let threadId, turnId, clientId, interruptTimer, toolHeartbeat, mutation, prompt, goal;
  let broadBatch = [];
  let broadAttempt;
  const send = event => console.log(JSON.stringify(event));
  const record = (event, details = {}) => appendFileSync(log, JSON.stringify({
    event, threadId, turnId, clientId, prompt, pid: process.pid, ...details,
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
    if (turn.prompt === messages.unknown) return "unknown";
    if (turn.prompt === messages.overload && turn.attempt === 1 && !existsSync(terminalMarker)) return "inProgress";
    if (turn.prompt === messages.drop && turn.attempt === 1 && !existsSync(restartMarker)) return "inProgress";
    if (turn.prompt === messages.late) return existsSync(lateAnswerMarker) ? "completed" : "inProgress";
    if (turn.prompt === messages.restore) return "completed";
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
      const flag = flags.find(value => value.includes("ai_taskboard") && value.includes("http"));
      const response = await fetch(flag.match(/http[^"]+/)[0], {
        method: "POST", headers: { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const { tools } = (await response.json()).result;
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
      record(method, { status: turns[0] && status(turns[0]) });
      result = {
        data: turns.map(turn => {
          const state = status(turn);
          const answer = turn.prompt === messages.restore ? restored :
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
      prompt = params.input[0].text;
      const attempt = history().filter(event => event.event === method && event.prompt === prompt).length + 1;
      turnId = randomUUID();
      clientId = params.clientUserMessageId;
      const attachmentContext = params.additionalContext?.ai_taskboard_attachments?.value;
      const attachments = attachmentContext ? JSON.parse(attachmentContext).attachments : undefined;
      record(method, {
        attempt, sandbox: params.sandboxPolicy?.type,
        attachments: attachments?.map(({ name, image, path, error }) => ({
          name, image, path, error,
          localBytes: path ? readFileSync(path).length : undefined,
        })),
        images: params.input.filter(item => item.type === "image").map(item => item.url),
      });
      send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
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
        setTimeout(() => process.exit(0), 500);
      } else if (prompt === messages.denied) {
        activity();
        done("failed", rejected);
      } else if (prompt === messages.delayed) {
        notice("error", { willRetry: true, error: { message: capacity } });
        setTimeout(() => {
          final(success);
          done("completed");
        }, 1200);
      } else if ([messages.stop, messages.cancel, messages.unknown, messages.goal, messages.late].includes(prompt)) {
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
      for (let number = 50; number <= 66; number++) {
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
    messages, draft, cacheDraft, success, restored, late, reconciled, rejected, capacity, providerFailure,
    terminalMarker, restartMarker, lateAnswerMarker, lateUnblockMarker, repeatedUnblockMarker, broadTagPlan,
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
  const initialTimer = "let timeout = setTimeout(timeoutError, idleTimeoutMs);";
  assert.ok(code.includes(startup));
  assert.ok(code.includes(initialTimer));
  return code.replace("configuredCodex, executorFullAccess", "executorFullAccess")
    // Initialization runs the real manager CLI probe. Accelerate only the turn's idle timeout.
    .replace(startup, "let timeoutMs = 30_000;")
    .replace(initialTimer, "let timeout = setTimeout(timeoutError, timeoutMs);")
    .replace("const idleTimeoutMs = 180_000;", "const idleTimeoutMs = " + (unblockOnly ? "20_000" : "2800") + ";")
    // Fake turns have no provider usage counters. Skip the unrelated stats writer in the focused scenario.
    .replace("onTokenUsage: session.onTokenUsage", unblockOnly ? "onTokenUsage: undefined" : "onTokenUsage: session.onTokenUsage")
    .concat("\nconst configuredCodex = async () => globalThis.managerRecoveryClient;");
});
const entry = instrument("main", code => code
  .replace("(reconcile ? 60_000 : undefined)", "(reconcile ? 25_000 : undefined)")
  .replace("codexStatus, configuredCodex,", "codexStatus,")
  .replace("providerLimitSource, readCodexLimits,", "providerLimitSource,")
  .replaceAll('"./codex-chat.ts"', JSON.stringify(pathToFileURL(chat).href))
  .replace("shell.openPath(verifyFileLink(link))", "globalThis.managerRecoveryCheck.openFile(verifyFileLink(link))")
  .concat(`
const configuredCodex = async () => globalThis.managerRecoveryClient;
const readCodexLimits = async () => ({ provider: "Codex", state: "unknown", windows: [] });
globalThis.managerRecoveryCheck = {
  createWindow,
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
const history = window => api(window, "boardHistory", project, null, "chat");
const snapshot = () => existsSync(transcript) ? readFileSync(transcript, "utf8").trim().split("\n").map(JSON.parse) : [];
const starts = prompt => snapshot().filter(event => event.event === "turn/start" && event.prompt === prompt);
const text = window => evaluate(window, `document.querySelector(${JSON.stringify(logSelector)})?.innerText ?? ""`);
const contains = async (window, ...lines) => {
  const current = await text(window);
  return lines.every(line => current.includes(line));
};
async function until(read, description, duration = unblockOnly ? 150_000 : 15_000) {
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
  window.setContentSize(1280, 800);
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
async function sendWithAttachments(window, prompt) {
  const png = nativeImage.createFromPath(fileURLToPath(new URL("../docs/images/board.png", import.meta.url)))
    .resize({ width: 180 }).toPNG().toString("base64");
  await evaluate(window, `(() => {
    const file = document.createElement("input");
    file.type = "file";
    file.id = "qa-docx-file";
    file.hidden = true;
    document.body.append(file);
  })()`);
  const debug = window.webContents.debugger;
  debug.attach("1.3");
  try {
    const { root } = await debug.sendCommand("DOM.getDocument");
    const { nodeId } = await debug.sendCommand("DOM.querySelector", {
      nodeId: root.nodeId, selector: "#qa-docx-file",
    });
    assert.ok(nodeId);
    await debug.sendCommand("DOM.setFileInputFiles", { nodeId, files: [docxPath] });
  } finally {
    debug.detach();
  }
  const result = await evaluate(window, `(async () => {
    const file = document.getElementById("qa-docx-file");
    const bytes = Uint8Array.from(atob(${JSON.stringify(png)}), character => character.charCodeAt(0));
    const image = new File([bytes], ${JSON.stringify(pngName)}, { type: "image/png" });
    try {
      const files = await Promise.all([image, file.files[0]].map(item => window.taskboard.filePayload(item)));
      return await window.taskboard.boardQueue(${JSON.stringify(project)}, "add", undefined,
        ${JSON.stringify(prompt)}, false, files);
    } finally {
      file.remove();
    }
  })()`);
  assert.ok(result.ok, JSON.stringify(result));
  return "data:image/png;base64," + png;
}
async function clickRecovery(window) {
  return evaluate(window, `(() => {
    const controls = [...document.querySelectorAll(".manager-recovery button")].filter(button => !button.disabled);
    const button = controls.at(-1);
    button?.click();
    return Boolean(button);
  })()`);
}
async function recoveryAt(window, prompt) {
  return evaluate(window, `(() => {
    const log = document.querySelector(${JSON.stringify(logSelector)});
    const status = [...log?.querySelectorAll(".manager-recovery") ?? []].find(node => {
      const message = node.closest(".chat-run")?.previousElementSibling;
      return message?.innerText?.includes(${JSON.stringify(prompt)});
    });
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
async function openAttachments(window) {
  assert.ok(await evaluate(window, `(() => {
    const entry = [...document.querySelectorAll('#board-draft [data-actor="user"]')].find(entry =>
      entry.innerText.includes(${JSON.stringify(messages.overload)}));
    const image = entry?.querySelector('button.chat-attachment img');
    image?.closest("button").click();
    return Boolean(image);
  })()`));
  await until(() => evaluate(window,
    'document.querySelector(".image-preview[open] .image-preview-stage img")?.naturalWidth === 180'), "image opened");
  await evaluate(window, 'document.querySelector(".image-preview[open]").close()');
  assert.ok(await evaluate(window, `(() => {
    const attachment = [...document.querySelectorAll('button.chat-attachment')].find(button =>
      button.innerText.includes("план.docx"));
    attachment?.click();
    return Boolean(attachment);
  })()`));
  await until(() => globalThis.managerRecoveryCheck.openedFile === docxPath, "verified DOCX path passed to shell");
}
async function capture(window, name, height = 800) {
  await evaluate(window, `(async () => {
    const resize = document.querySelector("#board-draft .board-chat-resize");
    for (let i = 0; i < 5; i++) {
      resize?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 220));
    }
    document.querySelector(${JSON.stringify(logSelector)}).scrollTo(0, 1000000);
  })()`);
  await wait(120);
  const image = await window.webContents.capturePage();
  assert.deepEqual(image.getSize(), { width: 1280, height });
  writeFileSync(join(artifacts, name + ".png"), image.toPNG());
}
const settled = () => !runtimeEntries(project).some(entry => entry.task === "manager:dialogue");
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
  if (!settled()) return false;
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
const outcomes = async window => (await history(window)).data.turns;
const replyCount = (turns, prompt) => turns.filter(turn => turn.messages.some(message => message.text === prompt))
  .flatMap(turn => turn.items.filter(item => item.phase === "final_answer" && item.status === "completed"));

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
  await confirmTagTurn(messages.tagsWhileUnknown);
  assert.equal(starts(messages.liveUnblock).length, 1);
  assert.equal(unblockEvents("T-0052").length, 0);
  assert.ok(await contains(window, "Не удалось подтвердить результат разблокировки #T-0052"));
  const liveJob = (await queueSummary(window)).find(job => job.recovery && job.draft === messages.liveUnblock);
  assert.ok(liveJob);
  await until(async () => (await api(window, "boardQueue", project, "remove", liveJob.id)).ok,
    "stop long reconciliation");

  await send(window, messages.lateUnblock);
  await until(() => contains(window, "Не удалось подтвердить результат разблокировки #T-0061"), "late unblock waiting");
  await send(window, messages.tagsBefore);
  await confirmTagTurn(messages.tagsBefore);
  await until(async () => (await queueSummary(window)).some(job => job.draft === messages.lateUnblock &&
    job.retryAt > Date.now() + 10_000), "reconciliation persisted past the first three delays");
  assert.equal(unblockEvents("T-0061").length, 0);
  writeFileSync(lateUnblockMarker, "");
  await until(() => snapshot().some(event => event.event === "continuation-disconnected" && event.prompt === messages.lateUnblock),
    "second interruption after the write");
  await until(async () => settled() && (await queueSummary(window)).some(job => job.draft === messages.lateUnblock && job.retryAt),
    "repeat interruption preserved reconciliation");
  assert.equal(replyCount(await outcomes(window), messages.lateUnblock).length, 0);
  assert.equal(unblockEvents("T-0061").length, 1);
  writeFileSync(repeatedUnblockMarker, "");
  await until(async () => replyCount(await outcomes(window), messages.lateUnblock).length === 1,
    "late result resumed with no owner action");
  assert.equal(replyCount(await outcomes(window), messages.lateUnblock).length, 1);
  assert.equal(unblockEvents("T-0061").length, 1);
  assert.equal(starts(messages.lateUnblock).length, 2);
  const results = snapshot();
  const lateWrite = results.findIndex(event => event.prompt === messages.lateUnblock && event.operation === 954 && event.success);
  const tagStart = results.findIndex(event => event.prompt === messages.tagsBefore && event.event === "turn/start");
  assert.ok(tagStart >= 0 && lateWrite > tagStart);
  console.log("Tag turns rejected stale unblocks before and after reconciliation, and while the old outcome stayed unknown.");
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
      window.setContentSize(1280, 900);
      await capture(window, "waiting-for-reconciliation", 900);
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

void app.whenReady().then(async () => {
  console.log(baseline ? "Manager recovery: baseline check." : first
    ? "Manager recovery: live check." : "Manager recovery: restart check.");
  const window = await until(() => BrowserWindow.getAllWindows()[0], "first window");
  await prepare(window);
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

    const png = await sendWithAttachments(window, messages.overload);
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
      await openAttachments(window);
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
    await capture(window, "waiting");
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
    await openAttachments(window);
    await capture(window, "recovered");
    const pause = await api(window, "boardGoal", "pause");
    assert.ok(pause.ok, JSON.stringify(pause));
    const endedGoal = await activeGoal;
    assert.ok(endedGoal.ok, JSON.stringify(endedGoal));
    await until(released, "providers and writer released after goal and recovery");
    console.log("Recovery: attachments, one guarded retry, both windows, active goal and manual board mode passed.");

    await send(window, messages.restore);
    await until(async () => settled() && await contains(window, restored), "saved answer recovered after transport loss");
    assert.equal(starts(messages.restore).length, 1);
    assert.equal(replyCount(await outcomes(window), messages.restore).length, 1);
    await until(released, "providers and writer released after provider history lookup");

    await send(window, messages.late);
    await until(() => recoveryWaiting(window), "late provider answer waiting");
    writeFileSync(lateAnswerMarker, "");
    await until(async () => settled() && await contains(window, late), "late answer restored without a new turn");
    assert.equal(starts(messages.late).length, 1);
    assert.equal(replyCount(await outcomes(window), messages.late).length, 1);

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
    await until(async () => (await recoveryAt(window, messages.unknown)).includes(manualRecovery), "bounded recovery exhausted", 30_000);
    const unknown = starts(messages.unknown);
    assert.equal(unknown.length, 1);
    const unknownOutcome = (await recoveryAt(window, messages.unknown)).replace(manualRecovery, "").trim();
    assert.ok(unknownOutcome);
    assert.ok(snapshot().filter(event => event.event === "thread/turns/list" &&
      event.threadId === unknown[0].threadId && event.status === "unknown").length >= 2);

    await send(window, messages.denied);
    await until(async () => {
      if (!settled()) return false;
      const status = await recoveryAt(window, messages.denied);
      return status.includes(rejected) && status.includes(manualRecovery);
    }, "provider rejection and manual recovery in saved dialogue");
    assert.equal(starts(messages.denied).length, 1);
    assert.equal(await recoveryWaiting(window), false);

    await send(window, messages.next);
    await until(async () => settled() && replyCount(await outcomes(window), messages.next).length === 1, "next ordinary request");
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
    await until(settled, "dialogue idle before restart with a scheduled recovery");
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
    assert.equal(replyCount(turns, messages.restore).length, 1);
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
      await until(async () => settled() && !(await outcomes(window)).some(row => row.recovery === id), "legacy recovery " + index);
    }
    assert.equal(starts(messages.legacy).length, 2);
    assert.equal(starts(messages.cache).length, 1);
    const recoveredLegacy = await outcomes(window);
    assert.equal(replyCount(recoveredLegacy, messages.legacy).length, 2);
    assert.equal(replyCount(recoveredLegacy, messages.cache).length, 1);
    await until(released, "all providers and dialogue writer released");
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
    "src/desktop/locales/en.json", "src/desktop/locales/ru.json",
  ];
  const digest = path => createHash("sha256").update(readFileSync(path)).digest("hex");
  writeFileSync(join(artifacts, "report.md"), [
    "# Автоматическое восстановление ответа менеджера в Windows",
    "",
    process.platform + " " + process.arch + ", Electron " + process.versions.electron +
      ", Chromium " + process.versions.chrome + ", Node Electron " + process.versions.node + ".",
    "Проверенная ревизия рабочей копии " + revision + ". Ниже SHA-256 сырых байтов файлов проверенного снимка.",
    "",
    "Команда",
    "",
    "\x60\x60\x60powershell",
    "node scripts/check-manager-recovery.mjs --artifacts .tasks/qa/T-0371/after",
    "\x60\x60\x60",
    "",
    "- В двух окнах 1280×800 после сокращённого локального тайм-аута появилась нейтральная отметка ожидания. Пока тестовый провайдер сообщал об активном ходе, повтор не запускался. После подтверждённого завершения запустился один сеанс восстановления с доступом только для чтения.",
    "- На продуктовой базе 84f19dd0b4b699c3466559182619a20603352c26 та же реплика с PNG и DOCX показывала ошибку и действие ручного восстановления. Для повтора на этой базе используется новый стенд с аргументом `--baseline`.",
    "- Одна реплика содержит вложенные PNG и DOCX. Провайдер получил те же байты изображения и доступный путь к DOCX в обоих ходах. После восстановления открылись просмотрщик изображения и путь к проверенному документу через тестовый обработчик системного открытия.",
    "- Провайдер попытался повторить уже применённое создание карточки. Доска отклонила вызов в сеансе восстановления. В истории осталась одна реплика и один итог, на доске одна карточка. В обоих окнах итог одинаковый.",
    "- Цель оставалась активна во время восстановления диалога. Автоматизация доски была выключена. Переключение второй вкладки не создало конкурирующего хода. История и текст ответа присутствовали в DOM обоих окон. Видимое содержимое проверено, когда каждое окно было на переднем плане, после отложенной отрисовки Chromium.",
    "- Проверены сохранённый итог без нового хода, поздний итог после постановки в очередь, внутреннее ожидание провайдера, остановка текущего хода и окончательный отказ. После отмены запланированного повтора очередь очистилась, в обоих окнах показалось «Ответ остановлен.», новый ход не запустился после срока. При неизвестном исходе попытки сверки завершились с причиной и кнопкой восстановления.",
    "- Новый запланированный повтор восстановился после штатного перезапуска Electron. Отмена пережила перезапуск. Три старые реплики, включая сохранённый тайм-аут, остались доступны для ручного восстановления и сами не отправились.",
    "- После повторных циклов проверены завершение процессов тестового App Server и освобождение записи manager:dialogue. Данные тестовых досок и профиль создаёт и удаляет штатная обёртка Electron.",
    "- Тест использует сокращённый тайм-аут 2,8 с, локального тестового провайдера и подмену вызова открытия DOCX после штатной проверки пути. Linux, macOS, установленная сборка и живой провайдер в этом сценарии не запускались.",
    "",
    ...paths.map(path => {
      const file = fileURLToPath(new URL("../" + path, import.meta.url));
      return "- \x60" + digest(file) + "\x60 \x60" + path + "\x60";
    }),
    "",
    ...readdirSync(artifacts).filter(name => name.endsWith(".png")).sort().map(name => "- [" + name + "](" + name + ")"),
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
    "Проверенный коммит " + revision + ". Ниже SHA-256 сырых Git-блобов, затем SHA-256 сырых байтов Windows checkout.",
    "Проверка сравнивает байты напрямую. Для текстовых файлов checkout с CRLF сравниваются байты после замены CRLF на LF. Другие преобразования отклоняются.",
    process.platform + " " + process.arch + ", Electron " + process.versions.electron + ", Chromium " + process.versions.chrome + ".",
    "",
    "Исход проверки — " + outcome,
    "",
    "Команда",
    "",
    "```powershell",
    "node scripts/check-manager-recovery.mjs --unblock" + (baseline ? " --baseline" : "") + " --artifacts .tasks/qa/T-0492",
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
      if (!equal) assert.ok(Buffer.from(checkout.toString("utf8").replaceAll("\r\n", "\n")).equals(blob), path);
      const mode = baseline && path === "scripts/check-manager-recovery.mjs" ? "copied test harness" : equal ? "identical" : "CRLF → LF";
      return ["- `" + path + "` — `" + digest(blob) + "`, `" + digest(checkout) + "` (" + mode + ")"];
    }),
    "",
  ].join("\n"));
}
