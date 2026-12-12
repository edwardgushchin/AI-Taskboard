import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import { boardCodexArgs, managerCodexArgs } from "../../src/desktop/board-agent-hooks.ts";
import { CodexResponseTimeout } from "../../src/desktop/codex-chat.ts";
import { codexOverload, codexRpc, stopCodexProcess, turnControl } from "../../src/desktop/codex-rpc.ts";
import type { RpcMessage } from "../../src/desktop/codex-rpc.ts";
import { CodexTokenUsage } from "../../src/desktop/codex-token-usage.ts";
import { threadAgentProvider } from "../../src/cli/model.ts";

export function watchdogTransportSource(content: string) {
  return content
    .replace(/^import[\s\S]*?;\r?\n/gm, "")
    .replace(/^export /gm, "")
    .replace(/^class CodexResponseTimeout extends Error \{[\s\S]*?^\}\r?\n/m, "");
}

const source = watchdogTransportSource(readFileSync(new URL("../../src/desktop/codex-chat.ts", import.meta.url), "utf8"));

export function rpcWatchdogFixture(answer: (message: RpcMessage, fixture: {
  advance: (ms: number) => void; send: (message: RpcMessage) => void;
}) => void, transportSource = source) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, pid: undefined, exitCode: null, signalCode: null });
  stdin.once("end", () => child.emit("close"));
  let now = 0;
  type Timer = { at: number; callback: () => void; refresh: () => void };
  const timers = new Set<Timer>();
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at;
      timers.delete(next);
      next.callback();
    }
    now = end;
  };
  const send = (message: RpcMessage) => stdout.write(JSON.stringify(message) + "\n");
  stdin.on("data", (line: Buffer) => {
    answer(JSON.parse(line.toString()), { advance, send });
  });
  const runtime = runInNewContext(stripTypeScriptTypes(transportSource) + "\n({ withServer, reply })", {
    configuredCodex: async () => ({ path: process.execPath, args: [] }),
    spawn: () => child,
    trackProvider: () => Object.assign(() => {}, { run: (callback: () => unknown) => callback() }),
    codexRpc, codexOverload, CodexResponseTimeout, CodexTokenUsage, turnControl, stopCodexProcess, threadAgentProvider,
    boardCodexArgs, managerCodexArgs, process, AbortController,
    performance: { now: () => now },
    clearTimeout: (timer: Timer) => timers.delete(timer),
    setTimeout: (callback: () => void, ms: number) => {
      const handle = { at: now + ms, callback, refresh: () => {
        handle.at = now + ms;
        timers.add(handle);
      } };
      timers.add(handle);
      return handle;
    },
  });
  return { ...runtime, advance, send, closeOutput: () => stdout.end(), now: () => now, timers };
}
