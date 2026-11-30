import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { applyAcceptance } from "../src/cli/acceptance.ts";
import { readTask, sweepArchives } from "../src/cli/archive.ts";
import { record } from "../src/cli/model.ts";
import { inheritedLimits, recordSettings } from "../src/cli/settings-notices.ts";
import { initializeBoard, locateBoard, onBoard } from "../src/cli/storage.ts";
import { createTask } from "../src/cli/tasks.ts";
import { registerRuntime, runtimeEntries } from "../src/desktop/board-runtime.ts";
import { archiveAcceptedCodexChats, createCodexArchiveScheduler, hasDueCodexArchives, rememberTaskCodexThread } from "../src/desktop/codex-task-archive.ts";
import { readSettingsNotices, settingsDelivery, syncSettingsNotices } from "../src/desktop/settings-notices.ts";

test("acceptance archives dedicated Codex threads after their writers release the card", async t => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "taskboard-codex-archive-")));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const location = locateBoard(project, true);
  assert.equal(location.root, project);
  const service = randomUUID();
  const reviewer = randomUUID();
  const unrelated = randomUUID();
  const { id, oldId } = initializeBoard(location, store => {
    const card = store.create(createTask(store.allocateId(), { title: "Archive after acceptance" }));
    const old = createTask(store.allocateId(), { title: "Previously accepted" });
    const accepted = store.create(record({ ...old, codexThreadId: unrelated }, "accept", "user", "done"));
    return { id: card.id, oldId: accepted.id };
  });
  rememberTaskCodexThread(project, id, service);
  rememberTaskCodexThread(project, id, reviewer);
  rememberTaskCodexThread(project, id, service);
  assert.throws(() => rememberTaskCodexThread(project, id, " " + unrelated));

  const calls: string[] = [];
  const warnings = t.mock.method(console, "warn", () => {});
  const slow = Promise.withResolvers<void>();
  let now = Date.now();
  let fail = true;
  const run = (cardId = id) => archiveAcceptedCodexChats(project, project, cardId, async (_profile, _project, threadId) => {
    calls.push(threadId);
    if (fail && threadId === service) {
      await slow.promise;
      throw new Error("thread/read: thread not loaded");
    }
    return true;
  }, () => now);
  const card = () => onBoard(location, store => readTask(store, id));
  const move = (action: string, status: "review" | "blocked" | "in_progress") => onBoard(location, store =>
    store.save(record(store.card(id), action, "agent", status)));
  move("submit", "review");
  await run();
  move("request-changes", "in_progress");
  await run();
  move("pause", "blocked");
  await run();
  await run(oldId);
  assert.equal(calls.length, 0);

  const done = onBoard(location, store => {
    const review = record({
      ...store.card(id), workingDirectory: project, codexThreadId: unrelated,
      result: { summary: "Checked", checks: [], limitations: [], noChanges: { head: null } },
    }, "submit", "agent", "review");
    return applyAcceptance(store, review, { revision: review.revision });
  });
  assert.equal(done.status, "done");
  assert.deepEqual(done.codexArchivePending, [service, reviewer]);

  const nested = join(project, "no-board");
  mkdirSync(nested);
  await archiveAcceptedCodexChats(project, nested, id, async (_profile, _project, threadId) => {
    calls.push(threadId);
    return true;
  });
  assert.equal(calls.length, 0);

  const release = registerRuntime(project, { kind: "slot", role: "reviewer", task: "review:" + id });
  assert.ok(release);
  try {
    await run();
    assert.equal(calls.length, 0);
  } finally {
    release();
  }
  const settings = settingsDelivery(project, "work", () => readSettingsNotices(project));
  settings.acknowledge(settings.initial(syncSettingsNotices(project, inheritedLimits)).sequence);
  const stopWriter = Promise.withResolvers<void>();
  const writer = onBoard(location, () => stopWriter.promise);
  try {
    await run();
    assert.deepEqual(calls, []);
    await settings.flush(async () => assert.fail("There are no new settings to deliver."));
  } finally {
    stopWriter.resolve();
    await writer;
  }

  const archiving = run();
  try {
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(card().codexArchivePending, [service]);
    await run();
    assert.deepEqual(calls, [service, reviewer]);
    onBoard(location, store => {
      store.index.settings.taskLimits = { executor: 3 };
      store.index.managerSettings = recordSettings(store.index.settings, store.index.managerSettings);
      store.saveIndex();
    }, 0);
    const notices: string[] = [];
    await onBoard(location, () => settings.flush(async notice => {
      notices.push(notice);
    }), 0);
    assert.equal(notices.length, 1);
  } finally {
    const boardWrite = Promise.withResolvers<void>();
    const held = onBoard(location, () => boardWrite.promise);
    try {
      slow.resolve();
      // Keep the lock past the entire previous retry window.
      await wait(500);
      await archiving;
      assert.equal(existsSync(join(project, ".tasks", "codex-archive-" + id + ".json")), true);
      await run();
      assert.deepEqual(calls, [service, reviewer]);
    } finally {
      boardWrite.resolve();
      await held;
      await archiving;
    }
  }
  assert.deepEqual(calls, [service, reviewer]);
  assert.deepEqual(card().codexArchivePending, [service]);
  assert.equal(card().revision, done.revision);
  assert.equal(runtimeEntries(project).length, 0);
  assert.equal(warnings.mock.callCount(), 1);

  onBoard(location, store => {
    store.index.settings.archiveAfterDays = 0;
    store.saveIndex();
    sweepArchives(store, new Date(Date.now() + 86_400_000));
    assert.ok(store.index.archive[id]);
  });
  for (let pass = 0; pass < 5; pass++) {
    now += 10_000;
    await run();
    assert.equal(hasDueCodexArchives(card(), now), false);
  }
  assert.equal(existsSync(join(project, ".tasks", "codex-archive-" + id + ".json")), false);
  assert.equal(card().codexArchiveRetry?.[service]?.notBefore, now + 10_000);
  assert.deepEqual(calls, [service, reviewer]);
  now += 10_000;
  await run();
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(card().codexArchiveRetry?.[service]?.notBefore, now + 120_000);
  now += 110_000;
  await run();
  assert.deepEqual(calls, [service, reviewer, service]);
  now += 10_000;
  fail = false;
  await run();
  await run();
  assert.deepEqual(calls, [service, reviewer, service, service]);
  assert.equal(card().codexArchivePending, undefined);
  assert.equal(card().codexArchiveRetry, undefined);
  assert.equal(card().codexThreadId, unrelated);
  assert.deepEqual(card().history, done.history);
  assert.equal(card().result?.summary, "Checked");
  assert.equal(runtimeEntries(project).length, 0);
});

test("newly due cards use the free archive slot while an earlier provider call waits", async () => {
  const dispatch = createCodexArchiveScheduler();
  const releaseSlow = Promise.withResolvers<void>();
  const firstFast = Promise.withResolvers<void>();
  const nextFast = Promise.withResolvers<void>();
  const started: string[] = [];
  const run = async (id: string) => {
    started.push(id);
    if (id === "slow") await releaseSlow.promise;
    if (id === "ready") firstFast.resolve();
    if (id === "new") nextFast.resolve();
  };
  try {
    dispatch("board", ["slow", "ready"], run);
    await firstFast.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    dispatch("board", ["slow", "new"], run);
    await nextFast.promise;
    assert.deepEqual(started, ["slow", "ready", "new"]);
  } finally {
    releaseSlow.resolve();
  }
});
