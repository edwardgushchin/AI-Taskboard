import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { boardActions } from "../src/desktop/board-actions.ts";
import { dispatchDesktopAction } from "../src/desktop/desktop-actions.ts";
import { serveDesktopRestart } from "../src/desktop/desktop-restart.ts";
import { cliProjectChecks, planProjectChecks, projectChecks } from "../src/desktop/project-check-settings.ts";
import { projectIdentity } from "../src/desktop/project-tabs.ts";
import { plannedDraft } from "./fixtures/planned-draft.ts";

const rust = {
  name: "Rust", mode: "required", stages: ["review", "merge"], cwd: ".", program: "cargo",
  args: ["test", "--package", "a b"], seconds: 120, patterns: ["**/*.rs", "src/**/*.rs"],
};
const yes = async () => true;
const unexpected = async () => assert.fail("Unexpected confirmation");

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "project-checks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profile");
  const project = join(root, "first board");
  const other = join(root, "second");
  for (const path of [profile, project, other]) {
    mkdirSync(path);
  }
  const read = () => projectChecks(profile, () => project, project, undefined, unexpected);
  const save = (rule: unknown, version = 0, index = 0) =>
    projectChecks(profile, () => project, project, { version, index, rule }, yes);
  return { profile, project, other, read, save };
}

test("review credit is opt-in per project and required two-stage rule", async t => {
  const { profile, other, save, read } = fixture(t);
  const second = { ...rust, name: "Other" };
  await save(rust);
  await save(second, 1, 1);
  const enabled = { ...rust, reuseReview: true };
  for (const changes of [
    { mode: "off" }, { mode: "advisory" }, { stages: ["review"] }, { stages: ["merge"] },
    { reuseReview: "true" }, { reuseReview: 1 }, { reuseReview: null },
  ]) {
    await assert.rejects(save({ ...enabled, ...changes }, 2));
  }
  await save(enabled, 2);
  assert.deepEqual(await read(), { version: 3, rules: [enabled, second] });
  await projectChecks(profile, () => other, other, { version: 0, index: 0, rule: rust }, yes);
  assert.deepEqual((await projectChecks(profile, () => other, other, undefined, unexpected))?.rules, [rust]);
  await save({ ...rust, reuseReview: false }, 3);
  assert.deepEqual(await read(), { version: 4, rules: [rust, second] });
});

function cli(project: string, command: string, input: object) {
  const stdout = execFileSync(process.execPath, ["src/cli/main.ts", "--project", project, "--json", command, "--stdin"],
    { encoding: "utf8", input: JSON.stringify(input), windowsHide: true });
  return JSON.parse(stdout).data;
}

test("CLI binds owner consent to a single edit, project, profile and saved state", async t => {
  const { project, other, profile, read } = fixture(t);
  cli(project, "init", {});
  cli(other, "init", {});
  const marker = join(project, ".tasks", "review-checks.json");
  const preview = async (request: Record<string, unknown>) => {
    const plan = await cliProjectChecks(profile, project, "preview", request, unexpected);
    assert.ok(plan && "token" in plan);
    return { ...request, token: plan.token };
  };
  const add = await preview({ version: 0, index: 0, rule: rust });
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(profile, "project-checks")), false);
  await assert.rejects(cliProjectChecks(profile, other, "apply", add, unexpected), /preview/);
  await assert.rejects(cliProjectChecks(other, project, "apply", add, unexpected), /preview/);
  await assert.rejects(cliProjectChecks(profile, project, "apply", {
    ...add, rule: { ...rust, mode: "off" },
  }, unexpected), /preview/);
  const input = join(profile, "request.json");
  writeFileSync(input, JSON.stringify(add));
  const piped = spawnSync(process.execPath, [
    "src/cli/main.ts", "--project", project, "--json", "project-checks", "apply",
    "--profile", profile, "--input-file", input,
  ], { encoding: "utf8", windowsHide: true, input: "APPLY\n" });
  assert.equal(JSON.parse(piped.stdout).error.code, "CONFIRMATION_REQUIRED");
  assert.equal(await cliProjectChecks(profile, project, "apply", add, async () => false), null);
  assert.equal(existsSync(marker), false);
  await cliProjectChecks(profile, project, "apply", add, yes);
  await assert.rejects(cliProjectChecks(profile, project, "apply", add, unexpected));
  const edit = await preview({ version: 1, index: 0, rule: { ...rust, seconds: 42 } });
  await assert.rejects(cliProjectChecks(profile, project, "apply", edit, async () => {
    const saved = JSON.parse(fs.readFileSync(marker, "utf8"));
    writeFileSync(marker, JSON.stringify({ ...saved, fingerprint: "changed" }));
    return true;
  }));
  assert.equal((await read())?.rules[0].seconds, rust.seconds);
  await assert.rejects(cliProjectChecks(profile, project, "apply", edit, unexpected), /preview/);
  const fresh = await preview({ version: 1, index: 0, rule: { ...rust, seconds: 42 } });
  await cliProjectChecks(profile, project, "apply", fresh, yes);
  assert.equal((await read())?.rules[0].seconds, 42);
  const remove = await preview({ version: 2, index: 0, rule: null });
  await cliProjectChecks(profile, project, "apply", remove, yes);
  assert.deepEqual(await read(), { version: 3, rules: [] });
});

