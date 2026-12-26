const api = window.serverBoards;
const localization = window.taskboardLocalization;
const t = localization.text;
const element = id => document.getElementById(id);
let connected = false;
let currentBoard = null;
let boards = [];
let overview;
let cards = [];
let localExecutions = [];
let messageCursor = 0;
let dialogueAtEnd = true;
let sharedChatCursor = 0;
let chatView = "dialogue-view";
let selection = 0;
let refreshTimer;
let retired = false;
let busy = false;
let talking = false;
let refreshing = false;
let cardKey = "";
const openCardHistory = new Set();
const chatViews = Array.from(element("chat-views").querySelectorAll("button"));

function label(key, parameters) {
  return t("server." + key, parameters);
}

function announce(message, error = false) {
  const status = element("connection-status");
  status.textContent = message;
  status.toggleAttribute("data-error", error);
}

function explain(status) {
  switch (status) {
    case 400: return label("invalid");
    case 401: return label("unauthorized");
    case 403: return label("forbidden");
    case 404: return label("missing");
    case 409: return label("conflict");
    case "storage": return label("storage_unavailable");
    default: return label("offline");
  }
}

function resetBoard() {
  selection++;
  overview = undefined;
  messageCursor = 0;
  dialogueAtEnd = true;
  clearSharedChat();
  cards = [];
  localExecutions = [];
  cardKey = "";
  openCardHistory.clear();
  element("messages").replaceChildren();
  element("cards").replaceChildren();
  element("board-content").hidden = true;
  element("chat").reset();
  element("shared-chat-permission").reset();
  element("transfer").reset();
  element("new-card").reset();
  selectChatView("dialogue-view");
}

function connectionForm() {
  resetBoard();
  connected = false;
  currentBoard = null;
  element("board-picker").hidden = true;
  element("disconnect").hidden = true;
  element("connection").hidden = false;
}

function renderBoards(nextBoards) {
  const select = element("boards");
  if (JSON.stringify(nextBoards) !== JSON.stringify(boards) || !select.options.length) {
    const options = nextBoards.map(board => {
      const option = document.createElement("option");
      option.value = board.board_id;
      option.textContent = board.name || board.board_id;
      return option;
    });
    select.replaceChildren(...options);
  }
  boards = nextBoards;
  if (!boards.some(board => board.board_id === currentBoard)) {
    const hadBoard = currentBoard !== null;
    resetBoard();
    currentBoard = boards[0]?.board_id ?? null;
    if (hadBoard) announce(label("board_removed"), true);
  }
  if (currentBoard) select.value = currentBoard;
  element("board-picker").hidden = boards.length === 0;
}

function permissions(...values) {
  return values.some(value => overview.permissions.includes(value));
}

function pair(actor) {
  return label("pair", { user: actor.user, client: actor.client });
}

function samePair(actor, reference) {
  return actor?.user === reference?.user && actor?.client === reference?.client;
}

function renderOverview(value) {
  overview = value;
  element("identity").textContent = pair(overview.actor);
  const role = boards.find(board => board.board_id === currentBoard)?.role;
  const roles = { admin: "admin_role", manage: "manager_role", execute: "executor_role" };
  element("role").textContent = label("role", { role: Object.hasOwn(roles, role) ? label(roles[role]) : role ?? label("none") });
  const owner = overview.automation;
  element("owner").textContent = label("owner", { owner: owner ? pair(owner) : label("none") });
  element("acquire").hidden = !!owner || !permissions("auto.run");
  element("transfer-owner").hidden = !permissions("auto.manage");
  element("create-card").hidden = !permissions("card.create");
  const goal = typeof overview.goal === "string" ? overview.goal : "";
  element("goal-text").textContent = goal || label("no_goal");
  element("shared-chat-permission").hidden = !permissions("board.admin") ||
    typeof overview.manager_public_read !== "boolean";
  element("manager-chat-read").defaultChecked = overview.manager_public_read === true;
  element("settings").textContent = JSON.stringify(overview.settings, null, 2);
}

