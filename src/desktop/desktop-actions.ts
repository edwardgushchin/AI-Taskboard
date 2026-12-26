import { TaskboardError } from "../cli/model.ts";

// Only named operations from the public preload APIs can cross the control socket.
export const desktopActions = new Map<string, string>([
  ["fileReference", "board:fileLink"],
  ["taskResult", "board:taskResult"],
  ["openFileLink", "board:openFileLink"],
  ["bootstrap", "board:bootstrap"],
  ["backupStatus", "backups:status"],
  ["backupAutomatic", "backups:automatic"],
  ["backupCreate", "backups:create"],
  ["backupRestore", "backups:restore"],
  ["open", "board:open"],
  ["openServerBoards", "board:openServer"],
  ["boardRequest", "board:request"],
  ["boardHistory", "board:history"],
  ["readManagerMessages", "board:readManagerMessages"],
  ["openNotification", "notifications:open"],
  ["taskRunHistory", "board:taskRunHistory"],
  ["stageRunHistory", "board:stageRunHistory"],
  ["reviewerChat", "board:reviewerChat"],
  ["saveReviewerCommandOutput", "board:saveReviewerCommandOutput"],
  ["boardQueue", "board:queue"],
  ["boardGoal", "board:goal"],
  ["answerBoardQuestion", "board:answerQuestion"],
  ["taskLimits", "agents:limits"],
  ["stopOrchestrator", "board:stopOrchestrator"],
  ["chatModels", "chat:models"],
  ["transcribeVoice", "chat:transcribeVoice"],
  ["windowsSpeech", "chat:windowsSpeech"],
  ["chatStop", "chat:stop"],
  ["chatSend", "chat:send"],
  ["retryDraftDiscussion", "chat:retry-draft-discussion"],
  ["createBoard", "board:create"],
  ["openRecent", "board:recent"],
  ["followBoardReference", "board:follow-reference"],
  ["selectTab", "board:selectTab"],
  ["reorderTab", "board:reorderTab"],
  ["closeTab", "board:closeTab"],
  ["menuAction", "menu:action"],
  ["showManagerEditMenu", "menu:manager-edit"],
  ["checkUpdates", "app:checkUpdates"],
  ["updateState", "app:updateState"],
  ["downloadUpdate", "app:downloadUpdate"],
  ["discardUpdate", "app:discardUpdate"],
  ["confirmUpdate", "app:confirmUpdate"],
  ["command", "board:command"],
  ["projectRules", "board:projectRules"],
  ["saveAttachment", "board:saveAttachment"],
  ["attachmentPreview", "board:attachmentPreview"],
  ["artifactPreview", "board:artifactPreview"],
  ["runImagePreview", "board:runImagePreview"],
  ["managerImagePreview", "board:managerImagePreview"],
  ["saveManagerImage", "board:saveManagerImage"],
  ["saveRunImage", "board:saveRunImage"],
  ["openLink", "chat:openLink"],
  ["readMarkdown", "board:readMarkdown"],
  ["openWorktree", "board:openWorktree"],
  ["revealArtifact", "board:revealArtifact"],
  ["launchTask", "board:launchTask"],
  ["retryReview", "board:retryReview"],
  ["retryExpertReassessment", "board:retryExpertReassessment"],
  ["windowsLogin", "app:windowsLogin"],
  ["themes", "appearance:themes"],
  ["setLanguage", "appearance:language"],
  ["setTheme", "appearance:theme"],
  ["setCloseToTray", "app:closeToTray"],
  ["providerLimits", "providers:limits"],
  ["pauseRunningCodex", "providers:pauseRunningCodex"],
  ["quotaResetTime", "providers:quotaResetTime"],
  ["setQuotaPlan", "providers:quotaPlan"],
  ["resetCodexLimits", "providers:resetCodex"],
  ["codexBudget", "providers:commonBudget"],
  ["defaultBoardBudget", "providers:defaultBoardBudget"],
  ["resetCommonBudget", "providers:resetCommonBudget"],
  ["resetBoardBudget", "providers:resetBoardBudget"],
  ["roleModelChain", "agents:chain"],
  ["setRoleModelChain", "agents:setChain"],
  ["managerModelChain", "agents:managerChain"],
  ["setManagerModelChain", "agents:setManagerChain"],
  ["codexStatus", "codex:status"],
  ["setCodexAuth", "codex:auth"],
  ["executionModels", "codex:executionModels"],
  ["setTaskAccess", "codex:taskAccess"],
  ["projectChecks", "board:projectChecks"],
  ["setManagerAccess", "codex:managerAccess"],
  ["chooseCodex", "codex:choose"],
  ["autoDetectCodex", "codex:auto"],
  ["setCodexWindowsSandbox", "codex:windowsSandbox"],
  ["kimiStatus", "kimi:status"],
  ["kimiModels", "kimi:models"],
  ["setKimiAuth", "kimi:auth"],
  ["chooseKimi", "kimi:choose"],
  ["autoDetectKimi", "kimi:auto"],
  ["serverBoards.view", "serverBoards:view"],
  ["serverBoards.bootstrap", "serverBoards:bootstrap"],
  ["serverBoards.connect", "serverBoards:connect"],
  ["serverBoards.disconnect", "serverBoards:disconnect"],
  ["serverBoards.refresh", "serverBoards:refresh"],
  ["serverBoards.action", "serverBoards:action"],
  ["serverBoards.execution", "serverBoards:execution"],
  ["about.copy", "about:copy"],
  ["about.close", "about:close"],
  ["view.preview", "view:action"],
  ["view.draft", "view:action"],
  ["view.chat", "view:action"],
  ["view.panel", "view:action"],
  ["view.dismiss", "view:action"],
  ["view.template", "view:action"],
  ["view.updateDetails", "view:action"],
  ["view.updateLater", "view:action"],
  ["view.menu", "view:action"],
  ["view.filter", "view:action"],
  ["view.task", "view:action"],
  ["view.review", "view:action"],
  ["view.search", "view:action"],
  ["view.state", "view:action"],
  ["view.work", "view:action"],
  ["view.close", "view:action"],
  ["view.more", "view:action"],
]);

