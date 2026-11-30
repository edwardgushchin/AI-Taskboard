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
const { scratch, artifacts } = electronCheck(import.meta.url, "codex-json-recovery", 780_000, [
  ["--baseline"], ["--patched"],
]);
const { app, BrowserWindow, nativeImage } = await import("electron");
const initial = process.argv.includes("--baseline");
const require = createRequire(import.meta.url);
const node = process.env.TASKBOARD_CHECK_NODE;
const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = join(sourceRoot, "src", "cli", "main.ts");
const project = join(scratch, initial ? "board-before" : "board-after");
const profile = join(scratch, initial ? "profile-before" : "profile-after");
const providerFile = join(scratch, "json-provider.cjs");
const trace = join(project, "provider-trace.jsonl");
const fixtureFile = join(project, "fixtures.json");
const baselineResult = join(scratch, "baseline-result.txt");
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
  const [trace, fixtureFile, cliPath, project, ...flags] = process.argv.slice(2);
  const { cases, savedText, completedFixture } = JSON.parse(readFileSync(fixtureFile, "utf8"));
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

  function cli(command, id, input) {
    const args = [cliPath, "--project", project, "--json", command, id, "--stdin"];
    const result = spawnSync(process.execPath, args, {
      input: JSON.stringify(input), encoding: "utf8", windowsHide: true, timeout: 15_000,
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.ok, true, result.stdout);
    return reply.data;
  }

  async function mcp(method, params) {
    const config = flags.find(value => value.startsWith("mcp_servers.ai_taskboard="));
    const url = config.match(/http[^"]+/)[0];
    const reply = await fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(reply.status, 200);
    return (await reply.json()).result;
  }

  function expertStage(card, input) {
    const data = cli("expert-stage", card, { key: "verify", phase: "work", actor: "agent", threadId, ...input });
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

  function runTurn(id, params) {
    const testCase = cases.find(entry => entry.cwd === cwd);
    assert.ok(testCase, "The provider receives the assigned worktree");
    const previous = readTrace().filter(event => event.method === "turn/start" && event.cwd === cwd);
    assert.ok(previous.every(event => !providerRunning(event.pid)), "Previous provider exited before turn/start");
    const number = previous.length + 1;
    const turnId = "turn-" + number;
    const stage = { type: "mcpToolCall", id: "fixture-stage", server: "ai_taskboard", tool: "expert_stage" };
    const file = join(cwd, "saved-change.txt");
    record("turn/start", { number, previousExited: true });
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });

    const saved = cli("show", testCase.id, { launchDetails: true });
    const steps = saved.expertStageStatus.work;
    if (number === 1) {
      assert.ok(!existsSync(file));
      writeFileSync(file, savedText, { flag: "wx" });
      record("write");
      expertStage(testCase.id, { revision: saved.revision, state: "running" });
    } else {
      assert.equal(threadId, previous[0].threadId);
      assert.equal(readFileSync(file, "utf8"), savedText);
      assert.equal(steps.find(step => step.key === "verify").state, "running");
      assert.match(params.input[0].text, /При продолжении сверяй сохранённый этап/);
    }

    send({ method: "item/started", params: { threadId, turnId, item: { ...stage, status: "inProgress" } } });
    const shouldBreak = testCase.scenario === "persistent" && number <= 2 ||
      ["temporary", "baseline", "missing-chat", "active-turn"].includes(testCase.scenario) && number === 1;
    if (shouldBreak) {
      const complete = JSON.stringify({
        method: "item/completed", params: {
          threadId, turnId, item: { ...stage, result: { content: [{ type: "text", text: "a".repeat(3000) }] } },
        },
      });
      const frame = complete.slice(0, 2711);
      assert.equal(Buffer.byteLength(frame), 2711);
      assert.throws(() => JSON.parse(frame), /Unterminated string in JSON at position 2711/);
      record("malformed", { bytes: Buffer.byteLength(frame) });
      process.stdout.write(frame + "\n");
      return;
    }

    const current = cli("show", testCase.id, { launchDetails: true });
    const result = expertStage(testCase.id, {
      revision: current.revision, state: "done", result: "Проверка выполнена.",
      outputs: { evidence: savedText.trim() }, fallback: "Изолированная проверка.",
    });
    record("completed-item", { text: result.content[0].text });
    send({ method: "item/completed", params: {
      threadId, turnId, item: { ...stage, status: "completed", result },
    } });
    // The test has no deliverable to submit. Stop the card once the stage result is saved.
    cli("block", testCase.id, {
      reason: completedFixture, condition: "Завершить работу стенда.",
    });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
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
        const scenario = cases.find(entry => entry.cwd === cwd)?.scenario;
        if (method === "thread/resume" && scenario === "missing-chat") {
          send({ id, error: { code: -32602, message: "no rollout found for thread id " + threadId } });
          return;
        }
        const status = method === "thread/resume" && scenario === "active-turn" ? "active" : "idle";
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
        const { tools } = await mcp("tools/list");
        result = { data: [{ name: "ai_taskboard", tools: Object.fromEntries(tools.map(tool => [tool.name, tool])) }] };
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
        runTurn(id, params);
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
const scenarios = initial ? ["baseline"] : ["temporary", "persistent", "valid", "missing-chat", "active-turn"];
const cases = scenarios.map(scenario => {
  const titles = {
    baseline: "Исходная ошибка разбора JSON",
    valid: "Корректное сообщение Codex",
    temporary: "Однократное повреждение сообщения Codex",
    persistent: "Повторное повреждение сообщения Codex",
    "missing-chat": "Сохранённый чат недоступен",
    "active-turn": "Предыдущий ход ещё активен",
  };
  const draft = plannedDraft({
    title: titles[scenario], description: "Проверить повреждение JSON на изолированной доске.",
    criteria: ["Рабочая папка и сохранённый этап остаются доступны."],
  });
  draft.expertTeam.work.stages = [
    { key: "verify", expertId: "desktop-qa", title: "Проверка", criteria: ["Правка сохранена."], outputs: ["evidence"] },
  ];
  const { id } = cli("create", null, draft);
  confirmFixtureDraft(project, id);
  cli("approve", id);
  return { id, scenario, cwd: join(realpathSync(project), ".worktrees", id) };
});
writeFileSync(fixtureFile, JSON.stringify({ cases, savedText, completedFixture }));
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
  const output = join(scratch, (initial ? "before-" : "after-") + name + ".mjs");
  writeFileSync(output, require("esbuild").transformSync(code, { loader: "ts", format: "esm" }).code);
  overrides.set("./" + name + ".ts", pathToFileURL(output).href);
  return output;
}

if (initial) {
  instrument("codex-rpc");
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
  assert.deepEqual(events.filter(event => event.method === "malformed").map(event => event.bytes), Array(damaged).fill(2711));
  assert.equal(events.filter(event => event.method === "write").length, 1);
  assert.equal(readFileSync(join(target.cwd, "saved-change.txt"), "utf8"), savedText);
  return events;
}

function verifyResult(target, number, damaged) {
  const events = checkRuns(target, number, damaged);
  const task = cli("show", target.id);
  assert.equal(task.history.filter(item => item.action === "block" && item.text === completedFixture).length, 1);
  const stages = task.history.filter(item => item.expertStageRun?.phase === "work");
  assert.equal(stages.filter(item => item.expertStageRun.key === "verify" && item.expertStageRun.state === "running").length, 1);
  assert.equal(stages.filter(item => item.expertStageRun.key === "verify" && item.expertStageRun.state === "done").length, 1);
  const tools = task.history.flatMap(item => item.run ?? [])
    .filter(item => item.id === "fixture-stage" && item.status === "completed");
  assert.equal(tools.length, 1);
  const before = events.find(event => event.method === "completed-item").text;
  assert.equal(JSON.parse(tools[0].text).result.content[0].text, before);
  assert.equal(JSON.parse(before).data.run.outputs.evidence, savedText.trim());
}

async function visibleBlocker(window, target) {
  await window.webContents.executeJavaScript("showTask(" + JSON.stringify(target.id) + ")");
  const viewport = await until(() => window.webContents.executeJavaScript(`(() => {
    const blocker = document.querySelector(".task-blocker");
    const retry = [...document.querySelectorAll("button")].find(button =>
      button.textContent.trim() === "Повторить запуск" && button.checkVisibility());
    if (!blocker?.checkVisibility() || !retry || retry.disabled) return null;
    return { text: blocker.innerText, action: retry.textContent.trim(), width: innerWidth, height: innerHeight };
  })()`), "diagnosis and retry on the card");
  assert.match(viewport.text, /повреждённое сообщение JSON/);
  assert.match(viewport.text, /Проверьте в журнале и рабочей копии/);
  return viewport;
}

async function clickRetry(window) {
  await window.webContents.executeJavaScript(`[...document.querySelectorAll("button")].find(button =>
    button.textContent.trim() === "Повторить запуск" && button.checkVisibility()).click()`);
}

async function screenshot(window, target) {
  const viewport = await visibleBlocker(window, target);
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
  const changed = hostGit("diff", "--name-only", "HEAD").split(/\r?\n/);
  const untracked = hostGit("ls-files", "--others", "--exclude-standard").split(/\r?\n/);
  const paths = new Set([
    "scripts/check-codex-json-recovery.mjs", "scripts/electron-check.mjs", "src/desktop/main.ts",
    "src/desktop/codex-rpc.ts", "src/desktop/codex-run.ts", "src/desktop/board-runtime.ts",
    "src/desktop/renderer.js", "src/desktop/locales/en.json", "src/desktop/locales/ru.json", "tests/codex-run.test.ts",
    "docs/explanation/architecture.md", "docs/reference/agents.md", ...changed, ...untracked,
  ]);
  return [...paths].filter(path => path && existsSync(join(sourceRoot, path))).sort().map(path => {
    const sha = createHash("sha256").update(readFileSync(join(sourceRoot, path))).digest("hex");
    return sha + "  " + path;
  });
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
  const hashes = sourceSnapshot();
  if (initial) {
    const [target] = cases;
    const started = await launch(window, target.id);
    assert.equal(started.ok, true, JSON.stringify(started));
    const blocked = await cardState(window, target, "blocked");
    assert.equal(blocked.blocked.reason, oldFailure);
    await released();
    const events = checkRuns(target, 1, 1);
    const result = {
      base: baseline, reason: blocked.blocked.reason,
      method: "item/completed", bytes: events.find(event => event.method === "malformed").bytes,
    };
    writeFileSync(baselineResult, JSON.stringify(result));
    console.log("PASS baseline:", result);
    app.exit(0);
    return;
  }
  let viewport;
  for (const target of cases) {
    const started = await launch(window, target.id);
    assert.equal(started.ok, true, JSON.stringify(started));
    if (["missing-chat", "active-turn"].includes(target.scenario)) {
      const blocked = await cardState(window, target, "blocked");
      const diagnostic = target.scenario === "missing-chat" ? /no rollout found/ : /previous Codex turn is still active/i;
      assert.match(blocked.blocked.reason, diagnostic);
      assert.equal(blocked.blocked.retryExecutor, true);
      await released();
      const events = checkRuns(target, 1, 1, 1);
      assert.equal(blocked.codexThreadId, events.find(event => event.method === "turn/start").threadId);
      const stages = cli("show", target.id).expertStageStatus.work;
      assert.equal(stages.find(step => step.key === "verify").state, "running");
      await visibleBlocker(window, target);
      if (target.scenario === "active-turn") {
        await clickRetry(window);
        await until(() => records().filter(event => event.cwd === target.cwd && event.method === "thread/resume").length === 2,
          "manual attempt opens the same chat");
        await released();
        const afterManual = await cardState(window, target, "blocked");
        assert.match(afterManual.blocked.reason, diagnostic);
        assert.equal(afterManual.blocked.retryExecutor, true);
        checkRuns(target, 1, 1, 2);
      }
      console.log("PASS:", target.scenario);
      continue;
    }
    if (target.scenario !== "persistent") {
      await cardState(window, target, "blocked", completedFixture);
      await released();
      const temporary = target.scenario === "temporary";
      verifyResult(target, temporary ? 2 : 1, temporary ? 1 : 0);
      console.log("PASS:", target.scenario);
      continue;
    }
    const blocked = await cardState(window, target, "blocked");
    assert.match(blocked.blocked.reason, /App Server stdout.*2711 bytes/);
    await released();
    checkRuns(target, 2, 2);
    viewport = await screenshot(window, target);
    await clickRetry(window);
    await cardState(window, target, "blocked", completedFixture);
    await released();
    verifyResult(target, 3, 2);
    console.log("PASS:", target.scenario, viewport);
  }
  assert.deepEqual(sourceSnapshot(), hashes, "Sources stayed unchanged during the run");
  const before = JSON.parse(readFileSync(baselineResult, "utf8"));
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
      "Окончание каждого сценария: процессы App Server, слоты и временные папки запуска освобождены.",
      "Окно " + viewport.width + "×" + viewport.height + " CSS, снимок " + viewport.pixels.width + "×" + viewport.pixels.height + " PNG.",
      "Windows: пройдено с синтетическим провайдером и отдельным профилем. Проба записи имитирована, запись в ту же рабочую папку проверена. Linux/macOS, установщики и исходный провайдер не запускались.",
      "Воспроизведение подтверждает границу синтетического отказа.",
      "",
      "Git HEAD исправленного прогона — " + hostGit("rev-parse", "HEAD") + ". SHA-256 точных байтов рабочего дерева:",
      ...hashes, "",
  ].join("\n"));
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
