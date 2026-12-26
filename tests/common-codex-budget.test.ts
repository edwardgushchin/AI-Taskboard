import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptyTokenCounts } from "../src/cli/token-usage.ts";
import { BoardCodexUsage, recordCodexDailyUsage, type CodexBudgetRole } from "../src/desktop/codex-daily-budget.ts";
import { CommonCodexBudget, parseCommonCodexLimit } from "../src/desktop/common-codex-budget.ts";
import { CodexTokenUsage } from "../src/desktop/codex-token-usage.ts";
import { discoverBudgetBoards } from "../src/desktop/codex-budget-migration.ts";
import { readKnownRecentBoards, readRecentBoards, rememberRecentBoard } from "../src/desktop/recent-boards.ts";

function terminalReport(threadId: string, turnId: string, at: number, tokens: number) {
  return {
    id: turnId, sequence: 1,
    records: [{
      ...emptyTokenCounts(), threadId, turnId, model: "model", incomplete: false,
      completedAt: at, dailyTokens: tokens, dailyTokensExcludeCache: true as const,
    }],
  };
}

test("common budget accepts only positive decimal integers or an empty field", () => {
  for (const value of ["123abc", "0x10", "1e3", "+5", "-5", "1.5", "١٠", "10\n", " 10", "0",
    "9007199254740992", 123, null]) {
    assert.equal(parseCommonCodexLimit(value), undefined, String(value));
  }
  assert.equal(parseCommonCodexLimit("00123"), 123);
  assert.equal(parseCommonCodexLimit("9007199254740991"), Number.MAX_SAFE_INTEGER);
  assert.equal(parseCommonCodexLimit(""), null);
});

test("migration finds a closed board outside the legacy ten, using archived session metadata", async t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-import-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profile");
  const project = join(root, "evicted-board");
  mkdirSync(profile);
  mkdirSync(join(project, ".tasks"), { recursive: true });
  writeFileSync(join(project, ".tasks", "board.json"), "{}");
  const at = new Date(2026, 10, 29, 10).getTime();
  const thread = "01900000-0000-7000-8000-000000000001";
  const otherThread = "01900000-0000-7000-8000-000000000002";
  assert.equal(recordCodexDailyUsage(project, "reviewer", terminalReport(thread, "recorded", at, 55)), true);
  const recent = Array.from({ length: 10 }, (_, index) => join(root, "recent-" + index));
  for (const board of recent) mkdirSync(board);
  writeFileSync(join(profile, "recent-boards.json"), JSON.stringify(recent));
  assert.deepEqual(readRecentBoards(root, profile), recent);
  assert.ok(!readKnownRecentBoards(root, profile).includes(project));
  const cwd = join(project, ".worktrees", "T-0001"); // The old worktree was already removed.
  const updatedAt = at / 1_000;
  const calls: [boolean, string | null][] = [];
  const discovered: string[] = [];
  const complete = await discoverBudgetBoards(at, async (archived, cursor) => {
    calls.push([archived, cursor]);
    if (!archived) return { data: [{ id: otherThread, cwd, updatedAt }] };
    if (cursor === null) return { data: [{ id: otherThread, cwd, updatedAt }], nextCursor: "more" };
    return { data: [{ id: thread, cwd, updatedAt }] };
  }, (board, id) => new BoardCodexUsage(board).hasRecordedThread(id, at), board => discovered.push(board));
  assert.equal(complete, true);
  assert.deepEqual(calls, [[false, null], [true, null], [true, "more"]]);
  assert.deepEqual(discovered, [project]);
  const budget = new CommonCodexBudget(profile, board => new BoardCodexUsage(board));
  budget.register([...readKnownRecentBoards(root, profile), ...discovered]);
  budget.setLimit(100, at);
  budget.finishLegacyImport();
  assert.equal(budget.get(at)?.remaining, 45);
  assert.equal(new CommonCodexBudget(profile, board => new BoardCodexUsage(board)).needsLegacyImport, false);
  rememberRecentBoard(root, profile, project);
  for (const board of [...recent].reverse()) rememberRecentBoard(root, profile, board);
  assert.deepEqual(readRecentBoards(root, profile), recent);
  assert.ok(readKnownRecentBoards(root, profile).includes(project));
});

