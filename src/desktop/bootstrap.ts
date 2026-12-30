import { app } from "electron";
import { spawnSync } from "node:child_process";
import { constants, cpSync, mkdtempSync } from "node:fs";
import { linkDesktopPackages, removeSourceSnapshot, snapshotDependencies } from "./snapshot-dependencies.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

if (app.isPackaged) {
  await import("./main.ts");
} else {
  const root = app.getAppPath();
  const snapshot = mkdtempSync(join(tmpdir(), "ai-taskboard-source-"));
  let closeGuard: (() => void) | undefined;
  const removeSnapshot = () => {
    closeGuard?.();
    try {
      removeSourceSnapshot(snapshot);
    } catch (error) {
      console.error("Could not remove the desktop source snapshot:", snapshot, error);
    }
  };

  try {
    cpSync(join(root, "package.json"), join(snapshot, "package.json"));
    const source = join(root, "src");
    const destination = join(snapshot, "src");
    if (process.platform === "win32") {
      const robocopy = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "robocopy.exe");
      const copy = spawnSync(robocopy, [
        source, destination, "/E", "/MT:8", "/COPY:D", "/R:0", "/W:0", "/NFL", "/NDL", "/NJH", "/NJS", "/NP",
      ], { encoding: "utf8", windowsHide: true });
      if (copy.error) throw copy.error;
      if (copy.status === null || copy.status >= 8) {
        throw new Error("Could not copy the desktop sources (" + (copy.status ?? copy.signal) + "): " + copy.stdout.trim());
      }
    } else {
      cpSync(source, destination, {
        recursive: true,
        dereference: true,
        mode: constants.COPYFILE_FICLONE,
      });
    }
    snapshotDependencies(import.meta.dirname, snapshot);
    linkDesktopPackages(import.meta.dirname, snapshot);

    // Relative URLs in main and its modules must resolve inside this copy, including in fresh workers and CLI processes.
    app.once("quit", removeSnapshot);
    const guard = await import(pathToFileURL(join(snapshot, "src", "desktop", "cli-snapshot.ts")).href);
    closeGuard = await guard.captureCliSnapshot();
    await import(pathToFileURL(join(snapshot, "src", "desktop", "main.ts")).href);
  } catch (error) {
    app.removeListener("quit", removeSnapshot);
    removeSnapshot();
    throw error;
  }
}
