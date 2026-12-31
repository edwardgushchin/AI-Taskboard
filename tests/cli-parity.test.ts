import { chatFixture } from "./fixtures/chat-activity.ts";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { logPage, saveCheckLog, readCheckLog } from "../src/cli/check-log.ts";
import { readReviewerChatPage, readReviewerCommandOutput, withReviewerChat } from "../src/desktop/reviewer-chat.ts";
import { reports } from "../src/desktop/project-check-runner.ts";
import { EventEmitter } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import ts from "typescript";
import { record, TaskboardError, taskIdPattern, taskReviewMode } from "../src/cli/model.ts";
import { initializeBoard, onBoard, sha256, writeJson } from "../src/cli/storage.ts";
import { createTask } from "../src/cli/tasks.ts";
import { worklogMonth, writeWorklogBlocks } from "../src/cli/worklog-sqlite.ts";
import { deferExecutor, runtimeEntries, runtimeTransaction } from "../src/desktop/board-runtime.ts";
import { callCli, cliFailure } from "../src/desktop/cli.ts";
import { desktopActions, dispatchDesktopAction } from "../src/desktop/desktop-actions.ts";
import { serveDesktopRestart } from "../src/desktop/desktop-restart.ts";
import { projectChecks, readProjectChecks } from "../src/desktop/project-check-settings.ts";
import { LaunchWaits } from "../src/desktop/launch-waits.ts";
import { seedDay } from "./fixtures/daily-summary.ts";

function source(path: string) {
  return readFileSync(new URL("../" + path, import.meta.url), "utf8");
}

const desktop = source("src/desktop/main.ts");
const renderer = source("src/desktop/renderer.js");
const serverRenderer = source("src/desktop/server-boards.js");
const main = ts.createSourceFile("main.ts", desktop, ts.ScriptTarget.Latest);
const statements = main.statements.map(node => node.getText(main));

function rows(prefix: string) {
  const documentation = source("docs/reference/desktop-cli.md");
  const names: string[] = [];
  for (const row of documentation.split(/\r?\n/)) {
    const [, first, ...cells] = row.split("|");
    const label = first?.trim();
    if (!label?.startsWith("`" + prefix + " ")) {
      continue;
    }
    assert.ok(label.endsWith("`"), row);
    assert.ok(cells.length >= 3 && cells.slice(0, -1).every(cell => cell.trim()), row);
    names.push(label.slice(prefix.length + 2, -1));
  }
  assert.ok(names.length, "Missing CLI table: " + prefix);
  return names.sort();
}

type Invoke = (channel: string, ...args: unknown[]) => unknown;
type Api = Record<string, (...args: unknown[]) => unknown>;

// Run the public renderer bridge with Electron replaced only at the IPC boundary.
function preload(path: string, invoke: Invoke): Api {
  let api: Api = {};
  const electron = {
    contextBridge: {
      exposeInMainWorld(_name: string, methods: Api) {
        api = methods;
      },
    },
    ipcRenderer: { invoke },
    webUtils: { getPathForFile: (file: { path: string }) => file.path },
  };
  runInNewContext(source("src/desktop/" + path), {
    require: (module: string) => {
      assert.equal(module, "electron");
      return electron;
    },
    process: { platform: process.platform },
  });
  return api;
}

function verifyRoutes(ui: string[], cli: Iterable<string>) {
  assert.deepEqual(ui.toSorted(), [...cli].sort(), "UI and CLI operations differ");
}

test("desktop actions match both preload APIs, registered IPC handlers and the CLI reference", async t => {
  const channels = new Set<string>();
  const names: string[] = [];
  const echo = (channel: string, ...args: unknown[]) => ({ channel, args });
  for (const [path, prefix] of [["preload.cjs", ""], ["server-boards-preload.cjs", "serverBoards."]]) {
    const api = preload(path, echo);
    for (const [key, method] of Object.entries(api)) {
      if (typeof method !== "function" || key.startsWith("on") || key === "subscribe" || key === "filePayload") {
        continue;
      }
      const name = prefix + key;
      const args: unknown[] = Array.from({ length: method.length }, (_, index) => name + "-" + index);
      if (key === "transcribeVoice") {
        args[0] = [0.25, -0.5];
      }
      if (key === "boardRequest") {
        args[1] = [];
      }
      if (key === "boardQueue") {
        args[5] = [];
      }
      if (key === "chatSend") {
        args[1] = { text: "test", files: [] };
      }
      const uiArgs = key === "fileReference" ? [{ path: args[0] }] : args;
      const input = key === "transcribeVoice" ? [new Float32Array([0.25, -0.5]), args[1]] : uiArgs;
      const expected = await method(...input) as ReturnType<typeof echo>;
      assert.ok(expected.channel, name);
      channels.add(expected.channel);
      names.push(name);
      assert.deepEqual(await dispatchDesktopAction(name, args, echo), expected, name);
    }
  }
  const registered = [...(desktop + source("src/desktop/server-boards.ts")).matchAll(/ipcMain\.handle\(\s*["']([^"']+)["']/g)];
  assert.deepEqual([...channels].sort(), registered.map(match => match[1]).sort());
  const about = source("src/desktop/about-preload.cjs");
  const aboutChannels = [...about.matchAll(/ipcRenderer\.send\("([^"]+)"/g)].map(match => match[1]);
  for (const channel of new Set(aboutChannels)) {
    const name = channel.replace(":", ".");
    names.push(name);
    assert.deepEqual(await dispatchDesktopAction(name, [], echo), echo(channel));
  }
  const documented = rows("desktop");
  const views = rendererFunction("desktopView").matchAll(/case "([^"]+)":/g);
  const ui = [...names, "serverBoards.view", ...Array.from(views, match => "view." + match[1])];
  verifyRoutes(ui, desktopActions.keys());
  verifyRoutes(ui, documented);
  const missing = new Map(desktopActions);
  missing.delete("taskRunHistory");
  assert.throws(() => verifyRoutes(ui, missing.keys()), /operations differ/);
  assert.throws(() => verifyRoutes(ui, [...desktopActions.keys(), "cliOnly"]), /operations differ/);
  for (const name of documented.filter(name => name.startsWith("view."))) {
    const args = [{ id: "T-0352" }];
    assert.deepEqual(await dispatchDesktopAction(name, args, echo), echo("view:action", name.slice(5), ...args), name);
  }
  t.diagnostic(`${channels.size} IPC channels, ${documented.length} documented desktop actions`);
});

function operationsWindow(project: string, invoke: typeof callCli | ((...args: unknown[]) => unknown),
  code = rendererFunction("projectOperations")) {
  const state = { project, selection: 1, window: { isDestroyed: () => false } };
  const dialog = {
    showMessageBox: () => ({ response: 1 }),
    showOpenDialog: () => ({ canceled: false, filePaths: [process.execPath] }),
  };
  const handlers = new Map<string, Invoke>();
  const selected = statements.filter(statement => statement.startsWith("const commands =") ||
    statement.startsWith('ipcMain.handle("board:command"'));
  runInNewContext(stripTypeScriptTypes(selected.join("\n")), {
    ipcMain: { handle: (name: string, handle: Invoke) => handlers.set(name, handle) },
    stateOf: () => state,
    launchingTasks: new Set(),
    runningTasks: new Set(),
    chatRuns: new Set(),
    dialog,
    taskIdPattern,
    cliFailure,
    callCli: invoke,
    t: (key: string) => key,
  });
  const api = preload("preload.cjs", (channel, ...args) => handlers.get(channel)!("event", ...args));
  class Control {
    value = "";
    children: Control[] = [];
    selectedIndex = 0;
    isConnected = true;
    append(...nodes: Control[]) {
      this.children.push(...nodes);
    }
    setAttribute() {}
  }
  const section = runInNewContext(code + "\nprojectOperations(project)", {
    api, project, frame: { project },
    t: (key: string) => key,
    element: () => new Control(),
    button: (_label: unknown, click: () => void) => ({ click }),
  });
  const [select, target, input, run, output, apply] = section.children[1].children;
  const options = select.children.map((option: Control) => option.value) as string[];
  function choose(action: string) {
    select.selectedIndex = options.indexOf(action);
    assert.notEqual(select.selectedIndex, -1, "Missing UI action " + action);
    select.value = action;
    select.onchange();
  }
  return { api, state, dialog, choose, options, target: target.children[0], input: input.children[0], run, output, apply };
}

test("project operations send the selected target and display the actual command result", async () => {
  const project = "selected project";
  const trace: unknown[] = [];
  const invoke = (...args: unknown[]) => {
    trace.push([args[0], args[1], args[2]]);
    return { ok: true, data: { result: randomUUID() } };
  };
  const taskCommands = ["expert-plan", "comment", "tag-assign", "cleanup-status", "milestone"];
  const expected = [...taskCommands, "recover-test-data", "maintenance", "messages", "maintain", "worklog-migrate", "retry-checks",
    "expert-inbox", "review-queue", "milestones", "doctor", "doctor-stage-journal", "cleanup",
    "build", "server-import", "server-import-chat", "server-run", "server-drain"];
  const results: unknown[] = [];
  const ui = operationsWindow(project, (...args: unknown[]) => {
    const reply = invoke(...args);
    results.push(reply.data);
    return reply;
  });
  assert.match(rendererFunction("backupSettings"), /content\.append\(projectOperations\(project\)\)/);
  verifyRoutes(ui.options, expected);
  for (const action of expected) {
    assert.ok(rows("command").includes(action));
    ui.choose(action);
    assert.equal(ui.output.textContent, "");
    const target = action.startsWith("server-") ? "team" :
      [...taskCommands, "messages", "expert-inbox", "build", "retry-checks", "doctor-stage-journal", "cleanup"].includes(action) ? "T-0001" : undefined;
    ui.target.value = target ?? "";
    const payload = JSON.parse(ui.input.value);
    if ("executable" in payload) {
      payload.executable = process.execPath;
      ui.input.value = JSON.stringify(payload);
    }
    if (action === "recover-test-data") {
      payload.apply = false;
    }
    if ([...taskCommands, "expert-inbox", "messages"].includes(action)) {
      payload.actor = "user";
    }
    const empty = ["maintenance", "review-queue", "milestones"].includes(action);
    if (!empty && !taskCommands.includes(action) && !["recover-test-data", "messages", "expert-inbox", "doctor", "doctor-stage-journal"].includes(action)) {
      ui.dialog.showMessageBox = () => ({ response: 1 });
      await ui.run.click();
      assert.equal(JSON.parse(ui.output.textContent).code, "CANCELLED");
      assert.equal(trace.length, 0);
    }
    ui.dialog.showMessageBox = () => ({ response: 0 });
    await ui.run.click();
    const args = action === "doctor-stage-journal" ? ["doctor", "stage-journal"] : [action];
    if (action === "tag-assign") {
      args.splice(0, 1, "tag", "assign");
    }
    if (target) {
      args.push(target);
    }
    assert.deepEqual(structuredClone(trace.splice(0)), [[project, args, empty ? undefined : payload]], action);
    assert.deepEqual(JSON.parse(ui.output.textContent), results.shift());
  }
  for (const id of ["--help", "bad.id", "a/b"]) {
    ui.choose("server-import");
    ui.target.value = id;
    await ui.run.click();
    assert.equal(JSON.parse(ui.output.textContent).code, "INVALID_INPUT");
  }
  ui.choose("build");
  ui.target.value = "T-0001";
  await ui.run.click();
  assert.equal(JSON.parse(ui.output.textContent).code, "INVALID_INPUT");
  assert.equal(trace.length, 0);
  // Keep the CLI, documentation, IPC map and renderer handler. Remove only the visible choice.
  const missing = rendererFunction("projectOperations").replace(/^ +\["recover-test-data".*$/m, "");
  const broken = operationsWindow(project, invoke, missing);
  assert.throws(() => verifyRoutes(broken.options, expected), /operations differ/);
  assert.throws(() => broken.choose("recover-test-data"), /Missing UI action/);
});

async function checkRecovery(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "recovery-parity-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
  });
  const initialized = await callCli(root, ["init"], { git: true });
  assert.ok(initialized.ok, JSON.stringify(initialized));
  const file = join(root, ".tasks/board.json");
  const index = JSON.parse(readFileSync(file, "utf8"));
  function fingerprint(path: string) {
    const bytes = readFileSync(join(root, path));
    return { path, bytes: bytes.length, sha256: sha256(bytes) };
  }
  const cards = ["T-0014", "T-0015", "T-0016"].map(id => {
    const path = "tasks/" + id + ".json";
    index.tasks[id] = path;
    copyFileSync(new URL("fixtures/T-0084/" + id + ".json", import.meta.url), join(root, ".tasks", path));
    return { ...fingerprint(".tasks/" + path), identity: { id } };
  });
  index.nextId = 17;
  writeJson(file, index);
  const manifest = { schema: 1, incident: "T-0082", targetRoot: root, nextId: 17,
    boardIndex: fingerprint(".tasks/board.json"), cards, pending: [] };
  const ui = operationsWindow(root, callCli);
  ui.choose("recover-test-data");
  ui.input.value = "{";
  await ui.run.click();
  assert.match(ui.output.textContent, /INVALID_INPUT/);
  const invalid = { manifest: { ...manifest, targetRoot: root + "-other" } };
  ui.input.value = JSON.stringify(invalid);
  await ui.run.click();
  const denied = await callCli(root, ["recover-test-data"], invalid);
  assert.ok(!denied.ok);
  assert.deepEqual(JSON.parse(ui.output.textContent), denied.error);
  assert.equal(ui.apply.hidden, true);
  const preview = await callCli(root, ["recover-test-data"], { manifest });
  assert.ok(preview.ok, JSON.stringify(preview));
  ui.input.value = JSON.stringify({ manifest, apply: true });
  await ui.run.click();
  assert.deepEqual(JSON.parse(ui.output.textContent), preview.data);
  assert.equal(ui.apply.hidden, false);
  ui.input.value += " ";
  ui.input.oninput();
  assert.equal(ui.apply.hidden, true);
  assert.equal(ui.output.textContent, "");
  await ui.run.click();
  await ui.apply.click();
  assert.equal(JSON.parse(ui.output.textContent).code, "CANCELLED");
  ui.dialog.showMessageBox = () => {
    ui.state.selection++;
    return { response: 0 };
  };
  await ui.run.click();
  await ui.apply.click();
  assert.equal(JSON.parse(ui.output.textContent).code, "INVALID_INPUT");
  assert.deepEqual(fingerprint(".tasks/board.json"), manifest.boardIndex);
  ui.dialog.showMessageBox = () => ({ response: 0 });
  await ui.run.click();
  await ui.apply.click();
  const result = JSON.parse(ui.output.textContent);
  assert.equal(result.afterIndexSha256, sha256(readFileSync(file)));
  assert.deepEqual(result, { ...(preview.data as object), dryRun: false });
  for (const card of cards) {
    assert.equal(existsSync(join(root, card.path)), false);
  }
  assert.equal((await callCli(root, ["recover-test-data"], { manifest })).ok, false);
}

function detailSources(file: string, text: string) {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const names: string[] = [];
  function visit(node: ts.Node, owner: string) {
    if (ts.isFunctionDeclaration(node) && node.name) {
      owner = node.name.text;
    }
    if (ts.isCallExpression(node)) {
      const method = node.expression.getText(tree);
      const [tag, , style] = node.arguments;
      if (method === "taskDetails" || method === "historySection") {
        assert.ok(ts.isStringLiteral(tag));
        names.push(tag.text);
      } else if (tag && ts.isStringLiteral(tag) && tag.text === "details" &&
          (method === "element" || method.endsWith(".createElement")) && !["taskDetails", "historySection"].includes(owner)) {
        const kind = style && ts.isStringLiteral(style) ? style.text.split(" ")[0] : "";
        names.push(kind ? owner + "." + kind : owner);
      }
    }
    ts.forEachChild(node, child => visit(child, owner));
  }
  visit(tree, file);
  return names;
}

