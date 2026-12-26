import { appendBoardProjectRule, projectRuleBlockFromMessage,
  readBoardProjectRules, writeBoardProjectRules } from "../cli/board-agents.ts";
import { object, TaskboardError } from "../cli/model.ts";
import { locateBoard, withProjectRulesLock } from "../cli/storage.ts";
import { cliFailure, type CliReply } from "./cli.ts";

type Change =
  | { action: "add"; index: number; after: string }
  | { action: "update"; index: number; before: string; after: string }
  | { action: "delete"; index: number; before: string };

function requestedChange(message: string, action: unknown, index: unknown, rules: { text: string }[]): Change | undefined {
  const source = message.replace(/\r\n?/g, "\n");
  if (action === "add") {
    if (index !== undefined || !/^(?:Добавь правило проекта|Add project rule)\n\n/iu.test(source)) {
      return;
    }
    const after = projectRuleBlockFromMessage(source);
    if (after) {
      return { action, index: rules.length + 1, after };
    }
    return;
  }
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 1 || index > rules.length) {
    throw new TaskboardError("INVALID_INPUT", "Select a 1-based rule index from the current list.");
  }
  const before = rules[index - 1].text;
  const remove = /^(?:Удали правило проекта №|Delete project rule #)([1-9]\d*)$/iu.exec(source);
  if (action === "delete" && remove?.[1] === String(index)) {
    return { action, index, before };
  }
  const update = /^(?:Измени правило проекта №|Update project rule #)([1-9]\d*)\n\n/iu.exec(source);
  if (action === "update" && update?.[1] === String(index)) {
    const after = projectRuleBlockFromMessage(source);
    if (after) {
      return { action, index, before, after };
    }
  }
}

export function projectRulesAction(project: string, owner: () => { message: string; version: number } | undefined,
  confirm: (change: Change, signal: AbortSignal) => Promise<boolean>) {
  let applied: number | undefined;
  return async (args: unknown, signal: AbortSignal): Promise<CliReply> => {
    try {
      signal.throwIfAborted();
      const request = owner();
      if (!request) {
        return cliFailure("USER_DIRECTION_REQUIRED", "Use the current manager chat.");
      }
      const input = object(args);
      const location = locateBoard(project);
      const { root } = location;
      if (input.project !== undefined && input.project !== root) {
        return cliFailure("INVALID_PROJECT", "Use the current board root.");
      }
      const fields = input.action === "list" ? ["action", "project"] : ["action", "project", "index", "revision", "authorization"];
      if (Object.keys(input).some(key => !fields.includes(key))) {
        return cliFailure("INVALID_INPUT", "Unexpected project rule field.");
      }
      const state = withProjectRulesLock(location, () => readBoardProjectRules(root));
      if (input.action === "list") {
        return { ok: true, data: state };
      }
      if (!request.message || request.version === applied || input.authorization !== request.message) {
        return cliFailure("USER_DIRECTION_REQUIRED", "Use a new direct owner request.");
      }
      if (input.revision !== state.revision) {
        return cliFailure("PROJECT_RULES_CONFLICT", "Read the latest project rules.");
      }
      const change = requestedChange(request.message, input.action, input.index, state.rules);
      if (!change) {
        return cliFailure("USER_DIRECTION_REQUIRED", "Ask the owner for the exact operation, rule number and Markdown.");
      }
      const approved = await confirm(change, signal);
      signal.throwIfAborted();
      const current = owner();
      if (!approved || current?.version !== request.version || current.message !== request.message || applied === request.version) {
        return cliFailure("USER_DIRECTION_REQUIRED", "The current request was not confirmed.");
      }
      const data = withProjectRulesLock(location, () => {
        if (change.action === "add") {
          const result = appendBoardProjectRule(root, change.after, request.message, state.revision);
          if (!result.added) {
            throw new TaskboardError("USER_DIRECTION_REQUIRED", "This addition was already processed.");
          }
          return readBoardProjectRules(root);
        }
        if (change.action === "delete") {
          state.rules.splice(change.index - 1, 1);
        } else {
          state.rules[change.index - 1].text = change.after;
        }
        return writeBoardProjectRules(root, { revision: state.revision, rules: state.rules }, { detachLink: true });
      });
      applied = request.version;
      return { ok: true, data };
    } catch (error) {
      return cliFailure(error instanceof TaskboardError ? error.code : "ACTION_FAILED", (error as Error).message);
    }
  };
}
