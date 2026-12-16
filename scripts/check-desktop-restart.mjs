import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { release, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";
import { keepCheckWindowsHidden } from "./electron-check.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const script = fileURLToPath(import.meta.url);
const baseline = "de933b63238f82a45f45e0babd84d4895648fbcd";
const manualStartupTimeout = 150_000;
const execute = promisify(execFile);
const read = path => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => writeFileSync(path, JSON.stringify(value));
const history = path => existsSync(path)
  ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
  : [];

async function until(label, probe, duration = 45_000) {
  const deadline = Date.now() + duration;
  while (Date.now() < deadline) {
    const found = await probe();
    if (found) return found;
    await delay(80);
  }
  throw new Error("Timed out: " + label);
}

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function portClosed(port) {
  return new Promise(resolve => {
    const socket = connect(port, "127.0.0.1");
    socket.setTimeout(1_000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", error => resolve(error.code === "ECONNREFUSED"));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function provider() {
  const { createInterface } = require("node:readline");
  const { appendFileSync, existsSync, readFileSync } = require("node:fs");
  const { randomUUID } = require("node:crypto");
  const { spawnSync } = require("node:child_process");
  const { basename, join } = require("node:path");
  const scratch = process.argv[2];
  const events = join(scratch, "provider.jsonl");
  let threadId;
  let instructions;
  let turnId;
  let cwd;
  const send = value => process.stdout.write(JSON.stringify(value) + "\n");
  const record = (event, details = {}) => {
    appendFileSync(events, JSON.stringify({ event, threadId, turnId, cwd, pid: process.pid, ...details }) + "\n");
  };
  function turns() {
    return readFileSync(events, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
      .filter(entry => entry.threadId === threadId);
  }
  const notify = (method, params) => send({ method, params: { threadId, turnId, ...params } });
  const config = process.argv.find(arg => arg.startsWith("mcp_servers.ai_taskboard=") || arg.startsWith("mcp_servers={ai_taskboard="));
  const url = config?.match(/http[^"]+/)?.[0];
  if (url) record("mcp", { port: Number(new URL(url).port) });
  const input = createInterface({ input: process.stdin });
  input.on("line", line => {
    void answer(line).catch(error => {
      record("error", { message: error.message });
      process.exitCode = 1;
      input.close();
    });
  });

  async function answer(line) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    record("request", { method });
    let result = {};
    if (method === "command/exec") {
      const [file, ...args] = params.command;
      const command = spawnSync(file, args, {
        cwd: params.cwd, env: { ...process.env, ...params.env }, encoding: "utf8", windowsHide: true,
      });
      result = { exitCode: command.status, stdout: command.stdout, stderr: command.stderr };
    } else if (method === "config/read") {
      result = { config: { mcp_servers: { ai_taskboard: {} } } };
    } else if (method === "mcpServerStatus/list") {
      const response = await fetch(url, {
        method: "POST", headers: { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const { tools } = (await response.json()).result;
      result = { data: [{ name: "ai_taskboard", tools: Object.fromEntries(tools.map(tool => [tool.name, tool])) }] };
    } else if (method === "thread/start" || method === "thread/resume") {
      instructions = params.developerInstructions;
      cwd = params.cwd;
      threadId = params.threadId ?? randomUUID();
      result = {
        thread: { id: threadId },
        model: "fixture",
        approvalPolicy: params.approvalPolicy,
        approvalsReviewer: params.approvalsReviewer,
        activePermissionProfile: { id: params.permissions },
      };
    } else if (method === "thread/read") {
      result = { thread: { id: params.threadId, status: { type: "idle" } } };
    } else if (method === "thread/goal/get") {
      result = { goal: null };
    } else if (method === "thread/items/list") {
      result = { data: [], nextCursor: null };
    } else if (method === "model/list") {
      result = { data: [{ id: "gpt-6.2-sol", model: "gpt-6.2-sol", isDefault: true,
        defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }], nextCursor: null };
    } else if (method === "thread/turns/list") {
      threadId = params.threadId;
      const events = turns();
      record("inspect");
      result = { data: events.filter(entry => entry.event === "start").reverse().map(entry => {
        const stopped = events.some(candidate => candidate.event === "confirmed" && candidate.turnId === entry.turnId);
        const late = existsSync(join(scratch, entry.turnId + "-terminal"));
        return {
          id: entry.turnId,
          status: stopped || late ? "interrupted" : "inProgress",
          completedAt: stopped || late ? Date.now() / 1000 : null,
          itemsView: "full",
          items: [{ type: "userMessage", clientId: entry.clientId }],
        };
      }) };
    } else if (method === "turn/start") {
      turnId = randomUUID();
      const context = params.additionalContext?.ai_taskboard_cli;
      const launch = context && JSON.parse(context.value.split("\n").at(-1));
      record("start", {
        clientId: params.clientUserMessageId, role: basename(cwd), launch,
        matches: launch && instructions.includes(JSON.stringify(launch)),
        project: params.input[0].text?.match(/^Корень доски: (.+)$/m)?.[1],
      });
      result = { turn: { id: turnId, status: "inProgress" } };
    } else if (method === "turn/interrupt") {
      assertTurn(params.turnId);
      record("interrupt");
      if (!existsSync(join(scratch, turnId + "-unconfirmed"))) {
        setTimeout(() => {
          record("confirmed");
          notify("turn/completed", { turn: { id: turnId, status: "interrupted", completedAt: Date.now() / 1000 } });
        }, 700);
      }
    }
    send({ id, result });
    if (method === "turn/start") {
      notify("turn/started", { turn: result.turn });
      notify("item/completed", { item: { id: randomUUID(), type: "agentMessage", phase: "commentary", text: "Fixture turn" } });
      const finish = setInterval(() => {
        if (!existsSync(join(scratch, turnId + "-finish"))) return;
        clearInterval(finish);
        const final = { summary: "Fixture review completed", findings: [], evidence: ["Fixture review"],
          needsHuman: true, verifyRisk: false, ownerQuestion: null };
        notify("item/completed", { item: { id: randomUUID(), type: "agentMessage", phase: "final_answer", text: JSON.stringify(final) } });
        notify("turn/completed", { turn: { id: turnId, status: "completed", completedAt: Date.now() / 1000 } });
      }, 100);
      finish.unref();
    }
  }

  function assertTurn(id) {
    if (id !== turnId) throw new Error("Interrupt referred to a different turn.");
  }
}

async function worker(scratch, variant) {
  const { app, BrowserWindow, dialog } = require("electron");
  const { transformSync } = require("esbuild");
  const profile = join(scratch, "profile");
  let sourceRoot = variant === "legacy" ? join(scratch, "legacy") : root;
  if (variant === "current" && process.env.TASKBOARD_CHECK_EXECUTOR_CLI) {
    sourceRoot = mkdtempSync(join(scratch, "source snapshot "));
    app.once("quit", () => rmSync(sourceRoot, { recursive: true, force: true, maxRetries: 3 }));
    cpSync(join(root, "src"), join(sourceRoot, "src"), { recursive: true });
    cpSync(join(root, "package.json"), join(sourceRoot, "package.json"));
  }
  const sourceUrl = pathToFileURL(join(sourceRoot, "src/desktop/main.ts"));
  app.setPath("userData", profile);
  app.setPath("appData", join(scratch, "app-data"));
  app.disableHardwareAcceleration();
  process.env.CODEX_HOME = join(scratch, "codex-home");
  const fixtureLog = join(scratch, "fixtures.jsonl");
  const trace = (event, data) => appendFileSync(fixtureLog, JSON.stringify({ event, data }) + "\n");
  console.error = (...items) => trace("error", items.map(item => item?.stack ?? String(item)));
  dialog.showMessageBox = async () => {
    appendFileSync(join(scratch, "dialogs"), "unexpected native dialog\n");
    return { response: 1 };
  };
  const writeBoot = () => appendFileSync(join(scratch, "boot.jsonl"), JSON.stringify({
    pid: process.pid, variant, electron: process.versions.electron, app: app.getVersion(),
  }) + "\n");
  writeBoot();
  let source = readFileSync(sourceUrl, "utf8");
  function instrument(anchor, replacement) {
    assert.ok(source.includes(anchor), "Missing QA anchor: " + anchor);
    source = source.replace(anchor, replacement);
  }
  if (variant === "legacy") {
    instrument("const window = new BrowserWindow({", "const window = new BrowserWindow({ show: false, focusable: false,");
  }
  keepCheckWindowsHidden();
  instrument("codexStatus, configuredCodex,", "codexStatus, configuredCodex as realConfiguredCodex,");
  if (variant === "legacy") {
    instrument("import { callCli, cliChild,", "import { callCli as realCallCli, cliChild as realCliChild,");
  } else {
    instrument("import { callCli, cliFailure }", "import { callCli as realCallCli, cliFailure }");
  }
  if (variant === "current") {
    instrument("await serveDesktopRestart(",
      "await globalThis.restartFixture.serve(serveDesktopRestart, ");
  }
  const entry = join(scratch, "worker-" + process.pid + ".mjs");
  const chatEntry = join(scratch, "worker-chat-" + process.pid + ".mjs");
  const chatUrl = new URL("./codex-chat.ts", sourceUrl);
  const chat = readFileSync(chatUrl, "utf8");
  assert.ok(chat.includes("configuredCodex, executorFullAccess"));
  const imports = (text, url) => text.replaceAll("import.meta.url", JSON.stringify(url.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, url).href));
  writeFileSync(chatEntry, transformSync(imports(chat.replace("configuredCodex, executorFullAccess", "executorFullAccess"), chatUrl) +
    "\nconst configuredCodex = globalThis.restartFixture.config;\n", { loader: "ts", format: "esm" }).code);
  instrument('from "./codex-chat.ts";', "from " + JSON.stringify(pathToFileURL(chatEntry).href) + ";");
  const watchBroker = variant === "legacy" ? "" : ", boardWatchProcess";
  const exportFixture = "\nglobalThis.restartFixture.state = { windowStates, launchTask, runBoardRequest, activeAgents, subscriptions" +
    watchBroker + " };";
  source = imports(source, sourceUrl);
  const hooks = `
const configuredCodex = globalThis.restartFixture.config;
const callCli = globalThis.restartFixture.callCli(realCallCli);
${variant === "legacy" ? "const cliChild = globalThis.restartFixture.cliChild(realCliChild);" : ""}
`;
  writeFileSync(entry, transformSync(hooks + source + exportFixture, { loader: "ts", format: "esm" }).code);
  const watchers = new Map();
  const handoff = process.argv.some(arg => arg.startsWith("--taskboard-restart-id="));
  globalThis.restartFixture = {
    state: undefined,
    async config() {
      const hold = join(scratch, "hold-manager-preparation");
      if (existsSync(hold)) {
        trace("manager-preparing", { pid: process.pid });
        await until("release manager preparation", () => !existsSync(hold));
      }
      return {
        path: process.env.TASKBOARD_RESTART_NODE,
        args: [join(scratch, "provider.cjs"), scratch],
        version: "fixture",
        windowsSandbox: "mxc",
        env: { ...process.env, CODEX_HOME: join(scratch, "codex-home") },
      };
    },
    async serve(original, profile, restart, attempt, ...args) {
      const control = await original(profile, restart, attempt, ...args);
      const hold = join(scratch, "hold-ready-publication");
      if (attempt && existsSync(hold)) {
        trace("handoff-bound", { pid: process.pid, id: attempt.id });
        await until("release ready publication", () => !existsSync(hold));
      }
      return control;
    },
    callCli: original => async (project, args, ...remaining) => {
      if (handoff && args[0] === "list" && existsSync(join(scratch, "hold-restore"))) {
        await new Promise(() => {});
      }
      if (handoff && args[0] === "list" && basename(project) === "beta" && existsSync(join(scratch, "fail-restore"))) {
        await until("release restore failure", () => !existsSync(join(scratch, "hold-restore-failure")));
        return { ok: false, error: { code: "PROJECT_UNAVAILABLE", message: "Fixture board beta is unavailable." } };
      }
      const reply = await original(project, args, ...remaining);
      if (args[0] === "maintenance" && remaining[0] === undefined && basename(project) === "alpha" &&
          existsSync(join(scratch, "hold-maintenance-scheduler"))) {
        return { ok: true, data: [] };
      }
      const hold = join(scratch, "hold-maintenance-claim");
      if (args[0] === "maintenance" && remaining[0]?.action === "claim" && reply.ok && reply.data.claimed) {
        trace("maintenance-claimed", { pid: process.pid, id: remaining[0].id });
        if (existsSync(hold)) await until("release maintenance claim", () => !existsSync(hold), 90_000);
      }
      return reply;
    },
    cliChild: original => (project, args, ...remaining) => {
      const child = original(project, args, ...remaining);
      if (args[0] === "watch") {
        watchers.set(project, child.pid);
        trace("watcher", { pid: child.pid });
        child.once("close", () => {
          if (watchers.get(project) === child.pid) watchers.delete(project);
        });
      }
      return child;
    },
  };
  await import(pathToFileURL(entry).href);
  trace("worker-imported", { pid: process.pid, variant });

  const commandFile = join(scratch, process.pid + "-command.json");
  const responseFile = join(scratch, process.pid + "-response.json");
  const { windowStates, launchTask, runBoardRequest, activeAgents, subscriptions, boardWatchProcess } = globalThis.restartFixture.state;
  const actions = {
    async snapshot() {
      await until("windows created", () => windowStates.size === 2);
      await Promise.all([...windowStates.values()].map(owner => owner.ready));
      const windows = [];
      for (const owner of windowStates.values()) {
        assert.equal(owner.window.isVisible(), false, "All fixture windows must stay hidden.");
        const frame = await owner.window.webContents.executeJavaScript("window.taskboard.bootstrap()");
        windows.push({
          active: frame.board?.project,
          projects: owner.tabs.flatMap(tab => tab.board?.project ?? []),
        });
      }
      return {
        windows,
        watchers: boardWatchProcess
          ? [boardWatchProcess.child?.pid, boardWatchProcess.successor?.child.pid].filter(Boolean)
          : [...watchers.values()],
        brokerSubscriptions: boardWatchProcess?.subscriptions.size,
        subscriptions: [...subscriptions.values()].map(watch => watch.tabs.size),
        active: activeAgents.size,
        electronPids: app.getAppMetrics().map(metric => metric.pid),
      };
    },
    launch({ project, id }) {
      return launchTask(project, id, undefined, false, undefined, undefined, false, false, false, false, true);
    },
    background({ project }) {
      const { window } = [...windowStates.values()].find(owner => owner.tabs.some(tab => tab.board?.project === project));
      const board = subscriptions.get(project).board;
      void runBoardRequest(window.webContents, board, "Restart fixture background", [], false, false,
        undefined, undefined, undefined, true)
        .then(result => trace("background", result.ok ? result.data?.error : result.error), console.error);
      return true;
    },
    managerQueue({ project, id, draft }) {
      const { window } = [...windowStates.values()].find(owner => owner.tabs.some(tab => tab.board?.project === project));
      const { board } = subscriptions.get(project);
      void runBoardRequest(window.webContents, board, draft, [], false, false, id)
        .then(result => trace("manager-queue-result", result), console.error);
      return true;
    },
    maintenance({ project, job }) {
      const { window } = [...windowStates.values()].find(owner => owner.tabs.some(tab => tab.board?.project === project));
      const { board } = subscriptions.get(project);
      void runBoardRequest(window.webContents, board, "Restart fixture maintenance", [], false, false,
        undefined, undefined, undefined, false, undefined, job)
        .then(result => trace("maintenance-result", result), console.error);
      return true;
    },
    quit() {
      setTimeout(() => app.quit(), 30);
      return true;
    },
  };
  let busy = false;
  setInterval(async () => {
    if (busy || !existsSync(commandFile)) return;
    const { action, ...input } = read(commandFile);
    rmSync(commandFile);
    busy = true;
    try {
      write(responseFile, { value: await actions[action](input) });
    } catch (error) {
      write(responseFile, { error: error.stack });
    } finally {
      busy = false;
    }
  }, 40).unref();
  assert.ok(BrowserWindow);
}

async function check() {
  assert.equal(process.platform, "win32", "The fixture audits Windows Electron processes.");
  const scratch = mkdtempSync(join(tmpdir(), "taskboard-desktop-restart-"));
  const outputIndex = process.argv.indexOf("--artifacts");
  const output = outputIndex < 0 ? undefined : resolve(process.argv[outputIndex + 1], "desktop-restart.txt");
  const alpha = join(scratch, "alpha");
  const beta = join(scratch, "beta");
  const profile = join(scratch, "profile");
  const layoutPath = join(profile, "project-tabs.json");
  const endpointPath = join(profile, "desktop-control", "restart.json");
  const providerEvents = join(scratch, "provider.jsonl");
  const fixtureEvents = () => history(join(scratch, "fixtures.jsonl"));
  const boots = () => history(join(scratch, "boot.jsonl"));
  const waitForPID = (pid, label) => until(label, () => !running(pid));
  const report = [];
  const logs = [];
  const record = line => {
    report.push(line);
    console.log(line);
  };
  const environment = { ...process.env, TASKBOARD_RESTART_NODE: process.execPath, GIT_CEILING_DIRECTORIES: scratch };
  delete environment.ELECTRON_RUN_AS_NODE;
  const args = (board, ...values) => [
    "--disable-warning=ExperimentalWarning", join(root, "src/cli/main.ts"), "--project", board, "--json", ...values,
  ];
  function cli(board, values, input) {
    const reply = JSON.parse(execFileSync(process.execPath, args(board, ...values, ...(input ? ["--stdin"] : [])), {
      env: environment, encoding: "utf8", windowsHide: true, input: input ? JSON.stringify(input) : undefined,
    }));
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.data;
  }

  async function restart(traceFile) {
    const command = args(alpha, "restart", "--profile", profile);
    const env = { ...environment };
    if (traceFile) {
      command.unshift("--require", join(scratch, "observe-endpoint.cjs"));
      env.TASKBOARD_RESTART_TRACE = traceFile;
      env.TASKBOARD_RESTART_ENDPOINT = endpointPath;
    }
    try {
      const { stdout } = await execute(process.execPath, command, {
        env, encoding: "utf8", timeout: 75_000, windowsHide: true,
      });
      return { status: 0, ...JSON.parse(stdout) };
    } catch (error) {
      if (!error.stdout?.trim() || error.signal) throw error;
      return { status: error.code, ...JSON.parse(error.stdout) };
    }
  }

  async function ask(pid, action, input = {}, timeout) {
    const command = join(scratch, pid + "-command.json");
    const reply = join(scratch, pid + "-response.json");
    write(command + ".tmp", { ...input, action });
    renameSync(command + ".tmp", command);
    const response = await until("fixture command " + action + " for " + pid,
      () => existsSync(reply) && read(reply), timeout);
    rmSync(reply);
    if (response.error) throw new Error(response.error);
    return response.value;
  }

  async function start(variant) {
    const child = spawn(require("electron"), [script, "--worker", scratch, variant], {
      cwd: scratch, env: environment, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    assert.ok(child.pid);
    child.stdout.on("data", chunk => logs.push(chunk.toString()));
    child.stderr.on("data", chunk => logs.push(chunk.toString()));
    await until(variant + " desktop boot", () => {
      if (child.exitCode !== null) throw new Error("Desktop exit " + child.exitCode + "\n" + logs.join(""));
      return boots().find(entry => entry.pid === child.pid);
    });
    return child.pid;
  }

  const layout = [{ projects: [alpha, beta], active: beta }, { projects: [alpha], active: alpha }];
  function verifyLayout(snapshot) {
    assert.deepEqual(snapshot.windows, layout);
    if (snapshot.brokerSubscriptions === undefined) {
      assert.equal(snapshot.watchers.length, 2);
    } else {
      assert.equal(snapshot.brokerSubscriptions, 2);
      assert.ok(snapshot.watchers.length >= 1);
    }
    assert.deepEqual(snapshot.subscriptions.toSorted(), [1, 2]);
  }
  async function captureProcesses(snapshot, providers = []) {
    const all = [...new Set([...snapshot.watchers, ...snapshot.electronPids, ...providers])];
    const observed = await processStarts(all);
    assert.ok(all.every(pid => observed.has(pid) || !running(pid)), "Identify every sampled process still running.");
    return observed;
  }
  async function processStarts(pids) {
    if (!pids.length) return new Map();
    assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 0));
    const { stdout } = await execute("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      `$ErrorActionPreference = 'Stop'; Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.StartTime.ToUniversalTime().Ticks)" }; exit 0`,
    ], { encoding: "utf8", windowsHide: true });
    return new Map(stdout.trim().split(/\r?\n/).filter(Boolean).map(line => {
      const [pid, start] = line.trim().split(/\s+/);
      return [Number(pid), start];
    }));
  }
  async function verifyExit(original, oldPort) {
    const all = [...original.keys()];
    let remaining = [];
    try {
      await until("old Electron, board watchers and provider processes ended", async () => {
        const current = await processStarts(all.filter(running));
        remaining = [...current].filter(([pid, start]) => start === original.get(pid));
        return remaining.length === 0;
      });
    } catch (error) {
      record("Не завершились прежние процессы: " + JSON.stringify(remaining) + ".");
      throw error;
    }
    if (oldPort) assert.equal(await portClosed(oldPort), true);
    return all;
  }

  function createTask(board, title, cwd) {
    const { id } = cli(board, ["create"], plannedDraft({ title, workingDirectory: cwd }));
    confirmFixtureDraft(board, id);
    cli(board, ["approve", id]);
    return id;
  }

  function failing(reply, code) {
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.equal(reply.status, 1, JSON.stringify(reply));
    assert.equal(reply.error.code, code, JSON.stringify(reply));
    assert.ok(reply.error.message);
  }

  const starts = () => history(providerEvents).filter(entry => entry.event === "start");
  const liveSetup = async (pid, project, id) => {
    const result = await ask(pid, "launch", { project, id }, manualStartupTimeout);
    assert.equal(result.ok, true, JSON.stringify(result));
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, windowsHide: true });
  const status = () => git("status", "--porcelain").toString("utf8").trim();
  let verified = false;

  try {
    record("Windows build " + release() + ", " + process.arch + ", Node " + process.version);
    const executorCli = process.argv.includes("--executor-cli");
    record("Проверка: node scripts/check-desktop-restart.mjs" + (executorCli ? " --executor-cli" : "") + " --artifacts .tasks/qa");
    assert.equal(status(), "", "Run from a clean checkout to bind evidence to Git.");
    const revision = git("rev-parse", "HEAD").toString("utf8").trim();
    record("База Git: " + baseline + ". Проверенный коммит: " + revision + ".");
    record("SHA-256 исходных байтов Git blob (без преобразования окончаний строк) и Git blob ID:");
    const documented = [
      "src/cli/main.ts", "src/cli/maintenance-state.ts", "src/desktop/agent-limits.ts", "src/desktop/codex-chat.ts", "src/desktop/codex-rpc.ts",
      "src/desktop/codex-run.ts", "src/desktop/codex.ts", "src/desktop/desktop-restart.ts", "src/desktop/main.ts",
      "docs/reference/board.md", "docs/explanation/architecture.md", "scripts/check-desktop-restart.mjs",
    ];
    for (const path of documented) {
      const blob = git("rev-parse", revision + ":" + path).toString("utf8").trim();
      const digest = createHash("sha256").update(git("cat-file", "blob", blob)).digest("hex");
      record(digest + "  " + blob + "  " + path);
    }
    for (const path of [alpha, beta, profile, join(scratch, "app-data"), join(scratch, "legacy")]) {
      mkdirSync(path);
    }
    const dependencies = dirname(dirname(require.resolve("electron/package.json")));
    for (const path of [scratch, join(scratch, "legacy")]) {
      symlinkSync(dependencies, join(path, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    }
    writeFileSync(join(scratch, "provider.cjs"), "(" + provider + ")();\n");
    writeFileSync(join(scratch, "observe-endpoint.cjs"), `
const fs = require("node:fs");
const read = fs.readFileSync;
const endpoint = process.env.TASKBOARD_RESTART_ENDPOINT;
const output = process.env.TASKBOARD_RESTART_TRACE;
let observed = false;
fs.readFileSync = function(path, ...args) {
  const data = read.call(this, path, ...args);
  if (!observed && typeof path === "string" && path === endpoint) {
    const { port, attempt } = JSON.parse(data);
    observed = true;
    fs.writeFileSync(output + ".tmp", JSON.stringify({ port, id: attempt?.id }));
    fs.renameSync(output + ".tmp", output);
  }
  return data;
};
require("node:module").syncBuiltinESMExports();
`);
    const legacy = join(scratch, "legacy");
    const archive = join(scratch, "legacy.tar");
    execFileSync("git", ["archive", "--format=tar", "-o", archive, baseline, "package.json", "src"], {
      cwd: root, windowsHide: true,
    });
    execFileSync("tar", ["-xf", archive], { cwd: legacy, windowsHide: true });
    rmSync(archive);
    for (const board of [alpha, beta]) {
      cli(board, ["init"], { git: false });
      cli(board, ["settings"], { name: basename(board), autoMode: false, reviewMode: "human" });
    }
    write(layoutPath, layout);

    if (executorCli) {
      environment.TASKBOARD_CHECK_EXECUTOR_CLI = "1";
      write(join(profile, "codex.json"), { authMode: "api" });
      const cwd = join(alpha, "work with spaces", "executor");
      mkdirSync(cwd, { recursive: true });
      const id = createTask(alpha, "Restart executor", cwd);
      assert.equal(createTask(beta, "Other project", beta), id);
      let pid = await start("current");
      verifyLayout(await ask(pid, "snapshot", {}, manualStartupTimeout));
      await liveSetup(pid, alpha, id);
      const turns = () => starts().filter(entry => entry.role === "executor");
      const first = await until("first executor", () => turns()[0]);
      let previous = first;
      for (let cycle = 1; cycle <= 2; cycle++) {
        const old = await captureProcesses(await ask(pid, "snapshot"), [previous.pid]);
        const port = read(endpointPath).port;
        const reply = await restart();
        assert.ok(reply.ok, JSON.stringify(reply));
        pid = reply.data.pid;
        await verifyExit(old, port);
        verifyLayout(await ask(pid, "snapshot"));
        const current = await until("continued executor", () => turns()[cycle], manualStartupTimeout);
        assert.equal(turns().length, cycle + 1);
        assert.equal(current.threadId, first.threadId);
        assert.equal(current.cwd, cwd);
        assert.equal(current.project, alpha);
        assert.ok(current.matches);
        assert.equal(existsSync(resolve(previous.launch.at(-1), "../../..")), false);
        assert.notDeepEqual(current.launch, previous.launch);
        const [file, ...prefix] = current.launch;
        const invoke = (...values) => {
          const args = [...prefix, "--project", current.project, "--json", ...values, id, "--compact"];
          const result = JSON.parse(execFileSync(file, args, { cwd, encoding: "utf8", windowsHide: true }));
          assert.ok(result.ok, JSON.stringify(result));
          return result.data;
        };
        const task = invoke("show");
        assert.equal(task.title, "Restart executor");
        assert.equal(task.codexThreadId, first.threadId);
        assert.ok(invoke("preview").token);
        record("Перезапуск " + cycle + ": show и preview прошли в том же чате и каталоге. Старый снимок удалён.");
        previous = current;
      }
      await ask(pid, "quit");
      await waitForPID(pid, "executor fixture exit");
      assert.equal(existsSync(resolve(previous.launch.at(-1), "../../..")), false);
      assert.equal(turns().length, 3);
      verified = true;
      return;
    }

    const previous = await start("legacy");
    const earlier = await ask(previous, "snapshot", {}, manualStartupTimeout);
    verifyLayout(earlier);
    const legacyProcesses = await captureProcesses(earlier);
    failing(await restart(), "DESKTOP_RESTART_UNAVAILABLE");
    assert.equal(running(previous), true);
    await ask(previous, "quit");
    await waitForPID(previous, "normal legacy quit");
    await verifyExit(legacyProcesses);
    const oldVersion = read(join(legacy, "package.json")).version;
    const currentVersion = read(join(root, "package.json")).version;
    // The local provider has no subscription quota endpoint.
    write(join(profile, "codex.json"), { authMode: "api" });
    const first = await start("current");
    await until("first current desktop control", () => existsSync(endpointPath), manualStartupTimeout);
    verifyLayout(await ask(first, "snapshot", {}, manualStartupTimeout));
    record("Первый переход: исходники базы v" + oldVersion + " и текущие v" + currentVersion +
      " под Electron " + boots()[0].electron + ". CLI вернул DESKTOP_RESTART_UNAVAILABLE. Штатный app.quit() завершил PID " +
      previous + ". Явный запуск PID " + first + " восстановил тот же профиль и обе доски.");

    const oldEndpoint = read(endpointPath);
    const beforeEmpty = await captureProcesses(await ask(first, "snapshot"));
    const publicationHold = join(scratch, "hold-ready-publication");
    writeFileSync(publicationHold, "");
    const emptyRequest = restart();
    const handoff = await until("replacement endpoint bound before ready publication", () =>
      fixtureEvents().find(entry => entry.event === "handoff-bound")?.data);
    const replacement = read(endpointPath);
    assert.notEqual(replacement.token, oldEndpoint.token);
    const resultPath = join(dirname(endpointPath), handoff.id + ".json");
    assert.equal(existsSync(resultPath), false);
    const endpointTrace = join(scratch, "parallel-endpoint.json");
    let parallelResolved = false;
    const handoffParallel = restart(endpointTrace).then(reply => {
      parallelResolved = true;
      return reply;
    });
    const observed = await until("parallel CLI read the replacement endpoint", () => existsSync(endpointTrace) && read(endpointTrace));
    assert.equal(observed.port, replacement.port);
    assert.equal(observed.id, handoff.id);
    await delay(400);
    assert.equal(parallelResolved, false);
    assert.equal(existsSync(resultPath), false);
    rmSync(publicationHold);
    const [empty, parallelEmpty] = await Promise.all([emptyRequest, handoffParallel]);
    assert.deepEqual(parallelEmpty, empty);
    assert.equal(empty.ok, true, JSON.stringify(empty));
    let second = empty.data.pid;
    assert.notEqual(second, first);
    assert.equal(second, handoff.pid);
    assert.equal(boots().length, 3);
    const emptyPids = await verifyExit(beforeEmpty, oldEndpoint.port);
    verifyLayout(await ask(second, "snapshot"));
    record("Пустые очереди: PID " + first + " → " + second + ", закрыты прежний TCP endpoint и PID " + emptyPids.join(", ") + ".");
    record("Передача endpoint: второй процесс CLI прочитал новый порт после смены токена и ждал без результата. " +
      "После публикации обе команды получили PID " + second + ". Запустилась одна замена.");

    const queueBeforeSaveRefusal = [alpha, beta].map(board => cli(board, ["auto-queue"]));
    const maintenanceFile = join(alpha, ".tasks", "maintenance.json");
    const maintenanceTask = createTask(alpha, "Maintenance fixture", alpha);
    const previousMaintenance = existsSync(maintenanceFile) ? readFileSync(maintenanceFile) : undefined;
    const maintenanceSchedulerHold = join(scratch, "hold-maintenance-scheduler");
    const maintenanceHold = join(scratch, "hold-maintenance-claim");
    // Keep automatic dispatch from reclaiming the job before we can inspect its release.
    writeFileSync(maintenanceSchedulerHold, "");
    try {
      // A non-Git card cannot be cleaned by the background Git worktree sweep.
      write(maintenanceFile, [{
        id: maintenanceTask + ":cleanup",
        task: maintenanceTask,
        operation: "cleanup",
        error: { code: "MAINTENANCE_FAILED", message: "Fixture worktree maintenance" },
        retryAt: 0, attempts: 1,
      }]);
      const [job] = cli(alpha, ["maintenance"]);
      writeFileSync(maintenanceHold, "");
      await ask(second, "maintenance", { project: alpha, job });
      await until("maintenance claim is persisted before its response", () =>
        fixtureEvents().some(entry => entry.event === "maintenance-claimed" && entry.data.pid === second));
      assert.equal(read(maintenanceFile)[0].owner, second);
      assert.ok(runtimeEntries(alpha).some(entry => entry.owner === second && entry.task === "manager:maintenance"));
      assert.ok(!runtimeEntries(alpha).some(entry => entry.owner === second && entry.kind === "slot" && entry.role === "reviewer"));
      const timeout = await restart();
      failing(timeout, "DESKTOP_RESTART_REFUSED");
      assert.ok(timeout.error.message.includes(alpha));
      assert.ok(timeout.error.message.includes(maintenanceTask));
      assert.equal(running(second), true);
      verifyLayout(await ask(second, "snapshot"));
      record("Задержка ответа на захват обслуживания: CLI указал проект и " + maintenanceTask +
        ". Окна и вкладки сохранились. Повторяем остановку в том же процессе.");
      const savedLayout = layoutPath + ".fixture-copy";
      renameSync(layoutPath, savedLayout);
      mkdirSync(layoutPath);
      let blockedResult;
      let refusedEndpoint;
      try {
        const pendingRefusal = restart();
        refusedEndpoint = await until("restart is pending with a persisted maintenance claim", () => {
          const endpoint = read(endpointPath);
          return endpoint.attempt ? endpoint : undefined;
        });
        blockedResult = join(dirname(endpointPath), refusedEndpoint.attempt.id + ".json");
        mkdirSync(blockedResult);
        rmSync(maintenanceHold);
        const saveRefusal = await pendingRefusal;
        failing(saveRefusal, "DESKTOP_RESTART_REFUSED");
        assert.match(saveRefusal.error.message, /save the open desktop session/i);
        assert.match(saveRefusal.error.message, /could not save the restart result/i);
      } finally {
        if (blockedResult) rmSync(blockedResult, { recursive: true });
        rmSync(layoutPath, { recursive: true });
        renameSync(savedLayout, layoutPath);
      }
      // Reproduce the persisted state when clearing restart.json also failed.
      write(endpointPath, refusedEndpoint);
      assert.equal(boots().at(-1).pid, second);
      assert.equal(running(second), true);
      verifyLayout(await ask(second, "snapshot"));
      assert.deepEqual([alpha, beta].map(board => cli(board, ["auto-queue"])), queueBeforeSaveRefusal);
      record("Сбой записи сеанса и результата: CLI получил диагностику обеих ошибок. PID " + second +
        " и настройки остались прежними.");
      const [releasedJob] = cli(alpha, ["maintenance"]);
      assert.deepEqual(releasedJob, job);
      assert.ok(!runtimeEntries(alpha).some(entry => entry.owner === second &&
        (entry.task === "manager:maintenance" || (entry.kind === "slot" && entry.role === "reviewer"))));
      const beforeMaintenanceRetry = starts().length;
      await ask(second, "maintenance", { project: alpha, job });
      await until("same process reacquired maintenance claim", () =>
        fixtureEvents().filter(entry => entry.event === "maintenance-claimed" && entry.data.pid === second).length === 2);
      const maintenanceTurn = await until("reacquired maintenance starts a provider turn", () => starts()[beforeMaintenanceRetry]);
      assert.equal(read(maintenanceFile)[0].owner, second);
      writeFileSync(join(scratch, maintenanceTurn.turnId + "-finish"), "");
      await until("maintenance yielded claim after retry", () => !read(maintenanceFile)[0]?.owner);
      record("Захват обслуживания: отказ перезапуска освободил задание и право записи без расходования попытки. " +
        "Тот же PID повторно захватил работу и запустил ход.");
    } finally {
      rmSync(maintenanceHold, { force: true });
      if (previousMaintenance) writeFileSync(maintenanceFile, previousMaintenance);
      else rmSync(maintenanceFile, { force: true });
      rmSync(maintenanceSchedulerHold, { force: true });
    }

    const dialogue = { id: randomUUID(), draft: "Retain a queued manager message", goal: false, created: Date.now(), files: [] };
    const queueDirectory = join(beta, ".tasks", "manager-queue");
    mkdirSync(queueDirectory, { recursive: true });
    const dialogueFile = join(queueDirectory, dialogue.id + ".json");
    const preparationHold = join(scratch, "hold-manager-preparation");
    writeFileSync(preparationHold, "");
    write(dialogueFile, dialogue);
    const savedDialogue = readFileSync(dialogueFile);
    await ask(second, "managerQueue", { project: beta, id: dialogue.id, draft: dialogue.draft });
    await until("queued dialogue waits before the provider starts", () =>
      fixtureEvents().some(entry => entry.event === "manager-preparing" && entry.data.pid === second));
    const beforePreparation = await captureProcesses(await ask(second, "snapshot"));
    const preparationEndpoint = read(endpointPath);
    const preparationRestart = restart();
    await until("new restart accepted while dialogue preparation is held", () => {
      const attempt = read(endpointPath).attempt;
      return attempt && attempt.id !== preparationEndpoint.attempt?.id;
    });
    rmSync(preparationHold);
    const prepared = await preparationRestart;
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    assert.equal(boots().at(-1).pid, prepared.data.pid);
    const oldDialoguePID = second;
    second = prepared.data.pid;
    assert.notEqual(second, oldDialoguePID);
    await verifyExit(beforePreparation, preparationEndpoint.port);
    assert.deepEqual(readFileSync(dialogueFile), savedDialogue);
    assert.equal(starts().filter(entry => entry.clientId === dialogue.id).length, 0);
    await ask(second, "managerQueue", { project: beta, id: dialogue.id, draft: dialogue.draft });
    const dialogueTurn = await until("restored queued dialogue sent", () => starts().find(entry => entry.clientId === dialogue.id));
    writeFileSync(join(scratch, dialogueTurn.turnId + "-finish"), "");
    await until("restored dialogue stored and removed from queue", () => !existsSync(dialogueFile) &&
      !runtimeEntries(beta).some(entry => entry.owner === second && entry.task === "manager:dialogue"));
    assert.equal(starts().filter(entry => entry.clientId === dialogue.id).length, 1);
    record("Очередь менеджера: перезапуск во время подготовки сохранил сообщение побайтово в исходном состоянии, " +
      "без failed и вызова turn/start. В новом процессе тот же ID отправлен ровно один раз.");

    const startsBeforeLive = starts().length;
    const executorCwd = join(alpha, "executor");
    const spareCwd = join(beta, "spare");
    mkdirSync(executorCwd);
    mkdirSync(spareCwd);
    const executor = createTask(alpha, "Active executor", executorCwd);
    const spare = createTask(beta, "Awaiting start", spareCwd);
    const reviewer = createTask(alpha, "Review fixture", alpha);
    cli(alpha, ["start", reviewer]);
    const { token } = cli(alpha, ["preview", reviewer]);
    cli(alpha, ["submit", reviewer], { token, noChanges: true, summary: "Review fixture", checks: ["Fixture"] });
    cli(alpha, ["settings"], { reviewMode: "reviewer" });
    cli(beta, ["auto-queue"], { revision: 0, paused: true, order: [spare], hold: [spare] });
    const beforeQueues = [alpha, beta].map(board => cli(board, ["auto-queue"]));
    await liveSetup(second, alpha, executor);
    await ask(second, "background", { project: beta });
    const activeRoles = ["executor", "alpha", "beta"];
    const activeStarts = await until("all three fixture roles running", () => {
      const events = starts().slice(startsBeforeLive);
      if (!activeRoles.every(role => events.some(entry => entry.role === role))) return;
      return events.filter(entry => activeRoles.includes(entry.role));
    });
    const beforeActive = await captureProcesses(await ask(second, "snapshot"), activeStarts.map(entry => entry.pid));
    const activePort = read(endpointPath).port;
    const bootCount = boots().length;
    const originalRequest = restart();
    await until("first provider stopped by the restart request",
      () => history(providerEvents).some(entry => entry.event === "interrupt"));
    const parallelRequest = restart();
    const blocked = await ask(second, "launch", { project: beta, id: spare });
    assert.equal(blocked.error?.code, "PROJECT_CLOSING", JSON.stringify(blocked));
    const [left, right] = await Promise.all([originalRequest, parallelRequest]);
    assert.equal(left.ok, true, JSON.stringify(left));
    assert.deepEqual(left, right);
    const third = left.data.pid;
    assert.notEqual(third, second);
    assert.equal(boots().length, bootCount + 1);
    const activePids = await verifyExit(beforeActive, activePort);
    verifyLayout(await ask(third, "snapshot"));
    const completed = history(providerEvents);
    for (const { pid, turnId } of activeStarts) {
      assert.ok(completed.some(entry => entry.event === "interrupt" && entry.turnId === turnId));
      assert.ok(completed.some(entry => entry.event === "confirmed" && entry.turnId === turnId));
      for (const { port } of completed.filter(entry => entry.event === "mcp" && entry.pid === pid)) {
        assert.equal(await portClosed(port), true);
      }
    }
    assert.deepEqual([alpha, beta].map(board => cli(board, ["auto-queue"])), beforeQueues);
    for (const board of [alpha, beta]) {
      assert.ok(runtimeEntries(board).every(entry => entry.owner !== second));
    }
    record("Активный цикл: executor/reviewer/background получили turn/interrupt и подтвердили остановку. Обе команды вернули PID " +
      third + ", одна смена процесса. Новый ход на второй доске получил PROJECT_CLOSING. Настройки очередей сохранены. " +
      "Слоты, IPC, старые подписки watch и PID " + activePids.join(", ") + " освобождены.");

    const initialReview = activeStarts.find(entry => entry.role === "alpha");
    const initialReviewIndex = completed.findIndex(entry => entry.event === "start" && entry.turnId === initialReview.turnId);
    assert.ok(initialReviewIndex >= 0);
    const resumedReview = await until("reviewer started after reconciling interrupted turn", () => {
      const entries = history(providerEvents).slice(initialReviewIndex + 1);
      const previous = entries.findIndex(entry => entry.event === "inspect" && entry.threadId === initialReview.threadId);
      const next = entries.findIndex(entry => entry.event === "start" && entry.role === "alpha" && entry.pid !== initialReview.pid);
      return previous >= 0 && next > previous && entries[next];
    });
    record("Ревью после перезапуска: новый turn/start записан после чтения результата предыдущего turn у провайдера.");
    cli(alpha, ["settings"], { reviewMode: "human" });
    writeFileSync(join(scratch, resumedReview.turnId + "-finish"), "");
    await until("review work stopped after mode change", () => !runtimeEntries(alpha).some(entry => entry.kind === "slot" && entry.role === "reviewer"));
    const originalExecutor = activeStarts.find(entry => entry.role === "executor");
    const doubtfulTurn = await until("executor resumed after restart", () =>
      starts().findLast(entry => entry.role === "executor" && entry.pid !== originalExecutor.pid));
    const executorStarts = () => starts().filter(entry => entry.role === "executor");
    const beforeRefusalStarts = executorStarts().length;
    writeFileSync(join(scratch, doubtfulTurn.turnId + "-unconfirmed"), "");
    const previousRefusalBoots = boots().length;
    const firstRefusal = restart();
    await until("unconfirmed provider received interruption", () =>
      history(providerEvents).some(entry => entry.event === "interrupt" && entry.turnId === doubtfulTurn.turnId));
    const [refusal, refusalPeer] = await Promise.all([firstRefusal, restart()]);
    failing(refusal, "DESKTOP_RESTART_REFUSED");
    assert.deepEqual(refusal, refusalPeer);
    assert.match(refusal.error.message, /confirm/i);
    assert.equal(boots().length, previousRefusalBoots);
    assert.equal(running(third), true);
    verifyLayout(await ask(third, "snapshot"));
    assert.deepEqual([alpha, beta].map(board => cli(board, ["auto-queue"])), beforeQueues);
    await until("recovery reads provider history", () =>
      history(providerEvents).some(entry => entry.event === "inspect" && entry.threadId === doubtfulTurn.threadId));
    assert.equal(executorStarts().length, beforeRefusalStarts);
    const checkpoint = runtimeEntries(alpha).find(entry => entry.kind === "queue" && entry.task === executor);
    assert.equal(checkpoint?.turnRequest?.turnId, doubtfulTurn.turnId);
    assert.equal(checkpoint?.confirmPreviousTurn, true);
    await waitForPID(doubtfulTurn.pid, "unconfirmed child exit");
    writeFileSync(join(scratch, doubtfulTurn.turnId + "-terminal"), "");
    await until("repeat after provider reconciliation", () =>
      executorStarts().length === beforeRefusalStarts + 1, 35_000);
    record("Отказ старого экземпляра: обе CLI вернули общий DESKTOP_RESTART_REFUSED, PID " + third +
      " остался доступен. Настройки сохранены. Очередь сохранила ID неподтверждённого хода, прочитала историю провайдера " +
      "и начала повтор только после появления терминального результата.");

    const resumed = executorStarts().at(-1);
    const retryProcesses = await captureProcesses(await ask(third, "snapshot"), [resumed.pid]);
    const retryPort = read(endpointPath).port;
    const retry = await restart();
    assert.equal(retry.ok, true, JSON.stringify(retry));
    const fourth = retry.data.pid;
    assert.notEqual(fourth, third);
    assert.equal(boots().length, previousRefusalBoots + 1);
    const released = await verifyExit(retryProcesses, retryPort);
    verifyLayout(await ask(fourth, "snapshot"));
    const events = history(providerEvents);
    assert.ok(events.some(entry => entry.event === "confirmed" && entry.turnId === resumed.turnId));
    await until("one executor after the second restart", () => executorStarts().length > beforeRefusalStarts + 1);
    assert.equal(executorStarts().length, beforeRefusalStarts + 2);
    for (const board of [alpha, beta]) {
      assert.ok(runtimeEntries(board).every(entry => entry.owner !== third));
    }
    record("Второй активный цикл после отказа: PID " + third + " → " + fourth +
      ". Обе доски восстановлены, исполнитель возобновлён один раз. Завершены PID " + released.join(", ") + ".");

    const session = readFileSync(layoutPath);
    const failCount = boots().length;
    const failRestore = join(scratch, "fail-restore");
    const holdFailure = join(scratch, "hold-restore-failure");
    writeFileSync(holdFailure, "");
    writeFileSync(failRestore, "");
    let failedResult;
    try {
      const restoring = restart();
      const attempt = await until("restart attempt recorded before failed restore", () => read(endpointPath).attempt);
      failedResult = join(dirname(endpointPath), attempt.id + ".json");
      mkdirSync(failedResult);
      rmSync(holdFailure);
      const failed = await restoring;
      failing(failed, "DESKTOP_RESTART_RESTORE_FAILED");
      assert.match(failed.error.message, /beta/i);
      assert.match(failed.error.message, /could not save the restart result/i);
    } finally {
      rmSync(holdFailure, { force: true });
      if (failedResult) rmSync(failedResult, { recursive: true });
    }
    await waitForPID(fourth, "old main exit before restore failure");
    assert.equal(boots().length, failCount + 1);
    const failedPid = boots().at(-1).pid;
    await until("failed restoration main exit", () => !running(failedPid), 65_000);
    assert.deepEqual(readFileSync(layoutPath), session);
    await delay(800);
    assert.equal(boots().length, failCount + 1);
    rmSync(failRestore);
    assert.ok(runtimeEntries(alpha).some(entry => entry.task === executor && entry.kind === "queue"));
    const repaired = await start("current");
    await until("explicit retry control", () => existsSync(endpointPath) && !read(endpointPath).attempt, manualStartupTimeout);
    verifyLayout(await ask(repaired, "snapshot", {}, manualStartupTimeout));
    record("Отказ восстановления при недоступном файле результата: CLI получил DESKTOP_RESTART_RESTORE_FAILED с именем beta " +
      "и причиной отказа записи, старый и новый PID завершились. " +
      "Снимок сеанса побайтово совпал, запись возобновления доступна, автоматических повторов нет. Явный запуск восстановил обе доски.");

    writeFileSync(join(scratch, "hold-restore"), "");
    const heldCount = boots().length;
    const timed = await restart();
    failing(timed, "DESKTOP_RESTART_TIMEOUT");
    await waitForPID(repaired, "main process before timed-out restoration");
    assert.equal(boots().length, heldCount + 1);
    await waitForPID(boots().at(-1).pid, "timed-out restoration process");
    assert.deepEqual(readFileSync(layoutPath), session);
    assert.equal(existsSync(join(scratch, "dialogs")), false);
    record("Тайм-аут: DESKTOP_RESTART_TIMEOUT при удержании загрузки, старый и зависший новый процесс завершились. " +
      "Снимок сеанса сохранён. Диалогов и показа окон не было.");
    verified = true;
  } catch (error) {
    record("FAIL: " + error.stack);
    record("Диагностика стенда: " + logs.join("").slice(-12_000));
    const providerErrors = history(providerEvents).map(({ event, method, role, pid, message }) => ({ event, method, role, pid, message }));
    if (providerErrors.length) record("Ошибка заглушки: " + JSON.stringify(providerErrors));
    const fixtureEvents = history(join(scratch, "fixtures.jsonl"));
    if (fixtureEvents.length) record("Результаты оснастки: " + JSON.stringify(fixtureEvents));
    throw error;
  } finally {
    await delay(700);
    const remaining = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference = 'Stop'
      $needle = $env:TASKBOARD_RESTART_FIXTURE
      $candidates = Get-CimInstance Win32_Process -Filter "Name='electron.exe' OR Name='node.exe'"
      foreach ($candidate in $candidates) {
        if ($candidate.CommandLine -and $candidate.CommandLine.Contains($needle)) {
          $process = Get-Process -Id $candidate.ProcessId -ErrorAction SilentlyContinue
          if ($process -and [Math]::Abs(($process.StartTime - $candidate.CreationDate).TotalSeconds) -lt 1) {
            Stop-Process -InputObject $process -ErrorAction SilentlyContinue
            $candidate.ProcessId
          }
        }
      }
      exit 0
    `], { env: { ...process.env, TASKBOARD_RESTART_FIXTURE: scratch }, encoding: "utf8", windowsHide: true }).trim();
    if (remaining) record("Аварийная уборка оставшихся процессов стенда: " + remaining.split(/\s+/).join(", ") + ".");
    for (const path of [scratch, join(scratch, "legacy")]) {
      rmSync(join(path, "node_modules"), { force: true, recursive: true });
    }
    if (process.platform === "win32") {
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
        $ErrorActionPreference = 'Stop'
        $base = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar)
        $fixture = [IO.Path]::GetFullPath($env:TASKBOARD_RESTART_FIXTURE)
        if ([IO.Path]::GetDirectoryName($fixture) -ne $base -or [IO.Path]::GetFileName($fixture) -notlike 'taskboard-desktop-restart-*') {
          throw 'Unexpected fixture directory'
        }
        $flags = [IO.FileAttributes]::ReadOnly -bor [IO.FileAttributes]::Hidden
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($fixture, '*', [IO.SearchOption]::AllDirectories)) {
          $attributes = [IO.File]::GetAttributes($entry)
          if ($attributes -band $flags) { [IO.File]::SetAttributes($entry, $attributes -band (-bnot $flags)) }
        }
        for ($attempt = 0; $attempt -lt 10; $attempt++) {
          try {
            Remove-Item -LiteralPath $fixture -Recurse
            break
          } catch {
            if ($attempt -eq 9) { throw }
            Start-Sleep -Milliseconds 400
          }
        }
      `], { env: { ...process.env, TASKBOARD_RESTART_FIXTURE: scratch }, windowsHide: true });
    } else {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    }
    assert.equal(existsSync(scratch), false);
    record("Временные файлы и профиль удалены. Linux и macOS в этом прогоне не проверялись.");
    assert.equal(status(), "", "The check must leave the checkout clean.");
    if (verified) record("Чистый клон: git status --porcelain пуст до и после проверки. Код выхода: 0.");
    if (output) {
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, report.join("\n") + "\n");
    }
  }
}

if (process.versions.electron) {
  const flag = process.argv.indexOf("--worker");
  assert.ok(flag > 0);
  await worker(process.argv[flag + 1], process.argv[flag + 2]);
} else {
  await check();
}
