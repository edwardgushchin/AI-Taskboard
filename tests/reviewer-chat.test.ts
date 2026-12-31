import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { RunActivity } from "../src/cli/model.ts";
import { readReviewerChat, readReviewerChatPage, readReviewerCommandOutput, withReviewerChat } from "../src/desktop/reviewer-chat.ts";
import { reclaimReviewerChats, reclaimScratchDirectory } from "../src/desktop/reviewer-chat-reclaim.ts";
import type { ReclaimRequest } from "../src/desktop/reviewer-chat-reclaim.ts";

function chatFile(project: string, id: string) {
  return join(project, ".tasks", "reviewer-chat", id + ".sqlite");
}

function sqliteMetrics(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      bytes: statSync(file).size,
      pageSize: Number(db.prepare("PRAGMA page_size").get()?.page_size),
      freePages: Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count),
      integrity: db.prepare("PRAGMA integrity_check").get()?.integrity_check,
    };
  } finally {
    db.close();
  }
}

async function replaceStreamOutput(t: TestContext, project: string, id: string, submissionSequence: number) {
  const file = chatFile(project, id);
  const item = { id: "check", type: "commandExecution", title: "Check", text: "Short final output", status: "completed" };
  const measured = await withReviewerChat(project, id, () => {}, async publish => {
    const start = performance.now();
    publish([{ ...item, status: "inProgress", text: randomBytes(8 * 1024 * 1024).toString("base64") }]);
    t.mock.timers.tick(250);
    const growMs = performance.now() - start;
    const growth = sqliteMetrics(file);
    const replacement = performance.now();
    publish([item]);
    t.mock.timers.tick(250);
    return { growth, growMs, shrinkMs: performance.now() - replacement };
  }, undefined, submissionSequence, () => ({ summary: "Checked", findings: [], evidence: [], needsHuman: false }), 0);
  return { ...measured, afterWrite: sqliteMetrics(file) };
}