test("dynamic details and event subscriptions have documented data sources", t => {
  const root = new URL("../src/desktop/", import.meta.url);
  const sources = readdirSync(root).filter(file => file.endsWith(".js")).flatMap(file =>
    detailSources(file, readFileSync(new URL(file, root), "utf8")));
  for (const [path, prefix] of [["preload.cjs", ""], ["server-boards-preload.cjs", "serverBoards."]]) {
    const api = preload(path, () => assert.fail("Unexpected IPC"));
    for (const key of Object.keys(api)) {
      if (key.startsWith("on") || key === "subscribe") {
        sources.push(prefix + key);
      }
    }
  }
  const documented = rows("source");
  verifyRoutes(sources, documented);
  const added = detailSources("extra.js", 'function extra() { element("details"); }');
  assert.throws(() => verifyRoutes([...sources, ...added], documented), /operations differ/);
  const documentedRoutes = new Map<string, string>();
  const routes = new Set([...rows("desktop"), ...rows("command").map(action => "command " + action)]);
  for (const row of source("docs/reference/desktop-cli.md").split(/\r?\n/)) {
    if (!row.startsWith("| `source ")) {
      continue;
    }
    const [, label, path, route, fields, scenario] = row.split("|");
    documentedRoutes.set(label.trim().slice(8, -1), route.trim().slice(1, -1));
    assert.ok(path.trim() && fields.trim() && scenario.trim(), row);
    assert.ok(routes.has(route.trim().slice(1, -1)), row);
  }
  const scripts = [renderer, source("src/desktop/markdown.js"), source("src/desktop/chat.js"), source("src/desktop/provider-limits.js")].join("\n");
  const bindings = [
    ["projectOperations.sheet-section", "command recover-test-data", '["recover-test-data",', "reply.data.dryRun"],
    ["check-history", "command check-log", 'api.command("check-log"', "result.data.runs"],
    ["draftComposer", "command check-log", "showCheckLog(details", "check.runId"],
    ["dailySection.sheet-section loadDay", "command daily-summary", 'api.command("daily-summary"', "totals, tasks, gaps, workCalendar"],
    ["timeline", "command timeline", 'historySection("timeline"', "JSON.stringify(reply.data"],
    ["worklog-read", "command worklog-read", 'historySection("worklog-read"', "JSON.stringify(reply.data"],
    ["laneTools.lane-filter", "view.state", "lanePreferences[state] =", "archiveView, lanePreferences"],
    ["draftComposer.board-goal", "bootstrap", "api.bootstrap(", "editor.updateGoal(data.goal"],
    ["reviewAttemptsDetails.task-details", "command metrics", 'api.command("metrics"', "round.reviewerAttempts"],
    ["showTask.task-details", "command show", 'api.command("show"', 'event.action === "manual-move"'],
    ["accepted-materials", "command show", 'api.command("show"', "task.materials.length"],
    ["task-review-files", "command show", 'api.command("show"', "const artifacts = task.artifacts ?? []"],
    ["task-git", "command show", 'api.command("show"', "showTaskGit(task.git"],
    ["acceptance-wait-diagnostics", "command show", 'api.command("show"', "acceptanceWaitDetails(task.acceptanceWait"],
    ["expertTeamSection", "command show", 'api.command("show"', "event.expertMessage"],
    ["packetDetails.chat-report-details", "stageRunHistory", "api.stageRunHistory(", 'element("pre", item.text)'],
    ["operation.chat-run-item", "taskRunHistory", "api.taskRunHistory(", "item.status"],
    ["operation.chat-run-original", "taskRunHistory", "api.taskRunHistory(", "item.title"],
    ["flush.chat-run-group", "taskRunHistory", "api.taskRunHistory(", "turn.items"],
    ["renderRunActivity.chat-entry", "taskRunHistory", "api.taskRunHistory(", "item.text"],
    ["foldWork.chat-work", "reviewerChat", "api.reviewerChat(", "result.data.attempts"],
    ["foldTechnicalDetails.chat-report-details", "boardHistory", "api.boardHistory(", "foldTechnicalDetails("],
    ["renderCardHistory", "serverBoards.action", 'api.action(currentBoard, "history"', "response.ok ? response.data"],
    ["renderCard", "serverBoards.refresh", "api.refresh(", "card.revision"],
    ["subscribe", "bootstrap", "api.subscribe(receive)", "nextFrame.board.tasks"],
    ["onDesktopView", "view.state", "api.onDesktopView?.(desktopView)", "task: taskInSheet?.id"],
    ["serverBoards.onDesktopView", "serverBoards.view", "api.onDesktopView?.(", "currentBoard"],
    ["onNotificationSource", "openNotification", "api.onNotificationSource?.(openNotificationSource)", "api.openNotification(notice.id)"],
    ["onChatUpdate", "boardHistory", "api.onChatUpdate(updateChat)", "api.boardHistory("],
    ["onUpdateChanged", "updateState", "api.onUpdateChanged?.(receiveAppUpdate)", "api.updateState"],
    ["onTheme", "bootstrap", "api.onTheme(", "api.bootstrap("],
    ["onProviderLimitsChanged", "providerLimits", ".onProviderLimitsChanged(", ".providerLimits()"],
    ["onBoardBudgetChanged", "bootstrap", ".onBoardBudgetChanged(", "frame.dailyBudget"],
    ["onCommonBudgetChanged", "bootstrap", ".onCommonBudgetChanged?.(", "frame.commonBudget"],
  ];
  function verifyDetails(text: string) {
    const actual: string[] = [];
    for (const [names, route, request, result] of bindings) {
      const js = route.startsWith("serverBoards.") ? serverRenderer : text;
      assert.ok(js.includes(request) && js.includes(result), names + " needs " + request + " and " + result);
      for (const name of names.split(" ")) {
        actual.push(name);
        assert.equal(documentedRoutes.get(name), route, name);
      }
    }
    verifyRoutes(actual, sources);
  }
  verifyDetails(scripts);
  assert.throws(() => verifyDetails(scripts.replaceAll("result.data.runs", "[]")), /check-history/);
  t.diagnostic(`${sources.length} dynamic sections and subscriptions`);
});

