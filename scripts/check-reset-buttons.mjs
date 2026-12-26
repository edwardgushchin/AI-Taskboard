import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { arch, platform, release } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts, keepArtifacts } = await electronCheck(import.meta.url, "reset-buttons", 90_000);
const require = createRequire(import.meta.url);
const { app, BrowserWindow, dialog } = require("electron");
const { transformSync } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const profile = join(scratch, "profile");
const first = join(scratch, "first");
const second = join(scratch, "second");
const account = "a".repeat(64);
const confirmations = [];
const redemptions = [];
const results = [];
const expirations = [Date.now() + 7 * 86_400_000, null];
let nextConfirmation;
let credits = 2;
let supported = true;

globalThis.resetButtonsFixture = {
  read() {
    return Promise.resolve({
      provider: "Codex",
      plan: "plus",
      state: "ready",
      observedAt: Date.now(),
      windows: [{ name: "Codex", remaining: 72, durationMins: 10080, resetsAt: Date.now() + 86_400_000 }],
      availableResetCount: credits,
      resetCreditExpirations: expirations,
      resetAccount: supported ? account : undefined,
    });
  },
  async redeem(profilePath, identity, requestId) {
    redemptions.push({ profilePath, identity, requestId });
    credits--;
    return "reset";
  },
};

for (const directory of [profile, first, second]) mkdirSync(directory);
writeFileSync(join(profile, "appearance.json"), JSON.stringify({ language: "ru" }));
app.setPath("userData", profile);
app.setPath("appData", scratch);
app.disableHardwareAcceleration();
app.requestSingleInstanceLock = () => true;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [second] });
dialog.showMessageBox = async (_window, options) => {
  assert.ok(nextConfirmation, 'Неожиданный диалог: ' + options.message);
  confirmations.push(options);
  return nextConfirmation.promise;
};
app.on("web-contents-created", (_event, contents) => {
  contents.setBackgroundThrottling(false);
  contents.on("console-message", details => {
    if (details.level === "error") console.error(details.message);
  });
});
process.argv.push("--project", first);
process.env.GIT_CEILING_DIRECTORIES = scratch;

function cli(project, args, input) {
  const response = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE, [
    "--disable-warning=ExperimentalWarning", join(root, "src/cli/main.ts"), "--project", project, "--json",
    ...args, "--stdin",
  ], { cwd: project, encoding: "utf8", windowsHide: true, input: JSON.stringify(input) }));
  assert.equal(response.ok, true, JSON.stringify(response));
}

async function until(description, predicate) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await delay(50);
  }
  throw new Error("Сценарий не завершился: " + description);
}

function pass(description) {
  results.push(description);
  console.log("PASS " + description);
}

