// Run with Node.js. Use --artifacts <directory> to retain screenshots and a report.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { electronCheck, localizationFixture } from "./electron-check.mjs";

const { scratch, artifacts } = await electronCheck(import.meta.url, "provider-limits", 60_000);
const { app, BrowserWindow, nativeTheme } = await import("electron");
const profile = join(scratch, "profile");
mkdirSync(profile);
app.setPath("userData", profile);
app.disableHardwareAcceleration();
const read = name => readFileSync(new URL("../src/desktop/" + name, import.meta.url), "utf8");
const results = [];
const weeklyOnly = process.argv.includes("--weekly") || process.argv.includes("--forecast");
const retryOnly = process.argv.includes("--retry");

function installFixtureClock() {
  let now = Date.UTC(2026, 11, 4, 18, 30);
  let nextId = 0;
  const timers = new Map();
  function schedule(callback, delay, interval = false) {
    const id = ++nextId;
    timers.set(id, { at: now + delay, callback, interval: interval ? delay : 0 });
    return id;
  }
  Date.now = () => now;
  window.setTimeout = (callback, delay) => schedule(callback, delay);
  window.setInterval = (callback, delay) => schedule(callback, delay, true);
  window.clearTimeout = window.clearInterval = id => timers.delete(id);
  return {
    poll() {
      const refresh = [...timers.values()].find(timer => timer.interval === 60_000);
      refresh.callback();
    },
    advance(milliseconds) {
      const end = now + milliseconds;
      for (;;) {
        const next = [...timers].sort(([, left], [, right]) => left.at - right.at)[0];
        if (!next || next[1].at > end) break;
        const [id, timer] = next;
        now = timer.at;
        if (timer.interval) {
          timer.at += timer.interval;
        } else {
          timers.delete(id);
        }
        timer.callback();
      }
      now = end;
    },
    get timeouts() {
      return [...timers.values()].filter(timer => !timer.interval).length;
    },
    get intervals() {
      return [...timers.values()].filter(timer => timer.interval).length;
    },
  };
}

function sourceHashes(revision, root) {
  const locales = ["de", "en", "es", "fr", "it", "ja", "nl", "pl", "pt", "ru"];
  return [
    "src/desktop/index.html",
    "src/desktop/themes.css",
    "src/desktop/styles.css",
    "src/desktop/provider-limits.js",
    "src/desktop/provider-limits.ts",
    "src/desktop/main.ts",
    "src/desktop/preload.cjs",
    "src/desktop/localization.cjs",
    ...locales.map(locale => `src/desktop/locales/${locale}.json`),
    "src/desktop/vendor/codicons/codicon.css",
    "src/desktop/vendor/codicons/codicon.ttf",
    "scripts/check-provider-limits.mjs",
    "scripts/electron-check.mjs",
  ].map(path => {
    const bytes = readFileSync(new URL("../" + path, import.meta.url));
    const rawHash = createHash("sha256").update(bytes).digest("hex");
    if (!revision) return `${rawHash}  ${path}`;
    const blob = execFileSync("git", ["cat-file", "blob", revision + ":" + path], { cwd: root, windowsHide: true });
    const blobHash = createHash("sha256").update(blob).digest("hex");
    const matches = bytes.equals(blob) || (path.endsWith(".ttf") ? false :
      bytes.equals(Buffer.from(blob.toString("utf8").replaceAll("\n", "\r\n"))));
    return `${rawHash}  ${blobHash}  ${matches ? "match" : "checkout differs"}  ${path}`;
  });
}

async function checkRetry({ win, evaluate, settle, check }) {
  win.setContentSize(1280, 800);
  nativeTheme.themeSource = "dark";
  await evaluate(`
    window.codex = {
      provider: "Codex", state: "ready", observedAt: Date.now(),
      windows: [{ name: "Codex", remaining: 66, durationMins: 10080, resetsAt: Date.now() + 172800000 }],
    };
    window.failed = { provider: "Kimi", state: "error", windows: [] };
    window.waiting = { enabled: true, reason: "waiting" };
    window.kimiSection = () => query("#limits-quota-plan-switch-kimi").closest("section");
    window.fixture = [codex, failed];
    renderProviderLimits(undefined, undefined, undefined, undefined, waiting, waiting);
    refreshFixture(true);
    button.click();
  `);
  await settle();
  const capture = async filename => {
    await evaluate("document.fonts.ready.then(() => true)");
    await settle();
    const area = await evaluate(`(() => {
      const { left, top, right, bottom } = popup.getBoundingClientRect();
      const x = Math.floor(left);
      const y = Math.floor(top);
      return { x, y, width: Math.ceil(right) - x, height: Math.ceil(bottom) - y };
    })()`);
    assert.ok(area.x >= 0 && area.y >= 0 && area.x + area.width <= 1280 && area.y + area.height <= 800);
    writeFileSync(join(artifacts, filename), (await win.webContents.capturePage(area)).toPNG());
  };
  const checkFailure = phase => check(`(() => {
    const kimi = kimiSection();
    const toggle = kimi.querySelector("input");
    const header = kimi.querySelector(".limits-header");
    const gap = kimi.querySelector(".limits-quota-plan").getBoundingClientRect().top -
      header.getBoundingClientRect().bottom;
    return toggle.checked && !toggle.disabled && toggle.getAttribute("aria-disabled") !== "true" &&
      gap === parseFloat(getComputedStyle(header).marginBottom) &&
      kimi.children.length === 2 && !kimi.querySelector(".limits-window, meter") &&
      !kimi.textContent.includes("Ошибка чтения лимитов");
  })()`, phase + ": Kimi retains the switch without a placeholder, error row or unconfirmed balance");
  const retry = async remaining => {
    await evaluate(`
      window.beforeRetry = reads;
      window.fixture = [codex, {
        provider: "Kimi", state: "ready", observedAt: Date.now(),
        windows: [{ name: "limit5h", remaining: ${remaining}, durationMins: 300, resetsAt: Date.now() + 3600000 }],
      }];
      clock.advance(15000);
      renderProviderLimits(undefined, undefined, undefined, undefined, waiting,
        { enabled: true, allowance: 10, remaining: 8, observedAt: Date.now() });
    `);
    await check(`reads === beforeRetry + 1 && kimiSection().querySelector(".limits-window meter")?.value === ${remaining}`,
      `Kimi automatic retry after 15 seconds shows ${remaining}%`);
  };
  await checkFailure("First failure");
  await capture("kimi-limits-retry.png");
  await retry(75);
  await evaluate(`
    window.fixture = [codex, failed];
    clock.poll();
    renderProviderLimits(undefined, undefined, undefined, undefined, waiting, waiting);
  `);
  await checkFailure("Failure after success");
  await retry(43);
  await evaluate(`
    window.ipcMode = "pending";
    clock.advance(30000);
  `);
  await check(`innerWidth === 1280 && innerHeight === 800 && popup.matches(":popover-open") &&
    typeof completeRead === "function" && query("#limits-quota-plan-switch").checked &&
    query("#limits-quota-plan-switch").closest(".limits-quota-plan").children.length === 1 &&
    query(".limits-weekly meter").value === 66 && query(".limits-weekly .limits-reset").textContent.includes("(")`,
    "Pending read: Codex switch, 66% weekly balance and reset date without a waiting row");
  await capture("quota-wait-limits.png");
  await evaluate(`
    const updated = { ...codex, observedAt: Date.now(), windows: [{ ...codex.windows[0], remaining: 58 }] };
    completeRead([updated, fixture[1]]);
  `);
  await check('query(".limits-weekly meter").value === 58', "Delayed response updates the Codex balance");
}

