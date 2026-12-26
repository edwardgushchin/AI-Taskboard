import { existsSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { electronCheck } from "../../scripts/electron-check.mjs";

const { scratch } = await electronCheck(import.meta.url, "timeout", 60_000);
const { app, BrowserWindow } = await import("electron");
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false });
  await window.loadURL("about:blank");
  const ready = process.env.READY_FILE;
  writeFileSync(ready + ".tmp", JSON.stringify({
    scratch,
    pids: [process.ppid, ...app.getAppMetrics().map(metric => metric.pid)],
  }));
  renameSync(ready + ".tmp", ready);
  while (!existsSync(ready + ".stop")) {
    await delay(50);
  }
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
