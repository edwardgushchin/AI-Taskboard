import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { plannedDraft } from "../tests/fixtures/planned-draft.ts";

export async function checkSettingsDelivery({ project, other, cli, start, exitWorker, wait, output, settingsBaseline }) {
  for (const board of [project, other]) {
    mkdirSync(board);
    cli(board, ["init"], { git: false });
    cli(board, ["settings"], { autoMode: false, reviewMode: "human", taskLimits: {} });
  }
  const card = cli(project, ["create"], plannedDraft({ title: "Card updates under load", workingDirectory: project }));
  const first = await start("settings-delivery");
  const ask = (command, args) => first.ask({ action: "settings:" + command, ...args });
  const status = () => ask("status");
  const startTurn = async (lane, target = first) => {
    await target.ask({ action: "settings:start", lane });
    await wait(async () => (await target.ask({ action: "settings:status" })).active.includes(lane), lane + " started");
  };
  const sequences = text => Array.from(text.matchAll(/Изменение (\d+):/g), match => Number(match[1]));
  const journal = () => JSON.parse(readFileSync(join(project, ".tasks", "board.json"), "utf8")).managerSettings;
  const pendingLimits = () => {
    const entries = JSON.parse(readFileSync(join(project, ".tasks", "runtime.json"), "utf8"));
    return entries.find(entry => entry.id === "task-defaults-v2")?.pendingLimits ?? [];
  };
  const latest = () => journal().events.at(-1).sequence;
  const deliveredTo = (state, lane) => state.received.filter(row => row.lane === lane).flatMap(row => sequences(row.text));
  const waitFor = (lane, sequence) => wait(async () => deliveredTo(await status(), lane).includes(sequence), "settings " + sequence + " to " + lane);
  const { electron, chrome, node, sqlite } = await first.ask({ action: "versions" });
  const report = { fixture: settingsBaseline ? "baseline" : "fixed", versions: { electron, chrome, node, sqlite } };
  await first.ask({ action: "newWindow" });
  assert.equal((await first.ask({ action: "frames" })).length, 2);
  assert.deepEqual((await status()).windows, [
    { visible: false, focused: false },
    { visible: false, focused: false },
  ]);
  const baselineListeners = (await status()).listeners;
  await startTurn("chat");
  await wait(async () => (await status()).syncs > 0, "initial notice sync");
  await delay(750);
  const before = await status();
  for (let index = 1; index <= 3; index++) {
    const title = "Updated card " + index;
    await ask("arm");
    cli(project, ["update", card.id], { title });
    await wait(async () => (await status()).holds === before.holds + index, "contention after card update " + index);
    await wait(async () => !(await status()).locked, "release after card update " + index);
  }
  const after = await status();
  report.cardUpdates = {
    updates: after.holds - before.holds,
    lockAttempts: after.attempts - before.attempts,
    warnings: after.warnings.slice(before.warnings.length),
    sent: after.received.length - before.received.length,
  };
  console.log(JSON.stringify(report.cardUpdates));
  assert.equal(report.cardUpdates.updates, 3);
  assert.equal(report.cardUpdates.sent, 0);
  assert.equal(report.cardUpdates.lockAttempts, settingsBaseline ? 15 : 0);
  assert.equal(report.cardUpdates.warnings.length, settingsBaseline ? 3 : 0);
  assert.ok(report.cardUpdates.warnings.every(text => text.includes("Another command is working on this board.")));

  if (!settingsBaseline) {
    await startTurn("work");
    const unchanged = latest();
    cli(other, ["settings"], { name: "Another board updated" });
    assert.equal(latest(), unchanged);
    const limit = "Лимит задач в работе";
    assert.equal(journal().effective[limit], 3);
    const holdMs = 2600;
    await ask("pauseReconciliation");
    const saves = await ask("limits", { executors: [7, 3], holdMs });
    assert.deepEqual(saves.map(({ reply, locked }) => [reply.ok, reply.data?.executor, locked]), [
      [true, 7, true],
      [true, 3, true],
    ]);
    await delay(600);
    assert.equal((await status()).locked, true);
    assert.equal(latest(), unchanged);
    const busy = await status();
    for (const lane of ["chat", "work"]) assert.deepEqual(deliveredTo(busy, lane), []);
    await wait(async () => !(await status()).locked, "board lock released before explicit CLI settings");
    const released = await status();
    assert.equal(released.reconciliationPaused, true);
    assert.ok(released.skippedReconciliations > 0);
    assert.equal(latest(), unchanged);
    for (const lane of ["chat", "work"]) assert.deepEqual(deliveredTo(released, lane), []);
    const queued = pendingLimits().map(change => [change.previous.executor, change.limits.executor]);
    assert.deepEqual(queued, [[3, 7], [7, 3]]);
    const configured = cli(project, ["settings"], { taskLimits: { executor: 4 } });
    assert.equal(configured.taskLimits.executor, 4);
    const transitions = journal().events
      .filter(event => event.sequence > unchanged)
      .map(event => [event.previous[limit], event.changes[limit]]);
    console.log(JSON.stringify({
      acceptedUnderLock: saves.map(({ reply }) => reply.data.executor),
      lockReleasedBeforeCli: !released.locked,
      reconciliationPaused: released.reconciliationPaused,
      skippedReconciliations: released.skippedReconciliations,
      queuedBeforeCli: queued,
      deliveredBeforeCli: released.received.length - before.received.length,
      explicitCli: configured.taskLimits.executor,
      journalAfterCli: transitions,
    }));
    assert.deepEqual(transitions, [[3, 7], [7, 3], [3, 4]]);
    await ask("resumeReconciliation");
    const inheritedSequences = [unchanged + 1, unchanged + 2, unchanged + 3];
    await waitFor("chat", unchanged + 3);
    await waitFor("work", unchanged + 3);
    await wait(() => pendingLimits().length === 0, "published runtime queue cleared");
    const inherited = await status();
    report.inherited = {
      value: journal().effective[limit],
      holdMs,
      acceptedUnderLock: saves.map(({ reply }) => reply.data.executor),
      skippedReconciliations: released.skippedReconciliations,
      queuedBeforeCli: queued,
      explicitCli: configured.taskLimits.executor,
      lockAttempts: inherited.attempts - after.attempts,
      transitions,
      chat: deliveredTo(inherited, "chat"),
      work: deliveredTo(inherited, "work"),
    };
    assert.equal(report.inherited.value, 4);
    assert.ok(report.inherited.lockAttempts >= 2);
    assert.deepEqual(report.inherited.chat, inheritedSequences);
    assert.deepEqual(report.inherited.work, inheritedSequences);
    for (const lane of ["chat", "work"]) {
      const context = inherited.received.filter(row => row.lane === lane).map(row => row.text).join("\n");
      assert.match(context, /Лимит задач в работе: 3 → 7[\s\S]*Лимит задач в работе: 7 → 3[\s\S]*Лимит задач в работе: 3 → 4/);
    }

    for (const executor of [5, 4]) cli(project, ["settings"], { taskLimits: { executor } });
    await waitFor("chat", unchanged + 5);
    await waitFor("work", unchanged + 5);
    const rapid = await status();
    const ordered = [...inheritedSequences, unchanged + 4, unchanged + 5];
    for (const lane of ["chat", "work"]) assert.deepEqual(deliveredTo(rapid, lane), ordered);
    report.orderedSequences = ordered;

    await ask("rejectChatDelivery");
    cli(project, ["settings"], { showCardPreviews: false });
    await wait(async () => (await status()).warnings.some(text => text.includes("Isolated settings steer failure")), "diagnostic for rejected delivery");
    await ask("stop", { lane: "chat" });
    await ask("stop", { lane: "work" });
    await wait(async () => (await status()).active.length === 0 && (await status()).requests === 0, "both turns released");
    const stopped = await status();
    cli(project, ["settings"], { showCardPreviews: true });
    await delay(1300);
    const idle = await status();
    assert.equal(idle.received.length, stopped.received.length);
    assert.equal(idle.attempts, stopped.attempts);
    assert.equal(idle.listeners, baselineListeners);
    report.stopped = {
      activeTurns: idle.active.length,
      requests: idle.requests,
      listeners: idle.listeners,
      settingsCallsAfterStop: idle.received.length - stopped.received.length,
    };
    await exitWorker(first);
    const restarted = await start("settings-delivery");
    await startTurn("chat", restarted);
    const active = await restarted.ask({ action: "settings:status" });
    assert.deepEqual(sequences(active.initial.chat), [unchanged + 6, unchanged + 7]);
    assert.equal(active.received.length, 0);
    await restarted.ask({ action: "settings:stop", lane: "chat" });
    await wait(async () => (await restarted.ask({ action: "settings:status" })).requests === 0, "restarted turn released");
    const firstRestart = await restarted.ask({ action: "settings:status" });
    cli(project, ["settings"], { taskLimits: { executor: 6 } });
    await delay(1300);
    const afterRestartStop = await restarted.ask({ action: "settings:status" });
    assert.equal(afterRestartStop.received.length, firstRestart.received.length);
    assert.equal(afterRestartStop.attempts, firstRestart.attempts);
    report.restart = {
      initialSequences: sequences(active.initial.chat),
      duplicatedSteers: active.received.length,
      settingsCallsAfterStop: afterRestartStop.received.length - firstRestart.received.length,
    };
    report.diagnostic = stopped.warnings.find(text => text.includes("Isolated settings steer failure"));
    await exitWorker(restarted);
  } else {
    await ask("stop", { lane: "chat" });
    await exitWorker(first);
  }
  report.sourceHashes = Object.fromEntries([
    "../src/desktop/main.ts", "../src/desktop/settings-notices.ts", "../src/desktop/agent-limits.ts",
    "../src/desktop/board-runtime.ts", "../src/cli/main.ts",
    "../src/cli/settings-notices.ts", "../src/cli/manual-board.ts", "./check-shared-runtime.mjs", "./settings-delivery-check.mjs",
  ].map(path => [path.replace(/^\.\.\//, "").replace(/^\.\//, "scripts/"),
    createHash("sha256").update(readFileSync(new URL(path, import.meta.url))).digest("hex")]));
  if (output) {
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, report.fixture + "-settings-delivery.json"), JSON.stringify(report, null, 2) + "\n");
  }
  console.log(JSON.stringify(report, null, 2));
}

