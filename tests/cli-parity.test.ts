import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import ts from "typescript";
import { TaskboardError, taskIdPattern, taskReviewMode } from "../src/cli/model.ts";
import { desktopActions, dispatchDesktopAction } from "../src/desktop/desktop-actions.ts";
import { serveDesktopRestart } from "../src/desktop/desktop-restart.ts";

function source(path: string) {
  return readFileSync(new URL("../" + path, import.meta.url), "utf8");
}

const desktop = source("src/desktop/main.ts");
const renderer = source("src/desktop/renderer.js");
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
  assert.deepEqual([...desktopActions.keys()].sort(), documented);
  assert.deepEqual(names.sort(), documented.filter(name => !name.startsWith("view.")));
  for (const name of documented.filter(name => name.startsWith("view."))) {
    const args = [{ id: "T-0352" }];
    assert.deepEqual(await dispatchDesktopAction(name, args, echo), echo("view:action", name.slice(5), ...args), name);
  }
  t.diagnostic(`${channels.size} IPC channels, ${documented.length} documented desktop actions`);
});

test("every command exposed by board:command has a documented positional mapping", async t => {
  const definition = statements.find(statement => statement.startsWith("const commands ="));
  assert.ok(definition);
  const commands = runInNewContext(stripTypeScriptTypes(definition + "\ncommands")) as Map<string, string[]>;
  const all = [...commands.keys(), "auto-queue-pause", "application-usage"];
  assert.deepEqual(rows("command"), all.sort());
  for (const action of all) {
    const input = { revision: 4, data: null };
    const args = [action, null, input, "board"];
    const result = await dispatchDesktopAction("command", args, (...values) => values);
    assert.deepEqual(result, ["board:command", action, undefined, input, "board"]);
  }
  t.diagnostic(`${all.length} board commands`);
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

function headlessHandlers() {
  const handlers = new Map<string, Invoke>();
  const selected = statements.filter(statement =>
    statement.startsWith("const commands =") ||
    statement.startsWith("async function confirmHumanAcceptance(") ||
    /^ipcMain\.handle\("(board:command|codex:taskAccess|board:reorderTab)"/.test(statement));
  const tabs = ["a", "b", "c"].map(project => ({ project, window: { webContents: { id: 1 } } }));
  const active = tabs[0];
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
    callCli: async (project: string, [action]: string[]) => {
      assert.equal(project, active.project);
      switch (action) {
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
    assert.deepEqual(await dispatchDesktopAction(name, args, invoke), ui);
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

function rendererControls(text: string) {
  const tree = ts.createSourceFile("renderer.js", text, ts.ScriptTarget.Latest, true);
  const controls: Record<string, string[]> = {};
  function visit(node: ts.Node, owner: string) {
    if (ts.isFunctionDeclaration(node) && node.name) {
      owner = node.name.text;
    }
    if (ts.isCallExpression(node)) {
      const fn = node.expression.getText(tree);
      let control;
      if (fn === "button") {
        const variable = ts.isVariableDeclaration(node.parent) && node.parent.name.getText(tree);
        const label = node.arguments[0].getText(tree);
        control = variable || label.match(/"([\w.-]+)"/)?.[1] || (ts.isIdentifier(node.arguments[0]) ? label : "button");
      } else if (fn.endsWith(".addEventListener")) {
        const type = node.arguments[0];
        const event = ts.isStringLiteral(type) ? type.text : "";
        if (/^(?:click|keydown|drop|contextmenu|submit|paste|change|input|dblclick)$/.test(event)) {
          const target = fn.slice(0, -".addEventListener".length).replace(/byId\("(.+)"\)/, "$1");
          control = target + "." + event;
        }
      }
      if (control) {
        (controls[owner] ??= []).push(control);
      }
    }
    ts.forEachChild(node, child => visit(child, owner));
  }
  visit(tree, "root");
  return controls;
}

// Local buttons and listeners can be added without touching preload or the IPC registry.
// Review new bindings against the documented commands before updating this inventory.
test("renderer controls with no matching CLI review are detected independently of preload", t => {
  const reviewed: Record<string, string> = {
    button: "item.click",
    checkUpdates: "retry",
    run: "release ui.all_releases_b5b6002c",
    projectStatistics: "retry project application",
    openSettingsMenu: "app board statistics backups server update check",
    mountAppMenu: "item empty item trigger.click bar.keydown document.keydown",
    renderAgentRunStatus: "ui.retry_executor_recovery ui.retry_review",
    card: "button",
    codexTaskAction: "stop launch",
    laneTools: "answerFilter reset archive options.change toggle more button",
    renderBatch: "resetLabel",
    renderWelcome: "open",
    form: "form.submit",
    managerQuestionDialog: "close skip option form.submit input.input",
    draftComposer: "pin resize.keydown dialogueToggle workToggle backgroundToggle saveGoal pauseGoal resumeGoal " +
      "clearGoal clearDialogueGoal goalText.input workRetry workOlder log.click olderHistory item " +
      "taskSearch.input microphone cancelVoice stopVoice voiceRow.keydown goalChip send.click answer " +
      "button button field.click input.input queue.drop editor.submit picker.change editor.drop " +
      "input.contextmenu input.paste input.keydown",
    renderBackgroundRun: "id",
    openBackground: "older retry",
    renderTaskResults: "button",
    syncMentions: "option.click",
    renderHistoryTurns: "recover",
    renderQueuedAttachmentErrors: "picker.change replace remove",
    renderQueuedActions: "ui.retry_553b2066 ui.edit_086d59cf ui.send_now_84358b1c remove",
    editQueuedMessage: "saveButton cancel edit.input edit.keydown",
    updateQueuedAttachments: "thumbnail",
    addFiles: "remove view",
    taskEditor: "scheduleMode.change month.change",
    reviewAttemptsDetails: "ui.retry_loading_d44dbc69",
    showTask: "retry ui.github_milestone_11d33bfa button picker.change view ui.resume_schedule " +
      "task_question.open_dialogue_button approve ui.return_to_draft_ccd17679 reviewLabel " +
      "ui.request_changes_d5a65360 ui.open_worktree_c2f75966 ui.edit_c25be9fb ui.cancel_task_e9e056a5 " +
      "select.change",
    appendFiles: "row",
    showResultFiles: "toggle result.view",
    showTaskArtifacts: "link",
    taskAttachmentButton: "download",
    savedChangesSection: "ui.restore_in_15dbe6f3 ui.restore_in_a_separate_worktree_194c39a7",
    expertReassessmentStatus: "retry",
    showReview: "retry ui.work_activity_e01957b7 ui.retry_loading_d44dbc69 ui.recover_interrupted_acceptance " +
      "ui.copy_request_for_agent_867df7ad ui.use_an_existing_acceptance_commit_90cb1c90",
    providerAuthSettings: "mode.change key.change",
    codexSettings: "sandbox.change",
    roleModelSettings: "add list.drop",
    appendEntry: "provider.change model.change effort.change remove",
    tagColorInput: "hex.input picker.change",
    renderTagMerge: "source.change target.change cancel.click confirm.click form.submit",
    renderTagSettings: "add.submit hex.keydown hex.change",
    expertSettings: "experts.disabled search.input experts.new",
    editExpert: "name.input experts.view content.input experts.remove experts.add_skill add",
    expertTeamSection: "link",
    expertTeamMail: "button jump",
    backupSettings: "create restore automatic.change",
    quotaSwitch: "input.change",
    settings: "backup.title experts.title",
    budgetSetting: "budget.submit",
    bindReorderKeys: "handle.keydown",
    appendProjectRules: "add list.drop form.submit",
    appendRule: "remove",
    list: "checks. checks.add",
    edit: "ui.cancel_4c6dcc32 ui.remove_ddae809b",
    boardSettings: "checks experts.title review.change model.change provider.change ui.check_archives_now_511c7ff2",
    root: "systemPalette.change reducedMotion.change welcome-create.click status-publish.click " +
      "status-tracking.click autoModeSwitch.change autoQueuePauseSwitch.change app-settings.click " +
      "app-settings.keydown settings-menu.keydown welcome-open.click welcome-server.click " +
      "welcome-restore.click notice-close.click close-sheet.click lanes.click document.keydown " +
      "reducedMotion.change update-release.click update-later.click update-cancel.click " +
      "update-action.click",
    windowsLoginSetting: "checkbox.change",
    appearanceSettings: "languageSelect.change trayCheckbox.change select.change",
    openGitBranches: "item search.input menu.keydown",
    draw: "entry",
    renderNotifications: "row",
    renderProjectTabs: "select container.drop select.keydown close",
    createBoard: "choice button",
    render: "name.input color.input terminal.change move button button button",
  };
  const controls = rendererControls(renderer);
  for (const owner of new Set([...Object.keys(controls), ...Object.keys(reviewed)])) {
    const expected = reviewed[owner]?.split(" ").sort();
    assert.deepEqual(controls[owner]?.toSorted(), expected, "Check CLI coverage for " + owner);
  }
  const added = rendererControls('function newFeature() { button("New", run); }');
  assert.deepEqual(added.newFeature, ["New"]);
  assert.ok(!reviewed.newFeature);
  t.diagnostic(`${Object.values(controls).flat().length} renderer bindings`);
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
    openGitBranches: () => events.push("branches"),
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
  const panelNames = ["experts", "backups", "settings", "statistics", "updates", "branches"];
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

function desktopWindows(projects: string[]) {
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
    active: { project: projects[id] },
  }]));
  const context = {
    isAbsolute, projectPath: realpathSync, TaskboardError, dispatchDesktopAction, html, windowStates,
    ipcMain: { handlers }, MessageChannelMain: MessageChannel, setTimeout, clearTimeout,
  };
  const code = stripTypeScriptTypes(selected.join("\n") + "\ncontrolDesktop");
  const control = runInNewContext(code, context) as (project: string, name: string, args: unknown[]) => Promise<unknown>;
  return { control, handlers, senders };
}

function desktopCli(project: string, profile: string, name: string, input: unknown, expectedExit = 0) {
  const argv = [cli, "--project", project, "--profile", profile, "--json", "desktop", name, "--stdin"];
  return new Promise<unknown>((resolve, reject) => {
    const options = { cwd: project, windowsHide: true, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 };
    const child = execFile(process.execPath, argv, options, (error, stdout, stderr) => {
      try {
        assert.equal(error?.code ?? 0, expectedExit, stderr + stdout.slice(0, 500));
        resolve(JSON.parse(stdout));
      } catch (failure) {
        reject(failure);
      }
    });
    child.stdin!.end(JSON.stringify(input));
  });
}

test("desktop CLI isolates simultaneous projects, rejects malformed input and reconnects after restart", async t => {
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
    assert.equal(received.length, 5);
  } finally {
    restarted.close();
  }
});
