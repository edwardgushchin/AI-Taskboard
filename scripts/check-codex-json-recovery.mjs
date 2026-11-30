import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const baseline = "9448d5d36d27f231088497c91103f5e4ef542eed";
const scenarios = [
  "baseline", "valid", "temporary", "persistent", "saved-stage", "mcp-in-flight", "missing-chat", "active-turn",
];
const selected = process.argv.find(arg => arg.startsWith("--case="))?.slice("--case=".length);
if (selected !== undefined) assert.ok(scenarios.includes(selected), "Unknown verification case: " + selected);
const { scratch, artifacts } = await electronCheck(
  import.meta.url, "codex-json-recovery", 420_000,
  (selected ? [selected] : scenarios).map(scenario => ["--fixture=" + scenario]),
);
const { app, BrowserWindow, nativeImage } = await import("electron");
const scenario = process.argv.find(arg => arg.startsWith("--fixture="))?.slice("--fixture=".length);
assert.ok(scenarios.includes(scenario));
const initial = scenario === "baseline";
const require = createRequire(import.meta.url);
const node = process.env.TASKBOARD_CHECK_NODE;
const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = join(sourceRoot, "src", "cli", "main.ts");
const project = join(scratch, "board-" + scenario);
const profile = join(scratch, "profile-" + scenario);
const providerFile = join(project, "json-provider.cjs");
const trace = join(project, "provider-trace.jsonl");
const fixtureFile = join(project, "fixtures.json");
const resultPath = scenario => join(scratch, scenario + "-result.json");
const stageMarker = name => join(project, "mcp-" + name);
const oldFailure = "Unterminated string in JSON at position 2711 (line 1 column 2712)";
const savedText = "Сохранено один раз. \"Кавычки\", обратная косая черта \\ и 🚀.\n";
const completedFixture = "Проверка стенда завершена.";

const hostGit = (...args) => execFileSync("git", args, {
  cwd: sourceRoot, encoding: "utf8", windowsHide: true,
}).trim();

