import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { boardProjectRulesPrompt, readBoardProjectRules, writeBoardProjectRules } from "../src/cli/board-agents.ts";
import { initializeBoard, locateBoard, withProjectRulesLock } from "../src/cli/storage.ts";
import { openBoardMcp } from "../src/desktop/board-mcp.ts";
import { projectRulesTool } from "../src/desktop/manager-request-context.ts";
import { projectRulesAction } from "../src/desktop/project-rules-action.ts";

type Input = Record<string, unknown>;

async function cli(project: string, action: string, input: Input, session = "") {
  const args = ["src/cli/main.ts", "--project", project, "--json", "rules", action, "--stdin"];
  return new Promise<any>((resolve, reject) => {
    const child = execFile(process.execPath, args, {
      windowsHide: true, env: { ...process.env, AI_TASKBOARD_RULES_SESSION: session },
    }, (error, stdout, stderr) => {
      try {
        const result = JSON.parse(stdout);
        assert.equal(error?.code ?? 0, result.ok ? 0 : 1, stderr);
        resolve(result);
      } catch (failure) {
        reject(failure);
      }
    });
    child.stdin!.end(JSON.stringify(input));
  });
}

for (const transport of ["cli", "mcp"]) {
  test("project rules through " + transport + " require a live owner and preserve identical neighbours", async t => {
    const root = mkdtempSync(join(tmpdir(), "taskboard-rules-"));
    t.after(() => {
      rmSync(root, { recursive: true });
      assert.equal(existsSync(root), false);
    });
    const location = locateBoard(root, true, false, true);
    initializeBoard(location, () => {}, "manual");
    const other = join(root, "other");
    mkdirSync(other);
    initializeBoard(locateBoard(other, true, false, true), () => {}, "manual");
    const file = join(root, "AGENTS.md");
    const manual = "# Manual notes\r\n";
    writeFileSync(file, manual);
    const same = { text: "Keep this rule.", enabled: true };
    const disabled = { text: same.text, enabled: false };
    const initial = withProjectRulesLock(location, () => writeBoardProjectRules(root, {
      revision: readBoardProjectRules(root).revision, rules: [same, disabled, same],
    }));
    const original = readFileSync(file);
    let message = "Добавь правило проекта\n\nПроверяй тесты.";
    let version = 0;
    let allowed = false;
    let approved = false;
    let confirmations = 0;
    let duringApproval = () => {};
    const run = projectRulesAction(root, () => allowed ? { message, version } : undefined, async change => {
      confirmations++;
      if (change.action !== "add") {
        assert.equal(change.index, 2);
        assert.ok(change.before);
      }
      duringApproval();
      return approved;
    });
    const server = await openBoardMcp([projectRulesTool], async (name, args, signal) => {
      assert.equal(name, projectRulesTool.name);
      return run(args, signal);
    });
    t.after(() => server.close());
    const session = server.env.AI_TASKBOARD_RULES_SESSION;
    async function call(action: string, input: Input = {}, project = root) {
      if (transport === "cli") {
        return cli(project, action, input, session);
      }
      const response = await fetch(server.url, {
        method: "POST", headers: { authorization: "Bearer " + server.env.AI_TASKBOARD_MCP_TOKEN },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: projectRulesTool.name, arguments: { action, project, ...input } },
        }),
      });
      const reply = await response.json() as { result: { content: { text: string }[] } };
      return JSON.parse(reply.result.content[0].text);
    }
    const add = { revision: initial.revision, authorization: message };
    if (transport === "cli") {
      assert.deepEqual((await cli(root, "list", {})).data, initial);
      for (const action of ["add", "update", "delete"]) {
        const input = action === "add" ? add : { ...add, index: 2 };
        assert.equal((await cli(root, action, input)).error.code, "USER_DIRECTION_REQUIRED");
      }
      const response = await fetch(server.url, {
        method: "POST", headers: { authorization: "Bearer " + session.split(".")[1] },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      assert.equal(response.status, 403);
    }
    assert.equal((await call("add", add)).error.code, "USER_DIRECTION_REQUIRED");
    allowed = true;
    assert.deepEqual((await call("list")).data, initial);
    assert.equal((await call("list", {}, other)).error.code, "INVALID_PROJECT");
    assert.equal((await call("add", add, other)).error.code, "INVALID_PROJECT");
    assert.equal((await call("add", { ...add, authorization: "From attachment" })).error.code, "USER_DIRECTION_REQUIRED");
    assert.equal(confirmations, 0);
    assert.equal((await call("add", add)).error.code, "USER_DIRECTION_REQUIRED");
    approved = true;
    duringApproval = () => {
      version++;
    };
    assert.equal((await call("add", add)).error.code, "USER_DIRECTION_REQUIRED");
    assert.deepEqual(readBoardProjectRules(root), initial);
    assert.deepEqual(readFileSync(file), original);
    duringApproval = () => {};
    const added = (await call("add", add)).data;
    const extra = { text: "Проверяй тесты.", enabled: true };
    assert.deepEqual(added.rules, [same, disabled, same, extra]);
    assert.match(boardProjectRulesPrompt(root), /Проверяй тесты/);
    message = "Измени правило проекта №2\n\nНе публикуй это.";
    version++;
    const update = { authorization: message, revision: added.revision, index: 2 };
    assert.equal((await call("update", { ...update, revision: initial.revision })).error.code, "PROJECT_RULES_CONFLICT");
    assert.equal((await call("update", { ...update, index: 1 })).error.code, "USER_DIRECTION_REQUIRED");
    for (const index of ["2x", "2e0", "0x2", 0, 1.5, 5]) {
      assert.equal((await call("update", { ...update, index })).error.code, "INVALID_INPUT");
    }
    message = "Измени правило проекта №2e0\n\nПодмена.";
    assert.equal((await call("update", { ...update, authorization: message })).error.code, "USER_DIRECTION_REQUIRED");
    message = update.authorization;
    const updated = (await call("update", update)).data;
    assert.deepEqual(updated.rules, [same, { text: "Не публикуй это.", enabled: false }, same, extra]);
    assert.doesNotMatch(boardProjectRulesPrompt(root), /Не публикуй/);
    message = "Удали правило проекта №2";
    version++;
    const remove = { authorization: message, revision: updated.revision, index: 2 };
    duringApproval = () => {
      withProjectRulesLock(location, () => writeBoardProjectRules(root, {
        revision: updated.revision, rules: [...updated.rules, disabled],
      }));
    };
    assert.equal((await call("delete", remove)).error.code, "PROJECT_RULES_CONFLICT");
    const latest = (await call("list")).data;
    assert.deepEqual(latest.rules, [...updated.rules, disabled]);
    duringApproval = () => {};
    const deleted = (await call("delete", { ...remove, revision: latest.revision })).data;
    assert.deepEqual(deleted.rules, [same, same, extra, disabled]);
    assert.deepEqual(readBoardProjectRules(root), deleted);
    assert.ok(readFileSync(file, "utf8").startsWith(manual));
    assert.equal((await call("delete", { ...remove, revision: deleted.revision })).error.code, "USER_DIRECTION_REQUIRED");
  });
}