test("each command displays its own output even when other rows use the same fields", () => {
  const script = source("src/desktop/chat.js");
  function verify(chat: string) {
    const view = chatFixture(false, chat);
    const first = { id: "a", type: "commandExecution", title: "first", status: "completed", text: "first output" };
    const second = { ...first, id: "b", title: "second", status: "failed", text: "second output" };
    for (const text of ["first output", "updated", "", "first output"]) {
      view.render([{ ...first, text }, second]);
      for (const [id, output] of [["a", text || "No output."], ["b", second.text]]) {
        const row = view.row(id);
        assert.ok(row.matches(".chat-run-item"));
        assert.equal(row.querySelector(".chat-run-output")?.textContent, output, "Missing output for " + id);
      }
    }
  }
  verify(script);
  const missing = script.replace(/^ +detail\.insertBefore\(element\("pre".*"chat-run-output".*$/m, "");
  assert.notEqual(missing, script);
  assert.ok(missing.includes("item.text"));
  assert.throws(() => verify(missing), /Missing output for a/);
});

const extraCommands = ["auto-queue-pause", "merge-wait", "application-usage"];

test("every command exposed by board:command has a documented positional mapping", async t => {
  const definition = statements.find(statement => statement.startsWith("const commands ="));
  assert.ok(definition);
  const commands = runInNewContext(stripTypeScriptTypes(definition + "\ncommands")) as Map<string, string[]>;
  const all = [...commands.keys(), ...extraCommands];
  assert.deepEqual(rows("command"), all.sort());
  for (const action of all) {
    const input = { revision: 4, data: null };
    const args = [action, null, input, "board"];
    const result = await dispatchDesktopAction("command", args, (...values) => values);
    assert.deepEqual(result, ["board:command", action, undefined, input, "board"]);
  }
  t.diagnostic(`${all.length} board commands`);
});

test("standalone CLI branches belong to a documented board or role workflow", t => {
  const definition = statements.find(statement => statement.startsWith("const commands ="));
  assert.ok(definition);
  const commands = runInNewContext(stripTypeScriptTypes(definition + "\ncommands")) as Map<string, string[]>;
  const covered = new Set(Array.from(commands.values(), args => args[0]));
  const ui = [renderer, serverRenderer, source("src/desktop/chat.js")].join("\n");
  // Match each service entry to the renderer that starts the workflow or consumes its result.
  // Commands derived from the manager tool name have no literal CLI argument.
  const services = [
    ["main", "desktop", "api.bootstrap(", "serveDesktopRestart("],
    ["main", "watch", "api.subscribe(receive)", "boardWatchProcess.subscribe("],
    ["main", "restart", "api.bootstrap(", "serveDesktopRestart(profile, shutDownDesktop"],
    ["main", "auto-queue", '"auto-queue-pause"'],
    ["main", "start resume", "api.taskRunHistory("],
    ["board-actions", "unblock defer-owner-question", "api.boardRequest(", "task_"],
    ["executor-results", "pause block progress checklist message submit", "api.taskRunHistory(", "const actions = "],
    ["executor-results", "preview", "api.taskRunHistory("],
    ["main", "chat draft-discussion", "api.chatSend("],
    ["main", "draft-dependency draft-release-dependency", "api.boardRequest("],
    ["codex-run", "spawn-child tool-request", "api.taskRunHistory("],
    ["board-actions", "manager-inbox manager-ack manager-message", "api.boardRequest("],
    ["main", "sync-notices", "api.onNotificationSource"],
    ["codex-run", "expert-context", "expertTeamSection("],
    ["expert-tools", "expert-message findings", "expertTeamSection(", "team_"],
    ["expert-tools", "expert-notify expert-notify-result expert-skills expert-stage", "api.stageRunHistory("],
    ["board-actions", "expert-reassess", "api.boardRequest(", 'action === "expert_reassess" ? "expert-reassess"'],
    ["provider-tools", "tool-grant tool-revoke", "api.boardRequest("],
    ["main", "rules", "api.projectRules(", "writeBoardProjectRules("],
    ["main", "project-checks", "api.projectChecks(", "await projectChecks("],
    ["main", "retry-review", "api.retryReview(", "retryReview(store,"],
    ["main", "review-approve review-note", "api.reviewerChat("],
    ["board-actions", "review-artifact", "api.reviewerChat("],
    ["main", "run-log", "api.taskRunHistory("],
    ["token-usage-queue", "token-usage", '"project-usage"'],
    ["main", "manager-status", "renderManagerStatus(diagnostics, frame, project)", "managerStatus(state.board,"],
    ["main", "manager-usage", '"application-usage"'],
    ["github-read", "github-read", "api.boardRequest("],
    ["board-actions", "github-milestone-create github-milestone-due github-milestone-update milestone-batch", "api.boardRequest("],
    ["board-actions", "github-milestone-delete", "api.boardRequest(", "await deleteGitHubMilestone("],
    ["server-boards", "server", "api.action(", "await post(connection, path, data, signal)"],
  ];
  const workflows: string[] = [];
  for (const [file, names, control, entry] of services) {
    const service = file === "main" ? desktop : source("src/desktop/" + file + ".ts");
    assert.ok(ui.includes(control), names + " needs " + control);
    for (const name of names.split(" ")) {
      let binding = entry ?? '["' + name + '"';
      if (entry === "task_") {
        binding = "task_" + name.replaceAll("-", "_") + ": {";
        assert.ok(service.includes('action.slice("task_".length).replaceAll("_", "-")'));
      } else if (entry === "team_") {
        binding = 'team_' + name.replace("expert-", "") + ': "' + name + '"';
      } else if (entry === "const actions = ") {
        assert.ok(service.includes("[action, id,") && service.split(entry)[1].split(";")[0].includes('"' + name + '"'));
      }
      assert.ok(service.includes(binding), file + " needs " + binding);
      workflows.push(name);
      covered.add(name);
    }
  }
  verifyRoutes(workflows, rows("workflow"));
  for (const row of source("docs/reference/desktop-cli.md").split(/\r?\n/)) {
    if (row.startsWith("| `workflow ")) {
      const [, label, invocation, role, input, effect] = row.split("|").map(cell => cell.trim());
      const command = label.slice(10, -1);
      assert.equal(invocation.slice(1, -1).split(" ")[0], command);
      assert.ok(role && input && effect, row);
    }
  }
  function rendererCommands(text: string) {
    const actions = new Set(operationsWindow("project", callCli).options);
    const tree = ts.createSourceFile("renderer.js", text, ts.ScriptTarget.Latest);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node)) {
        const fn = node.expression.getText(tree);
        const argument = node.arguments[fn === "noteTask" ? 1 : 0];
        if (argument && ["api.command", "command", "act", "historySection", "noteTask", "gitCommand"].includes(fn)) {
          const candidates = ts.isConditionalExpression(argument) ? [argument.whenTrue, argument.whenFalse] : [argument];
          for (const candidate of candidates) {
            if (ts.isStringLiteral(candidate)) {
              actions.add((fn === "gitCommand" ? "git-" : "") + candidate.text);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    if (text.includes("api.createBoard(") && desktop.includes('create ? "init" : "list"')) {
      actions.add("init");
      actions.add("list");
    }
    if (text.includes("gitCommand(mode,") && text.includes('api.command("git-" + action')) {
      for (const mode of ["switch", "detach"]) {
        if (text.includes('mode = "' + mode + '"')) {
          actions.add("git-" + mode);
        }
      }
    }
    verifyRoutes([...actions], [...commands.keys(), ...extraCommands]);
  }
  rendererCommands(renderer);
  assert.throws(() => rendererCommands(renderer.replace('api.command("metrics"', 'api.command("show"')), /operations differ/);
  function verify(text: string) {
    const found = new Set<string>();
    const tree = ts.createSourceFile("cli.ts", text, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isBinaryExpression(node) && node.left.getText(tree) === "command" &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && ts.isStringLiteral(node.right)) {
        found.add(node.right.text);
      }
      if (ts.isArrayLiteralExpression(node) &&
          (node.parent.parent.getText(tree).startsWith(node.getText(tree) + ".includes(command)") ||
            ts.isVariableDeclaration(node.parent.parent) && node.parent.parent.name.getText(tree) === "taskActions")) {
        for (const item of node.elements) {
          if (ts.isStringLiteral(item)) {
            found.add(item.text);
          }
        }
      }
      if (ts.isSwitchStatement(node) && node.expression.getText(tree) === "command") {
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) {
            found.add(clause.expression.text);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    verifyRoutes([...found], covered);
    return found.size;
  }
  const text = ["src/cli/main.ts", "src/cli/commands.ts", "src/cli/manual-board.ts"].map(path => source(path)).join("\n");
  t.diagnostic(`${verify(text)} standalone CLI commands`);
  assert.throws(() => verify(text + '\nif (command === "cli-only") run();'), /operations differ/);
});

test("menu entries and keyboard shortcuts have CLI routes", async t => {
  const groups = renderer.slice(renderer.indexOf("const groups =", renderer.indexOf("function mountAppMenu(")));
  const menu = [...groups.slice(0, groups.indexOf("const shortcuts =")).matchAll(/\["([\w-]+)",\s*"ui\./g)];
  assert.deepEqual(rows("view.menu"), menu.map(match => match[1]).sort());
  for (const [, action] of menu) {
    const result = await dispatchDesktopAction("view.menu", [action], (...args) => args);
    assert.deepEqual(result, ["view:action", "menu", action]);
  }
  t.diagnostic(`${menu.length} menu actions`);
});

test("an unmapped operation must not reach IPC", async () => {
  for (const name of ["newRendererAction", "board:command", "view.nonexistent", "constructor", "__proto__"]) {
    let calls = 0;
    await assert.rejects(dispatchDesktopAction(name, [], () => {
      calls++;
    }));
    assert.equal(calls, 0, name);
  }
});

test("desktop restores binary attachments and rejects malformed samples and encoded bytes before IPC", async () => {
  const raw = Uint8Array.from([0, 127, 255, 10]);
  const file = { name: "файл.bin", type: "application/octet-stream", bytes: Buffer.from(raw).toString("base64") };
  const expected = { ...file, bytes: raw.buffer };
  const capture = (_channel: string, ...args: unknown[]) => args;
  const input = { model: "model", effort: "high", text: "текст" };
  assert.deepEqual(await dispatchDesktopAction("chatSend", ["T-0352", { ...input, files: [file] }], capture),
    ["T-0352", { ...input, files: [expected] }]);
  assert.deepEqual(await dispatchDesktopAction("boardRequest", ["hello", [file]], capture), ["hello", [expected]]);
  const queue = ["board", "add", "id", "hello", false];
  assert.deepEqual(await dispatchDesktopAction("boardQueue", [...queue, [file]], capture), [...queue, [expected]]);
  for (const bytes of ["AA@@", "AA==bad", "a", "AA  ==", "===="]) {
    await assert.rejects(dispatchDesktopAction("boardRequest", ["hello", [{ ...file, bytes }]], capture),
      { code: "INVALID_INPUT" });
  }
  for (const sample of ["0.2", "1e2", false, null, "2x"]) {
    await assert.rejects(dispatchDesktopAction("transcribeVoice", [[sample], "ru"], capture),
      { code: "INVALID_INPUT" });
  }
  assert.deepEqual(await dispatchDesktopAction("transcribeVoice", [[-1, 0.5], "ru"], capture),
    [new Float32Array([-1, 0.5]), "ru"]);
});

function headlessHandlers(checks?: { project: string; cli: (args: string[], input: unknown) => unknown }) {
  const handlers = new Map<string, Invoke>();
  const selected = statements.filter(statement =>
    statement.startsWith("const commands =") ||
    statement.startsWith("async function confirmHumanAcceptance(") ||
    /^ipcMain\.handle\("(board:command|codex:taskAccess|board:reorderTab)"/.test(statement));
  const tabs = ["a", "b", "c"].map(project => ({ project, window: { webContents: { id: 1 } } }));
  const active = tabs[0];
  if (checks) active.project = checks.project;
  const changes: string[][] = [];
  const owner = { tabs, active };
  const context = {
    ipcMain: { handle: (name: string, handle: Invoke) => handlers.set(name, handle) },
    stateOf: () => active,
    windowStates: new Map([[1, owner]]),
    saveSession: () => {},
    send: () => changes.push(tabs.map(tab => tab.project)),
    taskIdPattern,
    taskReviewMode,
    t: (key: string) => key,
    cliFailure: (code: string, message: string) => ({ ok: false, error: { code, message } }),
    executorBusy: () => true,
    callCli: async (project: string, [action, id]: string[], input: unknown) => {
      assert.equal(project, active.project);
      switch (action) {
        case "retain-artifacts":
        case "accepted-artifact":
        case "check-log":
          assert.ok(checks);
          return checks.cli([action, id], input);
        case "settings":
          return { ok: true, data: { reviewMode: "reviewer-human" } };
        case "show":
          return { ok: true, data: { status: "review", createdAt: "original" } };
        case "review":
          return { ok: true, data: { revision: 12, targetHead: null, awaitingHumanAcceptance: false } };
        default:
          assert.fail("Unexpected mutation: " + action);
      }
    },
  };
  runInNewContext(stripTypeScriptTypes(selected.join("\n")), context);
  const invoke: Invoke = (channel, ...args) => handlers.get(channel)!("event", ...args);
  return { invoke, changes };
}

test("UI and CLI enforce the same project, busy, revision and human review checks", async () => {
  const { invoke } = headlessHandlers();
  const api = preload("preload.cjs", invoke);
  const cases: [string, unknown[], string][] = [
    ["setTaskAccess", ["b", "T-0352", "original", true], "INVALID_INPUT"],
    ["setTaskAccess", ["a", "T-0352", "old", true], "INVALID_INPUT"],
    ["setTaskAccess", ["a", "T-0352", "original", true], "CHAT_BUSY"],
    ["command", ["accept", "T-0352", { revision: 12, targetHead: null }, "b"], "INVALID_INPUT"],
    ["command", ["accept", "T-0352", { revision: 11, targetHead: null }, "a"], "REVISION_CONFLICT"],
    ["command", ["accept", "T-0352", { revision: 12, targetHead: null }, "a"], "REVIEW_REQUIRED"],
  ];
  for (const [name, args, code] of cases) {
    const ui = await api[name](...args) as { error: { code: string } };
    assert.equal(ui.error.code, code);
    const compare = (result: unknown) => assert.deepEqual(result, ui);
    compare(await dispatchDesktopAction(name, args, invoke));
    for (const replacement of [{ ok: true }, { ok: false, error: { code: "IO_ERROR" } }]) {
      const changed = await dispatchDesktopAction(name, args, () => replacement);
      assert.throws(() => compare(changed), assert.AssertionError);
    }
  }
});

test("artifact retention sends the same selection, exports and errors through preload and desktop CLI", async () => {
  const project = "board";
  const id = "T-0100";
  const source = ".tasks/qa/table.csv";
  const sha256 = "b".repeat(64);
  const { invoke } = headlessHandlers({
    project,
    cli(args, input) {
      return JSON.parse(JSON.stringify({ args, input }));
    },
  });
  const api = preload("preload.cjs", invoke);
  for (const [action, input] of [
    ["retain-artifacts", { revision: 12, sources: [source], calculation: { generation: 1 } }],
    ["accepted-artifact", { revision: 14, source, sha256, format: "base64" }],
    ["accepted-artifact", { revision: 14, source, sha256, format: "text", offset: 10 }],
  ] as const) {
    const args = [action, id, input, project];
    const reply = await api.command(...args);
    assert.deepEqual(reply, { args: [action, id], input: { ...input, actor: "user" } });
    assert.deepEqual(await dispatchDesktopAction("command", args, invoke), reply);
    const stale = [action, id, input, "other"];
    const error = await api.command(...stale) as { error: { code: string } };
    assert.equal(error.error.code, "INVALID_INPUT");
    assert.deepEqual(await dispatchDesktopAction("command", stale, invoke), error);
  }
});

test("UI and CLI tab reordering yield the same visible order without duplicate tabs", async () => {
  const { invoke, changes } = headlessHandlers();
  const api = preload("preload.cjs", invoke);
  const args = ["a", "b", true];
  await Promise.all([api.reorderTab(...args), dispatchDesktopAction("reorderTab", args, invoke)]);
  assert.deepEqual(changes, [["b", "a", "c"], ["b", "a", "c"]]);
  await dispatchDesktopAction("reorderTab", ["a", "missing", false], invoke);
  assert.equal(changes.length, 2);
  await dispatchDesktopAction("reorderTab", ["a", "b", false], invoke);
  assert.deepEqual(changes.at(-1), ["a", "b", "c"]);
});

const serverSections = ["create-card", "server-settings", "transfer-owner"];
const panelTriggers = [
  ["branches", "status-branch", "git-branches"],
  ["automation", "status-auto-mode", "auto-mode-panel"],
  ["limits", "status-limits", "provider-limits"],
  ["agents", "status-agents", "agent-activity"],
  ["notifications", "status-notifications", "notifications"],
];

test("every desktop HTML popover and details section has a documented CLI action", () => {
  const root = new URL("../src/desktop/", import.meta.url);
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(file => /\.html?$/i.test(file));
  const sheets = ["settings", "experts", "statistics", "backups", "updates"];
  const triggers = panelTriggers.map(([panel]) => panel);
  const boardSections = ["merge-wait-settings"];
  assert.deepEqual(rows("view.panel"), [...sheets, ...triggers, ...boardSections, "settings-menu", "draft-add"].sort());
  assert.ok(rows("serverBoards.view").includes("section"));
  function verify(file: string, html: string) {
    const targets = [];
    const popovers = [];
    const sections = [];
    for (const [tag] of html.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<[a-z][^>]*>/gi)) {
      const id = tag.match(/\sid\s*=\s*["']?([^"'\s>]+)/i)?.[1];
      const target = tag.match(/\spopovertarget\s*=\s*["']?([^"'\s>]+)/i);
      if (target) {
        targets.push([id, target[1]]);
      }
      if (/\spopover(?=[\s=>])/i.test(tag)) {
        popovers.push(id);
      }
      if (/^<details\b/i.test(tag)) {
        sections.push(id);
      }
    }
    const mainPage = file === "index.html";
    const buttons = panelTriggers.map(([, id, target]) => [id, target]);
    const panels = [...panelTriggers.map(([, , target]) => target), "settings-menu"];
    assert.deepEqual(targets.sort(), mainPage ? buttons.sort() : [], file);
    assert.deepEqual(popovers.sort(), mainPage ? panels.sort() : [], file);
    assert.deepEqual(sections.sort(), mainPage ? boardSections : file === "server-boards.html" ? serverSections : [], file);
  }
  assert.ok(files.includes("index.html") && files.includes("server-boards.html"));
  for (const file of files) {
    const html = readFileSync(join(fileURLToPath(root), file), "utf8");
    verify(file, html);
    assert.throws(() => verify(file, html + "<button popovertarget='new'>New</button>"), assert.AssertionError);
    assert.throws(() => verify(file, html + "<details></details>"), assert.AssertionError);
  }
});

function rendererControls(text: string, server = false) {
  const tree = ts.createSourceFile("renderer.js", text, ts.ScriptTarget.Latest, true);
  const controls: Record<string, string[]> = {};
  function visit(node: ts.Node, owner: string) {
    if (ts.isFunctionDeclaration(node) && node.name) {
      owner = node.name.text;
    }
    if (server && ts.isVariableDeclaration(node) && node.name.getText(tree) === "forms" &&
        node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
      for (const entry of node.initializer.elements) {
        assert.ok(ts.isArrayLiteralExpression(entry));
        (controls.forms ??= []).push(entry.elements[1].getText(tree));
      }
    }
    if (server && ts.isBinaryExpression(node) && node.left.getText(tree).endsWith(".dataset.section")) {
      (controls[owner] ??= []).push(node.right.getText(tree));
    }
    if (ts.isBinaryExpression(node) && node.left.getText(tree).endsWith(".popoverTargetElement")) {
      (controls[owner] ??= []).push(node.left.getText(tree));
    }
    if (ts.isCallExpression(node)) {
      const fn = node.expression.getText(tree);
      let control;
      if (fn === "button" || fn === "menuItem") {
        const variable = ts.isVariableDeclaration(node.parent) && node.parent.name.getText(tree);
        const label = node.arguments[0].getText(tree);
        control = variable || label.match(/"([\w.-]+)"/)?.[1] || (ts.isIdentifier(node.arguments[0]) ? label : "button");
      } else if (server && fn === "formField") {
        control = node.arguments[2].getText(tree);
      } else if (fn.endsWith(".addEventListener")) {
        const type = node.arguments[0];
        const event = ts.isStringLiteral(type) ? type.text : "";
        if (/^(?:click|keydown|drop|contextmenu|submit|paste|change|input|dblclick|toggle)$/.test(event)) {
          const target = fn.slice(0, -".addEventListener".length).replace(/^(?:byId|element)\("(.+)"\)$/, "$1");
          control = target + "." + event;
        }
      }
      // Shared factories and automatic media-query listeners are not user actions.
      const factory = owner === "button" && (control === "item.click" || control === "control.click")
        || owner === "form" && control === "form.submit";
      if (control && !factory && control !== "systemPalette.change" && control !== "reducedMotion.change") {
        (controls[owner] ??= []).push(control);
      }
    }
    ts.forEachChild(node, child => visit(child, owner));
  }
  visit(tree, "root");
  return controls;
}

function rendererBindings() {
  // Bind local controls to their route even when the UI never calls preload.
  return [
    ["checkUpdates", "checkUpdates", "retry"],
    ["run", "openLink", "release ui.all_releases_b5b6002c"],
    ["projectStatistics", "view.panel statistics", "retry"],
    ["projectStatistics", "command project-usage", "project"],
    ["dailySection", "command daily-summary", "show"],
    ["historySection", "command timeline", "read"],
    ["projectStatistics", "command application-usage", "application"],
    ["openSettingsMenu", "view.menu settings", "app"],
    ["openSettingsMenu", "view.menu board-settings", "board"],
    ["openSettingsMenu", "view.panel statistics", "statistics"],
    ["openSettingsMenu", "view.panel backups", "backups"],
    ["openSettingsMenu", "openServerBoards", "server"],
    ["openSettingsMenu", "view.updateDetails", "update"],
    ["openSettingsMenu", "checkUpdates", "check"],
    ["mountAppMenu", "openRecent", "item"],
    ["mountAppMenu", "view.menu open-recent", "empty"],
    ["mountAppMenu", "view.menu", "item trigger.click bar.keydown document.keydown"],
    ["renderAgentRunStatus", "launchTask", "ui.retry_executor_recovery"],
    ["renderAgentRunStatus", "retryReview", "ui.retry_review"],
    ["card", "view.task", "button primary checkId"],
    ["codexTaskAction", "chatStop", "stop"],
    ["codexTaskAction", "launchTask", "launch"],
    ["laneTools", "view.filter", "answerFilter reset options.change toggle"],
    ["laneTools", "command archive-cancelled", "archive"],
    ["laneTools", "view.more", "more"],
    ["laneTools", "command create", "button"],
    ["renderBatch", "view.filter", "resetLabel"],
    ["renderWelcome", "openRecent", "open"],
    ["managerQuestionDialog", "view.close", "close"],
    ["managerQuestionDialog", "answerBoardQuestion", "skip option form.submit input.input"],
    ["draftComposer", "view.chat", "pin resize.keydown button button field.click"],
    ["draftComposer", "view.work", "dialogueToggle workToggle backgroundToggle log.click"],
    // The disclosure renders the existing INTEGRATION_CHECK_FAILED reply locally.
    ["draftComposer", "command accept", "details.toggle"],
    ["draftComposer", "boardGoal", "saveGoal pauseGoal resumeGoal clearGoal clearDialogueGoal goalText.input"],
    ["draftComposer", "boardHistory", "workRetry workOlder olderHistory"],
    ["draftComposer", "view.task", "item"],
    ["draftComposer", "view.draft tasks", "taskSearch.input pickTasks"],
    ["draftComposer", "view.panel draft-add", "add.popoverTargetElement"],
    ["draftComposer", "view.draft files", "pickFiles picker.change editor.drop input.paste"],
    ["draftComposer", "view.draft goal", "pickGoal goalChip"],
    ["draftComposer", "view.draft start", "microphone"],
    ["draftComposer", "view.draft stop", "stopVoice"],
    ["draftComposer", "view.draft cancel", "cancelVoice voiceRow.keydown"],
    ["draftComposer", "view.draft text", "input.input"],
    ["draftComposer", "boardRequest", "send.click editor.submit input.keydown"],
    ["draftComposer", "answerBoardQuestion", "answer"],
    ["draftComposer", "boardQueue", "queue.drop"],
    ["draftComposer", "showManagerEditMenu", "input.contextmenu"],
    ["renderBackgroundRun", "view.task", "id"],
    ["openBackground", "boardHistory", "older retry"],
    ["renderTaskResults", "view.draft task", "button"],
    ["syncMentions", "view.draft task", "option.click"],
    ["renderHistoryTurns", "boardQueue recover", "recover"],
    ["renderQueuedAttachmentErrors", "boardQueue", "picker.change replace remove"],
    ["renderQueuedActions", "boardQueue", "ui.retry_553b2066 ui.edit_086d59cf ui.send_now_84358b1c remove"],
    ["editQueuedMessage", "boardQueue", "saveButton cancel edit.input edit.keydown"],
    ["updateQueuedAttachments", "view.preview queue", "thumbnail"],
    ["addFiles", "view.draft files", "remove"],
    ["addFiles", "view.preview draft", "view"],
    ["taskEditor", "command update", "scheduleMode.change month.change"],
    ["reviewAttemptsDetails", "reviewerChat", "ui.retry_loading_d44dbc69"],
    ["reviewAttemptsDetails", "command metrics", "details.toggle"],
    ["checkHistory", "command check-log", "details.toggle checks.log lastError"],
    ["showCheckLog", "command check-log", "more"],
    ["showTask", "view.task", "retry button task_question.open_dialogue_button"],
    ["showTask", "command milestone", "ui.github_milestone_11d33bfa"],
    ["showTask", "command update", "picker.change ui.resume_schedule ui.edit_c25be9fb"],
    ["showTask", "attachmentPreview", "view"],
    ["showTask", "command approve", "approve"],
    ["showTask", "command return-to-draft", "ui.return_to_draft_ccd17679"],
    ["showTask", "view.review", "reviewLabel"],
    ["showTask", "command request-changes", "ui.request_changes_d5a65360"],
    ["showTask", "openWorktree", "ui.open_worktree_c2f75966"],
    ["showTask", "command cancel", "ui.cancel_task_e9e056a5"],
    ["showTask", "command manual-move", "select.change"],
    ["appendFiles", "taskResult", "row"],
    ["showResultFiles", "taskResult", "toggle result.view"],
    ["showTaskArtifacts", "revealArtifact", "link"],
    ["showTaskArtifacts", "command retain-artifacts", "save"],
    ["showAcceptedMaterials", "command accepted-artifact", "materials.more ui.view_7aa05de3 materials.download"],
    ["taskAttachmentButton", "saveAttachment", "download"],
    ["savedChangesSection", "command restore-changes", "ui.restore_in_15dbe6f3 ui.restore_in_a_separate_worktree_194c39a7"],
    ["expertReassessmentStatus", "retryExpertReassessment", "retry"],
    ["showReview", "retryReview", "retry"],
    ["showReview", "view.task", "ui.work_activity_e01957b7 task_question.open_dialogue_button"],
    ["showReview", "view.review", "refresh ui.retry_loading_d44dbc69"],
    ["showReview", "command accept", "resume ui.recover_interrupted_acceptance ui.use_an_existing_acceptance_commit_90cb1c90"],
    ["showReview", "command review", "ui.copy_request_for_agent_867df7ad"],
    ["providerAuthSettings", "setCodexAuth", "mode.change"],
    ["providerAuthSettings", "setKimiAuth", "key.change"],
    ["codexSettings", "setCodexWindowsSandbox", "sandbox.change"],
    ["roleModelSettings", "setRoleModelChain", "add list.drop"],
    ["appendEntry", "setRoleModelChain", "provider.change model.change effort.change remove"],
    ["tagColorInput", "command tag-color", "hex.input picker.change"],
    ["renderTagMerge", "command tag-merge-preview", "source.change target.change cancel.click form.submit"],
    ["renderTagMerge", "command tag-merge", "confirm.click"],
    ["renderTagSettings", "command tag-create", "add.submit"],
    ["renderTagSettings", "command tag-color", "hex.keydown hex.change"],
    ["expertSettings", "command experts", "experts.disabled search.input"],
    ["expertSettings", "command expert-save", "experts.new"],
    ["editExpert", "command expert-save", "name.input content.input experts.remove experts.add_skill add"],
    ["editExpert", "command expert-skill", "experts.view"],
    ["expertTeamSection", "view.task", "link"],
    ["expertTeamMail", "view.task", "button"],
    ["expertTeamMail", "command expert-inbox", "jump"],
    ["projectOperations", "command recover-test-data", "run apply"],
    ["backupSettings", "backupCreate", "create"],
    ["backupSettings", "backupRestore", "restore"],
    ["backupSettings", "backupAutomatic", "automatic.change"],
    ["quotaSwitch", "setQuotaPlan", "input.change"],
    ["settings", "view.panel backups", "backup.title"],
    ["settings", "view.panel experts", "experts.title"],
    ["budgetSetting", "codexBudget", "budget.submit"],
    ["bindReorderKeys", "setRoleModelChain", "handle.keydown"],
    ["appendProjectRules", "projectRules", "add list.drop form.submit"],
    ["appendRule", "projectRules", "remove"],
    ["list", "projectChecks", "button checks.add"],
    ["list", "view.template", "rust stellar taskboard"],
    ["edit", "projectChecks", "editor.change ui.cancel_4c6dcc32 ui.remove_ddae809b"],
    ["boardSettings", "projectChecks", "checks"],
    ["boardSettings", "view.panel experts", "experts.title"],
    ["boardSettings", "command settings", "review.change model.change provider.change"],
    ["boardSettings", "command archive", "ui.check_archives_now_511c7ff2"],
    ["root", "createBoard", "welcome-create.click"],
    ["root", "command git-publish", "status-publish.click"],
    ["root", "command git-push", "status-tracking.click"],
    ["root", "command settings", "autoModeSwitch.change"],
    ["boardSettings", "command merge-wait", "merge-wait-form.submit"],
    ["renderMergeWaits", "command merge-wait", "cancel.click"],
    ["root", "command auto-queue-pause", "autoQueuePauseSwitch.change"],
    ["root", "view.panel settings-menu", "app-settings.click app-settings.keydown settings-menu.keydown settings-menu.toggle"],
    ["root", "view.panel branches", "git-branches.toggle"],
    ["root", "view.panel notifications", "notifications.toggle"],
    ["root", "open", "welcome-open.click"],
    ["root", "openServerBoards", "welcome-server.click"],
    ["root", "view.panel backups", "welcome-restore.click"],
    ["root", "view.dismiss", "notice-close.click"],
    ["root", "view.close", "close-sheet.click document.keydown"],
    ["root", "view.chat", "lanes.click"],
    ["root", "openLink", "update-release.click"],
    ["root", "view.updateLater", "update-later.click"],
    ["root", "discardUpdate", "update-cancel.click"],
    ["root", "confirmUpdate", "update-action.click"],
    ["windowsLoginSetting", "windowsLogin", "checkbox.change"],
    ["appearanceSettings", "setLanguage", "languageSelect.change"],
    ["appearanceSettings", "setCloseToTray", "trayCheckbox.change"],
    ["appearanceSettings", "setTheme", "select.change"],
    ["openGitBranches", "command git-refs", "item search.input menu.keydown"],
    ["draw", "command git-switch", "entry"],
    ["renderNotifications", "openNotification", "row"],
    ["renderProjectTabs", "selectTab", "select"],
    ["renderProjectTabs", "reorderTab", "container.drop select.keydown"],
    ["renderProjectTabs", "closeTab", "close"],
    ["createBoard", "createBoard", "choice"],
    ["createBoard", "view.close", "button"],
    ["render", "command manual-columns", "name.input color.input terminal.change move button button button"],
    ["preset", "view.template", "ui.cancel_4c6dcc32"],
  ];
}

function boundAction(owner: string, control: string) {
  const matches = rendererBindings().filter(([name, , controls]) =>
    owner === name && controls.split(" ").includes(control));
  assert.equal(matches.length, 1, owner + "." + control);
  return matches[0][1].split(" ");
}

test("renderer controls have a registered and documented CLI route", t => {
  const bindings = rendererBindings();
  const documented = new Set([
    ...rows("desktop"),
    ...rows("command").map(action => "command " + action),
    ...rows("view.menu").map(action => "view.menu " + action),
    ...rows("view.panel").map(action => "view.panel " + action),
    ...rows("view.draft").map(action => "view.draft " + action),
    ...rows("view.preview").map(action => "view.preview " + action),
    ...rows("boardQueue").map(action => "boardQueue " + action),
  ]);
  const expected: Record<string, string[]> = {};
  for (const [owner, route, controls] of bindings) {
    assert.ok(documented.has(route), `Missing CLI reference for ${owner}: ${route}`);
    assert.ok(desktopActions.has(route.split(" ")[0]), `Missing CLI operation: ${route}`);
    (expected[owner] ??= []).push(...controls.split(" "));
  }
  function verify(text: string) {
    const actual = rendererControls(text);
    for (const owner of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
      assert.deepEqual(actual[owner]?.toSorted(), expected[owner]?.toSorted(), "Check CLI coverage for " + owner);
    }
  }
  verify(renderer);
  assert.throws(() => verify(renderer + '\nfunction newFeature() { button("New", run); }'), /newFeature/);
  t.diagnostic(`${Object.values(expected).flat().length} renderer bindings`);
});

test("server window controls and card sections have documented routes", t => {
  const bindings = [
    ["root", "connect", "connection.submit"],
    ["root", "disconnect", "disconnect.click"],
    ["root", "view select", "boards.change"],
    ["root", "view archive", "archive.change"],
    ["root", "view filter", "card-filter.input"],
    ["root", "view chat", "control.click"],
    ["root", "action", "acquire.click shared-chat-permission.submit form.submit"],
    ["forms", "action", '"create" "transfer" "send" "sharedChatSend"'],
    ["renderCardHistory", "view history", '"history" history.toggle'],
    ["renderCard", "view edit", '"edit"'],
    ["renderCard", "execution", 'start "finish"'],
    ["renderCard", "action", 'ui.approve_535c27a7 server.cancel "edit" "assign"'],
    ["formField", "action", "send form.submit"],
  ];
  const expected: Record<string, string[]> = {};
  const actions = rows("serverBoards.view");
  assert.deepEqual(actions, ["archive", "chat", "edit", "filter", "history", "section", "select", "state"]);
  const documented = new Set([...rows("desktop"), ...actions.map(name => "serverBoards.view " + name)]);
  for (const [owner, route, controls] of bindings) {
    const name = "serverBoards." + route;
    assert.ok(documented.has(name), name);
    assert.ok(desktopActions.has(name.split(" ")[0]), name);
    (expected[owner] ??= []).push(...controls.split(" "));
  }
  function verify(text: string) {
    const actual = rendererControls(text, true);
    for (const owner of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
      assert.deepEqual(actual[owner]?.toSorted(), expected[owner]?.toSorted(), "Check server CLI coverage for " + owner);
    }
  }
  verify(serverRenderer);
  assert.throws(() => verify(serverRenderer + '\nelement("missing").addEventListener("click", run);'), /root/);
  t.diagnostic(`${Object.values(expected).flat().length} server bindings`);
});

test("history recovery restores the same queued job through the bound CLI action without sending", async () => {
  const registration = statements.find(line => line.startsWith('ipcMain.handle("board:queue"'));
  assert.ok(registration);
  const project = realpathSync(".");
  const { handlers, senders, control } = desktopWindows([project]);
  const notifications: unknown[] = [];
  Object.assign(senders[0], {
    send(channel: string, data: unknown) {
      notifications.push([channel, structuredClone(data)]);
    },
  });
  const jobs = new Map<string, unknown>();
  const entries: { task: string }[] = [];
  const updates: string[] = [];
  const message = { text: "recover me", files: [{ name: "saved.png", url: "data:image/png;base64,AQID" }] };
  runInNewContext(stripTypeScriptTypes(registration), {
    ipcMain: { handle: handlers.set.bind(handlers) },
    stateOf: () => ({ project, board: { project } }),
    join,
    existsSync: () => false,
    storageDirectory() {},
    runtimeTransaction: (_: string, fn: (entries: unknown[]) => unknown) => fn(entries),
    listQueuedMessages: () => [...jobs.values()],
    readManagerRecovery: (board: string, file: string) =>
      board === project && file === "history.json" ? { message } : undefined,
    randomUUID: () => "job-" + jobs.size,
    writeJson: (path: string, job: unknown) => jobs.set(path, structuredClone(job)),
    broadcastBoardChat: (_: string, topic: string) => updates.push(topic),
    cliFailure: (code: string) => ({ ok: false, code }),
    t: (key: string) => key,
  });
  const [name, action] = boundAction("renderHistoryTurns", "recover");
  const recover = async (file: string) =>
    structuredClone(await control(project, name, [project, action, null, file]));
  assert.match(renderer, /const recover = button\([^;]+;\s*try\s*\{\s*await queueStorage\("recover", undefined, turn.recovery\)/);
  await assert.rejects(control(project, name, [join(project, "other"), action, null, "history.json"]),
    { code: "BOARD_CHANGED" });
  assert.deepEqual(structuredClone(await control(project, name, [project, "list"])), { ok: true, data: [] });
  assert.deepEqual(notifications, []);
  assert.deepEqual(await recover("missing.json"), { ok: true, data: null });
  notifications.length = 0;
  assert.equal(jobs.size, 0);
  entries.push({ task: "manager:dialogue" });
  assert.deepEqual(await recover("history.json"), { ok: false, code: "BOARD_REQUEST_IN_PROGRESS" });
  assert.deepEqual(notifications, []);
  assert.equal(jobs.size, 0);
  entries.pop();
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.deepEqual(await recover("history.json"), { ok: true, data: "job-0" });
    assert.equal(jobs.size, 1);
    assert.deepEqual(notifications.splice(0), [["chat:update", { project, type: "orchestrator-queue" }]]);
    assert.equal(updates.at(-1), "orchestrator-queue");
    assert.partialDeepStrictEqual(jobs.get(join(project, ".tasks", "manager-queue", "job-0.json")), {
      recovery: "history.json", draft: message.text, goal: false,
      files: [{ name: "saved.png", type: "image/png", bytes: "AQID" }],
    });
  }
});

function draftWindow() {
  const project = "board";
  const frame = {
    project,
    board: {
      tasks: [{ id: "T-0352", title: "Protocol" }],
      archived: [{ id: "T-0416", title: "Review" }],
    },
  };
  const gallery = {
    current: "",
    close() {
      this.current = "";
    },
  };
  const document = {
    activeElement: undefined as DraftElement | undefined,
    querySelector(selector: string) {
      assert.equal(selector, "dialog.image-preview[open]");
      return gallery.current ? gallery : null;
    },
  };
  class FileReader {
    result = "";
    onload = () => {};
    async readAsDataURL(blob: Blob) {
      const bytes = Buffer.from(await blob.arrayBuffer()).toString("base64");
      this.result = "data:" + blob.type + ";base64," + bytes;
      this.onload();
    }
  }
  class DraftElement extends EventTarget {
    isConnected = true;
    hidden = false;
    open = false;
    private content = "";
    get value() {
      return this.content;
    }
    set value(text: string) {
      this.content = text;
      this.setSelectionRange(text.length, text.length);
    }
    textContent = "";
    selectionStart = 0;
    selectionEnd = 0;
    children: DraftElement[] = [];
    classList = { add() {} };
    setAttribute() {}
    removeAttribute() {}
    remove() {}
    after() {}
    scrollIntoView() {}
    getContext() {}
    append(...children: DraftElement[]) {
      this.children.push(...children);
    }
    replaceChildren(...children: DraftElement[]) {
      this.children = children;
    }
    matches() {
      return this.open;
    }
    closest() {
      return null;
    }
    showPopover() {
      this.open = true;
    }
    hidePopover() {
      this.open = false;
    }
    focus() {
      document.activeElement = this;
    }
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
    setRangeText(text: string, start: number, end: number) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      this.setSelectionRange(start + text.length, start + text.length);
    }
  }
  const input = new DraftElement();
  const editor = new DraftElement();
  const host = { firstChild: editor, hidden: false };
  const clock = { now: 0 };
  const attachments = new DraftElement();
  const files: File[] = [];
  const pendingPreviews = new Map<File, string>();
  const requests: string[] = [];
  const api = {
    isWindows: true,
    async windowsSpeech(action: string): Promise<string | undefined> {
      requests.push(action);
      return action === "stop" ? "spoken" : undefined;
    },
    boardRequest: () => assert.fail("Unexpected send"),
    boardGoal: () => assert.fail("Unexpected goal change"),
  };
  const resources = { tracks: 0, contexts: 0, recorders: 0 };
  const timers = new Set<() => void>();
  const animations = new Set<() => void>();
  const mediaDevices = {
    async getUserMedia() {
      resources.tracks++;
      const track = {
        stop() {
          resources.tracks--;
        },
      };
      return { getTracks: () => [track] };
    },
  };
  class AudioContext {
    constructor() {
      resources.contexts++;
    }
    async resume() {}
    async close() {
      resources.contexts--;
    }
    createAnalyser() {
      return { fftSize: 32 };
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
  }
  const recorders: MediaRecorder[] = [];
  class MediaRecorder {
    state = "inactive";
    onstop = () => {};
    onerror = () => {};
    start() {
      this.state = "recording";
      resources.recorders++;
      recorders.push(this);
    }
    stop() {
      assert.equal(this.state, "recording");
      this.state = "inactive";
      resources.recorders--;
    }
  }
  function released() {
    assert.deepEqual(resources, { tracks: 0, contexts: 0, recorders: 0 });
    assert.equal(timers.size, 0);
    assert.equal(animations.size, 0);
  }
  const composer = rendererFunction("draftComposer");
  function part(start: string, end: string) {
    const from = composer.indexOf(start);
    const until = composer.indexOf(end, from);
    assert.ok(from >= 0 && until > from, start);
    return composer.slice(from, until);
  }
  const control = part("editor.controlDraft =", "\n  };");
  assert.deepEqual([...control.matchAll(/case "([^"]+)"/g)].map(match => match[1]).sort(), rows("view.draft"));
  const code = [
    rendererFunction("desktopView"),
    rendererFunction("openDesktopPanel"),
    part("const add = element(", "const send = element("),
    'function byId(id) { return id === "draft-add" ? add : host; }',
    part("function setGoalMode(", "const syncAction ="),
    part("const previewSource =", "editor.dispose ="),
    part("function draftImages(", "const chatMessage ="),
    part("function updateQueuedAttachments(", "function enqueue("),
    part("function addFiles(", 'picker.addEventListener("change"'),
    control + "\n  };",
    'input.addEventListener("input", syncMentions);',
    "({ desktopView, goalChip, pickGoal, mentions, taskResults, voiceRow, stopVoice, cancelVoice, microphone, menu,",
    "queued, updateQueuedAttachments, releaseMessagePreviews, previewUrls, updateDialog })",
  ];
  const runtime = runInNewContext(code.join("\n"), {
    frame, project, input, editor, document, api, files, attachments, pendingPreviews,
    host, Date: { now: () => clock.now },
    Blob, FileReader, queued: [], previewUrls: [],
    openImagePreview(_: unknown, images: { url: string }[], index: number, url: string) {
      assert.equal(gallery.current, "", "Previous preview still open");
      assert.equal(images[index].url, url);
      gallery.current = url;
    },
    ArrayBuffer, File, Event, URL, AudioContext, MediaRecorder, navigator: { mediaDevices },
    goalMode: false, dictation: undefined, savingQueuedMessage: false, localization: { locale: "en" },
    chat: { id: "chat" }, disposed: false, updateDialog: { open: false },
    t: (key: string) => key,
    message() {},
    openChat() {},
    syncPrompt() {},
    syncAction() {},
    bindLocalized() {},
    controlLabelForIcon() {},
    isImageAttachment: () => false,
    icon: () => new DraftElement(),
    element: () => new DraftElement(),
    button(label: string, handler: () => void) {
      const button = new DraftElement();
      button.textContent = label;
      button.addEventListener("click", handler);
      return button;
    },
    setTimeout(fn: () => void) {
      timers.add(fn);
      return fn;
    },
    clearTimeout: (fn: () => void) => timers.delete(fn),
    requestAnimationFrame(fn: () => void) {
      animations.add(fn);
      return fn;
    },
    cancelAnimationFrame: (fn: () => void) => animations.delete(fn),
  });
  async function run(...args: unknown[]) {
    return structuredClone(await dispatchDesktopAction("view.draft", args,
      (_, ...values) => runtime.desktopView(project, ...values))) as {
      text: string, goal: boolean, files: string[], voice: string, status: string,
    };
  }
  return {
    run, runtime, input, files, attachments, pendingPreviews, frame, gallery,
    requests, api, recorders, mediaDevices, released, host, clock,
  };
}

test("draft commands match picker, mention and goal controls without sending", async () => {
  const { run, runtime, input, frame } = draftWindow();
  assert.deepEqual(await run("state"), { text: "", goal: false, voice: "idle", status: "", files: [] });
  for (const args of [["task", "T-0352a"], ["goal", "false"], ["tasks", 352], ["text", 12], ["state", 0], ["send"]]) {
    await assert.rejects(run(...args));
  }
  await run("text", "check @35");
  assert.ok(runtime.mentions.open);
  assert.equal((await run("task", "T-0352")).text, "check T-0352 ");
  assert.equal(runtime.mentions.open, false);
  await run("tasks", "416");
  assert.ok(runtime.menu.open);
  assert.deepEqual(runtime.taskResults.children.map((item: { textContent: string }) => item.textContent), ["T-0416 · Review"]);
  assert.equal((await run("task", "T-0416")).text, "check T-0352 T-0416 ");
  assert.equal(runtime.menu.open, false);
  await run("text", "check @35");
  runtime.mentions.children[0].dispatchEvent(new Event("click"));
  assert.equal(input.value, "check T-0352 ");
  input.setSelectionRange(6, 12);
  assert.equal((await run("task", "T-0416")).text, "check T-0416 ");
  assert.equal((await run("goal", true)).goal, true);
  assert.equal(runtime.goalChip.hidden, false);
  runtime.goalChip.dispatchEvent(new Event("click"));
  assert.equal((await run("state")).goal, false);
  runtime.pickGoal.dispatchEvent(new Event("click"));
  assert.equal((await run("state")).goal, true);
  assert.equal((await run("goal", false)).goal, false);
  assert.equal(runtime.goalChip.hidden, true);
  assert.equal(input.value, "check T-0416 ");
  frame.project = "other";
  await assert.rejects(run("text", "wrong board"), /changed/i);
  assert.equal(input.value, "check T-0416 ");
});

test("draft attachment replacement validates all bytes before releasing previews", async () => {
  const { run, files, attachments, pendingPreviews } = draftWindow();
  const image = { name: "draft.png", type: "image/png", bytes: "AQID" };
  try {
    assert.deepEqual((await run("files", [image])).files, [image.name]);
    assert.equal(pendingPreviews.size, 1);
    assert.deepEqual([...new Uint8Array(await files[0].arrayBuffer())], [1, 2, 3]);
    for (const invalid of [{ bytes: "AQI!" }, { name: " " }, { type: 2 }, { link: "forbidden" }]) {
      await assert.rejects(run("files", [image, { ...image, ...invalid }]));
      assert.deepEqual((await run("state")).files, [image.name]);
      assert.equal(pendingPreviews.size, 1);
    }
    const note = { name: "note.txt", type: "text/plain", bytes: "b2s=" };
    assert.deepEqual((await run("files", [note])).files, [note.name]);
    assert.equal(await files[0].text(), "ok");
    assert.equal(pendingPreviews.size, 0);
    assert.equal(attachments.children.length, 1);
    assert.deepEqual((await run("files", [])).files, []);
    assert.equal(attachments.hidden, true);
    assert.equal(attachments.children.length, 0);
  } finally {
    for (const url of pendingPreviews.values()) {
      URL.revokeObjectURL(url);
    }
  }
});

test("bound draft and queue previews select the same images as their buttons without changing the queue", async t => {
  const { runtime, run, host, attachments, pendingPreviews, frame, gallery } = draftWindow();
  const draft = boundAction("addFiles", "view");
  const queue = boundAction("updateQueuedAttachments", "thumbnail");
  const close = ["view.preview", "close"];
  const preview = async ([name, action]: string[], ...args: unknown[]) =>
    structuredClone(await dispatchDesktopAction(name, [action, ...args], (channel, ...values) => {
      assert.equal(channel, "view:action");
      return runtime.desktopView(frame.project, ...values);
    }));
  const note = { name: "note.txt", type: "text/plain", bytes: "eA==" };
  const first = { name: "first.png", type: "image/png", bytes: "AQID" };
  const second = { name: "second.gif", type: "image/gif", bytes: "BAU=" };
  const job = {
    id: "job",
    preview: { after() {} },
    row: {},
    attachmentErrors: ["missing"],
    messageFiles: [] as { name: string, url?: string }[],
    attachmentPreview: undefined as EventTarget | undefined,
    retryAt: 0,
  };
  runtime.queued.push(job);
  t.after(() => {
    runtime.releaseMessagePreviews(job.messageFiles);
    for (const url of pendingPreviews.values()) {
      URL.revokeObjectURL(url);
    }
  });
  await run("files", [first, note, second]);
  const files = [first, note, second, first].map(file =>
    ({ ...file, bytes: Buffer.from(file.bytes, "base64") }));
  runtime.updateQueuedAttachments(job, files);
  const snapshot = structuredClone(job.messageFiles);
  attachments.children[2].children[0].dispatchEvent(new Event("click"));
  const draftUrl = gallery.current;
  assert.ok(draftUrl);
  assert.deepEqual(await preview(draft, 1), { ...second, index: 1, count: 2 });
  assert.equal(gallery.current, draftUrl);
  assert.deepEqual(await preview(close), { open: false });
  assert.equal(gallery.current, "");
  job.attachmentPreview!.dispatchEvent(new Event("click"));
  assert.equal(gallery.current, job.messageFiles[2].url);
  assert.deepEqual(await preview(queue, 0, job.id), { ...second, index: 0, count: 2 });
  assert.equal(gallery.current, job.messageFiles[2].url);
  assert.deepEqual(await preview(queue, 1, job.id), { ...first, index: 1, count: 2 });
  assert.equal(gallery.current, job.messageFiles[3].url);
  assert.deepEqual(structuredClone(job.messageFiles), snapshot);
  assert.equal(runtime.queued.length, 1);
  assert.equal(runtime.queued[0], job);
  for (const invalid of [-1, 2, 0.5, "1", "1x", "1e0", null]) {
    await assert.rejects(preview(queue, invalid, job.id));
    await assert.rejects(preview(draft, invalid));
  }
  await assert.rejects(preview(queue, 0));
  await assert.rejects(preview(queue, 0, "missing"));
  await assert.rejects(preview(draft, 0, job.id));
  host.hidden = true;
  await assert.rejects(preview(draft, 0));
  await preview(close);
  host.hidden = false;
  runtime.updateDialog.open = true;
  await assert.rejects(preview(queue, 0, job.id));
  runtime.updateDialog.open = false;
  job.retryAt = 1;
  await assert.rejects(preview(queue, 0, job.id));
  job.retryAt = 0;
  const reading = preview(queue, 0, job.id);
  runtime.updateQueuedAttachments(job, []);
  await assert.rejects(reading, /changed/i);
  assert.equal(runtime.previewUrls.length, 0);
  await run("files", []);
  await assert.rejects(preview(draft, 0));
  assert.equal(gallery.current, "");
});

test("draft dictation releases the stream, recorder, audio context and timers on stop, cancel and errors", async () => {
  const { run, runtime, requests, recorders, mediaDevices, released } = draftWindow();
  await assert.rejects(run("stop"), /no active/i);
  for (let cycle = 0; cycle < 2; cycle++) {
    await run("text", "note");
    assert.equal((await run("start")).voice, "recording");
    await assert.rejects(run("start"), /busy/i);
    await assert.rejects(run("text", "busy"), /busy/i);
    assert.equal((await run("stop")).voice, "transcribing");
    released();
    recorders.at(-1)!.onstop();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.partialDeepStrictEqual(await run("state"), { voice: "idle", text: "note spoken " });
    assert.deepEqual(requests.splice(0), ["start", "stop", "cancel"]);
    released();
  }
  for (const action of ["cancel", "Escape", "error"]) {
    await run("start");
    if (action === "cancel") {
      await run("cancel");
    } else if (action === "Escape") {
      runtime.voiceRow.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
    } else {
      recorders.at(-1)!.onerror();
    }
    recorders.at(-1)!.onstop();
    const state = await run("state");
    assert.equal(state.text, "note spoken ");
    assert.equal(state.voice, "idle");
    assert.equal(Boolean(state.status), action === "error");
    assert.deepEqual(requests.splice(0), ["start", "cancel"]);
    released();
  }
  const acquire = mediaDevices.getUserMedia;
  mediaDevices.getUserMedia = async () => {
    throw new Error("denied");
  };
  await assert.rejects(run("start"), /microphone/i);
  released();
  const gate = Promise.withResolvers<void>();
  mediaDevices.getUserMedia = () => gate.promise.then(acquire);
  const opening = run("start");
  assert.equal((await run("state")).voice, "opening");
  await run("cancel");
  gate.resolve();
  await assert.rejects(opening);
  released();
  mediaDevices.getUserMedia = acquire;
  await run("start");
  await run("stop");
  await run("cancel");
  recorders.at(-1)!.onstop();
  assert.partialDeepStrictEqual(await run("state"), { voice: "idle", text: "note spoken " });
  released();
});

test("draft refuses late microphone access and allows cleanup after switching to the archive", async () => {
  const { host, clock, run, mediaDevices, recorders, released, api } = draftWindow();
  const acquire = mediaDevices.getUserMedia;
  for (const delay of [25_000, 25_001, 24_999]) {
    mediaDevices.getUserMedia = async () => {
      clock.now += delay;
      return acquire();
    };
    if (delay >= 25_000) {
      await assert.rejects(run("start"));
      assert.equal(recorders.length, 0);
      released();
    } else {
      assert.equal((await run("start")).voice, "recording");
    }
  }
  host.hidden = true;
  assert.equal((await run("state")).voice, "recording");
  await assert.rejects(run("text", "wrong view"), /unavailable/i);
  const result = Promise.withResolvers<string>();
  api.windowsSpeech = async action => action === "stop" ? result.promise : undefined;
  await run("stop");
  recorders.at(-1)!.onstop();
  assert.equal((await run("state")).voice, "transcribing");
  await run("cancel");
  result.resolve("late");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.partialDeepStrictEqual(await run("state"), { text: "", voice: "idle" });
  await assert.rejects(run("start"), /unavailable/i);
  released();
});

test("renderer view actions apply filters, browse results and reject stale requests", async () => {
  const project = "first";
  const review = { id: "T-0352", title: "Проверка", status: "review" };
  const archived = { id: "T-0347", title: "Архив", status: "done", tags: ["Важное"] };
  const frame = { project, board: { tasks: [review], archived: [archived] } };
  const sheet = {
    open: true,
    close() {
      this.open = false;
    },
  };
  const events: unknown[] = [];
  const options = [{ value: "tag", checked: false }];
  const editor = {
    showWork: (...args: unknown[]) => events.push(args),
    closeChat: () => events.push("close"),
    hasAttribute: () => true,
  };
  const context = {
    frame, sheet, archiveView: false, sheetKind: "task", taskInSheet: review,
    lanePreferences: {}, state: "review", priorities: ["normal", "urgent"], priority: { value: "" },
    selected: new Set<string>(), boardTags: new Map([["tag", "Tag"]]), tagKey: (value: string) => value.toLowerCase(),
    options: { querySelectorAll: () => options }, matching: [review],
    persist: () => events.push("saved"),
    updateCards: () => events.push("cards"),
    updateCollapse: () => events.push("collapsed"),
    command: () => review,
    showReview: (task: unknown) => events.push(task),
    showTask: (...args: unknown[]) => events.push(args),
    runDesktopMenu: (name: string) => events.push(name),
    expertSettings: () => events.push("experts"),
    backupSettings: () => events.push("backups"),
    settings: () => events.push("settings"),
    projectStatistics: () => events.push("statistics"),
    checkUpdates: () => events.push("updates"),
    dismissNotice: () => events.push("dismiss"),
    byId: () => ({ firstChild: editor }),
    editor, savingQueuedMessage: false, pinned: false, height: 240,
    quotes: [], quoteDraft: { close: () => {}, render: () => {} },
    syncAction: () => events.push("quotes"),
    openChat: () => events.push("open"),
    setPinned(value: boolean) {
      context.pinned = value;
    },
    resizeChat(value: number) {
      context.height = value;
    },
    boardLanes: new Map(),
  };
  const start = renderer.indexOf("async function desktopView(");
  const panels = renderer.slice(renderer.indexOf("async function openDesktopPanel("), start);
  const view = renderer.slice(start, renderer.indexOf("\n}", start) + 2);
  const configStart = renderer.indexOf("function configure(values)", renderer.indexOf("function laneTools("));
  const config = renderer.slice(configStart, renderer.indexOf("\n  }", configStart) + 4);
  const actions = [...view.matchAll(/case "([^"]+)"/g)].map(match => "view." + match[1]);
  assert.deepEqual(actions.sort(), [...desktopActions.keys()].filter(name => name.startsWith("view.")).sort());
  const chatStart = renderer.indexOf("editor.configureChat = ");
  const chatSource = renderer.slice(chatStart, renderer.indexOf("\n  };", chatStart) + 5);
  const runtime = runInNewContext([panels, view, config, chatSource, "({ desktopView, configure })"].join("\n"), context);
  context.boardLanes.set("review", { tools: { configure: runtime.configure, more: () => events.push("more") } });
  const run = (action: string, ...args: unknown[]) => dispatchDesktopAction("view." + action, args,
    (_, ...values) => runtime.desktopView(project, ...values));
  assert.deepEqual(structuredClone(await run("search", "провЕРКА")), [review]);
  assert.deepEqual(structuredClone(await run("search", "важное")), [{ id: "T-0347", title: "Архив", status: "done" }]);
  await assert.rejects(run("review", archived.id), /unavailable/i);
  await assert.rejects(run("filter", "review", { collapsed: "true" }), /invalid/i);
  await assert.rejects(run("filter", "review", { tags: ["missing"] }), /invalid/i);
  assert.deepEqual(events, []);
  await run("filter", "review", { tags: ["Tag"], priority: "urgent", collapsed: true });
  assert.equal(context.priority.value, "urgent");
  assert.equal(options[0].checked, true);
  await run("filter", "review", {});
  assert.equal(context.priority.value, "");
  assert.equal(options[0].checked, false);
  assert.deepEqual(events.splice(0), ["saved", "cards", "collapsed", "saved", "cards", "collapsed"]);
  await run("more", "review");
  await run("menu", "settings");
  await run("review", review.id);
  await run("task", review.id, true);
  await run("work", "background");
  const panelNames = ["experts", "backups", "settings", "statistics", "updates"];
  for (const panel of panelNames) {
    await run("panel", panel);
  }
  await assert.rejects(run("panel", "unknown"), /unknown/i);
  await run("dismiss");
  assert.deepEqual(events.splice(0), ["more", "settings", review, [review.id, true], [false, true], ...panelNames, "dismiss"]);
  for (const height of [0, "10", "1e2", "5a", 1.5, false]) {
    await assert.rejects(run("chat", { pinned: true, height }), /invalid/i);
  }
  assert.equal(context.pinned, false);
  const chat = { pinned: true, height: 320, open: true, quotes: [{ source: "пользователь", comment: "текст" }] };
  assert.deepEqual(structuredClone(await run("chat", chat)), chat);
  assert.deepEqual(events, ["saved", "quotes", "open"]);
  context.savingQueuedMessage = true;
  await assert.rejects(run("chat", { quotes: [] }), /busy/i);
  assert.deepEqual(structuredClone(context.quotes), chat.quotes);
  await run("close");
  assert.partialDeepStrictEqual(structuredClone(await run("state")), { project, sheet: null });
  frame.project = "second";
  await assert.rejects(run("search", ""), /changed/i);
});

const cli = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));

test("reviewer output is readable beyond the preview without opening a save dialog", async t => {
  const project = mkdtempSync(join(tmpdir(), "review-output-"));
  t.after(() => {
    rmSync(project, { recursive: true, force: true, maxRetries: 5 });
    assert.ok(!existsSync(project));
  });
  mkdirSync(join(project, ".tasks"));
  const id = "T-0001";
  const text = "x".repeat(16383) + "🐾\npassword=private\nfailure";
  const short = { id: "2", type: "commandExecution", title: "short", text: "password=private\nok", status: "completed" };
  await withReviewerChat(project, id, () => {}, async publish => {
    publish([{ id: "1", type: "commandExecution", title: "test", text, status: "failed", exitCode: 3 }, short]);
    assert.doesNotMatch(JSON.stringify(readReviewerChatPage(project, id)), /private/);
  });
  const definition = statements.find(item => item.startsWith('ipcMain.handle("board:reviewerChat"'));
  assert.ok(definition);
  const handler = runInNewContext(stripTypeScriptTypes(definition), {
    ipcMain: { handle: (_channel: string, fn: Invoke) => fn },
    stateOf: () => ({ project }),
    taskIdPattern, readReviewerChatPage, readReviewerCommandOutput, logPage, TaskboardError, cliFailure,
    t: (key: string) => key,
  });
  const invoke: Invoke = (channel, ...args) => {
    assert.equal(channel, "board:reviewerChat");
    return handler("event", ...args);
  };
  const api = preload("preload.cjs", invoke);
  const read = async (query?: unknown) => {
    const result = await dispatchDesktopAction("reviewerChat", [id, query], invoke);
    assert.deepEqual(result, await api.reviewerChat(id, query));
    return result as ReturnType<typeof handler>;
  };
  const initial = await read();
  assert.doesNotMatch(JSON.stringify(initial), /private/);
  const [attempt] = initial.data.attempts;
  assert.match(attempt.items[0].text, /password=\[redacted\]\nfailure$/);
  assert.equal(attempt.items[1].text, "password=[redacted]\nok");
  const position = attempt.items[0].reviewerOutputPosition;
  assert.equal(position, 0);
  const selector = { attempt: attempt.id, position };
  for (const offset of [-1, "2e2", "3a", 16384]) {
    assert.equal((await read({ ...selector, offset })).error.code, "INVALID_INPUT");
  }
  const first = (await read(selector)).data;
  assert.equal(first.nextOffset, 16385);
  const last = (await read({ ...selector, offset: first.nextOffset })).data;
  assert.equal(last.nextOffset, undefined);
  const saved = readReviewerCommandOutput(project, id, attempt.id, position);
  assert.equal(saved, text);
  assert.equal(first.output + last.output, saved.replace("private", "[redacted]"));
  assert.doesNotMatch(JSON.stringify([first, last]), /private/);
  assert.equal((await read({ ...selector, position: 1 })).data.output, attempt.items[1].text);
  assert.equal((await read({ ...selector, position: 2 })).error.code, "REVIEWER_CHAT_FAILED");
});

test("manager-status reads T-0566 without changing the board and matches the goal panel across tabs", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "manager status ")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    assert.ok(!existsSync(root));
  });
  const directory = join(root, ".tasks");
  const goalId = randomUUID();
  const now = Date.parse("2026-12-31T12:00:00Z");
  const accepted = now - 42_000;
  initializeBoard({ root, directory, repository: null }, store => {
    store.index.settings.autoMode = true;
    store.index.settings.taskLimits = { executor: 4 };
    const task = createTask("T-0566", { actor: "user", title: "Starmorrow" });
    task.status = "done";
    task.history.push({ ...task.history[0], action: "accept", to: "done", at: new Date(accepted).toISOString() });
    store.create(task);
  });
  writeJson(join(directory, "manager-dialog.json"), {
    provider: "codex", id: goalId, goal: { status: "active", objective: "Starmorrow" },
  });
  writeJson(join(directory, "iterative-goal.json"), {
    goalId, enabled: true, questions: [], lastTurnAt: now - 90_000,
    planningWait: { project: root, goalId, task: "T-0566", revision: 1, kind: "accepted",
      condition: "done", reason: "Жду приёмки T-0566" },
  });
  const files = () => readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => {
      const path = join(entry.parentPath, entry.name);
      return [path, readFileSync(path)];
    });
  const journal = join(directory, "test-recovery.json");
  writeJson(journal, { root, files: [], before: sha256(readFileSync(join(directory, "board.json"))) });
  const before = files();
  const read = (...flags: string[]) => {
    const result = spawnSync(process.execPath, [
      "--import", "data:text/javascript,Date.now%3D()%3D%3E" + now,
      fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)), "--project", root, ...flags, "manager-status",
    ], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout.trim();
  };
  const data = JSON.parse(read("--json")).data;
  assert.equal(data.satisfied, true);
  assert.equal(data.event, "T-0566");
  assert.equal(data.status, "idle");
  assert.equal(data.idleMs, 42_000);
  assert.equal(data.waitingMs, 48_000);
  assert.equal(data.lastTurnAt, now - 90_000);
  assert.deepEqual([data.occupied, data.free, data.ready, data.target], [0, 4, 0, 8]);
  assert.match(data.next, /резерва/);
  const text = read();
  assert.equal(text, data.lines.join("\n"));
  assert.deepEqual(files(), before);
  rmSync(journal);
  const saved = readFileSync(join(directory, "iterative-goal.json"));
  const rule = { kind: "status", scope: "board" };
  for (const [floor, satisfied] of [[accepted, false], [accepted - 1, true]] as const) {
    writeJson(join(directory, "iterative-goal.json"), {
      goalId, enabled: true, questions: [], observingSince: floor, rules: [rule], lastRun: [{ kind: "interval" }],
    });
    const unchanged = files();
    const current = JSON.parse(read("--json")).data;
    assert.equal(current.satisfied, satisfied);
    assert.equal(current.conditionKind, "status");
    assert.equal(current.event, satisfied ? "T-0566" : "board");
    assert.equal(current.status, satisfied ? "pending" : "waiting");
    assert.equal(read(), current.lines.join("\n"));
    assert.deepEqual(files(), unchanged);
  }
  writeFileSync(join(directory, "iterative-goal.json"), saved);
  assert.deepEqual(JSON.parse(read("--json")).data, data);
  const render = runInNewContext(rendererFunction("renderManagerStatus") + "\nrenderManagerStatus");
  const node = { textContent: "", hidden: false };
  const frame = { project: root, managerStatus: data };
  for (let cycle = 0; cycle < 3; cycle++) {
    render(node, frame, root);
    assert.equal(node.textContent, text);
    render(node, frame, "other");
    assert.equal(node.textContent, "");
    assert.equal(node.hidden, true);
  }
  runtimeTransaction(root, entries => {
    entries.push({ id: randomUUID(), kind: "slot", role: "executor", owner: process.pid, task: "T-0567" });
  });
  const busy = JSON.parse(read("--json")).data;
  assert.deepEqual([busy.occupied, busy.free, busy.idleMs], [1, 3, 0]);
  render(node, { project: root, managerStatus: busy }, root);
  assert.doesNotMatch(node.textContent, /42000/);
  assert.match(node.textContent, /Свободны — 3/);
});

const compileCache = mkdtempSync(join(tmpdir(), "parity-compile-"));
after(() => {
  rmSync(compileCache, { recursive: true, force: true });
  assert.equal(existsSync(compileCache), false);
});

test("check-log reads the same failed attempt through the card and offline CLI after restart", async t => {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), "check-history-")));
  t.after(() => {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    assert.ok(!existsSync(profile));
  });
  const [project, other] = ["Проект A", "Проект B"].map(name => {
    const root = join(profile, name);
    mkdirSync(root);
    initializeBoard({ root, directory: join(root, ".tasks"), repository: null }, store =>
      store.create(createTask(store.allocateId(), { actor: "user", title: "Logs" })));
    return root;
  });
  const id = "T-0001";
  const dir = reports(profile, project);
  const boardFile = join(project, ".tasks", "board.json");
  const before = readFileSync(boardFile);
  const runId = randomUUID();
  const failure = {
    runId, name: "Проверка хранилища", started: Date.parse("2026-03-01T09:00:00Z"),
    stage: "merge", command: "cargo test", platform: "WSL archlinux", durationMs: 230,
    attempt: randomUUID(), remaining: ["Lint"], decision: "No matching verified result",
    environment: { host: "win32", versions: { token: "sensitive" } },
    passed: false, outcome: "failed", exitCode: 101, reason: "StorageFull", truncated: true,
    targetHead: "a".repeat(40), submitted: "b".repeat(40), tree: "c".repeat(40),
  };
  const invoke = (root: string, args: string[], input: unknown, json = true) => {
    const result = spawnSync(process.execPath, [cli, "--project", root, "--profile", profile,
      ...(json ? ["--json"] : []), ...args, "--stdin"], {
      encoding: "utf8", input: JSON.stringify(input), windowsHide: true,
      env: { ...process.env, NODE_COMPILE_CACHE: compileCache },
    });
    assert.ok(result.stdout, result.stderr);
    return json ? JSON.parse(result.stdout) : result.stdout;
  };
  const api = preload("preload.cjs", headlessHandlers({
    project, cli: (args, input) => invoke(project, args, input),
  }).invoke);
  const ui = (input: unknown) => api.command("check-log", id, input, project);
  const args = ["check-log", id];
  for (const outcome of ["timeout", "start-error"]) {
    saveCheckLog(dir, id, { ...failure, runId: randomUUID(), outcome, reason: outcome, exitCode: null,
      stage: outcome === "timeout" ? "submit" : "review" }, outcome);
    const last = invoke(project, [...args, "last-error"], {});
    assert.equal(last.data.outcome, outcome);
    assert.deepEqual(await ui({ lastError: true }), last);
  }
  const prefix = "x".repeat(16383) + "🐾\nStorageFull\n";
  const output = prefix + 'password=sensitive\n{"password":"sensitive","nested":{"access_token":"one\\" two"},"code":101}';
  const masked = prefix + 'password=[redacted]\n{"password":"[redacted]","nested":{"access_token":"[redacted]"},"code":101}';
  saveCheckLog(dir, id, failure, output);
  const history = new DatabaseSync(join(dir, "history.sqlite"), { readOnly: true });
  try {
    const saved = history.prepare("SELECT metadata, output FROM runs WHERE id=?").get(runId);
    assert.equal(saved?.output, masked);
    assert.doesNotMatch(String(saved?.metadata), /sensitive/);
  } finally {
    history.close();
  }
  saveCheckLog(dir, id, { ...failure, runId: randomUUID(), passed: true, outcome: "passed",
    exitCode: 0, reason: null, truncated: false, tree: "d".repeat(40) }, "OK");
  const list = invoke(project, args, {});
  assert.equal(list.data.runs.length, 4);
  const human = invoke(project, args, {}, false);
  for (const field of [failure.name, failure.attempt, failure.decision, "Lint"]) {
    assert.ok(human.includes(field), field);
  }
  assert.deepEqual(await ui({}), list);
  assert.doesNotMatch(JSON.stringify(list), /sensitive/);
  const first = invoke(project, [...args, runId], {});
  assert.deepEqual(await ui({ lastError: true }), first);
  assert.equal(first.data.exitCode, 101);
  assert.equal(first.data.reason, "StorageFull");
  assert.equal(first.data.truncated, true);
  const page = { runId, offset: first.data.nextOffset };
  const second = invoke(project, args, page);
  const rendered = await ui(page);
  assert.deepEqual(rendered, second);
  assert.doesNotMatch(JSON.stringify(rendered), /sensitive|two/);
  assert.equal(first.data.output + second.data.output, masked);
  const visible: string[] = [];
  let loadMore: (() => Promise<void>) | undefined;
  const display = runInNewContext(rendererFunction("showCheckLog") + "\nshowCheckLog", {
    api,
    element: () => ({ append: (text: string) => visible.push(text) }),
    button(_label: unknown, action: () => Promise<void>) {
      loadMore = action;
      return {
        remove() {
          loadMore = undefined;
        },
      };
    },
  });
  await display({ append() {} }, project, id, { lastError: true });
  assert.ok(loadMore);
  await loadMore();
  assert.equal(loadMore, undefined);
  const log = visible.join("");
  assert.ok(log.endsWith(masked));
  for (const field of [failure.name, runId, failure.command, failure.platform, "exit=101", "StorageFull", "truncated=true",
    failure.attempt, failure.decision, "Lint"]) {
    assert.ok(log.slice(0, -masked.length).includes(field), field);
  }
  const verifyPage = (data: unknown) => assert.deepEqual(data, first.data);
  verifyPage((await ui({ runId }) as { data: unknown }).data);
  for (const key of ["output", "reason", "exitCode", "nextOffset"]) {
    const incomplete = { ...first.data };
    delete incomplete[key];
    assert.throws(() => verifyPage(incomplete), assert.AssertionError);
  }
  assert.match(invoke(project, [...args, "last-error"], {}, false), /StorageFull/);
  const foreign = invoke(other, args, { runId });
  assert.equal(foreign.error.code, "CHECK_LOG_NOT_FOUND");
  assert.deepEqual(await ui({ runId: randomUUID() }), foreign);
  assert.deepEqual(readFileSync(boardFile), before);
  const otherDir = reports(profile, other);
  saveCheckLog(otherDir, id, failure, "other board");
  assert.equal(invoke(other, args, { runId }).data.output, "other board");
  assert.deepEqual(await ui({ runId }), first);
  // An older build could persist raw JSON. Reading must mask it before slicing pages.
  const legacy = new DatabaseSync(join(dir, "history.sqlite"));
  try {
    legacy.prepare("UPDATE runs SET output=? WHERE id=?").run(output, runId);
    assert.deepEqual(await ui(page), second);
    assert.deepEqual(invoke(project, args, page), second);
    assert.equal(legacy.prepare("SELECT output FROM runs WHERE id=?").get(runId)?.output, output);
  } finally {
    legacy.close();
  }
  for (const offset of ["1a", "1e2", -1, 16384]) {
    assert.throws(() => readCheckLog(profile, project, id, { runId, offset }), { code: "INVALID_INPUT" });
  }
  for (let i = 0; i < 128; i++) {
    saveCheckLog(dir, id, { runId: randomUUID(), passed: true, truncated: false }, "");
  }
  assert.throws(() => readCheckLog(profile, project, id, { runId }), { code: "CHECK_LOG_EXPIRED" });
  const broken = new DatabaseSync(join(dir, "history.sqlite"));
  try {
    broken.exec("DROP TABLE runs");
  } finally {
    broken.close();
  }
  const unavailable = invoke(project, args, { runId });
  assert.equal(unavailable.error.code, "CHECK_LOG_UNAVAILABLE");
  assert.deepEqual(await ui({ runId }), unavailable);
});

function desktopWindows(projects: (string | undefined)[]) {
  const html = { href: "file:///index.html" };
  const selected = statements.filter(statement =>
    /^(?:async )?function (?:controlDesktop|controlView|stateOf|windowForFrame)\(/.test(statement));
  type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;
  const handlers = new Map<string, Handler>();
  const senders = projects.map((_, id) => Object.assign(new EventEmitter(), {
    id,
    mainFrame: { url: html.href },
    isDestroyed: () => false,
    postMessage(channel: string, message: unknown, [port]: MessagePort[]) {
      assert.equal(channel, "desktop:view");
      port.postMessage({ data: { result: message } });
      port.close();
    },
  }));
  const windowStates = new Map(senders.map((webContents, id) => [id, {
    window: { webContents, isDestroyed: () => false },
    active: { project: projects[id], window: { isDestroyed: () => false } },
  }]));
  const context = {
    isAbsolute, projectPath: realpathSync, TaskboardError, dispatchDesktopAction, html, windowStates,
    ipcMain: { handlers }, MessageChannelMain: MessageChannel, setTimeout, clearTimeout,
  };
  const code = stripTypeScriptTypes(selected.join("\n") + "\ncontrolDesktop");
  const control = runInNewContext(code, context) as (project: string, name: string, args: unknown[]) => Promise<unknown>;
  return { control, handlers, senders, context, selected };
}

test("welcome window can open server boards and restore a backup after confirmation", async () => {
  const { control, handlers, context, selected } = desktopWindows([undefined]);
  const registrations = statements.filter(statement =>
    /^ipcMain.handle\("(?:board:openServer|backups:status|backups:restore)"/.test(statement));
  const effects: string[] = [];
  let response = 1;
  const copy = { project: "original", id: "copy", createdAt: 0 };
  runInNewContext(stripTypeScriptTypes([...selected, ...registrations].join("\n")), {
    ...context,
    ipcMain: { handle: handlers.set.bind(handlers) },
    t: (key: string) => key,
    localization: { locale: "en" },
    join,
    showServerBoards: () => effects.push("server"),
    backups: () => ({
      status(project: unknown) {
        assert.equal(project, undefined);
        return [copy];
      },
      verify: () => copy,
      restore(id: string, parent: string) {
        effects.push("restore " + id);
        return join(parent, id);
      },
    }),
    dialog: {
      showOpenDialog: () => ({ filePaths: [tmpdir()] }),
      showMessageBox: () => ({ response }),
    },
    openProject: (_state: unknown, project: string) => effects.push(project),
  });
  const call = (name: string, ...args: unknown[]) => control(tmpdir(), name, args);
  await call("openServerBoards");
  assert.deepEqual(await call("backupStatus"), [copy]);
  await call("backupRestore", copy.id);
  assert.deepEqual(effects, ["server"]);
  response = 0;
  assert.equal(await call("backupRestore", copy.id), true);
  assert.deepEqual(effects, ["server", "restore copy", join(tmpdir(), copy.id)]);
  await assert.rejects(call("backupCreate"), /activate/i);
  await assert.rejects(call("view.panel", "branches"), /activate/i);
  await assert.rejects(call("view.menu", "board-settings"), /activate/i);
  await assert.rejects(call("command", "project-usage"), /activate/i);
  handlers.set("board:command", (_event, action) => action);
  assert.equal(await call("command", "application-usage"), "application-usage");
  const actions = [
    ["panel", "backups"], ["panel", "settings"], ["panel", "statistics"], ["panel", "updates"],
    ["panel", "limits"], ["panel", "notifications"], ["panel", "settings-menu"],
    ["menu", "open-recent"], ["menu", "settings"], ["updateDetails"], ["updateLater"], ["state"], ["close"],
  ];
  for (const [name, ...args] of actions) {
    assert.deepEqual(await call("view." + name, ...args), { project: undefined, args: [name, ...args] });
  }
});

function rendererFunction(name: string) {
  const start = renderer.indexOf("function " + name + "(");
  assert.notEqual(start, -1, name);
  return renderer.slice(renderer.lastIndexOf("\n", start) + 1, renderer.indexOf("\n}", start) + 2);
}

test("server window connects, filters, checks card permissions and resets on selection and disconnect", async () => {
  class ServerNode {
    id: string;
    value = "";
    hidden = false;
    checked = false;
    open = false;
    dataset: Record<string, string> = {};
    children: ServerNode[] = [];
    get options() {
      return this.children;
    }
    constructor(id: string) {
      this.id = id;
    }
    addEventListener() {}
    toggleAttribute() {}
    reset() {}
    setAttribute() {}
    getAttribute() {
      return this.id;
    }
    append(...children: ServerNode[]) {
      this.children.push(...children);
    }
    replaceChildren(...children: ServerNode[]) {
      this.children = children;
    }
    querySelectorAll(selector: string) {
      if (selector === "button") {
        return [new ServerNode("dialogue-view"), new ServerNode("shared-chat-view")];
      }
      assert.equal(selector, "article");
      return this.children.map(item => item.children[0]);
    }
    querySelector(selector: string) {
      if (selector === "button[type=submit]") {
        return new ServerNode("submit");
      }
      return this.children.find(child => child.dataset.section && selector.includes(child.dataset.section));
    }
  }
  const nodes = new Map<string, ServerNode>();
  function element(id: string) {
    if (!nodes.has(id)) {
      nodes.set(id, new ServerNode(id));
    }
    return nodes.get(id)!;
  }
  const boards = [{ board_id: "one" }, { board_id: "two" }];
  const fixture = [
    { id: "A", title: "First", state: "ready", revision: 3 },
    { id: "B", title: "Second" },
    { id: "C", title: "Old", archived: true, state: "draft", revision: 1 },
  ];
  let confirmed = false;
  let confirmations = 0;
  const requests: unknown[] = [];
  const window = {
    confirm() {
      confirmations++;
      return confirmed;
    },
    serverBoards: {
      onDesktopView(listener: Invoke) {
        invoke = listener;
      },
      connect: (address: string, key: string) => key === "valid" ? { ok: true, address, boards } : { ok: false, status: 401 },
      disconnect: () => ({ ok: true }),
      action(...args: unknown[]) {
        requests.push(structuredClone(args));
        return { ok: true };
      },
    },
    taskboardLocalization: { text: (key: string) => key },
    clearTimeout() {},
    setTimeout() {},
    addEventListener() {},
  };
  let invoke: Invoke = () => assert.fail("Missing server view registration");
  const document = { getElementById: element, createElement: (tag: string) => new ServerNode(tag) };
  // Replace only startup and polling. The renderer builds the actual card tree and permission-dependent sections.
  const refresh = runInNewContext(serverRenderer.slice(0, serverRenderer.lastIndexOf("void bootstrap();")) + `
    (permissions => {
      renderOverview({ actor: { user: "me" }, permissions });
      cards = fixture;
      renderCards();
    })`, { document, window, fixture });
  const server = source("src/desktop/server-boards.ts");
  const start = server.indexOf("export function controlServerBoards");
  const code = server.slice(start, server.indexOf("\n}", start) + 2).replace("export ", "");
  const sender = { isDestroyed: () => false };
  const control = runInNewContext(stripTypeScriptTypes(code + "\ncontrolServerBoards"), {
    currentWindow: { webContents: sender },
    serverWindow() {},
  });
  const route = (channel: string, ...args: unknown[]) => control(channel, args,
    (target: unknown, project: unknown, [action, ...values]: [string, ...unknown[]]) => {
      assert.equal(target, sender);
      assert.equal(project, undefined);
      return invoke(action, ...values);
    });
  const call = async (name: string, ...args: unknown[]) =>
    structuredClone(await dispatchDesktopAction("serverBoards." + name, args, route));
  const view = (action: string, ...args: unknown[]) => call("view", action, ...args);
  const state = () => view("state");
  const articles = () => element("cards").querySelectorAll("article");
  assert.deepEqual(await call("connect", "address", "bad"), { ok: false, status: 401 });
  assert.partialDeepStrictEqual(await state(), { connected: false, boards: [] });
  await call("connect", "address", "valid");
  assert.equal(element("connection").hidden, true);
  assert.partialDeepStrictEqual(await state(), { board: "one", boards: ["one", "two"], ready: false });
  await assert.rejects(view("archive", "one", true), /not ready/i);
  refresh([]);
  await assert.rejects(view("section", "one", "unknown", true));
  await assert.rejects(view("section", "two", "server-settings", true));
  await assert.rejects(view("section", "one", "server-settings", "false"));
  for (const id of ["create-card", "transfer-owner"]) {
    await assert.rejects(view("section", "one", id, true));
    assert.equal(element(id).open, false);
  }
  refresh(["card.create", "auto.manage"]);
  for (const id of serverSections) {
    for (const open of [true, true, false]) {
      assert.deepEqual(await view("section", "one", id, open), { board: "one", section: id, open });
      assert.equal(element(id).open, open);
    }
  }
  await assert.rejects(view("edit", "one", "A", true), /unavailable/i);
  const payload = { id: "A", revision: 3 };
  const cancel = () => call("action", "one", "cancel", payload);
  const conflict = { ok: false, status: 409 };
  assert.deepEqual(await cancel(), conflict);
  refresh(["card.cancel"]);
  await assert.rejects(view("cancel", "one", payload));
  assert.deepEqual(await call("action", "two", "cancel", payload), conflict);
  assert.deepEqual(await call("action", "one", "cancel", { ...payload, revision: 2 }), conflict);
  assert.deepEqual(await call("action", "one", "cancel", { id: "C", revision: 1 }), conflict);
  fixture[0].state = "done";
  assert.deepEqual(await cancel(), conflict);
  assert.equal(confirmations, 0);
  for (const state of ["draft", "in_progress", "blocked", "review", "ready"]) {
    fixture[0].state = state;
    assert.deepEqual(await cancel(), { ok: true, cancelled: true });
  }
  assert.equal(confirmations, 5);
  assert.deepEqual(requests, []);
  confirmed = true;
  assert.deepEqual(await cancel(), { ok: true });
  assert.equal(confirmations, 6);
  assert.deepEqual(requests, [["one", "cancel", payload]]);
  refresh(["card.edit"]);
  for (const section of ["history", "edit"]) {
    const details = articles()[0].children.find(node => node.dataset.section === section);
    assert.ok(details);
    for (const open of [true, false]) {
      await view(section, "one", "A", open);
      assert.equal(details.open, open);
    }
  }
  await assert.rejects(view("archive", "one", "false"), /invalid/i);
  await assert.rejects(view("filter", "two", "First"), /changed/i);
  await assert.rejects(view("chat", "one", "wrong"), /unknown/i);
  assert.partialDeepStrictEqual(await state(), { visible: ["A", "B"], filter: "", archive: false });
  assert.partialDeepStrictEqual(await view("filter", "one", "SECOND"), { visible: ["B"] });
  assert.deepEqual(articles().map(node => node.dataset.cardId), ["B"]);
  await assert.rejects(view("history", "one", "A", true), /unavailable/i);
  await view("filter", "one", "");
  assert.partialDeepStrictEqual(await view("archive", "one", true), { visible: ["C"] });
  assert.deepEqual(articles().map(node => node.dataset.cardId), ["C"]);
  await view("chat", "one", "shared-chat-view");
  assert.equal(element("dialogue-view").hidden, true);
  assert.equal(element("shared-chat-view").hidden, false);
  await assert.rejects(view("select", "unknown"), /unknown/i);
  assert.partialDeepStrictEqual(await view("select", "two"), { board: "two", visible: [], ready: false, chat: "dialogue-view" });
  assert.equal(element("boards").value, "two");
  assert.equal(element("shared-chat-view").hidden, true);
  await call("disconnect");
  assert.equal(element("connection").hidden, false);
  assert.partialDeepStrictEqual(await state(), { connected: false, board: null, boards: [], visible: [] });
  await call("connect", "address", "valid");
  assert.partialDeepStrictEqual(await state(), { connected: true, board: "one", ready: false, visible: [] });
  await call("disconnect");
  assert.equal(element("connection").hidden, false);
});

test("view.panel uses the same popovers, toggle handlers and Git ref loader as the status bar", async () => {
  let active: Item | undefined;
  const pending: unknown[] = [];
  class Item {
    id = "";
    value = "";
    open = false;
    hidden = false;
    disabled = false;
    dataset: Record<string, string> = {};
    children: Item[] = [];
    popoverTargetElement?: Item;
    trigger?: Item;
    toggle?: (event: { newState: string }) => unknown;
    text: string;
    constructor(text = "") {
      this.text = text;
    }
    setAttribute() {}
    focus() {}
    closest() {
      return this.hidden ? this : null;
    }
    querySelector() {
      return new Item();
    }
    querySelectorAll() {
      return this.children;
    }
    append(...children: Item[]) {
      this.children.push(...children);
    }
    replaceChildren(...children: Item[]) {
      this.children = children;
    }
    addEventListener(type: string, callback: Item["toggle"]) {
      if (type === "toggle") {
        this.toggle = callback;
      }
    }
    matches(selector: string) {
      assert.equal(selector, ":popover-open");
      return active === this;
    }
    showPopover({ source }: { source: Item }) {
      assert.notEqual(active, this);
      active?.hidePopover();
      active = this;
      this.trigger = source;
      pending.push(this.toggle?.({ newState: "open" }));
    }
    hidePopover() {
      assert.equal(active, this);
      active = undefined;
      pending.push(this.toggle?.({ newState: "closed" }));
    }
  }
  const nodes = new Map<string, Item>();
  function byId(id: string) {
    if (!nodes.has(id)) {
      nodes.set(id, new Item());
    }
    return nodes.get(id)!;
  }
  for (const [, id, target] of panelTriggers) {
    byId(id).popoverTargetElement = byId(target);
  }
  const draft = new Item();
  const draftMenu = new Item();
  const draftStart = renderer.indexOf('menu.popover = "auto"');
  runInNewContext(renderer.slice(draftStart, renderer.indexOf("const menuHeading", draftStart)), {
    add: draft, menu: draftMenu,
  });
  assert.equal(draft.id, "draft-add");
  nodes.set(draft.id, draft);
  const code = ["desktopView", "openDesktopPanel", "openSettingsMenu", "renderNotifications", "openGitBranches", "gitCommand"]
    .map(rendererFunction);
  const tree = ts.createSourceFile("renderer.js", renderer, ts.ScriptTarget.Latest);
  for (const statement of tree.statements) {
    const text = statement.getText(tree);
    if (/^byId\("(git-branches|notifications)"\)\.addEventListener\("toggle"/.test(text)) {
      code.push(text);
    }
  }
  const frame = {
    project: "project",
    board: { tasks: [], archived: [] },
    notifications: [{ id: "notice", board: "Board" }],
  };
  const updateDialog = { open: false };
  const sheet = { open: false };
  const requests: string[] = [];
  const view = runInNewContext([...code, "desktopView"].join("\n"), {
    frame, byId, sheet, sheetKind: "board-settings", document: {}, updateDialog, notificationRenderKey: "",
    gitMenuKeys: new AbortController(), AbortController, gitMenuRequest: 0,
    notice() {},
    bindLocalized() {},
    syncSettingsUpdateItems() {},
    positionSettingsMenu() {},
    t: (key: string) => key,
    localization: { locale: "en" },
    relativeCommitDate: () => "",
    element: (_tag: string, text: string) => new Item(text),
    icon: () => new Item(),
    button: () => new Item(),
    protect: (handler: unknown) => handler,
    api: {
      async command(action: string) {
        requests.push(action);
        const refs = [{ name: "main", sha: "abcd", date: "2026-01-01", author: "Owner", subject: "First" }];
        return { ok: true, data: { refs, branch: "main" } };
      },
    },
  });
  async function panel(name: string, ...args: unknown[]) {
    const result = await dispatchDesktopAction("view.panel", [name, ...args], (_, ...values) => view(frame.project, ...values));
    await Promise.all(pending.splice(0));
    assert.deepEqual(structuredClone(result), { panel: name, open: args[0] ?? true });
  }
  await assert.rejects(panel("branches", "false"), /boolean/i);
  await assert.rejects(panel("merge-wait-settings"), /unavailable/i);
  sheet.open = true;
  const mergeSettings = byId("merge-wait-settings");
  mergeSettings.hidden = true;
  await assert.rejects(panel("merge-wait-settings"), /unavailable/i);
  mergeSettings.hidden = false;
  await panel("merge-wait-settings");
  assert.equal(mergeSettings.open, true);
  await panel("merge-wait-settings", false);
  assert.equal(mergeSettings.open, false);
  sheet.open = false;
  await assert.rejects(panel("branches", true, false), /arguments/i);
  updateDialog.open = true;
  await assert.rejects(panel("branches"), /unavailable/i);
  updateDialog.open = false;
  for (const [name, trigger, target] of panelTriggers) {
    const control = byId(trigger);
    control.hidden = true;
    await assert.rejects(panel(name), /unavailable/i);
    control.hidden = false;
    control.disabled = true;
    await assert.rejects(panel(name), /unavailable/i);
    control.disabled = false;
    await panel(name);
    await panel(name, true);
    const menu = byId(target);
    assert.equal(active, menu);
    assert.equal(menu.trigger, control);
    if (name === "branches") {
      assert.deepEqual(requests, ["git-refs"]);
      const entry = menu.children.at(-1)!.children[0];
      assert.equal(entry.children[0].children[1].text, "main");
    }
    if (name === "notifications") {
      assert.equal(menu.children[0].dataset.noticeId, "notice");
    }
    await panel(name, false);
    await panel(name, false);
    assert.equal(active, undefined);
  }
  await panel("draft-add");
  assert.equal(active, draftMenu);
  await panel("draft-add", false);
  await panel("draft-add");
  await panel("settings-menu");
  assert.equal(active, byId("settings-menu"));
  assert.ok(byId("settings-menu").children.some(item => item.id === "settings-menu-board" && !item.disabled));
  await panel("settings-menu", false);
  Object.assign(frame, { project: undefined, board: undefined });
  for (const name of ["branches", "draft-add", "automation", "agents"]) {
    await assert.rejects(panel(name), /changed/i);
  }
  for (const name of ["limits", "notifications", "settings-menu"]) {
    await panel(name);
    if (name === "settings-menu") {
      assert.ok(byId(name).children.some(item => item.id === "settings-menu-board" && item.disabled));
    }
    await panel(name, false);
  }
  assert.equal(active, undefined);
});

test("welcome actions reveal both menu levels and open application panels without a board", async () => {
  class Item {
    children: Item[] = [];
    attributes = new Map<string, string>();
    hidden = false;
    text: string;
    constructor(text = "") {
      this.text = text;
    }
    get firstElementChild() {
      return this.children[0];
    }
    get childElementCount() {
      return this.children.length;
    }
    append(...nodes: Item[]) {
      this.children.push(...nodes);
    }
    replaceChildren() {
      this.children = [];
    }
    setAttribute(key: string, value: string) {
      this.attributes.set(key, value);
    }
    focus() {}
    addEventListener() {}
  }
  const bar = new Item();
  const frame = { recentBoards: [{ path: "first", name: "First" }] };
  const sheet = { open: false };
  const panels: string[] = [];
  const code = ["mountAppMenu", "desktopView", "openDesktopPanel"].map(name => rendererFunction(name));
  const view = runInNewContext([...code, "mountAppMenu()", "desktopView"].join("\n"), {
    frame, sheet, sheetKind: "backups", archiveView: false, lanePreferences: {}, taskInSheet: undefined,
    api: {}, document: new Item(), byId: () => bar, bindLocalized: () => {},
    protect: (action: unknown) => action,
    t: (label: string) => label,
    button: () => new Item(),
    element: (_type: string, label: string) => new Item(label),
    settings: () => panels.push("settings"),
    projectStatistics: () => panels.push("statistics"),
    checkUpdates: () => panels.push("updates"),
    backupSettings() {
      sheet.open = true;
    },
  });
  const run = (name: string, ...args: unknown[]) => dispatchDesktopAction("view." + name, args,
    (_, ...values) => view(undefined, ...values));
  const [file, parent] = bar.children[0].children;
  const [recent, popup] = parent.children[3].children;
  assert.ok(parent.hidden && popup.hidden);
  await run("menu", "open-recent");
  assert.equal(parent.hidden, false);
  assert.equal(popup.hidden, false);
  assert.equal(file.attributes.get("aria-expanded"), "true");
  assert.equal(recent.attributes.get("aria-expanded"), "true");
  assert.deepEqual(popup.children[0].children.map(node => node.text), ["First", "first"]);
  frame.recentBoards = [];
  await run("menu", "open-recent");
  assert.equal(popup.children[0].attributes.get("aria-disabled"), "true");
  await assert.rejects(run("panel", "branches"), /changed/i);
  await run("menu", "settings");
  assert.equal(parent.hidden, true);
  await run("panel", "settings");
  await run("panel", "statistics");
  await run("panel", "updates");
  assert.deepEqual(panels, ["settings", "settings", "statistics", "updates"]);
  await run("panel", "backups");
  assert.equal(sheet.open, true);
});

test("release details open and close without downloading in both welcome and project windows", async () => {
  for (const project of [undefined, "board"]) {
    const frame = { project, board: project && { tasks: [], archived: [] } };
    const sheet = { open: true };
    const updateDialog = {
      open: false,
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
    };
    const candidate = { version: "1.0.1", notes: "Release notes", url: "https://example.invalid/release" };
    const appUpdate: { candidate?: typeof candidate, supported: boolean } = { supported: true };
    const nodes = new Map<string, { textContent?: string, href?: string }>();
    const code = ["desktopView", "openUpdateDialog", "closeUpdateDialog", "renderAppUpdate"];
    const view = runInNewContext([...code.map(name => rendererFunction(name)), "desktopView"].join("\n"), {
      frame, sheet, updateDialog, appUpdate,
      renderedUpdateNotes: "", updateMarkdown: undefined,
      controlLabelForIcon() {},
      syncSettingsUpdateItems() {},
      t: (key: string, options?: typeof candidate) => options?.version ?? key,
      byId(id: string) {
        const node = {
          textContent: "", href: "", classList: { toggle() {} }, style: { setProperty() {} }, removeAttribute() {},
        };
        if (!nodes.has(id)) {
          nodes.set(id, node);
        }
        return nodes.get(id);
      },
      api: { downloadUpdate: () => assert.fail("Unexpected download") },
    });
    const run = (name: string) => dispatchDesktopAction(name, [], (_, ...values) => view(project, ...values));
    await assert.rejects(run("view.updateDetails"), /no update/i);
    assert.equal(updateDialog.open, false);
    appUpdate.candidate = candidate;
    assert.partialDeepStrictEqual(structuredClone(await run("view.updateDetails")), { updateOpen: true, ...candidate });
    assert.ok(updateDialog.open);
    assert.equal(nodes.get("update-notes")?.textContent, candidate.notes);
    assert.equal(nodes.get("update-release")?.href, candidate.url);
    assert.equal(nodes.get("update-title")?.textContent, candidate.version);
    await run("view.updateLater");
    assert.equal(updateDialog.open, false);
    assert.equal(sheet.open, true);
  }
});

test("Rust, StellarDown and Taskboard templates preview, cancel and save only after confirmation", async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "taskboard templates "));
  t.after(() => {
    rmSync(root, { recursive: true, maxRetries: 3 });
    assert.equal(existsSync(root), false);
  });
  const profile = join(root, "owner");
  mkdirSync(profile);
  for (const preset of ["rust", "stellar", "taskboard"]) {
    const project = join(root, preset);
    mkdirSync(join(project, "src/generator"), { recursive: true });
    const cwd = preset === "stellar" ? "src/generator" : ".";
    const count = preset === "taskboard" ? 2 : preset === "rust" ? 3 : 4;
    let confirmed = false;
    const checks = (path: string, request?: unknown) => dispatchDesktopAction("projectChecks", [path, request],
      (channel, selected, input) => {
        assert.equal(channel, "board:projectChecks");
        return projectChecks(profile, () => project, selected as string, input, async () => confirmed);
      });
    const sheet = { open: false };
    let editor: object | undefined;
    let previews = 0;
    const code = ["desktopView", "openProjectChecks"].map(name => rendererFunction(name));
    const view = runInNewContext([...code, "desktopView"].join("\n"), {
      frame: { project, board: { tasks: [], archived: [] } },
      api: {
        projectChecks: async (path: string, input?: unknown) => ({ ok: true, data: await checks(path, input) }),
      },
      sheet, sheetKind: "project-checks", archiveView: false, lanePreferences: {}, taskInSheet: undefined,
      templateCancel: new WeakMap(),
      body: { append() {}, querySelector: () => editor },
      openSheet() {
        editor = undefined;
        sheet.open = true;
      },
      button: () => ({ isConnected: true }),
      element: () => ({}),
      form(_kind: string, _title: unknown, fields: { value: string }[]) {
        if (preset === "taskboard") {
          assert.equal(fields.length, 0);
        } else {
          assert.equal(fields[0].value, cwd);
        }
        editor = {
          append() {},
          insertBefore() {
            previews++;
          },
        };
        return editor;
      },
    });
    const select = (name: string) => dispatchDesktopAction("view.template", [name],
      (_, ...values) => view(project, ...values));
    await assert.rejects(select("invalid"), /choose/i);
    await select(preset);
    assert.ok(editor);
    assert.equal(previews, count);
    await select("cancel");
    assert.equal(editor, undefined);
    assert.equal(sheet.open, true);
    await assert.rejects(select("cancel"), /no template/i);
    const request = { version: 0, preset, cwd, extra: [], save: true };
    assert.equal(await checks(project, request), null);
    assert.deepEqual(readProjectChecks(profile, project).rules, []);
    confirmed = true;
    await checks(project, request);
    assert.equal(readProjectChecks(profile, project).rules.length, count);
  }
});

function desktopCli(project: string, profile: string, name: string, input: unknown, expectedExit = 0, onReply?: () => void) {
  const argv = [cli, "--project", project, "--profile", profile, "--json", "desktop", name, "--stdin"];
  return runCli(project, argv, input, expectedExit, onReply);
}

function runCli(project: string, argv: string[], input: unknown, expectedExit: number, onReply?: () => void) {
  return new Promise<unknown>((resolve, reject) => {
    const options = {
      cwd: project,
      env: { ...process.env, NODE_COMPILE_CACHE: compileCache },
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
    };
    const child = execFile(process.execPath, argv, options, (error, stdout, stderr) => {
      try {
        assert.equal(error?.code ?? 0, expectedExit, stderr + stdout.slice(0, 500));
        resolve(JSON.parse(stdout));
      } catch (failure) {
        reject(failure);
      }
    });
    if (onReply) {
      child.stdout!.once("data", onReply);
    }
    child.stdin!.end(JSON.stringify(input));
  });
}

async function statisticsPanel(api: Api, project: string, taskId?: string) {
  const paragraphs: (() => string)[] = [];
  const inputs: { value: string }[] = [];
  const buttons: { id: string; click: () => Promise<void> }[] = [];
  const sections: { id: string; open: boolean }[] = [];
  const results: { textContent: string }[] = [];
  const element = (tag: string, content?: unknown, className?: string) => {
    if (tag === "p" && className === "task-details-content" && typeof content === "function") {
      paragraphs.push(content as () => string);
    }
    const item = {
      value: "", isConnected: true, open: false, id: "", textContent: "",
      append() {},
      replaceChildren() {},
      setAttribute() {},
    };
    if (tag === "input") {
      inputs.push(item);
    } else if (tag === "details") {
      sections.push(item);
    } else if (tag === "pre") {
      results.push(item);
    }
    return item;
  };
  const context = {
    api, frame: { board: true, project }, sheet: { open: true }, body: element("body"), projectGeneration: 1,
    t: (key: string) => key,
    element, projectName: () => "Test", byId: element, openSheet() {}, bindLocalized() {},
    releaseLocalizedTree() {}, setTimeout() {}, clearTimeout() {},
    button(_label: unknown, click: () => Promise<void>) {
      const button = { ...element("button"), id: "", click };
      buttons.push(button);
      return button;
    },
  };
  const script = rendererFunction("dailySection") + "\n" + rendererFunction("projectStatistics");
  const open = taskId ? "dailySection(() => true, taskId)" : "projectStatistics()";
  await runInNewContext(script + "\n" + open, { ...context, taskId });
  const show = buttons.find(button => button.id === "daily-show");
  assert.ok(show);
  const calculate = (date: string, timeZone: string) => {
    inputs[0].value = date;
    inputs[1].value = timeZone;
    return show.click();
  };
  async function history(action: string, values: string[]) {
    const section = sections.find(item => item.id === action);
    const read = buttons.find(item => item.id === action + "-read");
    assert.ok(section && read);
    section.open = true;
    const timeline = action === "timeline";
    for (const [index, value] of values.entries()) {
      inputs[(timeline ? 2 : 6) + index].value = value;
    }
    await read.click();
    return results[timeline ? 0 : 1].textContent;
  }
  return { calculate, history, lines: () => paragraphs.map(read => read()).filter(line => line.includes("runtime:")) };
}

async function checkManualMoves(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "manual-parity-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    assert.ok(!existsSync(root));
  });
  const columns = initializeBoard({ root, directory: join(root, ".tasks"), repository: null },
    store => store.index.settings.manualColumns!, "manual");
  const commands = statements.filter(statement =>
    statement.startsWith("const commands =") || statement.startsWith('ipcMain.handle("board:command"'));
  const handlers = new Map<string, Invoke>();
  runInNewContext(stripTypeScriptTypes(commands.join("\n")), {
    ipcMain: { handle: handlers.set.bind(handlers) },
    stateOf: () => ({ project: root }),
    executorFullAccess: () => false,
    app: { getPath: () => root },
    callCli, cliFailure, t: (key: string) => key,
  });
  const api = preload("preload.cjs", (channel, ...args) => handlers.get(channel)!("event", ...args));
  const created = await callCli<{ id: string; revision: number }>(root, ["create"], { title: "Move", actor: "user" });
  assert.ok(created.ok);
  const { id, revision } = created.data;
  const move = { revision, to: columns[1].id };
  const moved = await api.command("manual-move", id, move, root) as { data: { revision: number; status: string } };
  assert.equal(moved.data.status, move.to);
  const read = await callCli(root, ["show", id]);
  assert.partialDeepStrictEqual(read, moved);
  const stale = await callCli(root, ["manual-move", id], { ...move, actor: "user" });
  assert.partialDeepStrictEqual(stale, { ok: false, error: { code: "REVISION_CONFLICT" } });
  assert.deepEqual(await api.command("manual-move", id, move, root), stale);
  const finish = { actor: "user", revision: moved.data.revision, to: columns[2].id };
  const closed = await callCli<{ status: string; closedAt: string }>(root, ["manual-move", id], finish);
  assert.ok(closed.ok && closed.data.closedAt);
  assert.equal(closed.data.status, finish.to);
  assert.partialDeepStrictEqual(structuredClone(await api.command("show", id, {}, root)), closed);
}

