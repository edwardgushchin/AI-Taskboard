import { earliestOpenRelease } from "../cli/auto-queue.ts";
import { hasDispatchPlan, launchObstacle, type DispatchTask } from "./auto-queue.ts";
import type { RuntimeEntry } from "./board-runtime.ts";
import { boardDecisions, goalCardQuestions, reserveWhileWaiting, pendingGoalInstructions, goalQueueCondition, goalEventConditions, reserveWait, goalReserveTarget, intervalDeadline, iterativeEnabled, stillWaiting, type IterativeGoalState } from "./iterative-goal.ts";
import type { BoardSettings } from "../cli/model.ts";
import { readGoalMessages, type managerGoalState } from "../cli/manager-goal.ts";
import type { taskActivity } from "../cli/task-activity.ts";

type Card = DispatchTask & Parameters<typeof stillWaiting>[3][number] & {
  managerGoalId?: string;
  goalThreadId?: string;
  activity?: ReturnType<typeof taskActivity>;
};

export function managerStatus(board: { project: string; settings: BoardSettings; tasks: Card[];
  managerInbox?: Parameters<typeof boardDecisions>[1]["managerInbox"] },
  goal: NonNullable<ReturnType<typeof managerGoalState>>, state: IterativeGoalState,
  entries: RuntimeEntry[], limit: number, now: number) {
  const { project, settings, tasks } = board;
  const controls = settings.autoQueue;
  const slots = entries.filter(entry => entry.kind === "slot" && entry.role === "executor");
  const occupied = new Set(slots.flatMap(slot => slot.task ? [slot.task] : []));
  const free = Math.max(0, limit - slots.length);
  const planned = tasks.filter(task => !task.schedule && !task.mergeRepair && hasDispatchPlan(task, settings));
  const busy = (id: string) => entries.some(entry => entry.kind !== "queue" && entry.task === id);
  const rule = state.rules?.find(rule => rule.kind === "reserve");
  const target = rule ? goalReserveTarget(rule, limit) : state.intervalMs || state.rules?.length ? null : 2 * (limit || 1);
  const { ready, waitFor, confirmedDrafts } = goalQueueCondition(tasks, planned, occupied, limit, now, controls,
    target ?? 0, { project, state, busy, threadId: goal.threadId });
  const budget = Boolean(state.dispatchPause === "budget" || goal.dailySharePaused || goal.status === "budgetLimited" || goal.status === "usageLimited");
  const wait = state.planningWait;
  const legacy = !wait && !state.requiredDraftId && state.reserveTurn?.waiting ? state.step : undefined;
  const legacyId = legacy?.match(/T-\d+/u)?.[0];
  const card = tasks.find(task => task.id === (wait?.task ?? legacyId));
  const known = wait && wait.project === project && wait.goalId === goal.id &&
    (wait.kind === "budget" || (card && card.revision >= (wait.revision ?? Infinity) && card.status !== "cancelled"));
  let satisfied = known ? !stillWaiting(wait, project, goal.id, tasks, controls, budget) : null;
  if (legacy && card && reserveWait(legacy)) {
    const done = new Set(tasks.filter(task => task.status === "done").map(task => task.id));
    if (!reserveWait(legacy, done)) {
      satisfied = true;
    }
  }
  const running = entries.some(entry => entry.task === "manager:context" || entry.task === "manager:dialogue" ||
    entry.task === "manager:background");
  const recovery = entries.some(entry => entry.task === "manager:context") &&
    (state.reserveAttempt === "retry-used" || state.reserveAttempt === "last-used");
  const pending = state.reserveAttempt === "retry-pending" || state.reserveAttempt === "last-pending";
  const nextAt = intervalDeadline(state, settings.autoModeEnabledAt ?? 0);
  const events = state.rules?.length ? goalEventConditions(state, tasks, settings.autoModeEnabledAt ?? 0, now) : undefined;
  const trigger = events?.reasons.find(reason => "scope" in reason);
  const decisions = boardDecisions(state, board, busy);
  const seen = new Set(state.questions);
  const inbox = (board.managerInbox ?? []).filter(message => !decisions?.routed.has(message.id + ":" + message.sequence));
  const { pending: mail } = goalCardQuestions(board, inbox, goal.id, goal.threadId, Boolean(decisions), seen);
  const owner = goal.iterativeGoalId ? pendingGoalInstructions(readGoalMessages(project, goal.id), seen) : [];
  const instruction = mail[0]?.id ?? owner[0]?.id;
  const decision = decisions?.reasons.find(reason =>
    reason.kind === "draft" || reason.kind === "question");
  const watched = trigger ?? state.rules?.find(rule => rule.kind !== "reserve");
  const marker = watched && events?.handled[watched.kind + ":" + watched.scope];
  const due = nextAt !== undefined && nextAt <= now;
  let conditionKind = wait?.kind ?? (legacyId && satisfied ? "завершение" : undefined);
  let event = wait?.task ?? wait?.kind ?? legacyId ?? state.requiredDraftId;
  const release = entries.find(entry => entry.kind === "executor-release");
  const epoch = Math.max(settings.autoModeEnabledAt ?? 0, state.observingSince ?? 0);
  const released = free > 0 && release && (release.releasedAt ?? 0) > epoch && release.id !== state.executorReleaseId;
  const stopped = Boolean(state.planningProblem || state.reserveAttempt === "stopped");
  const changed = state.waitFor !== undefined && state.waitFor !== waitFor;
  const parallel = satisfied === false && reserveWhileWaiting(state, waitFor, confirmedDrafts,
    Boolean(released && release?.releasedTask !== wait?.task), false);
  const draft = target !== null && (!wait || satisfied || parallel) ?
    confirmedDrafts?.find(id => !parallel || id !== parallel) : undefined;
  const reconsider = parallel || (stopped && Boolean(waitFor) && (!wait || satisfied) && (changed || released));
  const pendingAction = decision || trigger || due || draft || instruction || reconsider;
  if (decision) {
    conditionKind = decision.kind;
    event = decision.id;
    satisfied = true;
  } else if (instruction) {
    conditionKind = "instructions";
    event = instruction;
    satisfied = true;
  } else if (draft) {
    conditionKind = "draft";
    event = draft;
    satisfied = true;
  } else if (state.requiredDraftId && !wait && !trigger && !due) {
    conditionKind = "draft";
    satisfied = false;
  } else if ((!event || trigger || due) && (watched || nextAt !== undefined)) {
    if (due || !watched) {
      conditionKind = "interval";
      event = "interval";
      satisfied = due;
    } else {
      conditionKind = watched.kind;
      event = trigger && marker?.task ? marker.task : watched.scope;
      const found = watched.scope === "board" || tasks.some(task => task.id === watched.scope);
      satisfied = found ? Boolean(trigger) : null;
    }
  }
  if (reconsider && !trigger && !decision && !due && !draft && !instruction) {
    event = released ? "executor-release" : "reserve";
    conditionKind = "reserve";
    satisfied = true;
  }
  const retryAt = state.retryAt && state.retryAt > now ? state.retryAt : undefined;
  const active = tasks.find(task => task.status === "in_progress" || task.status === "review");
  const last = state.lastTurnAt && state.lastTurnAt <= now ? state.lastTurnAt : null;
  let status = "unknown";
  let reason = "Причина неизвестна";
  let next = "Действие не запланировано";
  let deadline: number | null = null;
  if (running) {
    status = recovery ? "recovering" : "running";
    reason = recovery ? "Повторное планирование" : "Менеджер выполняет ход";
    next = "Дождаться результата хода";
  } else if (budget) {
    status = "budget";
    reason = "Ограничение бюджета";
    next = "Дождаться доступного бюджета";
  } else if (goal.status === "paused" || !settings.autoMode || controls?.paused || !iterativeEnabled(settings, state)) {
    status = "paused";
    reason = "Цель, авторежим или очередь на паузе";
  } else if (goal.status === "active") {
    if (stopped && !pendingAction) {
      status = "stopped";
      reason = state.planningProblem || "Попытки исчерпаны";
    } else if (pendingAction) {
      status = "pending";
      if (conditionKind === "instructions") {
        reason = mail.length ? "Новое сообщение по карточке цели" : "Новое указание владельца";
        next = "Проверить возможность хода по сообщению";
      } else if (conditionKind === "draft") {
        reason = "Черновик доступен для утверждения";
        next = "Проверить возможность утверждения черновика";
      } else {
        reason = reconsider && !decision && !trigger && !due ? "Условия резерва изменились" : "Условие запуска выполнено";
        next = "Проверить возможность хода";
      }
      deadline = retryAt ?? (due ? nextAt : undefined) ?? null;
    } else if (wait && satisfied === false) {
      status = "waiting";
      reason = wait?.reason || reason;
      next = "Проверить условие при изменении доски";
    } else if (wait && satisfied === null) {
      reason = "Состояние условия неизвестно";
    } else if (retryAt || pending) {
      status = "recovering";
      reason = "Ожидается повторная проверка";
      next = "Проверить возможность повтора";
      deadline = retryAt ?? null;
    } else if (state.requiredDraftId || (!wait && !satisfied && state.reserveTurn?.waiting)) {
      status = "waiting";
      reason = state.step || reason;
      next = "Проверить ожидание при изменении доски";
    } else if (target === null) {
      status = "waiting";
      reason = "Ожидание события или интервала";
      next = "Проверить правила цели";
      deadline = nextAt ?? null;
    } else if (slots.length || active || ready || !free || controls?.held.length) {
      status = "waiting";
      if (active || slots.length) {
        reason = "Идёт выполнение или проверка карточек";
      } else if (ready) {
        reason = "В очереди есть работа";
      } else {
        reason = free ? "Карточки удерживаются" : "Нет свободных мест";
      }
      next = "Проверить очередь";
    } else {
      status = "idle";
      reason = satisfied ? "Условие выполнено, очередь пуста" : "Нет работы при свободных местах";
      next = "Проверить необходимость пополнения резерва";
    }
  }

  const finished = card?.activity?.status?.at;
  let end: number | undefined;
  if (satisfied === false) {
    end = now;
  } else if (satisfied && conditionKind === "interval") {
    end = nextAt;
  } else if (satisfied && trigger && !decision && !wait && !legacyId && !draft && !instruction) {
    end = trigger.kind === "idle" ? undefined : marker?.at;
  } else if (satisfied && wait?.kind === "budget") {
    end = state.availableSince;
  } else if (satisfied && wait?.kind === "unblocked") {
    end = Date.parse(card?.activity?.unblocked?.at ?? "");
  } else if (satisfied && wait?.kind === "owner") {
    end = Date.parse(card?.activity?.ownerAnswered?.at ?? "");
  } else if (satisfied && finished && (card?.status === "done" || wait?.kind === "result")) {
    end = Date.parse(finished);
  }
  const knownEnd = end && end <= now && (!last || end >= last) ? end : null;
  const waitingMs = knownEnd && last ? knownEnd - last : null;
  // Only count time after the last transition that could have kept the board busy.
  let since = Math.max(knownEnd ?? 0, state.availableSince ?? 0, settings.autoModeEnabledAt ?? 0, state.observingSince ?? 0, last ?? 0,
    release?.releasedAt ?? 0);
  if (status === "idle") {
    for (const task of tasks) {
      const at = task.activity?.workEnded?.at;
      if (at) {
        since = Math.max(since, Date.parse(at) || 0);
      }
    }
  }
  // A manual hold can disappear without a timestamp in the card history.
  const unknownEnd = satisfied && wait && !knownEnd;
  const idleMs = status !== "idle" ? 0 : !unknownEnd && since && since <= now ? now - since : null;
  event ??= active?.id;
  const unknown = "неизвестно";
  const time = (at: number | null) => at && Number.isSafeInteger(at) && at > 0 && at <= 8.64e15 ?
    new Date(at).toISOString() : unknown;
  const condition = satisfied === null ? unknown : satisfied ? "выполнено" : "не выполнено";
  const labels: Record<string, string> = {
    unknown, pending: "условие выполнено", running: "работает", paused: "пауза", idle: "простой", stopped: "повторы остановлены",
    budget: "лимит", recovering: "восстановление", waiting: "ожидание",
  };
  const capacityReason = describeCapacity(tasks, planned, occupied, controls, now, free, ready, status);
  const lines = [
    `Цель — ${goal.status ?? unknown} · Менеджер — ${labels[status]}`,
    reason,
    `Наблюдение — ${time(now)} · Последний ход завершён — ${time(last)}`,
    `Простой (мс) — ${idleMs ?? unknown} · Ожидание (мс) — ${waitingMs ?? unknown}`,
    `Места заняты — ${slots.length} · Свободны — ${free} · Резерв — ${ready} / ${target ?? "не задан"}`,
    capacityReason,
    `Карточка или событие — ${event ?? unknown} · Условие — ${conditionKind ?? unknown} (${condition})`,
  ];
  const waitingReason = wait?.reason ?? legacy;
  if (waitingReason && waitingReason !== reason) {
    lines.push("Причина ожидания — " + waitingReason);
  }
  lines.push(`Далее — ${next} · Срок — ${time(deadline)}`);
  return { observedAt: now, goal: goal.status, status, reason, lastTurnAt: last, idleMs, waitingMs,
    occupied: slots.length, free, ready, target, capacityReason, event: event ?? null, conditionKind, wait, satisfied, next, deadline, lines };
}

