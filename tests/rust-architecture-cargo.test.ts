import assert from "node:assert/strict";
import { test } from "node:test";
import { args, files, lib, manifest, skip, workspace } from "./fixtures/rust-architecture.ts";

test("a registry dependency does not point to the workspace member of the same name", { skip }, async t => {
  const { run } = await workspace(t);
  const { report } = await run({
    "library/Cargo.toml": manifest("library") + '[dependencies]\nclient = "0.2"\n',
  });
  assert.equal(report.exitCode, 0, report.output);
  assert.match(report.output, /packages {"client": {"library": "client\/Cargo.toml"}, "library": {}}/);
});

test("Cargo feature selection controls paths and root macro exports together", { skip }, async t => {
  const { run, configure } = await workspace(t);
  const features = manifest("library") + "[features]\nextra = []\n";
  const changes = {
    "library/Cargo.toml": features,
    [lib + "naming.rs"]: files[lib + "naming.rs"] + `
#[cfg(feature = "extra")]
pub type Key = crate::spatial::Index;
#[cfg_attr(feature = "extra", macro_export)]
macro_rules! publish {
    () => {}
}
#[cfg(test)]
#[macro_export]
macro_rules! tests_only {
    () => {}
}
`,
  };
  const disabled = await run(changes);
  assert.equal(disabled.report.exitCode, 0, disabled.report.output);
  assert.doesNotMatch(disabled.report.output, /exports .*publish/);
  const enabled = {
    ...changes,
    "client/Cargo.toml": manifest("client") +
      '[dependencies]\napi = { package = "library", path = "../library", features = ["extra"] }\n',
  };
  for (const input of [enabled, { ...changes, "library/Cargo.toml": features + 'default = ["extra"]\n' }]) {
    const { report } = await run(input);
    assert.equal(report.exitCode, 1, report.output);
    assert.match(report.output, /naming.rs:6:.*forbidden naming -> spatial/);
    assert.match(report.output, /naming.rs:8:.*forbidden export publish/);
    assert.match(report.output, /violations 2/);
  }
  await configure(args.map(row => row === "public search" ? "public search publish" : row));
  const allowed = await run({
    ...enabled,
    [lib + "naming.rs"]: changes[lib + "naming.rs"].replace("crate::spatial::Index", "usize"),
  });
  assert.equal(allowed.report.exitCode, 0, allowed.report.output);
  assert.match(allowed.report.output, /exports .*publish/);
  const unknown = await run({
    ...enabled,
    "client/Cargo.toml": enabled["client/Cargo.toml"].replace('"extra"', '"missing"'),
  });
  assert.notEqual(unknown.report.exitCode, 0);
  assert.match(unknown.report.output, /Incomplete Rust architecture check: Cargo could not resolve/);
});
