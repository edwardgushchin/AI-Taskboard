// Exercise the real preload/main/CLI statistics API with an isolated application profile.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { readRecentBoards } from "../src/desktop/recent-boards.ts";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = electronCheck(import.meta.url, "statistics-ipc", 120_000, [[], ["--restart"]]);
const root = new URL("../", import.meta.url);
const sourceUrl = new URL("src/desktop/main.ts", root);
const cliEntry = fileURLToPath(new URL("src/cli/main.ts", root));
process.env.GIT_CEILING_DIRECTORIES = scratch;
const require = createRequire(import.meta.url);
const { app, BrowserWindow, dialog, ipcMain } = require("electron");
const { transformSync } = require("esbuild");
for (const path of ["userData", "appData"]) {
  const directory = join(scratch, path);
  mkdirSync(directory, { recursive: true });
  app.setPath(path, directory);
}
writeFileSync(join(app.getPath("userData"), "appearance.json"), JSON.stringify({ language: "ru", theme: "light" }));
app.requestSingleInstanceLock = () => true;
app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.disableHardwareAcceleration();
const modules = join(scratch, "node_modules");
if (!existsSync(modules)) {
  symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), modules,
    process.platform === "win32" ? "junction" : "dir");
}

const restarted = process.argv.includes("--restart");
const projectPath = join(scratch, "statistics");
const secondPath = join(scratch, "second");
const excludedPath = join(scratch, "old-excluded");
const usageFile = join(app.getPath("userData"), "application-usage.json");
const managerId = "00000000-0000-0000-0000-000000000001";
const projectTitle = "Статистика проекта";
const applicationTitle = "Статистика по всем проектам";
let holdProjectReply;
let usageRequests = 0;
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => {
  if (channel !== "board:command") return handle(channel, listener);
  return handle(channel, async (event, command, ...args) => {
    if (command === "project-usage" || command === "application-usage") usageRequests++;
    const hold = command === "project-usage" ? holdProjectReply : undefined;
    if (hold) holdProjectReply = undefined;
    const result = await listener(event, command, ...args);
    if (hold) {
      hold.ready();
      await hold.release;
    }
    return result;
  });
};

function cli(project, args, input) {
  const stdout = execFileSync(process.env.TASKBOARD_CHECK_NODE, [
    "--disable-warning=ExperimentalWarning", cliEntry, "--project", project, "--json", ...args,
    ...(input === undefined ? [] : ["--stdin"]),
  ], { input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8", windowsHide: true });
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true, stdout);
  return result.data;
}

function testBoard(name) {
  const project = join(scratch, name);
  mkdirSync(project);
  assert.equal(cli(project, ["init"]).project, project);
  return project;
}

function tokens(model, totalTokens, inputTokens) {
  return {
    threadId: "test", turnId: "test", model, incomplete: false,
    totalTokens, inputTokens, outputTokens: totalTokens - inputTokens,
    cachedInputTokens: 20, cacheWriteInputTokens: 5, reasoningOutputTokens: 10,
  };
}

function nextWindow() {
  return new Promise(resolve => app.once("browser-window-created", (_event, window) => {
    window.webContents.setBackgroundThrottling(false);
    window.webContents.once("did-finish-load", () => resolve(window));
  }));
}

async function waitUntil(check, message) {
  const deadline = Date.now() + 20_000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error("Timed out: " + message);
    await delay(25);
  }
}

async function capture(window) {
  const image = await window.webContents.capturePage();
  assert.equal(image.isEmpty(), false);
  assert.deepEqual(image.getSize(), { width: 1440, height: 900 });
  const png = image.toPNG();
  assert.ok(png.length > 0 && png.length <= 4 * 1024 * 1024);
  return png;
}

