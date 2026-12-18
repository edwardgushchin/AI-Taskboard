import { app } from "electron";
import { spawnSync } from "node:child_process";
import { constants, cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

if (app.isPackaged) {
  await import("./main.ts");
} else {
  const root = app.getAppPath();
  const snapshot = mkdtempSync(join(tmpdir(), "ai-taskboard-source-"));
  const dependencyLink = join(snapshot, "node_modules");
  let closeGuard: (() => void) | undefined;
  const removeSnapshot = () => {
    closeGuard?.();
    try {
      try {
        // Remove the junction itself before recursively removing the snapshot on Windows.
        unlinkSync(dependencyLink);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      rmSync(snapshot, { recursive: true, force: true, maxRetries: 3 });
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
    const dependencies = createRequire(import.meta.url).resolve.paths("markdown-it")
      ?.find(path => existsSync(join(path, "markdown-it", "package.json")));
    if (dependencies) {
      symlinkSync(dependencies, dependencyLink, "junction");
    }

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