function selectChatView(id) {
  const dialogue = element("messages");
  if (chatView === "dialogue-view" && id !== chatView) {
    dialogueAtEnd = atEndOfMessages(dialogue);
  }
  chatView = id;
  for (const control of chatViews) {
    const panel = element(control.getAttribute("aria-controls"));
    panel.hidden = panel.id !== id;
    control.setAttribute("aria-pressed", String(!panel.hidden));
  }
  if (id === "dialogue-view" && dialogueAtEnd) dialogue.scrollTop = dialogue.scrollHeight;
}

function atEndOfMessages(list) {
  return list.scrollHeight - list.scrollTop - list.clientHeight < 12;
}

function addMessages(list, messages, after) {
  const atEnd = atEndOfMessages(list);
  for (const message of messages) {
    if (message.seq <= after) continue;
    const item = document.createElement("li");
    const author = document.createElement("strong");
    author.textContent = message.sender_kind === "manager"
      ? t("ui.manager_92a95b5c")
      : message.author ?? label("imported");
    const body = document.createElement("p");
    body.className = "chat-body";
    body.textContent = message.body;
    item.append(author, body);
    list.append(item);
    after = message.seq;
  }
  if (atEnd) list.scrollTop = list.scrollHeight;
  return after;
}

function announceSharedChat(message) {
  const status = element("shared-chat-status");
  status.textContent = message;
  status.hidden = !message;
}

function clearSharedChat() {
  sharedChatCursor = 0;
  element("shared-messages").replaceChildren();
  element("shared-chat").reset();
  announceSharedChat("");
}

async function refreshSharedChat(selected) {
  if (chatView !== "shared-chat-view") return false;
  let response;
  try {
    response = await api.action(currentBoard, "sharedChatHistory", { after: sharedChatCursor });
  } catch {
    response = { ok: false };
  }
  if (selection !== selected || chatView !== "shared-chat-view") return false;
  if (!response.ok) {
    if ([401, 403, 404].includes(response.status)) clearSharedChat();
    announceSharedChat(explain(response.status));
    return false;
  }
  announceSharedChat("");
  const after = sharedChatCursor;
  sharedChatCursor = addMessages(element("shared-messages"), response.data, after);
  return response.data.length === 50 && sharedChatCursor > after;
}

function button(key, handler) {
  const control = document.createElement("button");
  control.type = "button";
  control.textContent = t(key);
  control.addEventListener("click", handler);
  return control;
}

function field(list, name, content) {
  const term = document.createElement("dt");
  term.textContent = label(name);
  const value = document.createElement("dd");
  value.textContent = content;
  list.append(term, value);
}

function formField(key, value, action, submit) {
  const form = document.createElement("form");
  const wrapped = document.createElement("label");
  const input = document.createElement("input");
  input.required = true;
  input.maxLength = 4000;
  input.value = value ?? "";
  wrapped.append(label(key), input);
  const send = button("server." + action, () => {});
  send.type = "submit";
  form.append(wrapped, send);
  form.addEventListener("submit", event => {
    event.preventDefault();
    void submit(input.value);
  });
  return form;
}

function historyRows(entries) {
  return entries.map(entry => {
    const row = document.createElement("li");
    row.textContent = [entry.at, entry.kind || entry.action || entry.type, entry.actor, entry.revision]
      .filter(Boolean).join(" · ");
    return row;
  });
}

function renderCardHistory(card) {
  const history = document.createElement("details");
  history.dataset.section = "history";
  const summary = document.createElement("summary");
  summary.textContent = label("history");
  const imported = Array.isArray(card.payload?.history) ? card.payload.history : [];
  const stored = document.createElement("ol");
  stored.hidden = !imported.length;
  stored.append(...historyRows(imported));
  const recentTitle = document.createElement("p");
  recentTitle.textContent = label("history_recent");
  recentTitle.hidden = true;
  const recent = document.createElement("ol");
  history.append(summary, stored, recentTitle, recent);
  let request = 0;
  history.addEventListener("toggle", async () => {
    const currentRequest = ++request;
    if (!history.isConnected) return;
    if (!history.open) {
      openCardHistory.delete(card.id);
      return;
    }
    openCardHistory.add(card.id);
    const selected = selection;
    let response;
    try {
      response = await api.action(currentBoard, "history", { id: card.id, after: 0, latest: true });
    } catch {
      response = { ok: false };
    }
    if (request !== currentRequest || selection !== selected || !history.isConnected || !history.open) return;
    const entries = response.ok ? response.data : [];
    const rows = historyRows(entries);
    recentTitle.hidden = !rows.length;
    if (!response.ok || (!rows.length && !imported.length)) {
      const row = document.createElement("li");
      row.textContent = response.ok ? label("history_empty") : explain(response.status);
      rows.push(row);
    }
    recent.replaceChildren(...rows);
  });
  history.open = openCardHistory.has(card.id);
  return history;
}

