import { randomUUID } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { directory, exists, removeFile } from "../cli/storage.ts";
import { callCli, cliFailure } from "./cli.ts";
import { skillEvidence } from "./skill-evidence.ts";
import { runActivity } from "./run-activity.ts";
import { stageRunJournal } from "./stage-run-history.ts";
import { CodexRpcRejection, type AgentControl, type RpcMessage } from "./codex-rpc.ts";
import type { claimTeamMailNotification, updateExpertStage } from "../cli/expert-team.ts";
import type { Expert, expertSkill } from "../cli/experts.ts";
import { codexThreadPattern, taskIdPattern, TaskboardError } from "../cli/model.ts";
import type { ExpertPhase, RunActivity } from "../cli/model.ts";

const s = { type: "string", minLength: 1 };
const list = { type: "array", items: s };
const task = { id: s };
const skillChecks = {
  type: "object",
  additionalProperties: {
    type: "object",
    additionalProperties: false,
    properties: {
      command: s,
      timeoutSeconds: {
        type: "integer",
        enum: [600],
        description: "Work command only. Default 120 seconds. For known long checks include timeoutReason.",
      },
      timeoutReason: { type: "string", minLength: 1, maxLength: 1000 },
      documentPolicy: { type: "string", enum: ["new", "full"] },
      tool: s,
      server: s,
      arguments: { type: "object", additionalProperties: { type: ["string", "number", "boolean", "null"] } },
    },
  },
};
export const expertActions = {
  expert_list: { description: "Find board-owned expert IDs, names, groups and availability. Start with a profession or domain query. Read candidate instructions and skill lists with expert_context.",
    properties: { query: { type: "string" } }, required: [] },
  expert_context: { description: "Apply 1–6 distinct expert IDs per call for your current phase. For a larger team, load only the specialists needed in each phase. Returns their system instructions and recommended skills. installedSkills lists local IDs usable with any profile. Set includeLibrary for all bundled IDs. Keep your existing manager/executor/reviewer authority. Load relevant skills explicitly; reconsider the selection when the phase changes.",
    properties: { ids: { ...list, minItems: 1, maxItems: 6, uniqueItems: true }, includeLibrary: { type: "boolean" } }, required: ["ids"] },
  expert_skill: { description: "Read a recommended, installed or bundled skill by ID with the current expert. Use returned absolute paths. This does not install provider plugins, dependencies or grant tool access.",
    properties: { expertId: s, skillId: s }, required: ["expertId", "skillId"] },
  expert_plan: { description: "Assign a lead, lead skills and stages, with a rationale for the team. Dependencies reference stable stage keys. For Cargo checks outside the working directory root, specify --manifest-path relative to that root. For work stages submitted for review, artifactOutputs maps exact output names to png or text so submission requires and saves those files.",
    properties: { ...task, revision: { type: "integer", minimum: 1 }, phase: { type: "string", enum: ["work", "review"] },
      reason: { ...s, maxLength: 2000 }, skills: list, skillChecks,
      lead: { type: ["string", "null"] }, replace: { type: "boolean" }, stages: { type: "array", maxItems: 32, items: {
      type: "object", properties: { key: s, expertId: s, title: s, description: { type: "string" },
        criteria: { ...list, minItems: 1 }, inputs: list, outputs: { ...list, minItems: 1 }, dependsOn: list,
        artifactOutputs: { type: "object", description: "On a work stage of a task submitted for review, map an exact string from this stage's outputs array to png or text. Example: outputs contains desktop, artifactOutputs is {\"desktop\":\"png\"}.",
          additionalProperties: { type: "string", enum: ["png", "text"] } }, skills: list, skillChecks },
      required: ["key", "expertId", "title", "criteria", "outputs"], additionalProperties: false } } }, required: ["id", "revision", "reason", "stages"] },
  expert_stage: { description: "Start, block, or finish an assigned stage. Returns the specialist package and prerequisite results. Once the provider confirms a delegated agent, repeat running with its ID to bind its live activity. For done, provide each exact output and the same agent ID. For artifactOutputs, give the path of the individual file relative to the worktree.",
    properties: { ...task, phase: { type: "string", enum: ["work", "review"] }, targetHead: { type: ["string", "null"] },
      revision: { type: "integer", minimum: 1 }, key: s, state: { type: "string", enum: ["running", "blocked", "done"] },
      materialsRef: { ...s, description: "Echo the last full running response's materialsRef when binding or finishing to receive only state and run. Omit if you no longer have the materials." },
      result: s, outputs: { type: "object", additionalProperties: s }, agentId: s, fallback: s },
    required: ["id", "revision", "key", "state"] },
  expert_verify_skills: { description: "Verify the current lead's assigned skill actions from its successful Codex tool or command events before submitting or approving. Read the current revision and, for review, targetHead.",
    properties: { ...task, revision: { type: "integer", minimum: 1 }, targetHead: { type: ["string", "null"] } },
    required: ["id", "revision"] },
  team_inbox: { description: "Read the task team's stage status, results and addressed mail. Use afterSequence to avoid rereading mail.",
    properties: { ...task, afterSequence: { type: "integer", minimum: 0 },
      fullPlan: { type: "boolean", description: "Include the full review plan even if already supplied to the reviewer." } }, required: ["id"] },
  team_findings: { description: "Search verified findings across cards with keywords, or record a confirmed finding from the current card. Include the exact environment and the check or evidence that confirmed the cause. Use id when publishing as manager.",
    properties: { ...task, query: { type: "string", maxLength: 300 }, finding: { type: "object",
      properties: { symptom: s, environment: s, cause: s, verification: s },
      required: ["symptom", "environment", "cause", "verification"], additionalProperties: false } }, required: [] },
  team_message: { description: "Send persistent mail up to 4000 characters to a stage like work:verify, a legacy stage card, manager, owner, or team. Summarize the relevant part and reference large documents by path, revision or artifact instead of pasting them. Use stage for the lead's own phase, question for an answer and replyTo to keep the conversation.",
    properties: {
      ...task, to: s, stage: s, text: { ...s, maxLength: 4000 },
      kind: { type: "string", enum: ["update", "question", "decision"] },
      replyTo: { type: "integer", minimum: 1 },
      reviewClarification: {
        type: "object", required: ["submitted", "targetHead"], additionalProperties: false,
        properties: { submitted: { type: ["string", "null"] }, targetHead: { type: ["string", "null"] } },
        description: "Manager only. Clarify existing criteria in text. Use to reviewer, kind decision, replyTo reviewStop.sequence and the current review commit IDs (null if absent).",
      },
      reviewEvidence: {
        type: "object", properties: { submitted: s, targetHead: s }, required: ["submitted", "targetHead"],
        additionalProperties: false,
        description: "Manager only. For an independent run, reply to the review note sequence with both verified commit IDs, to reviewer, kind update and the actual results in text.",
      },
      targetHead: { type: "string", description: "Manager only. To hand off TARGET_CHANGED, send to reviewer with replyTo set to the integration question sequence and targetHead from a fresh task_review." },
      revision: { type: "integer", minimum: 1 },
      resolution: { type: "string", enum: ["delegated", "withdraw", "reopen"],
        description: "Manager only. Use decision, current revision, replyTo and the task ID as to. For a deferred question review use reopen without basis to ask the owner. Never override a required owner choice." },
      basis: { type: "string", description: "Exact active delegation rule for this question or unchanged criterion text for 'Relax criterion N?'." },
      ownerAnswerSequence: { type: "integer", minimum: 1, description: "Manager only. When relaying a real owner answer from the task Dialogue, pass the saved owner chat sequence, set replyTo to the quoted team question and to its original sender. For an unquoted reply also provide ownerConfirmationSequence." },
      ownerConfirmationSequence: { type: "integer", minimum: 1, description: "Manager only. For a saved unquoted answer, cite the later owner Dialogue message exactly 'Link answer #21 to question #17' or 'Ответ #21 на вопрос #17' with the actual numbers. Use kind decision." },
      technical: { type: "boolean", description: "Executor only. Mark a routine implementation or testing question to owner eligible for explicit project delegation. Never for personal decisions, permissions, review, scope or acceptance changes." },
      expertPlanQuestion: { type: "boolean", description: "Set true only for a draft agent's question to the manager about the card's pending expert plan reassessment." },
    },
    required: ["id", "to", "text"] },
};
export const expertCommands: Record<string, string> = { expert_list: "experts", expert_context: "expert-context", expert_skill: "expert-skill",
  expert_plan: "expert-plan", expert_stage: "expert-stage", team_inbox: "expert-inbox", team_message: "expert-message", team_findings: "findings" };
