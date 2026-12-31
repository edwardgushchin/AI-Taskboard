import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createWithAttachments, readAttachment, readTask, sweepArchives } from "../src/cli/archive.ts";
import { artifactFiles, saveArtifacts } from "../src/cli/artifacts.ts";
import { record } from "../src/cli/model.ts";
import { BoardStore, initializeBoard, locateBoard, withLock } from "../src/cli/storage.ts";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { BackupService } from "../src/desktop/backup-service.ts";
import { backupHour, backupLifetime, createBackup, restoreBackup, verifyBackup } from "../src/desktop/board-backups.ts";
import { archiveAcceptedCodexChats } from "../src/desktop/codex-task-archive.ts";
import { managerUnread, readManagerHistory, saveManagerHistory } from "../src/desktop/manager-history.ts";
import { readReviewerChat, readReviewerCommandOutput, withReviewerChat } from "../src/desktop/reviewer-chat.ts";
import { reclaimReviewerChats, reclaimScratchDirectory } from "../src/desktop/reviewer-chat-reclaim.ts";
import { compactStageRunHistory } from "../src/desktop/stage-run-compaction.ts";
import { readStageRunHistory, stageRunJournal } from "../src/desktop/stage-run-history.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "taskboard-backups-"));
  t.after(() => rmSync(root, { recursive: true }));
  // Git should not search the host profile for a parent repository of this fixture.
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = realpathSync(root);
  t.after(() => {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
  });
  const project = join(root, "demo board");
  const profile = join(root, "profile");
  const parent = join(root, "restore here");
  for (const path of [project, profile, parent]) mkdirSync(path);
  const location = locateBoard(project, true);
  const store = initializeBoard(location, store => store);
  return { project, profile, parent, store };
}

test("a backup restores active JSON and compressed stage history in the same snapshot", async t => {
  const { project, profile, parent } = fixture(t);
  const id = "T-0001";
  const threadId = randomUUID();
  const closed = randomUUID();
  const open = randomUUID();
  const archived = stageRunJournal(project, id, "review", closed);
  const active = stageRunJournal(project, id, "work", open);
  t.after(() => active.close());
  const item = {
    id: "one",
    threadId,
    type: "agentMessage",
    title: "Run",
    status: "completed",
    text: "  отчёт 🙂\r\n",
  };
  archived.record(item);
  archived.close();
  active.record(item);
  active.flush();
  await compactStageRunHistory(project);
  const expected = readStageRunHistory(project, id);

  const root = join(profile, "board-backups");
  const now = Date.now();
  const saved = createBackup(root, project, now);
  active.close();
  const restored = restoreBackup(root, saved.id, parent, now);
  const history = join(restored, ".tasks", "stage-run-history", id);
  assert.ok(existsSync(join(history, "work", open + ".json")));
  assert.ok(existsSync(join(history, "review", closed + ".json.gz")));
  assert.equal(existsSync(join(history, "work", open + ".json.writer")), false);
  assert.deepEqual(readStageRunHistory(restored, id), expected);
  await compactStageRunHistory(restored);
  assert.ok(existsSync(join(history, "work", open + ".json.gz")));
  assert.deepEqual(readStageRunHistory(restored, id), expected);
});

test("a backup restores the complete pending specialist journal over an earlier snapshot", async t => {
  const { project, profile, parent } = fixture(t);
  const id = "T-0001";
  const session = randomUUID();
  const folder = join(project, ".tasks", "stage-run-history", id, "review");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, session + ".json");
  const first = { id: "one", stageSessionId: session, type: "agentMessage", title: "", text: "first", status: "completed" };
  const items = [first, { ...first, id: "two", text: "last" }];
  writeFileSync(path, JSON.stringify([first]));
  writeFileSync(path + ".pending", JSON.stringify(items));
  writeFileSync(path + ".writer", JSON.stringify(process.pid));
  const backups = join(profile, "board-backups");
  const saved = createBackup(backups, project, Date.now());
  const restored = restoreBackup(backups, saved.id, parent, Date.now());
  assert.deepEqual(readStageRunHistory(restored, id).review, items);
  await compactStageRunHistory(restored);
  assert.deepEqual(readStageRunHistory(restored, id).review, items);
  assert.deepEqual(fs.readdirSync(join(restored, ".tasks", "stage-run-history", id, "review")), [session + ".json.gz"]);
});