async function check() {
  const source = readFileSync(sourceUrl, "utf8")
    .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_match, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href));
  const entry = join(scratch, "main-under-test.mjs");
  writeFileSync(entry, transformSync(source, { loader: "ts", format: "esm" }).code);
  const loaded = nextWindow();
  require(entry);
  const window = await loaded;
  window.setContentSize(1440, 900);
  const evaluate = code => window.webContents.executeJavaScript(code);
  const waitFor = predicate => waitUntil(() => evaluate(predicate), predicate);
  const open = async (project, owner = window) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project] });
    await owner.webContents.executeJavaScript("window.taskboard.open()");
    const frame = await owner.webContents.executeJavaScript("window.taskboard.bootstrap()");
    assert.equal(frame.project, project);
    await waitFor("!document.getElementById('sheet').open");
  };
  const openStatistics = () => evaluate(`
    document.getElementById("app-settings").click();
    document.getElementById("settings-menu-statistics").click();
    void 0;
  `);
  const readUsage = () => evaluate("window.taskboard.command('project-usage')");
  const readApplication = async () => {
    const result = await evaluate("window.taskboard.command('application-usage')");
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  };
  const closeSheet = async () => {
    await evaluate("document.getElementById('sheet').close(); void 0");
    await waitFor("!document.getElementById('project-statistics')");
  };
  const scope = name => evaluate(`document.getElementById("statistics-${name}").click(); void 0`);
  const status = "document.querySelector('p[role=status]:has(+ #project-statistics)')";
  const knownTotal = "document.querySelector('#project-statistics > h3 + p')";
  const retry = "document.querySelector('#project-statistics + button')";
  const title = "document.getElementById('sheet-title').textContent";

  if (restarted) {
    const data = await readApplication();
    assert.equal(data.total, 485);
    assert.equal(data.incomplete, false);
    assert.equal(data.projects.find(row => row.path === projectPath)?.total, 360);
    assert.equal(data.projects.find(row => row.path === secondPath)?.total, 125);
    assert.equal(data.projects.some(row => row.path === excludedPath), false);
    assert.equal(existsSync(projectPath), false);
    const recent = readRecentBoards(app.getPath("appData"), app.getPath("userData"));
    assert.equal(recent.length, 10);
    assert.equal(recent.includes(projectPath), false);
    assert.equal(recent.includes(excludedPath), false);
    const project = readFileSync(join(artifacts, "statistics-ipc.png"));
    const application = readFileSync(join(artifacts, "statistics-application.png"));
    const statsError = readFileSync(join(scratch, "stats-retry.txt"), "utf8");
    writeFileSync(join(artifacts, "statistics-ipc.md"), report(statsError, project, application));
    console.log("Statistics restart and pre-collection history boundary passed");
    return;
  }

  await openStatistics();
  await waitFor(`${title} === ${JSON.stringify(applicationTitle)} && ${status}?.textContent === "Нет данных о токенах"`);
  assert.equal(await evaluate("document.getElementById('statistics-project').disabled"), true);
  assert.deepEqual((await readApplication()).projects, []);
  await closeSheet();

  const project = testBoard("statistics");
  const archived = cli(project, ["create"], plannedDraft({ title: "Archived statistics fixture" }));
  const archivedReport = tokens("fixture-large", 120, 100);
  cli(project, ["token-usage", archived.id], {
    id: "archived", sequence: 1, role: "executor", records: [archivedReport],
  });
  cli(project, ["cancel", archived.id], { reason: "Fixture", actor: "user" });
  assert.deepEqual(cli(project, ["archive", "cancelled"]).archived, [archived.id]);

  const active = cli(project, ["create"], plannedDraft({ title: "Active statistics fixture" }));
  confirmFixtureDraft(project, active.id);
  const reviewerReport = tokens("fixture-small", 60, 40);
  cli(project, ["token-usage", active.id], {
    id: "active", sequence: 1, role: "reviewer", records: [reviewerReport],
  });
  const previousManagerReport = tokens("fixture-large", 40, 25);
  cli(project, ["manager-usage"], { id: managerId, sequence: 1, records: [previousManagerReport] });

  await open(project);
  const result = await readUsage();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data, cli(project, ["project-usage"]));
  assert.equal(result.data.total, 220);
  const unexpectedInput = await evaluate("window.taskboard.command('project-usage', undefined, { actor: 'user' })");
  assert.equal(unexpectedInput.ok, false, JSON.stringify(unexpectedInput));
  assert.equal(unexpectedInput.error.code, "INVALID_INPUT");
  await openStatistics();
  await waitFor(`${knownTotal}?.textContent === "220"`);

  const managerReport = tokens("fixture-large", 180, 140);
  cli(project, ["manager-usage"], { id: managerId, sequence: 2, records: [managerReport] });
  await waitFor(`${knownTotal}?.textContent === "360"`);
  await waitUntil(() => {
    if (!existsSync(usageFile)) return false;
    const saved = JSON.parse(readFileSync(usageFile, "utf8"));
    return saved.find(row => row.path === project)?.usage.total === 360;
  }, "background collection saved 360 without a request to the application statistics IPC");
  const updated = await readUsage();
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.deepEqual(updated.data, cli(project, ["project-usage"]));
  assert.equal(updated.data.tasks, 2);
  assert.equal(updated.data.missingTasks, 0);
  assert.equal(updated.data.managerReports, 1);
  assert.equal(updated.data.total, archivedReport.totalTokens + reviewerReport.totalTokens + managerReport.totalTokens);
  assert.deepEqual(Object.fromEntries(updated.data.byModel.map(model => [model.model, model.totalTokens])),
    { "fixture-large": 300, "fixture-small": 60 });
  assert.equal(updated.data.byRole.executor[0].totalTokens, 120);
  assert.equal(updated.data.byRole.reviewer[0].totalTokens, 60);
  assert.equal(updated.data.byRole.manager[0].totalTokens, 180);
  assert.equal(updated.data.byRole.executor[0].cachedInputTokens, 20);
  const groups = await evaluate(`Array.from(document.querySelectorAll("#project-statistics > section"),
    group => [group.querySelector("h3").textContent,
      Array.from(group.querySelectorAll("h4"), model => [
        model.textContent, model.nextElementSibling.querySelector("dd").textContent,
      ])])`);
  const byGroup = Object.fromEntries(groups);
  assert.deepEqual(Object.fromEntries(byGroup["По моделям"]), { "fixture-large": "300", "fixture-small": "60" });
  assert.deepEqual(byGroup["Менеджер"], [["fixture-large", "180"]]);
  assert.deepEqual(byGroup["Исполнители"], [["fixture-large", "120"]]);
  assert.deepEqual(byGroup["Ревьюеры"], [["fixture-small", "60"]]);

  const png = await capture(window);
  await closeSheet();

  const second = testBoard("second");
  const closed = cli(second, ["create"], plannedDraft({ title: "Closed statistics fixture" }));
  cli(second, ["token-usage", closed.id], {
    id: "closed", sequence: 1, role: "discussion", records: [tokens("fixture-small", 75, 50)],
  });
  cli(second, ["cancel", closed.id], { reason: "Fixture", actor: "user" });
  cli(second, ["manager-usage"], { id: managerId, sequence: 1, records: [tokens("fixture-large", 50, 35)] });
  await open(second);
  const snapshot = await readApplication();
  assert.equal(snapshot.total, 485);
  assert.equal(snapshot.incomplete, false);
  assert.deepEqual(Object.fromEntries(snapshot.projects.map(row => [row.path, row.total])),
    { [project]: 360, [second]: 125 });
  assert.deepEqual(Object.fromEntries(snapshot.byModel.map(model => [model.model, model.totalTokens])),
    { "fixture-large": 350, "fixture-small": 135 });
  const roleTotals = Object.fromEntries(Object.entries(snapshot.byRole).map(([role, models]) =>
    [role, models.reduce((sum, model) => sum + model.totalTokens, 0)]));
  assert.deepEqual(roleTotals, { manager: 230, executor: 120, reviewer: 60, discussion: 75, unattributed: 0 });
  assert.equal(snapshot.byModel.reduce((sum, model) => sum + model.cachedInputTokens, 0), 100);
  assert.equal(snapshot.byModel.reduce((sum, model) => sum + model.reasoningOutputTokens, 0), 50);

  const openedDuplicate = nextWindow();
  await evaluate("window.taskboard.menuAction('new-window')");
  const duplicate = await openedDuplicate;
  await open(project, duplicate);
  assert.deepEqual(await readApplication(), snapshot);
  const duplicateClosed = new Promise(resolve => duplicate.once("closed", resolve));
  duplicate.close();
  await duplicateClosed;
  assert.deepEqual(await readApplication(), snapshot);

  await openStatistics();
  await scope("application");
  await waitFor(`${title} === ${JSON.stringify(applicationTitle)} && ${knownTotal}?.textContent === "485"`);
  const projectRows = await evaluate(`Array.from(document.querySelectorAll("#statistics-by-project dt"),
    row => [row.title, row.nextElementSibling.textContent])`);
  assert.deepEqual(Object.fromEntries(projectRows), { [project]: "360", [second]: "125" });
  const applicationPng = await capture(window);

  const boardIndex = JSON.parse(readFileSync(join(project, ".tasks", "board.json"), "utf8"));
  const archivePath = join(project, ".tasks", "archive", basename(boardIndex.archive[archived.id].path));
  const unavailablePath = archivePath + ".unavailable";
  renameSync(archivePath, unavailablePath);
  let statsError;
  try {
    await waitFor(`document.querySelector("#statistics-by-project")?.textContent.includes("Проект недоступен")
      && ${status}?.textContent === "Неполный учёт" && ${knownTotal}?.textContent === "485"`);
    const partial = await readApplication();
    assert.equal(partial.incomplete, true);
    assert.equal(partial.projects.find(row => row.path === project)?.unavailable, true);
    assert.equal(partial.projects.find(row => row.path === second)?.unavailable, false);
    assert.equal(partial.total, 485);
    await closeSheet();
    await evaluate(`window.taskboard.selectTab(${JSON.stringify(project)})`);
    await openStatistics();
    await waitFor(`!${retry}?.hidden && !${retry}?.disabled
      && ${status}?.textContent.startsWith("Не удалось загрузить статистику.")`);
    assert.equal(await evaluate(`${retry}.textContent`), "Повторить");
    assert.equal(await evaluate(`Boolean(${knownTotal})`), false);
    statsError = await evaluate(`${status}.textContent`);
  } finally {
    renameSync(unavailablePath, archivePath);
  }
  await evaluate(`${retry}.click(); void 0`);
  await waitFor(`${knownTotal}?.textContent === "360" && ${retry}?.hidden`);
  await scope("application");
  await waitFor(`${status}?.textContent === "Учтённый расход" && ${knownTotal}?.textContent === "485"`);
  assert.deepEqual(await readApplication(), snapshot);
  await closeSheet();

  const comment = await evaluate(`window.taskboard.command("comment", ${JSON.stringify(active.id)},
    { text: "IPC attribution fixture", actor: "agent" })`);
  assert.equal(comment.ok, true, JSON.stringify(comment));
  const history = cli(project, ["show", active.id]).history;
  const action = history.at(-1);
  assert.equal(action.action, "comment");
  assert.equal(action.text, "IPC attribution fixture");
  assert.equal(action.actor, "user");

  for (const change of ["scope", "tab", "close"]) {
    const ready = Promise.withResolvers();
    const release = Promise.withResolvers();
    holdProjectReply = { ready: ready.resolve, release: release.promise };
    await openStatistics();
    await ready.promise;
    try {
      if (change === "scope") {
        await scope("application");
        await waitFor(`${title} === ${JSON.stringify(applicationTitle)} && ${knownTotal}?.textContent === "485"`);
      } else if (change === "tab") {
        await evaluate(`window.taskboard.selectTab(${JSON.stringify(second)})`);
        await waitFor("!document.getElementById('project-statistics')");
        await openStatistics();
        await waitFor(`${title} === ${JSON.stringify(projectTitle)} && ${knownTotal}?.textContent === "125"`);
      } else {
        await closeSheet();
      }
    } finally {
      release.resolve();
    }
    if (change !== "close") {
      // Let the older IPC response reach the renderer before examining the active scope.
      await delay(150);
      const expectedTitle = change === "scope" ? applicationTitle : projectTitle;
      const expectedTotal = change === "scope" ? "485" : "125";
      assert.equal(await evaluate(title), expectedTitle);
      assert.equal(await evaluate(`${knownTotal}?.textContent`), expectedTotal);
      await closeSheet();
    }
  }
  const afterClose = usageRequests;
  await delay(5250);
  assert.equal(usageRequests, afterClose, "Closing statistics must stop polling both scopes");

  await evaluate(`window.taskboard.closeTab(${JSON.stringify(project)})`);
  assert.deepEqual(await readApplication(), snapshot);
  renameSync(project, project + "-moved");
  const excluded = testBoard("old-excluded");
  cli(excluded, ["manager-usage"], {
    id: managerId, sequence: 1, records: [tokens("never-imported", 900, 600)],
  });
  const recent = [second];
  for (let index = 0; index < 9; index++) {
    const filler = testBoard("recent-" + index);
    cli(filler, ["manager-usage"], {
      id: managerId, sequence: 1, records: [{
        ...tokens("fixture-large", 0, 0), cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0,
      }],
    });
    recent.push(filler);
  }
  const recentFile = join(app.getPath("appData"), "AI Taskboard", "recent-boards.json");
  writeFileSync(recentFile, JSON.stringify([...recent, excluded, project]));
  await evaluate("window.taskboard.bootstrap()");
  assert.deepEqual(await readApplication(), snapshot);

  writeFileSync(join(artifacts, "statistics-ipc.png"), png);
  writeFileSync(join(artifacts, "statistics-application.png"), applicationPng);
  writeFileSync(join(scratch, "stats-retry.txt"), statsError);
  console.log("Statistics real preload/main/CLI check passed");
}

