import assert from "node:assert/strict";
import { test } from "node:test";
import { readProjectChecks } from "../src/desktop/project-check-settings.ts";
import { args, files, lib, manifest, skip, workspace } from "./fixtures/rust-architecture.ts";

test("resolved paths, cycles, exports, packages and incomplete inputs", { skip }, async t => {
  const { run, configure, profile, env, submit } = await workspace(t);
  assert.deepEqual(readProjectChecks(profile, env.TEMP).rules, []);
  const clean = await run({});
  assert.equal(clean.report.exitCode, 0);
  assert.match(clean.report.output, /client.*library.*client\/Cargo.toml/);
  assert.match(clean.report.output, /"population": {"math":.*"query": {"naming":.*"spatial": {"population":/);
  await configure(args.filter(arg => arg !== "public search"));
  await assert.rejects(submit(), /CHECKS_REQUIRED.*architecture: missing/);
  const changed = await run({});
  assert.equal(changed.tree, clean.tree);
  assert.match(changed.report.output, /forbidden export search/);
  await configure(args);
  const paths = await run({
    [lib + "lib.rs"]: files[lib + "lib.rs"].replace("query::search", "query::{search}"),
    [lib + "math.rs"]: files[lib + "math.rs"] + "pub trait Measure {}\n",
    [lib + "naming.rs"]: files[lib + "naming.rs"] + `
struct Row {
    total: crate::population::Size,
}
impl crate::math::Measure for Row {}
#[macro_export]
macro_rules! extra {
    () => {}
}
macro_rules! private {
    () => {}
}
`,
  });
  assert.match(paths.report.output, /naming.rs:6:.*forbidden naming -> population/);
  assert.match(paths.report.output, /naming.rs:8:.*forbidden naming -> math/);
  assert.match(paths.report.output, /naming.rs:10:.*forbidden export extra/);
  assert.match(paths.report.output, /violations 3/);
  const cycle = await run({
    [lib + "population.rs"]: files[lib + "population.rs"] + "use crate::spatial::Index;\n",
    [lib + "lib.rs"]: files[lib + "lib.rs"] + "pub mod extra {}\npub use spatial::Index;\n",
  });
  assert.equal(cycle.report.exitCode, 1);
  assert.match(cycle.report.output, /population.rs:2:.*forbidden population -> spatial/);
  assert.match(cycle.report.output, /cycle: (population -> spatial -> population|spatial -> population -> spatial)/);
  assert.match(cycle.report.output, /lib.rs:8:.*forbidden export extra/);
  assert.match(cycle.report.output, /lib.rs:9:.*forbidden export Index/);
  for (const file of ["inner", "renamed"]) {
    const alias = await run({
      [lib + "lib.rs"]: files[lib + "lib.rs"] + "pub(crate) use spatial::Index as Slot;\n",
      [lib + "naming.rs"]: files[lib + "naming.rs"] + "mod " + file + ";\n",
      [lib + "naming/" + file + ".rs"]: `use crate::Slot as Key;
struct Row {
    index: Key,
}
trait Lookup {}
impl Lookup for crate::Slot {}
fn get(x: Key) -> Key {
    x
}
// crate::math::Count
const TEXT: &str = "crate::population::Size";
#[cfg(test)]
mod tests {
    use crate::query::search;
}
`,
    });
    assert.equal(alias.report.exitCode, 1);
    assert.match(alias.report.output, new RegExp(file + ".rs:1:.*forbidden naming -> spatial"));
    assert.match(alias.report.output, /violations 1/);
    assert.doesNotMatch(alias.report.output, /cycle:/);
  }
  const reverse = await run({
    "library/Cargo.toml": manifest("library") +
      '[dependencies]\nrenamed = { package = "client", path = "../client" }\n',
  });
  assert.match(reverse.report.output, /library\/Cargo.toml: forbidden library -> client/);
  const broken = await run({ [lib + "math.rs"]: "mod missing;" });
  assert.notEqual(broken.report.exitCode, 0);
  assert.match(broken.report.output, /Incomplete Rust architecture check/);
  await configure([...args, "module 1bad"]);
  assert.match((await run({})).report.output, /invalid rule/);
  await configure(args);
  assert.equal((await run({})).report.exitCode, 0);
});
