import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { localDocker } from "../src/desktop/project-check-runner.ts";
import { projectChecks } from "../src/desktop/project-check-settings.ts";
import { fixture } from "./fixtures/integration.ts";

test("the board offers only the real TypeScript ESLint diagnostic for independent review", async t => {
  let image;
  try {
    const docker = await localDocker();
    image = await docker.command("image", "inspect", "--format", "{{.Id}}", "ai-taskboard-eslint:9");
  } catch {
    return t.skip("Requires Linux Docker and ai-taskboard-eslint:9");
  }
  const { setup, project, env, cli } = fixture(t, true);
  const { id, worktree } = await setup();
  const preview = () => cli(["preview", id, "--compact"], { runChecks: true });
  const source = join(worktree, "app.ts");
  mkdirSync(join(worktree, "docs"));
  writeFileSync(join(worktree, "docs/design.md"), "# Adapter\n");
  const input = { message: "feat: add adapter", summary: "Adapter", checks: ["ESLint"] };
  let version = 0;
  for (const program of ["eslint", "node"]) {
    const args = program === "eslint" ? ["--format", "json", "app.ts"] : ["node_modules/eslint/bin/eslint.js", "-f", "json", "app.ts"];
    const rule = { name: "ESLint", mode: "required", stages: ["review", "merge"], cwd: ".", seconds: 60, patterns: [], program, args };
    await projectChecks(env.AI_TASKBOARD_CHECK_PROFILE, () => project, project, { version, index: 0, rule }, async () => true);
    version++;
    writeFileSync(source, "export const adapter: number = 1;\n");
    const clean = await preview();
    assert.equal(clean.checks[0].data.environment.image, image);
    assert.equal(clean.checks[0].data.exitCode, 0, clean.checks[0].data.output);
    writeFileSync(source, "const adapter: number = ;\n");
    const broken = await preview();
    const error = await cli(["submit", id], { ...input, token: broken.token }, "CHECKS_REQUIRED");
    assert.match(error.details.reports[0].output, /Parsing error/);
    assert.equal(error.details.reports[0].lintExceptions, undefined);
    writeFileSync(source, "const adapter: number = 1;\n");
    const { token } = await preview();
    const failure = await cli(["submit", id], { ...input, token }, "CHECKS_REQUIRED");
    const [candidate] = failure.details.reports[0].lintExceptions;
    assert.equal(candidate.rule, "@typescript-eslint/no-unused-vars");
    assert.equal(candidate.file, "/tmp/source/app.ts");
    assert.equal(candidate.line, 1);
    assert.match(candidate.message, /adapter/);
    if (program === "node") {
      const lintExceptions = [{
        id: candidate.id, reference: "docs/design.md#adapter", reason: "Future transport", removeWhen: "Transport imports adapter",
      }];
      const task = await cli(["submit", id], { ...input, token, lintExceptions });
      assert.equal(task.status, "review");
      assert.deepEqual(task.result.boardChecks[0].lintReview, [candidate.id]);
    }
  }
});
