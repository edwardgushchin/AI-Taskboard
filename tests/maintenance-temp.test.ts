import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { initializeBoard, locateBoard } from "../src/cli/storage.ts";
import { enableSharedRuns } from "../src/desktop/active-runs.ts";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";

test("maintenance owns the temporary files of its provider and child commands", {
  skip: process.platform !== "win32", timeout: 90_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-maintenance-test-"));
  const host = join(root, "temp");
  mkdirSync(host);
  writeFileSync(join(host, "sentinel"), "original");
  const previous = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  for (const key of Object.keys(previous)) process.env[key] = host;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const chatUrl = new URL("../src/desktop/codex-chat.ts", import.meta.url).href;
  const codexUrl = new URL("./codex.ts", chatUrl).href;
  const provider = join(root, "provider.cjs");
  const shim = join(root, "client.mjs");
  writeFileSync(shim, `export * from ${JSON.stringify(codexUrl)};
    export const configuredCodex = async () => ({ path: process.execPath, args: [${JSON.stringify(provider)}] });`);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return next(context.parentURL === chatUrl && specifier === "./codex.ts" ? pathToFileURL(shim).href : specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { replyToBoard, chatModels } = await import("../src/desktop/codex-chat.ts");
  enableSharedRuns();

  writeFileSync(provider, `
    const { writeFileSync } = require('node:fs');
    const { tmpdir } = require('node:os');
    const { execFileSync } = require('node:child_process');
    const thread = { id: require('node:crypto').randomUUID() };
    const send = value => console.log(JSON.stringify(value));
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      if (method === 'initialize') writeFileSync('provider.json', JSON.stringify({ pid: process.pid, temp: tmpdir() }));
      if (method === 'model/list') return send({ id, result: { data: [] } });
      if (method === 'thread/start') return send({ id, result: { thread, activePermissionProfile: { id: params.permissions },
        approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer } });
      if (method !== 'turn/start') return send({ id, result: {} });
      const mode = params.input[0].text;
      execFileSync(process.execPath, ['-e', "const fs=require('node:fs'),t=require('node:os').tmpdir(); " +
        "fs.writeFileSync(require('node:path').join(t,'probe.bin'),Buffer.alloc(4096)); fs.writeFileSync('child-temp',t)"],
        { windowsHide: true });
      if (mode === 'error') return send({ id, error: { message: 'fixture failure' } });
      const turn = { id: 'turn', status: 'inProgress' };
      send({ id, result: { turn } });
      if (mode === 'cancel') return;
      send({ method: 'item/completed', params: { threadId: thread.id, turnId: turn.id,
        item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text: 'done' } } });
      send({ method: 'turn/completed', params: { threadId: thread.id, turn: { ...turn, status: 'completed' } } });
    });
  `);

  function project(name: string) {
    const path = join(root, name);
    mkdirSync(path);
    initializeBoard(locateBoard(path, true, false, true), () => {});
    return path;
  }
  const times: Record<string, number> = {};
  async function turn(mode: string) {
    const cwd = project(mode);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, t.signal]);
    const started = performance.now();
    const result = replyToBoard(root, cwd, mode, [], async () => assert.fail("Unexpected tool"), [], "", signal, {
      maintenance: true, role: "reviewer", title: "Maintenance", mcpTools: [], save() {}, onActivity() {}, onWaiting() {},
      onControl() {
        times[mode] = Math.round(performance.now() - started);
        if (mode === "cancel") controller.abort(new Error("fixture cancelled"));
      },
    });
    if (mode === "ok") {
      const answer = await result;
      assert.ok("text" in answer);
      assert.equal(answer.text, "done");
    } else {
      await assert.rejects(result, mode === "cancel" ? /fixture cancelled/ : /fixture failure/);
    }
    const record = JSON.parse(readFileSync(join(cwd, "provider.json"), "utf8"));
    assert.equal(readFileSync(join(cwd, "child-temp"), "utf8"), record.temp);
    assert.equal(dirname(record.temp), host);
    assert.throws(() => process.kill(record.pid, 0), { code: "ESRCH" });
    return record.temp as string;
  }
  const results = await Promise.allSettled([turn("ok"), turn("cancel"), turn("error")]);
  const temps = results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  assert.equal(new Set(temps).size, 3);
  for (const name of ["ok", "cancel", "error"]) {
    assert.deepEqual(runtimeEntries(join(root, name)).filter(entry => entry.kind !== "defaults"), [], name);
  }
  const read = project("models");
  assert.deepEqual(await chatModels(root, read), []);
  assert.equal(JSON.parse(readFileSync(join(read, "provider.json"), "utf8")).temp, host);
  assert.deepEqual(readdirSync(host), ["sentinel"]);
  assert.equal(readFileSync(join(host, "sentinel"), "utf8"), "original");
  t.diagnostic(JSON.stringify({ turnStartedMs: times, remainingOperationBytes: 0 }));
});
