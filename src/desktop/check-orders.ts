import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { TaskboardError } from "../cli/model.ts";
import { directory, readJson, withLock, writeJson } from "../cli/storage.ts";
import { saveManagerHistory } from "./manager-history.ts";
import * as settings from "./project-check-settings.ts";

const { checkSettingsKey, cliProjectChecks, projectCheckState } = settings;

const enable = /^переключи проверки на Windows и WSL archlinux(?: после готовности обеих сред|(?:, когда будет готова| после готовности) (T-0780))?[.!]?$/iu;
const cancel = /^отмени переключение проверок на Windows и WSL archlinux[.!]?$/iu;
const target = "archlinux";

type Order = {
  project: string;
  board: string;
  profile: string;
  message: string;
  text: string;
  created: string;
  fingerprint: string;
  version: number;
  result: "pending" | "applied" | "revoked" | "stale";
  feature?: "T-0780";
  receipt?: string;
  delivered?: boolean;
  updated?: string;
  reason?: string;
};

function storage(profile: string, project: string) {
  const dir = join(profile, "project-checks");
  const identity = checkSettingsKey(project);
  return { dir, file: join(dir, identity + ".order.json") };
}

function stale(): never {
  throw new TaskboardError("STALE_SNAPSHOT", "The order or project checks changed.");
}

function boundCheckSnapshot(profile: string, project: string) {
  const { state } = projectCheckState(profile, project);
  if (state.status !== "bound") {
    stale();
  }
  return state;
}

// Called only for a new, unquoted dialogue message from the application frame.
export function managerCheckOrder(profile: string, project: string, message: string, text: string) {
  const match = enable.exec(text);
  if (!match && !cancel.test(text)) {
    return;
  }
  const { dir, file } = storage(profile, project);
  const board = join(project, ".tasks");
  directory(dir, true);
  withLock(dir, () => {
    if (cancel.test(text)) {
      if (existsSync(file)) {
        const order = readJson(file) as Order;
        if (order.result === "pending") {
          writeJson(file, { ...order, result: "revoked", updated: new Date().toISOString(), reason: message });
        }
      }
      return;
    }
    const current = boundCheckSnapshot(profile, project);
    if (!current.rules.some(rule => rule.mode !== "off" && rule.program === "cargo")) {
      stale();
    }
    const order: Order = {
      project,
      board: checkSettingsKey(board),
      profile: checkSettingsKey(profile),
      message,
      text,
      created: new Date().toISOString(),
      fingerprint: current.fingerprint,
      version: current.version,
      feature: match?.[1] ? "T-0780" : undefined,
      receipt: randomUUID(),
      result: current.trustedRustWsl === target ? "applied" : "pending",
    };
    writeJson(file, order);
  }, 0);
}

export async function fulfillCheckOrder(profile: string, project: string) {
  const { dir, file } = storage(profile, project);
  const order = existsSync(file) ? readJson(file) as Order : undefined;
  if (!order || order.project !== project || !enable.test(order.text) ||
      order.profile !== checkSettingsKey(profile) || order.board !== checkSettingsKey(join(project, ".tasks")) ||
      (order.result !== "pending" && order.result !== "applied")) {
    throw new TaskboardError("CONFIRMATION_REQUIRED", "No matching manager dialogue order.");
  }
  const original = order;
  function verify() {
    if (!isDeepStrictEqual(readJson(file), original) ||
        checkSettingsKey(join(project, ".tasks")) !== original.board || checkSettingsKey(profile) !== original.profile) {
      stale();
    }
  }
  function record(result: Order["result"], reason?: string) {
    return withLock(dir, () => {
      verify();
      const next = {
        ...original,
        receipt: original.receipt ?? randomUUID(),
        result,
        reason,
        updated: new Date().toISOString(),
      };
      if (reason === undefined) {
        delete next.reason;
      }
      writeJson(file, next);
      return next;
    }, 0);
  }
  const deny = async () => false;
  const state = boundCheckSnapshot(profile, project);
  if (state.trustedRustWsl === target) {
    return order.result === "applied" ? order : record("applied");
  }
  if (order.result !== "pending" || state.fingerprint !== order.fingerprint || state.version !== order.version) {
    if (order.result === "pending") {
      record("stale");
    }
    stale();
  }
  if (order.feature === "T-0780") {
    const rules = settings.executionSettings?.({ ...state, trustedRustWsl: target }).rules ?? [];
    const platforms = new Set(rules.filter(rule => rule.program === "cargo").map(rule => rule.localPlatform));
    if (!platforms.has("Windows") || !platforms.has("WSL " + target)) {
      return order.reason === "T-0780" ? order : record("pending", "T-0780");
    }
  }
  const edit = { version: order.version, trustedRustWsl: target };
  try {
    const preview = await cliProjectChecks(profile, project, "preview", edit, deny);
    if (!preview || !("token" in preview) || preview.before.status !== "bound" ||
        preview.before.fingerprint !== order.fingerprint || preview.missing.length) {
      stale();
    }
    const confirmOrder = async () => {
      verify();
      return true;
    };
    await cliProjectChecks(profile, project, "apply", { ...edit, token: preview.token },
      confirmOrder, undefined, undefined, verify);
    return record("applied");
  } catch (error) {
    if (error instanceof TaskboardError && error.code === "CHECKS_REQUIRED") {
      return record("pending", error.message);
    }
    throw error;
  }
}

function deliverResult(profile: string, order: Order) {
  const { project, receipt, result } = order;
  if (!receipt || order.delivered || result === "pending") {
    return false;
  }
  const { dir, file } = storage(profile, project);
  return withLock(dir, () => {
    if (!isDeepStrictEqual(readJson(file), order) || order.profile !== checkSettingsKey(profile) ||
        order.board !== checkSettingsKey(join(project, ".tasks"))) {
      stale();
    }
    const answers = {
      applied: "Проверки проекта теперь выполняются на Windows и в WSL archlinux.",
      revoked: "Переключение проверок на Windows и WSL archlinux отменено.",
      stale: "Настройки изменились. Переключение проверок на Windows и WSL archlinux не выполнено.",
    };
    const at = order.updated ?? order.created;
    const added = saveManagerHistory(project, Date.parse(at), receipt, {
      lane: "chat",
      items: [{
        id: order.message + "-checks",
        at,
        type: "agentMessage",
        title: "",
        text: answers[result],
        phase: "final_answer",
        status: "completed",
      }],
    });
    writeJson(file, { ...order, delivered: true });
    return added;
  }, 0);
}

let scanning = false;

export async function retryCheckOrders(profile: string, notify?: (project: string) => void) {
  const dir = join(profile, "project-checks");
  if (scanning || !existsSync(dir)) {
    return;
  }
  scanning = true;
  try {
    directory(dir);
    for (const name of readdirSync(dir)) {
      if (!/^[a-f0-9]{64}\.order\.json$/.test(name)) {
        continue;
      }
      try {
        const order = readJson(join(dir, name)) as Order;
        if (order.delivered || !existsSync(order.project) || name !== checkSettingsKey(order.project) + ".order.json") {
          continue;
        }
        if (order.result === "pending" && order.reason !== "T-0780" && order.updated &&
            Date.now() - Date.parse(order.updated) < 60_000) {
          continue;
        }
        const outcome = order.result === "pending" ? await fulfillCheckOrder(profile, order.project) : order;
        if (deliverResult(profile, outcome)) {
          notify?.(order.project);
        }
      } catch (error) {
        console.warn("Could not resume project checks order.", error);
      }
    }
  } catch (error) {
    console.warn("Could not read project checks orders.", error);
  } finally {
    scanning = false;
  }
}
