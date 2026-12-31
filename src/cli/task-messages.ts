import localization from "../desktop/localization.cjs";
import { advancedRepairReason, member, number, requireState, taskIdPattern, taskReviewModeVersion, TaskboardError, text } from "./model.ts";
import type { BoardSettings, Task, TaskEvent } from "./model.ts";

export type TaskNotice = { kind: "done" | "taskQuestion"; sequence: number };

export function taskNoticeHistory(task: Pick<Task, "history">): TaskNotice[] {
  const closed = new Set<number>();
  for (const event of task.history) {
    if (event.deferredQuestion) closed.add(event.deferredQuestion);
    if (event.managerResolution) closed.add(event.managerResolution.question);
  }
  return task.history.flatMap((event, index): TaskNotice[] => {
    if (event.to === "done" && event.from !== "done") {
      return [{ kind: "done", sequence: index + 1 }];
    }
    if (event.ownerQuestion || (event.action === "coordination" && event.messageKind === "question" &&
        event.expertMessage?.to === "owner" && event.expertMessage.from !== "owner")) {
      return closed.has(index + 1) ? [] : [{ kind: "taskQuestion", sequence: index + 1 }];
    }
    return [];
  });
}

export function statusNotice(task: Task, event: TaskEvent, language: string | boolean = true) {
  if (event.actor === "user") return;
  if (!event.from || !event.to || event.from === event.to) return;
  const locale = typeof language === "boolean" ? (language ? "ru" : "en") : language;
  const t = (key: string, parameters = {}) => localization.text(key, parameters, locale);
  // Acceptance stores a Git SHA in event.text, not a user-facing outcome.
  if (event.mergedInto) {
    const target = event.mergedInto;
    return t("status.merged", { p0: task.id, p1: task.title, p2: target.id, p3: target.title, p4: target.transferred });
  }
  const detail = event.action === "accept" ? task.result?.summary :
    ["block", "submit", "progress", "request-changes"].includes(event.action) ? event.text : undefined;
  return `${task.id} «${task.title}» — ${t("status." + event.to)}${detail?.trim() ? ": " + detail.trim() : "."}`;
}

export function executorOutcome(event: TaskEvent | undefined) {
  return event?.actor === "agent" && ["submit", "block", "progress", "pause"].includes(event.action);
}

function acceptanceNotice(task: Task, event: TaskEvent | undefined) {
  if (event?.action !== "accept" || event.to !== "done") return;
  const postMerge = postMergePlan(task);
  if (event.actor !== "reviewer" && !postMerge) return;
  return {
    actor: event.actor,
    target: task.git?.target,
    commit: task.git?.accepted,
    ...(postMerge ? { postMerge } : {}),
  };
}

function reviewerReturn(event: TaskEvent | undefined) {
  return event?.actor === "reviewer" && event.action === "request-changes";
}

export function currentReviewApproval(task: Task, settings?: Pick<BoardSettings, "reviewModeVersion">) {
  if (task.status !== "review" || task.expertPlanReview) return;
  let revision = task.revision;
  const repair = task.acceptanceRepair;
  const head = repair?.waitingTarget?.head ?? repair?.targetHead;
  let rechecked = false;
  for (let index = task.history.length - 1; index >= 0; index--) {
    const event = task.history[index];
    // The reviewer can include a question in the same revision as the approval.
    if (event.action === "coordination" && event.actor === "reviewer" && event.messageKind === "question" &&
        event.expertMessage?.from === "reviewer" && event.expertMessage.to === "owner") {
      continue;
    }
    if (event.action === "chat" && !event.messageKind && !event.chat?.files?.length) {
      revision--;
      continue;
    }
    // Only the wait and merge check for this exact pair can carry an approval forward.
    if (repair?.phase === "checking" && event.actor === "agent" &&
        (event.action === "acceptance-target-changed" || event.action === "acceptance-target-checked") &&
        event.repairTarget && event.repairTarget.result !== "conflict" &&
        event.repairTarget.submitted === task.git?.submission?.sha && event.repairTarget.targetHead === head) {
      rechecked = true;
      revision--;
      continue;
    }
    if (event.actor === "reviewer" && event.action === "review-approve" &&
        event.reviewApproval?.revision === revision &&
        (!rechecked || event.reviewApproval.targetHead === head) &&
        (!settings || event.reviewApproval.reviewModeVersion === taskReviewModeVersion(task, settings))) {
      return event;
    }
    break;
  }
}

// A draft turn can finish without access to team_message. Use its chat sequence
// as the mail ID so reading either inbox never appends a second question.
export function withDraftQuestionMail(task: Task): Task {
  if (task.status !== "draft" || !task.awaitingAnswer || task.awaitingOwnerAnswer !== false ||
      task.draftConfirmed || task.draftDiscussion) return task;
  let candidate = -1;
  for (let index = task.history.length - 1; index >= 0; index--) {
    const event = task.history[index];
    if (event.to || event.action === "draft-discussion-running" ||
        (event.action === "chat" && event.actor === "user")) break;
    if (event.expertMessage?.to === "manager" && event.messageKind === "question") return task;
    if (candidate < 0 && event.action === "chat" && event.actor === "agent") {
      if (event.chat?.dialogueAudience !== "manager" || !event.text?.trim() || event.expertMessage) return task;
      candidate = index;
    }
  }
  if (candidate < 0) return task;
  const history = task.history.slice();
  history[candidate] = {
    ...history[candidate],
    messageKind: "question",
    expertMessage: { from: task.id, to: "manager" },
  };
  return { ...task, history };
}

export function draftManagerQuestion(task: Task, sequence: number | undefined) {
  const event = sequence === undefined ? undefined : task.history[sequence - 1];
  return task.status === "draft" && (event?.action === "coordination" || event?.action === "chat") &&
    event.actor === "agent" && event.messageKind === "question" &&
    event.expertMessage?.to === "manager" ? event.expertMessage : undefined;
}

export function activeManagerQuestion(task: Task, event: TaskEvent | undefined) {
  if (!["ready", "in_progress", "blocked", "review"].includes(task.status) ||
      event?.action !== "coordination" || event.messageKind !== "question" ||
      (event.actor !== "agent" && event.actor !== "reviewer")) return;
  if (event.expertMessage?.to === "manager") return event.expertMessage;
}

export function linkedDraftManagerReply(task: Task, event: TaskEvent | undefined) {
  if (!event || event.action !== "coordination" || event.messageKind === "question" || event.reopenedQuestion) return;
  const mail = event.expertMessage;
  if (task.status === "draft" && event.managerResolution && mail?.from === "manager" &&
      mail.replyTo === event.managerResolution.question && mail.to === task.id) {
    return { text: event.text, replyTo: mail.replyTo, question: task.history[mail.replyTo - 1].text };
  }
  if (mail?.from !== "manager" || mail.replyTo === undefined ||
      draftManagerQuestion(task, mail.replyTo)?.from !== mail.to ||
      deferredDependencyReply(task, mail.replyTo, event)) return;
  return { text: event.text, replyTo: mail.replyTo, question: task.history[mail.replyTo - 1].text,
    ...(event.draftDependencyRequiresChoice ? { requiresChoice: true } : {}) };
}

export function draftManagerReply(task: Task, sequence: number, to: string) {
  return task.history.findIndex(event => event.expertMessage?.from === "manager" &&
    event.expertMessage.to === to && event.expertMessage.replyTo === sequence &&
    event.messageKind !== "question" && !deferredDependencyReply(task, sequence, event)) + 1;
}

export function taskQuestionAudience(task: Task) {
  return taskQuestionState(task).questionAudience;
}

function ownerTeamQuestion(event: TaskEvent | undefined) {
  const mail = event?.expertMessage;
  return event?.action === "coordination" && event.messageKind === "question" &&
    mail?.to === "owner" && mail.from !== "owner";
}

