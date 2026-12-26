import { readDialogueReference } from "../desktop/manager-history.ts";
import { number, record, requireRevision, TaskboardError, text } from "./model.ts";
import type { BoardStore } from "./storage.ts";
import { isManual } from "./manual-board.ts";
import type { Task, TaskEvent } from "./model.ts";
import { dialogueQuotes, taskQuestionState } from "./task-messages.ts";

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

// Match quoteMessage in desktop/chat.js. Each block has its own fence.
function quoteBlock(value: string) {
  let length = 3;
  for (const match of value.matchAll(/`+/g)) {
    length = Math.max(length, match[0].length + 1);
  }
  const fence = "`".repeat(length);
  return [fence, value, fence].join("\n");
}

export function draftOwnerQuestions(task: Task, selected?: number) {
  const { history } = task;
  let hasReply = false;
  const questions = new Map<number, TaskEvent>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const [index, event] of history.entries()) {
    if (event.deferredQuestion) questions.delete(event.deferredQuestion);
    if (event.reopenedQuestion) questions.set(index + 1, event);
    if (event.managerResolution) questions.delete(event.managerResolution.question);
    const confirmed = event.action === "chat" && event.actor === "agent" && event.ownerQuestionsResolved === true;
    if (event.to === "draft" || confirmed) {
      questions.clear();
      seen.clear();
      duplicates.clear();
    }
    if (event.ownerQuestion && event.text && !event.reopenedQuestion) {
      const source = event.text.replaceAll("\r\n", "\n");
      if (seen.has(source)) duplicates.add(source);
      seen.add(source);
    }
    if (event.action === "chat" && event.actor === "agent" && event.ownerQuestion &&
        event.chat?.dialogueAudience === "owner") {
      questions.set(index + 1, event);
    }
    if (!hasReply && selected !== undefined && index >= selected && event.action === "chat" && event.actor === "user") {
      hasReply = targetsDraftQuestion(event, selected, history[selected - 1], questions);
    }
  }
  return { questions, duplicates, hasReply };
}

// A reply prevents a manager override. Only a confirmed verdict closes the dialogue.
function targetsDraftQuestion(answer: TaskEvent, selected: number, source: TaskEvent, open: Map<number, TaskEvent>) {
  if (answer.expertMessage?.replyTo !== undefined) {
    return answer.expertMessage.replyTo === selected;
  }
  const quotes = dialogueQuotes(answer.text?.replaceAll("\r\n", "\n") ?? "");
  if (quotes.length) {
    const prompt = source.text?.replaceAll("\r\n", "\n");
    return quotes.some(([, , quote]) => quote.trim() && prompt?.includes(quote));
  }
  // Use the questions visible when the reply arrived. With none visible, protect deferred choices.
  return !open.size || [...open.keys()].at(-1) === selected;
}

export function deferOwnerQuestion(store: BoardStore, id: string, input: Record<string, unknown>) {
  const task = store.card(id);
  requireRevision(task, input.revision, true);
  const question = number(input.question, "question");
  const reason = text(input.reason, "reason", true);
  const { questions: pending, hasReply } = draftOwnerQuestions(task, question);
  if (input.actor !== "manager" || task.status !== "draft" || task.closedAt || isManual(store.index.settings) ||
      !store.index.settings.autoQueue?.held.includes(id) || !task.awaitingOwnerAnswer || !task.awaitingAnswer ||
      task.draftDiscussion || !pending.get(question)?.text || reason.length > 4000 ||
      hasReply ||
      draftOwnerAnswers(store.location.root, task).answers.some(answer => answer.question === question)) {
    throw new TaskboardError("INVALID_INPUT", "Select an unanswered dialogue question in a held draft as manager.");
  }
  const updated = record(task, "defer-owner-question", "manager", "draft", reason);
  updated.history.at(-1)!.deferredQuestion = question;
  updated.deferredOwnerQuestions = [...task.deferredOwnerQuestions ?? [], { question }];
  updated.draftConfirmed = false;
  updated.awaitingOwnerAnswer = pending.size > 1;
  updated.awaitingAnswer = updated.awaitingOwnerAnswer;
  const audience = taskQuestionState(updated).questionAudience;
  updated.awaitingAnswer = audience !== undefined;
  updated.awaitingOwnerAnswer = audience === "owner";
  return store.save(updated);
}

export function reviewDeferredQuestions(task: Task) {
  if (task.status !== "draft" || !task.deferredOwnerQuestions?.some(item => !item.review)) return task;
  const deferred = task.deferredOwnerQuestions.map(item => {
    if (item.review) return item;
    const message = "Проверьте актуальность вопроса №" + item.question + " и действующие полномочия. " +
      "Ответьте через team_message с kind decision, revision и resolution delegated или withdraw при наличии основания. " +
      "Если нужен владелец, выберите resolution reopen.\n" + task.history[item.question - 1].text;
    task = record(task, "coordination", "agent", "draft", message);
    const event = task.history.at(-1)!;
    event.reviewDeferredQuestion = item.question;
    event.messageKind = "question";
    event.expertMessage = { from: task.id, to: "manager" };
    return { question: item.question, review: task.history.length };
  });
  return { ...task, deferredOwnerQuestions: deferred, awaitingAnswer: true };
}

// Match the complete saved quotation, owner comment and decision in the brief.
export function draftOwnerAnswers(project: string, task: Task) {
  const answers: NonNullable<TaskEvent["draftOwnerAnswers"]> = [];
  const { history } = task;
  const { questions, duplicates } = draftOwnerQuestions(task);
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
    const source = event.text?.replaceAll("\r\n", "\n");
    if (!source || duplicates.has(source)) continue;
    const prefix = [task.id, "", "Quote 1:", quoteBlock(source), "User comment:", ""].join("\n");
    const replies = messages.filter(message =>
      Date.parse(message.at) >= Date.parse(event.at) && message.text.startsWith(prefix));
    if (replies.length !== 1) continue;
    const [reply] = replies;
    const matches = updates.filter(update => update.sequence > question &&
      Date.parse(update.at) >= Date.parse(reply.at) &&
      reply.text === prefix + quoteBlock(update.decision));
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
