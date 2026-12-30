import localization from "../../src/desktop/localization.cjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type { RunActivity } from "../../src/cli/model.ts";
import type { BoardActivity } from "../../src/desktop/codex-chat.ts";

const chatSource = readFileSync(new URL("../../src/desktop/chat.js", import.meta.url), "utf8");
const prefix = ["source-files.cjs", "markdown.js"].map(name =>
  readFileSync(new URL("../../src/desktop/" + name, import.meta.url), "utf8")).join("\n");
const rowKeySource = readFileSync(new URL("../../src/desktop/renderer.js", import.meta.url), "utf8")
  .match(/^const activityRowKey = .*;$/m)?.[0];
assert.ok(rowKeySource);
type RunContext = { dialogue?: boolean; managerWork?: boolean; reviewerAttempt?: string; liveIds?: Set<string> };

// Verify renderer state and content independently of Chromium layout (scripts/check-chat.mjs).
export function chatFixture(russian = true, chat?: string) {
  class Node {
    tag: string;
    className: string;
    children: Node[] = [];
    parent?: Node;
    dataset: Record<string, string> = {};
    open = false;
    hidden = false;
    value = "";
    click?: () => unknown;
    constructor(tag: string, text = "", className = "") {
      this.tag = tag;
      this.value = typeof text === "function" ? (text as () => string)() : text;
      this.className = className;
    }
    get firstChild(): Node | null { return this.children[0] ?? null; }
    insertBefore(node: Node, reference: Node | null): Node {
      if (node === reference) {
        return node;
      }
      if (node.parent) {
        node.parent.children.splice(node.parent.children.indexOf(node), 1);
      }
      const index = reference ? this.children.indexOf(reference) : this.children.length;
      assert.ok(index >= 0, "The reference must belong to the parent");
      node.parent = this;
      this.children.splice(index, 0, node);
      return node;
    }
    get textContent(): string { return this.value + this.children.map(child => child.textContent).join(""); }
    classList = { add: (name: string) => { this.className += " " + name; } };
    set innerText(text: string) { this.value = typeof text === "function" ? (text as () => string)() : text; }
    append(...nodes: Node[]) {
      for (const node of nodes) {
        node.parent = this;
        this.children.push(node);
      }
    }
    replaceChildren(...nodes: Node[]) {
      for (const child of this.children) {
        child.parent = undefined;
      }
      this.children = [];
      this.append(...nodes);
    }
    matches(selector: string) { return selector.startsWith(".") ? this.className.split(" ").includes(selector.slice(1)) : this.tag === selector; }
    querySelectorAll(selector: string): Node[] {
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0]; }
    closest(selector: string): Node | undefined { return this.matches(selector) ? this : this.parent?.closest(selector); }
    contains(node?: Node): boolean { return node === this || this.children.some(child => child.contains(node)); }
    focus() { document.activeElement = this; }
    addEventListener() {}
    setAttribute() {}
  }
  const document = { activeElement: new Node("body") };
  const frame = { russian };
  const previews: unknown[][] = [];
  const reads: string[] = [];
  const saves: string[] = [];
  const outputSaves: Array<[string, string, number]> = [];
  const openedTasks: string[] = [];
  const { renderRunActivity, boardWaitStatus, stageResultMessage } = runInNewContext(
    prefix + "\n" + (chat ?? chatSource) + "\n" + rowKeySource + "\n({ renderRunActivity, boardWaitStatus, stageResultMessage })", {
    window: {}, document, frame, taskInSheet: undefined,
    t: (key: string, parameters = {}) => localization.text(key, parameters, frame.russian ? "ru" : "en"),
    localization: {
      ...localization,
      get locale() {
        return frame.russian ? "ru" : "en";
      },
    },
    bindLocalized(node: any, property: string, render: () => string, attribute = false) {
      const value = render();
      if (attribute) {
        node.setAttribute(property, value);
      } else {
        node[property] = value;
      }
      return value;
    },
    element: (tag: string, text?: string, className?: string) => new Node(tag, text, className),
    icon: (name: string) => new Node("svg", name),
    button: (text: string, click: () => unknown, className: string) => Object.assign(new Node("button", text, className), { click }),
    openImagePreview: (...args: unknown[]) => previews.push(args),
    showTask: (id: string) => openedTasks.push(id),
    api: {
      isWindows: true,
      runImagePreview: (_id: string, path: string) => reads.push(path),
      saveRunImage: (_id: string, path: string) => saves.push(path),
      saveReviewerCommandOutput: async (id: string, attempt: string, position: number) => {
        outputSaves.push([id, attempt, position]);
        return { ok: true };
      },
    },
    IntersectionObserver: class { observe() {} },
  }) as {
    renderRunActivity: (container: Node, items: RunActivity[], completed?: boolean, durationMs?: number, taskId?: string,
      context?: RunContext) => void;
    boardWaitStatus: (item?: RunActivity) => string | undefined;
    stageResultMessage: (item: RunActivity, attempt: {
      definition?: { artifactOutputs?: Record<string, string> };
      finish: { run: { outputs: Record<string, string> } };
    }, context: { taskId: string }) => Node;
  };
  const container = new Node("li");
  const row = (id: string) => container.querySelectorAll("details").find(node => node.dataset.item === "item:" + id)!;
  return {
    render: (items: RunActivity[], completed = false, durationMs?: number, context?: RunContext) => {
      renderRunActivity(container, items, completed, durationMs, "T-0042", context && { ...context, liveIds: new Set<string>() });
    },
    boardWaitStatus, container, document, row, frame, previews, reads, saves, outputSaves, openedTasks, stageResultMessage,
  };
}
