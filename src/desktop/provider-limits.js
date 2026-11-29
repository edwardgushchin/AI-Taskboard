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
    provider.windows.map(window => ({ ...window, provider: provider.provider })));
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
  let project;
  let boardReset = { pending: false, failed: false };
  let displayedLocale;
  let resettingCodex = false;
  let codexResetOutcome = "";
  function createResetButton(actionClass, labelKey, pending) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button quiet limits-action " + actionClass;
    button.textContent = t("limits.reset_button");
    button.setAttribute("aria-label", t(labelKey));
    button.setAttribute("aria-disabled", String(pending));
    return button;
  }
  function appendCountdown(section, resetsAt, now) {
    const time = globalThis.providerLimitResetDuration(resetsAt, now, localization.locale);
    if (time === undefined) return;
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
    const snapshots = quotaWait && !providers.some(provider => provider.provider === "Codex")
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
      const snapshot = snapshots[index];
      const count = globalThis.providerLimitResetCount(snapshot, now);
      if (count === undefined) continue;
      const resets = document.createElement("p");
      resets.className = "limits-reset-count";
      resets.textContent = t("limits.available_resets", { count: new Intl.NumberFormat(localization.locale).format(count) });
      group.append(resets);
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
      if (count > 0 && snapshot.resetAccount) {
        const row = document.createElement("div");
        row.className = "limits-actions";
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
        row.append(reset);
        group.append(row);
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
    appendBudget(commonBudget, "common");
    appendBudget(boardBudget, "board");
    if (project) {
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
    panel.replaceChildren(content);
    if (restoreResetFocus) {
      const selector = focused.classList.contains("limits-board-reset")
        ? ".limits-board-reset"
        : ".limits-account-reset";
      panel.querySelector(selector)?.focus({ preventScroll: true });
    }
  }
  async function refresh() {
    try { providers = await window.taskboard.providerLimits(); }
    catch { providers = [{ provider: "Codex", state: "error", windows: [] }]; }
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
    } else if (panel.contains(document.activeElement)) {
      control.focus();
    }
  });
  control.setAttribute("aria-controls", panel.id);
  control.setAttribute("aria-expanded", "false");
  window.taskboard.onProviderLimitsChanged(() => { providers = []; render(); void refresh(); });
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
  window.renderProviderLimits = (budget, openedProject, common, nextQuotaWait) => {
    const previousBoard = boardBudget;
    const previousCommon = commonBudget;
    const sameView = project === openedProject && displayedLocale === localization.locale &&
      Boolean(quotaWait) === Boolean(nextQuotaWait) && quotaWait?.resetsAt === nextQuotaWait?.resetsAt;
    if (project !== openedProject) boardReset = { pending: false, failed: false };
    project = openedProject;
    boardBudget = budget;
    commonBudget = common;
    quotaWait = nextQuotaWait;
    if (sameView) {
      updateBudget(budget, previousBoard, "board");
      updateBudget(common, previousCommon, "common");
    } else {
      render();
    }
  };
  void refresh();
  setInterval(refresh, 60_000);
  setInterval(() => {
    if (providers.some(provider => provider.state === "error")) {
      void refresh();
    } else {
      render();
    }
  }, 15_000);
}
