import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deslopBinary, deslopReview } from "../src/desktop/deslop-please.ts";

const signal = new AbortController().signal;

test("independent review skips unrelated changes and distinguishes a missing linter", async () => {
  const review = { id: "T-0001", revision: 4, targetHead: "HEAD", submitted: "HEAD", paths: ["README.md"] };
  assert.equal(await deslopReview(".", review, signal), undefined);
  const result = await deslopReview(".", { ...review, paths: ["a.js"] }, signal, join(tmpdir(), "absent-deslop-please"));
  assert.equal(result?.status, "unavailable");
});

test("deslop compares committed trees and serves only new findings for the reviewed submission", {
  skip: !existsSync(deslopBinary) && "Install deslop-please as described in docs/how-to/development.md",
}, async t => {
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
