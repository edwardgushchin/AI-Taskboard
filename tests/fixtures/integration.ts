import assert from "node:assert/strict";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { projectChecks } from "../../src/desktop/project-check-settings.ts";
import { deslopBinary } from "../../src/desktop/deslop-please.ts";
import { reports } from "../../src/desktop/project-check-runner.ts";
import { confirmFixtureDraft, plannedDraft } from "./planned-draft.ts";

const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const options = { encoding: "utf8", windowsHide: true } as const;
export const skip = !existsSync(deslopBinary) && "Install deslop-please 0.3.0";
export const middle = "void 1;\nvoid 2;\nvoid 3;\n";
export const addition = "void 0;\n".repeat(1000);

export function fixture(t: TestContext, automatic = false) {
  const root = mkdtempSync(join(tmpdir(), "merge-check-"));
  const profile = join(root, "profile");
  const project = join(root, "board");
  const runs = new Set<string>();
  let watcher: ReturnType<typeof watch> | undefined;
  t.after(async () => {
    watcher?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
    assert.ok(!existsSync(root));
  });
  mkdirSync(profile);
  mkdirSync(project);
  const dir = reports(profile, project);
  watcher = watch(root, (_, file) => {
    if (file?.startsWith("deslop-")) {
      runs.add(file);
    }
  });
  const git = (...args: string[]) => execFileSync("git", args, { ...options, cwd: project }).trim();
  const env = {
    ...process.env, TMP: root, TEMP: root, TMPDIR: root,
    AI_TASKBOARD_CHECK_PROFILE: profile, NODE_COMPILE_CACHE: join(root, "cache"),
  };
  let executable = process.execPath;
  function useRuntime(path: string) {
    executable = path;
    Object.assign(env, { ELECTRON_RUN_AS_NODE: "1" });
  }
  function invoke(args: string[], input: unknown = {}) {
    return new Promise<any>((resolve, reject) => {
      const child = execFile(executable, [entry, "--project", project, "--json", ...args, "--stdin"], {
        ...options, env,
      }, (error, stdout, stderr) => {
        if (!stdout) {
          reject(error ?? new Error(stderr));
          return;
        }
        resolve(JSON.parse(stdout));
      });
      child.stdin!.end(JSON.stringify(input));
    });
  }
  async function cli(args: string[], input = {}, failure?: string) {
    const result = await invoke(args, input);
    assert.equal(result.error?.code, failure, args.join(" ") + " " + JSON.stringify(result.error));
    return result.data ?? result.error;
  }
  let version = 0;
  async function rule(seconds = 30, stages = ["merge"], patterns: string[] = [], reuseReview = false, index = 0) {
    await projectChecks(profile, () => project, project, { version, index, rule: {
      name: index ? "Additional" : "Compatibility", program: "deslop-please", args: [],
      cwd: ".", patterns, stages, mode: "required", seconds, ...(reuseReview ? { reuseReview } : {}),
    } }, async () => true);
    version++;
  }
  async function setup(edit = true) {
    git("init", "-b", "main");
    git("config", "maintenance.auto", "false");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(project, "local"), "clean");
    writeFileSync(join(project, "app.ts"), middle);
    git("add", ".");
    git("commit", "-m", "initial");
    await cli(["init"]);
    await cli(["settings"], { reviewMode: automatic ? "reviewer" : "human", autoMode: automatic });
    const { id } = await cli(["create"], plannedDraft({ title: "Integrate" }));
    confirmFixtureDraft(project, id);
    await cli(["approve", id]);
    if (automatic) {
      await cli(["auto-queue"], { revision: 0, paused: true, hold: [id] });
    }
    const { worktree } = await cli(["start", id, "--compact"], { actor: "user" });
    if (edit) {
      writeFileSync(join(worktree, "app.ts"), addition + middle);
    }
    async function submit() {
      const { token } = await cli(["preview", id, "--compact"]);
      return cli(["submit", id], { token, message: "fix: integrate", summary: "Updated", checks: ["Checked"] });
    }
    return { id, worktree, submit };
  }
  function saved() {
    return readdirSync(dir).filter(name => name.startsWith("merge-")).flatMap(name => {
      const file = join(dir, name, "results.json");
      const entries = JSON.parse(readFileSync(file, "utf8"));
      return entries.map((item: any) => {
        const { snapshot, exitCode, id } = item.report;
        t.diagnostic(JSON.stringify({ ...snapshot, exitCode, id }));
        return { item, entries, file };
      });
    });
  }
  async function started(count: number) {
    for (let i = 0; i < 600 && runs.size < count; i++) {
      await wait(50);
    }
    assert.equal(runs.size, count);
  }
  function disposed(count: number) {
    assert.equal(runs.size, count);
    assert.ok(!readdirSync(dir).some(name => name.endsWith(".pending")));
    for (const name of runs) {
      assert.ok(!existsSync(join(root, name)));
    }
    assert.ok(!readdirSync(root).some(name => name.startsWith("taskboard-refs-")));
    t.diagnostic("Analyzer runs=" + runs.size + " remaining=0");
  }
  return { setup, project, env, git, cli, invoke, rule, runs, saved, started, disposed, useRuntime };
}

export async function watchUntil(project: string, env: NodeJS.ProcessEnv,
  ready: (card: (key: string) => import("../../src/cli/model.ts").Task | undefined) => Promise<boolean>) {
  const child = spawn(process.execPath, [entry,
    "--project", project, "--json", "watch", "--compact"], { env, windowsHide: true });
  const closed = once(child, "close");
  const timeout = setTimeout(() => child.kill(), 90000);
  const lines = createInterface({ input: child.stdout });
  let errors = "";
  child.stderr.on("data", data => {
    errors += data;
  });
  try {
    for await (const line of lines) {
      const result = JSON.parse(line);
      assert.ok(result.ok, result.error?.message);
      const card = (key: string) => result.data.tasks.find((task: { id: string }) => task.id === key);
      if (await ready(card)) {
        return;
      }
    }
    assert.fail(errors);
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.kill();
    await closed;
  }
}
