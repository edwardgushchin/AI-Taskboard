import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { worklogStorage } from "../src/desktop/board-worklog.ts";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = electronCheck(import.meta.url, "worklog-migration", 1_500_000);
const require = createRequire(import.meta.url);
const { app, BrowserWindow, dialog, nativeImage } = require("electron");
const root = fileURLToPath(new URL("../", import.meta.url));
const cliPath = join(root, "src", "cli", "main.ts");
const node = process.env.TASKBOARD_CHECK_NODE;
const profile = join(scratch, "profile");
const appData = join(scratch, "app-data");
const runtimeTemp = join(scratch, "runtime-temp");
const first = join(scratch, "mixed-board");
const second = join(scratch, "archive-board");
const date = "2025-02-22";
const month = date.slice(0, 7);
const archive = project => join(project, ".tasks", "worklog", month + ".sqlite.gz");
const migrationStatus = project => JSON.parse(readFileSync(join(project, ".tasks", "worklog", "markdown-migration.json"), "utf8"));
const source = project => join(project, ".dev-diary", "2025", "02");
const mixedUnknown = join(source(first), "unknown.md");
const checks = [];
const providerLog = join(scratch, "provider.jsonl");
const providerPath = join(scratch, "provider.cjs");
const launchTrace = [];
const testedPaths = [
  "src/cli/acceptance.ts", "src/cli/main.ts", "src/cli/submission.ts", "src/cli/worklog-migration.ts",
  "src/cli/worklog-sqlite.ts", "src/cli/worktree.ts",
  "src/desktop/board-worklog.ts", "src/desktop/codex-chat.ts", "src/desktop/codex-run.ts", "src/desktop/main.ts",
  "src/desktop/renderer.js", "src/desktop/locales/ru.json", "scripts/check-worklog-migration.mjs",
];

function sourceHashes() {
  return testedPaths.map(file => createHash("sha256").update(readFileSync(join(root, file))).digest("hex") + "  " + file);
}

function command(executable, args, cwd, input) {
  const result = spawnSync(executable, args, { cwd, encoding: "utf8", windowsHide: true, input });
  if (result.error) throw result.error;
  return result;
}

function git(project, ...args) {
  const result = command("git", args, project);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function cli(project, args, input) {
  const jsonInput = input === undefined ? undefined : JSON.stringify(input);
  const result = command(node, [
    "--disable-warning=ExperimentalWarning", cliPath, "--project", project, "--json", ...args,
    ...(input === undefined ? [] : ["--stdin"]),
  ], scratch, jsonInput);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const reply = JSON.parse(result.stdout);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
}

function check(result, label) {
  assert.ok(result, label);
  checks.push(label);
  console.log("PASS " + label);
}

async function until(probe, label, timeout = 90_000, describe) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await probe();
    if (value) return value;
    await delay(150);
  }
  const details = describe ? "\n" + JSON.stringify(describe()) : "";
  throw new Error("Timed out: " + label + details);
}

function put(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function readArchive(project) {
  const path = join(runtimeTemp, "verify-month.sqlite");
  put(path, gunzipSync(readFileSync(archive(project))));
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      return db.prepare("SELECT id, day, text FROM blocks ORDER BY day, sequence").all()
        .map(row => ({ id: row.id, day: row.day, text: row.text }));
    } finally {
      db.close();
    }
  } finally {
    unlinkSync(path);
  }
}

function ready(project, title) {
  const card = cli(project, ["create"], plannedDraft({ title }));
  confirmFixtureDraft(project, card.id);
  return cli(project, ["approve", card.id]);
}

function started(project, title) {
  const card = ready(project, title);
  return cli(project, ["start", card.id], { revision: card.revision });
}

function block(project, id, reason) {
  return cli(project, ["block", id], {
    actor: "agent",
    allowUnstarted: true,
    reason,
    condition: "Resolve the fixture problem.",
  });
}