test("a denied cwd leaves the import pending and persists later boards", async t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-denied-cwd-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profile");
  const denied = join(root, "denied");
  const healthy = join(root, "healthy");
  const at = new Date(2026, 10, 29, 10).getTime();
  mkdirSync(profile);
  const threads = [denied, healthy].map((cwd, index) => {
    const id = "01900000-0000-7000-8000-00000000000" + (index + 1);
    mkdirSync(join(cwd, ".tasks"), { recursive: true });
    writeFileSync(join(cwd, ".tasks", "board.json"), "{}");
    assert.ok(recordCodexDailyUsage(cwd, "executor", terminalReport(id, "turn", at, (index + 1) * 10)));
    return { id, cwd, updatedAt: at / 1_000 };
  });
  const usage = (board: string) => new BoardCodexUsage(board);
  const budget = new CommonCodexBudget(profile, usage);
  budget.setLimit(100, at);
  const target = join(denied, ".tasks", "board.json");
  const lstat = fs.lstatSync;
  const deniedStat = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstat>) => {
    if (args[0] === target) {
      throw Object.assign(new Error("Fixture directory access denied"), { code: "EACCES" });
    }
    return lstat(...args);
  });
  syncBuiltinESMExports();
  const run = () => discoverBudgetBoards(
    at,
    async archived => ({ data: archived ? threads : [] }),
    (board, id) => usage(board).hasRecordedThread(id, at),
    board => budget.register([board]),
  );
  try {
    assert.equal(await run(), false);
    const reopened = new CommonCodexBudget(profile, usage);
    assert.equal(reopened.get(at)?.spent, 20);
    assert.equal(reopened.get(at)?.reason, "unavailable");
  } finally {
    deniedStat.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await run(), true);
  budget.finishLegacyImport();
  assert.equal(budget.get(at)?.remaining, 70);
  assert.equal(budget.get(at)?.reason, undefined);
});

test("every session is verified against its board journal before opening an archive", async t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-known-thread-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const board = join(root, "closed-board");
  const at = new Date(2026, 10, 29, 10).getTime();
  mkdirSync(join(board, ".tasks"), { recursive: true });
  writeFileSync(join(board, ".tasks", "board.json"), "{}");
  const brokenArchive = join(root, "archived.jsonl");
  writeFileSync(brokenArchive, "not JSON");
  const first = "01900000-0000-7000-8000-000000000001";
  const second = "01900000-0000-7000-8000-000000000002";
  assert.ok(recordCodexDailyUsage(board, "executor", terminalReport(first, "first", at, 12)));
  assert.ok(recordCodexDailyUsage(board, "executor", terminalReport(second, "second", at, 18)));
  const usage = new BoardCodexUsage(board);
  const budget = new CommonCodexBudget(root, () => usage);
  budget.setLimit(100, at);
  const queried: string[] = [];
  const registered: string[] = [];
  const complete = await discoverBudgetBoards(
    at,
    async archived => ({
      data: archived ? [
        { id: first, cwd: board, updatedAt: at / 1_000 },
        { id: second, cwd: board, updatedAt: at / 1_000, path: brokenArchive },
      ] : [],
    }),
    (project, id) => {
      queried.push(id);
      assert.equal(project, board);
      return usage.hasRecordedThread(id, at);
    },
    project => {
      registered.push(project);
      budget.register([project]);
    },
  );
  assert.equal(complete, true);
  assert.deepEqual(queried, [first, second]);
  assert.deepEqual(registered, [board]);
  budget.finishLegacyImport();
  assert.equal(budget.get(at)?.remaining, 70);
  assert.equal(budget.get(at)?.reason, undefined);
});