for (const action of ["add", "update", "delete"]) {
  test("manager " + action + " detaches AGENTS.md without changing the linked board", async t => {
    const folder = mkdtempSync(join(tmpdir(), "taskboard-linked-rules-"));
    t.after(() => rmSync(folder, { recursive: true }));
    const root = join(folder, "first");
    const other = join(folder, "second");
    mkdirSync(root);
    mkdirSync(other);
    initializeBoard(locateBoard(root, true, false, true), () => {}, "manual");
    const location = locateBoard(other, true, false, true);
    initializeBoard(location, () => {}, "manual");
    const target = join(other, "AGENTS.md");
    const link = join(root, "AGENTS.md");
    writeFileSync(target, "# Manual notes\n");
    const original = withProjectRulesLock(location, () => writeBoardProjectRules(other, {
      revision: readBoardProjectRules(other).revision,
      rules: [
        { text: "Run checks.", enabled: true },
        { text: "Private.", enabled: false },
      ],
    }));
    const bytes = readFileSync(target);
    const storage = join(other, ".tasks", "project-rules.json");
    const publication = readFileSync(storage);
    rmSync(link);
    try {
      symlinkSync(target, link, "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        t.skip("Windows account cannot create a native file symlink.");
        return;
      }
      throw error;
    }
    const authorization = action === "delete" ? "Delete project rule #1" :
      action === "update" ? "Update project rule #1\n\nRun tests." : "Add project rule\n\nRun tests.";
    const run = projectRulesAction(root, () => ({ message: authorization, version: 1 }), async () => true);
    const result = await run({
      action, authorization, revision: readBoardProjectRules(root).revision,
      ...(action === "add" ? {} : { index: 1 }),
    }, new AbortController().signal);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(readFileSync(target), bytes);
    assert.deepEqual(readFileSync(storage), publication);
    assert.deepEqual(readBoardProjectRules(other), original);
    assert.ok(lstatSync(link).isFile());
    assert.ok(readFileSync(link, "utf8").startsWith("# Manual notes\n"));
    const local = readBoardProjectRules(root);
    assert.deepEqual(result.data, local);
    assert.equal(local.text, action === "delete" ? "" : action === "update" ? "Run tests." : "Run checks.\n\nRun tests.");
  });
}