export function ownerRelayQuestion(history: TaskEvent[], replyTo: number | undefined, recipient: string) {
  if (replyTo === undefined || recipient === "manager") return;
  const question = history[replyTo - 1];
  if (ownerTeamQuestion(question) && question?.expertMessage?.from === recipient) return replyTo;
}

// The dialogue stores selected text and its optional comment in separate fenced blocks.
export function dialogueQuotes(text: string) {
  const blocks = /^Quote [1-9]\d*:\n(`{3,})\n([\s\S]*?)\n\1$(?:\nUser comment:\n(`{3,})\n([\s\S]*?)\n\3$)?/gm;
  return Array.from(text.matchAll(blocks));
}

export function matchesOwnerAnswer(history: TaskEvent[], question: number, source: number, delivery: number,
  confirmation?: number) {
  if (!Number.isSafeInteger(source) || source <= question || source >= delivery) return false;
  const answer = history[source - 1];
  if (answer?.action !== "chat" || answer.actor !== "user" || !answer.chat || !answer.text) return false;

  if (confirmation !== undefined) {
    if (!Number.isSafeInteger(confirmation) || confirmation <= source || confirmation >= delivery ||
        answer.expertMessage || !answer.text.trim() || /^Quote \d+:/m.test(answer.text)) return false;
    const order = history[confirmation - 1];
    if (order?.action !== "chat" || order.actor !== "user" || !order.chat || order.expertMessage) return false;
    const instruction = order.text?.trim();
    return instruction === `Ответ #${source} на вопрос #${question}` ||
      instruction === `Link answer #${source} to question #${question}`;
  }
  if (answer.expertMessage) {
    return answer.expertMessage.from === "owner" && answer.expertMessage.replyTo === question &&
      answer.expertMessage.to === history[question - 1]?.expertMessage?.from;
  }

  const text = answer.text.replaceAll("\r\n", "\n");
  const quotes = dialogueQuotes(text);
  if (!quotes.length) return false;
  const hasReply = Boolean(text.slice(0, quotes[0].index).trim());

  let matched: number | undefined;
  for (let index = 0; index < source - 1; index++) {
    const event = history[index];
    if (!ownerTeamQuestion(event) || !event.text) continue;
    const questionText = event.text.replaceAll("\r\n", "\n");
    if (!quotes.some(([, , quote]) => quote.trim() && questionText.includes(quote))) continue;
    if (matched !== undefined) return false;
    if (!hasReply && !quotes.some(([, , quote, , comment]) =>
      quote.trim() && comment?.trim() && questionText.includes(quote))) return false;
    matched = index + 1;
  }
  return matched === question;
}

export function acceptedOwnerAnswer(history: TaskEvent[], question: number, delivery: number) {
  let accepted: number | undefined;
  for (let index = question; index < delivery - 1; index++) {
    const event = history[index];
    const source = event.ownerBriefSource;
    if (event.action !== "update" || event.actor !== "user" || source === undefined || source > index ||
        source === accepted || event.text !== history[source - 1]?.text ||
        !matchesOwnerAnswer(history, question, source, delivery)) continue;
    if (accepted !== undefined) return;
    accepted = source;
  }
  return accepted;
}

// Legacy decisions can attest to an answer without a chat sequence.
const ownerConfirmation = /^(?:владелец подтвердил(?:а)?(?: ответ)?|ответ владельца подтвержд[её]н|the owner confirmed)(?: через форму ответа AI Taskboard)?[.:]\s+\S/iu;

export function confirmedOwnerRelay(history: TaskEvent[], event: TaskEvent, index: number) {
  const mail = event.expertMessage;
  if (event.action !== "coordination" || event.actor !== "manager" || mail?.from !== "manager" ||
      event.messageKind === "question") return false;
  const question = ownerRelayQuestion(history, mail.replyTo, mail.to);
  if (question === undefined || question > index) return false;
  if (mail.ownerAnswerSequence !== undefined) {
    return matchesOwnerAnswer(history, question, mail.ownerAnswerSequence, index + 1, mail.ownerConfirmationSequence);
  }
  return event.messageKind === "decision" && (ownerConfirmation.test(event.text?.trim() ?? "") ||
    acceptedOwnerAnswer(history, question, index + 1) !== undefined);
}

function isTargetChange(event: TaskEvent) {
  return event.action === "coordination" && event.actor === "agent" && !event.expertMessage &&
    event.messageKind === "question" &&
    (event.targetChanged || event.text?.startsWith("AI Taskboard integration: TARGET_CHANGED\n"));
}

export function targetChangeQuestion(task: Task) {
  if (task.status !== "review") {
    return;
  }
  for (let index = task.history.length - 1; index >= 0; index--) {
    const event = task.history[index];
    if (event.action === "submit") {
      break;
    }
    if (isTargetChange(event)) {
      return index + 1;
    }
  }
}

export function latestTargetResponse(task: Task, includePending = false, through = task.history.length) {
  const question = targetChangeQuestion(task);
  if (!question) {
    return;
  }
  for (let index = through - 1; index >= question; index--) {
    const event = task.history[index];
    const mail = event.expertMessage;
    if (event.actor === "manager" && event.replyToMessage === question && event.targetReplyHead) {
      return { question, sequence: index + 1, targetHead: event.targetReplyHead };
    }
    if (mail?.from === "manager" && mail.to === "reviewer" && mail.replyTo === question && mail.targetHead) {
      if (!includePending && index + 1 > (task.teamMailNotifiedThrough?.reviewer ?? 0)) {
        // A newer assignment supersedes the earlier one even before delivery.
        return;
      }
      return { question, sequence: index + 1, targetHead: mail.targetHead, responsible: "reviewer" as const };
    }
  }
}

function obsoleteRepairQuestion(task: Task, index: number) {
  const event = task.history[index];
  return event?.text === advancedRepairReason && event.actor === "agent" && event.messageKind === "question" &&
    task.history[index - 1]?.action === "acceptance-failed" &&
    task.history.findLastIndex(item => item.action === "acceptance-target-changed") > index;
}

function directManagerReply(task: Task, event: TaskEvent) {
  if (event.action !== "coordination" || event.actor !== "manager" || event.expertMessage ||
      event.messageKind === "question" || event.replyToMessage === undefined) return;
  const source = task.history[event.replyToMessage - 1];
  if (source && !source.expertMessage && !isTargetChange(source)) {
    return event.replyToMessage;
  }
}

