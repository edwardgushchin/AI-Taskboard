import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { electronCheck } from "./electron-check.mjs";

const { scratch, artifacts } = await electronCheck(import.meta.url, "recent-boards", 120_000, [[], ["--reopen"]]);
const require = createRequire(import.meta.url);
const { app, BrowserWindow } = require("electron");
const { transformSync } = require("esbuild");
const reopening = process.argv.includes("--reopen");
const profile = join(scratch, "profile");
const history = join(scratch, "AI Taskboard", "recent-boards.json");
const missing = Array.from({ length: 10 }, (_, index) => join(scratch, "Unavailable " + (index + 1)));
const available = Array.from({ length: 11 }, (_, index) => join(scratch, "Board " + (index + 1)));
const target = available[3];
const restored = missing[3];
const original = [...missing, ...available];
const updated = [target, ...original.filter(path => path !== target)];
const readHistory = () => JSON.parse(readFileSync(history, "utf8"));
const root = fileURLToPath(new URL("../", import.meta.url));

async function until(description, check) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  throw new Error("Timed out waiting for " + description);
}

async function run() {
  if (reopening) {
    assert.deepEqual(readHistory(), updated);
    mkdirSync(restored);
  } else {
    mkdirSync(profile);
    for (const path of available) mkdirSync(path);
    const initialized = JSON.parse(execFileSync(process.env.TASKBOARD_CHECK_NODE, [
      "--disable-warning=ExperimentalWarning", join(root, "src", "cli", "main.ts"),
      "--project", target, "--json", "init", "--stdin",
    ], { input: JSON.stringify({ git: false, boardType: "manual" }), encoding: "utf8", windowsHide: true }));
    assert.equal(initialized.ok, true, JSON.stringify(initialized));
    mkdirSync(join(scratch, "AI Taskboard"));
    writeFileSync(history, JSON.stringify(original));
    writeFileSync(join(profile, "codex.json"), JSON.stringify({ executable: join(scratch, "disabled-codex.exe") }));
    symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"),
      process.platform === "win32" ? "junction" : "dir");
  }
  app.setPath("userData", profile);
  app.requestSingleInstanceLock = () => true;
  app.disableHardwareAcceleration();
  app.on("web-contents-created", (_event, contents) => contents.setBackgroundThrottling(false));

  const main = new URL("../src/desktop/main.ts", import.meta.url);
  const source = readFileSync(main, "utf8").replaceAll("import.meta.url", JSON.stringify(main.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_match, path) => "from " + JSON.stringify(new URL(path, main).href));
  const entry = join(scratch, "main-under-test.mjs");
  writeFileSync(entry, transformSync(source, { loader: "ts", format: "esm" }).code);
  require(entry);

  const window = await until("the isolated window", () => BrowserWindow.getAllWindows()[0]);
  const evaluate = script => window.webContents.executeJavaScript(script);
  const frame = () => evaluate("window.taskboard?.bootstrap()");
  const list = () => evaluate(`Array.from(document.querySelectorAll("#recent-boards .recent-board"),
    row => row.lastElementChild.textContent)`);
  assert.equal(window.isVisible(), false);
  assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
  window.setContentSize(1280, 800);

  const targetPath = JSON.stringify(target);
  if (reopening) {
    const loaded = await until("the restored tab", async () => {
      const state = await frame();
      return state?.project === target && state.board && !state.restoring && state;
    });
    assert.equal(loaded.recentBoards[0].path, target);
    await evaluate(`window.taskboard.closeTab(${targetPath})`);
  }
  const expected = (reopening ? [target, restored, ...available.filter(path => path !== target)] : available).slice(0, 10);
  await until("the welcome list", async () => {
    const state = await frame();
    return state && !state.board && JSON.stringify(await list()) === JSON.stringify(expected);
  });
  assert.deepEqual(readHistory(), reopening ? updated : original);
  await evaluate("document.fonts.ready");
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const image = await window.webContents.capturePage();
  assert.deepEqual(image.getSize(), { width: 1280, height: 800 });
  writeFileSync(join(artifacts, reopening ? "recent-boards-reopened.png" : "recent-boards-initial.png"), image.toPNG());

  if (!reopening) {
    await evaluate(`Array.from(document.querySelectorAll("#recent-boards .recent-board"))
      .find(row => row.lastElementChild.textContent === ${targetPath}).click()`);
    await until("the board opened from its recent entry", async () => {
      const state = await frame();
      return state?.project === target && state.board;
    });
    assert.deepEqual(readHistory(), updated);
  }
  assert.equal(window.isVisible(), false);
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  const result = `${reopening ? "Reopened" : "Opened from list"}: ${expected.map(path => basename(path)).join(", ")}. ` +
    `Full history: ${updated.length} entries. Hidden 1280 x 800. Electron ${process.versions.electron}. Git ${revision}. PID ${process.pid}.`;
  writeFileSync(join(artifacts, "recent-boards.txt"), result + "\n", { flag: reopening ? "a" : "w" });
  console.log("PASS " + result);
}

void run().then(() => app.quit(), error => {
  console.error(error);
  app.exit(1);
});
