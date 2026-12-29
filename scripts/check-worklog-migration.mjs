import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { worklogMonth, writeWorklogBlocks } from "../src/cli/worklog-sqlite.ts";
import { worklogStorage } from "../src/desktop/board-worklog.ts";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = await electronCheck(import.meta.url, "worklog-migration", 1_500_000);
const legacyBackups = process.argv.includes("--legacy-backup");
const checksumRestore = process.argv.includes("--checksum-restore");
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
const conflictBoard = join(scratch, "conflict-board");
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
  "src/cli/acceptance.ts", "src/cli/main.ts", "src/cli/model.ts", "src/cli/submission.ts", "src/cli/worklog-migration.ts",
  "src/cli/worklog-sqlite.ts", "src/cli/worktree.ts",
  "src/desktop/board-actions.ts", "src/desktop/board-runtime.ts", "src/desktop/board-worklog.ts",
  "src/desktop/codex-chat.ts", "src/desktop/codex-run.ts", "src/desktop/main.ts",
  "src/desktop/renderer.js", "src/desktop/locales/ru.json", "src/desktop/locales/en.json",
  "scripts/check-worklog-migration.mjs", "src/desktop/localization.cjs",
  "scripts/electron-check.mjs", "scripts/electron-check-windows.ps1",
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

