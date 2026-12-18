import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { unzipSync } from "fflate";
import { prepareLegacyContext } from "./legacy-agent-context.ts";
import type { BoardMcpTool } from "../src/desktop/board-mcp.ts";

const legacyRevision = "91ebf597d98532c9cf26da9e80e4828f019428cf";
const [reference = legacyRevision, variant = "fallback", details, ...extra] = process.argv.slice(2);
if (!["fallback", "git", "git+gh"].includes(variant) || (details !== undefined && details !== "--details") || extra.length) {
  throw new Error("Usage: node scripts/measure-agent-context.ts [baseline] [fallback|git|git+gh] [--details]");
}

const project = fileURLToPath(new URL("..", import.meta.url));
function git(...args: string[]) {
  return execFileSync("git", args, {
    cwd: project,
    env: { ...process.env, GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" },
    maxBuffer: 32 * 1024 * 1024,
  });
}

const baseline = git("rev-parse", "--verify", "--end-of-options", reference + "^{commit}").toString().trim();
const head = git("rev-parse", "HEAD").toString().trim();
const cliLaunch = ["<node>", "--disable-warning=ExperimentalWarning", "<project>/src/cli/main.ts"];
const managerRoles = ["dialogue", "goal", "automatic"] as const;
const reviewModes = ["human", "manager", "reviewer", "reviewer-human"] as const;
type Payload = {
  role: string;
  reviewMode: string;
  instructions: string;
  dynamicTools: BoardMcpTool[];
  mcpTools: BoardMcpTool[];
  finalAnswerSchema?: object;
};

function importer(root: string) {
  return (path: string) => import(pathToFileURL(join(root, "src", path)).href);
}

async function collect(root: string, legacy: boolean): Promise<Payload[]> {
  const load = importer(root);
  const { recordSettings, settingsContext } = await load("cli/settings-notices.ts");
  const settingsText = (reviewMode: string) => settingsContext(recordSettings({ reviewMode }));
  const payloads: Payload[] = [];
  if (legacy) {
    prepareLegacyContext(root);
    const { managerContext, reviewerContext, executorContext } = await load("desktop/legacy-agent-context.ts");
    for (const reviewMode of reviewModes.slice(0, 3)) {
      for (const mode of managerRoles) {
        payloads.push({ role: "manager/" + mode, reviewMode, ...managerContext(reviewMode, mode, settingsText(reviewMode)) });
      }
    }
    payloads.push(
      { role: "executor", reviewMode: "reviewer", ...executorContext() },
      { role: "reviewer", reviewMode: "n/a", ...reviewerContext() },
    );
    return payloads;
  }

  const { managerRequestContext, managerRequestInstructions } = await load("desktop/manager-request-context.ts");
  const { managerReplyInstructions, reviewerContext } = await load("desktop/codex-chat.ts");
  const { executorInstructions, executorContextTools, executorReviewModeInstructions } = await load("desktop/codex-run.ts");
  const { reviewerTools } = await load("desktop/board-actions.ts");
  const { worklogTool } = await load("desktop/board-agent-hooks.ts");
  const { managerCliContext } = await load("desktop/manager-cli.ts");
  const { readOnlyGitOptions } = await load("cli/repository.ts");
  const availability = variant === "fallback" ? {} : {
    gitOptions: [...readOnlyGitOptions, "-c", "filter.lfs.clean=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"],
    ...(variant === "git+gh" ? { github: "fixture-owner/fixture-repo" } : {}),
  };

  for (const reviewMode of reviewModes) {
    for (const mode of managerRoles) {
      const separateTurn = mode === "automatic";
      const context = managerRequestContext({
        settings: { reviewMode }, reviewMode, hasMode: (mode: string) => mode === reviewMode,
        goal: mode === "goal", reviewIds: separateTurn ? ["T-0001"] : undefined, background: separateTurn,
      });
      const request = managerRequestInstructions(context.instructions, settingsText(reviewMode), {
        allowReviewModeChange: context.allowReviewModeChange,
      });
      const instructions = managerReplyInstructions(request, { dialogue: mode === "dialogue", separateTurn });
      const mcpTools = [...context.mcpTools, worklogTool];
      const research = separateTurn ? undefined : managerCliContext(mcpTools, availability);
      payloads.push({
        role: "manager/" + mode,
        reviewMode,
        instructions: [instructions, research?.instructions].filter(Boolean).join("\n\n"),
        dynamicTools: context.requestTools,
        mcpTools: research?.tools ?? mcpTools,
      });
    }
  }
  payloads.push({
    role: "executor",
    reviewMode: "reviewer",
    instructions: executorInstructions(cliLaunch) + executorReviewModeInstructions("reviewer"),
    dynamicTools: [],
    mcpTools: executorContextTools({ requestAccess: true }),
  }, {
    role: "reviewer",
    reviewMode: "n/a",
    dynamicTools: reviewerTools,
    ...reviewerContext(undefined, { taskScoped: true }),
  });
  return payloads;
}

function normalized(text: string, root: string) {
  const guide = join(root, "src", "desktop", "agent-instructions", "docs", "SKILL.md");
  return text.replaceAll("\r\n", "\n")
    .replaceAll(JSON.stringify(guide), JSON.stringify("<project>/src/desktop/agent-instructions/docs/SKILL.md"));
}

function measure(text: string) {
  return {
    utf16CodeUnits: text.length,
    utf8Bytes: Buffer.byteLength(text, "utf8"),
    sha256Utf8: createHash("sha256").update(text).digest("hex"),
  };
}

function toolReport(tools: BoardMcpTool[]) {
  return {
    count: tools.length,
    ...measure(JSON.stringify(tools)),
    definitions: tools.map(tool => ({
      name: tool.name,
      ...measure(JSON.stringify(tool)),
      ...(details ? { definition: tool } : {}),
    })),
  };
}

function instructionLines(payload: Payload, root: string) {
  return normalized(payload.instructions, root).split("\n").entries();
}

function sharedInstructionLines(payloads: Payload[], root: string) {
  const peers = payloads.filter(({ role, reviewMode }) => !role.startsWith("manager/") ||
    (role === "manager/dialogue" && reviewMode === "reviewer"));
  const matches = new Map<string, { role: string; line: number }[]>();
  for (const payload of peers) {
    for (const [index, line] of instructionLines(payload, root)) {
      if (line.trim().length < 40) continue;
      const locations = matches.get(line) ?? [];
      locations.push({ role: payload.role, line: index + 1 });
      matches.set(line, locations);
    }
  }
  return [...matches].filter(([, locations]) => new Set(locations.map(({ role }) => role)).size > 1)
    .map(([line, locations]) => ({ excerpt: line.slice(0, 160), locations }));
}

function report(payload: Payload, root: string) {
  const { role, reviewMode, instructions, dynamicTools, mcpTools, finalAnswerSchema } = payload;
  const text = normalized(instructions, root);
  const lines = text.split("\n");
  const locations = new Map<string, number[]>();
  for (const [index, line] of lines.entries()) {
    if (line.trim().length < 40) continue;
    const occurrences = locations.get(line) ?? [];
    occurrences.push(index + 1);
    locations.set(line, occurrences);
  }
  const duplicateLines = [...locations].filter(([, lines]) => lines.length > 1)
    .map(([line, lines]) => ({ lines, excerpt: line.slice(0, 160) }));
  return {
    role,
    reviewMode,
    instructions: { ...measure(text), lineCount: lines.length, duplicateLines, ...(details ? { text } : {}) },
    dynamicTools: toolReport(dynamicTools),
    mcpTools: toolReport(mcpTools),
    finalAnswerSchema: finalAnswerSchema
      ? { ...measure(JSON.stringify(finalAnswerSchema)), ...(details ? { definition: finalAnswerSchema } : {}) }
      : null,
  };
}

const temporary = mkdtempSync(join(tmpdir(), "ai-taskboard-context-"));
try {
  const directoryPrefix = temporary + sep;
  const archive = unzipSync(git("archive", "--format=zip", baseline, "package.json", "src"));
  for (const [path, content] of Object.entries(archive)) {
    if (path.endsWith("/")) continue;
    const destination = resolve(temporary, path);
    if (!destination.startsWith(directoryPrefix)) {
      throw new Error("Git archive path is outside its extraction directory: " + path);
    }
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  }
  const legacy = baseline === legacyRevision;
  if (!legacy && !existsSync(join(temporary, "src", "desktop", "manager-request-context.ts"))) {
    throw new Error("Baseline must be " + legacyRevision + " or a revision with the headless context builders.");
  }

  // The archive is outside the clone. Resolve bare dependencies from the
  // measurement script's installed packages, keeping local imports in the archive.
  const temporaryUrl = pathToFileURL(directoryPrefix).href;
  const requireFromProject = createRequire(import.meta.url);
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const bareImport = !specifier.startsWith(".") && !specifier.includes(":") && !specifier.startsWith("/");
      if (bareImport && context.parentURL?.startsWith(temporaryUrl)) {
        if (context.conditions.includes("require")) {
          return nextResolve(requireFromProject.resolve(specifier), context);
        }
        return nextResolve(specifier, { ...context, parentURL: import.meta.url });
      }
      return nextResolve(specifier, context);
    },
  });

  let before: Payload[];
  try {
    before = await collect(temporary, legacy);
  } finally {
    hook.deregister();
  }
  const current = await collect(project, false);
  console.log(JSON.stringify({
    variant,
    method: {
      text: "Developer instructions with LF line endings and fixture paths; UTF-16 code units and UTF-8 bytes.",
      schemas: "Board dynamic tools, MCP tools and final-answer schema, measured as compact JSON; counts and UTF-8 SHA-256.",
      scope: "Fresh agent-board sessions with default settings, no history, custom project rules, assigned experts or provider builtins. The executor fixture uses reviewer mode and sandbox access. Automatic manager sessions use MCP without CLI probing.",
      baselineProfile: legacy ? "The pinned historical revision predates manager CLI variants." : variant,
      duplicates: "Exact instruction lines with at least 40 non-padding UTF-16 code units. Locations are one-based.",
      tokens: "No token estimate or provider usage. Live uncached input remains the separate check in T-0359.",
    },
    baseline: {
      revision: baseline,
      sharedInstructionLines: sharedInstructionLines(before, temporary),
      results: before.map(payload => report(payload, temporary)),
    },
    current: {
      head,
      source: "working-tree",
      sharedInstructionLines: sharedInstructionLines(current, project),
      results: current.map(payload => report(payload, project)),
    },
  }, null, 2));
} finally {
  rmSync(temporary, { recursive: true });
}
