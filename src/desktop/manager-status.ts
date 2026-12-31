import { hasDispatchPlan, type DispatchTask } from "./auto-queue.ts";
import type { RuntimeEntry } from "./board-runtime.ts";
import { boardDecisions, goalQueueCondition, goalEventConditions, reserveWait, goalReserveTarget, intervalDeadline, iterativeEnabled, stillWaiting, type IterativeGoalState } from "./iterative-goal.ts";
import type { BoardSettings } from "../cli/model.ts";
import type { managerGoalState } from "../cli/manager-goal.ts";
import type { taskActivity } from "../cli/task-activity.ts";

type Card = DispatchTask & Parameters<typeof stillWaiting>[3][number] & {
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
    target ?? 0, { project, state, busy });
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
  const decision = boardDecisions(state, board, busy)?.reasons.find(reason =>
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
  const reconsider = stopped && target !== null && (!wait || satisfied) &&
    (changed || released || confirmedDrafts?.length);
  if (decision) {
    conditionKind = decision.kind;
    event = decision.id;
    satisfied = true;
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
  if (reconsider && !trigger && !decision && !due) {
    event = confirmedDrafts?.[0] ?? (released ? "executor-release" : "reserve");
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
    if (stopped && !reconsider && !trigger && !decision && !due) {
      status = "stopped";
      reason = state.planningProblem || "Попытки исчерпаны";
    } else if (reconsider || decision || trigger || due) {
      status = "pending";
      reason = reconsider && !decision && !trigger && !due ? "Условия резерва изменились" : "Условие запуска выполнено";
      next = "Проверить возможность хода";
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

  const unblocked = wait?.kind === "unblocked" && satisfied && conditionKind === wait.kind;
  const resumedAt = unblocked ? Date.parse(card?.activity?.unblocked?.at ?? "") : 0;
  // Only count time after the last transition that could have kept the board busy.
  let since = Math.max(resumedAt, state.availableSince ?? 0, settings.autoModeEnabledAt ?? 0, state.observingSince ?? 0, last ?? 0,
    release?.releasedAt ?? 0);
  if (status === "idle") {
    for (const task of tasks) {
      const at = task.activity?.workEnded?.at;
      if (at) {
        since = Math.max(since, Date.parse(at) || 0);
      }
    }
  }
  const idleMs = status !== "idle" ? 0 : since && since <= now ? now - since : null;
  const finished = card?.activity?.status?.at;
  let end: number | undefined;
  if (satisfied === false) {
    end = now;
  } else if (unblocked) {
    end = resumedAt;
  } else if (satisfied && conditionKind === "interval") {
    end = nextAt;
  } else if (satisfied && trigger && !decision && !wait && !legacyId) {
    end = trigger.kind === "idle" ? undefined : marker?.at;
  } else if (satisfied && wait?.kind === "budget") {
    end = state.availableSince;
  } else if (satisfied && finished && card?.status === "done") {
    end = Date.parse(finished);
  }
  const waitingMs = end && last && last <= end && end <= now ? end - last : null;
  event ??= active?.id;
  const unknown = "неизвестно";
  const time = (at: number | null) => at && Number.isSafeInteger(at) && at > 0 && at <= 8.64e15 ?
    new Date(at).toISOString() : unknown;
  const condition = satisfied === null ? unknown : satisfied ? "выполнено" : "не выполнено";
  const labels: Record<string, string> = {
    unknown, pending: "условие выполнено", running: "работает", paused: "пауза", idle: "простой", stopped: "повторы остановлены",
    budget: "лимит", recovering: "восстановление", waiting: "ожидание",
  };
  const lines = [
    `Цель — ${goal.status ?? unknown} · Менеджер — ${labels[status]}`,
    reason,
    `Наблюдение — ${time(now)} · Последний ход завершён — ${time(last)}`,
    `Простой (мс) — ${idleMs ?? unknown} · Ожидание (мс) — ${waitingMs ?? unknown}`,
    `Места заняты — ${slots.length} · Свободны — ${free} · Резерв — ${ready} / ${target ?? "не задан"}`,
    `Карточка или событие — ${event ?? unknown} · Условие — ${conditionKind ?? unknown} (${condition})`,
  ];
  const waitingReason = wait?.reason ?? legacy;
  if (waitingReason && waitingReason !== reason) {
    lines.push("Причина ожидания — " + waitingReason);
  }
  lines.push(`Далее — ${next} · Срок — ${time(deadline)}`);
  return { observedAt: now, goal: goal.status, status, reason, lastTurnAt: last, idleMs, waitingMs,
    occupied: slots.length, free, ready, target, event: event ?? null, conditionKind, wait, satisfied, next, deadline, lines };
}
