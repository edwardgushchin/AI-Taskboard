import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext } from "node:test";
import { runProjectCheck } from "../../src/desktop/project-check-runner.ts";
import { projectChecks, readProjectChecks } from "../../src/desktop/project-check-settings.ts";
import { fixture } from "./integration.ts";

const docker = spawnSync("docker", ["--version"], { windowsHide: true });
export const skip = (docker.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" &&
  "Requires Docker CLI and the local Rust check image on the host";

export const args = [
  "library library", "package client library", "package library", "public search",
  "module math", "module population math", "module spatial population", "module query naming spatial", "module naming",
];
export const manifest = (name: string) => `[package]
name = "${name}"
version = "1.0.0"
edition = "2021"
`;
export const lib = "library/src/";
export const files = {
  "Cargo.toml": '[workspace]\nmembers = ["client", "library"]\nresolver = "2"\n',
  "Cargo.lock": 'version = 4\n[[package]]\nname = "client"\nversion = "1.0.0"\ndependencies = ["library"]\n' +
    '[[package]]\nname = "library"\nversion = "1.0.0"\n',
  "library/Cargo.toml": manifest("library"),
  "client/Cargo.toml": manifest("client") + '[dependencies]\nlibrary = { path = "../library" }\n',
  "client/src/lib.rs": "#[test]\nfn check() {\n    assert_eq!(library::search(), 1);\n}\n",
  [lib + "lib.rs"]: `mod math;
mod naming;
mod population;
mod query;
mod spatial;

pub use query::search;
`,
  [lib + "math.rs"]: "pub type Count = usize;\n",
  [lib + "population.rs"]: "pub type Size = crate::math::Count;\n",
  [lib + "spatial.rs"]: "pub type Index = crate::population::Size;\n",
  [lib + "query.rs"]: "pub fn search() -> usize {\n    crate::naming::value()\n}\n",
  [lib + "naming.rs"]: "pub fn value() -> usize {\n    1\n}\n",
};

export async function workspace(t: TestContext, full = false) {
  const board = fixture(t, full);
  const { project, env, cli } = board;
  const { worktree, id, submit } = await board.setup(false);
  const profile = env.AI_TASKBOARD_CHECK_PROFILE;
  const save = (request: unknown) => projectChecks(profile, () => project, project, request, async () => true);
  if (full) {
    await save({ version: 0, preset: "stellar", save: true, cwd: ".", extra: [] });
  }
  const configure = (args: string[]) => save({
    index: full ? 4 : 0, version: readProjectChecks(profile, project).version,
    rule: {
      name: "architecture", program: "rust-architecture", cwd: ".", args,
      patterns: [], mode: "required", stages: ["review", "merge"], seconds: 60,
    },
  });
  await configure(args);
  function write(changes: Record<string, string>) {
    for (const [file, content] of Object.entries({ ...files, ...changes })) {
      const path = join(worktree, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
  }
  async function run(changes: Record<string, string>) {
    write(changes);
    const snapshot = await cli(["preview", id, "--compact"]);
    const { head, targetHead, tree, paths, token } = snapshot;
    const { rules } = readProjectChecks(profile, project);
    const results = await Promise.all(rules.map(rule => runProjectCheck(profile, project, {
      taskId: id, stage: "review", head, targetHead, tree, paths, token,
    }, rule.name)));
    t.diagnostic(JSON.stringify({ tree, changes, outcomes: results.map(r => r.outcome) }));
    const report = results.at(-1)!;
    t.diagnostic(report.output);
    for (const result of results.slice(0, -1)) {
      assert.equal(result.outcome, "passed", result.output);
    }
    return { report, results, tree };
  }
  t.diagnostic(JSON.stringify({ files, args }));
  return { ...board, id, submit, configure, run, profile };
}
