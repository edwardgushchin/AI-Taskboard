import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import MarkdownIt from "markdown-it";
import { TaskboardError } from "./model.ts";
import { directory, exists, readBinary, readJson, sha256, writeAtomic, writeJson } from "./storage.ts";

const workflow = `## AI Taskboard workflow

Use the board tools supplied for your role. Read the current card, its criteria and messages before acting. When using the CLI supplied by the board, pass \`--project\` with the board root. Use the board tools or CLI for card updates and keep work in the working directory assigned to the card.

- **Manager:** use the board tools to draft, approve and start cards. Apply the current review mode and respect human decisions and required independent review before acceptance.
- **Executor:** verify the criteria in the assigned copy. Record checkpoints with \`progress\` and concrete blockers with \`block\` (or the equivalent \`task_record_result\` actions). Submit from a reviewed \`preview\` using its token and report checks and limitations. For recurring work, record the scheduled result with \`progress\`.
- **Reviewer:** inspect the submission and evidence against the card. Report approval or actionable findings through the review result. Acceptance follows the board's current review mode.
`;

const sections = {
  workflow: { start: "<!-- ai-taskboard:workflow:start -->", end: "<!-- ai-taskboard:workflow:end -->" },
  rules: { start: "<!-- ai-taskboard:project-rules:start -->", end: "<!-- ai-taskboard:project-rules:end -->" },
};
const rulesHeading = "## Project rules";
const markdown = new MarkdownIt({ html: true });
const rulesVersion = /^<!-- ai-taskboard:rules-version:([a-f0-9]{64}) -->$/m;
type ProjectRule = { text: string; enabled: boolean; separator?: string };
type ProjectRulesInput = { text?: unknown; rules?: unknown; revision: unknown };
type RulesPublication = ProjectRule[] | { rules: ProjectRule[]; requests: string[] };

function section(source: string, markers: typeof sections.rules) {
  const code = markdown.parse(source, {}).filter(token => token.type === "fence" || token.type === "code_block");
  const allLines = [...source.matchAll(/(?:^|(?<=\n))[^\r\n]*/g)];
  const lines = allLines.filter((_, index) =>
    !code.some(token => token.map && index >= token.map[0] && index < token.map[1]));
  const starts = lines.filter(line => line[0] === markers.start ||
    (line.index === 0 && line[0] === "\uFEFF" + markers.start));
  const ends = lines.filter(line => line[0] === markers.end);
  // An unfinished Markdown fence can extend to the end of the file. Keep its
  // original text and recognize the final marker of the managed rules envelope.
  const last = allLines.findLast(line => line[0].trim());
  if (markers === sections.rules && starts.length === 1 && ends.length === 0 && last?.[0] === markers.end) {
    ends.push(last);
  }
  if (!starts.length && !ends.length) return undefined;
  if (starts.length !== 1 || ends.length !== 1 || starts[0].index >= ends[0].index) {
    throw new TaskboardError("INVALID_AGENTS_SECTIONS", "Check the AI Taskboard section markers in AGENTS.md.");
  }
  const start = starts[0].index + Number(starts[0][0].startsWith("\uFEFF"));
  return { start, end: ends[0].index + markers.end.length,
    content: source.slice(start + markers.start.length, ends[0].index) };
}

function rulesRevision(path: string, bytes: Buffer, link?: string) {
  return sha256(Buffer.concat([Buffer.from(path + "\0" + (link ?? "") + "\0"), bytes]));
}

function load(root: string) {
  const entry = join(root, "AGENTS.md");
  const info = lstatSync(entry, { throwIfNoEntry: false });
  if (!info) return { entry, path: entry, source: "", revision: "missing" };

  const link = info.isSymbolicLink() ? readlinkSync(entry) : undefined;
  const path = link === undefined ? entry : realpathSync(entry);
  const bytes = readBinary(path);
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return { entry, path, link, source, revision: rulesRevision(path, bytes, link) };
}