test("the rollout prefix limit does not treat a truncated line as corruption", async t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-prefix-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = new Date(2026, 10, 29, 10).getTime();
  const id = "01900000-0000-7000-8000-000000000001";
  const path = join(root, "rollout.jsonl");
  const header = JSON.stringify({ type: "session_meta", payload: { id } }) + "\r\n";
  const padding = '{"type":"event_msg","payload":{"text":"';
  const prefixLength = 2 * 1024 * 1024;
  const line = padding + "a".repeat(prefixLength - Buffer.byteLength(header + padding) - 1) + 'я"}}';
  const issues: unknown[] = [];
  const scan = () => discoverBudgetBoards(
    at,
    async archived => ({ data: archived ? [] : [{ id, cwd: root, updatedAt: at / 1_000, path }] }),
    () => false,
    () => assert.fail("An unrelated chat cannot register a board"),
    issue => issues.push(issue.error),
  );

  writeFileSync(path, header + line);
  assert.equal(await scan(), true);
  const firstUserInput = JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Unrelated chat" } });
  writeFileSync(path, header + firstUserInput + "\nmalformed\n");
  assert.equal(await scan(), true);
  writeFileSync(path, header + padding + "x".repeat(4 * prefixLength) + '"}}\n');
  assert.equal(await scan(), true);
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id, text: "x".repeat(2 * prefixLength) } }));
  assert.equal(await scan(), true);
  writeFileSync(path, header + '{"type":"event_msg"}');
  assert.equal(await scan(), true);
  assert.deepEqual(issues, []);
  writeFileSync(path, header + '{"type":');
  assert.equal(await scan(), false);
  writeFileSync(path, header + 'malformed\n' + line);
  assert.equal(await scan(), false);
  writeFileSync(path, header.replace(id, id.replace(/1$/, "2")) + line);
  assert.equal(await scan(), false);
  assert.match(String(issues.at(-1)), /does not match the indexed thread/);
});

test("rollout ownership resolves a failed working-directory journal lookup", async t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-ownership-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwdBoard = join(root, "working-directory-board");
  const owner = join(root, "owner");
  const cwd = join(cwdBoard, "work");
  for (const board of [cwdBoard, owner]) {
    mkdirSync(join(board, ".tasks", "codex-daily-usage"), { recursive: true });
    writeFileSync(join(board, ".tasks", "board.json"), "{}");
  }
  mkdirSync(cwd);
  const at = new Date(2026, 10, 29, 10).getTime();
  const id = "01900000-0000-7000-8000-000000000001";
  assert.ok(recordCodexDailyUsage(owner, "executor", terminalReport(id, "owner-turn", at, 25)));
  const journal = join(cwdBoard, ".tasks", "codex-daily-usage", "2026-11-29.json");
  const path = join(root, "rollout.jsonl");
  const header = JSON.stringify({ type: "session_meta", payload: { id } });
  const prompt = (board: string) =>
    "Выполни задачу AI Taskboard T-0001 в назначенной рабочей папке.\nКорень доски: " + board + "\n";
  const registered: string[] = [];
  const issues: Array<{ project?: string; error: unknown }> = [];
  function scan(message?: string) {
    registered.length = 0;
    issues.length = 0;
    const hasInput = message !== undefined;
    if (hasInput) {
      const user = JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } });
      writeFileSync(path, header + "\n" + user);
    }
    return discoverBudgetBoards(
      at,
      async archived => ({ data: archived ? [] : [{ id, cwd, updatedAt: at / 1_000, path: hasInput ? path : undefined }] }),
      (board, threadId) => new BoardCodexUsage(board).hasRecordedThread(threadId, at),
      board => registered.push(board),
      issue => issues.push(issue),
    );
  }
  for (const [contents, diagnostic] of [
    ["broken", /Invalid JSON/],
    [JSON.stringify({ version: 99, charges: {} }), /Unsupported Codex usage journal format/],
  ] as const) {
    writeFileSync(journal, contents);
    assert.equal(await scan("Ordinary chat in the board directory"), true);
    assert.deepEqual(registered, []);
    assert.equal(issues.at(0), undefined);
    assert.equal(await scan(prompt(owner)), true);
    assert.deepEqual(registered, [owner]);
    assert.equal(issues.at(0), undefined);
    assert.equal(await scan(prompt(cwdBoard)), false);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].project, cwdBoard);
    assert.match(String(issues[0].error), diagnostic);
    assert.equal(await scan(), false);
    assert.match(String(issues[0].error), diagnostic);
  }
});

