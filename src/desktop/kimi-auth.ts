import { safeStorage } from "electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { directory, writeAtomic } from "../cli/storage.ts";
import { kimiStatus, setKimiAuthMode } from "./kimi.ts";
import type { KimiAuthMode, KimiStatus } from "./kimi.ts";

export type KimiAuthOutcome = "verified" | "applied" | "savedApplied" | "invalidFormat" | "invalidKey" |
  "network" | "apiError" | "storageError" | "noKey" | "busy";

const credentialPath = (dataDirectory: string) => join(dataDirectory, "kimi-api-key");

function secureStorageAvailable(): boolean {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
}

export function readKimiApiKey(dataDirectory: string): string | undefined {
  let contents: Buffer;
  try {
    contents = readFileSync(credentialPath(dataDirectory));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!secureStorageAvailable()) throw new Error("Secure credential storage is unavailable.");
  return safeStorage.decryptString(contents);
}

async function verifyApiKey(key: string): Promise<KimiAuthOutcome | undefined> {
  try {
    const response = await fetch("https://api.moonshot.ai/v1/models", {
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) return "invalidKey";
    if (!response.ok) return "apiError";
  } catch {
    return "network";
  }
}

export async function setKimiAuth(dataDirectory: string, mode: KimiAuthMode, key: string):
    Promise<{ outcome: KimiAuthOutcome; status?: KimiStatus }> {
  if (mode === "api" && key && (key.length < 4 || key.length > 512 || !key.startsWith("sk-") || /[^A-Za-z0-9_-]/.test(key))) {
    return { outcome: "invalidFormat" };
  }
  if (mode === "api" && key) {
    const failure = await verifyApiKey(key);
    if (failure) return { outcome: failure };
  }
  try {
    if (mode === "api") {
      if (key) {
        if (!secureStorageAvailable()) return { outcome: "storageError" };
        directory(dataDirectory, true);
        writeAtomic(credentialPath(dataDirectory), safeStorage.encryptString(key));
      } else if (!readKimiApiKey(dataDirectory)) {
        return { outcome: "noKey" };
      }
    }
    setKimiAuthMode(dataDirectory, mode);
    const apiKey = mode === "api" ? readKimiApiKey(dataDirectory) : undefined;
    const outcome = mode === "profile" ? "applied" : key ? "verified" : "savedApplied";
    return { outcome, status: await kimiStatus(dataDirectory, apiKey) };
  } catch {
    return { outcome: "storageError" };
  }
}