function report(statsError, png, applicationPng) {
  const sha256 = contents => createHash("sha256").update(contents).digest("hex");
  const git = args => execFileSync("git", args, {
    cwd: fileURLToPath(root), encoding: "utf8", windowsHide: true,
  }).trim();
  const head = git(["rev-parse", "HEAD"]);
  const node = execFileSync(process.env.TASKBOARD_CHECK_NODE, ["--version"], {
    encoding: "utf8", windowsHide: true,
  }).trim();
  const files = [...new Set([
    "scripts/check-statistics-ipc.mjs",
    "scripts/electron-check.mjs",
    "src/desktop/main.ts",
    "src/desktop/application-usage.ts",
    "src/desktop/renderer.js",
    "src/desktop/preload.cjs",
    "src/desktop/recent-boards.ts",
    "src/desktop/styles.css",
    "src/desktop/locales/en.json",
    "src/desktop/locales/ru.json",
    "src/cli/main.ts",
    "src/cli/project-usage.ts",
    "src/cli/token-usage.ts",
    ...git(["diff", "--name-only", "HEAD"]).split(/\r?\n/).filter(Boolean),
    ...git(["ls-files", "--others", "--exclude-standard", "--", "src", "scripts", "tests"]).split(/\r?\n/).filter(Boolean),
  ])].filter(path => existsSync(new URL(path, root))).sort();
  return [
    "# Проверка статистики в Electron",
    "",
    `Среда: ${process.platform} ${release()} ${process.arch}, Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, Node.js ${node} (в Electron ${process.versions.node}).`,
    `Git HEAD \`${head}\`. SHA-256 ниже рассчитан по фактическим байтам файлов рабочей копии.`,
    "",
    ...files.map(path => `- \`${path}\` — \`${sha256(readFileSync(new URL(path, root)))}\``),
    "",
    "## Результат",
    "",
    "- Меню шестерёнки открывает статистику активного проекта. В интерфейсе и в CLI итог совпал с суммой исходных отчётов.",
    "- Архивная карточка, исполнитель, модель fixture-large: 120. Активная карточка, ревьюер, модель fixture-small: 60. Менеджер, модель fixture-large: 180. Итого 360. По моделям: fixture-large — 300, fixture-small — 60.",
    "- После обновления отчёта менеджера с 40 до 180 открытая статистика сама изменила итог с 220 до 360. Итог 360 также появился в профиле без запроса общей сводки. Старый отчёт не прибавился повторно.",
    `- Временно переместили файл архива внутри изолированной доски. Статистика показала «${statsError}». Вернули файл и нажали «Повторить». Итог снова 360, кнопка скрылась.`,
    "- Комментарий отправлен через preload с переданным actor: agent. CLI прочитал из истории actor: user.",
    "- Явный непустой объект для project-usage вернул INVALID_INPUT. Вызов без объекта и ID вернул данные.",
    "- Общая сводка пустого профиля показала «Нет данных о токенах». Кнопка статистики текущего проекта была недоступна, список проектов был пуст.",
    "- Вторая доска включала 75 токенов закрытой карточки и 50 токенов менеджера. Общий итог 485 (360 + 125), по моделям 350 и 135, по ролям 230 / 120 / 60 / 75. В расходе уже учтены 100 токенов чтения из кэша и 50 токенов рассуждения.",
    "- При открытии того же проекта во втором окне и после его закрытия строки проектов, модели, роли и итог остались прежними.",
    "- При временной потере файла архива открытого проекта сводка пометила проект как недоступный и сохранила 485 токенов двух проектов. После возврата файла признак неполного учёта исчез.",
    "- В трёх циклах ответ статистики проекта задержали до переключения области, вкладки или закрытия окна статистики. Заголовок и итог сохранились для актуальной области и вкладки. Закрытие удалило содержимое и остановило опрос обеих областей.",
    "- После закрытия вкладки, перемещения её доски, исключения её пути из 10 недавних и перезапуска сумма осталась 485. Доступный одиннадцатый проект с 900 токенами никогда не открывался и не попал в сводку. Признак неполноты отсутствовал.",
    `- Оба снимка 1440×900. [Статистика проекта](statistics-ipc.png), ${png.length} байт, SHA-256 \`${sha256(png)}\`. [Сводка по всем проектам](statistics-application.png), ${applicationPng.length} байт, SHA-256 \`${sha256(applicationPng)}\`.`,
    "",
    "## Воспроизведение",
    "",
    "В рабочей копии с зависимостями запустить:",
    "",
    "\`\`\`powershell",
    "node scripts/check-statistics-ipc.mjs --artifacts .tasks/qa",
    "\`\`\`",
    "",
    "Проверка запускает штатные renderer, preload, основной процесс и CLI. Она подставляет пути в системном диалоге, задерживает отдельные ответы IPC и записывает тестовый список недавних проектов. Временные доски и профиль удаляются по завершении. Проверка выполнялась в Windows. Linux и macOS не запускались.",
    "",
  ].join("\n");
}

// Complete entry loading before waiting on the application window.
void check().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  for (const window of BrowserWindow.getAllWindows()) window.destroy();
  app.exit(process.exitCode ?? 0);
});