test("backups restore an archived review before and after unattended compaction", { timeout: 120_000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { project, profile, parent, store } = fixture(t);
  const archived = record(createTask("T-0001", { actor: "user", title: "Archived completed review" }), "accept", "user", "done");
  store.create(archived);
  store.index.settings.archiveAfterDays = 0;
  store.saveIndex();
  assert.deepEqual(sweepArchives(store, new Date(Date.now() + backupHour)).archived, [archived.id]);
  const reviewItem = { id: "check", type: "commandExecution", title: "Review check",
    text: "Output retained after compaction\n".repeat(16 * 1024), status: "completed" };
  await withReviewerChat(project, archived.id, () => {}, async publish => {
    publish([{ ...reviewItem, status: "inProgress", text: randomBytes(8 * 1024 * 1024).toString("base64") }]);
    t.mock.timers.tick(250);
    publish([reviewItem]);
    t.mock.timers.tick(250);
  });
  const relative = join(".tasks", "reviewer-chat", archived.id + ".sqlite");
  const initialBytes = statSync(join(project, relative)).size;
  const root = join(profile, "board-backups");
  const scratch = join(".tasks", reclaimScratchDirectory);
  const now = Date.now();
  let first: ReturnType<typeof createBackup> | undefined;
  assert.deepEqual(await reclaimReviewerChats(project, {
    canContinue: () => {
      if (existsSync(join(project, scratch, "compact.sqlite"))) {
        first = createBackup(root, project, now);
      }
      return true;
    },
  }), { reclaimed: 1, deferred: 0, errors: [] });
  const compactedBytes = statSync(join(project, relative)).size;
  assert.ok(compactedBytes < initialBytes);
  assert.ok(first);
  const second = createBackup(root, project, now);
  const copies = [[first, initialBytes], [second, compactedBytes]] as const;
  for (const [index, [backup, bytes]] of copies.entries()) {
    const destination = join(parent, String(index));
    mkdirSync(destination);
    const restored = restoreBackup(root, backup.id, destination, now);
    assert.equal(statSync(join(restored, relative)).size, bytes);
    assert.equal(existsSync(join(restored, scratch)), false);
    assert.equal(readTask(new BoardStore(locateBoard(restored)), archived.id).status, "done");
    const history = readReviewerChat(restored, archived.id);
    assert.equal(history[0].items[0].reviewerOutputPosition, 0);
    assert.equal(readReviewerCommandOutput(restored, archived.id, history[0].id, 0), reviewItem.text);
    assert.deepEqual(history, readReviewerChat(project, archived.id));
  }
  t.diagnostic(JSON.stringify({ archivedBackup: { initialBytes, compactedBytes, restored: 2 } }));
});

test("manual and hourly generations, expiry, interrupted staging and a failed write", async t => {
  const { project, profile } = fixture(t);
  const start = Date.now();
  let now = start;
  const service = new BackupService(profile, () => now);
  await service.create(project);
  const [manual] = service.status(project).backups;
  service.automatic(project, true);
  now += backupHour - 1;
  await service.tick();
  assert.equal(service.status(project).backups.length, 1);
  now++;
  await service.tick();
  now += backupHour;
  await service.tick();
  const status = service.status(project);
  assert.equal(status.backups.length, 3);
  assert.equal(status.lastSuccess, now);
  assert.deepEqual(status.backups.map(backup => backup.createdAt), [now, start + backupHour, start]);

  renameSync(service.root, service.root + "-saved");
  writeFileSync(service.root, "occupied");
  await assert.rejects(service.create(project));
  assert.ok(service.status(project).error);
  assert.equal(service.status(project).lastSuccess, now);
  rmSync(service.root);
  renameSync(service.root + "-saved", service.root);
  const interrupted = join(service.root, ".creating-ABC123");
  mkdirSync(interrupted);
  assert.deepEqual(await service.verify(manual.id), manual);
  service.automatic(project, false);
  now = start + backupLifetime - 1;
  await service.tick();
  assert.ok(existsSync(join(service.root, manual.id)));
  assert.equal(existsSync(interrupted), false);
  now++;
  await service.tick();
  assert.equal(existsSync(join(service.root, manual.id)), false);
  assert.equal(service.status(project).backups.length, 2);
});