function testedGitSnapshot() {
  assert.equal(git(root, "status", "--porcelain"), "", "Use a clean checkout for the backup check.");
  const head = git(root, "rev-parse", "HEAD");
  const tree = git(root, "rev-parse", "HEAD^{tree}");
  const parents = git(root, "show", "-s", "--format=%P", head);
  const objectFormat = git(root, "rev-parse", "--show-object-format");
  const blobs = testedPaths.map(file => {
    const blob = git(root, "rev-parse", head + ":" + file);
    const fromCheckout = git(root, "hash-object", "--path=" + file, file);
    assert.equal(fromCheckout, blob, "Checkout differs from its Git blob after Git filters: " + file);
    return blob + "  " + file;
  });
  return { head, tree, parents, objectFormat, blobs };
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
  let mainSource = source(desktop);
  if (checksumRestore) {
    const constructor = "const window = new BrowserWindow({";
    const show = "state.window.show();\n  state.window.focus();";
    assert.ok(mainSource.includes(constructor) && mainSource.includes(show));
    mainSource = mainSource.replace(constructor, constructor + "\n    show: false,").replace(show, "");
  }
  const main = compile("main-under-test.mjs", mainSource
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

function seedBoards(boards = [[first, "Смешанная доска"], [second, "Архивная доска"]]) {
  for (const [project, name] of boards) {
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
}

function seed() {
  seedBoards();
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

function sessionCopy(project, day, time, suffix, turns) {
  const path = join(project, ".tasks", "worklog", "markdown-backup",
    day + "--" + time.replaceAll(":", "") + "--" + suffix + ".md");
  const header = "# Codex Worklog\n\n- Started: " + day + "T" + time + "+03:00\n\n## Timeline\n\n";
  const records = turns.map(({ id, stamp, title }, index) => ({
    id,
    day: stamp.slice(0, 10),
    text: (index === 0 ? header : "") + "### " + stamp + " — " + title + "\n\n" +
      "An anonymized historical turn.\n\n<!-- codex-worklog-turn:" + id + " -->\n",
  }));
  return { path, records, contents: records.map(record => record.text).join("\n") };
}

function replaceStoredText(path, id, expected, replacement) {
  const database = new DatabaseSync(path);
  try {
    const update = database.prepare("UPDATE blocks SET text = ? WHERE id = ? AND text = ?");
    assert.equal(Number(update.run(replacement, id, expected).changes), 1);
  } finally {
    database.close();
  }
}

function seedDiagnosticBackups() {
  const day = worklogMonth() + "-01";
  const verification = sessionCopy(first, day, "13:00:00", "abcdefabcdef", [
    { id: "8".repeat(16), stamp: day + "T13:01+03:00", title: "Stored row for verification" },
  ]);
  const original = verification.records[0];
  const damagedText = original.text.replace("Stored row for verification", "Damaged SQLite row");
  const database = writeWorklogBlocks(join(first, ".tasks", "worklog"), [original]).path;
  replaceStoredText(database, original.id, original.text, damagedText);
  put(verification.path, verification.contents);

  const complete = sessionCopy(first, day, "14:00:00", "abcdefabcdef", [
    { id: "9".repeat(16), stamp: day + "T14:01+03:00", title: "Turn recovered from a verified source" },
  ]);
  const hash = createHash("sha256").update(complete.contents).digest("hex");
  const temporary = {
    path: join(dirname(complete.path), "." + hash + ".md.01234567-89ab-4cde-8f01-23456789abcd.tmp"),
    contents: Buffer.from(complete.contents).subarray(0, 100),
  };
  put(temporary.path, temporary.contents);
  return { verification, database, damagedText, complete, temporary };
}

function seedLegacyBackups() {
  seedBoards();
  const firstCard = ready(first, "Готовая карточка первой доски");
  const secondCard = ready(second, "Готовая карточка второй доски");
  cli(first, ["auto-queue"], { revision: 0, hold: [firstCard.id] });
  const march = "2025-03-01";
  const firstTurn = { id: "1".repeat(16), stamp: date + "T10:17+03:00", title: "Already in SQLite" };
  const mixed = sessionCopy(first, date, "10:16:19", "abcdef123456", [
    firstTurn,
    { id: "2".repeat(16), stamp: date + "T10:18+03:00", title: "First missing turn" },
    { id: "3".repeat(16), stamp: date + "T10:20+03:00", title: "Second missing turn" },
  ]);
  const conflict = sessionCopy(first, date, "11:16:19", "123456abcdef", [
    { id: "4".repeat(16), stamp: date + "T11:17+03:00", title: "Mismatching copy" },
  ]);
  const savedConflict = { ...conflict.records[0], text: conflict.records[0].text.replace("Mismatching copy", "Saved version") };
  const unknown = { path: join(first, ".tasks", "worklog", "markdown-backup", date + "--121719--abcdefabcdef.md"),
    contents: "Unrecognized Markdown in a correctly named legacy copy.\n" };
  const single = sessionCopy(second, date, "09:16:19", "fedcba123456", [
    { id: "5".repeat(16), stamp: date + "T09:17+03:00", title: "Committed before interruption" },
    { id: "6".repeat(16), stamp: march + "T09:18+03:00", title: "Only copy of the March turn" },
  ]);
  const hashedText = daily("7".repeat(24), "Record from a SHA-256 backup");
  const hashedContents = diary(hashedText);
  const backups = join(second, ".tasks", "worklog", "markdown-backup");
  const hashed = { path: join(backups, createHash("sha256").update(hashedContents).digest("hex") + ".md"),
    contents: hashedContents };
  const badHash = { path: join(backups, "f".repeat(64) + ".md"), contents: hashedContents };
  put(single.path, single.contents);
  const migration = new URL("../src/cli/worklog-migration.ts", import.meta.url).href;
  const interruption = command(node, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    import { migrateWorklog } from ${JSON.stringify(migration)};
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      const result = exec.call(this, sql);
      if (sql === "COMMIT") process.exit(46);
      return result;
    };
    migrateWorklog(process.argv[1]);
  `, second], scratch);
  assert.equal(interruption.status, 46, interruption.stdout + interruption.stderr);
  assert.equal(readFileSync(single.path, "utf8"), single.contents);
  assert.deepEqual(cli(second, ["worklog-read"], { month }), [single.records[0]]);
  assert.deepEqual(cli(second, ["worklog-read"], { month: march.slice(0, 7) }), []);
  check(true, "Actual process interruption after February COMMIT preserves the only named copy and leaves March unwritten.");
  const impediment = join(second, ".tasks", "worklog", march.slice(0, 7) + ".sqlite");
  put(impediment, "The March database is temporarily unavailable.\n");
  for (const file of [mixed, conflict, unknown, hashed, badHash]) {
    put(file.path, file.contents);
  }
  writeWorklogBlocks(join(first, ".tasks", "worklog"), [mixed.records[0], savedConflict]);
  const diagnostics = seedDiagnosticBackups();
  return { firstCard, secondCard, mixed, conflict, savedConflict, unknown, single, hashed, badHash, impediment,
    hashedRecord: { id: "7".repeat(24), day: date, text: hashedText }, diagnostics };
}

function checksumBackup(project, contents) {
  const sha256 = createHash("sha256").update(contents).digest("hex");
  const path = join(project, ".tasks", "worklog", "markdown-backup", sha256 + ".md");
  put(path, contents);
  return { path, contents };
}

function prefixRecord(session, turn, title) {
  const id = createHash("sha256").update([session, turn, 0].join("\0")).digest("hex").slice(0, 24);
  const text = [
    "<!-- codex-worklog-entry:" + id + " -->",
    "## " + title,
    "",
    "<!-- codex-worklog-session:" + session + " turn:" + turn + " -->",
    "",
    "Обезличенный текст журнала.",
    "",
  ].join("\n");
  return { id, day: date, text };
}

function seedChecksumRestore() {
  seedBoards([
    [first, "Подтверждённый перенос"],
    [second, "Неоднозначная граница"],
    [conflictBoard, "Конфликт идентификатора"],
  ]);
  ready(first, "Карточка на доске после переноса");
  ready(second, "Карточка на доске с диагностикой");
  ready(conflictBoard, "Карточка на доске с конфликтом");
  const restored = [
    prefixRecord("fixture-session", "first-turn", "Первая подтверждённая запись"),
    prefixRecord("fixture-session", "second-turn", "Вторая подтверждённая запись"),
  ];
  const clean = checksumBackup(first, diary(restored.map(record => record.text).join("\n")));
  writeWorklogBlocks(join(first, ".tasks", "worklog"), [restored[0]]);

  const confirmed = prefixRecord("fixture-session", "confirmed-turn", "Подтверждённая часть копии");
  const unbound = prefixRecord("fixture-session", "unbound-turn", "Неоднозначная запись");
  const left = "a".repeat(24);
  const right = "b".repeat(24);
  const ambiguous = checksumBackup(second, diary(confirmed.text + "\n" +
    unbound.text.replace(unbound.id, left) + "\n<!-- codex-worklog-entry:" + right + " -->\n"));

  const existingId = "c".repeat(24);
  const pendingId = "d".repeat(24);
  const independentId = "e".repeat(24);
  const existing = { id: existingId, day: date, text: daily(existingId, "Исходная запись в SQLite") };
  const independent = { id: independentId, day: date, text: daily(independentId, "Независимый источник") };
  // A clean closing marker now permits both versions. Keep this boundary unresolved.
  const uncertain = daily(existingId, "Конфликтующий текст") + "Текст после маркера\n";
  const conflict = checksumBackup(conflictBoard,
    diary(daily(pendingId, "Новая запись того же месяца") + "\n" + uncertain));
  const otherSource = checksumBackup(conflictBoard, diary(independent.text));
  writeWorklogBlocks(join(conflictBoard, ".tasks", "worklog"), [existing]);
  return { restored, clean, confirmed, ambiguous, existing, pendingId, independent, conflict, otherSource };
}

async function verifyChecksumRestore(fixture, { window, evaluate, frame, notice, open, close, errors }) {
  async function expectIssue(project, source, reason) {
    return until(async () => {
      const { board } = await frame();
      const issue = board.worklogMigrationIssue;
      if (issue?.reason !== reason || basename(issue.source) !== basename(source.path)) return;
      if ((await notice()).includes(basename(source.path))) return issue;
    }, "migration notice for " + project);
  }
  async function expectRows(project, expected) {
    const records = cli(project, ["worklog-read"], { month });
    assert.deepEqual(records, expected);
    const live = join(project, ".tasks", "worklog", month + ".sqlite");
    await until(() => existsSync(archive(project)) && !existsSync(live), "verified archive " + project);
    assert.deepEqual(readArchive(project), expected);
  }

  check(window.webContents.getLastWebPreferences().sandbox, "Изоляция процесса Chromium включена.");
  assert.equal(window.isVisible(), false);
  await open(first);
  await until(() => !existsSync(fixture.clean.path) && migrationStatus(first).complete, "verified cleanup");
  const source = migrationStatus(first).sources.find(row => basename(row.source) === basename(fixture.clean.path));
  assert.equal(source?.verified, 2);
  assert.equal(source.removed, true);
  assert.equal(await notice(), "");
  await expectRows(first, fixture.restored);
  await saveEvidence(window, "worklog-checksum-restored.png");
  check(true, "Полная сверка двух записей по ID, дате и тексту удалила копию. Ранее импортированный ID остался в одном экземпляре.");

  await open(second);
  const ambiguity = await expectIssue(second, fixture.ambiguous, "boundary");
  assert.match(ambiguity.message, /ambiguous/i);
  assert.match(await notice(), /Не удалось однозначно связать все маркеры/);
  assert.equal(readFileSync(fixture.ambiguous.path, "utf8"), fixture.ambiguous.contents);
  const { id } = fixture.confirmed;
  assert.match(fixture.confirmed.text, /^<!-- codex-worklog-entry:/);
  await expectRows(second, [fixture.confirmed]);
  check(true, "Маркер перед заголовком подтверждён SHA-256 от session, turn и номера 0. В SQLite присутствует только ID " +
    id + ". Неоднозначная граница и крайний маркер сохраняются в исходной копии.");
  await saveEvidence(window, "worklog-checksum-ambiguous.png");

  const draft = plannedDraft({ title: "Новая карточка при диагностике Worklog" });
  const added = await evaluate("window.taskboard.command('create', undefined, " + JSON.stringify(draft) + ")");
  assert.equal(added.ok, true, JSON.stringify(added));
  await until(async () => (await frame()).board.tasks.some(card => card.title === draft.title),
    "create card while migration is incomplete");
  check(true, "Обычная команда доски создаёт карточку при неполном переносе Worklog.");

  await open(conflictBoard);
  const conflict = await expectIssue(conflictBoard, fixture.conflict, "conflict");
  assert.equal(conflict.id, fixture.existing.id);
  assert.ok((await notice()).includes(conflict.id));
  await until(() => !existsSync(fixture.otherSource.path), "cleanup independent source");
  await expectRows(conflictBoard, [fixture.existing, fixture.independent]);
  assert.equal(readFileSync(fixture.conflict.path, "utf8"), fixture.conflict.contents);
  check(true, "Конфликт " + conflict.id + " сохранил текущую запись SQLite и копию. ID " + fixture.pendingId +
    " из того же месяца отсутствует, независимый источник импортирован и очищен.");

  await close(first);
  await open(first);
  assert.equal(await notice(), "");
  assert.equal(existsSync(fixture.clean.path), false);
  await expectRows(first, fixture.restored);
  check(true, "Повторное открытие очищенной доски сохранило точные записи и отсутствие предупреждения.");

  await close(second);
  await open(second);
  await expectIssue(second, fixture.ambiguous, "boundary");
  assert.equal(readFileSync(fixture.ambiguous.path, "utf8"), fixture.ambiguous.contents);
  await expectRows(second, [fixture.confirmed]);
  check(true, "Повтор неоднозначного переноса оставил один подтверждённый блок и сохранил исходную копию.");

  await close(conflictBoard);
  await open(conflictBoard);
  const repeated = await expectIssue(conflictBoard, fixture.conflict, "conflict");
  assert.equal(repeated.id, fixture.existing.id);
  assert.equal(readFileSync(fixture.conflict.path, "utf8"), fixture.conflict.contents);
  assert.equal(existsSync(fixture.otherSource.path), false);
  await expectRows(conflictBoard, [fixture.existing, fixture.independent]);
  assert.deepEqual(errors, []);
  assert.equal(window.isVisible(), false);
  check(true, "Повтор конфликта сохранил проверенную историю без дублей и не записал соседний блок.");
}

async function verifyDiagnosticBackups(fixture, { window, frame, notice, expectNotice, read }) {
  const { verification, database, damagedText, complete, temporary } = fixture;
  const original = verification.records[0];
  const diagnosticMonth = original.day.slice(0, 7);
  const expectedRecords = [original, ...complete.records];
  const expectedIds = new Set(expectedRecords.map(block => block.id));
  const readFixture = () => read(first, diagnosticMonth).filter(block => expectedIds.has(block.id));
  await expectNotice("Проверка записи " + original.id + " в SQLite не пройдена.");
  assert.ok((await notice()).includes(basename(verification.path)));
  assert.equal((await frame()).board.worklogMigrationIssue.reason, "verification");
  assert.deepEqual(readFileSync(verification.path), Buffer.from(verification.contents));
  assert.deepEqual(readFixture(), [{ ...original, text: damagedText }]);
  await saveEvidence(window, "worklog-legacy-verification.png");
  check(true, "The Russian SQLite verification notice identifies the record and backup. The backup stays byte for byte and the damaged row is not overwritten.");
  replaceStoredText(database, original.id, damagedText, original.text);

  await expectNotice("У временной копии нет подтверждённого источника.");
  assert.ok((await notice()).includes(basename(temporary.path)));
  assert.equal((await frame()).board.worklogMigrationIssue.reason, "orphaned_backup");
  assert.equal(existsSync(verification.path), false);
  assert.deepEqual(readFixture(), [original]);
  assert.deepEqual(readFileSync(temporary.path), temporary.contents);
  await saveEvidence(window, "worklog-legacy-orphaned-backup.png");
  check(true, "After repairing SQLite, automatic retry verifies and removes its backup without duplicating the row. The distinct Russian notice identifies the orphaned temporary copy and its bytes are preserved.");
  put(complete.path, complete.contents);
  await until(async () => !(await notice()) && !existsSync(temporary.path) &&
    !existsSync(complete.path) && migrationStatus(first).complete, "automatic retry after the verified source appears");
  assert.deepEqual(readFixture(), expectedRecords);
  check(true, "After the matching complete source appears, automatic retry saves its exact SQLite record, removes both verified copies and clears the warning.");
}

async function verifyMixedDaily({ window, close, open, frame, notice, read }) {
  const day = "2025-10-15";
  const calendarMonth = "2025-10";
  const folder = join(first, ".tasks", "worklog", "2025", "10");
  const diaryPath = join(folder, day + ".md");
  const partPath = join(folder, day + ".part-2.md");
  const heading = "# Codex Worklog — " + day + "\n\n";
  const makeRecord = (id, title, body, headingSeparator = " ") => ({
    id,
    day,
    text: [
      "##" + headingSeparator + title,
      "",
      "<!-- codex-worklog-session:fixture turn:fixture-" + id + " -->",
      "",
      "### Context",
      "",
      body,
      "",
      "<!-- codex-worklog-entry:" + id + " -->",
      "",
    ].join("\n"),
  });
  const stamped = makeRecord(
    "a".repeat(24), day + " 10:17 +03:00 — Explicit stamp", "Anonymized stamped entry.", "  ",
  );
  const historical = makeRecord("b".repeat(24), "2026 - Q1 - QA", "Anonymized entry without a time.");
  const part = makeRecord(
    "c".repeat(24), day + " 11:25 +03:00 — Diary part", "Anonymized entry in a diary part.", "\t",
  );
  const underscored = makeRecord(
    "d".repeat(24), day + " 12:26 +03:00 — Repaired separator", "Anonymized entry with a repaired separator.",
  );
  const misspelled = makeRecord(
    "e".repeat(24), day + " 13:27 +03:00 — Repaired digits", "Anonymized entry with repaired date and time.",
  );
  const misspelledJoined = makeRecord(
    "f".repeat(24),
    day + " 14:28 +03:00 — Repaired month and separator",
    "Anonymized entry with a repaired month and a restored space before its clock.",
  );
  const underscoredDate = makeRecord(
    "f0".repeat(12),
    day + " 15:29 +03:00 — Repaired date separator",
    "Anonymized entry with the hyphen between the month and day restored.",
  );
  const spacedMonthDay = makeRecord(
    "f1".repeat(12),
    day + " 16:30 +03:00 — Repaired month and day separator",
    "Anonymized entry with the hyphen between the month and day restored.",
  );
  const spacedYearMonth = makeRecord(
    "f2".repeat(12),
    day + " 17:31 +03:00 — Repaired year and month separator",
    "Anonymized entry with the hyphen between the year and month restored.",
  );
  const joinedYearMonth = makeRecord(
    "f3".repeat(12),
    day + " 18:32 +03:00 — Restored year and month separator",
    "Anonymized entry with the missing hyphen between the year and month added.",
  );
  const shortYear = makeRecord(
    "f4".repeat(12),
    day + " 19:33 +03:00 — Restored four-digit year",
    "Anonymized entry with the missing first digit of its year restored.",
  );
  const mixed = heading + stamped.text + "\n" + historical.text;
  const joinedDateTime = mixed.replace(day + " 10:17", "2025-10-1610:17");
  const wrongSeparator = heading + part.text.replace("##\t", "##\u00a0");
  const damagedParts = [
    {
      path: join(folder, day + ".part-3.md"),
      contents: heading + underscored.text.replace(day + " 12:26", "2025-10-16_12:26"),
      repair: heading + underscored.text,
      diagnostic: "An underscore between the date and clock gets the Russian timestamp notice. The diary part stays byte for byte and its ID is absent from SQLite.",
      screenshot: "worklog-daily-underscore.png",
    },
    {
      path: join(folder, day + ".part-4.md"),
      contents: heading + misspelled.text.replace(day + " 13:27", "2025-1l-16 13.27"),
      repair: heading + misspelled.text,
      diagnostic: "A letter in the month and a dot in the clock get the Russian timestamp notice. The diary part stays byte for byte and its ID is absent from SQLite.",
    },
    {
      path: join(folder, day + ".part-5.md"),
      contents: heading + misspelledJoined.text.replace(day + " 14:28", "2025-1l-1614:28"),
      repair: heading + misspelledJoined.text,
      diagnostic: "A letter in the month and a clock joined to the date get the Russian timestamp notice. The diary part stays byte for byte and its ID is absent from SQLite.",
      screenshot: "worklog-daily-letter-joined.png",
    },
    {
      path: join(folder, day + ".part-6.md"),
      contents: heading + underscoredDate.text.replace(day + " 15:29", "2025-10_16 15:29"),
      repair: heading + underscoredDate.text,
      diagnostic: "An underscore between the month and day gets the Russian timestamp notice. The diary part stays byte for byte and its ID is absent from SQLite.",
      screenshot: "worklog-daily-date-underscore.png",
    },
    {
      path: join(folder, day + ".part-7.md"),
      contents: heading + spacedMonthDay.text.replace(day + " 16:30", "2025-10 16 16:30"),
      repair: heading + spacedMonthDay.text,
      diagnostic: "A space between the month and day gets the Russian timestamp notice. The diary part stays byte for byte and its ID is absent from SQLite.",
      screenshot: "worklog-daily-date-space.png",
    },
    {
      path: join(folder, day + ".part-8.md"),
      contents: heading + spacedYearMonth.text.replace(day + " 17:31", "2025 10-16 17:31"),
      repair: heading + spacedYearMonth.text,
      diagnostic: "A space between the year and month gets the Russian timestamp notice. The diary part stays byte for byte and its ID is absent from SQLite.",
    },
    {
      path: join(folder, day + ".part-9.md"),
      contents: heading + joinedYearMonth.text.replace(day + " 18:32", "202510-16 18:32"),
      repair: heading + joinedYearMonth.text,
      diagnostic: "A missing separator between the year and month gets the Russian timestamp notice. The diary part stays byte for byte and its ID is absent from SQLite.",
      screenshot: "worklog-daily-joined-year-month.png",
    },
    {
      path: join(folder, day + ".part-10.md"),
      contents: heading + shortYear.text.replace(day + " 19:33", "025-10-16 19:33"),
      repair: heading + shortYear.text,
      diagnostic: "A three-digit year gets the Russian timestamp notice. The diary part stays byte for byte and its ID is absent from SQLite.",
      screenshot: "worklog-daily-short-year.png",
    },
  ];
  const records = [
    stamped,
    historical,
    part,
    underscored,
    misspelled,
    misspelledJoined,
    underscoredDate,
    spacedMonthDay,
    spacedYearMonth,
    joinedYearMonth,
    shortYear,
  ];
  const ids = new Set(records.map(record => record.id));
  const stored = () => read(first, calendarMonth).filter(record => ids.has(record.id));

  async function expectTimestamp(path) {
    await until(async () => {
      const alert = await notice();
      return alert.includes(basename(path)) &&
        alert.includes("Метка даты или времени записи не соответствует формату или дате дневника.") &&
        (await frame()).board.worklogMigrationIssue?.reason === "timestamp";
    }, "localized timestamp notice for " + basename(path));
  }

  await close(first);
  put(diaryPath, joinedDateTime);
  put(partPath, wrongSeparator);
  for (const damaged of damagedParts) {
    put(damaged.path, damaged.contents);
  }
  await open(first);
  await expectTimestamp(diaryPath);
  assert.deepEqual(readFileSync(diaryPath), Buffer.from(joinedDateTime));
  assert.deepEqual(readFileSync(partPath), Buffer.from(wrongSeparator));
  assert.deepEqual(stored(), []);
  await saveEvidence(window, "worklog-daily-timestamp.png");
  check(true, "The wrong date joined to its clock is diagnosed in Russian. The mixed diary and its part stay byte for byte.");

  put(diaryPath, mixed);
  await expectTimestamp(partPath);
  assert.equal(existsSync(diaryPath), false);
  assert.deepEqual(readFileSync(partPath), Buffer.from(wrongSeparator));
  assert.deepEqual(stored(), [stamped, historical]);
  check(true, "Automatic retry imports the timestamped entry and the historical heading 2026 - Q1 - QA with exact ID, day and text. A non-breaking space alone after ## gets a timestamp notice and preserves the diary part.");

  put(partPath, heading + part.text);
  const repairedPaths = [diaryPath, partPath];
  for (const [index, damaged] of damagedParts.entries()) {
    await expectTimestamp(damaged.path);
    for (const repairedPath of repairedPaths) {
      assert.equal(existsSync(repairedPath), false);
    }
    assert.deepEqual(readFileSync(damaged.path), Buffer.from(damaged.contents));
    assert.deepEqual(stored(), records.slice(0, 3 + index));
    if (damaged.screenshot) {
      await saveEvidence(window, damaged.screenshot);
    }
    check(true, damaged.diagnostic);
    put(damaged.path, damaged.repair);
    repairedPaths.push(damaged.path);
  }

  await until(async () => repairedPaths.every(path => !existsSync(path)) && migrationStatus(first).complete &&
    !(await notice()), "automatic mixed daily cleanup");
  assert.deepEqual(stored(), records);
  check(true, "Automatic retry saves all corrected diary parts with exact ID, day and text, removes the verified sources, and clears the warning.");

  await close(first);
  put(diaryPath, mixed);
  put(partPath, heading + part.text);
  for (const damaged of damagedParts) {
    put(damaged.path, damaged.repair);
  }
  await open(first);
  await until(async () => repairedPaths.every(path => !existsSync(path)) && migrationStatus(first).complete &&
    !(await notice()), "replayed daily files are verified and removed");
  assert.deepEqual(stored(), records);
  const monthReport = migrationStatus(first).months.find(entry => entry.month === calendarMonth);
  assert.equal(monthReport?.added, 0);
  assert.equal(monthReport?.verified, records.length);
  check(true, "Reopening a board with the same mixed daily Markdown verifies all eleven records, removes all ten files and creates no duplicates.");
}

async function verifyLegacyBackups(fixture, { window, evaluate, frame, notice, open, errors }) {
  const read = (project, value = month) => cli(project, ["worklog-read"], { month: value });
  const expectNotice = phrase => until(async () => (await notice()).includes(phrase), "migration notice: " + phrase);
  async function close(project) {
    await evaluate("window.taskboard.closeTab(" + JSON.stringify(project) + ")");
    await until(() => !globalThis.worklogFixtureWatch().includes(project), "release board watcher: " + project);
  }
  async function verifyBoard(project, card, expectedHistory, expectedHold) {
    await until(async () => {
      const { board } = await frame();
      return board?.tasks.some(candidate => candidate.id === card.id && candidate.title === card.title && candidate.status === "ready");
    }, "ready card on " + project);
    assert.equal((await frame()).board.worklogMigrationIssue, undefined);
    assert.equal(await notice(), "");
    assert.deepEqual(cli(project, ["auto-queue"]).held, expectedHold);
    assert.deepEqual(read(project), expectedHistory);
  }
  const { firstCard, secondCard, mixed, conflict, savedConflict, unknown, single, hashed, badHash, impediment, hashedRecord } = fixture;
  const firstHistory = [mixed.records[0], savedConflict, ...mixed.records.slice(1)];
  const secondHistory = [single.records[0], hashedRecord];
  await open(first);
  check(window.webContents.getLastWebPreferences().sandbox, "Electron renderer sandbox is enabled.");
  await expectNotice("Содержимое файла не соответствует поддерживаемому формату Worklog.");
  assert.equal(readFileSync(unknown.path, "utf8"), unknown.contents);
  assert.equal(existsSync(mixed.path), false);
  assert.deepEqual(read(first), firstHistory);
  check(true, "A valid original-name backup adds both missing turns, preserves the pre-existing turn exactly once, and is removed only after SQLite ID/day/text verification. Unknown Markdown is preserved byte for byte.");
  renameSync(unknown.path, join(scratch, "preserved-unknown-backup.md"));
  await expectNotice("Дата или текст записи " + savedConflict.id + " отличаются.");
  assert.equal(readFileSync(conflict.path, "utf8"), conflict.contents);
  assert.deepEqual(read(first), firstHistory);
  check(true, "The Russian conflict notice names the ID. The conflicting copy and the verified SQLite rows keep their original content.");
  renameSync(conflict.path, join(scratch, "preserved-conflicting-backup.md"));
  await verifyDiagnosticBackups(fixture.diagnostics, { window, frame, notice, expectNotice, read });
  await verifyBoard(first, firstCard, firstHistory, [firstCard.id]);
  await open(second);
  await expectNotice("Контрольная сумма копии не совпадает с SHA-256 в имени файла.");
  assert.equal(existsSync(hashed.path), false);
  assert.equal(readFileSync(badHash.path, "utf8"), badHash.contents);
  assert.deepEqual(read(second), secondHistory);
  check(true, "The valid SHA-256 backup is verified and removed. A wrongly named SHA-256 copy keeps its bytes and gets a Russian checksum diagnostic.");
  renameSync(badHash.path, join(scratch, "preserved-bad-checksum.md"));
  const march = single.records[1].day.slice(0, 7);
  await expectNotice("База Worklog за " + march + " повреждена или имеет неверный формат.");
  const databaseIssue = (await frame()).board.worklogMigrationIssue;
  assert.equal(databaseIssue.reason, "database_invalid");
  assert.equal(databaseIssue.month, march);
  assert.ok((await notice()).includes(basename(single.path)));
  assert.equal(readFileSync(single.path, "utf8"), single.contents);
  assert.deepEqual(read(second), secondHistory);
  await saveEvidence(window, "worklog-database-invalid.png");
  check(true, "Russian diagnostics identify the invalid SQLite format and the affected month while retaining the original backup and the committed February turn.");
  unlinkSync(impediment);
  await until(async () => !(await notice()) && !existsSync(single.path) && migrationStatus(second).complete,
    "automatic second-board cleanup retry");
  await verifyBoard(second, secondCard, secondHistory, []);
  assert.deepEqual(read(second, march), [single.records[1]]);
  check(true, "After retry the warning clears automatically and the only copy of the March turn is recovered with exact ID, day and text.");
  await verifyMixedDaily({ window, close, open, frame, notice, read });
  await verifyBoard(first, firstCard, firstHistory, [firstCard.id]);
  await close(second);
  await open(second);
  await verifyBoard(second, secondCard, secondHistory, []);
  assert.deepEqual(read(second, march), [single.records[1]]);
  assert.deepEqual(errors, []);
  assert.equal((await frame()).tabs.length, 2);
  check(true, "Both boards reopen with distinct histories and ready cards, no duplicates, no renderer errors and their original queue states.");
  await saveEvidence(window, "worklog-legacy-backup.png");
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
  const fixture = checksumRestore ? seedChecksumRestore() : legacyBackups ? seedLegacyBackups() : seed();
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
  if (checksumRestore) {
    const close = async project => {
      await until(() => globalThis.worklogFixtureOperations(project) === 0, "finish board operations " + project);
      await evaluate("window.taskboard.closeTab(" + JSON.stringify(project) + ")");
      await until(() => !globalThis.worklogFixtureWatch().includes(project), "release board subscription " + project);
    };
    await verifyChecksumRestore(fixture, { window, evaluate, frame, notice, open, close, errors });
    return;
  }
  if (legacyBackups) {
    await verifyLegacyBackups(fixture, { window, evaluate, frame, notice, open, errors });
    return;
  }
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
const testedGit = legacyBackups || checksumRestore ? testedGitSnapshot() : undefined;
void run().then(() => {
  assert.deepEqual(sourceHashes(), testedHashes, "The tested files changed while Electron was running.");
  if (testedGit) {
    assert.deepEqual(testedGitSnapshot(), testedGit, "The tested Git snapshot changed while Electron was running.");
  }
  const task = checksumRestore ? "T-0456" : legacyBackups ? "T-0407" : "T-0405";
  const mode = checksumRestore ? " --checksum-restore" : legacyBackups ? " --legacy-backup" : "";
  const report = checksumRestore ? "worklog-checksum-restore.txt" :
    legacyBackups ? "worklog-legacy-backup.txt" : "worklog-electron.txt";
  const taskBase = checksumRestore ? "a9b5c04c0102979905c6372fcab220596175b949" :
    legacyBackups ? "9448d5d36d27f231088497c91103f5e4ef542eed" : "3c709aed8553a5442b0cac8e22d9ea357122caf4";
  const gitEvidence = testedGit ? [
    "Test checkout HEAD: " + testedGit.head,
    "Test Git tree: " + testedGit.tree,
    "Test Git parents: " + testedGit.parents,
    "Git status --porcelain empty at start and completion.",
    "Raw Git blob OIDs (" + testedGit.objectFormat + "), verified against the checkout after Git filters:",
    ...testedGit.blobs,
  ] : ["Test checkout HEAD: " + git(root, "rev-parse", "HEAD")];
  writeFileSync(join(artifacts, report), [
    task + " / Windows Electron",
    "Command: node scripts/check-worklog-migration.mjs" + mode + " --artifacts .tasks/qa/" + task,
    "Windows " + release() + " / Node host " + command(node, ["--version"], scratch).stdout.trim() +
      " / Electron Node " + process.version + " / Electron " + process.versions.electron + " / Chromium " + process.versions.chrome,
    "Task base: " + taskBase,
    ...gitEvidence,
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