function readRules(source: string) {
  const block = section(source, sections.rules);
  if (!block) return null;
  const content = block.content.replace(/\r\n?/g, "\n");
  if (content === "\n" + rulesHeading + "\n") return "";
  const prefix = "\n" + rulesHeading + "\n\n";
  if (!content.startsWith(prefix)) {
    throw new TaskboardError("INVALID_AGENTS_SECTIONS", "Check the project rules heading in AGENTS.md.");
  }
  return content.slice(prefix.length, -1);
}

function normalize(text: string) {
  return text.replace(/\r\n?/g, "\n");
}

const inlineRuleRequest = /^(?:(?:запиши|сохрани|добавь) в правила проекта|(?:save|add) (?:this )?to (?:the )?project rules)[.!]?$/iu;
const topicWord = "[\\p{L}\\p{M}\\p{N}_*]+(?:[-/.][\\p{L}\\p{M}\\p{N}_*]+)*";
const topic = topicWord + "(?: " + topicWord + ")*";
const russianTopic = "(?: (?:про|о|об|обо|по) " + topic + ")?";
const englishReference =
  "^(?:(?:(?:this|that|the) )?(?:rule|text|wording)(?: that)?|what) " +
  "(?:(?:i|you|we|the manager|the agent) )?(?:(?:just|recently) )?(?:suggested|wrote|mentioned|proposed)" +
  "(?: (?:above|below|earlier|before|in the previous message))?";
const englishTopicQualifier = ", (?:especially|particularly|specifically|including|such as) " + topic;
const englishReferenceWithTopic = new RegExp(
  englishReference + " (?:about|regarding|on) (" + topic + "(?:" + englishTopicQualifier + ")*)$",
  "iu",
);
const englishClauseMarker = new RegExp(
  "(?<embedded>(?<= )(?:that|which|who|whom|whose)|(?:^|(?<= ))(?:how|whether|if|what|why|where|when)(?! to ))(?= )|" +
    "(?<= )(?<coordinated>(?:and|or) )?" +
    "(?:(?:must|shall|should|will|needs? to|has to|is to|is required to|is prohibited from|" +
    "appl(?:y|ies)|governs?|supersedes?|replaces?|requires?|prohibits?|allows?)(?= \\S)|" +
    "(?:(?:is|are|becomes?|became) (?:(?:now|still|already|no longer) )?" +
    "(?:mandatory|required|optional|prohibited|forbidden|" +
    "(?:a|an|the|our) (?:[\\p{L}\\p{M}]+ )*?(?:policy|rule|procedure|standard))|" +
    "takes? effect)(?= |$))",
  "giu",
);
const ruleReferences = [
  /^(?:это(?: (?:же )?правило)?|то(?: же)? правило|то же самое|(?:предыдущее|вышеуказанное) правило)$/iu,
  /^(?:(?:это|то) )?(?:правило|текст|формулировка) (?:выше|ниже|из (?:цитаты|вложения|истории чата))$/iu,
  new RegExp(
    "^(?:(?:это|то) )?(?:правило|текст|формулировка) из " +
      "(?:(?:моего|твоего|вашего|этого|предыдущего|прошлого|последнего|вышеуказанного) ){0,2}" +
      "(?:сообщения|ответа|комментария)(?: № ?[0-9]+)?(?: (?:выше|ниже))?(?: в чате)?$",
    "iu",
  ),
  /^(?:как (?:выше|в (?:предыдущем|прошлом|последнем) сообщении)|то,? что (?:выше|ниже))$/iu,
  /^(?:(?:выше|ранее|только что) )?(?:предложенное|написанное|привед[её]нное|указанное|сформулированное)(?: (?:выше|ранее|только что))? правило$/iu,
  new RegExp(
    "^(?:(?:(?:это|то) )?(?:правило|текст|формулировка),? (?:которое|которую|что)|то,? что) " +
      "(?:(?:я|ты|вы|мы|бот|менеджер|агент) )?(?:(?:выше|ранее|раньше|только что) )?" +
      "(?:предложил|написал|прив[её]л|указал|сформулировал|сказал)[аи]?" +
      "(?: (?:выше|ниже|ранее|раньше|в (?:предыдущем|прошлом|последнем) сообщении))?" + russianTopic + "$",
    "iu",
  ),
  /^(?:(?:this|that|the same)(?: rule)?|the (?:previous|above) rule)$/iu,
  /^(?:(?:this|that|the) )?(?:rule|text|wording) (?:above|below)$/iu,
  new RegExp(
    "^(?:(?:this|that|the) )?(?:rule|text|wording) from " +
      "(?:(?:this|the|my|your) )?(?:(?:previous|last|above|following) )?" +
      "(?:message|reply|comment|quote|attachment)(?: #[0-9]+)?(?: (?:above|below))?(?: in (?:the|this) chat)?$",
    "iu",
  ),
  new RegExp(englishReference + "$", "iu"),
];

