import { constants, cpSync, existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

// Keep the recoverable junction, but give each running application its own CLI packages.
export function snapshotDependencies(source: string, snapshot: string): void {
  const modules = join(snapshot, "runtime", "node_modules");
  const copied = new Map<string, string>();
  function copy(name: string, parent: string): void {
    if (!/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name)) {
      throw new Error("Invalid CLI dependency name");
    }
    const paths = createRequire(join(parent, "package.json")).resolve.paths(name);
    const base = paths?.find(path => existsSync(join(path, name, "package.json")));
    if (!base) {
      throw new Error("Missing " + name + ". Restore project dependencies and restart AI Taskboard.");
    }
    const directory = join(base, name);
    const destination = join(modules, name);
    if (copied.has(name)) {
      if (copied.get(name) !== directory) {
        throw new Error("Conflicting CLI dependency versions for " + name);
      }
      return;
    }
    copied.set(name, directory);
    cpSync(directory, destination, {
      recursive: true,
      dereference: true,
      mode: constants.COPYFILE_FICLONE,
      filter: path => path !== join(directory, "node_modules"),
    });
    const manifest = JSON.parse(readFileSync(join(destination, "package.json"), "utf8"));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      copy(dependency, directory);
    }
  }
  for (const name of ["markdown-it", "fflate", "semver"]) {
    copy(name, source);
  }
  symlinkSync(modules, join(snapshot, "node_modules"), "junction");
}

export function linkDesktopPackages(source: string, snapshot: string): void {
  const modules = join(snapshot, "runtime", "node_modules");
  // Lazy desktop integrations can include native binaries and models. They are never loaded by the CLI.
  for (const name of ["@huggingface", "@openai", "playwright-core", "prismjs"]) {
    const paths = createRequire(join(source, "package.json")).resolve.paths(name);
    const base = paths?.find(path => existsSync(join(path, name)));
    if (base) {
      symlinkSync(join(base, name), join(modules, name), "junction");
    }
  }
}

// Electron on Windows can follow junctions during recursive rm, even inside a partial snapshot.
// Never recurse through a link or pass a directory containing links to recursive deletion.
export function removeSourceSnapshot(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    unlinkSync(path);
    return;
  }
  for (const name of readdirSync(path)) {
    removeSourceSnapshot(join(path, name));
  }
  rmdirSync(path);
}