function canCancel(card) {
  return !card.archived && permissions("card.cancel") && ["draft", "ready", "in_progress", "blocked", "review"].includes(card.state);
}

async function cancelCard(board, identity) {
  const card = cards.find(item => item.id === identity?.id);
  if (!connected || board !== currentBoard || !card || !canCancel(card) || card.revision !== identity.revision) {
    return { ok: false, status: 409 };
  }
  if (!window.confirm(label("confirm_cancel", { id: card.id }))) {
    return { ok: true, cancelled: true };
  }
  return api.action(board, "cancel", { id: card.id, revision: card.revision });
}

function renderCard(card) {
  const item = document.createElement("li");
  const article = document.createElement("article");
  article.dataset.cardId = card.id;
  const heading = document.createElement("h3");
  heading.textContent = card.id + " · " + card.title;
  const details = document.createElement("dl");
  const states = { ready: "ready", in_progress: "in_progress", review: "review", cancelled: "cancelled", done: "done", draft: "draft", blocked: "blocked" };
  field(details, "state", Object.hasOwn(states, card.state) ? label(states[card.state]) : card.state);
  field(details, "assignee", card.assignee ?? label("none"));
  const holder = card.holder ? pair({ user: card.holder_user, client: card.holder }) : label("none");
  field(details, "holder", holder);
  if (!card.holder && card.state === "in_progress" && card.execution_client) {
    field(details, "recovery", pair({ user: card.execution_user, client: card.execution_client }));
  }
  field(details, "revision", card.revision);

  const actions = document.createElement("div");
  actions.className = "actions";
  const identity = { id: card.id, revision: card.revision };
  const isAssigned = card.assignee === overview.actor.user && permissions("card.execute");
  if (!card.archived && card.state === "draft" && permissions("card.edit")) {
    actions.append(button("ui.approve_535c27a7", () =>
      submit(() => api.action(currentBoard, "approve", identity))));
  }
  if (isAssigned && card.state === "ready") {
    const start = button("server.start", () => submit(() => api.execution(currentBoard, "start", identity)));
    start.className = "primary";
    actions.append(start);
  }
  if (isAssigned && card.state === "in_progress" && localExecutions.includes(card.id) &&
      card.holder === overview.actor.client && card.holder_user === overview.actor.user) {
    const finish = formField("result", "", "finish", result =>
      submit(() => api.execution(currentBoard, "finish", { ...identity, result })));
    actions.append(finish);
  }
  if (permissions("card.edit", "card.assign", "card.cancel") && !card.archived) {
    const edit = document.createElement("details");
    edit.dataset.section = "edit";
    const summary = document.createElement("summary");
    summary.textContent = label("edit");
    edit.append(summary);
    if (permissions("card.edit")) {
      edit.append(formField("card_title", card.title, "edit", title =>
        submit(() => api.action(currentBoard, "edit", { ...identity, title }))));
    }
    if (permissions("card.assign") && card.state === "ready") {
      edit.append(formField("assignee", card.assignee, "assign", assignee =>
        submit(() => api.action(currentBoard, "assign", { ...identity, assignee }))));
    }
    if (canCancel(card)) {
      edit.append(button("server.cancel", () => submit(() => cancelCard(currentBoard, identity))));
    }
    article.append(heading, details, actions, edit);
  } else {
    article.append(heading, details, actions);
  }

  article.append(renderCardHistory(card));
  item.append(article);
  return item;
}

function visibleCards() {
  const archive = element("archive").checked;
  const query = element("card-filter").value.trim().toLowerCase();
  return cards.filter(card => Boolean(card.archived) === archive &&
    (card.id + " " + card.title).toLowerCase().includes(query));
}

function renderCards() {
  const visible = visibleCards();
  const key = JSON.stringify([visible, localExecutions, overview?.permissions]);
  if (cardKey === key) return;
  cardKey = key;
  element("cards").replaceChildren(...visible.map(renderCard));
  element("empty-cards").hidden = visible.length > 0;
}