function hasEnglishRulePredicate(topicText: string): boolean {
  let pendingEmbeddedClauses = 0;
  let inEmbeddedClause = false;
  for (const marker of topicText.matchAll(englishClauseMarker)) {
    if (marker.groups?.embedded) {
      pendingEmbeddedClauses++;
    } else if (pendingEmbeddedClauses > 0) {
      pendingEmbeddedClauses--;
      inEmbeddedClause = true;
    } else if (!inEmbeddedClause || !marker.groups?.coordinated) {
      return true;
    }
  }
  return false;
}

function projectRuleCandidateFromMessage(message: string) {
  const source = normalize(message);
  const [intro] = markdown.parse(source, {});
  if (intro?.type !== "paragraph_open" || !intro.map) return undefined;
  const block = source.split("\n").slice(intro.map[1]).join("\n").replace(/^(?:[ \t]*\n)+/, "");
  if (block.trim()) return block;

  const line = source.trim();
  if (line.includes("\n") || /[?？]$/u.test(line)) return undefined;
  const colon = line.indexOf(":");
  const comma = line.lastIndexOf(",");
  const before = colon >= 0 && inlineRuleRequest.test(line.slice(0, colon).trim());
  const after = comma >= 0 && inlineRuleRequest.test(line.slice(comma + 1).trim());
  if (before === after) return undefined;
  const rule = (before ? line.slice(colon + 1) : line.slice(0, comma)).trim();
  if (/[?？]$/u.test(rule) || !/[\p{L}\p{N}]/u.test(rule)) return undefined;
  return rule;
}

function withoutParentheticalAsides(text: string) {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let end = 0;
  for (const marker of text.matchAll(/[()]/g)) {
    if (marker[0] === "(") {
      if (depth === 0) start = marker.index;
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0) {
        parts.push(text.slice(end, start));
        end = marker.index + 1;
      }
    }
  }
  parts.push(text.slice(end));
  return parts.join(" ");
}

