import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { dependencyFailure } from "../src/cli/dependency-failure.ts";
import { snapshotDependencies } from "../src/desktop/snapshot-dependencies.ts";
import { confirmFixtureDraft, plannedDraft } from "./fixtures/planned-draft.ts";

test("only safe dependency names survive CLI startup diagnostics", () => {
  for (const name of ["markdown-it", "@scope/package-name"]) {
    const message = dependencyFailure("ERR_MODULE_NOT_FOUND: Cannot find package '" + name + "' imported from /private/token");
    assert.ok(message);
    assert.ok(message.includes(name));
    assert.match(message, /restart/);
    assert.doesNotMatch(message, /private|token/);
  }
  assert.match(dependencyFailure("MODULE_NOT_FOUND: Cannot find module 'C:/private/module.cjs'")!, /module.cjs/);
  assert.match(dependencyFailure("MODULE_NOT_FOUND: Cannot find package 'secret?token=123'")!, /unknown module/);
  assert.equal(dependencyFailure("unrelated error with secret"), undefined);
});

test("Electron cleanup preserves external packages in complete and partial snapshots", t => {
  const root = mkdtempSync(join(tmpdir(), "cli-cleanup-"));
  t.after(() => rmSync(root, { recursive: true, maxRetries: 3 }));
  const electron = createRequire(import.meta.url)("electron") as string;
  const probe = join(root, "node_modules/prismjs/probe.txt");
  mkdirSync(join(root, "node_modules/prismjs"), { recursive: true });
  writeFileSync(probe, "original");
  const script = join(root, "check.mjs");
  const module = new URL("../src/desktop/snapshot-dependencies.ts", import.meta.url);
  writeFileSync(script, `
    import { linkDesktopPackages, removeSourceSnapshot } from "${module.href}";
    import { mkdirSync, symlinkSync } from "node:fs";
    import { join } from "node:path";
    const snapshot = join(import.meta.dirname, "snapshot");
    const modules = join(snapshot, "runtime/node_modules");
    mkdirSync(modules, { recursive: true });
    try {
      if (process.argv.includes("complete")) {
        symlinkSync(modules, join(snapshot, "node_modules"), "junction");
      }
      linkDesktopPackages(import.meta.dirname, snapshot);
      symlinkSync(modules, join(snapshot, "extra-link"), "junction");
    } finally {
      removeSourceSnapshot(snapshot);
    }
  `);
  for (const mode of ["complete", "partial"]) {
    execFileSync(electron, [script, mode], {
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    assert.ok(!existsSync(join(root, "snapshot")));
    assert.equal(readFileSync(probe, "utf8"), "original");
  }
});

test("source snapshots isolate approval and recover a failed submission worker", async t => {
  const root = mkdtempSync(join(tmpdir(), "cli isolation "));
  t.after(() => {
    rmSync(root, { recursive: true, maxRetries: 3 });
    assert.ok(!existsSync(root));
  });
  const source = join(root, "source");
  const board = join(root, "board");
  mkdirSync(board);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: board, windowsHide: true, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@example.invalid");
  git("commit", "--allow-empty", "-qm", "test: init");

  snapshotDependencies(process.cwd(), source);
  const launch = async (name: string) => {
    const profile = join(root, name);
    cpSync("src", join(profile, "src"), { recursive: true });
    cpSync("package.json", join(profile, "package.json"));
    snapshotDependencies(source, profile);
    return import(pathToFileURL(join(profile, "src/desktop/cli.ts")).href) as Promise<typeof import("../src/desktop/cli.ts")>;
  };
  const first = await launch("first");
  const second = await launch("second");
  const run = async <T = { id: string; status: string; revision: number }>(args: string[], input?: unknown) => {
    const reply = await first.callCli<T>(board, args, input);
    assert.ok(reply.ok, JSON.stringify(reply));
    return reply.data;
  };
  await run(["init"]);
  const { id } = await run(["create"], plannedDraft({ title: "Recover" }));
  confirmFixtureDraft(board, id);
  const { revision } = await run(["show", id]);
  const approve = { actor: "user", revision };
  const original = join(source, "node_modules", "markdown-it");
  renameSync(original, original + ".ignored");
  const secondPackage = join(root, "second/node_modules/markdown-it");
  renameSync(secondPackage, secondPackage + ".ignored");
  const failed = await second.callCli(board, ["approve", id], approve);
  assert.ok(!failed.ok);
  assert.equal(failed.error.code, "CLI_UNAVAILABLE");
  assert.match(failed.error.message, /ERR_MODULE_NOT_FOUND.*markdown-it.*restart/);
  assert.ok(!JSON.stringify(failed).includes("cli isolation"));
  assert.equal((await run(["show", id])).revision, revision);
  assert.equal((await run(["approve", id], approve)).status, "ready");
  renameSync(secondPackage + ".ignored", secondPackage);
  const stale = await second.callCli(board, ["approve", id], approve);
  assert.ok(!stale.ok);
  assert.equal(stale.error.code, "REVISION_CONFLICT");
  assert.equal((await run(["show", id])).revision, revision + 1);
  renameSync(original + ".ignored", original);
  const { worktree } = await run<{ worktree: string }>(["start", id]);
  const file = join(worktree, "result.txt");
  writeFileSync(file, "preserved");
  const { token } = await run<{ token: string }>(["preview", id]);
  const input = { token, message: "test: keep work", summary: "Recovered", checks: ["Verified"] };
  // Fail before the worker can produce JSON, after the submit process has loaded its imports.
  const entry = first.entry;
  const saved = readFileSync(entry, "utf8");
  writeFileSync(entry, saved.replace("void import", 'if (process.argv.includes("submission-index-worker")) await import("@fixture/missing");\nvoid import'));
  const failure = await first.callCli(board, ["submit", id], input);
  assert.ok(!failure.ok);
  assert.equal(failure.error.code, "CLI_UNAVAILABLE");
  assert.match(failure.error.message, /ERR_MODULE_NOT_FOUND.*@fixture\/missing/);
  assert.ok(!JSON.stringify(failure).includes("cli isolation"));
  assert.equal(readFileSync(file, "utf8"), "preserved");
  assert.equal((await run(["show", id])).status, "in_progress");
  writeFileSync(entry, saved);
  assert.equal((await run(["submit", id], input)).status, "review");
  assert.equal(git("-C", worktree, "rev-list", "--count", "HEAD").trim(), "2");
});