async function run() {
  cli(first, ["init"], { git: true });
  cli(second, ["init"], { git: true });
  cli(first, ["settings"], { name: "Доска с лимитом", autoMode: false, codexDailyTokens: 500 });
  cli(second, ["settings"], { name: "Доска без лимита", autoMode: false });

  // Keep the real confirmation handler and replace only its provider I/O.
  const mainUrl = new URL("../src/desktop/main.ts", import.meta.url);
  let source = readFileSync(mainUrl, "utf8");
  for (const [before, after] of [
    ['cachedProviderLimits("Codex", readCodexLimits)', 'cachedProviderLimits("Codex", globalThis.resetButtonsFixture.read)'],
    ['consumeCodexReset(app.getPath("userData"), expected, randomUUID())',
      'globalThis.resetButtonsFixture.redeem(app.getPath("userData"), expected, randomUUID())'],
    ['return await withAccountServer(client, rpc => discoverBudgetBoards(now,',
      'return await (async (_client, _discover) => true)(client, rpc => discoverBudgetBoards(now,'],
  ]) {
    assert.ok(source.includes(before), "Не найдена точка подключения стенда: " + before);
    source = source.replace(before, after);
  }
  source = source.replace('"markdown-it"', JSON.stringify(import.meta.resolve("markdown-it")))
    .replaceAll("import.meta.url", JSON.stringify(mainUrl.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, mainUrl).href))
    + "\nglobalThis.resetButtonsApp = { usageForBoard, budgetUpdated, resetProviderLimits };\n";
  const entry = join(scratch, "main-under-test.mjs");
  writeFileSync(entry, transformSync(source, { loader: "ts", format: "esm" }).code);
  require(entry);

  const window = await until("первая доска открылась", async () => {
    const [candidate] = BrowserWindow.getAllWindows();
    if (candidate && !candidate.webContents.isLoading() && await candidate.webContents.executeJavaScript(
      "Boolean(window.taskboard && typeof frame !== 'undefined' && frame.board)",
    )) return candidate;
  });
  const page = window.webContents;
  const evaluate = code => page.executeJavaScript(code);
  const frame = () => evaluate("taskboard.bootstrap()");
  const panel = expression => evaluate(`(() => {
    const popup = document.querySelector("#provider-limits");
    const find = selector => popup.querySelector(selector);
    return (${expression});
  })()`);
  async function showPanel() {
    if (!await panel('popup.matches(":popover-open")')) {
      await evaluate('document.getElementById("status-limits").click()');
    }
    await until("панель открылась", () => panel('popup.matches(":popover-open") && !!find(".limits-reset-count")'));
  }
  const debug = page.debugger;
  debug.attach("1.3");
  const viewport = (width, height) => debug.sendCommand("Emulation.setDeviceMetricsOverride", {
    width, height, deviceScaleFactor: 1, mobile: false,
  });

  async function checkLayout(width) {
    await viewport(width, 900);
    await delay(150);
    assert.equal(await evaluate("innerWidth"), width);
    assert.equal(await panel(`(() => {
      const row = find(".limits-reset-count");
      const [label, reset] = [...row.children].map(element => element.getBoundingClientRect());
      const list = find(".limits-reset-credits");
      const dates = [...list.children].map(element => element.getBoundingClientRect());
      const line = row.getBoundingClientRect();
      const bounds = popup.getBoundingClientRect();
      return reset.left >= label.right + 7 && label.top < reset.bottom && label.bottom > reset.top
        && Math.abs(reset.right - line.right) <= 1 && dates.length === 2
        && dates.every(date => date.top >= line.bottom && date.height > 0 && date.right <= bounds.right)
        && list.textContent.includes("Срок действия не указан") && popup.scrollWidth === popup.clientWidth;
    })()`), true, "Сброс справа от счётчика, сроки ниже, горизонтальной прокрутки нет");
    pass(width + "×900: сброс аккаунта справа, сроки ниже, панель без горизонтальной прокрутки.");
  }

  async function capture(name) {
    await evaluate("document.fonts.ready.then(() => true)");
    await delay(180);
    const { data } = await debug.sendCommand("Page.captureScreenshot", { format: "png", fromSurface: true });
    const png = Buffer.from(data, "base64");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1440, 900]);
    assert.ok(png.length > 10_000 && png.length <= 4 * 1024 * 1024);
    writeFileSync(join(artifacts, name), png);
  }

  async function key(name, windowsVirtualKeyCode) {
    const event = { key: name, code: name, windowsVirtualKeyCode };
    const text = name === "Enter" ? "\r" : undefined;
    await debug.sendCommand("Input.dispatchKeyEvent", { ...event, type: "keyDown", text });
    await debug.sendCommand("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
  }
  async function checkFocus(selector, accessibleName) {
    await key("Tab", 9);
    while (await panel('document.activeElement.matches(".limits-quota-plan input")')) {
      await key("Tab", 9);
    }
    const focused = await panel('find("' + selector + '") === document.activeElement && document.activeElement.matches(":focus-visible")');
    assert.equal(focused, true, accessibleName);
    const { nodes } = await debug.sendCommand("Accessibility.getFullAXTree");
    assert.ok(nodes.some(node => node.role?.value === "button" && node.name?.value === accessibleName
      && node.properties?.some(property => property.name === "focused" && property.value.value)), accessibleName);
  }

  for (const invalid of ["1e3", "1000x"]) {
    const reply = await evaluate(`taskboard.codexBudget(${JSON.stringify(invalid)})`);
    assert.equal(reply.error?.code, "INVALID_INPUT");
  }
  assert.deepEqual(await evaluate("taskboard.codexBudget()"), { ok: true, data: null });
  assert.deepEqual(await evaluate('taskboard.codexBudget("1000")'), { ok: true, data: 1000 });
  await showPanel();
  await until("общий лимит отображается", () => panel('!!find("[data-common-budget]")'));
  await checkLayout(1440);
  await evaluate('document.getElementById("provider-limits").focus()');
  await checkFocus(".limits-account-reset", "Сбросить лимиты Codex");
  await checkFocus(".limits-common-reset", "Сбросить общий суточный расход Codex");
  await checkFocus(".limits-board-reset", "Сбросить суточный расход Codex этой доски");
  pass("Tab различает кнопки по реальным доступным именам и показывает фокус.");
  await capture("board-limit-present.png");

  const benchmark = await frame();
  const { usageForBoard, budgetUpdated, resetProviderLimits } = globalThis.resetButtonsApp;
  usageForBoard(first).observe({ threadId: "test-thread", turnId: "test-turn", tokens: 123, observedAt: Date.now() });
  budgetUpdated(first);
  await until("остаток текущей доски уменьшился до 377", () => panel('find("[data-board-budget] meter")?.value === 377'));
  const commonRemaining = await until("общий остаток учёл 123 токена", async () => {
    const remaining = (await frame()).commonBudget?.remaining;
    return remaining === 877 && remaining;
  });
  assert.equal(await panel('document.activeElement === find(".limits-board-reset")'), true, "Фокус на сбросе доски после обновления остатка");
  await key("Enter", 13);
  await until("сброс вернул 500 токенов доске", () => panel('find("[data-board-budget] meter")?.value === 500'));
  assert.equal((await frame()).commonBudget.remaining, commonRemaining);
  assert.equal(confirmations.length, 0);
  pass("Enter на кнопке доски сбрасывает её расход через IPC, общий остаток сохраняется.");

  await evaluate('taskboard.menuAction("open-project")');
  await until("вторая доска открылась", async () => (await frame()).board?.settings.name === "Доска без лимита");
  await showPanel();
  assert.equal(await panel('!!find("[data-common-budget]") && !find("[data-board-budget], .limits-board-reset")'), true);
  await evaluate('document.getElementById("provider-limits").focus()');
  await checkFocus(".limits-account-reset", "Сбросить лимиты Codex");
  await capture("board-limit-absent.png");
  pass("На второй доске общий лимит и сброс аккаунта видны, сброс доски отсутствует.");

  await evaluate("taskboard.selectTab(" + JSON.stringify(benchmark.project) + ")");
  await until("первая доска выбрана", async () => (await frame()).project === benchmark.project);
  await showPanel();
  await until("кнопка сброса снова появилась", () => panel('!!find(".limits-board-reset")'));
  // Exercise layout before changing the limit, with both actions visible.
  await checkLayout(340);
  cli(first, ["settings"], { codexDailyTokens: null });
  await until("отключение лимита убрало кнопку в открытой панели", () => panel(
    'popup.matches(":popover-open") && !!find("[data-common-budget]") && !find("[data-board-budget], .limits-board-reset")',
  ));
  assert.equal((await frame()).board.settings.codexDailyTokens, undefined);
  pass("На первой доске отключение локального лимита убирает кнопку в открытой панели.");

  await viewport(1440, 900);
  await evaluate('document.getElementById("provider-limits").focus()');
  await checkFocus(".limits-account-reset", "Сбросить лимиты Codex");
  const actionPending = pending => panel(`find(".limits-account-reset")?.getAttribute("aria-disabled") === "${pending}"`);
  nextConfirmation = Promise.withResolvers();
  await key("Enter", 13);
  await until("ожидание ответа для отмены", async () => confirmations.length === 1 && await actionPending(true));
  assert.equal(confirmations[0].message, "Сбросить лимиты Codex");
  assert.equal(confirmations[0].defaultId, 0);
  assert.equal(confirmations[0].cancelId, 0);
  assert.equal(confirmations[0].buttons[1], "Потратить один сброс");
  assert.equal(redemptions.length, 0);
  assert.equal(credits, 2);
  nextConfirmation.resolve({ response: 0 });
  await until("отмена разблокировала действие", () => actionPending(false));
  assert.equal(redemptions.length, 0);
  assert.equal(credits, 2);
  assert.equal(await panel('document.activeElement === find(".limits-account-reset")'), true);
  nextConfirmation = Promise.withResolvers();
  await key("Enter", 13);
  await until("ожидание ответа для подтверждения", async () => confirmations.length === 2 && await actionPending(true));
  assert.equal(redemptions.length, 0);
  nextConfirmation.resolve({ response: 1 });
  await until("разрешённый сброс обновил счётчик и статус", () => panel(
    'find(".limits-reset-count > span")?.textContent === "Доступно сбросов: 1"'
    + ' && popup.textContent.includes("Лимиты Codex сброшены.")',
  ));
  assert.equal(confirmations.length, 2);
  assert.deepEqual(redemptions.map(({ profilePath, identity }) => [profilePath, identity]), [[profile, account]]);
  pass("Подтверждение Codex по умолчанию отменяется. Подтверждение тратит один сброс и обновляет статус и счётчик.");

  supported = false;
  resetProviderLimits();
  await until("счётчик есть, поддерживаемого действия нет", () => panel(
    'find(".limits-reset-count > span")?.textContent === "Доступно сбросов: 1" && !find(".limits-account-reset")',
  ));
  supported = true;
  credits = 0;
  resetProviderLimits();
  await until("нулевой остаток скрывает кнопку", () => panel(
    'find(".limits-reset-count > span")?.textContent === "Доступно сбросов: 0" && !find(".limits-account-reset")',
  ));
  pass("Без поддержки операции и при нулевом остатке кнопка аккаунта отсутствует.");

  assert.deepEqual(await evaluate('taskboard.codexBudget("")'), { ok: true, data: null });
  credits = 2;
  resetProviderLimits();
  await until("исходные лимиты восстановлены", () => panel('!find("[data-common-budget], [data-board-budget], .limits-board-reset")'));
  await until("исходный остаток сбросов восстановлен", () => panel(
    'find(".limits-reset-count > span")?.textContent === "Доступно сбросов: 2" && !!find(".limits-account-reset")',
  ));
  pass("Общий лимит принял 1000 после отклонения 1e3 и 1000x. Пустое поле отключило общий лимит.");
}