function schedule(delay = 1500) {
  window.clearTimeout(refreshTimer);
  if (connected && !retired) refreshTimer = window.setTimeout(refresh, delay);
}

async function refresh() {
  if (!connected || retired) return;
  if (refreshing || busy) {
    schedule(200);
    return;
  }
  refreshing = true;
  const selected = selection;
  let moreMessages = false;
  try {
    const response = await api.refresh(currentBoard, messageCursor);
    if (selection !== selected || !connected) return;
    if (!response.ok) {
      if (response.status === 401) {
        await api.disconnect();
        connectionForm();
      } else if ([403, 404].includes(response.status)) {
        resetBoard();
        currentBoard = null;
      }
      announce(explain(response.status), true);
      return;
    }
    const hadBoard = currentBoard;
    renderBoards(response.boards);
    if (!currentBoard) {
      announce(label("empty_boards"));
      return;
    }
    if (currentBoard !== hadBoard || response.removed) return;
    renderOverview(response.overview);
    cards = response.cards;
    localExecutions = response.localExecutions;
    renderCards();
    element("board-content").hidden = false;
    messageCursor = addMessages(element("messages"), response.messages, messageCursor);
    if (!element("connection-status").hasAttribute("data-action-error")) {
      announce(label("connected"));
    }
    const owner = overview.automation;
    const renew = owner && samePair(owner, overview.actor) && permissions("auto.run")
      ? api.action(currentBoard, "renewAutomation", { fence: owner.fence })
      : undefined;
    [moreMessages] = await Promise.all([refreshSharedChat(selected), renew]);
  } catch {
    if (selection === selected) {
      announce(label("offline"), true);
    }
  } finally {
    refreshing = false;
    schedule(moreMessages ? 0 : undefined);
  }
}

async function submit(action, form, chat = false) {
  if (chat ? talking : busy) return;
  const selected = selection;
  if (chat) {
    talking = true;
    form?.setAttribute("aria-busy", "true");
  } else {
    busy = true;
  }
  try {
    const response = await action();
    if (selection !== selected) return;
    if (response.cancelled) return;
    if (response.ok) {
      element("connection-status").toggleAttribute("data-action-error", Boolean(response.managerFailed));
      announce(label(response.managerFailed ? "manager_failed" : "connected"), Boolean(response.managerFailed));
      form?.reset();
    } else {
      element("connection-status").setAttribute("data-action-error", "");
      announce(explain(response.status), true);
    }
  } catch {
    if (selection === selected) announce(label("offline"), true);
  } finally {
    if (chat) {
      talking = false;
      form?.removeAttribute("aria-busy");
    } else {
      busy = false;
    }
    schedule(0);
  }
}

async function bootstrap() {
  const state = await api.bootstrap();
  localization.install(state.language);
  document.documentElement.lang = state.language.locale;
  document.title = label("title");
  for (const node of document.querySelectorAll("[data-text]")) {
    node.textContent = t(node.dataset.text);
  }
  element("messages").setAttribute("aria-label", label("private_chat"));
  element("shared-messages").setAttribute("aria-label", label("shared_chat"));
  if (state.address) {
    connected = true;
    element("disconnect").hidden = false;
    element("address").value = state.address;
    await refresh();
  } else {
    connectionForm();
    if (state.storageError) announce(label("storage_unavailable"), true);
  }
}

async function connectServer(address, key) {
  if (busy || connected) {
    return { ok: false, status: 409 };
  }
  const control = element("connection").querySelector("button[type=submit]");
  busy = true;
  control.disabled = true;
  try {
    const response = await api.connect(address, key);
    if (!response.ok) {
      announce(explain(response.status), true);
      return response;
    }
    element("api-key").value = "";
    element("address").value = response.address;
    element("connection").hidden = true;
    element("disconnect").hidden = false;
    connected = true;
    renderBoards(response.boards);
    return response;
  } catch {
    announce(label("offline"), true);
    return { ok: false, status: 0 };
  } finally {
    control.disabled = false;
    busy = false;
    schedule(0);
  }
}

async function disconnectServer() {
  if (busy) {
    return { ok: false, status: 409 };
  }
  const response = await api.disconnect();
  if (response.ok) {
    connectionForm();
    announce("");
  } else {
    announce(explain(response.status), true);
  }
  return response;
}