test("an unverified charge keeps import pending without losing or duplicating confirmed charges", async t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-unverified-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const board = join(root, "board");
  mkdirSync(join(board, ".tasks"), { recursive: true });
  writeFileSync(join(board, ".tasks", "board.json"), "{}");
  const at = new Date(2026, 10, 29, 10).getTime();
  const id = "01900000-0000-7000-8000-000000000001";
  const old = terminalReport(id, "old", at, 30);
  const unchecked = terminalReport(id, "unchecked", at, 40);
  const [record] = unchecked.records;
  assert.ok(recordCodexDailyUsage(board, "executor", old));
  assert.ok(recordCodexDailyUsage(board, "executor", {
    ...unchecked,
    records: [{ ...record, incomplete: true, dailyTokensExcludeCache: undefined }],
  }));
  const journal = join(board, ".tasks", "codex-daily-usage", "2026-11-29.json");
  const oldEntries = JSON.parse(readFileSync(journal, "utf8"));
  const oldKey = JSON.stringify([id, "old"]);
  delete oldEntries[oldKey].excludesCache;
  writeFileSync(journal, JSON.stringify(oldEntries));
  const usage = (project: string) => new BoardCodexUsage(project);
  const config = join(root, "codex-common-budget.json");
  let budget = new CommonCodexBudget(root, usage);
  budget.setLimit(100, at);
  const issues: Array<{ project?: string; threadId: string; error: unknown }> = [];
  async function importOnce() {
    const complete = await discoverBudgetBoards(
      at,
      async archived => ({ data: archived ? [] : [{ id, cwd: board, updatedAt: at / 1_000 }] }),
      (project, threadId) => usage(project).hasRecordedThread(threadId, at),
      project => budget.register([project]),
      issue => issues.push(issue),
    );
    if (complete) budget.finishLegacyImport();
    return complete;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await importOnce(), false);
    assert.equal(issues.at(-1)?.project, board);
    assert.equal(issues.at(-1)?.threadId, id);
    assert.match(String(issues.at(-1)?.error), /Cannot verify.*unchecked.*2026-11-29\.json/);
    const saved = JSON.parse(readFileSync(config, "utf8"));
    assert.equal(saved.legacyImported, undefined);
    assert.deepEqual(saved.projects, [board]);
    budget = new CommonCodexBudget(root, usage);
    assert.equal(budget.get(at)?.spent, 30);
    assert.equal(budget.get(at)?.reason, "unavailable");
  }
  assert.ok(recordCodexDailyUsage(board, "executor", { ...unchecked, sequence: 2 }));
  assert.equal(await importOnce(), true);
  assert.equal(await importOnce(), true);
  budget = new CommonCodexBudget(root, usage);
  assert.equal(budget.needsLegacyImport, false);
  assert.equal(budget.get(at)?.remaining, 30);
  assert.equal(budget.get(at)?.spent, 70);
  assert.equal(budget.get(at)?.reason, undefined);
});

