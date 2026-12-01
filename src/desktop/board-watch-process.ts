import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { boardWatchRetryMs } from "./board-watch-protocol.ts";
import type { BoardWatchRequest, BoardWatchUpdate } from "./board-watch-protocol.ts";

type Listener = (snapshot?: string) => void;

export class BoardWatchProcess {
  private nextId = 0;
  private subscriptions = new Map<number, { project: string; receive: Listener }>();
  private child?: ChildProcess;
  private retry?: NodeJS.Timeout;
  private ready = false;

  subscribe(project: string, receive: Listener): () => void {
    const id = ++this.nextId;
    this.subscriptions.set(id, { project, receive });
    this.send({ action: "subscribe", id, project });
    if (!this.child && !this.retry) this.launch();

    return () => {
      if (!this.subscriptions.delete(id)) return;
      if (this.subscriptions.size) {
        this.send({ action: "unsubscribe", id });
        return;
      }
      clearTimeout(this.retry);
      this.retry = undefined;
      this.ready = false;
      const child = this.child;
      this.child = undefined;
      child?.kill();
    };
  }

  private send(request: BoardWatchRequest) {
    const child = this.child;
    if (this.ready && child?.connected) {
      child.send(request, error => {
        if (error && this.child === child) child.kill();
      });
    }
  }

  private reconnect() {
    this.child = undefined;
    this.ready = false;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.launch();
    }, boardWatchRetryMs);
    // A launch can fail before the first tab is attached. Report it after bind.
    queueMicrotask(() => {
      if (this.child) return;
      for (const { receive } of this.subscriptions.values()) receive();
    });
  }

  private launch() {
    let child: ChildProcess;
    try {
      child = fork(fileURLToPath(new URL("./board-watch-broker.ts", import.meta.url)), [], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        execArgv: [],
        serialization: "advanced",
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true,
      });
    } catch {
      this.reconnect();
      return;
    }
    this.child = child;
    child.once("spawn", () => {
      if (this.child !== child) {
        child.kill();
        return;
      }
      this.ready = true;
      for (const [id, { project }] of this.subscriptions) this.send({ action: "subscribe", id, project });
    });
    child.on("message", ({ id, snapshot }: BoardWatchUpdate) => {
      if (this.child === child) this.subscriptions.get(id)?.receive(snapshot);
    });
    child.on("error", error => {
      console.warn("Board watch process failed:", error.message);
    });
    child.once("close", () => {
      if (this.child === child) this.reconnect();
    });
  }
}
