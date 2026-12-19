import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { configuredCodex } from "../src/desktop/codex.ts";
import { codexRpc } from "../src/desktop/codex-rpc.ts";
import { boardCodexArgs } from "../src/desktop/board-agent-hooks.ts";
import { openBoardMcp } from "../src/desktop/board-mcp.ts";
import { executorToolConfig, verifyExecutorTools } from "../src/desktop/provider-tools.ts";

// The real model turn, grant, restart and external MCP call run in provider-tools-e2e.test.ts.
test("installed Codex discovers the required board tool before any turn", {
  skip: process.env.TASKBOARD_LIVE_PROVIDER !== "1", timeout: 120_000,
}, async t => {
  const client = await configuredCodex(process.cwd());
  assert.ok(client);
  const root = mkdtempSync(join(tmpdir(), "provider-discovery-"));
  t.after(() => rmSync(root, { recursive: true, maxRetries: 5 }));
  const required = "task_tool_request";
  const local = await openBoardMcp([{
    name: required, description: "Request a tool for this task",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  }],
    async () => assert.fail("Discovery must not invoke the tool"));
  try {
    const child = spawn(client.path, [...client.args, ...boardCodexArgs, "-c", local.config], {
      cwd: root, windowsHide: true, stdio: "pipe", env: { ...(client.env ?? process.env), ...local.env },
    });
    const closed = once(child, "close");
    child.stderr.resume();
    const rpc = codexRpc(child, () => {});
    const timeout = setTimeout(() => rpc.fail(new Error("Live discovery timed out")), 90_000);
    try {
      await rpc.request("initialize", {
        clientInfo: { name: "ai_taskboard", version: "0.1.0" }, capabilities: { experimentalApi: true },
      });
      rpc.send({ method: "initialized" });
      const config = await executorToolConfig(rpc.request, root, []);
      const { thread } = await rpc.request<{ thread: { id: string } }>("thread/start", {
        cwd: root, ephemeral: true, sandbox: "read-only", config,
      });
      const tools = await verifyExecutorTools(rpc.request, thread.id, [], [required]);
      assert.deepEqual(tools, [required]);
      t.diagnostic(client.version + " confirmed " + required);
    } finally {
      clearTimeout(timeout);
      rpc.close();
      child.stdin.end();
      child.kill();
      await closed;
    }
  } finally {
    await local.close();
  }
});