export function settingsDeliveryFixture(project) {
  const warning = console.warn;
  const exec = DatabaseSync.prototype.exec;
  const received = [];
  const warnings = [];
  const initial = {};
  const active = new Map();
  const requests = new Map();
  let attempts = 0;
  let syncs = 0;
  let holds = 0;
  let locked = false;
  let armed = false;
  let rejectChatDelivery = false;
  let reconciliationGateInstalled = false;
  let reconciliationPaused = false;
  let skippedReconciliations = 0;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN IMMEDIATE" && /desktop[\\/]settings-notices\.ts/.test(new Error().stack)) attempts++;
    return exec.call(this, sql);
  };
  console.warn = (...args) => {
    if (/^(Settings delivery deferred until next run\.|Could not (?:synchronize|deliver) manager settings\.)/.test(String(args[0]))) {
      warnings.push(args.map(String).join(" "));
    }
    warning(...args);
  };
  function hold(ms) {
    const lock = new DatabaseSync(join(project, ".tasks", ".lock.sqlite"));
    try {
      // Wait for incidental short-lived writers before taking the fixture's lock.
      lock.exec("PRAGMA busy_timeout=1000");
      lock.exec("BEGIN IMMEDIATE");
    } catch (error) {
      lock.close();
      throw error;
    }
    locked = true;
    holds++;
    setTimeout(() => {
      lock.close();
      locked = false;
    }, ms).unref();
  }
  globalThis.runtimeCheckNoticeSynced = () => {
    syncs++;
    if (!armed) return;
    armed = false;
    hold(650);
  };
  globalThis.runtimeCheckReconciliationAllowed = () => {
    if (reconciliationPaused) skippedReconciliations++;
    return !reconciliationPaused;
  };
  return {
    instrument(source) {
      const anchor = /if \(result\.data\.changed\) \{\r?\n        broadcastBoardChat\(project,/;
      assert.match(source, anchor, "settings fixture must observe successful notice sync");
      const windowOptions = "new BrowserWindow({";
      assert.ok(source.includes(windowOptions), "settings fixture must hide the desktop windows");
      const background = /watch\.syncSettingsDefaults\(cachedTaskLimits\(entries\).*\);/;
      reconciliationGateInstalled = background.test(source);
      return source
        .replace(anchor, match => "globalThis.runtimeCheckNoticeSynced();\n      " + match)
        .replace(background, match => `if (globalThis.runtimeCheckReconciliationAllowed()) { ${match} }`)
        .replaceAll(windowOptions, windowOptions + "\n    show: false,")
        .replace(/\bstate\.window\.(?:show|focus)\(\);/g, "");
    },
    async reply(board, instructions, hooks) {
      assert.equal(board, project);
      const lane = hooks.goal || hooks.resumeGoal ? "work" : "chat";
      assert.ok(!active.has(lane), "duplicate active turn");
      const finished = Promise.withResolvers();
      const id = lane === "chat" ? "20000000-0000-0000-0000-000000000010" : "20000000-0000-0000-0000-000000000020";
      if (!hooks.id) hooks.save(id);
      initial[lane] = instructions;
      hooks.onControl({
        async steer(text) {
          if (rejectChatDelivery && lane === "chat") {
            throw Error("Isolated settings steer failure");
          }
          received.push({ lane, text });
        },
        async interrupt() { finished.resolve(); },
      });
      hooks.onMessage(hooks.messageId);
      if (lane === "work") {
        hooks.onGoal({ objective: hooks.goal ?? "Settings test goal", status: "active" });
        hooks.onGoalSet();
      }
      active.set(lane, finished);
      await finished.promise;
      active.delete(lane);
      return { text: "", interrupted: true };
    },
    async command(command, qa, BrowserWindow) {
      const { action, lane } = command;
      const windows = BrowserWindow.getAllWindows();
      if (action === "settings:status") {
        return { attempts, syncs, holds, locked, received, warnings, initial, active: [...active.keys()],
          reconciliationPaused, skippedReconciliations,
          requests: requests.size, listeners: qa.subscriptions.get(project)?.listeners.size ?? 0,
          windows: windows.map(win => ({ visible: win.isVisible(), focused: win.isFocused() })) };
      }
      if (action === "settings:arm") {
        armed = true;
        return true;
      }
      if (action === "settings:pauseReconciliation" || action === "settings:resumeReconciliation") {
        assert.ok(reconciliationGateInstalled, "settings fixture must gate the background reconciliation call");
        reconciliationPaused = action === "settings:pauseReconciliation";
        return true;
      }
      if (action === "settings:limits") {
        hold(command.holdMs);
        const saves = [];
        for (const executor of command.executors) {
          const reply = await windows[1].webContents.executeJavaScript("window.taskboard.taskLimits(" +
            JSON.stringify({ executor, reviewer: 2 }) + ")");
          saves.push({ reply, locked });
        }
        return saves;
      }
      if (action === "settings:start") {
        const win = windows[lane === "work" ? 1 : 0];
        const request = win.webContents.executeJavaScript(
          `window.taskboard.boardRequest("Settings test", [], undefined, ${lane === "work"})`);
        requests.set(lane, request);
        const release = () => requests.delete(lane);
        void request.then(release, release);
        return true;
      }
      if (action === "settings:rejectChatDelivery") {
        rejectChatDelivery = true;
        return true;
      }
      if (lane === "chat") {
        assert.equal((await windows[0].webContents.executeJavaScript("window.taskboard.stopOrchestrator()")).ok, true);
      } else {
        active.get(lane).resolve();
      }
      await requests.get(lane);
      return true;
    },
  };
}
