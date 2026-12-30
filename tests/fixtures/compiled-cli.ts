import { cpSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { build, stop as stopEsbuild } from "esbuild";

const cliSource = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
let cliDirectory: string | undefined;
let cliEntry: Promise<string> | undefined;
export function fixtureCli() {
  if (cliEntry) {
    return cliEntry;
  }
  cliDirectory ??= mkdtempSync(join(realpathSync(tmpdir()), "taskboard-orchestrator-cli-"));
  const entry = join(cliDirectory, "cli", "main.mjs");
  cpSync(fileURLToPath(new URL("../../src/experts/", import.meta.url)), join(cliDirectory, "experts"), { recursive: true });
  cliEntry = build({
    entryPoints: [cliSource], outfile: entry, platform: "node", target: "node24", format: "esm", bundle: true,
    banner: { js: 'import { createRequire as setupRequire } from "node:module"; const require = setupRequire(import.meta.url);' },
  }).then(() => entry).finally(stopEsbuild);
  return cliEntry;
}

after(() => {
  if (cliDirectory) {
    rmSync(cliDirectory, { recursive: true, force: true, maxRetries: 5 });
    if (existsSync(cliDirectory)) {
      throw new Error("Temporary CLI directory remains after cleanup");
    }
  }
});
