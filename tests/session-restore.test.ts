import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
const names = new Set([
  "createWindow",
  "bind",
  "rememberBoard",
  "loadProject",
  "readProject",
  "openProject",
  "activateTab",
  "closeTab",
]);
const lifecycle = parsed.statements.filter(node => ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text))
  .map(node => node.getText(parsed)).join("\n");

function fixture(projects = ["slow", "active", "broken"], selected = "active", holdHtml = false) {
  const htmlLoad = Promise.withResolvers<void>();
  if (!holdHtml) htmlLoad.resolve();
  const requests = new Map<string, ReturnType<typeof Promise.withResolvers<any>>>();
  const calls: string[] = [];
  const frames: { project?: string; loading?: boolean; restoring: boolean; error?: any; board?: any; tabs: string[] }[] = [];
  const bound = new Set<any>();
  const usageRequests: string[] = [];
  const navigationErrors: Error[] = [];
  const windowStates = new Map();
  let closingGuard = false;
  let released = 0;
  let nextId = 0;
  class Window extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { id: ++nextId, setWindowOpenHandler() {} });
    destroyed = false;
    loadingMainFrame = false;
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.emit("closed");
    }
    loadFile() {
      calls.push("html");
      this.loadingMainFrame = true;
      this.webContents.emit("did-start-loading");
      return htmlLoad.promise.then(() => {
        this.loadingMainFrame = false;
        this.webContents.emit("did-finish-load");
      });
    }
  }
  const api = runInNewContext(stripTypeScriptTypes(lifecycle).replaceAll("import.meta.url", '"file:///app/main.ts"') + "\n({ createWindow, activateTab, closeTab, openProject })", {
    URL,
    console: { error: (error: Error) => navigationErrors.push(error) },
    BrowserWindow: Window, windowStates, customTitleBar: false, html: "app", fileURLToPath: (v: any) => v,
    checkWindowOptions: {}, checkWebPreferences: {},
    registerLimitsWindow() {},
    projectPath: (v: string) => v, projectIdentity: (v: string) => v, existsSync: () => true,
    callCli: (project: string) => {
      calls.push(project);
      const request = Promise.withResolvers<any>();
      requests.set(project, request);
      return request.promise;
    },
    cliFailure: (code: string, message: string) => ({ ok: false, error: { code, message } }), lang: (v: string) => v,
    subscriptions: new Map(),
    subscribe: (_project: string, board: unknown) => ({ board, tabs: bound }),
    readProjectChecks() {},
    recoverProjectChecks: async () => {},
    observeBoardNotices() {},
    scheduleAutoReview() {},
    commonCodexUsage: () => ({ register() {} }),
    updateCommonBudget() {},
    app: { getPath: () => "profile" },
    rememberRecentBoard: (_app: string, _profile: string, path: string) => [path],
    recentBoards: [],
    recentBoardNames: new Map(),
    collectProjectUsage: async (project: string) => {
      usageRequests.push(project);
    },
    unbind: (tab: any) => bound.delete(tab),
    confirmProjectClose: async () => {
      closingGuard = true;
      return () => {
        closingGuard = false;
        released++;
      };
    },
    saveSession() {},
    quitPending: false,
    restartQuiescing: false,
    collectClosingProjectUsage: async () => assert.equal(closingGuard, true),
    send: (tab: any) => {
      if (tab.window.isDestroyed() || tab.window.loadingMainFrame) return;
      const owner = windowStates.get(tab.window.webContents.id);
      frames.push({
        project: owner.active.project,
        loading: owner.active.loading,
        restoring: owner.restoring,
        error: owner.active.error,
        board: owner.active.board,
        tabs: Array.from(owner.tabs, (t: any) => t.project),
      });
    },
  });
  const state = api.createWindow(projects, selected);
  const finish = async (project: string, ok = true) => {
    if (!requests.has(project)) await new Promise(resolve => setImmediate(resolve));
    requests.get(project)!.resolve(ok
      ? { ok, data: { project, settings: { name: project }, tasks: [], tags: [] } }
      : { ok, error: { code: "PROJECT_UNAVAILABLE" } });
    await new Promise(resolve => setImmediate(resolve));
  };
  return { api, state, requests, calls, frames, bound, usageRequests, finish, htmlLoad, windowStates, navigationErrors, released: () => released };
}

test("a snapshot read during navigation is published only after HTML, with other tabs still pending", async () => {
  const f = fixture(undefined, undefined, true);
  assert.equal(f.calls[0], "html");
  assert.deepEqual(f.calls, ["html", "active"]);
  await f.finish("active");
  assert.equal(f.state.active.board, undefined);
  assert.equal(f.bound.size, 0);
  assert.equal(f.frames.length, 0);
  assert.deepEqual(f.usageRequests, []);
  f.htmlLoad.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ["html", "active", "slow", "broken"]);
  assert.deepEqual(f.usageRequests, ["active"]);
  assert.equal(f.frames.at(-1)?.board?.project, "active");
  assert.equal(f.frames.at(-1)?.restoring, false);
  assert.equal(f.state.tabs[0].loading, true);
  assert.equal(f.state.tabs[2].loading, true);
  await f.finish("broken", false);
  await f.finish("slow");
  await f.state.ready;
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.usageRequests, ["active", "slow"]);
});

test("opening a pending saved project reuses its request and preserves explicit selection", async () => {
  const f = fixture(undefined, undefined, true);
  const open = f.api.openProject(f.state.active, "slow");
  await f.finish("active");
  f.htmlLoad.resolve();
  await f.finish("broken", false);
  assert.equal(f.state.active.project, "slow");
  assert.equal(f.frames.at(-1)?.board, undefined);
  await f.finish("slow");
  await open;
  await f.state.ready;
  assert.equal(f.frames.at(-1)?.board?.project, "slow");
  assert.equal(f.calls.filter(call => call === "slow").length, 1);
});