function providerEvents() {
  if (!existsSync(providerLog)) return [];
  return readFileSync(providerLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function readFixtureCard(id) {
  return JSON.parse(readFileSync(join(first, ".tasks", "tasks", id + ".json"), "utf8"));
}

function taskDiagnostic(id) {
  const card = readFixtureCard(id);
  return {
    status: card.status,
    revision: card.revision,
    hasThread: Boolean(card.codexThreadId),
    draft: card.draftDiscussion,
    blocked: card.blocked?.reason,
    runtime: runtimeEntries(first).filter(entry => entry.task === id || entry.task === "review:" + id)
      .map(entry => ({
        kind: entry.kind,
        revision: entry.revision,
        earlyLaunch: Boolean(entry.earlyLaunch),
        linkedRevision: entry.linkedThread?.revision,
        hasTurn: Boolean(entry.turnRequest),
      })),
    launch: launchTrace.filter(event => event.id === id).map(event => event.phase),
    provider: providerEvents().map(({ pid, role, threadMethod, method, cwd, exitCode }) =>
      ({ pid, role, method: method ?? threadMethod, worktree: cwd ? relative(first, cwd) : undefined, exitCode })),
  };
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function startDesktop() {
  writeFileSync(providerPath, String.raw`
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { dirname, isAbsolute, relative } = require("node:path");
const [log, electron, ...flags] = process.argv.slice(2);
const send = message => console.log(JSON.stringify(message));
const trace = event => fs.appendFileSync(log, JSON.stringify({ pid: process.pid, ...event }) + "\n");
const inside = item => {
  const path = relative(dirname(log), item);
  return path && !path.startsWith("..") && !isAbsolute(path);
};
let cwd, threadId, threadMethod;
require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result = {};
  let answer;
  let turnId;
  try {
    if (["initialize", "command/exec", "thread/start", "thread/resume", "mcpServerStatus/list"].includes(method)) {
      trace({ method, cwd: params?.cwd ?? cwd });
    }
    switch (method) {
      case "command/exec": {
        const [executable, flag, script, probe, ...paths] = params.command;
        if (executable !== electron || flag !== "-e" || !script.includes("node:fs") ||
            !/^\.taskboard-access-[0-9a-f-]{36}$/.test(probe) || !inside(params.cwd) || !paths.every(inside)) {
          throw new Error("Only the local executor write probe is available in this fixture.");
        }
        const execution = spawnSync(executable, [flag, script, probe, ...paths], {
          cwd: params.cwd, encoding: "utf8", windowsHide: true, env: { ...process.env, ...params.env },
        });
        trace({ method: "command/exec completed", cwd: params.cwd, exitCode: execution.status });
        result = { exitCode: execution.status, stdout: execution.stdout, stderr: execution.stderr };
        break;
      }
      case "thread/start":
      case "thread/resume":
        cwd = params.cwd;
        threadMethod = method;
        threadId = params.threadId ?? randomUUID();
        result = { thread: { id: threadId, cwd }, approvalPolicy: params.approvalPolicy,
          approvalsReviewer: params.approvalsReviewer, activePermissionProfile: { id: params.permissions } };
        break;
      case "thread/turns/list":
        result = { data: [] };
        break;
      case "thread/goal/get":
        result = { goal: null };
        break;
      case "config/read":
        result = { config: { mcp_servers: { ai_taskboard: { url: "http://127.0.0.1/mcp" } } } };
        break;
      case "model/list":
        result = {
          data: [{ model: "worklog-fixture", displayName: "Worklog fixture", isDefault: true,
            defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }],
          nextCursor: null,
        };
        break;
      case "mcpServerStatus/list": {
        const flag = flags.find(value => value.includes("ai_taskboard") && value.includes("http"));
        const url = flag.match(/http[^"]+/)[0];
        const response = await fetch(url, {
          method: "POST",
          headers: { authorization: "Bearer " + process.env.AI_TASKBOARD_MCP_TOKEN },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        const { tools } = (await response.json()).result;
        result = { data: [{ name: "ai_taskboard", tools: Object.fromEntries(tools.map(tool => [tool.name, tool])) }] };
        break;
      }
      case "turn/start": {
        turnId = randomUUID();
        const properties = params.outputSchema?.properties;
        const role = properties?.findings ? "review" : properties?.questions ? "draft" : "executor";
        if (role === "review") {
          answer = JSON.stringify({ summary: "Fixture review passed.", findings: [], evidence: ["Fixture result present."],
            needsHuman: false, verifyRisk: false, ownerQuestion: null });
        } else if (role === "draft") {
          answer = JSON.stringify({ questions: "", awaitingOwnerAnswer: false });
        }
        trace({ cwd, threadId, threadMethod, role, method: "turn/start" });
        result = { turn: { id: turnId, status: "inProgress" } };
        break;
      }
    }
    send({ id, result });
    if (turnId) {
      if (answer) {
        send({ method: "item/completed", params: { threadId, turnId,
          item: { id: "answer", type: "agentMessage", phase: "final_answer", text: answer } } });
      }
      send({ method: "turn/completed", params: { threadId,
        turn: { id: turnId, status: answer ? "completed" : "interrupted" } } });
    }
  } catch (error) {
    send({ id, error: { code: -32603, message: error.message } });
  }
});
`);
  globalThis.worklogFixtureCodex = { path: node, args: [providerPath, providerLog, process.execPath], windowsSandbox: "mxc" };
  globalThis.worklogFixtureLaunchTrace = (id, phase) => launchTrace.push({ id, phase });
  const { transformSync } = require("esbuild");
  const desktop = new URL("../src/desktop/main.ts", import.meta.url);
  const chat = new URL("./codex-chat.ts", desktop);
  function source(url) {
    return readFileSync(url, "utf8").replaceAll("\r\n", "\n")
      .replaceAll("import.meta.url", JSON.stringify(url.href))
      .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, url).href));
  }
  function compile(file, text) {
    const dest = join(scratch, file);
    writeFileSync(dest, transformSync(text, { loader: "ts", format: "esm" }).code);
    return dest;
  }
  const chatEntry = compile("codex-chat-under-test.mjs",
    source(chat).replace("import { configuredCodex, ", "import { ") +
    "\nconst configuredCodex = async () => globalThis.worklogFixtureCodex;\n");
  const main = compile("main-under-test.mjs", source(desktop)
    .replace("codexStatus, configuredCodex,", "codexStatus,")
    .replace("providerLimitSource, readCodexLimits,", "providerLimitSource,")
    .replace(chat.href, pathToFileURL(chatEntry).href)
    .replace("const started = await callCli<{ task: LaunchState & ExecutorTask }",
      'globalThis.worklogFixtureLaunchTrace(id, "cli-start");\n    const started = await callCli<{ task: LaunchState & ExecutorTask }')
    .replace('if (!started.ok) {\n      if (queued && [',
      'globalThis.worklogFixtureLaunchTrace(id, started.ok ? "cli-start-ok" : "cli-start-" + started.error.code);\n' +
      '    if (!started.ok) {\n      if (queued && [')
    .replace("const run = await releaseSlot.run(() => startCodexRun",
      'globalThis.worklogFixtureLaunchTrace(id, "executor-run");\n    const run = await releaseSlot.run(() => startCodexRun')
    .replace("signal, async (codexThreadId, created) => {",
      'signal, async (codexThreadId, created) => {\n      globalThis.worklogFixtureLaunchTrace(id, "thread-link");')
    .replace('if (!saved.ok) throw Object.assign(new Error(saved.error.message), {\n        code: saved.error.code === "BOARD_BUSY"',
      'globalThis.worklogFixtureLaunchTrace(id, saved.ok ? "thread-link-ok" : "thread-link-" + saved.error.code);\n' +
      '      if (!saved.ok) throw Object.assign(new Error(saved.error.message), {\n        code: saved.error.code === "BOARD_BUSY"')
    .replace("const pending = prepareQueuedTurn(project, linked, codexThreadId);",
      'globalThis.worklogFixtureLaunchTrace(id, "prepare-turn");\n' +
      '      const pending = prepareQueuedTurn(project, linked, codexThreadId);\n' +
      '      globalThis.worklogFixtureLaunchTrace(id, pending ? "prepare-turn-ok" : "prepare-turn-missing");') +
    "\nconst configuredCodex = async () => globalThis.worklogFixtureCodex;\n" +
    "const readCodexLimits = async () => ({ provider: 'Codex', state: 'unknown', windows: [] });\n" +
    "globalThis.worklogFixtureWatch = () => [...subscriptions.keys()];\n" +
    "globalThis.worklogFixtureOperations = project => projectOperations.get(project)?.size ?? 0;\n");
  require(main);
}