async function checkDailySummary(t: TestContext) {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), "daily-parity-")));
  t.after(() => {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    assert.equal(existsSync(profile), false);
  });
  const projects = ["With events", "Empty"].map(name => join(profile, name));
  for (const root of projects) {
    mkdirSync(root);
    const location = { root, directory: join(root, ".tasks"), repository: null };
    initializeBoard(location, store => {
      if (root === projects[0]) {
        store.create(createTask(store.allocateId(), { actor: "user", title: "Daily" }));
      }
    });
  }
  const stamp = seedDay(projects[0], "T-0001", "private");
  const { control, handlers, senders, context } = desktopWindows(projects);
  const commands = statements.filter(statement =>
    statement.startsWith("const commands =") || statement.startsWith('ipcMain.handle("board:command"'));
  runInNewContext(stripTypeScriptTypes(commands.join("\n")), Object.assign(context, {
    callCli, cliFailure, t: (key: string) => key,
    ipcMain: { handlers, handle: handlers.set.bind(handlers) },
  }));
  const server = await serveDesktopRestart(profile, async () => assert.fail(), undefined, async request => {
    assert.equal(request.action, "desktop");
    return control(request.project, request.name, request.args);
  });
  t.after(() => server.close());
  const [name, action] = boundAction("dailySection", "show");
  const filter = { date: "2026-03-01", timeZone: "Europe/Moscow" };
  for (const [index, project] of projects.entries()) {
    const sender = senders[index];
    const event = { sender, senderFrame: sender.mainFrame };
    let response: unknown;
    const api = preload("preload.cjs", async (channel, ...args) => {
      response = await handlers.get(channel)!(event, ...args);
      return response;
    });
    const { calculate, history, lines } = await statisticsPanel(api, project);
    const read = (input: unknown, exit: number, ids: string[] = []) =>
      runCli(project, [cli, "--project", project, "--json", "daily-summary", ...ids, "--stdin"], input, exit);
    const desktopRead = (args: unknown[], exit: number) => desktopCli(project, profile, name, { args }, exit);
    const invalid = index === 0 ? { ...filter, date: "2026-02-30" } : { ...filter, timeZone: "Mars/Test" };
    const [error, desktopError] = await Promise.all([
      read(invalid, 1),
      desktopRead([action, null, invalid], 1),
      calculate(invalid.date, invalid.timeZone),
    ]);
    assert.partialDeepStrictEqual(error, { ok: false, error: { code: "INVALID_INPUT" } });
    assert.deepEqual(response, error);
    assert.deepEqual(desktopError, error);

    const [expected, desktopResult] = await Promise.all([
      read(filter, 0),
      desktopRead([action, null, filter, project], 0),
      calculate(filter.date, filter.timeZone),
    ]);
    assert.partialDeepStrictEqual(expected, {
      ok: true,
      data: { from: stamp(0), to: stamp(1440), workCalendar: index === 0 ? 2 : 0 },
    });
    assert.deepEqual(response, expected);
    assert.deepEqual(desktopResult, { ok: true, data: expected });
    const mismatch = [action, undefined, filter, projects[1 - index]];
    const rejected = await api.command(...mismatch);
    assert.partialDeepStrictEqual(rejected, { ok: false, error: { code: "INVALID_INPUT" } });
    assert.deepEqual(await desktopRead(mismatch, 1), rejected);
    if (index === 0) {
      const card = await statisticsPanel(api, project, "T-0001");
      await card.calculate(filter.date, filter.timeZone);
      assert.deepEqual(response, expected);
      assert.deepEqual(card.lines(), lines());
      assert.equal(lines().length, 14);
      assert.match(lines()[0], /600000 ms/);
      const month = worklogMonth();
      const block = { id: randomUUID(), day: month + "-01", text: "Проверка истории" };
      const journal = join(project, ".tasks", "worklog");
      mkdirSync(journal, { recursive: true });
      writeWorklogBlocks(journal, [block]);
      const submission = { id: "T-0001", reviewSubmissionSequence: 3 };
      const waits = new LaunchWaits(project);
      waits.review(submission, "queued");
      waits.review(submission, "waiting", "reviewer-slot");
      for (const method of ["timeline", "worklog-read"]) {
        const timeline = method === "timeline";
        const ids = timeline ? ["T-0001"] : [];
        const bad = timeline ? { from: "2026-02-30T00:00:00Z" } : { month: "2026-1a" };
        const valid = timeline ? {} : { month, search: block.text };
        const direct = (query: unknown, exit: number) =>
          runCli(project, [cli, "--project", project, "--json", method, ...ids, "--stdin"], query, exit);
        const [failure, message] = await Promise.all([
          direct(bad, 1),
          history(method, timeline ? [ids[0], "", bad.from!] : ["", bad.month!]),
        ]);
        assert.deepEqual(response, failure);
        assert.match(message, /^INVALID_INPUT · /);
        const [reply, remote, visible] = await Promise.all([
          direct(valid, 0),
          desktopRead([method, ids[0], valid, project], 0),
          history(method, timeline ? [ids[0], "", ""] : ["", month, block.text]),
        ]);
        assert.deepEqual(response, reply);
        assert.deepEqual(remote, { ok: true, data: reply });
        assert.deepEqual(reply, { ok: true, data: JSON.parse(visible) });
        if (timeline) {
          const events = JSON.parse(visible).events;
          assert.ok(events.some((row: { reason: string }) => row.reason === "submit:3 reviewer-slot"));
        } else {
          assert.deepEqual(JSON.parse(visible), [block]);
        }
      }
      const withId = [action, "T-0001", filter];
      const [idError, windowError, desktopIdError] = await Promise.all([
        read(filter, 1, ["T-0001"]),
        api.command(...withId),
        desktopRead(withId, 1),
      ]);
      assert.partialDeepStrictEqual(idError, { ok: false, error: { code: "INVALID_INPUT" } });
      assert.deepEqual(windowError, idError);
      assert.deepEqual(desktopIdError, idError);
    }
  }
}

