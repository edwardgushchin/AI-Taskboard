import type { App } from "electron";
import { join } from "node:path";
import { readJson, writeJson } from "../cli/storage.ts";

export function recordDesktopExits(app: App, profile: string) {
  const file = join(profile, "desktop-exits.json");
  const version = app.getVersion();
  const pid = process.pid;
  let events: unknown[] = [];
  try {
    const saved = readJson(file);
    if (Array.isArray(saved)) {
      events = saved.slice(-99);
    }
  } catch {
    // First launch or unreadable diagnostics.
  }

  function record(event: string, details: object = {}) {
    events.push({ time: new Date().toISOString(), version, pid, event, ...details });
    if (events.length > 100) {
      events.shift();
    }
    try {
      writeJson(file, events);
    } catch {
      console.warn("Could not save desktop exit diagnostics.");
    }
  }

  // Only the primary instance writes here. A hard kill cannot run a final callback.
  const last = events.at(-1) as { event?: string; pid?: number; version?: string; time?: string } | undefined;
  if (last?.event === "start" || last?.event === "renderer-gone" || last?.event === "main-exception") {
    record("previous-main-interrupted", { pid: last.pid, version: last.version, lastSeen: last.time });
  }
  record("start");
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    const type = [TypeError, RangeError, ReferenceError, SyntaxError].find(kind => error instanceof kind);
    record("main-exception", { origin, type: type?.name ?? "Error" });
  });
  app.on("render-process-gone", (_event, contents, { reason, exitCode }) => {
    record("renderer-gone", { webContentsId: contents.id, reason, exitCode });
  });
  app.once("quit", (_event, exitCode) => {
    record(exitCode === 0 ? "quit" : "main-failure", { exitCode });
  });
}