function daily(id, title) {
  return [
    "## " + date + " 10:17 +03:00 — " + title,
    "",
    "### Context",
    "",
    "An anonymized project log entry.",
    "",
    "<!-- codex-worklog-entry:" + id + " -->",
    "",
  ].join("\n");
}

function diary(block) {
  return "# Codex Worklog — " + date + "\n\n" + block;
}

function seed() {
  for (const [project, name] of [[first, "Смешанная доска"], [second, "Архивная доска"]]) {
    mkdirSync(project, { recursive: true });
    git(project, "init", "--initial-branch=main");
    git(project, "config", "user.name", "Fixture");
    git(project, "config", "user.email", "fixture@example.invalid");
    if (project === first) {
      git(project, "config", "core.autocrlf", "true");
    }
    git(project, "commit", "--allow-empty", "--no-gpg-sign", "-m", "Initialize fixture");
    cli(project, ["init"]);
    const agent = { provider: "codex", model: "worklog-fixture", effort: "medium" };
    cli(project, ["settings"], { name, autoMode: false, reviewMode: "human", executor: agent, reviewer: agent });
  }
  const legacyReady = ready(first, "Восстановить очередь после переноса");
  const legacyStarted = started(first, "Восстановить задачу с рабочей копией");
  const held = ready(first, "Пауза владельца очереди");
  const unrelated = ready(first, "Независимая блокировка");
  const open = ready(first, "Готовая карточка доступна");
  const resumable = started(first, "Продолжить существующий чат");
  const resumeThread = "11111111-2222-4333-8444-555555555555";
  cli(first, ["update", resumable.task.id], { codexThreadId: resumeThread, preserveStatus: true });
  const draft = cli(first, ["create"], plannedDraft({ title: "Разобрать черновик при миграции" }));
  const review = started(first, "Проверить сдачу при миграции");
  const reviewResult = "review-result.txt";
  const reviewResultBytes = "Fixture result present.\n";
  const reviewDiaryName = ".dev-diary/2025/02/" + date + ".part-3.md";
  const reviewRecord = { id: "c".repeat(24), day: date, text: daily("c".repeat(24), "Submitted worktree part") };
  const emptySessionDay = "2025-02-23";
  const emptySessionName = ".dev-diary/2025/02/" + emptySessionDay + "--101719--112233445566.md";
  const emptySessionText = [
    "# Codex Worklog",
    "",
    "- Started: " + emptySessionDay + "T10:17:19+03:00",
    "- Workspace: fixture",
    "",
    "## Timeline",
    "",
  ].join("\n");
  const emptySessionRecord = {
    id: "session-" + createHash("sha256").update(emptySessionText).digest("hex"),
    day: emptySessionDay,
    text: emptySessionText,
  };
  put(join(review.worktree, reviewResult), reviewResultBytes);
  const submittedSources = [
    { name: reviewDiaryName, text: diary(reviewRecord.text) },
    { name: emptySessionName, text: emptySessionText },
  ];
  for (const { name, text } of submittedSources) {
    put(join(review.worktree, name), text);
  }
  git(review.worktree, "add", "-f", "--", reviewResult, ...submittedSources.map(source => source.name));
  git(review.worktree, "commit", "--no-gpg-sign", "-m", "test: add review fixture", "-m", "Task: " + review.task.id);
  const preview = cli(first, ["preview", review.task.id, "--compact"]);
  assert.ok(submittedSources.every(source => preview.paths.includes(source.name)),
    "Both legacy Worklog sources belong to the reviewed commit.");
  const submitted = cli(first, ["submit", review.task.id, "--compact"], {
    token: preview.token,
    message: preview.commitMessage,
    summary: "Fixture result saved",
    checks: ["Read review-result.txt."],
  });
  assert.equal(submitted.git.submission.sha, git(review.worktree, "rev-parse", "HEAD"));
  const reviewDiaries = submittedSources.map(({ name, text }) => {
    const blob = git(review.worktree, "rev-parse", "HEAD:" + name);
    assert.equal(readFileSync(join(review.worktree, name), "utf8"), text);
    assert.equal(git(review.worktree, "cat-file", "--filters", "--path=" + name, blob), text.replaceAll("\n", "\r\n").trim());
    return { name, text, blob };
  });
  const filed = ready(second, "Архив этой доски доступен");
  const failure = "Unrecognized Worklog diary filename: " + mixedUnknown;
  block(first, legacyReady.id, failure);
  block(first, legacyStarted.task.id, "IO_ERROR: " + failure);
  const rootDiary = join(source(first), date + ".md");
  block(first, held.id, "Unrecognized Worklog diary filename: " + rootDiary);
  block(first, unrelated.id, "Dependency unavailable.");
  cli(first, ["auto-queue"], { revision: 0, hold: [held.id] });
  put(join(legacyStarted.worktree, "fixture.txt"), "preserve this worktree\n");
  const partDiary = join(legacyStarted.worktree, ".dev-diary", "2025", "02", date + ".part-2.md");
  const firstRecords = [
    { id: "a".repeat(24), day: date, text: daily("a".repeat(24), "Mixed root record") },
    { id: "b".repeat(24), day: date, text: daily("b".repeat(24), "Mixed worktree part") },
    reviewRecord,
    emptySessionRecord,
  ];
  put(rootDiary, diary(firstRecords[0].text));
  put(partDiary, diary(firstRecords[1].text));
  const unknownText = "Unknown Markdown to preserve.\n";
  put(mixedUnknown, unknownText);
  const trackedDiaries = [[first, rootDiary], [legacyStarted.worktree, partDiary], [first, mixedUnknown]]
    .map(([project, path]) => {
      const name = relative(project, path).replaceAll("\\", "/");
      git(project, "add", "-f", "--", name);
      git(project, "ls-files", "--error-unmatch", "--", name);
      return { project, name, blob: git(project, "rev-parse", ":" + name) };
    });
  const old = [
    "# Codex Worklog",
    "",
    "- Started: 2025-02-22T10:17:19+03:00",
    "- Workspace: \u0060fixture\u0060",
    "",
    "## Timeline",
    "",
    "### 10:18 — Second board session",
    "",
    "- Outcome: The archive belongs to this board.",
    "",
    "<!-- codex-worklog-turn:1234567890abcdef -->",
    "",
  ].join("\n");
  const sessionDiary = join(source(second), date + "--101719--1234567890ab.md");
  put(sessionDiary, old);
  return {
    legacyReady, legacyStarted, held, unrelated, open, filed, rootDiary, partDiary,
    firstRecords, old, sessionDiary, resumable, resumeThread, draft, review, trackedDiaries, unknownText,
    submitted, reviewDiaries, emptySessionRecord, reviewResult, reviewResultBytes,
  };
}

