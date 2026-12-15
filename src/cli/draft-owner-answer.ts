import { readDialogueReference } from "../desktop/manager-history.ts";
import type { Task, TaskEvent } from "./model.ts";
import { taskQuestionState } from "./task-messages.ts";

function briefLines(task: Task) {
  return new Set([...task.description.split(/\r?\n/), ...task.criteria]);
}

function decisionText(note: string) {
  return note.replace(/^(?:Ответ владельца|Owner answer):\s*/i, "");
}

export function markOwnerDecision(before: Task, updated: Task) {
  const event = updated.history.at(-1);
  if (before.status !== "draft" || !before.awaitingOwnerAnswer || event?.actor !== "manager" || !event.text) return;
  const decision = decisionText(event.text);
  event.addedOwnerDecision = !briefLines(before).has(decision) && briefLines(updated).has(decision);
}

// A manager note is not an owner reply. Match a complete saved quotation,
// the owner's comment and the same decision in the brief under review.
export function draftOwnerAnswers(project: string, task: Task) {
  const answers: NonNullable<TaskEvent["draftOwnerAnswers"]> = [];
  const { history } = task;
  const questions = new Map<number, TaskEvent>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const [index, event] of history.entries()) {
    if (event.to === "draft" || (event.chat && event.actor === "user")) {
      questions.clear();
    }
    if (event.ownerQuestion && event.text) {
      if (seen.has(event.text)) duplicates.add(event.text);
      seen.add(event.text);
    }
    if (event.action === "chat" && event.actor === "agent" && event.ownerQuestion &&
        event.chat?.dialogueAudience === "owner") {
      questions.set(index + 1, event);
    }
  }
  const waiting = { answers, complete: false };
  if (!questions.size) return waiting;
  const lines = briefLines(task);
  const updates = history.flatMap((event, index) => {
    if (event.action !== "update" || event.actor !== "manager" || !event.text) return [];
    if (event.addedOwnerDecision === false) return [];
    const decision = decisionText(event.text);
    // Older updates did not record the changed lines. Require explicit attribution.
    if (!event.addedOwnerDecision && decision === event.text) return [];
    if (!decision.trim() || /[?？\n]/.test(decision) || !lines.has(decision)) return [];
    return [{ decision, at: event.at, sequence: index + 1 }];
  });
  if (!updates.length) return waiting;

  let messages;
  try {
    const first = questions.values().next().value!;
    messages = readDialogueReference(project, Date.parse(first.at)).messages
      .map(message => ({ ...message, text: message.text.replaceAll("\r\n", "\n") }));
  } catch {
    // Missing or unreadable evidence must not prevent saving the review.
    return waiting;
  }
  for (const [question, event] of questions) {
    if (!event.text || duplicates.has(event.text)) continue;
    const prefix = [task.id, "", "Quote 1:", "```", event.text, "```", "User comment:", "```"].join("\n") + "\n";
    const replies = messages.filter(message =>
      Date.parse(message.at) >= Date.parse(event.at) && message.text.startsWith(prefix));
    if (replies.length !== 1) continue;
    const [reply] = replies;
    const matches = updates.filter(update => update.sequence > question &&
      Date.parse(update.at) >= Date.parse(reply.at) &&
      reply.text === prefix + update.decision + "\n```");
    if (matches.length === 1) {
      answers.push({ question, messageId: reply.id, update: matches[0].sequence, revision: task.revision });
    }
  }
  const pending = taskQuestionState({
    ...task, awaitingAnswer: false, awaitingOwnerAnswer: false, draftDiscussion: undefined,
  });
  const complete = answers.length === questions.size && !pending.questionAudience;
  return { answers, complete };
}
