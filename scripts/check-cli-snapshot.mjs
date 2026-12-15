import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { cpSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { confirmFixtureDraft, plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch } = await electronCheck(import.meta.url, "cli-snapshot", 1_500_000);
const { app, BrowserWindow } = await import("electron");
const boards = ["first", "second"].map(name => join(scratch, name));
const source = join(scratch, "source");
const dependency = "src/cli/legacy-draft-discussion.ts";
const turns = [];
const sessions = new Map();

function git(...args) {
  return execFileSync("git", args, { cwd: source, encoding: "utf8", windowsHide: true }).trim();
}

async function until(probe, label) {
  const end = Date.now() + 600_000;
  while (!await probe()) {
    if (Date.now() > end) {
      throw new Error("Timeout: " + label + " " + JSON.stringify(turns));
    }
    await delay(250);
  }
}

async function run() {
  process.env.TMP = process.env.TEMP = process.env.TMPDIR = scratch;
  mkdirSync(join(scratch, "profile"));
  app.setPath("userData", join(scratch, "profile"));
  app.requestSingleInstanceLock = () => true;
  app.disableHardwareAcceleration();
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  const root = fileURLToPath(new URL("../", import.meta.url));
  cpSync(join(root, "src"), join(source, "src"), { recursive: true });
  cpSync(join(root, "package.json"), join(source, "package.json"));
  const main = join(source, "src/desktop/main.ts");
  // Exercise the real queue and CLI. Only the two external providers are fixtures.
  const modified = readFileSync(main, "utf8")
    .replace("codexStatus, configuredCodex,", "codexStatus,")
    .replace("preflightTimeoutCode, startCodexRun,", "preflightTimeoutCode,")
    .replace("replyToTask, reviewWithCodex,", "replyToTask,")
    .replace("createWindow([process.argv[option + 1]])", "createWindow(globalThis.fixture.boards)");
  writeFileSync(main, modified + `
const configuredCodex = async () => ({});
const { startCodexRun, reviewWithCodex } = globalThis.fixture;
Object.assign(globalThis.fixture, { callCli, subscriptions, url: import.meta.url });
`);
  git("init", "--quiet");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", dependency);
  git("commit", "-qm", "running");
  const running = git("rev-parse", "HEAD");
  for (const board of boards) {
    mkdirSync(board);
    execFileSync(process.env.TASKBOARD_CHECK_NODE, [
      join(root, "src/cli/main.ts"), "--project", board, "--json", "init", "--stdin",
    ], { windowsHide: true, input: JSON.stringify({ git: false }) });
  }
  async function cli(board, args, input) {
    const reply = await globalThis.fixture.callCli(board, args, input);
    assert.ok(reply.ok, JSON.stringify(reply));
    return reply.data;
  }
  globalThis.fixture = {
    boards,
    async startCodexRun(_client, board, _cwd, task, _activity, _usage, _signal, beforeTurn) {
      console.log("executor", board, task.id);
      const threadId = randomUUID();
      const pending = await beforeTurn(threadId, false);
      pending?.accepted?.(randomUUID());
      turns.push([board, task.id, "executor"]);
      sessions.set(board + task.id, threadId);
      const completion = (async () => {
        const { token } = await cli(board, ["preview", task.id, "--compact"]);
        await cli(board, ["submit", task.id, "--compact"], {
          token, noChanges: true, summary: "Fixture completed.", checks: ["Checked the fixture."],
        });
      })();
      return { threadId, completion, interrupt: async () => {} };
    },
    async reviewWithCodex(_profile, board, _settings, _context, _tools, _call, _signal, _usage, id) {
      console.log("review", board, id);
      turns.push([board, id, "review"]);
      return { summary: "Verified.", findings: [], needsHuman: false, evidence: ["Fixture completed."] };
    },
  };
  app.getAppPath = () => source;
  process.argv.push("--project", boards[0]);
  await import("../src/desktop/bootstrap.ts");
  const { subscriptions, url, callCli } = globalThis.fixture;
  await until(() => boards.every(board => subscriptions.has(board)), "open boards");
  const file = fileURLToPath(new URL("../../" + dependency, url));
  const entry = join(file, "../main.ts");
  let launched = 0;
  let closed = 0;
  subscribe("child_process", ({ process: child }) => {
    child.once("spawn", () => {
      if (child.spawnargs.includes(entry)) {
        launched++;
        child.once("close", () => {
          closed++;
        });
      }
    });
  });
  const original = readFileSync(file);
  const files = () => readdirSync(join(file, "..")).sort();
  const baseline = files();
  const expected = [];
  for (const board of boards) {
    await cli(board, ["settings"], { autoMode: true, reviewMode: "reviewer" });
  }
  for (const cycle of [1, 2]) {
    const cards = await Promise.all(boards.map(async board => {
      const task = await cli(board, ["create"], plannedDraft({ title: "Cycle " + cycle }));
      confirmFixtureDraft(board, task.id);
      return task.id;
    }));
    if (cycle === 2) {
      writeFileSync(join(source, dependency), "throw Error('wrong version');");
      git("commit", "-qam", "different HEAD");
      assert.notEqual(git("rev-parse", "HEAD"), running);
    }
    const previousLaunches = launched;
    unlinkSync(file);
    await Promise.all(boards.map(async (board, i) => {
      const id = cards[i];
      await cli(board, ["approve", id]);
      let previous;
      await until(() => {
        const card = subscriptions.get(board).board.tasks.find(t => t.id === id);
        if (card && previous !== card.status) {
          console.log(board, card.status, card.blocked);
          previous = card.status;
        }
        assert.notEqual(card?.status, "blocked");
        return card?.status === "done";
      }, board);
      const card = await cli(board, ["show", id, "--compact"]);
      assert.equal(card.status, "done");
      assert.ok(sessions.has(board + id));
      assert.equal(card.codexThreadId, sessions.get(board + id));
      expected.push([board, id, "executor"], [board, id, "review"]);
    }));
    assert.deepEqual(readFileSync(file), original);
    assert.deepEqual(files(), baseline);
    for (const board of boards) {
      const onBoard = turn => turn[0] === board;
      assert.deepEqual(turns.filter(onBoard), expected.filter(onBoard));
    }
    assert.ok(launched > previousLaunches);
    await until(() => launched === closed, "CLI children to close");
    console.log({ cycle, running, head: git("rev-parse", "HEAD"), turns: turns.length, launched, closed });
  }
  unlinkSync(file);
  mkdirSync(file);
  const beforeRefusal = launched;
  for (const board of boards) {
    const reply = await callCli(board, ["show", "T-0001"]);
    assert.equal(reply.error.code, "CLI_UNAVAILABLE");
    assert.match(reply.error.message, /legacy-draft-discussion\.ts/);
    console.log(reply.error.message);
  }
  await delay(50);
  assert.equal(launched, beforeRefusal);
  assert.equal(turns.length, 8);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  assert.equal(BrowserWindow.getAllWindows()[0].isVisible(), false);
}

run().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