async function saveEvidence(window, filename) {
  const contents = window.webContents;
  await contents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const devtools = contents.debugger;
  devtools.attach("1.3");
  try {
    const { data } = await devtools.sendCommand("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 1440, height: 900, scale: 1 },
    });
    const png = Buffer.from(data, "base64");
    assert.deepEqual(nativeImage.createFromBuffer(png).getSize(), { width: 1440, height: 900 });
    assert.ok(png.length > 1024 && png.length <= 4 * 1024 * 1024);
    writeFileSync(join(artifacts, filename), png);
  } finally {
    devtools.detach();
  }
}

async function run() {
  mkdirSync(profile);
  mkdirSync(appData);
  mkdirSync(runtimeTemp);
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = runtimeTemp;
  app.setPath("userData", profile);
  app.setPath("appData", appData);
  app.disableHardwareAcceleration();
  app.requestSingleInstanceLock = () => true;
  app.commandLine.appendSwitch("force-device-scale-factor", "1");
  writeFileSync(join(profile, "appearance.json"), JSON.stringify({ language: "ru", theme: "light" }));
  console.log("Preparing anonymized Git boards.");
  const fixture = seed();
  const chosen = [];
  let confirmAcceptance;
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [chosen.shift()] });
  dialog.showMessageBox = async (_window, options) => {
    assert.equal(options.buttons.length, 2);
    assert.equal(options.cancelId, 0);
    const detail = options.detail?.split("\n") ?? [];
    assert.ok(detail.includes(first), "Only a dialog for the fixture board can be confirmed.");
    if (options.type === "question") {
      assert.ok(detail.includes(fixture.review.task.id + " · " + fixture.review.task.title));
      assert.ok(confirmAcceptance, "Expected a native confirmation for the fixture submission.");
      confirmAcceptance();
      confirmAcceptance = undefined;
    } else {
      assert.equal(options.type, "warning");
    }
    return { response: 1 };
  };
  startDesktop();
  const window = await until(() => BrowserWindow.getAllWindows()[0], "Electron window");
  window.setContentSize(1440, 900, false);
  window.webContents.setBackgroundThrottling(false);
  window.webContents.setZoomFactor(1);
  const errors = [];
  window.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });
  const evaluate = code => window.webContents.executeJavaScript(code);
  const frame = () => evaluate("window.taskboard.bootstrap()");
  const notice = () => evaluate("document.querySelector('#notice').hidden ? '' : document.querySelector('#notice-message').textContent");
  async function open(project) {
    chosen.push(project);
    await evaluate("window.taskboard.menuAction('open-project')");
    await until(async () => (await frame()).project === project, "active board " + project);
  }
  async function closeMixedBoard() {
    await until(() => globalThis.worklogFixtureOperations(first) === 0, "finish mixed-board operations", 75_000,
      () => ({ operations: globalThis.worklogFixtureOperations(first) }));
    await evaluate("window.taskboard.closeTab(" + JSON.stringify(first) + ")");
    await until(async () => (await frame()).tabs.length === 1, "close mixed tab");
    await until(() => !globalThis.worklogFixtureWatch().includes(first), "release mixed-board subscription");
  }
  const show = (project, card) => cli(project, ["show", card.id]);
  const read = project => cli(project, ["worklog-read"], { month });
  await until(() => evaluate("Boolean(window.taskboard && document.querySelector('#app-menu button'))"), "board renderer");
  const viewport = await evaluate("[innerWidth, innerHeight]");
  assert.deepEqual(viewport, [1440, 900]);
  await open(first);
  await until(async () => (await notice()).includes("unknown.md"), "mixed worklog notice");
  check(window.webContents.getLastWebPreferences().sandbox, "Electron renderer sandbox is enabled.");
  check(await evaluate("document.querySelectorAll('#notice:not([hidden])').length === 1"), "Mixed board shows one notice.");
  check((await notice()).includes("Проверенная история доступна") && migrationStatus(first).complete === false,
    "Notice describes partial migration and the saved migration status remains incomplete.");
  check((await frame()).board.tasks.some(card => card.id === fixture.open.id && card.status === "ready"),
    "Independent ready card remains available while migration is incomplete.");
  check(show(first, fixture.legacyReady).status === "blocked" && show(first, fixture.legacyStarted.task).status === "blocked",
    "Legacy blocks remain until the source problem is resolved.");
  check(!existsSync(fixture.rootDiary) && !existsSync(fixture.partDiary) && existsSync(mixedUnknown),
    "Opening the board removes verified Git-tracked Markdown from the root and worktree.");
  assert.equal(readFileSync(mixedUnknown, "utf8"), fixture.unknownText);
  for (const { project, name, blob } of fixture.trackedDiaries) {
    assert.equal(git(project, "rev-parse", ":" + name), blob);
  }
  check(true, "The unknown tracked Markdown keeps its bytes, and all three Git index entries keep their blobs.");
  assert.deepEqual(read(first), fixture.firstRecords);
  check(true, "Public Worklog read returns exact IDs, days and texts for the root diary, two worktree parts and the empty session.");
  const partialRecovery = show(first, fixture.held);
  check(partialRecovery.status === "ready" && cli(first, ["auto-queue"]).held.includes(fixture.held.id),
    "The source that completed recovers its ready card while the independent unknown source remains; manual hold is retained.");
  await saveEvidence(window, "worklog-mixed-board.png");
  await open(second);
  await until(() => !existsSync(fixture.sessionDiary), "automatic migration of second board");
  await until(() => existsSync(archive(second)), "publication of second board archive");
  check((await frame()).tabs.length === 2 && !(await notice()), "Second board shares the profile and shows no migration notice.");
  const secondRecords = [{ id: "1234567890abcdef", day: date, text: fixture.old }];
  assert.deepEqual(read(second), secondRecords);
  assert.deepEqual(readArchive(second), secondRecords);
  check(true, "Second board has its own session record in its checked monthly archive, with original ID, day and Markdown.");
  check((await frame()).board.tasks.some(card => card.id === fixture.filed.id && card.title === fixture.filed.title),
    "Same task ID on the second board resolves to the second board.");
  await saveEvidence(window, "worklog-archive-board.png");
  await evaluate("window.taskboard.selectTab(" + JSON.stringify(first) + ")");
  await until(async () => (await notice()).includes("unknown.md"), "mixed board still owns the notice");
  await checkOperations(evaluate, fixture);
  verifyWriteFailure();
  const resumedCalls = () => providerEvents().filter(event => event.role === "executor" &&
    event.threadMethod === "thread/resume" && event.threadId === fixture.resumeThread);
  const resumedBeforeRecovery = resumedCalls().length;
  block(first, fixture.resumable.task.id, "IO_ERROR: Unrecognized Worklog diary filename: " + mixedUnknown);
  renameSync(mixedUnknown, join(scratch, "preserved-unknown.md"));
  await until(async () => !(await notice()) && readFixtureCard(fixture.legacyReady.id).status === "ready",
    "automatic recovery", 90_000, () => ({
      migration: migrationStatus(first),
      status: readFixtureCard(fixture.legacyReady.id).status,
    }));
  check(migrationStatus(first).complete, "Retry records the completed migration.");
  check(readFixtureCard(fixture.unrelated.id).blocked.reason === "Dependency unavailable.", "Independent block is preserved.");
  check(readFixtureCard(fixture.held.id).status === "ready",
    "The manual hold survives recovery.");
  const recovered = readFixtureCard(fixture.legacyStarted.task.id);
  check(recovered.status === "in_progress" && recovered.git.worktree === fixture.legacyStarted.worktree &&
    readFileSync(join(recovered.git.worktree, "fixture.txt"), "utf8") === "preserve this worktree\n",
    "The previously running task recovers its status, worktree and local data.");
  await until(() => providerEvents().some(event => event.role === "executor" &&
    event.threadMethod === "thread/start" && relative(fixture.legacyStarted.worktree, event.cwd) === ""),
    "automatically restored executor without a saved chat", 180_000, () => taskDiagnostic(fixture.legacyStarted.task.id));
  const resumed = await until(() => resumedCalls()[resumedBeforeRecovery],
    "automatically restored executor with its saved chat", 180_000, () => taskDiagnostic(fixture.resumable.task.id));
  check(relative(fixture.resumable.worktree, resumed.cwd) === "",
    "A recovered executor with a saved chat automatically resumes that thread in the same worktree.");
  const controls = cli(first, ["auto-queue"]);
  check(controls.held.includes(fixture.held.id) &&
    !providerEvents().some(event => event.role === "executor" && event.cwd.endsWith(fixture.held.id)),
    "The restored executor reaches the provider automatically and the held card remains idle.");
  await until(() => existsSync(archive(first)), "mixed board archive");
  assert.deepEqual(read(first), fixture.firstRecords);
  assert.deepEqual(readArchive(first), fixture.firstRecords);
  check(true, "Retry and archive preserve all four mixed-board entries without duplicates.");
  await until(() => providerEvents().every(event => !isRunning(event.pid)), "fixture provider processes to exit");
  check(true, "All fixture providers used by the run exit after their turns.");
  check(errors.length === 0, "Renderer reports no JavaScript errors.");
  await closeMixedBoard();
  check(globalThis.worklogFixtureWatch().includes(second), "Closing the mixed board releases its watcher and retains the other watcher.");
  await open(first);
  check((await frame()).tabs.length === 2 && !(await notice()), "Reopening the cleaned board preserves notice and tab isolation.");
  const boardCommand = (name, id, input) => {
    const args = [JSON.stringify(name), id === undefined ? "undefined" : JSON.stringify(id)];
    if (input !== undefined) {
      args.push(JSON.stringify(input));
    }
    return evaluate("window.taskboard.command(" + args.join(", ") + ")");
  };
  await checkAcceptance(boardCommand, fixture, async (input, beforeConfirmation) => {
    confirmAcceptance = beforeConfirmation;
    const reply = await boardCommand("accept", fixture.review.task.id, input);
    assert.equal(confirmAcceptance, undefined, "Acceptance used the native fixture confirmation.");
    return reply;
  });
  for (const { name, text, blob } of fixture.reviewDiaries) {
    assert.equal(readFileSync(join(first, name), "utf8"), text.replaceAll("\n", "\r\n"));
    assert.equal(git(first, "rev-parse", ":" + name), blob);
  }
  check(true, "Accepting the exact tree recreates the tracked journal with CRLF in the project root.");

  await closeMixedBoard();
  assert.ok(globalThis.worklogFixtureWatch().includes(second));
  await open(first);
  await until(() => {
    const status = migrationStatus(first);
    const migrated = fixture.reviewDiaries.every(({ name }) => !existsSync(join(first, name)) &&
      status.sources.some(entry => entry.removed && entry.verified === 1 && entry.source.replaceAll("\\", "/") === name));
    return status.complete && migrated;
  }, "automatically remove the checked-out journals after reopening", 75_000, () => migrationStatus(first));
  const { tabs, board } = await frame();
  assert.equal(tabs.length, 2);
  assert.equal(board.worklogMigrationIssue, undefined);
  assert.equal(await notice(), "");
  assert.ok(globalThis.worklogFixtureWatch().includes(first));
  assert.ok(globalThis.worklogFixtureWatch().includes(second));
  assert.deepEqual(migrationStatus(first).issues, []);
  for (const { name, blob } of fixture.reviewDiaries) {
    assert.equal(git(first, "rev-parse", ":" + name), blob);
  }
  check(true, "Reopening starts a new watcher and cleans the root checkout without a false Worklog conflict or an index change.");
  const currentRecords = read(first);
  const archivedRecords = readArchive(first);
  assert.deepEqual(currentRecords, fixture.firstRecords);
  assert.deepEqual(archivedRecords, fixture.firstRecords);
  assert.deepEqual(read(second), secondRecords);
  assert.deepEqual(errors, []);
  check(true, "Reimporting the CRLF checkout preserves every original block and its exact text in SQLite and the archive.");
  for (const records of [currentRecords, archivedRecords]) {
    const emptySessions = records.filter(record => record.id.startsWith("session-"));
    assert.deepEqual(emptySessions, [fixture.emptySessionRecord]);
  }
  check(true, "The reopened board retains exactly one turnless historical session with its original ID and LF text.");
}