export const executorExpertTools = Object.entries(expertActions).filter(([name]) => name !== "expert_plan").map(([name, action]) => {
  const properties: Record<string, unknown> = { ...action.properties };
  for (const key of ["id", "phase", "targetHead"]) delete properties[key];
  return { name, description: action.description, inputSchema: { type: "object", properties,
    required: action.required.filter(name => name !== "id"), additionalProperties: false } };
});

type MailReader = { parentId: string; historyLength?: number; stamp?: string; wake: () => void };
const mailBoards = new Map<string, { readers: Set<MailReader>; timer: NodeJS.Timeout }>();

async function mailStamp(project: string, id: string) {
  const path = join(project, ".tasks", "tasks", id + ".json");
  const file = await stat(path, { bigint: true }).catch(() => undefined);
  return file && [file.ino, file.mtimeNs, file.size].join(":");
}

function watchMailBoard(project: string) {
  const readers = new Set<MailReader>();
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      const parents = Map.groupBy(readers, reader => reader.parentId);
      await Promise.all(Array.from(parents, async ([id, group]) => {
        const stamp = await mailStamp(project, id);
        if (!stamp) return;
        for (const reader of group) {
          if (reader.parentId === id && reader.stamp !== stamp) {
            reader.wake();
          }
        }
      }));
    } finally {
      checking = false;
    }
  }, 2000).unref();
  const board = { readers, timer };
  mailBoards.set(project, board);
  return board;
}