test("large command output stays out of live and saved pages and is available by position", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const project = await mkdtemp(join(tmpdir(), "taskboard-reviewer-command-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, ".tasks"));
  const task = "T-0042";
  const text = "строка\r\n".repeat(8_000) + "\0search-target" + "x".repeat(9_000) + "\nExit code: 3";
  const command = { id: "1", type: "commandExecution", title: "test", text, status: "failed", exitCode: 3 };
  const result = { id: "2", type: "agentMessage", title: "", text: "Result", status: "completed" };
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const assertPage = () => {
    const [attempt] = readReviewerChatPage(project, task).attempts;
    const [preview] = attempt.items;
    assert.deepEqual(attempt.items.map(item => item.id), ["1", "2"]);
    assert.equal(preview.reviewerOutputPosition, 0);
    assert.equal(preview.exitCode, 3);
    assert.match(preview.text, /Exit code: 3$/);
    assert.ok(preview.text.length < 8_100);
    assert.ok(!preview.text.includes("search-target"));
    const output = readReviewerCommandOutput(project, task, attempt.id, 0);
    assert.ok(output.includes("search-target"));
    assert.equal(hash(output), hash(text));
    assert.throws(() => readReviewerCommandOutput(project, task, attempt.id, 1), /unavailable/);
  };

  await withReviewerChat(project, task, () => {}, async publish => {
    publish([command, result]);
    assertPage();
    t.mock.timers.tick(250);
    assertPage();
  });
  assertPage();
  assert.deepEqual(await readdir(join(project, ".tasks", "reviewer-chat")), [task + ".sqlite"]);
});

test("old SQLite and JSON histories keep the actual tail after NUL", async t => {
  const project = await mkdtemp(join(tmpdir(), "taskboard-reviewer-legacy-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const folder = join(project, ".tasks", "reviewer-chat");
  await mkdir(folder, { recursive: true });
  const attempt = { id: "old", at: new Date(0).toISOString(), durationMs: 1 };
  const body = 'prefix\n\0' + '🤖"\\\n\t\0'.repeat(18_000) + "\nExit code: 42";
  const item = { id: "cmd", text: body, title: "test", type: "commandExecution", status: "failed" };
  const note = { ...item, id: "note", type: "agentMessage", text: "🙂".repeat(20_000) };
  await writeFile(join(folder, "T-0042.json"), JSON.stringify([{ ...attempt, items: [item, note] }], null, 2));
  const db = new DatabaseSync(chatFile(project, "T-0043"));
  try {
    db.exec(`
      CREATE TABLE attempts (id TEXT PRIMARY KEY, header TEXT NOT NULL);
      CREATE TABLE entries (attempt_id TEXT, position INTEGER, item TEXT);
    `);
    db.prepare("INSERT INTO attempts VALUES (?, ?)").run(attempt.id, JSON.stringify(attempt));
    const insert = db.prepare("INSERT INTO entries VALUES (?, ?, ?)");
    insert.run(attempt.id, 0, JSON.stringify(item));
    insert.run(attempt.id, 1, JSON.stringify(note));
  } finally {
    db.close();
  }
  function checkHistory(id: string) {
    const [saved] = readReviewerChatPage(project, id).attempts;
    const [preview, report] = saved.items;
    assert.equal(preview.reviewerOutputPosition, 0);
    assert.ok(preview.text.startsWith("prefix\n"));
    assert.ok(preview.text.endsWith(body.slice(-64)));
    assert.ok(preview.text.length < 8_100);
    assert.deepEqual(report, note);
    assert.equal(readReviewerCommandOutput(project, id, saved.id, 0), body);
  }
  checkHistory("T-0042");
  checkHistory("T-0043");
  const packed = gzipSync(JSON.stringify(item));
  const journal = new DatabaseSync(chatFile(project, "T-0043"));
  try {
    const replace = journal.prepare("UPDATE entries SET item = ? WHERE position = 0");
    replace.run(packed);
    checkHistory("T-0043");
    packed[packed.length - 8] ^= 1;
    replace.run(packed);
    assert.throws(() => readReviewerChatPage(project, "T-0043"), /Corrupt compressed reviewer entry/);
  } finally {
    journal.close();
  }
});

test("shortening streamed output frees SQLite pages without truncating the file during the write", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const project = await mkdtemp(join(tmpdir(), "taskboard-reviewer-chat-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, ".tasks"));
  const measured = await replaceStreamOutput(t, project, "T-0042", 1);
  assert.equal(measured.afterWrite.bytes, measured.growth.bytes);
  assert.ok(measured.afterWrite.freePages - measured.growth.freePages > 1_000);
  assert.equal(measured.afterWrite.integrity, "ok");
  t.diagnostic(JSON.stringify({ baseline: measured }));
});

test("reclaim compresses large reviewer entries without free pages and preserves every byte", async t => {
  const project = await mkdtemp(join(tmpdir(), "taskboard-reviewer-chat-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, ".tasks"));
  const id = "T-0042";
  const compact = { id: "note", type: "agentMessage", title: "", text: "Результат проверки", status: "completed" };
  const output = { ...compact, id: "output", type: "commandExecution", text: "Проверка ✓\n".repeat(128 * 1024) };
  for (let cycle = 0; cycle < 2; cycle++) {
    // Reproduce the inline schema that maintenance still encounters on existing boards.
    await withReviewerChat(project, id, () => {}, async publish => publish([compact]));
    const file = chatFile(project, id);
    const db = new DatabaseSync(file);
    const attempt = readReviewerChat(project, id).at(-1)!;
    try {
      db.prepare("INSERT INTO entries (attempt_id, position, item) VALUES (?, 1, ?)").run(attempt.id, JSON.stringify(output));
    } finally {
      db.close();
    }
    const original = readReviewerChat(project, id);
    const before = sqliteMetrics(file);
    assert.equal(before.freePages, 0);
    assert.deepEqual(await reclaimReviewerChats(project), { reclaimed: 1, deferred: 0, errors: [] });
    const after = sqliteMetrics(file);
    assert.ok(after.bytes < before.bytes / 8);
    assert.equal(after.integrity, "ok");
    assert.deepEqual(readReviewerChatPage(project, id).attempts, original);
    assert.equal(readReviewerCommandOutput(project, id, attempt.id, 1), output.text);
    assert.deepEqual(await reclaimReviewerChats(project), { reclaimed: 0, deferred: 0, errors: [] });
    assert.deepEqual(await readdir(join(project, ".tasks", reclaimScratchDirectory)), [".lock.sqlite"]);
    t.diagnostic(JSON.stringify({ before: before.bytes, after: after.bytes }));
  }
});

for (const contention of ["board gate", "review journal"] as const) {
  test(`reclaim retries a busy ${contention} during inspection and publication`, async t => {
    const project = await mkdtemp(join(tmpdir(), "taskboard-reviewer-chat-"));
    t.after(() => rm(project, { recursive: true, force: true }));
    const board = join(project, ".tasks");
    await mkdir(board);
    const id = "T-0042";
    const item = { id: "output", type: "agentMessage", title: "", text: "Output\n".repeat(64 * 1024), status: "completed" };
    await withReviewerChat(project, id, () => {}, async publish => publish([item]));
    const compact = join(board, reclaimScratchDirectory, "compact.sqlite");
    const visits = { inspect: 0, publish: 0 };
    const result = await reclaimReviewerChats(project, {
      canContinue: () => {
        const phase = existsSync(compact) ? "publish" : "inspect";
        if (++visits[phase] === 1) {
          const journal = contention === "review journal";
          const lock = new DatabaseSync(journal ? chatFile(project, id) : join(board, ".lock.sqlite"));
          lock.exec(journal ? "BEGIN; SELECT COUNT(*) FROM entries" : "BEGIN IMMEDIATE");
          setImmediate(() => lock.close());
        }
        return true;
      },
    });
    assert.deepEqual(result, { reclaimed: 1, deferred: 0, errors: [] });
    assert.deepEqual(visits, { inspect: 2, publish: 2 });
    assert.deepEqual(readReviewerChatPage(project, id).attempts[0]?.items, [item]);
    assert.deepEqual(await readdir(join(board, reclaimScratchDirectory)), [".lock.sqlite"]);
  });
}

for (const contention of ["board gate", "review journal"] as const) {
  for (const blockedPhase of ["inspection", "publication"] as const) {
    test(`reclaim defers a persistently busy ${contention} during ${blockedPhase}`, { timeout: 15_000 }, async t => {
      const project = await mkdtemp(join(tmpdir(), "taskboard-reviewer-chat-"));
      t.after(() => rm(project, { recursive: true, force: true }));
      const board = join(project, ".tasks");
      await mkdir(board);
      const id = "T-0042";
      const item = {
        id: "output",
        type: "agentMessage",
        title: "",
        text: "Output\n".repeat(64 * 1024),
        status: "completed",
      };
      await withReviewerChat(project, id, () => {}, async publish => publish([item]));

      const file = chatFile(project, id);
      const original = await readFile(file);
      const history = readReviewerChat(project, id);
      const scratch = join(board, reclaimScratchDirectory);
      const compact = join(scratch, "compact.sqlite");
      const journal = contention === "review journal";
      const probes: Promise<number>[] = [];
      let lock: DatabaseSync | undefined;
      try {
        const result = await reclaimReviewerChats(project, {
          canContinue: () => {
            const phase = existsSync(compact) ? "publication" : "inspection";
            if (phase !== blockedPhase) return true;
            if (!lock) {
              lock = new DatabaseSync(journal ? file : join(board, ".lock.sqlite"));
              lock.exec(journal ? "BEGIN; SELECT COUNT(*) FROM entries" : "BEGIN IMMEDIATE");
            }
            const start = performance.now();
            probes.push(new Promise(resolve => {
              setImmediate(() => resolve(performance.now() - start));
            }));
            return true;
          },
        });
        assert.deepEqual(result, { reclaimed: 0, deferred: 1, errors: [] });
        assert.equal(probes.length, 6);
        const longestProbe = Math.max(...await Promise.all(probes));
        assert.ok(longestProbe < 500, `Main process probe delayed the event loop by ${longestProbe} ms`);
      } finally {
        lock?.close();
      }

      assert.ok((await readFile(file)).equals(original));
      assert.deepEqual(readReviewerChat(project, id), history);
      assert.deepEqual(await readdir(scratch), [".lock.sqlite"]);
      assert.deepEqual(await reclaimReviewerChats(project), { reclaimed: 1, deferred: 0, errors: [] });
      assert.deepEqual(readReviewerChat(project, id), history);
      assert.deepEqual(await readdir(scratch), [".lock.sqlite"]);
    });
  }
}

test("reclaim scans completed attempts, skips open transactions and preserves paginated mixed history", { timeout: 120_000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const project = await mkdtemp(join(tmpdir(), "taskboard-reviewer-chat-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, ".tasks"));
  const finished = "T-0042";
  const writing = "T-0043";
  const reading = "T-0044";
  const baseline = await replaceStreamOutput(t, project, finished, 1);
  await replaceStreamOutput(t, project, finished, 2);
  const legacy = { id: "legacy", at: new Date(0).toISOString(), items: [], durationMs: 5 };
  await writeFile(join(project, ".tasks", "reviewer-chat", finished + ".json"), JSON.stringify([legacy]));
  const retained = { id: "retained", type: "agentMessage", title: "", text: "retained".repeat(32_768), status: "completed" };
  for (let index = 0; index < 9; index++) {
    await withReviewerChat(project, finished, () => {}, async publish => {
      if (index === 0) publish([retained]);
    }, undefined, index + 3, undefined, 1_000 + index);
  }
  await assert.rejects(withReviewerChat(project, finished, () => {}, async () => {
    throw new Error("interrupted by the operator");
  }, () => true, 12, undefined, 2_000));
  await replaceStreamOutput(t, project, writing, 1);
  await replaceStreamOutput(t, project, reading, 1);
  const busy = new DatabaseSync(chatFile(project, writing));
  const reader = new DatabaseSync(chatFile(project, reading));
  const start = performance.now();
  try {
    busy.exec("BEGIN IMMEDIATE");
    reader.exec("BEGIN");
    const firstRead = reader.prepare("SELECT id FROM attempts").get();
    assert.deepEqual(await reclaimReviewerChats(project), { reclaimed: 1, deferred: 2, errors: [] });
    assert.deepEqual(reader.prepare("SELECT id FROM attempts").get(), firstRead);
  } finally {
    reader.close();
    busy.close();
  }
  const firstPassMs = performance.now() - start;
  const compacted = sqliteMetrics(chatFile(project, finished));
  assert.ok(compacted.bytes < baseline.afterWrite.bytes);
  assert.equal(compacted.freePages, 0);
  assert.equal(compacted.integrity, "ok");
  const history = readReviewerChat(project, finished);
  assert.deepEqual(history.map(attempt => attempt.submissionSequence), [undefined, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(history[0], legacy);
  assert.equal(history[1]?.report?.summary, "Checked");
  assert.equal(history[2]?.items[0]?.text, "Short final output");
  assert.deepEqual(history[3]?.items, [retained]);
  assert.equal(history.at(-1)?.interrupted, true);
  const page = readReviewerChatPage(project, finished);
  assert.ok(page.before);
  assert.deepEqual(page.attempts, history.slice(-10));
  assert.deepEqual(readReviewerChatPage(project, finished, page.before).attempts, history.slice(0, -10));
  assert.ok(sqliteMetrics(chatFile(project, writing)).freePages > 1_000);
  assert.ok(sqliteMetrics(chatFile(project, reading)).freePages > 1_000);
  assert.deepEqual(await reclaimReviewerChats(project), { reclaimed: 2, deferred: 0, errors: [] });
  assert.deepEqual(await reclaimReviewerChats(project), { reclaimed: 0, deferred: 0, errors: [] });
  const reclaimed = [writing, reading].map(id => sqliteMetrics(chatFile(project, id)));
  for (const metrics of reclaimed) {
    assert.equal(metrics.freePages, 0);
    assert.equal(metrics.integrity, "ok");
  }
  assert.deepEqual(await readdir(join(project, ".tasks", reclaimScratchDirectory)), [".lock.sqlite"]);
  t.diagnostic(JSON.stringify({ archived: { baseline, compacted, firstPassMs, reclaimed } }));
});

test("a same-chat writer saves while the compacted image awaits publication", { timeout: 120_000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const project = await mkdtemp(join(tmpdir(), "taskboard-reviewer-chat-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, ".tasks"));
  const id = "T-0042";
  const scratch = join(project, ".tasks", reclaimScratchDirectory);
  const samples = [];
  for (let cycle = 0; cycle < 3; cycle++) {
    const idle = await replaceStreamOutput(t, project, id, cycle * 2 + 1);
    let concurrent: ReturnType<typeof replaceStreamOutput> | undefined;
    const start = performance.now();
    const pass = await reclaimReviewerChats(project, {
      canContinue: () => {
        if (existsSync(join(scratch, "compact.sqlite"))) {
          concurrent = replaceStreamOutput(t, project, id, cycle * 2 + 2);
        }
        return true;
      },
    });
    const firstPassMs = performance.now() - start;
    assert.deepEqual(pass, { reclaimed: 0, deferred: 1, errors: [] });
    assert.ok(concurrent);
    const during = await concurrent;
    assert.ok(during.afterWrite.freePages > 1_000);
    assert.equal(readReviewerChat(project, id).length, (cycle + 1) * 2);
    const retryStarted = performance.now();
    assert.deepEqual(await reclaimReviewerChats(project), { reclaimed: 1, deferred: 0, errors: [] });
    const retryMs = performance.now() - retryStarted;
    const compacted = sqliteMetrics(chatFile(project, id));
    assert.ok(compacted.bytes < during.afterWrite.bytes);
    assert.equal(compacted.integrity, "ok");
    assert.equal(compacted.freePages, 0);
    assert.deepEqual(await readdir(scratch), [".lock.sqlite"]);
    samples.push({ idle, during, firstPassMs, retryMs, compacted });
  }
  t.diagnostic(JSON.stringify({ writerDuringPublication: samples }));
});

test("low free space, cooperative cancellation and process death leave a safe retry", { timeout: 120_000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const project = await mkdtemp(join(tmpdir(), "taskboard-reviewer-chat-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const board = join(project, ".tasks");
  const scratch = join(board, reclaimScratchDirectory);
  await mkdir(board);
  const id = "T-0042";
  const before = await replaceStreamOutput(t, project, id, 1);
  assert.deepEqual(await reclaimReviewerChats(project, { reserveBytes: 2n ** 100n }),
    { reclaimed: 0, deferred: 1, errors: [] });
  assert.deepEqual(sqliteMetrics(chatFile(project, id)), before.afterWrite);
  assert.deepEqual(await readdir(scratch), [".lock.sqlite"]);
  let stoppedAfterPreparation = false;
  await reclaimReviewerChats(project, {
    canContinue: () => {
      stoppedAfterPreparation = existsSync(join(scratch, "compact.sqlite"));
      return !stoppedAfterPreparation;
    },
  });
  assert.ok(stoppedAfterPreparation);
  assert.deepEqual(sqliteMetrics(chatFile(project, id)), before.afterWrite);
  assert.deepEqual(await readdir(scratch), [".lock.sqlite"]);

  assert.deepEqual(await reclaimReviewerChats(project, {
    canContinue: () => {
      if (existsSync(join(scratch, "compact.sqlite"))) {
        const db = new DatabaseSync(chatFile(project, id));
        try {
          db.exec("PRAGMA user_version=17");
        } finally {
          db.close();
        }
      }
      return true;
    },
  }), { reclaimed: 0, deferred: 1, errors: [] });
  assert.deepEqual(sqliteMetrics(chatFile(project, id)), before.afterWrite);

  const module = new URL("../src/desktop/reviewer-chat-reclaim-worker.ts", import.meta.url);
  const child = fork(fileURLToPath(module), [board, "0"], {
    execArgv: [],
    env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" } : process.env,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    await closed;
  });
  let killedAfterPreparation = false;
  child.on("message", (message: ReclaimRequest) => {
    if (message.action === "inspect") child.send("proceed");
    if (message.action === "publish") killedAfterPreparation = child.kill("SIGKILL");
  });
  const [, signal] = await closed;
  assert.ok(killedAfterPreparation);
  assert.equal(signal, "SIGKILL");
  assert.ok(existsSync(join(scratch, "source.sqlite")));
  assert.ok(existsSync(join(scratch, "compact.sqlite")));
  assert.deepEqual(sqliteMetrics(chatFile(project, id)), before.afterWrite);
  assert.deepEqual(await reclaimReviewerChats(project), { reclaimed: 1, deferred: 0, errors: [] });
  assert.deepEqual(await readdir(scratch), [".lock.sqlite"]);
  assert.equal(sqliteMetrics(chatFile(project, id)).integrity, "ok");
  const db = new DatabaseSync(chatFile(project, id), { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 17);
  } finally {
    db.close();
  }
  t.diagnostic("Low space, cancellation and a stale copy left the original intact; restart cleaned both images after SIGKILL.");
});

test("reviewer chat displays the active attempt and retains every success and failure after it ends", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const project = await mkdtemp(join(tmpdir(), "taskboard-reviewer-chat-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, ".tasks"));
  const task = "T-0042";
  const item = { id: "message", type: "agentMessage", text: "Checking the submitted changes.",
    title: "", status: "completed" };
  assert.deepEqual(readReviewerChat(project, task), []);
  let updates = 0;
  await withReviewerChat(project, task, () => updates++, async publish => {
    assert.equal(readReviewerChat(project, task)[0]?.durationMs, undefined);
    for (let index = 0; index < 50; index++) publish([{ ...item, text: String(index) }]);
    publish([item]);
    assert.equal(updates, 1, "a burst only schedules one update");
    t.mock.timers.tick(250);
    assert.equal(updates, 2);
    assert.deepEqual(readReviewerChat(project, task)[0]?.items, [item]);
    assert.deepEqual(readReviewerChat(project, "T-0043"), []);
  });
  assert.equal(updates, 3);
  assert.ok(Number.isInteger(readReviewerChat(project, task)[0]?.durationMs));
  assert.deepEqual(readReviewerChat(project, task)[0]?.items, [item]);
  for (let index = 0; index < 9; index++) {
    await withReviewerChat(project, task, () => {}, async () => {});
  }
  await assert.rejects(withReviewerChat(project, task, () => {}, async () => { throw new Error("Provider disconnected"); }),
    /Provider disconnected/);
  const history = readReviewerChat(project, task);
  assert.equal(history.length, 11);
  const latest = readReviewerChatPage(project, task);
  assert.equal(latest.attempts.length, 10);
  assert.ok(latest.before);
  const older = readReviewerChatPage(project, task, latest.before);
  assert.deepEqual(older.attempts.map(attempt => attempt.items), [[item]]);
  assert.equal(older.before, undefined);
  assert.ok(older.attempts[0]?.finishedAt);
  assert.equal(history.at(-1)?.error, "Provider disconnected");
  const invalid = Object.assign(new Error("Return a JSON object."), { code: "REVIEW_REPORT_INVALID" });
  await assert.rejects(withReviewerChat(project, task, () => {}, async publish => {
    publish([item]);
    throw invalid;
  }), invalid);
  const retry = readReviewerChat(project, task).at(-1);
  assert.equal(retry?.error, undefined);
  assert.deepEqual(retry?.items, [item]);
  assert.ok(retry?.finishedAt);
});

test("late deltas and equal event IDs in different streams stay in their own attempts", async t => {
  const project = await mkdtemp(join(tmpdir(), "taskboard-reviewer-chat-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, ".tasks"));
  const task = "T-0042";
  const base = { id: "check", type: "commandExecution", title: "check", text: "starting", status: "inProgress" };
  const completed = { ...base, text: "complete", status: "completed" };
  const otherStream = { ...completed, threadId: "verification", text: "second stream" };
  const secondAttempt = { ...completed, text: "second attempt" };
  const quit = Promise.withResolvers<void>();
  const published = Promise.withResolvers<(items: RunActivity[]) => void>();
  const first = withReviewerChat(project, task, () => {}, async publish => {
    publish([base]);
    published.resolve(publish);
    await quit.promise;
  });
  const publishFirst = await published.promise;
  try {
    await withReviewerChat(project, task, () => {}, async publish => {
      publish([secondAttempt]);
      publishFirst([completed, otherStream]);
      publishFirst([base]);
      const attempts = readReviewerChatPage(project, task).attempts;
      assert.deepEqual(attempts.map(attempt => attempt.items), [[completed, otherStream], [secondAttempt]]);
      assert.ok(attempts.every(attempt => !attempt.interrupted));
    });
  } finally {
    quit.resolve();
    await first;
  }
  publishFirst([{ ...completed, text: "after close" }]);
  assert.deepEqual(readReviewerChat(project, task).map(attempt => attempt.items), [[completed, otherStream], [secondAttempt]]);
});

test("T-0911 failed review and retry keep verdicts separate", async t => {
  const project = await mkdtemp(join(tmpdir(), "taskboard-return-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, ".tasks"));
  const task = "T-0911";
  const item = { id: "result", type: "agentMessage", text: "old approval", title: "", status: "completed" };
  await assert.rejects(withReviewerChat(project, task, () => {}, async publish => {
    publish([item]);
    throw new Error("interrupted");
  }), /interrupted/);
  await withReviewerChat(project, task, () => {}, async publish => {
    publish([{ ...item, text: "new finding" }]);
    assert.deepEqual(readReviewerChat(project, task).at(-1)?.items.map(entry => entry.text), ["new finding"]);
  });
  assert.equal(readReviewerChat(project, task).length, 2);
});
