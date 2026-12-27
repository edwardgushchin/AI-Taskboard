import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { boardAgentInstructions, boardWorklog } from "../src/desktop/board-agent-hooks.ts";
import { leadInstructions } from "../src/desktop/expert-tools.ts";
import { readProjectWorklog } from "../src/cli/worklog-migration.ts";

test("executor checks share local objects unless the repository must be independent", () => {
  const instructions = boardAgentInstructions("executor");
  assert.match(instructions, /git worktree add --detach <path> <commit>/);
  assert.match(instructions, /unique path .* per check/);
  assert.match(instructions, /independent clone/);
  assert.match(instructions, /success, failure or cancellation.*git worktree remove --force <path>/);
  assert.match(instructions, /git worktree list --porcelain/);
  assert.match(leadInstructions, /clean checkout.*git status --porcelain/);
  assert.doesNotMatch(leadInstructions, /ordinary clean clone/);
});

test("Worklog writes only complete authored blocks and recovers a staged turn after reopening", async t => {
  const project = mkdtempSync(join(tmpdir(), "ai-taskboard-worklog-"));
  t.after(() => rmSync(project, { recursive: true }));
  const board = join(project, ".tasks");
  mkdirSync(board);
  writeFileSync(join(board, "board.json"), JSON.stringify({ settings: { boardType: "manual" } }));
  const worklog = boardWorklog(project, "executor", "T-0042");
  const threadId = "executor";
  const start = (turnId: string) => ({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
  const finish = (turnId: string) => ({ method: "turn/completed", params: { threadId, turn: { id: turnId } } });

  worklog.observe(start("omitted"), threadId);
  assert.match(worklog.remind({ ok: true, data: null }).worklog ?? "", /worklog_record.*entries/);
  assert.equal(worklog.remind({ ok: true, data: null }).worklog, undefined);
  worklog.observe({ method: "item/completed", params: { threadId, turnId: "omitted", item: { type: "contextCompaction" } } }, threadId);
  assert.match(worklog.remind({ ok: true, data: null }).worklog ?? "", /worklog_record/);
  worklog.observe({ method: "item/completed", params: { threadId, turnId: "omitted", item: {
    type: "agentMessage", phase: "final_answer", text: "Проверил рабочую копию и обновил документацию.",
  } } }, threadId);
  worklog.observe(finish("omitted"), threadId);
  worklog.start(threadId, "omitted");
  assert.equal((await worklog.submit({ skip: "no_material_work" })).ok, false);
  worklog.start(threadId, "trivial");
  assert.deepEqual(await worklog.submit({ skip: "no_material_work" }), {
    ok: true, data: { recorded: false, staged: false, skipped: "no_material_work" },
  });
  worklog.finish();
  assert.equal(existsSync(join(board, "worklog")), false);

  const entry = {
    title: "Проверил сохранение результата", context: ["Карточка T-0042."],
    timeline: [{ time: "11:20", items: ["Сверил изменения.\nПовторил проверку."] }],
    changes: ["Исправил сохранение."], decisions: ["Использовал имеющийся API."],
    checks: ["Две проверки прошли."], next_steps: ["Готово к ревью."],
    artifacts: ["[Отчёт](<" + join(project, "reports", "итог проверки.txt") + ">)"],
  };
  const document = { language: "ru", entries: [entry, { ...entry, title: "Уточнил критерии новой задачи", timeline: [{ time: null, items: ["Изучил сценарий."] }], artifacts: [] }] };
  worklog.start(threadId, "written");
  assert.equal((await worklog.submit({ skip: "no_material_work" })).ok, true);
  worklog.observe({ method: "item/completed", params: { threadId, turnId: "written", item: {
    type: "fileChange", status: "completed",
  } } }, threadId);
  assert.match(worklog.remind({ ok: true, data: null }).worklog ?? "", /context, timeline, changes, decisions, checks and next_steps/);
  const skipAfterEdit = await worklog.submit({ skip: "no_material_work" });
  assert.equal(skipAfterEdit.ok, false);
  assert.match(skipAfterEdit.error?.message ?? "", /changed files/);
  assert.equal((await worklog.submit({ language: "ru", entries: [{ ...entry, checks: ["## Заголовок"] }] })).ok, false);
  const saved = await worklog.submit(document);
  assert.ok(saved.ok, JSON.stringify(saved));
  const { path, entry_ids, recorded, staged } = saved.data as { path: string; entry_ids: string[]; recorded: boolean; staged: boolean };
  assert.equal(recorded, true);
  assert.equal(staged, false);
  assert.equal(entry_ids.length, 2);
  assert.match(relative(project, path).replaceAll("\\", "/"), /^\.tasks\/worklog\/\d{4}-\d{2}\.sqlite$/);
  assert.deepEqual(await worklog.submit(document), saved);
  assert.equal((await worklog.submit({ ...document, entries: [{ ...entry, title: "Повтор с изменением" }] })).ok, false);
  worklog.finish();

  const blocks = readProjectWorklog(project);
  assert.deepEqual(blocks.map(block => block.id), entry_ids);
  const text = blocks.map(block => block.text).join("\n");
  assert.match(text, /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} — Проверил сохранение результата$/m);
  assert.match(text, /ai-taskboard-role:executor T-0042/);
  assert.match(text, /### Хронология\n\n- \x6011:20\x60\n  - Сверил изменения\.\n    Повторил проверку\./);
  assert.match(text, /### Проверки\n\n- Две проверки прошли\.\n- \[Отчёт\]\(<\.\.\/\.\.\/\.\.\/\.\.\/reports\/итог проверки\.txt>\)/);
  assert.match(text, /- \x60Время не зафиксировано\x60/);
  assert.doesNotMatch(text, /Проверил рабочую копию|Board turn|Повтор с изменением/);
  assert.match(text.trimEnd(), /<!-- codex-worklog-entry:[0-9a-f]{24} -->$/);

  const original = join(board, "worklog");
  const blockedProject = mkdtempSync(join(tmpdir(), "ai-taskboard-worklog-"));
  t.after(() => rmSync(blockedProject, { recursive: true }));
  const blocked = join(blockedProject, relative(project, original));
  mkdirSync(join(blockedProject, ".tasks"));
  writeFileSync(join(blockedProject, ".tasks", "board.json"), JSON.stringify({ settings: { boardType: "manual" } }));
  writeFileSync(blocked, "temporarily blocked");
  const pending = boardWorklog(blockedProject, "reviewer", "T-0042");
  pending.start(threadId, "pending");
  const blockedEntry = { ...entry, artifacts: [], checks: ["Проверил поведение.", "Authorization: Bearer syntheticSecretForTest"] };
  assert.equal((await pending.submit({ language: "ru", entries: [blockedEntry] })).ok, false);
  const stagedDir = join(blockedProject, ".tasks", "pending");
  assert.equal(readdirSync(stagedDir).filter(name => name.endsWith(".json")).length, 1);
  unlinkSync(blocked);
  const reopened = boardWorklog(blockedProject, "manager");
  reopened.start("manager", "post-restart");
  const recovered = readProjectWorklog(blockedProject, { taskId: "T-0042" });
  assert.equal(recovered.length, 1);
  const retried = recovered[0]!.text;
  assert.match(retried, /Проверил сохранение результата[\s\S]*turn:pending[\s\S]*ai-taskboard-role:reviewer T-0042/);
  assert.match(retried, /Bearer \[redacted\]/);
  assert.doesNotMatch(retried, /syntheticSecretForTest/);
  assert.equal(readdirSync(stagedDir).filter(name => name.endsWith(".json")).length, 0);
});


test("only a successful submission without an authored report produces a missing-report diagnostic", async t => {
  const project = mkdtempSync(join(tmpdir(), "ai-taskboard-worklog-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const events: string[] = [];
  const log = boardWorklog(project, "executor", "T-0042", false, item => {
    assert.equal(item.type, "mcpToolCall");
    assert.equal(item.phase, undefined);
    events.push(item.text);
  });
  log.start("session", "rejected");
  log.remind({ ok: false, error: { code: "STALE_SNAPSHOT", message: "Retry" } }, "submit");
  log.finish();
  assert.deepEqual(events, []);
  log.start("session", "accepted");
  assert.ok((await log.submit({ skip: "no_material_work" })).ok);
  const reminder = log.remind({ ok: true, data: { status: "review" } }, "submit");
  assert.match(reminder.worklog ?? "", /Keep missing Worklog tools and write failures out of the final reply unless asked/);
  log.finish();
  log.finish();
  assert.deepEqual(events, ["T-0042 session accepted WORKLOG_NO_SUBMISSION"]);
});

test("all board roles receive the same action boundaries on every instruction build", () => {
  for (const role of ["manager", "executor", "reviewer"] as const) {
    for (let turn = 0; turn < 2; turn++) {
      const instructions = boardAgentInstructions(role);
      assert.match(instructions, /no drag-and-drop or arbitrary manual status movement/);
      assert.match(instructions, /human review mode only the human requests acceptance/);
      assert.match(instructions, /persisted user acceptance request can continue automatically/);
      assert.match(instructions, /only tools actually supplied in this run/);
      assert.match(instructions, /send limitations or questions to the manager with message/);
      assert.match(instructions, /Confirm a transition only after a successful tool result/);
    }
  }
});

test("manual board instructions describe personal tasks without agent lifecycle actions", () => {
  const instructions = boardAgentInstructions("manager", "Personal tasks", { manual: true });
  assert.match(instructions, /Only the user moves personal tasks/);
  assert.doesNotMatch(instructions, /Managers create drafts|launch with task_start|delegate the smallest/);
});

test("expert planning instructions only accompany agent-board managers", () => {
  assert.match(boardAgentInstructions("manager"), /save the expert_plan for work and review/);
  for (const role of ["executor", "reviewer"] as const) {
    const instructions = boardAgentInstructions(role);
    assert.doesNotMatch(instructions, /save the expert_plan for work and review/);
    assert.match(instructions, /call expert_skill with that expert's ID/);
    assert.match(instructions, /Use team_inbox\/team_message for peer coordination/);
  }
  const manual = boardAgentInstructions("manager", "", { manual: true });
  assert.doesNotMatch(manual, /save the expert_plan for work and review/);
  assert.match(manual, /expert_context/);
});


test("board roles may mention skills while preserving supplied text and keeping Worklog internal", () => {
  const supplied = 'User asks: What is humanizer-ru? Quote: "Ponytail SKILL.md"';
  for (const role of ["manager", "executor", "reviewer"] as const) {
    for (const dialogue of [true, false]) {
      const instructions = boardAgentInstructions(role, supplied, { dialogue });
      assert.ok(instructions.startsWith(supplied));
      const rules = instructions.slice(supplied.length);
      assert.equal(rules.includes("Apply Ponytail before"), role === "manager");
      assert.doesNotMatch(rules, /Ponytail SKILL\.md|humanizer-ru|Codex Worklog|THIRD_PARTY_NOTICES/);
      assert.match(rules, /You may mention skills and methods used when relevant to the work/);
      assert.doesNotMatch(rules, /Apply built-in rules silently|Do not announce skill/i);
      assert.match(rules, /Answer direct questions about a specific skill or journal substantively/);
      assert.match(rules, /preserve user requests, quotations and saved history verbatim/);
      assert.match(rules, /Internally verify recorded:true and staged:false; retry the same payload/);
      assert.match(rules, /Do not announce successful journal writes or expose recorded\/staged fields/);
    }
  }
});

test("the bundled documentation guide has no separate ban on mentioning skills", () => {
  const guide = readFileSync(new URL("../src/desktop/agent-instructions/docs/SKILL.md", import.meta.url), "utf8");
  assert.doesNotMatch(guide, /do not announce skill/i);
});
