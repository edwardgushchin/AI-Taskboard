import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { plannedDraft } from "../tests/fixtures/planned-draft.ts";
import { initializeBoard, locateBoard, onBoard } from "../src/cli/storage.ts";
import { createTask } from "../src/cli/tasks.ts";
import { planNewTask } from "../src/cli/expert-team.ts";
import { readWorklogBlocks } from "../src/cli/worklog-sqlite.ts";
import { electronCheck } from "./electron-check.mjs";

const { scratch } = await electronCheck(import.meta.url, "draft-latency", 180000);
const require = createRequire(import.meta.url);
const { app } = require("electron");
const baseline = process.argv.find(arg => arg.startsWith("--baseline="))?.slice("--baseline=".length);
if (baseline !== undefined) {
  assert.match(baseline, /^[a-f0-9]{40}$/);
  console.log("Baseline", baseline);
}
const settings = { model: "fixture-sol", effort: "high" };
const profile = join(scratch, "profile");
mkdirSync(profile);
app.setPath("userData", profile);
app.setPath("appData", join(scratch, "app-data"));
app.disableHardwareAcceleration();
symlinkSync(dirname(dirname(require.resolve("electron/package.json"))), join(scratch, "node_modules"),
  process.platform === "win32" ? "junction" : "dir");

const samples = new Map();
const now = () => Math.round(performance.now());
globalThis.measureDraft = async (project, key, write) => {
  const sample = samples.get(project);
  sample[key + "Start"] = now();
  await delay(5000);
  const result = await write();
  sample[key] = now();
  return result;
};

globalThis.draftProvider = async (_profile, project, run) => {
  const sample = samples.get(project);
  const threadId = randomUUID();
  const turnId = randomUUID();
  const counts = { inputTokens: 18, outputTokens: 2, totalTokens: 20, cachedInputTokens: 0, reasoningOutputTokens: 0 };
  return run({
    async request(method) {
      switch (method) {
        case "model/list":
          return { data: [{ model: settings.model, supportedReasoningEfforts: [], defaultReasoningEffort: settings.effort }] };
        case "thread/start":
          return { thread: { id: threadId, model: settings.model } };
        case "turn/start":
          return { turn: { id: turnId, status: "inProgress" } };
        default:
          throw Error(method);
      }
    },
    async receive(notify) {
      const send = (method, data) => notify({ method, params: { threadId, turnId, ...data } });
      send("item/completed", { item: { id: "probe", type: "commandExecution", status: "completed", exitCode: 0 } });
      send("thread/tokenUsage/updated", { tokenUsage: { last: counts, total: counts } });
      send("item/completed", { item: { id: "reply", type: "agentMessage", phase: "final_answer",
        text: JSON.stringify({ questions: "Which format?" }) } });
      sample.provider = now();
      await delay(5);
      const message = { method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } };
      notify(message);
      return message;
    },
    reportProgress(method) {
      if (method === "turn/completed") {
        sample.notification = now();
      }
    },
    setBudgetInterrupt() {},
    refreshTimeout() {},
  });
};
globalThis.draftSaved = project => {
  samples.get(project).chat = now();
};

function source(name) {
  const url = new URL("../src/desktop/" + name + ".ts", import.meta.url);
  const content = baseline
    ? execFileSync("git", ["show", baseline + ":src/desktop/" + name + ".ts"], {
      cwd: fileURLToPath(new URL("../", import.meta.url)), windowsHide: true, encoding: "utf8",
    })
    : readFileSync(url, "utf8");
  const raw = content.replaceAll("\r\n", "\n");
  console.log(name, "SHA256 utf8 LF", createHash("sha256").update(raw).digest("hex"));
  return raw.replaceAll("import.meta.url", JSON.stringify(url.href))
    .replace(/from "(\.\.?\/[^"\n]+)"/g, (_, path) => "from " + JSON.stringify(new URL(path, url).href));
}
function compile(name, code) {
  const path = join(scratch, name + ".mjs");
  writeFileSync(path, require("esbuild").transformSync(code, { loader: "ts", format: "esm" }).code);
  return path;
}