export function taskQuestionState(task: Task, targetResponse?: ReturnType<typeof latestTargetResponse>): {
  draftManagerQuestionText?: string;
  questionAudience?: "owner" | "manager";
  openOwnerQuestionSequences: number[];
  openManagerQuestionSequences?: number[];
} {
  const openOwnerQuestionSequences: number[] = [];
  if (task.status === "cancelled") return { openOwnerQuestionSequences };
  task = withDraftQuestionMail(task);
  let draftManagerQuestionText: string | undefined;
  const openManagerQuestionSequences: number[] = [];
  const answered = new Set<number>();
  if (targetResponse) {
    answered.add(targetResponse.question);
  }
  for (let index = task.history.length - 1; index >= 0; index--) {
    const event = task.history[index];
    const mail = event.expertMessage;
    if (event.action === "chat" && event.actor === "user" && mail?.from === "owner" &&
        mail.replyTo !== undefined && event.text?.trim()) {
      const question = task.history[mail.replyTo - 1];
      if (ownerTeamQuestion(question) && question.expertMessage?.from === mail.to) {
        answered.add(mail.replyTo);
      }
    }
    if (event.action !== "coordination" && !draftManagerQuestion(task, index + 1)) continue;
    // Executor messages cannot be answered through the task inbox while the card is a draft.
    if (!mail && task.status === "draft") continue;
    if (event.messageKind === "question") {
      if (answered.has(index + 1) || obsoleteRepairQuestion(task, index)) {
        continue;
      }
      if (isTargetChange(event) && index + 1 !== targetChangeQuestion(task)) {
        continue;
      }
      if (mail?.to === "owner" && mail.from !== "owner") {
        openOwnerQuestionSequences.push(index + 1);
      }
      if ((!mail && event.actor === "agent") ||
          mail?.to === "manager" && (event.actor === "agent" || event.actor === "reviewer")) {
        openManagerQuestionSequences.push(index + 1);
        if (task.status === "draft") draftManagerQuestionText ??= event.text;
      }
    } else if (!mail) {
      const replyTo = directManagerReply(task, event);
      if (replyTo !== undefined) {
        answered.add(replyTo);
      }
    } else if (mail?.replyTo !== undefined) {
      const question = task.history[mail.replyTo - 1]?.expertMessage;
      if (question?.from === mail.to && question.to === mail.from &&
          (mail.from !== "manager" || !deferredDependencyReply(task, mail.replyTo, event))) {
        answered.add(mail.replyTo);
      } else if (mail.from === "manager" && event.actor === "manager" && !answered.has(mail.replyTo)) {
        if (event.managerResolution?.question === mail.replyTo || confirmedOwnerRelay(task.history, event, index)) {
          answered.add(mail.replyTo);
        }
      }
    }
  }
  if (openOwnerQuestionSequences.length || task.awaitingAnswer === true && task.awaitingOwnerAnswer === true) {
    return { questionAudience: "owner", openOwnerQuestionSequences };
  }
  if (openManagerQuestionSequences.length || (task.status === "draft" && task.awaitingAnswer === true &&
      task.expertPlanReview?.awaitingDraftDiscussion)) {
    return { questionAudience: "manager", openOwnerQuestionSequences,
      ...(task.acceptanceRepair?.phase === "checking" ? { openManagerQuestionSequences } : {}),
      ...(draftManagerQuestionText ? { draftManagerQuestionText } : {}) };
  }
  // Older replies recorded one flag for both audiences.
  if (task.awaitingAnswer === true && task.awaitingOwnerAnswer === undefined) {
    return { questionAudience: "owner", openOwnerQuestionSequences };
  }
  return { openOwnerQuestionSequences };
}

export function pendingDraftDependency(task: Task, question: number) {
  const transition = task.history.findLastIndex(event => event.to !== undefined);
  if (question <= transition + 1) return;
  return task.history.findLast(event => event.draftDependency?.question === question &&
    event.draftDependency.subject)?.draftDependency;
}

