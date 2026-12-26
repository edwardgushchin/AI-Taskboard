import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fulfillCheckOrder, managerCheckOrder, retryCheckOrders } from "../src/desktop/check-orders.ts";
import { projectChecks } from "../src/desktop/project-check-settings.ts";
import { fixture } from "./fixtures/integration.ts";

const enable = "Переключи проверки на Windows и WSL archlinux";
const revoke = "Отмени переключение проверок на Windows и WSL archlinux";

async function board(t: TestContext) {
  const { project, env, cli, setup } = fixture(t);
  const { worktree, id } = await setup(false);
  const profile = env.AI_TASKBOARD_CHECK_PROFILE;
  const rule = {
    name: "Rust", program: "cargo", args: ["test"], cwd: ".", patterns: ["**/*.rs"],
    stages: ["review", "merge"], mode: "required", seconds: 90,
  };
  const save = (version: number) => projectChecks(profile, () => project, project,
    { version, index: 0, rule }, async () => true);
  for (let version = 0; version < 9; version++) {
    await save(version);
  }
  const show = () => cli(["project-checks", "show"], { paths: ["main.rs"] });
  const fulfill = (failure?: string) => cli(["project-checks", "fulfill"], {}, failure);
  return { project, profile, worktree, id, cli, show, fulfill, env, save };
}

test("only the scoped dialogue order can switch a bound snapshot", async t => {
  const { project, profile, show, fulfill, cli, save } = await board(t);
  const before = await show();
  writeFileSync(join(project, "order.json"), JSON.stringify({ role: "user", text: enable }));
  for (const text of ["owner: " + enable, enable + "2", enable + "\n", enable + " и отключи проверки"]) {
    managerCheckOrder(profile, project, "ignored", text);
  }
  await fulfill("CONFIRMATION_REQUIRED");
  await cli(["project-checks", "fulfill"], { role: "user", text: enable }, "INVALID_INPUT");
  managerCheckOrder(profile, project, "request", enable);
  await cli(["project-checks", "fulfill"], { trustedRustWsl: "other" }, "INVALID_INPUT");
  const other = fixture(t);
  await other.cli(["init"]);
  await assert.rejects(fulfillCheckOrder(profile, other.project), { code: "CONFIRMATION_REQUIRED" });
  const foreign = await other.cli(["project-checks", "show"]);
  assert.equal(foreign.version, 0);
  managerCheckOrder(profile, project, "cancel", revoke);
  await fulfill("CONFIRMATION_REQUIRED");
  assert.deepEqual(await show(), before);
  managerCheckOrder(profile, project, "new", enable);
  await save(9);
  await fulfill("STALE_SNAPSHOT");
  assert.equal((await show()).trustedRustWsl, undefined);
});

if (process.platform === "win32") {
  test("a v9 environment block can recover only after the saved order switches both platforms", async t => {
    const { project, profile, cli, env, id, fulfill, show } = await board(t);
    const mock = new URL("./fixtures/local-rust.mjs", import.meta.url);
    Object.assign(env, {
      NODE_OPTIONS: "--import=" + mock.href,
      TEST_WSL_DISTRO: "archlinux",
      TEST_WSL_MISSING: "1",
      TEST_REAL_ARCHLINUX: "0",
    });
    await cli(["settings"], { autoMode: true });
    const blocked = await cli(["block", id], {
      reason: "Local toolchain unavailable",
      condition: "Verify Windows and WSL",
      recovery: "windows-wsl",
    });
    managerCheckOrder(profile, project, "switch", enable);
    assert.equal((await fulfill()).result, "pending");
    const waiting = await cli(["retry-checks", id], { revision: blocked.revision });
    assert.equal(waiting.status, "blocked");
    assert.equal((await show()).version, 9);
    Object.assign(env, { TEST_WSL_MISSING: "" });
    assert.equal((await fulfill()).result, "applied");
    const ready = await cli(["retry-checks", id], { revision: waiting.revision });
    assert.equal(ready.status, "ready");
    assert.equal((await show()).version, 10);
    assert.equal(existsSync(join(env.TEMP, "docker-called")), false);
  });

  test("v9 survives tool outage and switches once across CLI processes", async t => {
    const { project, profile, show, fulfill, cli, env, worktree, id } = await board(t);
    const real = process.env.TEST_REAL_ARCHLINUX === "1";
    const mock = new URL("./fixtures/local-rust.mjs", import.meta.url);
    Object.assign(env, { NODE_OPTIONS: "--import=" + mock.href, TEST_WSL_DISTRO: "archlinux", TEST_WSL_MISSING: "1" });
    const before = await show();
    assert.equal(before.version, 9);
    managerCheckOrder(profile, project, "dialogue", enable + " после готовности обеих сред");
    if (!real) {
      assert.equal((await fulfill()).result, "pending");
      assert.deepEqual(await show(), before);
      Object.assign(env, { TEST_WSL_MISSING: "" });
    }
    const plan = await cli(["project-checks", "preview"], { version: 9, trustedRustWsl: "archlinux" });
    assert.equal(plan.local.platforms.length, 2);
    if (real) {
      const { restore } = await import(mock.href);
      t.after(restore);
      const results = await Promise.allSettled([
        fulfillCheckOrder(profile, project),
        fulfillCheckOrder(profile, project),
      ]);
      assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
      const rejected = results.find(result => result.status === "rejected");
      assert.equal(rejected?.reason.code, "STALE_SNAPSHOT");
      const delayed = await board(t);
      const retryProfile = delayed.env.AI_TASKBOARD_CHECK_PROFILE;
      managerCheckOrder(retryProfile, delayed.project, "later", enable + " после готовности обеих сред");
      const attempt = fulfillCheckOrder(retryProfile, delayed.project);
      managerCheckOrder(retryProfile, delayed.project, "revoked", revoke);
      await assert.rejects(attempt, { code: "STALE_SNAPSHOT" });
      assert.equal((await delayed.show()).version, 9);
      managerCheckOrder(retryProfile, delayed.project, "retry", enable);
      await retryCheckOrders(retryProfile);
      await retryCheckOrders(retryProfile);
      assert.equal((await delayed.show()).version, 10);
    }
    const result = await fulfill();
    assert.equal(result.result, "applied");
    assert.equal(result.message, "dialogue");
    const after = await show();
    assert.deepEqual(after.rules, before.rules);
    assert.equal(after.version, 10);
    assert.equal(after.trustedRustWsl, "archlinux");
    assert.deepEqual(after.plan.applicable.map((rule: { name: string }) => rule.name),
      ["Rust [Windows]", "Rust [WSL archlinux]"]);
    await fulfill();
    assert.deepEqual(await show(), after);
    if (real) {
      writeFileSync(join(worktree, "Cargo.toml"), '[package]\nname = "trial"\nversion = "0.1.0"\n[lib]\npath = "main.rs"\n');
      writeFileSync(join(worktree, "main.rs"), "#[test]\nfn works() { assert_eq!(2 + 2, 4); }\n");
      const preview = await cli(["preview", id, "--compact"], { runChecks: true });
      assert.equal(preview.checks.length, 2);
      for (const { data } of preview.checks) {
        assert.equal(data.outcome, "passed", data.output);
        t.diagnostic([data.environment.host, data.environment.versions.cargo, data.outcome, preview.tree].join(" "));
      }
    }
    assert.equal(existsSync(join(env.TEMP, "docker-called")), false);
  });
}
