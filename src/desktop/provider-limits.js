// Also loaded by node tests; the browser uses the same minimum and freshness rules.
globalThis.providerLimitSummary = (providers, now = Date.now()) => {
  const fresh = providers.map(provider => {
    if (provider.state !== "ready") return provider;
    if (!provider.observedAt || now - provider.observedAt > 180_000) return { ...provider, state: "stale" };
    const windows = provider.windows.filter(window => !window.resetsAt || window.resetsAt > now);
    if (windows.some(window => window.remaining === 0)) return { ...provider, windows };
    if (windows.length !== provider.windows.length) return { ...provider, state: "stale" };
    if (provider.incomplete) return { ...provider, state: "unknown" };
    return provider;
  });
  const known = fresh.filter(provider => provider.state === "ready").flatMap(provider =>
    provider.windows.filter(window => validRemaining(window.remaining)).map(window => ({ ...window, provider: provider.provider })));
  return { providers: fresh, lowest: known.sort((a, b) => a.remaining - b.remaining)[0],
    unavailable: fresh.filter(provider => provider.state !== "ready").length };
};

globalThis.providerLimitResetCount = (provider, now = Date.now()) => {
  const { state, observedAt, availableResetCount } = provider;
  if (!["ready", "no_windows", "unknown"].includes(state)) return;
  if (observedAt === undefined || observedAt > now || now - observedAt > 180_000) return;
  if (Number.isSafeInteger(availableResetCount) && availableResetCount >= 0) return availableResetCount;
};

globalThis.providerLimitWindowLabel = (minutes, locale) => {
  const t = (key, parameters) => globalThis.taskboardLocalization.text(key, parameters, globalThis.taskboardLocalization.resolve([locale]));
  if (minutes === 10080) return t("limits.weekly");
  if (minutes === 1440) return t("limits.daily");
  if (!(minutes > 0)) return t("limits.window");
  const [value, unit] = minutes % 1440 === 0 ? [minutes / 1440, "day"] :
    minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
  const duration = new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(value);
  return t("limits.duration", { duration });
};

globalThis.providerLimitResetDuration = (resetsAt, now, locale) => {
  if (!Number.isFinite(resetsAt)) return;
  const remaining = Math.max(0, resetsAt - now);
  const hours = Math.floor(remaining / 3_600_000);
  const format = (value, unit, unitDisplay = "narrow") =>
    new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay }).format(value);
  if (hours >= 24) return format(Math.floor(hours / 24), "day", "long") + " " + format(hours % 24, "hour");
  if (hours >= 1) return format(hours, "hour");
  return format(Math.ceil(remaining / 60_000), "minute");
};

const weeklyMinutes = 7 * 24 * 60;
const dayMillis = 24 * 60 * 60_000;
const forecastFreshness = 60_000;
const validLimitTime = time => Number.isSafeInteger(time) && time > 0 && time <= 8.64e15;
const validRemaining = remaining => Number.isFinite(remaining) && remaining >= 0 && remaining <= 100;

function weeklyWindowStart({ startsAt, resetsAt, durationMins }) {
  const start = startsAt === undefined ? resetsAt - durationMins * 60_000 : startsAt;
  return validLimitTime(resetsAt) && validLimitTime(start) && start < resetsAt ? start : undefined;
}

