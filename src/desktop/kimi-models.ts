import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { acpAuthenticate, acpCloseSession, acpInitialize, acpNewSession, acpSetModel, kimiAcp } from "./kimi-acp.ts";
import { kimiSpawn } from "./kimi.ts";
import type { KimiClient } from "./kimi.ts";
import { stopCodexProcess } from "./codex-rpc.ts";

interface ConfigOption {
  id: string;
  currentValue?: unknown;
  options?: { value: unknown; name?: unknown }[];
}

export async function listKimiModels(client: KimiClient, cwd: string) {
  const launch = kimiSpawn(client);
  const child = spawn(launch.command, launch.args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr?.resume();
  let options: ConfigOption[] = [];
  const rpc = kimiAcp(child, {
    onNotification(method, params) {
      if (method !== "session/update") return;
      const update = params.update as { sessionUpdate?: string; configOptions?: ConfigOption[] } | undefined;
      if (update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) options = update.configOptions;
    },
  });
  let sessionId = "";
  try {
    await acpInitialize(rpc, "ai_taskboard", "0.1.0");
    if (client.authMode !== "api") await acpAuthenticate(rpc);
    const session = await acpNewSession(rpc, cwd);
    sessionId = session.sessionId;
    options = session.configOptions as ConfigOption[];
    const model = options.find(option => option.id === "model");
    if (!model?.options?.length) throw new Error("Kimi returned no available models.");
    const models = [];
    for (const option of model.options) {
      const id = String(option.value);
      await acpSetModel(rpc, sessionId, id);
      await delay(20);
      const thinking = options.find(candidate => candidate.id === "thinking");
      models.push({
        id,
        name: typeof option.name === "string" && option.name ? option.name : id,
        effort: typeof thinking?.currentValue === "string" ? thinking.currentValue : "",
        efforts: (thinking?.options ?? []).map(entry => String(entry.value)),
      });
    }
    await acpCloseSession(rpc, sessionId);
    await rpc.request("session/delete", { sessionId });
    sessionId = "";
    return models;
  } finally {
    if (sessionId) await rpc.request("session/delete", { sessionId }).catch(() => {});
    rpc.close();
    child.stdin.end();
    await stopCodexProcess(child)();
  }
}
