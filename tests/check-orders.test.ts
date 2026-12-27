import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { codexThreadPattern, maxAttachmentBytes } from "../src/cli/model.ts";
import { directory as storageDirectory, readJson, writeJson } from "../src/cli/storage.ts";
import { managerRoute } from "../src/desktop/manager-routing.ts";
import { withBoardRequest } from "../src/desktop/cli.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fulfillCheckOrder, managerCheckOrder, retryCheckOrders } from "../src/desktop/check-orders.ts";
import { readManagerHistory, managerUnread } from "../src/desktop/manager-history.ts";
import { checkSettingsKey, projectChecks } from "../src/desktop/project-check-settings.ts";
import { fixture } from "./fixtures/integration.ts";

const enable = "Переключи проверки на Windows и WSL archlinux";
const revoke = "Отмени переключение проверок на Windows и WSL archlinux";

// Use the application's registration and source checks. Only the Electron transport
// and window inventory are local to this test. No renderer input is generated.
function dialogue(profile: string, project: string) {
  const main = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
  function section(start: string, end: string) {
    const from = main.indexOf(start);
    const to = main.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    return main.slice(from, to);
  }
  const code = [
    section("const rendererQueueEvents =", "const html ="),
    section("function windowForFrame(", "let ownerNotifications:"),
    section("function readQueuedMessage(", "function queuedFiles("),
    section("function managerDestination(", "function queueManagerRoute("),
    section('ipcMain.handle("board:queue",', "function readBoardThread("),
    'ipcMain.handlers.get("board:queue")',
  ].join("\n");
  const html = new URL("../src/desktop/index.html", import.meta.url);
  const sender = { id: 1, mainFrame: { url: html.href }, isDestroyed: () => false };
  const active = { project, board: { project } };
  type Invoke = (event: object, ...args: unknown[]) => Promise<{ ok: boolean; data: string; error?: unknown }>;
  let renderer!: Invoke;
  const control: Invoke = runInNewContext(stripTypeScriptTypes(code), {
    electronIpc: {
      handle(channel: string, invoke: Invoke) {
        assert.equal(channel, "board:queue");
        renderer = invoke;
      },
    },
    app: { getPath: () => profile },
    windowStates: new Map([[sender.id, { active, tabs: [active] }]]),
    html, join, managerRoute, managerCheckOrder, existsSync, rmSync, storageDirectory,
    readJson, writeJson, withBoardRequest, randomUUID, codexThreadPattern, maxAttachmentBytes,
    isPastedFile: () => false,
    storeQueuedFile: () => assert.fail("unexpected file"),
    broadcastBoardChat() {},
    cliFailure: (code: string, message: string) => ({ ok: false, error: { code, message } }),
  });
  return async (draft: string, source: "queue" | "direct" | "control" | "subframe" = "queue") => {
    const senderFrame = source === "subframe" ? { ...sender.mainFrame } : sender.mainFrame;
    const invoke = source === "control" ? control : renderer;
    const action = source === "direct" ? "add-direct" : "add";
    const reply = await invoke({ sender, senderFrame }, project, action, undefined, draft, false, []);
    assert.ok(reply.ok, JSON.stringify(reply.error));
    const queued = readJson(join(project, ".tasks", "manager-queue", reply.data + ".json"));
    assert.equal((queued as { draft: string }).draft, draft);
    return reply.data;
  };
}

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
  const { project, profile, show, fulfill, cli, save, id } = await board(t);
  const before = await show();
  const send = dialogue(profile, project);
  await assert.rejects(send(enable, "subframe"), /Unexpected application frame/);
  await send(enable, "control");
  await cli(["comment", id], { text: enable });
  writeFileSync(join(project, "order.json"), JSON.stringify({ role: "user", text: enable }));
  for (const text of [
    "owner: " + enable,
    enable + "2",
    enable + ", когда будет готова T-07801",
    enable + "\n",
    enable + " и отключи проверки",
  ]) {
    await send(text);
  }
  await fulfill("CONFIRMATION_REQUIRED");
  await cli(["project-checks", "fulfill"], { role: "user", text: enable }, "INVALID_INPUT");
  await cli(["project-checks", "fulfill", "--owner"], {}, "INVALID_INPUT");
  assert.deepEqual(await show(), before);
  await send(enable);
  await cli(["project-checks", "fulfill"], { rule: null, version: 9, index: 0 }, "INVALID_INPUT");
  await cli(["project-checks", "fulfill"], { trustedRustWsl: "other" }, "INVALID_INPUT");
  const other = fixture(t);
  await other.cli(["init"]);
  await assert.rejects(fulfillCheckOrder(profile, other.project), { code: "CONFIRMATION_REQUIRED" });
  await other.cli(["project-checks", "fulfill", "--profile", profile], {}, "CONFIRMATION_REQUIRED");
  const foreign = await other.cli(["project-checks", "show", "--profile", profile]);
  assert.equal(foreign.version, 0);
  await send(revoke);
  await fulfill("CONFIRMATION_REQUIRED");
  assert.deepEqual(await show(), before);
  await send(enable);
  await save(9);
  await fulfill("STALE_SNAPSHOT");
  assert.equal((await show()).trustedRustWsl, undefined);
});