async function check() {
  console.log(process.platform, process.versions.electron);
  // Delay the final fact before dispatching it to the real Worklog worker.
  const worklog = source("board-worklog").replace("const write = backgroundWorklog({ project, staged });",
    `const write = staged?.turnId.endsWith(createHash("sha256").update("turn-finished").digest("hex"))
      ? globalThis.measureDraft(project, "worklog", () => backgroundWorklog({ project, staged }))
      : backgroundWorklog({ project, staged });`);
  const chat = source("codex-chat")
    .replace("boardWorklog, worklogReminder", "worklogReminder")
    .replace("withServer(profile, project, async ({ client,", "globalThis.draftProvider(profile, project, async ({ client,")
    .replace("tokens.save(tokens.finish(!completed), onTokenUsage)", 'globalThis.measureDraft(project, "usage", () => $&)')
    + '\nimport { boardWorklog } from "' + pathToFileURL(compile("worklog", worklog)).href + '";';
  const main = source("main")
    .replace(new URL("../src/desktop/codex-chat.ts", import.meta.url).href, pathToFileURL(compile("chat", chat)).href)
    .replace("      savedDiscussionRevision = result.data.revision;", "      globalThis.draftSaved(project);\n$&")
    .split("const shutdownForRestart =")[0];
  const api = require(compile("main", main + `
    export { runDraftDiscussion, stopProjectOperations };
    export const state = project => [
      agentSlots.entries(project).length,
      projectOperations.get(project)?.size ?? 0,
      typeof draftWrites === "undefined" ? 0 : draftWrites.size,
    ];`));
  await app.whenReady();
  const projects = Array.from({ length: 4 }, (_, i) => {
    const project = join(scratch, "board " + i);
    mkdirSync(project);
    initializeBoard(locateBoard(project, true), () => {});
    return project;
  });
  const rows = [];
  for (let cycle = 1; cycle <= 2; cycle++) {
    const jobs = projects.map((project, index) => {
      const id = onBoard(locateBoard(project), store => {
        const input = plannedDraft({ title: "Draft " + cycle, execution: settings });
        const task = createTask(store.allocateId(), input);
        planNewTask(store, task, input.expertTeam);
        store.create({ ...task, draftDiscussion: { phase: "queued" } });
        return task.id;
      });
      const row = { cycle, index };
      samples.set(project, row);
      rows.push(row);
      return { project, id, row };
    });
    await Promise.all(jobs.map(async ({ project, id, row }) => {
      const run = api.runDraftDiscussion(project, id, "queued");
      const other = await api.runDraftDiscussion(project, id, "queued");
      assert.equal(other.result.error.code, "CHAT_BUSY");
      const { result } = await run;
      row.release = now();
      assert.ok(result.ok, JSON.stringify(result.error));
      assert.deepEqual(api.state(project).slice(0, 2), [0, 0]);
    }));
    await api.stopProjectOperations([], new Error("exit"), cycle === 1 ? new Set(projects) : undefined);
    for (const { project, id, row } of jobs) {
      console.log(JSON.stringify(row));
      assert.deepEqual(api.state(project), [0, 0, 0]);
      assert.ok(row.provider <= row.notification && row.notification <= row.chat && row.chat <= row.release);
      assert.ok(row.worklog && row.usage);
      if (baseline) {
        assert.ok(row.chat >= Math.max(row.worklog, row.usage));
      } else {
        assert.ok(row.release < Math.min(row.worklog, row.usage));
      }
      const read = () => onBoard(locateBoard(project), store => store.card(id));
      const deadline = now() + 15000;
      let card = read();
      while (!card.tokenUsage?.reports.some(report => report.records.some(record => record.dailyTerminal)) && now() < deadline) {
        await delay(100);
        card = read();
      }
      assert.equal(card.history.filter(event => event.chat && event.actor === "agent").length, 1);
      assert.equal(readWorklogBlocks(join(project, ".tasks", "worklog"), { taskId: id }).length, 2);
      assert.equal(card.tokenUsage.reports.length, 1);
      assert.equal(card.tokenUsage.reports[0].records.length, 1);
      assert.equal(card.tokenUsage.reports[0].records[0].dailyTerminal, true);
      assert.equal(card.tokenUsage.reports[0].records[0].totalTokens, 20);
    }
    console.log("heapUsed", process.memoryUsage().heapUsed, "rss", process.memoryUsage().rss);
  }
  for (const key of ["chat", "release"]) {
    const times = rows.map(row => row[key] - row.provider).sort((a, b) => a - b);
    console.log(key, "p95", times[Math.ceil(times.length * .95) - 1], "max", times.at(-1));
  }
}
check().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
