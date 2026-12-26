const { contextBridge, ipcRenderer, webUtils } = require("electron");

function fileReference(file) {
  if (file.link) return file.link;
  const path = webUtils.getPathForFile(file);
  return path ? ipcRenderer.invoke("board:fileLink", path) : undefined;
}

contextBridge.exposeInMainWorld("taskboard", {
  taskResult: (id, revision, path) => ipcRenderer.invoke("board:taskResult", id, revision, path),
  openFileLink: link => ipcRenderer.invoke("board:openFileLink", link),
  fileReference,
  filePayload: async file => {
    const link = await fileReference(file);
    if (link) return { name: file.name, type: file.type, link, bytes: new ArrayBuffer(0) };
    if (file.size > 64 * 1024 * 1024) throw new Error("This file has no local path. Save it locally and attach it again.");
    return { name: file.name, type: file.type, bytes: await file.arrayBuffer() };
  },
  onDesktopView: listener => {
    ipcRenderer.on("desktop:view", async (event, { project, args }) => {
      const [port] = event.ports;
      try {
        port.postMessage({ result: await listener(project, ...args) });
      } catch (error) {
        port.postMessage({ error: error.message });
      } finally {
        port.close();
      }
    });
  },
  bootstrap: () => ipcRenderer.invoke("board:bootstrap"),
  backupStatus: () => ipcRenderer.invoke("backups:status"),
  backupAutomatic: enabled => ipcRenderer.invoke("backups:automatic", enabled),
  backupCreate: () => ipcRenderer.invoke("backups:create"),
  backupRestore: id => ipcRenderer.invoke("backups:restore", id),
  open: () => ipcRenderer.invoke("board:open"),
  openServerBoards: () => ipcRenderer.invoke("board:openServer"),
  boardRequest: (request, files, project, goal, immediate, id) => ipcRenderer.invoke("board:request", request, files, project, goal, immediate, id),
  boardHistory: (project, cursor, view) => ipcRenderer.invoke("board:history", project, cursor, view),
  readManagerMessages: (project, ids) => ipcRenderer.invoke("board:readManagerMessages", project, ids),
  openNotification: id => ipcRenderer.invoke("notifications:open", id),
  onNotificationSource: listener => {
    ipcRenderer.on("notifications:open-source", (_event, target) => listener(target));
  },
  taskRunHistory: id => ipcRenderer.invoke("board:taskRunHistory", id),
  stageRunHistory: id => ipcRenderer.invoke("board:stageRunHistory", id),
  reviewerChat: (id, before) => ipcRenderer.invoke("board:reviewerChat", id, before),
  saveReviewerCommandOutput: (id, attempt, position) =>
    ipcRenderer.invoke("board:saveReviewerCommandOutput", id, attempt, position),
  boardQueue: (project, action, id, draft, goal, files, reviewModeQuestionId, quotedReferences) =>
    ipcRenderer.invoke("board:queue", project, action, id, draft, goal, files, reviewModeQuestionId, quotedReferences),
  boardGoal: (kind, objective) => ipcRenderer.invoke("board:goal", kind, objective),
  answerBoardQuestion: (id, answer) => ipcRenderer.invoke("board:answerQuestion", id, answer),
  taskLimits: limits => ipcRenderer.invoke("agents:limits", limits),
  stopOrchestrator: () => ipcRenderer.invoke("board:stopOrchestrator"),
  chatModels: () => ipcRenderer.invoke("chat:models"),
  transcribeVoice: (samples, language) => ipcRenderer.invoke("chat:transcribeVoice", samples, language),
  windowsSpeech: (action, language) => ipcRenderer.invoke("chat:windowsSpeech", action, language),
  chatStop: id => ipcRenderer.invoke("chat:stop", id),
  chatSend: (id, request) => ipcRenderer.invoke("chat:send", id, request),
  retryDraftDiscussion: (id, unreviewed) => ipcRenderer.invoke("chat:retry-draft-discussion", id, unreviewed),
  onChatUpdate: listener => { ipcRenderer.on("chat:update", (_event, update) => listener(update)); },
  createBoard: type => ipcRenderer.invoke("board:create", type),
  openRecent: path => ipcRenderer.invoke("board:recent", path),
  followBoardReference: (project, board) => ipcRenderer.invoke("board:follow-reference", project, board),
  selectTab: project => ipcRenderer.invoke("board:selectTab", project),
  reorderTab: (project, target, after) => ipcRenderer.invoke("board:reorderTab", project, target, after),
  closeTab: project => ipcRenderer.invoke("board:closeTab", project),
  menuAction: action => ipcRenderer.invoke("menu:action", action),
  showManagerEditMenu: (canCopy, canQuote) => ipcRenderer.invoke("menu:manager-edit", canCopy, canQuote),
  checkUpdates: () => ipcRenderer.invoke("app:checkUpdates"),
  updateState: () => ipcRenderer.invoke("app:updateState"),
  onUpdateChanged: listener => { ipcRenderer.on("app:updateChanged", (_event, update) => listener(update)); },
  downloadUpdate: version => ipcRenderer.invoke("app:downloadUpdate", version),
  discardUpdate: version => ipcRenderer.invoke("app:discardUpdate", version),
  confirmUpdate: version => ipcRenderer.invoke("app:confirmUpdate", version),
  customTitleBar: process.platform === "win32",
  isMac: process.platform === "darwin",
  isWindows: process.platform === "win32",
  command: (action, id, input, project) => ipcRenderer.invoke("board:command", action, id, input, project),
  projectRules: (project, input) => ipcRenderer.invoke("board:projectRules", project, input),
  saveAttachment: (id, file, name) => ipcRenderer.invoke("board:saveAttachment", id, file, name),
  attachmentPreview: (id, file) => ipcRenderer.invoke("board:attachmentPreview", id, file),
  artifactPreview: path => ipcRenderer.invoke("board:artifactPreview", path),
  runImagePreview: (id, path, reviewer) => ipcRenderer.invoke("board:runImagePreview", id, path, reviewer),
  managerImagePreview: file => ipcRenderer.invoke("board:managerImagePreview", file),
  saveManagerImage: (file, name) => ipcRenderer.invoke("board:saveManagerImage", file, name),
  saveRunImage: (id, path, reviewer) => ipcRenderer.invoke("board:saveRunImage", id, path, reviewer),
  openLink: url => ipcRenderer.invoke("chat:openLink", url),
  readMarkdown: (id, link, source) => ipcRenderer.invoke("board:readMarkdown", id, link, source),
  openWorktree: id => ipcRenderer.invoke("board:openWorktree", id),
  revealArtifact: (id, source, sha256) => ipcRenderer.invoke("board:revealArtifact", id, source, sha256),
  launchTask: (id, options) => ipcRenderer.invoke("board:launchTask", id, options),
  retryReview: id => ipcRenderer.invoke("board:retryReview", id),
  retryExpertReassessment: (id, revision) => ipcRenderer.invoke("board:retryExpertReassessment", id, revision),
  subscribe: listener => { ipcRenderer.on("board:changed", (_event, frame) => listener(frame)); },
  windowsLogin: enabled => ipcRenderer.invoke("app:windowsLogin", enabled),
  themes: () => ipcRenderer.invoke("appearance:themes"),
  setLanguage: language => ipcRenderer.invoke("appearance:language", language),
  setTheme: theme => ipcRenderer.invoke("appearance:theme", theme),
  setCloseToTray: value => ipcRenderer.invoke("app:closeToTray", value),
  onTheme: listener => { ipcRenderer.on("appearance:changed", (_event, theme) => listener(theme)); },
  onProviderLimitsChanged: listener => {
    ipcRenderer.on("providers:changed", (_event, clearWeeklyWindow) => listener(clearWeeklyWindow === true));
  },
  providerLimits: () => ipcRenderer.invoke("providers:limits"),
  pauseRunningCodex: value => ipcRenderer.invoke("providers:pauseRunningCodex", value),
  quotaResetTime: value => ipcRenderer.invoke("providers:quotaResetTime", value),
  setQuotaPlan: (provider, enabled) => ipcRenderer.invoke("providers:quotaPlan", provider, enabled),
  resetCodexLimits: account => ipcRenderer.invoke("providers:resetCodex", account),
  onBoardBudgetChanged: listener => { ipcRenderer.on("providers:budgetChanged", (_event, budget) => listener(budget)); },
  codexBudget: value => ipcRenderer.invoke("providers:commonBudget", value),
  defaultBoardBudget: value => ipcRenderer.invoke("providers:defaultBoardBudget", value),
  onCommonBudgetChanged: listener => { ipcRenderer.on("providers:commonBudgetChanged", (_event, budget) => listener(budget)); },
  resetCommonBudget: project => ipcRenderer.invoke("providers:resetCommonBudget", project),
  resetBoardBudget: project => ipcRenderer.invoke("providers:resetBoardBudget", project),
  roleModelChain: role => ipcRenderer.invoke("agents:chain", role),
  setRoleModelChain: (role, chain) => ipcRenderer.invoke("agents:setChain", role, chain),
  managerModelChain: () => ipcRenderer.invoke("agents:managerChain"),
  setManagerModelChain: chain => ipcRenderer.invoke("agents:setManagerChain", chain),
  codexStatus: () => ipcRenderer.invoke("codex:status"),
  setCodexAuth: (mode, key) => ipcRenderer.invoke("codex:auth", mode, key),
  executionModels: () => ipcRenderer.invoke("codex:executionModels"),
  setTaskAccess: (project, id, createdAt, fullAccess) => ipcRenderer.invoke("codex:taskAccess", project, id, createdAt, fullAccess),
  projectChecks: (project, request) => ipcRenderer.invoke("board:projectChecks", project, request),
  setManagerAccess: (project, mode) => ipcRenderer.invoke("codex:managerAccess", project, mode),
  chooseCodex: () => ipcRenderer.invoke("codex:choose"),
  autoDetectCodex: () => ipcRenderer.invoke("codex:auto"),
  setCodexWindowsSandbox: mode => ipcRenderer.invoke("codex:windowsSandbox", mode),
  kimiStatus: () => ipcRenderer.invoke("kimi:status"),
  kimiModels: project => ipcRenderer.invoke("kimi:models", project),
  setKimiAuth: (mode, key) => ipcRenderer.invoke("kimi:auth", mode, key),
  chooseKimi: () => ipcRenderer.invoke("kimi:choose"),
  autoDetectKimi: () => ipcRenderer.invoke("kimi:auto"),
});