export function notifyTeamMail(project: string, tasks: readonly { id: string; historyLength?: number }[]) {
  const readers = mailBoards.get(project)?.readers;
  if (!readers) return;
  for (const reader of readers) {
    const length = tasks.find(task => task.id === reader.parentId)?.historyLength;
    if (length !== undefined && length !== reader.historyLength) {
      reader.historyLength = length;
      reader.wake();
    }
  }
}

export function watchTeamMail(project: string, taskId: string, control: AgentControl, actor: "agent" | "reviewer", afterSequence = 0) {
  if (!taskIdPattern.test(taskId)) throw new TaskboardError("INVALID_INPUT", "Invalid team mail task ID.");
  const board = mailBoards.get(project) ?? watchMailBoard(project);
  const results = join(project, ".tasks", "team-mail-results");
  const prefix = taskId + "." + actor + ".";
  const reader: MailReader = { parentId: taskId, wake };
  let reading: Promise<void> | undefined;
  let dirty = false;
  let stopped = false;
  let retry: NodeJS.Timeout | undefined;

  function wake() {
    if (stopped) return;
    dirty = true;
    if (!reading && !retry) reading = check();
  }

  async function saveResult(token: string, outcome: "confirmed" | "retry", path?: string) {
    const result = await callCli(project, ["expert-notify-result", taskId], { actor, token, outcome });
    if (!result.ok) throw new Error(result.error.message);
    if (path) removeFile(path);
  }

  async function check() {
    dirty = false;
    try {
      // Replay settled RPCs before reserving more mail, even after a turn or process restart.
      if (exists(results)) {
        directory(results);
        for (const name of readdirSync(results)) {
          if (!name.startsWith(prefix)) continue;
          const match = /^([a-f0-9-]{36})[.](confirmed|retry)$/.exec(name.slice(prefix.length));
          if (match) {
            await saveResult(match[1], match[2] === "confirmed" ? "confirmed" : "retry", join(results, name));
          }
        }
      }
      if (stopped) return;
      // Sample before claiming so a concurrent write remains visible to recovery.
      reader.stamp = await mailStamp(project, reader.parentId);
      if (stopped) return;
      const claim = await callCli<ReturnType<typeof claimTeamMailNotification>>(project, ["expert-notify", taskId],
        { actor, afterSequence, includeMailbox: true, reserve: true });
      if (!claim.ok) throw new Error(claim.error.message);
      const { parentId, historyLength, sequence, token, busy } = claim.data;
      if (busy) {
        scheduleRetry();
        return;
      }
      reader.historyLength = historyLength;
      if (!stopped && parentId && parentId !== reader.parentId && taskIdPattern.test(parentId)) {
        reader.parentId = parentId;
        dirty = true; // Cover mail written before we learned the legacy child's parent.
      }
      if (sequence !== null && token) {
        let confirmed = false;
        if (!stopped) {
          try {
            await control.steer("AI Taskboard: new addressed team mail through sequence " + sequence +
              ". Read team_inbox and coordinate with the sender. Owner questions need a human answer.", []);
            confirmed = true;
          } catch (error) {
            const cause = error instanceof CodexRpcRejection ? "RPC rejected" : "delivery outcome unknown";
            console.error("Team mail turn/steer " + cause, { taskId, actor, sequence });
          }
        }
        const outcome = confirmed ? "confirmed" : "retry";
        // Exclusive creation publishes the entire result in the filename, without mail content.
        let marker: string | undefined;
        try {
          directory(results, true);
          const file = join(results, prefix + token + "." + outcome);
          writeFileSync(file, "", { flag: "wx" });
          marker = file;
        } catch (error) {
          console.error("Could not stage team mail result", { taskId, actor, sequence }, error);
        }
        await saveResult(token, outcome, marker);
        if (!confirmed) scheduleRetry();
      }
    } catch (error) {
      console.error("Team mail notification state error", { taskId, actor }, error);
      scheduleRetry();
    } finally {
      reading = undefined;
      if (dirty) wake();
    }
  }

  function scheduleRetry() {
    if (stopped) return;
    retry = setTimeout(() => {
      retry = undefined;
      wake();
    }, 5000).unref();
  }

  board.readers.add(reader);
  wake();
  return () => {
    stopped = true;
    clearTimeout(retry);
    if (board.readers.delete(reader) && !board.readers.size) {
      clearInterval(board.timer);
      mailBoards.delete(project);
    }
    return reading;
  };
}