function selectBoard(id) {
  if (!connected || !boards.some(board => board.board_id === id)) {
    throw new Error("Unknown server board.");
  }
  if (currentBoard !== id) {
    resetBoard();
    currentBoard = id;
    element("boards").value = id;
    schedule(0);
  }
}

function showChat(id) {
  if (!chatViews.some(control => control.getAttribute("aria-controls") === id)) {
    throw new Error("Unknown chat.");
  }
  selectChatView(id);
  if (chatView === "shared-chat-view") {
    schedule(0);
  }
}

function serverView(action, ...args) {
  const [id, value, open] = args;
  if (retired) {
    throw new Error("Server window closed.");
  }
  if (action === "select" && args.length === 1) {
    selectBoard(id);
  } else if (action !== "state" || args.length) {
    if (!connected || !currentBoard || currentBoard !== id || !overview) {
      throw new Error("Server board changed or not ready.");
    }
    if (action === "archive" && args.length === 2 && typeof value === "boolean") {
      element("archive").checked = value;
      renderCards();
    } else if (action === "filter" && args.length === 2 && typeof value === "string") {
      element("card-filter").value = value;
      renderCards();
    } else if (action === "chat" && args.length === 2) {
      showChat(value);
    } else if (action === "section" && args.length === 3 && typeof open === "boolean") {
      if (!["create-card", "transfer-owner", "server-settings"].includes(value) || element(value).hidden) {
        throw new Error("Server section unavailable.");
      }
      element(value).open = open;
      return { board: id, section: value, open: element(value).open };
    } else if (["history", "edit"].includes(action) && args.length === 3 && typeof open === "boolean") {
      const articles = element("cards").querySelectorAll("article");
      const article = Array.from(articles).find(node => node.dataset.cardId === value);
      const section = article?.querySelector(`details[data-section="${action}"]`);
      if (!section) {
        throw new Error("Card or action unavailable.");
      }
      section.open = open;
    } else {
      throw new Error("Invalid server view arguments.");
    }
  }
  return {
    connected,
    board: currentBoard,
    boards: connected ? boards.map(board => board.board_id) : [],
    ready: Boolean(overview),
    archive: element("archive").checked,
    filter: element("card-filter").value,
    chat: chatView,
    visible: visibleCards().map(card => card.id),
  };
}

api.onDesktopView?.((action, ...args) => {
  if (action === "connect") {
    return connectServer(...args);
  }
  if (action === "disconnect") {
    return disconnectServer();
  }
  if (action === "cancel") {
    if (busy) {
      return { ok: false, status: 409 };
    }
    busy = true;
    return cancelCard(...args).finally(() => {
      busy = false;
      schedule(0);
    });
  }
  return serverView(action, ...args);
});

element("connection").addEventListener("submit", event => {
  event.preventDefault();
  return connectServer(element("address").value, element("api-key").value);
});
element("disconnect").addEventListener("click", disconnectServer);
element("boards").addEventListener("change", event => selectBoard(event.target.value));
element("archive").addEventListener("change", renderCards);
element("card-filter").addEventListener("input", renderCards);
element("acquire").addEventListener("click", () => submit(() => api.action(currentBoard, "acquire", {})));
for (const control of chatViews) {
  control.addEventListener("click", () => {
    showChat(control.getAttribute("aria-controls"));
  });
}
element("shared-chat-permission").addEventListener("submit", event => {
  event.preventDefault();
  const enabled = element("manager-chat-read").checked;
  void submit(() => api.action(currentBoard, "sharedChatPermission", { enabled }), event.currentTarget);
});
const forms = [
  ["new-card", "create"],
  ["transfer", "transfer"],
  ["chat", "send"],
  ["shared-chat", "sharedChatSend"],
];
for (const [id, action] of forms) {
  const form = element(id);
  form.addEventListener("submit", event => {
    event.preventDefault();
    const payload = Object.fromEntries(new FormData(form));
    void submit(() => api.action(currentBoard, action, payload), form, action === "send");
  });
}
window.addEventListener("pagehide", () => {
  retired = true;
  selection++;
  window.clearTimeout(refreshTimer);
});
void bootstrap();
