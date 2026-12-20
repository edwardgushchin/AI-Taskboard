import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { boardAgentInstructions } from "../../src/desktop/board-agent-hooks.ts";

const source = readFileSync(new URL("../../src/desktop/codex-chat.ts", import.meta.url), "utf8");
const start = source.indexOf("function parseTaskDiscussion(");
const end = source.indexOf("\nexport async function requestExecutorAccess", start);
assert.ok(start >= 0 && end > start);

export function providerResult(result: object, mode?: "initial" | "handoff", onActivity?: (items: any[]) => void,
  draft = false, prompt = "{}", withTeamMail = true) {
  let options: any;
  let tools: { name: string }[] = [];
  const functions = source.slice(start, end).replace(/^export (?=function )/gm, "");
  const replyToTask = runInNewContext(stripTypeScriptTypes(functions) + "\nreplyToTask", {
    boardWorklog: () => ({}),
    readBoardSettings: () => ({}),
    locateBoard: () => ({}),
    boardAgentInstructions,
    manualContext: () => "",
    chatTools: [],
    executorExpertTools: ["team_inbox", "team_message", "expert_stage", "expert_list"].map(name => ({ name })),
    worklogTool: {},
    githubReadTool: {},
    reviewModeInstruction: "",
    withBoardMcp: (available: typeof tools, _action: unknown, run: Function) => {
      tools = available;
      return run({}, {});
    },
    reply: async (...args: any[]) => {
      options = args.at(-1);
      return result;
    },
  });
  const pending = replyToTask("profile", "project", {}, prompt, [], () => {}, () => {}, "scratch", 1024,
    undefined, undefined, undefined, withTeamMail ? "T-0001" : undefined, onActivity, mode, false, false, draft);
  return { pending, options: () => options, tools: () => tools.map(tool => tool.name).filter(Boolean) };
}