function weeklyForecast(snapshot, window, now) {
  const { remaining, resetsAt } = window;
  const { observedAt } = snapshot;
  if (validLimitTime(resetsAt) && now >= resetsAt) return { state: "waiting" };
  const used = validRemaining(remaining) ? 100 - remaining : undefined;
  const startsAt = weeklyWindowStart(window);
  const age = now - startsAt;
  const left = resetsAt - now;
  const duration = resetsAt - startsAt;
  const validWindow = startsAt !== undefined && age >= 0;
  const elapsed = validWindow ? age / duration * 100 : undefined;
  const data = { elapsed, used };
  if ((remaining !== undefined && used === undefined) || window.invalidForecastBalance || window.invalidForecastTime ||
      (observedAt !== undefined && (!validLimitTime(observedAt) || observedAt > now || observedAt < startsAt)) ||
      (resetsAt !== undefined && !validWindow) ||
      (window.startsAt !== undefined && !validLimitTime(window.startsAt))) {
    return { ...data, state: "invalid" };
  }
  if (snapshot.state === "stale" || now - observedAt >= forecastFreshness) return { ...data, state: "stale" };
  if (snapshot.state !== "ready" || observedAt === undefined || resetsAt === undefined || remaining === undefined) {
    return { ...data, state: "insufficient" };
  }
  if (remaining === 0) return { ...data, state: "exhausted" };
  if (used === 0) return { ...data, state: "zero" };
  // Codex reports whole percent steps. Avoid extrapolating before the clock
  // has covered one such step, or classifying a one-point gap as meaningful.
  if (elapsed < 1) return { ...data, state: "insufficient" };
  const gap = used - elapsed;
  const tolerance = 1 + 1e-12;
  const state = Math.abs(gap) <= tolerance ? "schedule" : gap > 0 ? "early" : "reserve";
  const currentRate = used / age;
  const allowedRate = remaining / left;
  const untilExhaustion = remaining / currentRate;
  return {
    ...data,
    state,
    pace: used / elapsed,
    untilExhaustion,
    beforeReset: left - untilExhaustion,
    reserve: Math.max(0, remaining - currentRate * left),
    currentPerDay: currentRate * dayMillis,
    allowedPerDay: allowedRate * dayMillis,
    correction: currentRate / allowedRate,
  };
}