test("external executor directories import only verified board charges and retry isolated journal failures", async t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-external-work-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profile");
  const broken = join(root, "board-one");
  const healthy = join(root, "board-two");
  const cwd = join(root, "existing-task-folder");
  const config = join(profile, "codex-common-budget.json");
  for (const directory of [profile, cwd]) mkdirSync(directory);
  for (const board of [broken, healthy]) {
    mkdirSync(join(board, ".tasks"), { recursive: true });
    writeFileSync(join(board, ".tasks", "board.json"), "{}");
  }
  const at = new Date(2026, 10, 29, 10).getTime();
  const brokenId = "01900000-0000-7000-8000-000000000001";
  const healthyId = "01900000-0000-7000-8000-000000000002";
  const externalId = "01900000-0000-7000-8000-000000000003";
  function archivedThread(id: string, board: string, asResponseItem = false) {
    const path = join(root, id + ".jsonl");
    const prompt = [
      "Выполни задачу AI Taskboard T-0001 в назначенной рабочей папке.",
      "Корень доски: " + board,
      "Папка задачи: " + cwd,
    ].join("\n");
    const message = asResponseItem
      ? { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } }
      : { type: "event_msg", payload: { type: "user_message", message: prompt } };
    const records = [{ type: "session_meta", payload: { id, cwd } }, message];
    writeFileSync(path, records.map(record => JSON.stringify(record)).join("\n"));
    return { id, cwd, path, updatedAt: at / 1_000 };
  }
  const threads = [
    archivedThread(brokenId, broken),
    archivedThread(healthyId, healthy, true),
    archivedThread(externalId, healthy),
  ];
  assert.ok(recordCodexDailyUsage(broken, "executor", terminalReport(brokenId, "broken-turn", at, 30)));
  assert.ok(recordCodexDailyUsage(healthy, "executor", terminalReport(healthyId, "healthy-turn", at, 20)));
  const journal = join(broken, ".tasks", "codex-daily-usage", "2026-11-29.json");
  const saved = readFileSync(journal);
  writeFileSync(journal, "broken");
  writeFileSync(config, JSON.stringify({ projects: [], disabled: [], legacyImported: true }));
  const usage = (board: string) => new BoardCodexUsage(board);
  let budget = new CommonCodexBudget(profile, usage);
  budget.setLimit(100, at);
  assert.equal(budget.get(at)?.reason, "unavailable");
  const calls: string[] = [];
  const issues: Array<{ project?: string; threadId: string; error: unknown }> = [];
  function attempt() {
    return discoverBudgetBoards(at, async archived => ({ data: archived ? threads : [] }), (board, id) => {
      calls.push(id);
      return usage(board).hasRecordedThread(id, at);
    }, board => budget.register([board]), issue => issues.push(issue));
  }
  assert.equal(await attempt(), false);
  assert.equal(issues.at(-1)?.project, broken);
  assert.equal(issues.at(-1)?.threadId, brokenId);
  assert.match(String(issues.at(-1)?.error), /Invalid JSON in .*2026-11-29\.json/);
  writeFileSync(journal, JSON.stringify({ version: 99, charges: {} }));
  assert.equal(await attempt(), false);
  assert.equal(issues.at(-1)?.project, broken);
  assert.equal(issues.at(-1)?.threadId, brokenId);
  assert.match(String(issues.at(-1)?.error), /Unsupported Codex usage journal format in .*2026-11-29\.json/);
  const charge = Object.values(JSON.parse(saved.toString("utf8")))[0];
  for (const key of ["turn-1", JSON.stringify([brokenId, 1]), JSON.stringify([brokenId, "turn", "extra"]),
    JSON.stringify([brokenId, "turn"]).replace(",", ", ")]) {
    const issueCount = issues.length;
    writeFileSync(journal, JSON.stringify({ [key]: charge }));
    assert.equal(await attempt(), false, key);
    assert.equal(issues.length, issueCount + 1);
    assert.equal(issues.at(-1)?.project, broken);
    assert.equal(issues.at(-1)?.threadId, brokenId);
    assert.match(String(issues.at(-1)?.error), /Unsupported Codex usage journal format in .*2026-11-29\.json/);
  }
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")).projects, [healthy]);
  assert.equal(budget.get(at)?.spent, 20);
  assert.equal(budget.get(at)?.reason, "unavailable");
  budget = new CommonCodexBudget(profile, usage);
  assert.equal(budget.limit, 100);
  assert.equal(budget.get(at)?.spent, 20);
  assert.equal(budget.get(at)?.reason, "unavailable");
  writeFileSync(journal, saved);
  assert.equal(await attempt(), true);
  budget.finishLegacyImport();
  assert.equal(budget.get(at)?.remaining, 50);
  assert.equal(budget.get(at)?.reason, undefined);
  assert.ok(calls.includes(healthyId));
});

