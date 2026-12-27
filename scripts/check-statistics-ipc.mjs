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

const dailyOnly = process.argv.includes("--daily-only");
const usageAttributionOnly = process.argv.includes("--usage-attribution-only");
const usageRefreshOnly = process.argv.includes("--usage-refresh-only");
const legacyProfileOnly = process.argv.includes("--legacy-profile-only");
const restartLegacy = process.argv.includes("--legacy-profile-restart");
const phases = dailyOnly || usageAttributionOnly || usageRefreshOnly
  ? [[]]
  : legacyProfileOnly
    ? [[], ["--legacy-profile-restart"]]
    : [[], ["--restart-recent"], ["--restart-evicted"], ["--legacy-profile-only"], ["--legacy-profile-restart"]];
const { scratch, artifacts } = await electronCheck(import.meta.url, "statistics-ipc", 360_000, phases);
const root = new URL("../", import.meta.url);
const sourceUrl = new URL("src/desktop/main.ts", root);
const cliEntry = fileURLToPath(new URL("src/cli/main.ts", root));
process.env.GIT_CEILING_DIRECTORIES = scratch;
const require = createRequire(import.meta.url);
const { app, BrowserWindow, dialog, ipcMain } = require("electron");
const { transformSync } = require("esbuild");
const profile = legacyProfileOnly || restartLegacy ? join(scratch, "legacy-profile") : scratch;
for (const path of ["userData", "appData"]) {
  const directory = join(profile, path);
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

const restartRecent = process.argv.includes("--restart-recent");
const restartEvicted = process.argv.includes("--restart-evicted");
const legacyNames = ["legacy-recent", "legacy-evicted", "legacy-missing"];
const verifySource = process.argv.includes("--verify-source");
const projectPath = join(scratch, "statistics");
const secondPath = join(scratch, "second");
const excludedPath = join(scratch, "old-excluded");
const usageFile = join(app.getPath("userData"), "application-usage.json");
const recentFile = join(app.getPath("appData"), "AI Taskboard", "recent-boards.json");
const managerId = "00000000-0000-0000-0000-000000000001";
const projectTitle = "Статистика проекта";
const applicationTitle = "Статистика по всем проектам";
let holdProjectReply;
let dailyRequests = 0;
let usageRequests = 0;
let applicationUsageRequests = 0;
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => {
  if (channel !== "board:command") return handle(channel, listener);
  return handle(channel, async (event, command, ...args) => {
    if (command === "daily-summary") {
      dailyRequests++;
    }
    if (command === "project-usage" || command === "application-usage") usageRequests++;
    if (command === "application-usage") applicationUsageRequests++;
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

function savedProjectUsage(project) {
  if (!existsSync(usageFile)) return undefined;
  const saved = JSON.parse(readFileSync(usageFile, "utf8"));
  return saved.find(row => row.path === project)?.usage;
}

function prepareLegacyProfile() {
  function legacyProject(name, total) {
    const path = testBoard(name);
    const task = cli(path, ["create"], plannedDraft({ title: "Previous-version statistics fixture" }));
    const record = tokens("legacy-model", total, total - 20);
    for (const id of ["first", "repeat"]) {
      cli(path, ["token-usage", task.id], { id, sequence: 1, role: "executor", records: [record] });
    }
    const corrected = cli(path, ["project-usage"]);
    assert.equal(corrected.total, total);
    const duplicateModel = { ...corrected.byModel[0] };
    for (const field of ["totalTokens", "inputTokens", "outputTokens", "cachedInputTokens",
      "cacheWriteInputTokens", "reasoningOutputTokens"]) {
      duplicateModel[field] *= 2;
    }
    const usage = {
      ...corrected,
      total: total * 2,
      byModel: [duplicateModel],
      byRole: { ...corrected.byRole, executor: [duplicateModel] },
    };
    return { path, name, usage, unavailable: false };
  }
  const [recentName, evictedName, missingName] = legacyNames;
  const recent = legacyProject(recentName, 100);
  const evicted = legacyProject(evictedName, 75);
  const missing = { ...recent, path: join(scratch, missingName), name: missingName };
  writeFileSync(usageFile, JSON.stringify([recent, evicted, missing]));
  mkdirSync(dirname(recentFile), { recursive: true });
  writeFileSync(recentFile, JSON.stringify([recent.path]));
  return { recent, evicted, missing };
}

function nextWindow() {
  return new Promise(resolve => app.once("browser-window-created", (_event, window) => {
    window.webContents.setBackgroundThrottling(false);
    window.webContents.once("did-finish-load", () => resolve(window));
  }));
}

async function waitUntil(check, message) {
  const deadline = Date.now() + 45_000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error("Timed out: " + message);
    await delay(25);
  }
}

async function capture(window) {
  await window.webContents.executeJavaScript(`new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  })`);
  const image = await window.webContents.capturePage();
  assert.equal(image.isEmpty(), false);
  assert.deepEqual(image.getSize(), { width: 1440, height: 900 });
  const png = image.toPNG();
  assert.ok(png.length > 0 && png.length <= 4 * 1024 * 1024);
  return png;
}

async function check() {
  const legacy = legacyProfileOnly && !restartLegacy ? prepareLegacyProfile() : undefined;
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
  const selectTab = async project => {
    await evaluate(`window.taskboard.selectTab(${JSON.stringify(project)})`);
    const tabName = 'document.querySelector(\'.project-tab-button[aria-selected="true"] .project-tab-name\')';
    await waitFor(`${tabName}?.textContent === ${JSON.stringify(basename(project))}`);
  };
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

  if (restartLegacy) {
    const data = await readApplication();
    assert.equal(data.total, 250);
    assert.deepEqual(data.projects.map(row => [row.name, row.total, row.open, row.unavailable]), [
      [legacyNames[0], 100, false, false],
      [legacyNames[1], 75, false, false],
      [legacyNames[2], 75, false, false],
    ]);
    assert.equal(cli(join(scratch, legacyNames[0]), ["project-usage"]).total, 150);
    console.log("The next startup retried the unavailable legacy entry and kept current-version snapshots");
    return;
  }

  if (legacy) {
    const before = legacy.recent.usage.total + legacy.evicted.usage.total + legacy.missing.usage.total;
    assert.equal(before, 550);
    const data = await readApplication();
    assert.equal(data.total, 375);
    assert.equal(data.byModel[0].totalTokens, 375);
    assert.equal(data.byRole.executor[0].inputTokens, 295);
    assert.equal(data.projects.length, 3);
    for (const [project, total, unavailable] of [
      [legacy.recent, 100, false],
      [legacy.evicted, 75, false],
      [legacy.missing, 200, true],
    ]) {
      const row = data.projects.find(entry => entry.path === project.path);
      assert.equal(row?.total, total, project.name);
      assert.equal(row.open, false, project.name);
      assert.equal(row.unavailable, unavailable, project.name);
      assert.equal(savedProjectUsage(project.path)?.total, total, project.name);
    }
    await openStatistics();
    assert.equal(await evaluate("document.getElementById('statistics-project').disabled"), true);
    await waitFor(`${title} === ${JSON.stringify(applicationTitle)} && ${knownTotal}?.textContent === "375"
      && ${status}?.textContent === "Неполный учёт"`);
    cli(legacy.recent.path, ["manager-usage"], {
      id: managerId, sequence: 1, records: [tokens("legacy-model", 50, 30)],
    });
    renameSync(legacy.evicted.path, legacy.missing.path);
    console.log("Previous-version profile refreshed closed projects, including the evicted project");
    return;
  }

  if (restartRecent || restartEvicted) {
    const data = await readApplication();
    assert.equal(data.total, 515);
    assert.equal(data.incomplete, false);
    const savedProject = data.projects.find(row => row.path === projectPath);
    assert.equal(savedProject?.total, 390);
    assert.equal(savedProject.open, false);
    assert.equal(savedProject.unavailable, false);
    assert.equal(data.projects.find(row => row.path === secondPath)?.total, 125);
    assert.equal(data.projects.some(row => row.path === excludedPath), false);
    const recent = readRecentBoards(app.getPath("appData"), app.getPath("userData"));
    if (restartRecent) {
      assert.equal(recent.includes(projectPath), true);
      assert.equal(cli(projectPath, ["project-usage"]).total, 250);
      prepareEviction();
      console.log("Statistics restart with a closed, recently used project passed");
      return;
    }
    assert.equal(existsSync(projectPath), false);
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
  if (dailyOnly) {
    const { seedDay } = await import("../tests/fixtures/daily-summary.ts");
    const card = cli(project, ["create"], plannedDraft({ title: "Daily statistics" }));
    seedDay(project, card.id, "Private");
    const filter = { date: "2026-03-01", timeZone: "Europe/Moscow" };
    const path = join(project, ".tasks", "tasks", card.id + ".json");
    const fixture = JSON.parse(readFileSync(path, "utf8"));
    const history = Array.from({ length: 20_000 }, () => ({
      action: "progress", actor: "agent", at: "2025-01-01T00:00:00.000Z",
    }));
    fixture.history = history.concat(fixture.history);
    writeFileSync(path, JSON.stringify(fixture));
    const expected = cli(project, ["daily-summary"], filter);
    const measure = async () => {
      const session = window.webContents.debugger;
      session.attach();
      try {
        await session.sendCommand("HeapProfiler.collectGarbage");
        const heap = await session.sendCommand("Runtime.getHeapUsage");
        const processes = app.getAppMetrics()
          .filter(item => item.pid === process.pid || item.pid === window.webContents.getOSProcessId())
          .map(({ pid, memory }) => ({ pid, privateKB: memory.privateBytes, workingSetKB: memory.workingSetSize }));
        return { renderer: heap.usedSize, main: process.memoryUsage().heapUsed, processes };
      } finally {
        session.detach();
      }
    };
    dialog.showMessageBox = async (_owner, options) => {
      assert.equal(options.type, "warning", options.message);
      console.log("Confirming close of the temporary project");
      return { response: 1, checkboxChecked: false };
    };
    await open(testBoard("empty"));
    console.log("Before opening", await measure());
    const panel = "document.getElementById('daily-summary')";
    for (let cycle = 0; cycle < 8; cycle++) {
      const before = dailyRequests;
      await open(project);
      await openStatistics();
      await waitFor(panel + " && !" + panel + ".hidden");
      const start = performance.now();
      await evaluate(`(() => {
        const panel = document.getElementById("daily-summary");
        const [date, zone] = panel.querySelectorAll("input");
        date.value = "2026-03-01";
        zone.value = "Europe/Moscow";
        window.dailyPanel = new WeakRef(panel);
        panel.open = true;
      })()`);
      await waitFor(panel + ".querySelector('dl')");
      console.log(`Daily summary, ${fixture.history.length} events, ms`, Math.round(performance.now() - start), await measure());
      const values = await evaluate(panel + ".querySelector('dl') && Array.from(" +
        panel + ".querySelector('dl').querySelectorAll('dd'), node => node.textContent)");
      const { workCalendar, activeCalendar, idle, empty, paused, unknown, totals } = expected;
      assert.deepEqual(values, [workCalendar, activeCalendar, idle, empty, paused, unknown,
        ...Object.values(totals)].map(value => value.toLocaleString("ru", { maximumFractionDigits: 4 })));
      if (!cycle) {
        await evaluate(panel + ".scrollIntoView(); void 0");
        writeFileSync(join(artifacts, "daily-summary.png"), await capture(window));
      }
      assert.equal(dailyRequests, before + 1);
      if (!cycle) {
        const changeZone = async zone => {
          await evaluate(`(() => {
            const panel = document.getElementById("daily-summary");
            const field = panel.querySelectorAll("input")[1];
            field.value = ${JSON.stringify(zone)};
            field.dispatchEvent(new Event("input"));
            document.getElementById("daily-show").click();
          })()`);
          await waitFor("!document.getElementById('daily-show').disabled");
        };
        await changeZone("Europe/Moscow!");
        assert.equal(await evaluate(panel + ".querySelectorAll('dd').length"), 0);
        await changeZone("Europe/Moscow");
        assert.deepEqual(await evaluate("Array.from(" + panel +
          ".querySelector('dl').querySelectorAll('dd'), node => node.textContent)"), values);
      }
      await closeSheet();
      assert.equal(await evaluate(panel), null);
      await evaluate(`window.taskboard.closeTab(${JSON.stringify(project)})`);
      const current = await evaluate("window.taskboard.bootstrap()");
      assert.notEqual(current.project, project);
      const closed = (await readApplication()).projects.find(row => row.path === project);
      assert.equal(closed?.open, false);
      await delay(1500);
      console.log("After closing", cycle + 1, await measure());
      assert.equal(await evaluate("window.dailyPanel.deref() === undefined"), true);
      assert.equal(dailyRequests, before + (cycle ? 1 : 3));
    }
    console.log("Daily statistics matched CLI across eight open/read/close cycles.");
    return;
  }
  const archived = cli(project, ["create"], plannedDraft({ title: "Archived statistics fixture" }));
  const archivedReport = tokens("fixture-large", 120, 100);
  for (const id of ["archived", "archived-replay"]) {
    cli(project, ["token-usage", archived.id], { id, sequence: 1, role: "executor", records: [archivedReport] });
  }
  cli(project, ["cancel", archived.id], { reason: "Fixture", actor: "user" });
  assert.deepEqual(cli(project, ["archive", "cancelled"]).archived, [archived.id]);

  const active = cli(project, ["create"], plannedDraft({ title: "Active statistics fixture" }));
  confirmFixtureDraft(project, active.id);
  const activePath = join(project, ".tasks", "tasks", active.id + ".json");
  const fixture = JSON.parse(readFileSync(activePath, "utf8"));
  const submittedAt = Date.parse(fixture.updatedAt);
  const submissionSequence = fixture.history.length + 1;
  fixture.history.push({ at: fixture.updatedAt, action: "submit", actor: "agent", from: "in_progress", to: "review" });
  writeFileSync(activePath, JSON.stringify(fixture));
  const reviewerReport = tokens("fixture-small", 60, 40);
  const partial = { ...reviewerReport, reasoningOutputTokens: null, incomplete: true };
  const zero = {
    ...tokens("fixture-small", 0, 0),
    turnId: "prior",
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    reasoningOutputTokens: 0,
  };
  const early = { submissionSequence, startedAtMs: submittedAt + 1000, durationMs: 2000 };
  const late = { submissionSequence, startedAtMs: submittedAt + 10_000, durationMs: 3000 };
  const saveReviewer = (id, sequence, reviewTiming, records) => cli(project, ["token-usage", active.id], {
    id, sequence, role: "reviewer", reviewTiming, records,
  });
  const checkpoint = {
    ...partial,
    totalTokens: null,
    inputTokens: null,
    cachedInputTokens: null,
    cacheWriteInputTokens: null,
    outputTokens: null,
  };
  saveReviewer("older-package", 1, late, [zero, checkpoint]);
  saveReviewer("active", 1, early, [partial]);
  const conflict = { ...partial, inputTokens: 45, totalTokens: 65 };
  saveReviewer("older-package", 2, late, [zero, { ...conflict, totalTokens: null, inputTokens: null }]);
  saveReviewer("older-package", 3, late, [zero, conflict]);
  await open(project);
  const readAttempts = async () => {
    const result = await evaluate(`window.taskboard.command('metrics', ${JSON.stringify(active.id)})`);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data.reviews[0].reviewerAttempts;
  };
  const beforeLink = await readAttempts();
  assert.deepEqual(beforeLink.map(attempt => attempt.tokens), [60, 0]);
  assert.equal(beforeLink[0].tokensAttributionUncertain, true);
  saveReviewer("active", 2, early, [conflict]);
  saveReviewer("older-package", 4, late, [{
    ...conflict,
    completedAt: late.startedAtMs + 1000,
    dailyTerminal: true,
  }, zero]);
  const partialUsage = await readUsage();
  assert.equal(partialUsage.ok, true, JSON.stringify(partialUsage));
  assert.equal(partialUsage.data.conflict, true);
  assert.equal(partialUsage.data.byRole.reviewer[0].totalTokens, 60);
  assert.equal(partialUsage.data.byRole.reviewer[0].inputTokens, 40);
  const linked = await readAttempts();
  assert.deepEqual(linked.map(attempt => attempt.durationMs), [2000, 3000]);
  assert.deepEqual(linked.map(attempt => attempt.tokens), [null, 60]);
  assert.equal(linked[1].tokensConflict, true);
  assert.equal(linked[1].tokensAttributionUncertain, undefined);
  console.log("Statistics attribution IPC passed: the first measurement kept 60 tokens, attributed once to the later attempt.");
  if (usageAttributionOnly) return;
  cli(project, ["token-usage", active.id], {
    id: "active", sequence: 3, role: "reviewer", records: [{ ...reviewerReport, dailyTerminal: true }],
  });
  const previousManagerReport = tokens("fixture-large", 40, 25);
  cli(project, ["manager-usage"], { id: managerId, sequence: 1, records: [previousManagerReport] });

  const result = await readUsage();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data, cli(project, ["project-usage"]));
  assert.equal(result.data.total, 220);
  const unexpectedInput = await evaluate("window.taskboard.command('project-usage', undefined, { actor: 'user' })");
  assert.equal(unexpectedInput.ok, false, JSON.stringify(unexpectedInput));
  assert.equal(unexpectedInput.error.code, "INVALID_INPUT");
  await openStatistics();
  await waitFor(`${knownTotal}?.textContent === "220"`);
  await waitUntil(() => savedProjectUsage(project)?.total === 220, "background collection saved the baseline 220");

  const beforeBackgroundUpdate = applicationUsageRequests;
  const managerReport = tokens("fixture-large", 180, 140);
  cli(project, ["manager-usage"], { id: managerId, sequence: 2, records: [managerReport] });
  await waitFor(`${knownTotal}?.textContent === "360"`);
  await waitUntil(() => savedProjectUsage(project)?.total === 360,
    "background collection saved 360 without a request to the application statistics IPC");
  assert.equal(applicationUsageRequests, beforeBackgroundUpdate);
  console.log("Background collection saved 360 after the CLI update without requesting application statistics.");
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

  const png = usageRefreshOnly ? undefined : await capture(window);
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

  if (!usageRefreshOnly) {
    const openedDuplicate = nextWindow();
    await evaluate("window.taskboard.menuAction('new-window')");
    const duplicate = await openedDuplicate;
    await open(project, duplicate);
    assert.deepEqual(await readApplication(), snapshot);
    const duplicateClosed = new Promise(resolve => duplicate.once("closed", resolve));
    duplicate.close();
    await duplicateClosed;
    assert.deepEqual(await readApplication(), snapshot);
  }

  await openStatistics();
  await scope("application");
  await waitFor(`${title} === ${JSON.stringify(applicationTitle)} && ${knownTotal}?.textContent === "485"`);
  const projectRows = await evaluate(`Array.from(document.querySelectorAll("#statistics-by-project dt"),
    row => [row.title, row.nextElementSibling.textContent])`);
  assert.deepEqual(Object.fromEntries(projectRows), { [project]: "360", [second]: "125" });
  const applicationPng = usageRefreshOnly ? undefined : await capture(window);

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
    await selectTab(project);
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

  await selectTab(second);
  await openStatistics();
  await scope("application");
  await waitFor(`${title} === ${JSON.stringify(applicationTitle)}
    && ${status}?.textContent === "Учтённый расход" && ${knownTotal}?.textContent === "485"`);
  const restoredRows = await evaluate(`Array.from(document.querySelectorAll("#statistics-by-project dt"),
    row => [row.title, row.nextElementSibling.textContent])`);
  assert.deepEqual(Object.fromEntries(restoredRows), { [project]: "360", [second]: "125" });
  console.log("Reopened application statistics from the second tab after archive recovery: 485 (360 + 125).");
  if (usageRefreshOnly) return;
  const projectRow = `Array.from(document.querySelectorAll("#statistics-by-project dt"))
    .find(row => row.title === ${JSON.stringify(project)})`;
  renameSync(archivePath, unavailablePath);
  try {
    await waitFor(`(${projectRow})?.textContent.includes("Проект недоступен")
      && !${retry}.hidden && !${retry}.disabled`);
    const openFailure = (await readApplication()).projects.find(row => row.path === project);
    assert.equal(openFailure.open, true);
    assert.equal(openFailure.unavailable, true);
    const requestsBeforeRetry = usageRequests;
    await evaluate(`${retry}.click(); void 0`);
    await waitUntil(() => usageRequests > requestsBeforeRetry, "retry issued an application statistics request");
    await waitFor(`!${retry}.hidden && !${retry}.disabled`);
    await evaluate(`window.taskboard.closeTab(${JSON.stringify(project)})`);
    await waitFor(`(${projectRow})?.textContent.includes("Данные обновятся при открытии проекта.")
      && ${retry}.hidden && ${knownTotal}?.textContent === "485"`);
    const closedFailure = (await readApplication()).projects.find(row => row.path === project);
    assert.equal(closedFailure.open, false);
    assert.equal(closedFailure.unavailable, true);
    assert.equal(closedFailure.total, 360);
  } finally {
    renameSync(unavailablePath, archivePath);
  }
  const restoredButClosed = (await readApplication()).projects.find(row => row.path === project);
  assert.equal(restoredButClosed.open, false);
  assert.equal(restoredButClosed.unavailable, true);
  await closeSheet();
  await open(project);
  await openStatistics();
  await scope("application");
  await waitFor(`${status}?.textContent === "Учтённый расход" && ${knownTotal}?.textContent === "485"`);
  assert.equal(await evaluate(`(${projectRow}).textContent`), "statistics");
  assert.equal(await evaluate(`${retry}.hidden`), true);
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

  cli(project, ["token-usage", active.id], {
    id: "active", sequence: 4, role: "reviewer", records: [{ ...tokens("fixture-small", 90, 65), dailyTerminal: true }],
  });
  await waitUntil(() => savedProjectUsage(project)?.total === 390,
    "background collection saved a revision to an active card while statistics were closed");
  assert.equal(await evaluate("Boolean(document.getElementById('project-statistics'))"), false);
  await evaluate(`window.taskboard.closeTab(${JSON.stringify(project)})`);
  assert.equal(usageRequests, afterClose, "Collect a card change and close its tab without statistics IPC");
  const collected = await readApplication();
  assert.equal(collected.total, 515);
  assert.equal(collected.incomplete, false);
  assert.equal(collected.projects.find(row => row.path === project)?.open, false);
  assert.equal(collected.projects.find(row => row.path === project)?.total, 390);
  cli(project, ["manager-usage"], {
    id: managerId, sequence: 3, records: [previousManagerReport],
  });
  assert.equal(cli(project, ["project-usage"]).total, 250);
  assert.equal(readRecentBoards(app.getPath("appData"), app.getPath("userData")).includes(project), true);

  writeFileSync(join(artifacts, "statistics-ipc.png"), png);
  writeFileSync(join(artifacts, "statistics-application.png"), applicationPng);
  writeFileSync(join(scratch, "stats-retry.txt"), statsError);
  console.log("Statistics real preload/main/CLI check passed");
}

function prepareEviction() {
  renameSync(projectPath, projectPath + "-moved");
  const excluded = testBoard("old-excluded");
  cli(excluded, ["manager-usage"], {
    id: managerId, sequence: 1, records: [tokens("never-imported", 900, 600)],
  });
  const recent = [secondPath];
  for (let index = 0; index < 9; index++) {
    const filler = testBoard("recent-" + index);
    cli(filler, ["manager-usage"], {
      id: managerId, sequence: 1, records: [{
        ...tokens("fixture-large", 0, 0), cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0,
      }],
    });
    recent.push(filler);
  }
  writeFileSync(recentFile, JSON.stringify([...recent, excluded, projectPath]));
}

function report(statsError, png, applicationPng) {
  const sha256 = contents => createHash("sha256").update(contents).digest("hex");
  const git = args => execFileSync("git", args, {
    cwd: fileURLToPath(root), encoding: "utf8", windowsHide: true,
  }).trim();
  const head = git(["rev-parse", "HEAD"]);
  const tree = git(["rev-parse", "HEAD^{tree}"]);
  const status = git(["status", "--porcelain"]);
  if (verifySource) assert.equal(status, "", "The verification clone should be clean");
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
    "src/desktop/token-usage-queue.ts",
    "src/desktop/locales/en.json",
    "src/desktop/locales/ru.json",
    "src/cli/main.ts",
    "src/cli/manager-usage.ts",
    "src/cli/project-usage.ts",
    "src/cli/token-usage.ts",
    "docs/explanation/architecture.md",
    "docs/reference/board.md",
    ...git(["diff", "--name-only", "HEAD"]).split(/\r?\n/).filter(Boolean),
    ...git(["ls-files", "--others", "--exclude-standard", "--", "src", "scripts", "tests"]).split(/\r?\n/).filter(Boolean),
  ])].filter(path => existsSync(new URL(path, root))).sort();
  const manifest = files.map(path => {
    const blob = git(["hash-object", "--path=" + path, "--", path]);
    if (verifySource) assert.equal(blob, git(["rev-parse", "--verify", "HEAD:" + path]), path);
    return "- " + path + " — Git blob " + blob;
  });
  return [
    "# Проверка статистики в Electron",
    "",
    `Среда: ${process.platform} ${release()} ${process.arch}, Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, Node.js ${node} (в Electron ${process.versions.node}).`,
    "Git HEAD " + head + ", дерево " + tree + ".",
    verifySource
      ? "Клон чист после проверки. Для каждого файла результат git hash-object --path совпал с HEAD:path с учётом атрибутов Git."
      : "Идентификаторы blob рассчитаны по файлам рабочей копии с учётом атрибутов Git.",
    "",
    ...manifest,
    "",
    "## Результат",
    "",
    "- Меню шестерёнки открывает статистику активного проекта. В интерфейсе и в CLI итог совпал с суммой исходных отчётов.",
    "- Обновление старого пакета добавило конфликтующий замер. IPC project-usage сохранил 60 токенов первого замера и показал конфликт. IPC metrics вывел обе длительности и переместил 60 токенов к поздней попытке после получения подтверждённого времени из другого отчёта.",
    "- Архивная карточка, исполнитель, модель fixture-large: 120. Активная карточка, ревьюер, модель fixture-small: 60. Менеджер, модель fixture-large: 180. Итого 360. По моделям: fixture-large — 300, fixture-small — 60.",
    "- После обновления отчёта менеджера с 40 до 180 открытая статистика сама изменила итог с 220 до 360. Итог 360 также появился в профиле без запроса общей сводки. Старый отчёт не прибавился повторно.",
    `- Временно переместили файл архива внутри изолированной доски. Статистика показала «${statsError}». Вернули файл и нажали «Повторить». Итог снова 360, кнопка скрылась.`,
    "- Комментарий отправлен через preload с переданным actor: agent. CLI прочитал из истории actor: user.",
    "- Явный непустой объект для project-usage вернул INVALID_INPUT. Вызов без объекта и ID вернул данные.",
    "- Общая сводка пустого профиля показала «Нет данных о токенах». Кнопка статистики текущего проекта была недоступна, список проектов был пуст.",
    "- Вторая доска включала 75 токенов закрытой карточки и 50 токенов менеджера. Общий итог 485 (360 + 125), по моделям 350 и 135, по ролям 230 / 120 / 60 / 75. В расходе уже учтены 100 токенов чтения из кэша и 50 токенов рассуждения.",
    "- При открытии того же проекта во втором окне и после его закрытия строки проектов, модели, роли и итог остались прежними.",
    "- При временной потере файла архива открытого проекта сводка пометила проект как недоступный и сохранила 485 токенов двух проектов. После возврата файла признак неполного учёта исчез.",
    "- Для недоступного открытого проекта кнопка «Повторить» отправила запрос. После закрытия вкладки кнопка исчезла, рядом с проектом появилось «Данные обновятся при открытии проекта.». Возврат файла сам по себе сводку не обновил. Повторное открытие проекта сняло отметку.",
    "- В трёх циклах ответ статистики проекта задержали до переключения области, вкладки или закрытия окна статистики. Заголовок и итог сохранились для актуальной области и вкладки. Закрытие удалило содержимое и остановило опрос обеих областей.",
    "- При закрытой панели обновили отчёт существующей карточки с 60 до 90 токенов. В профиле итог проекта вырос до 390 без запросов статистики. После закрытия вкладки общая сводка показала 515 (390 + 125).",
    "- Закрытая доска оставалась в недавних. Отчёт менеджера в её источнике изменили со 180 до 40. После перезапуска CLI показал 250 для доски, сводка сохранила собранные 390 и общий итог 515.",
    "- После перемещения закрытой доски, исключения её пути из 10 недавних и второго перезапуска сумма осталась 515. Доступный одиннадцатый проект с 900 токенами никогда не открывался и не попал в сводку. Признак неполноты отсутствовал.",
    `- Оба снимка 1440×900. [Статистика проекта](statistics-ipc.png), ${png.length} байт, SHA-256 \`${sha256(png)}\`. [Сводка по всем проектам](statistics-application.png), ${applicationPng.length} байт, SHA-256 \`${sha256(applicationPng)}\`.`,
    "",
    "## Воспроизведение",
    "",
    "В чистом клоне с зависимостями запустить:",
    "",
    "\`\`\`powershell",
    "node scripts/check-statistics-ipc.mjs --verify-source --artifacts .tasks/qa",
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