function isRuleReference(text: string) {
  const reference = withoutParentheticalAsides(text)
    .replace(/^[\s"'«»“”‘’*_\x60]+|[\s"'«»“”‘’*_\x60.!…]+$/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/ ([,.])/gu, "$1");
  if (ruleReferences.some(pattern => pattern.test(reference))) {
    return true;
  }
  const englishTopic = englishReferenceWithTopic.exec(reference)?.[1];
  return englishTopic !== undefined && !hasEnglishRulePredicate(englishTopic);
}

/** Extract actual rule text, which must be supplied in the owner's message. */
export function projectRuleBlockFromMessage(message: string) {
  const candidate = projectRuleCandidateFromMessage(message);
  if (candidate === undefined) return undefined;
  // Test each Markdown text block in a list or quote without altering the original rule.
  let content = markdown.parse(candidate, {}).filter(token => token.nesting === 0);
  if (content.length === 1 && (content[0].type === "fence" || content[0].type === "code_block")) {
    content = markdown.parse(content[0].content, {}).filter(token => token.nesting === 0);
  }
  if (content.length > 0 && content.every(block => {
    if (block.type !== "inline" || !block.children) return false;
    const parts = [];
    for (const token of block.children) {
      if (token.type === "softbreak" || token.type === "hardbreak") {
        parts.push(" ");
      } else if (token.nesting === 0 && token.type !== "html_inline") {
        parts.push(token.content);
      }
    }
    return isRuleReference(parts.join(""));
  })) {
    return undefined;
  }
  return candidate;
}

function splitRules(text: string): ProjectRule[] {
  if (!text.trim()) return [];
  const env: Parameters<typeof markdown.parse>[1] = {};
  const tokens = markdown.parse(text, env);
  const lines = text.split("\n");
  const starts = new Set([0]);
  if (!env.references) {
    const blocks = tokens.filter(token => token.level === 0 && token.map);
    const first = blocks[0];
    const last = blocks.at(-1);
    const headedList = first?.type === "heading_open" &&
      blocks.slice(1, -1).every(block => block.type === "paragraph_open");
    if ((last?.type === "bullet_list_open" || last?.type === "ordered_list_open") &&
        (blocks.length === 1 || headedList)) {
      const items = tokens.filter(token => token.type === "list_item_open" && token.level === 1);
      if (items.length > 1) {
        for (const item of items) {
          if (item.map) starts.add(item.map[0]);
        }
      }
    } else if (first?.type === "heading_open") {
      const headings = blocks.filter(token => token.type === "heading_open");
      const roots = headings.filter(heading => heading.tag === first.tag);
      let siblings = roots;
      if (roots.length === 1 && headings.every(heading => heading.tag >= first.tag)) {
        const children = headings.slice(1);
        const childLevel = children.map(heading => heading.tag).sort()[0];
        siblings = children.filter(heading => heading.tag === childLevel);
      }
      if (siblings.length > 1) {
        for (const heading of siblings) {
          if (heading.map) starts.add(heading.map[0]);
        }
      }
    }
  }
  const boundaries = [...starts].sort((a, b) => a - b);
  return boundaries.map((start, index) => ({
    text: lines.slice(start, boundaries[index + 1]).join("\n"),
    enabled: true,
    separator: "\n",
  })).filter(rule => rule.text.trim());
}

function preservesMarkdownBoundary(previous: string, next: string) {
  const boundary = previous.split("\n").length;
  const tokens = markdown.parse(previous + "\n" + next, {});
  const crossing = tokens.find(token => token.level === 0 && token.map &&
    token.map[0] < boundary && token.map[1] > boundary);
  if (!crossing) return true;

  // A tight list can span the boundary as long as the next rule starts its own item.
  return (crossing.type === "bullet_list_open" || crossing.type === "ordered_list_open") &&
    tokens.some(token => token.type === "list_item_open" && token.level === 1 && token.map?.[0] === boundary);
}

function enabledText(rules: ProjectRule[], legacy = false) {
  const enabled = rules.filter(rule => rule.enabled);
  return enabled.map((rule, index) => {
    if (index === 0) return rule.text;
    const compact = rule.separator === "\n" &&
      (legacy || preservesMarkdownBoundary(enabled[index - 1].text, rule.text));
    return (compact ? "\n" : "\n\n") + rule.text;
  }).join("");
}

function versionOf(source: string) {
  return section(source, sections.workflow)?.content.match(rulesVersion)?.[1];
}

function rulesStorage(root: string) {
  return join(root, ".tasks", "project-rules.json");
}

function publishedRules(root: string, version: string | undefined): RulesPublication | undefined {
  const path = rulesStorage(root);
  if (!version || !exists(path)) return undefined;
  directory(join(root, ".tasks"));
  return (readJson(path) as Record<string, RulesPublication>)[version];
}

function savedRules(text: string, publication: RulesPublication | undefined) {
  const rules = Array.isArray(publication) ? publication : publication?.rules;
  if (!rules) return splitRules(text);
  if (enabledText(rules) === text || enabledText(rules, true) === text) return rules;
  return [...splitRules(text), ...rules.filter(rule => !rule.enabled)];
}

function rulesState(root: string, { source, revision }: ReturnType<typeof load>) {
  const text = readRules(source) ?? "";
  return { text, revision, rules: savedRules(text, publishedRules(root, versionOf(source))) };
}

export function readBoardProjectRules(root: string) {
  return rulesState(root, load(root));
}

function rulesConflict(root: string, latest: ReturnType<typeof load>) {
  return new TaskboardError("PROJECT_RULES_CONFLICT", "AGENTS.md changed since these rules were opened.",
    rulesState(root, latest));
}

/** The canonical rules take precedence over an older managed section in a worktree. */
export function boardProjectRulesPrompt(root: string) {
  const rules = readRules(load(root).source);
  if (rules === null) return "";
  return "Current board-managed project rules from the board root AGENTS.md. " +
    "Use these in place of any older AI Taskboard project rules in the working copy. " +
    "Apply them within the permissions and scope of your assigned role.\n" +
    (rules || "(The board-managed project rules are empty.)") + "\n\n";
}

/** Call under the project rules lock to serialize saves across windows and processes. */
export function writeBoardProjectRules(root: string, input?: ProjectRulesInput) {
  const current = load(root);
  if (input === undefined) {
    return writeRules(root, current, splitRules(readRules(current.source) ?? ""), false, false, false);
  }
  if (input.revision !== current.revision) throw rulesConflict(root, current);
  let rules: ProjectRule[];
  if (Array.isArray(input.rules)) {
    rules = input.rules.map(rule => {
      if (typeof rule?.text !== "string" || !rule.text.trim() || typeof rule.enabled !== "boolean" ||
          (rule.separator !== undefined && rule.separator !== "\n")) {
        throw new TaskboardError("INVALID_INPUT", "Each project rule needs Markdown text and an enabled state.");
      }
      const entry: ProjectRule = { text: normalize(rule.text), enabled: rule.enabled };
      if (rule.separator !== undefined) entry.separator = rule.separator;
      return entry;
    });
  } else if (input.rules === undefined && typeof input.text === "string") {
    rules = splitRules(normalize(input.text));
  } else {
    throw new TaskboardError("INVALID_INPUT", "Project rules must contain Markdown entries.");
  }
  return writeRules(root, current, rules, false, false, Array.isArray(input.rules) || !current.link);
}

function publicationIncludesRequest(publication: RulesPublication | undefined, request: string) {
  return !Array.isArray(publication) && publication?.requests.includes(request) === true;
}

/** Call under the same project rules lock as settings saves. */
export function boardProjectRuleRequestApplied(root: string, authorization: string) {
  const publication = publishedRules(root, versionOf(load(root).source));
  return publicationIncludesRequest(publication, sha256(Buffer.from(normalize(authorization))));
}

/** Call under the same project rules lock as settings saves. */
export function appendBoardProjectRule(root: string, text: string, authorization: string) {
  const current = load(root);
  const version = versionOf(current.source);
  const publication = publishedRules(root, version);
  const request = sha256(Buffer.from(normalize(authorization)));
  if (publicationIncludesRequest(publication, request)) {
    return { added: false };
  }
  const rules = savedRules(readRules(current.source) ?? "", publication);
  rules.push({ text: normalize(text), enabled: true });
  writeRules(root, current, rules, false, true, true, request);
  return { added: true };
}

/** Call under the same project rules lock as settings saves. */
export function migrateBoardProjectRules(root: string, detachLink = true) {
  const current = load(root);
  const { source, link } = current;
  const managed = readRules(source) ?? "";
  const rules = savedRules(managed, publishedRules(root, versionOf(source)));
  const existingRules = section(source, sections.rules);
  const blocks = [section(source, sections.workflow), existingRules]
    .filter(block => block !== undefined).sort((a, b) => a.start - b.start);
  if (link && !detachLink) {
    const result = blocks.length === 2 ? rulesState(root, current) :
      writeRules(root, current, rules, false, false, false);
    return { ...result, imported: 0, changed: result.revision !== current.revision };
  }
  const combined: ProjectRule[] = [];
  let imported = 0;
  const appendManual = (fragment: string) => {
    const normalized = normalize(fragment).replace(/^\uFEFF/, "");
    const entries = splitRules(blocks.length ? normalized.replace(/^\n+|\n+$/g, "") : normalized);
    if (entries.length && combined.length) delete entries[0].separator;
    combined.push(...entries);
    imported += entries.length;
  };
  let offset = 0;
  for (const block of blocks) {
    appendManual(source.slice(offset, block.start));
    if (block.start === existingRules?.start) {
      if (combined.length && rules.length) {
        const [first, ...rest] = rules;
        combined.push({ text: first.text, enabled: first.enabled }, ...rest);
      } else {
        combined.push(...rules);
      }
    }
    offset = block.end;
  }
  appendManual(source.slice(offset));
  const result = writeRules(root, current, combined, true, detachLink, true);
  return { ...result, imported, changed: result.revision !== current.revision };
}

function writeRules(root: string, current: ReturnType<typeof load>, rules: ProjectRule[],
  migrate: boolean, detachLink: boolean, persistList: boolean, request?: string) {
  const { entry, path, link, source, revision } = current;
  const workflowBlock = section(source, sections.workflow);
  const rulesBlock = section(source, sections.rules);
  if (workflowBlock && rulesBlock && workflowBlock.start < rulesBlock.end && rulesBlock.start < workflowBlock.end) {
    throw new TaskboardError("INVALID_AGENTS_SECTIONS", "AI Taskboard sections in AGENTS.md must be separate.");
  }
  const text = enabledText(rules);
  if (Object.values(sections).some(markers => section(text, markers))) {
    throw new TaskboardError("INVALID_INPUT", "Project rules cannot contain AI Taskboard section markers on their own lines.");
  }
  const previousVersion = versionOf(source);
  const previous = publishedRules(root, previousVersion);
  const previousRequests = Array.isArray(previous) ? [] : previous?.requests ?? [];
  // Publish the receipt with the rules so a failed replacement never consumes the request.
  const requests = request === undefined ? previousRequests : [...previousRequests, request];
  const publication = requests.length ? { rules, requests } : rules;
  const version = requests.length || (persistList && rules.length)
    ? sha256(Buffer.from(JSON.stringify(publication))) : undefined;
  const newline = source.match(/\r\n|\n/)?.[0] ?? "\n";
  let updated = migrate ? "" : source;
  for (const [markers, content] of [
    [sections.workflow, workflow.trimEnd() + (version ? "\n<!-- ai-taskboard:rules-version:" + version + " -->" : "")],
    [sections.rules, text ? rulesHeading + "\n\n" + text : rulesHeading],
  ] as const) {
    const current = section(updated, markers);
    const block = [markers.start, content, markers.end].join("\n").replaceAll("\n", newline);
    if (current) {
      updated = updated.slice(0, current.start) + block + updated.slice(current.end);
    } else {
      const separator = updated ? (updated.endsWith(newline) ? newline : newline + newline) : "";
      updated += separator + block + newline;
    }
  }
  if (migrate && source.startsWith("\uFEFF")) updated = "\uFEFF" + updated;
  if (readRules(updated) !== text) {
    throw new TaskboardError("INVALID_AGENTS_SECTIONS", "The project rules could not be serialized to AGENTS.md.");
  }
  if (updated === source && !(link && detachLink)) return { text, revision, rules };

  if (version && version !== previousVersion) {
    const storage = rulesStorage(root);
    directory(join(root, ".tasks"), true);
    // Keep the published version readable if replacing AGENTS.md fails or is interrupted.
    writeJson(storage, { ...(previous && previousVersion ? { [previousVersion]: previous } : {}),
      [version]: publication });
  }

  const bytes = Buffer.from(updated);
  const destination = detachLink ? entry : path;
  writeAtomic(destination, bytes, () => {
    const latest = load(root);
    if (latest.revision !== revision) {
      throw rulesConflict(root, latest);
    }
  }, !!link && detachLink);
  return { text, revision: rulesRevision(destination, bytes, detachLink ? undefined : link), rules };
}
