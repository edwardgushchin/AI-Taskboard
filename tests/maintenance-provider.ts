import { defaultBoardAgents } from "../src/cli/model.ts";
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function maintenanceProvider(root: string, concurrent = false) {
  const chatUrl = new URL("../src/desktop/codex-chat.ts?maintenance", import.meta.url).href;
  const codexUrl = new URL("./codex.ts", chatUrl).href;
  const provider = join(root, "provider.cjs");
  const shim = join(root, "client.mjs");
  writeFileSync(shim, `export * from ${JSON.stringify(codexUrl)};
    export const configuredCodex = async () => ({ path: process.execPath, args: [${JSON.stringify(provider)}] });`);
  const child = join(root, "child.cjs");
  writeFileSync(child, `
    const fs = require("node:fs");
    const temp = require("node:os").tmpdir();
    fs.writeFileSync(require("node:path").join(temp, "probe.bin"), Buffer.alloc(4096));
    fs.writeFileSync("child-temp", temp);
    fs.writeFileSync("child-end", String(Date.now()));
  `);
  writeFileSync(provider, `
    const { writeFileSync } = require('node:fs');
    const { tmpdir } = require('node:os');
    const { execFileSync } = require('node:child_process');
    const thread = { id: require('node:crypto').randomUUID() };
    const send = value => console.log(JSON.stringify(value));
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      if (method === 'initialize') writeFileSync('provider.json', JSON.stringify({ pid: process.pid, temp: tmpdir(), start: Date.now() }));
      if (method === 'thread/read') return send({ id, result: { thread } });
      if (method === 'thread/items/list') return send({ id, result: { data: [], nextCursor: null } });
      if (method === 'model/list') {
        const { model, effort } = ${JSON.stringify(defaultBoardAgents.reviewer)};
        const data = [{ model, defaultReasoningEffort: effort, supportedReasoningEfforts: [] }];
        return send({ id, result: { data } });
      }
      if (method === 'thread/start') return send({ id, result: { thread, activePermissionProfile: { id: params.permissions },
        approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer } });
      if (method !== 'turn/start') return send({ id, result: {} });
      const mode = params.input[0].text;
      if (${concurrent}) {
        const fs = require('node:fs');
        const deadline = Date.now() + 15000;
        writeFileSync(require('node:path').join(__dirname, 'ready-' + process.pid), '');
        while (fs.readdirSync(__dirname).filter(name => name.startsWith('ready-')).length < 2) {
          if (Date.now() > deadline) throw new Error('Second queue did not start');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      }
      execFileSync(process.execPath, [${JSON.stringify(child)}], { windowsHide: true });
      if (mode === 'error') return send({ id, error: { message: 'fixture failure' } });
      const turn = { id: 'turn', status: 'inProgress' };
      send({ id, result: { turn } });
      if (mode === 'cancel') return;
      send({ method: 'item/completed', params: { threadId: thread.id, turnId: turn.id,
        item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text: 'done' } } });
      send({ method: 'turn/completed', params: { threadId: thread.id, turn: { ...turn, status: 'completed' } } });
    });
  `);

  const hooks = registerHooks({ resolve(specifier, context, next) {
    return next(context.parentURL === chatUrl && specifier === "./codex.ts" ? pathToFileURL(shim).href : specifier, context);
  } });

  try {
    return await import(chatUrl) as typeof import("../src/desktop/codex-chat.ts");
  } finally {
    hooks.deregister();
  }
}