// Keep the real-time deadline isolated from concurrent CLI process startup.
test("desktop launch reconciles BOARD_BUSY with one executor and one deadline", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "launch-busy-")));
  const profile = join(root, "profile");
  const location = { root, directory: join(root, ".tasks"), repository: null };
  const timers: NodeJS.Timeout[] = [];
  t.after(() => {
    for (const timer of timers) {
      clearTimeout(timer);
    }
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
  });
  const card = initializeBoard(location, store => store.create({
    ...createTask(store.allocateId(), { actor: "user", title: "Race" }), status: "ready",
  }));
  const id = card.id;
  const lock = new DatabaseSync(join(location.directory, ".lock.sqlite"));
  lock.exec("PRAGMA journal_mode=MEMORY; PRAGMA busy_timeout=2000");
  const busy = { ok: false, error: { code: "BOARD_BUSY", message: "busy" } };
  let calls = 0;
  let respond: () => unknown = () => busy;
  const server = await serveDesktopRestart(profile, async () => assert.fail(), undefined, async request => {
    assert.equal(request.action, "desktop");
    assert.equal(request.name, "launchTask");
    assert.equal(request.args[0], id);
    calls++;
    return respond();
  });
  const run = (exit = 0, options?: object) =>
    desktopCli(root, profile, "launchTask", { args: options ? [id, options] : [id] }, exit);
  const revision = card.revision + 1;
  const queue = { kind: "queue" as const, id: "queue:" + id, owner: 0, task: id, revision, automaticContinuation: true as const };
  const slot = { ...queue, kind: "slot" as const, id: "active", role: "executor" as const, owner: process.pid };
  try {
    // Another writer owns the board before start and publishes the queue after IPC fails.
    respond = () => {
      lock.exec("BEGIN IMMEDIATE");
      timers.push(setTimeout(() => {
        lock.exec("COMMIT");
        onBoard(location, store => {
          store.save(record(store.card(id), "start", "agent", "in_progress"));
          assert.ok(deferExecutor(root, id, { revision, automaticContinuation: true }));
        });
      }, 300));
      return busy;
    };
    const queued = { ok: true, data: { ok: true, data: { id, revision, queued: true } } };
    assert.partialDeepStrictEqual(await run(0, { newThread: false }), queued);
    assert.equal(calls, 1);

    // A repeated command encounters a lock after the write and a thrown IPC error.
    respond = () => {
      lock.exec("BEGIN IMMEDIATE");
      timers.push(setTimeout(() => lock.exec("COMMIT"), 200));
      throw new TaskboardError("BOARD_BUSY", "busy");
    };
    assert.partialDeepStrictEqual(await run(), queued);
    assert.equal(calls, 2);
    assert.equal(runtimeEntries(root).length, 1);
    respond = () => busy;
    runtimeTransaction(root, entries => entries.splice(0, entries.length, slot));
    const active = await run();
    assert.partialDeepStrictEqual(active, { ok: true, data: { ok: true, data: { id, revision } } });
    assert.equal(JSON.stringify(active).includes('"queued"'), false);
    assert.deepEqual(await run(1, { newThread: true }), busy);
    runtimeTransaction(root, entries => {
      entries[0].launchStopped = true;
    });
    assert.deepEqual(await run(1), busy);

    // Neither another task, a stale request nor a reviewer confirms the launch.
    runtimeTransaction(root, entries => entries.splice(0, entries.length,
      { ...slot, role: "reviewer" }, { ...queue, task: "T-9999" }, { ...queue, revision: revision - 1 },
      { ...slot, id: "maintenance", operation: "maintenance" }));
    let firstBusy = 0;
    let lateQueue: NodeJS.Timeout;
    respond = () => {
      assert.equal(calls, 6, "reconciliation must not resend launchTask");
      firstBusy = performance.now();
      for (const ms of [0, 1_200, 6_000]) {
        timers.push(setTimeout(() => lock.exec("BEGIN IMMEDIATE"), ms));
        if (ms < 6_000) {
          timers.push(setTimeout(() => lock.exec("COMMIT"), ms + 700));
        }
      }
      lateQueue = setTimeout(() => {
        runtimeTransaction(root, entries => entries.push(queue));
        lock.exec("COMMIT");
      }, 18_000);
      timers.push(lateQueue);
      return busy;
    };
    let elapsed = 0;
    const reply = await desktopCli(root, profile, "launchTask", { args: [id] }, 1, () => {
      elapsed = performance.now() - firstBusy;
      clearTimeout(lateQueue);
    });
    const afterReply = performance.now() - firstBusy - elapsed;
    t.diagnostic(`BOARD_BUSY to stdout: ${elapsed.toFixed(1)} ms, stdout to process close: ${afterReply.toFixed(1)} ms`);
    assert.deepEqual(reply, busy);
    assert.ok(elapsed >= 14_900 && elapsed < 17_000, String(elapsed));
    if (lock.isTransaction) {
      lock.exec("COMMIT");
    }
    assert.equal(calls, 6);
    assert.equal(runtimeEntries(root).filter(entry => entry.role === "executor" && !entry.operation).length, 0);

    respond = () => {
      onBoard(location, store => store.save(record(store.card(id), "comment", "user")));
      runtimeTransaction(root, entries => entries.splice(0, entries.length, { ...queue, revision: revision + 1 }));
      return busy;
    };
    assert.deepEqual(await run(1), busy);
    respond = () => {
      const started = onBoard(location, store => store.save(record(store.card(id), "start", "user")));
      assert.ok(deferExecutor(root, id, { revision: started.revision, manualStart: true }));
      return busy;
    };
    assert.partialDeepStrictEqual(await run(), { ok: true, data: { data: { revision: revision + 2, queued: true } } });
    const conflict = { ok: false, error: { code: "REVISION_CONFLICT", message: "changed" } };
    respond = () => conflict;
    assert.deepEqual(await run(1), conflict);
    respond = () => {
      onBoard(location, store => store.save(record(store.card(id), "cancel", "user", "cancelled")));
      return busy;
    };
    assert.deepEqual(await run(1), busy);
    assert.equal(calls, 10);
  } finally {
    server.close();
    lock.close();
  }
});

