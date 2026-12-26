import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import localization from "../src/desktop/localization.cjs";
import { readJson, writeJson } from "../src/cli/storage.ts";

test("language IPC updates all windows and the open tray menu and survives preference reload", t => {
  const profile = mkdtempSync(join(tmpdir(), "taskboard-language-settings-"));
  t.after(() => { localization.select("en"); rmSync(profile, { recursive: true }); });
  const source = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
  const names = new Set(["themes", "theme", "loadTheme", "isTheme"]);
  const selected = ast.statements.filter(node =>
    ts.isFunctionDeclaration(node) ? Boolean(node.name && names.has(node.name.text)) :
    ts.isVariableStatement(node) ? node.declarationList.declarations.some(d => ts.isIdentifier(d.name) && names.has(d.name.text)) :
    ts.isExpressionStatement(node) && /^ipcMain.handle\("appearance:(theme|language)"/.test(node.getText(ast)));
  const handlers = new Map<string, (event: unknown, value: unknown) => any>();
  const sent: string[] = [];
  const trayLocales: string[] = [];
  const first = { project: "one", draft: "unsent 日本語" }, second = { project: "two", queue: ["queued"] };
  const runtime = runInNewContext(stripTypeScriptTypes(selected.map(node => node.getText(ast)).join("\n")) + "\n({loadTheme})", {
    localization, t: localization.text, readJson, writeJson, join,
    mkdirSync() {}, stateOf() {}, app: { getPath: () => profile, getPreferredSystemLanguages: () => ["ja-JP", "en-US"] },
    nativeTheme: {}, ipcMain: { handle: (name: string, handler: any) => handlers.set(name, handler) },
    tray: {},
    syncTrayMenu: () => trayLocales.push(localization.locale),
    windowStates: new Map([[1, { active: first, window: { isDestroyed: () => false, webContents: { send: () => {} } } }],
      [2, { active: second, window: { isDestroyed: () => false, webContents: { send: () => {} } } }]]),
    send: (active: {project: string}) => sent.push(active.project),
    cliFailure: (code: string, message: string) => ({ ok: false, error: { code, message } }),
  });
  const language = handlers.get("appearance:language")!, theme = handlers.get("appearance:theme")!;
  const result = language({}, "pl");
  assert.equal(result.ok, true);
  assert.deepEqual({ ...result.data }, { locale: "pl", preference: "pl" });
  assert.equal(localization.locale, "pl");
  assert.deepEqual(sent, ["one", "two"]);
  assert.equal(first.draft, "unsent 日本語"); assert.deepEqual(second.queue, ["queued"]);
  assert.equal(theme({}, "dark").ok, true);
  assert.deepEqual(readJson(join(profile, "appearance.json")), { theme: "dark", language: "pl" });
  localization.select("en"); runtime.loadTheme();
  assert.equal(localization.locale, "pl");
  const system = language({}, "system");
  assert.equal(system.ok, true);
  assert.deepEqual({ ...system.data }, { locale: "ja", preference: "system" });
  assert.equal(localization.locale, "ja");
  localization.select("en"); runtime.loadTheme();
  assert.equal(localization.locale, "ja");
  assert.equal(language({}, "invalid").error.code, "INVALID_INPUT");
  assert.equal(localization.locale, "ja");
  writeFileSync(join(profile, "appearance.json"), '{"theme":"light","language":"unknown"}');
  runtime.loadTheme();
  assert.equal(localization.locale, "ja");
  assert.deepEqual(trayLocales, ["pl", "ja"]);
});

test("bootstrap and pushed frames can arrive in either order without losing the latest board or language", async () => {
  const renderer = readFileSync(new URL("../src/desktop/renderer.js", import.meta.url), "utf8");
  const ast = ts.createSourceFile("renderer.js", renderer, ts.ScriptTarget.Latest, true);
  const load = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "loadBoardFrames")!;
  const dictionary = readFileSync(new URL("../src/desktop/localization.cjs", import.meta.url), "utf8");
  type Language = { locale: string; preference: string; english?: Record<string, string>; messages?: Record<string, string> };
  const english = { greeting: "Hello" };
  const french = { locale: "fr", preference: "fr", english, messages: { greeting: "Bonjour" } };
  const german = { locale: "de", preference: "de", english, messages: { greeting: "Hallo" } };
  const initialBoard = { gitInfo: "initial", tasks: [{ id: "T-0001", criteria: ["verified"] }] };
  const replacement = { ...initialBoard, gitInfo: "changed" };
  type Snapshot = { version: number; project?: string; localization: Language; board?: typeof initialBoard; boardUnchanged?: boolean };
  for (const fullFirst of [true, false]) {
    const frame: Partial<Snapshot> = {};
    const language = runInNewContext(dictionary + "\nglobalThis.taskboardLocalization", {});
    let receive!: (value: Snapshot) => void;
    const ready = runInNewContext(load.getText(ast) + "\nloadBoardFrames()", {
      frame, localization: language,
      api: { subscribe(listener: typeof receive) { receive = listener; },
        bootstrap: async () => ({ version: 1, project: "one", board: initialBoard, localization: french }) },
      update(next: Parameters<typeof receive>[0]) {
        Object.assign(frame, { board: undefined }, next);
        language.install(next.localization);
      },
    });
    if (fullFirst) receive({ version: 2, project: "two", board: replacement, localization: german });
    const locale = fullFirst ? "de" : "fr";
    const project = fullFirst ? "two" : "one";
    const activity = { project, boardUnchanged: true, localization: { locale, preference: "system" } };
    receive({ ...activity, version: 3 });
    await ready;
    assert.equal(frame.version, 3);
    assert.equal(language.state().preference, "system");
    assert.equal(language.text("greeting"), fullFirst ? "Hallo" : "Bonjour");
    const expected = fullFirst ? replacement : initialBoard;
    assert.deepEqual({ ...frame.board }, expected);
    assert.notEqual(frame.board, expected);
    frame.board!.gitInfo = "optimistic";
    receive({ ...activity, version: 4 });
    assert.equal(frame.board?.gitInfo, expected.gitInfo);
    assert.equal(frame.board?.tasks, expected.tasks);
    receive({ version: 5, localization: fullFirst ? french : german });
    assert.equal(frame.board, undefined);
    assert.equal(language.catalogs[locale], undefined);
    assert.equal(language.catalogs.en, english);
  }
});
