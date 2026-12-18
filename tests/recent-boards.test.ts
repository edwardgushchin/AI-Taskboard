import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readKnownRecentBoards, readRecentBoards, rememberRecentBoard } from "../src/desktop/recent-boards.ts";

test("recent boards are shared by profiles and survive reopening", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-recent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, "profile-1");
  const second = join(root, "profile-2");
  const appData = join(root, "user");
  const older = join(root, "Board old");
  const newest = join(root, "Board new");
  for (const path of [first, older, newest]) mkdirSync(path);
  writeFileSync(join(first, "recent-boards.json"), JSON.stringify([older, "relative", older]));
  assert.deepEqual(readRecentBoards(appData, first), [older]);
  assert.deepEqual(rememberRecentBoard(appData, first, newest), [newest, older]);
  assert.deepEqual(readRecentBoards(appData, second), [newest, older]);
  assert.deepEqual(rememberRecentBoard(appData, second, older), [older, newest]);
  assert.deepEqual(readRecentBoards(appData, first), [older, newest]);
});

test("missing projects leave room for available boards without losing their history", t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-recent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profile");
  const available = join(root, "Available board");
  const missing = Array.from({ length: 10 }, (_, index) => join(root, "Missing board " + index));
  mkdirSync(profile);
  mkdirSync(available);
  writeFileSync(join(profile, "recent-boards.json"), JSON.stringify([...missing, available]));
  assert.deepEqual(readRecentBoards(root, profile), [available]);
  assert.deepEqual(readKnownRecentBoards(root, profile), [...missing, available]);
  mkdirSync(missing[0]);
  assert.deepEqual(readRecentBoards(root, profile), [missing[0], available]);
});