async function checkAcceptance(boardCommand, fixture, accept) {
  const { review, submitted, reviewDiaries, reviewResult, reviewResultBytes } = fixture;
  const { worktree } = review;
  const { id, git: { submission: { sha } } } = submitted;
  const reviewFile = join(worktree, reviewResult);
  const unrelatedEdit = "Retain this unrelated local edit.\n";
  const request = async (name, cardId, input) => {
    const reply = await boardCommand(name, cardId, input);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.data;
  };
  const reviewState = () => request("review", id, { compact: true });
  const queueState = () => cli(first, ["review-queue"]).find(card => card.id === id);
  const cleanupWhenIdle = () => until(async () => {
    const reply = await boardCommand("cleanup", id);
    return reply.ok || reply.error.code !== "WORKTREE_IN_USE" ? reply : undefined;
  }, "release accepted task resources for cleanup", 75_000);

  assert.equal(git(worktree, "rev-parse", "HEAD"), sha);
  for (const { name, blob } of reviewDiaries) {
    assert.equal(git(worktree, "rev-parse", ":" + name), blob);
  }
  assert.deepEqual(git(worktree, "status", "--short").split(/\r?\n/).map(line => line.trim()).sort(),
    reviewDiaries.map(({ name }) => "D " + name).sort());
  check(reviewDiaries.every(({ name }) => !existsSync(join(worktree, name))),
    "The committed legacy diaries are removed before acceptance and their index blobs are unchanged.");

  const current = await reviewState();
  assert.equal(current.submitted, sha);
  assert.equal(queueState().status, "clean");
  check(current.stale === false && current.awaitingHumanAcceptance,
    "The submission and review queue remain current after the confirmed Worklog deletion.");
  const { revision, targetHead, reviewModeVersion } = current;
  const decision = { revision, targetHead, reviewModeVersion };
  const stale = await accept(decision, () => {
    put(reviewFile, unrelatedEdit);
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "STALE_SUBMISSION");
  assert.equal(readFixtureCard(id).status, "review");
  assert.equal(git(first, "rev-parse", "HEAD"), targetHead);
  assert.equal(readFileSync(reviewFile, "utf8"), unrelatedEdit);
  check((await reviewState()).stale === true && queueState().status === "stale",
    "A tracked edit made during native confirmation is visible, blocks acceptance and remains intact.");

  put(reviewFile, reviewResultBytes);
  // The root's staged diary entries served the migration checks above. Drop these
  // fixture-only entries to present a clean integration target.
  const rootEntries = fixture.trackedDiaries.filter(entry => entry.project === first);
  git(first, "reset", "--quiet", "HEAD", "--", ...rootEntries.map(entry => entry.name));
  assert.equal(git(first, "status", "--porcelain", "--untracked-files=no"), "");
  const rulesPath = join(first, "AGENTS.md");
  const rulesBeforeAcceptance = existsSync(rulesPath) ? readFileSync(rulesPath) : undefined;
  // Keep the accepted worktree available until the fixture has a local change
  // for its explicit cleanup check. The board watcher also schedules cleanup.
  git(first, "worktree", "lock", worktree);
  try {
    const accepted = await accept(decision, () => {});
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.data.status, "done");
    assert.equal(git(first, "rev-parse", "HEAD"), accepted.data.git.accepted);
    assert.equal(git(first, "rev-parse", "HEAD^{tree}"), git(worktree, "rev-parse", sha + "^{tree}"));
    for (const { name, blob } of reviewDiaries) {
      assert.equal(git(worktree, "rev-parse", ":" + name), blob);
    }
    if (rulesBeforeAcceptance) {
      assert.deepEqual(readFileSync(rulesPath), rulesBeforeAcceptance);
    }
    check(reviewDiaries.every(({ name }) => !existsSync(join(worktree, name))),
      "Native acceptance integrates the submitted tree without restoring the migrated worktree diaries.");
    put(reviewFile, unrelatedEdit);
  } finally {
    git(first, "worktree", "unlock", worktree);
  }

  const status = await request("cleanup-status", id);
  assert.equal(status.reason, "DIRTY_WORKTREE");
  assert.ok(status.entries.some(entry => entry.includes(reviewResult)));
  const dirty = await cleanupWhenIdle();
  assert.equal(dirty.ok, false);
  assert.equal(dirty.error.code, "DIRTY_WORKTREE");
  assert.equal(readFileSync(reviewFile, "utf8"), unrelatedEdit);
  check(reviewDiaries.every(({ name }) => !existsSync(join(worktree, name))),
    "Cleanup reports and preserves the unrelated edit without restoring the migrated diaries.");

  put(reviewFile, reviewResultBytes);
  const clean = await request("cleanup-status", id);
  assert.equal(clean.reason, undefined);
  const cleaned = await cleanupWhenIdle();
  assert.equal(cleaned.ok, true, JSON.stringify(cleaned));
  assert.equal(existsSync(worktree), false);
  check(!git(first, "for-each-ref", "--format=%(refname)", submitted.git.branch),
    "Normal cleanup removes the accepted worktree and branch once only the confirmed Worklog deletion remains.");
}

