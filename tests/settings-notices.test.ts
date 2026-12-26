import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { readSettingsNotices, reconcileSettingsDefaults, settingsDelivery, syncSettingsNotices } from "../src/desktop/settings-notices.ts";
import { inheritedLimits, recordSettings, settingsContext } from "../src/cli/settings-notices.ts";
import { createAgentSlots, savedDefaults } from "../src/desktop/agent-limits.ts";
import { initializeBoard, locateBoard, withLock } from "../src/cli/storage.ts";
import { runtimeEntries, runtimeLocation, runtimeTransaction } from "../src/desktop/board-runtime.ts";

process.env.GIT_CEILING_DIRECTORIES = tmpdir();
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";

function cli(project: string, args: string[], input?: unknown, expectedError?: string) {
  const result = spawnSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
    "--project", project, "--json", ...args, ...(input === undefined ? [] : ["--stdin"]),
  ], {
    encoding: "utf8", windowsHide: true,
    input: input === undefined ? undefined : JSON.stringify(input),
  });
  if (expectedError) {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).error.code, expectedError);
    return;
  }
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout).data;
}

test("settings writes survive coalesced watches, inactive manager and restart; lanes and boards stay isolated", async t => {
  const root = mkdtempSync(join(tmpdir(), "taskboard-settings-"));
  t.after(() => { rmSync(root, { recursive: true, force: true }); assert.equal(existsSync(root), false); });
  const a = join(root, "a"), b = join(root, "b");
  mkdirSync(a); mkdirSync(b);
  cli(a, ["init"]); cli(b, ["init"]);
  const read = () => syncSettingsNotices(a, inheritedLimits);
  read();
  cli(a, ["settings"], { taskLimits: { executor: 2 } });
  cli(a, ["settings"], { taskLimits: { executor: 3 } });
  cli(a, ["settings"], { taskLimits: { executor: 1 }, manager: { model: "gpt-6.1-sol", effort: "high" }, reviewMode: "human", secret: "DO_NOT_INCLUDE" });
  const journal = read();
  assert.equal(journal.events.length, 3);
  const text = settingsContext(journal);
  assert.match(text, /Лимит задач в работе: 2 → 3/);
  assert.match(text, /Лимит задач в работе: 3 → 1/);
  assert.match(text, /manager: рассуждение: "medium" → "high"/);
  assert.match(text, /Режим ревью: "reviewer" → "human"/);
  assert.doesNotMatch(text, /DO_NOT_INCLUDE|secret/);
  cli(a, ["settings"], { taskLimits: { executor: 1 }, reviewMode: "human" });
  assert.deepEqual(read(), journal);
  assert.deepEqual(read(), journal);
  const defaults = { executor: 8, manager: 2, reviewer: 1 };
  const inherited = syncSettingsNotices(a, defaults);
  assert.equal(inherited.effective["Лимит менеджеров"], undefined);
  assert.equal(inherited.effective["Лимит задач в работе"], 1);
  assert.equal(syncSettingsNotices(b, defaults).events.length, 0);
  cli(a, ["settings"], { taskLimits: {}, manager: { model: "gpt-6.1-terra", effort: "high" } });
  const current = () => syncSettingsNotices(a, defaults);
  assert.equal(current().effective["Лимит задач в работе"], 8);
  assert.match(settingsContext(current()), /manager: модель: "gpt-6.1-sol" → "gpt-6.1-terra"/);
  const chat = settingsDelivery(a, "chat", current), work = settingsDelivery(a, "work", current);
  assert.match(chat.initial().text, /2 → 3/);
  const received: string[] = [];
  const send = async (text: string) => { received.push(text); };
  await Promise.all([chat.flush(send), chat.flush(send)]);
  assert.equal(received.length, 1);
  await work.flush(send);
  assert.equal(received.length, 2);
  await settingsDelivery(a, "chat", current).flush(send);
  assert.equal(received.length, 2);
  cli(a, ["settings"], { taskLimits: { executor: 0 } });
  await assert.rejects(chat.flush(async () => { throw new Error("No active turn."); }));
  const restarted = settingsDelivery(a, "chat", current);
  assert.match(restarted.initial().text, /Лимит задач в работе: 8 → без ограничений/);
  await restarted.flush(send);
  assert.match(received.at(-1)!, /следующем запуске/);
  await settingsDelivery(b, "chat", () => syncSettingsNotices(b, defaults)).flush(send);
  assert.equal(received.length, 3);
  // A new save during an outstanding send must follow its receipt, in order.
  cli(a, ["settings"], { taskLimits: { executor: 2 } });
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const one = restarted.flush(async text => { received.push(text); entered.resolve(); await gate.promise; });
  await entered.promise;
  cli(a, ["settings"], { taskLimits: { executor: 3 } });
  const two = restarted.flush(send);
  gate.resolve();
  await Promise.all([one, two]);
  assert.match(received.at(-2)!, /без ограничений → 2/);
  assert.match(received.at(-1)!, /2 → 3/);

  cli(a, ["settings"], { taskLimits: {} });
  const background = settingsDelivery(a, "background", () => readSettingsNotices(a));
  background.acknowledge(background.initial().sequence);
  const errors: unknown[] = [];
  const reconcile = reconcileSettingsDefaults(a, error => errors.push(error));
  reconcile(defaults);
  const changed = { ...defaults, executor: 5 };
  const before = received.length;
  t.mock.timers.enable({ apis: ["Date"] });
  await withLock(runtimeLocation(a).directory, async () => {
    assert.deepEqual(syncSettingsNotices(a, defaults), readSettingsNotices(a));
    reconcile(changed);
    await wait(550);
    reconcile(changed);
    await background.flush(send);
    assert.equal(received.length, before);
    assert.equal(readSettingsNotices(a).effective["Лимит задач в работе"], 8);
    assert.deepEqual(errors, []);
    t.mock.timers.tick(5000);
    reconcile(changed);
    reconcile(changed);
    assert.equal(errors.length, 1);
    assert.equal((errors[0] as { code: string }).code, "BOARD_BUSY");
  });
  reconcile(changed);
  await Promise.all([background.flush(send), background.flush(send)]);
  assert.equal(received.length, before + 1);
  assert.match(received.at(-1)!, /Лимит задач в работе: 8 → 5/);
  let readsAfterStop = 0;
  const stopped = settingsDelivery(a, "background", () => {
    readsAfterStop++;
    return readSettingsNotices(a);
  });
  const controller = new AbortController();
  const queued = stopped.flush(send, controller.signal);
  controller.abort();
  await assert.rejects(queued, { name: "AbortError" });
  assert.equal(readsAfterStop, 0);
  assert.equal(received.length, before + 1);
});

