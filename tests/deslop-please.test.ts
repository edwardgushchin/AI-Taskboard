import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { deslopBinary, deslopReview } from "../src/desktop/deslop-please.ts";

const signal = new AbortController().signal;

function fixture(t: TestContext) {
  const project = mkdtempSync(join(tmpdir(), "deslop test "));
  t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: project, encoding: "utf8", windowsHide: true,
  }).trim();
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  return { project, git, commit };
}

test("independent review skips unrelated changes and distinguishes a missing linter", async () => {
  const review = {
    id: "T-0001", revision: 4, targetHead: "HEAD", submitted: "HEAD",
    paths: ["README.md", "Game.cs", "app.css", "api.d.ts"],
  };
  assert.equal(await deslopReview(".", review, signal), undefined);
  for (const path of ["a.d.js", "a.tsx", "a.rs", "a.go", "a.py", "a.swift", "a.java", "a.kt", "a.h", "a.hh", "a.hxx"]) {
    const result = await deslopReview(".", { ...review, paths: [path] }, signal, join(tmpdir(), "absent-deslop-please"));
    assert.equal(result?.status, "unavailable", path);
  }
});

test("deslop compares committed trees and serves only new findings for the reviewed submission", {
  skip: !existsSync(deslopBinary) && "Install deslop-please as described in docs/how-to/development.md",
}, async t => {
  const { project, git, commit } = fixture(t);
  const manifest = join(project, "package.json");
  writeFileSync(manifest, '{"name":"ai-taskboard"}');
  const long = "void 0;\n".repeat(2001);
  writeFileSync(join(project, "old.ts"), long);
  const targetHead = commit();
  writeFileSync(join(project, "new.js"), long);
  const submitted = commit();
  const review = { id: "T-0001", revision: 4, targetHead, submitted, paths: ["new.js"] };
  writeFileSync(join(project, "new.js"), "throw Error('dirty worktree');");
  const before = git("diff");
  const report = await deslopReview(project, review, signal);
  assert.ok(report && "artifact" in report, JSON.stringify(report));
  const args = { ...report.artifact, id: review.id, revision: review.revision };
  const page = report.read(args);
  assert.ok(page);
  assert.equal(createHash("sha256").update(page.text).digest("hex"), args.sha256);
  const data = JSON.parse(page.text);
  assert.equal(data.targetHead, targetHead);
  assert.equal(data.submitted, submitted);
  assert.equal(data.version, "0.3.0");
  assert.equal(data.findings.length, 1);
  const [finding] = data.findings;
  assert.equal(finding.lint, "long-file");
  assert.equal(finding.file, "new.js");
  assert.equal(finding.line, 1);
  assert.match(finding.message, /2001/);
  assert.equal(report.read({ ...args, revision: 5 }), undefined);
  assert.equal(report.read({ ...args, sha256: "0".repeat(64) }), undefined);
  assert.equal(git("diff"), before);
  assert.equal((await deslopReview(project, review, signal, deslopBinary, 1))?.status, "timeout");
  writeFileSync(manifest, "{");
  const failed = await deslopReview(project, { ...review, submitted: commit() }, signal);
  assert.equal(failed?.status, "failed");
  assert.ok(failed && !("artifact" in failed));
});

test("mixed nested projects compare each language independently without package.json or builds", {
  skip: !existsSync(deslopBinary) && "Install deslop-please as described in docs/how-to/development.md",
}, async t => {
  const { project, commit } = fixture(t);
  const write = (path: string, content: string) => {
    const file = join(project, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const sentinel = join(project, "executed");
  write("StellarDown/Cargo.toml", '[workspace]\nmembers = ["crates/game"]');
  write("StellarDown/crates/game/Cargo.toml", '[package]\nname = "game"\nversion = "1.0.0"\n[dependencies]\nabsent = "1"');
  write("StellarDown/crates/game/build.rs", 'fn main() { std::fs::write(' + JSON.stringify(sentinel) + ', "bad").unwrap(); }');
  write("StellarDown/.cargo/config.toml", '[build]\nrustc-wrapper = "missing"');
  write("native/main.cc", '#include "old.h"\n#include "new.h"\n');
  write("StellarDown/crates/game/src/lib.rs", "mod old;\n");
  const samples = [
    ["typescript", "app/new.ts"], ["javascript", "app/new.js"],
    ["rust", "StellarDown/crates/game/src/new.rs"], ["go", "service/new.go"],
    ["python", "tools/new.py"], ["swift", "mobile/Sources/new.swift"],
    ["java", "android/src/main/java/new.java"], ["kotlin", "android/src/main/kotlin/new.kt"],
    ["cpp", "native/new.h"], ["cpp", "native/new.hpp"], ["cpp", "native/new.cpp"],
  ];
  const long = (file: string) => (file.endsWith(".py") ? "# line\n" : "// line\n").repeat(2001);
  for (const [, file] of samples) {
    write(file.replace("new.", "old."), long(file));
  }
  const targetHead = commit();
  for (const [, file] of samples) {
    write(file, long(file));
  }
  write("StellarDown/crates/game/src/lib.rs", "mod old;\nmod new;\n");
  const paths = samples.map(([, file]) => file);
  const review = { id: "T-0002", revision: 1, paths, targetHead, submitted: commit() };
  const snapshots = () => readdirSync(tmpdir()).filter(name => name.startsWith("deslop-"));
  const before = snapshots();
  const result = await deslopReview(project, review, signal);
  assert.ok(result && "artifact" in result, JSON.stringify(result));
  const read = (report: typeof result) => {
    assert.ok(report && "artifact" in report);
    const page = report.read({ ...report.artifact, id: review.id, revision: review.revision });
    assert.ok(page);
    return JSON.parse(page.text);
  };
  const data = read(result);
  assert.deepEqual(data.failures, {});
  assert.deepEqual(data.findings.map((d: { language: string; file: string }) => [d.language, d.file]).sort(), samples.sort());
  for (const finding of data.findings) {
    assert.equal(finding.line, 1);
    assert.equal(finding.lint, "long-file");
  }
  const rust = await deslopReview(project, { ...review, paths: ["StellarDown/crates/game/src/new.rs"] }, signal);
  assert.ok(rust && "artifact" in rust);
  assert.deepEqual(read(rust).findings, data.findings.filter((d: { language: string }) => d.language === "rust"));

  write("package.json", "{");
  const partial = await deslopReview(project, { ...review, submitted: commit(), paths: ["app/new.ts", "native/new.h"] }, signal);
  assert.ok(partial && "artifact" in partial);
  assert.deepEqual(read(partial).failures, { typescript: "failed" });
  assert.equal(read(partial).findings.length, 3);
  const controller = new AbortController();
  const pending = assert.rejects(deslopReview(project, review, controller.signal), { name: "AbortError" });
  try {
    await t.waitFor(() => snapshots().some(name => !before.includes(name) && existsSync(join(tmpdir(), name, "typescript"))),
      { timeout: 15_000, interval: 5 });
  } finally {
    controller.abort();
    await pending;
  }
  assert.deepEqual(snapshots(), before);
  assert.equal(existsSync(sentinel), false);
});