function writeReport() {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  const files = [
    "scripts/check-reset-buttons.mjs", "scripts/electron-check.mjs", "src/desktop/main.ts",
    "src/desktop/preload.cjs", "src/desktop/renderer.js", "src/desktop/provider-limits.js",
    "src/desktop/provider-limits.ts", "src/desktop/styles.css", "src/desktop/index.html",
    "src/desktop/locales/en.json", "src/desktop/locales/ru.json", "src/desktop/themes.css",
    "src/desktop/localization.cjs", "docs/reference/board.md", "docs/explanation/architecture.md",
  ];
  const os = platform() + " " + release() + " " + arch();
  const report = [
    "Кнопки сброса в панели «Лимиты»",
    "Windows: " + os + ", Electron " + process.versions.electron + ", Chromium " + process.versions.chrome,
    "Linux и macOS: запуск не проводился. Изменение касается общего renderer и CSS.",
    "Команда: node scripts/check-reset-buttons.mjs --artifacts .tasks/qa/reset-buttons",
    "Реальные renderer, preload, IPC, переключение вкладок и сохранение настроек. Ответы Codex и выбор ответа нативного диалога подставлены в стенде.",
    "Проверенный HEAD: " + git("rev-parse", "HEAD"),
    "SHA-256 байтов Windows checkout | Git blob после фильтров checkout | путь:",
    ...files.map(path => {
      const sha = createHash("sha256").update(readFileSync(join(root, path))).digest("hex");
      return sha + " | " + git("hash-object", "--path=" + path, path) + " | " + path;
    }),
    "",
    ...results.map(result => "PASS " + result),
  ].join("\n");
  writeFileSync(join(artifacts, "reset-buttons-report.txt"), report + "\n");
  if (keepArtifacts) console.log("Отчёт и PNG сохранены в " + artifacts);
}

run().then(() => {
  writeReport();
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