test("shared inherited limits retain a round trip through contention and restart without replaying a committed batch", async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-inherited-settings-"));
  t.after(() => {
    rmSync(project, { recursive: true, force: true });
    assert.equal(existsSync(project), false);
  });
  const location = locateBoard(project, true);
  initializeBoard(location, store => {
    store.index.settings.taskLimits = {};
    store.saveIndex();
  });
  const sharedLimits = { ...inheritedLimits, executor: 3 };
  const slots = createAgentSlots(true);
  slots.configure(sharedLimits);
  slots.remember(project);
  syncSettingsNotices(project, sharedLimits);
  const reconcile = reconcileSettingsDefaults(project, error => assert.fail(String(error)));
  await withLock(location.directory, async () => {
    slots.configure({ ...inheritedLimits, executor: 7 }, 1);
    reconcile(slots.inherited(project));
    slots.configure(sharedLimits, 2);
    reconcile(slots.inherited(project));
    assert.equal(readSettingsNotices(project).events.length, 0);
  });
  const pending = savedDefaults(runtimeEntries(project))?.pendingLimits;
  assert.deepEqual(pending?.map(change => change.limits.executor), [7, 3]);

  const restarted = createAgentSlots(true);
  restarted.remember(project);
  const defaults = restarted.inherited(project);
  assert.equal(defaults.executor, 3);
  const journal = syncSettingsNotices(project, defaults);
  const label = "Лимит задач в работе";
  assert.deepEqual(journal.events.map(event => [event.previous[label], event.changes[label]]), [[3, 7], [7, 3]]);
  assert.equal(savedDefaults(runtimeEntries(project))?.pendingLimits, undefined);

  // Model an interruption after the journal write and before clearing the runtime queue.
  runtimeTransaction(project, entries => {
    savedDefaults(entries)!.pendingLimits = pending;
  });
  assert.deepEqual(syncSettingsNotices(project, defaults), journal);
  assert.equal(savedDefaults(runtimeEntries(project))?.pendingLimits, undefined);
});