test("CLI moves only selected directories and literal mask prefixes without migrating on preview", async t => {
  const { project, profile, save, read } = fixture(t);
  cli(project, "init", {});
  const marker = join(project, ".tasks", "review-checks.json");
  mkdirSync(join(project, "src"));
  mkdirSync(join(project, "lib"));
  const rule = { ...rust, cwd: "src", patterns: ["src/**/*.rs", "src-old/**", "**/Cargo.toml"] };
  const other = { ...rule, name: "Other", mode: "advisory" };
  await save(rule);
  await save(other, 1, 1);
  rmSync(marker);
  const move = { version: 2, from: "src", to: "lib", indices: [0] };
  for (const indices of [["0a"], ["0x0"], [0, 0], [2], []]) {
    await assert.rejects(cliProjectChecks(profile, project, "preview", { ...move, indices }, unexpected));
  }
  const plan = await cliProjectChecks(profile, project, "preview", move, unexpected);
  assert.ok(plan && "token" in plan);
  assert.equal(plan.before.status, "unbound");
  assert.equal(existsSync(marker), false);
  await cliProjectChecks(profile, project, "apply", { ...move, token: plan.token }, yes);
  assert.deepEqual((await read())?.rules, [
    { ...rule, cwd: "lib", patterns: ["lib/**/*.rs", "src-old/**", "**/Cargo.toml"] },
    other,
  ]);
});

test("relocation treats directory names as literals and preserves glob suffixes on subsequent moves", async t => {
  const { project, profile, save, read } = fixture(t);
  cli(project, "init", {});
  const folders = ["src", "app/[id]", "app/@(page)", "src"];
  for (const folder of folders) {
    mkdirSync(join(project, folder), { recursive: true });
  }
  const rule = { ...rust, cwd: "src", patterns: ["src/**/*.ts", "src/test?.js", "shared/**"] };
  await save(rule);
  for (const [index, to] of folders.slice(1).entries()) {
    const from = folders[index];
    const move = { version: index + 1, from, to, indices: [0] };
    const preview = await cliProjectChecks(profile, project, "preview", move, unexpected);
    assert.ok(preview && "token" in preview);
    await cliProjectChecks(profile, project, "apply", { ...move, token: preview.token }, yes);
    const saved = await read();
    assert.deepEqual(saved, preview.after);
    assert.ok(saved);
    assert.equal(saved.rules[0].cwd, to);
    assert.equal(saved.rules[0].mode, "required");
    const selected = (path: string) => planProjectChecks(saved.rules, [{ path }]).applicable.length;
    for (const path of [to + "/page.ts", to + "/inner/a.ts", to + "/test1.js", "shared/a"]) {
      assert.equal(selected(path), 1, path);
    }
    for (const path of [from + "/page.ts", "app/i/page.ts", "app/page/page.ts", to + "/test12.js"]) {
      assert.equal(selected(path), 0, path);
    }
  }
  assert.deepEqual((await read())?.rules, [rule]);
  mkdirSync(join(project, "{a,b}"));
  const unsupported = { version: 4, from: "src", to: "{a,b}", indices: [0] };
  await assert.rejects(cliProjectChecks(profile, project, "preview", unsupported, unexpected), /braces/);
  assert.deepEqual(await read(), { version: 4, rules: [rule] });
  const root = await cliProjectChecks(profile, project, "preview", { ...unsupported, to: "." }, unexpected);
  assert.ok(root && "after" in root);
  assert.deepEqual(root.after.rules[0].patterns, ["**/*.ts", "test?.js", "shared/**"]);
});