test("copy defers under writer locks and restores only verified board data", t => {
  const { project, profile, parent, store } = fixture(t);
  const { directory: data } = store.location;
  const root = join(profile, "board-backups");
  const journal = join(data, "worklog");
  mkdirSync(journal);
  writeFileSync(join(journal, "entry.md"), "local journal");
  writeFileSync(join(data, "review-history.json"), "[]");
  const source = join(project, "source.txt");
  writeFileSync(source, "uploaded bytes");
  const attachments = [{ path: source }, { path: source, link: true }];
  const active = createWithAttachments(store, createTask("T-0001", { actor: "user", title: "Active" }), attachments);
  const archived = createWithAttachments(store, createTask("T-0002", { actor: "user", title: "Archive" }), attachments);
  store.save(changeTask(archived, "cancel", { reason: "Archive" }));
  saveArtifacts(store, archived.id, project, ["source.txt"], false, { area: "saved-artifacts" });
  const bucket = join("accepted-artifacts", artifactFiles(store, archived.id, "saved-artifacts")[0].sha256);
  mkdirSync(join(data, bucket), { recursive: true });
  writeFileSync(join(data, bucket, active.id), "uploaded bytes");
  store.index.settings.name = "Preserved title";
  store.index.settings.archiveAfterDays = 0;
  store.index.settings.autoMode = true;
  store.saveIndex();
  assert.deepEqual(sweepArchives(store).archived, [archived.id]);
  const now = Date.now();
  const saved = createBackup(root, project, now);
  for (const lock of [data, journal]) {
    withLock(lock, () => {
      assert.throws(() => createBackup(root, project, now), { code: "BOARD_BUSY" });
    });
  }
  assert.throws(() => createBackup(join(project, "nested"), project, now), /outside the project/);
  assert.equal(existsSync(join(root, saved.id, "source.txt")), false);
  assert.equal(existsSync(join(root, saved.id, ".tasks", "pending")), false);

  const damaged = createBackup(root, project, now + 1);
  writeFileSync(join(root, damaged.id, ".tasks", "worklog", "entry.md"), "corrupt");
  assert.throws(() => restoreBackup(root, damaged.id, parent, now + 1), /integrity check failed/);
  assert.equal(existsSync(join(parent, "AI-Taskboard-" + damaged.id)), false);
  renameSync(data, data + "-original");
  const destination = restoreBackup(root, saved.id, parent, now + 1);
  assert.throws(() => restoreBackup(root, saved.id, parent, now + 1), /already exists/);
  const restored = new BoardStore(locateBoard(destination));
  assert.equal(restored.index.settings.autoMode, false);
  assert.equal(restored.index.settings.name, "Preserved title");
  assert.equal(readTask(restored, archived.id).title, archived.title);
  const [savedArtifact] = artifactFiles(restored, archived.id, "saved-artifacts");
  assert.equal(readFileSync(savedArtifact.file, "utf8"), "uploaded bytes");
  assert.equal(readFileSync(join(restored.location.directory, bucket, active.id), "utf8"), "uploaded bytes");
  assert.equal(readFileSync(join(restored.location.directory, "worklog", "entry.md"), "utf8"), "local journal");
  assert.equal(readFileSync(join(restored.location.directory, "review-history.json"), "utf8"), "[]");
  for (const task of [active, archived]) {
    const [uploaded, linked] = readTask(restored, task.id).attachments;
    assert.deepEqual(linked.link, task.attachments[1].link);
    const attachment = readAttachment(restored, task.id, { file: uploaded.file });
    assert.ok("base64" in attachment);
    assert.equal(Buffer.from(attachment.base64, "base64").toString(), "uploaded bytes");
  }
  assert.deepEqual(verifyBackup(root, saved.id, now + 1), saved);
  assert.equal(existsSync(data + "-original"), true);
});