export async function leadSkillInstructions(project: string, taskId: string, expert: Expert, plan: ExpertPhase | undefined,
  actor: "agent" | "reviewer") {
  const skillIds = plan?.skills ?? [];
  if (!skillIds.length && !expert.skills.some(skill => skill.id === "workflow")) return [];
  const reply = await callCli<ReturnType<typeof expertSkill>[]>(project, ["expert-skills", taskId],
    { expertId: expert.id, skillIds, actor }, { retryBusy: false });
  if (!reply.ok) {
    throw new TaskboardError(reply.error.code, reply.error.message, reply.error.details);
  }
  return reply.data.map(skill => "Loaded board skill " + skill.skillId + " (" + skill.directory + ")\n" + skill.content);
}

export const expertInstructions = "Board experts are internal instruction packages, never Codex/Claude plugins. Apply these instructions when the corresponding expert/team tools are provided. " +
  "Before working or reviewing as an assigned expert, match the main action in the brief to recommended skills or any installed or bundled skill from expert_context. Choose the most specific match for the requested result, such as writing new copy or editing a supplied draft. Load another skill only when it is needed for a distinct part of the brief. For each selected skill whose instructions you have not received, call expert_skill with that expert's ID and the exact skill ID before doing the work. Follow the returned procedure. " +
  "The plan defines the actions that count toward phase completion. Consult additional relevant procedures when needed, including on older plans, and tell the manager if an assigned action no longer fits. If no specialized procedure applies, use the general workflow. " +
  "Each specialization is one shared package, with no expert-specific model or permanent agent identity. " +
  "Use team_inbox/team_message for peer coordination and questions to manager or owner. A question to owner needs a human answer; do not invent it. " +
  "Use team_findings to reuse confirmed diagnoses across cards. Check the stated environment before applying a finding to a new task. " +
  "Do not globally install skills or enable provider plugins. Read only the skills relevant to this phase and use their returned board paths.";

export const managerExpertDiscovery = "As manager, before planning a sprint or doing domain work, use expert_list to choose the necessary specializations yourself, then expert_context " +
  "(for example business-analyst and product-owner) and expert_skill for the relevant methods. Load at most six distinct IDs per expert_context call. Choose the roles needed now and load later roles when their phase begins; " +
  "they never change your process authority or tool permissions.";

