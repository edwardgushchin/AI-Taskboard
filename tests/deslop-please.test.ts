import { compareLint } from "../src/desktop/lint-comparison.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { projectChecks } from "../src/desktop/project-check-settings.ts";
import { deslopBinary, deslopChecks, deslopReview } from "../src/desktop/deslop-please.ts";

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
  assert.equal((await deslopReview(".", review, signal)).status, "skipped");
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

const installed = { skip: !existsSync(deslopBinary) && "Install deslop-please 0.3.0" };
const rule: NonNullable<Parameters<typeof deslopReview>[1]["rule"]> = {
  name: "Static", program: "deslop-please", cwd: ".", args: [], seconds: 60,
  mode: "required", stages: ["review", "merge"], patterns: ["**/*.ts"],
};

test("required review and merge count unchanged A, new B and the clean tree", installed, async t => {
  const { project, git, commit } = fixture(t);
  const profile = mkdtempSync(join(tmpdir(), "check profile "));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const save = (version: number, mode: typeof rule.mode) => projectChecks(profile, () => project, project,
    { version, index: 0, rule: { ...rule, mode, cwd: "src" } }, async () => true);
  mkdirSync(join(project, "src"));
  const long = "void 0;\n".repeat(2001);
  writeFileSync(join(project, "outside.ts"), long);
  const a = join(project, "src/a.ts");
  const b = join(project, "src/b.ts");
  writeFileSync(a, long);
  const targetHead = commit();
  writeFileSync(b, long);
  const both = commit();
  const review = { id: "T-0003", revision: 5, targetHead, submitted: both, paths: ["src/b.ts"] };
  await save(0, "off");
  const [off] = await deslopChecks(project, review, signal, profile);
  assert.ok("reason" in off && off.reason === "disabled");
  await save(1, "advisory");
  const [advice] = await deslopChecks(project, review, signal, profile);
  assert.ok("text" in advice && !advice.blocking);
  assert.equal(JSON.parse(advice.text).findings[0].file, "src/b.ts");
  await save(2, "required");
  writeFileSync(b, "void 0;");
  const old = commit();
  writeFileSync(a, "void 0;");
  const clean = commit();
  let previous = "";
  for (const [submitted, total, newCount] of [[both, 2, 1], [old, 1, 0], [clean, 0, 0]] as const) {
    const tree = git("rev-parse", submitted + "^{tree}");
    for (const stage of ["review", "merge"] as const) {
      const [result] = await deslopChecks(project, {
        ...review, stage, submitted: stage === "merge" ? clean : submitted, tree,
      }, signal, profile);
      assert.ok("text" in result, JSON.stringify(result));
      assert.equal(result.complete, true);
      assert.equal(result.blocking, newCount > 0);
      assert.deepEqual([result.total, result.newCount], [total, newCount]);
      const report = JSON.parse(result.text);
      assert.equal(report.tree, tree);
      assert.equal(report.allFindings.length, total);
      if (total) {
        assert.ok(report.allFindings.some((d: { file: string; isNew: boolean }) => d.file === "src/a.ts" && !d.isNew));
      }
      const args = { ...result.artifact, id: review.id, revision: review.revision };
      assert.equal(result.read(args)?.text, result.text);
      assert.equal(result.read({ ...args, sha256: previous }), undefined);
      previous = args.sha256;
      t.diagnostic(JSON.stringify(report));
    }
  }
});

test("README-only changes trigger unfiltered required checks for review and merge", installed, async t => {
  const { project, git, commit } = fixture(t);
  writeFileSync(join(project, "old.ts"), "void 0;\n".repeat(2001));
  const targetHead = commit();
  writeFileSync(join(project, "README.md"), "Updated\n");
  const submitted = commit();
  const tree = git("rev-parse", submitted + "^{tree}");
  const missing = join(project, "absent-deslop-please");
  for (const stage of ["review", "merge"] as const) {
    const review = { id: "T-0006", revision: 1, paths: ["README.md"], targetHead, submitted, tree, stage };
    const filtered = await deslopReview(project, { ...review, rule }, signal, missing);
    assert.ok("reason" in filtered && filtered.reason === "no-match" && !filtered.blocking);
    const advisory = await deslopReview(project, {
      ...review, rule: { ...rule, mode: "advisory", patterns: [] },
    }, signal, missing);
    assert.ok("reason" in advisory && advisory.reason === "no-source" && !advisory.blocking);
    const required = await deslopReview(project, { ...review, rule: { ...rule, patterns: [] } }, signal);
    assert.equal(required.status, "passed", stage);
    assert.ok("text" in required && required.complete && !required.blocking);
    assert.deepEqual([required.total, required.newCount], [1, 0]);
    assert.equal(JSON.parse(required.text).allFindings[0].file, "old.ts");
    t.diagnostic(JSON.stringify({ stage, total: required.total, newCount: required.newCount, blocking: required.blocking }));
  }
});