function cli(command, id, input) {
  const args = [cliPath, "--project", project, "--json", command];
  if (id) args.push(id);
  if (input) args.push("--stdin");
  const raw = execFileSync(node, args, {
    encoding: "utf8", input: input && JSON.stringify(input), windowsHide: true, timeout: 15_000,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  const reply = JSON.parse(raw);
  assert.equal(reply.ok, true, raw);
  return reply.data;
}

// This program runs as the fake App Server. The board and its MCP endpoint are real.
function provider() {
  const assert = require("node:assert/strict");
  const { spawnSync } = require("node:child_process");
  const { createHash } = require("node:crypto");
  const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
  const { join } = require("node:path");
  const { createInterface } = require("node:readline");
  const { setTimeout: wait } = require("node:timers/promises");
  const [trace, fixtureFile, cliPath, project, ...flags] = process.argv.slice(2);
  const { target, savedText, completedFixture } = JSON.parse(readFileSync(fixtureFile, "utf8"));
  let cwd;
  let threadId;

  function readTrace() {
    if (!existsSync(trace)) return [];
    return readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
  }

  function record(method, fields = {}) {
    appendFileSync(trace, JSON.stringify({
      method, cwd, threadId, pid: process.pid, temp: process.env.TEMP, ...fields,
    }) + "\n");
  }

  function send(message) {
    process.stdout.write(JSON.stringify(message) + "\n");
  }

  function cli(command, id, input, expectedError) {
    const args = [cliPath, "--project", project, "--json", command, id, "--stdin"];
    const result = spawnSync(process.execPath, args, {
      input: JSON.stringify(input), encoding: "utf8", windowsHide: true, timeout: 15_000,
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    const reply = JSON.parse(result.stdout);
    if (expectedError) {
      assert.equal(reply.ok, false, result.stdout);
      assert.equal(reply.error.code, expectedError, reply.error.message);
      return reply.error;
    }
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(reply.ok, true, result.stdout);
    return reply.data;
  }

  function advertisedTools() {
    const config = flags.find(value => value.startsWith("mcp_servers.ai_taskboard="));
    assert.ok(config, "The board advertises its MCP tools to the provider");
    const names = [...config.matchAll(/(\w+)=\{approval_mode="approve"\}/g)].map(([, name]) => name);
    assert.ok(names.includes("expert_stage"));
    return Object.fromEntries(names.map(name => [name, { name }]));
  }

  async function startPendingStageWrite(input) {
    const config = flags.find(value => value.startsWith("mcp_servers.ai_taskboard="));
    const url = /url="([^"]+)"/.exec(config)?.[1];
    assert.ok(url);
    const signal = AbortSignal.timeout(90_000);
    // The connection may close without a reply when the App Server is stopped.
    void fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN,
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "expert_stage", arguments: { key: target.stage, ...input } },
      }),
      signal,
    }).catch(() => {});
    while (!existsSync(join(project, "mcp-write-entered"))) await wait(50, undefined, { signal });
  }

  function expertStage(card, input) {
    const data = cli("expert-stage", card, { key: target.stage, phase: "work", actor: "agent", threadId, ...input });
    return { content: [{ type: "text", text: JSON.stringify({ ok: true, data }) }], isError: false };
  }

  function providerRunning(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
      return false;
    }
  }

  function finishTurn(turnId) {
    // The test has no deliverable to submit. Stop the card once the stage result is saved.
    cli("block", target.id, { reason: completedFixture, condition: "Завершить работу стенда." });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
  }

  async function runTurn(id, params) {
    assert.equal(cwd, target.cwd, "The provider receives the assigned worktree");
    const previous = readTrace().filter(event => event.method === "turn/start" && event.cwd === cwd);
    assert.ok(previous.every(event => !providerRunning(event.pid)), "Previous provider exited before turn/start");
    const number = previous.length + 1;
    const turnId = "turn-" + number;
    const stage = { type: "mcpToolCall", id: "fixture-stage", server: "ai_taskboard", tool: "expert_stage" };
    const file = join(cwd, "saved-change.txt");
    record("turn/start", { number, previousExited: true });
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });

    const saved = cli("show", target.id, { launchDetails: true });
    const savedStage = saved.expertStageStatus.work.find(step => step.key === target.stage);
    if (number === 1) {
      assert.ok(!existsSync(file));
      writeFileSync(file, savedText, { flag: "wx" });
      record("write");
      expertStage(target.id, { revision: saved.revision, state: "running" });
    } else {
      assert.equal(threadId, previous[0].threadId);
      assert.equal(readFileSync(file, "utf8"), savedText);
      assert.match(params.input[0].text, /При продолжении сверяй сохранённый этап/);
      if (target.scenario === "mcp-in-flight") {
        assert.ok(existsSync(join(project, "mcp-write-saved")), "The resumed turn waited for persistence");
        assert.equal(savedStage.state, "done");
        assert.equal(savedStage.run.outputs.evidence, savedText.trim());
        record("stage-reconciled");
        finishTurn(turnId);
        return;
      }
      if (target.scenario === "saved-stage") {
        assert.equal(savedStage.state, "done");
        assert.equal(savedStage.run.outputs.evidence, savedText.trim());
        const protectedResult = cli("expert-stage", target.id, {
          key: target.stage, phase: "work", actor: "agent", threadId, revision: saved.revision,
          state: "done", result: "Чужое обновление.", outputs: { evidence: "Подмена" },
          fallback: "Изолированная проверка.",
        }, "EXPERT_STAGE_COMPLETE");
        record("stage-reconciled", { errorCode: protectedResult.code });
        finishTurn(turnId);
        return;
      }
      assert.equal(savedStage.state, "running");
    }

    send({ method: "item/started", params: { threadId, turnId, item: { ...stage, status: "inProgress" } } });
    const stageResult = {
      revision: saved.revision, state: "done", result: "Проверка выполнена.",
      outputs: { evidence: savedText.trim() }, fallback: "Изолированная проверка.",
    };
    const shouldBreak = target.scenario === "persistent" && number <= 2 ||
      ["temporary", "baseline", "saved-stage", "mcp-in-flight", "missing-chat", "active-turn"].includes(target.scenario) && number === 1;
    if (shouldBreak) {
      const result = { content: [] };
      if (target.scenario === "saved-stage") {
        const persisted = expertStage(target.id, stageResult);
        result.content.push(...persisted.content);
        record("stage-saved", { text: persisted.content[0].text });
      }
      if (target.scenario === "mcp-in-flight") await startPendingStageWrite(stageResult);
      const tail = "a".repeat(3000);
      result.content.push({ type: "text", text: tail });
      const complete = JSON.stringify({
        method: "item/completed", params: {
          threadId, turnId, item: { ...stage, result },
        },
      });
      const frame = complete.slice(0, target.scenario === "saved-stage" ? complete.indexOf(tail) + 20 : 2711);
      assert.throws(() => JSON.parse(frame), /Unterminated string in JSON/);
      record("malformed", { bytes: Buffer.byteLength(frame) });
      process.stdout.write(frame + "\n");
      return;
    }

    const result = expertStage(target.id, stageResult);
    record("completed-item", { text: result.content[0].text });
    send({ method: "item/completed", params: {
      threadId, turnId, item: { ...stage, status: "completed", result },
    } });
    finishTurn(turnId);
  }

  async function reply(line) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    let result = {};
    switch (method) {
      case "command/exec": {
        cwd = params.cwd;
        // The fixture exercises provider stdout. The MCP runner permission probe is simulated.
        assert.match(params.command[3], /^\.taskboard-access-/);
        record(method);
        result = { exitCode: 0, stdout: "taskboard-write-probe ok\n", stderr: "" };
        break;
      }
      case "thread/start":
      case "thread/resume": {
        cwd = params.cwd;
        assert.ok(readTrace().filter(event => event.method === "turn/start" && event.cwd === cwd)
          .every(event => !providerRunning(event.pid)), "Previous provider exited before opening the same thread");
        const prefix = createHash("sha256").update(cwd).digest("hex").slice(0, 12);
        threadId = params.threadId ?? "81234567-1234-5678-1234-" + prefix;
        record(method);
        if (method === "thread/resume" && target.scenario === "missing-chat") {
          send({ id, error: { code: -32602, message: "no rollout found for thread id " + threadId } });
          return;
        }
        const status = method === "thread/resume" && target.scenario === "active-turn" ? "active" : "idle";
        result = {
          thread: { id: threadId, status: { type: status } },
          activePermissionProfile: { id: params.permissions }, approvalPolicy: params.approvalPolicy,
          approvalsReviewer: params.approvalsReviewer,
        };
        break;
      }
      case "config/read":
        result = { config: { mcp_servers: { ai_taskboard: { url: "http://127.0.0.1/mcp" } } } };
        break;
      case "mcpServerStatus/list": {
        result = { data: [{ name: "ai_taskboard", tools: advertisedTools() }] };
        break;
      }
      case "model/list":
        result = { data: [], nextCursor: null };
        break;
      case "thread/read":
        result = { thread: { id: threadId, status: { type: "idle" }, turns: [] } };
        break;
      case "thread/turns/list":
      case "thread/items/list":
        result = { data: [], nextCursor: null };
        break;
      case "turn/start":
        await runTurn(id, params);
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

mkdirSync(project);
mkdirSync(profile);
writeFileSync(join(profile, "appearance.json"), JSON.stringify({ language: "ru" }));
const git = (...args) => execFileSync("git", ["-C", project, ...args], { windowsHide: true });
git("init", "-b", "main");
git("config", "user.name", "Taskboard");
git("config", "user.email", "taskboard@example.invalid");
git("commit", "--allow-empty", "-m", "Initial commit");
cli("init");
cli("settings", null, { reviewMode: "human", autoMode: false, taskLimits: { executor: 1, reviewer: 1 } });
function createFixture(scenario) {
  const titles = {
    baseline: "Исходная ошибка разбора JSON",
    valid: "Корректное сообщение Codex",
    temporary: "Однократное повреждение сообщения Codex",
    persistent: "Повторное повреждение сообщения Codex",
    "saved-stage": "Ответ о сохранённом этапе потерян",
    "mcp-in-flight": "Ответ потерян во время сохранения этапа",
    "missing-chat": "Сохранённый чат недоступен",
    "active-turn": "Предыдущий ход ещё активен",
  };
  const draft = plannedDraft({
    title: titles[scenario], description: "Проверить повреждение JSON на изолированной доске.",
    criteria: ["Рабочая папка и сохранённый этап остаются доступны."],
  });
  const stage = ["saved-stage", "mcp-in-flight"].includes(scenario) ? "visual-check" : "verify";
  draft.expertTeam.work.stages = [
    { key: stage, expertId: "desktop-qa", title: "Проверка", criteria: ["Правка сохранена."], outputs: ["evidence"] },
  ];
  const { id } = cli("create", null, draft);
  confirmFixtureDraft(project, id);
  cli("approve", id);
  return { id, scenario, stage, cwd: join(realpathSync(project), ".worktrees", id) };
}
const target = createFixture(scenario);
writeFileSync(fixtureFile, JSON.stringify({ target, savedText, completedFixture }));
writeFileSync(providerFile, "(" + provider.toString() + ")();\n");

process.env.TEMP = scratch;
process.env.TMP = scratch;
app.setPath("appData", scratch);
app.setPath("userData", profile);
app.disableHardwareAcceleration();
app.requestSingleInstanceLock = () => true;
globalThis.jsonRecoveryClient = {
  path: node, args: [providerFile, trace, fixtureFile, cliPath, project], windowsSandbox: "mxc",
};
const overrides = new Map();

function instrument(name, transform = text => text) {
  const source = new URL("../src/desktop/" + name + ".ts", import.meta.url);
  const input = initial ? hostGit("show", baseline + ":src/desktop/" + name + ".ts") : readFileSync(source, "utf8");
  const code = transform(input.replaceAll("\r\n", "\n"))
    .replaceAll("import.meta.url", JSON.stringify(source.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => {
      return "from " + JSON.stringify(overrides.get(path) ?? new URL(path, source).href);
    });
  const output = join(project, name + ".mjs");
  writeFileSync(output, require("esbuild").transformSync(code, { loader: "ts", format: "esm" }).code);
  overrides.set("./" + name + ".ts", pathToFileURL(output).href);
  return output;
}

if (initial) {
  instrument("codex-rpc");
  instrument("codex-run");
}
if (scenario === "mcp-in-flight") {
  const mark = name => {
    const path = stageMarker(name);
    if (!existsSync(path)) writeFileSync(path, "");
  };
  globalThis.jsonRecoveryMark = mark;
  globalThis.jsonRecoveryWriteGate = async () => {
    mark("write-entered");
    await until(() => existsSync(stageMarker("write-release")), "permission to save the held stage");
  };
  instrument("expert-tools", code => {
    const write = "      const updated = await callCli<";
    const published = "      if (!updated.ok) return updated;";
    assert.ok(code.includes(write) && code.includes(published));
    return code
      .replace(write, '      if (input.state === "done") await globalThis.jsonRecoveryWriteGate();\n' + write)
      .replace(published, published + '\n      if (input.state === "done") globalThis.jsonRecoveryMark("write-saved");');
  });
  instrument("board-mcp", code => {
    const declaration = "export async function openBoardMcp(";
    assert.ok(code.includes(declaration));
    return code.replace(declaration, "async function openFixtureBoardMcp(") + `
export async function openBoardMcp(...args: Parameters<typeof openFixtureBoardMcp>) {
  const mcp = await openFixtureBoardMcp(...args);
  return { ...mcp, async close() {
    globalThis.jsonRecoveryMark("close-entered");
    await mcp.close();
    globalThis.jsonRecoveryMark("close-returned");
  } };
}
`;
  });
  instrument("codex-run");
}
const entry = instrument("main", code => code
  .replace("codexStatus, configuredCodex,", "codexStatus,")
  .replace("providerLimitSource, readCodexLimits,", "providerLimitSource,")
  .concat(`
const configuredCodex = async () => globalThis.jsonRecoveryClient;
const readCodexLimits = async () => ({ provider: "Codex", state: "unknown", windows: [] });`));
process.argv.push("--project", project);
require(entry);

function records() {
  if (!existsSync(trace)) return [];
  return readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

async function until(read, description) {
  const deadline = Date.now() + 170_000;
  while (Date.now() < deadline) {
    const failed = records().find(event => event.method === "fixture-error");
    assert.equal(failed, undefined, JSON.stringify(failed));
    const value = await read();
    if (value) return value;
    await wait(350);
  }
  throw new Error("Timed out: " + description + "\n" +
    JSON.stringify(records().map(({ method, cwd, number, pid, temp }) => ({
      method, cwd, number, pid, stillRunning: providerRunning(pid), tempExists: temp && existsSync(temp),
    }))));
}

const frame = window => window.webContents.executeJavaScript("window.taskboard?.bootstrap()");
const launch = (window, id) => window.webContents.executeJavaScript(
  "window.taskboard.launchTask(" + JSON.stringify(id) + ")",
);

function providerRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}

async function released() {
  await until(() => records().every(event => !providerRunning(event.pid)), "App Server processes closed");
  await until(() => !runtimeEntries(project).some(event => ["provider", "slot"].includes(event.kind)), "executor slots released");
  const probes = records().filter(event => event.method === "command/exec");
  assert.ok(probes.length > 0, "write probes used task-owned temporary directories");
  assert.ok(probes.every(probe => probe.temp && !existsSync(probe.temp)), "per-run temporary directories removed");
}

async function cardState(window, target, status, reason) {
  let observed;
  const path = join(project, ".tasks", "tasks", target.id + ".json");
  await until(() => {
    const current = JSON.parse(readFileSync(path, "utf8"));
    observed = { status: current.status, blocked: current.blocked };
    return current.status === status && (!reason || current.blocked?.reason === reason);
  }, target.scenario + " status " + status).catch(error => {
    throw new Error(error.message + "\nObserved: " + JSON.stringify(observed), { cause: error });
  });
  const current = await window.webContents.executeJavaScript(`window.taskboard.command("show", ${JSON.stringify(target.id)})`);
  assert.equal(current.ok, true, JSON.stringify(current));
  assert.equal(current.data.status, status);
  return current.data;
}

function checkRuns(target, number, damaged, resumes = number - 1) {
  const events = records().filter(event => event.cwd === target.cwd);
  const starts = events.filter(event => event.method === "turn/start");
  assert.equal(starts.length, number);
  assert.ok(starts.every(event => event.threadId === starts[0].threadId && event.previousExited));
  assert.equal(events.filter(event => event.method === "thread/start").length, 1);
  const resumed = events.filter(event => event.method === "thread/resume");
  assert.equal(resumed.length, resumes);
  assert.ok(resumed.every(event => event.threadId === starts[0].threadId));
  const frames = events.filter(event => event.method === "malformed");
  assert.equal(frames.length, damaged);
  if (target.scenario !== "saved-stage") {
    assert.deepEqual(frames.map(event => event.bytes), Array(damaged).fill(2711));
  }
  assert.equal(events.filter(event => event.method === "write").length, 1);
  assert.equal(readFileSync(join(target.cwd, "saved-change.txt"), "utf8"), savedText);
  return events;
}

function verifyResult(target, number, damaged) {
  const events = checkRuns(target, number, damaged);
  const task = cli("show", target.id);
  assert.equal(task.history.filter(item => item.action === "block" && item.text === completedFixture).length, 1);
  const stages = task.history.map(item => item.expertStageRun)
    .filter(run => run?.phase === "work" && run.key === target.stage);
  assert.deepEqual(stages.map(run => run.state), ["running", "done"]);
  assert.equal(stages[1].outputs.evidence, savedText.trim());
  const tools = task.history.flatMap(item => item.run ?? [])
    .filter(item => item.id === "fixture-stage" && item.status === "completed");
  if (target.scenario === "mcp-in-flight") {
    assert.equal(tools.length, 0, "The interrupted HTTP reply was not delivered");
    assert.equal(events.filter(event => event.method === "stage-reconciled").length, 1);
    assert.ok(existsSync(stageMarker("write-saved")));
    assert.ok(existsSync(stageMarker("close-returned")));
    return;
  }
  if (target.scenario === "saved-stage") {
    assert.equal(tools.length, 0, "The interrupted MCP reply was not delivered");
    const saved = events.find(event => event.method === "stage-saved");
    const malformed = events.find(event => event.method === "malformed");
    assert.ok(saved && malformed && events.indexOf(saved) < events.indexOf(malformed));
    assert.equal(JSON.parse(saved.text).data.run.outputs.evidence, savedText.trim());
    assert.equal(events.find(event => event.method === "stage-reconciled")?.errorCode, "EXPERT_STAGE_COMPLETE");
    return;
  }
  assert.equal(tools.length, 1);
  const before = events.find(event => event.method === "completed-item").text;
  assert.equal(JSON.parse(tools[0].text).result.content[0].text, before);
  assert.equal(JSON.parse(before).data.run.outputs.evidence, savedText.trim());
}

async function visibleBlocker(window, target) {
  await window.webContents.executeJavaScript("showTask(" + JSON.stringify(target.id) + ")");
  const viewport = await until(() => window.webContents.executeJavaScript(`(() => {
    const blocker = document.querySelector("#sheet[open] .task-blocker");
    const retry = document.querySelector("#sheet[open] #task-launch");
    if (!blocker?.checkVisibility() || !retry?.checkVisibility() || retry.disabled) return null;
    return { text: blocker.innerText, action: retry.textContent.trim(), width: innerWidth, height: innerHeight };
  })()`), "diagnosis and retry on the card");
  assert.match(viewport.text, /повреждённое сообщение JSON/);
  assert.match(viewport.text, /Проверьте в журнале и рабочей копии/);
  assert.equal(viewport.action, "Повторить запуск");
  return viewport;
}

async function clickRetry(window) {
  await window.webContents.executeJavaScript('document.querySelector("#sheet[open] #task-launch").click()');
}

async function screenshot(window, target) {
  window.setContentSize(1280, 1000);
  window.webContents.setZoomFactor(0.8);
  const viewport = await visibleBlocker(window, target);
  await until(() => window.webContents.executeJavaScript(`(() => {
    const elements = [
      document.querySelector("#sheet[open] .task-blocker"),
      document.querySelector("#sheet[open] #task-launch"),
    ];
    return elements.every(element => {
      if (!element) return false;
      const { top, bottom, left, width } = element.getBoundingClientRect();
      return top >= 0 && bottom <= innerHeight &&
        element.contains(document.elementFromPoint(left + width / 2, (top + bottom) / 2));
    });
  })()`), "reason and retry button fit in the captured viewport");
  await window.webContents.capturePage();
  await wait(150);
  const image = await window.webContents.capturePage();
  const png = image.toPNG();
  assert.ok(png.length < 4 * 1024 * 1024);
  const path = join(artifacts, "T-0410-blocked.png");
  writeFileSync(path, png);
  const reopened = nativeImage.createFromPath(path);
  assert.equal(reopened.isEmpty(), false);
  assert.deepEqual(reopened.getSize(), image.getSize());
  return { ...viewport, pixels: reopened.getSize() };
}

function sourceSnapshot() {
  const revision = hostGit("rev-parse", "HEAD");
  const tree = hostGit("rev-parse", "HEAD^{tree}");
  const changed = hostGit("diff", "--name-only", baseline, revision).split(/\r?\n/);
  const paths = new Set([
    "scripts/check-codex-json-recovery.mjs", "scripts/electron-check.mjs", "src/desktop/main.ts",
    "src/desktop/codex-rpc.ts", "src/desktop/codex-run.ts", "src/desktop/board-runtime.ts",
    "src/desktop/board-mcp.ts", "src/desktop/expert-tools.ts",
    "src/desktop/renderer.js", "src/desktop/locales/en.json", "src/desktop/locales/ru.json", "tests/codex-run.test.ts",
    "docs/explanation/architecture.md", "docs/reference/agents.md", ...changed,
  ]);
  const hashes = [...paths].filter(Boolean).sort().map(path => {
    const blob = hostGit("rev-parse", revision + ":" + path);
    assert.equal(hostGit("hash-object", "--path=" + path, path), blob, path + " matches the checked-out source");
    const bytes = execFileSync("git", ["cat-file", "blob", blob], { cwd: sourceRoot, windowsHide: true });
    return createHash("sha256").update(bytes).digest("hex") + "  " + path;
  });
  return { revision, tree, hashes };
}

async function verifyPendingWrite() {
  try {
    await until(() => existsSync(stageMarker("close-entered")), "MCP close after the malformed stdout frame");
    assert.ok(existsSync(stageMarker("write-entered")));
    const original = records().find(event => event.method === "turn/start");
    assert.ok(original && !providerRunning(original.pid), "The disconnected provider has exited");
    assert.ok(records().some(event => event.method === "malformed"));
    const card = JSON.parse(readFileSync(join(project, ".tasks", "tasks", target.id + ".json"), "utf8"));
    const runs = card.history.map(event => event.expertStageRun)
      .filter(run => run?.phase === "work" && run.key === target.stage);
    assert.deepEqual(runs.map(run => run.state), ["running"], "The accepted HTTP mutation has not been written yet");
    // Close is already in progress. Its result and the new launch must wait for this accepted write.
    await wait(750);
    assert.equal(existsSync(stageMarker("write-saved")), false);
    assert.equal(existsSync(stageMarker("close-returned")), false, "MCP close returned while an accepted write was gated");
    assert.equal(records().filter(event => event.method === "turn/start").length, 1);
  } finally {
    writeFileSync(stageMarker("write-release"), "");
  }
}

void app.whenReady().then(async () => {
  const window = await until(async () => {
    const [current] = BrowserWindow.getAllWindows();
    return current && (await frame(current))?.board && current;
  }, "board window");
  window.setContentSize(1280, 800);
  window.webContents.setZoomFactor(1);
  window.webContents.setBackgroundThrottling(false);
  assert.equal(app.commandLine.hasSwitch("no-sandbox"), false);
  const sources = sourceSnapshot();
  const started = await launch(window, target.id);
  assert.equal(started.ok, true, JSON.stringify(started));
  const outcome = { scenario };
  if (initial) {
    const blocked = await cardState(window, target, "blocked");
    assert.equal(blocked.blocked.reason, oldFailure);
    await released();
    const events = checkRuns(target, 1, 1);
    outcome.baseline = {
      base: baseline, reason: blocked.blocked.reason,
      method: "item/completed", bytes: events.find(event => event.method === "malformed").bytes,
    };
  } else if (scenario === "missing-chat" || scenario === "active-turn") {
    const blocked = await cardState(window, target, "blocked");
    const diagnostic = scenario === "missing-chat" ? /no rollout found/ : /previous Codex turn is still active/i;
    assert.match(blocked.blocked.reason, diagnostic);
    assert.equal(blocked.blocked.retryExecutor, true);
    await released();
    const events = checkRuns(target, 1, 1, 1);
    assert.equal(blocked.codexThreadId, events.find(event => event.method === "turn/start").threadId);
    const stages = cli("show", target.id).expertStageStatus.work;
    assert.equal(stages.find(step => step.key === target.stage).state, "running");
    await visibleBlocker(window, target);
    if (scenario === "active-turn") {
      await clickRetry(window);
      await until(() => records().filter(event => event.method === "thread/resume").length === 2,
        "manual attempt opens the same chat");
      await released();
      const afterManual = await cardState(window, target, "blocked");
      assert.match(afterManual.blocked.reason, diagnostic);
      assert.equal(afterManual.blocked.retryExecutor, true);
      checkRuns(target, 1, 1, 2);
    }
  } else if (scenario === "persistent") {
    const blocked = await cardState(window, target, "blocked");
    assert.match(blocked.blocked.reason, /App Server stdout.*2711 bytes/);
    await released();
    checkRuns(target, 2, 2);
    outcome.viewport = await screenshot(window, target);
    await clickRetry(window);
    await cardState(window, target, "blocked", completedFixture);
    await released();
    verifyResult(target, 3, 2);
  } else {
    if (scenario === "mcp-in-flight") await verifyPendingWrite();
    await cardState(window, target, "blocked", completedFixture);
    await released();
    verifyResult(target, scenario === "valid" ? 1 : 2, scenario === "valid" ? 0 : 1);
  }
  assert.equal(hostGit("status", "--porcelain"), "", "The verification left the clean checkout unchanged");
  writeFileSync(resultPath(scenario), JSON.stringify({ ...outcome, sources }));
  console.log("PASS:", scenario, outcome);
  if (!selected && scenario === scenarios.at(-1)) writeReport(sources);
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});

function writeReport(sources) {
  const confirmed = Object.fromEntries(scenarios.map(name => {
    const result = JSON.parse(readFileSync(resultPath(name), "utf8"));
    assert.deepEqual(result.sources, sources, "Each case used the same snapshot");
    return [name, result];
  }));
  const { baseline: before } = confirmed.baseline;
  const { viewport } = confirmed.persistent;
  const version = execFileSync(node, ["--version"], { encoding: "utf8", windowsHide: true }).trim();
  writeFileSync(join(artifacts, "T-0410-reproduction.txt"), [
      "Восстановление после повреждения JSON в stdout Codex App Server — Windows Electron",
      "",
      "Команда: node scripts/check-codex-json-recovery.mjs --artifacts .tasks/qa",
      "Windows " + process.getSystemVersion() + ", Electron " + process.versions.electron +
        ", Chromium " + process.versions.chrome + ", Node Electron " + process.versions.node + ", Node CLI " + version,
      "",
      "База " + before.base + ". В stdout тестового App Server оборвано сообщение " + before.method +
        " внутри ASCII-строки. Получатель получил " + before.bytes + " байт до перевода строки.",
      "На исходных main, codex-run и codex-rpc из Git изолированная доска заблокировала карточку: " + before.reason,
      "Корректное сообщение: текст результата в синтетическом MCP-ответе совпал посимвольно с сохранённым item/completed, включая кириллицу, кавычки, обратную косую черту и эмодзи.",
      "Однократный сбой: два хода, один чат и та же рабочая папка, сохранённый этап продолжен. Первый PID завершился до второго turn/start. Правка и результат этапа записаны по одному разу.",
      "Провайдер не нашёл сохранённый чат или сообщил об активном ходе: доска сохранила чат и этап, показала повтор и остановилась перед новым turn/start. Ручная попытка при всё ещё активном ходе также остановилась.",
      "Постоянный сбой: ровно два автоматических запуска, затем блокировка. На карточке видны причина, инструкция и действие «" + viewport.action + "».",
      "Ручное нажатие запустило третий ход в том же чате. Правка, запуск и результат этапа проверки записаны по одному разу.",
      "Ответ после сохранения visual-check/done: первый ход записал правку и результат, повреждённый item/completed не доставлен. Второй ход прочитал done с исходными данными; изменение результата получило EXPERT_STAGE_COMPLETE. В истории одна правка и один done.",
      "HTTP expert_stage/done в процессе записи: стенд задержал принятый вызов перед CLI. После повреждения stdout первый PID завершился, close ждал, второго turn/start не было. После снятия задержки запись завершилась. Возобновлённый ход прочитал done с исходными данными. Сохранены одна правка и один done.",
      "Окончание каждого сценария: процессы App Server, слоты и временные папки запуска освобождены.",
      "Окно " + viewport.width + "×" + viewport.height + " CSS, снимок " + viewport.pixels.width + "×" + viewport.pixels.height + " PNG.",
      "Windows: пройдено с синтетическим провайдером и отдельным профилем. Проба записи имитирована, запись в ту же рабочую папку проверена. Linux/macOS, установщики и исходный провайдер не запускались.",
      "Воспроизведение подтверждает границу синтетического отказа.",
      "",
      "Git HEAD проверенного снимка — " + sources.revision + ", дерево " + sources.tree + ".",
      "SHA-256 сырых байтов содержимого Git blob (git cat-file blob, без преобразования окончаний строк):",
      ...sources.hashes, "",
  ].join("\n"));
}