function describeCapacity(tasks: Card[], planned: Card[], occupied: Set<string>, controls: BoardSettings["autoQueue"],
  now: number, free: number, ready: number, status: string) {
  if (!free) return "Все места исполнителей заняты.";
  if (controls?.paused) return "Автозапуск очереди приостановлен.";
  if (ready >= free) return "В очереди достаточно карточек для свободных мест.";
  const release = earliestOpenRelease(tasks);
  const eligible = new Set(planned);
  const reasons: string[] = [];
  for (const card of tasks) {
    if (card.schedule || occupied.has(card.id) || card.status !== "ready") continue;
    const obstacle = launchObstacle(card, now, controls, release, tasks);
    const why = obstacle === "dependencies" ? "ожидает " + card.unfinishedDependencies?.join(", ") :
      obstacle === "held" ? "ручная пауза" : obstacle === "write-blocked" ? "конфликт записи" :
      obstacle === "owner" ? "вопрос владельцу" : obstacle === "manager" ? "вопрос менеджеру" :
      obstacle === "earlier-release" ? "более ранняя веха" :
      card.mergeRepair ? "восстановление слияния" : !eligible.has(card) ? "нет плана запуска" : "";
    if (why) reasons.push(card.id + " — " + why);
  }
  const deficit = "Свободных мест без готовой разовой работы — " + (free - ready) + ".";
  if (reasons.length) return deficit + " " + reasons.join(". ");
  return deficit + (status === "budget" ? " Действует лимит менеджера." : "");
}