test("failed profile replacement restores the previous board fingerprint", async t => {
  const { project, profile, save, read } = fixture(t);
  cli(project, "init", {});
  const marker = join(project, ".tasks", "review-checks.json");
  const before = await save(rust);
  const fingerprint = fs.readFileSync(marker, "utf8");
  const renameSyncOriginal = fs.renameSync;
  const replace = t.mock.method(fs, "renameSync", (source: string, destination: string) => {
    if (destination.startsWith(profile)) {
      throw new Error("profile write denied");
    }
    renameSyncOriginal(source, destination);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(save(null, 1), /profile write denied/);
  } finally {
    replace.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(fs.readFileSync(marker, "utf8"), fingerprint);
  assert.deepEqual(await read(), before);
});

test("different roots with the same device and inode do not inherit trusted rules", async t => {
  const { profile, project, other, read, save } = fixture(t);
  const original = await save(rust);
  const identity = projectIdentity(project);
  const moved = join(other, "replacement");

  // Renaming on the same volume preserves dev:ino without relying on inode allocation order.
  renameSync(project, moved);
  assert.equal(projectIdentity(moved), identity);
  assert.deepEqual(await projectChecks(profile, () => moved, moved, undefined, unexpected), {
    version: 0, rules: [],
  });
  const rule = { ...rust, program: "another", mode: "off" };
  await projectChecks(profile, () => moved, moved, { index: 0, version: 0, rule }, yes);
  renameSync(moved, project);
  assert.deepEqual(await read(), original);
});

test("aliases share the canonical root but an inode-only file cannot authorize commands", async t => {
  const { profile, project, other, read, save } = fixture(t);
  const dir = join(profile, "project-checks");
  mkdirSync(dir);
  const legacy = createHash("sha256").update(projectIdentity(project)).digest("hex");
  writeFileSync(join(dir, legacy + ".json"), JSON.stringify({ version: 1, rules: [rust] }));
  assert.deepEqual(await read(), { version: 0, rules: [] });

  const saved = await save({ ...rust, mode: "advisory" });
  const alias = join(other, "alias");
  symlinkSync(project, alias, "junction");
  assert.deepEqual(await projectChecks(profile, () => alias, alias, undefined, unexpected), saved);
});

test("replacing a directory at the same path invalidates an outstanding confirmation", async t => {
  const { profile, project, other, read, save } = fixture(t);
  await save(rust);
  const request = { version: 1, index: 0, rule: null };
  await assert.rejects(projectChecks(profile, () => project, project, request, async () => {
    renameSync(project, join(other, "old"));
    mkdirSync(project);
    return true;
  }));
  assert.deepEqual(await read(), { version: 0, rules: [] });
});

test("old boards start empty and two project profiles survive a process restart", async t => {
  const { profile, project, other, read, save } = fixture(t);
  for (const path of [project, other]) {
    cli(path, "init", { git: false });
  }
  const legacy = cli(project, "settings", { name: "First", reviewMode: "human" });
  assert.deepEqual(await read(), { rules: [], version: 0 });
  await save(rust);
  const marker = join(other, "ran");
  const rule = { ...rust, mode: "advisory", program: process.execPath, args: ["-e", "require('fs').writeFileSync('ran','')"] };
  await projectChecks(profile, () => other, other, { index: 0, version: 0, rule }, yes);
  for (const [path, expected] of [[project, rust], [other, rule]] as const) {
    const result = execFileSync(process.execPath, ["--input-type=module", "-e", [
      "import { projectChecks } from './src/desktop/project-check-settings.ts';",
      "const [, profile, project] = process.argv;",
      "console.log(JSON.stringify(await projectChecks(profile, () => project, project)));",
    ].join("\n"), profile, path], { encoding: "utf8", windowsHide: true });
    assert.deepEqual(JSON.parse(result), { version: 1, rules: [expected] });
  }
  assert.deepEqual(cli(project, "settings", {}), legacy);
  assert.equal(existsSync(marker), false);
});

test("plan includes matching stages once, both rename sides and the deleted path", async t => {
  const { save } = fixture(t);
  const path = "src/generator/src/lib.rs";
  for (const [version, stages] of [["review"], ["merge"], ["review", "merge"]].entries()) {
    const saved = await save({ ...rust, stages: [...stages, ...stages] }, version);
    assert.ok(saved);
    for (const changes of [[{ path }, { path }], [{ oldPath: path, path: "README.md" }],
      [{ oldPath: "README.md", path }], [{ path, status: "deleted" }]]) {
      assert.deepEqual(planProjectChecks(saved.rules, changes), { applicable: [{ ...rust, stages }], skipped: [] });
    }
    assert.deepEqual(planProjectChecks(saved.rules, [{ path: "README.md" }]), {
      applicable: [], skipped: [{ name: "Rust", reason: "no-match" }],
    });
  }
  const off = await save({ ...rust, mode: "off" }, 3);
  assert.ok(off);
  assert.deepEqual(planProjectChecks(off.rules, [{ path }]), {
    applicable: [], skipped: [{ name: "Rust", reason: "disabled" }],
  });
  const all = { ...rust, name: "All", mode: "advisory", patterns: [] };
  const mixed = await save(all, 4, 1);
  assert.ok(mixed);
  assert.deepEqual(planProjectChecks(mixed.rules, [{ path: "README.md" }]).applicable, [all]);
});

test("reject a linked working directory outside the project", async t => {
  const { project, other, read, save } = fixture(t);
  const before = await save(rust);
  symlinkSync(other, join(project, "escape"), "junction");
  await assert.rejects(save({ ...rust, cwd: "escape" }, 1), /folder|папку/);
  assert.deepEqual(await read(), before);
});

test("invalid edits preserve previous settings and allow correction", async t => {
  const { project, read, save } = fixture(t);
  const before = await save(rust);
  for (const cwd of ["..", "../second", "..\\second", "/tmp", "C:\\", "missing"]) {
    await assert.rejects(save({ ...rust, cwd }, 1), /folder|папку/);
  }
  for (const seconds of [0, -1, 1.5, NaN, Infinity, "1e3", "3a", "0x10"]) {
    await assert.rejects(save({ ...rust, seconds }, 1), /seconds|секунд/);
  }
  for (const patch of [{ program: " " }, { args: [42] }, { program: "test\nrun" }, { mode: "force" },
    { stages: [] }, { stages: ["start"] }, { patterns: [null] }, { confirmed: true }]) {
    await assert.rejects(save({ ...rust, ...patch }, 1));
  }
  assert.deepEqual(await read(), before);
  mkdirSync(join(project, "src"));
  const corrected = await save({ ...rust, cwd: "src", seconds: 1 }, 1);
  assert.equal(corrected?.version, 2);
  assert.deepEqual(await save(null, 2), { version: 3, rules: [] });
});

test("card, manager, submitted file and spoofed IPC cannot replace owner rules", async t => {
  const { profile, project, other, read, save } = fixture(t);
  cli(project, "init", { git: false });
  const before = await save(rust);
  const request = { version: 1, index: 0, rule: { ...rust, mode: "off" } };
  const injection = { projectChecks: request };
  cli(project, "create", plannedDraft({ title: "Attempt", ...injection }));
  cli(project, "settings", injection);
  writeFileSync(join(project, "project-checks.json"), JSON.stringify(injection));
  const signal = t.signal;
  const act = boardActions(project, [], [], signal, unexpected, () => undefined, () => false,
    () => () => {}, async () => false, undefined, () => signal);
  assert.equal((await act("projectChecks", request)).ok, false);
  await assert.rejects(projectChecks(profile, () => other, project, request, unexpected));
  await assert.rejects(projectChecks(profile, () => project, project, { ...request, confirmed: true }, unexpected));
  assert.equal(await projectChecks(profile, () => project, project, request, async detail => {
    assert.deepEqual(JSON.parse(detail), { project, before: rust, after: request.rule });
    return false;
  }), null);
  assert.deepEqual(await read(), before);
});

test("a parallel save or tab switch during confirmation invalidates the edit", async t => {
  const { profile, project, other, read, save } = fixture(t);
  let active = project;
  const request = { version: 0, index: 0, rule: rust };
  await assert.rejects(projectChecks(profile, () => active, project, request, async () => {
    active = other;
    return true;
  }));
  const latest = { ...rust, mode: "advisory" };
  await assert.rejects(projectChecks(profile, () => project, project, request, async () => {
    await save(latest);
    return true;
  }));
  await assert.rejects(save(rust));
  assert.deepEqual(await read(), { version: 1, rules: [latest] });
});

test("Rust image changes accept only an explicit local tag or null in the owner CLI", async t => {
  const { project, profile, read } = fixture(t);
  for (const rustImage of ["--help", "repo", " repo:1", "repo:1\n", "repo:1 --pull", { tag: "repo:1" }, 1]) {
    await assert.rejects(cliProjectChecks(profile, project, "preview", { version: 0, rustImage }, unexpected),
      { code: "INVALID_INPUT" });
  }
  await assert.rejects(projectChecks(profile, () => project, project, { version: 0, rustImage: "repo:1" }, unexpected));
  const reset = await cliProjectChecks(profile, project, "preview", { version: 0, rustImage: null }, unexpected);
  assert.ok(reset && "token" in reset);
  assert.deepEqual(reset.after, { version: 1, rules: [] });
  assert.deepEqual(await read(), { version: 0, rules: [] });
});

test("desktop Rust consent is tied to the active board, preview and local image until commit", async t => {
  const { profile, project, other, read, save } = fixture(t);
  cli(project, "init", {});
  const initial = await save(rust);
  const edit = { version: 1, rustImage: "repo:1.100.1" };
  const id = "sha256:" + "1".repeat(64);
  let local = id;
  const inspect = async () => local;
  const plan = await cliProjectChecks(profile, project, "preview", edit, unexpected, inspect);
  assert.ok(plan && "token" in plan);
  const input = { ...edit, token: plan.token };
  let active: string | undefined = project;
  const request = (confirm: (detail: string) => Promise<boolean>, change: object = input) =>
    projectChecks(profile, () => active, project, change, confirm, inspect);
  const stale = { code: "STALE_SNAPSHOT" };
  await assert.rejects(request(unexpected, { ...input, confirmed: true }), { code: "INVALID_INPUT" });
  await assert.rejects(request(unexpected, { ...input, rustImage: "repo:other" }), stale);
  await assert.rejects(request(unexpected, { ...input, token: "wrong" }), stale);
  const altered = { ...input };
  await assert.rejects(request(async () => {
    altered.token = "changed";
    return true;
  }, altered), stale);
  await assert.rejects(projectChecks(other, () => project, project, input, unexpected, inspect));
  await assert.rejects(projectChecks(profile, () => other, other, input, unexpected, inspect));
  assert.equal(await request(async detail => {
    const prompt = JSON.parse(detail);
    assert.equal(prompt.project, project);
    assert.equal(prompt.profile, profile);
    assert.equal(prompt.before.tag, "ai-taskboard-rust:1.92");
    assert.deepEqual(prompt.after, { tag: edit.rustImage, id });
    assert.match(prompt.scope, /Cargo.*rust-architecture/);
    assert.deepEqual(await read(), initial);
    return false;
  }), null);
  for (const next of [other, undefined]) {
    await assert.rejects(request(async () => {
      active = next;
      return true;
    }), { code: next ? "BOARD_CHANGED" : "WINDOW_CLOSED" });
    active = project;
  }
  await assert.rejects(request(async () => {
    local = "sha256:" + "2".repeat(64);
    return true;
  }), stale);
  await assert.rejects(request(unexpected), stale);
  assert.deepEqual(await read(), initial);
  local = id;
  await assert.rejects(request(async () => {
    assert.deepEqual(await request(yes), plan.after);
    return true;
  }), stale);
  await assert.rejects(request(unexpected), stale);
  assert.deepEqual(await read(), plan.after);
  const shown = await cliProjectChecks(profile, project, "show", {}, unexpected);
  assert.ok(shown && "status" in shown);
  assert.deepEqual(shown.effectiveRustImage, plan.after.rustImage);
  assert.equal(shown.status, "bound");
  assert.deepEqual(plan.after.rules, initial?.rules);
  assert.deepEqual(await projectChecks(profile, () => other, other, undefined, unexpected), { version: 0, rules: [] });
});

test("CLI request forwards a checked reset to desktop and reports absence, cancellation and replay", async t => {
  const { profile, project, read } = fixture(t);
  cli(project, "init", {});
  const inspect = async () => "sha256:" + "3".repeat(64);
  const edit = { version: 0, rustImage: "repo:1" };
  const plan = await cliProjectChecks(profile, project, "preview", edit, unexpected, inspect);
  assert.ok(plan && "token" in plan);
  await cliProjectChecks(profile, project, "apply", { ...edit, token: plan.token }, yes, inspect);
  function run(action: string, input: object, exit = 0) {
    const args = ["src/cli/main.ts", "--project", project, "--profile", profile, "--json", "project-checks", action, "--stdin"];
    return new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, args, { windowsHide: true }, (error, stdout) => {
        if ((error?.code ?? 0) !== exit) {
          reject(error ?? new Error(stdout));
          return;
        }
        resolve(stdout);
      });
      child.stdin!.end(JSON.stringify(input));
    }).then(stdout => JSON.parse(stdout));
  }
  const reset = { version: 1, rustImage: null };
  const preview = await run("preview", reset);
  const input = { ...reset, token: preview.data.token };
  assert.equal((await run("request", input, 1)).error.code, "DESKTOP_CONTROL_UNAVAILABLE");
  let consent = false;
  const server = await serveDesktopRestart(profile, unexpected, undefined, async action => {
    assert.equal(action.action, "desktop");
    assert.equal(action.project, project);
    return dispatchDesktopAction(action.name, action.args, async (channel, selected, change) => {
      assert.equal(channel, "board:projectChecks");
      const data = await projectChecks(profile, () => project, selected, change, async detail => {
        const prompt = JSON.parse(detail);
        assert.equal(prompt.reset, true);
        assert.deepEqual(prompt.before, plan.after.rustImage);
        assert.equal(prompt.after.tag, "ai-taskboard-rust:1.92");
        return consent;
      }, inspect);
      return { ok: true, data };
    });
  });
  try {
    assert.deepEqual(await run("request", input), { ok: true, data: null });
    assert.deepEqual(await read(), plan.after);
    consent = true;
    assert.deepEqual(await run("request", input), { ok: true, data: preview.data.after });
    assert.equal((await run("request", input, 1)).error.code, "STALE_SNAPSHOT");
    assert.deepEqual(await read(), preview.data.after);
    const state = (await run("show", {})).data;
    assert.equal(state.version, 2);
    assert.equal(state.effectiveRustImage.tag, "ai-taskboard-rust:1.92");
  } finally {
    server.close();
  }
});