test("a failed settings write leaves a due hourly backup retryable and shows the last success", async t => {
  const { project, profile } = fixture(t);
  const previous = Date.now();
  let now = previous;
  const service = new BackupService(profile, () => now);
  await service.create(project);
  service.automatic(project, true);
  now += backupHour;
  renameSync(service.preferences, service.preferences + "-saved");
  mkdirSync(service.preferences);

  await service.tick();
  assert.match(service.status(project).error ?? "", /Expected a regular file.*board-backup-settings\.json/);
  assert.equal(service.status(project).lastSuccess, previous);
  assert.equal(service.status(project).nextAutomatic, now);
  assert.equal(service.status(project).backups.length, 1);

  // A manual snapshot is still usable when only the preference file is blocked.
  await assert.rejects(service.create(project), /board-backup-settings\.json/);
  assert.equal(service.status(project).lastSuccess, now);
  assert.equal(service.status(project).backups.length, 2);
  fs.rmdirSync(service.preferences);
  renameSync(service.preferences + "-saved", service.preferences);
  now++;
  await service.tick();
  assert.equal(service.status(project).error, undefined);
  assert.equal(service.status(project).lastSuccess, now);
  assert.equal(service.status(project).nextAutomatic, now + backupHour);
  assert.equal(service.status(project).backups.length, 3);
});

test("a snapshot defers between the unread marker and the manager reply write", t => {
  const { project, profile, parent, store } = fixture(t);
  const root = join(profile, "board-backups");
  const now = Date.now();
  const runId = randomUUID();
  const unread = join(store.location.directory, "manager-unread.json");
  const runPath = join(store.location.directory, "manager-chat", now + "-" + runId + ".json");
  const rename = fs.renameSync;
  const attempts = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (to === unread) {
      assert.equal(existsSync(runPath), false);
      assert.throws(() => createBackup(root, project, now), { code: "BOARD_BUSY" });
    }
  });
  syncBuiltinESMExports();
  try {
    assert.equal(saveManagerHistory(project, now, runId, {
      lane: "chat",
      items: [{ id: "reply", type: "agentMessage", phase: "final_answer", status: "completed", title: "", text: "Hello" }],
    }), true);
    assert.equal(attempts.mock.calls.filter(call => call.arguments[1] === unread).length, 1);
  } finally {
    attempts.mock.restore();
    syncBuiltinESMExports();
  }
  const saved = createBackup(root, project, now);
  const restored = restoreBackup(root, saved.id, parent, now);
  assert.deepEqual(managerUnread(restored), ["reply"]);
  assert.equal(readManagerHistory(restored, null, "chat")?.turns[0]?.items[0]?.text, "Hello");
});