test("closing during navigation drops a buffered snapshot and reopening restores the saved selection", async () => {
  const f = fixture(undefined, undefined, true);
  await f.finish("active");
  f.state.window.destroy();
  f.htmlLoad.reject(new Error("navigation cancelled"));
  await f.state.ready;
  assert.deepEqual(f.calls, ["html", "active"]);
  assert.equal(f.bound.size, 0);
  assert.equal(f.frames.length, 0);
  assert.equal(f.windowStates.size, 0);

  // Give the new navigation an independent HTML response, as Electron does.
  const reopened = fixture();
  await reopened.finish("active");
  await reopened.finish("slow");
  await reopened.finish("broken", false);
  await reopened.state.ready;
  assert.equal(reopened.frames.at(-1)?.board?.project, "active");
  reopened.state.window.destroy();
  assert.equal(reopened.bound.size, 0);
  assert.equal(reopened.windowStates.size, 0);
});

test("closing before the active response drops the late snapshot and skips queued background reads", async () => {
  const f = fixture(undefined, undefined, true);
  f.state.window.destroy();
  f.htmlLoad.reject(new Error("navigation cancelled"));
  await f.finish("active");
  await f.state.ready;
  assert.deepEqual(f.calls, ["html", "active"]);
  assert.equal(f.bound.size, 0);
  assert.equal(f.frames.length, 0);
  assert.equal(f.windowStates.size, 0);
});

test("a failed navigation keeps board binding disabled until successful navigation", async () => {
  const f = fixture(["active"], "active", true);
  await f.finish("active");
  f.htmlLoad.reject(new Error("navigation failed"));
  await f.state.ready;
  assert.equal(f.navigationErrors.length, 1);
  assert.equal(f.bound.size, 0);

  const blockedOpen = f.api.openProject(f.state.active, "active");
  await f.finish("active");
  await blockedOpen;
  assert.equal(f.bound.size, 0);

  f.state.window.loadingMainFrame = false;
  f.state.window.webContents.emit("did-finish-load");
  const recoveredOpen = f.api.openProject(f.state.active, "active");
  await f.finish("active");
  await recoveredOpen;
  assert.equal(f.frames.at(-1)?.board?.project, "active");
  assert.equal(f.bound.size, 1);
});

test("startup selects saved tab before bootstrap and loads all boards independently", async () => {
  const f = fixture();
  assert.equal(f.state.active.project, "active");
  assert.deepEqual(Array.from(f.state.tabs, (t: any) => t.project), ["slow", "active", "broken"]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.size, 3);
  await f.finish("active");
  assert.equal(f.frames.at(-1)!.loading, false);
  assert.equal(f.frames.at(-1)!.restoring, false);
  assert.equal(f.frames.at(-1)!.board.project, "active");
  await f.finish("broken", false);
  assert.equal(f.frames.at(-1)!.error, undefined);
  await f.finish("slow");
  await f.state.ready;
  assert.ok(f.frames.every(frame => frame.project === "active"));
  assert.equal(f.bound.size, 2);
  assert.equal(f.state.tabs[2].error.code, "PROJECT_UNAVAILABLE");
  f.api.activateTab(f.state, f.state.tabs[2]);
  assert.equal(f.frames.at(-1)!.error.code, "PROJECT_UNAVAILABLE");
});

for (const action of ["switch", "close-background", "close-active"]) {
  test(`user ${action} wins over late restoration`, async () => {
    const f = fixture();
    await Promise.resolve();
    if (action === "switch") f.api.activateTab(f.state, f.state.tabs[0]);
    else await f.api.closeTab(f.state, f.state.tabs[action === "close-active" ? 1 : 0]);
    const chosen = f.state.active;
    await f.finish("active"); await f.finish("broken", false); await f.finish("slow");
    await f.state.ready;
    assert.equal(f.state.active, chosen);
    assert.equal(f.state.tabs.length, action === "switch" ? 3 : 2);
    assert.equal(f.bound.size, action === "switch" ? 2 : 1);
    assert.equal(f.released(), action === "switch" ? 0 : 1);
  });
}

for (const first of ["active", "slow"]) {
  test(`unavailable saved selection falls back regardless of completion order: ${first}`, async () => {
    const f = fixture(["slow", "active"], "active");
    await Promise.resolve();
    await f.finish(first, first !== "active");
    await f.finish(first === "active" ? "slow" : "active", first === "active");
    await f.state.ready;
    assert.equal(f.state.active.project, "slow");
    assert.equal(f.state.tabs.length, 2);
  });
}

test("explicit selection of failed startup tab prevents late fallback", async () => {
  const f = fixture(["slow", "active"]);
  await Promise.resolve(); await f.finish("active", false);
  f.api.activateTab(f.state, f.state.active);
  await f.finish("slow"); await f.state.ready;
  assert.equal(f.state.active.project, "active");
});

test("empty session shows welcome without a CLI request; all unavailable tabs stay open", async () => {
  const empty = fixture([]); await empty.state.ready;
  assert.equal(empty.state.active.project, undefined);
  assert.equal(empty.state.restoring, false);
  assert.equal(empty.requests.size, 0);
  const f = fixture(["slow", "active"]); await Promise.resolve();
  await f.finish("active", false); await f.finish("slow", false); await f.state.ready;
  assert.equal(f.state.active.project, "active");
  assert.equal(f.state.tabs.length, 2);
});