test("disabled and unmatched checks skip before invoking the binary", async t => {
  const review = { id: "T-0004", revision: 1, targetHead: "HEAD", submitted: "HEAD", rule };
  const missing = join(tmpdir(), "absent-deslop-please");
  for (const [mode, path, reason] of [["off", "a.ts", "disabled"], ["required", "README.md", "no-match"]] as const) {
    const result = await deslopReview(".", { ...review, paths: [path], rule: { ...rule, mode } }, signal, missing);
    assert.ok("reason" in result && result.reason === reason && !result.blocking);
  }
  for (const [binary, status] of [[missing, "unavailable"], [process.execPath, "version-mismatch"]]) {
    const result = await deslopReview(".", { ...review, paths: ["a.ts"] }, signal, binary);
    assert.equal(result.status, status);
    assert.ok(result.blocking && "complete" in result && !result.complete);
    t.diagnostic(JSON.stringify(result));
  }
});

test("locationless diagnostics retain duplicates per language and malformed responses fail closed", installed, async t => {
  const { project, commit } = fixture(t);
  writeFileSync(join(project, "a.ts"), "void 0;");
  const targetHead = commit();
  const review = { id: "T-0005", revision: 1, targetHead, submitted: targetHead, paths: ["a.ts"], rule };
  const diagnostic = { lint: "rule", key: "a", message: "warning" };
  const output = (key: unknown) => JSON.stringify({ count: 2, diagnostics: [{ ...diagnostic, key }, { ...diagnostic, key }] });
  const valid = async () => output("a");
  const single = await deslopReview(project, review, signal, deslopBinary, undefined, valid);
  assert.ok("text" in single && !single.blocking && single.complete);
  assert.deepEqual([single.total, single.newCount], [2, 0]);
  assert.deepEqual(JSON.parse(single.text).allFindings, Array(2).fill({ ...diagnostic, language: "typescript", isNew: false }));
  writeFileSync(join(project, "other.rs"), "fn main() {}");
  const mixed = { ...review, submitted: commit() };
  for (const bad of ["{", output(1), output(null), output(undefined), output(" ")]) {
    const partial = await deslopReview(project, mixed, signal, deslopBinary, undefined,
      async (_, __, language) => language === "rust" ? bad : valid());
    assert.ok("text" in partial && partial.blocking && !partial.complete);
    assert.equal(partial.status, "failed");
    assert.deepEqual(partial.failures, { rust: "failed" });
    assert.equal(partial.total, 2);
    t.diagnostic(JSON.stringify({ bad, failures: partial.failures, total: partial.total, blocking: partial.blocking }));
  }
  const repaired = await deslopReview(project, mixed, signal, deslopBinary, undefined, valid);
  assert.ok("text" in repaired && repaired.complete && repaired.blocking);
  assert.deepEqual([repaired.total, repaired.newCount, JSON.parse(repaired.text).withoutLocation], [4, 2, 2]);
  const timed = await deslopReview(project, { ...review, rule: { ...rule, seconds: 1 } }, signal, deslopBinary, undefined,
    async (_, __, ___, deadline) => {
      await new Promise(resolve => setTimeout(resolve, 1050));
      deadline.throwIfAborted();
      return valid();
    });
  assert.ok("complete" in timed && !timed.complete && timed.blocking);
  assert.equal(timed.status, "timeout");
  t.diagnostic(JSON.stringify(timed));
});

test("match once across renames and line shifts, reject growth, higher severity and reappearance", async t => {
  const { project, git, commit } = fixture(t);
  const source = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
  writeFileSync(join(project, "old.ts"), source);
  const base = commit();
  git("mv", "old.ts", "new.ts");
  writeFileSync(join(project, "new.ts"), "// moved\n" + source);
  const tree = commit();
  const old = { lint: "sample", key: "b", file: "old.ts", line: 2, message: "issue", severity: "warning" };
  const moved = { ...old, file: "new.ts", line: 3 };
  const compare = (before: typeof old[], after: typeof old[]) =>
    compareLint(project, base, tree, before, after, signal);
  assert.deepEqual(await compare([old], [moved, moved]), [false, true]);
  assert.deepEqual(await compare([old], [{ ...moved, line: 2 }]), [true]);
  assert.deepEqual(await compare([old], [{ ...moved, severity: "error" }]), [true]);
  assert.deepEqual(await compare([old], []), []);
  assert.deepEqual(await compare([], [moved]), [true]);
  const long = (file: string, lines: number) => ({
    ...old, lint: "long-file", file, key: file, message: file + " is long: it has " + lines + " lines",
  });
  for (const lines of [2001, 2002, 2003]) {
    assert.deepEqual(await compare([long("old.ts", 2002)], [long("new.ts", lines)]), [lines > 2002]);
  }
});
