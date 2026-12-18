import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { release, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const sharedChat = args.includes("--shared-chat");
const output = resolve(args.find(arg => !arg.startsWith("--")) ?? join(root, ".tasks", "qa"));
const require = createRequire(import.meta.url);
const temp = await mkdtemp(join(tmpdir(), "taskboard-shared-qa-"));
const appRoot = join(temp, "source");
const report = [];
const clients = [];
const gateways = [];
let server;

function run(binary, args, options = {}) {
  const result = spawnSync(binary, args, { cwd: root, encoding: "utf8", windowsHide: true, ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function sha(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function dependency() {
  if (process.env.TASKBOARD_QA_PLAYWRIGHT) {
    const path = process.env.TASKBOARD_QA_PLAYWRIGHT;
    return { electron: require(path)._electron, version: require(join(path, "package.json")).version };
  }
  try {
    return { electron: require("playwright-core")._electron, version: require("playwright-core/package.json").version };
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error;
    const npm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    const tarball = run(process.execPath, [npm, "pack", "playwright-core@1.65.1", "--offline", "--pack-destination", temp]);
    run("tar", ["-xf", join(temp, tarball.split(/\r?\n/).at(-1)), "-C", temp]);
    return { electron: require(join(temp, "package"))._electron, version: require(join(temp, "package", "package.json")).version };
  }
}

async function managerFixture() {
  const source = join(temp, "manager-fixture.cs");
  const executable = join(temp, "manager-fixture.exe");
  await writeFile(source, String.raw`using System;
using System.Collections;
using System.Collections.Generic;
using System.Threading;
using System.Web.Script.Serialization;

class Fixture {
  const string ThreadId = "a7b04f37-99ae-4144-9807-e3a38a133c30";
  const string TurnId = "01337799-8265-4a65-aaed-cc4de8225100";
  static void Reply(string name, object body) {
    Console.WriteLine(new JavaScriptSerializer().Serialize(new Dictionary<string, object> {
      { "method", name }, { "params", body }
    }));
  }
  static void Main(string[] args) {
    if (Array.IndexOf(args, "--version") >= 0) { Console.WriteLine("codex-cli 0.160.0"); return; }
    if (Array.IndexOf(args, "--help") >= 0) return;
    var json = new JavaScriptSerializer();
    string prompt = "";
    string line;
    while ((line = Console.ReadLine()) != null) {
      var request = json.Deserialize<Dictionary<string, object>>(line);
      if (!request.ContainsKey("id")) continue;
      if (!request.ContainsKey("method")) {
        var result = request["result"] as Dictionary<string, object>;
        if (result == null || !result.ContainsKey("success")) Environment.Exit(3);
        bool success = (bool)result["success"];
        string content = json.Serialize(result);
        string answer = "Fixture manager read verified.";
        if (prompt == "QA chat before grant") {
          if (success || !content.Contains("403")) Environment.Exit(4);
          answer = "Default access denied.";
        } else if (prompt == "QA project status") {
          if (!success || !content.Contains("QA-room-context") || content.Contains("QA-private-alpha")) Environment.Exit(5);
          answer = "Shared context read.";
        } else if (prompt == "QA project follow-up") {
          if (success || !content.Contains("403")) Environment.Exit(6);
          answer = "Saved context reused after revocation.";
        } else if (!success) {
          Environment.Exit(7);
        }
        Reply("item/completed", new { threadId = ThreadId, turnId = TurnId, item = new {
          type = "agentMessage", id = "qa-answer", phase = "final_answer", text = answer
        } });
        Reply("turn/completed", new { threadId = ThreadId, turn = new { id = TurnId, status = "completed", items = new object[0] } });
        continue;
      }
      object body = new object();
      string method = (string)request["method"];
      if (method == "thread/start") body = new { thread = new { id = ThreadId, model = "qa-fixture" }, model = "qa-fixture" };
      if (method == "turn/start") {
        var parameters = (Dictionary<string, object>)request["params"];
        var input = (IList)parameters["input"];
        var message = (Dictionary<string, object>)input[0];
        var conversation = json.Deserialize<Dictionary<string, object>>((string)message["text"]);
        prompt = (string)conversation["currentUserMessage"];
        if (prompt == "QA project follow-up") {
          var saved = json.Serialize(conversation["savedSharedChatMessages"]);
          if (!saved.Contains("QA-room-context") || saved.Contains("QA-after-revocation") ||
              saved.Contains("QA-private-alpha") || saved.Contains("QA-other-board")) Environment.Exit(8);
        }
        body = new { turn = new { id = TurnId, status = "inProgress", items = new object[0] } };
      }
      Console.WriteLine(json.Serialize(new { id = request["id"], result = body }));
      if (method == "turn/start") {
        bool boardFixture = prompt == "Fixture question from lock holder";
        if (boardFixture) Thread.Sleep(12000);
        Console.WriteLine(json.Serialize(new { id = 9001, method = "item/tool/call", @params = new {
          tool = boardFixture ? "shared_board_read" : "shared_chat_read",
          arguments = new object(), threadId = ThreadId, turnId = TurnId, callId = "qa-call"
        } }));
      }
    }
  }
}`);
  const compiler = join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  run(compiler, ["/nologo", "/target:exe", "/reference:System.Web.Extensions.dll", "/out:" + executable, source]);
  return executable;
}

function closed(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => child.once("close", resolve));
}

async function wait(test, description, milliseconds = 20000) {
  const limit = Date.now() + milliseconds;
  do {
    const checked = await test();
    if (checked) return checked;
    await delay(150);
  } while (Date.now() < limit);
  throw new Error(description);
}

async function gateway(destination) {
  let online = true;
  const opened = new Set();
  const requests = [];
  // HTTP rather than a renderer override so this interrupts main-process fetch and keep-alive.
  const bridge = createServer(socket => {
    if (!online) {
      socket.destroy();
      return;
    }
    const target = connect(destination, "127.0.0.1");
    opened.add(socket);
    socket.on("close", () => {
      opened.delete(socket);
      target.destroy();
    });
    target.on("error", () => socket.destroy());
    socket.on("error", () => target.destroy());
    socket.on("data", chunk => {
      const initial = chunk.toString("utf8").split("\r\n", 1)[0];
      if (initial.startsWith("POST ")) requests.push(initial.split(" ")[1]);
    });
    socket.pipe(target).pipe(socket);
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  const port = bridge.address().port;
  function cut() {
    online = false;
    for (const socket of opened) socket.destroy();
  }
  const result = {
    port, requests, cut,
    restore() { online = true; },
    close() {
      cut();
      return new Promise(resolve => bridge.close(resolve));
    },
  };
  gateways.push(result);
  return result;
}

async function launch(electron, label, endpoint, key, manager) {
  const profile = join(temp, label);
  await mkdir(profile);
  await writeFile(join(profile, "appearance.json"), JSON.stringify({ language: sharedChat ? "ru" : "en" }));
  await writeFile(join(profile, "codex.json"), JSON.stringify({ executable: manager }));
  const appData = join(profile, "app-data");
  const codex = join(profile, "no-provider-account");
  await Promise.all([mkdir(appData), mkdir(codex)]);
  const app = await electron.launch({
    executablePath: require("electron"),
    cwd: appRoot,
    args: [appRoot, "--user-data-dir=" + profile, "--force-device-scale-factor=1"],
    env: { ...process.env, APPDATA: appData, CODEX_HOME: codex, TASKBOARD_CHECK_WINDOW_MODE: "hidden" },
    chromiumSandbox: true,
  });
  const client = { app, profile, label, key };
  clients.push(client);
  const main = await app.firstWindow();
  await main.locator("#welcome-server").waitFor();
  client.main = main;
  client.localWindowCount = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  client.reopen = async () => {
    const pending = app.waitForEvent("window");
    await main.locator("#welcome-server").click();
    return pending;
  };
  client.page = await client.reopen();
  const page = client.page;
  await page.locator("#connection").waitFor();
  await page.locator("#address").fill("http://127.0.0.1:" + endpoint);
  await page.locator("#api-key").fill(key);
  await page.locator("#connection button[type=submit]").click();
  await page.locator("#board-content").waitFor();
  return client;
}

async function api(port, key, route, payload = {}, status = 200) {
  const response = await fetch(`http://127.0.0.1:${port}/${route}`, {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(4000),
  });
  assert.equal(response.status, status, route);
  return response.json();
}

function card(page, id = "T-0001") {
  return page.locator(`article[data-card-id="${id}"]`);
}

async function field(page, name) {
  return await card(page).locator("dl").evaluate((list, key) =>
    Array.from(list.querySelectorAll("dt")).find(term => term.textContent === key)?.nextElementSibling?.textContent, name);
}

async function fileHashes(files) {
  const hashes = [];
  for (const file of files) {
    const bytes = await readFile(join(appRoot, file));
    hashes.push(`| \`${file}\` | \`${sha(bytes)}\` |\n`);
  }
  return hashes.join("");
}

async function openLocalBoard(client) {
  const project = join(temp, "local-board");
  await mkdir(project);
  const cli = join(appRoot, "src", "cli", "main.ts");
  const localCli = (action, input) => run(process.execPath, [
    "--disable-warning=ExperimentalWarning", cli, "--project", project, "--json", action, "--stdin",
  ], { input: JSON.stringify(input) });
  localCli("init", { boardType: "manual" });
  const title = "Local card from disk after server login";
  localCli("create", { actor: "user", title });

  // Only supply the folder selected by the OS dialog. The button, IPC and local CLI remain unchanged.
  await client.app.evaluate(({ dialog }, folder) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async (_window, options) => {
      dialog.showOpenDialog = original;
      if (!options.properties.includes("openDirectory")) {
        throw new Error("Expected the normal folder picker.");
      }
      return { canceled: false, filePaths: [folder] };
    };
  }, project);
  await client.main.locator("#welcome-open").click();
  await client.main.getByText(title, { exact: true }).waitFor();
  assert.equal(await client.main.locator("#welcome-server").isVisible(), false);
  await client.page.locator("#board-content").waitFor();
  assert.equal(await client.page.getByText(title, { exact: true }).count(), 0);
}

async function verifySharedViews(admin, request, task, shared, alpha, beta) {
  const settings = { name: "Shared verification board", archiveAfterDays: 37 };
  const overview = await admin(shared + "/overview");
  await request(alpha, shared + "/settings/replace", { revision: overview.settings_revision, settings });
  for (const client of [alpha, beta]) {
    await client.page.getByText("Board settings", { exact: true }).click();
    const visible = client.page.locator("#settings");
    await visible.waitFor();
    await wait(async () => JSON.parse(await visible.textContent()).name === settings.name, "Board settings did not update.");
    assert.deepEqual(JSON.parse(await visible.textContent()), settings);
  }

  const archivedId = "T-0090";
  await admin(task + "new", { id: archivedId, title: "Common archive fixture" });
  await request(alpha, task + "cancel", { id: archivedId, revision: 1 });
  await request(alpha, task + "archive", { id: archivedId, revision: 2 });
  const archiveViews = [];
  for (const client of [alpha, beta]) {
    await client.page.locator("#archive").check();
    const archived = card(client.page, archivedId);
    await archived.getByText("T-0090 · Common archive fixture", { exact: true }).waitFor();
    const fields = await archived.locator("dl").textContent();
    assert.match(fields, /Cancelled.*Revision3/s);
    archiveViews.push(fields);
    await client.page.locator("#archive").uncheck();
    await archived.waitFor({ state: "detached" });
  }
  assert.equal(archiveViews[0], archiveViews[1]);
  report.push("Оба окна прочитали одинаковые настройки (название и срок архивации) и архивную карточку с одинаковыми полями. Изменения отправил первый клиент.");

  const historyId = "T-0100";
  await admin(task + "new", { id: historyId, title: "Long history fixture" });
  for (let revision = 1; revision <= 101; revision++) {
    await admin(task + "edit", { id: historyId, revision, title: "History edit " + revision });
  }
  const firstPage = await admin(shared + "/history", { id: historyId, after: 0 });
  assert.equal(firstPage.length, 100);
  const historyViews = [];
  for (const client of [alpha, beta]) {
    const view = card(client.page, historyId).locator("details").filter({ has: client.page.getByText("History", { exact: true }) });
    await view.locator("summary").click();
    await view.getByText(/ · edit · operator · 102$/).waitFor();
    historyViews.push(view);
  }
  await request(alpha, task + "edit", { id: historyId, revision: 102, title: "Latest edit after page one" });
  const freshPage = await admin(shared + "/history", { id: historyId, after: 0, latest: true });
  assert.equal(freshPage.at(-1).revision, 103);
  assert.ok(freshPage.at(-1).seq > firstPage.at(-1).seq);
  for (const view of historyViews) {
    await view.getByText(/ · edit · operator · 103$/).waitFor();
    assert.equal(await view.locator("ol").last().locator("li").count(), 100);
  }
  report.push("Оба окна показали в раскрытой истории событие ревизии 103 без повторного открытия. Серверный курсор события выше границы первых 100 записей.");
}

async function verifySharedChat(admin, request, alpha, beta, alphaGateway, betaGateway) {
  const room = "boards/team";
  const tab = (client, id) => client.page.locator(`#chat-views button[aria-controls="${id}-view"]`);
  const messages = client => client.page.locator("#shared-messages li");
  const sendMessage = async (client, form, body) => {
    const composer = client.page.locator(form);
    await composer.locator("textarea").fill(body);
    await composer.locator("button[type=submit]").click();
  };
  const expectMessages = async (client, expected) => {
    await wait(async () => await messages(client).count() === expected.length, "Unexpected message count.");
    const actual = await messages(client).evaluateAll(entries => entries.map(entry => [
      entry.querySelector("strong").textContent, entry.querySelector("p").textContent,
    ]));
    assert.deepEqual(actual, expected);
  };
  const roomContext = "Согласовали выпуск. QA-room-context";
  const secondMessage = "Проверю сборку и напишу результат.";

  for (const client of [alpha, beta]) {
    assert.deepEqual(await client.page.locator("#chat-views button").allTextContents(), [
      "Диалог", "Ход цели", "Общий чат",
    ]);
    await tab(client, "goal").click();
    await client.page.locator("#goal-view").waitFor();
    await tab(client, "shared-chat").click();
    await client.page.locator("#shared-chat").waitFor();
  }
  const privateNote = "QA-private-alpha";
  await request(alpha, room + "/private/append", { body: privateNote });
  await sendMessage(alpha, "#shared-chat", roomContext);
  await expectMessages(beta, [["operator", roomContext]]);
  await sendMessage(beta, "#shared-chat", secondMessage);
  const transcript = [["operator", roomContext], ["participant", secondMessage]];
  for (const client of [alpha, beta]) {
    await expectMessages(client, transcript);
  }
  assert.equal(await beta.page.locator("#messages").getByText(privateNote, { exact: true }).count(), 0);
  const preferences = await alpha.app.evaluate(({ BrowserWindow }, url) => {
    const window = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL() === url);
    window.setContentSize(1440, 900);
    return window.webContents.getLastWebPreferences();
  }, alpha.page.url());
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.nodeIntegration, false);
  await wait(() => alpha.page.evaluate(() => innerWidth === 1440 && innerHeight === 900),
    "Windows did not apply the 1440×900 content size.");
  await alpha.page.locator("#chat-views").scrollIntoViewIfNeeded();
  const shot = join(output, "T-0388-shared-chat.png");
  const screenshot = await alpha.page.screenshot({ path: shot, animations: "disabled" });
  assert.ok(screenshot.length <= 4 * 1024 * 1024);
  assert.deepEqual([screenshot.readUInt32BE(16), screenshot.readUInt32BE(20)], [1440, 900]);
  report.push("Два пользователя отправили сообщения из своих окон. Оба увидели обе реплики и серверные имена авторов. В Chromium подтверждены sandbox, context isolation и отключённая интеграция Node.js.");

  betaGateway.cut();
  await beta.page.getByRole("status").filter({ hasText: /сервер недоступен/i }).waitFor();
  await expectMessages(beta, transcript);
  const missed = [];
  for (let index = 1; index <= 52; index++) {
    const body = "Пропущенное сообщение " + index;
    await request(alpha, room + "/public/append", { body });
    missed.push(["operator", body]);
  }
  betaGateway.restore();
  await expectMessages(beta, [...transcript, ...missed]);
  await sendMessage(alpha, "#shared-chat", "Новое сообщение после восстановления");
  const recovered = [...transcript, ...missed, ["operator", "Новое сообщение после восстановления"]];
  await expectMessages(beta, recovered);
  report.push("Второй клиент при обрыве сохранил две уже принятые реплики. После восстановления вычитал 52 пропущенные реплики за две страницы и принял следующее сообщение. Порядок, авторы и число записей совпали с ожиданием.");

  await request(beta, "boards/zeta/public/append", { body: "QA-other-board" });
  await beta.page.locator("#boards").selectOption("zeta");
  await tab(beta, "shared-chat").click();
  await expectMessages(beta, [["participant", "QA-other-board"]]);
  await beta.page.locator("#boards").selectOption("team");
  await tab(beta, "shared-chat").click();
  await expectMessages(beta, recovered);

  for (const client of [alpha, beta]) {
    await client.page.getByText("Настройки доски", { exact: true }).click();
  }
  const permission = alpha.page.locator("#shared-chat-permission");
  await permission.waitFor();
  assert.equal(await beta.page.locator("#shared-chat-permission").isVisible(), false);
  const checkbox = permission.locator("#manager-chat-read");
  assert.equal(await checkbox.isChecked(), false);
  await request(beta, room + "/policy/manager-chat", { enabled: true }, 403);
  const setPermission = async enabled => {
    await checkbox.setChecked(enabled);
    await permission.locator("button[type=submit]").click();
    await wait(async () => (await admin(room + "/overview")).manager_public_read === enabled,
      "Server did not apply the manager chat permission.");
  };
  await tab(alpha, "dialogue").click();
  await alpha.page.locator("#messages").getByText(privateNote, { exact: true }).waitFor();
  assert.equal(await alpha.page.locator("#messages").getByText(roomContext, { exact: true }).count(), 0);
  const managerTurn = async (prompt, answer) => {
    await sendMessage(alpha, "#chat", prompt);
    await alpha.page.locator("#messages").getByText(answer, { exact: true }).waitFor();
  };
  await managerTurn("QA chat before grant", "Default access denied.");
  await setPermission(true);
  // Put the earlier chat detail in the latest page before the model asks for it.
  await request(beta, room + "/public/append", { body: "QA-room-context" });
  await managerTurn("QA project status", "Shared context read.");
  const manager = { key: (await request(alpha, room + "/manager/open")).key };
  assert.ok((await request(manager, room + "/public/poll", { after: 0 })).length);
  await request(manager, "boards/zeta/public/read", { after: 0 }, 403);
  await setPermission(false);
  await request(beta, room + "/public/append", { body: "QA-after-revocation" });
  for (const action of ["read", "poll"]) {
    await request(manager, room + "/public/" + action, { after: 0 }, 403);
  }
  await managerTurn("QA project follow-up", "Saved context reused after revocation.");
  assert.equal(await request(beta, room + "/private/shared-context").then(rows => rows.length), 0);
  assert.equal(await request(alpha, "boards/zeta/private/shared-context").then(rows => rows.length), 0);
  report.push("Сервер отклонил чтение менеджером по умолчанию. Администратор открыл доступ из окна, а участник без права настройки получил 403. Заглушка менеджера сама вызвала чтение при общем запросе о статусе. После отзыва чтение и опрос временным ключом вернули 403. Следующий личный ход получил ранее прочитанный контекст и не получил новую реплику. Смена доски и отдельный личный диалог не раскрыли чужие данные.");

  for (const [client, bridge] of [[alpha, alphaGateway], [beta, betaGateway]]) {
    for (let cycle = 0; cycle < 2; cycle++) {
      await tab(client, "shared-chat").click();
      await client.page.locator("#shared-messages li").first().waitFor();
      const url = client.page.url();
      const view = await client.app.evaluate(({ BrowserWindow }, address) => {
        const window = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL() === address);
        const resource = { id: window.webContents.id, pid: window.webContents.getOSProcessId() };
        window.close();
        return resource;
      }, url);
      await wait(() => client.app.evaluate(({ app, BrowserWindow, webContents }, state) =>
        BrowserWindow.getAllWindows().length === state.count && !webContents.fromId(state.view.id) &&
        !app.getAppMetrics().some(row => row.pid === state.view.pid), { count: client.localWindowCount, view }),
      "The closed server view kept its window, webContents or renderer.");
      const afterClose = bridge.requests.length;
      await delay(1800);
      assert.equal(bridge.requests.length, afterClose, "A closed window must stop polling.");
      client.page = await client.reopen();
      await client.page.locator("#board-content").waitFor();
    }
  }
  await openLocalBoard(alpha);
  assert.equal(await alpha.main.getByText("Общий чат", { exact: true }).count(), 0);
  report.push("На каждом клиенте после двух закрытий вкладки исчезли BrowserWindow, webContents и PID renderer, а в шлюз не поступали запросы. Повторное открытие использовало сохранённый ключ. На отдельно открытой локальной доске вкладки общего чата нет.");
  return { shot, screenshot };
}

async function check() {
  await mkdir(output, { recursive: true });
  const { electron, version: playwrightVersion } = await dependency();
  const manager = await managerFixture();
  const base = run("git", ["rev-parse", "HEAD"]);
  const tree = run("git", ["rev-parse", "HEAD^{tree}"]);
  const changed = run("git", [
    "ls-files", "--modified", "--others", "--exclude-standard", "--",
    "src/desktop", "src/cli", "scripts/board-storage-prototype", "scripts/check-shared-board.mjs",
  ]).split(/\r?\n/).filter(Boolean);
  const files = [...new Set([
    "scripts/board-storage-prototype/board_database.py",
    "scripts/board-storage-prototype/server.py",
    "scripts/board-storage-prototype/server.sql",
    "scripts/check-shared-board.mjs",
    "src/cli/main.ts",
    "src/desktop/main.ts",
    "src/desktop/codex-chat.ts",
    "src/desktop/server-boards.css",
    "src/desktop/server-boards.html",
    "src/desktop/server-boards.js",
    "src/desktop/server-boards.ts",
    "src/desktop/server-boards-preload.cjs",
    "src/desktop/locales/en.json",
    "src/desktop/locales/ru.json",
    ...changed,
  ])].sort();
  await mkdir(appRoot);
  const excludedLibrary = join(root, "src", "experts", "library");
  await cp(join(root, "src"), join(appRoot, "src"), {
    recursive: true,
    filter: source => resolve(source) !== resolve(excludedLibrary),
  });
  await mkdir(join(appRoot, "scripts"));
  await cp(join(root, "scripts", "board-storage-prototype"), join(appRoot, "scripts", "board-storage-prototype"), { recursive: true });
  await cp(join(root, "scripts", "check-shared-board.mjs"), join(appRoot, "scripts", "check-shared-board.mjs"));
  await cp(join(root, "package.json"), join(appRoot, "package.json"));
  const moduleRoot = dirname(dirname(require.resolve("electron/package.json")));
  await symlink(moduleRoot, join(appRoot, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const hashes = await fileHashes(files);
  const python = process.env.TASKBOARD_QA_PYTHON ?? "python";
  const serverScript = join(appRoot, "scripts", "board-storage-prototype", "server.py");
  const db = join(temp, "board.sqlite");
  const bootstrap = JSON.parse(run(python, ["-B", serverScript, "--db", db, "bootstrap", "--user", "operator", "--client", "bootstrap"]));
  server = spawn(python, ["-B", serverScript, "--db", db, "serve", "--port", "0"], { cwd: appRoot, windowsHide: true });
  const stdout = createInterface({ input: server.stdout });
  const line = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Server did not announce its port.")), 10000);
    stdout.once("line", value => {
      clearTimeout(timer);
      resolve(value);
    });
    server.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
  });
  const port = Number(line.match(/:(\d+)$/)?.[1]);
  assert.ok(port, "Server did not provide an address");
  const admin = (route, payload, status) => api(port, bootstrap.key, route, payload, status);
  if (sharedChat) {
    for (const id of ["team", "zeta"]) {
      await admin("boards/new", { id });
    }
    await admin("server/accounts/user", { user: "participant" });
    for (const id of ["team", "zeta"]) {
      await admin(`boards/${id}/policy/grant`, { user: "participant", role: "execute" });
    }
    const first = await admin("server/accounts/key", { user: "operator", client: "alpha-client" });
    const second = await admin("server/accounts/key", { user: "participant", client: "beta-client" });
    const alphaGateway = await gateway(port);
    const betaGateway = await gateway(port);
    const alpha = await launch(electron, "alpha", alphaGateway.port, first.key, manager);
    const beta = await launch(electron, "beta", betaGateway.port, second.key, manager);
    const request = (client, route, payload, status) => api(port, client.key, route, payload, status);
    const { shot, screenshot } = await verifySharedChat(admin, request, alpha, beta, alphaGateway, betaGateway);
    const electronVersion = await alpha.app.evaluate(() => process.versions.electron);
    await writeFile(join(output, "T-0388-shared-chat.md"), [
      "# Проверка общего чата в двух клиентах Electron",
      "",
      `Windows ${release()}, Electron ${electronVersion}, Playwright Core ${playwrightVersion}, Node ${process.version}, ${run(python, ["--version"])}. Два профиля и временный сервер SQLite на loopback.`,
      "",
      ...report.map(item => "- " + item),
      "",
      `Окно 1440×900. Снимок \`${basename(shot)}\`, ${screenshot.length} байт, SHA-256 \`${sha(screenshot)}\`.`,
      "Ответ менеджера подставлял локальный заменитель Codex. Живая модель, PostgreSQL, Linux и macOS в этом прогоне не проверялись.",
      "",
      "## Воспроизведение",
      "",
      "\`\`\`powershell",
      "node scripts/check-shared-board.mjs .tasks/qa --shared-chat",
      "\`\`\`",
      "",
      `Git HEAD при проверке — \`${base}\`, дерево HEAD — \`${tree}\`. ${changed.length ? "Проверена копия рабочей папки с изменениями." : "Проверена копия чистой рабочей папки."} SHA-256 посчитан по байтам файлов изолированной копии после checkout.`,
      "",
      "| Файл | SHA-256 |",
      "| --- | --- |",
      hashes,
    ].join("\n"));
    for (const check of report) console.log("PASS " + check);
    return;
  }
  const firstKey = (await admin("server/accounts/key", { user: "operator", client: "alpha-client" })).key;
  const secondKey = (await admin("server/accounts/key", { user: "operator", client: "beta-client" })).key;
  const request = (client, route, payload, status) => api(port, client.key, route, payload, status);
  const shared = "boards/team";
  const task = shared + "/tasks/";
  const id = "T-0001";
  await admin("boards/new", { id: "team" });
  await admin("boards/new", { id: "zeta" });
  await admin(task + "new", { id, title: "Concurrent assignment" });
  await admin(task + "assign", { id, revision: 1, assignee: "operator" });
  await admin("boards/zeta/tasks/new", { id, title: "Second board card" });
  const alphaGateway = await gateway(port);
  const betaGateway = await gateway(port);
  const alpha = await launch(electron, "alpha", alphaGateway.port, firstKey, manager);
  const beta = await launch(electron, "beta", betaGateway.port, secondKey, manager);
  const started = name => card(name.page).getByRole("button", { name: "Start on this client" });
  await started(alpha).waitFor();
  await started(beta).waitFor();
  await Promise.all([started(alpha).click(), started(beta).click()]);
  const locked = await wait(async () => {
    const [row] = await admin(shared + "/snapshot");
    return row.holder && row;
  }, "Neither client acquired the lock.");
  await wait(() => alphaGateway.requests.includes("/" + task + "start") && betaGateway.requests.includes("/" + task + "start"),
    "Both clients must send a start request.");
  const holder = locked.holder === "alpha-client" ? alpha : beta;
  const peer = holder === alpha ? beta : alpha;
  const holderGateway = holder === alpha ? alphaGateway : betaGateway;
  assert.equal(locked.revision, 3);
  assert.equal(locked.assignee, "operator");
  const pair = "operator · " + locked.holder;
  await wait(async () => await field(peer.page, "Work lock holder") === pair, "Peer did not show the holder.");
  await peer.page.getByRole("status").filter({ hasText: /the state changed/i }).waitFor();
  assert.equal(await field(peer.page, "Assigned user"), "operator");
  assert.equal(await peer.page.evaluate(() => window.serverBoards !== undefined && window.require === undefined), true);
  const sandbox = await peer.app.evaluate(({ BrowserWindow }, url) => {
    const window = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL() === url);
    window.setContentSize(1440, 900);
    return window.webContents.getLastWebPreferences();
  }, peer.page.url());
  assert.equal(sandbox.sandbox, true);
  assert.equal(sandbox.contextIsolation, true);
  assert.equal(sandbox.nodeIntegration, false);
  await wait(() => peer.page.evaluate(() => window.innerWidth === 1440 && window.innerHeight === 900),
    "Windows did not apply the 1440×900 content size.");
  const shot = join(output, "T-0383-assignment.png");
  const screenshot = await peer.page.screenshot({ path: shot, animations: "disabled" });
  assert.ok(screenshot.length <= 4 * 1024 * 1024);
  assert.deepEqual([screenshot.readUInt32BE(16), screenshot.readUInt32BE(20)], [1440, 900]);
  report.push("Оба окна отправили старт в одной гонке. Карточка получила одну запись старта и ревизию 3. Второе окно показало отдельно назначение operator и держателя " + pair + ".");
  const history = await admin(shared + "/history", { id, after: 0 });
  assert.equal(history.filter(row => row.kind === "start").length, 1);
  const active = JSON.parse(await readFile(join(holder.profile, "server-board-executions.json"), "utf8")).find(entry => entry.id === id);
  const holderDetails = { id, run: active.run, fence: active.fence, revision: locked.revision };
  const chat = holder.page.locator("#chat");
  await chat.locator("textarea").fill("Fixture question from lock holder");
  await chat.locator("button").click();
  await holder.page.locator("#messages").getByText("Fixture manager read verified.", { exact: true }).waitFor();
  assert.equal((await admin(shared + "/snapshot"))[0].holder, locked.holder);
  assert.equal((await request(holder, task + "renew", holderDetails)).fence, holderDetails.fence);
  assert.equal(await peer.page.locator("#messages li").count(), 0);
  report.push("Заменитель Codex выдержал 12 с и выполнил чтение через штатный tool call. Ответ и вопрос появились только в чате держателя. Рабочая аренда пережила медленный ответ с тем же fence.");
  holderGateway.cut();
  await holder.page.getByRole("status").filter({ hasText: /server is unavailable/i }).waitFor({ timeout: 18000 });
  await wait(async () => await field(peer.page, "Resumes on").catch(() => undefined) === pair, "Peer did not see expired lock.", 18000);
  const [pending] = await admin(shared + "/snapshot");
  assert.equal(pending.state, "in_progress");
  assert.equal(pending.holder, null);
  assert.equal(pending.execution_client, locked.holder);
  await request(peer, task + "start", { ...holderDetails, run: "other-machine" }, 409);
  await request(peer, task + "resume", holderDetails, 409);
  await request(holder, task + "finish", holderDetails, 409);
  holderGateway.restore();
  await wait(async () => await field(peer.page, "Work lock holder") === pair, "The original client did not reacquire the lock.");
  await request(holder, task + "finish", holderDetails, 409);
  await holder.page.getByLabel("Result", { exact: true }).fill("Verified on the original client");
  await holder.page.getByRole("button", { name: "Submit for review" }).click();
  await wait(async () => await field(peer.page, "Status") === "In review", "Peer did not see submission.");
  const [submitted] = await admin(shared + "/snapshot");
  assert.equal(submitted.payload.result.summary, "Verified on the original client");
  assert.equal(submitted.holder, null);
  report.push("TCP-туннель держателя закрыл активные сокеты и отклонял новые подключения. После истечения аренды второй клиент увидел ожидание исходного клиента. Его старт и восстановление отклонены. Исходное окно восстановило аренду без перезапуска, а прежний fence получил 409 до и после восстановления. Сдача появилась во втором окне.");

  await alpha.page.locator("#acquire").click();
  const ownerText = alpha.page.locator("#owner");
  await ownerText.filter({ hasText: "operator · alpha-client" }).waitFor();
  const currentOwner = (await admin(shared + "/overview")).automation;
  await request(alpha, shared + "/auto/claim", { item: "queue-once", fence: currentOwner.fence });
  const transferredId = "T-0040";
  const nextId = "T-0041";
  for (const [id, title] of [[transferredId, "Pre-transfer execution"], [nextId, "New owner execution"]]) {
    await admin(task + "new", { id, title });
    await admin(task + "assign", { id, revision: 1, assignee: "operator" });
  }
  const originalRun = { id: transferredId, item: "active-item", run: "active-run", revision: 2, fence: currentOwner.fence };
  const activeTask = await request(alpha, shared + "/auto/start", originalRun);
  const transfer = alpha.page.locator("#transfer-owner");
  await transfer.locator("summary").click();
  await transfer.locator('[name="user"]').fill("operator");
  await transfer.locator('[name="client"]').fill("beta-client");
  await transfer.locator("button").click();
  await beta.page.locator("#owner").filter({ hasText: "operator · beta-client" }).waitFor();
  const nextOwner = (await admin(shared + "/overview")).automation;
  const transferredCard = async () => (await admin(shared + "/snapshot")).find(row => row.id === transferredId);
  const queuedItem = async () => (await admin(shared + "/overview")).queue.find(row => row.item === originalRun.item);
  const stale = {
    id: transferredId, run: originalRun.run, revision: activeTask.revision,
    fence: activeTask.fence, autoFence: currentOwner.fence,
  };
  assert.equal((await request(alpha, task + "renew", stale)).fence, activeTask.fence);
  const before = await transferredCard();
  const queueBefore = await queuedItem();
  assert.equal(before.holder, "alpha-client");
  assert.equal(queueBefore.state, "started");
  assert.equal((await request(alpha, task + "finish", { ...stale, result: { summary: "Stale result" } }, 409)).error,
    "automation ownership changed");
  assert.deepEqual(await transferredCard(), before);
  assert.deepEqual(await queuedItem(), queueBefore);
  await request(alpha, shared + "/auto/claim", { item: "not-allowed", fence: currentOwner.fence }, 409);
  await request(beta, shared + "/auto/claim", { item: "queue-once", fence: nextOwner.fence }, 409);
  await request(beta, shared + "/auto/start", {
    ...originalRun, revision: activeTask.revision, fence: nextOwner.fence, run: "duplicate-active-run",
  }, 409);
  const nextRun = { id: nextId, item: "next-item", run: "new-queue-run", revision: 2, fence: nextOwner.fence };
  const nextStarted = await request(beta, shared + "/auto/start", nextRun);
  await request(beta, task + "finish", {
    id: nextId, run: nextRun.run, revision: nextStarted.revision,
    fence: nextStarted.fence, autoFence: nextOwner.fence, result: { summary: "New owner result" },
  });
  assert.equal((await admin(shared + "/overview")).queue.find(row => row.item === nextRun.item).state, "done");
  assert.equal((await admin("boards/zeta/overview")).automation, null);
  report.push("Передача авторежима через окно отклонила сдачу уже запущенной карточки старым владельцем с кодом 409. Его рабочий fence оставался действующим, карточка и элемент сохранили прежнее состояние. Новый владелец получил отказ на повтор и успешно сдал другую карточку. На второй доске владелец не изменился.");

  await verifySharedViews(admin, request, task, shared, alpha, beta);

  await request(alpha, shared + "/private/append", { body: "Alpha private QA note" });
  await request(beta, shared + "/private/append", { body: "Beta private QA note" });
  for (const [client, own, other] of [[alpha, "Alpha", "Beta"], [beta, "Beta", "Alpha"]]) {
    const messages = client.page.locator("#messages");
    await messages.getByText(own + " private QA note", { exact: true }).waitFor();
    assert.equal(await messages.getByText(other + " private QA note", { exact: true }).count(), 0);
    await client.page.locator("#boards").selectOption("zeta");
    await card(client.page).getByText("T-0001 · Second board card", { exact: true }).waitFor();
    assert.equal(await messages.locator("li").count(), 0);
    await client.page.locator("#boards").selectOption("team");
    await messages.getByText(own + " private QA note", { exact: true }).waitFor();
    assert.equal(await messages.getByText(other + " private QA note", { exact: true }).count(), 0);
  }
  for (const client of clients) {
    const encrypted = await readFile(join(client.profile, "server-board-credentials"));
    assert.equal(encrypted.includes(Buffer.from(client.key, "utf8")), false);
    assert.equal(encrypted.includes(Buffer.from(client.key, "utf16le")), false);
    const gateway = client === alpha ? alphaGateway : betaGateway;
    const serverWindowUrl = client.page.url();
    await client.app.evaluate(({ BrowserWindow }, url) => {
      BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === url)?.close();
    }, serverWindowUrl);
    await wait(async () => await client.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().length) === client.localWindowCount, "The server window did not release its BrowserWindow.");
    const afterClose = gateway.requests.length;
    await delay(1800);
    assert.equal(gateway.requests.length, afterClose, "A closed window must stop polling.");
    await client.main.locator("#welcome-server").waitFor();
    client.page = await client.reopen();
    await client.page.locator("#board-content").waitFor();
    assert.equal(await client.page.locator("#connection").isVisible(), false);
  }
  await openLocalBoard(alpha);
  report.push("После входа на сервер первое основное окно открыло отдельную локальную доску с диска через штатную кнопку. Стенд подставил только выбранную в системном диалоге папку, IPC и чтение выполнило приложение. Локальная карточка появилась в основном окне, серверная доска осталась открыта отдельно.");
  await admin("server/accounts/revoke", { user: "operator", client: "beta-client" });
  await beta.page.locator("#connection").waitFor();
  assert.equal(await beta.page.locator("#board-content").isVisible(), false);
  await alpha.page.locator("#board-content").waitFor();
  report.push("Через опрос каждый профиль увидел только свой текст. Переход на вторую доску очистил видимую переписку и показал другой заголовок с тем же ID. При возврате восстановилась своя история. Повторное открытие использовало зашифрованные ключи. После отзыва ключа второй клиент вернулся к форме входа, первый сохранил доступ. Закрытие серверных окон вернуло исходное число окон и остановило опрос.");
  const electronVersion = await alpha.app.evaluate(() => process.versions.electron);
  const sections = [
    "# Два клиента общей доски",
    "",
    `Windows ${release()}, Electron ${electronVersion}, Playwright Core ${playwrightVersion}, Node ${process.version}, ${run(python, ["--version"])}. Временная база SQLite, IP 127.0.0.1, два профиля и два отдельных TCP-туннеля. Chromium sandbox, context isolation и отсутствие Node.js в renderer подтверждены.\n`,
    ...report.map(item => "- " + item),
    "",
    "Сценарий проверяет восстановление аренды и ручную сдачу в Electron. Ответ менеджера подставляет локальный заменитель Codex. Дополнительные контрольные сообщения добавлены через HTTP. Живая модель, локальный запуск агента с worktree, PostgreSQL, Linux и macOS в этом прогоне не проверялись.",
    "",
    `Снимок: \`${basename(shot)}\`, 1440×900, ${screenshot.length} байт, SHA-256 \`${sha(screenshot)}\`.`,
    "",
    "## Воспроизведение",
    "",
    "\`\`\`powershell",
    "node scripts/check-shared-board.mjs .tasks/qa",
    "\`\`\`",
    "",
    `Git HEAD при снятии — \`${base}\`, дерево HEAD — \`${tree}\`. ${changed.length ? "Для прогона использованы также изменения рабочей папки." : "Проверенные исходники получены из checkout этого коммита."} Хеши ниже вычислены по сырым байтам файлов в изолированной копии. Для сравнения используйте те же преобразования концов строк.`,
    "",
    "| Файл | SHA-256 |",
    "| --- | --- |",
    hashes,
  ];
  await writeFile(join(output, "T-0383-electron.md"), sections.join("\n"));
  for (const check of report) console.log("PASS " + check);
}

try {
  await check();
} finally {
  await Promise.allSettled(clients.map(client => client.app.close()));
  await Promise.allSettled(gateways.map(gateway => gateway.close()));
  if (server) {
    const ended = closed(server);
    server.kill();
    await ended;
  }
  await rm(temp, { recursive: true, maxRetries: 15, retryDelay: 200 });
}
