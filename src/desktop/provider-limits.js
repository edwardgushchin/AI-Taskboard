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
const refreshInterval = 60_000;
const validLimitTime = time => Number.isSafeInteger(time) && time > 0 && time <= 8.64e15;
const validRemaining = remaining => Number.isFinite(remaining) && remaining >= 0 && remaining <= 100;

function weeklyWindowStart({ startsAt, resetsAt, durationMins }) {
  const start = startsAt === undefined ? resetsAt - durationMins * 60_000 : startsAt;
  return validLimitTime(resetsAt) && validLimitTime(start) && start < resetsAt ? start : undefined;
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
  let kimiQuotaPlan;
  const requestedQuotaPlans = { Codex: undefined, Kimi: undefined };
  const quotaPlanSaveFailed = { Codex: false, Kimi: false };
  let project;
  const commonReset = { pending: false, failed: false };
  let boardReset = { pending: false, failed: false };
  let displayedLocale;
  let resettingCodex = false;
  let codexResetOutcome = "";
  let weeklyTimer;
  let refreshVersion = 0;
  const weeklyResets = new Map();

  function appendText(parent, text, className) {
    const paragraph = document.createElement("p");
    paragraph.textContent = text;
    if (className) paragraph.className = className;
    parent.append(paragraph);
    return paragraph;
  }

  function renderWeekly(snapshot, window, now) {
    const quota = document.createElement("div");
    quota.className = "limits-window limits-weekly";
    const { remaining, resetsAt } = window;
    const expired = validLimitTime(resetsAt) && now >= resetsAt;
    const locale = localization.locale;
    const percent = new Intl.NumberFormat(locale, { style: "percent" });
    const row = appendText(quota, "", "limits-row");
    const title = document.createElement("span");
    const bucket = window.name && window.name.toLowerCase() !== snapshot.provider.toLowerCase() ? " · " + window.name : "";
    title.textContent = t("limits.weekly") + bucket;
    row.append(title);
    if (expired) {
      appendText(quota, t("limits.weekly.waiting"), "limits-reset");
      return quota;
    }
    if (validRemaining(remaining)) {
      const value = document.createElement("span");
      value.textContent = percent.format(remaining / 100);
      row.append(value);
      const stale = snapshot.state === "stale" || now - snapshot.observedAt >= refreshInterval;
      const meter = appendRemainingMeter(quota, remaining, title.textContent, value.textContent);
      if (stale) {
        meter.title = t("limits.stale");
        meter.setAttribute("aria-description", meter.title);
      }
    }

    appendCountdown(quota, resetsAt, now, { withMinutes: true, withDate: true });

    if (remaining === 0) appendText(quota, t("limits.exhausted"));
    return quota;
  }
  function appendRemainingMeter(section, remaining, label, percent) {
    const meter = document.createElement("meter");
    meter.max = 100;
    meter.value = remaining;
    meter.setAttribute("aria-label", label);
    meter.setAttribute("aria-valuetext", t("limits.remaining_label", { percent }));
    section.append(meter);
    return meter;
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
  function countdownText(resetsAt, now, { withMinutes = false, withDate = false } = {}) {
    if (!validLimitTime(resetsAt)) return;
    let time = globalThis.providerLimitResetDuration(resetsAt, now, localization.locale);
    const minutes = Math.floor((resetsAt - now) / 60_000) % 60;
    if (withMinutes && resetsAt - now >= 3_600_000 && minutes > 0) {
      const format = new Intl.NumberFormat(localization.locale, { style: "unit", unit: "minute", unitDisplay: "narrow" });
      time += " " + format.format(minutes);
    }
    if (withDate) {
      const resetDate = new Date(resetsAt);
      const sameDay = resetDate.toDateString() === new Date(now).toDateString();
      const format = new Intl.DateTimeFormat(localization.locale, {
        ...(!sameDay && { month: "short", day: "numeric" }),
        hour: "numeric", minute: "2-digit",
      });
      time += " (" + format.format(resetDate) + ")";
    }
    return t("limits.reset_countdown", { time });
  }
  function appendCountdown(section, resetsAt, now, options) {
    const text = countdownText(resetsAt, now, options);
    if (text) appendText(section, text, "limits-reset");
  }
  function appendQuotaPlan(provider, group) {
    const now = Date.now();
    const current = provider === "Kimi" ? kimiQuotaPlan : quotaPlan;
    const requested = requestedQuotaPlans[provider];
    const plan = document.createElement("div");
    plan.className = "limits-quota-plan";
    const planLabel = document.createElement("label");
    planLabel.className = "limits-row";
    const planCaption = document.createElement("span");
    planCaption.textContent = t("limits.pacing.label");
    const planSwitch = document.createElement("input");
    const planEnabled = requested ?? Boolean(current?.enabled);
    planSwitch.id = provider === "Kimi" ? "limits-quota-plan-switch-kimi" : "limits-quota-plan-switch";
    planSwitch.type = "checkbox";
    planSwitch.setAttribute("role", "switch");
    planSwitch.checked = planEnabled;
    planSwitch.setAttribute("aria-disabled", String(requested !== undefined));
    planLabel.append(planCaption, planSwitch);
    plan.append(planLabel);
    planSwitch.addEventListener("change", async () => {
      const requested = requestedQuotaPlans[provider];
      if (requested !== undefined) {
        planSwitch.checked = requested;
        return;
      }
      const enabled = planSwitch.checked;
      requestedQuotaPlans[provider] = enabled;
      quotaPlanSaveFailed[provider] = false;
      render();
      try {
        quotaPlanSaveFailed[provider] = !await window.taskboard.setQuotaPlan(provider, enabled);
      } catch {
        quotaPlanSaveFailed[provider] = true;
      } finally {
        requestedQuotaPlans[provider] = undefined;
        render();
      }
    });
    if (planEnabled && current?.enabled) {
      if (current.allowance !== undefined) {
        const points = new Intl.NumberFormat(localization.locale, { maximumFractionDigits: 0 });
        const balance = t("limits.pacing.balance", {
          remaining: points.format(current.remaining), allowance: points.format(current.allowance),
        });
        const remaining = current.allowance > 0 ? 100 * current.remaining / current.allowance : 0;
        const percent = new Intl.NumberFormat(localization.locale, { style: "percent" }).format(Math.ceil(remaining) / 100);
        appendRemainingMeter(plan, remaining, balance, percent);
        if (provider === "Kimi" || current.reason !== "exhausted") {
          const readout = appendText(plan, "", "limits-budget-remaining");
          const amount = document.createElement("span");
          amount.textContent = balance;
          const value = document.createElement("span");
          value.className = "limits-quota-percent";
          value.textContent = percent;
          readout.append(amount, value);
        }
      }
      if (current.reason === "exhausted") {
        const countdown = current.nextAt > now ? countdownText(current.nextAt, now, { withMinutes: true }) : undefined;
        const message = t("limits.pacing.today_exhausted");
        appendText(plan, countdown ? message + " " + countdown : message, "limits-reset").setAttribute("role", "status");
      } else if (current.reason && !(provider === "Codex" && current.reason === "waiting")) {
        const key = provider === "Kimi" ? "limits.pacing.kimi." + current.reason : "limits.pacing." + current.reason;
        appendText(plan, t(key)).setAttribute("role", "status");
      }
    }
    if (quotaPlanSaveFailed[provider]) appendText(plan, t("limits.pacing.save_failed")).setAttribute("role", "alert");
    group.append(plan);
  }
  function render() {
    if (!localization.state().english) return;
    displayedLocale = localization.locale;
    const label = t("limits.label");
    panel.setAttribute("aria-label", label);
    const now = Date.now();
    clearTimeout(weeklyTimer);
    weeklyTimer = undefined;
    let nextWeeklyBoundary = Infinity;
    const snapshots = (quotaWait || weeklyResets.size) && !providers.some(provider => provider.provider === "Codex")
      ? [...providers, { provider: "Codex", state: "unknown", windows: [] }]
      : providers;
    const summary = globalThis.providerLimitSummary(snapshots, now);
    const lowest = summary.lowest;
    const exhausted = Boolean(quotaWait);
    const warning = exhausted || lowest?.remaining === 0 ? t("limits.exhausted") :
      lowest?.remaining <= 10 ? t("limits.low") : "";
    const caption = exhausted ? warning : summary.providers.length > 1 ? label : lowest ? `${label} ${Math.floor(lowest.remaining)}%` : label + " ?";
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
      if (!["ready", "no_windows"].includes(provider.state) && !(codex && provider.state === "unsupported") &&
          !(provider.provider === "Kimi" && provider.state === "error")) {
        const status = document.createElement("p");
        if (codex && provider.packageUnavailable) {
          status.textContent = t("limits.codex.packageUnavailable");
        } else if (provider.provider === "Kimi" && provider.state === "unsupported") {
          status.textContent = t("limits.kimi.unsupported");
        } else {
          status.textContent = t("limits." + provider.state);
        }
        group.append(status);
      }
      const windows = provider.state === "ready" ? provider.windows : [];
      if (provider.provider === "Codex" && quotaWait && !windows.some(window => window.remaining === 0)) {
        const reason = document.createElement("p");
        reason.textContent = t("limits.exhausted");
        group.append(reason);
        appendCountdown(group, quotaWait.resetsAt, now, { withDate: true });
      }
      for (const window of windows) {
        if (codex && window.durationMins === weeklyMinutes) continue;
        const quota = document.createElement("div");
        quota.className = "limits-window";
        const row = document.createElement("p");
        row.className = "limits-row";
        const windowLabel = window.period === "month" ? t("limits.monthly") :
          globalThis.providerLimitWindowLabel(window.durationMins, localization.locale);
        const bucketName = provider.provider === "Kimi"
          ? window.name === "monthTotal" ? t("limits.kimi.month_total") : window.name === "monthCode" ? t("limits.kimi.month_code") : ""
          : window.name;
        const bucket = bucketName && bucketName.toLowerCase() !== provider.provider.toLowerCase() ? " · " + bucketName : "";
        const name = document.createElement("span");
        name.textContent = windowLabel + bucket;
        const percent = Math.floor(window.remaining);
        const value = document.createElement("span");
        value.textContent = new Intl.NumberFormat(localization.locale, { style: "percent" }).format(percent / 100);
        row.append(name, value);
        quota.append(row);
        appendRemainingMeter(quota, window.remaining, name.textContent, value.textContent);
        appendCountdown(quota, window.resetsAt, now, { withDate: true });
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
            nextWeeklyBoundary = Math.min(nextWeeklyBoundary, resetsAt);
          } else if (!weekly.some(window => window.name === name)) {
            weekly.push({ name, resetsAt });
          }
        }
        for (const window of weekly) {
          const previousReset = weeklyResets.get(window.name);
          const displayWindow = previousReset <= now
            ? { name: window.name, resetsAt: previousReset }
            : window;
          group.append(renderWeekly(provider, displayWindow, now));
          const expiresAt = snapshot.observedAt + refreshInterval;
          if (snapshot.state === "ready" && expiresAt > now) {
            nextWeeklyBoundary = Math.min(nextWeeklyBoundary, expiresAt);
          }
        }
      }
      appendQuotaPlan(provider.provider, group);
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
      remaining.textContent = budgetRemaining(budget, scope);
      quota.append(title, meter, remaining);
      if (scope === "common" && project) {
        const openedProject = project;
        const row = document.createElement("div");
        row.className = "limits-common-actions";
        appendCountdown(row, budget.resetsAt, now);
        const reset = createResetButton("limits-common-reset", "limits.common.reset_label", commonReset.pending);
        reset.addEventListener("click", async () => {
          if (commonReset.pending || project !== openedProject) return;
          commonReset.pending = true;
          commonReset.failed = false;
          reset.setAttribute("aria-disabled", "true");
          try {
            commonReset.failed = !await window.taskboard.resetCommonBudget(openedProject);
          } catch {
            commonReset.failed = true;
          } finally {
            commonReset.pending = false;
            render();
          }
        });
        row.append(reset);
        quota.append(row);
        if (commonReset.failed) {
          const status = document.createElement("p");
          status.setAttribute("role", "alert");
          status.textContent = t("limits.common.reset_failed");
          quota.append(status);
        }
      } else {
        appendCountdown(quota, budget.resetsAt, now);
      }
      if (budget.reason) {
        const reason = document.createElement("p");
        reason.textContent = t("limits." + scope + "." + budget.reason);
        quota.append(reason);
      }
      content.append(quota);
    }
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
    const planFocused = document.activeElement?.id?.startsWith("limits-quota-plan-switch") ? document.activeElement.id : "";
    panel.replaceChildren(content);
    if (planFocused) panel.querySelector("#" + planFocused)?.focus({ preventScroll: true });
    if (restoreResetFocus) {
      const selector = focused.classList.contains("limits-board-reset")
        ? ".limits-board-reset"
        : focused.classList.contains("limits-common-reset") ? ".limits-common-reset" : ".limits-account-reset";
      panel.querySelector(selector)?.focus({ preventScroll: true });
    }
    if (panel.matches(":popover-open") && Number.isFinite(nextWeeklyBoundary)) {
      weeklyTimer = setTimeout(render, Math.min(nextWeeklyBoundary - now, 2_147_483_647));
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
        now >= snapshot.observedAt && now - snapshot.observedAt < refreshInterval) {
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
      clearTimeout(weeklyTimer);
      weeklyTimer = undefined;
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
  function budgetRemaining(budget, scope) {
    const format = new Intl.NumberFormat(localization.locale);
    if (scope === "common") {
      const plural = new Intl.PluralRules(localization.locale).select(budget.remaining);
      const form = plural === "one" || plural === "few" ? plural : "other";
      return t("limits.common.remaining." + form, {
        remaining: format.format(budget.remaining),
        limit: format.format(budget.limit),
      });
    }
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
      section.querySelector(".limits-budget-remaining").textContent = budgetRemaining(budget, scope);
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
  window.renderProviderLimits = (budget, openedProject, common, nextQuotaWait, nextQuotaPlan, nextKimiQuotaPlan) => {
    const previousBoard = boardBudget;
    const previousCommon = commonBudget;
    const sameView = project === openedProject && displayedLocale === localization.locale &&
      Boolean(quotaWait) === Boolean(nextQuotaWait) && quotaWait?.resetsAt === nextQuotaWait?.resetsAt &&
      quotaPlan?.enabled === nextQuotaPlan?.enabled && quotaPlan?.reason === nextQuotaPlan?.reason &&
      quotaPlan?.observedAt === nextQuotaPlan?.observedAt && quotaPlan?.remaining === nextQuotaPlan?.remaining &&
      quotaPlan?.allowance === nextQuotaPlan?.allowance && quotaPlan?.nextAt === nextQuotaPlan?.nextAt &&
      kimiQuotaPlan?.enabled === nextKimiQuotaPlan?.enabled && kimiQuotaPlan?.reason === nextKimiQuotaPlan?.reason &&
      kimiQuotaPlan?.observedAt === nextKimiQuotaPlan?.observedAt && kimiQuotaPlan?.remaining === nextKimiQuotaPlan?.remaining &&
      kimiQuotaPlan?.allowance === nextKimiQuotaPlan?.allowance && kimiQuotaPlan?.nextAt === nextKimiQuotaPlan?.nextAt;
    if (project !== openedProject) boardReset = { pending: false, failed: false };
    project = openedProject;
    boardBudget = budget;
    commonBudget = common;
    quotaWait = nextQuotaWait;
    quotaPlan = nextQuotaPlan;
    kimiQuotaPlan = nextKimiQuotaPlan;
    if (sameView) {
      updateBudget(budget, previousBoard, "board");
      updateBudget(common, previousCommon, "common");
    } else {
      render();
    }
  };
  void refresh();
  setInterval(refresh, refreshInterval);
  setInterval(() => {
    if (providers.some(provider => provider.state === "error")) {
      void refresh();
    } else {
      render();
    }
  }, 15_000);
}
