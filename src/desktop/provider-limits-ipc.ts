import { webFrameMain, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from "electron";
import type { ProviderLimits } from "./provider-limits.ts";

// Keep provenance after destruction without retaining the window or its tabs.
const owners = new WeakMap<WebContents, BrowserWindow>();

export function registerLimitsWindow(window: BrowserWindow) {
  owners.set(window.webContents, window);
}

export async function providerLimits(event: IpcMainInvokeEvent, url: string, refresh: () => Promise<ProviderLimits[]>) {
  const { sender } = event;
  const owner = owners.get(sender);
  if (!owner) {
    throw new Error("Unexpected application frame.");
  }
  if (sender.isDestroyed() || owner.isDestroyed()) {
    return [];
  }
  // senderFrame warns when the document has already been replaced.
  const frame = webFrameMain.fromId(event.processId, event.frameId);
  if (!frame || frame.detached) {
    return [];
  }
  if (frame !== sender.mainFrame || frame.url !== url) {
    throw new Error("Unexpected application frame.");
  }

  const cancelled = Promise.withResolvers<ProviderLimits[]>();
  const cancel = () => cancelled.resolve([]);
  owner.once("closed", cancel);
  sender.once("destroyed", cancel);
  sender.once("did-navigate", cancel);
  sender.once("render-process-gone", cancel);
  try {
    const limits = await Promise.race([refresh(), cancelled.promise]);
    return limits.map(({ resetObservationAccount, availableResetIds, ...visible }) => visible);
  } finally {
    owner.off("closed", cancel);
    sender.off("destroyed", cancel);
    sender.off("did-navigate", cancel);
    sender.off("render-process-gone", cancel);
  }
}
