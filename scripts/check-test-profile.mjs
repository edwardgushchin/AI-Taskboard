import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { electronCheck } from "./electron-check.mjs";
import { CommonCodexBudget } from "../src/desktop/common-codex-budget.ts";
import { readKnownRecentBoards, rememberRecentBoard } from "../src/desktop/recent-boards.ts";

const firstPass = process.argv.includes("--first");

// Set up the shared profile that would receive test history without isolation.
if (process.versions.electron && firstPass) {
  const { app } = await import("electron");
  const scratch = process.env.TASKBOARD_CHECK_DIR;
  assert.ok(scratch, "Start this check with Node.js.");
  const shared = join(scratch, "working");
  const profile = join(shared, "AI Taskboard");
  const board = join(scratch, "real-board");
  mkdirSync(profile, { recursive: true });
  mkdirSync(board);
  app.setPath("appData", shared);
  app.setPath("userData", profile);
  rememberRecentBoard(shared, profile, board);
  new CommonCodexBudget(profile, unexpectedBudgetRead).register(readKnownRecentBoards(shared, profile));
}

function unexpectedBudgetRead() {
  throw new Error("Registration should not read board usage.");
}

const { scratch } = await electronCheck(import.meta.url, "test-profile", 60_000, [["--first"], ["--second"]]);
const { app } = await import("electron");
try {
  const shared = join(scratch, "working");
  const profile = join(shared, "AI Taskboard");
  const budget = join(profile, "codex-common-budget.json");
  const history = join(profile, "recent-boards.json");
  const before = [history, budget].map(file => readFileSync(file));
  const testProfile = join(scratch, "test-profile");
  mkdirSync(testProfile, { recursive: true });
  app.setPath("userData", testProfile);
  const firstBoard = join(scratch, "fixture-one");
  const secondBoard = join(scratch, "fixture-two");
  const board = firstPass ? firstBoard : secondBoard;
  mkdirSync(board);
  rememberRecentBoard(app.getPath("appData"), testProfile, board);
  // The desktop imports shared history into its budget at startup.
  new CommonCodexBudget(profile, unexpectedBudgetRead).register(readKnownRecentBoards(shared, profile));
  assert.ok(readFileSync(history).equals(before[0]), "The shared history changed.");
  assert.ok(readFileSync(budget).equals(before[1]), "The shared budget registry changed.");
  assert.deepEqual(readKnownRecentBoards(shared, profile), [join(scratch, "real-board")]);
  assert.deepEqual(JSON.parse(before[1].toString()), {
    disabled: [],
    projects: [join(scratch, "real-board")],
  });
  assert.deepEqual(
    readKnownRecentBoards(app.getPath("appData"), testProfile),
    firstPass ? [firstBoard] : [secondBoard, firstBoard],
  );
  console.log(`Hidden pass ${firstPass ? 1 : 2}: shared history and budget unchanged.`);
  app.exit(0);
} catch (error) {
  console.error(error);
  app.exit(1);
}