if (typeof document !== "undefined") {
  const control = document.getElementById("status-limits");
  const panel = document.getElementById("provider-limits");
  const localization = globalThis.taskboardLocalization;
  const t = (key, parameters) => localization.text(key, parameters);
  panel.tabIndex = -1;
  let providers = [];
  let boardBudget;
  let commonBudget;
  let quotaWait;
  let quotaPlan;
  let savingQuotaPlan = false;
  let quotaPlanSaveFailed = false;
  let project;
  let boardReset = { pending: false, failed: false };
  let displayedLocale;
  let resettingCodex = false;
  let codexResetOutcome = "";
  let forecastTimer;
  let refreshVersion = 0;
  const weeklyResets = new Map();

  function appendText(parent, text, className) {
    const paragraph = document.createElement("p");
    paragraph.textContent = text;
    if (className) paragraph.className = className;
    parent.append(paragraph);
    return paragraph;
  }

  function renderWeekly(snapshot, window, now, previousDetails) {
    const quota = document.createElement("div");
    quota.className = "limits-window limits-weekly";
    const identity = JSON.stringify([window.name, window.resetsAt]);
    quota.dataset.weeklyWindow = identity;
    const forecast = weeklyForecast(snapshot, window, now);
    const locale = localization.locale;
    const percent = new Intl.NumberFormat(locale, { style: "percent" });
    const decimal = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    const row = appendText(quota, "", "limits-row");
    const title = document.createElement("span");
    const bucket = window.name && window.name.toLowerCase() !== snapshot.provider.toLowerCase() ? " · " + window.name : "";
    title.textContent = t("limits.weekly") + bucket;
    row.append(title);
    if (forecast.state !== "waiting" && validRemaining(window.remaining)) {
      const remaining = document.createElement("span");
      remaining.textContent = t("limits.remaining_label", { percent: percent.format(window.remaining / 100) });
      row.append(remaining);
    }

    for (const [key, value] of [["elapsed", forecast.elapsed], ["used", forecast.used]]) {
      if (value === undefined) continue;
      const label = t("limits.forecast." + key);
      const metric = appendText(quota, "", "limits-row limits-forecast-metric");
      const name = document.createElement("span");
      name.textContent = label;
      const number = document.createElement("span");
      number.textContent = percent.format(value / 100);
      metric.append(name, number);
      const meter = document.createElement("meter");
      meter.min = 0;
      meter.max = 100;
      meter.value = value;
      meter.dataset.metric = key;
      meter.setAttribute("aria-label", label);
      meter.setAttribute("aria-valuetext", number.textContent);
      quota.append(meter);
    }

    if (forecast.state !== "waiting" && validLimitTime(window.resetsAt)) {
      appendCountdown(quota, window.resetsAt, now, true);
      const date = new Intl.DateTimeFormat(locale, {
        month: "long",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      });
      appendText(quota, t("limits.forecast.reset_date", { time: date.format(window.resetsAt) }), "limits-reset");
    }

    const box = document.createElement("div");
    box.className = "limits-forecast";
    box.dataset.forecastState = forecast.state;
    quota.append(box);
    if (forecast.pace !== undefined) {
      const pace = appendText(box, "", "limits-row limits-forecast-pace");
      const label = document.createElement("span");
      label.textContent = t("limits.forecast.pace");
      const number = document.createElement("strong");
      number.textContent = decimal.format(forecast.pace) + "×";
      pace.append(label, number);
    }
    appendText(box, t("limits.forecast." + forecast.state), "limits-forecast-status");
    if (forecast.state === "early") {
      const duration = millis => globalThis.providerLimitResetDuration(now + millis, now, locale);
      appendText(box, t("limits.forecast.exhaustion_time", { time: duration(forecast.untilExhaustion) }));
      appendText(box, t("limits.forecast.before_reset", { time: duration(forecast.beforeReset) }));
    } else if (forecast.state === "reserve") {
      appendText(box, t("limits.forecast.reserve_amount", { percent: percent.format(forecast.reserve / 100) }));
    }
    if (forecast.pace !== undefined) {
      const details = document.createElement("details");
      details.open = previousDetails.get(identity) ?? false;
      const summary = document.createElement("summary");
      summary.textContent = t("limits.forecast.details");
      details.append(summary);
      appendText(details, t("limits.forecast.current_rate", { rate: decimal.format(forecast.currentPerDay) }));
      appendText(details, t("limits.forecast.allowed_rate", { rate: decimal.format(forecast.allowedPerDay) }));
      const factor = forecast.state === "early" ? forecast.correction : 1 / forecast.correction;
      appendText(details, t("limits.forecast.adjust_" + forecast.state, { factor: decimal.format(factor) }));
      box.append(details);
      appendText(quota, t("limits.forecast.note"), "limits-forecast-note");
    }
    return quota;
  }
  function createResetButton(actionClass, labelKey, pending) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button quiet limits-action " + actionClass;
    button.textContent = t("limits.reset_button");
    button.setAttribute("aria-label", t(labelKey));
    button.setAttribute("aria-disabled", String(pending));
    return button;
  }
  function appendCountdown(section, resetsAt, now, withMinutes = false) {
    let time = globalThis.providerLimitResetDuration(resetsAt, now, localization.locale);
    if (time === undefined) return;
    const minutes = Math.floor((resetsAt - now) / 60_000) % 60;
    if (withMinutes && resetsAt - now >= 3_600_000 && minutes > 0) {
      const format = new Intl.NumberFormat(localization.locale, { style: "unit", unit: "minute", unitDisplay: "narrow" });
      time += " " + format.format(minutes);
    }
    const reset = document.createElement("p");
    reset.className = "limits-reset";
    reset.textContent = t("limits.reset_countdown", { time });
    section.append(reset);
  }
  function render() {
    if (!localization.state().english) return;
    displayedLocale = localization.locale;
    const label = t("limits.label");
    panel.setAttribute("aria-label", label);
    const now = Date.now();
    clearTimeout(forecastTimer);
    forecastTimer = undefined;
    let nextForecastBoundary = Infinity;
    const previousDetails = new Map(Array.from(panel.querySelectorAll(".limits-weekly details"), details =>
      [details.closest(".limits-weekly").dataset.weeklyWindow, details.open]));
    const snapshots = (quotaWait || weeklyResets.size) && !providers.some(provider => provider.provider === "Codex")
      ? [...providers, { provider: "Codex", state: "unknown", windows: [] }]
      : providers;
    const summary = globalThis.providerLimitSummary(snapshots, now);
    const lowest = summary.lowest;
    const exhausted = Boolean(quotaWait);
    const warning = exhausted || lowest?.remaining === 0 ? t("limits.exhausted") :
      lowest?.remaining <= 10 ? t("limits.low") : "";
    const caption = exhausted ? warning : lowest ? `${label} ${Math.floor(lowest.remaining)}%` : label + " ?";
    control.querySelector("span").textContent = caption;
    const overviewText = t("limits.summary", { count: summary.providers.length, unavailable: summary.unavailable });
    const description = `${caption}: ${overviewText}. ` +
      (lowest ? `${lowest.provider}: ${t("limits.remaining", { percent: Math.floor(lowest.remaining) })}. ` : "") +
      (exhausted ? "" : warning);
    control.title = description;
    control.setAttribute("aria-label", description);
    control.classList.toggle("quota-low", Boolean(warning));
    control.classList.toggle("quota-exhausted", exhausted);
    const content = document.createElement("div");
    if (summary.providers.length !== 1) {
      const overview = document.createElement("p");
      overview.className = "limits-overview";
      overview.textContent = overviewText;
      content.append(overview);
    }
    for (const [index, provider] of summary.providers.entries()) {
      const group = document.createElement("section");
      const header = document.createElement("header");
      header.className = "limits-header";
      const title = document.createElement("h3");
      title.textContent = t("limits.provider", { provider: provider.provider });
      header.append(title);
      if (provider.plan) {
        const plan = document.createElement("span");
        plan.className = "limits-plan";
        plan.textContent = provider.plan.replaceAll("_", " ").replace(/\b[a-z]/g, letter => letter.toUpperCase());
        header.append(plan);
      }
      group.append(header);
      content.append(group);
      const snapshot = snapshots[index];
      const codex = provider.provider === "Codex";
      if (!["ready", "unsupported", "no_windows"].includes(provider.state)) {
        const status = document.createElement("p");
        status.textContent = t("limits." + provider.state);
        group.append(status);
      }
      const windows = provider.state === "ready" ? provider.windows : [];
      if (provider.provider === "Codex" && quotaWait && !windows.some(window => window.remaining === 0)) {
        const reason = document.createElement("p");
        reason.textContent = t("limits.exhausted");
        group.append(reason);
        appendCountdown(group, quotaWait.resetsAt, now);
      }
      for (const window of windows) {
        if (codex && window.durationMins === weeklyMinutes) continue;
        const quota = document.createElement("div");
        quota.className = "limits-window";
        const row = document.createElement("p");
        row.className = "limits-row";
        const windowLabel = globalThis.providerLimitWindowLabel(window.durationMins, localization.locale);
        const bucket = window.name && window.name.toLowerCase() !== provider.provider.toLowerCase() ? " · " + window.name : "";
        const name = document.createElement("span");
        name.textContent = windowLabel + bucket;
        const percent = Math.floor(window.remaining);
        const value = document.createElement("span");
        value.textContent = new Intl.NumberFormat(localization.locale, { style: "percent" }).format(percent / 100);
        row.append(name, value);
        const meter = document.createElement("meter");
        meter.min = 0; meter.max = 100; meter.value = window.remaining;
        meter.setAttribute("aria-label", name.textContent);
        meter.setAttribute("aria-valuetext", t("limits.remaining", { percent }));
        quota.append(row, meter);
        appendCountdown(quota, window.resetsAt, now);
        if (window.remaining <= 10) {
          const warning = document.createElement("p");
          warning.textContent = t(window.remaining === 0 ? "limits.exhausted" : "limits.low");
          quota.append(warning);
        }
        group.append(quota);
      }
      if (codex) {
        const weekly = [
          ...snapshot.windows.filter(window => window.durationMins === weeklyMinutes),
          ...(snapshot.weeklyWithoutBalance ?? []),
        ];
        for (const [name, resetsAt] of weeklyResets) {
          if (now < resetsAt) {
            nextForecastBoundary = Math.min(nextForecastBoundary, resetsAt);
          } else if (!weekly.some(window => window.name === name)) {
            weekly.push({ name, resetsAt });
          }
        }
        for (const window of weekly) {
          const previousReset = weeklyResets.get(window.name);
          const forecastWindow = previousReset <= now
            ? { name: window.name, resetsAt: previousReset }
            : window;
          group.append(renderWeekly(snapshot, forecastWindow, now, previousDetails));
          const expiresAt = snapshot.observedAt + forecastFreshness;
          if (snapshot.state === "ready" && expiresAt > now) {
            nextForecastBoundary = Math.min(nextForecastBoundary, expiresAt);
          }
        }
        if (!weekly.length && (snapshot.state === "unknown" || snapshot.incomplete ||
            snapshot.windows.some(window => window.durationMins === undefined))) {
          appendText(group, t("limits.forecast.insufficient"), "limits-forecast-status");
        }
      }
      const count = globalThis.providerLimitResetCount(snapshot, now);
      if (count === undefined) continue;
      const resets = document.createElement("p");
      resets.className = "limits-reset-count";
      const available = document.createElement("span");
      available.textContent = t("limits.available_resets", { count: new Intl.NumberFormat(localization.locale).format(count) });
      resets.append(available);
      group.append(resets);
      if (count > 0 && snapshot.resetAccount) {
        const reset = createResetButton("limits-account-reset", "limits.reset_codex", resettingCodex);
        reset.addEventListener("click", async () => {
          if (resettingCodex) return;
          resettingCodex = true;
          reset.setAttribute("aria-disabled", "true");
          codexResetOutcome = "";
          try {
            const outcome = await window.taskboard.resetCodexLimits(snapshot.resetAccount);
            if (outcome !== "cancelled") codexResetOutcome = outcome;
          } catch {
            codexResetOutcome = "failed";
          } finally {
            resettingCodex = false;
            render();
          }
        });
        resets.append(reset);
      }
      const expirations = count > 0 ? snapshot.resetCreditExpirations?.filter(time => time === null || time > now) : undefined;
      if (expirations?.length) {
        const list = document.createElement("ul");
        list.className = "limits-reset-credits";
        for (const time of expirations) {
          const item = document.createElement("li");
          item.textContent = time === null ? t("limits.reset_expiry_unknown") :
            t("limits.reset_expires", { time: new Date(time).toLocaleString(localization.locale) });
          list.append(item);
        }
        group.append(list);
      }
    }
    if (codexResetOutcome) {
      const status = document.createElement("p");
      status.setAttribute("role", "status");
      status.textContent = t("limits.reset_result." + codexResetOutcome);
      content.append(status);
    }
    function appendBudget(budget, scope) {
      if (!budget?.limit) return;
      const quota = document.createElement("section");
      quota.className = "limits-window";
      quota.dataset[scope + "Budget"] = "";
      const title = document.createElement("strong");
      title.textContent = t("limits." + scope + ".title");
      const meter = document.createElement("meter");
      meter.max = budget.limit;
      meter.value = budget.remaining;
      meter.setAttribute("aria-label", title.textContent);
      const remaining = document.createElement("small");
      remaining.className = "limits-budget-remaining";
      remaining.textContent = budgetRemaining(budget);
      quota.append(title, meter, remaining);
      appendCountdown(quota, budget.resetsAt, now);
      if (budget.reason) {
        const reason = document.createElement("p");
        reason.textContent = t("limits." + scope + "." + budget.reason);
        quota.append(reason);
      }
      content.append(quota);
    }
    const plan = document.createElement("div");
    plan.className = "limits-quota-plan";
    const planLabel = document.createElement("label");
    const planSwitch = document.createElement("input");
    planSwitch.id = "limits-quota-plan-switch";
    planSwitch.type = "checkbox";
    planSwitch.setAttribute("role", "switch");
    planSwitch.checked = Boolean(quotaPlan?.enabled);
    planSwitch.setAttribute("aria-disabled", String(savingQuotaPlan));
    planLabel.append(planSwitch, t("limits.pacing.label"));
    plan.append(planLabel);
    planSwitch.addEventListener("change", async () => {
      if (savingQuotaPlan) {
        planSwitch.checked = Boolean(quotaPlan?.enabled);
        return;
      }
      const enabled = planSwitch.checked;
      savingQuotaPlan = true;
      quotaPlanSaveFailed = false;
      render();
      try {
        quotaPlanSaveFailed = !await window.taskboard.setQuotaPlan(enabled);
      } catch {
        quotaPlanSaveFailed = true;
      } finally {
        savingQuotaPlan = false;
        render();
      }
    });
    if (quotaPlan?.enabled) {
      if (quotaPlan.allowance !== undefined) {
        const points = new Intl.NumberFormat(localization.locale, { maximumFractionDigits: 2 });
        const time = new Intl.DateTimeFormat(localization.locale, { dateStyle: "short", timeStyle: "short" });
        appendText(plan, t("limits.pacing.balance", {
          remaining: points.format(quotaPlan.remaining), allowance: points.format(quotaPlan.allowance),
        }));
        appendText(plan, t("limits.pacing.observed", { time: time.format(quotaPlan.observedAt) }));
        if (quotaPlan.reason === "exhausted") {
          appendText(plan, t("limits.pacing.next", { time: time.format(quotaPlan.nextAt) }));
        }
      }
      if (quotaPlan.reason) appendText(plan, t("limits.pacing." + quotaPlan.reason)).setAttribute("role", "status");
    }
    if (quotaPlanSaveFailed) appendText(plan, t("limits.pacing.save_failed")).setAttribute("role", "alert");
    content.append(plan);
    appendBudget(commonBudget, "common");
    appendBudget(boardBudget, "board");
    if (project && boardBudget?.limit) {
      const openedProject = project;
      const action = boardReset;
      const row = document.createElement("div");
      row.className = "limits-actions";
      const status = document.createElement("p");
      status.setAttribute("role", "status");
      status.textContent = action.failed ? t("limits.board.reset_failed") : "";
      const reset = createResetButton("limits-board-reset", "limits.board.reset_label", action.pending);
      reset.textContent = t("limits.board.reset_label");
      reset.addEventListener("click", async () => {
        if (action !== boardReset || action.pending) return;
        action.pending = true;
        action.failed = false;
        reset.setAttribute("aria-disabled", "true");
        status.textContent = "";
        try {
          action.failed = !await window.taskboard.resetBoardBudget(openedProject);
        } catch (error) {
          console.error(error);
          action.failed = true;
        } finally {
          action.pending = false;
          if (action === boardReset) {
            const currentReset = panel.querySelector(".limits-board-reset");
            if (currentReset) {
              currentReset.setAttribute("aria-disabled", "false");
              currentReset.nextElementSibling.textContent = action.failed ? t("limits.board.reset_failed") : "";
            }
          }
        }
      });
      row.append(reset, status);
      content.append(row);
    }
    const focused = document.activeElement;
    const restoreResetFocus = focused?.matches("#provider-limits .limits-action");
    const focusedDetails = focused?.matches("#provider-limits .limits-forecast summary")
      ? focused.closest(".limits-weekly").dataset.weeklyWindow
      : undefined;
    const planFocused = document.activeElement?.id === planSwitch.id;
    panel.replaceChildren(content);
    if (planFocused) planSwitch.focus({ preventScroll: true });
    if (restoreResetFocus) {
      const selector = focused.classList.contains("limits-board-reset")
        ? ".limits-board-reset"
        : ".limits-account-reset";
      panel.querySelector(selector)?.focus({ preventScroll: true });
    }
    if (focusedDetails !== undefined) {
      const target = panel.querySelector(`[data-weekly-window="${CSS.escape(focusedDetails)}"] summary`);
      (target ?? panel).focus({ preventScroll: true });
    }
    if (panel.matches(":popover-open") && Number.isFinite(nextForecastBoundary)) {
      forecastTimer = setTimeout(render, Math.min(nextForecastBoundary - now, 2_147_483_647));
    }
  }
  async function refresh() {
    const version = ++refreshVersion;
    let result;
    try {
      result = await window.taskboard.providerLimits();
    } catch {
      result = [{ provider: "Codex", state: "error", windows: [] }];
    }
    if (version !== refreshVersion) return;
    providers = result;
    const snapshot = providers.find(provider => provider.provider === "Codex");
    const now = Date.now();
    if (snapshot?.state === "ready" && validLimitTime(snapshot.observedAt) &&
        now >= snapshot.observedAt && now - snapshot.observedAt < forecastFreshness) {
      for (const window of snapshot.windows) {
        const startsAt = weeklyWindowStart(window);
        if (window.durationMins !== weeklyMinutes || startsAt === undefined || snapshot.observedAt < startsAt ||
            !validRemaining(window.remaining) || window.invalidForecastTime || window.invalidForecastBalance) continue;
        const previous = weeklyResets.get(window.name);
        if (previous === undefined || now < previous || (snapshot.observedAt >= previous && window.resetsAt > now)) {
          weeklyResets.set(window.name, window.resetsAt);
        }
      }
    } else if (snapshot?.state === "auth" || snapshot?.state === "unsupported") {
      weeklyResets.clear();
    }
    render();
  }
  panel.addEventListener("toggle", event => {
    const open = event.newState === "open";
    control.setAttribute("aria-expanded", String(open));
    if (open) {
      render();
      panel.focus();
      if (providers.some(provider => provider.state === "error")) {
        void refresh();
      }
    } else {
      clearTimeout(forecastTimer);
      forecastTimer = undefined;
      if (panel.contains(document.activeElement)) control.focus();
    }
  });
  control.setAttribute("aria-controls", panel.id);
  control.setAttribute("aria-expanded", "false");
  window.taskboard.onProviderLimitsChanged(clearWeeklyWindow => {
    providers = [];
    if (clearWeeklyWindow) weeklyResets.clear();
    render();
    void refresh();
  });
  function budgetRemaining(budget) {
    const format = new Intl.NumberFormat(localization.locale);
    return t("limits.budget_remaining", { remaining: format.format(budget.remaining), limit: format.format(budget.limit) });
  }
  function updateBudget(budget, previous, scope) {
    if (!panel.matches(":popover-open")) return;
    if (budget?.limit !== previous?.limit || budget?.resetsAt !== previous?.resetsAt || budget?.reason !== previous?.reason) {
      render();
    } else if (budget && budget.remaining !== previous?.remaining) {
      const section = panel.querySelector("[data-" + scope + "-budget]");
      if (!section) return;
      section.querySelector("meter").value = budget.remaining;
      section.querySelector(".limits-budget-remaining").textContent = budgetRemaining(budget);
    }
  }
  window.taskboard.onBoardBudgetChanged(budget => {
    const previous = boardBudget;
    boardBudget = budget;
    updateBudget(budget, previous, "board");
  });
  window.taskboard.onCommonBudgetChanged?.(budget => {
    const previous = commonBudget;
    commonBudget = budget;
    updateBudget(budget, previous, "common");
  });
  window.renderProviderLimits = (budget, openedProject, common, nextQuotaWait, nextQuotaPlan) => {
    const previousBoard = boardBudget;
    const previousCommon = commonBudget;
    const sameView = project === openedProject && displayedLocale === localization.locale &&
      Boolean(quotaWait) === Boolean(nextQuotaWait) && quotaWait?.resetsAt === nextQuotaWait?.resetsAt &&
      quotaPlan?.enabled === nextQuotaPlan?.enabled && quotaPlan?.reason === nextQuotaPlan?.reason &&
      quotaPlan?.observedAt === nextQuotaPlan?.observedAt;
    if (project !== openedProject) boardReset = { pending: false, failed: false };
    project = openedProject;
    boardBudget = budget;
    commonBudget = common;
    quotaWait = nextQuotaWait;
    quotaPlan = nextQuotaPlan;
    if (sameView) {
      updateBudget(budget, previousBoard, "board");
      updateBudget(common, previousCommon, "common");
    } else {
      render();
    }
  };
  void refresh();
  setInterval(refresh, forecastFreshness);
  setInterval(() => {
    if (providers.some(provider => provider.state === "error")) {
      void refresh();
    } else {
      render();
    }
  }, 15_000);
}
