import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The pinned pre-extraction revision has no headless entry point. Adapt only
// that revision and let Node load all its imports from the archived source.
export function prepareLegacyContext(root: string) {
  const desktop = join(root, "src", "desktop");
  const read = (name: string) => readFileSync(join(desktop, name + ".ts"), "utf8").replaceAll("\r\n", "\n");
  const main = read("main");
  const chat = read("codex-chat");
  const run = read("codex-run");

  function between(source: string, first: string, next: string) {
    const start = source.indexOf(first);
    const end = source.indexOf(next, start + first.length);
    if (start < 0 || end < 0) {
      throw new Error("The pinned agent context could not be found: " + first.trim());
    }
    return source.slice(start, end);
  }

  const manager = between(main, "    const instructions = reviewIds ?", "    const attachments = await prepareBoardAttachments");
  const goalTools = between(main, "const goalChatTools =", "async function prepareBoardAttachments");
  const review = between(chat, "finalAnswerSchema: {", "\n  };\n  const result = await withBoardMcp([worklogTool]");
  const executor = between(run, "const instructions = new URL(", "function gitAccessPaths(");
  const requestTool = between(run, "  const requestTool =", "  const mcp = await openBoardMcp(");
  const toolsStart = "await openBoardMcp(";
  const executorTools = between(run, toolsStart + "[", ", async (name, args, requestSignal)").slice(toolsStart.length);

  writeFileSync(join(desktop, "legacy-agent-context.ts"), `
import { readFileSync } from "node:fs";
import { autoReviewInstructions, autoReviewReadTools, autoReviewTaskTools, boardInstructions, boardTools,
  boardMcpTools, manualReviewInstructions, reviewerTools } from "./board-actions.ts";
import { boardAgentInstructions, worklogTool } from "./board-agent-hooks.ts";
import { checkWaitInstructions, checkWaitTool } from "./check-wait.ts";

${goalTools}
${executor}

const bundled = "<unused>";
const entry = "<unused>";
const taskboardCliLaunch = () => ["<node>", "--disable-warning=ExperimentalWarning", "<project>/src/cli/main.ts"];

export function managerContext(reviewMode, role, settingsText) {
  const reviewIds = role === "automatic" ? ["T-0001"] : undefined;
  const goal = role === "goal";
  const managerReviews = reviewMode === "manager";
${manager}
  return {
    instructions: boardAgentInstructions("manager", instructions + "\\n" + settingsText, { dialogue: role === "dialogue" }),
    dynamicTools: reviewIds ? [] : boardTools,
    mcpTools: [...mcpTools, worklogTool],
  };
}

export function executorContext() {
${requestTool}
  return { instructions: executorInstructions(), dynamicTools: [], mcpTools: ${executorTools} };
}

export function reviewerContext() {
  return { ${review} dynamicTools: reviewerTools, mcpTools: [worklogTool] };
}
`);
}