test("an unreadable journal cannot clear the shared restriction, and a broken profile does not stop local accounting", t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-failures-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, "first");
  const second = join(root, "second");
  mkdirSync(join(first, ".tasks", "codex-daily-usage"), { recursive: true });
  mkdirSync(join(second, ".tasks"), { recursive: true });
  const at = new Date(2026, 10, 29, 10).getTime();
  const journal = join(first, ".tasks", "codex-daily-usage", "2026-11-29.json");
  writeFileSync(journal, "broken");
  const local = new BoardCodexUsage(second);
  const usage = (project: string) => project === second ? local : new BoardCodexUsage(project);
  const budget = new CommonCodexBudget(root, usage);
  budget.register([first, second]);
  budget.setLimit(20, at);
  budget.finishLegacyImport();
  assert.equal(budget.get(at)?.reason, "unavailable");
  local.observe({ threadId: "thread", turnId: "turn", tokens: 25, observedAt: at }, budget.eventTime(at));
  budget.update(second);
  assert.equal(budget.get(at)?.reason, "exhausted");
  assert.equal(budget.get(at)?.spent, 25);
  writeFileSync(journal, "{}");
  budget.update(first);
  assert.equal(budget.get(at)?.reason, "exhausted");

  const settings = join(root, "codex-common-budget.json");
  writeFileSync(settings, "broken");
  const brokenBudget = new CommonCodexBudget(root, usage);
  assert.equal(brokenBudget.get(at)?.reason, "unavailable");
  local.observe({ threadId: "thread", turnId: "turn", tokens: 29, observedAt: at }, brokenBudget.eventTime(at));
  assert.equal(local.get(35, at).remaining, 6);
  assert.equal(local.flush(), true);
});

test("registering another board reads only its journal until the budget window changes", t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-register-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = new Date(2026, 10, 29, 10).getTime();
  const projects = Array.from({ length: 40 }, (_, i) => join(root, `known-${i}`));
  const added = join(root, "added");
  const reads: string[] = [];
  const budget = new CommonCodexBudget(root, project => {
    reads.push(project);
    return new BoardCodexUsage(project);
  });
  const record = (project: string, tokens: number) => {
    mkdirSync(join(project, ".tasks"), { recursive: true });
    recordCodexDailyUsage(project, "manager", terminalReport("thread", "turn", at, tokens));
  };
  record(projects[0], 12);
  record(added, 8);
  budget.register(projects);
  budget.setLimit(100, at);
  budget.finishLegacyImport();
  assert.equal(budget.get(at)?.spent, 12);

  reads.length = 0;
  budget.register([added, added]);
  assert.equal(budget.get(at)?.spent, 20);
  assert.equal(reads.length, 1, "journal reads after registration");
  assert.equal(reads[0], added);

  reads.length = 0;
  assert.equal(budget.get(at + 24 * 60 * 60_000)?.spent, 0);
  assert.deepEqual(reads, [...projects, added]);
});