async function checkOperations(evaluate, fixture) {
  const launch = id => evaluate("window.taskboard.launchTask(" + JSON.stringify(id) + ", {})");
  const fresh = await launch(fixture.open.id);
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  await until(() => providerEvents().some(event => event.role === "executor" &&
    event.threadMethod === "thread/start" && event.cwd.endsWith(fixture.open.id)),
    "new executor turn", 90_000, () => taskDiagnostic(fixture.open.id));
  check(existsSync(mixedUnknown), "A new executor reaches its provider turn with the unknown source present.");
  const continued = await launch(fixture.resumable.task.id);
  assert.equal(continued.ok, true, JSON.stringify(continued));
  await until(() => providerEvents().some(event => event.role === "executor" &&
    event.threadMethod === "thread/resume" && event.threadId === fixture.resumeThread),
    "resumed executor turn", 90_000, () => taskDiagnostic(fixture.resumable.task.id));
  check(existsSync(mixedUnknown), "An executor resumes its saved thread with the unknown source present.");
  await until(() => providerEvents().some(event => event.role === "draft"),
    "draft discussion turn", 75_000, () => taskDiagnostic(fixture.draft.id));
  await until(() => cli(first, ["show", fixture.draft.id]).awaitingAnswer === false, "persisted draft discussion");
  check(existsSync(mixedUnknown), "Draft discussion reaches its provider and saves the result while migration is incomplete.");
  cli(first, ["settings"], { reviewMode: "reviewer-human" });
  await until(() => providerEvents().some(event => event.role === "review"),
    "reviewer turn", 75_000, () => taskDiagnostic(fixture.review.task.id));
  await until(() => cli(first, ["review", fixture.review.task.id, "--compact"]).reviewerApproval,
    "saved independent review", 75_000, () => taskDiagnostic(fixture.review.task.id));
  check(existsSync(mixedUnknown), "Independent review reaches its provider and saves approval while migration is incomplete.");
}

