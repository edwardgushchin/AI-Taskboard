// Exercise the real preload/main/CLI statistics API with an isolated application profile.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = electronCheck(import.meta.url, "statistics-ipc", 90_000);
const root = new URL("../", import.meta.url);
const sourceUrl = new URL("src/desktop/main.ts", root);
const cliEntry = fileURLToPath(new URL("src/cli/main.ts", root));
process.env.GIT_CEILING_DIRECTORIES = scratch;
const require = createRequire(import.meta.url);
const { app, BrowserWindow, dialog } = require("electron");
const { transformSync } = require("esbuild");
for (const path of ["userData", "appData"]) {
  const directory = join(scratch, path);
  mkdirSync(directory);
  app.setPath(path, directory);
}
writeFileSync(join(app.getPath("userData"), "appearance.json"), JSON.stringify({ language: "ru", theme: "light" }));
app.requestSingleInstanceLock = () => true;
app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.disableHardwareAcceleration();
symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"),
  process.platform === "win32" ? "junction" : "dir");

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

async function check() {
  const source = readFileSync(sourceUrl, "utf8")
    .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_match, path) => "from " + JSON.stringify(new URL(path, sourceUrl).href));
  const entry = join(scratch, "main-under-test.mjs");
  writeFileSync(entry, transformSync(source, { loader: "ts", format: "esm" }).code);
  const loaded = new Promise(resolve => app.once("browser-window-created", (_event, window) => {
    window.webContents.setBackgroundThrottling(false);
    window.webContents.once("did-finish-load", () => resolve(window));
  }));
  require(entry);
  const window = await loaded;
  window.setContentSize(1440, 900);
  const evaluate = code => window.webContents.executeJavaScript(code);
  const waitFor = async predicate => {
    const deadline = Date.now() + 15_000;
    while (!await evaluate(predicate)) {
      if (Date.now() > deadline) throw new Error("Timed out: " + predicate);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const open = async project => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project] });
    await evaluate("window.taskboard.open()");
    await waitFor("!document.getElementById('sheet').open");
  };
  const openStatistics = () => evaluate(`
    document.getElementById("app-settings").click();
    document.getElementById("settings-menu-statistics").click();
    void 0;
  `);
  const readUsage = () => evaluate("window.taskboard.command('project-usage')");
  const status = "document.querySelector('p[role=status]:has(+ #project-statistics)')";
  const knownTotal = "document.querySelector('#project-statistics > h3 + p')";
  const retry = "document.querySelector('#project-statistics + button')";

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
  const managerId = "00000000-0000-0000-0000-000000000001";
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

  const image = await window.webContents.capturePage();
  assert.equal(image.isEmpty(), false);
  assert.deepEqual(image.getSize(), { width: 1440, height: 900 });
  const png = image.toPNG();
  assert.ok(png.length > 0 && png.length <= 4 * 1024 * 1024);

  await evaluate(`new Promise(resolve => {
    const sheet = document.getElementById("sheet");
    sheet.addEventListener("close", resolve, { once: true });
    sheet.close();
  })`);
  const boardIndex = JSON.parse(readFileSync(join(project, ".tasks", "board.json"), "utf8"));
  const archivePath = join(project, ".tasks", "archive", basename(boardIndex.archive[archived.id].path));
  const unavailablePath = archivePath + ".unavailable";
  renameSync(archivePath, unavailablePath);
  let statsError;
  try {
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

  const comment = await evaluate(`window.taskboard.command("comment", ${JSON.stringify(active.id)},
    { text: "IPC attribution fixture", actor: "agent" })`);
  assert.equal(comment.ok, true, JSON.stringify(comment));
  const history = cli(project, ["show", active.id]).history;
  const action = history.at(-1);
  assert.equal(action.action, "comment");
  assert.equal(action.text, "IPC attribution fixture");
  assert.equal(action.actor, "user");

  const second = testBoard("empty");
  await open(second);
  await openStatistics();
  const empty = await readUsage();
  assert.equal(empty.ok, true, JSON.stringify(empty));
  assert.equal(empty.data.total, null);
  assert.equal(empty.data.tasks, 0);
  await waitFor(`${status}?.textContent === "Нет данных о токенах"
    && ${knownTotal}?.textContent === "Нет данных"
    && document.getElementById('project-statistics').textContent.includes("0 / 0")
    && ${retry}?.hidden`);
  assert.equal(await evaluate("document.getElementById('project-statistics').textContent.includes('fixture-large')"), false);

  writeFileSync(join(artifacts, "statistics-ipc.png"), png);
  writeFileSync(join(artifacts, "statistics-ipc.md"), report(statsError, png));
  console.log("Statistics real preload/main/CLI check passed");
}

function report(statsError, png) {
  const sha256 = contents => createHash("sha256").update(contents).digest("hex");
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fileURLToPath(root), encoding: "utf8", windowsHide: true,
  }).trim();
  const node = execFileSync(process.env.TASKBOARD_CHECK_NODE, ["--version"], {
    encoding: "utf8", windowsHide: true,
  }).trim();
  const files = ["src/desktop/main.ts", "scripts/check-statistics-ipc.mjs"];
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
    "- После обновления отчёта менеджера с 40 до 180 открытая статистика сама изменила итог с 220 до 360. Старый отчёт не прибавился повторно.",
    `- Временно переместили файл архива внутри изолированной доски. Статистика показала «${statsError}». Вернули файл и нажали «Повторить». Итог снова 360, кнопка скрылась.`,
    "- Комментарий отправлен через preload с переданным actor: agent. CLI прочитал из истории actor: user.",
    "- Явный непустой объект для project-usage вернул INVALID_INPUT. Вызов без объекта и ID вернул данные.",
    "- После перехода на отдельную пустую доску статистика показала «Нет данных о токенах» и 0 / 0 карточек. Модели прежней доски исчезли.",
    `- Снимок окна 1440×900, ${png.length} байт, SHA-256 \`${sha256(png)}\`. [Снимок экрана](statistics-ipc.png).`,
    "",
    "## Воспроизведение",
    "",
    "В рабочей копии с зависимостями запустить:",
    "",
    "\`\`\`powershell",
    "node scripts/check-statistics-ipc.mjs --artifacts .tasks/qa",
    "\`\`\`",
    "",
    "Проверка запускает штатные renderer, preload, основной процесс и CLI из исходников. Она подставляет пути вместо выбора папок в системном диалоге и удаляет временные доски и профиль по завершении.",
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
