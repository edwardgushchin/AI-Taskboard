import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { previewChecks } from "../src/desktop/project-check-runner.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";

test("executor snapshot channel verifies each CLI call and retires old launches", async t => {
  const folder = mkdtempSync(join(tmpdir(), "taskboard executor "));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(folder, "board");
  mkdirSync(project);
  const env = { ...process.env, NODE_COMPILE_CACHE: join(folder, "cache") };
  const options = { cwd: project, windowsHide: true, encoding: "utf8" as const, env };
  execFileSync("git", ["init", "-b", "main"], options);
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "commit", "--allow-empty", "-m", "Base"], options);
  const root = join(folder, "snapshot");
  cpSync(new URL("../src", import.meta.url), join(root, "src"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  const modules = fileURLToPath(import.meta.resolve("markdown-it")).split("node_modules")[0] + "node_modules";
  symlinkSync(modules, join(root, "node_modules"), "junction");
  const entry = join(root, "src", "cli", "main.ts");
  const desktop = join(root, "src", "desktop");
  const guard: typeof import("../src/desktop/cli-snapshot.ts") =
    await import(pathToFileURL(join(desktop, "cli-snapshot.ts")).href);
  const { taskboardCliLaunch }: typeof import("../src/desktop/codex.ts") =
    await import(pathToFileURL(join(desktop, "codex.ts")).href);
  const close = await guard.captureCliSnapshot();
  const launch = (channel?: ReturnType<typeof guard.openExecutorChannel>) =>
    taskboardCliLaunch(join(folder, "absent"), entry, channel);
  function call([command, ...args]: string[], operation: string[], input?: object) {
    return new Promise<any>((resolve, reject) => {
      const flags = input ? ["--stdin"] : [];
      const child = execFile(command, [...args, "--project", project, "--json", ...operation, ...flags],
        options, (error, stdout, stderr) => {
          try {
            const result = JSON.parse(stdout);
            assert.equal(error?.code ?? 0, result.ok ? 0 : 1, stderr);
            resolve(result);
          } catch (cause) {
            reject(new Error(stderr || stdout, { cause }));
          }
        });
      child.stdin?.end(JSON.stringify(input));
    });
  }
  try {
    const first = guard.openExecutorChannel(folder);
    const cli = launch(first);
    const run = async (args: string[], input?: object) => {
      const result = await call(cli, args, input);
      assert.ok(result.ok, JSON.stringify(result));
      return result.data;
    };
    await run(["init"]);
    const { id } = await run(["create"], plannedDraft({ title: "Check CLI" }));
    confirmFixtureDraft(project, id);
    await run(["approve", id]);
    const { worktree } = await run(["start", id]);
    writeFileSync(join(worktree, "change.txt"), "preview");
    rmSync(join(desktop, "cli-preflight.ts"));
    const before = await run(["show", id, "--compact"]);
    assert.ok(existsSync(join(desktop, "cli-preflight.ts")));
    assert.deepEqual(await run(["messages", id]), []);
    const preview = await run(["preview", id, "--compact"]);
    const listing = await previewChecks(folder, project, id)({});
    assert.deepEqual(listing, { ok: true, data: { token: preview.token, tree: preview.tree, names: [] } });
    assert.equal((await call(launch(), ["show", id])).data.revision, before.revision);
    const edit = ["progress", id];
    const input = { summary: "Must not apply", nextStep: "Stop" };
    const damaged = join(desktop, "cli-preflight.ts");
    rmSync(damaged);
    mkdirSync(damaged);
    const refused = await call(cli, edit, input);
    assert.equal(refused.error.code, "CLI_UNAVAILABLE");
    assert.match(refused.error.message, /Cannot verify/);
    rmSync(damaged, { recursive: true });
    assert.deepEqual(readdirSync(first.requests), []);
    first.close();
    assert.equal(existsSync(first.replies), false);
    const second = guard.openExecutorChannel(folder);
    const stale = await call(cli, edit, input);
    assert.equal(stale.error.code, "CLI_UNAVAILABLE");
    assert.match(stale.error.message, /fresh CLI launch/);
    const after = await call(launch(second), ["show", id, "--compact"]);
    assert.deepEqual(after.data, before);
    assert.ok(existsSync(damaged));
    assert.deepEqual(readdirSync(second.replies), []);
    close();
    assert.equal(existsSync(second.replies), false);
    assert.deepEqual(readdirSync(second.requests), []);
  } finally {
    if (guard.snapshotEndpoint) {
      close();
    }
  }
});