const dependencyLabel = /^(?:Обязательная зависимость|Required dependency): /u;
const cancelDependency = /^(?:Отменить обязательную зависимость|Cancel required dependency): ([^\r\n]+)$/u;
const dependencyIdReference = /(?:`#?(T-\d{4,})`|#?(T-\d{4,}))/iu;
const singleDependencyId = new RegExp(`^${dependencyIdReference.source}$`, "iu");
const leadingDependencyId = new RegExp(`^${dependencyIdReference.source}(?![\\p{L}\\p{N}_])`, "iu");
const trailingDependencyLabel = /[ \t]+\([ \t]*(`?#?T-\d[^()\s]*)[ \t]*\)$/iu;
const dependencyIdInText = /(?<![\p{L}\p{N}_])#?(T-\d{4,})(?![\p{L}\p{N}_])/giu;
const dependencyDisjunction = /(?<![\p{L}\p{N}_])(?:или|либо|or)(?![\p{L}\p{N}_])|\s+\/\s+/iu;
const dependencyListSeparator = /^(?:[,;/]|(?:и|and)(?![\p{L}\p{N}_]))/iu;
// Match stems for endings that also occur in nouns such as «части» or «области».
const dependencyInfinitiveStems = [
  "[\\p{Script=Cyrillic}]{2,}(?:[аеёиоуыэюя]ть|чь)",
  "[\\p{Script=Cyrillic}]*(?:блюсти|вести|нести|расти|плести|грести|скрести|трясти|спасти|брести|лезти|везти|ползти)",
  "[\\p{Script=Cyrillic}]+(?:йти|честь)",
  "идти",
];
const dependencyInfinitive = `(?:${dependencyInfinitiveStems.join("|")})(?:ся|сь)?`;
const dependencyListToken = new RegExp(
  `[(),;]|(?<![\\p{L}\\p{N}_])(?:и|and|(?<action>${dependencyInfinitive}))(?![\\p{L}\\p{N}_])`,
  "giu",
);
const actionAtStart = new RegExp(`^(?:[«"„“]\\s*)?${dependencyInfinitive}(?![\\p{L}\\p{N}_])`, "iu");
const sequenceConnector = "(?:затем|потом|далее|после\\s+чего|then|next|after\\s+which)\\s+";
const sequenceAtStart = new RegExp(`^(?:(?:а|but)\\s+)?${sequenceConnector}\\S`, "iu");
const introductoryContext = /^(?:[«"„“]\s*)?(?:(?:что|that)\s+)?(?:(?<nominal>после|перед|до)(?!\s+того(?:\s|$))|после|перед|до|когда|если|как|поскольку|after|before|when|if|once|as|because)\s+/iu;
const dependencyConjunction = "(?:или|либо|и|or|and)\\s+";
const dependencySeparator = `\\s*(?:[,/;]\\s*(?:${dependencyConjunction})?|${dependencyConjunction})\\s*`;
const dependencyLabelSuffix = "[ \\t]*\\([^()\\r\\n?？]*\\)";
const labelledDependencyId = `${dependencyIdReference.source}(?:${dependencyLabelSuffix})?`;
const dependencyLabelOnly = new RegExp(`^${dependencyLabelSuffix}$`, "u");
const dependencyOptionsList = new RegExp(`^${labelledDependencyId}(?:${dependencySeparator}${labelledDependencyId})+$`, "iu");
const listedDependencyId = new RegExp(labelledDependencyId, "giu");
const alternativeDependencyIds = `(?:${labelledDependencyId}${dependencySeparator}|${dependencyIdReference.source}\\s*\\(\\s*${dependencyConjunction})` +
  `${dependencyIdReference.source}(?![\\p{L}\\p{N}_])`;
const alternativeDependenciesInOption = new RegExp(`(?<![\\p{L}\\p{N}_])${alternativeDependencyIds}`, "iu");

export function draftDependencySubject(message: string | undefined) {
  if (!message || !dependencyLabel.test(message)) return;
  return dependencySubject(message.replace(dependencyLabel, "").trimEnd());
}

function dependencySubject(subject: string) {
  if (!/^[^\s«»"\r\n][^«»"\r\n]{0,199}$/u.test(subject) || /[?？]$/u.test(subject)) return;
  if (dependencyDisjunction.test(subject) || hasTopLevelDependencyList(subject) || hasListedDependencyIds(subject)) {
    return;
  }

  // Sentence punctuation is optional on a card reference. Keep it in an ordinary title.
  const referenceText = subject.replace(/[.!]$/u, "");
  const leading = leadingDependencyId.exec(referenceText);
  if (leading) {
    const id = normalizeDependencyId(leading);
    const suffix = referenceText.slice(leading[0].length);
    if (hasAnotherDependencyId(suffix, id)) return;
    if (!suffix || dependencyLabelOnly.test(suffix)) return id;
  }

  const trailing = trailingDependencyLabel.exec(referenceText);
  if (trailing) {
    const reference = singleDependencyId.exec(trailing[1]);
    if (!reference) return;
    const id = normalizeDependencyId(reference);
    if (!hasAnotherDependencyId(referenceText.slice(0, trailing.index), id)) return id;
  }

  // A malformed reference on its own cannot be used as a title for a new draft.
  if (!/^`?#?T-\d\S*$/iu.test(subject)) return subject;
}

export function draftDependencyRequest(task: Task, sequence: number) {
  const message = task.history[sequence - 1]?.text;
  const subject = draftDependencySubject(message);
  if (subject) return { subject, legacy: false };

  const legacy = /^Владелец выбрал отдельную карточку по ([^.\r\n]+)\./u.exec(message ?? "");
  if (legacy && message?.includes("как обязательную зависимость")) {
    const topic = legacy[1].replace(/^уч[её]ту /u, "учёт ");
    if (draftDependencyDecision(task, topic, true, sequence).sequence) return { subject: topic, legacy: true };
  }
}

function releaseChangesForbidden(text: string) {
  if (/до\s+(?:согласования|одобрения)|не\s+выполня(?:ть|й|йте)(?!\p{L})/iu.test(text)) {
    return true;
  }
  const change = /(?:изменить|менять|исправить|развернуть|добавить|убрать|снять|трогать|вносить)(?!\p{L})/iu;
  if (/нельзя/iu.test(text) && text.split(/[.!?;]/u).some(part => /нельзя/iu.test(part) && change.test(part))) {
    return true;
  }
  return /не\s+(?:(?:(?:из)?меня|исправля|трога|назнача|добавля)(?:й(?:те)?|ть)|вноси(?:те|ть)?)(?!\p{L})/iu.test(text) ||
    /только\s+проверь|без\s+изменений|\b(?:do not|don't)\b/iu.test(text);
}

function draftReleaseTarget(id: string, message = "") {
  if (!/выпуск|релиз|\brelease\b/iu.test(message) || draftDependencySubject(message)) {
    return;
  }
  // Only a direct instruction can bypass the manager. A verb inside a question is not one.
  const request = message.trimStart();
  const imperative = /^(?:пожалуйста,?\s+)?(?:(?:исправь|поменяй|разверни)(?:те)?\s+направление зависимости|убери(?:те)?\s+обратную зависимость)(?!\p{L})/iu;
  const english = /^(?:please\s+)?(?:reverse|fix|correct)\s+(?:the\s+)?(?:release\s+)?dependency\b/iu;
  const confirmation = /^можешь исправить направление зависимости и подтвердить сохранение\?/iu;
  const direct = !/[?？]/u.test(request) && (imperative.test(request) || english.test(request));
  if (!direct && !confirmation.test(request)) {
    return;
  }
  if (releaseChangesForbidden(request)) {
    return;
  }
  const ids = new Set(message.match(/\bT-\d{4,}\b/g));
  if (ids.delete(id) && ids.size === 1) {
    return [...ids][0];
  }
}

function releaseAccessDenied(reply: string) {
  return /(?:нет|без)\s+(?:доступа|прав)(?!\p{L})|недоступ|доступ.{0,60}(?<!не\s)ограничен|cannot access|unavailable|permission denied/iu.test(reply) ||
    /(?:отсутству(?:ет|ют)|нет)\s+(?:инструмент(?:а|ов|ы)?\s+)?[`«"]?task_(?:show|update)(?![\p{L}\p{N}_])/iu.test(reply) ||
    /(?:отсутству(?:ет|ют)|нет)\s+[`«"]?(?:редактирован|прав[ао]?\s+на запись)/iu.test(reply);
}

function confirmedReleaseReversal(task: Task, question: string, reply: string) {
  if (!task.milestone || task.draftConfirmed || task.awaitingOwnerAnswer) {
    return;
  }
  const ids = new Set(question.match(/\bT-\d{4,}\b/g));
  if (!ids.delete(task.id) || ids.size !== 1) {
    return;
  }
  const [releaseTarget] = ids;
  const releaseVersion = task.milestone.title;
  const fix = task.id;
  const request = question.trim().replace(/#(?=T-\d)/g, "").replace(/\s+/gu, " ");
  const answer = reply.replace(/#(?=T-\d)/g, "");
  const remove = `${releaseTarget} из зависимостей ${fix}`;
  const add = `${fix} в зависимости ${releaseTarget}`;
  // Only known context may surround the request. A matching fragment can be quoted or conditional.
  const change = `Исправите направление связи, убрав ${remove} и добавив ${add}?`;
  const explanation = `У ${fix} указана зависимость от ${releaseTarget}, хотя ${releaseTarget} требует приёмки ` +
    `всех исправлений ${releaseVersion}, включая ${fix}.`;
  const consequence = "Иначе проверка выпуска будет ждать исправления, которое сама блокирует.";
  const followUp = "Можете передать исправление менеджеру с правом редактирования и подтвердить результат после сохранения? " +
    `В ${fix} всё ещё указана ${releaseTarget}. Нужно подтвердить, что ${fix} больше не ждёт ${releaseTarget}, ` +
    `а в зависимостях ${releaseTarget} есть ${fix}.`;
  let proposal = request;
  if (proposal.startsWith(explanation + " ")) {
    proposal = proposal.slice(explanation.length + 1);
  }
  if (proposal.endsWith(" " + consequence)) {
    proposal = proposal.slice(0, -consequence.length - 1);
  }
  const direct = proposal.replace(/^(?:Можно|Можете|Можешь) /u, "") === `убрать ${remove} и добавить ${add}?`;
  if (!direct && proposal !== change && proposal !== followUp) {
    return;
  }
  // Consume the whole answer. An unexplained clause may qualify an otherwise valid handoff.
  const confirmation = /^(?:да,\s*)?подтверждаю\s+(?:именно\s+)?эту\s+правку$/iu;
  const noWriteAccess = /^(?:нет доступа к (?:записи|редактированию)|нет прав на (?:запись|редактирование)|в доступе к записи отказано)$/iu;
  const direction = `${fix} — исправление для ${releaseVersion}, поэтому по правилу выпуска проверка ${releaseTarget} должна ждать его приёмки`;
  const context = new Set([
    "Связь нужно развернуть",
    `В ${fix} подтверждена зависимость от ${releaseTarget}`,
    `Менеджеру с правом редактирования нужно снять её, затем проверить зависимости ${releaseTarget} и добавить ${fix}, если её там нет`,
    `Прочитать ${releaseTarget} не удалось, связи не менял`,
    "Передать запрос другому менеджеру и сохранить изменения в этом сеансе нельзя",
    "Подтвердить результат можно после повторного чтения обеих карточек",
    "Решение владельца не требуется",
  ]);
  let confirmed = false;
  let denied = false;
  for (const sentence of answer.trim().split(/(?<=[.!])\s+/u)) {
    const part = sentence.replace(/[.!]$/u, "");
    if (noWriteAccess.test(part) || part === "В этом сеансе доступен только ответ по черновику" ||
        part === `Доступ ограничен ответом по назначенному черновику, чтение ${releaseTarget} отклонено`) {
      denied = true;
      continue;
    }
    const action = part.replace(/^Менеджеру с правом редактирования /u, "").replace(/^Нужно /u, "нужно ");
    if (confirmation.test(part) || part === direction || part === `${releaseTarget} должна ждать ${fix}` ||
        action === `нужно убрать ${remove} и добавить ${add}` ||
        action === `нужно убрать ${remove}, проверить наличие ${fix} в зависимостях ${releaseTarget} и добавить её при отсутствии`) {
      confirmed = true;
      continue;
    }
    if (!context.has(part) && part.replace(/^В ревизии \d+ /u, "") !== `${fix} по-прежнему ждёт ${releaseTarget}`) {
      return;
    }
  }
  if (confirmed && denied) {
    return { releaseTarget, releaseVersion };
  }
}

function releaseHandoff(task: Task, sequence: number, event: TaskEvent) {
  if ((event.messageKind !== "update" && event.messageKind !== "decision") ||
      event.actor !== "manager" || event.expertMessage?.from !== "manager" ||
      event.expertMessage.to !== task.id || event.expertMessage.replyTo !== sequence) {
    return;
  }
  const question = task.history[sequence - 1]?.text ?? "";
  const reply = event.text ?? "";
  if (releaseChangesForbidden(question) || releaseChangesForbidden(reply)) {
    return;
  }
  const reversal = confirmedReleaseReversal(task, question, reply);
  if (reversal) {
    // A follow-up addressed to this decision supersedes the original request.
    const decision = task.history.indexOf(event) + 1;
    if (decision && task.history.some((item, index) => item.expertMessage?.replyTo === decision &&
        draftManagerQuestion(task, index + 1)?.from === task.id)) {
      return;
    }
    return reversal;
  }
  if (event.messageKind !== "update" || !releaseAccessDenied(reply) ||
      !/по правилу выпуска/iu.test(question) || !/исправлени/iu.test(question) ||
      !/включена ли|входит ли|добавлена ли/iu.test(question) || !/зависимост/iu.test(question)) {
    return;
  }
  const versions = new Set(question.match(/\b\d+\.\d+(?:\.\d+)?(?:-[\w.-]+\w)?\b/g));
  const ids = new Set(question.match(/\bT-\d{4,}\b/g));
  if (!ids.delete(task.id) || ids.size !== 1 || versions.size !== 1) {
    return;
  }
  const [releaseTarget] = ids;
  const [releaseVersion] = versions;
  const replyVersions = new Set(event.text?.match(/\b\d+\.\d+(?:\.\d+)?(?:-[\w.-]+\w)?\b/g));
  const replyIds = new Set(event.text?.match(/\bT-\d{4,}\b/g));
  replyIds.delete(task.id);
  if (replyIds.size === 1 && replyIds.has(releaseTarget) && replyVersions.size === 1 && replyVersions.has(releaseVersion)) {
    return { releaseTarget, releaseVersion };
  }
}

export function draftCommandSkill(task: Task, sequence: number) {
  if (draftManagerQuestion(task, sequence)?.from !== task.id || task.expertPlanReview) return;
  const request = task.history[sequence - 1].text ?? "";
  const fields = [...request.matchAll(/\bwork\.skillChecks\.([\w-]+)\.command\b/g)];
  if (fields.length !== 1 || !/^(?:Исправить команду|Correct command): |(?:сохран|закреп|замен|передать).*expert_plan/iu.test(request)) return;
  const skill = fields[0][1];
  const work = task.expertTeam?.work;
  const check = work?.skillChecks?.[skill];
  if (work?.skills?.includes(skill) && check && "command" in check) return skill;
}

function deferredDependencyReply(task: Task, sequence: number, event: TaskEvent) {
  const reply = event.text ?? "";
  // A failed lookup is a progress update. Only a saved owner decision can reopen the request.
  if (task.status === "draft" && event.messageKind === "update" && !event.draftDependencyId &&
      /\bUSER_DIRECTION_REQUIRED\b/u.test(reply) && draftManagerQuestion(task, sequence)?.from === task.id) {
    const subject = draftDependencySubject(task.history[sequence - 1].text);
    if (subject && taskIdPattern.test(subject)) {
      const decision = draftDependencyDecision(task, subject, false, sequence);
      if (decision.sequence > decision.cancellation) return true;
    }
  }
  if (draftCommandSkill(task, sequence) && releaseAccessDenied(reply)) {
    return true;
  }
  if (task.status === "draft" && releaseHandoff(task, sequence, event)) {
    return true;
  }
  if (!event.draftDependencyId && task.status === "draft" && draftReleaseTarget(task.id, task.history[sequence - 1]?.text)) {
    return !releaseChangesForbidden(reply) && (releaseAccessDenied(reply) || /не могу подтвердить/iu.test(reply));
  }
  return !event.draftDependencyId && event.text?.includes("ID отдельной карточки неизвестен.") &&
    event.text.includes("В этом сеансе нет инструментов для поиска, создания и связывания карточек.") &&
    draftDependencyRequest(task, sequence)?.legacy === true;
}

export function matchesDraftDependency(subject: string, task: Pick<Task, "id" | "title">, legacy = false) {
  if (legacy && subject === "учёт управляемой кучи") {
    const title = task.title.toLowerCase();
    return /^(?:(?:подключить|добавить) уч[её]т управляемой кучи|уч[её]т управляемой кучи)(?:$| )/u.test(title) ||
      /^подключить управляемую кучу к общему сч[её]тчику памяти(?:$| )/u.test(title);
  }
  return taskIdPattern.test(subject) ? task.id === subject : task.title === subject;
}

function normalizeDependencyId(match: RegExpExecArray) {
  return (match[1] ?? match[2]).toUpperCase();
}

function hasAnotherDependencyId(text: string, id: string) {
  return [...text.matchAll(dependencyIdInText)].some(match => match[1].toUpperCase() !== id);
}

function hasTopLevelDependencyList(subject: string, afterReference?: number, allowIntroduction = false) {
  const hasCardReference = Boolean(subject.match(dependencyIdInText));
  let listStartsAt = afterReference ?? 0;
  let startsWithAction = actionAtStart.test(subject);
  let introduction = allowIntroduction ? introductoryContext.exec(subject) : null;
  let depth = 0;
  for (const token of subject.matchAll(dependencyListToken)) {
    if (token.groups?.action) {
      // A work verb can end a prepositional introduction without a comma.
      if (depth === 0 && introduction?.groups?.nominal) {
        introduction = null;
        startsWithAction = true;
        listStartsAt = token.index;
      }
      continue;
    }
    if (token[0] === "(") {
      depth++;
    } else if (token[0] === ")") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && token.index > 0 && token.index + token[0].length < subject.length) {
      const following = subject.slice(token.index + token[0].length).trimStart();
      if (token[0] === ";" || sequenceAtStart.test(following) ||
          (afterReference !== undefined && token.index >= afterReference)) {
        return true;
      }
      if (introduction) {
        if (token[0] === ",") {
          introduction = introductoryContext.exec(following);
          startsWithAction = actionAtStart.test(following);
          // After the introduction, check lists even before the first card ID.
          listStartsAt = token.index + token[0].length;
        }
        continue;
      }
      if ((hasCardReference && token.index >= listStartsAt) ||
          (startsWithAction && actionAtStart.test(following))) {
        return true;
      }
      // In an instruction, two names form a list unless they share one action.
      // In an explanation, a comma or conjunction can belong to introductory context.
      if (afterReference === undefined && (token[0] === "," || !startsWithAction)) {
        return true;
      }
    }
  }
  return false;
}

function dependencyListRemainder(afterId: string) {
  let depth = 0;
  const start = afterId.startsWith("`") ? 1 : 0;
  // Skip the closing parentheses around the ID and any balanced notes after it.
  for (let index = start; index < afterId.length; index++) {
    const character = afterId[index];
    if (character === "(") {
      depth++;
    } else if (character === ")") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && character !== " " && character !== "\t") {
      const separator = dependencyListSeparator.exec(afterId.slice(index));
      if (separator) {
        return afterId.slice(index + separator[0].length);
      }
      return;
    }
  }
}

function hasListedDependencyIds(text: string) {
  for (const reference of text.matchAll(dependencyIdInText)) {
    const afterId = text.slice(reference.index + reference[0].length);
    const remaining = dependencyListRemainder(afterId);
    if (remaining && hasAnotherDependencyId(remaining, normalizeDependencyId(reference))) {
      return true;
    }
  }
  return false;
}

function normalizeDependencySubject(subject: string) {
  const match = singleDependencyId.exec(subject);
  return match ? normalizeDependencyId(match) : subject;
}

function dependencyIdQuestion(sourceId: string, question: string) {
  const prompt = /^(?:Вынести (\S+) в отдельную обязательную зависимость|Make (\S+) a separate required dependency)\?(?:\s+(.+))?$/isu.exec(question.trim());
  if (!prompt) return;
  const reference = (prompt[1] ?? prompt[2]).replace(/^«(.+)»$|^"(.+)"$|^“(.+)”$/u, "$1$2$3");
  const id = singleDependencyId.exec(reference);
  if (!id) return;
  const target = normalizeDependencyId(id);
  if (target === sourceId) return;

  // Only the rationale for waiting and the in-card alternative may follow a yes/no prompt.
  const note = prompt[3];
  if (note) {
    const reason = /^Рекомендую дождаться (?:е[её]|его) завершения(?:, чтобы [^.!?？;\r\n]+)?[.!]?$/iu;
    const alternative = /^Другой вариант\s*[—–-]\s*[^.!?？;\r\n]+ в рамках #?T-\d{4,}[.!]?$/iu;
    const [first, second, extra] = note.split(dependencyOptionSentenceBreak);
    if (hasAnotherDependencyId(note, sourceId) || dependencyDisjunction.test(note) ||
        /(?:^|\s)(?:и|затем|потом|не|также|дополнительно)\s/iu.test(note) ||
        extra !== undefined) {
      return;
    }
    if (reason.test(first)) {
      if (second !== undefined && !alternative.test(second)) return;
    } else if (second !== undefined || !alternative.test(first)) {
      return;
    }
  }
  return { title: target, subject: target };
}

function selectedDependencyOption(question: string, answer: string) {
  const id = singleDependencyId.exec(answer);
  if (!id) return;
  const prompts = [...question.matchAll(
    /^(?:Какую карточку (?:сделать обязательной зависимостью|выбрать в качестве обязательной зависимости)|Which card should (?:be|I make) a required dependency):[ \t]*([^?\r\n]+)\?[ \t]*$/gimu,
  )];
  if (prompts.length !== 1) return;
  const options = prompts[0][1].trimEnd();
  if (!dependencyOptionsList.test(options)) return;
  const selected = normalizeDependencyId(id);
  if ([...options.matchAll(listedDependencyId)].some(match => normalizeDependencyId(match) === selected)) return selected;
}

function dependencyCommand(message: string) {
  const subject = draftDependencySubject(message);
  if (subject) return subject;
  const commands = [
    `^(?:сделай(?:те)?|сделать) ${dependencyIdReference.source} обязательной зависимостью[.!]?$`,
    `^(?:добавь(?:те)?|добавить) ${dependencyIdReference.source} (?:как обязательную зависимость|в качестве обязательной зависимости)[.!]?$`,
    `^(?:добавь(?:те)?|добавить) обязательную зависимость от ${dependencyIdReference.source}[.!]?$`,
    `^(?:make|add) ${dependencyIdReference.source} (?:as )?a required dependency[.!]?$`,
    `^add a required dependency on ${dependencyIdReference.source}[.!]?$`,
  ];
  for (const command of commands) {
    const match = new RegExp(command, "iu").exec(message);
    if (match) return normalizeDependencyId(match);
  }
}

const existingDependencyAction = [
  "дожд(?:аться|[её]тся)(?: (?:миграции|завершения|при[её]мки))?",
  "(?:пере)?использовать(?: (?:существующую )?карточку)?",
  "wait for(?: (?:the )?(?:migration in|completion of|acceptance of))?",
  "(?:reuse|use)(?: the existing card)?",
].join("|");
const existingDependencyReference = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:${existingDependencyAction})\\s+${dependencyIdReference.source}(?![\\p{L}\\p{N}_])`,
  "giu",
);
const coordinatedDependencyAction = new RegExp(
  `(?:(?<![\\p{L}\\p{N}_])(?:и|and)\\s+(?:${sequenceConnector})?|,\\s*${sequenceConnector})$`,
  "iu",
);
const currentTaskChoice = /в (?:этой|текущей|исходной) (?:задаче|карточке)|in (?:this|the current|the original) (?:task|card)/iu;
const inTaskOptionSeparator = new RegExp(
  `(?:,?\\s+(?:а|или|либо|but|while|or)\\s+)?[«"„“](?:${currentTaskChoice.source})[»"“”]`,
  "iu",
);
const dependencyOptionSentenceBreak = /(?<=[.!?][»"“”]?)\s+(?=[\p{L}«"„“])|\r?\n[ \t]*\r?\n\s*/u;
const dependencyDiscussionResumes = new RegExp(
  "^(?:" +
  "(?:когда (?:миграция|эта работа|зависимость) завершится,\\s*)?разбор продолжится|" +
  "после (?:миграции|этой работы|завершения зависимости) (?:мы )?продолжим разбор|" +
  "(?:when (?:the migration|this work|the dependency) (?:is complete|completes),\\s*)?(?:the )?analysis (?:will resume|resumes)" +
  ")[.!]?[»\"“”]?\\.?$",
  "iu",
);

function dependencyChoice(question: string, sourceId: string, legacy: boolean) {
  if (legacy) {
    const match = /(?:^|[.!?] )Как (?:оформляем|оформить) (.+?) [—–-] отдельной карточкой, которую нужно завершить до сдачи (T-\d+), или прямо в (T-\d+)\?$/u.exec(question);
    if (match?.[2] === sourceId && match[3] === sourceId) return { title: match[1], subject: match[1] };
  }

  const prompts = [...question.matchAll(/(?<=^|[.!?]\s|\n)\s*(?:Вынести «([^«»\r\n]+)» в отдельную обязательную зависимость|Make "([^"\r\n]+)" a separate required dependency)\?/giu)];
  if (prompts.length !== 1) return;
  const title = dependencySubject(prompts[0][1] ?? prompts[0][2]);
  if (!title) return;
  const explanations = [...question.matchAll(/(?:[«"„“]отдельной карточкой[»"“”]\s+означает|"separate card"\s+means),?\s+/giu)];
  if (explanations.length > 1) return;
  let option = "";
  const explanation = explanations[0];
  if (explanation) {
    const start = explanation.index + explanation[0].length;
    const end = prompts[0].index >= start ? prompts[0].index : question.length;
    const separateOption = question.slice(start, end).split(inTaskOptionSeparator)[0].trimEnd();
    const [work, ...followUp] = separateOption.split(dependencyOptionSentenceBreak);
    // Only a description of the same work's effect on the discussion can follow the choice.
    if (followUp.some(sentence => !dependencyDiscussionResumes.test(sentence))) {
      return;
    }
    option = work;
  }
  if (/[?？]/u.test(option) || alternativeDependenciesInOption.test(option) ||
      dependencyDisjunction.test(option) || hasListedDependencyIds(option)) {
    return;
  }

  // Bind an ID to the proposed dependency action, including when the same option names the source of new work.
  const references = [...option.matchAll(existingDependencyReference)];
  const first = references[0];
  if (first) {
    const beforeAction = option.slice(0, first.index);
    if (coordinatedDependencyAction.test(beforeAction) ||
        (actionAtStart.test(beforeAction) && beforeAction.trimEnd().endsWith(","))) {
      return;
    }
  }
  // Check for lists after any introductory clauses, including lists before the first ID.
  const afterReference = first ? first.index + first[0].length : undefined;
  if (hasTopLevelDependencyList(option, afterReference, true)) {
    return;
  }
  const targets = new Set(references.map(normalizeDependencyId));
  if (taskIdPattern.test(title)) targets.add(title);
  const newDraft = /(?:нов|отдельн)(?:ый черновик|ую карточку)|\bnew (?:draft|card)\b/iu.test(option);
  const negated = /(?:^|\s)(?:не|not|без|without)\s/iu.test(option);
  if (targets.size > 1 || (targets.size > 0 && (newDraft || negated))) return;
  const [target] = targets;
  if (target) {
    if (first && hasAnotherDependencyId(option.slice(first.index + first[0].length), target)) return;
    return { title, subject: target };
  }

  const mentionsOtherCard = [...option.matchAll(dependencyIdInText)].some(match => match[1].toUpperCase() !== sourceId);
  if (newDraft || !mentionsOtherCard) return { title, subject: title };
}

function ownerDependencyChoice(message: string) {
  const separate = /^(?:(?:да,\s*|давайте\s+|выбираю\s+)?отдельной ?карточкой|(?:yes,\s*|use a\s+)?separate card)[.!]?$/iu;
  const inTask = new RegExp(`^(?:(?:давайте|оставим|keep it)\\s+)?(?:${currentTaskChoice.source})[.!]?$`, "iu");
  const lines = message.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const choices = lines.filter(line => separate.test(line) || inTask.test(line));
  if (choices.length !== 1) return;
  const otherLines = lines.filter(line => line !== choices[0]);
  const other = otherLines.join("\n");
  const quotedOrQuestion = /^(?:>|["«“‘'`])|\?/mu;
  const otherChoice = /отдельной ?карточкой|separate card/iu;
  const negation = /(?:^|\s)(?:нет|не (?:надо|нужно|должны)|no|not)(?:\s|[,.!]|$)/iu;
  const rejectsSeparation = /(?<![\p{L}\p{N}_])(?:не[ \t]+(?:выносить|выносим|выносите|выноси|вынести|вынесем|выделять|выделить)|don['’]t[ \t]+(?:separate|split[ \t]+out))(?![\p{L}\p{N}_])/iu;
  if (quotedOrQuestion.test(other) || otherChoice.test(other) || currentTaskChoice.test(other) ||
      negation.test(other) || rejectsSeparation.test(other) ||
      otherLines.some(line => dependencyLabel.test(line) || cancelDependency.test(line) || dependencyCommand(line))) {
    return;
  }
  return separate.test(choices[0]) ? "separate" : "in-task";
}

export function draftDependencyDecision(task: Task, subject: string, legacy = false, before = task.history.length + 1) {
  const transition = task.history.findLastIndex(event => event.to !== undefined);
  let previousChat: TaskEvent | undefined;
  let sequence = 0;
  let cancellation = 0;
  let selectedSubject = subject;
  let selectedTitle = subject;
  for (let index = transition + 1; index < task.history.length; index++) {
    const event = task.history[index];
    if (!event.chat || event.action !== "chat") continue;
    if (event.actor === "user") {
      const latestText = event.text ?? "";
      const previousQuestion = previousChat?.actor === "agent" ? previousChat.text ?? "" : "";
      const idQuestion = previousChat?.ownerQuestion && !event.expertMessage
        ? dependencyIdQuestion(task.id, previousQuestion) : undefined;
      const context = idQuestion ?? dependencyChoice(previousQuestion, task.id, legacy);
      const choice = context && (context.title === subject || context.subject === subject) &&
        (idQuestion && /^(?:да|yes)[.!]?$/iu.test(latestText.trim()) ? "separate" : ownerDependencyChoice(latestText));
      const direct = dependencyCommand(latestText) ?? selectedDependencyOption(previousQuestion, latestText);
      const cancelled = cancelDependency.exec(latestText)?.[1];
      const cancelsSelection = cancelled && [subject, selectedSubject, selectedTitle].includes(normalizeDependencySubject(cancelled));
      if (choice === "in-task" || cancelsSelection) {
        cancellation = index + 1;
      } else if (index + 1 < before && (choice === "separate" || direct === subject)) {
        sequence = index + 1;
        selectedSubject = choice === "separate" && context ? context.subject : subject;
        selectedTitle = choice === "separate" && context ? context.title : subject;
      } else if (index + 1 < before) {
        sequence = 0;
      }
    }
    previousChat = event;
  }
  return { sequence, cancellation, subject: selectedSubject };
}

export function reviewDecisionSequence(task: Task) {
  const submission = task.history.findLastIndex(event => event.action === "submit");
  const latest = task.history.findLastIndex((event, index) =>
    event.reviewEvidence !== undefined || event.reviewClarification !== undefined || event.ownerBriefSource !== undefined ||
    ((event.expertMessage?.to === "reviewer" || event.expertMessage?.to.startsWith("review:")) &&
      confirmedOwnerRelay(task.history, event, index)) ||
    (event.messageKind === "decision" && event.expertMessage &&
    event.expertMessage.from === "owner" &&
    (["team", "reviewer", "manager"].includes(event.expertMessage.to) || event.expertMessage.to.startsWith("review:"))));
  return latest > submission ? latest + 1 : 0;
}

function requestsIndependentRun(sentence: string) {
  const request = sentence.trim();
  const russian = /^(?:(?:прошу\s+)?(?:организовать|провести|выполнить|запустить|заказать)|организуй(?:те)?|проведи(?:те)?|прошу|нужен|требуется|запрашиваю)\s+(?:новый\s+)?независимый\s+(?:прогон|запуск)(?!\p{L})/iu;
  const english = /^(?:please\s+)?(?:arrange|schedule|perform|start|request(?:ing)?|need)\s+(?:(?:an?|the)\s+)?(?:new\s+)?independent (?:re)?run\b/iu;
  return russian.test(request) || english.test(request);
}

// Derive the stop from history so notes saved before this field existed also work.
export function reviewStop(task: Task) {
  if (task.status !== "review") return;
  const index = task.history.findLastIndex(event =>
    event.action === "submit" || event.action === "review-note" || event.action === "review-approve");
  const event = task.history[index];
  const note = event?.reviewNote;
  if (!note || note.missingStages || note.revision !== task.revision || note.decision !== reviewDecisionSequence(task)) return;
  const sequence = index + 1;
  const reason = event.text ?? "";
  if (taskQuestionAudience(task) === "owner") return { sequence, kind: "owner", reason };

  for (let i = index - 1; i >= note.decision; i--) {
    const mail = task.history[i];
    if (["submit", "review-note", "review-approve"].includes(mail.action)) break;
    if (mail.expertMessage?.from !== "reviewer" || mail.expertMessage.to !== "manager" ||
        mail.messageKind !== "update" || !mail.text) continue;
    if (mail.text.split(/[.!?\n]/u).some(requestsIndependentRun)) {
      return { sequence, kind: "run", reason: mail.text, request: i + 1 };
    }
  }
  const missing = task.criteria.flatMap((criterion, i) =>
    note.evidence?.[i] === null ? [String(i + 1) + ". " + criterion] : []);
  if (missing.length) return { sequence, kind: "clarify", reason: missing.join("\n") };
  return { sequence, kind: "note", reason };
}

function postMergePlan(task: Task) {
  const afterMerge = /после слияния|after (?:the )?merge|post-merge/iu;
  const manager = /менеджер|manager/iu;
  const submission = task.history.findLastIndex(event => event.action === "submit");
  const clarification = task.history.findLast((event, index) => index > submission && event.text &&
    (event.ownerBriefSource !== undefined || event.expertMessage?.from === "owner" && event.messageKind === "decision") &&
    afterMerge.test(event.text) && manager.test(event.text));
  return clarification?.text ?? task.description.split("\n").find(line =>
    /^(?:после слияния|after (?:the )?merge|post-merge)/iu.test(line.trim()) && manager.test(line))
    ?? task.criteria.find(criterion => afterMerge.test(criterion) && manager.test(criterion));
}

export function taskMessages(task: Task, recipient: "manager" | "agent") {
  if (recipient === "manager") task = withDraftQuestionMail(task);
  const stop = recipient === "manager" ? reviewStop(task) : undefined;
  const lifecycle = task.history.findLastIndex(event => event.to !== undefined || executorOutcome(event));
  const approval = recipient === "manager" ? currentReviewApproval(task) : undefined;
  const latestSubmissionEvent = recipient === "manager" && !["done", "cancelled"].includes(task.status)
    ? task.history.findLastIndex(event => ["submit", "request-changes", "return-to-draft"].includes(event.action)) : -1;
  return task.history.flatMap((event, index) => {
    if (event.expertMessage && (recipient !== "manager" || event.expertMessage.from === "manager" ||
        event.expertMessage.from !== "owner" && !["manager", "owner", "team"].includes(event.expertMessage.to))) return [];
    const targetChanged = isTargetChange(event);
    if (targetChanged && index + 1 !== targetChangeQuestion(task)) {
      return [];
    }
    if (event.reviewPolicySubmission && (task.status !== "review" || approval ||
        event.reviewPolicySubmission !== latestSubmissionEvent + 1)) return [];
    const notice = stop?.sequence === index + 1 && (stop.kind === "run" || stop.kind === "clarify");
    const question = recipient === "manager" ? draftManagerQuestion(task, index + 1) : undefined;
    const message = question || (event.action === "coordination" &&
      (event.expertMessage ? recipient === "manager" : event.actor === (recipient === "manager" ? "agent" : "manager")));
    const outcome = recipient === "manager" && index === lifecycle && executorOutcome(event);
    const accepted = recipient === "manager" && index === lifecycle && acceptanceNotice(task, event);
    const returned = index === latestSubmissionEvent && reviewerReturn(event);
    if (!notice && !message && !outcome && !accepted && !returned && event !== approval) return [];
    if (outcome && event.action === "submit" && approval) return [];
    if (question && draftManagerReply(task, index + 1, question.from)) return [];
    const releaseTarget = question && draftReleaseTarget(task.id, event.text);
    let handoff;
    if (question && !releaseTarget && question.from === task.id) {
      for (const item of task.history) {
        handoff = releaseHandoff(task, index + 1, item);
        if (handoff) break;
      }
    }
    return [{
      id: task.id, title: task.title, sequence: index + 1, at: event.at, status: task.status,
      ...(targetChanged ? { targetChanged: true as const, previousTargetResponse: latestTargetResponse(task, true)?.sequence } : {}),
      ...(event.expertMessage ? { expertMessage: event.expertMessage } : {}),
      ...(question ? { draftQuestion: true as const, draftCommandSkill: draftCommandSkill(task, index + 1),
        releaseTarget: releaseTarget || handoff?.releaseTarget, releaseVersion: handoff?.releaseVersion,
        ...(pendingDraftDependency(task, index + 1) ? { draftDependencyPending: true as const } : {}) } : {}),
      ...(notice ? { reviewStop: stop.kind, submitted: task.git?.submission?.sha, targetHead: event.reviewNote?.targetHead } : {}),
      kind: notice ? "decision" : message ? event.messageKind ?? "update" : event.action, replyTo: event.replyToMessage,
      text: notice ? (stop.kind === "run" ? "Нужен независимый прогон. " : "Нет одобрения. Уточните критерии. ") + stop.reason
        : accepted ? task.result?.summary : event.text, ...(outcome && event.action === "submit" ? { result: task.result } : {}),
      ...(accepted || {}),
      ...(event === approval || returned ? { actor: "reviewer" as const, target: task.git?.target } : {}),
      ...(outcome && event.action === "block" ? { blocked: task.blocked } : {}),
      ...(outcome && event.action === "progress" ? { nextStep: task.nextStep } : {}),
    }];
  });
}

export function needsManagerAttention(kind: string) {
  return kind === "question" || kind === "decision" || kind === "block" || kind === "submit" || kind === "accept" ||
    kind === "review-approve" || kind === "request-changes";
}

type ManagerNotice = ReturnType<typeof taskMessages>[number] & {
  dependencyState?: string;
  draftDependencies?: { id: string; status: string; summary?: string }[];
};

export function managerInbox(tasks: Task[]): ManagerNotice[] {
  return tasks.flatMap(task => {
    const targetQuestion = targetChangeQuestion(task);
    const active = ["ready", "in_progress", "blocked", "review"].includes(task.status);
    const answered = new Set<number>();
    for (const event of task.history) {
      const replyTo = directManagerReply(task, event);
      if (replyTo !== undefined) {
        answered.add(replyTo);
      }
      const mail = event.expertMessage;
      if (mail?.from === "manager" && mail.replyTo !== undefined && event.messageKind !== "question" &&
          activeManagerQuestion(task, task.history[mail.replyTo - 1])?.from === mail.to &&
          !deferredDependencyReply(task, mail.replyTo, event)) {
        answered.add(mail.replyTo);
      }
    }
    const request = reviewStop(task)?.request;
    return taskMessages(task, "manager").filter(message => {
      if (message.sequence === request || obsoleteRepairQuestion(task, message.sequence - 1)) {
        return false;
      }
      const direct = active && message.kind === "question" && !message.expertMessage;
      if (direct || message.sequence === targetQuestion || activeManagerQuestion(task, task.history[message.sequence - 1])) {
        return !answered.has(message.sequence);
      }
      return message.draftQuestion || message.sequence > (task.managerReadThrough ?? 0);
    });
  })
    .sort((left, right) => left.at.localeCompare(right.at) || left.id.localeCompare(right.id) || left.sequence - right.sequence);
}

export function sendTaskMessage(task: Task, input: Record<string, unknown>, sender: "manager" | "agent"): Task {
  const message = text(input.text, "text", true);
  if (message.length > 4000) throw new TaskboardError("INVALID_INPUT", "Keep coordination messages within 4000 characters.");
  const kind = input.kind === undefined ? "update" : member(input.kind, ["question", "update", "decision"], "kind");
  const replyTo = input.replyTo === undefined ? undefined : number(input.replyTo, "replyTo", 1);
  const mail = replyTo === undefined ? undefined : task.history[replyTo - 1]?.expertMessage;
  if (sender === "manager" && mail) {
    if (mail.to !== "manager") {
      throw new TaskboardError("INVALID_INPUT", "This team message is addressed to " + mail.to + ". Leave the reply to that recipient.");
    }
    throw new TaskboardError("INVALID_INPUT", `Use team_message with id ${task.id}, to ${mail.from}, and replyTo ${replyTo}.`);
  }
  requireState(task, sender === "manager" ? ["ready", "in_progress", "blocked", "review"] : ["in_progress", "blocked", "review"]);
  if (replyTo !== undefined && !taskMessages(task, sender).some(message => message.sequence === replyTo)) {
    throw new TaskboardError("INVALID_INPUT", "Reply to a message addressed to you on this card.");
  }
  // Communication does not change the work specification or invalidate a Git preview.
  return { ...task, history: [...task.history, { at: new Date().toISOString(), action: "coordination",
    actor: sender, text: message, messageKind: kind, replyToMessage: replyTo }] };
}

export function acknowledgeTaskMessages(task: Task, input: Record<string, unknown>): Task {
  const through = number(input.through, "through", 1);
  if (through <= (task.managerReadThrough ?? 0)) return task;
  const event = task.history[through - 1];
  if (!(event?.action === "coordination" && (event.actor === "agent" || event.actor === "reviewer" || event.expertMessage?.from === "owner")) && !executorOutcome(event) && !acceptanceNotice(task, event) &&
      !reviewerReturn(event) && !event?.reviewNote && !(event?.action === "review-approve" && event.actor === "reviewer")) {
    throw new TaskboardError("INVALID_INPUT", "Acknowledge an existing inbox message.");
  }
  return { ...task, managerReadThrough: through };
}