export async function dispatchDesktopAction(name: string, args: unknown[],
  invoke: (channel: string, ...args: unknown[]) => unknown) {
  const channel = desktopActions.get(name);
  if (!channel || !Array.isArray(args)) {
    throw new TaskboardError("INVALID_INPUT", "Supply a known desktop action and an args array.");
  }
  const values = channel.startsWith("serverBoards:") ? args : args.map(value => value === null ? undefined : value);
  if (name === "transcribeVoice" && Array.isArray(values[0])) {
    if (!values[0].every(sample => Number.isFinite(sample) && Number.isFinite(Math.fround(sample)))) {
      throw new TaskboardError("INVALID_INPUT", "Supply finite audio samples.");
    }
    values[0] = Float32Array.from(values[0]);
  }
  if (name === "view.draft" && values[0] === "files") {
    values[1] = decodeFiles(values[1]);
  }
  if (name === "boardRequest") values[1] = decodeFiles(values[1]);
  if (name === "boardQueue") values[5] = decodeFiles(values[5]);
  const request = values[1];
  if (name === "chatSend" && request && typeof request === "object" && "files" in request) {
    values[1] = { ...request, files: decodeFiles(request.files) };
  }
  if (channel === "view:action") return invoke(channel, name.slice(5), ...values);
  return invoke(channel, ...values);
}

function decodeFiles(files: unknown) {
  if (!Array.isArray(files)) return files;
  return files.map(file => {
    const bytes = file?.bytes ?? (file?.link ? "" : undefined);
    if (typeof bytes !== "string" || bytes.length % 4 !== 0 || /[^a-zA-Z0-9+/=]/.test(bytes)) {
      throw new TaskboardError("INVALID_INPUT", "Supply attachment bytes in base64.");
    }
    const data = Buffer.from(bytes, "base64");
    if (data.toString("base64") !== bytes) throw new TaskboardError("INVALID_INPUT", "Invalid base64 attachment.");
    return { ...file, bytes: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
  });
}