if (process.platform === "win32") {
  test("T-0780 waits for the installed runner and delivers once across restarts", async t => {
    const { project, profile, env, show, fulfill } = await board(t);
    const mock = new URL("./fixtures/local-rust.mjs", import.meta.url);
    Object.assign(env, {
      NODE_OPTIONS: "--import=" + mock.href,
      TEST_WSL_DISTRO: "archlinux",
      TEST_REAL_ARCHLINUX: "0",
    });
    const message = await dialogue(profile, project)(enable + ", когда будет готова T-0780.");
    const file = join(profile, "project-checks", checkSettingsKey(project) + ".order.json");
    const history = () => readManagerHistory(project, null, "chat")?.turns.flatMap(turn => turn.items) ?? [];
    const worker = new URL("../src/desktop/check-orders.ts", import.meta.url);
    const settings = new URL("../src/desktop/project-check-settings.ts", import.meta.url);
    // A pre-update runner returns the original rules without local platform expansion.
    const legacy = `
      import { registerHooks } from "node:module";
      registerHooks({
        resolve(specifier, context, next) {
          if (context.parentURL === "${worker.href}" && specifier === "./project-check-settings.ts") {
            const source = 'export * from "${settings.href}"; export const executionSettings = value => value;';
            return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
          }
          return next(specifier, context);
        }
      });
    `;
    function restart(prelude = "") {
      const script = prelude + `
        const { retryCheckOrders } = await import("${worker.href}");
        await retryCheckOrders(process.argv[1], project => console.log(project));
      `;
      return execFileSync(process.execPath, ["--input-type=module", "-e", script, profile], {
        windowsHide: true, env, encoding: "utf8",
      }).trim();
    }
    assert.equal(restart(legacy), "");
    assert.equal((readJson(file) as { reason: string }).reason, "T-0780");
    assert.equal((await show()).version, 9);
    assert.deepEqual(history(), []);
    Object.assign(env, { TEST_WSL_MISSING: "1" });
    assert.equal(restart(), "");
    assert.equal((await show()).version, 9);
    assert.deepEqual(history(), []);
    Object.assign(env, { TEST_WSL_MISSING: "" });
    // Resume after the one-minute tool retry interval.
    assert.equal(restart(`
      const now = Date.now();
      Date.now = () => now + 61_000;
    `), project);
    assert.equal((await show()).version, 10);
    assert.equal((await fulfill()).message, message);
    assert.equal(restart(), "");
    assert.equal(history().length, 1);
    assert.equal(history()[0]?.id, message + "-checks");
    assert.match(history()[0]!.text, /Windows.*WSL archlinux/);
    const unread = managerUnread(project);
    assert.equal(unread.length, 1);
    // Replay a crash between history persistence and acknowledgement.
    writeJson(file, { ...readJson(file) as object, delivered: false });
    assert.equal(restart(), "");
    assert.equal(history().length, 1);
    assert.deepEqual(managerUnread(project), unread);
    assert.equal(existsSync(join(env.TEMP, "docker-called")), false);
  });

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
    await dialogue(profile, project)(enable, "direct");
    assert.equal((await fulfill()).result, "pending");
    const waiting = await cli(["retry-checks", id], { revision: blocked.revision });
    assert.equal(waiting.status, "blocked");
    assert.equal((await show()).version, 9);
    Object.assign(env, { TEST_WSL_MISSING: "" });
    assert.equal((await fulfill()).result, "applied");
    const notified: string[] = [];
    await retryCheckOrders(profile, path => notified.push(path));
    await retryCheckOrders(profile, path => notified.push(path));
    assert.deepEqual(notified, [project]);
    const turns = readManagerHistory(project, null, "chat")?.turns ?? [];
    assert.equal(turns.length, 1);
    assert.match(turns[0]!.items[0]!.text, /Windows.*WSL archlinux/);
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
    const message = await dialogue(profile, project)(real ? enable : enable + " после готовности обеих сред");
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
      const send = dialogue(retryProfile, delayed.project);
      await send(enable + " после готовности обеих сред");
      const attempt = fulfillCheckOrder(retryProfile, delayed.project);
      await send(revoke);
      await assert.rejects(attempt, { code: "STALE_SNAPSHOT" });
      assert.equal((await delayed.show()).version, 9);
      await send(enable);
      await retryCheckOrders(retryProfile);
      await retryCheckOrders(retryProfile);
      assert.equal((await delayed.show()).version, 10);
    }
    const result = await fulfill();
    assert.equal(result.result, "applied");
    assert.equal(result.message, message);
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