test("manual reset uses completion time and delivery order across both journals after reopening", t => {
  const root = mkdtempSync(join(tmpdir(), "common-manual-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, "first");
  const second = join(root, "second");
  const ledgers = new Map<string, BoardCodexUsage>();
  for (const project of [first, second]) {
    mkdirSync(join(project, ".tasks"), { recursive: true });
    ledgers.set(project, new BoardCodexUsage(project));
  }
  const at = new Date(2026, 10, 29, 10).getTime();
  const budget = new CommonCodexBudget(root, project => ledgers.get(project)!);
  budget.register([first, second]);
  assert.equal(budget.reset(at), false);
  budget.setLimit(100, at - 10);
  budget.finishLegacyImport();

  function deliver(project: string, turn: string, completed: number, tokens: number, delivery = at) {
    const report = terminalReport("thread", turn, completed, tokens);
    const changed = recordCodexDailyUsage(project, "manager", report, undefined, undefined, budget.eventTime(delivery));
    if (changed) {
      ledgers.get(project)!.invalidateLegacy();
      budget.update(project);
    }
    return changed;
  }

  assert.ok(deliver(first, "before", at, 100));
  const exhausted = budget.get(at)!;
  assert.equal(exhausted.reason, "exhausted");
  assert.ok(budget.reset(budget.eventTime(at)));
  assert.equal(budget.get(at)?.remaining, 100);
  assert.ok(deliver(second, "late", at - 1, 17));
  assert.equal(deliver(first, "before", at, 100), false);
  assert.equal(budget.get(at)?.remaining, 100);
  assert.ok(deliver(second, "boundary", at, 8));
  assert.ok(deliver(first, "new", at + 1, 5, at + 2));
  assert.equal(deliver(second, "late", at - 1, 17, at + 3), false);
  assert.equal(budget.get(at + 3)?.remaining, 87);
  const reopened = new CommonCodexBudget(root, project => new BoardCodexUsage(project));
  assert.deepEqual(reopened.get(at + 4), budget.get(at + 4));
  assert.equal(new BoardCodexUsage(first).get(200, at + 4).spent, 105);
  assert.equal(new BoardCodexUsage(second).get(200, at + 4).spent, 25);
  assert.equal(reopened.get(at + 4)?.resetsAt, exhausted.resetsAt);
  assert.equal(reopened.get(exhausted.resetsAt)?.remaining, 100);
});

test("terminal-only and reconciled charges use delivery order at a same-millisecond cutoff", t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-terminal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  mkdirSync(join(project, ".tasks"), { recursive: true });
  const board = new BoardCodexUsage(project);
  const budget = new CommonCodexBudget(root, () => board);
  const at = new Date(2026, 10, 29, 10).getTime();
  budget.register([project]);
  budget.setLimit(100, at - 1);
  budget.finishLegacyImport();
  board.observe({ threadId: "thread", turnId: "live", tokens: 10, observedAt: at }, budget.eventTime(at));
  budget.setLimit(null, budget.eventTime(at));
  assert.equal(board.reconcile(terminalReport("thread", "live", at, 30), budget.eventTime(at)).records.length, 0);
  const terminal = terminalReport("thread", "terminal", at, 40);
  assert.equal(recordCodexDailyUsage(project, "manager", terminal, undefined, undefined, budget.eventTime(at)), true);
  budget.setLimit(100, budget.eventTime(at));
  const after = terminalReport("thread", "after", at, 5);
  assert.equal(recordCodexDailyUsage(project, "manager", after, undefined, undefined, budget.eventTime(at)), true);
  assert.equal(recordCodexDailyUsage(project, "manager", terminal, undefined, undefined, budget.eventTime(at)), false);
  assert.equal(budget.get(at)?.remaining, 85);
  assert.equal(board.get(100, at).remaining, 25);
  assert.equal(new CommonCodexBudget(root, () => new BoardCodexUsage(project)).get(at)?.remaining, 85);
});

test("common budget uses confirmed spend across open and closed boards and survives local resets", t => {
  const root = mkdtempSync(join(tmpdir(), "common-codex-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profile");
  const first = join(root, "first");
  const second = join(root, "second");
  const closed = join(root, "closed");
  const external = join(root, "external");
  for (const project of [first, second, closed, external]) {
    mkdirSync(join(project, ".tasks"), { recursive: true });
  }
  mkdirSync(profile);
  const instance = (project: string, owner = "profile") => new BoardCodexUsage(project, owner);
  const ledgers = new Map([[first, instance(first)], [second, instance(second)], [external, instance(external)]]);
  const usage = (project: string) => ledgers.get(project) ?? instance(project);
  let budget = new CommonCodexBudget(profile, usage);
  const at = new Date(2026, 10, 29, 10).getTime();
  const reset = new Date(2026, 10, 30, 9).getTime();
  const minute = 60_000;

  function charge(project: string, turnId: string, tokens: number, observedAt: number) {
    const ledger = usage(project);
    ledger.observe({ threadId: "thread", turnId, tokens, observedAt }, budget.eventTime(observedAt));
    budget.update(project);
  }
  function terminal(project: string, role: CodexBudgetRole, tokens: number, turnId: string) {
    const report = {
      id: turnId,
      sequence: 1,
      records: [{
        ...emptyTokenCounts(), threadId: "thread", turnId, model: "model", incomplete: false,
        completedAt: at, dailyTokens: tokens, dailyTokensExcludeCache: true as const,
      }],
    };
    assert.equal(recordCodexDailyUsage(project, role, report), true);
    assert.equal(recordCodexDailyUsage(project, role, report), false);
  }

  budget.register([first, second, closed]);
  terminal(closed, "reviewer", 6, "closed-review");
  terminal(closed, "background", 5, "closed-maintenance");
  terminal(closed, "draft", 4, "closed-draft");
  terminal(closed, "discussion", 3, "closed-discussion");
  terminal(closed, "executor", 2, "closed-execution");
  charge(first, "previous-common-window", 17, new Date(2026, 10, 28, 20).getTime());
  charge(first, "early", 12, at);
  charge(external, "external", 500, at);
  const otherProfile = instance(second, "another-profile");
  otherProfile.observe({ threadId: "thread", turnId: "another-profile", tokens: 1000, observedAt: at });
  assert.equal(otherProfile.flush(), true);
  assert.equal(budget.get(at), undefined);
  budget.setLimit(100, at + 1);
  budget.finishLegacyImport();
  assert.equal(budget.get(at + 1)?.remaining, 68);

  const live = new CodexTokenUsage(snapshot => {
    usage(second).observe(snapshot);
    budget.update(second);
  });
  live.track("manager", "model", true);
  live.begin("manager", "manager-turn");
  const counts = { ...emptyTokenCounts(), inputTokens: 100, cachedInputTokens: 75, outputTokens: 25, totalTokens: 125 };
  const notification = {
    method: "thread/tokenUsage/updated",
    params: { threadId: "manager", turnId: "manager-turn", tokenUsage: { total: counts, last: counts } },
  };
  live.observe(notification, at + 2);
  live.observe(notification, at + 3);
  assert.equal(budget.get(at + 3)?.remaining, 18);
  charge(first, "executor", 20, at + 4);
  assert.equal(budget.get(at + 4)?.reason, "exhausted");
  assert.equal(usage(first).get(200, at + 4, "07:15").remaining, 168);
  assert.equal(usage(first).get(200, at + 4, "18:30").remaining, 151);
  usage(first).reset(at + 5);
  assert.equal(usage(first).get(200, at + 5).remaining, 200);
  assert.equal(budget.get(at + 5)?.spent, 102);

  budget.setLimit(null, at + minute);
  charge(first, "disabled", 500, at + 2 * minute);
  for (const [project, ledger] of ledgers) {
    assert.equal(ledger.flush(), true);
    ledgers.delete(project);
  }
  budget = new CommonCodexBudget(profile, usage);
  assert.equal(budget.get(at + 3 * minute), undefined);
  budget.setLimit(200, at + 3 * minute);
  assert.equal(budget.get(at + 3 * minute)?.remaining, 98);
  ledgers.set(first, instance(first));
  charge(first, "executor", 24, at + 3 * minute + 1);
  charge(first, "executor", 24, at + 3 * minute + 2);
  assert.equal(budget.get(at + 3 * minute + 2)?.remaining, 94);
  assert.equal(budget.get(at + 3 * minute + 2)?.resetsAt, reset);
  assert.equal(budget.get(reset)?.remaining, 200);
  charge(first, "late-completion", 15, reset + 1_000);
  assert.equal(budget.get(reset + 1_000)?.remaining, 185);
  const final = {
    id: "late-completion-report",
    sequence: 1,
    records: [{
      ...emptyTokenCounts(), threadId: "thread", turnId: "late-completion", model: "model", incomplete: false,
      completedAt: reset - 1_000, dailyTokens: 15, dailyTokensExcludeCache: true as const,
    }],
  };
  assert.equal(usage(first).reconcile(final).records.length, 0);
  assert.equal(usage(first).reconcile(final).records.length, 0);
  budget.update(first);
  assert.equal(budget.get(reset + 1_000)?.remaining, 200);
  assert.equal(budget.get(reset - 1)?.remaining, 79);
  const sameMillisecond = reset + 2_000;
  charge(first, "before-toggle", 5, sameMillisecond);
  budget.setLimit(null, budget.eventTime(sameMillisecond));
  charge(first, "while-disabled", 80, sameMillisecond);
  budget.setLimit(200, budget.eventTime(sameMillisecond));
  charge(first, "after-toggle", 10, sameMillisecond);
  assert.equal(budget.get(sameMillisecond)?.remaining, 185);
  assert.equal(usage(first).flush(), true);
  ledgers.delete(first);
  budget = new CommonCodexBudget(profile, usage);
  assert.equal(budget.get(sameMillisecond)?.remaining, 185);
});
