import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureCliSnapshot, snapshotEndpoint, snapshotFailure } from "./cli-snapshot.ts";
import { boardWatchHandoffMs, boardWatchRetryMs } from "./board-watch-protocol.ts";
import type { BoardWatchRequest, BoardWatchUpdate } from "./board-watch-protocol.ts";
import type { RuntimeEntry } from "./board-runtime.ts";

type Listener = (snapshot?: string, runtime?: RuntimeEntry[]) => void;

type Successor = {
  child: ChildProcess;
  ready: boolean;
  needsReplacement?: boolean;
  deadline: NodeJS.Timeout;
  pending: Set<number>;
  updates: Map<number, { snapshot?: string; runtime?: RuntimeEntry[] }>;
};

export class BoardWatchProcess {
  private nextId = 0;
  private subscriptions = new Map<number, { project: string; profile?: string; receive: Listener }>();
  private child?: ChildProcess;
  private successor?: Successor;
  private retry?: NodeJS.Timeout;
  private ready = false;
  private checking?: symbol;

  subscribe(project: string, receive: Listener, profile?: string): () => void {
    const id = ++this.nextId;
    this.subscriptions.set(id, { project, profile, receive });
    this.send({ action: "subscribe", id, project, profile });
    if (!this.child && !this.retry) this.launch();

    return () => {
      if (!this.subscriptions.delete(id)) return;
      this.successor?.pending.delete(id);
      this.successor?.updates.delete(id);
      if (this.subscriptions.size) {
        this.send({ action: "unsubscribe", id });
        if (this.successor?.pending.size === 0) this.promote(this.successor);
        return;
      }
      clearTimeout(this.retry);
      this.retry = undefined;
      this.checking = undefined;
      this.ready = false;
      const child = this.child;
      this.child = undefined;
      const successor = this.clearSuccessor();
      if (successor?.child.connected) successor.child.disconnect();
      if (child?.connected) child.disconnect();
    };
  }

  private send(request: BoardWatchRequest) {
    if (this.successor && request.action === "subscribe") this.successor.pending.add(request.id);
    if (this.ready && this.child) this.sendTo(this.child, request);
    if (this.successor?.ready) this.sendTo(this.successor.child, request.action === "subscribe"
      ? { ...request, preparing: true }
      : request);
  }

  private sendTo(child: ChildProcess, request: BoardWatchRequest) {
    if (child.connected) {
      child.send(request, error => {
        if (error && child.connected) child.disconnect();
      });
    }
  }

  private reconnect(failure?: string) {
    this.checking = undefined;
    this.child = undefined;
    this.ready = false;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.launch();
    }, boardWatchRetryMs);
    // A launch can fail before the first tab is attached. Report it after bind.
    queueMicrotask(() => {
      if (this.child) return;
      for (const { receive } of this.subscriptions.values()) receive(failure);
    });
  }

  private clearSuccessor() {
    const successor = this.successor;
    this.successor = undefined;
    clearTimeout(successor?.deadline);
    return successor;
  }

  private promote(successor: Successor) {
    if (this.successor !== successor) return;
    this.clearSuccessor();
    const previous = this.child;
    this.child = successor.child;
    this.ready = successor.ready;
    if (previous?.connected) previous.disconnect();
    for (const [id, { snapshot, runtime }] of successor.updates) {
      const receive = this.subscriptions.get(id)?.receive;
      if (runtime) receive?.(undefined, runtime);
      if (snapshot !== undefined) receive?.(snapshot);
    }
    if (successor.needsReplacement && this.child === successor.child) this.launch(true);
  }

  private async launch(replacing = false) {
    // The broker itself imports CLI helpers before it can start its workers.
    if (this.checking) return;
    const check = ensureCliSnapshot();
    if (check) {
      const attempt = Symbol();
      this.checking = attempt;
      try {
        await check;
      } catch (cause) {
        if (this.checking === attempt) {
          const error = { code: "CLI_UNAVAILABLE", message: snapshotFailure(cause) };
          if (this.child?.connected) this.child.disconnect();
          this.reconnect(JSON.stringify({ ok: false, error }));
        }
        return;
      }
      if (this.checking !== attempt) return;
      this.checking = undefined;
    }
    let child: ChildProcess;
    try {
      const args = snapshotEndpoint ? [snapshotEndpoint] : [];
      child = fork(fileURLToPath(new URL("./board-watch-broker.ts", import.meta.url)), args, {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        execArgv: [],
        serialization: "advanced",
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true,
      });
    } catch {
      if (replacing && this.child?.connected) this.child.disconnect();
      else this.reconnect();
      return;
    }
    if (replacing) {
      const successor: Successor = {
        child, ready: false,
        deadline: setTimeout(() => this.promote(successor), boardWatchHandoffMs),
        pending: new Set(this.subscriptions.keys()),
        updates: new Map(),
      };
      this.successor = successor;
    } else {
      this.child = child;
    }
    child.once("spawn", () => {
      if (this.child === child) this.ready = true;
      else if (this.successor?.child === child) this.successor.ready = true;
      else {
        if (child.connected) child.disconnect();
        return;
      }
      for (const [id, { project, profile }] of this.subscriptions) {
        this.sendTo(child, {
          action: "subscribe", id, project, profile, preparing: this.successor?.child === child,
        });
      }
    });
    child.on("message", (update: BoardWatchUpdate) => {
      if ("replace" in update) {
        if (this.child === child && !this.successor) this.launch(true);
        else if (this.successor?.child === child) this.successor.needsReplacement = true;
        return;
      }
      const successor = this.successor;
      if (successor?.child === child && this.subscriptions.has(update.id)) {
        const buffered = successor.updates.get(update.id) ?? {};
        if ("runtime" in update) {
          buffered.runtime = update.runtime;
        } else if (update.snapshot !== undefined) {
          buffered.snapshot = update.snapshot;
          successor.pending.delete(update.id);
        }
        successor.updates.set(update.id, buffered);
        if (!successor.pending.size) this.promote(successor);
        return;
      }
      if (this.child !== child) return;
      const receive = this.subscriptions.get(update.id)?.receive;
      if ("runtime" in update) receive?.(undefined, update.runtime);
      else receive?.(update.snapshot);
    });
    child.on("error", error => {
      console.warn("Board watch process failed:", error.message);
    });
    const closed = () => {
      if (this.successor?.child === child) {
        this.clearSuccessor();
        // Retire the stalled process even if preparing its replacement failed.
        if (this.child?.connected) this.child.disconnect();
      } else if (this.child === child) {
        if (this.successor) this.promote(this.successor);
        else this.reconnect();
      }
    };
    // Subprocess exit is sufficient to invalidate its snapshots. On Windows
    // inherited handles can keep the IPC channel open after a forced exit.
    child.once("exit", closed);
    child.once("close", closed);
  }
}