test("restoring retains cards and pauses automatic work in external directories", t => {
  const { project, profile, parent, store } = fixture(t);
  const now = Date.now();
  const root = join(profile, "board-backups");
  const schedule = { everyMinutes: 10, nextAt: new Date(now - 1).toISOString() };
  for (const [index, phase] of (["queued", "running", "failed"] as const).entries()) {
    const draftDiscussion = phase === "failed" ? { phase, reason: "Previous failure" } : { phase };
    store.create({ ...createTask("T-000" + (index + 1), { actor: "user", title: phase }), draftDiscussion });
  }
  store.create({
    ...createTask("T-0004", { actor: "user", title: "Returned from discussion" }),
    status: "in_progress",
    discussionReturn: 1,
    workingDirectory: profile,
  });
  store.create({
    ...createTask("T-0005", { actor: "user", title: "Due schedule" }),
    status: "ready",
    schedule,
    workingDirectory: profile,
  });
  const saved = createBackup(root, project, now);
  const restored = new BoardStore(locateBoard(restoreBackup(root, saved.id, parent, now)));
  assert.equal(restored.card("T-0001").draftDiscussion, undefined);
  assert.equal(restored.card("T-0002").draftDiscussion, undefined);
  assert.deepEqual(restored.card("T-0003").draftDiscussion, store.card("T-0003").draftDiscussion);
  assert.equal(restored.card("T-0004").status, "in_progress");
  assert.equal(restored.card("T-0004").discussionReturn, undefined);
  assert.equal(restored.card("T-0005").status, "ready");
  assert.deepEqual(restored.card("T-0005").schedule, { ...schedule, paused: true });
  assert.deepEqual(restored.card("T-0005").workingDirectory, store.card("T-0005").workingDirectory);
  assert.equal(store.card("T-0004").discussionReturn, 1);
  assert.deepEqual(store.card("T-0005").schedule, schedule);
  assert.deepEqual(verifyBackup(root, saved.id, now), saved);
});

test("restoring clears pending Codex archival for completed cards and archive entries", async t => {
  const { project, profile, parent, store } = fixture(t);
  const now = Date.now();
  const root = join(profile, "board-backups");
  const archivedThread = randomUUID();
  const completedThread = randomUUID();
  const retry = { notBefore: now + backupHour, delay: backupHour };
  const archived = record({
    ...createTask("T-0001", { actor: "user", title: "Archived" }),
    codexThreadId: randomUUID(),
    codexArchivePending: [archivedThread],
    codexArchiveRetry: { [archivedThread]: retry },
  }, "accept", "user", "done");
  store.create(archived);
  store.index.settings.archiveAfterDays = 0;
  store.saveIndex();
  assert.deepEqual(sweepArchives(store, new Date(now + backupHour)).archived, [archived.id]);
  const completed = record({
    ...createTask("T-0002", { actor: "user", title: "Completed" }),
    codexThreadId: randomUUID(),
    codexArchivePending: [completedThread],
    codexArchiveRetry: { [completedThread]: retry },
  }, "accept", "user", "done");
  store.create(completed);

  const saved = createBackup(root, project, now);
  const destination = restoreBackup(root, saved.id, parent, now);
  const restored = new BoardStore(locateBoard(destination));
  assert.equal(restored.index.archive[archived.id].codexArchivePending, undefined);
  assert.equal(restored.card(completed.id).codexArchivePending, undefined);
  assert.equal(readTask(restored, archived.id).codexArchiveRetry, undefined);
  assert.equal(restored.card(completed.id).codexArchiveRetry, undefined);
  assert.deepEqual(readTask(restored, archived.id).history, archived.history);
  assert.deepEqual(restored.card(completed.id).history, completed.history);

  const calls: string[] = [];
  const archive = async (_profile: string, _project: string, threadId: string) => {
    calls.push(threadId);
    return true;
  };
  for (const task of [archived, completed]) {
    assert.equal(readTask(restored, task.id).codexThreadId, task.codexThreadId);
    await archiveAcceptedCodexChats(profile, restored.location.root, task.id, archive);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(verifyBackup(root, saved.id, now), saved);

  const source = locateBoard(project);
  for (const task of [archived, completed]) {
    assert.deepEqual(readTask(new BoardStore(source), task.id).codexArchivePending, task.codexArchivePending);
    await archiveAcceptedCodexChats(profile, source.root, task.id, archive, () => now + backupHour);
  }
  assert.deepEqual(calls, [archivedThread, archived.codexThreadId, completedThread, completed.codexThreadId]);
});