test("CLI journals pending inherited limits before setting or removing an explicit override", async t => {
  const project = mkdtempSync(join(tmpdir(), "taskboard-override-settings-"));
  t.after(() => {
    rmSync(project, { recursive: true, force: true });
    assert.equal(existsSync(project), false);
  });
  const location = locateBoard(project, true);
  initializeBoard(location, store => {
    store.index.settings.taskLimits = {};
    store.saveIndex();
  });
  const sharedLimits = { ...inheritedLimits, executor: 3 };
  const slots = createAgentSlots(true);
  slots.configure(sharedLimits);
  slots.remember(project);
  const initial = syncSettingsNotices(project, sharedLimits);
  const label = "Лимит задач в работе";
  const transitions = (journal: typeof initial) =>
    journal.events.map(event => [event.previous[label], event.changes[label]]);
  const reconcile = reconcileSettingsDefaults(project, error => assert.fail(String(error)));
  await withLock(location.directory, async () => {
    slots.configure({ ...inheritedLimits, executor: 7 }, 1);
    reconcile(slots.inherited(project));
    slots.configure(sharedLimits, 2);
    reconcile(slots.inherited(project));
  });
  assert.deepEqual(readSettingsNotices(project), initial);
  for (const invalid of ["4tail", "0x4"]) {
    cli(project, ["settings"], { taskLimits: { executor: invalid } }, "INVALID_INPUT");
    assert.deepEqual(readSettingsNotices(project), initial);
  }

  cli(project, ["settings"], { taskLimits: { executor: 4 } });
  const explicit = readSettingsNotices(project);
  assert.deepEqual(transitions(explicit), [[3, 7], [7, 3], [3, 4]]);
  assert.equal(explicit.effective[label], 4);
  assert.equal(savedDefaults(runtimeEntries(project))?.pendingLimits?.length, 2);

  // A new transition can arrive while the already acknowledged prefix still occupies the queue.
  slots.configure({ ...inheritedLimits, executor: 9 }, 3);
  cli(project, ["settings"], { taskLimits: {} });
  const restored = readSettingsNotices(project);
  assert.deepEqual(transitions(restored), [[3, 7], [7, 3], [3, 4], [4, 9]]);
  assert.equal(restored.effective[label], 9);
  assert.deepEqual(syncSettingsNotices(project, slots.inherited(project)), restored);
  assert.equal(savedDefaults(runtimeEntries(project))?.pendingLimits, undefined);
});

test("effective projection omits unknown fields, normalizes aliases and tracks all supported fields", () => {
  const settings = { archiveAfterDays: 90, integrationMode: "merge" as const, autoReview: true, password: "SECRET" };
  const initial = recordSettings(settings);
  const normalized = recordSettings({ ...settings, reviewMode: "reviewer", showCardPreviews: true }, initial);
  assert.equal(normalized.events.length, 0);
  const changed = recordSettings({ ...settings, name: "Board", archiveAfterDays: null, integrationMode: "squash",
    showCardPreviews: false, manager: null, executor: { model: "other", effort: "low" } }, normalized);
  assert.equal(Object.keys(changed.events[0].changes).length, 8);
  assert.doesNotMatch(settingsContext(changed), /SECRET|password/);
  assert.match(settingsContext(changed), /по умолчанию провайдера/);
});

test("new launches respect 2 → 3 → 1 and unlimited without stopping active executors", () => {
  const slots = createAgentSlots();
  slots.configure({ ...inheritedLimits, executor: 2 });
  const first = slots.acquire("a", "executor")!, second = slots.acquire("a", "executor")!;
  assert.equal(slots.acquire("a", "executor"), undefined);
  slots.configure({ ...inheritedLimits, executor: 3 });
  const third = slots.acquire("a", "executor")!;
  slots.configure({ ...inheritedLimits, executor: 1 });
  assert.equal(slots.acquire("a", "executor"), undefined);
  first(); second();
  assert.equal(slots.available("a", "executor"), 0);
  third();
  assert.equal(slots.available("a", "executor"), 1);
  assert.equal(slots.available("b", "executor"), 1);
  slots.configure({ ...inheritedLimits, executor: 0 });
  assert.equal(slots.available("a", "executor"), Infinity);
});