function verifyWriteFailure() {
  const project = join(scratch, "unavailable-journal");
  mkdirSync(project);
  cli(project, ["init"], { git: false });
  const storagePath = join(project, ".tasks", "worklog");
  writeFileSync(storagePath, "A plain file prevents creation of a SQLite journal.\n");
  const storage = worklogStorage(project);
  const record = {
    threadId: "1234",
    turnId: "5678",
    stamp: date + " 10:30 +03:00",
    role: "executor",
    submission: {
      language: "en",
      entries: [{
        title: "Fixture write",
        context: ["The journal directory is unavailable."],
        timeline: [{ time: null, items: ["Reproduced the write failure."] }],
        changes: ["A fake file temporarily occupied the journal directory."],
        decisions: ["Retry after removing the fake file."],
        checks: ["Checked that the write failed explicitly."],
        next_steps: ["None."],
      }],
    },
  };
  assert.throws(() => storage.persist(record), error => error.code === "INVALID_STORAGE_PATH" &&
    error.message.includes("worklog"));
  unlinkSync(storagePath);
  assert.equal(storage.persist(record).recorded, true);
  check(true, "A genuine Worklog storage error is explicit and the staged record can be retried after repair.");
}

const testedHashes = sourceHashes();
void run().then(() => {
  assert.deepEqual(sourceHashes(), testedHashes, "The tested files changed while Electron was running.");
  writeFileSync(join(artifacts, "worklog-electron.txt"), [
    "T-0405 / Windows Electron",
    "Command: node scripts/check-worklog-migration.mjs --artifacts .tasks/qa/T-0405",
    "Windows " + release() + " / Node host " + command(node, ["--version"], scratch).stdout.trim() +
      " / Electron Node " + process.version + " / Electron " + process.versions.electron + " / Chromium " + process.versions.chrome,
    "Task base: 3c709aed8553a5442b0cac8e22d9ea357122caf4",
    "Test checkout HEAD: " + git(root, "rev-parse", "HEAD"),
    "SHA-256 of checked-out source bytes at start and completion:",
    ...testedHashes,
    "Снимки Chromium CDP с фактическим размером области 1440×900, sandbox включён.",
    "Сценарий использует локальный тестовый Codex App Server. Linux, macOS и установка из пакета не проверялись.",
    "",
    ...checks.map(label => "PASS " + label),
    "",
  ].join("\n"));
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
