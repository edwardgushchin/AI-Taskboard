import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { recordCapacity } from "../../src/cli/timeline.ts";

export function seedDay(project: string, task: string, secret: string) {
  const board = join(project, ".tasks");
  const db = join(board, "timeline.sqlite");
  const path = join(board, "tasks", task + ".json");
  const card = JSON.parse(readFileSync(path, "utf8"));
  const stamp = (minutes: number) => new Date(Date.parse("2026-02-28T21:00Z") + minutes * 60000).toISOString();
  card.history = [
    { action: "block", actor: "agent", at: stamp(-60), to: "blocked", text: secret },
    { action: "message", actor: "manager", at: stamp(10), text: secret },
    { action: "progress", actor: "agent", at: stamp(30) },
    { action: "resume", actor: "user", at: stamp(60), from: "blocked", to: "in_progress" },
    { action: "progress", actor: "agent", at: stamp(90) },
    { action: "comment", actor: "user", at: stamp(1440) },
  ];
  writeFileSync(path, JSON.stringify(card));
  recordCapacity(project, 2, "empty");
  const journal = new DatabaseSync(db);
  try {
    journal.exec("DELETE FROM events; DELETE FROM sqlite_sequence");
    const add = journal.prepare("INSERT INTO events(at,task,attempt,event,result,reason) VALUES(?,?,?,?,?,?)");
    const other = "T-0002";
    add.run(stamp(-30), other, "a", "admission", "granted", "executor");
    for (let m = 0; m < 60; m += 2) {
      add.run(stamp(m), null, null, "capacity", "empty", "2");
    }
    add.run(stamp(60), task, "b", "admission", "granted", "executor");
    add.run(stamp(60), null, null, "capacity", "ready", "1");
    add.run(stamp(62), null, null, "capacity", "paused", "3");
    add.run(stamp(64), null, null, "capacity", "unknown", "2");
    add.run(stamp(66), null, null, "capacity", "ready", "0");
    add.run(stamp(67), null, null, "capacity-start", "empty", "3");
    add.run(stamp(90), other, "a", "release", "released", null);
    add.run(stamp(120), task, "b", "release", "released", null);
    add.run(stamp(125), task, null, "restart", "pending", "reopen");
    add.run(stamp(150), task, "c", "admission", "granted", "reviewer");
    add.run(stamp(180), task, "c", "release", "released", null);
    const hash = (char: string) => char.repeat(64);
    const check = (m: number, result: string, inputs: string, env: string) => {
      add.run(stamp(m), task, null, "check", result, [hash("a"), hash("b"), hash(inputs), hash(env), 600000].join(":"));
    };
    check(190, "ran", "c", "d");
    check(200, "ran", "c", "d");
    check(210, "ran", "a", "d");
    check(220, "ran", "a", "a");
    check(230, "ran", "c", "d");
    check(240, "independent", "c", "d");
    check(250, "reused", "c", "d");
  } finally {
    journal.close();
  }
  return stamp;
}
