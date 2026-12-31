// fit-content uses the unwrapped text. Limit its contribution to the longest
// rendered line, leaving attachments and timestamps free to set a wider minimum.
function userMessageWidths(list) {
  const pending = new Set();
  let frame;
  let width = 0;
  const observer = new ResizeObserver(entries => {
    const feed = entries.find(entry => entry.target === list);
    const resized = feed && feed.contentRect.width !== width;
    if (resized) width = feed.contentRect.width;
    if (!width) return;

    const messages = resized
      ? list.querySelectorAll('.chat-entry[data-actor="user"] > .chat-text')
      : entries.map(entry => entry.target).filter(target => target !== list);
    if (!messages.length) return;
    for (const message of messages) {
      observer.unobserve(message);
      pending.add(message);
    }
    // Writing in the resize callback can trigger another notification for the same row.
    frame ??= requestAnimationFrame(fit);
  });
  function fit() {
    frame = undefined;
    for (const message of pending) {
      message.style.removeProperty("--chat-line-width");
    }
    // Batch layout reads between the reset and the final writes.
    const range = document.createRange();
    const sizes = new Map();
    for (const message of pending) {
      if (!message.matches("p") && message.querySelector(":scope > :not(p)")) continue;
      const paragraphs = message.matches("p") || !message.children.length ? [message] : message.children;
      let longest = 0;
      for (const paragraph of paragraphs) {
        const left = paragraph.getBoundingClientRect().left;
        range.selectNodeContents(paragraph);
        for (const rect of range.getClientRects()) {
          longest = Math.max(longest, rect.right - left);
        }
      }
      if (longest && longest < message.clientWidth - 1) sizes.set(message, Math.ceil(longest));
    }
    for (const [message, size] of sizes) {
      message.style.setProperty("--chat-line-width", size + "px");
    }
    pending.clear();
  }
  observer.observe(list);
  return {
    observe(message) {
      observer.observe(message);
    },
    disconnect() {
      observer.disconnect();
      cancelAnimationFrame(frame);
      pending.clear();
    },
  };
}

function appendChatTime(entry, at) {
  if (typeof at !== "string" || !at.trim()) return;
  const value = new Date(at);
  if (Number.isNaN(+value)) return;
  const locale = localization.locale;
  const time = element("time", () => new Intl.DateTimeFormat(localization.locale, {
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(value), "chat-time");
  time.dateTime = at;
  bindLocalized(time, "title", () => new Intl.DateTimeFormat(localization.locale, { dateStyle: "full", timeStyle: "long" }).format(value));
  bindLocalized(time, "aria-label", () => new Intl.DateTimeFormat(localization.locale, { dateStyle: "full", timeStyle: "long" }).format(value), true);
  entry.append(time);
  return time;
}

const chatDrafts = new Map();
function matchesTaskChatDraft(draft, message) {
  return message.ownerQuestionSequence === draft.ownerQuestionSequence &&
    message.text === quoteMessage(draft.text, draft.quotes ?? []) &&
    message.files.length === draft.files.length &&
    message.files.every((file, index) => file === draft.files[index]);
}

function confirmTaskChatMessage(draft, message) {
  // The history refresh can acknowledge a queued message before the IPC receipt.
  if (draft.saving === message) {
    draft.saving = undefined;
    draft.pending = "replying";
  }
  if (draft.waitingForSave === message) {
    if (draft.text === message.draftText && draft.ownerQuestionSequence === message.ownerQuestionSequence) {
      delete draft.ownerQuestionSequence;
      draft.text = "";
    }
    if (draft.error === message.error) draft.error = "";
    draft.files = draft.files.filter(file => !message.files.includes(file));
    const quotes = draft.quotes ?? [];
    const remaining = quotes.filter(quote => !message.quotes.includes(quote));
    quotes.splice(0, quotes.length, ...remaining);
    delete draft.waitingForSave;
  }
  message.saved = true;
  delete message.error;
  message.files = [];
  message.quotes = [];
}

let lastTaskReview;
let lastTaskRuns;
let chatCatalog;
const chatPreviews = new IntersectionObserver(entries => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    chatPreviews.unobserve(target);
    if (!target.isConnected) continue;
    const { task, file, path, reviewer, managerImage } = target.dataset;
    const preview = managerImage ? api.managerImagePreview(managerImage) :
      path ? api.runImagePreview(task, path, task ? reviewer === "true" : undefined) : api.attachmentPreview(task, file);
    void preview.then(src => {
      if (src && target.isConnected) showChatPreview(target, src);
      else if ((path || managerImage) && target.isConnected) unavailableRunImage(target);
    }).catch(() => { if ((path || managerImage) && target.isConnected) unavailableRunImage(target); });
  }
});

function unavailableRunImage(tile) {
  const label = t("ui.image_unavailable_024abc1d") + tile.querySelector("span").textContent;
  tile.querySelector("span").textContent = label;
  controlLabelForIcon(tile, label);
}

function runImageFile(item) {
  if (item.type !== "imageView" || item.status !== "completed") return;
  try {
    const path = JSON.parse(item.text)?.path;
    if (typeof path === "string" && path.trim() && !path.includes("\0")) {
      return { file: path, name: path.replaceAll("\\", "/").split("/").pop() };
    }
  } catch { /* Keep incomplete or unrecognized results as text. */ }
}

function showChatPreview(tile, src) {
  const preview = element("img");
  preview.alt = "";
  const release = () => { if (src.startsWith("blob:")) URL.revokeObjectURL(src); };
  preview.onload = () => {
    release();
    const list = tile.closest(".chat-log");
    const atBottom = list && list.scrollHeight - list.clientHeight - list.scrollTop <= 8;
    tile.prepend(preview);
    tile.classList.add("has-preview");
    if (tile.dataset.file) {
      const name = tile.querySelector("span").textContent;
      controlLabelForIcon(tile, () => t("ui.preview_bb99ff84") + name);
    }
    if (atBottom) list.scrollTop = list.scrollHeight;
  };
  preview.onerror = () => {
    release();
    if (tile.dataset.path || tile.dataset.managerImage) unavailableRunImage(tile);
  };
  preview.src = src;
}

function renderChatTurn(list, draft, items, taskId, draftDiscussion) {
  const turn = list.querySelector(".chat-turn");
  turn.hidden = items === undefined;
  const visible = (items ?? []).filter(item => taskDialogueItem(item) && !item.messagesOnly && item.type !== "reasoning" &&
    (item.type !== "agentMessage" || ((!draftDiscussion || item.phase === "final_answer") && item.text.trim())));
  if (visible.length) {
    renderRunActivity(turn, visible, false, undefined, taskId, { taskId, taskDiscussion: true });
  } else if (turn.hidden) {
    turn.replaceChildren();
  } else if (!turn.querySelector(".chat-thinking")) {
    const thinking = element("p", () => t("ui.thinking_14a886f3"), "chat-thinking");
    thinking.setAttribute("role", "status");
    turn.replaceChildren(thinking);
  }
  if (draft.scroll === undefined) list.scrollTop = list.scrollHeight;
}