async function checkDesktopIsolation(t: TestContext) {
  const parent = realpathSync(tmpdir());
  const profile = mkdtempSync(join(parent, "cli-parity-"));
  t.after(() => {
    assert.equal(dirname(realpathSync(profile)), parent);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    assert.equal(existsSync(profile), false);
  });
  const projects = ["Первая доска", "Вторая доска"].map(name => join(profile, name));
  for (const project of projects) {
    mkdirSync(project);
  }
  const received: string[] = [];
  const preview = "a".repeat(1024 * 1024);
  const { control, handlers, senders } = desktopWindows(projects);
  handlers.set("board:taskRunHistory", ({ sender }, ...args) => {
    return { project: projects[sender.id], channel: "board:taskRunHistory", args };
  });
  handlers.set("codex:taskAccess", (_event, ...args) => headlessHandlers().invoke("codex:taskAccess", ...args));
  handlers.set("chat:send", (_event, _id, request) => {
    assert.deepEqual(request, { text: "п".repeat(17000), files: [] });
    return { preview };
  });
  function start() {
    return serveDesktopRestart(profile, async () => assert.fail("Unexpected restart"), undefined, async request => {
      assert.equal(request.action, "desktop");
      received.push(request.project);
      return control(request.project, request.name, request.args);
    });
  }
  const args = ["T-0352"];
  const name = "taskRunHistory";
  const expected = projects.map(project => ({ ok: true, data: { project, channel: "board:taskRunHistory", args } }));
  const run = (project: string) => desktopCli(project, profile, name, { args });
  const server = await start();
  try {
    const endpoint = JSON.parse(readFileSync(join(profile, "desktop-control", "restart.json"), "utf8"));
    const denied = await fetch(`http://127.0.0.1:${endpoint.port}/control`, {
      method: "POST",
      body: JSON.stringify({ action: "desktop", project: projects[0], name, args }),
    });
    assert.equal(denied.status, 403);
    await assert.rejects(control(profile, name, args), { code: "BOARD_CHANGED" });
    for (const project of [...projects, ...projects]) {
      const state = await control(project, "view.state", []);
      assert.deepEqual(state, { project, args: ["state"] });
      assert.ok(senders.every(sender => sender.listenerCount("destroyed") === 0));
    }
    assert.deepEqual(await Promise.all(projects.map(run)), expected);
    const invalid = await desktopCli(projects[0], profile, name, { args: "T-0352" }, 1);
    assert.partialDeepStrictEqual(invalid, { ok: false, error: { code: "INVALID_INPUT" } });
    assert.deepEqual(received.toSorted(), projects.toSorted());
    const deniedAccess = await desktopCli(projects[0], profile, "setTaskAccess", { args: ["b", "T-0352", "original", true] }, 1);
    assert.partialDeepStrictEqual(deniedAccess, { ok: false, error: { code: "INVALID_INPUT" } });
    const large = await desktopCli(projects[0], profile, "chatSend", {
      args: ["T-0352", { text: "п".repeat(17000), files: [] }],
    });
    assert.deepEqual(large, { ok: true, data: { preview } });
  } finally {
    server.close();
  }
  const unavailable = await desktopCli(projects[0], profile, name, { args }, 1);
  assert.partialDeepStrictEqual(unavailable, { ok: false, error: { code: "DESKTOP_CONTROL_UNAVAILABLE" } });
  const restarted = await start();
  try {
    assert.deepEqual(await run(projects[0]), expected[0]);
    const wait = { task: "T-0902", event: "dispatch", result: "waiting", reason: "executor-busy", at: "2026-12-31T11:24:48.924Z" };
    handlers.set("board:bootstrap", () => ({ launchWaits: { [wait.task]: wait } }));
    const snapshot = await desktopCli(projects[0], profile, "bootstrap", { args: [] });
    assert.deepEqual(snapshot, { ok: true, data: { launchWaits: { [wait.task]: wait } } });
    assert.equal(received.length, 6);
  } finally {
    restarted.close();
  }
}

describe("independent CLI projects", { concurrency: 3 }, () => {
  test("daily summary, timeline and worklog agree on data, errors and project selection", checkDailySummary);
  test("recovery checks the exact manifest before applying and preserves the project on refusal", checkRecovery);
  test("manual moves persist across both interfaces and stale writes fail in both", checkManualMoves);
  test("desktop CLI isolates simultaneous projects, rejects malformed input and reconnects after restart", checkDesktopIsolation);
});