async function checkWeekly({ win, evaluate, settle, check, key }) {
  const page = win.webContents;
  const hour = 3_600_000;
  const start = await evaluate("Date.now()");
  const example = { name: "Codex", durationMins: 10080, remaining: 66, resetsAt: start + 139.5 * hour };
  const budget = { remaining: 1_290_000, limit: 19_000_000, resetsAt: start + 18 * hour };
  const errorSnapshot = [{ provider: "Codex", state: "error", windows: [] }];
  const geometryByTheme = new Map();
  let externalRequests = 0;
  page.session.webRequest.onBeforeRequest({ urls: ["https://*/*", "http://*/*"] }, (_details, reply) => {
    externalRequests++;
    reply({ cancel: true });
  });
  page.debugger.attach();
  await page.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  win.setContentSize(420, 900);
  nativeTheme.themeSource = "dark";

  const snapshot = (window, observedAt) => [{
    provider: "Codex",
    plan: "pro",
    state: "ready",
    observedAt,
    availableResetCount: 0,
    windows: [window],
  }];
  const response = async data => evaluate(`window.fixture = ${JSON.stringify(data)}; void 0;`);
  const providerUpdate = async (window, observedAt = undefined) => {
    await response(snapshot(window, observedAt ?? await evaluate("Date.now()")));
    await evaluate("clock.poll(); void 0;");
  };
  const advance = async milliseconds => evaluate(`clock.advance(${milliseconds}); void 0;`);
  const verifyText = async (text, description, selector = ".limits-weekly") => {
    await check(`query(${JSON.stringify(selector)})?.textContent?.replace(/\\s+/g, " ").replace(/(\\d) +%/g, "$1%").toLowerCase().includes(${
      JSON.stringify(text.toLowerCase())}) === true`, description);
  };
  const verifyResetDate = async (resetsAt, message) => {
    await check(`(() => {
      const date = new Intl.DateTimeFormat("ru", {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
      });
      const rows = popup.querySelectorAll(".limits-weekly .limits-reset");
      return rows.length === 1 && rows[0].textContent.startsWith("Сброс через ") &&
        rows[0].textContent.endsWith("(" + date.format(${resetsAt}) + ")");
    })()`, message);
  };
  const capture = async (theme, filename) => {
    await evaluate("document.fonts.ready.then(() => true)");
    const geometry = await evaluate(`(() => {
      const rect = popup.getBoundingClientRect();
      return {
        left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
        width: rect.width, height: rect.height, viewport: innerWidth,
        scrollWidth: popup.scrollWidth, clientWidth: popup.clientWidth,
        scrollHeight: popup.scrollHeight, clientHeight: popup.clientHeight,
      };
    })()`);
    assert.ok(geometry.width >= 390 && geometry.width <= 420, `${theme}: ${JSON.stringify(geometry)}`);
    assert.equal(geometry.viewport, 420);
    assert.equal(geometry.scrollWidth, geometry.clientWidth);
    assert.equal(geometry.scrollHeight, geometry.clientHeight);
    assert.ok(geometry.left >= 0 && geometry.top >= 0 && geometry.right <= 420 && geometry.bottom <= 900);
    await check(`matchMedia("(prefers-color-scheme: ${theme})").matches`, `${theme}: native palette`);
    const y = Math.max(0, Math.floor(geometry.top) - 8);
    const height = Math.min(900 - y, Math.ceil(geometry.bottom) - y + 8);
    const screenshot = await page.capturePage({ x: 0, y, width: 420, height });
    assert.ok(!screenshot.isEmpty());
    writeFileSync(join(artifacts, filename), screenshot.toPNG());
    geometryByTheme.set(theme, `${geometry.width} × ${geometry.height} CSS px, complete crop 420 × ${height} px.`);
  };

  await providerUpdate(example);
  await evaluate(`renderProviderLimits(undefined, undefined, ${JSON.stringify(budget)}); button.focus();`);
  await key("Enter", "Enter", 13, "\r");
  await check(`popup.matches(":popover-open") && document.activeElement === popup &&
    button.getAttribute("aria-expanded") === "true"`, "Enter opens the popover and moves focus inside");
  await verifyText("66%", "Weekly remainder is 66%");
  await check(`query(".limits-weekly meter").value === 66 && query(".limits-weekly meter").max === 100 &&
    popup.querySelectorAll(".limits-weekly meter").length === 1 && !query(".limits-weekly details, .limits-forecast")`,
    "Weekly quota shows one remaining-balance bar");
  await check('Boolean(query(".limits-quota-plan input[role=switch]"))', "The quota distribution switch remains visible");
  await verifyResetDate(example.resetsAt, "Reset date represents the snapshot deadline");
  await check(`(() => {
    const daily = query("[data-common-budget]");
    const meter = daily?.querySelector("meter");
    return daily && !query(".limits-weekly").contains(daily) && meter?.value === 1290000 && meter?.max === 19000000 &&
      daily.textContent.includes("токенов") && daily.textContent.includes("18 ч");
  })()`, "Application daily token budget retains its own meter, remainder and countdown");
  await capture("dark", "limits-weekly-dark.png");
  nativeTheme.themeSource = "light";
  await settle();
  await capture("light", "limits-weekly-light.png");

  const readsBeforeLocal = await evaluate("reads");
  await evaluate('window.ipcMode = "pending"; void 0;');
  await advance(59_999);
  await check(`!query(".limits-weekly meter").title &&
    reads === ${readsBeforeLocal}`, "A local tick keeps the current weekly data and issues no requests");
  await advance(1);
  await check('query(".limits-weekly meter").title === taskboardLocalization.text("limits.stale")',
    "The weekly meter marks a stale snapshot in its tooltip while a refresh is pending");
  await check(`reads === ${readsBeforeLocal + 1} && typeof completeRead === "function"`, "Only the periodic read is in flight");
  await evaluate(`window.ipcMode = ""; completeRead(${JSON.stringify(errorSnapshot)}); void 0;`);
  await check('popup.textContent.includes("Ошибка чтения лимитов")', "A provider read failure is visible");
  await providerUpdate(example);
  await verifyText("66%", "A fresh read restores the weekly quota");

  const now = await evaluate("Date.now()");
  const { name, durationMins, resetsAt } = example;
  await response([{
    provider: "Codex", state: "unknown", observedAt: now, incomplete: true, windows: [],
    weeklyWithoutBalance: [{ name, durationMins, resetsAt }],
  }]);
  await evaluate("clock.poll(); void 0;");
  await verifyResetDate(resetsAt, "Partial weekly data retains the reset date");
  await check('!query(".limits-weekly meter") && query(".limits-weekly .limits-row").children.length === 1',
    "Missing usage is not converted to a number or a progress meter");
  await providerUpdate({ ...example, remaining: 0 });
  await check('query(".limits-weekly").textContent.includes(taskboardLocalization.text("limits.exhausted"))',
    "Weekly exhaustion remains visible");

  const expiredWindow = { ...example, remaining: 2, resetsAt: now + 1_000 };
  await providerUpdate(expiredWindow);
  await verifyText("2%", "Old window is valid immediately before its reset");
  const beforeReset = await evaluate("reads");
  await advance(1_000);
  await check('query(".limits-weekly .limits-row").children.length === 1', "At reset the expired weekly balance disappears");
  await verifyText("подтвержден", "At reset the panel waits for a confirmed new window");
  await check(`reads === ${beforeReset}`, "The local reset boundary does not initiate an IPC read");
  await providerUpdate(expiredWindow, now);
  await verifyText("подтвержден", "A late response cannot restore the expired balance");
  await response(errorSnapshot);
  await evaluate("refreshFixture(false); void 0;");
  await verifyText("подтвержден", "A quota notification followed by an error preserves waiting for the reset");
  const nextWindow = { ...example, remaining: 80, resetsAt: now + 6 * 24 * hour };
  await providerUpdate(nextWindow, now);
  await verifyText("подтвержден", "A replacement deadline observed before the reset is still unconfirmed");
  await providerUpdate({ ...nextWindow, startsAt: null });
  await verifyText("подтвержден", "A replacement with an invalid startsAt keeps waiting");
  await providerUpdate({ ...nextWindow, remaining: undefined });
  await verifyText("подтвержден", "A replacement without a balance keeps waiting");
  await providerUpdate(nextWindow);
  await verifyText("80%", "First confirmed snapshot of the new window replaces previous quota");
  await verifyResetDate(nextWindow.resetsAt, "The new window renders its own reset date");

  const readsBeforeCycles = await evaluate("reads");
  await evaluate("window.detachedWindows = [];");
  for (let cycle = 1; cycle <= 3; cycle++) {
    await evaluate('detachedWindows.push(new WeakRef(query(".limits-weekly")));');
    await key("Escape", "Escape", 27);
    await check('!popup.matches(":popover-open") && document.activeElement === button && clock.timeouts === 0',
      `Cycle ${cycle}: close releases the deadline timer and returns focus`);
    await key(" ", "Space", 32, " ");
    await check('popup.matches(":popover-open") && clock.timeouts === 1 && clock.intervals === 2 && subscriptions === 1',
      `Cycle ${cycle}: reopen arms one deadline timer, two existing intervals and one provider subscription`);
  }
  await key("Escape", "Escape", 27);
  await check(`clock.timeouts === 0 && reads === ${readsBeforeCycles} && writes === 0`,
    "Three open/close cycles issue no reads or writes and leave no deadline timer");
  await page.debugger.sendCommand("HeapProfiler.collectGarbage");
  await check('detachedWindows.every(reference => reference.deref() === undefined)',
    "Forced GC collects the three detached weekly blocks");
  await response([]);
  await evaluate("refreshFixture(true); void 0;");
  await check('!query(".limits-weekly")', "An account change discards the previous weekly window");
  assert.equal(externalRequests, 0, "No external requests, including to the visual reference");

  const destroySignal = AbortSignal.timeout(5_000);
  const destroyed = Promise.all([once(win, "closed", { signal: destroySignal }),
    once(page, "destroyed", { signal: destroySignal })]);
  win.destroy();
  await destroyed;
  assert.ok(win.isDestroyed() && page.isDestroyed() && BrowserWindow.getAllWindows().length === 0);
  const root = fileURLToPath(new URL("../", import.meta.url));
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  const report = [
    `Electron ${process.versions.electron}; Chromium ${process.versions.chrome}; ${process.platform} ${process.arch}`,
    "Command: node scripts/check-provider-limits.mjs --weekly",
    `Tested source representation: raw checkout bytes over Git HEAD ${base}. SHA-256 below.`,
    "Hidden offscreen sandboxed windows. Production markup, styles, localization and limits renderer.",
    "The renderer clock and IPC responses are fixtures. No provider account or budget is mutated.",
    "Windows: runtime and cropped UI verified. Linux and macOS: the changed renderer shares the Electron entry point; runtime unverified.",
    "Checked the compact weekly view and the separate token and quota-distribution sections.",
    ...[...geometryByTheme].map(([theme, geometry]) => `${theme}: ${geometry}`),
    `IPC boundary: ${readsBeforeLocal} requests before the local tick, ${readsBeforeLocal} after it, ${readsBeforeLocal + 1} at the scheduled poll.`,
    "External HTTP(S) requests: 0. Budget/account write attempts: 0.",
    "Window and WebContents destroyed after the final cycle.",
    "SHA-256: raw tested checkout, Git HEAD blob, equivalence (allowing CRLF checkout), path:",
    ...sourceHashes(base, root),
    ...results.map(result => "PASS " + result),
  ].join("\n");
  writeFileSync(join(artifacts, "limits-weekly-check.txt"), report + "\n");
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 900, height: 600, useContentSize: true, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, offscreen: true },
  });
  const page = win.webContents;
  const evaluate = code => page.executeJavaScript(code);
  const settle = () => delay(100);
  const check = async (expression, description) => {
    assert.equal(await evaluate(expression), true, description);
    results.push(description);
    console.log("PASS " + description);
  };
  const key = async (key, code, windowsVirtualKeyCode, text) => {
    const input = { key, code, windowsVirtualKeyCode };
    await page.debugger.sendCommand("Input.dispatchKeyEvent", { ...input, type: "keyDown", text });
    await page.debugger.sendCommand("Input.dispatchKeyEvent", { ...input, type: "keyUp" });
    await settle();
  };

  try {
    const markup = read("index.html").match(/    <button id="status-limits"[^\n]+\n    <section id="provider-limits"[^\n]+/)[0];
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(
      '<!doctype html><html lang="ru"><meta charset="utf-8"><footer class="status-bar">' + markup + "</footer></html>",
    ));
    const codicons = readFileSync(new URL("../src/desktop/vendor/codicons/codicon.ttf", import.meta.url)).toString("base64");
    const iconStyles = read("vendor/codicons/codicon.css").replace("./codicon.ttf", "data:font/ttf;base64," + codicons);
    await page.insertCSS(read("themes.css") + "\n" + iconStyles + "\n" + read("styles.css") +
      "\n.status-bar { position: fixed; inset: auto 0 0; }");
    await evaluate(`
      ${weeklyOnly || retryOnly ? `window.clock = (${installFixtureClock})();` : ""}
      window.fixture = [];
      window.reads = 0;
      window.writes = 0;
      window.subscriptions = 0;
      window.writeAttempt = () => { window.writes++; throw new Error("Unexpected write from limits panel"); };
      window.taskboard = {
        providerLimits: async () => {
          window.reads++;
          if (window.ipcMode === "throw") throw new Error("Fixture IPC failure");
          if (window.ipcMode === "pending") {
            return new Promise(resolve => { window.completeRead = resolve; });
          }
          return window.fixture;
        },
        onProviderLimitsChanged: callback => { window.subscriptions++; window.refreshFixture = callback; },
        onBoardBudgetChanged: () => {},
        resetBoardBudget: writeAttempt,
        resetCodexLimits: writeAttempt,
      };
      ${localizationFixture()}
      ${read("provider-limits.js")}
      window.popup = document.querySelector("#provider-limits");
      window.button = document.querySelector("#status-limits");
      window.query = selector => popup.querySelector(selector);
      window.limitsContrast = () => {
        const canvas = document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext("2d");
        const paint = color => {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          const rgba = context.getImageData(0, 0, 1, 1).data;
          const [red, green, blue] = Array.from(rgba.slice(0, 3), value => {
            const channel = value / 255;
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        };
        paint(getComputedStyle(button.parentElement).backgroundColor);
        const background = paint(getComputedStyle(button).backgroundColor);
        const foreground = paint(getComputedStyle(button.querySelector("span")).color);
        return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
      };
      void 0;
    `);

    if (retryOnly) {
      await checkRetry({ win, evaluate, settle, check });
      app.exit(0);
      return;
    }
    if (weeklyOnly) {
      await checkWeekly({ win, evaluate, settle, check, key });
      app.exit(0);
      return;
    }
    if (process.argv.includes("--kimi")) {
      const now = Date.now();
      await evaluate(`window.fixture = ${JSON.stringify([
        { provider: "Codex", state: "ready", observedAt: now, windows: [{ name: "Codex", remaining: 83, durationMins: 300 }] },
        { provider: "Kimi", state: "ready", observedAt: now, windows: [
          { name: "limit5h", remaining: 75, durationMins: 300, resetsAt: now + 3600000 },
          { name: "limit7d", remaining: 50, durationMins: 10080, resetsAt: now + 86400000 },
          { name: "monthTotal", remaining: 25, period: "month", resetsAt: now + 172800000 },
          { name: "monthCode", remaining: 7, period: "month", resetsAt: now + 172800000 },
        ] },
      ])}; refreshFixture(true); button.click(); void 0;`);
      await settle();
      await check(`(() => {
        const sections = [...popup.querySelectorAll("section")];
        const kimi = sections.find(section => section.querySelector("h3")?.textContent === "Лимиты Kimi");
        const labels = [...kimi.querySelectorAll(".limits-window .limits-row")].map(row => row.children[0].textContent);
        const values = [...kimi.querySelectorAll(".limits-window .limits-row")].map(row => row.children[1].textContent.replace(/\\s/g, ""));
        return popup.matches(":popover-open") && sections.some(section => section.querySelector("h3")?.textContent === "Лимиты Codex") &&
          labels.join("|") === "5 часов|Неделя|Месяц · Общий|Месяц · Kimi Code" &&
          values.join("|") === "75%|50%|25%|7%" && kimi.querySelectorAll("meter").length === 4 &&
          kimi.querySelectorAll(".limits-reset").length === 4 && !button.textContent.includes("%") && button.title.includes("7%") && !query(".limits-overview");
      })()`, "Kimi managed windows render beside Codex with remaining balances and reset countdowns");
      await evaluate(`window.planWrites = [];
        taskboard.setQuotaPlan = async (provider, enabled) => { planWrites.push([provider, enabled]); return true; };
        renderProviderLimits(undefined, undefined, undefined, undefined,
          { enabled: true, allowance: 10, remaining: 8, observedAt: Date.now() },
          { enabled: true, allowance: 20, remaining: 15, observedAt: Date.now() });
        void 0;`);
      await check(`(() => {
        const sections = [...popup.querySelectorAll("section")];
        const codex = sections.find(section => section.querySelector("h3")?.textContent === "Лимиты Codex");
        const kimi = sections.find(section => section.querySelector("h3")?.textContent === "Лимиты Kimi");
        return codex.querySelector("#limits-quota-plan-switch").checked && kimi.querySelector("#limits-quota-plan-switch-kimi").checked &&
          codex.contains(codex.querySelector(".limits-quota-plan")) && kimi.contains(kimi.querySelector(".limits-quota-plan")) &&
          kimi.querySelector(".limits-quota-plan meter").value === 75;
      })()`, "Each provider keeps its own pacing switch and daily allowance inside its section");
      await evaluate(`document.querySelector("#limits-quota-plan-switch-kimi").click(); void 0;`);
      await settle();
      await check(`planWrites.length === 1 && planWrites[0].join(":") === "Kimi:false" &&
        document.querySelector("#limits-quota-plan-switch").checked`, "Changing Kimi pacing leaves the Codex switch unchanged");
      await evaluate(`document.querySelector("#limits-quota-plan-switch").click(); void 0;`);
      await settle();
      await check(`planWrites.length === 2 && planWrites[1].join(":") === "Codex:false"`,
        "Codex pacing is saved independently from Kimi");
      await evaluate(`
        window.fixture = [{
          provider: "Kimi", state: "ready", observedAt: Date.now(), windows: [
            { name: "limit5h", remaining: 63, durationMins: 300, resetsAt: Date.now() + 3600000 },
            { name: "monthTotal", remaining: 0, period: "month", resetsAt: Date.now() + 86400000 },
            { name: "monthCode", remaining: 47, period: "month", resetsAt: Date.now() + 172800000 },
          ],
        }];
        renderProviderLimits(undefined, undefined, undefined, undefined, undefined, {
          enabled: true, reason: "exhausted", allowance: 0, remaining: 0,
          observedAt: Date.now(), nextAt: Date.now() + 3600000,
        });
        refreshFixture(true);
        void 0;
      `);
      await settle();
      await check(`(() => {
        const plan = query("#limits-quota-plan-switch-kimi").closest(".limits-quota-plan");
        return plan.querySelector("meter").value === 0 &&
          plan.querySelector(".limits-budget-remaining").textContent.includes("На сегодня осталось 0 из 0 п. п.") &&
          plan.querySelector("[role=status]").textContent.includes("На сегодня квота закончилась.");
      })()`, "Kimi shows zero points and exhaustion alongside a positive Code balance");
      const area = await evaluate("JSON.parse(JSON.stringify(popup.getBoundingClientRect()))");
      writeFileSync(join(artifacts, "kimi-exhausted.png"), (await page.capturePage({
        x: Math.floor(area.x), y: Math.floor(area.y),
        width: Math.ceil(area.width), height: Math.ceil(area.height),
      })).toPNG());
      await evaluate(`window.fixture = ${JSON.stringify([{ provider: "Kimi", state: "unsupported", windows: [] }])};
        renderProviderLimits(undefined, undefined, undefined, undefined, undefined, { enabled: true, reason: "unsupported" });
        refreshFixture(true); void 0;`);
      await settle();
      await check(`popup.textContent.includes("API Moonshot тарифицируется отдельно") && !query("meter")`,
        "Kimi API mode explains that membership quota is unavailable");
      app.exit(0);
      return;
    }

    const weekly = { name: "codex", remaining: 19, durationMins: 10080, resetsAt: Date.now() + 87_000_000 };
    const codex = {
      provider: "Codex", plan: "plus", state: "ready", observedAt: Date.now(),
      windows: [{ name: "Codex", remaining: 83, durationMins: 300 }, weekly],
    };
    const second = {
      provider: "Second", state: "ready", observedAt: Date.now(),
      windows: [{ ...weekly, name: "LongModelName".repeat(4), remaining: 9 }],
    };
    const set = async providers => {
      await evaluate(`window.fixture = ${JSON.stringify(providers)}; refreshFixture(true); void 0;`);
      await settle();
    };
    await set([codex]);
    page.debugger.attach();
    await page.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    win.setContentSize(1280, 800);
    const position = await evaluate(`(() => {
      const rect = button.getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })()`);
    const mouse = (type, point, extra = {}) =>
      page.debugger.sendCommand("Input.dispatchMouseEvent", { type, ...point, ...extra });
    const checkContrast = async (theme, hovered) => {
      assert.equal(await evaluate('button.matches(":hover")'), hovered);
      const ratio = await evaluate(`(async () => {
        getComputedStyle(button).color;
        const animations = [button, button.parentElement].flatMap(element => element.getAnimations());
        await Promise.allSettled(animations.map(animation => animation.finished));
        return limitsContrast();
      })()`);
      const description = `${theme}: ${hovered ? "hover" : "rest"} contrast ${ratio.toFixed(2)}:1`;
      assert.ok(ratio >= 4.5, description + ", expected at least 4.5:1");
      results.push(description);
      console.log("PASS " + description);
    };

    for (const theme of ["light", "dark"]) {
      nativeTheme.themeSource = theme;
      await mouse("mouseMoved", { x: 200, y: 100 });
      for (const remaining of [1, 10, 11, 19]) {
        await set([{ ...codex, windows: [{ ...weekly, remaining }] }]);
        const low = remaining <= 10;
        for (const hovered of [false, true]) {
          await mouse("mouseMoved", hovered ? position : { x: 200, y: 100 });
          await settle();
          if (remaining === 1) {
            await checkContrast(theme, hovered);
          }
          await check(`(() => {
            const expected = document.createElement("span");
            expected.style.color = ${low} ? "color-mix(in srgb, var(--accent) 40%, var(--text))" : "inherit";
            button.parentElement.append(expected);
            const color = getComputedStyle(expected).color;
            expected.remove();
            const warning = taskboardLocalization.text("limits.low");
            const label = button.getAttribute("aria-label");
            return matchMedia("(prefers-color-scheme: ${theme})").matches &&
              innerWidth === 1280 && innerHeight === 800 &&
              button.matches(":hover") === ${hovered} &&
              button.textContent === "Лимиты ${remaining}%" &&
              button.classList.contains("quota-low") === ${low} &&
              label === button.title && label.includes("${remaining}%") && label.includes(warning) === ${low} &&
              [button, ...button.children].every(element => {
                const style = getComputedStyle(element);
                return style.color === color && style.textDecorationLine === "none";
              });
          })()`, `${theme}: ${remaining}%, ${hovered ? "hover" : "rest"}, color, no underline and accessible label`);
        }
      }

      await mouse("mouseMoved", { x: 200, y: 100 });
      await set([{ ...codex, windows: [{ ...weekly, remaining: 1 }] }]);
      await evaluate("document.body.tabIndex = -1; document.body.focus()");
      await key("Tab", "Tab", 9);
      await check(`document.activeElement === button && button.matches(":focus-visible") &&
        getComputedStyle(button).outlineStyle === "solid" && getComputedStyle(button).outlineWidth === "2px"`,
      `${theme}: Tab shows the focus outline at 1%`);
      await evaluate("document.fonts.ready.then(() => true)");
      const screenshot = await page.capturePage({ x: 0, y: 750, width: 320, height: 50 });
      writeFileSync(join(artifacts, `limits-accent-${theme}.png`), screenshot.toPNG());
      await key("Enter", "Enter", 13, "\r");
      await check('popup.matches(":popover-open") && button.getAttribute("aria-expanded") === "true" && document.activeElement === popup',
        `${theme}: Enter opens the panel and moves focus inside`);
      await key("Escape", "Escape", 27);
      await check('!popup.matches(":popover-open") && document.activeElement === button',
        `${theme}: Escape closes the panel and returns focus`);
      await set([codex]);
      await mouse("mousePressed", position, { button: "left", clickCount: 1 });
      await mouse("mouseReleased", position, { button: "left", clickCount: 1 });
      await settle();
      await check('popup.matches(":popover-open") && button.getAttribute("aria-expanded") === "true"',
        `${theme}: click opens the panel at 19%`);
      await key("Escape", "Escape", 27);
    }

    await set([{ ...codex, windows: [{ ...weekly, remaining: 1 }] }]);
    for (const theme of ["light", "dark"]) {
      await evaluate(`document.documentElement.dataset.palette = ${JSON.stringify(theme)}`);
      for (const hovered of [false, true]) {
        await mouse("mouseMoved", hovered ? position : { x: 200, y: 100 });
        await settle();
        await checkContrast(theme, hovered);
      }
    }
    await evaluate("delete document.documentElement.dataset.palette");
    await mouse("mouseMoved", { x: 200, y: 100 });
    await set([codex]);

    await evaluate("button.focus()");
    await key("Enter", "Enter", 13, "\r");
    await check('popup.matches(":popover-open") && button.getAttribute("aria-expanded") === "true" && document.activeElement === popup',
      "Enter opens the panel and moves focus inside");

    for (const [theme, width, capture] of [["dark", 900, true], ["dark", 340], ["light", 900], ["light", 340, true]]) {
      nativeTheme.themeSource = theme;
      win.setContentSize(width, 600);
      const multiple = width === 340;
      await set(multiple ? [codex, second] : [codex]);
      await check(`matchMedia("(prefers-color-scheme: ${theme})").matches &&
        query("h3").textContent === "Лимиты Codex" && query(".limits-plan").textContent === "Plus" &&
        popup.querySelectorAll(".limits-plan").length === 1 &&
        getComputedStyle(popup).borderTopLeftRadius === "16px"`, `${theme}: rounded card and known plan`);
      await check(`(() => {
        const weekly = popup.querySelectorAll(".limits-window")[1];
        const [label, value] = weekly.querySelector(".limits-row").children;
        return label.textContent === "Неделя" && value.textContent.replace(/\\s/g, "") === "19%" &&
          label.getBoundingClientRect().right < value.getBoundingClientRect().left &&
          weekly.querySelector("meter")?.value === 19 && !weekly.querySelector("details") &&
          /^Сброс через 1 день 0 ч (9|10) мин /.test(weekly.querySelector(".limits-reset").textContent) &&
          !popup.querySelector(".limits-window").querySelector(".limits-reset");
      })()`, `${theme}: 19% remaining, split row, reset only when reported`);
      await check(`(() => {
        const rect = popup.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 &&
          popup.scrollWidth === popup.clientWidth && popup.querySelectorAll(".limits-window").length === ${multiple ? 3 : 2};
      })()`, `${theme}: ${width}px, all windows fit without horizontal scrolling`);
      if (multiple) {
        await check(`query("section + section h3").textContent === "Лимиты Second" && !query("section + section .limits-plan") &&
          !button.textContent.includes("%") && button.title.includes("9%") && button.classList.contains("quota-low")`,
          `${theme}: second provider without a plan, long bucket name and low-quota status`);
      }
      if (capture) {
        const area = await evaluate(`(() => {
          const rect = popup.getBoundingClientRect();
          const x = Math.max(0, Math.floor(rect.left) - 8);
          const y = Math.max(0, Math.floor(rect.top) - 8);
          return { x, y, width: Math.min(innerWidth, Math.ceil(rect.right) + 8) - x, height: innerHeight - y };
        })()`);
        writeFileSync(join(artifacts, `provider-limits-${theme}.png`), (await page.capturePage(area)).toPNG());
      }
      await set([{ ...codex, plan: undefined }]);
      await check('!query(".limits-plan") && button.textContent.includes("19%")',
        `${theme}: ${width}px, unknown Codex plan is hidden`);
    }

    win.setContentSize(1280, 900);
    nativeTheme.themeSource = "dark";
    const dailyReset = weekly.resetsAt - 18 * 3_600_000;
    const resetFixture = {
      ...codex,
      observedAt: Date.now(),
      windows: [{ ...codex.windows[0], resetsAt: dailyReset }, weekly],
    };
    const resetCreditExpirations = [weekly.resetsAt + 86_400_000, weekly.resetsAt + 172_800_000, null];
    for (const [count, filename] of [[4, "positive"], [0, "zero"]]) {
      await set([{ ...resetFixture, availableResetCount: count, resetCreditExpirations }]);
      await check(`(() => {
        const counters = popup.querySelectorAll("section > .limits-reset-count");
        const dates = [...popup.querySelectorAll(".limits-window")].map(window => window.querySelector(".limits-reset"));
        const items = [...popup.querySelectorAll(".limits-reset-credits > li")];
        const expectedItems = ${count} ? ${JSON.stringify(resetCreditExpirations)}.map(time =>
          time === null ? "Срок действия не указан" :
            "Действует до " + new Date(time).toLocaleString(taskboardLocalization.locale)
        ) : [];
        return innerWidth === 1280 && innerHeight === 900 && popup.matches(":popover-open") &&
          counters.length === 1 && counters[0].textContent === "Доступно сбросов: ${count}" &&
          dates.length === 2 && dates[0].textContent.startsWith("Сброс через 6 ч (") &&
          /^Сброс через 1 день 0 ч (9|10) мин /.test(dates[1].textContent) &&
          [...popup.querySelectorAll(".limits-window")].every(window =>
            window.getBoundingClientRect().bottom <= counters[0].getBoundingClientRect().top
          ) &&
          items.length === expectedItems.length && items.every((item, index) =>
            item.textContent === expectedItems[index] &&
            item.getBoundingClientRect().top >= counters[0].getBoundingClientRect().bottom
          ) &&
          !query("button, a, input:not(#limits-quota-plan-switch)");
      })()`, `1280×900: one reset count (${count}) below both quota windows, countdowns, and credit expirations`);
      const area = await evaluate(`(() => {
        const rect = popup.getBoundingClientRect();
        const x = Math.max(0, Math.floor(rect.left) - 8);
        const y = Math.max(0, Math.floor(rect.top) - 8);
        return { x, y, width: Math.min(innerWidth, Math.ceil(rect.right) + 8) - x, height: innerHeight - y };
      })()`);
      await evaluate("document.fonts.ready.then(() => true)");
      writeFileSync(join(artifacts, `codex-resets-${filename}.png`), (await page.capturePage(area)).toPNG());
    }
    await set([{ ...resetFixture, resetCreditExpirations }]);
    await check(`!query(".limits-reset-count, .limits-reset-credits") &&
      [...popup.querySelectorAll(".limits-window")].filter(window => window.querySelector(".limits-reset")).length === 2`,
      "An absent count hides credit details and keeps both countdowns");
    for (const count of ["5e1", "3x", null, -1, 1.5]) {
      await set([{ ...resetFixture, availableResetCount: count, resetCreditExpirations }]);
      await check('!query(".limits-reset-count, .limits-reset-credits")', `Malformed count is hidden: ${JSON.stringify(count)}`);
    }
    await set([{ ...resetFixture, availableResetCount: 3 }]);
    await check('query(".limits-reset-count").textContent === "Доступно сбросов: 3" && !query(".limits-reset-credits")',
      "Without a list, the valid count appears by itself");
    const alternateExpiration = weekly.resetsAt + 259_200_000;
    await set([{
      ...resetFixture,
      availableResetCount: 2,
      resetCreditExpirations: [Date.now() - 1000, alternateExpiration],
    }]);
    await check(`query(".limits-reset-count").textContent === "Доступно сбросов: 2" &&
      query(".limits-reset-credits > li:only-child")?.textContent ===
        "Действует до " + new Date(${alternateExpiration}).toLocaleString(taskboardLocalization.locale)`,
    "Replacing the response removes earlier and already expired rows without changing the reported count");
    await set([{ ...resetFixture, availableResetCount: 4, resetCreditExpirations }]);
    await evaluate('taskboardLocalization.select("en"); renderProviderLimits()');
    await check(`query(".limits-reset-count").textContent === "Available resets: 4" &&
      query(".limits-reset-credits > li").textContent ===
        "Expires " + new Date(${resetCreditExpirations[0]}).toLocaleString(taskboardLocalization.locale) &&
      query(".limits-reset-credits > li:last-child").textContent === "Expiration not provided"`,
    "Restored data shows the original count and dates in English");
    await evaluate('taskboardLocalization.select("ru"); renderProviderLimits()');
    await check(`query(".limits-reset-count").textContent === "Доступно сбросов: 4" &&
      query(".limits-reset-credits > li").textContent ===
        "Действует до " + new Date(${resetCreditExpirations[0]}).toLocaleString(taskboardLocalization.locale) &&
      query(".limits-reset-credits > li:last-child").textContent === "Срок действия не указан"`,
    "Restoring Russian restores the count, caption and date format");

    await set([{ ...codex, observedAt: Date.now() - 181_000, availableResetCount: 4, resetCreditExpirations }]);
    await check(`popup.textContent.includes(taskboardLocalization.text("limits.stale")) &&
      query(".limits-weekly meter")?.title === taskboardLocalization.text("limits.stale") && !query(".limits-weekly details") &&
      !query(".limits-reset-count, .limits-reset-credits") && button.textContent.includes("?")`,
    "Old observations are marked stale and hide reset credits");
    await set([{ ...codex, windows: [{ ...weekly, resetsAt: Date.now() - 1 }] }]);
    await check('query(".limits-weekly").textContent.includes(taskboardLocalization.text("limits.weekly.waiting")) && !query("meter")',
      "An elapsed reset shows waiting for a confirmed window");
    for (const state of ["unknown", "auth", "error"]) {
      await set([{ provider: "Codex", state, windows: [] }]);
      await check(`popup.textContent.includes(taskboardLocalization.text("limits.${state}")) &&
        !query("meter") && !query(".limits-plan") && !query(".limits-reset-count") &&
        button.textContent.includes("?")`, `Unavailable state: ${state}`);
    }
    for (const state of ["no_windows", "unsupported"]) {
      await set([{ provider: "Codex", state, windows: [] }]);
      await check('Boolean(query("section > header")) && !query("section > p") && button.textContent.includes("?")',
        `Unavailable quota windows have no replacement message: ${state}`);
    }
    await set([{ ...resetFixture, state: "no_windows", windows: [], availableResetCount: 3 }]);
    await check('query("section > p:only-of-type")?.textContent === "Доступно сбросов: 3" && !query("meter")',
      "A confirmed count can be shown when quota windows are absent");
    await set([]);
    await check('!query(".limits-overview, section") && button.textContent.includes("?")',
      "No connected providers hides the provider sections and redundant overview");
    await key("Escape", "Escape", 27);
    await check('!popup.matches(":popover-open") && button.getAttribute("aria-expanded") === "false" && document.activeElement === button',
      "Escape closes the panel and returns focus");
    await key(" ", "Space", 32, " ");
    await check('popup.matches(":popover-open")', "Space reopens the panel from the status button");
    await set([codex]);
    win.setContentSize(340, 600);
    await settle();
    await check(`(() => {
      const caption = query(".limits-quota-plan label span");
      const reference = query(".limits-weekly .limits-row span");
      const toggle = query("#limits-quota-plan-switch");
      const textBox = caption.getBoundingClientRect();
      const switchBox = toggle.getBoundingClientRect();
      return getComputedStyle(caption).fontSize === getComputedStyle(reference).fontSize &&
        getComputedStyle(caption).fontWeight === getComputedStyle(reference).fontWeight &&
        textBox.right < switchBox.left &&
        Math.abs((textBox.top + textBox.bottom) - (switchBox.top + switchBox.bottom)) < 2 &&
        query("section").contains(toggle) && popup.scrollWidth === popup.clientWidth;
    })()`, "The daily section is separated by at least 24px and its switch stays on the right at 340px");
    await evaluate(`window.planWrites = [];
      taskboard.setQuotaPlan = async (provider, enabled) => {
        planWrites.push([provider, enabled]);
        if (!enabled) await new Promise(resolve => { window.finishQuotaPlanDisable = resolve; });
        renderProviderLimits(undefined, undefined, undefined, undefined, enabled ? {
          enabled, allowance: 4.24, remaining: 0, observedAt: Date.now(), nextAt: Date.now() + 45 * 60_000, reason: "exhausted",
        } : { enabled });
        return true;
      };
      query("#limits-quota-plan-switch").focus();`);
    await check(`query("#limits-quota-plan-switch").getAttribute("role") === "switch" &&
      !query("#limits-quota-plan-switch").checked`, "Quota distribution starts disabled and can be toggled by keyboard");
    await key(" ", "Space", 32, " ");
    await check(`planWrites.map(write => write.join(":")).join(",") === "Codex:true" && query("#limits-quota-plan-switch").checked &&
      document.activeElement.id === "limits-quota-plan-switch" &&
      query(".limits-quota-plan meter")?.value === 0 &&
      !query(".limits-quota-plan .limits-budget-remaining") &&
      query(".limits-quota-plan [role=status]").textContent.replace(/\\s+/g, " ") ===
        "На сегодня квота закончилась. Сброс через 45 мин" &&
      query(".limits-quota-plan").children.length === 3 &&
      (() => {
        const range = document.createRange();
        range.selectNodeContents(query(".limits-quota-plan [role=status]"));
        return range.getClientRects().length === 1 && popup.scrollWidth === popup.clientWidth;
      })()`,
      "Exhausted daily allowance fits the short message and countdown on one line at 340px");
    await evaluate(`window.observedForScale = Date.now();
      window.renderScale = remaining => renderProviderLimits(undefined, undefined, undefined, undefined,
        { enabled: true, allowance: 3.1, remaining, observedAt: observedForScale });
      renderScale(3.1);`);
    await check('query(".limits-quota-plan meter").max === 100 && query(".limits-quota-plan meter").value === 100',
      "A full 3.1 percentage-point daily allowance fills the bar to 100%");
    await evaluate("renderScale(1.55)");
    await check(`(() => {
      const plan = query(".limits-quota-plan");
      const meter = plan.querySelector("meter");
      const percent = plan.querySelector(".limits-quota-percent");
      const balance = plan.querySelector(".limits-budget-remaining > :first-child");
      const barBox = meter.getBoundingClientRect();
      const percentBox = percent.getBoundingClientRect();
      const balanceBox = balance.getBoundingClientRect();
      return meter.value === 50 && percent.textContent.includes("50") &&
        percentBox.top >= barBox.bottom && balanceBox.top === percentBox.top &&
        Math.abs(percentBox.right - barBox.right) < 1 && balanceBox.right < percentBox.left &&
        ["fontFamily", "fontSize", "fontWeight", "color"].every(property =>
          getComputedStyle(percent)[property] === getComputedStyle(balance)[property]) &&
        balance.textContent.includes("1,55 из 3,1 п. п.") &&
        !plan.textContent.includes("Последнее обновление");
    })()`, "The percentage and balance share the same style and row below the meter");
    await key(" ", "Space", 32, " ");
    await check(`planWrites.map(write => write.join(":")).join(",") === "Codex:true,Codex:false" && !query("#limits-quota-plan-switch").checked &&
      query("#limits-quota-plan-switch").getAttribute("aria-disabled") === "true" &&
      query(".limits-quota-plan").children.length === 1 && Boolean(query(".limits-weekly meter"))`,
      "Switching off hides the daily bar and its information while confirmation is pending");
    await evaluate("finishQuotaPlanDisable()");
    await check(`query("#limits-quota-plan-switch").getAttribute("aria-disabled") === "false" &&
      !query("#limits-quota-plan-switch").checked && query(".limits-quota-plan").children.length === 1`,
      "After confirmation the disabled daily section shows only its switch");
    await evaluate("renderScale(1.55); taskboard.setQuotaPlan = async () => false; void 0;");
    await key(" ", "Space", 32, " ");
    await check(`query("#limits-quota-plan-switch").checked && query(".limits-quota-plan meter")?.value === 50 &&
      query(".limits-quota-plan [role=alert]")?.textContent === taskboardLocalization.text("limits.pacing.save_failed")`,
      "A failed save restores the confirmed daily allowance and displays the error");
    await evaluate("button.click()");
    await settle();
    await check('!popup.matches(":popover-open")', "The status button closes the open panel");
    const report = [
      `Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, ${process.platform} ${process.arch}`,
      "Command: node scripts/check-provider-limits.mjs --artifacts .tasks/qa/codex-resets-expiry",
      "Production markup, styles and renderer with fixture responses at the providerLimits boundary.",
      "Codex reset screenshots show the panel and status bar cropped from a 1280×900 content viewport.",
      "The renderer check covers the counter transition and recovery. Account identity, shared main-process reads and RPC methods are verified separately.",
      "Accent screenshots show the lower-left crop of the 1280×800 Electron viewport with keyboard focus.",
      "SHA-256 of the tested files as read from the checkout (raw bytes):",
      ...sourceHashes(),
      ...results.map(result => "PASS " + result),
    ].join("\n");
    writeFileSync(join(artifacts, "codex-resets-check.txt"), report + "\n");
    win.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error);
    win.destroy();
    app.exit(1);
  }
}).catch(error => {
  console.error(error);
  app.exit(1);
});