function readableRunCommand(command) {
  // Codex quotes Windows argv for display, escaping quotes and backslashes.
  const quoted = String.raw`"(?:\\[\s\S]|[^"\\])*"`;
  const match = new RegExp(`^(${quoted}) -Command (${quoted})$`, "i").exec(command);
  if (!match) return command;
  try {
    const parse = value => JSON.parse(value.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t"));
    const executable = parse(match[1]);
    if (!/^[A-Z]:\\.*\\(?:pwsh|powershell)\.exe$/i.test(executable)) return command;
    const script = parse(match[2]);
    // Decode JSON only inside complete literal here-strings. Backslashes in code
    // and ordinary messages are content, not another transport encoding layer.
    return script.replace(/(^|\r?\n)@'\r?\n([\s\S]*?)\r?\n'@(?=\s|$)/g, (source, prefix, json) => {
      try {
        const value = JSON.parse(json);
        if (!value || typeof value !== "object") return source;
        return prefix + "@'\n" + JSON.stringify(value, null, 2) + "\n'@";
      } catch {
        return source;
      }
    });
  } catch {
    return command;
  }
}

function activityKind(item) {
  if (["imageView", "imageGeneration"].includes(item.type) || /(?:view_image|open_image|image_view)/i.test(item.title)) return "image";
  return ({ commandExecution: "command", fileChange: "edit", webSearch: "search", reasoning: "reasoning" })[item.type] ?? "tool";
}

function boardWaitStatus(item) {
  if (item?.status !== "inProgress" || item.type !== "mcpToolCall" || item.title !== "ai_taskboard / task_wait") return;
  return t("ui.waiting_for_a_board_update_c5ce9808");
}

function activityCount(count, kind) {
  return t("activity." + kind, { count });
}

function activityState(items) {
  const failed = items.filter(item => ["failed", "declined", "denied", "timedOut", "aborted"].includes(item.status)).length;
  const running = items.filter(item => item.status === "inProgress").length;
  return {
    code: failed ? "failed" : running ? "running" : "completed",
    text: () => [failed ? t("ui.failed_e2d9e6f1") + failed : "", running ? t("ui.running_25f4c99f") + running : ""].filter(Boolean).join(" · "),
  };
}

function activitySummary(detail, label, preview, kind, state) {
  const summary = element("summary");
  const title = element("span", undefined, "chat-run-label");
  title.append(element("span", label));
  const compactText = () => (typeof preview === "function" ? preview() : preview).replace(/\s+/g, " ").trim();
  if (compactText()) title.append(element("span", () => { const compact = compactText(); return " " + compact.slice(0, 180) + (compact.length > 180 ? "…" : ""); }, "chat-run-preview"));
  summary.append(icon(({ command: "terminal", edit: "edit", image: "images", search: "search", reasoning: "thought", tool: "tool" })[kind]), title);
  if (typeof state.text === "function" ? state.text() : state.text) summary.append(element("span", state.text, "chat-run-state"));
  summary.append(icon("chevron"));
  detail.dataset.state = state.code;
  detail.append(summary);
}

const taskChangeLabels = {
  create: ["ui.draft_created_643a6b84"], update: ["ui.task_updated_14ff772e"],
  comment: ["ui.comment_added_2322db33"], cancel: ["ui.task_cancelled_d8ca4852"],
  block: ["ui.task_blocked_2a3a359f"], unblock: ["ui.task_unblocked_9a6c3578"],
  start: ["ui.task_started_888ca190"], approve: ["ui.task_approved_b9a6d14e"],
  accept: ["ui.task_accepted_c7c75e62"], request_changes: ["ui.changes_requested_ef2e2c25"],
  return_to_draft: ["ui.returned_the_task_to_draft_0224ff4e"],
  milestone: ["ui.milestone_updated_02dacc38"],
};
const visibleTaskActions = new Set(["comment", "approve", "start", "block", "unblock", "request_changes", "return_to_draft", "accept", "cancel"]);
const statusNoticeActions = new Set(["approve", "start", "block", "unblock", "submit", "request_changes", "return_to_draft", "accept", "cancel"]);

function reviewerFindings(text, taskId) {
  const body = chatText(text, { taskId, coordination: true });
  const prefix = /^(?:\[(P\d+)\][ \t]*)?(?:((?:Критерий|Criterion)\s+\d+(?:\.\d+)*)[ \t]*[:—–][ \t]*)?/iu;
  let finding;
  for (const paragraph of [...body.children]) {
    const first = paragraph.firstChild;
    const match = paragraph.localName === "p" && first?.nodeType === Node.TEXT_NODE && prefix.exec(first.textContent);
    if (match?.[0]) {
      const [, priority, criterion] = match;
      finding = element("section", undefined, "chat-review-finding");
      const heading = element("div", undefined, "chat-review-finding-heading");
      if (criterion) heading.append(element("strong", criterion));
      if (priority) heading.append(element("span", priority, "chat-review-priority"));
      finding.append(heading);
      paragraph.before(finding);
      first.textContent = first.textContent.slice(match[0].length);
      if (!paragraph.textContent.trim() && !paragraph.children.length) {
        paragraph.remove();
        continue;
      }
    }
    finding?.append(paragraph);
  }
  return body;
}

function goalTimeline(turns, live, pending = []) {
  const entries = new Map();
  for (const turn of turns) {
    for (const message of turn.messages) {
      const id = message.clientId ?? JSON.stringify([message.at, message.text, message.files]);
      entries.set(id, { id, at: message.at, userMessage: message });
    }
    for (const item of turn.items) {
      entries.set(item.id, item);
    }
  }
  for (const item of pending) {
    if (!entries.has(item.id)) {
      entries.set(item.id, item);
    }
  }
  for (const item of live) {
    const saved = entries.get(item.id);
    if (!saved || saved.status === "inProgress") {
      entries.set(item.id, { ...item, at: saved?.at ?? item.userMessage?.at ?? item.at });
    }
  }
  const time = item => Date.parse(item.at) || 0;
  return [...entries.values()].sort((left, right) => {
    const elapsed = time(left) - time(right);
    if (elapsed || left.id === right.id) return elapsed;
    return left.id < right.id ? -1 : 1;
  });
}

function viewedRunImages(items) {
  const images = new Map();
  for (const item of items) {
    const image = runImageFile(item);
    if (image) images.set(item, image);
  }
  return images;
}

function finalRunMessages(items) {
  const finalItems = new Set();
  const boundary = items.findLastIndex(item => item.userMessage);
  const finalSegment = boundary === -1 ? items : items.slice(boundary + 1);
  const finalTurnId = finalSegment.at(-1)?.providerTurnId;
  const finalTurn = finalSegment.filter(item => item.providerTurnId === finalTurnId);
  for (const item of finalTurn) {
    if (item.type === "agentMessage" && item.phase === "final_answer" && item.text.trim()) finalItems.add(item);
  }
  // Older logs have no phase. Their last completed message is the final reply.
  if (!finalItems.size && !finalTurn.some(item => item.type === "agentMessage" && item.phase)) {
    const last = finalTurn.findLast(item => item.type === "agentMessage" && item.status === "completed" && item.text.trim());
    if (last) finalItems.add(last);
  }
  return finalItems;
}

function canonicalStageArtifactPath(value) {
  const parts = value.replace(/[\\/]$/, "").split(/[\\/]/);
  if (parts.some((part, index) =>
    !part || part === "." || part === ".." || /[\x00-\x1f:]/.test(part) ||
    (api.isWindows && (/[. ]$|[<>"|?*]/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) ||
    /^\.git$/i.test(part) || (/^\.tasks$/i.test(part) && (index !== 0 || parts[1] !== "qa")))) {
    return;
  }
  return parts.join("/");
}

function stageResultPacket(item, attempt) {
  if (!attempt || !item.stageChild || item.type !== "agentMessage" ||
      item.phase !== "final_answer" || item.status !== "completed") {
    return;
  }
  const confirmed = attempt.finish?.run.outputs;
  const schema = attempt.start?.outputSchema ?? attempt.previousOutputSchema;
  const names = confirmed ? Object.keys(confirmed) : schema?.names ?? attempt.definition?.outputs;
  if (!names?.length) return;

  let packet;
  try {
    packet = JSON.parse(item.text);
  } catch {
    return;
  }
  const outputs = packet?.outputs;
  if (!outputs || typeof outputs !== "object" || Array.isArray(outputs) || Object.keys(packet).length !== 1) {
    return;
  }
  if (Object.keys(outputs).length !== names.length || names.some(name => !Object.hasOwn(outputs, name) ||
      typeof outputs[name] !== "string" || !outputs[name].trim() || outputs[name].length > 4000)) {
    return;
  }

  const declaredArtifacts = schema?.artifacts ??
    (attempt.definition && Object.keys(attempt.definition.artifactOutputs ?? {}));
  const artifactPaths = new Map();
  const matches = confirmed && names.every(name => {
    const value = outputs[name].trim();
    if (declaredArtifacts?.includes(name) || (!declaredArtifacts && /[\\/]/.test(value))) {
      const path = canonicalStageArtifactPath(value);
      // In older histories the paired, canonical value is the only evidence of path normalization.
      if (path !== undefined && path === confirmed[name]) {
        artifactPaths.set(name, path);
        return true;
      }
    }
    return value === confirmed[name];
  });
  return { outputs, artifactPaths, matches };
}

function stageOutputs(outputs, artifactPaths, context) {
  const results = element("dl", undefined, "chat-stage-result-outputs");
  for (const [name, value] of Object.entries(outputs)) {
    const entry = element("div");
    const description = element("dd");
    const path = artifactPaths.get(name);
    description.append(path ? chatArtifactPath(path, context) : chatText(value, context));
    entry.append(element("dt", name), description);
    results.append(entry);
  }
  return results;
}

function savedStageResult(items, attempt, context) {
  const { result, outputs } = attempt?.finish?.run ?? {};
  const missingResult = result && !items.some(item => item.type === "agentMessage" && item.text.trim() === result.trim());
  const missingOutputs = outputs && Object.keys(outputs).length &&
    !items.some(item => stageResultPacket(item, attempt)?.matches);
  if (!missingResult && !missingOutputs) return;
  const message = element("div", undefined, "chat-stage-result chat-stage-result-saved");
  message.dataset.item = "stage-result:" + attempt.sequence;
  message.append(element("span", () => t("work.stage_result_saved"), "chat-action"));
  if (missingResult) message.append(chatText(result, context));
  if (missingOutputs) {
    const schema = attempt.start?.outputSchema ?? attempt.previousOutputSchema;
    const declared = schema?.artifacts ?? (attempt.definition && Object.keys(attempt.definition.artifactOutputs ?? {}));
    const paths = new Map();
    for (const [name, value] of Object.entries(outputs)) {
      if (declared?.includes(name) || (!declared && /[\\/]/.test(value))) {
        const path = canonicalStageArtifactPath(value);
        if (path) paths.set(name, path);
      }
    }
    message.append(stageOutputs(outputs, paths, context));
  }
  return message;
}

function stageResultMessage(item, attempt, context) {
  const packet = stageResultPacket(item, attempt);
  if (!packet) return;
  const message = element("div", undefined, "chat-stage-result");
  if (packet.matches) {
    message.append(stageOutputs(packet.outputs, packet.artifactPaths, context));
  } else {
    const label = attempt.finish || attempt.until || attempt.runEnded
      ? "work.stage_result_unconfirmed" : "work.stage_result_pending";
    message.append(element("p", () => t(label), "muted"));
  }
  message.append(packetDetails(item));
  return message;
}

function packetDetails(item) {
  const raw = element("details", undefined, "chat-report-details chat-stage-result-raw");
  const body = element("div", undefined, "chat-report-body");
  body.append(element("pre", item.text));
  raw.append(element("summary", () => t("work.stage_result_details")), body);
  raw.dataset.item = "packet:" + item.id;
  return raw;
}

function reviewPacketMessage(item, context, previous) {
  if (!context.reviewerAttempt || item.status !== "completed" || !item.text.trimStart().startsWith("{")) return;
  const assignment = item.type === "userMessage";
  if (!assignment && (item.type !== "agentMessage" || item.phase === "commentary")) return;
  let packet;
  try {
    packet = JSON.parse(item.text);
  } catch {
    return;
  }
  const strings = values => Array.isArray(values) && values.every(value => typeof value === "string");
  const message = element("div", undefined, "chat-stage-result chat-review-packet");
  function section(label, text) {
    if (typeof text !== "string" || !text.trim()) return;
    message.append(element("strong", () => t(label)), chatText(text, context));
  }
  function numbered(values) {
    return values.map((text, index) => text ? (index + 1) + "\\. " + text : "").filter(Boolean).join("\n\n");
  }
  if (assignment) {
    if (packet.id !== context.taskId || !Number.isInteger(packet.revision) ||
        !["reviewer", "reviewer-human"].includes(packet.reviewMode) ||
        typeof packet.title !== "string" || typeof packet.description !== "string" || !strings(packet.criteria)) return;
    message.append(chatText("#" + packet.id + " · " + packet.title, context));
    if (packet.description) message.append(chatText(packet.description, context));
    section("ui.acceptance_criteria_7e3779c2", numbered(packet.criteria));
    section("ui.submission_1577a02d", packet.result?.summary);
    if (strings(packet.result?.checks)) section("ui.checks_33b2cadc", packet.result.checks.join("\n\n"));
    if (strings(packet.result?.limitations)) section("ui.limitations_499c4317", packet.result.limitations.join("\n\n"));
  } else {
    if (typeof packet.summary !== "string" || !strings(packet.findings) || typeof packet.needsHuman !== "boolean" ||
        !Array.isArray(packet.evidence) || !packet.evidence.every(value => value === null || typeof value === "string")) return;
    section("ui.result_817dc3f4", packet.summary);
    section("work.review_findings_label", numbered(packet.findings));
    section("work.review_evidence", numbered(packet.evidence));
    section("notifications.taskQuestion", packet.ownerQuestion);
    if (packet.needsHuman) message.append(element("strong", () => t("work.review_needs_human")));
  }
  const raw = packetDetails(item);
  raw.open = previous.get(raw.dataset.item) ?? false;
  message.append(raw);
  return message;
}

function renderRunActivity(container, items, completed = false, durationMs, taskId, context) {
  const messageContext = { ...(context ?? { taskId: taskId ?? taskInSheet?.id }), agent: true };
  const previous = new Map([...container.querySelectorAll("details")].map(entry => [entry.dataset.item, entry.open]));
  const previousFolds = new Map();
  if (context?.managerWork) {
    for (const fold of container.querySelectorAll(".chat-work")) {
      for (const action of fold.querySelectorAll(".chat-run-item")) {
        previousFolds.set(action.dataset.item, fold.open);
      }
    }
  }
  const previousImages = new Map([...container.querySelectorAll(".chat-run-item")].map(entry =>
    [entry.dataset.item, entry.querySelector(".chat-run-images")?.querySelector("button")]));
  const focusedImage = container.querySelector("[data-manager-image]:focus") ??
    [...previousImages.values()].find(tile => tile?.contains(document.activeElement));
  const focused = container.contains(document.activeElement) ? document.activeElement.closest("details")?.dataset.item : undefined;
  const focusedTask = focused && document.activeElement.matches(".board-chat-task") ? document.activeElement.dataset.task : undefined;
  const focusedMessage = container.contains(document.activeElement) ?
    document.activeElement.closest("[data-coordination-key]")?.dataset.coordinationKey : undefined;
  const copySelector = ".chat-code-copy, .chat-digest";
  const copyButton = document.activeElement.matches(copySelector) && container.contains(document.activeElement)
    ? document.activeElement : null;
  const copyItem = copyButton?.closest("[data-item]");
  const copyIndex = copyItem ? [...copyItem.querySelectorAll(copySelector)].indexOf(copyButton) : -1;
  const nodes = [];
  const seen = new Set(context?.seenMessages);
  const nodeActivities = new Map();
  const taskEventRows = new Set();
  const viewedImages = context?.taskRunImages ?? viewedRunImages(
    taskId || context?.dialogue || context?.managerWork ? items : [],
  );
  const images = [...viewedImages.values()];
  const managerImages = new Map();
  const managerImageTiles = new Map([...container.querySelectorAll("[data-manager-image]")].map(tile =>
    [tile.dataset.managerImage + "\0" + tile.dataset.imagePlacement, tile]));
  const answers = new Map();
  const lastByTurn = new Map();
  if (context?.dialogue || context?.managerWork) {
    for (const item of items) {
      const key = item.providerTurnId;
      lastByTurn.set(key, item);
      if (item.type === "agentMessage" && item.phase === "final_answer" && item.text.trim()) {
        answers.set(key, item.id);
      }
      if (item.type !== "imageGeneration" || item.status !== "completed") {
        continue;
      }
      const series = managerImages.get(key) ?? new Map();
      const file = item.generatedImage?.file;
      const extension = file?.split(".").pop() ?? "png";
      series.set(item.id, { file, name: "generated-" + (series.size + 1) + "." + extension });
      managerImages.set(key, series);
    }
  }
  function generatedTiles(series, onlyId) {
    const tiles = element("div", undefined, "chat-attachments chat-run-images");
    const files = [...series.values()];
    for (const [id, image] of series) {
      if (onlyId !== undefined && id !== onlyId) {
        continue;
      }
      const placement = onlyId ?? "answer";
      let tile = managerImageTiles.get(image.file + "\0" + placement);
      if (!tile) {
        tile = button("", () => {
          const group = tile.imageFiles;
          openImagePreview(undefined, group, group.findIndex(file => file.file === image.file && file.name === image.name),
            tile.querySelector("img")?.src, {
              preview: file => file.file ? api.managerImagePreview(file.file) : null,
              save: file => api.saveManagerImage(file.file, file.name),
            });
        }, "quiet chat-attachment");
        tile.append(icon("images"), element("span", image.name));
        controlLabelForIcon(tile, () => t("ui.view_7aa05de3") + image.name);
        if (image.file) {
          tile.dataset.managerImage = image.file;
          tile.dataset.imagePlacement = placement;
          chatPreviews.observe(tile);
        } else {
          unavailableRunImage(tile);
        }
      }
      tile.imageFiles = files;
      tiles.append(tile);
    }
    return tiles;
  }
  function appendAnswerImages(entry, item) {
    if ((!context?.dialogue && !context?.managerWork) || answers.get(item.providerTurnId) !== item.id) {
      return;
    }
    const series = managerImages.get(item.providerTurnId);
    if (series) {
      entry.append(generatedTiles(series));
      entry.dataset.generatedAnswer = item.id;
    }
  }
  function appendInputImages(entry, inputImages) {
    if (!inputImages?.length) return;
    const files = inputImages.map((image, index) => ({
      file: image.path,
      url: image.url,
      name: image.path?.replaceAll("\\", "/").split("/").pop() ||
        (index + 1) + "." + (image.url?.match(/^data:image\/([a-z]+);base64,/)?.[1] ?? "png"),
    }));
    const source = {
      preview: file => file.url ?? api.runImagePreview(taskId, file.file, context?.reviewer),
      save: file => {
        if (!file.url) return api.saveRunImage(taskId, file.file, context?.reviewer);
        const link = element("a");
        link.href = file.url;
        link.download = file.name;
        link.click();
        return { ok: true };
      },
    };
    const tiles = element("div", undefined, "chat-attachments");
    for (const [index, file] of files.entries()) {
      const tile = button("", () => openImagePreview(taskId, files, index, file.url, source), "quiet chat-attachment");
      controlLabelForIcon(tile, () => t("ui.view_7aa05de3") + file.name);
      tile.append(icon("images"), element("span", file.name));
      tiles.append(tile);
    }
    entry.append(tiles);
  }
  let finalItems = new Set();
  if (completed && !context?.managerWork && !context?.taskWork) {
    finalItems = context?.taskRunFinalItems
      ? new Set(items.filter(item => context.taskRunFinalItems.has(item)))
      : finalRunMessages(items);
  }
  let operations = [];
  const workTimeline = context?.taskWork;
  const assignment = workTimeline && !context.reviewerAttempt && !context.discussionRun
    ? items.find(item => item.type === "userMessage")
    : undefined;
  function operation(item) {
    const kind = activityKind(item);
    const labels = {
      command: ["ui.ran_command_e1621f9d"], edit: ["ui.edited_files_78139502"],
      image: ["ui.viewed_image_cbd308a2"], search: ["ui.searched_the_web_6fb3e52c"],
      reasoning: ["ui.reasoning_summary_62e07716"], tool: ["ui.used_tool_d30853ac"],
    };
    const detail = element("details", undefined, "chat-run-item");
    nodeActivities.set(detail, [item]);
    detail.dataset.item = "item:" + item.id;
    detail.open = previous.get(detail.dataset.item) ?? Boolean(context?.reviewer && kind === "reasoning" && item.text.trim());
    const state = activityState([item]);
    const label = state.code === "running" ? t("ui.in_progress_15929530") :
      state.code === "failed" ? t("ui.action_failed_0dcd9696") :
      item.type === "imageGeneration" ? t("ui.generated_image_07d5dbeb") : t(...labels[kind]);
    // Only shorten the visible preview; the original command remains available below.
    const command = item.type === "commandExecution" ? readableRunCommand(item.title) : item.title;
    const preview = command.replace(/^(?:"[^"\r\n]*(?:pwsh|powershell)(?:\.exe)?"|\S*(?:pwsh|powershell)(?:\.exe)?)\s+-Command\s+/i, "");
    const approvalLabels = {
      inProgress: ["ui.reviewing_access_b77978b1"],
      approved: ["ui.access_approved_2536d83b"],
      denied: ["ui.access_denied_590c4f9d"],
      timedOut: ["ui.access_review_timed_out_06d1a3f6"],
      aborted: ["ui.access_review_cancelled_225f3019"],
    };
    const approvalLabel = item.type === "autoApprovalReview" && Object.hasOwn(approvalLabels, item.status) ? approvalLabels[item.status] : undefined;
    const taskChanges = item.taskChanges ?? [];
    const noticeChanges = context?.managerWork && statusNoticeActions.has(taskChanges[0]?.action);
    const changeLabel = noticeChanges ? undefined : taskChangeLabels[taskChanges[0]?.action];
    const summaryLabel = !noticeChanges && taskChanges.length > 1 && taskChanges[0].action === "start" ? t("ui.tasks_started_50af3215") :
      changeLabel ? t(...changeLabel) : approvalLabel ? t(...approvalLabel) : label;
    const taskPreview = noticeChanges ? "" : taskChanges.map(({ id }) => id).join(", ");
    activitySummary(detail, summaryLabel, taskPreview || preview, kind, state);
    const generated = managerImages.get(item.providerTurnId);
    if (generated?.has(item.id)) {
      detail.open = previous.get(detail.dataset.item) ?? true;
      detail.append(generatedTiles(generated, item.id));
      return detail;
    }
    const image = viewedImages.get(item);
    if (image) {
      detail.open = previous.get(detail.dataset.item) ?? true;
      const tiles = element("div", undefined, "chat-attachments chat-run-images");
      let tile = previousImages.get(detail.dataset.item);
      if (!tile || tile.dataset.path !== image.file || tile.dataset.task !== taskId) {
        tile = button("", () => openImagePreview(taskId, tile.imageFiles, tile.imageIndex,
          tile.querySelector("img")?.src, {
            preview: file => api.runImagePreview(taskId, file.file, context?.reviewer),
            save: file => api.saveRunImage(taskId, file.file, context?.reviewer),
          }), "quiet chat-attachment");
        controlLabelForIcon(tile, () => t("ui.view_7aa05de3") + image.name);
        tile.append(icon("images"), element("span", image.name));
        if (taskId) tile.dataset.task = taskId;
        tile.dataset.path = image.file;
        if (context?.reviewer) tile.dataset.reviewer = "true";
        chatPreviews.observe(tile);
      }
      tile.imageFiles = images;
      tile.imageIndex = images.indexOf(image);
      tiles.append(tile);
      detail.append(tiles);
      if (!context?.taskWork) return detail;
    }
    if (taskChanges.length) {
      const links = element("div", undefined, "chat-run-task-links");
      for (const { id, title } of taskChanges) {
        const open = button(id + (title ? " · " + title : ""), () => showTask(id), "quiet board-chat-task");
        open.dataset.task = id;
        links.append(open);
      }
      detail.append(links);
      if (noticeChanges) appendChatTime(detail, item.at);
    }
    // Keep the nested fold in viewport snapshots even before the command text is rendered.
    const original = command === item.title ? null : element("details", undefined, "chat-run-original");
    if (original) {
      original.dataset.item = "item:" + item.id + "/original";
      original.open = previous.get(original.dataset.item) ?? false;
      original.append(element("summary", () => t("ui.original_command_40a5f550")));
      detail.append(original);
    }
    const appendOutput = () => {
      if (command) detail.insertBefore(element("pre", command, "chat-run-command"), original);
      detail.insertBefore(element("pre", () => item.text || t("ui.no_output_868de65b"), "chat-run-output"), original);
      if (context?.reviewerAttempt && item.reviewerOutputPosition !== undefined) {
        const save = button(() => t("work.save_command_output"), async () => {
          save.disabled = true;
          try {
            const result = await api.saveReviewerCommandOutput(taskId, context.reviewerAttempt, item.reviewerOutputPosition);
            if (!result.ok) {
              notice(boardError(result.error));
            }
          } catch (error) {
            notice(error.message);
          } finally {
            save.disabled = false;
          }
        }, "quiet");
        detail.insertBefore(save, original);
      }
      if (original) {
        const source = element("pre", item.title);
        if (workTimeline) source.dataset.chatAnchor = original.dataset.item + "/text";
        original.append(source);
      }
    };
    if (workTimeline && !detail.open) {
      const openOutput = () => {
        if (!detail.open || !detail.isConnected) return;
        detail.removeEventListener("toggle", openOutput);
        delete detail.renderOpenRunOutput;
        appendOutput();
      };
      detail.renderOpenRunOutput = openOutput;
      detail.addEventListener("toggle", openOutput);
    } else {
      appendOutput();
    }
    return detail;
  }
  function flush() {
    const batch = operations;
    operations = [];
    if (!batch.length) return;
    if (batch.length === 1) nodes.push(operation(batch[0]));
    else {
      const group = element("details", undefined, "chat-run-group");
      nodeActivities.set(group, batch);
      group.dataset.item = "group:" + batch[0].id;
      group.open = previous.get(group.dataset.item) ?? batch.some(item => previous.get("item:" + item.id));
      const actions = batch.filter(item => item.type !== "reasoning");
      const kinds = [...new Set(actions.map(activityKind))];
      const counts = () => kinds.map(kind => activityCount(batch.filter(item => activityKind(item) === kind).length, kind)).join(" · ");
      const label = () => actions.length ? activityCount(actions.length, "action") : t("work.stage_result_details");
      activitySummary(group, label, () => kinds.length ? "· " + counts() : "", kinds.length === 1 ? kinds[0] : "tool", activityState(batch));
      const children = element("div", undefined, "chat-run-children");
      children.append(...batch.map(operation));
      group.append(children);
      nodes.push(group);
    }
  }
  function appendUnansweredImages(turnId) {
    const series = managerImages.get(turnId);
    if (!series || answers.has(turnId)) {
      return;
    }
    flush();
    const tiles = generatedTiles(series);
    tiles.dataset.item = "images:" + [...series.keys()].at(-1);
    nodes.push(tiles);
  }
  let previousTurnId = items[0]?.providerTurnId;
  let previousItem;
  for (const item of items) {
    if (item.providerTurnId !== previousTurnId) {
      if (!context?.managerWork || lastByTurn.get(previousTurnId) === previousItem) {
        appendUnansweredImages(previousTurnId);
      }
      if (context?.managerWork || workTimeline) flush();
      previousTurnId = item.providerTurnId;
    }
    if (workTimeline && previousItem && previousItem.threadId !== item.threadId) flush();
    previousItem = item;
    if (finalItems.has(item)) continue;
    if (context?.dialogue && item.type === "imageGeneration") {
      continue;
    }
    if (!context?.taskWork && item.type === "reasoning" && !item.text.trim()) continue;
    if (!context?.taskWork && item.userMessage?.text?.startsWith("AI Taskboard queue: handle these addressed notices without a goal. [")) continue;
    if (item.userMessage && context?.userMessage) {
      flush();
      const entry = context.userMessage(item.userMessage, item.id);
      entry.dataset.item = "user:" + item.id;
      nodes.push(entry);
      continue;
    }
    if (!context?.taskDiscussion && item.messages?.length) {
      for (const message of item.messages) {
        const key = message.id + "/" + message.sequence;
        if (seen.has(key)) continue;
        seen.add(key);
        flush();
        const entry = element("div", undefined, "chat-entry chat-coordination");
        entry.dataset.actor = message.actor;
        entry.dataset.coordinationKey = key;
        entry.dataset.item = "coordination:" + key;
        const returned = message.actor === "reviewer" && message.kind === "request-changes";
        const direction = message.actor === "manager" ? t("ui.manager_executor_31a479f6") :
          message.actor === "reviewer" ? (returned ? t("ui.reviewer_manager_bba0652d") :
            t("ui.reviewer_manager_approved_e196cfdc")) :
          t("ui.executor_manager_f5311347");
        const heading = element("div", undefined, "chat-coordination-header");
        heading.append(element("span", direction), button(message.id, () => showTask(message.id), "quiet board-chat-task"));
        if (message.actor !== "reviewer") {
          const label = message.kind === "question" ? "ui.internal_question" : "ui.internal_message";
          heading.append(element("span", () => t(label, { sequence: message.sequence })));
          if (message.replyTo) {
            heading.append(element("span", () => t("ui.internal_reply", { sequence: message.replyTo })));
          }
        }
        if (returned) heading.append(element("span", () => t("ui.changes_requested_086dd071"), "chat-review-status"));
        entry.append(heading, returned ? reviewerFindings(message.text, message.id) :
          chatText(message.text, { taskId: message.id, coordination: true }));
        appendChatTime(entry, message.at);
        nodes.push(entry);
      }
    }
    if (item.messagesOnly) continue;
    const showTaskEvent = item.taskChanges?.some(({ action }) =>
      visibleTaskActions.has(action) && !(context?.managerWork && statusNoticeActions.has(action)));
    if (workTimeline && item.type === "reasoning" && !item.text.trim()) {
      operations.push(item);
      continue;
    }
    if (["userMessage", "agentMessage", "plan", "truncated", "error", "reasoning"].includes(item.type)) {
      flush();
      if (item.type === "userMessage" || item.type === "agentMessage" || item.type === "plan") {
        const attempt = context?.stageAttemptFor?.(item);
        const message = reviewPacketMessage(item, messageContext, previous) ??
          stageResultMessage(item, attempt, messageContext) ?? chatText(item.text, messageContext);
        let entry = message;
        if (item.type === "userMessage") {
          if (item === assignment) {
            entry = element("details", undefined, "chat-entry chat-assignment");
            entry.open = previous.get("message:" + item.id) ?? false;
            const summary = element("summary");
            summary.append(element("span", () => t("work.assignment")), icon("chevron"));
            entry.append(summary, message);
          } else {
            entry = element("div", undefined, "chat-entry");
            entry.append(element("span", () => t("work.assignment"), "chat-author"), message);
          }
          entry.dataset.actor = "user";
          appendInputImages(entry, item.inputImages);
        } else if (context?.taskDiscussion && item.type === "agentMessage") {
          entry = element("div", undefined, "chat-entry");
          entry.dataset.actor = "agent";
          entry.append(element("span", () => t("ui.agent_262834de"), "chat-author"), message);
        } else if (context?.dialogue && item.type === "agentMessage" && item.text.trim()) {
          entry = element("div", undefined, "board-manager-message");
          entry.append(message);
        }
        appendAnswerImages(entry, item);
        if (item.type === "userMessage" || item.type === "agentMessage") appendChatTime(entry, item.at);
        entry.dataset.item = "message:" + item.id;
        if (context?.dialogue && item.type === "agentMessage" && item.phase === "final_answer" &&
            item.status === "completed" && item.text.trim()) entry.dataset.messageId = item.id;
        nodes.push(entry);
      }
      else if (item.type === "reasoning") nodes.push(operation(item));
      else {
        const label = context?.taskWork ? "work.history_incomplete" : "ui.earlier_activity_exceeded_the_log_limit_030e2178";
        const notice = element("p", () => item.type === "error" ? item.text : t(label), item.type === "error" ? "chat-run-error" : "muted");
        notice.dataset.item = "item:" + item.id;
        nodes.push(notice);
      }
    } else if (showTaskEvent) {
      flush();
      const row = operation(item);
      nodes.push(row);
      taskEventRows.add(row);
    } else if (workTimeline && (!item.providerTurnId ||
        !["mcpToolCall", "dynamicToolCall", "commandExecution", "webSearch"].includes(item.type))) {
      flush();
      nodes.push(operation(item));
    } else {
      operations.push(item);
    }
  }
  appendUnansweredImages(previousTurnId);
  flush();
  const boundaryKey = node => node.dataset.messageId || node.dataset.coordinationKey || node.dataset.generatedAnswer ||
    (node.dataset.item?.startsWith("images:") ? node.dataset.item : undefined) ||
    (context?.managerWork && node.dataset.item?.startsWith("message:") ? node.dataset.item : undefined) ||
    (node.dataset.actor === "user" || taskEventRows.has(node) ? node.dataset.item : undefined);
  const hasBoundaries = nodes.some(boundaryKey);
  function foldWork(batch, key, label) {
    const work = element("details", undefined, "chat-work");
    const first = batch.find(node => node.dataset.item)?.dataset.item;
    if (context?.managerWork && first) key = "work:" + activityRowKey(first);
    work.dataset.item = key;
    if (first) work.dataset.chatAnchor = "work:" + first;
    work.open = previous.get(key) ?? false;
    if (context?.managerWork && !previous.has(key)) {
      const actions = batch.flatMap(node => nodeActivities.get(node) ?? []);
      const previousState = actions.map(item => previousFolds.get("item:" + item.id)).find(open => open !== undefined);
      work.open = previousState ?? actions.some(item => context.liveIds.has(item.id));
    }
    activitySummary(work, label, "", "reasoning", activityState(
      hasBoundaries ? batch.flatMap(node => nodeActivities.get(node) ?? []) : items));
    const chronology = element("div", undefined, "chat-run-body");
    chronology.append(...batch);
    work.append(chronology);
    return work;
  }
  if (completed && nodes.length && !context?.taskWork) {
    let label = () => {
      if (context?.managerWork || context?.managerIncomplete) return t("ui.work_details_e9890a2e");
      if (!Number.isSafeInteger(durationMs) || durationMs < 0) return t("ui.completed_a863c619");
      const seconds = Math.floor(durationMs / 1000), minutes = Math.floor(seconds / 60);
      const unit = (value, name) => new Intl.NumberFormat(localization.locale, {style:"unit",unit:name,unitDisplay:"short"}).format(value);
      return t("ui.completed_in_93ef340c") + (minutes ? unit(minutes, "minute") + " " : "") + unit(seconds % 60, "second");
    };
    let batch = [];
    let key = "work";
    for (const node of nodes.splice(0)) {
      const boundary = boundaryKey(node);
      if (boundary) {
        if (batch.length) nodes.push(foldWork(batch, key, label));
        batch = [];
        key = "work:" + boundary;
        label = () => t("ui.work_details_e9890a2e");
        nodes.push(node);
      } else batch.push(node);
    }
    if (batch.length) nodes.push(foldWork(batch, key, label));
  }
  for (const item of finalItems) {
    const final = element("div", undefined, "chat-run-final");
    final.dataset.item = "final:" + item.id;
    if (context?.dialogue) {
      final.classList.add("board-manager-message");
      final.dataset.messageId = item.id;
      if (item.reviewModeRequest || item.reviewModeCardQuestion) final.dataset.reviewModeQuestion = item.id;
    }
    final.append(chatText(item.text, messageContext));
    appendAnswerImages(final, item);
    appendChatTime(final, item.at);
    nodes.push(final);
  }
  const reportCounts = new Map();
  for (const node of nodes) {
    for (const detail of node.querySelectorAll(".chat-report-details")) {
      const key = detail.parentElement.closest("[data-item]")?.dataset.item;
      if (!key) continue;
      const index = reportCounts.get(key) ?? 0;
      reportCounts.set(key, index + 1);
      detail.dataset.item = "report:" + key + ":" + index;
      detail.open = previous.get(detail.dataset.item) ?? false;
    }
  }
  const savedResult = savedStageResult(items, context?.savedStageAttempt, messageContext);
  if (savedResult) nodes.push(savedResult);
  const discarded = context?.taskWork ? [...container.children] : [];
  if (nodes.length && context?.workAuthor) {
    nodes.unshift(element("div", context.workAuthor, "chat-author"));
  }
  container.replaceChildren(...nodes);
  for (const row of discarded) {
    if (container.contains(row)) continue;
    for (const tile of row.querySelectorAll(".chat-attachment")) chatPreviews.unobserve(tile);
    releaseLocalizedTree(row);
  }
  container.hidden = nodes.length === 0;
  if (copyItem) {
    [...container.querySelectorAll("[data-item]")].find(node => node.dataset.item === copyItem.dataset.item)
      ?.querySelectorAll(copySelector)[copyIndex]?.focus({ preventScroll: true });
  } else if (focusedMessage && !focused) {
    nodes.find(node => node.dataset.coordinationKey === focusedMessage)
      ?.querySelector("button")?.focus({ preventScroll: true });
  } else if (focusedImage && container.contains(focusedImage)) focusedImage.focus({ preventScroll: true });
  else if (focused) {
    const detail = [...container.querySelectorAll("details")].find(entry => entry.dataset.item === focused);
    const taskLink = focusedTask && [...(detail?.querySelectorAll(".board-chat-task") ?? [])].find(link => link.dataset.task === focusedTask);
    (taskLink || detail?.querySelector("summary"))?.focus({ preventScroll: true });
  }
}

function updateChat({ project, id, type, text, items, requestId, savedRevision, savedRun, runThreadId, goal, goalId, goalRunning, goalResuming, goalResumeWaiting, goalRecoveryWaiting, goalConflict, goalAccess, error, errorCode, check, timedOutTasks, question, managerRun, managerBusy, managerWork, at }) {
  if (type === "orchestrator-question") {
    if (frame.project === project) {
      frame.managerQuestion = question;
      byId("board-composer").firstChild?.updateQuestion(question);
    }
    return;
  }
  if (type.startsWith("orchestrator")) {
    const composer = frame.project === project ? byId("board-composer").firstChild : boardViews.get(project)?.composer[0];
    if (type === "orchestrator") composer?.updateActivity?.(items);
    else if (type === "orchestrator-run") {
      if (managerBusy !== undefined) {
        if (frame.project === project) frame.managerBusy = managerBusy;
        composer?.updateManagerBusy(managerBusy);
      }
      if (managerRun !== undefined) {
        if (frame.project === project) frame.managerRun = managerRun;
        composer?.updateManagerRun(managerRun);
      }
      if (managerWork !== undefined) {
        if (frame.project === project) frame.managerWork = managerWork;
        composer?.updateManagerWork(managerWork);
      }
      if (frame.project === project) renderActiveAgents();
    }
    else if (type === "orchestrator-queue") composer?.refreshQueue?.();
    else if (type === "orchestrator-work-activity") composer?.refreshWork?.();
    else if (type === "orchestrator-work-history") composer?.invalidateWork?.();
    else if (type === "orchestrator-work-accepted") composer?.acceptWork?.(id);
    else if (type === "orchestrator-dialogue-accepted") composer?.acceptDialogue?.(id);
    else if (type === "orchestrator-goal") {
      composer?.updateGoal?.(goal, goalRunning, goalResuming, {
        goalId,
        goalResumeWaiting,
        goalRecoveryWaiting,
        goalConflict,
        goalAccess,
        goalResumeError: error,
        goalResumeEvent: goalResuming !== undefined,
      });
    }
    else if (type === "orchestrator-question-timeouts") {
      composer?.questionTimeouts?.(timedOutTasks);
    }
    else if (type === "orchestrator-integration-check") {
      composer?.integrationCheck?.(id, check);
    }
    else if (type === "orchestrator-review-error") composer?.reviewError?.(error, id, errorCode);
    else if (type === "orchestrator-ready") composer?.enableStop?.();
    else if (type === "orchestrator-message-time") composer?.setMessageTime?.(at);
    else if (type === "orchestrator-waiting" || type === "orchestrator-sending") composer?.setWaiting?.(type === "orchestrator-waiting");
    else composer?.invalidateHistory?.();
    return;
  }
  const open = frame.project === project && sheet.open && sheetKind === "task" && taskInSheet?.id === id;
  if (type === "reviewer-chat") {
    if (frame.project === project) byId("board-composer").firstChild?.refreshWork();
    if (open) byId("task-side").firstElementChild?.refreshReview?.();
    return;
  }
  if (type === "discussion" && frame.project === project) {
    const draft = chatDrafts.get(project + "\0" + id);
    if (savedRevision !== undefined && draft) {
      if (savedRevision <= (draft.discussionRevision ?? -1)) return;
      draft.discussionRevision = savedRevision;
    }
    const activity = frame.discussionActivity ??= {};
    const previousItems = activity[id];
    if (items) activity[id] = items;
    else delete activity[id];
    const panel = open && byId("task-side").firstElementChild;
    if (panel) {
      // The receipt can arrive before the panel has loaded the saved history.
      if (savedRevision > taskInSheet.revision) {
        panel.discussionHandoff = { revision: savedRevision, items: previousItems ?? panel.discussionHandoff?.items ?? [] };
      }
      panel.updateDiscussion();
      if (savedRevision > taskInSheet.revision) void protect(() => showTask(id))();
    }
    return;
  }
  if (type === "run" && frame.project === project) {
    (frame.runActivity ??= {})[id] = items;
    (frame.runActivityThreads ??= {})[id] = runThreadId;
    byId("board-composer").firstChild?.updateManagerWork();
    if (open) {
      if (savedRun && savedRun.sequence > taskInSheet.history.length) {
        const draft = chatDrafts.get(project + "\0" + id);
        if (draft) (draft.savedRuns ??= new Map()).set(savedRun.sequence, savedRun);
      }
      byId("task-side").firstElementChild?.updateRun?.(items);
    }
    return;
  }
  const draft = chatDrafts.get(project + "\0" + id);
  if (type === "saved") {
    const message = draft?.outgoing?.get(requestId);
    if (message) confirmTaskChatMessage(draft, message);
    if (open) {
      byId("task-side").firstElementChild?.refreshOutgoing?.(true);
      void protect(() => showTask(id))();
    }
  } else if (type === "changed") {
    if (open) void protect(() => showTask(id))();
  } else if (type === "commentary" && draft?.pending) {
    (draft.commentary ??= []).push(text);
    if (open) byId("task-side").firstElementChild?.updateDiscussion();
  }
}

function legacyTokenUsageFailure(reason) {
  if (reason?.startsWith("Could not save task token usage:")) {
    return t("ui.the_previous_run_was_interrupted_while_saving_to_28925e5b");
  }
}

function reasoningName(effort) {
  const labels = {
    none: ["ui.none_643e51f5"], minimal: ["ui.minimal_2a7a811b"], low: ["ui.low_94c1f5ae"], medium: ["ui.medium_7f640a23"],
    high: ["ui.high_0949bbee"], xhigh: ["ui.very_high_bc783636"], max: ["ui.max_b409d5a5"], ultra: ["ui.ultra_b4cfa729"],
  };
  return Object.hasOwn(labels, effort) ? t(...labels[effort]) : effort;
}

function chatEventAttachments(event, files) {
  if (event.action !== "attach") return (event.chat?.files ?? []).map(id => files.get(id)).filter(Boolean);
  if (event.attachment !== undefined) return [files.get(event.attachment)].filter(Boolean);
  // Older attachment events recorded only a filename. Never guess between namesakes.
  const matches = [...files.values()].filter(file => file.name === event.text);
  return matches.length === 1 ? matches : [];
}

function collaborationItem(item) {
  return item.type === "collabAgentToolCall" || item.type === "subAgentActivity";
}

function repeatsLegacyManagerQuestion(text, managerQuestions) {
  if (!text) return false;
  const message = text.trim();
  // Old replies have no audience. A quotation in a recap does not address the manager.
  const unquoted = message.replace(/«[^»\r\n]*»|„[^“\r\n]*“|“[^”\r\n]*”|"[^"\r\n]*"|`[^`\r\n]*`/gu, " ");
  const asksManager = /(?:^|[^\p{L}\p{N}_])(?:уточни(?:те)?|спроси(?:те)?)\s+у\s+менеджера(?![\p{L}\p{N}_])/iu;
  const asksManagerInEnglish = /^(?:ask|check with) (?:the )?manager\b/iu;
  const managerRequest = /^менеджер[,:]\s*(?:пожалуйста[,\s]+)?(?:подтверди(?:те)?|уточни(?:те)?|скажи(?:те)?|сообщи(?:те)?|проверь(?:те)?|согласуй(?:те)?)(?![\p{L}\p{N}_])/iu;
  const managerRequestInEnglish = /^(?:dear )?manager[,:]\s*(?:please[,\s]+)?(?:confirm|clarify|tell|check|approve)\b/iu;
  const managerAddress = /^(?:менеджер|(?:dear )?manager)([,:])/iu;
  const ownerAddress = /^(?:владелец|(?:dear )?owner)[,:]/iu;
  const waitingForManager = /^(?:жду ответа менеджера|waiting for (?:the )?manager\b)/iu;
  const listMarker = /^(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/u;
  let explicitlyAddressesOwner = false;
  let addressee;
  for (const rawLine of unquoted.split(/\r?\n/u)) {
    const content = rawLine.trimStart();
    const marker = listMarker.exec(content);
    if (!content || marker) {
      addressee = undefined;
    }
    const line = marker ? content.slice(marker[0].length) : content;
    const waiting = managerQuestions.length > 0 && waitingForManager.test(line);
    for (const part of line.split(/(?<=[.!?。！？])\s+/u)) {
      const sentence = part.trim();
      if (ownerAddress.test(sentence)) {
        explicitlyAddressesOwner = true;
        addressee = "owner";
      }
      const manager = managerAddress.exec(sentence);
      // A comma starts an address. A colon can introduce a report about the manager.
      if (manager?.[1] === ",") {
        addressee = "manager";
      }
      const question = /[?？]$/u.test(sentence);
      if (managerRequest.test(sentence) || managerRequestInEnglish.test(sentence) ||
          (question && (manager || addressee === "manager"))) {
        return true;
      }
      if (addressee !== "owner" && managerQuestions.length && ((question && waiting) ||
          asksManager.test(sentence) || asksManagerInEnglish.test(sentence))) {
        return true;
      }
    }
  }
  return !explicitlyAddressesOwner && managerQuestions.includes(message);
}

function taskDialogueTurnStart(event) {
  return event.action === "draft-discussion-running" || (event.action === "chat" && event.actor === "user");
}

function taskDialogueItem(item) {
  if (item.stageChild || collaborationItem(item)) return false;
  if (item.type === "error" && ["project-closed", "save-error", "discussion-launch-error", "schedule-error", "block-error"].includes(item.id)) {
    return false;
  }
  if (item.type !== "mcpToolCall" && item.type !== "dynamicToolCall") return true;
  const tool = item.title?.split(" / ").at(-1) ?? "";
  return !/^(team_(message|inbox|findings)|expert_(plan|stage|verify_skills))$/.test(tool);
}

function previousTaskChatThread(event, task) {
  if (event.action !== "update" || event.actor !== "user") return;
  // Older launchers included the previous thread only in the update note.
  return event.previousCodexThreadId ?? task.codexServiceThreads?.find(id =>
    id !== task.codexThreadId && event.text?.endsWith("`" + id + "`"));
}

function reviewerItems(attempt) {
  return uniqueRunItems(attempt.items.filter(item => !item.stageChild)).map(item => ({
    ...item,
    id: attempt.id + ":" + encodeURIComponent(item.threadId ?? "") + ":" + item.id,
  }));
}

function uniqueRunItems(items) {
  const entries = new Map();
  for (const item of items) {
    entries.set(JSON.stringify([item.threadId, item.id]), item);
  }
  return [...entries.values()];
}

function runHistoryItems(items, incomplete) {
  if (!incomplete || items.some(item => item.type === "truncated")) return items;
  return [{ id: "incomplete-history", type: "truncated", title: "", text: "", status: "" }, ...items];
}

function mergeRestoredRun(restored, saved, keyOf) {
  const restoredKeys = new Set(restored.map(keyOf));
  const before = new Map();
  let pending = [];
  for (const item of saved) {
    const key = keyOf(item);
    if (restoredKeys.has(key)) {
      if (pending.length) {
        before.set(key, pending);
        pending = [];
      }
    } else {
      pending.push(item);
    }
  }
  // Use the next shared record as an anchor, keeping the provider's own order and full payloads.
  return [...restored.flatMap(item => [...(before.get(keyOf(item)) ?? []), item]), ...pending];
}

function reviewReportText(report) {
  const notes = report.findings.map(text => "- " + text).join("\n");
  // Markdown ordered lists renumber entries. Keep the criterion numbers as text.
  const checks = report.evidence.flatMap((text, index) =>
    typeof text === "string" ? [(index + 1) + "\\. " + text] : []).join("\n\n");
  return [report.summary, notes, checks].filter(Boolean).join("\n\n");
}

function reviewFinishedAt(attempt) {
  if (attempt.durationMs === undefined && !attempt.interrupted) return;
  if (attempt.finishedAt) return attempt.finishedAt;
  if (attempt.durationMs !== undefined) {
    return new Date(Date.parse(attempt.at) + attempt.durationMs).toISOString();
  }
  return attempt.items.reduce((latest, item) => item.at > latest ? item.at : latest, attempt.at);
}

function stageWork(task) {
  const attempts = [];
  const active = new Map();
  for (const [index, event] of task.history.entries()) {
    const run = event.expertStageRun;
    if (!run) {
      const previousThread = previousTaskChatThread(event, task);
      // An open stage from an interrupted run cannot claim later activity.
      for (const [address, attempt] of active) {
        const phase = attempt.run.phase;
        if (event.action === "run-log" && event.actor === "agent" && phase === "work" &&
            attempt.threadIds.has(event.runThreadId ?? task.codexThreadId)) {
          attempt.runEnded = true;
        }
        const planChanged = event.action === "expert-plan" && (!event.expertPhase || event.expertPhase === phase);
        if (planChanged || (event.action === "progress" && event.to === "ready") ||
            ["start", "submit", "pause", "resume", "block", "cancel",
          "return-to-draft", "request-changes", "review-approve", "accept"].includes(event.action)) {
          attempt.until ??= event.at;
          active.delete(address);
        } else if (previousThread && attempt.threadIds.has(previousThread)) {
          // Bound activity stops here unless the same stage session is confirmed again.
          attempt.until ??= event.at;
        }
      }
      if (event.action === "expert-plan") {
        for (const attempt of attempts) {
          if (attempt.previousPlan || (event.expertPhase && event.expertPhase !== attempt.run.phase)) continue;
          attempt.previousPlan = true;
          const schemas = event.previousStageOutputs;
          if (schemas && Object.hasOwn(schemas, attempt.run.key)) {
            attempt.previousOutputSchema = schemas[attempt.run.key];
          }
        }
      }
      continue;
    }

    const address = run.phase + ":" + run.key;
    let attempt = active.get(address);
    const specialistChanged = run.agentId && attempt?.agentId && run.agentId !== attempt.agentId;
    const sameSession = attempt?.run.sessionId && run.sessionId === attempt.run.sessionId &&
      run.targetHead === attempt.run.targetHead && !specialistChanged;
    if (sameSession && run.state === "running") {
      if (run.threadId) attempt.threadIds.add(run.threadId);
      attempt.agentId ??= run.agentId;
      attempt.start ??= event.expertStageStart;
      attempt.until = undefined;
      attempt.runEnded = false;
      continue;
    }
    if (attempt) {
      if (sameSession) {
        if (run.threadId) attempt.threadIds.add(run.threadId);
        attempt.until = event.at;
      } else {
        attempt.until ??= event.at;
      }
      active.delete(address);
    }
    const differentBinding = attempt && !sameSession &&
      (specialistChanged || (run.threadId && !attempt.threadIds.has(run.threadId)) ||
        run.targetHead !== attempt.run.targetHead ||
        (run.sessionId && attempt.run.sessionId && run.sessionId !== attempt.run.sessionId));
    if (run.state === "running" || !attempt || differentBinding) {
      attempt = {
        address, run, agentId: run.agentId, at: event.at, sequence: index + 1,
        actor: event.actor, start: event.expertStageStart, threadIds: new Set(run.threadId ? [run.threadId] : []),
      };
      attempts.push(attempt);
    }
    if (run.state === "running") active.set(address, attempt);
    else {
      attempt.finish = { run, at: event.at, sequence: index + 1 };
      attempt.agentId ??= run.agentId;
    }
  }

  for (const attempt of attempts) {
    const plan = !attempt.previousPlan && task.expertTeam?.[attempt.run.phase];
    attempt.definition = plan ? plan.stages.find(stage => stage.key === attempt.run.key) : undefined;
  }

  function render() {
    const groups = new Map();
    const assignments = new Map();
    const executor = Map.groupBy((saved.work ?? []).filter(item => !item.stageChild), item => item.stageSessionId);
    for (const phase of ["work", "review"]) {
      for (const item of [...(saved[phase] ?? []), ...(recent[phase] ?? [])]) {
        if (!item.stageChild && item.type === "collabAgentToolCall" && item.status === "completed" && item.at) {
          let data;
          try {
            data = JSON.parse(item.text);
          } catch {
            continue;
          }
          if (["followupTask", "resumeAgent", "sendInput"].includes(data?.tool ?? item.title) &&
              typeof data?.prompt === "string" && data.prompt.trim() && Array.isArray(data.receiverThreadIds)) {
            for (const child of data.receiverThreadIds) {
              const key = JSON.stringify([phase, child]);
              const calls = assignments.get(key) ?? new Map();
              calls.set(JSON.stringify([item.threadId, item.id]), { item, prompt: data.prompt.trim() });
              assignments.set(key, calls);
            }
          }
        }
        if (!item.stageChild || !item.threadId) continue;
        const key = JSON.stringify([phase, item.stageSessionId, item.threadId]);
        const group = groups.get(key) ?? { phase, items: new Map() };
        const previous = group.items.get(item.id);
        if (!previous || (previous.status === "inProgress" && item.status !== "inProgress")) {
          group.items.set(item.id, item);
        }
        groups.set(key, group);
      }
    }
    const blocks = new Map();
    const byAgent = Map.groupBy(attempts.filter(attempt => attempt.agentId), attempt =>
      JSON.stringify([attempt.run.phase, attempt.run.sessionId, attempt.agentId]));
    for (const [key, group] of groups) {
      const entries = [...group.items.values()];
      const first = entries[0];
      const bindings = byAgent.get(key) ?? attempts.filter(attempt => !first.stageSessionId &&
        attempt.run.phase === group.phase && attempt.agentId === first.threadId);
      if (!bindings.length) {
        blocks.set(key, group);
        continue;
      }
      // In provider order, a new assignment can arrive before the board records the binding.
      // Keep its following messages with that attempt, even when a provider omits timestamps.
      const starts = [0];
      let incomplete = false;
      const calls = assignments.get(JSON.stringify([group.phase, first.threadId]));
      for (let index = 1; index < bindings.length; index++) {
        const attempt = bindings[index];
        const previous = bindings[index - 1];
        const boundary = previous.finish?.at ?? previous.until;
        const begin = starts[index - 1];
        const dated = entries.findIndex((item, position) => position >= begin && item.at && item.at >= attempt.at);
        const earliest = dated < 0 ? entries.length : dated;
        const prompts = [];
        for (let position = begin + 1; position < earliest; position++) {
          const item = entries[position];
          if (boundary && item.at && item.at < boundary) {
            prompts.length = 0;
          } else if (item.type === "userMessage") {
            prompts.push(position);
          }
        }
        const upper = attempt.finish?.at ?? attempt.until ?? bindings[index + 1]?.at;
        const assignment = [...(calls?.values() ?? [])].filter(({ item }) =>
          boundary && item.at >= boundary && (!upper || item.at <= upper) &&
          (!attempt.threadIds.size || attempt.threadIds.has(item.threadId)) &&
          (!item.stageSessionId || item.stageSessionId === attempt.run.sessionId))
          .sort((left, right) => left.item.at.localeCompare(right.item.at))[0];
        const matches = assignment ? prompts.filter(position => entries[position].text.trim() === assignment.prompt) : [];
        if (matches.length === 1) {
          starts.push(matches[0]);
        } else if (dated >= 0) {
          const turnId = entries[dated].providerTurnId;
          starts.push(prompts.findLast(position => turnId && entries[position].providerTurnId === turnId) ??
            prompts.at(-1) ?? earliest);
        } else if (!prompts.length) {
          starts.push(earliest);
        } else {
          incomplete = true;
          break;
        }
      }
      if (incomplete) {
        blocks.set(key, { ...group, incomplete });
        continue;
      }
      for (const [index, attempt] of bindings.entries()) {
        const records = entries.slice(starts[index], starts[index + 1]);
        blocks.set("attempt:" + attempt.sequence, {
          phase: group.phase,
          attempt,
          items: new Map(records.map(item => [item.id, item])),
        });
      }
    }
    for (const attempt of attempts) {
      const key = "attempt:" + attempt.sequence;
      const savedResult = attempt.finish?.run;
      if (!blocks.has(key) && (savedResult?.result || Object.keys(savedResult?.outputs ?? {}).length)) {
        blocks.set(key, { phase: attempt.run.phase, attempt, items: new Map() });
      }
    }
    tracker.onChange?.(blocks, executor);
  }

  const project = frame.project;
  const recent = {};
  let saved = {};
  let request;
  let dirty = false;
  function refresh() {
    if (!api.stageRunHistory || request || !tracker.isConnected?.()) return;
    dirty = false;
    request = api.stageRunHistory(task.id).then(result => {
      if (!result.ok || project !== frame.project || !tracker.isConnected?.()) return;
      saved = result.data;
      render();
    }).catch(() => {
      // Keep available entries and the stage result if the journal cannot be read.
    }).finally(() => {
      request = undefined;
      if (dirty && project === frame.project && tracker.isConnected?.()) refresh();
    });
  }
  const tracker = {
    attempts,
    refresh,
    saved: () => saved,
    restoreSaved(history) {
      if (history) saved = history;
    },
    update(phase, items) {
      recent[phase] = items;
      dirty = true;
      render();
      refresh();
    },
    updateReview(reviews) {
      const runs = reviews.map(run => ({ at: run.at, until: reviewFinishedAt(run) }));
      for (const attempt of attempts) {
        if (attempt.run.phase !== "review") continue;
        const run = runs.findLast(run => run.at <= attempt.at);
        attempt.runEnded = Boolean(run?.until && attempt.at <= run.until);
      }
      tracker.update("review", reviews.flatMap(run => run.items));
    },
  };
  return tracker;
}

function draftDiscussionPhase(state) {
  if (state?.phase === "failed" && (state.reason === "Codex did not complete the reply." ||
      (state.managerReply !== undefined && state.reason === "Codex returned an invalid task discussion result."))) {
    return state.readOnlyReplay || state.timeoutReplay || state.replayInput ? "interrupted" : "queued";
  }
  return state?.phase;
}

function taskChat(task, discussionHandoff, previousWork, questionSequence) {
  const stages = stageWork(task);
  const project = frame.project;
  const key = project + "\0" + task.id;
  const latestReply = task.history.findLast(event => event.chat && event.actor === "agent")?.chat;
  let draft = chatDrafts.get(key);
  if (!draft) {
    draft = { text: "", files: [] };
    chatDrafts.set(key, draft);
  }
  const outgoing = draft.outgoing ??= new Map();
  for (const event of task.history) {
    if (event.actor !== "user") continue;
    const message = outgoing.get(event.chat?.requestId);
    if (!message) continue;
    confirmTaskChatMessage(draft, message);
    outgoing.delete(message.id);
  }
  const savedRuns = draft.savedRuns ??= new Map();
  for (const sequence of savedRuns.keys()) {
    if (sequence <= task.history.length) savedRuns.delete(sequence);
  }
  const area = element("section", undefined, "task-chat");
  bindLocalized(area, "aria-label", () => t("ui.agent_chat_065b4b62"), true);
  const header = element("div", undefined, "chat-header");
  const tabs = element("div", undefined, "board-chat-views");
  header.append(tabs);
  area.append(header);
  const list = element("ol", undefined, "chat-log task-dialogue");
  const messageWidths = userMessageWidths(list);
  bindLocalized(list, "aria-label", () => t("ui.messages_e8e13717"), true);
  list.tabIndex = 0;
  const work = element("ol", undefined, "chat-log task-work");
  work.hidden = true;
  bindLocalized(work, "aria-label", () => t("ui.work_activity_e01957b7"), true);
  work.tabIndex = 0;
  const workViewport = chatViewport(work);
  let hasReviewHistory = task.status === "review" ||
    task.history.some(event => ["submit", "request-changes"].includes(event.action) || event.actor === "reviewer");
  // Preserve loaded pages on refresh and immediate reopen without retaining every card's transcript.
  if (lastTaskReview?.key !== key) {
    lastTaskReview = { key, attempts: new Map() };
  }
  const review = lastTaskReview;
  const workRows = new Map();
  const workLogs = new Map();
  const rank = (at, ...order) => [Date.parse(at) || 0, ...order];
  function compareRank(left, right) {
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
      const difference = (left[index] ?? 0) - (right[index] ?? 0);
      if (difference) return difference;
    }
    return 0;
  }
  function placeWork(row, key, order) {
    row.dataset.chatAnchor = key;
    workRows.set(row, order);
  }
  function marker(key, order, at, actor, label, text, body = chatText) {
    const row = element("li", undefined, "chat-entry chat-event");
    row.dataset.actor = actor;
    row.append(element("span", label, "chat-action"));
    if (text) row.append(body(text, { taskId: task.id, reviewer: actor === "reviewer" }));
    appendChatTime(row, at);
    placeWork(row, key, order);
    return row;
  }
  const workHistory = draft.workHistory ??= {};
  if (lastTaskRuns?.key !== key) lastTaskRuns = { key, restoredRuns: new Map() };
  const { restoredRuns } = lastTaskRuns;
  let pendingViewport = previousWork?.viewport;
  if (!pendingViewport && workHistory.position) pendingViewport = { position: workHistory.position };
  area.disposeWork = () => {
    messageWidths.disconnect();
    workHistory.position = pendingViewport?.position ?? workViewport.snapshotPosition();
    workViewport.dispose();
    stages.isConnected = undefined;
    stages.onChange = undefined;
  };
  area.snapshotWork = () => ({
    viewport: pendingViewport ?? workViewport.snapshot(),
    stageHistory: stages?.saved(),
    focusedFold: work.contains(document.activeElement) && document.activeElement.matches("summary")
      ? document.activeElement.parentElement.dataset.item
      : undefined,
  });
  function registerWorkLog(row, key, items, order, render, version) {
    row.dataset.chatAnchor = key;
    const state = workLogs.get(row);
    if (!state || state.version !== version || state.items.length !== items.length ||
        items.some((item, index) => item !== state.items[index])) {
      render(row, items);
      workLogs.set(row, { items, version });
    }
    workRows.set(row, order);
  }

  function layoutWork() {
    const rows = [...workRows.keys()].sort((left, right) => compareRank(workRows.get(left), workRows.get(right)));
    let next = emptyWork;
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index];
      if (row.parentElement !== work || row.nextSibling !== next) {
        work.insertBefore(row, next);
      }
      next = row;
    }
    emptyWork.hidden = rows.some(row => !row.hidden);
  }

  const executorLogs = new Map();
  let executorJournal = new Map();
  function registerExecutorLog(log, key, items, at, sequence, durationMs) {
    const source = { key, items, at, sequence, durationMs };
    executorLogs.set(log, source);
    renderExecutorLog(log, source);
  }

  function renderExecutorLog(log, { key, items: preview, at, sequence, durationMs }) {
    const session = preview.find(item => item.stageSessionId)?.stageSessionId;
    const journal = sequence === undefined ? undefined : executorJournal.get(session);
    const fullJournal = journal?.some(item => item.type === "userMessage");
    const thread = journal?.find(item => item.threadId)?.threadId;
    const saved = fullJournal ? preview.filter(item => item.type !== "truncated") : preview;
    const records = journal?.length ? mergeRestoredRun(journal, saved, item => itemKey(item, thread)) : preview;
    const incomplete = sequence !== undefined && !records.some(item => item.type === "userMessage");
    const stageTitles = stages.attempts
      .filter(attempt => session && attempt.run.sessionId === session && !attempt.agentId)
      .map(attempt => attempt.start?.stageTitle ?? attempt.definition?.title ?? attempt.run.key);
    const items = runHistoryItems(records, incomplete);
    const start = items.find(item => item.at)?.at ??
      (durationMs === undefined ? at : new Date(Date.parse(at) - durationMs).toISOString());
    registerWorkLog(log, key, items, rank(start, sequence ?? task.history.length + 1), (row, group) => {
      renderRunActivity(row, group, false, durationMs, task.id, {
        taskId: task.id,
        taskWork: true,
        workAuthor: () => [
          t("ui.executor_92197b27"),
          ...new Set(stageTitles),
          sequence === undefined ? "" : "#" + sequence,
        ].filter(Boolean).join(" · "),
        taskRunImages: viewedRunImages(group),
      });
    });
  }
  const savedWork = [];
  const stageLogs = new Map();
  stages.isConnected = () => area.isConnected && !work.hidden;
  stages.onChange = (groups, journals) => {
    executorJournal = journals;
    for (const [key, row] of stageLogs) {
      if (groups.has(key)) continue;
      stageLogs.delete(key);
      workLogs.delete(row);
      workRows.delete(row);
      for (const tile of row.querySelectorAll(".chat-attachment")) chatPreviews.unobserve(tile);
      releaseLocalizedTree(row);
      row.remove();
    }
    for (const [key, { phase, items, attempt, incomplete }] of groups) {
      const entries = [...items.values()];
      const first = entries[0];
      if (!first && !attempt?.finish) continue;
      const log = stageLogs.get(key) ?? element("li", undefined, "chat-run");
      log.dataset.actor = "expert";
      stageLogs.set(key, log);
      const start = first?.at ?? entries.find(item => item.at)?.at ?? attempt?.at ?? task.createdAt;
      const author = () => [
        attempt?.start?.expertName ?? attempt?.definition?.expertId ?? t("ui.agent_262834de"),
        attempt && (attempt.start?.stageTitle ?? attempt.definition?.title ?? attempt.run.key),
        attempt ? "#" + attempt.sequence : first?.threadId,
      ].filter(Boolean).join(" · ");
      const ended = attempt?.runEnded || attempt?.until || attempt?.finish;
      const group = runHistoryItems(entries, incomplete || (first?.type !== "userMessage" && Boolean(ended)));
      registerWorkLog(log, "stage-run:" + key, group, rank(start), (row, activity) => {
        renderRunActivity(row, activity, false, undefined, task.id, {
          taskId: task.id,
          taskWork: true,
          reviewer: phase === "review",
          workAuthor: author,
          stageAttemptFor: () => attempt,
          savedStageAttempt: attempt,
          taskRunImages: viewedRunImages(activity),
        });
      }, Boolean(attempt?.runEnded));
    }
    if (!work.hidden) workViewport.update(() => {
      for (const [log, source] of executorLogs) renderExecutorLog(log, source);
      layoutWork();
    }, true);
  };
  const savedStageItems = new Map();
  const files = new Map(task.attachments.map(file => [file.file, file]));
  const events = task.history.map((event, index) => ({ event, index }));
  if (task.questions.length) events.splice(1, 0, {
    event: { at: task.createdAt, actor: "agent", action: "questions", text: task.questions.join("\n\n") },
  });
  const missingRuns = new Map();
  const locale = localization.locale;
  const dayFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  const historyKey = index => String(index + 1).padStart(12, "0");
  const itemKey = (item, threadId) => {
    // App Server item IDs belong to a thread. Local error counters restart with the session.
    const scope = item.id.startsWith("provider-error:") ? item.stageSessionId : undefined;
    return JSON.stringify([item.threadId ?? threadId, item.id, scope]);
  };
  const savedItems = new Set();
  const runThreads = new Map();
  const managerQuestionsByTurn = new Map();
  let turnQuestions = [];
  let historyThread = task.codexThreadId;
  for (let index = task.history.length - 1; index >= 0; index--) {
    const event = task.history[index];
    if (event.action === "run-log") runThreads.set(index, event.runThreadId ?? historyThread);
    historyThread = previousTaskChatThread(event, task) ?? historyThread;
    if (event.action === "coordination" && event.messageKind === "question" && event.actor === "agent" &&
        event.expertMessage?.to === "manager" && event.expertMessage.from === task.id && event.text?.trim()) {
      turnQuestions.push(event.text.trim());
    }
    // Legacy chat prose and its corresponding mail can be saved in either order.
    if (taskDialogueTurnStart(event) || index === 0) {
      if (turnQuestions.length) {
        managerQuestionsByTurn.set(index, turnQuestions);
      }
      turnQuestions = [];
    }
  }
  const reviewDecisions = [];
  const submissions = [];
  let submissionSequence = 0;
  const addSavedItems = (items, threadId) => items.filter(item => {
    if (item.stageChild) return false;
    if (item.type === "truncated") return true;
    const key = itemKey(item, threadId);
    if (savedItems.has(key)) return false;
    savedItems.add(key);
    return true;
  });
  let day;
  let lastMessage;
  let lastMessageIndex = -1;
  const savedReplyTimes = new Set();
  let latestOwnerQuestion;
  let notificationQuestion;
  const openOwnerQuestions = new Set(task.openOwnerQuestionSequences);
  const linkedAnswers = new Map();
  for (const event of task.history) {
    const mail = event.expertMessage;
    if (mail?.ownerAnswerSequence && mail.replyTo) {
      linkedAnswers.set(mail.ownerAnswerSequence, mail.replyTo);
    }
  }
  let managerQuestions = [];
  for (const { event, index } of events) {
    const returned = event.actor === "reviewer" && event.action === "request-changes";
    const questionMail = event.action === "coordination" && event.messageKind === "question"
      ? event.expertMessage : undefined;
    const ownerQuestion = event.ownerQuestion || (questionMail?.to === "owner" && questionMail.from !== "owner");
    const selectedQuestion = ownerQuestion && index + 1 === questionSequence && Boolean(event.text?.trim());
    if (taskDialogueTurnStart(event) || index === 0) {
      managerQuestions = managerQuestionsByTurn.get(index) ?? [];
    }
    let managerReply = false;
    if (event.action === "chat" && event.actor === "agent") {
      const audience = event.chat?.dialogueAudience;
      managerReply = !ownerQuestion && (audience === "manager" ||
        (audience === undefined && repeatsLegacyManagerQuestion(event.text, managerQuestions)));
    }
    const conversation = ["chat", "comment", "questions"].includes(event.action) || returned || ownerQuestion;
    if (event.expertMessage && !ownerQuestion && event.action !== "chat") continue;

    if (stages && event.action === "run-log" && event.run?.length) savedStageItems.set(index, event.run);
    const eventKey = historyKey(index);
    if (event.action === "submit") {
      submissionSequence = index + 1;
      submissions.push({ sequence: submissionSequence, at: event.at });
    }
    if (event.action === "request-changes" ||
        (event.actor === "reviewer" && ["review-approve", "review-note"].includes(event.action))) {
      const decision = { event, submissionSequence };
      if (event.actor === "reviewer") reviewDecisions.push(decision);
      savedWork.push(() => {
        const authorKey = {
          manager: "ui.project_manager_48697fa0",
          reviewer: "ui.reviewer_50c42665",
          user: "work.owner",
          agent: "ui.agent_262834de",
        }[event.actor];
        const label = () => [t("work." + event.action), authorKey && t(authorKey)].filter(Boolean).join(" · ");
        const row = marker("review-decision:" + eventKey, rank(event.at, index + 1, 1), event.at,
          event.actor, label, event.text, text => reviewerFindings(text, task.id));
        decision.body = event.text ? row.children[1] : undefined;
      });
    }
    const executorEvent = event.action === "run-log" && event.actor === "agent";
    if (executorEvent) {
      const log = element("li", undefined, "chat-run");
      log.hidden = true;
      if (event.run?.length) {
        const items = addSavedItems(event.run, runThreads.get(index));
        if (!items.some(item => item.type === "userMessage") && runThreads.get(index) && event.durationMs !== undefined) {
          missingRuns.set(index, { log, at: event.at, durationMs: event.durationMs, preview: items });
        }
        if (items.length) {
          savedWork.push(() => registerExecutorLog(
            log, "run:" + eventKey, items, event.at, index + 1, event.durationMs,
          ));
        }
      } else if (runThreads.get(index) && event.durationMs !== undefined) {
        missingRuns.set(index, { log, at: event.at, durationMs: event.durationMs });
        savedWork.push(() => registerExecutorLog(log, "run:" + eventKey, [], event.at, index + 1, event.durationMs));
      }
    }
    if (!conversation) continue;
    if (event.action === "chat" && event.actor === "agent" && event.run?.length) {
      const log = element("li", undefined, "chat-run");
      savedWork.push(() => {
        registerWorkLog(log, "discussion:" + eventKey, event.run, rank(event.at, index + 1), (row, items) => {
          renderRunActivity(row, items, false, event.durationMs, task.id, {
            taskId: task.id,
            taskWork: true,
            discussionRun: true,
            workAuthor: () => t("ui.agent_262834de"),
          });
        });
      });
    }
    if (event.chat) {
      lastMessage = event;
      lastMessageIndex = index;
    }
    if (managerReply) continue;
    if (event.chat && event.actor === "agent" && event.at) savedReplyTimes.add(event.at);
    const timestamp = new Date(event.at);
    const eventDay = !event.at || Number.isNaN(+timestamp) ? "" : dayFormat.format(timestamp);
    if (conversation && eventDay && eventDay !== day) {
      day = eventDay;
      const divider = element("li", undefined, "chat-day");
      divider.append(element("span", () => new Intl.DateTimeFormat(localization.locale, { dateStyle: "medium" }).format(timestamp)));
      list.append(divider);
    }
    const attachments = chatEventAttachments(event, files);
    const author = () => event.actor === "manager" ? t("ui.project_manager_48697fa0") :
      event.actor === "reviewer" ? t("ui.reviewer_50c42665") :
      event.actor === "user" ? t("ui.you_05444001") : t("ui.agent_262834de");

    const entry = element("li", undefined, "chat-entry");
    entry.dataset.actor = event.actor;
    const coordination = returned || ownerQuestion || (event.actor === "manager" && event.text);
    entry.append(element("span", author, "chat-author"));
    if (ownerQuestion || (event.action === "chat" && event.actor === "user")) {
      const sequence = event.expertMessage?.replyTo ?? linkedAnswers.get(index + 1);
      const reference = () => sequence
        ? "#" + (index + 1) + " · " + t("ui.internal_reply", { sequence })
        : "#" + (index + 1);
      entry.append(element("span", reference, "chat-reference"));
    }
    if (task.unavailableChat === index) {
      entry.append(element("span", () => task.unavailableChatReason || t("task_chat.unavailable_settings"), "chat-status"));
    } else if (task.pendingLimitChat?.includes(index)) {
      entry.append(element("span", () => t("task_chat.waiting_for_limit"), "chat-status"));
    }
    if (attachments.length) {
      const images = attachments.filter(isImageAttachment);
      const tiles = element("div", undefined, "chat-attachments");
      for (const file of attachments) {
        const tile = button("", async () => {
          const index = images.indexOf(file);
          if (index >= 0) {
            openImagePreview(task.id, images, index, tile.querySelector("img")?.src);
            return;
          }
          const result = await api.saveAttachment(task.id, file.file, file.name);
          if (!result.ok) notice(boardError(result.error));
        }, "quiet chat-attachment");
        const label = file.link || isImageAttachment(file) ? t("ui.view_7aa05de3") : t("ui.save_ceeee51c");
        if (file.link) tile.title = file.link.path;
        controlLabelForIcon(tile, label + file.name);
        tile.replaceChildren(icon("attachment"), element("span", file.name), element("small", " / " + file.bytes + " B"));
        if (isImageAttachment(file)) {
          tile.dataset.task = task.id;
          tile.dataset.file = file.file;
          chatPreviews.observe(tile);
        }
        tiles.append(tile);
      }
      entry.append(tiles);
    }
    if (event.text && !(event.action === "attach" && attachments.length)) {
      const text = event.text;
      const body = returned ? reviewerFindings(text, task.id) :
        chatText(text, { taskId: task.id, coordination, agent: event.action === "chat" && event.actor === "agent" });
      entry.append(body);
      if (event.actor === "user") messageWidths.observe(body);
    }
    appendChatTime(entry, event.at);
    list.append(entry);
    if (openOwnerQuestions.has(index + 1) || selectedQuestion) latestOwnerQuestion = entry;
    if (selectedQuestion) {
      entry.classList.add("chat-notification-source");
      entry.tabIndex = -1;
      notificationQuestion = entry;
    }
  }
  const renderedRestoredRuns = new Set();
  function renderRestoredRuns(itemsAt) {
    let lastRestored;
    for (const [index, { log, at, durationMs, preview = [] }] of missingRuns) {
      const restoredItems = itemsAt(index) ?? [];
      if (renderedRestoredRuns.has(index) || !restoredItems.length) continue;
      restoredRuns.set(index, { at, durationMs, items: restoredItems });
      renderedRestoredRuns.add(index);
      if (stages) savedStageItems.set(index, restoredItems);
      const thread = runThreads.get(index);
      const saved = preview.filter(item => item.type !== "truncated");
      const items = mergeRestoredRun(restoredItems, saved, item => itemKey(item, thread)).filter(item => !item.stageChild);
      for (const item of items) savedItems.add(itemKey(item, thread));
      if (!items.length) continue;
      registerExecutorLog(log, "run:" + historyKey(index), items, at, index + 1, durationMs);
      lastRestored = log;
    }
    return lastRestored;
  }
  for (const [index, entry] of restoredRuns) {
    const run = missingRuns.get(index);
    if (!run || run.at !== entry.at || run.durationMs !== entry.durationMs) restoredRuns.delete(index);
  }
  if (restoredRuns.size) savedWork.push(() => renderRestoredRuns(index => restoredRuns.get(index)?.items));
  const workControls = element("li", undefined, "task-work-controls");
  if ([...missingRuns.keys()].some(index => !restoredRuns.has(index))) {
    const status = element("span", undefined, "muted");
    status.setAttribute("role", "status");
    const load = button(() => t("ui.load_codex_activity_4ba86e2d"), async () => {
      load.disabled = true;
      bindLocalized(status, "textContent", () => t("ui.loading_4f987027"));
      try {
        const result = await api.taskRunHistory(task.id);
        if (!area.isConnected || frame.project !== project) return;
        if (!result.ok) throw new Error(boardError(result.error));
        let lastRestored;
        workViewport.update(() => {
          lastRestored = renderRestoredRuns(index => result.data[index]);
          layoutWork();
          if (renderedRestoredRuns.size === missingRuns.size) {
            releaseLocalizedTree(load);
            load.remove();
          }
        }, true);
        renderLiveStageWork();
        renderLiveWork();
        const restored = renderedRestoredRuns.size;
        bindLocalized(status, "textContent", () => restored === missingRuns.size ? "" : restored
          ? t("ui.some_runs_are_unavailable_in_the_saved_codex_cha_7d8bfad3")
          : t("ui.no_activity_for_these_runs_in_the_saved_codex_ch_261837a1"));
        lastRestored?.querySelector("summary")?.focus({ preventScroll: true });
      } catch (error) {
        if (area.isConnected && frame.project === project) {
          bindLocalized(status, "textContent", () => t("ui.could_not_load_the_codex_activity_5cf03362") + error.message);
        }
      } finally {
        load.disabled = false;
      }
    }, "quiet");
    workControls.append(load, status);
  }
  if (workControls.childElementCount) work.prepend(workControls);
  let liveRun = element("li", undefined, "chat-run chat-run-live");
  const handoffLogs = new Map();
  const emptyWork = element("li", () => t("ui.no_task_work"), "muted");
  work.append(liveRun, emptyWork);
  const reviewControls = element("li", undefined, "task-work-controls");
  const reviewStatus = element("span", undefined, "muted");
  reviewStatus.setAttribute("role", "status");
  const olderReviews = button(() => t("work.load_older_reviews"), () => refreshReview(review.before), "quiet");
  olderReviews.hidden = !review.before;
  reviewControls.append(olderReviews, reviewStatus);
  reviewControls.hidden = true;
  work.prepend(reviewControls);
  const reviewNodes = new Map();
  const olderBoundaries = new Map();
  let reviewRequest;
  let reviewDirty = false;

  function renderReviews() {
    for (const attempt of review.attempts.values()) {
      const key = attempt.id;
      const order = review.boundaries.findIndex(boundary => boundary.id === key) + 1;
      const rowKey = "review:" + historyKey(order - 1) + ":";
      const sequence = attempt.submissionSequence ?? submissions.findLast(entry => entry.at <= attempt.at)?.sequence ?? 0;
      const reviewRank = (at, position, sourceTime = 0, index = 0) =>
        rank(at, sequence, 2, order, position, sourceTime, index);
      let node = reviewNodes.get(key);
      if (!node) {
        marker(rowKey + "0:" + key, reviewRank(attempt.at, 0), attempt.at,
          "reviewer", () => t("work.review_started"));
        const log = element("li", undefined, "chat-run");
        log.dataset.actor = "reviewer";
        node = { log };
        reviewNodes.set(key, node);
      }
      if (node.attempt === attempt) continue;
      node.attempt = attempt;
      const entries = reviewerItems(attempt);
      const items = runHistoryItems(entries, node.attempt.durationMs !== undefined && !entries.some(item => item.type === "userMessage"));
      node.report = attempt.report;
      if (!node.report) {
        const answer = attempt.items.findLast(item => item.type === "agentMessage" &&
          item.phase !== "commentary" && item.status === "completed");
        try {
          const parsed = JSON.parse(answer?.text ?? "null");
          if (typeof parsed?.summary === "string") node.report = parsed;
        } catch {
          // Older provider replies may be plain text.
        }
      }
      const report = attempt.report && reviewReportText(attempt.report);
      const reported = report && items.some(item => item.type === "agentMessage" &&
        item.phase !== "commentary" && item.status === "completed");
      const taskRunImages = viewedRunImages(items);
      registerWorkLog(node.log, rowKey + "1:" + key, items, reviewRank(attempt.at, 1), (row, group) => {
        renderRunActivity(row, group, false, undefined, task.id, {
          taskId: task.id,
          taskWork: true,
          reviewer: true,
          reviewerAttempt: key,
          workAuthor: () => t("ui.reviewer_50c42665") + " · #" + order,
          taskRunImages,
        });
      });

      const finishedAt = reviewFinishedAt(attempt);
      if (!finishedAt || node.finish) continue;
      const outcome = attempt.error ? "review_failed" : attempt.interrupted ? "review_interrupted" :
        attempt.report?.needsHuman ? "review_needs_human" : attempt.report?.findings.length ? "review_findings" : "review_finished";
      node.finish = marker(rowKey + "2:" + key, reviewRank(finishedAt, 2), finishedAt, "reviewer",
        () => t("work." + outcome), attempt.error ?? (reported ? undefined : report));
    }

    const usedReports = new Set();
    for (const { event, submissionSequence, body } of reviewDecisions) {
      if (!body) continue;
      const submittedAt = task.history[submissionSequence - 1]?.at ?? "";
      const boundary = review.boundaries?.findLast(attempt => attempt.at >= submittedAt && attempt.at <= event.at &&
        (attempt.submissionSequence === undefined || attempt.submissionSequence === submissionSequence));
      const node = boundary && reviewNodes.get(boundary.id);
      const report = node?.finish && !node.attempt.error && node.report;
      const duplicate = report && (event.action === "request-changes" && Array.isArray(report.findings)
        ? report.findings.join("\n\n").trim() : report.summary.trim()) === event.text.trim();
      body.hidden = Boolean(duplicate && !usedReports.has(node));
      if (body.hidden) usedReports.add(node);
    }

    for (const { reviewTiming: timing } of task.tokenUsage?.reports ?? []) {
      if (!timing) continue;
      const { startedAtMs, durationMs, submissionSequence } = timing;
      const key = "legacy-review:" + submissionSequence + ":" + startedAtMs;
      const logged = review.boundaries?.some(attempt => (attempt.submissionSequence === undefined ||
        attempt.submissionSequence === submissionSequence) &&
        Math.abs(Date.parse(attempt.at) - startedAtMs) < (attempt.submissionSequence === undefined ? 10 : 1));
      if (logged) {
        for (const row of olderBoundaries.get(key) ?? []) {
          row.remove();
          workRows.delete(row);
        }
        olderBoundaries.delete(key);
      } else if (!olderBoundaries.has(key) && review.boundaries) {
        const startedAt = new Date(startedAtMs).toISOString();
        const endedAt = new Date(startedAtMs + durationMs).toISOString();
        olderBoundaries.set(key, [
          marker(key + ":0", rank(startedAt, submissionSequence, 2, 0, 0), startedAt,
            "reviewer", () => t("work.review_started"), t("work.history_incomplete")),
          marker(key + ":1", rank(endedAt, submissionSequence, 2, 0, 1), endedAt,
            "reviewer", () => t("work.review_finished")),
        ]);
      }
    }
    olderReviews.hidden = !review.before;
    reviewControls.hidden = olderReviews.hidden && !reviewStatus.textContent;
    layoutWork();
  }

  async function refreshReview(before) {
    if (!hasReviewHistory || !api.reviewerChat || work.hidden) return;
    if (reviewRequest) {
      reviewDirty = true;
      return;
    }
    olderReviews.disabled = true;
    reviewRequest = api.reviewerChat(task.id, before);
    try {
      const result = await reviewRequest;
      if (!area.isConnected || frame.project !== project) return;
      if (!result.ok) throw new Error(boardError(result.error));
      const overlaps = result.data.attempts.some(attempt => review.attempts.has(attempt.id));
      for (const attempt of result.data.attempts) {
        const cached = review.attempts.get(attempt.id);
        if (!cached || (cached.durationMs === undefined && !cached.interrupted)) review.attempts.set(attempt.id, attempt);
      }
      review.boundaries = result.data.boundaries;
      if (before !== undefined || !overlaps) review.before = result.data.before;
      reviewStatus.textContent = "";
      stages.updateReview([...review.attempts.values()].sort((left, right) => left.at.localeCompare(right.at)));
      if (!work.hidden) workViewport.update(renderReviews, true);
    } catch (error) {
      if (!area.isConnected || frame.project !== project) return;
      bindLocalized(reviewStatus, "textContent", () => t("ui.could_not_load_reviewer_chat_5c01ba32") + error.message);
      reviewControls.hidden = false;
    } finally {
      reviewRequest = undefined;
      olderReviews.disabled = false;
      if (reviewDirty && area.isConnected && frame.project === project) {
        reviewDirty = false;
        void refreshReview();
      }
    }
  }
  area.refreshReview = () => {
    hasReviewHistory = true;
    void refreshReview();
  };
  const turn = element("li", undefined, "chat-turn");
  list.append(turn);
  area.append(list, work);

  const outgoingRows = new Map();
  function renderOutgoing() {
    for (const row of outgoingRows.values()) row.remove();
    outgoingRows.clear();
    for (const message of outgoing.values()) {
      if (message === draft.waitingForSave && message.holdComposer) continue;
      const row = element("li", undefined, "chat-entry");
      row.dataset.actor = "user";
      row.append(element("span", () => t("ui.you_05444001"), "chat-author"));
      if (!message.saved) {
        const status = message.error
          ? element("span", message.error, "chat-status")
          : element("span", () => t("task_chat.sending"), "chat-status");
        status.setAttribute("role", "status");
        row.append(status);
      }
      if (message.attachmentNames.length) {
        const tiles = element("div", undefined, "chat-attachments");
        for (const name of message.attachmentNames) {
          const tile = element("span", undefined, "chat-attachment");
          tile.append(icon("attachment"), element("span", name));
          tiles.append(tile);
        }
        row.append(tiles);
      }
      if (message.text) {
        const text = chatText(message.text, { taskId: task.id });
        row.append(text);
        messageWidths.observe(text);
      }
      if (message.error && !message.saved) {
        const retry = button(() => t("task_chat.retry_send"), () => void submit(undefined, message), "quiet");
        retry.hidden = message.ownerQuestionSequence !== undefined && !openOwnerQuestions.has(message.ownerQuestionSequence);
        retry.disabled = Boolean(draft.saving || draft.stopping);
        row.append(retry);
        row.append(button(() => t("task_chat.dismiss_send"), () => {
          outgoing.delete(message.id);
          area.refreshOutgoing();
        }, "quiet"));
      }
      appendChatTime(row, message.at);
      outgoingRows.set(message, row);
    }
  }

  let liveItems = [];
  function renderLiveStageWork() {
    if (!stages) return;
    const saved = [...savedStageItems.keys()].sort((a, b) => a - b).flatMap(index => savedStageItems.get(index));
    const savedIds = new Set(saved.map(item => item.threadId + "\0" + item.id));
    const pending = [...savedRuns.values()].flatMap(run => run.items);
    const live = [...pending, ...liveItems].filter(item => !savedIds.has(item.threadId + "\0" + item.id));
    stages.update("work", [...saved, ...live]);
  }
  function renderLiveWork() {
    // A save receipt can reach the window before its card history is refreshed.
    // Steered replies already arrive through the executor's run stream.
    // Standalone discussions run in a separate provider session.
    const threadId = frame.runActivityThreads?.[task.id];
    const seen = new Set();
    const visible = (source, sourceThread) => source.filter(item => {
      const key = itemKey(item, sourceThread);
      if (item.stageChild || savedItems.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    workViewport.update(() => {
      const at = new Date().toISOString();
      for (const saved of savedRuns.values()) {
        let handoffLog = handoffLogs.get(saved.sequence);
        if (!handoffLog) {
          handoffLog = liveRun;
          handoffLog.classList.remove("chat-run-live");
          handoffLogs.set(saved.sequence, handoffLog);
          liveRun = element("li", undefined, "chat-run chat-run-live");
        }
        registerExecutorLog(handoffLog, "run:" + historyKey(saved.sequence - 1),
          visible(saved.items, saved.threadId), at, saved.sequence, saved.durationMs);
      }
      registerExecutorLog(liveRun, "run:live", visible(liveItems, threadId ?? task.codexThreadId), at);
      layoutWork();
    }, true);
  }
  area.updateRun = (items = []) => {
    liveItems = items;
    renderLiveStageWork();
    if (!work.hidden) renderLiveWork();
  };
  if (discussionHandoff?.revision > task.revision) area.discussionHandoff = discussionHandoff;
  area.updateDiscussion = () => {
    const items = area.discussionHandoff?.items ?? frame.discussionActivity?.[task.id];
    const savedReply = items?.some(item =>
      item.type === "agentMessage" && item.phase === "final_answer" && savedReplyTimes.has(item.at));
    for (const [message, row] of outgoingRows) {
      // Activity already visible before an unconfirmed send belongs to the previous turn.
      const afterTurn = !message.saved && Boolean(items) && !savedReply;
      const position = turn.compareDocumentPosition(row);
      const onCorrectSide = position & (afterTurn ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING);
      if (row.parentNode === list && onCorrectSide) continue;
      if (afterTurn) list.append(row);
      else turn.before(row);
    }
    renderChatTurn(list, draft, savedReply ? undefined : items, task.id, task.status === "draft");
  };
  stages?.restoreSaved(previousWork?.stageHistory);
  area.updateRun(frame.runActivity?.[task.id]);
  renderOutgoing();
  area.updateDiscussion();

  const composer = element("form", undefined, "chat-composer");
  const input = element("textarea");
  input.id = "task-chat-input";
  input.rows = 2;
  input.value = draft.text;
  bindLocalized(input, "placeholder", () => t("ui.message_the_agent_a84e2133"));
  input.setAttribute("aria-label", input.placeholder);
  const fileInput = element("input");
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.hidden = true;
  const pendingFiles = element("ul", undefined, "draft-attachments");
  const quotes = draft.quotes ??= [];
  const quoteDraft = chatQuoteDraft({
    panel: area,
    input,
    logs: [list, work],
    quotes,
    locked: () => input.readOnly,
    changed: sync,
    focusComposer: () => {
      selectView("dialogue");
      input.focus();
    },
  });
  const controls = element("div", undefined, "chat-controls");
  const feedback = element("p", undefined, "chat-status");
  feedback.setAttribute("role", "status");
  const retryReply = button(() => t("task_chat.retry_reply"), () => {
    if (!retryReply.disabled) void submit(task.unavailableChat ?? lastMessageIndex);
  }, "quiet chat-retry-reply");
  const send = element("button", undefined, "button primary chat-send");
  send.type = "submit";
  const attach = button("", () => fileInput.click(), "quiet chat-add");
  attach.append(icon("add"));
  controlLabelForIcon(attach, () => t("ui.attach_files_792aed0d"));
  const microphone = button("", () => {
    input.focus();
    bindLocalized(feedback, "textContent", () => api.isWindows
      ? t("ui.press_win_h_to_start_windows_voice_typing_39244c53")
      : t("ui.start_system_dictation_while_this_field_is_focus_f77f00e3"));
    feedback.hidden = false;
  }, "quiet chat-mic");
  microphone.append(icon("mic"));
  controlLabelForIcon(microphone, () => t("ui.voice_input_a05b7480"));
  controls.append(attach, microphone, retryReply);
  const discussionPhase = draftDiscussionPhase(task.draftDiscussion);
  const agentDraft = !manualBoard() && task.status === "draft";
  const canStartReview = !discussionPhase && !task.deferredOwnerQuestions?.length &&
    task.awaitingAnswer !== true && !hasDraftConfirmation(task);
  function draftReviewButton(retry) {
    const control = button(() => t(retry ? "draft_discussion.retry" : "draft_discussion.start"), async () => {
      control.disabled = true;
      draft.error = "";
      try {
        const result = await api.retryDraftDiscussion(task.id, !retry);
        if (!result.ok) draft.error = boardError(result.error);
      } catch (error) {
        draft.error = error.message;
      } finally {
        control.disabled = false;
        if (frame.project === project && sheet.open && sheetKind === "task" && taskInSheet?.id === task.id) {
          await showTask(task.id);
        }
      }
    }, "quiet");
    return control;
  }
  if (agentDraft && canStartReview && !frame.replyingTasks?.includes(task.id)) {
    controls.append(draftReviewButton(false));
  }
  controls.append(send);
  const canAnswer = ["ready", "in_progress", "blocked", "review"].includes(task.status);
  if ((canAnswer && openOwnerQuestions.size) || draft.ownerQuestionSequence !== undefined) {
    const target = element("select", undefined, "owner-question-select");
    target.setAttribute("aria-label", t("task_question.needs_answer"));
    target.style.maxWidth = "100%";
    target.add(new Option(t("ui.dialogue_e154ab04"), ""));
    if (draft.ownerQuestionSequence !== undefined && !openOwnerQuestions.has(draft.ownerQuestionSequence)) {
      const sequence = draft.ownerQuestionSequence;
      const closed = new Option(t("ui.internal_reply", { sequence }) + " · " + t("ui.this_question_is_closed_82e54086"), String(sequence));
      closed.disabled = true;
      target.add(closed);
    }
    for (const sequence of openOwnerQuestions) {
      const question = task.history[sequence - 1];
      target.add(new Option(t("ui.internal_reply", { sequence }) + " · " + question.text, String(sequence)));
    }
    target.value = String(draft.ownerQuestionSequence ?? "");
    target.addEventListener("change", () => {
      draft.ownerQuestionSequence = [...openOwnerQuestions].find(sequence => String(sequence) === target.value);
      sync();
    });
    composer.append(target);
  }
  composer.append(quoteDraft.root, pendingFiles, input, fileInput, controls, feedback);
  if (agentDraft && (discussionPhase === "failed" || discussionPhase === "recovering" || discussionPhase === "interrupted")) {
    const phase = discussionPhase;
    const reason = task.draftDiscussion?.reason;
    const discussion = element("div", undefined, "chat-status");
    discussion.setAttribute("role", "status");
    discussion.append(element("span", () => phase === "recovering"
      ? t(reason === "unlinked" ? "draft_discussion.recovering_unlinked" : "draft_discussion.recovering_unconfirmed")
      : t("draft_discussion." + phase, { reason })));
    if (phase === "recovering") {
      if (!task.draftDiscussion.usageRecovery) {
        const retry = button(() => t("draft_discussion.retry"), () => {}, "quiet");
        retry.disabled = true;
        discussion.append(" ", retry);
      }
    } else if (!frame.replyingTasks?.includes(task.id)) {
      discussion.append(" ", draftReviewButton(true));
    }
    composer.prepend(discussion);
  }
  area.append(composer);

  const views = [
    ["dialogue", "ui.dialogue_e154ab04", list],
    ["work", "ui.work_activity_e01957b7", work],
  ].map(([name, label, panel]) => {
    const control = button(() => t(label), () => selectView(name), "quiet");
    control.setAttribute("aria-controls", panel.id = "task-chat-" + name);
    tabs.append(control);
    return { name, control, panel };
  });
  list.addEventListener("scroll", () => {
    if (list.hidden) return;
    draft.scroll = list.scrollHeight - list.clientHeight - list.scrollTop > 8 ? list.scrollTop : undefined;
  });
  function selectView(name) {
    if (name !== "work" && !work.hidden) workViewport.remember();
    quoteDraft.close();
    draft.view = name;
    composer.hidden = name !== "dialogue";
    for (const view of views) {
      view.panel.hidden = view.name !== name;
      view.control.setAttribute("aria-pressed", String(!view.panel.hidden));
    }
    if (name === "work") {
      const wasDetached = !area.isConnected;
      for (const render of savedWork.splice(0)) render();
      renderReviews();
      renderLiveStageWork();
      renderLiveWork();
      void refreshReview();
      requestAnimationFrame(() => {
        if (work.hidden || !work.isConnected) return;
        if (wasDetached) stages.refresh();
        if (pendingViewport) {
          workViewport.restoreSnapshot(pendingViewport);
          pendingViewport = undefined;
        } else workViewport.restore();
        if (previousWork?.focusedFold) {
          const focused = [...work.querySelectorAll("details[data-item]")].find(
            fold => fold.dataset.item === previousWork.focusedFold);
          focused?.querySelector("summary")?.focus({ preventScroll: true });
        }
        previousWork = undefined;
      });
    } else requestAnimationFrame(() => {
      if (!list.hidden) list.scrollTop = draft.scroll ?? list.scrollHeight;
    });
  }
  area.openDialogue = (fromNotification = false) => {
    selectView("dialogue");
    const target = fromNotification ? notificationQuestion : latestOwnerQuestion;
    if (target) {
      requestAnimationFrame(() => {
        if (list.hidden || !list.isConnected) return;
        const questionTop = target.getBoundingClientRect().top;
        list.scrollTop += questionTop - list.getBoundingClientRect().top;
        if (fromNotification) target.focus({ preventScroll: true });
      });
    }
    return Boolean(fromNotification && target);
  };
  selectView(draft.view === "team" || draft.view === "work" ? "work" : "dialogue");

  function working() { return Boolean(draft.pending || frame.runningTasks?.includes(task.id) || frame.replyingTasks?.includes(task.id)); }
  function hasDraft() { return Boolean(draft.text.trim() || draft.files.length || quotes.length); }
  function stopping() { return working() && !hasDraft(); }
  function sync() {
    const holdingDraft = Boolean(draft.waitingForSave?.holdComposer && draft.saving === draft.waitingForSave);
    input.readOnly = attach.disabled = microphone.disabled = holdingDraft;
    for (const remove of pendingFiles.querySelectorAll("button")) remove.disabled = holdingDraft;
    const stop = stopping();
    syncChatActionIcon(send, stop);
    controlLabelForIcon(send, () => stop ? t("ui.stop_agent_f50db092") : t("ui.send_message_173c4807"));
    const invalidTarget = draft.ownerQuestionSequence !== undefined &&
      (!canAnswer || !openOwnerQuestions.has(draft.ownerQuestionSequence));
    send.disabled = Boolean(draft.saving || draft.stopping) || (!stop && (!hasDraft() || invalidTarget));
    quoteDraft.sync();
    // A save receipt can arrive while this panel still has the previous message index.
    const awaitingHistory = [...outgoing.values()].some(message => message.saved);
    retryReply.hidden = awaitingHistory || working() ||
      (task.unavailableChat === undefined && (task.pendingLimitChat?.length || lastMessage?.actor !== "user")) ||
      Boolean(frame.board?.archived?.some(card => card.id === task.id));
    retryReply.disabled = retryReply.hidden || Boolean(draft.saving || draft.stopping);
    feedback.textContent = draft.error ?? "";
    feedback.hidden = !feedback.textContent;
  }

  area.syncAgentState = sync;
  area.refreshOutgoing = (saved = false) => {
    if (saved) {
      input.value = draft.text;
      quoteDraft.render();
      renderPendingFiles();
    }
    renderOutgoing();
    area.updateDiscussion();
    sync();
  };

  function renderPendingFiles() {
    pendingFiles.hidden = !draft.files.length;
    pendingFiles.replaceChildren(...draft.files.map((file, index) => {
      const row = element("li", undefined, "chat-attachment");
      row.title = file.name;
      const remove = button("", () => {
        draft.files.splice(index, 1);
        renderPendingFiles();
        sync();
        input.focus();
      }, "quiet");
      remove.append(icon("close"));
      bindLocalized(remove, "aria-label", () => t("ui.remove_07d1de5b") + file.name, true);
      row.append(icon("attachment"), element("span", file.name), element("small", " / " + file.size + " B"), remove);
      if (!file.link && file.size <= 64 * 1024 * 1024 && /^image\/(png|jpeg|webp|gif)$/.test(file.type)) showChatPreview(row, URL.createObjectURL(file));
      return row;
    }));
  }

  async function discussionSettings() {
    const configured = task.agents?.executor ?? task.execution ?? frame.board?.settings?.executor;
    if (configured?.effort) return configured;
    const provider = configured?.provider ?? "codex";
    if (chatCatalog?.project !== project || chatCatalog.provider !== provider) {
      const request = provider === "kimi" ? api.kimiModels(project) : api.chatModels();
      chatCatalog = { project, provider, request };
    }
    const catalog = chatCatalog;
    try {
      const result = await catalog.request;
      if (!result.ok) throw new Error(boardError(result.error));
      const model = configured ? result.data.find(entry => entry.id === configured.model) :
        (result.data.find(entry => entry.default) ?? result.data[0]);
      if (configured && !model) throw new Error(t("ui.the_task_model_is_unavailable_cc563f3b"));
      if (!model?.id || !model.effort) throw new Error(t("ui.no_models_available_f15531d2"));
      return { provider, model: model.id, effort: model.effort };
    } catch (error) {
      if (chatCatalog === catalog) chatCatalog = undefined;
      throw error;
    }
  }

  function addFiles(newFiles) {
    if (input.readOnly || !newFiles.length) return;
    draft.files.push(...newFiles);
    draft.error = "";
    renderPendingFiles();
    sync();
  }

  async function submit(retryAt, message) {
    const retrying = retryAt !== undefined;
    if (draft.saving || draft.stopping || (!retrying && !message && send.disabled)) return;
    if (!retrying && !message && stopping()) {
      draft.stopping = true;
      draft.error = "";
      sync();
      try {
        const result = await api.chatStop(task.id);
        if (!result.ok) draft.error = boardError(result.error);
      } catch (error) { draft.error = error.message; }
      finally {
        draft.stopping = false;
        sync();
        if (frame.project === project && sheet.open && sheetKind === "task" && taskInSheet?.id === task.id) await showTask(task.id);
      }
      return;
    }
    if (!retrying && !message) {
      const text = quoteMessage(draft.text, quotes);
      const previous = draft.waitingForSave;
      if (previous && !matchesTaskChatDraft(draft, previous)) {
        previous.holdComposer = false;
        delete draft.waitingForSave;
      }
      message = draft.waitingForSave ?? {
        id: crypto.randomUUID(),
        text,
        draftText: draft.text,
        ownerQuestionSequence: draft.ownerQuestionSequence,
        files: [...draft.files],
        quotes: [...quotes],
        attachmentNames: draft.files.map(file => file.name),
        at: new Date().toISOString(),
      };
      outgoing.set(message.id, message);
      message.holdComposer = Boolean(frame.quotaWait || frame.commonBudget?.reason || frame.dailyBudget?.reason);
      draft.waitingForSave = message;
    }
    const submission = message ?? {};
    (draft.requests ??= new Set()).add(submission);
    draft.saving = submission;
    draft.pending ??= "saving";
    draft.commentary ??= [];
    draft.error = "";
    draft.scroll = undefined;
    delete submission.error;
    area.refreshOutgoing();
    try {
      const replaceSettings = retrying && task.unavailableChat === retryAt;
      if (replaceSettings) chatCatalog = undefined;
      const { provider, model, effort } = retrying && !replaceSettings ? lastMessage.chat : await discussionSettings();
      const files = retrying ? [] : await Promise.all(message.files.map(file => api.filePayload(file)));
      if (frame.project !== project) throw new Error(t("task_chat.project_changed"));
      const { saved, result, waitForLimit } = await api.chatSend(task.id, {
        provider, model, effort, text: retrying ? "" : message.text, files,
        ...(retrying ? { retryAt, replaceSettings } : {
          requestId: message.id,
          ownerQuestionSequence: message.ownerQuestionSequence,
          revision: message.ownerQuestionSequence === undefined ? undefined : task.revision,
        }),
      });
      if (saved && message) confirmTaskChatMessage(draft, message);
      if (!result.ok) {
        if (!saved && message && waitForLimit && draft.waitingForSave === message) {
          message.holdComposer = true;
        }
        throw new Error(boardError(result.error));
      }
    } catch (error) {
      if (message && !message.saved) {
        message.error = error.message;
        if (message === draft.waitingForSave && message.holdComposer) draft.error = error.message;
      } else {
        draft.error = error.message;
      }
    } finally {
      draft.requests.delete(submission);
      if (draft.saving === submission) draft.saving = undefined;
      if (!draft.requests.size) {
        draft.pending = undefined;
        draft.commentary = [];
      }
      if (frame.project === project && sheet.open && sheetKind === "task" && taskInSheet?.id === task.id) {
        byId("task-side").firstElementChild?.refreshOutgoing?.(message?.saved);
        await showTask(task.id);
      }
    }
  }

  input.addEventListener("input", () => { draft.text = input.value; sync(); });
  input.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey ||
        event.altKey || event.isComposing || event.keyCode === 229) {
      return;
    }
    event.preventDefault();
    if (!event.repeat && hasDraft()) {
      composer.requestSubmit();
    }
  });
  input.addEventListener("paste", event => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length) return;
    if (!event.clipboardData.getData("text/plain")) event.preventDefault();
    addFiles(files);
  });
  fileInput.addEventListener("change", () => { addFiles(Array.from(fileInput.files)); fileInput.value = ""; });
  composer.addEventListener("submit", event => { event.preventDefault(); void submit(); });
  renderPendingFiles();
  sync();
  return area;
}

function quoteMessage(text, quotes) {
  if (!quotes.length) return text;
  const block = value => {
    let length = 3;
    for (const match of value.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
    const fence = "`".repeat(length);
    return fence + "\n" + value + "\n" + fence;
  };
  const blocks = quotes.map(({ source, comment }, index) => {
    // A longer fence preserves any backticks from the selection or comment.
    const quote = "Quote " + (index + 1) + ":\n" + block(source);
    return comment ? quote + "\nUser comment:\n" + block(comment) : quote;
  });
  return [text, ...blocks].filter(Boolean).join("\n\n");
}

function chatQuoteDraft({ panel, input, logs, quotes, locked, changed, focusComposer }) {
  const root = element("div", undefined, "chat-quote-draft");
  const list = element("ul", undefined, "chat-quote-list");
  const toggle = button("", () => {
    list.hidden = !list.hidden;
    toggle.setAttribute("aria-expanded", String(!list.hidden));
  }, "quiet chat-quote-toggle");
  const label = element("span", t("chat_quote.count"));
  label.dataset.i18nText = "chat_quote.count";
  const count = element("span");
  toggle.append(label, count);
  toggle.setAttribute("aria-expanded", "false");
  list.hidden = true;
  root.append(toggle, list);

  const popup = element("div", undefined, "chat-quote-editor");
  popup.popover = "auto";
  popup.setAttribute("role", "group");
  const field = element("input");
  field.type = "text";
  field.dataset.i18nPlaceholder = "chat_quote.comment";
  field.placeholder = t("chat_quote.comment");
  field.setAttribute("data-i18n-aria-label", "chat_quote.comment");
  field.setAttribute("aria-label", field.placeholder);
  let editing;
  const confirm = button("", () => {
    if (!editing || locked()) return;
    const { quote, index } = editing;
    const confirmed = { source: quote.source, comment: field.value };
    close();
    if (index === undefined) quotes.push(confirmed);
    else quotes[index] = confirmed;
    render();
    changed();
    if (index === undefined) focusComposer();
    else list.children[index].querySelector("button").focus();
  }, "primary");
  confirm.append(icon("check"));
  labelQuoteAction(confirm, "chat_quote.confirm");
  popup.append(field, confirm);
  panel.append(popup);

  function close() {
    if (popup.matches(":popover-open")) popup.hidePopover();
    editing = undefined;
    field.value = "";
  }

  popup.addEventListener("toggle", () => {
    if (!popup.matches(":popover-open")) close();
  });
  popup.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      const origin = editing?.origin;
      close();
      if (origin?.isConnected) origin.focus({ preventScroll: true });
    } else if (event.key === "Enter" && event.target === field) {
      event.preventDefault();
      confirm.click();
    }
  });

  function open(quote, index, anchor, origin) {
    if (locked() || !panel.isConnected || !origin.getClientRects().length) return;
    close();
    editing = { quote, index, origin };
    field.value = quote.comment;
    const bounds = panel.getBoundingClientRect();
    const left = Math.max(8, bounds.left + 8);
    const right = Math.min(innerWidth, bounds.right) - 8;
    popup.style.width = Math.min(320, right - left) + "px";
    popup.showPopover();
    const { width, height } = popup.getBoundingClientRect();
    const top = Math.max(8, bounds.top + 8);
    const bottom = Math.min(innerHeight, bounds.bottom) - height - 8;
    const above = anchor.top - height - 6;
    popup.style.left = Math.max(left, Math.min(anchor.left, right - width)) + "px";
    popup.style.top = Math.max(top, Math.min(above >= top ? above : anchor.bottom + 6, bottom)) + "px";
    field.focus({ preventScroll: true });
  }

  function render() {
    root.hidden = !quotes.length;
    if (root.hidden) {
      list.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
    }
    count.textContent = " (" + quotes.length + ")";
    list.replaceChildren(...quotes.map((quote, index) => {
      const row = element("li", undefined, "chat-quote-row");
      const content = element("div", undefined, "chat-quote-content");
      content.append(element("blockquote", quote.source));
      if (quote.comment) content.append(element("p", quote.comment));
      const edit = button("", () => open(quote, index, row.getBoundingClientRect(), edit), "quiet");
      edit.append(icon("edit"));
      labelQuoteAction(edit, "chat_quote.edit");
      const remove = button("", () => {
        if (locked()) return;
        close();
        quotes.splice(index, 1);
        render();
        changed();
        const nearest = list.children[Math.min(index, quotes.length - 1)]?.querySelector("button");
        (nearest ?? (quotes.length ? toggle : input)).focus();
      }, "quiet");
      remove.append(icon("trash"));
      labelQuoteAction(remove, "chat_quote.remove");
      row.append(content, edit, remove);
      return row;
    }));
    sync();
  }

  function sync() {
    const busy = locked();
    if (busy) close();
    for (const action of list.querySelectorAll("button")) action.disabled = busy;
  }

  for (const log of logs) {
    if (!log.hasAttribute("tabindex")) log.tabIndex = 0;
    log.addEventListener("contextmenu", event => {
      if (locked()) return;
      const selection = window.getSelection();
      if (!selection?.rangeCount || !log.contains(selection.anchorNode) || !log.contains(selection.focusNode)) return;
      const source = selection.toString();
      if (!source.trim()) return;
      event.preventDefault();
      const range = selection.getRangeAt(0);
      const anchor = Array.from(range.getClientRects()).find(rect =>
        event.clientY >= rect.top && event.clientY <= rect.bottom) ?? range.getBoundingClientRect();
      void api.showManagerEditMenu(true, true).then(add => {
        if (add) open({ source, comment: "" }, undefined, anchor, log);
      }).catch(error => notice(error.message));
    });
  }
  render();
  return { root, render, sync, close };
}

function labelQuoteAction(control, key) {
  control.dataset.i18nTitle = key;
  control.setAttribute("data-i18n-aria-label", key);
  control.title = t(key);
  control.setAttribute("aria-label", control.title);
}

function syncChatActionIcon(control, stop) {
  const action = stop ? "stop" : "send";
  if (control.dataset.action === action) return;
  control.dataset.action = action;
  control.replaceChildren(icon(stop ? "stop-circle" : "arrow-up"));
  control.classList.toggle("quiet", stop);
  control.classList.toggle("primary", !stop);
}

function controlLabelForIcon(control, label) {
  if (typeof label === "function") {
    bindLocalized(control, "title", label);
    bindLocalized(control, "aria-label", label, true);
  } else { control.title = label; control.setAttribute("aria-label", label); }
}
