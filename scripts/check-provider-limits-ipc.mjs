import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { once } from "node:events";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { electronCheck } from "./electron-check.mjs";

const { scratch } = await electronCheck(import.meta.url, "provider-limits-ipc", 60000);
const { providerLimits, registerLimitsWindow } = await import("../src/desktop/provider-limits-ipc.ts");
const { app, BrowserWindow, ipcMain } = createRequire(import.meta.url)("electron");
app.setPath("userData", scratch);
app.on("window-all-closed", () => {});

const page = "data:text/html,limits";
const preload = fileURLToPath(new URL("../src/desktop/preload.cjs", import.meta.url));
const events = ["destroyed", "did-navigate", "render-process-gone"];
const listeners = sender => events.map(name => sender.listenerCount(name));
const timers = () => process.getActiveResourcesInfo().filter(type => type === "Timeout").length;

// Exercise the real single-flight path. Advance the revision at read time
// so completion skips account, budget and notification side effects.
const main = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
const refreshSource = main.match(/function refreshQuota\(\) \{[\s\S]*?\n\}/)[0];

async function open() {
  const win = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true } });
  await win.loadURL(page);
  return win;
}

async function scenario(cycle, action, during) {
  const old = await open();
  const live = await open();
  const sender = old.webContents;
  const peer = live.webContents;
  const baseline = listeners(sender);
  const peerBaseline = listeners(peer);
  const closedBefore = old.listenerCount("closed");
  const before = timers();
  const trace = [];
  const result = Promise.withResolvers();
  let reads = 0;
  const context = {
    quotaRefresh: undefined,
    quotaRejectionRevision: 0,
    readProviderLimits() {
      reads++;
      trace.push("read");
      context.quotaRejectionRevision++;
      return result.promise;
    },
  };
  const refresh = runInNewContext(refreshSource + "\nrefreshQuota", context);
  const source = {
    sender,
    frameId: sender.mainFrame.routingId,
    processId: sender.mainFrame.processId,
  };
  await assert.rejects(providerLimits(source, page, refresh), /Unexpected application frame/);
  registerLimitsWindow(old);
  registerLimitsWindow(live);
  await assert.rejects(providerLimits(source, "wrong", refresh), /Unexpected application frame/);
  assert.equal(reads, 0);

  const received = Promise.withResolvers();
  const joined = Promise.withResolvers();
  const start = Promise.withResolvers();
  const finished = Promise.withResolvers();
  let delivered = false;
  ipcMain.handle("providers:limits", async event => {
    if (event.sender === sender) {
      trace.push("providerLimits(old,active)");
      received.resolve();
      await start.promise;
      const answer = await providerLimits(event, page, refresh);
      trace.push("old settled");
      finished.resolve(answer);
      return answer;
    }
    assert.equal(event.sender, peer);
    trace.push("providerLimits(peer,active)");
    const pending = providerLimits(event, page, refresh);
    joined.resolve();
    const answer = await pending;
    delivered = true;
    return answer;
  });

  void sender.executeJavaScript("void window.taskboard.providerLimits()");
  await received.promise;
  let reply;
  if (during) {
    start.resolve();
    reply = peer.executeJavaScript("window.taskboard.providerLimits()");
    await joined.promise;
    assert.equal(reads, 1);
    assert.deepEqual(listeners(sender), baseline.map(count => count + 1));
  }
  if (action === "close") {
    old.once("closed", () => trace.push("closed"));
    const destroyed = once(sender, "destroyed");
    trace.push("destroy");
    old.destroy();
    trace.push("sender destroyed=" + sender.isDestroyed());
    await destroyed;
    assert.ok(sender.isDestroyed());
    trace.push("destroyed");
  } else {
    trace.push("navigate");
    await old.loadURL("data:text/html,replaced");
    assert.equal(sender.getURL(), "data:text/html,replaced");
    trace.push("replacement loaded");
  }
  if (!during) {
    trace.push("dispatch late");
    start.resolve();
  }
  assert.deepEqual(await finished.promise, []);
  trace.push("old=[]");
  assert.equal(delivered, false);
  const after = listeners(sender);
  const closedAfter = old.listenerCount("closed");
  assert.equal(closedAfter, closedBefore);
  assert.deepEqual(after, baseline);
  if (during) {
    trace.push("release");
    result.resolve([{ provider: "Codex", cycle, availableResetIds: ["private"] }]);
    assert.deepEqual(await reply, [{ provider: "Codex", cycle }]);
    trace.push("peer=Codex");
  }
  assert.equal(reads, Number(during));
  assert.deepEqual(listeners(peer), peerBaseline);
  ipcMain.removeHandler("providers:limits");
  if (!old.isDestroyed()) {
    old.destroy();
  }
  live.destroy();
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  const end = timers();
  console.log(JSON.stringify({
    cycle, action, during, trace, reads, baseline, after,
    closed: [closedBefore, closedAfter], timers: [before, end],
  }));
  assert.equal(end, before);
}

app.whenReady().then(async () => {
  console.log("Electron", process.versions.electron);
  for (const cycle of [1, 2]) {
    for (const action of ["close", "replace"]) {
      for (const during of [false, true]) {
        await scenario(cycle, action, during);
      }
    }
  }
  console.log("foreign sender and wrong URL rejected");
  if (process.argv.includes("--inject-ipc-error")) {
    console.error("Error occurred in handler for injected IPC test");
  }
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