export const managerExpertPlanning = "Before launching or queuing work, save the expert_plan for work and review on the same card. " +
  "Use one responsible specialization for a simple phase, with stages only where another distinct deliverable or expertise is needed. " +
  "Run ready cards in parallel when their worktrees, write scopes and exclusive resources allow it. Use card dependencies for required results and queue holds for temporary resource contention. Run the final integration check after its prerequisites. " +
  "The responsible agent completes stages of its own specialization directly. Expect a native subagent for a different specialization when the provider supports it. " +
  "Read the updated card revision after each plan change. Give each stage explicit inputs, outputs, criteria and dependencies. " +
  "When a brief depends on external facts, make collection of primary excerpts an output of the research stage and an input to the stage that interprets them. Require a compact set of claims that can be checked against the saved evidence from the first submission. " +
  "Assign a skill explicitly in skills only with a concrete action in skillChecks for its ID. Choose the exact command or tool with any required arguments from the skill's actual procedure. The general workflow is already delivered by default. " +
  "For independent review (reviewer or reviewer-human), this applies to both the lead and every review stage. Use task_review_diff when the submission has a Git diff or task_review_artifact when it has the applicable saved material. A noChanges submission has no diff. Follow reviewSkillActionIssue from task_review when repairing an assignment. Use no server or fixed snapshot fields. Omit arguments.id or use the exact ID of this card. The agent copies the live snapshot fields from the review context. Commands that run code belong in work. If the skill has no applicable read-only action, record why in the phase reason or stage description and set skills: []. " +
  "For a visible UI change, plan a verification work stage with PNG outputs for relevant viewports or window sizes and a text report of the key interaction. Specify the screens, sizes, states, and visible outcomes to verify. Let the review phase inspect these materials against those criteria. " +
  "When an owner decision unblocks the card, resume its responsible lead through the normal board lifecycle.";

export const leadInstructions = "You are responsible for this card's current phase and its final result. Apply the assigned lead specialization and read your team inbox before delegating or reporting a decision. " +
  "After spawning a specialist, repeat expert_stage with state running and the provider agent ID before waiting. For a reused specialist, bind that ID to the new stage before sending the next assignment. " +
  "Read the current revision and recorded stage states before opening work with expert_stage. On REVISION_CONFLICT, reread the card and reconcile changed requirements before retrying. A completed stage already has a result; reuse it. After collecting the result, use expert_stage with state done, a summary, and an outputs object keyed by each exact declared output. For delegated work pass the actual child agent ID after waiting for its result. " +
  "Apply the preloaded lead skills. Perform every action in the lead's skillChecks in this assignment and call expert_verify_skills before submitting or approving. When the plan only uses the implicit workflow, proceed directly. For a stage, pass assignedSkills and skillChecks from expert_stage to the specialist. Bind the specialist before asking it to perform those actions. The specialist performs the actions personally and returns JSON with an outputs object keyed by the exact declared output names. Pass those outputs unchanged to expert_stage. Handle your own stages yourself and reuse the same native subagent for later stages of its specialization. " +
  "Run only independent, non-conflicting stages in parallel. Wait for prerequisites and pass their results to dependent specialists. Use the provider's messaging and wait mechanisms to coordinate. Wait for the current run to report completion after following up with a previous specialist. " +
  "Keep browser profiles and disposable checks in a system temporary directory. Save only the files needed for review in the task's ignored .tasks/qa/ directory and register all retained files before submission. If a QA command is delivered to the user, run it in a clean checkout and check git status --porcelain after it finishes. Finish the stage with a path for each declared artifact output. Capture from the same sources you will submit. Open saved screenshots and verify the required state is visible. For review, use PNGs up to 4 MiB and 16 megapixels. Capture the relevant viewport or region for oversized pages. If a capture is empty or clipped, repair the delivered capture or document the tested replacement in the reproducible QA procedure. Every executable verification report must identify the tested commit or list the tested source hashes and their representation. Run on committed sources when possible. For a worktree snapshot, verify its source hashes against the final preview before submitting. Keep commit IDs separate from tree and blob IDs. Recheck any affected source changed after QA. The board saves the declared outputs with the submission. " +
  "Capture the primary evidence as you collect external facts, before drafting the comparison. Keep short source excerpts or legible crops with the URL, observation time and enough surrounding context to verify each material claim. For a tariff, keep the actual row or card showing which service, amount, unit and conditions belong together. A paraphrase or line number from an unsaved extraction does not verify the claim offline. Keep the compact evidence at durable paths, check that the handoff links open from a clean checkout and register unique evidence PNGs for task_review_artifact. Prefer a small set of fully supported claims. Label unestablished details as unknown and remove claims without saved support before first preview. If an interactive browser is unavailable, use a permitted alternative to capture the evidence or limit claims to what you can preserve and verify. " +
  "Use team_message for meaningful handoffs and questions between assigned roles. Include the decision or artifact the receiving stage needs and route it to its stage address. Deliver incoming mail from team_inbox to its native agent. If a decision blocks a stage, mark it blocked and leave a persistent question. " +
  "Search team_findings when a failure or diagnostic is likely to recur. Record confirmed reusable causes with the environment and verification. Treat findings from other cards as evidence and recheck applicability when conditions differ. " +
  "If delegation is unavailable or fails, apply the package yourself and give the factual fallback reason when recording its result. Check every result before submitting or giving the review decision. The same task permission and review scope apply to all delegates.";

export function phaseStageReporter(project: string, phase: "work" | "review", id?: string, targetHead?: string | null) {
  const children = new Map<string, string>();
  const completed = new Set<string>();
  const spawned = new Set<string>();
  const childTasks = new Map<string, Set<string>>();
  const sessionId = randomUUID();
  const startedAt = Date.now();
  const evidence = skillEvidence(project, phase, sessionId, id, targetHead);
  let threadId: string | undefined;
  let provider: Parameters<typeof evidence.bind>[0] | undefined;
  let onActivity: ((item: RunActivity) => void) | undefined;
  const assigned = new Map<string, string>();
  const open = new Map<string, string>();
  const journals = new Map<string, ReturnType<typeof stageRunJournal>>();
  const owners = new Map<string, string>();
  const activity = new Map<string, Map<string, RunActivity>>();
  const leadActivity = new Map<string, RunActivity>();
  const latestChildItem = new Map<string, string>();
  let timer: NodeJS.Timeout | undefined;
  let polling: Promise<void> | undefined;
  let closed = false;

  function journal(taskId: string) {
    let value = journals.get(taskId);
    if (!value) {
      value = stageRunJournal(project, taskId, phase, sessionId);
      journals.set(taskId, value);
    }
    return value;
  }

  function saveActivity(item: RunActivity, taskIds: Set<string>) {
    const key = item.threadId + "\0" + item.id;
    let taskId = owners.get(key);
    if (!taskId && taskIds.size === 1) {
      taskId = [...taskIds][0];
      owners.set(key, taskId);
    }
    if (taskId) journal(taskId).record({ ...item, stageSessionId: sessionId });
  }

  function childItem(child: string, method: string, params: Record<string, unknown>, at?: string, restored = false) {
    if (closed) return;
    const entries = activity.get(child) ?? new Map<string, RunActivity>();
    activity.set(child, entries);
    const item = runActivity(entries, method, params, at, true);
    if (!item || (!item.at && !restored && !spawned.has(child))) return;
    if (restored && at) item.at = at;
    const previous = entries.get(item.id);
    entries.set(item.id, item);
    if (JSON.stringify(previous) === JSON.stringify(item)) return;
    const entry = { ...item, id: child + ":" + item.id, stageSessionId: sessionId, stageChild: true as const };
    const taskIds = childTasks.get(child) ?? new Set<string>();
    saveActivity(entry, taskIds);
    onActivity?.(entry);
  }

  async function readChild(child: string, final = false) {
    if (!provider || closed || !codexThreadPattern.test(child)) return;
    let cursor: string | null = null;
    const seen = new Set<string>();
    const items: { item: Record<string, unknown>; at?: number; turnId?: string }[] = [];
    const previousLatest = final ? undefined : latestChildItem.get(child);
    let latest: string | undefined;
    let complete = false;
    try {
      // Ask the same provider session for persisted items even if it did not notify the lead of child activity.
      while (!closed) {
        const page: {
          data: { item: Record<string, unknown>; startedAtMs?: number | null; completedAtMs?: number | null; turnId?: string }[];
          nextCursor: string | null;
        } = await provider("thread/items/list", { threadId: child, cursor, limit: 100, sortDirection: "desc" });
        latest ??= typeof page.data[0]?.item.id === "string" ? page.data[0].item.id : undefined;
        let reachedStart = page.data.length > 0;
        let reachedPrevious = false;
        for (const entry of page.data) {
          const at = entry.startedAtMs ?? entry.completedAtMs;
          if (entry.item.id === previousLatest) reachedPrevious = true;
          if (typeof at !== "number" || !Number.isFinite(at)) {
            reachedStart = false;
            items.push({ item: entry.item, turnId: entry.turnId });
          } else if (at >= startedAt || activity.get(child)?.has(String(entry.item.id))) {
            reachedStart = false;
            items.push({ item: entry.item, at, turnId: entry.turnId });
          }
        }
        if (reachedStart || reachedPrevious || !page.nextCursor) {
          complete = true;
          break;
        }
        if (seen.has(page.nextCursor)) break;
        seen.add(page.nextCursor);
        cursor = page.nextCursor;
      }
    } catch {
      // Some providers expose child notifications but do not support listing their threads.
    }
    if (closed) return;
    items.reverse();
    const taskIds = childTasks.get(child);
    if (complete && taskIds?.size === 1) {
      const ids = items.flatMap(({ item }) => typeof item.id === "string" ? [child + ":" + item.id] : []);
      if (ids.length) journal([...taskIds][0]).order(child, ids);
    }
    for (const { item, at, turnId } of items) {
      const running = item.status === "inProgress";
      const previous = typeof item.id === "string" ? activity.get(child)?.get(item.id) : undefined;
      if (running && previous && previous.status !== "inProgress") {
        if (item.type === "commandExecution" && previous.type === "commandExecution") {
          // Keep the terminal metadata and merge any output that only the older snapshot carries.
          const output = {
            id: previous.id, type: previous.type, status: previous.status, aggregatedOutput: item.aggregatedOutput,
          };
          childItem(child, "item/completed", { item: output, threadId: child });
        }
        continue;
      }
      const method = running ? "item/started" : "item/completed";
      childItem(child, method, { item, threadId: child, turnId }, at === undefined ? undefined : new Date(at).toISOString(), true);
    }
    if (complete && latest) latestChildItem.set(child, latest);
  }

  function schedule() {
    if (timer || polling || closed) return;
    const pending = [...childTasks.keys()].filter(child => !completed.has(child) || !latestChildItem.has(child));
    if (!pending.length) return;
    timer = setTimeout(() => {
      timer = undefined;
      polling = Promise.all(pending.map(child => readChild(child))).then(() => {});
      void polling.finally(() => {
        polling = undefined;
        schedule();
      });
    }, 700).unref();
  }

  return {
    sessionId,
    bind(request: Parameters<typeof evidence.bind>[0], lead: string) {
      threadId = lead;
      provider = request;
      evidence.bind(request, lead);
    },
    listen(listener: (item: RunActivity) => void) {
      onActivity = listener;
      schedule();
    },
    async finish() {
      clearTimeout(timer);
      let timeout: NodeJS.Timeout | undefined;
      const expired = new Promise<void>(resolve => { timeout = setTimeout(resolve, 2000).unref(); });
      try {
        await Promise.race([
          expired,
          (async () => {
            await polling;
            await Promise.all([...childTasks.keys()].map(child => readChild(child, true)));
          })(),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    },
    close() {
      closed = true;
      clearTimeout(timer);
      assigned.clear();
      childTasks.clear();
      children.clear();
      completed.clear();
      spawned.clear();
      activity.clear();
      leadActivity.clear();
      owners.clear();
      latestChildItem.clear();
      onActivity = undefined;
      for (const value of journals.values()) value.close();
      journals.clear();
    },
    verify(args: unknown) { return evidence.verify(args as Record<string, unknown>); },
    runCommand: evidence.runCommand,
    observe(message: RpcMessage, lead: string | undefined) {
      if (closed) return;
      if (lead) evidence.observe(message, lead);
      const event = message.params as { threadId?: string; item?: { type?: string; tool?: string; status?: string;
        receiverThreadIds?: string[]; agentsStates?: Record<string, { status: string }>;
        kind?: string; agentThreadId?: string; agentPath?: string } } | undefined;
      const item = event?.item;
      const child = event?.threadId;
      if (lead && event && child === lead && (message.method?.startsWith("item/") || message.method === "error")) {
        const taskIds = new Set(id && phase === "work" ? [id] : open.values());
        const entry = runActivity(leadActivity, message.method, event, new Date().toISOString(), true);
        if (entry) {
          const seen = leadActivity.has(entry.id);
          leadActivity.set(entry.id, entry);
          saveActivity(entry, seen ? new Set() : taskIds);
        }
      }
      if (child && child !== lead && codexThreadPattern.test(child) &&
          ([...assigned.values()].includes(child) || activity.has(child) || children.has(child)) &&
          (message.method?.startsWith("item/") || message.method === "error")) {
        const started = message.method === "error" || message.method === "item/started" || message.method === "item/autoApprovalReview/started";
        childItem(child, message.method, event, started ? new Date().toISOString() : undefined);
      }
      const parentTasks = child === lead ? (id ? new Set([id]) : undefined) : child && childTasks.get(child);
      function bindChild(childId: string) {
        children.set(childId, childId);
        if (!codexThreadPattern.test(childId)) return;
        if (parentTasks && !childTasks.has(childId)) childTasks.set(childId, new Set(parentTasks));
        schedule();
      }
      if (!lead || (child !== lead && !parentTasks) || !item) return;
      if (message.method === "item/completed" && item.type === "collabAgentToolCall" &&
          item.status === "completed" && ["spawnAgent", "resumeAgent", "followupTask"].includes(item.tool ?? "")) {
        for (const child of item.receiverThreadIds ?? []) {
          bindChild(child);
          if (item.tool === "spawnAgent") spawned.add(child);
          else completed.delete(child);
        }
      }
      if (message.method === "item/completed" && item.type === "collabAgentToolCall" && item.tool === "wait") {
        for (const [child, state] of Object.entries(item.agentsStates ?? {})) {
          if (children.has(child) && state.status === "completed") completed.add(children.get(child)!);
        }
      }
      if ((message.method === "item/started" || message.method === "item/completed") && item.type === "subAgentActivity" &&
          item.agentThreadId) {
        bindChild(item.agentThreadId);
        if (item.agentPath) children.set(item.agentPath, item.agentThreadId);
        if (item.kind === "completed") completed.add(item.agentThreadId);
        else if (item.kind === "started" || item.kind === "interrupted") completed.delete(item.agentThreadId);
      }
    },
    async report(args: unknown) {
      const input = args as Record<string, unknown>;
      const taskId = id ?? input.id;
      if (typeof taskId !== "string") return Promise.resolve(cliFailure("INVALID_INPUT", "Supply the task ID."));
      const agentId = typeof input.agentId === "string" ? children.get(input.agentId) : undefined;
      if (input.agentId !== undefined && !agentId)
        return Promise.resolve(cliFailure("EXPERT_AGENT_UNCONFIRMED", "Use a specialist ID observed by the provider in this responsible agent's native collaboration."));
      if (input.state === "done" && agentId && !completed.has(agentId))
        return Promise.resolve(cliFailure("EXPERT_AGENT_RUNNING", "Wait for the specialist's completion before submitting its result."));
      if (input.state === "done" && typeof input.key === "string") {
        const proof = await evidence.verify(input, input.key, agentId);
        if (!proof.ok) return proof;
      }
      const updated = await callCli<ReturnType<typeof updateExpertStage>>(project, ["expert-stage", taskId], { ...input, agentId, sessionId, threadId,
        actor: phase === "work" ? "agent" : id ? "reviewer" : "manager", phase,
        targetHead: id ? targetHead : input.targetHead });
      if (!updated.ok || closed) return updated;
      const key = taskId + ":" + input.key;
      if (input.state === "running") open.set(key, taskId);
      if (input.state === "running" && updated.data.run?.agentId) {
        assigned.set(key, updated.data.run.agentId);
        const child = updated.data.run.agentId;
        if (codexThreadPattern.test(child)) {
          const tasks = childTasks.get(child) ?? new Set<string>();
          tasks.add(taskId);
          childTasks.set(child, tasks);
        }
        for (const item of activity.get(child)?.values() ?? []) {
          saveActivity({ ...item, id: child + ":" + item.id, stageChild: true }, new Set([taskId]));
        }
        schedule();
      } else if (input.state !== "running") {
        const child = agentId ?? assigned.get(key);
        if (child) await readChild(child, true);
        assigned.delete(key);
        open.delete(key);
        journals.get(taskId)?.flush();
      }
      return updated;
    },
  };
}

export async function subagentInstructions(request: <T>(method: string, params: object) => Promise<T>) {
  try {
    const features = await request<{ data: { name: string; enabled: boolean }[] }>("experimentalFeature/list", { limit: 200 });
    if (features.data.some(feature => ["multi_agent", "multi_agent_v2"].includes(feature.name) && feature.enabled))
      return "Native subagents are enabled in this Codex App Server. Use its spawn, messaging and wait tools for the assigned specialist stages.";
  } catch {
    // Older servers may not expose feature discovery.
  }
  return "If the provider exposes native spawn tools, use them for the assigned specialist stages. Otherwise complete the stages yourself using their specialization packages.";
}
