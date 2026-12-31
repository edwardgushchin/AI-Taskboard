const manualBoard = () => frame.board?.settings.boardType === "manual";
const hasDraftConfirmation = task => task.awaitingAnswer === false && task.draftConfirmed !== false && !task.draftDiscussion;
const manualColumns = () => frame.board?.settings.manualColumns ?? [];
const api = window.taskboard;
const byId = id => document.getElementById(id);
let frame = {};
let projectGeneration = 0;
let archiveView = false;
let sheetKind = "";
let disposeStatistics;
let taskInSheet;
let taskSheetRequest = 0;
let focusBeforeSheet;
let boardTags = new Map();
let lanePreferences = {};
let cardCoverCache = new Map();
let boardCards = new Map();
let boardLanes = new Map();
const boardViews = new Map();
const sheet = byId("sheet");
const body = byId("sheet-body");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

const localization = window.taskboardLocalization;
const t = (key, parameters) => localization.text(key, parameters);
let appUpdate;
let renderedUpdateNotes;
const updateDialog = byId("update-dialog");
const updateMarkdown = window.markdownit?.({ html: false }).disable("image");
if (updateMarkdown) {
  updateMarkdown.renderer.rules.link_open = () => "";
  updateMarkdown.renderer.rules.link_close = () => "";
}

function renderAppUpdate() {
  const available = appUpdate?.available;
  const candidate = appUpdate?.candidate;
  byId("app-update-badge").hidden = !available;
  controlLabelForIcon(byId("app-settings"), () => {
    const settings = t("ui.settings_and_updates_f9f74584");
    return available ? settings + ". " + t("updates.available_version", { version: available.version }) : settings;
  });
  syncSettingsUpdateItems();
  if (!candidate) {
    if (updateDialog.open) {
      updateDialog.close();
      byId("app-settings").focus();
    }
    return;
  }
  if (!updateDialog.open) return;

  byId("update-title").textContent = t("updates.available_version", { version: candidate.version });
  const notes = byId("update-notes");
  const source = candidate.notes || t("updates.no_notes");
  if (source !== renderedUpdateNotes) {
    renderedUpdateNotes = source;
    if (candidate.notes && updateMarkdown) {
      notes.innerHTML = updateMarkdown.render(source);
    } else {
      notes.textContent = source;
    }
    notes.scrollTop = 0;
  }

  const { phase, supported, progress, error, installing } = appUpdate;
  const downloading = phase === "downloading";
  const ready = phase === "ready";
  const discarding = phase === "discarding";
  const cleanupFailed = phase === "cleanup-error";
  const status = byId("update-status");
  let message = "";
  if (downloading) {
    message = t("updates.downloading");
  } else if (discarding) {
    message = t("updates.cleaning");
  } else if (cleanupFailed) {
    message = t("updates.cleanup_failed", { reason: error });
  } else if (phase === "installing") {
    message = t("updates.preparing");
  } else if (error) {
    const reason = error === "UPDATE_APP_BUSY" ? t("updates.busy")
      : error === "UPDATE_CANCELLED" ? t("updates.cancelled") : error;
    message = t("updates.failed", { reason });
  } else if (ready) {
    message = t("updates.verified");
  }
  if (status.textContent !== message) status.textContent = message;
  status.hidden = !message;
  const meter = byId("update-progress");
  meter.hidden = !downloading;
  byId("update-progress-display").hidden = !downloading;
  const track = byId("update-progress-track");
  track.classList.toggle("indeterminate", downloading && !progress?.total);
  if (progress?.total) {
    meter.max = progress.total;
    meter.value = progress.received;
  } else {
    meter.removeAttribute("value");
  }
  track.style.setProperty("--update-progress", String(Math.max(0, meter.position)));
  const percent = byId("update-progress-percent");
  percent.hidden = !downloading || meter.position < 0;
  if (!percent.hidden) {
    percent.textContent = new Intl.NumberFormat(localization.locale, { style: "percent" })
      .format(Math.floor(meter.value * 100 / meter.max) / 100);
  }

  const release = byId("update-release");
  release.href = candidate.url;
  release.textContent = t("ui.open_release_b1c993b5");
  byId("update-later").textContent = t("updates.close");
  const cancel = byId("update-cancel");
  cancel.hidden = !(downloading || ready || phase === "error" || discarding || cleanupFailed);
  cancel.disabled = discarding;
  cancel.textContent = t(downloading ? "ui.cancel_4c6dcc32" : "updates.later");
  const action = byId("update-action");
  action.hidden = !supported || downloading || discarding || cleanupFailed || phase === "installing";
  action.disabled = installing;
  action.textContent = t(ready ? "updates.restart" : error ? "updates.retry" : "updates.download");
}

function openUpdateDialog() {
  if (!appUpdate?.candidate || updateDialog.open) return;
  byId("update-title").textContent = t("updates.available_version", { version: appUpdate.candidate.version });
  updateDialog.showModal();
  renderAppUpdate();
}

const localizedBindings = new Set();
const nodeBindings = new WeakMap();
const collectedBindings = new FinalizationRegistry(ref => localizedBindings.delete(ref));
function forgetLocalizedBinding(binding) {
  localizedBindings.delete(binding.ref);
  collectedBindings.unregister(binding.ref);
}
function bindLocalized(node, property, render, attribute = false) {
  let bindings = nodeBindings.get(node);
  if (!bindings) nodeBindings.set(node, bindings = new Map());
  const key = (attribute ? "@" : "") + property;
  const value = String(render());
  let target = node;
  if (property === "textContent" && !attribute) {
    node.textContent = value;
    target = node.firstChild ?? node.appendChild(document.createTextNode(""));
  } else if (attribute) node.setAttribute(property, value); else node[property] = value;
  let binding = bindings.get(key);
  if (!binding) {
    binding = { key, node, property, attribute };
    binding.ref = new WeakRef(binding);
    bindings.set(key, binding);
    localizedBindings.add(binding.ref);
    collectedBindings.register(binding, binding.ref, binding.ref);
  }
  binding.target = target;
  binding.render = render;
  binding.value = value;
  return value;
}
function refreshLocalizedBindings() {
  for (const ref of localizedBindings) {
    const binding = ref.deref();
    if (!binding) continue;
    const { node, target, property, render, attribute } = binding;
    if (!node.isConnected || !target.isConnected) continue;
    const current = target !== node ? target.textContent : attribute ? node.getAttribute(property) : node[property];
    if (current !== binding.value) {
      forgetLocalizedBinding(binding);
      nodeBindings.get(node).delete(binding.key);
      continue;
    }
    const value = String(render());
    if (target !== node) target.textContent = value; else if (attribute) node.setAttribute(property, value); else node[property] = value;
    binding.value = value;
  }
}
function releaseLocalizedTree(root) {
  for (const node of [root, ...root.querySelectorAll("*")]) {
    const bindings = nodeBindings.get(node);
    if (!bindings) continue;
    for (const binding of bindings.values()) forgetLocalizedBinding(binding);
    nodeBindings.delete(node);
  }
}
const lanes = [
  ["draft", "ui.draft_c685cd08"],
  ["ready", "ui.ready_83de5408"],
  ["in_progress", "ui.in_progress_59da65c9"],
  ["review", "ui.in_review_65e2fab2"],
  ["done", "ui.done_8167d158"],
  ["blocked", "ui.blocked_bd8f5170"],
  ["cancelled", "ui.cancelled_0ec9befc"],
];

function localizedOption(label, value) {
  const option = element("option", label);
  option.value = value;
  return option;
}

function element(tag, text, className) {
  const item = document.createElement(tag);
  if (typeof text === "function") bindLocalized(item, "textContent", text);
  else if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function icon(name) {
  const aliases = {
    images: "files", thought: "lightbulb", tool: "tools", board: "layout",
    plus: "add", chevron: "chevron-up", dependency: "link", attachment: "attach",
    stop: "debug-stop", microphone: "mic", "git-user": "account", notifications: "bell", "git-tag": "tag", chat: "comment-discussion",
  };
  const item = element("i", undefined, "icon codicon codicon-" + (aliases[name] ?? name));
  item.setAttribute("aria-hidden", "true");
  return item;
}

let displayedBoardError;
const dismissedBoardErrors = new Map();

function windowNotice(message, context, boardErrorKey) {
  displayedBoardError = boardErrorKey;
  byId("notice-context").textContent = context ?? "";
  byId("notice-message").textContent = message ?? "";
  byId("notice").hidden = !message;
  controlLabelForIcon(byId("notice-close"), () => t("ui.dismiss_notification_9a17797e"));
}

function notice(message, context) {
  if (!sheet.open) {
    if (message || !displayedBoardError) windowNotice(message, context ?? "AI Taskboard");
    return;
  }
  const target = byId("sheet-notice");
  target.textContent = message || "";
  target.hidden = !message;
}

function syncBoardNotice(projectChanged) {
  const { project, error, tabs, reviewAdmissionError } = frame;
  const migration = frame.board?.worklogMigrationIssue;
  if (Array.isArray(tabs)) {
    for (const path of dismissedBoardErrors.keys()) {
      if (path !== project && !tabs.some(tab => tab.path === path)) dismissedBoardErrors.delete(path);
    }
  }
  if (!error && !reviewAdmissionError && !migration) {
    dismissedBoardErrors.delete(project);
    if (projectChanged || displayedBoardError) windowNotice();
    return;
  }
  const key = JSON.stringify([project, error ?? reviewAdmissionError ?? migration, frame.localization?.locale]);
  if (key === displayedBoardError) return;
  if (key === dismissedBoardErrors.get(project)) {
    if (projectChanged || displayedBoardError) windowNotice();
    return;
  }
  dismissedBoardErrors.delete(project);
  if (!error && reviewAdmissionError) {
    windowNotice(reviewAdmissionError + " " + t("work.review_admission_failed"),
      [t("ui.automatic_review_was_interrupted_2fded29c"), projectName()].filter(Boolean).join(" · "), key);
    return;
  }
  if (!error) {
    const detail = t("worklog.migration_" + migration.reason, migration);
    const message = migration.reason === "failed" && migration.code ? detail + " (" + migration.code + ")" : detail;
    windowNotice(t("worklog.migration_incomplete", { source: migration.source, message }),
      ["Worklog", projectName()].filter(Boolean).join(" · "), key);
    return;
  }
  const operations = {
    refresh: t("ui.board_refresh_4c949d36"),
    open: t("ui.opening_project_bc49a4b5"),
    create: t("ui.creating_board_b832d368"),
    "save-session": t("ui.saving_tabs_30c5a2ed"),
  };
  const operation = operations[error.operation] ?? t("ui.project_4bc2b2f8");
  const message = error.operation === "refresh" && error.code === "BOARD_BUSY"
    ? t("ui.the_board_is_busy_updates_will_retry_automatical_235bb58a")
    : boardError(error);
  windowNotice(message, [operation, projectName()].filter(Boolean).join(" · "), key);
}

function projectName() {
  return frame.tabs?.find(tab => tab.path === frame.project)?.name ?? frame.project?.split(/[\\/]/).at(-1);
}

const gitErrorKeys = {
  STALE_REPOSITORY: "ui.the_branch_changed_retry_with_its_current_revisi_f09480d6",
  GIT_WORKTREE_REQUIRED: "ui.open_a_repository_with_a_main_worktree_31b281c4",
  WORKING_DIRECTORY_UNAVAILABLE: "ui.the_selected_working_directory_is_unavailable_or_43dc81fb",
  GIT_COMMIT_REQUIRED: "ui.select_a_branch_with_a_commit_first_6f14dd57",
  GITHUB_UNAVAILABLE: "ui.install_github_cli_gh_and_sign_in_with_gh_auth_l_a1832f3d",
  GITHUB_CLI_MISSING: "ui.install_github_cli_gh_on_the_host_and_make_it_av_af2f59c3",
  GITHUB_AUTH_REQUIRED: "ui.github_cli_has_no_usable_login_in_the_host_profi_6912b192",
  GITHUB_AUTH_STORAGE: "ui.github_cli_cannot_access_the_saved_credential_in_3651b110",
  GITHUB_AUTH_OVERRIDE: "ui.github_rejected_the_credential_supplied_by_gh_to_45e56c03",
  GITHUB_AUTH_REJECTED: "ui.github_rejected_the_host_credential_check_whethe_bb325ce4",
  GITHUB_AUTH_SCOPE: "ui.check_the_credential_permissions_and_your_github_6cf04c8e",
  GITHUB_RESOURCE_ACCESS: "ui.check_that_the_resource_exists_and_the_current_g_453062ba",
  GITHUB_RATE_LIMIT: "ui.github_s_api_rate_limit_was_reached_retry_after__38f6e72a",
  GITHUB_REMOTE_REQUIRED: "ui.use_a_milestone_from_the_github_repository_confi_3adf5b21",
  GITHUB_MILESTONES_FAILED: "ui.could_not_load_github_milestones_check_your_conn_1a4e6e9b",
  GITHUB_PUBLISH_FAILED: "ui.github_publication_failed_check_your_connection__39a77538",
  GITHUB_PUSH_FAILED: "ui.the_repository_and_origin_were_created_but_the_p_c2c2798f",
};

function boardError(error) {
  if (error.code === "EXPERT_PLAN_STALE") {
    return t("ui.expert_reassessment_waiting");
  }
  if (error.code === "DRAFT_DISCUSSION_REQUIRED") {
    return t("draft_discussion.confirmation_required");
  }
  if (error.code === "TASK_AWAITING_ANSWER") {
    return t(error.details?.questionAudience === "manager" ? "task_question.approval_waiting_for_manager" :
      "task_question.approval_blocked");
  }
  if (error.code === "BOARD_BUSY") {
    return t("ui.the_board_is_busy_with_another_operation_try_aga_e9c8de78");
  }
  if (error.code === "ARTIFACT_DIRECTORY") {
    return [t("ui.select_individual_files_needed_for_review_71f19acd"),
      error.details?.path].filter(Boolean).join("\n");
  }
  if (error.code === "ARTIFACT_UNAVAILABLE") {
    return t("ui.this_review_file_is_no_longer_available_cce7f583");
  }
  if (error.code === "REMOTE_EXISTS" && error.message) {
    return [localization.errorText(error.message), error.details?.output].filter(Boolean).join("\n");
  }
  if (Object.hasOwn(gitErrorKeys, error.code)) {
    return [t(gitErrorKeys[error.code]), error.details?.output].filter(Boolean).join("\n");
  }
  if (error.code === "DEPENDENCIES_INCOMPLETE") {
    return t("ui.complete_the_dependencies_first_4d0beead") + " " +
      (error.details?.dependencies ?? []).join(", ");
  }
  if (error.code === "DEPENDENCY_CYCLE") {
    return t("ui.a_task_cannot_depend_on_itself_directly_or_indir_f6bc7702");
  }
  if (error.code === "BOARD_NOT_FOUND") {
    return t("ui.no_board_in_the_selected_folder_choose_another_f_53c0ae51");
  }
  if (error.code === "GIT_UNAVAILABLE") {
    return t("ui.install_git_2_38_or_newer_then_reopen_the_projec_8924b3d7");
  }
  const { output, path, paths } = error.details ?? {};
  const files = Array.isArray(paths) ? paths.join("\n") : undefined;
  const message = error.code === "MERGE_CONFLICT"
    ? t("ui.the_task_conflicts_with_the_target_branch_ask_th_85368e7a")
    : error.code === "LOCAL_CHANGES_CONFLICT"
    ? t("ui.the_task_conflicts_with_local_changes_the_target_612b0994")
    : error.code === "WORKTREE_ACCESS_DENIED"
    ? t("ui.close_programs_using_the_worktree_or_restore_acc_487507a0")
    : error.code === "RESTORE_CONFLICT"
    ? t("ui.could_not_restore_the_changes_the_backup_is_stil_d85fbca1")
    : localization.errorText(error.message);
  return [message, path, files, output].filter(value => typeof value === "string" && value.length)
    .join("\n").slice(0, 4000);
}

function protect(callback) {
  let pending = false;
  return async (...args) => {
    const target = args[0]?.type === "click" ? args[0].currentTarget : undefined;
    if (target && pending) return;
    if (target) pending = true;
    try {
      await Promise.resolve();
      await callback(...args);
    } catch (error) {
      notice(error.message);
    } finally {
      if (target) pending = false;
    }
  };
}

function button(label, click, kind = "") {
  const item = element("button", label, ("button " + kind).trim());
  item.type = "button";
  item.addEventListener("click", protect(click));
  return item;
}

async function checkUpdates() {
  openSheet("updates", () => t("ui.ai_taskboard_updates_85f012a2"));
  const status = element("p", () => t("ui.checking_for_updates_9b7efe11"));
  status.setAttribute("role", "status");
  const retry = button(() => t("ui.check_again_8ea75e16"), run);
  retry.id = "updates-retry";
  const content = element("section", undefined, "sheet-section");
  content.id = "updates-result";
  body.append(status, content, retry);
  async function run() {
    retry.disabled = true;
    content.replaceChildren();
    bindLocalized(status, "textContent", () => t("ui.checking_for_updates_9b7efe11"));
    try {
      const result = await api.checkUpdates();
      if (!content.isConnected) return;
      if (!result.ok) throw new Error(result.error.message);
      const { currentVersion, sourceUrl, status: outcome, latest } = result.data;
      content.append(element("p", () => t("ui.installed_version_398296ba") + currentVersion));
      bindLocalized(status, "textContent", () => outcome === "available"
        ? t("ui.a_new_version_is_available_770c4531") + latest.version +
          (latest.prerelease ? t("ui.prerelease_57729e95") : "")
        : outcome === "empty" ? t("ui.no_releases_are_published_for_this_update_channe_ccc2396d")
          : t("ui.you_have_the_latest_version_of_ai_taskboard_cdd42ce1"));
      if (outcome === "available") {
        const release = button(() => t("ui.open_release_b1c993b5"), () => api.openLink(latest.url), "primary");
        release.id = "updates-open-release";
        content.append(release, element("p", () => t("ui.choose_a_download_for_your_system_on_the_release_7b98ee8e"), "muted"));
      }
      content.append(button(() => t("ui.all_releases_b5b6002c"), () => api.openLink(sourceUrl), "quiet"));
    } catch {
      if (!content.isConnected) return;
      bindLocalized(status, "textContent", () => t("ui.could_not_check_for_updates_check_your_connectio_dde887d1"));
    } finally {
      if (retry.isConnected) retry.disabled = false;
    }
  }
  await run();
}

function dailySection(current, taskId) {
  const daily = element("details", undefined, "sheet-section");
  daily.id = "daily-summary";
  const date = element("input");
  date.type = "date";
  date.value = new Intl.DateTimeFormat("sv-SE").format(new Date());
  const zone = element("input");
  zone.value = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const show = button(() => t("daily.show"), loadDay);
  show.id = "daily-show";
  daily.append(element("summary", () => taskId ? t("checks.title") + " · " + t("daily.title") : t("daily.title")));
  for (const [field, key] of [[date, "daily.date"], [zone, "daily.zone"]]) {
    const label = element("label");
    label.append(element("span", () => t(key)), field);
    field.oninput = clearDay;
    daily.append(label);
  }
  daily.append(show, output);
  let dayRequest = 0;
  function clearDay() {
    dayRequest++;
    releaseLocalizedTree(output);
    output.replaceChildren();
    show.disabled = false;
  }
  function displayMetrics(target, values) {
    const list = element("dl", undefined, "statistics-counts");
    for (const [key, value] of Object.entries(values)) {
      list.append(element("dt", () => t("daily." + key)), element("dd", () => value == null
        ? t("ui.no_data_24fdb418") : value.toLocaleString(localization.locale, { maximumFractionDigits: 4 })));
    }
    target.append(list);
  }
  function displayChecks(target, report, title) {
    const { runs, repeats, reused, executionMs, waitingMs, attempts, waits, byReasonMs } = report;
    const ms = value => value == null ? t("ui.no_data_24fdb418") : value + " ms";
    target.append(element("h4", () => t(title)));
    displayMetrics(target, { runs, repeats, reused, executionMs, waitingMs });
    for (const [key, value] of Object.entries(byReasonMs)) {
      target.append(element("p", () => t("wait." + key) + " · " + ms(value)));
    }
    for (const item of attempts) {
      target.append(element("p", () => [
        item.command ?? t("ui.no_data_24fdb418"), item.result, item.repeat && t("daily.repeats"), ms(item.executionMs),
        t("daily.before") + " " + ms(item.beforeStartMs), new Date(item.at).toISOString(), item.event, item.runId,
      ].filter(Boolean).join(" · "), "task-details-content"));
    }
    for (const item of waits) {
      target.append(element("p", () => [
        t("wait." + item.reason), item.cause, ms(item.durationMs), new Date(item.start).toISOString(),
        item.end === null ? "…" : new Date(item.end).toISOString(), ...item.events,
      ].join(" · "), "task-details-content"));
    }
  }
  async function loadDay() {
    clearDay();
    const sequence = dayRequest;
    show.disabled = true;
    output.append(element("p", () => t("ui.loading_2ad65fd8")));
    try {
      const response = await api.command("daily-summary", undefined, { date: date.value, timeZone: zone.value });
      if (sequence !== dayRequest || !current()) {
        return;
      }
      if (!response.ok) {
        throw response.error;
      }
      const { totals, tasks, gaps, workCalendar, activeCalendar, idle, empty, paused, unknown } = response.data;
      clearDay();
      if (gaps.length) {
        output.append(element("p", () => t("daily.partial") + " · " + gaps.join(", "), "muted"));
      }
      const { checkDetails, projectIdle } = response.data;
      if (!taskId) {
        displayMetrics(output, { workCalendar, activeCalendar, projectIdle, idle, empty, paused, unknown, ...totals });
      }
      const ids = taskId ? [taskId] : new Set([...Object.keys(tasks), ...Object.keys(checkDetails)]);
      for (const id of ids) {
        const values = tasks[id] ?? {};
        const details = element("details");
        details.append(element("summary", id));
        displayMetrics(details, Object.fromEntries(Object.entries(values).filter(([, value]) => value)));
        const report = checkDetails[id];
        if (report) {
          displayChecks(details, report.day, "daily.title");
          displayChecks(details, report.lifetime, "daily.lifetime");
          details.append(element("p", () => t("daily.cost") + " · " + t("ui.no_data_24fdb418")));
        } else if (taskId) {
          details.append(element("p", () => t("ui.no_data_24fdb418")));
        }
        details.open = Boolean(taskId);
        output.append(details);
      }
    } catch (error) {
      if (sequence !== dayRequest || !current()) {
        return;
      }
      clearDay();
      output.append(element("p", () => t("ui.could_not_load_statistics_f6605b49") + boardError(error)));
    }
  }
  daily.ontoggle = () => {
    if (daily.open && !daily.hidden) {
      loadDay();
    } else {
      clearDay();
    }
  };
  return { daily, clearDay };
}

async function projectStatistics() {
  const hasProject = Boolean(frame.board);
  let scope = hasProject ? "project" : "application";
  const title = () => t(scope === "project" ? "ui.project_statistics_e6a29f59" : "ui.statistics_all_projects");
  openSheet("statistics", title);
  const generation = projectGeneration;
  const content = element("section", undefined, "sheet-section");
  content.id = "project-statistics";
  const status = element("p");
  status.setAttribute("role", "status");
  const retry = button(() => t("ui.retry_553b2066"), run);
  retry.hidden = true;
  const project = button(() => t("ui.statistics_current_project"), () => selectScope("project"));
  project.id = "statistics-project";
  project.disabled = !hasProject;
  const application = button(() => t("ui.statistics_all_projects_scope"), () => selectScope("application"));
  application.id = "statistics-application";
  const scopeButtons = element("div", undefined, "statistics-scope");
  scopeButtons.setAttribute("role", "group");
  bindLocalized(scopeButtons, "aria-label", () => t("ui.statistics_68cdd4da"), true);
  scopeButtons.append(project, application);
  const name = element("p", hasProject ? projectName() : "");
  const help = element("p", () => t(scope === "project" ? "ui.all_available_project_records_including_closed_a_cae4b7bc"
    : "ui.statistics_all_projects_help"), "muted");
  let timer;
  let loading = false;
  let request = 0;
  const current = () => generation === projectGeneration && sheet.open && content.isConnected;
  disposeStatistics = () => {
    clearTimeout(timer);
    releaseLocalizedTree(byId("sheet-title"));
    releaseLocalizedTree(body);
    body.replaceChildren();
    disposeStatistics = undefined;
  };
  const { daily, clearDay } = dailySection(current);
  function historySection(action, titleKey, filters) {
    const section = element("details", undefined, "sheet-section");
    section.id = action;
    section.append(element("summary", () => t(titleKey)));
    const result = element("pre", undefined, "task-details-content");
    result.setAttribute("aria-live", "polite");
    const fields = new Map();
    let sequence = 0;
    function clear() {
      sequence++;
      result.textContent = "";
      read.disabled = false;
    }
    for (const [key, example] of filters) {
      const label = element("label", key);
      const input = element("input");
      input.placeholder = example;
      input.oninput = clear;
      fields.set(key, input);
      label.append(input);
      section.append(label);
    }
    const read = button(() => t(titleKey), async () => {
      const query = {};
      for (const [key, input] of fields) {
        if (input.value !== "") {
          query[key] = input.value;
        }
      }
      let id;
      if (action === "timeline") {
        id = query.taskId;
        delete query.taskId;
      }
      const token = ++sequence;
      read.disabled = true;
      result.textContent = t("ui.loading_2ad65fd8");
      try {
        const reply = await api.command(action, id, query, frame.project);
        if (token === sequence && current() && section.open) {
          result.textContent = reply.ok ? JSON.stringify(reply.data, null, 2)
            : reply.error.code + " · " + reply.error.message;
        }
      } catch (error) {
        if (token === sequence && current() && section.open) {
          result.textContent = error.message;
        }
      } finally {
        if (token === sequence) {
          read.disabled = false;
        }
      }
    });
    read.id = action + "-read";
    section.ontoggle = () => {
      if (!section.open) {
        clear();
      }
    };
    section.append(read, result);
    return section;
  }
  const timeline = historySection("timeline", "statistics.timeline", [
    ["taskId", "T-0001"], ["attempt", "UUID"], ["from", "2026-01-01T00:00:00Z"], ["to", "2026-01-02T00:00:00Z"],
  ]);
  const worklog = historySection("worklog-read", "statistics.worklog", [
    ["taskId", "T-0001"], ["month", "YYYY-MM"], ["search", ""],
  ]);
  body.append(scopeButtons, name, help, daily, timeline, worklog, status, content, retry);
  function clearContent() {
    releaseLocalizedTree(content);
    content.replaceChildren();
  }

  function selectScope(next) {
    if (!current() || scope === next && request) return;
    scope = next;
    project.setAttribute("aria-pressed", String(scope === "project"));
    application.setAttribute("aria-pressed", String(scope === "application"));
    name.hidden = scope !== "project";
    daily.hidden = name.hidden;
    for (const section of [timeline, worklog]) {
      section.hidden = name.hidden;
      section.open = false;
    }
    daily.open = false;
    clearDay();
    bindLocalized(byId("sheet-title"), "textContent", title);
    bindLocalized(help, "textContent", () => t(scope === "project"
      ? "ui.all_available_project_records_including_closed_a_cae4b7bc" : "ui.statistics_all_projects_help"));
    clearContent();
    loading = false;
    retry.hidden = true;
    return run();
  }
  const fields = [
    ["totalTokens", "ui.total_3398e3ff"], ["inputTokens", "ui.input_5a192b55"],
    ["outputTokens", "ui.output_44d9862a"], ["cachedInputTokens", "ui.cache_read_69f0ff95"],
    ["cacheWriteInputTokens", "ui.cache_write_25ddf881"], ["reasoningOutputTokens", "ui.reasoning"],
  ];
  const counts = (target, entry) => {
    const list = element("dl", undefined, "statistics-counts");
    for (const [key, labelKey] of fields) {
      const value = entry[key];
      list.append(element("dt", () => t(labelKey)), element("dd", () => value == null
        ? t("ui.no_data_24fdb418") : value.toLocaleString(localization.locale)));
    }
    target.append(list);
    if (entry.incomplete) target.append(element("p", () => t("ui.partial_records_known_tokens_only_0f5f6f9d"), "muted"));
  };
  async function run() {
    if (!current() || loading) return;
    clearTimeout(timer);
    const sequence = ++request;
    const overview = scope === "application";
    const isLatest = () => current() && sequence === request;
    loading = true;
    retry.disabled = true;
    bindLocalized(status, "textContent", () => t("ui.loading_2ad65fd8"));
    try {
      const result = await api.command(overview ? "application-usage" : "project-usage");
      if (!isLatest()) return;
      if (!result.ok) throw result.error;
      const data = result.data;
      clearContent();
      bindLocalized(status, "textContent", () => {
        if (data.total === null) {
          const empty = t("ui.no_token_data_acff9652");
          return overview && data.incomplete ? empty + " · " + t("ui.partial_accounting_3e4cdf56") : empty;
        }
        return t(data.incomplete ? "ui.partial_accounting_3e4cdf56" : "ui.recorded_usage_02e49032");
      });
      content.append(element("h3", () => t("ui.known_total_ba291063")), element("p", () => data.total === null
        ? t("ui.no_data_24fdb418") : data.total.toLocaleString(localization.locale)));
      if (data.conflict) content.append(element("p", () => t("ui.token_usage_conflict"), "muted"));
      if (overview) {
        const group = element("section", undefined, "sheet-section");
        group.id = "statistics-by-project";
        group.append(element("h3", () => t("ui.statistics_by_project")));
        const list = element("dl", undefined, "statistics-counts");
        for (const entry of data.projects) {
          const label = element("dt", entry.detail ? entry.name + " · " + entry.detail : entry.name);
          label.title = entry.path;
          if (entry.unavailable || entry.incomplete) {
            const key = entry.unavailable ? "ui.statistics_project_unavailable" : "ui.partial_accounting_3e4cdf56";
            label.append(element("div", () => t(key), "muted"));
            if (entry.unavailable && !entry.open) {
              label.append(element("div", () => t("ui.statistics_reopens_to_refresh"), "muted"));
            }
          }
          list.append(label, element("dd", () => entry.total === null
            ? t("ui.no_data_24fdb418") : entry.total.toLocaleString(localization.locale)));
        }
        if (data.projects.length) group.append(list);
        else group.append(element("p", () => t("ui.no_data_24fdb418")));
        content.append(group);
      } else {
        content.append(element("p", () => t("ui.tasks_without_reports_1310f4b1") + data.missingTasks + " / " + data.tasks));
        content.append(element("p", () => t("ui.manager_reports_ee9f6438") + data.managerReports));
        content.append(element("p", () => t("ui.usage_before_telemetry_or_outside_the_board_is_u_2cc6c15c"), "muted"));
      }
      const roles = {
        manager: "ui.manager_92a95b5c",
        executor: "ui.executors_66276668",
        reviewer: "ui.reviewers_fd4fe839",
        discussion: "ui.task_discussions_6e9601cc",
        unattributed: "ui.unattributed_role_4cbf5f24",
      };
      const groups = [["ui.by_model_e992eced", data.byModel],
        ...Object.entries(roles).map(([role, label]) => [label, data.byRole[role] ?? []])];
      for (const [label, models] of groups) {
        const group = element("section", undefined, "sheet-section");
        group.append(element("h3", () => t(label)));
        if (!models.length) group.append(element("p", () => t("ui.no_data_24fdb418")));
        for (const model of models) {
          group.append(element("h4", () => model.model ?? t("ui.unknown_model_a335af5d")));
          counts(group, model);
        }
        content.append(group);
      }
      retry.hidden = !overview || !data.projects.some(entry => entry.unavailable && entry.open);
    } catch (error) {
      if (!isLatest()) return;
      clearContent();
      bindLocalized(status, "textContent", () => t("ui.could_not_load_statistics_f6605b49") + boardError(error));
      retry.hidden = false;
    } finally {
      if (isLatest()) {
        loading = false;
        retry.disabled = false;
        timer = setTimeout(run, 5000);
      }
    }
  }
  await selectScope(scope);
}

function positionSettingsMenu() {
  const menu = byId("settings-menu");
  const anchor = byId("app-settings").getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(anchor.right, innerWidth - menu.offsetWidth - 4)) + "px";
  menu.style.top = Math.max(4, Math.min(anchor.bottom - menu.offsetHeight, innerHeight - menu.offsetHeight - 4)) + "px";
}

function syncSettingsUpdateItems() {
  const update = byId("settings-menu-update");
  const check = byId("settings-menu-updates");
  if (!update || !check) return;
  const focused = document.activeElement;
  const showUpdate = Boolean(appUpdate?.candidate);
  const showCheck = !appUpdate?.available;
  if (update.hidden === !showUpdate && check.hidden === !showCheck) return;
  update.hidden = !showUpdate;
  check.hidden = !showCheck;
  if (!byId("settings-menu").matches(":popover-open")) return;
  positionSettingsMenu();
  if (focused === update && update.hidden) check.focus();
  if (focused === check && check.hidden) update.focus();
}

function openSettingsMenu(last = false) {
  const trigger = byId("app-settings");
  const menu = byId("settings-menu");
  if (menu.matches(":popover-open")) {
    menu.hidePopover();
    return;
  }
  const app = button(() => t("ui.ai_taskboard_settings_35895923"), () => {
    menu.hidePopover();
    trigger.focus();
    settings();
  });
  const board = button(() => t("ui.board_settings_063b85d6"), () => {
    menu.hidePopover();
    trigger.focus();
    boardSettings();
  });
  board.disabled = !frame.board;
  const statistics = button(() => t("ui.statistics_68cdd4da"), () => {
    menu.hidePopover();
    trigger.focus();
    return projectStatistics();
  });
  const backups = button(() => t("backup.title"), () => {
    menu.hidePopover();
    trigger.focus();
    return backupSettings();
  });
  const server = button(() => t("server.open"), () => {
    menu.hidePopover();
    trigger.focus();
    return api.openServerBoards();
  });
  const update = button(() => t("updates.download"), () => {
    menu.hidePopover();
    trigger.focus();
    openUpdateDialog();
  });
  const check = button(() => t("ui.check_for_updates_6a5aded8"), () => {
    menu.hidePopover();
    trigger.focus();
    return checkUpdates();
  });
  for (const [id, item] of [
    ["app", app],
    ["board", board],
    ["server", server],
    ["backups", backups],
    ["statistics", statistics],
    ["update", update],
    ["updates", check],
  ]) {
    item.className = "app-menu-item";
    item.id = "settings-menu-" + id;
    item.setAttribute("role", "menuitem");
    item.setAttribute("aria-disabled", String(item.disabled));
    item.tabIndex = -1;
  }
  const separator = element("hr");
  separator.setAttribute("role", "separator");
  bindLocalized(menu, "aria-label", () => t("ui.settings_and_updates_f9f74584"), true);
  menu.replaceChildren(app, board, backups, statistics, separator, update, check);
  syncSettingsUpdateItems();
  menu.showPopover({ source: trigger });
  positionSettingsMenu();
  (last ? (check.hidden ? update : check) : app).focus();
}

let runDesktopMenu;

async function openDesktopPanel(name, open = true) {
  if (typeof name !== "string" || typeof open !== "boolean") {
    throw new Error("Supply a panel name and an optional boolean.");
  }
  if (name === "merge-wait-settings") {
    const section = byId(name);
    if (!sheet.open || sheetKind !== "board-settings" || !section || section.hidden || updateDialog.open) {
      throw new Error("Panel unavailable.");
    }
    section.open = open;
    return { panel: name, open: section.open };
  }
  const triggers = {
    "draft-add": "draft-add",
    branches: "status-branch",
    automation: "status-auto-mode",
    limits: "status-limits",
    agents: "status-agents",
    notifications: "status-notifications",
    "settings-menu": "app-settings",
  };
  if (Object.hasOwn(triggers, name)) {
    const trigger = byId(triggers[name]);
    const panel = name === "settings-menu" ? byId(name) : trigger?.popoverTargetElement;
    if (!trigger || !panel || (open && (trigger.disabled || trigger.closest("[hidden], [inert]") || updateDialog.open))) {
      throw new Error("Panel unavailable.");
    }
    if (panel.matches(":popover-open") !== open) {
      if (!open) {
        panel.hidePopover();
      } else if (name === "settings-menu") {
        openSettingsMenu();
      } else {
        panel.showPopover({ source: trigger });
      }
    }
    if (panel.matches(":popover-open") !== open) {
      throw new Error("Panel unavailable.");
    }
    return { panel: name, open };
  }
  if (!open) {
    throw new Error("Use view.close to close a sheet.");
  }
  switch (name) {
    case "experts":
      await expertSettings();
      break;
    case "backups":
      await backupSettings();
      break;
    case "settings":
      settings();
      break;
    case "statistics":
      await projectStatistics();
      break;
    case "updates":
      await checkUpdates();
      break;
    default:
      throw new Error("Unknown settings panel.");
  }
}

async function desktopView(project, action, ...args) {
  if (project !== frame.project || (!frame.board && project !== undefined)) {
    throw new Error("Board changed.");
  }
  const [value, options] = args;
  if (!frame.board && !["state", "close", "updateLater", "updateDetails", "dismiss", "menu"].includes(action)
      && !(action === "panel" && ["backups", "settings", "statistics", "updates", "settings-menu", "limits", "notifications"].includes(value))) {
    throw new Error("Board changed.");
  }
  const cards = frame.board ? [...frame.board.tasks, ...frame.board.archived] : [];
  switch (action) {
    case "search": {
      if (typeof value !== "string") throw new Error("Supply search text.");
      const query = value.toLocaleLowerCase();
      return cards.filter(task => [task.id, task.title, ...(task.tags ?? [])]
        .some(text => text.toLocaleLowerCase().includes(query)))
        .map(({ id, title, status }) => ({ id, title, status }));
    }
    case "updateDetails": {
      if (!appUpdate?.candidate) {
        throw new Error("No update available.");
      }
      openUpdateDialog();
      const { version, notes, url } = appUpdate.candidate;
      return { project, updateOpen: updateDialog.open, version, notes: notes || t("updates.no_notes"), url };
    }
    case "updateLater":
      closeUpdateDialog();
      return { project, updateOpen: updateDialog.open };
    case "template":
      if (value === "cancel") {
        const cancel = templateCancel.get(body.querySelector("form"));
        if (!sheet.open || !cancel) {
          throw new Error("No template editor open.");
        }
        cancel();
      } else if (value === "rust" || value === "stellar" || value === "taskboard") {
        await openProjectChecks(project, undefined, value);
      } else {
        throw new Error("Choose rust, stellar, taskboard or cancel.");
      }
      break;
    case "menu":
      await runDesktopMenu(value);
      break;
    case "filter":
    case "more": {
      const tools = boardLanes.get(value)?.tools;
      if (!tools || archiveView) throw new Error("Column unavailable.");
      return action === "filter" ? tools.configure(options) : tools.more();
    }
    case "task":
    case "review": {
      if (action === "task" && options !== undefined && typeof options !== "boolean") {
        throw new Error("Supply a boolean dialogue flag.");
      }
      const task = cards.find(card => card.id === value);
      if (!task || (action === "review" && task.status !== "review")) throw new Error("Task unavailable.");
      if (action === "task") await showTask(value, options === true);
      else {
        const current = await command("show", value);
        if (!current || current.status !== "review" || frame.project !== project) throw new Error("Review changed.");
        await showReview(current);
      }
      break;
    }
    case "preview": {
      if (value === "close" && args.length === 1) {
        document.querySelector("dialog.image-preview[open]")?.close();
        return { open: false };
      }
      const host = byId("board-composer");
      if (host.hidden || !host.firstChild?.previewImage) {
        throw new Error("Image preview unavailable.");
      }
      if (args.length !== (value === "queue" ? 3 : 2)) {
        throw new Error("Invalid preview arguments.");
      }
      return host.firstChild.previewImage(...args);
    }
    case "draft": {
      const host = byId("board-composer");
      const editor = host.firstChild;
      if (!editor?.controlDraft || (host.hidden && !["state", "stop", "cancel"].includes(value))) {
        throw new Error("Draft unavailable.");
      }
      return editor.controlDraft(...args);
    }
    case "chat": {
      const editor = byId("board-composer").firstChild;
      if (!editor?.configureChat) throw new Error("Chat unavailable.");
      return editor.configureChat(value);
    }
    case "panel": {
      if (args.length > 2) {
        throw new Error("Unexpected panel arguments.");
      }
      const result = await openDesktopPanel(value, options);
      if (result) {
        return result;
      }
      break;
    }
    case "dismiss":
      dismissNotice();
      break;
    case "work": {
      const composer = byId("board-composer").firstChild;
      if (!composer || !["dialogue", "work", "background"].includes(value)) throw new Error("Invalid work view.");
      composer.showWork(value === "work", value === "background");
      break;
    }
    case "close":
      if (sheet.open) sheet.close();
      break;
    case "state":
      break;
    default:
      throw new Error("Unknown view operation.");
  }
  if (project !== frame.project) return { project: frame.project };
  return { project, archiveView, lanePreferences, sheet: sheet.open ? sheetKind : null, task: taskInSheet?.id };
}

function mountAppMenu() {
  const bar = byId("app-menu");
  bindLocalized(bar, "aria-label", () => t("ui.application_menu_8ee321c8"), true);
  const groups = [
    ["ui.file_e2d36042", [
      ["new-window", "ui.new_window_894742fe", "N"],
      ["create-project", "ui.create_project_a0290705"],
      ["open-project", "ui.open_project_9b4df4b2", "O"],
      ["open-recent", "ui.open_recent_6bef1497"],
      ["close-tab", "ui.close_project_8492d519", "W"],
      ["close-window", "ui.close_window_5cc3b3ba", "Shift+W"],
      ["settings", "ui.application_settings_908d8b4c", ","],
      ["board-settings", "ui.board_settings_063b85d6"],
      ["quit", "ui.exit_522b8be3"],
    ]],
    ["ui.edit_876a287f", [
      ["undo", "ui.undo_70374434", "Z"],
      ["redo", "ui.redo_616c79e6", api.isMac ? "Shift+Z" : "Y"],
      ["cut", "ui.cut_faf6b87a", "X"],
      ["copy", "ui.copy_47162712", "C"],
      ["paste", "ui.paste_e9f43536", "V"],
      ["select-all", "ui.select_all_ab174554", "A"],
    ]],
    ["ui.view_5fade440", [
      ["archive-view", "ui.archive_d036e225"],
      ["zoom-in", "ui.zoom_in_ee912b88", "+"],
      ["zoom-out", "ui.zoom_out_f212b60f", "-"],
      ["reset-zoom", "ui.reset_zoom_2b15b05e", "0"],
      ["fullscreen", "ui.full_screen_dcbaed24", "F11"],
    ]],
    ["ui.help_a6529046", [
      ["about", "ui.about_ai_taskboard_da4829d7"],
    ]],
  ];
  const shortcuts = new Map();
  let active;
  let previousFocus;
  let recentMenu;

  function close() {
    if (!active) return;
    if (recentMenu) { recentMenu.popup.hidden = true; recentMenu.trigger.setAttribute("aria-expanded", "false"); }
    active.popup.hidden = true;
    active.trigger.setAttribute("aria-expanded", "false");
    active = undefined;
  }

  function open(menu, index = 0) {
    close();
    active = menu;
    menu.popup.hidden = false;
    menu.trigger.setAttribute("aria-expanded", "true");
    menu.items.at(index).focus();
  }

  runDesktopMenu = action => {
    if (!groups.some(([, items]) => items.some(([name]) => name === action))) throw new Error("Unknown menu action.");
    if (action === "open-recent") {
      const parent = menus.find(menu => menu.items.includes(recentMenu.trigger));
      if (active !== parent) {
        open(parent);
      }
      const popup = recentMenu.popup;
      popup.replaceChildren();
      for (const recent of frame.recentBoards ?? []) {
        const item = button("", () => {
          close();
          return api.openRecent(recent.path);
        });
        item.className = "app-menu-item";
        item.setAttribute("role", "menuitem");
        item.tabIndex = -1;
        item.append(element("span", recent.name), element("small", recent.path));
        popup.append(item);
      }
      if (!popup.childElementCount) {
        const empty = button(() => t("ui.no_recent_projects_8b05ba12"), () => {});
        empty.className = "app-menu-item";
        empty.setAttribute("role", "menuitem");
        empty.setAttribute("aria-disabled", "true");
        popup.append(empty);
      }
      popup.hidden = false;
      recentMenu.trigger.setAttribute("aria-expanded", "true");
      popup.firstElementChild.focus();
      return;
    }
    if (action === "archive-view" && !frame.board) return;
    if (active) {
      const trigger = active.trigger;
      close();
      (previousFocus?.isConnected ? previousFocus : trigger).focus();
    }
    if (action === "archive-view") {
      archiveView = !archiveView;
      const filters = byId("filters");
      if (filters) filters.open = false;
      render();
      return;
    }
    if (action === "settings") return settings();
    if (action === "board-settings") return boardSettings();
    if (action === "create-project") return createBoard();
    return api.menuAction(action);
  };
  const run = protect(runDesktopMenu);

  const menus = groups.map(([labelKey, commands], index) => {
    const group = element("div", undefined, "app-menu-group");
    group.setAttribute("role", "none");
    const label = t(labelKey);
    const trigger = element("button", () => t(labelKey), "app-menu-trigger");
    trigger.type = "button";
    trigger.tabIndex = index === 0 ? 0 : -1;
    trigger.setAttribute("role", "menuitem");
    trigger.setAttribute("aria-haspopup", "menu");
    trigger.setAttribute("aria-expanded", "false");
    const popup = element("div", undefined, "app-menu-popup");
    popup.hidden = true;
    popup.setAttribute("role", "menu");
    bindLocalized(popup, "aria-label", () => t(labelKey), true);
    const items = commands.map(([action, labelKey, shortcut]) => {
      const item = button("", () => run(action));
      item.className = "app-menu-item";
      item.tabIndex = -1;
      item.setAttribute("role", action === "archive-view" ? "menuitemcheckbox" : "menuitem");
      if (action === "archive-view") item.id = "archive-menu-item";
      if (action === "board-settings") item.id = "board-settings-menu-item";
      if (action === "settings") item.id = "app-settings-menu-item";
      item.append(element("span", () => t(labelKey)));
      if (shortcut) {
        shortcuts.set(shortcut, action);
        const prefix = shortcut === "F11" ? "" : api.isMac ? "⌘" : "Ctrl+";
        item.append(element("kbd", prefix + shortcut));
      }
      if (action === "open-recent") {
        item.setAttribute("aria-haspopup", "menu");
        item.setAttribute("aria-expanded", "false");
        item.append(element("span", "›"));
        const container = element("div", undefined, "app-menu-submenu-trigger");
        const submenu = element("div", undefined, "app-menu-popup app-menu-submenu");
        submenu.hidden = true;
        submenu.setAttribute("role", "menu");
        bindLocalized(submenu, "aria-label", () => t(labelKey), true);
        container.append(item, submenu);
        popup.append(container);
        recentMenu = { trigger: item, popup: submenu };
      } else popup.append(item);
      return item;
    });
    const menu = { group, trigger, popup, items };
    trigger.addEventListener("click", () => {
      if (active === menu) close();
      else open(menu);
    });
    group.append(trigger, popup);
    bar.append(group);
    return menu;
  });

  document.addEventListener("pointerdown", event => {
    if (!bar.contains(event.target)) close();
  });
  document.addEventListener("focusin", event => {
    if (!bar.contains(event.target)) {
      close();
      previousFocus = event.target;
      return;
    }
    const focused = menus.find(menu => menu.group.contains(event.target));
    for (const menu of menus) menu.trigger.tabIndex = menu === focused ? 0 : -1;
  });
  bar.addEventListener("keydown", event => {
    if (recentMenu && !recentMenu.popup.hidden && recentMenu.popup.contains(event.target)) {
      const items = [...recentMenu.popup.children];
      if (["Escape", "ArrowLeft"].includes(event.key)) {
        recentMenu.popup.hidden = true;
        recentMenu.trigger.setAttribute("aria-expanded", "false");
        recentMenu.trigger.focus();
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        const index = items.indexOf(event.target);
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next].focus();
      } else if (event.key !== "Tab") return;
      else close();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.target === recentMenu?.trigger && event.key === "ArrowRight") {
      event.preventDefault();
      run("open-recent");
      return;
    }
    const index = menus.findIndex(menu => menu.group.contains(event.target));
    const menu = menus[index];
    if (!menu) return;
    if (event.key === "Escape" || event.key === "Tab") {
      if (!active) return;
      close();
      menu.trigger.focus();
      if (event.key === "Tab") return;
      event.stopPropagation();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const offset = event.key === "ArrowLeft" ? -1 : 1;
      const next = menus[(index + offset + menus.length) % menus.length];
      if (active) open(next);
      else next.trigger.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const offset = event.key === "ArrowDown" ? 1 : -1;
      const itemIndex = menu.items.indexOf(event.target);
      if (itemIndex < 0) open(menu, offset === 1 ? 0 : -1);
      else menu.items[(itemIndex + offset + menu.items.length) % menu.items.length].focus();
    } else if (active && (event.key === "Home" || event.key === "End")) {
      menu.items.at(event.key === "Home" ? 0 : -1).focus();
    } else return;
    event.preventDefault();
  });
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.altKey || event.isComposing) return;
    if (event.key === "F10" && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      bar.querySelector('.app-menu-trigger[tabindex="0"]').focus();
      return;
    }
    const modifier = api.isMac ? event.metaKey : event.ctrlKey;
    if (!modifier && event.key !== "F11") return;
    const key = event.code.startsWith("Key") ? event.code.slice(3) : event.key;
    if (event.shiftKey && key !== "Z" && key !== "W" && key !== "+") return;
    const shortcut = key === "=" ? "+" : event.shiftKey && ["Z", "W"].includes(key) ? "Shift+" + key : key;
    const action = !api.isMac && shortcut === "Shift+Z" ? "redo" : shortcuts.get(shortcut);
    if (!action) return;
    // Chromium handles these shortcuts against the current selection on Windows.
    if (api.isWindows && !active && (action === "copy" || action === "paste")) return;
    event.preventDefault();
    if (!event.repeat) run(action);
  });
  bar.hidden = false;
}

async function command(action, id, input) {
  const generation = projectGeneration;
  const project = frame.project;
  const result = await api.command(action, id, input);
  if (action === "auto-queue-pause" && result.ok &&
      (frame.project === project || frame.tabs?.some(tab => tab.path === project))) {
    rememberQueuePause(project, result.data);
  }
  if (action === "expert-save" && result.ok) taskExpertCatalog.delete(project);
  if (generation !== projectGeneration) return undefined;
  if (!result.ok) {
    if (result.error.code === "ACTIVE_GOAL_REQUIRED") {
      notice(t("autoMode.goalRequired"));
      return undefined;
    }
    if (result.error.code === "ACCEPTANCE_CANCELLED") return undefined;
    const actions = {
      update: ["ui.editing_task_56c9ac84"], approve: ["ui.approving_task_68f23ece"],
      "return-to-draft": ["ui.returning_task_to_draft_a416bf7a"],
      "attachment-cover": ["ui.changing_task_cover_1c1995c0"],
      comment: ["ui.adding_comment_a8a9a57d"], cancel: ["ui.cancelling_task_7b10c43e"],
      "request-changes": ["ui.requesting_changes_936d81b8"], review: ["ui.reviewing_task_2b6829f2"],
      accept: ["ui.accepting_task_39473c27"], "cleanup-status": ["ui.checking_worktree_cleanup_1f82f9a8"],
      "restore-changes": ["ui.restoring_changes_b62b21aa"], settings: ["ui.saving_board_settings_0fce259e"],
      "tag-create": ["ui.creating_tag_33a8fd23"], "tag-color": ["ui.changing_tag_color_d8c15c8d"],
      "tag-assign": ["ui.editing_tags_adce1553"],
      milestones: ["ui.loading_github_milestones_17f08928"], milestone: ["ui.changing_github_milestone_81cd8f77"],
    };
    const label = actions[action] ?? ["ui.board_action_979b13d5"];
    notice(boardError(result.error), [t(...label), id, projectName()].filter(Boolean).join(" · "));
    return undefined;
  }
  notice();
  return result.data;
}

function replaceTaskSide(...children) {
  const side = byId("task-side");
  const previous = side.firstElementChild;
  previous?.disposeWork?.();
  side.replaceChildren(...children);
  if (previous && !previous.isConnected) releaseLocalizedTree(previous);
}

function openSheet(kind, title) {
  disposeStatistics?.();
  if (kind !== "task") taskSheetRequest++;
  chatPreviews.disconnect();
  if (sheetKind === "task" || sheetKind === "project-checks") releaseLocalizedTree(body);
  sheetKind = kind;
  sheet.classList.toggle("task-sheet", kind === "task");
  replaceTaskSide();
  byId("task-side").hidden = true;
  if (typeof title === "function") bindLocalized(byId("sheet-title"), "textContent", title);
  else byId("sheet-title").textContent = title;
  byId("task-details-loading")?.remove();
  byId("task-details-load-error")?.remove();
  byId("task-retry-load")?.remove();
  body.replaceChildren();
  byId("sheet-notice").hidden = true;
  if (!sheet.open) {
    const branches = byId("git-branches");
    if (branches.matches(":popover-open")) branches.hidePopover();
    focusBeforeSheet = document.activeElement;
    sheet.show();
    byId("app-content").inert = true;
    document.querySelector(".status-bar").inert = true;
  }
  if (!sheet.contains(document.activeElement)) {
    byId("close-sheet").focus();
  }
}

function section(title, content, target = body) {
  if (content === undefined || content === "" || (Array.isArray(content) && !content.length)) return;
  const area = element("section", undefined, "sheet-section");
  area.append(element("h3", title));
  if (Array.isArray(content)) {
    const list = element("ul");
    for (const value of content) {
      const item = element("li");
      item.append(value instanceof Node ? value : chatText(value));
      list.append(item);
    }
    area.append(list);
  } else area.append(chatText(content));
  target.append(area);
}

function removeLegacyTaskHeadings(content) {
  for (const heading of content.querySelectorAll(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6")) {
    if (/^(?:проблема|ожидаемый результат|ограничения|problem|expected result|constraints)$/iu.test(heading.textContent.trim())) heading.remove();
  }
}

function taskDescription(text, taskId) {
  if (!text) return;
  const area = element("section", undefined, "sheet-section task-sheet-description");
  const content = chatText(text, { taskId });
  for (const heading of content.querySelectorAll(":scope > :is(h1, h2, h3, h4, h5, h6)")) {
    if (heading.parentElement !== content || heading.textContent.trim() !== "Диагностика и связанные файлы") continue;
    const level = Number(heading.tagName[1]);
    while (heading.nextElementSibling) {
      const next = heading.nextElementSibling;
      if (/^H[1-6]$/.test(next.tagName) && Number(next.tagName[1]) <= level) break;
      next.remove();
    }
    heading.remove();
  }
  removeLegacyTaskHeadings(content);
  area.append(element("h3", () => t("ui.description_b4571c10")), content);
  body.append(area);
}

function cardDescription(text) {
  if (!chatMarkdown) return element("span", text, "task-description");
  // A template stays inert: no links, images or controls enter the card button.
  const template = document.createElement("template");
  template.innerHTML = "<div>" + chatMarkdown.render(text) + "</div>";
  const content = template.content.firstElementChild;
  removeLegacyTaskHeadings(content);
  for (const image of content.querySelectorAll("img")) image.replaceWith(image.alt);
  return element("span", content.textContent.trim(), "task-description");
}

function checkCommandLabel(command) {
  if (/\btools[\\/]wiki[\\/]/i.test(command)) {
    return /test_generate\.py/i.test(command) ? t("ui.documentation_generator_tests_9fae4396") :
      t("ui.generated_documentation_c18e33f9");
  }
  if (/\btools[\\/]coverage[\\/]/i.test(command)) return t("ui.api_coverage_d85adcbd");
  if (/^dotnet build\b/i.test(command)) {
    const configuration = command.match(/\s(?:-c|--configuration)\s+([\w.-]+)/i)?.[1];
    return t("ui.build_1daac2f0") + (configuration ? " · " + configuration : "");
  }
  if (/^dotnet format\b/i.test(command)) {
    const project = command.match(/(?:^|[\s"'\\/])([^\s"'\\/]+)\.csproj\b/i)?.[1];
    return t("ui.code_formatting_5fd234f0") + (project ? " · " + project : "");
  }
  if (/^git diff --check\b/i.test(command)) return /;\s*rg\b/i.test(command) ?
    t("ui.diff_and_text_search_b3bbedcc") : t("ui.diff_whitespace_805b5a39");
  const script = command.match(/(?:^|[\s\\/])([\w.-]+)\.(?:ps1|py|sh)\b/i)?.[1];
  if (script?.startsWith("test_")) return t("ui.tests_f896b694") + " · " + script.slice(5).replaceAll("_", " ");
  const suite = command.match(/\$env:\w+\s*=\s*["']([^"']+)["']/gi);
  if (suite?.length && /\bdotnet\b/i.test(command)) {
    const variants = suite.map(value => value.match(/["']([^"']+)["']/)[1]).filter(value => !/[\\/]/.test(value));
    return t("ui.test_run_9f510f80") + (variants.length ? " · " + variants.join(" / ") : "");
  }
  if (/^dotnet test\b/i.test(command)) return t("ui.net_tests_238a6d60");
  if (script) return t("ui.script_83c4a42b") + " · " + script.replaceAll("_", " ");
  if (/^(?:\$env:|& |dotnet |git |rg |npm |node |python[3]? |pwsh |powershell |bash |cargo |pytest\b|\.\.?[\\/])/i.test(command)) {
    return t("ui.command_e66f2e58") + " · " + command.split(/\s+/, 2).join(" ").slice(0, 48);
  }
}

function showSubmissionResult(result, target = body, task) {
  if (result) section(() => t("ui.result_817dc3f4"), result.summary, target);
  const checks = task?.status === "in_progress" && task.lastCheckAttempt?.revision === task.revision
    ? task.lastCheckAttempt.checks : result?.boardChecks;
  if (checks?.length) {
    const area = element("section", undefined, "sheet-section task-checks");
    area.append(element("h3", () => t("checks.review")));
    for (const { name, mode, outcome } of checks) {
      const label = () => {
        const prefix = mode === "off" ? name + " · " : name + " · " + t("checks." + mode) + " · ";
        if (outcome === "timeout") return prefix + t("checks.timeout");
        if (outcome === "passed") return prefix + t("ui.passed_68bec83e");
        if (["disabled", "merge", "no-match"].includes(outcome)) {
          const reason = outcome === "disabled" ? "off" : outcome;
          return prefix + t("ui.skipped_8c40ee29") + " · " + t("checks." + reason);
        }
        return prefix + t("ui.failed_5f8945bd") + " · " + outcome;
      };
      area.append(element("div", label, "task-check"));
    }
    target.append(area);
  }
  if (task) showResultFiles(task, target);
  if (!result) return;
  if (result.checks?.length) {
    const area = element("section", undefined, "sheet-section task-checks");
    area.append(element("h3", () => t("ui.checks_33b2cadc")));
    const totals = { passed: 0, failed: 0, skipped: 0 };
    for (const value of result.checks) {
      const parts = value.match(/^([\s\S]+?)\n(?:Command|Команда):\s*([\s\S]+)$/i);
      const statement = (parts?.[1] ?? value).trim();
      const outcome = statement.match(/^([\s\S]+?)(?:\s+[-–—]\s+|:\s*)(pass(?:ed)?|fail(?:ed)?|skipped|not run|пройден[аоы]?|не пройден[аоы]?|пропущен[аоы]?|не запускал[аи]?)(?:[\s,;:.—–-]+([\s\S]*))?$/i);
      const name = outcome?.[1] ?? statement;
      const commandLabel = !parts && outcome ? checkCommandLabel(name) : undefined;
      const status = outcome?.[2].toLowerCase();
      const passed = status && /^(?:pass|пройден)/.test(status);
      const failed = status && /^(?:fail|не пройден)/.test(status);
      const command = parts?.[2] ?? (commandLabel && value);
      const note = outcome?.[3];
      const expandedDetails = command || note?.length > 110;
      const row = element(expandedDetails ? "details" : "div", undefined, "task-check");
      const line = element(expandedDetails ? "summary" : "div", undefined, "task-check-line");
      if (expandedDetails) {
        const arrow = element("i", undefined, "codicon codicon-chevron-right task-check-arrow");
        arrow.setAttribute("aria-hidden", "true");
        line.append(arrow);
      }
      const copy = element("span", undefined, "task-check-copy");
      copy.append(command || outcome ? element("span", commandLabel ?? name, "task-check-name") : chatText(name));
      if (note && !expandedDetails) copy.append(element("span", note, "task-check-note"));
      line.append(copy);
      if (status) {
        const label = passed ? t("ui.passed_68bec83e") : failed ? t("ui.failed_5f8945bd") : t("ui.skipped_8c40ee29");
        const badge = element("span", label, "task-check-status");
        badge.dataset.outcome = passed ? "passed" : failed ? "failed" : "skipped";
        totals[badge.dataset.outcome]++;
        line.append(badge);
      }
      row.append(line);
      if (note && expandedDetails) row.append(element("p", note, "task-check-detail"));
      if (command) row.append(element("pre", command, "task-check-command"));
      area.append(row);
    }
    const counts = element("p", undefined, "task-check-counts");
    for (const [outcome, label] of [["passed", "ui.passed_68bec83e"], ["failed", "ui.failed_5f8945bd"], ["skipped", "ui.skipped_8c40ee29"]]) {
      if (!totals[outcome]) continue;
      const count = element("span", () => t(label) + " " + totals[outcome], "task-check-status");
      count.dataset.outcome = outcome;
      counts.append(count);
    }
    if (counts.childElementCount) area.firstElementChild.after(counts);
    target.append(area);
  }
  section(() => (t("ui.limitations_499c4317")), result.limitations, target);
}

const cardCovers = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    cardCovers.unobserve(target);
    if (!target.isConnected) continue;
    const image = target.querySelector(".task-card-cover");
    const { task, file } = image.dataset;
    const key = task + "\0" + file;
    const cache = cardCoverCache;
    const request = cache.get(key) ?? api.attachmentPreview(task, file);
    cache.set(key, request);
    if (cache.size > 32) cache.delete(cache.keys().next().value);
    const discard = () => {
      if (cache.get(key) === request) cache.delete(key);
    };
    void request.then(src => {
      if (!src || src.length > 1_000_000) discard();
      if (src && image.isConnected) image.src = src;
    }).catch(discard);
  }
});

function selectedCover(task, images) {
  const explicit = images.find(file => file.file === task.coverAttachment);
  if (explicit) return explicit;
  // Both attachment commands append their files after the attachments saved at creation.
  const later = (task.history ?? []).reduce((total, event) => total +
    (event.action === "attach" ? 1 : event.chat?.files?.length ?? 0), 0);
  const attachments = task.attachments ?? [];
  const initial = attachments.slice(0, Math.max(0, task.initialAttachments ?? attachments.length - later));
  return initial.find(isImageAttachment);
}

const tagKey = name => name.trim().normalize().toLowerCase();

function tagBadge(name, color) {
  const badge = element("span", name, "tag");
  if (color) badge.style.setProperty("--tag-color", color);
  return badge;
}

function tagBadges(names) {
  const tags = new Map();
  for (const name of names) {
    const key = tagKey(name);
    if (!tags.has(key)) tags.set(key, boardTags.get(key) ?? { name });
  }
  return Array.from(tags.values(), tag => tagBadge(tag.name, tag.color));
}

function boardPausedByLimit() {
  return Boolean(frame.quotaWait || frame.commonBudget?.reason === "exhausted" ||
    frame.dailyBudget?.reason === "exhausted" || quotaPlanPauseLabel());
}

function quotaPlanPauseLabel() {
  const kimi = frame.effectiveQuotaProvider === "Kimi";
  const plan = kimi ? frame.kimiQuotaPlan : frame.quotaPlan;
  const reason = plan?.reason;
  return reason && reason !== "unsupported" ? t(kimi ? "limits.pacing.kimi." + reason : "limits.pacing." + reason) : "";
}

function showQueueHourglass(target, queueLabel) {
  // Request text presentation of U+231B.
  const hourglass = element("span", "\u231B\uFE0E", "task-queue-indicator");
  hourglass.setAttribute("role", "img");
  bindLocalized(hourglass, "title", queueLabel);
  bindLocalized(hourglass, "aria-label", queueLabel, true);
  target.replaceChildren(hourglass);
  target.hidden = false;
}

function showQueuePause(target, label) {
  const pause = icon("debug-pause");
  pause.classList.add("task-budget-pause");
  pause.removeAttribute("aria-hidden");
  pause.setAttribute("role", "img");
  pause.setAttribute("aria-label", label);
  pause.title = label;
  target.replaceChildren(pause);
  target.hidden = false;
}

function executorWorking(id) {
  return frame.runningTasks?.includes(id) && !frame.startingTasks?.includes(id);
}

function queuePauseLabel(budgetPaused, pause) {
  const label = budgetPaused ? "ui.waiting_to_resume" : pause?.label ?? "task_chat.waiting_for_limit";
  return t(label) + (pause?.resetsAt ? " · " + shortDate(pause.resetsAt) : "");
}

function repairQuestionStatus(task) {
  if (task.acceptanceRepair?.phase !== "checking" || !task.questionAudience) return "";
  const owner = task.questionAudience === "owner";
  const numbers = owner ? task.openOwnerQuestionSequences : task.openManagerQuestionSequences;
  const label = t(owner ? "review_stop.owner" : "task_question.waiting_for_manager");
  return label + (numbers?.length ? " · #" + numbers.join(", #") : "") + ". " + t("task_question.resume_review");
}

function acceptanceRepairStatus(task) {
  const { id, acceptanceRepair: repair } = task;
  const question = repairQuestionStatus(task);
  if (question) return question;
  const retry = frame.routingRetries?.[id];
  if (retry?.policyRefusal) return retry.reason;
  if (repair.waitingTarget) return t("ui.waiting_repair_target");
  if (repair.reason) return repair.reason;
  if (repair.phase === "queued") {
    const budgetPaused = frame.budgetPausedTasks?.includes(id);
    const pause = frame.queuePauses?.[id];
    if (budgetPaused || pause) {
      return queuePauseLabel(budgetPaused, pause);
    }
    return frame.routingRetries?.[id]?.reason ?? t(frame.runningTasks?.includes(id)
      ? "ui.starting_39fd3c7e" : "ui.waiting_for_an_available_executor_cc0934a8");
  }
  if (repair.phase === "running") {
    if (executorWorking(id)) return t("ui.resolving_acceptance_conflict");
    return t(frame.startingTasks?.includes(id) ? "ui.starting_39fd3c7e" : "ui.board_run_inactive_2a932a2f");
  }
  if (repair.phase !== "checking") return "";
  const pause = frame.queuePauses?.[id];
  const budgetPaused = frame.budgetPausedTasks?.includes(id);
  if (budgetPaused || pause) return queuePauseLabel(budgetPaused, pause);
  const review = frame.reviewingTasks?.[id];
  if (review === "reviewer") return t("ui.reviewer_is_reviewing_d6afb5da");
  if (review === "manager") return t("ui.project_manager_is_reviewing_730137f9");
  if (review === "accepting" || review === "checking" || review === "merging") {
    return t("ui.accepting_task_39473c27");
  }
  if (frame.waitingReviewTasks?.includes(id)) return t("ui.waiting_for_a_reviewer_slot_8918dd95");
  const mode = task.reviewModeOverride?.mode ?? frame.board?.settings.reviewMode;
  if (!task.reviewApproved && (mode === "reviewer" || mode === "reviewer-human")) {
    return t("ui.awaiting_reviewer_approval");
  }
  return t(task.reviewApproved ? "ui.approved_queued" : "ui.review_queue_df5dcbe5");
}

function renderManagerStatus(node, frame, project) {
  const lines = frame.project === project ? frame.managerStatus?.lines : undefined;
  const text = lines?.join("\n") ?? "";
  if (node.textContent !== text) {
    node.textContent = text;
  }
  node.hidden = !text;
}

function goalReviewStops(frame, goalId) {
  const stops = [];
  for (const [id, retry] of Object.entries(frame.routingRetries ?? {})) {
    if (!retry.policyRefusal) continue;
    const task = frame.board?.tasks.find(card => card.id === id);
    if (task?.status === "review" && (!task.managerGoalId || task.managerGoalId === goalId)) {
      stops.push(id + " · " + retry.reason);
    }
  }
  return stops.join("\n");
}

function renderAgentRunStatus(target, task, { compactQueue = false, meta } = {}) {
  const boardTask = frame.board?.tasks.find(card => card.id === task.id) ?? task;
  const wait = frame.launchWaits?.[task.id];
  if (boardTask.status === "ready" && wait?.reason && !frame.startingTasks?.includes(task.id)) {
    const shownByBadge = (wait.reason === "dependencies" && task.unfinishedDependencies?.length) ||
      (wait.reason === "manager" && task.questionAudience === "manager") ||
      (wait.reason === "scheduled" && task.schedule && !task.schedule.paused);
    if (compactQueue && shownByBadge) {
      target.textContent = "";
      target.hidden = true;
      return;
    }
    const labels = {
      "queue-paused": "autoMode.queuePaused",
      "write-blocked": "autoMode.writeBlocked",
      held: "autoMode.held",
      "schedule-paused": "ui.schedule_paused",
      scheduled: "ui.next_run_c1b8ce6d",
      owner: "autoMode.owner",
      manager: "task_question.waiting_for_manager",
      dependencies: "ui.blocked_by_dependencies_07f97df3",
      "earlier-release": "autoMode.earlierRelease",
      "expert-plan": "autoMode.plan",
      budget: "limits.board.exhausted",
      quota: "ui.waiting_for_provider_quota",
      busy: "agentActivity.busy",
      "executor-busy": "ui.waiting_for_an_available_executor_cc0934a8",
      "reviewer-busy": "ui.waiting_for_a_reviewer_slot_8918dd95",
      milestones: "ui.could_not_load_github_milestones_check_your_conn_1a4e6e9b",
    };
    const label = labels[wait.reason];
    const nextRun = wait.reason === "scheduled" && boardTask.schedule
      ? " " + shortDate(boardTask.schedule.nextAt) : "";
    const detail = () => t(label) + nextRun + " · " + shortDate(wait.at);
    if (compactQueue && (wait.reason === "executor-busy" || wait.reason === "reviewer-busy")) {
      showQueueHourglass(target, detail);
      return;
    }
    if (compactQueue && wait.reason === "quota") {
      showQueuePause(target, detail());
      return;
    }
    target.textContent = detail();
    target.hidden = false;
    return;
  }
  if (boardTask.status === "review" && boardTask.expertPlanPending) {
    const status = t(boardTask.expertPlanMissing ? "ui.expert_reassessment_blocked" : "ui.expert_reassessment_waiting");
    if (target.firstElementChild || target.textContent !== status) target.textContent = status;
    target.hidden = false;
    return;
  }
  if (boardTask.status === "review" && boardTask.acceptanceRepair?.phase === "checking" && boardTask.questionAudience) {
    // The compact card already has a question badge.
    target.textContent = compactQueue ? "" : repairQuestionStatus(boardTask);
    target.hidden = compactQueue;
    return;
  }
  const review = frame.reviewingTasks?.[task.id];
  if (review === "accepting" || review === "checking" || review === "merging") {
    const status = boardTask.reviewApproved && review === "checking" ? "ui.approved_checking" :
      boardTask.reviewApproved && review === "merging" ? "ui.approved_merging" : "ui.accepting_task_39473c27";
    if (compactQueue) {
      showQueueHourglass(target, () => t(status));
    } else {
      target.textContent = t(status);
      target.hidden = false;
    }
    return;
  }
  const settings = frame.board?.settings;
  if (boardTask.status === "review" && boardTask.reviewApproved && settings?.autoMode &&
      (boardTask.reviewModeOverride?.mode ?? settings.reviewMode) === "reviewer" &&
      !boardTask.acceptanceRepair && !boardTask.acceptanceWaitUnchanged) {
    const queue = settings.autoQueue;
    const paused = queue?.paused || queue?.held?.includes(task.id) || boardTask.schedule?.paused;
    if (review === "acceptance-error") {
      target.textContent = t("ui.approved_failed");
    } else {
      target.textContent = t(paused ? "ui.approved_paused" : "ui.approved_queued");
    }
    target.hidden = false;
    return;
  }
  const stagePause = boardTask?.reviewStagePause;
  const routingRetry = frame.routingRetries?.[task.id] ?? (stagePause && {
    reason: t("ui.review_waiting_for_stages", { stages: stagePause.missingStages.map(stage => stage.title).join(", ") }),
    exhausted: true,
  });
  const starting = frame.startingTasks?.includes(task.id);
  const repair = boardTask.status === "review" && boardTask.acceptanceRepair;
  const label = review === "reviewer" ? t("ui.reviewer_is_reviewing_d6afb5da") :
    review === "manager" ? t("ui.project_manager_is_reviewing_730137f9") :
    repair?.phase === "running" && executorWorking(task.id) ? t("ui.resolving_acceptance_conflict") :
    boardTask.status === "in_progress" && executorWorking(task.id)
      ? t("ui.agent_is_working_28ccd334") : "";
  if (label) {
    const spinner = target.querySelector(".agent-spinner") ?? icon("sync");
    spinner.classList.add("agent-spinner");
    spinner.removeAttribute("aria-hidden");
    spinner.setAttribute("role", "status");
    spinner.setAttribute("aria-label", label);
    spinner.title = label;
    if (!spinner.parentNode) target.replaceChildren(spinner);
  } else {
    const hybridReview = task.status === "review" && (task.reviewModeOverride?.mode ?? frame.board?.settings.reviewMode) === "reviewer-human";
    const waitsForReview = frame.waitingReviewTasks?.includes(task.id);
    const waitsForExecutor = starting || frame.waitingTasks?.includes(task.id);
    const budgetPaused = frame.budgetPausedTasks?.includes(task.id);
    const queuePause = frame.queuePauses?.[task.id];
    const pauseText = () => queuePauseLabel(budgetPaused, queuePause);
    const pauseLabel = pauseText();
    const reviewerSlotLabel = "ui.waiting_for_a_reviewer_slot_8918dd95";
    let status = "";
    const pendingReview = repair?.phase === "checking" && !repair.waitingTarget &&
      (waitsForReview || (hybridReview && !task.reviewApproved));
    if (repair && !stagePause && !pendingReview && !routingRetry?.policyRefusal) {
      const repairLabel = () => acceptanceRepairStatus(boardTask);
      if (compactQueue && (repair.phase === "queued" || (repair.phase === "running" && starting))) {
        showQueueHourglass(target, repairLabel);
        return;
      }
      status = repairLabel();
    } else if (boardTask?.acceptanceWaitUnchanged === true) {
      status = t("ui.acceptance_wait_local_changes");
    } else if (routingRetry?.stoppedExecutor || (routingRetry?.waitingForChat && !queuePause)) {
      status = routingRetry.reason;
    } else if (!routingRetry?.policyRefusal && (budgetPaused || queuePause) && (compactQueue || !routingRetry?.exhausted)) {
      status = pauseLabel;
      if (compactQueue && waitsForExecutor && queuePause && !budgetPaused) {
        showQueueHourglass(target, pauseText);
        return;
      }
      if (budgetPaused && meta) {
        const badge = taskStatusBadge("debug-pause", "ui.waiting_to_resume", "task-resume");
        badge.title = pauseLabel;
        meta.append(badge);
        target.hidden = true;
        return;
      }
      if (compactQueue) {
        showQueuePause(target, status);
        return;
      }
    } else if (routingRetry && (!waitsForReview || routingRetry.exhausted)) {
      if (routingRetry.exhausted && !compactQueue) {
        const previous = target.querySelector("button");
        const label = !routingRetry.policyRefusal && (budgetPaused || queuePause) ? pauseLabel : routingRetry.reason;
        if (target.firstElementChild?.textContent !== label || !previous ||
            previous.dataset.recovery !== routingRetry.executorRecovery) {
          const retry = routingRetry.executorRecovery
            ? button(() => t("ui.retry_executor_recovery"), async () => {
              const generation = projectGeneration;
              retry.disabled = true;
              try {
                const result = await api.launchTask(task.id, { retryRecovery: routingRetry.executorRecovery });
                if (generation === projectGeneration && !result.ok) notice(boardError(result.error));
              } finally {
                retry.disabled = false;
              }
            })
            : button(() => t("ui.retry_review"), () => api.retryReview(task.id));
          if (routingRetry.executorRecovery) retry.dataset.recovery = routingRetry.executorRecovery;
          target.replaceChildren(element("span", label), retry);
        }
        target.hidden = false;
        return;
      }
      status = routingRetry.exhausted || routingRetry.executorRecovery
        ? routingRetry.reason : t("ui.waiting_for_codex_retry");
    } else if (waitsForReview || waitsForExecutor) {
      if (!waitsForReview && (task.mergeRepair || boardTask?.mergeRepair)) {
        status = t(reviewerSlotLabel);
      } else {
        const reviewLabel = frame.retryingReviewTasks?.includes(task.id) ? "ui.awaiting_reviewer_approval" : reviewerSlotLabel;
        const executorLabel = starting ? "ui.starting_39fd3c7e" : "ui.waiting_for_an_available_executor_cc0934a8";
        const queueLabel = () => t(waitsForReview ? reviewLabel : executorLabel);
        if (compactQueue) {
          showQueueHourglass(target, queueLabel);
          return;
        }
        status = queueLabel();
      }
    } else if (boardTask.status === "in_progress" && task.codexThreadId && !frame.refreshingTasks?.includes(task.id)) {
      status = t("ui.board_run_inactive_2a932a2f");
    } else if (hybridReview) {
      status = t(task.reviewApproved ? "ui.awaiting_human_acceptance" : "ui.awaiting_reviewer_approval");
    }
    if (target.firstElementChild || target.textContent !== status) {
      target.textContent = status;
    }
  }
  target.hidden = !target.childNodes.length;
}

function taskIndicator(name, count, label, className) {
  const indicator = element("span", undefined, "task-stat " + className);
  indicator.title = label + " · " + count;
  indicator.setAttribute("role", "img");
  indicator.setAttribute("aria-label", indicator.title);
  indicator.append(icon(name), String(count));
  return indicator;
}

function explicitDependencyWait(reason) {
  const plain = reason.replace(/[`*]/g, "").trim();
  const wait = /^(?:задача\s+)?(?:ожидаю|ожидает|ожидается|ожидание|жду|жд[её]т|waiting for|awaiting)\s+/iu;
  if (!wait.test(plain)) return;
  const target = plain.replace(wait, "").replace(
    /^(?:(?:завершени[ея]|при[её]мки|слияния|completion of|acceptance of|merge of)\s+)?(?:задач[аиу]\s+|tasks?\s+)?/iu, "",
  ).replace(/[.!]$/, "");
  if (!/^(?:T-\d{4,}(?:\s*,\s*T-\d{4,})*|другую задачу|another task)$/iu.test(target)) return;
  return [...new Set(target.toUpperCase().match(/T-\d{4,}/g) ?? [])];
}

function dependencyBadge(ids, block) {
  const name = ids.length ? ids[0] + (ids.length > 1 ? " +" + (ids.length - 1) : "") : t("ui.a_task_1d59338e");
  const badge = element("span", undefined, "task-dependency-message dependency-warning");
  badge.append(element("span", () => t("ui.waiting_for_dfc25d0d") + " " + name));
  bindLocalized(badge, "title", () => block ? block.reason + "\n\n" + block.condition :
    t("ui.waiting_for_completion_of_62637861") + " " + ids.join(", "));
  return badge;
}

function blockerBanner({ reason, condition }) {
  const tokenUsageReason = legacyTokenUsageFailure(reason);
  if (tokenUsageReason) {
    reason = tokenUsageReason;
    condition = t("ui.resume_the_task_in_the_same_chat_and_worktree_097e40ef");
  } else if (/already has an active writer/i.test(reason)) {
    reason = t("ui.this_codex_chat_is_already_open_in_another_proce_03a4bf50");
    condition = t("ui.continue_in_the_existing_chat_or_stop_work_there_635dd251");
  }
  const banner = element("span", undefined, "task-blocker");
  banner.append(
    element("strong", () => t("ui.why_it_is_blocked_d0ee1952")),
    element("span", reason, "task-blocker-detail"),
    element("strong", () => t("ui.how_to_continue_4dfef945")),
    element("span", condition, "task-blocker-detail"),
  );
  banner.title = reason + "\n\n" + condition;
  return banner;
}

function launchWaitsForLimit(task) {
  return Boolean(frame.quotaWait || frame.dailyBudget?.reason ||
    (frame.commonBudget?.reason && task.status !== "ready" && task.status !== "in_progress"));
}

function cardCover(task) {
  const showCover = archiveView || frame.board.settings?.showCardPreviews !== false;
  return showCover ? selectedCover(task, (task.attachments ?? []).filter(isImageAttachment)) : undefined;
}

function draftApprovalState(task) {
  if (task.status !== "draft") return;
  if (task.questionAudience || task.awaitingAnswer === true || (!manualBoard() && !hasDraftConfirmation(task))) {
    return "discussion";
  }
  if (task.expertPlanPending || task.expertPlanReview || task.approvalRequirements?.length) {
    return "incomplete";
  }
  return "ready";
}

function taskStatusBadge(glyph, label, className) {
  const badge = element("span", undefined, "task-status-badge task-stat " + className);
  badge.append(icon(glyph), element("span", () => t(label)));
  return badge;
}

function reviewCheckId(task) {
  const stop = task.reviewStop;
  if (task.status !== "review" || stop?.kind !== "run" || !task.reviewSubmitted || !task.reviewTargetHead) {
    return;
  }

  // The board carries only a description preview. Require one explicit assignment
  // for this notice and commit pair, never an ID mentioned in the request itself.
  let match;
  for (const candidate of frame.board.tasks) {
    if (candidate.id === task.id || candidate.status === "cancelled" ||
        !candidate.title.endsWith(" " + task.id) ||
        !/^(?:Независимо проверить |Independent check for )/iu.test(candidate.title)) {
      continue;
    }
    const assignment = candidate.description ?? "";
    const notice = /(?:запроса ревьюера №\s*|review request #)(\d+)(?=\s)/iu.exec(assignment);
    const submitted = /\bsubmitted\s+([a-f0-9]{40})(?!\w)/u.exec(assignment);
    const target = /\btargetHead\s+([a-f0-9]{40})(?!\w)/u.exec(assignment);
    if (notice?.[1] !== String(stop.sequence) || submitted?.[1] !== task.reviewSubmitted ||
        target?.[1] !== task.reviewTargetHead) {
      continue;
    }
    if (match) {
      return;
    }
    match = candidate.id;
  }
  return match;
}

function cardSignature(task, cover, checkId) {
  // Only visible card data belongs in this key: chat/log/revision updates must not rebuild it.
  const waitsForExecutor = frame.waitingTasks?.includes(task.id) ?? false;
  const waitsForReview = frame.waitingReviewTasks?.includes(task.id) ?? false;
  return JSON.stringify([frame.localization?.locale, task.title, task.description,
    task.tags?.map(name => boardTags.get(tagKey(name)) ?? { name }), cover?.file,
    frame.runningTasks?.includes(task.id) ?? false, frame.startingTasks?.includes(task.id), waitsForExecutor,
    frame.refreshingTasks?.includes(task.id), frame.reviewingTasks?.[task.id], waitsForReview, frame.retryingReviewTasks?.includes(task.id),
    frame.launchWaits?.[task.id], frame.queuePauses?.[task.id], frame.routingRetries?.[task.id],
    frame.budgetPausedTasks?.includes(task.id), task.status, task.mergeRepair, task.acceptanceRepair,
    task.acceptanceWaitUnchanged, task.expertPlanPending, task.expertPlanMissing, task.reviewStagePause,
    task.reviewStop?.kind, checkId, Boolean(task.codexThreadId),
    task.reviewModeOverride?.mode ?? frame.board?.settings.reviewMode, task.reviewApproved,
    task.reviewApproved && [frame.board?.settings.autoMode, frame.board?.settings.autoQueue?.revision],
    task.unfinishedDependencies, task.blocked, task.subtasks?.map(entry => entry.done),
    task.attachments?.length, task.priority, task.dueDate, task.milestone, task.schedule, task.questionAudience, task.openOwnerQuestionSequences, task.reviewHandoff,
    !manualBoard() && draftApprovalState(task) === "ready",
    manualColumns().find(c => c.id === task.status)]);
}

function card(task) {
  const cover = cardCover(task);
  const checkId = reviewCheckId(task);
  const signature = cardSignature(task, cover, checkId);
  const previous = boardCards.get(task.id);
  if (previous?.signature === signature) return previous.node;
  const audience = task.questionAudience;
  const questionDescription = audience === "owner" ? "task_question.open_dialogue" : "task_question.waiting_for_manager";
  const questionNumbers = audience === "owner" && task.openOwnerQuestionSequences?.length
    ? " · #" + task.openOwnerQuestionSequences.join(", #") : "";
  const open = () => showTask(task.id, card.dataset.awaitingAnswer === "true");
  // Keep the two actions as sibling controls instead of nesting a link inside a button.
  let card = previous?.node;
  if (!card?.matches(checkId ? "div" : "button")) {
    card = checkId ? element("div") : button("", open);
  }
  card.dataset.awaitingAnswer = String(audience === "owner" ||
    (audience === "manager" && task.acceptanceRepair?.phase === "checking"));
  const oldDetails = card.querySelector(".task-card-details");
  const oldImage = card.querySelector(".task-card-cover");
  if (oldDetails) cardCovers.unobserve(oldDetails);
  card.className = "task-card";
  card.classList.toggle("task-card-scheduled", Boolean(task.schedule));
  card.dataset.state = task.status;
  card.style.borderLeft = manualBoard() ? `3px solid ${manualColumns().find(c => c.id === task.status)?.color ?? "transparent"}` : "";
  const hasPriority = task.priority && task.priority !== "normal";
  if (hasPriority) {
    card.dataset.priority = task.priority;
  } else {
    delete card.dataset.priority;
  }
  const subtasks = task.subtasks ?? [];
  const completed = subtasks.filter(entry => entry.done).length;
  if (hasPriority || subtasks.length || audience) {
    bindLocalized(card, "aria-description", () => [
      hasPriority ? t("ui.priority_b114c9b5") + " · " + priorityName(task.priority) : "",
      subtasks.length ? t("ui.subtasks_b409bda5") + " " + completed + "/" + subtasks.length : "",
      audience ? t(questionDescription) + questionNumbers : "",
    ].filter(Boolean).join(". "), true);
  } else {
    card.removeAttribute("aria-description");
  }
  const item = element("span", undefined, "task-card-details");
  const heading = element("span", undefined, "task-card-heading");
  const title = element("strong", task.title);
  if (checkId) {
    const primary = button("", open, "review-primary");
    primary.append(title);
    heading.append(primary);
  } else {
    heading.append(title);
  }
  item.append(heading);
  if (task.status === "review" && task.reviewStop) {
    const kind = checkId ? "linked" : task.reviewStop.kind;
    const stop = element("span", undefined, "review-stop");
    stop.append(element("span", () => t("review_stop." + kind)));
    if (checkId) {
      stop.append(" · ", button(checkId, () => showTask(checkId), "review-check"));
    }
    item.append(stop);
  }
  const block = task.status === "blocked" ? task.blocked : undefined;
  const manualWait = block && explicitDependencyWait(block.reason);
  const waiting = manualWait?.length ? manualWait : task.unfinishedDependencies ?? [];
  const obstacle = task.status === "ready" && frame.launchWaits?.[task.id]?.reason;
  if (manualWait || (waiting.length && (!obstacle || obstacle === "dependencies") && ["ready", "blocked"].includes(task.status))) {
    item.append(dependencyBadge(waiting, manualWait ? block : undefined));
  } else if (task.description && task.status !== "blocked") {
    item.append(cardDescription(task.description));
  }
  if (task.tags?.length) {
    const tags = element("span", undefined, "task-tags");
    tags.append(...tagBadges(task.tags));
    item.append(tags);
  }
  if (cover) {
    const image = oldImage?.dataset.file === cover.file ? oldImage : element("img", undefined, "task-card-cover");
    if (image !== oldImage) {
      image.alt = "";
      image.hidden = true;
      image.dataset.task = task.id;
      image.dataset.file = cover.file;
      image.onload = () => {
        image.hidden = false;
      };
    }
    item.append(image);
  }
  const meta = element("span", undefined, "task-meta");
  const id = element("span", task.id, "task-id task-stat");
  meta.append(id);
  if (task.reviewHandoff) {
    meta.append(taskStatusBadge("person", "agents.role.reviewer", "task-reviewer"));
  }
  if (audience) {
    const label = audience === "owner" ? "task_question.needs_answer" : "task_question.waiting_for_manager";
    const question = taskStatusBadge("question", label, "task-question");
    bindLocalized(question, "title", () => t(questionDescription) + questionNumbers);
    meta.append(question);
  } else if (!manualBoard() && draftApprovalState(task) === "ready") {
    meta.append(taskStatusBadge("check", "ui.waiting_for_approval", "task-approval"));
  }
  if (task.milestone) {
    const { title, repository, number } = task.milestone;
    const badge = element("span", undefined, "task-milestone task-stat");
    badge.append(icon("milestone"), element("span", title, "task-milestone-label"));
    bindLocalized(badge, "title", () => t("ui.github_milestone_11d33bfa") + " · " + title + " · " + repository + " #" + number);
    meta.append(badge);
  }
  if (task.schedule) {
    const { schedule } = task;
    const badge = schedule.paused
      ? schedulePauseIndicator()
      : element("span", undefined, "task-stat");
    if (!schedule.paused) {
      const value = schedule.time ?? scheduleInterval(schedule.everyMinutes, "short");
      badge.append(icon("clock"), value);
    }
    badge.classList.add("task-schedule");
    badge.title = (schedule.paused ? t("ui.schedule_paused") + " · " : "") + scheduleLabel(schedule);
    if (obstacle === "scheduled" && !schedule.paused) {
      badge.title += "\n" + t("ui.next_run_c1b8ce6d") + " · " + shortDate(schedule.nextAt);
    }
    badge.setAttribute("aria-label", badge.title);
    meta.append(badge);
  }
  if (task.dueDate) {
    const badge = element("span", task.dueDate, "task-stat");
    bindLocalized(badge, "title", () => t("ui.due_date_d764b025"));
    meta.append(badge);
  }
  const runStatus = element("span", undefined, "task-run-status");
  if (task.status === "done" || task.status === "blocked") {
    const done = task.status === "done";
    const indicator = icon(done ? "check" : "lock");
    indicator.classList.add(done ? "task-done" : "task-locked");
    indicator.removeAttribute("aria-hidden");
    indicator.setAttribute("role", "img");
    const label = () => t(done ? "ui.completed_10b5dce8" : "ui.blocked_bd8f5170");
    bindLocalized(indicator, "aria-label", label, true);
    bindLocalized(indicator, "title", label);
    runStatus.append(indicator);
  } else {
    renderAgentRunStatus(runStatus, task, { compactQueue: true, meta });
  }
  if (task.unfinishedDependencies?.length && task.status === "draft") {
    meta.append(taskIndicator("link", task.unfinishedDependencies.length,
      t("ui.unfinished_dependencies_5cfaaab6"), "dependency-warning"));
  }
  if (block && !manualWait) {
    item.append(blockerBanner(block));
  }
  if (subtasks.length) {
    const progress = element("span", undefined, "task-subtask-progress");
    progress.style.setProperty("--subtask-count", subtasks.length);
    progress.setAttribute("aria-hidden", "true");
    for (const subtask of subtasks) {
      const bar = element("span");
      if (subtask.done) bar.classList.add("is-done");
      progress.append(bar);
    }
    item.append(progress);
  }
  if (task.attachments?.length) {
    const attachments = element("span", undefined, "task-stat");
    bindLocalized(attachments, "title", () => t("ui.attachments_3b2db3b4") + " " + task.attachments.length);
    attachments.append(icon("attach"), String(task.attachments.length));
    meta.append(attachments);
  }
  if (runStatus.firstElementChild) {
    const footer = element("span", undefined, "task-card-footer");
    footer.append(meta, runStatus);
    item.append(footer);
  } else {
    if (!runStatus.hidden) item.append(runStatus);
    item.append(meta);
  }
  if (oldDetails) {
    const children = [...item.childNodes];
    const progress = oldDetails.querySelector(".task-subtask-progress");
    const nextProgress = item.querySelector(".task-subtask-progress");
    if (progress && nextProgress && progress.childElementCount === subtasks.length) {
      // Keep the connected segments so CSS can continue or reverse an in-flight fill.
      for (const [index, bar] of [...progress.children].entries()) {
        bar.classList.toggle("is-done", subtasks[index].done);
      }
      children[children.indexOf(nextProgress)] = progress;
    }
    syncChildren(oldDetails, children);
  } else {
    card.replaceChildren(item);
  }
  boardCards.set(task.id, { node: card, signature });
  return card;
}

function syncChildren(target, children) {
  // Keep matching nodes in place; move connected cards without resetting their browser state.
  let cursor = target.firstChild;
  for (const child of children) {
    if (child === cursor) cursor = cursor.nextSibling;
    else if (child.isConnected && target.isConnected) target.moveBefore(child, cursor);
    else target.insertBefore(child, cursor);
  }
  while (cursor) {
    const next = cursor.nextSibling;
    for (const details of cursor.querySelectorAll(".task-card-details")) cardCovers.unobserve(details);
    cursor.remove();
    cursor = next;
  }
  for (const child of children) {
    const image = child.querySelector(".task-card-cover");
    if (image && !image.getAttribute("src")) cardCovers.observe(image.parentElement);
  }
}

function resetBoardRendering() {
  cardCovers.disconnect();
  laneSizes.disconnect();
  boardCards.clear();
  boardLanes.clear();
  byId("lanes").replaceChildren();
  byId("archive-list").replaceChildren();
  byId("board-composer").firstChild?.dispose?.();
  byId("board-composer").replaceChildren();
}

function switchBoardRendering(previousProject, project, tasks) {
  cardCovers.disconnect();
  laneSizes.disconnect();
  const previousComposer = byId("board-composer").firstChild;
  previousComposer?.closeMentions?.();
  previousComposer?.cancelDictation?.();
  previousComposer?.closeQuestion?.();
  previousComposer?.closeQuoteEditor?.();
  if (previousProject && (boardCards.size || boardLanes.size)) {
    boardViews.set(previousProject, {
      tasks, cards: boardCards, lanes: boardLanes, covers: cardCoverCache, preferences: lanePreferences,
      columns: [...byId("lanes").childNodes], archive: [...byId("archive-list").childNodes],
      composer: [...byId("board-composer").childNodes],
    });
  }
  const saved = boardViews.get(project);
  if (saved) {
    saved.tasks = undefined;
  }
  boardCards = saved?.cards ?? new Map();
  boardLanes = saved?.lanes ?? new Map();
  cardCoverCache = saved?.covers ?? new Map();
  byId("lanes").replaceChildren(...(saved?.columns ?? []));
  byId("archive-list").replaceChildren(...(saved?.archive ?? []));
  byId("board-composer").replaceChildren(...(saved?.composer ?? []));
  previousComposer?.syncPrompt?.();
  return saved?.preferences;
}

function showUnconfirmedLaunch(task) {
  return !manualBoard() && task.status === "in_progress" && !task.codexThreadId &&
    !frame.runningTasks?.includes(task.id) && !frame.waitingTasks?.includes(task.id);
}

function codexTaskAction(task) {
  if (manualBoard()) return null;
  const generation = projectGeneration;
  if (frame.waitingTasks?.includes(task.id)) {
    const stop = button(() => t("ui.stop_agent_f50db092"), async () => {
      const result = await api.chatStop(task.id);
      if (generation !== projectGeneration) return;
      if (!result.ok) notice(boardError(result.error), task.id);
      else if (sheetKind === "task" && taskInSheet?.id === task.id) await showTask(task.id);
    });
    stop.id = "task-stop-waiting";
    return stop;
  }
  if (task.status === "blocked" && task.blocked?.unconfirmedTurn) return null;
  const newThread = task.status === "blocked" && /already has an active writer/i.test(task.blocked?.reason ?? "");
  const missingThread = task.status === "blocked" && task.codexThreadId &&
    task.blocked?.reason === "no rollout found for thread id " + task.codexThreadId;
  const retryExecutor = task.status === "blocked" && task.blocked?.retryExecutor;
  const executorStopped = task.status === "blocked" && task.blocked?.executorStopped;
  const resumeWithFullAccess = task.status === "blocked" && task.executorFullAccess && !newThread && !missingThread &&
    !retryExecutor && !executorStopped;
  if (task.status !== "ready" && task.status !== "in_progress" && !newThread && !missingThread &&
      !resumeWithFullAccess && !retryExecutor && !executorStopped) return null;
  const label = executorStopped ? t("ui.continue_06e52fca")
    : resumeWithFullAccess ? t("ui.continue_with_full_access_18d73ae8")
    : newThread ? t("ui.continue_in_a_new_chat_7364ce62") : retryExecutor ? t("ui.retry_executor_launch") : missingThread || task.status === "in_progress" || task.git
    ? t("ui.continue_06e52fca")
    : t("ui.send_to_work_1c1a04e6");
  const launch = button(label, async () => {
    launch.disabled = true;
    try {
      const result = await api.launchTask(task.id, newThread ? { newThread: true }
        : resumeWithFullAccess ? { resumeWithFullAccess: true } : undefined);
      if (generation !== projectGeneration) return;
      if (!result.ok && result.error.code !== "PROVIDER_QUOTA") notice(boardError(result.error),
        [t("ui.starting_task_1cd51aaa"), task.id, projectName()].join(" · "));
      else if (sheetKind === "task" && taskInSheet?.id === task.id) await showTask(task.id);
    } finally {
      launch.disabled = launchWaitsForLimit(task) || Boolean(task.unfinishedDependencies?.length);
    }
  });
  launch.id = "task-launch";
  launch.hidden = frame.runningTasks?.includes(task.id) ?? false;
  launch.disabled = launchWaitsForLimit(task) || Boolean(task.unfinishedDependencies?.length);
  return launch;
}

function controlLabel(id, label) {
  const control = byId(id);
  const text = control.querySelector("span");
  if (typeof label === "function") {
    if (text) bindLocalized(text, "textContent", label);
    bindLocalized(control, "title", label);
    bindLocalized(control, "aria-label", label, true);
  } else {
    if (text) text.textContent = label;
    control.title = label;
    control.setAttribute("aria-label", label);
  }
}

function tagChoices(tags, selected) {
  return tags.map(([key, tag]) => {
    const row = element("label");
    const input = element("input");
    input.type = "checkbox";
    input.value = key;
    input.checked = selected.has(key);
    row.append(input, tagBadge(tag.name, tag.color));
    return row;
  });
}

function lanePreferenceKey() {
  return "ai-taskboard:columns:" + frame.project;
}

function loadLanePreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(lanePreferenceKey()));
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

let laneFitFrame;
const laneSizes = new ResizeObserver(scheduleLaneFit);

function fitLanes(columns) {
  const board = byId("lanes");
  const height = board.clientHeight;
  if (board.hidden || !height) return;
  const bottom = board.getBoundingClientRect().top + height;
  const scrollTop = board.scrollTop;
  const composer = byId("board-composer").getBoundingClientRect();
  // Measure every lane before fitting any of them changes the DOM.
  const measurements = Array.from(columns, lane => {
    const bounds = lane.content.getBoundingClientRect();
    const overlapsComposer = bounds.left < composer.right && bounds.right > composer.left;
    const usableBottom = overlapsComposer ? Math.min(bottom, composer.top) : bottom;
    const visibleHeight = usableBottom - 8 - scrollTop - bounds.top;
    return { lane, availableHeight: visibleHeight * 1.5, bounds };
  });
  for (const { lane, availableHeight, bounds } of measurements) {
    lane.tools.fit(availableHeight, bounds);
  }
}

function scheduleLaneFit() {
  if (laneFitFrame !== undefined) return;
  laneFitFrame = requestAnimationFrame(() => {
    laneFitFrame = undefined;
    fitLanes(boardLanes.values());
  });
}

function activeLaneTasks(snapshot, state) {
  return new Set([
    ...(snapshot.runningTasks ?? []),
    ...(state === "review" ? Object.keys(snapshot.reviewingTasks ?? {}) : []),
  ]);
}

function laneTools(state, title, tasks, total, count, content) {
  const saved = lanePreferences[state];
  const selected = new Set(Array.isArray(saved?.tags) ? saved.tags.filter(key => boardTags.has(key)) : []);
  const priorities = ["low", "normal", "high", "urgent"];
  const priority = element("select");
  priority.append(localizedOption(t("ui.any_priority_369b9b54"), ""),
    ...priorities.map(value => localizedOption(priorityName(value), value)));
  priority.value = priorities.includes(saved?.priority) ? saved.priority : "";
  let needsAnswer = saved?.needsAnswer === true;
  let collapsed = saved?.collapsed === true;
  const persist = () => {
    lanePreferences[state] = { tags: [...selected], priority: priority.value, needsAnswer, collapsed };
    try {
      localStorage.setItem(lanePreferenceKey(), JSON.stringify({ ...loadLanePreferences(), [state]: lanePreferences[state] }));
    } catch {
      // Preferences stay in this window.
    }
  };
  const toolbar = element("div", undefined, "lane-toolbar");
  const filter = element("details", undefined, "lane-filter");
  const summary = element("summary", undefined, "button quiet");
  const filterLabel = t("ui.column_menu_39181b07") + title;
  const filterCount = element("span", undefined, "count");
  summary.append(icon("more"), filterCount);
  const options = element("div", undefined, "lane-filter-options");
  const priorityLabel = element("label", undefined, "lane-priority");
  priorityLabel.append(element("span", () => t("ui.priority_b114c9b5")), priority);
  const answerFilter = button(() => t("task_question.needs_answer"), () => {
    needsAnswer = !needsAnswer;
    persist();
    updateCards();
  }, "quiet lane-answer-filter");
  const resetLabel = t("ui.reset_column_filter_b2d9ca59");
  const reset = button(resetLabel, clearFilters, "quiet lane-filter-reset");
  options.append(answerFilter, priorityLabel);
  options.append(...tagChoices([...boardTags].sort(([, a], [, b]) => a.name.localeCompare(b.name)), selected));
  options.append(reset);
  if (state === "cancelled" && !manualBoard()) {
    const archive = button(() => t("archive.cancelled.action"), async () => {
      filter.open = false;
      summary.focus();
      archive.disabled = true;
      try {
        const result = await command("archive-cancelled");
        if (!result) return;
        const count = t("archive.cancelled.count", { count: result.count });
        if (result.issues.length) {
          const issues = result.issues.map(({ id, problem }) => id + " — " + problem);
          notice(t("archive.cancelled.issues") + " " + issues.join(" · "), count);
        } else {
          notice(count, t("archive.cancelled.action"));
        }
      } finally {
        archive.disabled = false;
      }
    }, "quiet");
    options.append(archive);
  }
  filter.append(summary, options);
  options.addEventListener("change", () => {
    selected.clear();
    for (const checkbox of options.querySelectorAll("input:checked")) selected.add(checkbox.value);
    persist();
    updateCards();
  });
  function clearFilters() {
    priority.value = "";
    needsAnswer = false;
    selected.clear();
    for (const checkbox of options.querySelectorAll("input:checked")) checkbox.checked = false;
    persist();
    updateCards();
    summary.focus();
  }
  const toggle = button("", () => {
    collapsed = !collapsed;
    persist();
    updateCollapse();
    filter.open = false;
    summary.focus();
  }, "quiet lane-collapse");
  toggle.append(icon("chevron"));
  const toggleText = element("span");
  toggle.append(toggleText);
  toggle.setAttribute("aria-controls", content.id);
  function updateCollapse() {
    content.hidden = collapsed;
    if (!collapsed) scheduleLaneFit();
    const label = (collapsed ? t("ui.expand_985005f3") : t("ui.collapse_38e44992")) + title;
    toggle.title = label;
    toggle.setAttribute("aria-label", label);
    toggle.setAttribute("aria-expanded", String(!collapsed));
    bindLocalized(toggleText, "textContent", () => collapsed ? t("ui.expand_column_a6eb5979") : t("ui.collapse_column_7c12444e"));
  }
  let empty;
  let matching = [];
  let activeCount = 0;
  let visibleLimit = 4;
  let manualLimit = 0;
  let fitted;
  function showMore() {
    const firstNew = visibleLimit;
    manualLimit = visibleLimit + 4;
    visibleLimit = manualLimit;
    renderBatch();
    // Leave focus at the start of the new batch, rather than on the button moving below it.
    content.children[firstNew]?.focus({ preventScroll: true });
    return matching.slice(0, visibleLimit).map(task => task.id);
  }
  const more = button("", showMore, "quiet lane-more");
  function updateCards() {
    matching = tasks.filter(task => (!needsAnswer || task.questionAudience === "owner") &&
      (!priority.value || task.priority === priority.value) &&
      (!selected.size || task.tags.some(name => selected.has(tagKey(name)))));
    activeCount = 0;
    if (!manualBoard() && (state === "in_progress" || state === "review")) {
      const active = activeLaneTasks(frame, state);
      matching.sort((a, b) => Number(active.has(b.id)) - Number(active.has(a.id)));
      activeCount = matching.filter(task => active.has(task.id)).length;
    }
    matching.sort((a, b) => Number(Boolean(b.schedule)) - Number(Boolean(a.schedule)));
    const previous = document.activeElement === more ? new Set(content.children) : undefined;
    visibleLimit = Math.max(visibleLimit, activeCount, focusedCardPosition());
    renderBatch();
    if (previous && !more.isConnected) {
      const cards = [...content.querySelectorAll(":scope > .task-card")];
      const next = cards.find(card => !previous.has(card)) ?? cards.at(-1) ?? summary;
      next.focus({ preventScroll: true });
    }
    scheduleLaneFit();
    const active = selected.size + Number(Boolean(priority.value)) + Number(needsAnswer);
    const label = matching.length === total ? String(total) : matching.length + t("ui.of_45303c22") + total;
    answerFilter.setAttribute("aria-pressed", String(needsAnswer));
    if (count.textContent !== label) count.textContent = label;
    if (filterCount.textContent !== String(active)) filterCount.textContent = active;
    filterCount.hidden = active === 0;
    reset.hidden = active === 0;
    summary.title = filterLabel;
    summary.setAttribute("aria-label", active ? filterLabel + " (" + active + ")" : filterLabel);
  }
  const create = manualBoard() ? button("Создать задачу", () => createManualTask(state), "quiet lane-create") : undefined;
  if (create) create.prepend(icon("plus"));
  function renderBatch() {
    const children = matching.slice(0, visibleLimit).map(card);
    if (matching.length > visibleLimit) {
      const remaining = matching.length - visibleLimit;
      bindLocalized(more, "textContent", () => t("tasks.show_more", { count: remaining }));
      children.push(more);
    }
    const filtered = needsAnswer || selected.size || priority.value;
    if (!matching.length && (total || filtered)) {
      if (!empty) {
        empty = element("div", undefined, "lane-filter-empty");
        empty.append(element("p", () => t("ui.no_matching_tasks_5dc41816"), "muted"),
          button(resetLabel, clearFilters, "quiet"));
      }
      empty.querySelector("button").hidden = !filtered;
      children.push(empty);
    }
    if (create) children.push(create);
    syncChildren(content, children);
  }
  function focusedCardPosition() {
    const focused = document.activeElement;
    if (focused?.parentElement !== content || !focused.classList.contains("task-card")) return 0;
    return matching.findIndex(task => boardCards.get(task.id)?.node === focused) + 1;
  }
  function nextCardKey() {
    const next = matching[visibleLimit];
    if (!next) return null;
    return JSON.stringify([next.id, matching.length - visibleLimit, cardSignature(next, cardCover(next), reviewCheckId(next))]);
  }
  function fit(availableHeight, bounds) {
    if (collapsed || !matching.length) return;
    const focused = document.activeElement;
    const firstNew = visibleLimit;
    const minimum = Math.min(matching.length, Math.max(1, manualLimit, activeCount, focusedCardPosition()));
    // A background update can change a card without changing the batch's geometry.
    // Keep the last fit if the next card and the number of hidden cards also match.
    if (fitted?.availableHeight === availableHeight && fitted.width === bounds.width &&
        fitted.height === bounds.height && fitted.minimum === minimum &&
        fitted.limit === visibleLimit && visibleLimit <= matching.length && fitted.next === nextCardKey()) return;
    let height = bounds.height;
    const renderAndMeasure = () => {
      renderBatch();
      height = content.getBoundingClientRect().height;
    };
    const limit = Math.min(matching.length, Math.max(visibleLimit, minimum));
    if (visibleLimit !== limit) {
      visibleLimit = limit;
      renderAndMeasure();
    }
    while (visibleLimit > minimum && height > availableHeight) {
      visibleLimit--;
      renderAndMeasure();
    }
    while (visibleLimit < matching.length && height <= availableHeight) {
      visibleLimit++;
      renderAndMeasure();
      if (height <= availableHeight) continue;
      visibleLimit--;
      renderAndMeasure();
      break;
    }
    if (focused === more && document.activeElement !== more) {
      const next = more.isConnected ? more : content.children[firstNew];
      next?.focus({ preventScroll: true });
    }
    fitted = { availableHeight, width: bounds.width, height, minimum, limit: visibleLimit, next: nextCardKey() };
  }
  updateCards();
  updateCollapse();
  options.append(toggle);
  toolbar.append(filter);
  function configure(values) {
    if (!values || typeof values !== "object" || Array.isArray(values) ||
        Object.keys(values).some(key => !["tags", "priority", "needsAnswer", "collapsed"].includes(key)) ||
        ("priority" in values && values.priority !== "" && !priorities.includes(values.priority)) ||
        ("tags" in values && (!Array.isArray(values.tags) ||
          values.tags.some(name => typeof name !== "string" || !boardTags.has(tagKey(name))))) ||
        ("needsAnswer" in values && typeof values.needsAnswer !== "boolean") ||
        ("collapsed" in values && typeof values.collapsed !== "boolean")) {
      throw new Error("Invalid column preferences.");
    }
    priority.value = values.priority ?? "";
    needsAnswer = values.needsAnswer ?? false;
    collapsed = values.collapsed ?? false;
    selected.clear();
    for (const name of values.tags ?? []) selected.add(tagKey(name));
    for (const checkbox of options.querySelectorAll("input")) checkbox.checked = selected.has(checkbox.value);
    persist();
    updateCards();
    updateCollapse();
    return { ...lanePreferences[state], matching: matching.map(task => task.id) };
  }
  return { toolbar, fit, configure, more: showMore, update(nextTasks, nextTotal) {
    tasks = nextTasks;
    total = nextTotal;
    updateCards();
  } };
}

function taskChangeTime(task) {
  const updated = Date.parse(task.updatedAt);
  if (Number.isFinite(updated)) return updated;
  const fallback = Date.parse(task.createdAt ?? task.closedAt);
  return Number.isFinite(fallback) ? fallback : -Infinity;
}

function recentlyUpdatedFirst(a, b) {
  return taskChangeTime(b) - taskChangeTime(a) ||
    b.id.localeCompare(a.id, "en", { numeric: true });
}

function cardLayoutChanges(previousFrame, nextFrame, previousTasks) {
  const archivedIds = new Set(previousFrame.board.archived.map(task => task.id));
  const activity = new Map();
  if (!manualBoard()) {
    for (const state of ["in_progress", "review"]) {
      activity.set(state, {
        before: activeLaneTasks(previousFrame, state),
        after: activeLaneTasks(nextFrame, state),
      });
    }
  }
  const affected = new Set();
  const added = [];
  for (const task of nextFrame.board.tasks) {
    const previous = previousTasks.get(task.id);
    const from = previous?.status;
    const to = task.status;
    if (from === to) {
      const active = activity.get(to);
      if (taskChangeTime(previous) !== taskChangeTime(task) ||
          Boolean(previous.schedule) !== Boolean(task.schedule) ||
          active?.before.has(task.id) !== active?.after.has(task.id)) {
        affected.add(to);
      }
      continue;
    }
    if (from !== undefined) affected.add(from);
    else if (!archivedIds.has(task.id)) added.push(task.id);
    affected.add(to);
  }
  return { affectedLanes: [...affected].map(state => boardLanes.get(state)).filter(Boolean), added };
}

function captureCardMoves(affectedLanes) {
  const moves = [];
  for (const { content } of affectedLanes) {
    if (content.hidden) continue;
    for (const [index, node] of Array.from(content.children).entries()) {
      if (!node.classList.contains("task-card")) continue;
      const before = node.getBoundingClientRect();
      if (before.width) moves.push({ node, content, index, before, offsetTop: node.offsetTop });
    }
  }
  return moves;
}

function animateCardMoves(moves) {
  // A neighbor can already be moving toward the same position when another task changes lanes.
  const moved = moves.filter(({ node, content, offsetTop }) => node.parentElement !== content || node.offsetTop !== offsetTop);
  // The starting rectangles include any in-flight motion. Measure the new layout without it.
  for (const { node } of moved) {
    node.getAnimations().find(animation => animation.id === "task-card-move")?.cancel();
  }
  const destinations = moved.flatMap(({ node, content, before }) => {
    const after = node.getBoundingClientRect();
    const x = before.left - after.left;
    const y = before.top - after.top;
    const zIndex = node.parentElement === content ? "auto" : "1";
    return after.width && (x || y) ? [{ node, x, y, zIndex }] : [];
  });
  for (const { node, x, y, zIndex } of destinations) {
    node.animate([
      { transform: `translate(${x}px, ${y}px)`, zIndex },
      { transform: "translate(0, 0)", zIndex },
    ], { id: "task-card-move", duration: 360, easing: "cubic-bezier(.22,.8,.25,1)", fill: "backwards" });
  }
}

function render({ affectedLanes = [], added = [], moves = [] } = {}) {
  // Writing lang invalidates inherited styles throughout the board and chat.
  if (document.documentElement.lang !== localization.locale) {
    document.documentElement.lang = localization.locale;
  }
  renderAppUpdate();
  const board = frame.board;
  const noBoard = !board;
  renderAutoMode();
  const loading = Boolean(frame.loading || frame.restoring);
  byId("welcome").hidden = !noBoard || loading;
  byId("app-content").setAttribute("aria-busy", String(noBoard && loading));
  byId("workspace").hidden = noBoard;
  byId("archive-menu-item").setAttribute("aria-disabled", String(noBoard));
  byId("board-settings-menu-item").setAttribute("aria-disabled", String(noBoard));
  byId("archive-menu-item").setAttribute("aria-checked", String(archiveView));
  if (!board) {
    resetBoardRendering();
    if (!loading) renderWelcome();
    return;
  }

  const ids = new Set([...board.tasks, ...board.archived].map(task => task.id));
  for (const [id, { node }] of boardCards) {
    if (ids.has(id)) continue;
    const details = node.querySelector(".task-card-details");
    if (details) cardCovers.unobserve(details);
    boardCards.delete(id);
  }

  bindLocalized(byId("workspace"), "aria-label", () => archiveView ? t("ui.archive_d036e225") : t("ui.task_board_063794ec"), true);
  byId("lanes").hidden = archiveView;
  byId("archive-list").hidden = !archiveView;
  byId("board-composer").hidden = archiveView;
  if (!byId("board-composer").firstChild) byId("board-composer").append(draftComposer());
  const composer = byId("board-composer").firstChild;
  composer.resumeBoardView();
  composer.localize();
  composer.updateManagerBusy(frame.managerBusy);
  composer.updateManagerRun(frame.managerRun);
  composer.updateManagerWork(frame.managerWork);
  composer.syncManagerUnread(frame.managerUnread);
  if (!archiveView) {
    composer.revealPinned();
  }
  composer.syncPrompt();
  composer.updateQuestion(frame.managerQuestion);
  if (archiveView) {
    const tasks = [...board.archived].sort(recentlyUpdatedFirst);
    syncChildren(byId("archive-list"), tasks.length ? tasks.map(card) :
      [element("p", () => t("ui.no_archived_tasks_found_7157e9bb"), "muted")]);
    return;
  }
  const visible = [...board.tasks].sort(recentlyUpdatedFirst);
  const focused = document.activeElement;
  const toolsKey = JSON.stringify([frame.localization?.locale, [...boardTags], manualColumns()]);
  const columns = (manualBoard() ? manualColumns().map(c => [c.id, c.name]) : lanes).map(([state, labelKey]) => {
    const tasks = visible.filter(task => task.status === state);
    let lane = boardLanes.get(state);
    if (!lane) {
      const column = element("section", undefined, "lane");
      column.dataset.state = state;
      const header = element("div", undefined, "lane-header");
      const content = element("div", undefined, "lane-cards");
      content.id = "lane-cards-" + state;
      column.append(header, content);
      lane = { column, header, content };
      boardLanes.set(state, lane);
    }
    const title = manualBoard() ? labelKey : t(labelKey);
    const statusColor = manualColumns().find(c => c.id === state)?.color;
    lane.column.style.borderTop = statusColor ? `3px solid ${statusColor}` : "";
    const total = tasks.length;
    if (lane.toolsKey !== toolsKey) {
      const heading = element("h2", undefined, "lane-title");
      heading.title = title;
      const count = element("span", undefined, "count");
      heading.append(element("span", title), count);
      lane.tools = laneTools(state, title, tasks, total, count, lane.content);
      lane.header.replaceChildren(heading, lane.tools.toolbar);
      lane.toolsKey = toolsKey;
    } else lane.tools.update(tasks, total);
    return lane.column;
  });
  const boardViewport = byId("lanes");
  syncChildren(boardViewport, columns);
  laneSizes.observe(boardViewport);
  laneSizes.observe(byId("board-composer"));
  for (const lane of boardLanes.values()) laneSizes.observe(lane.column);
  if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
  // Fit synchronously if an insertion or move can push a neighbor out of the batch.
  // When the batch order stays the same, laneTools already schedules the normal fit.
  if (added.length || moves.some(({ node, content, index }) => content.children[index] !== node)) {
    fitLanes(affectedLanes);
  }
  animateCardMoves(moves);
  for (const id of added) {
    const node = boardCards.get(id)?.node;
    if (!node?.getClientRects().length) continue;
    node.animate([{ opacity: 0 }, { opacity: 1 }],
      { id: "task-card-enter", duration: 280, easing: "ease-out", fill: "backwards" });
  }
}

function renderWelcome() {
  const loading = Boolean(frame.loading);
  byId("welcome").setAttribute("aria-busy", String(loading));
  bindLocalized(byId("welcome-start"), "textContent", () => t("ui.start_803a28bf"));
  bindLocalized(byId("welcome-recent"), "textContent", () => t("ui.recent_boards_efd567a4"));
  controlLabel("welcome-create", () => (t("ui.create_board_e02d5c15")));
  controlLabel("welcome-open", () => (t("ui.open_existing_board_754e46e5")));
  byId("welcome-create").disabled = loading;
  byId("welcome-open").disabled = loading;
  const recent = frame.recentBoards ?? [];
  byId("recent-empty").hidden = recent.length > 0;
  bindLocalized(byId("recent-empty"), "textContent", () => t("ui.no_recent_boards_yet_300a7f50"));
  byId("recent-boards").replaceChildren(...recent.map(({ name, path }) => {
    const row = element("li");
    const open = button("", () => api.openRecent(path), "welcome-link recent-board");
    open.disabled = loading;
    open.append(element("span", name), element("span", path, "muted"));
    row.append(open);
    return row;
  }));
}

const lineList = value => value.split("\n").map(line => line.trim()).filter(Boolean);
const shortDate = value => new Date(value).toLocaleString(localization.locale);
const priorityName = value => ({
  low: t("ui.low_9de7ee06"), normal: t("ui.normal_4c9f45d6"),
  high: t("ui.high_3401144e"), urgent: t("ui.urgent_14496422"),
})[value] || value;

function form(kind, title, fields, label, submit) {
  openSheet(kind, title);
  const form = element("form", undefined, "form");
  const inputs = {};
  for (const field of fields) {
    const row = element("label", field.label);
    const input = element(field.type === "area" ? "textarea" : field.options ? "select" : "input");
    if (field.options) {
      for (const [value, label] of field.options) {
        const option = element("option", label);
        option.value = value;
        input.append(option);
      }
    } else if (field.type !== "area") input.type = field.type || "text";
    input.name = field.name;
    if (field.type === "number") input.min = "0";
    input.required = Boolean(field.required);
    if (field.type === "checkbox") {
      input.checked = Boolean(field.value);
      row.classList.add("form-checkbox");
      row.prepend(input);
    } else {
      input.value = field.value ?? "";
      row.append(input);
    }
    inputs[field.name] = input;
    form.append(row);
  }
  const save = element("button", label, "button primary");
  save.type = "submit";
  form.append(save);
  const saveFields = protect(async () => {
    try {
      await submit(Object.fromEntries(Object.entries(inputs).map(([key, input]) =>
        [key, input.type === "checkbox" ? input.checked : input.value])));
    } finally { save.disabled = false; }
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    saveFields();
  });
  body.append(form);
  return form;
}

function managerQuestionDialog(question, trigger) {
  const dialog = element("dialog", undefined, "sheet manager-question");
  const title = element("h2", () => question.approval ? t("ui.manager_access_request_24f7039f") :
    t("ui.question_from_the_project_manager_cf39c2b5"));
  title.id = "manager-question-title";
  dialog.setAttribute("aria-labelledby", title.id);
  const close = button("", () => dialog.close(), "quiet icon-button");
  close.append(icon("close"));
  controlLabelForIcon(close, () => t("ui.close_question_4ef77ca0"));
  const header = element("header", undefined, "sheet-header");
  header.append(title, close);
  const form = element("form", undefined, "sheet-body form");
  const prompt = question.detail === undefined
    ? chatText(question.text, {})
    : element("div", question.text + "\n\n" + question.detail, "manager-question-literal");
  prompt.classList.add("manager-question-text");
  prompt.id = "manager-question-text";
  dialog.setAttribute("aria-describedby", prompt.id);
  const choices = element("div", undefined, "manager-question-options");
  const label = element("label", () => t("ui.your_answer_66fd757f"));
  const input = element("textarea");
  input.maxLength = 4000;
  label.append(input);
  const error = element("p", "", "chat-status");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const actions = element("div", undefined, "sheet-actions");
  const submit = element("button", () => t("ui.send_answer_a3fdd777"), "button primary");
  submit.type = "submit";
  const skip = button(() => t("ui.skip_question_773b15fa"), () => send(null), "quiet");
  actions.append(submit, skip);
  const options = question.options.map(value => {
    const option = button("", () => send(value), "quiet");
    const caption = element("span", value, "chat-text");
    if (chatMarkdown) {
      const template = document.createElement("template");
      template.innerHTML = chatMarkdown.renderInline(value);
      // Keep the whole caption a single answer target, with no nested links or image requests.
      for (const link of template.content.querySelectorAll("a")) link.replaceWith(...link.childNodes);
      for (const image of template.content.querySelectorAll("img")) image.replaceWith(document.createTextNode(image.alt));
      caption.replaceChildren(template.content);
      if (!caption.textContent.trim()) caption.textContent = value;
    }
    option.append(caption);
    return option;
  });
  choices.append(...options);
  const controls = [close, skip, ...options];
  let sending = false;
  const validate = () => { submit.disabled = sending || !input.value.trim(); };
  async function send(answer) {
    if (sending || !dialog.open) return;
    sending = true;
    for (const control of controls) control.disabled = true;
    input.readOnly = true;
    error.hidden = true;
    validate();
    try {
      const result = await api.answerBoardQuestion(question.id, answer);
      if (!result.ok) throw new Error(boardError(result.error));
      if (dialog.open) dialog.close();
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      sending = input.readOnly = false;
      for (const control of controls) control.disabled = false;
      validate();
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (input.value.trim()) void send(input.value.trim());
  });
  input.addEventListener("input", validate);
  validate();
  form.append(prompt);
  if (options.length) form.append(choices);
  if (question.approval) form.append(error);
  else form.append(label, error, actions);
  dialog.append(header, form);
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (trigger.isConnected && !trigger.hidden) trigger.focus();
  });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

const activityRowKey = id => id.replace(/^final:/, "message:").replace(/^group:/, "item:");

function chatViewport(list) {
  const rows = "[data-item], [data-chat-anchor]";
  const key = row => row.dataset.chatAnchor ?? activityRowKey(row.dataset.item);
  const report = ".chat-report-details";
  const reportBlocks = report + "[open] > .chat-report-body > *";
  const originalCommand = ".chat-run-original[open]";
  const originalRows = originalCommand + ", " + originalCommand + " > pre[data-chat-anchor]";
  const foldsSelector = "details[data-item], " + report;
  function foldKey(fold) {
    if (!fold.matches(report)) return fold.dataset.item;
    const message = fold.parentElement.closest(rows);
    if (!message) return fold.dataset.item;
    const sections = [...fold.parentElement.querySelectorAll(":scope > " + report)];
    return JSON.stringify(["report", key(message), sections.indexOf(fold)]);
  }
  function anchorKey(row) {
    const body = row.parentElement;
    if (!body.matches(".chat-report-body")) return key(row);
    const section = foldKey(body.parentElement);
    if (section) return JSON.stringify(["report-block", section, [...body.children].indexOf(row)]);
  }
  const rowBounds = row => (row.matches("details") ? row.firstElementChild ?? row : row).getBoundingClientRect();
  const visible = row => row.checkVisibility({ visibilityProperty: true });
  let suspended = false;
  let restoring = false;
  const hasViewport = () => !suspended && list.clientHeight && visible(list);
  let position = { end: true, top: 0, anchors: [] };
  const atEnd = () => hasViewport() ? list.scrollHeight - list.scrollTop - list.clientHeight <= 1 : position.end;
  let restoredTop;
  let folds;
  function remember() {
    if (restoring || !hasViewport()) return;
    const top = list.getBoundingClientRect().top;
    const end = atEnd();
    const anchors = [];
    if (!end) {
      const bottom = top + list.clientHeight;
      // Prefer the content being read over its surrounding activity log.
      const anchorContainers = [...list.children].filter(child => {
        // Reading a descendant's bounds would lay out a skipped history run.
        if (child.style.contentVisibility !== "auto") return true;
        const bounds = child.getBoundingClientRect();
        return bounds.bottom > top && bounds.top < bottom;
      });
      for (const selector of [reportBlocks, originalRows, rows]) {
        const candidates = anchorContainers.flatMap(child => [
          ...(child.matches(selector) ? [child] : []),
          ...child.querySelectorAll(selector),
        ]);
        for (const row of candidates) {
          if (!visible(row)) continue;
          const bounds = rowBounds(row);
          if (!bounds.height || bounds.bottom <= top || bounds.top >= bottom) continue;
          const id = anchorKey(row);
          if (id) anchors.push({ node: row, key: id, offset: bounds.top - top });
          if (anchors.length === 4) break;
        }
        if (anchors.length === 4) break;
      }
    }
    position = { end, top: list.scrollTop, anchors };
    restoredTop = list.scrollTop;
  }
  function restore() {
    if (!hasViewport()) return;
    if (position.end) list.scrollTop = list.scrollHeight;
    else {
      const candidates = [...list.querySelectorAll(rows + ", " + reportBlocks)];
      let top = position.top;
      for (const anchor of position.anchors) {
        const connected = anchor.node && list.contains(anchor.node);
        const row = connected ? anchor.node : candidates.find(candidate => anchorKey(candidate) === anchor.key);
        if (!row) continue;
        if (!connected && !visible(row)) {
          for (let fold = row.parentElement.closest(".chat-work"); fold; fold = fold.parentElement.closest(".chat-work")) fold.open = true;
        }
        if (!visible(row) || !rowBounds(row).height) continue;
        top = list.scrollTop + rowBounds(row).top - list.getBoundingClientRect().top - anchor.offset;
        break;
      }
      list.scrollTop = top;
    }
    restoring = false;
    remember();
  }
  const resize = new ResizeObserver(restore);
  resize.observe(list);
  const observed = new Set();
  function observeRows() {
    const children = new Set(list.children);
    for (const child of observed) if (!children.has(child)) resize.unobserve(child);
    for (const child of children) if (!observed.has(child)) resize.observe(child);
    observed.clear();
    for (const child of children) observed.add(child);
  }
  const captureFolds = () => new Map([...list.querySelectorAll(foldsSelector)]
    .map(fold => [foldKey(fold), fold.open]).filter(([id]) => id));
  function applyFolds(states) {
    for (const fold of list.querySelectorAll(foldsSelector)) {
      const id = foldKey(fold);
      if (!states.has(id)) continue;
      fold.open = states.get(id);
      // Restore the content before measuring the saved scroll anchor.
      fold.renderOpenRunOutput?.();
    }
  }
  function snapshotPosition() {
    remember();
    return { ...position, anchors: position.anchors.map(({ key, offset }) => ({ key, offset })) };
  }
  list.addEventListener("scroll", () => {
    if (list.scrollTop !== restoredTop) remember();
  });
  return {
    atEnd,
    restore,
    remember,
    snapshotPosition,
    snapshot() {
      return { position: snapshotPosition(), folds: captureFolds() };
    },
    restoreSnapshot(snapshot) {
      position = snapshot.position;
      if (snapshot.folds) applyFolds(snapshot.folds);
      restore();
    },
    suspend(change) {
      remember();
      folds = captureFolds();
      suspended = true;
      resize.disconnect();
      observed.clear();
      for (const anchor of position.anchors) delete anchor.node;
      change?.();
    },
    resume(change) {
      change?.();
      if (!suspended) return;
      applyFolds(folds);
      folds = undefined;
      restoring = true;
      suspended = false;
      resize.observe(list);
      observeRows();
      restore();
    },
    followEnd() {
      position.end = true;
      restore();
    },
    update(change, preserveFolds = false) {
      remember();
      const previousFolds = preserveFolds && captureFolds();
      change();
      if (previousFolds) applyFolds(previousFolds);
      if (!suspended) observeRows();
      restore();
    },
    dispose: () => resize.disconnect(),
  };
}

function draftComposer() {
  const project = frame.project;
  const files = [];
  const quotes = [];
  const queued = [];
  let savingQueuedMessage = false;
  let sendingQueuedMessage = false;
  let active;
  let managerRun;
  let startingDialogue;
  let managerQuotaWaiting = Boolean(frame.managerQuotaWaiting);
  let managerBusy = Boolean(frame.managerBusy);
  let queueRetry;
  let queueRetryForBusy = false;
  let recoveryTimer;
  let workQueueRetry;
  let managerWork;
  let startingWork = false;
  let disposed = false;
  const editor = element("form", undefined, "board-draft");
  editor.id = "board-draft";
  editor.setAttribute("aria-busy", "false");
  const chat = element("section", undefined, "board-chat");
  chat.addEventListener("animationend", event => {
    if (event.animationName === "board-chat-enter") event.target.removeAttribute("data-enter");
    if (event.animationName === "board-chat-text-fade") event.target.classList.remove("chat-stream-fragment");
  });
  chat.id = "board-chat";
  const bar = element("div", undefined, "board-chat-bar");
  const resize = element("div", undefined, "board-chat-resize");
  resize.tabIndex = 0;
  resize.setAttribute("role", "separator");
  resize.setAttribute("aria-orientation", "horizontal");
  resize.setAttribute("aria-controls", chat.id);
  resize.append(element("span"));
  const preferencesKey = "taskboard.orchestrator:" + project;
  let preferences;
  try { preferences = JSON.parse(localStorage.getItem(preferencesKey)); } catch {}
  let pinned = preferences?.pinned === true;
  let height = Number.isFinite(preferences?.height) ? preferences.height : undefined;
  let waitingForChat = false;
  let canStop = false;
  let stopping = false;
  let goalMode = false;
  let dictation;
  const persist = () => {
    try { localStorage.setItem(preferencesKey, JSON.stringify({ pinned, height })); } catch {}
  };
  const setPinned = value => {
    pinned = value;
    editor.setAttribute("data-open", "");
    updatePin();
    syncPrompt();
    persist();
  };
  const pin = button("", () => setPinned(!pinned), "quiet board-chat-pin");
  const updatePin = () => {
    editor.toggleAttribute("data-pinned", pinned);
    pin.setAttribute("aria-pressed", String(pinned));
    pin.replaceChildren(icon(pinned ? "pinned" : "pin"));
    controlLabelForIcon(pin, () => pinned ? t("ui.unpin_chat_5476c9a7") : t("ui.pin_chat_5352ca60"));
  };
  const resizeChat = next => {
    const limit = Math.max(0, window.innerHeight - 160);
    const min = Math.min(160, limit);
    height = Math.round(Math.min(limit, Math.max(min, next)));
    editor.style.setProperty("--board-chat-height", height + "px");
    resize.setAttribute("aria-valuemin", String(Math.round(min)));
    resize.setAttribute("aria-valuemax", String(Math.round(limit)));
    resize.setAttribute("aria-valuenow", String(height));
  };
  if (height !== undefined) editor.style.setProperty("--board-chat-height", height + "px");
  resize.addEventListener("pointerdown", event => {
    if (event.button !== 0) return;
    event.preventDefault();
    const y = event.clientY;
    const initialHeight = chat.getBoundingClientRect().height;
    editor.setAttribute("data-resizing", "");
    resize.setPointerCapture(event.pointerId);
    resize.onpointermove = move => resizeChat(initialHeight + y - move.clientY);
  });
  const finishResize = () => {
    if (!editor.hasAttribute("data-resizing")) return;
    editor.removeAttribute("data-resizing");
    resize.onpointermove = null;
    persist();
  };
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) resize.addEventListener(event, finishResize);
  resize.addEventListener("keydown", event => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    resizeChat(chat.getBoundingClientRect().height + (event.key === "ArrowUp" ? 24 : -24));
    persist();
  });
  const views = element("div", undefined, "board-chat-views");

  const dialogueToggle = button("", () => showWork(false), "quiet board-dialogue-toggle");
  const workToggle = button("", () => showWork(true), "quiet board-work-toggle");
  dialogueToggle.setAttribute("aria-pressed", "true");
  workToggle.setAttribute("aria-pressed", "false");
  const backgroundToggle = button(() => t("ui.background_work"), () => showWork(false, true), "quiet board-background-toggle");
  backgroundToggle.setAttribute("aria-pressed", "false");
  views.append(dialogueToggle, workToggle, backgroundToggle);
  bar.append(views, resize, pin);
  let currentGoal;
  let goalScope;
  let goalConflict;
  let conflictRevision = 0;
  let goalLogAvailable = false;
  let goalAvailabilityRevision = 0;
  let goalRunning = false;
  let goalResuming = false;
  let goalResumeWaiting = false;
  let goalRecoveryWaiting = false;
  let goalDeferred = false;
  let resumeRequest;
  let clearingGoal = false;
  let goalRevision = 0;
  let changingGoal = false;
  const goalPanel = element("details", undefined, "board-goal");
  goalPanel.hidden = true;
  const goalSummary = element("summary");
  const goalHeading = element("span", undefined, "board-goal-heading");
  const goalStatus = element("span", undefined, "board-goal-status");
  goalStatus.setAttribute("role", "status");
  const goalTitle = element("span", undefined, "board-goal-title");
  goalHeading.append(icon("target"), goalStatus, goalTitle);
  goalSummary.append(goalHeading);
  const goalBody = element("div", undefined, "board-goal-body");
  const accessNotice = element("div", undefined, "board-goal-error");
  accessNotice.setAttribute("role", "alert");
  const goalConflictNotice = element("div", undefined, "board-goal-error board-goal-conflict");
  goalConflictNotice.setAttribute("role", "alert");
  goalConflictNotice.hidden = true;
  const goalText = element("textarea");
  goalText.rows = 2;
  const goalError = element("div", undefined, "board-goal-error");
  goalError.setAttribute("role", "alert");
  const goalPending = element("div");
  goalPending.setAttribute("role", "status");
  goalPending.hidden = true;
  const goalActions = element("div", undefined, "board-goal-actions");
  const saveGoal = button("", () => changeGoal("edit", goalText.value), "quiet");
  const pauseGoal = button("", () => changeGoal("pause"), "quiet");
  const resumeGoal = button("", async () => {
    if (!currentGoal || resumeGoal.hidden || resumeGoal.disabled) return;
    const request = Symbol();
    resumeRequest = request;
    goalError.textContent = "";
    syncGoal();
    try {
      const result = await api.boardGoal("resume", currentGoal.objective);
      if (!result.ok) throw new Error(boardError(result.error));
    } catch (error) {
      if (resumeRequest === request) {
        goalError.textContent = error.message;
      }
    } finally {
      if (resumeRequest === request) {
        resumeRequest = undefined;
        syncGoal();
      }
    }
  }, "quiet");
  const clearGoal = button("", () => changeGoal("clear"), "quiet danger");
  goalActions.append(saveGoal, pauseGoal, resumeGoal, clearGoal);
  const clearDialogueGoal = button("", () => changeGoal("clearDialogue", goalConflict), "quiet danger");
  clearDialogueGoal.hidden = true;
  const diagnostics = element("div", undefined, "manager-status");
  goalBody.append(diagnostics, accessNotice, goalConflictNotice, clearDialogueGoal, goalText, goalActions, goalPending, goalError);
  goalPanel.append(goalSummary, goalBody);
  const goalLabels = {
    active: ["ui.active_goal_4b86aa5f"], paused: ["ui.goal_paused_9030eeb9"],
    blocked: ["ui.goal_blocked_553f6449"], complete: ["ui.goal_completed_a63116cb"],
    usageLimited: ["ui.usage_limit_reached_32616e2a"], budgetLimited: ["ui.token_budget_reached_7e820132"],
  };
  const reviewStops = element("p", undefined, "muted");
  reviewStops.setAttribute("role", "status");
  reviewStops.hidden = true;
  const syncGoal = () => {
    renderManagerStatus(diagnostics, frame, project);
    if (frame.project === project) {
      const stops = goalReviewStops(frame, goalScope);
      if (reviewStops.textContent !== stops) reviewStops.textContent = stops;
      reviewStops.hidden = !stops;
    }
    clearDialogueGoal.hidden = !goalConflict;
    clearDialogueGoal.disabled = changingGoal;
    goalText.hidden = goalActions.hidden = !currentGoal;
    if (!currentGoal) {
      goalPending.hidden = true;
      goalStatus.hidden = true;
      goalTitle.textContent = goalTitle.title = goalConflict?.objective ?? "";
      delete goalPanel.dataset.status;
      return;
    }
    goalStatus.hidden = false;
    const settings = frame.board?.settings;
    const automatic = settings?.autoMode && frame.goalIteration?.enabled && frame.iterativeGoalId === goalScope;
    const waitingForWork = automatic && currentGoal.status === "active" && !goalRunning;
    const deferred = currentGoal.status === "active" && !goalRunning && (goalDeferred || waitingForWork);
    const limitLabel = deferred && frame.goalLimitLabel;
    const waitingToResume = currentGoal.status === "active" && !goalRunning && !deferred;
    const checkingInterruption = waitingToResume && settings?.autoMode && goalRecoveryWaiting && !goalResuming;
    bindLocalized(goalStatus, "textContent", () => limitLabel ? t(limitLabel) :
      deferred ? t("autoMode.waitingForWork") :
      checkingInterruption ? t("ui.waiting_for_goal_interruption") : waitingToResume ? t("ui.goal_awaiting_continuation_27d0b1c3") :
      t(...(goalLabels[currentGoal.status] ?? ["ui.goal_1730d64f"])));
    goalPanel.dataset.status = waitingToResume ? "idle" : currentGoal.status;
    pauseGoal.hidden = currentGoal.status !== "active" || (waitingToResume && !checkingInterruption);
    resumeGoal.hidden = currentGoal.status === "complete" || (!pauseGoal.hidden && !checkingInterruption);
    const resuming = goalResuming || resumeRequest !== undefined;
    resumeGoal.disabled = changingGoal || resuming;
    goalPending.hidden = !clearingGoal && (!resuming || goalRunning);
    bindLocalized(goalPending, "textContent", () => t(clearingGoal
      ? "ui.waiting_for_the_codex_chat_to_become_available_ddb2e85f"
      : goalResumeWaiting ? "ui.waiting_for_goal_context" : "ui.starting_39fd3c7e"));
    saveGoal.disabled = changingGoal || !goalText.value.trim() || goalText.value === currentGoal.objective;
    pauseGoal.disabled = clearGoal.disabled = changingGoal;
  };
  const showGoal = goal => {
    const wasEditing = currentGoal && goalText.value !== currentGoal.objective;
    if (!wasEditing || !goal) goalText.value = goal?.objective ?? "";
    currentGoal = goal;
    goalPanel.hidden = !goal && !goalConflict;
    if (!goal && !goalConflict) goalPanel.open = false;
    goalTitle.textContent = goal?.objective ?? "";
    goalTitle.title = goalTitle.textContent;
    syncGoal();
  };
  editor.updateGoal = (goal, running, resuming, metadata = {}) => {
    if (metadata.goalConflict === undefined || goal !== undefined || running !== undefined || resuming !== undefined) {
      goalRevision++;
    }
    if (running !== undefined) goalRunning = running;
    if (resuming !== undefined) goalResuming = resuming;
    if (metadata.goalResumeEvent) {
      // Once main broadcasts the attempt, the shared state owns the outcome in every window.
      resumeRequest = undefined;
    }
    if (metadata.goalResumeWaiting !== undefined) goalResumeWaiting = metadata.goalResumeWaiting;
    if (metadata.goalDeferred !== undefined) goalDeferred = metadata.goalDeferred;
    else if (running || (goal !== undefined && goal?.status !== "active")) goalDeferred = false;
    if (metadata.goalRecoveryWaiting !== undefined) goalRecoveryWaiting = metadata.goalRecoveryWaiting;
    if (metadata.goalConflict !== undefined) {
      conflictRevision++;
      goalConflict = metadata.goalConflict;
      goalConflictNotice.hidden = !goalConflict;
      bindLocalized(goalConflictNotice, "textContent", () => goalConflict
        ? t("ui.independent_goal_conflict", { objective: goalConflict.objective }) : "");
      goalPanel.hidden = !currentGoal && !goalConflict;
      if (goalConflict) goalPanel.open = true;
      else if (!currentGoal) goalPanel.open = false;
    }
    if (resuming === true) goalError.textContent = "";
    if (metadata.goalAccess !== undefined || (goal !== undefined && goal?.status !== "blocked")) {
      accessNotice.textContent = metadata.goalAccess?.message ?? "";
      if (accessNotice.textContent) goalPanel.open = true;
    }
    if (metadata.goalResumeError) goalError.textContent = metadata.goalResumeError;
    if (metadata.goalLogAvailable !== undefined) {
      goalAvailabilityRevision++;
      goalLogAvailable = metadata.goalLogAvailable;
    }
    if (metadata.goalId !== undefined) {
      goalScope = metadata.goalId;
      goalPanel.dataset.goalId = goalScope;
    }
    if (goal !== undefined) showGoal(goal);
    else syncGoal();
    syncViews();
    syncPrompt();
  };
  // A dialogue notification can arrive while the primary goal is loading, and vice versa.
  const historyGoalUpdater = () => {
    const primary = goalRevision;
    const conflict = conflictRevision;
    return data => {
      if (primary === goalRevision) {
        const metadata = conflict === conflictRevision ? data : { ...data, goalConflict: undefined };
        editor.updateGoal(data.goal, data.goalRunning, data.goalResuming, metadata);
      } else if (conflict === conflictRevision && data.goalConflict !== undefined) {
        editor.updateGoal(undefined, undefined, undefined, { goalConflict: data.goalConflict });
      }
    };
  };
  goalText.addEventListener("input", syncGoal);
  async function changeGoal(kind, objective) {
    if (changingGoal) return;
    changingGoal = true;
    goalError.textContent = "";
    clearingGoal = kind === "clear";
    const revision = goalRevision;
    syncGoal();
    try {
      const result = await api.boardGoal(kind, objective);
      if (!result.ok) throw new Error(boardError(result.error));
      if (kind === "edit" && goalText.value === objective) goalText.value = result.data?.objective ?? "";
      if (kind === "clearDialogue") {
        if (goalConflict === objective) editor.updateGoal(undefined, undefined, undefined, { goalConflict: null });
      } else if (revision === goalRevision) {
        editor.updateGoal(result.data);
      }
    } catch (error) {
      goalError.textContent = error.message;
    } finally {
      changingGoal = false;
      clearingGoal = false;
      syncGoal();
    }
  }
  const log = element("div", undefined, "board-chat-log");
  const messageWidths = userMessageWidths(log);
  const savedQuestion = element("section", undefined, "chat-entry chat-coordination board-notification-question");
  savedQuestion.hidden = true;
  savedQuestion.tabIndex = -1;
  const dialogueViewport = chatViewport(log);
  log.setAttribute("role", "log");
  log.setAttribute("aria-live", "polite");
  log.tabIndex = 0;
  const unreadDivider = element("div", undefined, "board-chat-unread");
  let unread = new Set(frame.managerUnread ?? []);
  let readFrame;
  let readRetry;
  let readingMessages = false;
  function updateUnreadMessages() {
    let first;
    for (const bubble of log.querySelectorAll(".board-manager-message[data-message-id]")) {
      const read = !unread.has(bubble.dataset.messageId);
      bubble.dataset.read = String(read);
      if (!read && !first) first = bubble;
    }
    if (first && unreadDivider.nextElementSibling !== first) first.before(unreadDivider);
    if (!first) unreadDivider.remove();
    return first;
  }
  function managerMessageInView(bubble, viewport) {
    if (!bubble.checkVisibility({ visibilityProperty: true })) return false;
    const bounds = bubble.getBoundingClientRect();
    return bounds.height > 0 && bounds.top >= viewport.top - 1 &&
      bounds.top + Math.min(bounds.height, 28) <= viewport.bottom;
  }
  function readVisibleMessages() {
    clearTimeout(readRetry);
    if (!canBrowseHistory() || !api.readManagerMessages || !unread.size || readFrame || readingMessages) return;
    readFrame = requestAnimationFrame(async () => {
      readFrame = undefined;
      if (disposed || loadingHistory || !editor.isConnected || frame.project !== project || document.hidden ||
          !document.hasFocus() || document.querySelector("dialog:modal") || !editor.matches("[data-open], [data-pinned]") ||
          !log.checkVisibility({ visibilityProperty: true }) || !log.clientHeight) return;
      const viewport = log.getBoundingClientRect();
      const ids = [...log.querySelectorAll('.board-manager-message[data-message-id]')]
        .filter(bubble => managerMessageInView(bubble, viewport)).slice(0, 200).map(bubble => bubble.dataset.messageId);
      if (!ids.length) return;
      const snapshot = new Set(unread);
      readingMessages = true;
      try {
        const result = await api.readManagerMessages(project, ids);
        if (result.ok) {
          for (const id of snapshot) if (!result.data.includes(id)) unread.delete(id);
          dialogueViewport.update(updateUnreadMessages);
        }
      } catch {
        // Leave the messages unread so the next viewport update can retry.
      } finally {
        readingMessages = false;
        // Updates and scrolls during the IPC call may have exposed another reply.
        // Retry failures as well, without requiring another user gesture.
        if (!disposed && canBrowseHistory() && unread.size) readRetry = setTimeout(readVisibleMessages, 500);
      }
    });
  }
  editor.syncManagerUnread = ids => {
    if (ids && (ids.length !== unread.size || ids.some(id => !unread.has(id)))) {
      unread = new Set(ids);
      dialogueViewport.update(updateUnreadMessages);
    }
    readVisibleMessages();
  };
  let positionNewDialogue = false;
  function showDialoguePosition() {
    if (!canBrowseHistory()) return;
    if (positionNewDialogue && log.clientHeight && log.checkVisibility({ visibilityProperty: true })) {
      positionNewDialogue = false;
      if (updateUnreadMessages()) {
        log.scrollTop += unreadDivider.getBoundingClientRect().top - log.getBoundingClientRect().top;
        lastScrollTop = log.scrollTop;
        dialogueViewport.remember();
      } else dialogueViewport.followEnd();
    }
    readVisibleMessages();
  }
  const readObserver = new ResizeObserver(showDialoguePosition);
  const workPanel = element("div", undefined, "board-work-panel");
  workPanel.hidden = true;
  const work = element("section", undefined, "board-chat-log board-work");
  const workViewport = chatViewport(work);
  work.tabIndex = 0;
  const workTimeline = element("div", undefined, "chat-run board-work-timeline");
  const workError = element("div", undefined, "board-work-error");
  workError.hidden = true;
  const workErrorMessage = element("p", undefined, "muted");
  workErrorMessage.setAttribute("role", "alert");
  const workRetry = button(
    () => t("ui.retry_loading_d44dbc69"),
    () => void loadWork(failedWorkCursor),
    "quiet board-work-retry",
  );
  workError.append(workErrorMessage, workRetry);
  const workStatus = element("p", undefined, "muted");
  workStatus.setAttribute("role", "status");
  workStatus.hidden = true;
  bindLocalized(workStatus, "textContent", () => t("ui.loading_2ad65fd8"));
  const workOlderLabel = () => t(workOlderLoading ? "ui.loading_2ad65fd8" : "ui.earlier_activity_e8606f75");
  const workOlder = button("", () => void loadWork(workCursor), "quiet board-chat-older");
  workOlder.hidden = true;
  work.append(workOlder, workStatus, workTimeline, reviewStops);
  workPanel.append(work, workError);
  let workCursor;
  let failedWorkCursor;
  let workOlderLoading = false;
  let workStatusTimer;
  let workLoading = false;
  let workReload = false;
  let workLivePending = false;
  let workLiveDirty = false;
  let liveWork = [];
  const pendingWork = new Map();
  let savedWorkIds = new Set();
  let savedWork = [];
  let olderWorkLoaded = false;
  let hasWorkHistory = false;
  bindLocalized(workOlder, "textContent", workOlderLabel);
  function renderGoalTimeline() {
    renderActivity(workTimeline, goalTimeline(savedWork, liveWork, pendingWork.values()), true, {
      managerWork: true, liveIds: new Set(liveWork.map(item => item.id)),
    });
  }
  async function loadWork(cursor = null) {
    if (disposed || workPanel.hidden || !canBrowseHistory()) return;
    if (workLoading) {
      if (!cursor) workReload = true;
      return;
    }
    workLoading = true;
    workOlder.disabled = true;
    workRetry.disabled = true;
    if (cursor) {
      workOlderLoading = true;
      workOlder.setAttribute("aria-busy", "true");
      bindLocalized(workOlder, "textContent", workOlderLabel);
    } else if (!hasWorkHistory && workTimeline.childElementCount === 0 && workError.hidden) {
      workStatusTimer = setTimeout(() => {
        if (!workPanel.hidden && workTimeline.childElementCount === 0) workStatus.hidden = false;
      }, 200);
    }
    try {
      let next = cursor;
      const visited = new Set();
      const turns = [];
      // Keep the oldest loaded page when new events shift the page boundaries.
      const oldest = !cursor && (olderWorkLoaded || !workViewport.atEnd()) ? savedWork[0] : undefined;
      const oldestMessage = oldest?.messages[0]?.clientId;
      const oldestItem = oldest?.items[0]?.id;
      let reachedOldest = !oldest;
      const updateHistoryGoal = historyGoalUpdater();
      do {
        visited.add(next);
        const result = await api.boardHistory(project, next, "work");
        if (disposed || workPanel.hidden || !canBrowseHistory()) return;
        if (!result.ok) throw new Error(boardError(result.error));
        if (visited.size === 1) {
          updateHistoryGoal(result.data);
          if (workPanel.hidden) return;
        }
        turns.unshift(...result.data.turns);
        reachedOldest ||= result.data.turns.some(turn =>
          (oldestMessage !== undefined && turn.messages.some(message => message.clientId === oldestMessage)) ||
          turn.items.some(item => item.id === oldestItem));
        next = result.data.nextCursor;
        // A broken provider cursor must not keep the loading loop alive.
        if (visited.has(next)) next = null;
      } while (next && (!reachedOldest || !turns.length));
      workViewport.update(() => {
        workStatus.hidden = true;
        // Pages arrive newest first, while turns within each page are chronological.
        if (cursor) savedWork.unshift(...turns);
        else savedWork = turns;
        savedWorkIds = new Set(savedWork.flatMap(turn => [
          ...turn.messages.map(message => message.clientId),
          ...turn.items.map(item => item.id),
        ]));
        for (const id of savedWorkIds) pendingWork.delete(id);
        olderWorkLoaded ||= Boolean(cursor);
        workCursor = next;
        workOlder.hidden = !workCursor;
        workError.hidden = true;
        renderGoalTimeline();
      }, true);
      if (!hasWorkHistory) workViewport.followEnd();
      hasWorkHistory = true;
      editor.refreshWork();
    } catch (error) {
      if (!disposed && !workPanel.hidden && canBrowseHistory()) {
        workViewport.update(() => {
          workStatus.hidden = true;
          failedWorkCursor = cursor;
          workErrorMessage.textContent = error.message;
          workError.hidden = false;
          renderGoalTimeline();
        }, true);
      }
    } finally {
      workLoading = false;
      clearTimeout(workStatusTimer);
      workOlder.disabled = false;
      workRetry.disabled = false;
      if (workOlderLoading) {
        workOlderLoading = false;
        workOlder.removeAttribute("aria-busy");
        if (!disposed) bindLocalized(workOlder, "textContent", workOlderLabel);
      }
      workStatus.hidden = true;
      if (workReload) {
        workReload = false;
        void loadWork();
      }
    }
  }
  const backgroundLog = element("section", undefined, "board-chat-log board-background");
  backgroundLog.hidden = true;
  backgroundLog.tabIndex = 0;
  bindLocalized(backgroundLog, "aria-label", () => t("ui.background_work"), true);
  let backgroundPage;

  function releaseBackground() {
    if (!backgroundPage) return;
    backgroundPage = undefined;
    for (const tile of backgroundLog.querySelectorAll(".chat-attachment")) chatPreviews.unobserve(tile);
    for (const child of backgroundLog.children) releaseLocalizedTree(child);
    backgroundLog.replaceChildren();
  }

  function renderBackgroundRun(row, run, live) {
    const reason = {
      question: "ui.background_question",
      review: "agentActivity.managerReview",
      acceptance: "ui.background_acceptance",
      repair: "agentActivity.acceptanceRepair",
      automation: "agentActivity.boardAutomation",
    }[run.background?.reason] ?? "ui.background_work";
    const status = live ? "ui.in_progress_15929530" : run.outcome?.status === "completed"
      ? "ui.completed_10b5dce8" : run.outcome ? "experts.stage_interrupted" : "ui.background_unknown";
    const heading = element("header");
    heading.append(element("strong", () => t(reason)), element("span", () => t(status)),
      element("time", new Date(run.startedAt).toLocaleString(), "muted"));
    const tasks = new Set(run.background?.tasks);
    for (const item of run.items) {
      for (const change of item.taskChanges ?? []) tasks.add(change.id);
      for (const message of item.messages ?? []) tasks.add(message.id);
    }
    for (const id of tasks) {
      heading.append(button(id, () => showTask(id), "quiet board-chat-task"));
    }
    const activity = row.querySelector(".chat-run") ?? element("div", undefined, "chat-run");
    row.replaceChildren(heading, activity);
    renderActivity(activity, run.items, !live, {
      managerWork: true, liveIds: new Set(live ? run.items.map(item => item.id) : []),
    });
    if (run.outcome?.reason) row.append(element("p", run.outcome.reason, "muted"));
  }

  function openBackground() {
    if (backgroundLog.hidden || !canBrowseHistory() || backgroundPage) return;
    const older = button(() => t("ui.earlier_activity_e8606f75"), () => load(page.cursor), "quiet board-chat-older");
    older.hidden = true;
    const status = element("p", () => t("ui.loading_2ad65fd8"), "muted");
    status.setAttribute("role", "status");
    const retry = button(() => t("ui.retry_loading_d44dbc69"), () => load(page.failed), "quiet");
    retry.hidden = true;
    backgroundLog.append(older, status, retry);
    const page = { rows: new Map(), load, refresh, version: 0 };
    backgroundPage = page;
    const current = () => backgroundPage === page && canBrowseHistory();
    const atEnd = () => backgroundLog.scrollHeight - backgroundLog.scrollTop - backgroundLog.clientHeight < 24;

    async function load(cursor = null) {
      if (page.loading) {
        if (!cursor) page.reload = true;
        return;
      }
      page.loading = older.disabled = retry.disabled = true;
      try {
        const result = await api.boardHistory(project, cursor, "background");
        if (!current()) return;
        if (!result.ok) throw new Error(boardError(result.error));
        const follow = !cursor && atEnd();
        const height = backgroundLog.scrollHeight;
        const { turns, nextCursor } = result.data;
        const overlap = turns.some(run => page.rows.has(run.runId));
        if (cursor || !overlap || !page.olderLoaded) page.cursor = nextCursor;
        if (cursor) page.olderLoaded = true;
        older.hidden = !page.cursor;
        retry.hidden = true;
        for (const run of turns) {
          const saved = page.rows.get(run.runId);
          const live = page.live?.dataset.run === run.runId;
          // onTurnEnded can write the activity before the answer or error is known.
          if (live && !run.outcome) continue;
          if (saved && saved.status === run.outcome?.status && saved.reason === run.outcome?.reason) continue;
          const row = saved?.row ?? (live ? page.live : element("article"));
          if (!row.parentNode) {
            row.dataset.run = run.runId;
            backgroundLog.insertBefore(row, cursor ? page.first ?? page.live ?? null : page.live ?? null);
          }
          renderBackgroundRun(row, run, false);
          page.rows.set(run.runId, { row, status: run.outcome?.status, reason: run.outcome?.reason });
          if (live) page.live = undefined;
        }
        page.first = backgroundLog.querySelector("article");
        bindLocalized(status, "textContent", () => t("ui.no_task_work"));
        status.hidden = Boolean(page.rows.size || page.live);
        if (cursor) backgroundLog.scrollTop += backgroundLog.scrollHeight - height;
        if (follow) backgroundLog.scrollTop = backgroundLog.scrollHeight;
      } catch (error) {
        if (!current()) return;
        page.failed = cursor;
        status.textContent = error.message;
        status.hidden = retry.hidden = false;
      } finally {
        page.loading = older.disabled = retry.disabled = false;
        if (current() && page.reload) {
          page.reload = false;
          void load();
        }
      }
    }

    async function refresh() {
      const version = ++page.version;
      const result = await api.boardHistory(project, null, "background-live").catch(() => null);
      if (!current() || page.version !== version || !result?.ok) return;
      const run = result.data;
      if (!run) {
        if (page.live) void load();
        return;
      }
      const saved = page.rows.get(run.runId);
      if (saved?.status === "completed" || saved?.status === "interrupted") return;
      const follow = atEnd();
      if (page.live?.dataset.run !== run.runId) {
        if (page.live && !page.rows.has(page.live.dataset.run)) page.live.remove();
        page.live = saved?.row ?? element("article");
        if (!saved) {
          page.live.dataset.run = run.runId;
          backgroundLog.append(page.live);
        }
      }
      if (retry.hidden) status.hidden = true;
      renderBackgroundRun(page.live, run, true);
      if (follow) backgroundLog.scrollTop = backgroundLog.scrollHeight;
    }
    void load();
    void refresh();
  }

  function syncViews() {
    workToggle.hidden = !(goalRunning || startingWork || goalLogAvailable ||
      (currentGoal && currentGoal.status !== "complete"));
    if (workToggle.hidden && !workPanel.hidden) showWork(false);
  }
  function showWork(show, background = false) {
    if (show && workToggle.hidden) return;
    if (show === !workPanel.hidden && background === !backgroundLog.hidden) return;
    dialogueViewport.remember();
    workViewport.remember();
    workPanel.hidden = !show;
    backgroundLog.hidden = !background;
    log.hidden = show || background;
    savedQuestion.hidden = log.hidden || !savedQuestion.hasChildNodes();
    dialogueToggle.setAttribute("aria-pressed", String(!log.hidden));
    workToggle.setAttribute("aria-pressed", String(show));
    backgroundToggle.setAttribute("aria-pressed", String(background));
    if (background) {
      openBackground();
      return;
    }
    releaseBackground();
    if (!show) {
      dialogueViewport.restore();
      dialogueViewport.update(updateUnreadMessages);
      showDialoguePosition();
      return;
    }
    dialogueViewport.update(() => unreadDivider.remove());
    workViewport.restore();
    editor.invalidateWork();
    editor.refreshWork();
  }
  editor.invalidateWork = () => {
    void backgroundPage?.load();
    if (workPanel.hidden) {
      const updateHistoryGoal = historyGoalUpdater();
      void api.boardHistory(project, null, "work").then(result => {
        if (!disposed && result.ok) {
          updateHistoryGoal(result.data);
        }
      }).catch(() => {});
      return;
    }
    void loadWork();
  };
  editor.refreshWork = async () => {
    void backgroundPage?.refresh();
    if (disposed || workPanel.hidden || !editor.matches("[data-open], [data-pinned]")) return;
    if (workLivePending) {
      workLiveDirty = true;
      return;
    }
    workLivePending = true;
    try {
      const result = await api.boardHistory(project, null, "live");
      if (disposed || workPanel.hidden || !canBrowseHistory() || !result.ok) return;
      const previousLive = liveWork;
      liveWork = [...(result.data.work ?? []), ...(result.data.chat ?? [])];
      const liveIds = new Set(liveWork.map(item => item.id));
      // A completed run can disappear from live before it reaches the loaded pages.
      for (const item of previousLive) {
        if (!liveIds.has(item.id) && !savedWorkIds.has(item.id)) pendingWork.set(item.id, item);
      }
      for (const id of liveIds) pendingWork.delete(id);
      if (!workLoading) workViewport.update(renderGoalTimeline);
      if (previousLive.length && !liveWork.length) void loadWork();
    } catch {
      // The next activity update will refresh the panel.
    } finally {
      workLivePending = false;
      if (workLiveDirty) {
        workLiveDirty = false;
        void editor.refreshWork();
      }
    }
  };
  const disclosures = new WeakMap();
  log.addEventListener("click", event => {
    const detail = event.target.closest("summary")?.parentElement;
    if (detail?.tagName !== "DETAILS" || reducedMotion.matches) return;
    event.preventDefault();
    const from = detail.getBoundingClientRect().height;
    const previous = disclosures.get(detail);
    previous?.animation.cancel();
    const open = previous ? !previous.open : !detail.open;
    detail.open = open;
    const to = detail.getBoundingClientRect().height;
    detail.open = true;
    const animation = detail.animate([
      { height: from + "px", overflow: "clip" },
      { height: to + "px", overflow: "clip" },
    ], { duration: 180, easing: "cubic-bezier(.2,.75,.25,1)" });
    disclosures.set(detail, { animation, open });
    animation.onfinish = () => {
      detail.open = open;
      disclosures.delete(detail);
    };
  });
  const greeting = element("p", undefined, "muted");
  const olderHistory = button("", () => loadOlderHistory(), "quiet board-chat-older");
  olderHistory.hidden = true;
  const queue = element("div", undefined, "board-chat-queue");
  queue.setAttribute("role", "list");
  log.append(olderHistory, greeting);
  chat.append(bar, goalPanel, savedQuestion, log, workPanel, backgroundLog, queue);
  const input = element("textarea");
  input.name = "request";
  input.rows = 1;
  input.placeholder = " ";
  input.setAttribute("aria-controls", chat.id);
  const prompt = element("span", undefined, "draft-placeholder");
  prompt.setAttribute("aria-hidden", "true");
  const hint = element("p", undefined, "muted draft-hint");
  hint.id = "board-paste-hint";
  input.setAttribute("aria-describedby", hint.id);
  const controls = element("div", undefined, "draft-controls");
  const picker = element("input");
  picker.type = "file";
  picker.multiple = true;
  picker.hidden = true;
  const add = element("button", undefined, "button quiet draft-add chat-add");
  add.type = "button";
  add.append(icon("add"));
  const menu = element("div", undefined, "draft-add-menu");
  menu.popover = "auto";
  add.id = "draft-add";
  add.popoverTargetElement = menu;
  const menuHeading = element("div", undefined, "draft-menu-heading muted");
  const menuActions = element("div", undefined, "draft-menu-actions");
  const taskPicker = element("div", undefined, "draft-task-picker");
  taskPicker.hidden = true;
  const taskSearch = element("input");
  taskSearch.type = "search";
  const taskResults = element("div", undefined, "draft-task-results");
  taskPicker.append(taskSearch, taskResults);
  const menuItem = (glyph, onClick) => {
    const item = button("", onClick, "quiet draft-menu-item");
    item.append(icon(glyph), element("span"));
    return item;
  };
  const pickFiles = menuItem("file", () => {
    menu.hidePopover();
    picker.click();
  });
  function showDraftTasks(query) {
    menuActions.hidden = true;
    taskPicker.hidden = false;
    taskSearch.value = query;
    renderTaskResults();
    taskSearch.focus();
  }
  const pickTasks = menuItem("tasklist", () => showDraftTasks(""));
  const pickGoal = menuItem("target", () => {
    menu.hidePopover();
    setGoalMode(!goalMode);
    input.focus();
  });
  menuActions.append(pickFiles, pickTasks, pickGoal);
  menu.append(menuHeading, menuActions, taskPicker);
  menu.addEventListener("beforetoggle", event => {
    if (event.newState !== "open") return;
    menuActions.hidden = false;
    taskPicker.hidden = true;
  });
  taskSearch.addEventListener("input", renderTaskResults);
  function findDraftTasks(query, limit) {
    query = query.trim().toLocaleLowerCase();
    const number = /^(?:t-)?(\d+)$/.exec(query)?.[1]?.replace(/^0+(?=\d)/, "");
    const tasks = [...(frame.board?.tasks ?? []), ...(frame.board?.archived ?? [])];
    if (number === undefined) return tasks.filter(task => (task.id + " " + task.title).toLocaleLowerCase().includes(query)).slice(0, limit);
    const shortId = task => task.id.slice(2).replace(/^0+(?=\d)/, "");
    const exact = tasks.filter(task => shortId(task) === number);
    const partial = tasks.filter(task => shortId(task) !== number && shortId(task).startsWith(number));
    return [...exact, ...partial].slice(0, limit);
  }
  function renderTaskResults() {
    const matches = findDraftTasks(taskSearch.value, 50);
    taskResults.replaceChildren(...matches.map(task => button(task.id + " · " + task.title, () => {
      menu.hidePopover();
      insertDraftText(task.id);
    }, "quiet draft-menu-item")));
    if (!matches.length) taskResults.append(element("p", () => t("ui.no_tasks_found_3f906b3d"), "draft-menu-heading muted"));
  }
  function insertDraftText(text, range) {
    const { start, end } = range ?? { start: input.selectionStart, end: input.selectionEnd };
    const leading = !range && start > 0 && /\S/.test(input.value[start - 1]) ? " " : "";
    const trailing = end === input.value.length || (!range && /\S/.test(input.value[end])) ? " " : "";
    input.setRangeText(leading + text + trailing, start, end, "end");
    input.focus();
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  const mentions = element("div", undefined, "draft-task-mentions draft-task-results");
  mentions.id = "board-task-mentions";
  mentions.popover = "manual";
  mentions.setAttribute("role", "listbox");
  let mention;
  let dismissedMention;
  let mentionIndex = 0;
  function closeMentions() {
    if (mentions.matches(":popover-open")) mentions.hidePopover();
    input.setAttribute("aria-controls", chat.id);
    input.removeAttribute("aria-activedescendant");
    mention = undefined;
  }
  editor.closeMentions = closeMentions;
  function highlightMention(index) {
    mentionIndex = index;
    for (const [i, option] of [...mentions.children].entries()) option.setAttribute("aria-selected", String(i === index));
    const option = mentions.children[index];
    input.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  }
  function syncMentions(event) {
    if (event?.isComposing || document.activeElement !== input || input.selectionStart !== input.selectionEnd) return closeMentions();
    const caret = input.selectionStart;
    const match = /(?:^|[\s(\[{])(@(?:t-?)?\d*)$/i.exec(input.value.slice(0, caret));
    if (!match) {
      dismissedMention = undefined;
      closeMentions();
      return;
    }
    const start = caret - match[1].length;
    const suffix = /^(?:t-?)?\d*(?![\p{L}\p{N}_-])/iu.exec(input.value.slice(caret));
    if (!suffix) return closeMentions();
    const end = caret + suffix[0].length;
    const key = start + ":" + input.value.slice(start, end);
    if (key === mention?.key) return;
    if (key === dismissedMention) return closeMentions();
    dismissedMention = undefined;
    const tasks = findDraftTasks(input.value.slice(start + 1, end), 8);
    if (!tasks.length) return closeMentions();
    mention = { key, start, end, tasks };
    mentions.replaceChildren(...tasks.map((task, index) => {
      const option = element("div", task.id + " · " + task.title, "draft-menu-item draft-mention-option");
      option.id = mentions.id + "-" + index;
      option.setAttribute("role", "option");
      option.addEventListener("pointerdown", event => event.preventDefault());
      option.addEventListener("click", () => chooseMention(index));
      return option;
    }));
    if (!mentions.matches(":popover-open")) mentions.showPopover();
    input.setAttribute("aria-controls", chat.id + " " + mentions.id);
    highlightMention(0);
  }
  function chooseMention(index) {
    if (!mention) return;
    const { start, end, tasks } = mention;
    closeMentions();
    insertDraftText(tasks[index].id, { start, end });
  }
  const microphone = button("", startDictation, "quiet draft-mic chat-mic");
  microphone.append(icon("mic"));
  const voiceRow = element("div", undefined, "draft-voice-row");
  const waveform = element("canvas", undefined, "draft-voice-wave");
  waveform.setAttribute("aria-hidden", "true");
  const cancelVoice = button("", () => endDictation(dictation, "", true), "quiet draft-voice-cancel");
  cancelVoice.append(icon("close"));
  const stopVoice = button("", () => stopDictation(dictation), "quiet draft-voice-stop");
  stopVoice.append(icon("debug-stop"));
  stopVoice.disabled = true;
  voiceRow.append(cancelVoice, waveform, stopVoice);
  voiceRow.addEventListener("keydown", event => {
    if (event.key === "Escape") endDictation(dictation, "", true);
  });
  voiceRow.hidden = true;
  const voiceStatus = element("p", undefined, "draft-voice-status muted");
  voiceStatus.setAttribute("role", "status");
  voiceStatus.hidden = true;
  function voiceMessage(text) {
    voiceStatus.textContent = text;
    voiceStatus.hidden = !text;
  }
  function releaseMicrophone(recording) {
    clearTimeout(recording.timeout);
    cancelAnimationFrame(recording.animation);
    recording.timeout = undefined;
    recording.animation = undefined;
    recording.stream?.getTracks().forEach(track => track.stop());
    recording.stream = undefined;
    if (recording.audio?.state !== "closed") void recording.audio?.close().catch(() => {});
    recording.audio = undefined;
  }
  function endDictation(recording, text = "", focus = false) {
    if (!recording || dictation !== recording) return;
    dictation = undefined;
    if (recording.windowsSpeech) void api.windowsSpeech("cancel").catch(() => {});
    if (recording.recorder?.state === "recording") recording.recorder.stop();
    releaseMicrophone(recording);
    editor.removeAttribute("data-dictating");
    stopVoice.disabled = true;
    voiceRow.hidden = true;
    voiceMessage(text);
    if (focus && editor.isConnected) input.focus({ preventScroll: true });
  }
  editor.cancelDictation = () => endDictation(dictation);
  function stopDictation(recording) {
    if (recording !== dictation || recording?.recorder?.state !== "recording") return;
    stopVoice.disabled = true;
    if (recording.windowsSpeech) recording.windowsText = api.windowsSpeech("stop").catch(() => undefined);
    if (document.activeElement === stopVoice) cancelVoice.focus({ preventScroll: true });
    recording.recorder.stop();
    releaseMicrophone(recording);
    voiceMessage(t("ui.transcribing_b8676524"));
  }
  function drawWaveform(recording, analyser) {
    const context = waveform.getContext("2d");
    const levels = new Uint8Array(analyser.fftSize);
    const history = [];
    let lastSample = -Infinity;
    const draw = now => {
      const width = waveform.clientWidth;
      const height = waveform.clientHeight;
      const scale = devicePixelRatio;
      if (waveform.width !== Math.round(width * scale) || waveform.height !== Math.round(height * scale)) {
        waveform.width = Math.round(width * scale);
        waveform.height = Math.round(height * scale);
      }
      const bars = Math.floor(width / 5);
      if (now - lastSample >= 35) {
        analyser.getByteTimeDomainData(levels);
        const rms = Math.sqrt(levels.reduce((sum, level) => sum + ((level - 128) / 128) ** 2, 0) / levels.length);
        history.push(rms);
        lastSample = now;
      }
      if (history.length > bars) history.splice(0, history.length - bars);
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      context.fillStyle = getComputedStyle(waveform).color;
      for (let index = 0; index < bars; index++) {
        const level = history[history.length - bars + index] ?? 0;
        const size = Math.min(height, 2 + level * height * 5);
        context.fillRect(index * 5, (height - size) / 2, 2, size);
      }
      recording.animation = requestAnimationFrame(draw);
    };
    recording.animation = requestAnimationFrame(draw);
  }
  async function finishDictation(recording, chunks) {
    if (recording !== dictation) return;
    if (recording.windowsSpeech && !recording.windowsText) {
      recording.windowsText = api.windowsSpeech("stop").catch(() => undefined);
    }
    releaseMicrophone(recording);
    stopVoice.disabled = true;
    voiceMessage(t("ui.transcribing_b8676524"));
    const noSpeech = t("ui.no_speech_detected_42e47e09");
    const failed = t("ui.could_not_transcribe_the_recording_140782e0");
    try {
      const nativeText = await recording.windowsText;
      if (recording !== dictation) return;
      if (nativeText) {
        endDictation(recording, "", true);
        insertDraftText(nativeText);
        return;
      }
      if (!chunks.length) return endDictation(recording, noSpeech, true);
      const decoder = new OfflineAudioContext(1, 1, 16_000);
      const audio = await decoder.decodeAudioData(await new Blob(chunks, { type: recording.recorder.mimeType }).arrayBuffer());
      if (recording !== dictation) return;
      const mix = new OfflineAudioContext(1, audio.length, 16_000);
      const source = mix.createBufferSource();
      source.buffer = audio;
      source.connect(mix.destination);
      source.start();
      const samples = (await mix.startRendering()).getChannelData(0);
      if (recording !== dictation) return;
      if (!samples.some(sample => Math.abs(sample) > .004)) return endDictation(recording, noSpeech, true);
      const result = await api.transcribeVoice(samples, recording.language);
      if (recording !== dictation) return;
      if (!result.ok) return endDictation(recording, boardError(result.error), true);
      endDictation(recording, result.data ? "" : noSpeech, true);
      if (result.data) insertDraftText(result.data);
    } catch {
      endDictation(recording, failed, true);
    }
  }
  async function startDictation(deadline) {
    if (dictation) return;
    if (!["en", "ru"].includes(localization.locale)) { message(t("speech.unsupported")); return; }
    const recording = { language: localization.locale };
    dictation = recording;
    closeMentions();
    voiceRow.hidden = false;
    stopVoice.disabled = true;
    editor.setAttribute("data-dictating", "");
    cancelVoice.focus({ preventScroll: true });
    voiceMessage(t("ui.opening_microphone_fc24ba14"));
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      if (dictation !== recording) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        return;
      }
      recording.stream = stream;
      if (typeof deadline === "number" && Date.now() >= deadline) {
        endDictation(recording, t("ui.could_not_access_the_microphone_check_your_devic_60f388b4"));
        return;
      }
      const recorder = recording.recorder = new MediaRecorder(stream);
      const audio = recording.audio = new AudioContext();
      void audio.resume().catch(() => {});
      const analyser = audio.createAnalyser();
      audio.createMediaStreamSource(stream).connect(analyser);
      const chunks = [];
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onstop = () => { void finishDictation(recording, chunks); };
      recorder.onerror = () => endDictation(recording,
        t("ui.microphone_recording_failed_75d7cfdd"), true);
      recorder.start();
      if (api.isWindows && api.windowsSpeech) {
        recording.windowsSpeech = true;
        void api.windowsSpeech("start", recording.language).catch(() => {});
      }
      stopVoice.disabled = false;
      stopVoice.focus({ preventScroll: true });
      voiceMessage(t("ui.recording_c802bab3"));
      drawWaveform(recording, analyser);
      recording.timeout = setTimeout(() => stopDictation(recording), 120_000);
      return recording;
    } catch {
      endDictation(recording, t("ui.could_not_access_the_microphone_check_your_devic_60f388b4"), true);
    }
  }
  const goalChip = button("", () => {
    setGoalMode(false);
    input.focus();
  }, "quiet draft-goal-chip");
  const goalLabel = element("span");
  goalChip.append(icon("target"), goalLabel, icon("close"));
  const send = element("button", undefined, "button primary draft-send chat-send");
  send.type = "button";
  send.addEventListener("click", () => {
    if (hasDraft()) {
      editor.requestSubmit();
      return;
    }
    if (active && canStop && !stopping) void stopReply();
  });
  async function stopReply() {
    const request = active;
    stopping = true;
    syncAction();
    try {
      const result = await api.stopOrchestrator();
      if (!result.ok) throw new Error(boardError(result.error));
    } catch (error) {
      if (active !== request) return;
      stopping = false;
      syncAction();
      message(error.message);
    }
  }
  controls.append(microphone, send);
  const attachments = element("ul", undefined, "draft-attachments board-attachments");
  attachments.hidden = true;
  const progress = element("p", undefined, "draft-progress muted");
  progress.hidden = true;
  progress.setAttribute("role", "status");
  const syncPrompt = () => {
    const status = !editor.matches("[data-open], [data-pinned]") && (active?.thinking.textContent || (managerWork &&
      (managerWork.lane === "maintenance" ? t("ui.checking_worktree_cleanup_1f82f9a8") : runningLabel(managerWork.item).status)));
    const text = status || t(goalMode ? "ui.describe_the_goal_79e3a385" : "ui.write_to_the_project_manager_49756120");
    if (prompt.textContent !== text) prompt.textContent = text;
    input.setAttribute("aria-label", t(goalMode ? "ui.describe_the_goal_79e3a385" : "ui.message_the_project_manager_247ec40b"));
  };
  editor.syncPrompt = syncPrompt;
  const hasDraft = () => Boolean(input.value.trim() || quotes.length || (!goalMode && files.length));
  function setGoalMode(value) {
    goalMode = value;
    goalChip.hidden = !value;
    pickGoal.setAttribute("aria-pressed", String(value));
    syncPrompt();
    syncAction();
  }
  const syncAction = () => {
    const stop = Boolean(active) && !hasDraft();
    syncChatActionIcon(send, stop);
    send.disabled = stop ? !canStop || stopping : goalMode && !hasDraft();
    controlLabelForIcon(send, () => stop ? (waitingForChat ? t("ui.cancel_sending_480e1dd5") :
      t("ui.stop_reply_fc199c8c")) : t("ui.send_request_b9ccf5ac"));
  };
  editor.localize = () => {
    syncPrompt();
    updatePin();
    bindLocalized(dialogueToggle, "textContent", () => t("ui.dialogue_e154ab04"));
    bindLocalized(unreadDivider, "textContent", () => t("ui.new_messages_bb42ec76"));
    bindLocalized(workToggle, "textContent", () => t("ui.goal_activity"));
    work.setAttribute("aria-label", workToggle.textContent);
    bindLocalized(workOlder, "textContent", workOlderLabel);
    bindLocalized(goalText, "aria-label", () => t("ui.goal_objective_c057a817"), true);
    bindLocalized(saveGoal, "textContent", () => t("ui.save_changes_c6c74561"));
    bindLocalized(pauseGoal, "textContent", () => t("ui.pause_2541bca6"));
    bindLocalized(resumeGoal, "textContent", () => t("ui.resume_b9681b5e"));
    bindLocalized(clearDialogueGoal, "textContent", () => t("ui.clear_independent_goal"));
    bindLocalized(clearGoal, "textContent", () => t("ui.clear_goal_a38efd6d"));
    syncGoal();
    bindLocalized(chat, "aria-label", () => t("ui.project_manager_chat_a425db31"), true);
    bindLocalized(resize, "aria-label", () => t("ui.chat_height_145da15f"), true);
    bindLocalized(greeting, "textContent", () => t("ui.ask_about_the_project_or_discuss_what_needs_to_c_b07dfce4"));
    bindLocalized(queue, "aria-label", () => t("ui.message_queue_e8b641b1"), true);
    bindLocalized(olderHistory, "textContent", () => t("ui.load_older_messages_72d1e9d5"));
    bindLocalized(hint, "textContent", () => t("ui.paste_or_attach_files_88444059") + (api.isMac ? " (⌘V)." : " (Ctrl+V)."));
    controlLabelForIcon(add, () => t("ui.add_to_message_974fafaa"));
    controlLabelForIcon(microphone, () => t("ui.voice_input_a05b7480"));
    controlLabelForIcon(cancelVoice, () => t("ui.cancel_recording_4dcdab42"));
    controlLabelForIcon(stopVoice, () => t("ui.stop_and_transcribe_0b723821"));
    bindLocalized(menuHeading, "textContent", () => t("ui.add_1e41c69d"));
    bindLocalized(pickFiles.lastElementChild, "textContent", () => t("ui.files_8f8e0a0c"));
    bindLocalized(pickTasks.lastElementChild, "textContent", () => t("ui.tasks_ee4354d6"));
    bindLocalized(pickGoal.lastElementChild, "textContent", () => goalLabel.textContent = t("ui.goal_mode_a3ba3229"));
    controlLabelForIcon(goalChip, () => t("ui.exit_goal_mode_199fc93b"));
    bindLocalized(taskSearch, "placeholder", () => t("ui.find_a_task_b0398552"));
    taskSearch.setAttribute("aria-label", taskSearch.placeholder);
    bindLocalized(mentions, "aria-label", () => t("ui.task_suggestions_3d8854b7"), true);
    syncAction();
    bindLocalized(attachments, "aria-label", () => t("ui.attachments_3b2db3b4"), true);
  };
  editor.localize();
  setGoalMode(false);
  const field = element("div", undefined, "board-draft-field");
  const quoteDraft = chatQuoteDraft({
    panel: editor,
    input,
    logs: [log, work],
    quotes,
    locked: () => savingQueuedMessage,
    changed: syncAction,
    focusComposer: () => {
      openChat();
      showWork(false);
      input.focus();
    },
  });
  editor.closeQuoteEditor = quoteDraft.close;
  let question;
  let questionDialog;
  let shownQuestionId;
  const openQuestion = () => {
    if (question && !questionDialog?.open) questionDialog = managerQuestionDialog(question, answer);
  };
  const answer = button("", openQuestion, "quiet manager-question-trigger");
  editor.controlDraft = async (action, ...args) => {
    const [value] = args;
    const needsValue = ["text", "tasks", "task", "goal", "files"].includes(action);
    if (args.length !== (needsValue ? 1 : 0)) {
      throw new Error("Invalid draft arguments.");
    }
    if (disposed || project !== frame.project) {
      throw new Error("Draft changed.");
    }
    if ((needsValue || action === "start") && (savingQueuedMessage || dictation || updateDialog.open)) {
      throw new Error("Draft busy.");
    }
    switch (action) {
      case "state":
        break;
      case "text":
        if (typeof value !== "string") {
          throw new Error("Supply draft text.");
        }
        input.value = value;
        input.focus();
        input.dispatchEvent(new Event("input", { bubbles: true }));
        break;
      case "tasks":
        if (typeof value !== "string") {
          throw new Error("Supply a task query.");
        }
        await openDesktopPanel("draft-add");
        showDraftTasks(value);
        break;
      case "task": {
        const task = frame.board.tasks.find(item => item.id === value)
          ?? frame.board.archived.find(item => item.id === value);
        if (!task) {
          throw new Error("Unknown draft task.");
        }
        if (menu.matches(":popover-open")) {
          menu.hidePopover();
        }
        const range = mention;
        closeMentions();
        insertDraftText(task.id, range);
        break;
      }
      case "goal":
        if (typeof value !== "boolean") {
          throw new Error("Supply a boolean goal mode.");
        }
        if (menu.matches(":popover-open")) {
          menu.hidePopover();
        }
        setGoalMode(value);
        input.focus();
        break;
      case "files": {
        if (!Array.isArray(value) || value.some(file => typeof file?.name !== "string" ||
            !file.name.trim() || typeof file.type !== "string" || file.link !== undefined ||
            !(file.bytes instanceof ArrayBuffer) || file.bytes.byteLength > 64 * 1024 * 1024)) {
          throw new Error("Invalid draft attachment.");
        }
        const next = value.map(file => new File([file.bytes], file.name, { type: file.type }));
        for (const file of files.splice(0)) {
          releasePreview(file);
        }
        attachments.replaceChildren();
        addFiles(next);
        break;
      }
      case "start": {
        // Do not start capturing after the 30-second controlView request expires.
        const recording = await startDictation(Date.now() + 25_000);
        if (!recording || recording !== dictation) {
          throw new Error(voiceStatus.textContent || "Microphone unavailable.");
        }
        break;
      }
      case "stop":
        if (dictation?.recorder?.state !== "recording") {
          throw new Error("No active recording.");
        }
        stopDictation(dictation);
        break;
      case "cancel":
        endDictation(dictation, "", true);
        break;
      default:
        throw new Error("Unknown draft action.");
    }
    let voice = "idle";
    if (dictation) {
      voice = "opening";
      if (dictation.recorder) {
        voice = dictation.recorder.state === "recording" ? "recording" : "transcribing";
      }
    }
    return {
      text: input.value,
      goal: goalMode,
      files: files.map(file => file.name),
      voice,
      status: voiceStatus.textContent,
    };
  };
  editor.configureChat = (values = {}) => {
    if (!values || typeof values !== "object" || Array.isArray(values) ||
        Object.keys(values).some(key => !["pinned", "height", "open", "quotes"].includes(key)) ||
        ("pinned" in values && typeof values.pinned !== "boolean") ||
        ("open" in values && typeof values.open !== "boolean") ||
        ("height" in values && (!Number.isSafeInteger(values.height) || values.height < 1)) ||
        ("quotes" in values && (savingQueuedMessage || !Array.isArray(values.quotes) ||
          values.quotes.some(item => typeof item?.source !== "string" || !item.source.trim() ||
            typeof item.comment !== "string")))) {
      throw new Error("Invalid chat preferences or busy draft.");
    }
    if ("pinned" in values) setPinned(values.pinned);
    if ("height" in values) {
      resizeChat(values.height);
      persist();
    }
    if ("quotes" in values) {
      quoteDraft.close();
      quotes.length = 0;
      for (const { source, comment } of values.quotes) quotes.push({ source, comment });
      quoteDraft.render();
      syncAction();
    }
    if (values.open) openChat();
    else if (values.open === false) editor.closeChat();
    return { pinned, height, open: editor.hasAttribute("data-open"), quotes };
  };
  editor.showWork = showWork;
  editor.closeQuestion = () => { if (questionDialog?.open) questionDialog.close(); };
  editor.updateQuestion = next => {
    if (question?.id !== next?.id) editor.closeQuestion();
    question = next;
    answer.hidden = !next;
    bindLocalized(answer, "textContent", () => next?.approval ? t("ui.review_access_request_f6325f6e") :
      t("ui.answer_the_manager_be5b6afe"));
    if (next && shownQuestionId !== next.id && editor.isConnected) {
      shownQuestionId = next.id;
      openQuestion();
    }
  };
  editor.updateQuestion(undefined);
  editor.openNotificationQuestion = (activeQuestion, text) => {
    openChat();
    showWork(false);
    releaseLocalizedTree(savedQuestion);
    savedQuestion.replaceChildren();
    savedQuestion.hidden = true;
    if (activeQuestion) {
      if (question?.id === activeQuestion.id && questionDialog?.open) return;
      editor.closeQuestion();
      questionDialog = managerQuestionDialog(activeQuestion, answer);
    } else if (text) {
      editor.closeQuestion();
      savedQuestion.append(element("span", () => t("notifications.boardQuestion"), "chat-author"), chatText(text, {}));
      savedQuestion.hidden = false;
      savedQuestion.focus();
    }
  };
  const inputArea = element("div", undefined, "draft-input");
  inputArea.append(input, prompt);
  field.append(quoteDraft.root, add, inputArea, controls, voiceRow, menu, mentions, picker, hint, goalChip, attachments, voiceStatus, progress);
  field.append(answer);
  editor.append(chat, field);
  function draftImages() {
    return files.filter(file => pendingPreviews.has(file)).map(file => ({
      name: file.name,
      url: pendingPreviews.get(file),
      blob: file,
    }));
  }
  function queuedImages(job) {
    return job.messageFiles.filter(file => file.url);
  }
  editor.previewImage = async (source, index, id) => {
    if (!Number.isSafeInteger(index) || index < 0 ||
        (source !== "draft" && source !== "queue") ||
        (source === "queue" && (typeof id !== "string" || !id.trim()))) {
      throw new Error("Supply an image source, zero-based index and queue ID for queued images.");
    }
    const gallery = () => {
      if (disposed || frame.project !== project || updateDialog.open) {
        throw new Error("Image preview unavailable.");
      }
      if (source === "draft") {
        return draftImages();
      }
      const job = queued.find(item => item.id === id);
      return job && !job.retryAt ? queuedImages(job) : [];
    };
    const image = gallery()[index];
    if (!image) {
      throw new Error("Image unavailable.");
    }
    const bytes = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(image.blob);
    });
    const images = gallery();
    if (images[index]?.url !== image.url) {
      throw new Error("Image changed.");
    }
    document.querySelector("dialog.image-preview[open]")?.close();
    previewImages(images, images[index]);
    return { name: image.name, type: image.blob.type, bytes, index, count: images.length };
  };
  const previewImages = (images, file) => openImagePreview(undefined, images, images.indexOf(file), file.url, {
    preview: image => image.url,
    save: image => {
      const link = element("a");
      link.href = image.url;
      link.download = image.name;
      link.click();
      return { ok: true };
    },
  });
  const chatMessage = (actor, text, files = [], animate = false, insert = true, clientId, at) => {
    greeting.hidden = true;
    const entry = element("div", undefined, "chat-entry");
    entry.dataset.actor = actor;
    if (actor === "user") entry.dataset.chatAnchor = "user:" + (clientId ?? JSON.stringify([text, files.map(file => file.name)]));
    if (actor === "agent") entry.classList.add("board-manager-message");
    entry.toggleAttribute("data-enter", animate);
    if (files.length) {
      const tiles = element("div", undefined, "chat-attachments");
      const images = files.filter(file => file.url);
      for (const file of files) {
        const tile = file.url ? button("", () => previewImages(images, file), "quiet chat-attachment") :
          file.link ? button("", async () => {
            const result = await api.openFileLink(file.link);
            if (!result.ok) message(boardError(result.error));
          }, "quiet chat-attachment") : element("span", undefined, "chat-attachment");
        if (file.link) tile.title = file.link.path;
        if (file.url) {
          controlLabelForIcon(tile, () => t("ui.view_7aa05de3") + file.name);
          const img = element("img");
          img.alt = file.name;
          img.loading = "lazy";
          img.src = file.url;
          tile.append(img);
        } else tile.append(icon("attachment"), element("span", file.name + (file.size !== undefined ? " / " + file.size + " B" : "")));
        tiles.append(tile);
      }
      entry.append(tiles);
    }
    if (text) {
      const message = actor === "agent" ? chatText(text, { agent: true }) : element("p", text, "chat-text");
      if (actor !== "agent") showHexColors(message, true);
      entry.append(message);
      if (actor === "user") messageWidths.observe(message);
    }
    appendChatTime(entry, at);
    if (insert) log.append(entry);
    return entry;
  };
  const questionWarning = element("p", undefined, "draft-progress muted");
  questionWarning.hidden = true;
  questionWarning.setAttribute("role", "status");
  progress.before(questionWarning);
  editor.questionTimeouts = ids => {
    questionWarning.textContent = ids.map(id => t("ui.manager_question_timeout", { id })).join("\n");
    questionWarning.hidden = !ids.length;
  };
  const checks = element("div", undefined, "draft-progress integration-checks");
  checks.hidden = true;
  checks.setAttribute("role", "status");
  progress.before(checks);
  editor.integrationCheck = (id, check) => {
    const previous = Array.from(checks.children).find(item => item.dataset.task === id);
    previous?.remove();
    if (check) {
      const { command, platform, outcome, exitCode } = check;
      const reason = () => {
        if (outcome === "timeout") {
          return t("checks.timeout");
        }
        if (outcome === "start-error") {
          return t("checks.startError");
        }
        if (outcome === "failed" && exitCode !== null) {
          return t("checks.failed", { code: exitCode });
        }
        return t("checks.interrupted");
      };
      const details = element("details");
      details.dataset.task = id;
      const shortCommand = command.length > 80 ? command.slice(0, 79) + "…" : command;
      details.append(element("summary", () => [
        id, t("checks.acceptanceStopped"), t("checks.merge"), shortCommand, platform, reason(), t("checks.log"),
      ].join(" · ")));
      details.addEventListener("toggle", () => {
        if (details.open && !details.querySelector("pre")) {
          showCheckLog(details, project, id, { runId: check.runId }, check);
        }
      });
      checks.prepend(details);
    }
    checks.hidden = !checks.childElementCount;
  };
  let reviewErrorTask;
  let snapshotWarning = false;
  const message = text => {
    snapshotWarning = false;
    reviewErrorTask = undefined;
    progress.textContent = text;
    progress.hidden = !text;
  };
  const isReassessmentNotice = (error, code) => code === "EXPERT_PLAN_STALE" ||
    /(?:^|[\n:·]\s*)(?:EXPERT_PLAN_STALE\s*[:·]?\s*)?Reassess the expert plan against the current requirements before continuing\.$/.test(error ?? "");
  const isBusyNotice = error => {
    const reason = error?.split("\n").at(-1);
    return reason === "Another command is working on this board. Retry shortly." ||
      reason === t("errors.120460e73731f664");
  };
  editor.clearTransientReviewNotice = () => {
    const text = progress.textContent;
    if (isReassessmentNotice(text) ||
        (text.startsWith(t("ui.automatic_review_was_interrupted_2fded29c") + "\n") && isBusyNotice(text))) {
      message("");
    }
  };
  editor.reviewError = (error, id, code) => {
    if (code === "CLI_SNAPSHOT_RESTORED") {
      if (snapshotWarning) {
        message("");
      }
      return;
    }
    if (code === "BOARD_BUSY" || (!code && isBusyNotice(error)) || isReassessmentNotice(error, code)) {
      editor.clearTransientReviewNotice();
      return;
    }
    if (error) {
      const snapshot = "Cannot verify the running CLI version. ";
      if (error.includes(snapshot)) {
        message(t("ui.cli_snapshot_failed") + "\n" + error.replace(snapshot, ""));
        snapshotWarning = true;
      } else {
        message(t("ui.automatic_review_was_interrupted_2fded29c") + "\n" + error);
      }
      reviewErrorTask = id;
    } else if (id && id === reviewErrorTask) message("");
  };
  const busy = value => {
    syncPrompt();
    editor.setAttribute("aria-busy", String(value));
    waitingForChat = false;
    canStop = stopping = false;
    syncAction();
  };
  editor.enableStop = () => {
    if (!active) return;
    canStop = true;
    syncAction();
  };
  const thinkingLabel = () => t("ui.thinking_14a886f3");
  const waitingLabel = () => t("ui.waiting_for_the_codex_chat_to_become_available_ddb2e85f");
  const showActivityStatus = (text, command = false) => {
    const label = active.thinking.firstElementChild;
    if (label.textContent === text && Boolean(label.querySelector(".codicon-terminal")) === command) return;
    label.replaceChildren(element("span", text, "chat-thinking-text"));
    if (command) label.prepend(icon("terminal"));
    syncPrompt();
    if (!reducedMotion.matches) {
      active.statusAnimation?.cancel();
      active.statusAnimation = label.animate([{ opacity: .35, transform: "translateY(2px)" }, { opacity: 1, transform: "translateY(0)" }], {
        duration: 180, easing: "ease-out",
      });
    }
  };
  editor.setWaiting = waiting => {
    if (!active) return;
    waitingForChat = waiting;
    showActivityStatus(waiting ? waitingLabel() : thinkingLabel());
    canStop = waiting;
    syncAction();
  };
  const seenMessages = new Set();
  const rememberMessages = (container, messages = seenMessages) => {
    for (const entry of container.querySelectorAll("[data-coordination-key]")) {
      messages.add(entry.dataset.coordinationKey);
    }
  };
  const streamedText = new WeakMap();
  const fadeDuration = 240;
  const fadeStreamedText = (block, previous, now) => {
    const text = block.textContent.trimEnd();
    const oldText = previous?.text ?? "";
    let shared = 0;
    while (shared < oldText.length && text[shared] === oldText[shared]) shared++;
    const ranges = (previous?.ranges ?? []).filter(range => range.end <= shared && now - range.startTime < fadeDuration);
    // Markdown can reformat earlier characters when a closing delimiter arrives.
    const start = Math.max(shared, Math.min(oldText.length, text.length));
    if (start < text.length) ranges.push({ start, end: text.length, startTime: now });
    streamedText.set(block, { text, ranges });
    if (!ranges.length || reducedMotion.matches) return;

    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    let offset = 0;
    let index = 0;
    for (const node of nodes) {
      if (!node.length) continue;
      const end = offset + node.length;
      let tail = node;
      while (index < ranges.length && ranges[index].start < end) {
        const range = ranges[index];
        const left = Math.max(offset, range.start);
        const right = Math.min(end, range.end);
        if (left > offset) tail = tail.splitText(left - offset);
        const span = element("span", undefined, "chat-stream-fragment");
        span.style.animationDelay = (range.startTime - now) + "ms";
        const rest = right < end ? tail.splitText(right - left) : null;
        tail.before(span);
        span.append(tail);
        offset = right;
        tail = rest;
        if (right === range.end) index++;
        if (!tail) break;
      }
      offset = end;
    }
  };
  const renderActivity = (container, items, completed, context = { dialogue: true, seenMessages }) => {
    const messages = new Map();
    for (const child of container.querySelectorAll("[data-item]")) {
      const block = child.matches(".chat-text") ? child : child.matches(".chat-run-final, .board-manager-message") ? child.firstElementChild : undefined;
      const state = block && streamedText.get(block);
      if (state) messages.set(activityRowKey(child.dataset.item), state);
    }
    const previous = new Map([...container.querySelectorAll("[data-item]")].map(child =>
      [activityRowKey(child.dataset.item), child.getAnimations().find(animation => animation.animationName === "board-chat-enter")?.currentTime]));
    renderRunActivity(container, items, completed, undefined, undefined, {
      ...context, userMessage: ({ text, files, at }, id) => chatMessage("user", text, files, false, false, context.managerWork ? id : undefined, at),
    });
    if (completed && context.dialogue) rememberMessages(container);
    const now = performance.now();
    for (const child of container.querySelectorAll("[data-item]")) {
      const key = activityRowKey(child.dataset.item);
      if (child.matches(".chat-text, .chat-run-final, .board-manager-message")) {
        const block = child.matches(".chat-text") ? child : child.firstElementChild;
        if (messages.has(key)) fadeStreamedText(block, messages.get(key), now);
        else streamedText.set(block, { text: block.textContent.trimEnd(), ranges: [] });
      }
      if (child.parentElement.closest("[data-enter]")) continue;
      const elapsed = previous.get(key);
      if (previous.has(key) && !(elapsed >= 0 && elapsed < 220)) continue;
      child.setAttribute("data-enter", "");
      const animation = child.getAnimations()[0];
      if (animation && elapsed != null) animation.currentTime = elapsed;
    }
  };
  let loadingHistory;
  let historyLoaded = false;
  let hasDialogueHistory = false;
  let historyInvalidated = false;
  let reloadAfterHistory = false;
  let loadingOlder = false;
  let historyGeneration = 0;
  let recentCursor;
  let olderCursor;
  let lastScrollTop = 0;
  const olderNodes = [];
  const olderPages = [];
  const historyMarkup = new WeakMap();
  const historyRuns = new WeakMap();
  const historyRunHeights = new WeakMap();
  let savedLogWidth;
  let recentTurns;
  let recentDelivered;
  let recentNodes = [];
  let historyUnmounted = false;
  const previewUrls = [];
  const pendingPreviews = new Map();
  const previewSource = file => !file.link && file.size > 0 && file.size <= 64 * 1024 * 1024 &&
    (/^(?:image\/(?:png|jpeg|webp|gif))$/.test(file.type) || isImageAttachment(file));
  const releasePreview = file => {
    const url = pendingPreviews.get(file);
    if (url) URL.revokeObjectURL(url);
    pendingPreviews.delete(file);
  };
  const releaseMessagePreviews = messageFiles => {
    for (const { url } of messageFiles) {
      const index = previewUrls.indexOf(url);
      if (index === -1) continue;
      URL.revokeObjectURL(url);
      previewUrls.splice(index, 1);
    }
  };
  editor.dispose = () => {
    disposed = true;
    quoteDraft.close();
    clearTimeout(readRetry);
    clearTimeout(queueRetry);
    clearTimeout(recoveryTimer);
    clearTimeout(workQueueRetry);
    clearTimeout(workStatusTimer);
    cancelAnimationFrame(readFrame);
    readObserver.disconnect();
    messageWidths.disconnect();
    dialogueViewport.dispose();
    workViewport.dispose();
    releaseBackground();
    editor.closeQuestion();
    editor.cancelDictation();
    queued.length = 0;
    for (const url of previewUrls.splice(0)) URL.revokeObjectURL(url);
    for (const file of pendingPreviews.keys()) releasePreview(file);
  };
  function deferHistoryRunLayout(node, height) {
    node.style.contentVisibility = "auto";
    // Chromium retains the measured size after it lays out the reply near the viewport.
    node.style.containIntrinsicBlockSize = `auto ${height ?? 480}px`;
  }

  function deferMountedHistoryLayout(nodes) {
    // An older page is inserted above the current anchor. Keep its measured size.
    const measured = [];
    for (const node of nodes) {
      const turn = historyRuns.get(node);
      if (!turn || turn.recovery) continue;
      const height = node.getBoundingClientRect().height;
      if (height) measured.push({ node, height });
    }
    for (const { node, height } of measured) deferHistoryRunLayout(node, height);
  }

  function completedDialogueItems(items) {
    // Stop showing activity without inventing a successful tool or image result.
    return items.map(item => item.status === "inProgress" && item.type !== "agentMessage"
      ? { ...item, status: undefined } : item);
  }

  function* renderHistoryTurns(turns, page, delivered, messages, reuseHeights, deferLayout = false) {
    const liveIds = new Set(active?.items?.map(item => item.id));
    let markdownCache = historyMarkup.get(turns);
    if (!markdownCache) {
      // Save the formatted markup for remounts without holding on to rendered nodes.
      markdownCache = new Map();
      historyMarkup.set(turns, markdownCache);
    }
    for (const turn of turns) {
      const finished = turn.outcome?.status === "completed";
      for (const { text, files, clientId, at } of turn.messages) {
        if (!finished && clientId && (active?.id === clientId || liveIds.has(clientId))) continue;
        page.append(chatMessage("user", text, files, false, false, clientId, at));
        if (clientId) delivered.add(clientId);
      }
      const container = element("div", undefined, "chat-run");
      const items = finished ? completedDialogueItems(turn.items) : turn.items.filter(item => !liveIds.has(item.id));
      renderRunActivity(container, items, true, turn.durationMs, undefined,
        { dialogue: true, seenMessages: messages, markdownCache, managerIncomplete: Boolean(turn.recovery) });
      const recovering = turn.outcome?.status === "recovering" &&
        (active || managerBusy || queued.some(job => job.recovery === turn.recovery && job.retryAt));
      if (recovering && turn.outcome?.reason) {
        const status = element("div", undefined, "manager-recovery");
        status.append(element("span", turn.outcome.reason));
        container.append(status);
        container.hidden = false;
      }
      if (turn.recovery && !recovering && !(turn.outcome?.status === "running" && (active || managerBusy))) {
        const status = element("div", undefined, "manager-recovery");
        status.append(element("span", turn.outcome?.reason || (() => t("ui.manager_recovery_unknown"))));
        const recover = button(() => t("ui.manager_recovery_action"), async () => {
          recover.disabled = true;
          try {
            await queueStorage("recover", undefined, turn.recovery);
            await editor.refreshQueue();
          } catch (error) {
            if (!disposed) message(error.message);
          } finally {
            if (!disposed) recover.disabled = false;
          }
        }, "quiet");
        status.append(recover);
        container.append(status);
        container.hidden = false;
      }
      rememberMessages(container, messages);
      if (!container.hidden) {
        historyRuns.set(container, turn);
        const height = reuseHeights ? historyRunHeights.get(turn) : undefined;
        if (height || (deferLayout && !turn.recovery)) {
          deferHistoryRunLayout(container, height);
        }
        page.append(container);
      }
      yield;
    }
  }

  function renderHistoryPage(turns, reuseHeights = false) {
    const page = document.createDocumentFragment();
    const delivered = new Set();
    for (const _ of renderHistoryTurns(turns, page, delivered, seenMessages, reuseHeights)) {
      // Remounts restore the saved reading anchor in the current frame.
    }
    return { page, delivered };
  }

  async function prepareRecentHistory(turns, canInstall) {
    const locale = localization.locale;
    const page = document.createDocumentFragment();
    const delivered = new Set();
    const messages = new Set();
    let deadline = performance.now() + 8;
    for (const _ of renderHistoryTurns(turns, page, delivered, messages, false, true)) {
      if (performance.now() >= deadline) {
        await scheduler.yield();
        if (!canInstall() || active || locale !== localization.locale) {
          for (const tile of page.querySelectorAll(".chat-attachment")) chatPreviews.unobserve(tile);
          return;
        }
        deadline = performance.now() + 8;
      }
    }
    return { page, delivered };
  }
  const atEndOfHistory = dialogueViewport.atEnd;
  const canBrowseHistory = () => editor.isConnected && editor.matches("[data-open], [data-pinned]");
  function updateOlderHistory() {
    olderHistory.hidden = !olderCursor;
    olderHistory.disabled = loadingOlder;
  }
  function forgetOlderHistory() {
    historyGeneration++;
    for (const node of olderNodes.splice(0)) node.remove();
    olderPages.length = 0;
    olderCursor = recentCursor;
    seenMessages.clear();
    rememberMessages(log);
    updateOlderHistory();
  }
  async function loadOlderHistory(allowWhileOpening = false) {
    if (disposed || !olderCursor || (loadingHistory && !allowWhileOpening) || loadingOlder || !canBrowseHistory()) return;
    const cursor = olderCursor;
    const generation = historyGeneration;
    loadingOlder = true;
    updateOlderHistory();
    try {
      const result = await api.boardHistory(project, cursor);
      if (disposed || generation !== historyGeneration || !canBrowseHistory()) return;
      if (!result.ok) throw new Error(boardError(result.error));
      const nodes = [];
      dialogueViewport.update(() => {
        const { page } = renderHistoryPage(result.data.turns);
        nodes.push(...page.children);
        olderPages.push(result.data.turns);
        olderNodes.push(...nodes);
        greeting.after(page);
        updateUnreadMessages();
        olderCursor = result.data.nextCursor === cursor ? null : result.data.nextCursor;
        updateOlderHistory();
        greeting.hidden = log.childElementCount > 2;
      });
      deferMountedHistoryLayout(nodes);
      lastScrollTop = log.scrollTop;
    } catch (error) {
      if (!disposed && generation === historyGeneration) message(error.message);
    } finally {
      loadingOlder = false;
      updateOlderHistory();
    }
  }
  async function refreshGoalAvailability() {
    const revision = ++goalAvailabilityRevision;
    try {
      const result = await api.boardHistory(project, null, "goal-availability");
      if (!disposed && revision === goalAvailabilityRevision && result.ok && typeof result.data === "boolean") {
        goalLogAvailable = result.data;
        syncViews();
        syncPrompt();
      }
    } catch {
      // A failed availability check leaves the last known state in place.
    }
  }

  const loadHistory = () => {
    if (!historyLoaded && !loadingHistory) {
      const updateHistoryGoal = historyGoalUpdater();
      loadingHistory = api.boardHistory(project).then(async result => {
        if (!result.ok) throw new Error(boardError(result.error));
        if (disposed || reloadAfterHistory || !canBrowseHistory()) return;
        updateHistoryGoal(result.data);
        void refreshGoalAvailability();
        const turns = result.data.turns;
        if (turns.some(turn => turn.outcome?.status === "recovering")) {
          await restoreQueue().catch(() => {});
          if (disposed || reloadAfterHistory || !canBrowseHistory()) return;
        }
        const needsLiveState = active || turns.some(turn => turn.recovery);
        // A focus refresh still reads disk. Keep the mounted page and reading anchor
        // when the stored dialogue and pagination boundary have not changed.
        const unchanged = !needsLiveState && !historyUnmounted && recentDelivered &&
          recentCursor === result.data.nextCursor && JSON.stringify(turns) === JSON.stringify(recentTurns);
        let delivered = recentDelivered;
        let oldImages = [];
        if (!unchanged) {
          const deferWhileReading = () => {
            if (!hasDialogueHistory || atEndOfHistory()) return false;
            if (recentCursor === result.data.nextCursor && !olderPages.length && !loadingOlder) return false;
            // Keep the mounted rows and their cursor together until the reader returns to the end.
            historyInvalidated = true;
            historyLoaded = true;
            return true;
          };
          if (deferWhileReading()) return;
          const generation = historyGeneration;
          const canInstall = () => !disposed && !reloadAfterHistory &&
            generation === historyGeneration && canBrowseHistory();
          // A large saved reply can monopolize the renderer while the user starts typing.
          const prepared = needsLiveState ? undefined : await prepareRecentHistory(turns, canInstall);
          if (!canInstall()) {
            if (!disposed && generation !== historyGeneration && canBrowseHistory()) reloadAfterHistory = true;
            return;
          }
          if (deferWhileReading()) {
            for (const tile of prepared?.page.querySelectorAll(".chat-attachment") ?? []) chatPreviews.unobserve(tile);
            return;
          }
          oldImages = [...log.querySelectorAll(".chat-attachments img")];
          dialogueViewport.update(() => {
            const previousReplies = new Set([...log.querySelectorAll("[data-message-id], .board-manager-message[data-item]")].map(node =>
              node.dataset.messageId ?? node.dataset.item.slice("message:".length)));
            historyGeneration++;
            olderNodes.length = 0;
            olderPages.length = 0;
            recentTurns = turns;
            recentCursor = olderCursor = result.data.nextCursor;
            seenMessages.clear();
            const next = prepared ?? renderHistoryPage(recentTurns);
            if (prepared) rememberMessages(next.page);
            recentNodes = [...next.page.children];
            historyUnmounted = false;
            delivered = next.delivered;
            recentDelivered = active || needsLiveState ? undefined : delivered;
            if (hasDialogueHistory) for (const reply of next.page.querySelectorAll("[data-message-id]")) {
              if (!previousReplies.has(reply.dataset.messageId)) reply.setAttribute("data-enter", "");
            }
            log.replaceChildren(olderHistory, greeting, next.page);
            if (active && !useCompletedHistory(active)) {
              if (active.entry) log.append(active.entry);
              log.append(active.container, active.thinking);
            }
            updateOlderHistory();
            greeting.hidden = log.childElementCount > 2;
            updateUnreadMessages();
          });
        }
        await restoreQueue().catch(() => {});
        for (const job of [...queued]) {
          if (job.recovery || !delivered.has(job.id) || job.sending) continue;
          await queueStorage("remove", job.id);
          if (disposed || !queued.includes(job)) continue;
          queued.splice(queued.indexOf(job), 1);
          job.row.remove();
          releaseMessagePreviews(job.messageFiles);
        }
        releaseMessagePreviews(oldImages.filter(image => !log.contains(image)).map(image => ({ url: image.src })));
        if (!disposed) {
          historyLoaded = true;
          if (!hasDialogueHistory) {
            hasDialogueHistory = true;
            while (unread.size && olderCursor && canBrowseHistory() && !log.hidden) {
              const shown = log.querySelectorAll('.board-manager-message[data-read="false"]').length;
              if (shown >= unread.size) break;
              const cursor = olderCursor;
              await loadOlderHistory(true);
              if (cursor === olderCursor) break;
            }
            positionNewDialogue = true;
          }
          requestAnimationFrame(showDialoguePosition);
        }
      }).finally(() => {
        loadingHistory = undefined;
        if (reloadAfterHistory && !disposed) {
          reloadAfterHistory = false;
          editor.invalidateHistory();
        }
      });
    }
    return loadingHistory;
  };
  const revealHistory = () => {
    const remounting = historyUnmounted;
    if (historyUnmounted && historyInvalidated && atEndOfHistory()) {
      historyInvalidated = false;
      historyLoaded = false;
    }
    readObserver.observe(log);
    dialogueViewport.resume(() => {
      if (!historyUnmounted) return;
      historyUnmounted = false;
      const reuseHeights = log.clientWidth === savedLogWidth;
      // Keep the reading anchor until the saved pages are back in the viewport.
      const { page } = renderHistoryPage(recentTurns, reuseHeights);
      recentNodes = [...page.children];
      greeting.after(page);
      if (active) useCompletedHistory(active);
      for (const turns of olderPages) {
        const { page } = renderHistoryPage(turns, reuseHeights);
        olderNodes.push(...page.children);
        greeting.after(page);
      }
      greeting.hidden = log.childElementCount > 2;
      updateUnreadMessages();
    });
    lastScrollTop = log.scrollTop;
    if (historyLoaded && !remounting) {
      dialogueViewport.restore();
      dialogueViewport.update(updateUnreadMessages);
    }
    void loadHistory()?.catch(error => message(error.message));
    if (active?.shared && !active.items.length) refreshDialogue(active);
  };
  const openChat = () => {
    if (editor.hasAttribute("data-open") && (historyLoaded || loadingHistory)) return;
    editor.toggleAttribute("data-chat-remount", historyUnmounted);
    editor.setAttribute("data-open", "");
    syncPrompt();
    revealHistory();
    workViewport.resume(() => {
      if (savedWork.length || liveWork.length || pendingWork.size) renderGoalTimeline();
    });
    openBackground();
    if (!workPanel.hidden) editor.invalidateWork();
  };
  let boardViewSuspended = false;
  editor.suspendBoardView = () => {
    if (!canBrowseHistory()) return;
    boardViewSuspended = true;
    dialogueViewport.suspend();
    workViewport.suspend();
    releaseBackground();
    clearTimeout(readRetry);
    cancelAnimationFrame(readFrame);
    readFrame = undefined;
    readObserver.disconnect();
  };
  editor.resumeBoardView = () => {
    if (!boardViewSuspended || !canBrowseHistory()) return;
    boardViewSuspended = false;
    dialogueViewport.resume();
    workViewport.resume();
    lastScrollTop = log.scrollTop;
    readObserver.observe(log);
    editor.invalidateHistory();
    openBackground();
    if (!workPanel.hidden) editor.invalidateWork();
  };
  editor.closeChat = () => {
    if (pinned || !editor.hasAttribute("data-open")) return;
    quoteDraft.close();
    clearTimeout(readRetry);
    cancelAnimationFrame(readFrame);
    readFrame = undefined;
    readObserver.disconnect();
    historyGeneration++;
    const removeHistory = node => {
      for (const tile of node.querySelectorAll(".chat-attachment")) chatPreviews.unobserve(tile);
      node.remove();
    };
    if (!log.hidden) {
      savedLogWidth = log.clientWidth;
      for (const node of [...recentNodes, ...olderNodes]) {
        const turn = historyRuns.get(node);
        if (turn) historyRunHeights.set(turn, node.getBoundingClientRect().height);
      }
    }
    dialogueViewport.suspend(() => {
      unreadDivider.remove();
      for (const node of recentNodes) removeHistory(node);
      for (const node of olderNodes) removeHistory(node);
      recentNodes = [];
      olderNodes.length = 0;
      historyUnmounted = Boolean(recentTurns);
      seenMessages.clear();
      rememberMessages(log);
    });
    releaseBackground();
    workViewport.suspend(() => {
      for (const node of [...workTimeline.children]) removeHistory(node);
    });
    editor.removeAttribute("data-open");
    editor.removeAttribute("data-chat-remount");
    syncPrompt();
  };
  editor.revealPinned = () => { if (pinned && !loadingHistory && !historyLoaded) revealHistory(); };
  editor.invalidateHistory = () => {
    if (queued.some(job => job.steerPending)) editor.refreshQueue();
    if (loadingHistory) {
      reloadAfterHistory = true;
      return;
    }
    if (historyLoaded && !atEndOfHistory() && (olderPages.length || loadingOlder)) {
      historyInvalidated = true;
      return;
    }
    historyInvalidated = false;
    historyLoaded = false;
    if (editor.matches("[data-open], [data-pinned]")) revealHistory();
  };
  log.addEventListener("scroll", () => {
    const top = log.scrollTop;
    const previous = lastScrollTop;
    lastScrollTop = top;
    if (!canBrowseHistory()) return;
    readVisibleMessages();
    if (top < previous && top <= 100) void loadOlderHistory();
    if (top > previous && atEndOfHistory()) {
      if (loadingOlder || olderNodes.length || olderCursor !== recentCursor) {
        dialogueViewport.update(forgetOlderHistory);
        lastScrollTop = log.scrollTop;
      }
      if (historyInvalidated && !active) editor.invalidateHistory();
    }
  });
  log.addEventListener("wheel", event => {
    if (event.deltaY < 0 && log.scrollTop === 0) void loadOlderHistory();
  }, { passive: true });
  field.addEventListener("click", event => {
    if (dictation || event.target.closest(".draft-controls, .draft-add, .draft-add-menu, .draft-task-mentions, .draft-goal-chip, .draft-attachments, .draft-progress, .chat-quote-draft")) return;
    openChat();
    if (event.target !== input) input.focus({ preventScroll: true });
  });
  for (const event of ["input", "focus", "blur"]) input.addEventListener(event, syncPrompt);
  input.addEventListener("input", syncAction);
  for (const event of ["input", "select", "click", "compositionend"]) input.addEventListener(event, syncMentions);
  input.addEventListener("blur", closeMentions);
  function useCompletedHistory(turn) {
    // History and live snapshots can arrive in either order. Keep the saved
    // block in place even when a newer request is already visible below it.
    if (turn.saved) return true;
    const saved = recentTurns?.findLast(candidate => candidate.outcome?.status === "completed" &&
      (candidate.runId === turn.id || turn.recovery?.endsWith("-" + candidate.runId + ".json") ||
        candidate.messages.some(message => message.clientId === turn.id) ||
        candidate.items.some(item => item.phase === "final_answer" && item.id === turn.id)));
    if (!saved) return false;
    turn.entry?.remove();
    turn.container.remove();
    turn.thinking.remove();
    turn.saved = true;
    return true;
  }

  const renderTurn = (turn, items, completed, managerIncomplete = false) => {
    turn.items = items;
    if (turn.saved) return;
    const timeline = turn.deliveries.size ? [...items] : items;
    // A delivery can replace the local bubble, but must follow activity already shown at send time.
    for (const [id, delivery] of turn.deliveries) {
      const index = timeline.findIndex(item => item.userMessage && item.id === id);
      if (index !== -1 && delivery.fallback) {
        releaseMessagePreviews(delivery.fallback.userMessage.files);
        delivery.fallback = undefined;
      }
      const after = timeline.findIndex(item => item.id === delivery.after);
      if (index === -1 && delivery.fallback) {
        timeline.splice(after + 1, 0, delivery.fallback);
      } else if (index !== -1 && index < after) {
        const [item] = timeline.splice(index, 1);
        timeline.splice(after, 0, item);
      }
    }
    turn.lastItem = timeline.at(-1)?.id;
    let visible = timeline;
    if (!completed) {
      visible = timeline.filter(item => item.type !== "reasoning" || item.status !== "inProgress");
    } else if (!managerIncomplete) {
      visible = completedDialogueItems(timeline);
    }
    renderActivity(turn.container, visible, completed, { dialogue: true, seenMessages, managerIncomplete });
  };
  function runningLabel(running) {
    let status = thinkingLabel();
    let command = false;
    const boardWait = boardWaitStatus(running);
    if (boardWait) {
      status = boardWait;
    } else if (running?.type === "reasoning") {
      // Codex sends Markdown headings in its public reasoning summaries.
      const headings = [...running.text.matchAll(/^[ \t]*(?:\*\*([^*\r\n]{1,160})\*\*|#{1,6}[ \t]+([^\r\n]{1,160}))[ \t]*$/gm)];
      const heading = headings.at(-1);
      status = (heading?.[1] ?? heading?.[2])?.trim() || status;
    } else if (running?.type === "agentMessage") {
      status = t("ui.writing_a_reply_c232bd87");
    } else if (running?.type === "plan") {
      status = t("ui.planning_d116e766");
    } else if (running?.type === "autoApprovalReview") {
      status = t("ui.reviewing_access_90d4aaaf");
    } else if (running) {
      const kind = activityKind(running);
      const title = (kind === "command" ? readableRunCommand(running.title) : running.title).replace(/\s+/g, " ").trim();
      const labels = {
        command: ["ui.running_a_command_012642be"],
        edit: ["ui.editing_files_9cbb7893"],
        image: ["ui.working_with_an_image_a130279c"],
        search: ["ui.searching_the_web_340a4266"],
        tool: ["ui.using_a_tool_fb94a28b"],
      };
      const detailed = {
        command: ["ui.running_1d0aaf75"],
        search: ["ui.searching_the_web_09f32915"],
        tool: ["ui.using_tool_626395f5"],
      };
      status = title && detailed[kind] ? t(...detailed[kind]) + title : t(...labels[kind]);
      command = kind === "command";
    }
    return { status, command };
  }
  function showRunningItem(running) {
    if (waitingForChat) return;
    const { status, command } = runningLabel(running);
    showActivityStatus(status, command);
  }
  editor.setMessageTime = at => {
    if (active?.entry && !active.entry.querySelector(".chat-time")) dialogueViewport.update(() => appendChatTime(active.entry, at));
  };
  editor.updateActivity = items => {
    if (!active) return;
    dialogueViewport.update(() => {
      showRunningItem(items.findLast(item => item.status === "inProgress"));
      renderTurn(active, items, false);
      updateUnreadMessages();
    });
    readVisibleMessages();
  };
  function refreshDialogue(turn) {
    void api.boardHistory(project, null, "live").then(result => {
      if (!disposed && result.ok && active === turn && !turn.items.length) editor.updateActivity(result.data.dialogue ?? []);
    }).catch(() => {});
  }
  const pasteFiles = submitted => Promise.all(submitted.map(async file => {
    const { name, type, size } = file;
    const link = await api.fileReference(file);
    if (link) return { name, type, link, bytes: new ArrayBuffer(0) };
    if (size > 64 * 1024 * 1024) {
      throw new Error(t("ui.attachments_are_limited_to_64_mib_per_task_ae680c16"));
    }
    // Read the original renderer File. Preload only resolves native file paths.
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength !== size) throw new Error(t("ui.manager_attachment_invalid"));
    return { name, type, bytes };
  }));
  const queueStorage = async (action, id, draft, goal, attachments, reviewModeQuestionId, quotedReferences) => {
    const result = await api.boardQueue(project, action, id, draft, goal, attachments, reviewModeQuestionId, quotedReferences);
    if (!result.ok) throw new Error(boardError(result.error));
    return result.data;
  };
  let restoredQueue;
  let refreshingQueue = false;
  let queueChanged = false;
  let movingQueue = false;
  let draggedJob;
  let dropRow;
  const canMove = job => !job.goal && !job.dispatching && !job.steerNext && !job.steerPending &&
    !job.retryAt && !job.editing && !job.sending && !job.inFlight && queued.includes(job);
  function clearQueueDrop() {
    dropRow?.removeAttribute("data-queue-drop");
    dropRow = undefined;
  }
  function queueDropTarget(event) {
    const row = event.target.closest(".board-queued-row");
    const target = queued.find(job => job.row === row);
    if (!draggedJob || !canMove(draggedJob) || !target || target === draggedJob || !canMove(target)) return;
    const bounds = row.getBoundingClientRect();
    return { target, after: event.clientY >= bounds.top + bounds.height / 2 };
  }
  queue.addEventListener("dragover", event => {
    clearQueueDrop();
    const drop = queueDropTarget(event);
    if (!drop) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    dropRow = drop.target.row;
    dropRow.dataset.queueDrop = drop.after ? "after" : "before";
  });
  queue.addEventListener("dragleave", event => {
    if (!queue.contains(event.relatedTarget)) clearQueueDrop();
  });
  queue.addEventListener("drop", event => {
    const drop = queueDropTarget(event);
    clearQueueDrop();
    if (!drop) return;
    event.preventDefault();
    void moveQueueJob(draggedJob, drop.target, drop.after);
  });
  async function moveQueueJob(job, target, after) {
    if (disposed || movingQueue || !canMove(job) || (target && !canMove(target))) return;
    movingQueue = true;
    try {
      await queueStorage(target ? "move" : "promote", job.id, target?.id, after);
    } catch (error) {
      if (!disposed) message(error.message);
    } finally {
      movingQueue = false;
      editor.refreshQueue();
    }
  }
  editor.refreshQueue = () => {
    if (disposed) return;
    queueChanged = true;
    if (refreshingQueue) return;
    refreshingQueue = true;
    void (async () => {
      while (queueChanged && !disposed) {
        queueChanged = false;
        restoredQueue = undefined;
        await restoreQueue();
      }
    })().catch(() => {}).finally(() => {
      refreshingQueue = false;
      sendNext();
    });
  };
  function restoreQueue() {
    restoredQueue ??= queueStorage("list").then(jobs => {
      if (disposed) return;
      const ids = new Set(jobs.map(job => job.id));
      for (const job of [...queued]) {
        if (job.id && !ids.has(job.id) && !job.sending && !job.editing) removeWork(job);
      }
      for (const { id, draft, quotedReferences, goal, files, failed = false, inFlight, dispatching, recovery, historyPending, retryAt,
        steerPending, steerNext, attachmentVersion, attachmentErrors = [] } of jobs) {
        if (active?.id === id) continue;
        const job = queued.find(job => job.id === id);
        if (!job) {
          enqueue({ id, draft, goal, files, failed, inFlight, quotedReferences, recovery, historyPending, retryAt,
            steerPending, steerNext, dispatching, attachmentVersion, attachmentErrors });
          continue;
        }
        const changedFlight = job.inFlight !== inFlight || job.steerPending !== steerPending || job.steerNext !== steerNext;
        const changedDispatch = job.dispatching !== dispatching;
        const changedHistory = Boolean(job.historyPending) !== Boolean(historyPending);
        const changedRetry = job.retryAt !== retryAt;
        const changedAttachments = attachmentVersion !== job.attachmentVersion ||
          attachmentErrors.length !== job.attachmentErrors.length ||
          attachmentErrors.some((error, index) => error !== job.attachmentErrors[index]);
        job.inFlight = inFlight;
        job.dispatching = dispatching;
        job.steerPending = steerPending;
        job.steerNext = steerNext;
        job.historyPending = historyPending;
        job.retryAt = retryAt;
        if (changedAttachments && !job.sending) {
          job.attachmentVersion = attachmentVersion;
          job.attachmentErrors = attachmentErrors;
          updateQueuedAttachments(job, files);
          updateQueuedPreview(job);
        }
        if (!job.editing && !job.sending) {
          if (draft !== job.draft || quotedReferences !== job.quotedReferences) {
            job.draft = draft;
            job.quotedReferences = quotedReferences;
            updateQueuedPreview(job);
          }
          if (failed !== job.failed || changedFlight || changedDispatch || changedHistory || changedRetry || changedAttachments) {
            job.failed = failed;
            renderQueuedActions(job);
          }
        }
      }
      const positions = new Map(jobs.map(({ id }, index) => [id, index]));
      const position = job => job.id ? positions.get(job.id) ?? jobs.length : -1;
      queued.sort((left, right) => position(left) - position(right));
      const focused = document.activeElement;
      let row = queue.firstElementChild;
      for (const job of queued) {
        if (job.dispatching && !job.editing) {
          if (row === job.row) row = row.nextElementSibling;
          job.row.remove();
          continue;
        }
        if (row === job.row) row = row.nextElementSibling;
        else queue.insertBefore(job.row, row);
      }
      if (focused?.isConnected && queue.contains(focused) && document.activeElement !== focused) {
        focused.focus({ preventScroll: true });
      }
    }).catch(error => {
      restoredQueue = undefined;
      if (!disposed) message(error.message);
      throw error;
    });
    return restoredQueue;
  }
  async function repairQueuedAttachment(job, index, version, replacement) {
    if (disposed || job.sending || job.editing || !queued.includes(job)) return;
    job.sending = true;
    renderQueuedActions(job);
    try {
      const payload = replacement ? await pasteFiles([replacement]) : [];
      if (disposed) return;
      await queueStorage("repair-attachment", job.id, index, version ?? null, payload);
      message("");
    } catch (error) {
      if (!disposed) message(error.message);
    } finally {
      job.sending = false;
      renderQueuedActions(job);
      editor.refreshQueue();
    }
  }
  function renderQueuedAttachmentErrors(job) {
    const { attachmentIssues } = job;
    attachmentIssues.replaceChildren();
    for (const [index, error] of job.attachmentErrors.entries()) {
      if (!error) continue;
      const name = job.messageFiles[index]?.name;
      const version = job.attachmentVersion;
      const row = element("div", undefined, "board-queued-attachment-error");
      const description = element("span", [name, error].filter(Boolean).join(" — "));
      description.title = description.textContent;
      const picker = element("input");
      picker.type = "file";
      picker.hidden = true;
      picker.addEventListener("change", () => {
        const file = picker.files[0];
        if (file) void repairQueuedAttachment(job, index, version, file);
      });
      const replace = button(() => t("ui.manager_attachment_replace"), () => picker.click(), "quiet");
      const remove = button(() => t("ui.manager_attachment_remove"), () => repairQueuedAttachment(job, index, version), "quiet");
      replace.disabled = remove.disabled = job.sending || job.inFlight || job.steerPending;
      row.append(description, replace, picker, remove);
      attachmentIssues.append(row);
    }
    attachmentIssues.hidden = !attachmentIssues.childElementCount;
  }
  function renderQueuedActions(job) {
    const { status } = job;
    status.replaceChildren();
    renderQueuedAttachmentErrors(job);
    if (job.handle) {
      job.handle.draggable = canMove(job);
      job.handle.setAttribute("aria-disabled", String(!job.handle.draggable));
    }
    const waitingForQuota = managerQuotaWaiting && !job.goal && !job.failed;
    if (job.inFlight) {
      status.append(element("span", () => t(waitingForQuota ? "task_chat.waiting_for_limit" : "ui.sending_15dba7c5")));
      return;
    }
    if (job.steerPending) {
      status.append(element("span", () => t("ui.manager_steer_pending")));
      return;
    }
    if (job.waitForBudget || waitingForQuota) {
      status.append(element("span", () => t("task_chat.waiting_for_limit")));
    }
    if (job.failed) {
      status.append(element("span", () => t(job.historyPending ? "ui.manager_history_pending" : "ui.not_sent_28bb3764"), "board-queued-failed"));
    }
    const attachmentUnavailable = job.attachmentErrors.some(Boolean);
    if (job.failed && !attachmentUnavailable) status.append(button(() => t("ui.retry_553b2066"), async () => {
      await loadHistory()?.catch(() => {});
      if (!queued.includes(job)) return;
      try { await queueStorage("retry", job.id); }
      catch (error) { message(error.message); return; }
      job.failed = false;
      renderQueuedActions(job);
      sendNext();
    }, "quiet"));
    if (!job.recovery && !job.historyPending) {
      status.append(button(() => t("ui.edit_086d59cf"), () => editQueuedMessage(job), "quiet"));
      if (!job.goal && !job.steerNext && !attachmentUnavailable) {
        status.append(button(() => t("ui.send_now_84358b1c"), () => sendQueuedNow(job), "quiet"));
      }
    }
    const remove = button("", async () => {
      if (!queued.includes(job) || job.sending || job.editing) return;
      job.sending = true;
      try {
        await queueStorage("remove", job.id);
      } catch (error) {
        if (!disposed) message(error.message);
        return;
      } finally {
        job.sending = false;
      }
      if (disposed || !queued.includes(job)) return;
      queued.splice(queued.indexOf(job), 1);
      job.row.remove();
      releaseMessagePreviews(job.messageFiles);
      message("");
      sendNext();
    }, "quiet danger board-queued-remove");
    controlLabelForIcon(remove, () => t(job.retryAt ? "ui.manager_recovery_stop" : "ui.remove_ddae809b"));
    remove.append(icon("trash"));
    status.append(remove);
  }
  function editQueuedMessage(job) {
    if (!queued.includes(job) || job.editing || job.sending) return;
    job.editing = true;
    job.attachmentIssues.hidden = true;
    job.preview.hidden = true;
    const edit = element("textarea", undefined, "board-queued-edit");
    edit.value = job.draft;
    bindLocalized(edit, "aria-label", () => t("ui.edit_queued_message_b141f9b1"), true);
    job.status.before(edit);
    let saving = false;
    const finish = async save => {
      if (!job.editing || saving) return;
      if (save) {
        saving = true;
        edit.readOnly = saveButton.disabled = cancel.disabled = true;
        try {
          await queueStorage("edit", job.id, edit.value);
        } catch (error) {
          message(error.message);
          return;
        } finally {
          saving = edit.readOnly = cancel.disabled = false;
          validate();
        }
        job.draft = edit.value;
        updateQueuedPreview(job);
      }
      job.preview.hidden = false;
      job.editing = false;
      edit.remove();
      renderQueuedActions(job);
      sendNext();
      job.status.querySelector("button")?.focus({ preventScroll: true });
    };
    const saveButton = button(() => t("ui.save_7eea8139"), () => finish(true), "quiet");
    const cancel = button(() => t("ui.cancel_4c6dcc32"), () => finish(false), "quiet");
    const validate = () => {
      saveButton.disabled = !edit.value.trim() && !job.quotedReferences && (job.goal || !job.messageFiles.length);
    };
    edit.addEventListener("input", validate);
    edit.addEventListener("keydown", event => {
      if (event.isComposing) return;
      if (event.key === "Escape" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") finish(false);
        else if (!saveButton.disabled) finish(true);
      }
    });
    job.status.replaceChildren(saveButton, cancel);
    validate();
    edit.focus({ preventScroll: true });
  }
  async function sendQueuedNow(job) {
    if (disposed || managerQuotaWaiting || sendingQueuedMessage || job.sending || job.inFlight || job.steerNext ||
        job.editing || job.attachmentErrors.some(Boolean) || !queued.includes(job) ||
        queued.some(candidate => candidate.steerPending || candidate.retryAt)) return;
    const turn = active;
    if (!turn) {
      await loadHistory()?.catch(() => {});
      if (disposed || managerQuotaWaiting || !queued.includes(job) || job.sending || job.editing) return;
      if (active) return sendQueuedNow(job);
      await moveQueueJob(job);
      return;
    }
    sendingQueuedMessage = true;
    job.sending = true;
    const delivery = { after: turn?.lastItem };
    turn?.deliveries.set(job.id, delivery);
    job.status.replaceChildren(element("span", () => t("ui.sending_15dba7c5")));
    message("");
    try {
      const result = await api.boardRequest(job.request, [], project, false, true, job.id);
      if (disposed) return;
      if (!result.ok && result.error.code === "BOARD_QUEUE_QUOTA") {
        turn.deliveries.delete(job.id);
        renderQueuedActions(job);
        return;
      }
      if (!result.ok && (result.error.code === "CHAT_TURN_ENDED" || result.error.code === "CHAT_DELIVERY_PENDING")) {
        turn.deliveries.delete(job.id);
        editor.refreshQueue();
        return;
      }
      if (!result.ok && result.error.code === "BOARD_ATTACHMENT_UNAVAILABLE") {
        turn.deliveries.delete(job.id);
        editor.refreshQueue();
        return;
      }
      if (!result.ok) throw new Error(boardError(result.error));
      const index = queued.indexOf(job);
      if (index >= 0) queued.splice(index, 1);
      job.row.remove();
      if (!turn || turn.items.some(item => item.userMessage && item.id === job.id) || active !== turn) {
        releaseMessagePreviews(job.messageFiles);
      } else {
        delivery.fallback = { id: job.id, type: "userMessage", status: "completed", text: job.request, title: "",
          userMessage: { text: job.request, files: job.messageFiles } };
        dialogueViewport.update(() => renderTurn(turn, turn.items, false));
      }
    } catch (error) {
      if (turn && !turn.items.some(item => item.userMessage && item.id === job.id)) turn.deliveries.delete(job.id);
      if (!disposed) {
        editor.refreshQueue();
        message(error.message);
      }
    } finally {
      job.sending = false;
      sendingQueuedMessage = false;
      if (!disposed && queued.includes(job)) renderQueuedActions(job);
      sendNext();
    }
  }
  function beginTurn(id, entry, shared = false, recovery) {
    const container = element("div", undefined, "chat-run");
    const thinking = element("div", undefined, "chat-thinking");
    const label = element("span");
    label.append(element("span", thinkingLabel(), "chat-thinking-text"));
    thinking.append(label);
    const turn = { id, entry, container, thinking, shared, recovery, deliveries: new Map(), items: [] };
    active = turn;
    syncGoal();
    busy(true);
    message("");
    thinking.setAttribute("role", "status");
    thinking.setAttribute("data-enter", "");
    dialogueViewport.update(() => {
      if (useCompletedHistory(turn)) return;
      if (entry) log.append(entry);
      greeting.hidden = true;
      log.append(container, thinking);
    });
    return turn;
  }
  editor.updateManagerRun = run => {
    if (run === undefined || disposed) return;
    managerRun = run;
    if (active && !active.shared) return;
    if (active && active.id !== run?.id) {
      dialogueViewport.update(() => {
        active.thinking.remove();
        // The following history refresh replaces these rows with the saved transcript.
        if (!active.container.childElementCount) active.container.remove();
      });
      active = undefined;
      busy(false);
      syncGoal();
      greeting.hidden = log.childElementCount > 2;
      editor.invalidateHistory();
      if (!run) sendNext();
    }
    if (!run) return;
    if (!active) {
      const turn = beginTurn(run.id, undefined, true);
      if (editor.matches("[data-open], [data-pinned]")) refreshDialogue(turn);
    }
    waitingForChat = run.phase === "waiting";
    canStop = run.phase !== "starting";
    if (waitingForChat) showActivityStatus(waitingLabel());
    else showRunningItem(run.item);
    syncAction();
  };
  editor.updateManagerBusy = busy => {
    if (disposed || managerBusy === busy) return;
    managerBusy = busy;
    if (busy) {
      if (queued.some(job => job.dispatching)) editor.refreshQueue();
      return;
    }
    if (queueRetryForBusy) {
      clearTimeout(queueRetry);
      queueRetry = undefined;
      queueRetryForBusy = false;
    }
    // The released writer may have removed or deferred the in-flight entry.
    editor.refreshQueue();
  };
  editor.acceptDialogue = id => {
    if (startingDialogue?.id === id) startingDialogue.show();
  };
  editor.updateManagerQuota = waiting => {
    if (disposed || managerQuotaWaiting === waiting) return;
    managerQuotaWaiting = waiting;
    for (const job of queued) {
      if (!job.goal && !job.editing) renderQueuedActions(job);
    }
    if (queued.some(job => job.dispatching)) editor.refreshQueue();
    else if (!waiting) sendNext();
  };
  editor.updateManagerWork = run => {
    if (disposed) return;
    if (run !== undefined) managerWork = run;
    workToggle.classList.toggle("working", Boolean(managerWork));
    syncPrompt();
    syncGoal();
    if (!managerWork) sendWorkNext();
  };
  function sendWorkNext() {
    const next = queued.find(job => job.goal);
    if (disposed || refreshingQueue || movingQueue || workQueueRetry || managerQuotaWaiting ||
        managerBusy || active || startingDialogue || startingWork ||
        !next || next.failed || next.editing || next.sending || next.inFlight || next.attachmentErrors.some(Boolean)) return;
    startingWork = true;
    syncViews();
    next.sending = true;
    bindLocalized(next.status, "textContent", () => t("ui.starting_39fd3c7e"));
    syncGoal();
    void (async () => {
      const result = await api.boardRequest(next.request, [], project, next.goal, false, next.id);
      if (!result.ok && ["BOARD_QUEUE_CHANGED", "BOARD_ATTACHMENT_UNAVAILABLE"].includes(result.error.code)) {
        editor.refreshQueue();
        return;
      }
      if (!result.ok && ["BOARD_REQUEST_IN_PROGRESS", "BOARD_CODEX_BUDGET", "PROVIDER_QUOTA"].includes(result.error.code)) {
        next.waitForBudget = result.error.code !== "BOARD_REQUEST_IN_PROGRESS";
        renderQueuedActions(next);
        if (!disposed) {
          workQueueRetry = setTimeout(() => {
            workQueueRetry = undefined;
            sendWorkNext();
          }, 1000);
        }
        return;
      }
      if (!result.ok) throw new Error(boardError(result.error));
      if (result.data.error && result.data.keepQueued) throw new Error(result.data.error);
      removeWork(next);
      if (result.data.error) goalError.textContent = result.data.error;
    })().catch(error => {
      goalError.textContent = error.message;
      next.failed = true;
      renderQueuedActions(next);
      message(error.message);
    }).finally(() => {
      next.sending = false;
      startingWork = false;
      syncViews();
      syncGoal();
      if (!disposed) sendWorkNext();
    });
  }
  function removeWork(job) {
    const index = queued.indexOf(job);
    if (index < 0) return;
    queued.splice(index, 1);
    job.row?.remove();
    releaseMessagePreviews(job.messageFiles ?? []);
  }
  editor.acceptWork = id => {
    const job = queued.find(job => job.goal && job.id === id);
    if (job) removeWork(job);
  };
  function retryQueue(busy) {
    if (disposed || queueRetry) return;
    queueRetryForBusy = busy;
    queueRetry = setTimeout(() => {
      queueRetry = undefined;
      queueRetryForBusy = false;
      sendNext();
    }, 1000);
  }
  function sendNext() {
    if (refreshingQueue || movingQueue) return;
    clearTimeout(recoveryTimer);
    sendWorkNext();
    if (queued.some(job => job.steerPending)) return;
    const now = Date.now();
    const next = queued.find(job => !job.goal && (!job.failed || job.attachmentErrors.some(Boolean)));
    if (next?.retryAt > now) {
      recoveryTimer = setTimeout(sendNext, next.retryAt - now);
      return;
    }
    if (disposed || managerQuotaWaiting || queueRetry || managerBusy || active || startingDialogue ||
        sendingQueuedMessage || !next || next.editing || next.sending || next.inFlight || next.attachmentErrors.some(Boolean)) return;
    startDialogue(next);
  }
  function startDialogue(next) {
    const { request, goal } = next;
    next.sending = true;
    let turn;
    let index;
    let followingRow;
    const show = () => {
      if (!turn && !disposed) {
        index = queued.indexOf(next);
        queued.splice(index, 1);
        followingRow = next.row.nextElementSibling;
        next.row.remove();
        const entry = next.recovery || next.historyPending ? undefined :
          next.entry ?? chatMessage("user", request, next.messageFiles, true, false, next.id);
        turn = beginTurn(next.id, entry, false, next.recovery);
      }
      return turn;
    };
    startingDialogue = { id: next.id, show };
    if (next.recovery || next.historyPending) show();
    let accepted = false;
    let deferred = false;
    let orderChanged = false;
    let persistedError = false;
    let recoveryDeferred = false;
    void (async () => {
      void loadHistory()?.catch(() => {});
      const result = await api.boardRequest(request, [], project, goal, false, next.id);
      if (disposed) return;
      if (!result.ok && ["BOARD_QUEUE_CHANGED", "BOARD_ATTACHMENT_UNAVAILABLE"].includes(result.error.code)) {
        orderChanged = deferred = true;
        return;
      }
      if (!result.ok && ["BOARD_REQUEST_IN_PROGRESS", "BOARD_BUSY", "BOARD_CODEX_BUDGET", "PROVIDER_QUOTA"].includes(result.error.code)) {
        deferred = true;
        next.waitForBudget = result.error.code === "BOARD_CODEX_BUDGET" || result.error.code === "PROVIDER_QUOTA";
        retryQueue(result.error.code === "BOARD_REQUEST_IN_PROGRESS");
        return;
      }
      if (!result.ok && result.error.code === "BOARD_QUEUE_QUOTA") {
        deferred = true;
        return;
      }
      if (!result.ok && result.error.code === "BOARD_WAIT_CANCELLED") return;
      if (!result.ok) throw new Error(boardError(result.error));
      const { answer, error, items = [], keepQueued } = result.data;
      accepted = !keepQueued;
      recoveryDeferred = Boolean(result.data.recoveryDeferred);
      if (recoveryDeferred) return;
      persistedError = accepted && Boolean(error);
      if (!turn && !answer && !error && !items.length) return;
      const { container } = show();
      dialogueViewport.update(() => {
        renderTurn(turn, items, true, Boolean(error));
        updateUnreadMessages();
        if (answer && !turn.saved && !container.querySelector(".chat-run-final")) {
          chatMessage("agent", answer, [], true, true, undefined, items.findLast(item => item.type === "agentMessage")?.at);
        }
        if (error) chatMessage("agent", error, [], true);
      });
      readVisibleMessages();
      if (!editor.isConnected || frame.project !== project || sheet.open) return;
      archiveView = false;
      render();
    })().catch(error => {
      message(error.message);
    }).finally(() => {
      startingDialogue = undefined;
      next.sending = false;
      if (turn) {
        const { thinking, container } = turn;
        dialogueViewport.update(() => {
          thinking.remove();
          if (!container.childElementCount) container.remove();
        });
        active = undefined;
        busy(false);
        syncGoal();
      }
      if (disposed) return;
      editor.updateManagerRun(managerRun);
      if (accepted) {
        if (!turn) removeWork(next);
        if (recoveryDeferred || next.recovery || next.historyPending || persistedError || loadingHistory || !turn?.container.childElementCount || (historyInvalidated && atEndOfHistory()) ||
            log.childElementCount - olderNodes.length - 2 > 120) {
          editor.invalidateHistory();
        }
        if (recoveryDeferred || !turn) editor.refreshQueue();
        else sendNext();
        return;
      }
      next.failed = !deferred;
      if (turn) {
        queued.splice(index, 0, next);
        turn.entry?.remove();
        queue.insertBefore(next.row, followingRow?.parentNode === queue ? followingRow : null);
      }
      renderQueuedActions(next);
      if (next.dispatching || orderChanged || !deferred) editor.refreshQueue();
      else sendNext();
    });
  }
  editor.addEventListener("submit", async event => {
    event.preventDefault();
    if (dictation || savingQueuedMessage || !hasDraft()) return;
    const text = input.value;
    const quotedReferences = quoteMessage("", quotes);
    const goal = goalMode;
    const submitted = [...files];
    const replies = log.querySelectorAll(".board-manager-message[data-message-id]");
    const lastReply = replies[replies.length - 1];
    const questionId = lastReply?.dataset.reviewModeQuestion;
    const reviewModeQuestionId = questionId && canBrowseHistory() && managerMessageInView(lastReply, log.getBoundingClientRect())
      ? questionId : undefined;
    let id;
    let pasted;
    let direct;
    let attachmentErrors;
    savingQueuedMessage = true;
    quoteDraft.sync();
    try {
      pasted = await pasteFiles(submitted);
      attachmentErrors = pasted.map(file => !file.link && !file.bytes.byteLength ? t("ui.manager_attachment_empty") : undefined);
      direct = !goal && !managerQuotaWaiting && !active && !startingDialogue &&
        !sendingQueuedMessage && !movingQueue && !queued.some(job => !job.goal) && !attachmentErrors.some(Boolean);
      id = await queueStorage(direct ? "add-direct" : "add", undefined, text, goal, pasted, reviewModeQuestionId, quotedReferences);
    } catch (error) {
      if (!disposed) message(error.message);
      return;
    } finally {
      savingQueuedMessage = false;
      quoteDraft.sync();
    }
    if (disposed) return;
    if (input.value === text) input.value = "";
    quotes.length = 0;
    quoteDraft.render();
    for (const file of submitted) {
      const index = files.indexOf(file);
      if (index === -1) continue;
      files.splice(index, 1);
      if (!files.includes(file)) releasePreview(file);
      attachments.children[index]?.remove();
    }
    closeMentions();
    dismissedMention = undefined;
    attachments.hidden = !files.length;
    if (goalMode === goal) setGoalMode(false);
    openChat();
    showWork(goal);
    if (active?.id !== id) {
      const job = queued.find(job => job.id === id) ??
        enqueue({ id, draft: text, goal, files: pasted, quotedReferences, dispatching: direct, attachmentErrors });
      // The main process checks the saved order and owns the dialogue lock.
      if (direct && !active && !startingDialogue && !sendingQueuedMessage && !movingQueue &&
          !job.inFlight && !job.editing && !job.sending && !job.attachmentErrors.some(Boolean)) {
        startDialogue(job);
      } else if (direct) {
        editor.refreshQueue();
      }
    }
    if (!startingDialogue) sendNext();
    syncAction();
  });
  function updateQueuedPreview(job) {
    const message = [job.draft, job.quotedReferences].filter(Boolean).join("\n\n");
    job.request = job.goal ? message : message.trim();
    if (job.retryAt) bindLocalized(job.preview, "textContent", () => t("ui.manager_recovery_wait"));
    else job.preview.textContent = job.request.replace(/\s+/g, " ") || job.messageFiles.map(file => file.name).join(", ");
    job.preview.title = job.preview.textContent.slice(0, 180);
    if (job.handle) controlLabelForIcon(job.handle, () => t("ui.reorder_queued_message", { message: job.preview.title }));
  }
  function updateQueuedAttachments(job, files) {
    releaseMessagePreviews(job.messageFiles ?? []);
    job.messageFiles = files.map(({ name, type, link, bytes }, index) => {
      const size = link?.size ?? bytes.byteLength;
      if (job.retryAt || job.attachmentErrors[index] || !previewSource({ name, type, link, size })) {
        return { name, size, link };
      }
      const blob = new Blob([bytes], { type });
      const url = URL.createObjectURL(blob);
      previewUrls.push(url);
      return { name, url, blob };
    });
    const { row, messageFiles } = job;
    job.attachmentPreview?.remove();
    job.attachmentPreview = undefined;
    const images = queuedImages(job);
    if (images.length) {
      const thumbnail = button("", () => previewImages(images, images[0]), "quiet board-queued-thumbnail");
      controlLabelForIcon(thumbnail, () => t("ui.view_attachments_8f71404f") + " · " + images.length);
      const image = element("img");
      image.src = images[0].url;
      image.alt = "";
      thumbnail.append(image);
      job.attachmentPreview = thumbnail;
    } else if (messageFiles.length) {
      job.attachmentPreview = icon("file");
    }
    if (job.attachmentPreview) job.preview.after(job.attachmentPreview);
    row.title = messageFiles.map(file => file.name).join("\n");
  }
  function enqueue({ files, ...data }) {
    const { id, goal, retryAt } = data;
    const row = element("div", undefined, "board-queued-row");
    row.setAttribute("role", "listitem");
    const handle = goal || retryAt ? undefined : reorderHandle();
    const preview = element("span", undefined, "board-queued-preview");
    if (handle || goal) row.append(handle ?? icon("target"));
    row.append(preview);
    const status = element("div", undefined, "board-queued-status");
    const attachmentIssues = element("div", undefined, "board-queued-attachment-issues");
    row.append(status, attachmentIssues);
    if (!data.dispatching) queue.append(row);
    const job = { ...data, row, preview, status, handle, attachmentIssues };
    updateQueuedAttachments(job, files);
    queued.push(job);
    if (handle) {
      handle.addEventListener("dragstart", event => {
        if (!canMove(job) || movingQueue) { event.preventDefault(); return; }
        draggedJob = job;
        startReorderDrag(event, row, job.id);
      });
      handle.addEventListener("dragend", () => {
        draggedJob = undefined;
        clearQueueDrop();
      });
      bindReorderKeys(handle, after => {
        const pending = queued.filter(canMove);
        const index = pending.indexOf(job);
        const target = pending[index + (after ? 1 : -1)];
        if (index >= 0 && target) void moveQueueJob(job, target, after);
      });
    }
    updateQueuedPreview(job);
    renderQueuedActions(job);
    return job;
  }
  function addFiles(pasted) {
    message("");
    for (const file of pasted) {
      files.push(file);
      const row = element("li", undefined, "board-attachment");
      const url = !file.link && previewSource(file) ? pendingPreviews.get(file) ?? URL.createObjectURL(file) : undefined;
      if (url) pendingPreviews.set(file, url);
      const remove = button("", () => {
        files.splice(files.indexOf(file), 1);
        if (!files.includes(file)) releasePreview(file);
        row.remove();
        attachments.hidden = !files.length;
        syncAction();
        message("");
        input.focus();
      }, "quiet");
      remove.append(icon("close"));
      bindLocalized(remove, "aria-label", () => t("ui.remove_07d1de5b") + file.name, true);
      row.title = file.name;
      if (url) {
        const view = button("", () => {
          const images = draftImages();
          previewImages(images, images.find(image => image.url === url));
        }, "quiet board-attachment-preview");
        controlLabelForIcon(view, () => t("ui.view_7aa05de3") + file.name);
        const thumbnail = element("img");
        thumbnail.src = url;
        thumbnail.alt = "";
        view.append(thumbnail);
        row.classList.add("board-attachment-image");
        row.append(view);
      } else row.append(icon("attachment"), element("span", file.name + (file.size !== undefined ? " / " + file.size + " B" : "")));
      remove.classList.add("board-attachment-remove");
      row.append(remove);
      attachments.append(row);
    }
    attachments.hidden = !files.length;
    syncAction();
  }
  picker.addEventListener("change", () => { addFiles([...picker.files]); picker.value = ""; });
  editor.addEventListener("dragover", event => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  });
  editor.addEventListener("drop", event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    addFiles([...event.dataTransfer.files]);
  });
  input.addEventListener("mousedown", event => {
    // Keep the current selection when the user opens the menu elsewhere in the field.
    if (event.button === 2 && document.activeElement === input && input.selectionStart !== input.selectionEnd) {
      event.preventDefault();
    }
  });
  input.addEventListener("contextmenu", event => {
    event.preventDefault();
    input.focus();
    void api.showManagerEditMenu(input.selectionStart !== input.selectionEnd);
  });
  input.addEventListener("paste", event => {
    const pasted = Array.from(event.clipboardData?.files ?? []);
    if (!pasted.length) return;
    if (!event.clipboardData.getData("text/plain")) event.preventDefault();
    addFiles(pasted);
  });
  input.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (mention && ["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(event.key) && !event.shiftKey) {
      event.preventDefault();
      if (event.key === "Escape") {
        dismissedMention = mention.key;
        closeMentions();
      } else if (event.key === "Enter" || event.key === "Tab") {
        chooseMention(mentionIndex);
      } else {
        const count = mention.tasks.length;
        highlightMention((mentionIndex + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
      }
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!hasDraft() && !editor.matches("[data-open], [data-pinned]")) openChat();
      else editor.requestSubmit();
    }
  });
  editor.refreshQueue();
  return editor;
}

function scheduleDay(weekday) {
  return new Date(Date.UTC(1970, 0, 4 + weekday)).toLocaleDateString(localization.locale, { weekday: "long", timeZone: "UTC" });
}

function scheduleMonth(month, day) {
  return new Date(Date.UTC(2024, month - 1, day ?? 1)).toLocaleDateString(localization.locale,
    { month: "long", ...(day === undefined ? {} : { day: "numeric" }), timeZone: "UTC" });
}

function scheduleInterval(minutes, unitDisplay) {
  const hours = minutes % 60 === 0;
  return new Intl.NumberFormat(localization.locale, { style: "unit", unit: hours ? "hour" : "minute", unitDisplay })
    .format(hours ? minutes / 60 : minutes);
}

function schedulePauseIndicator() {
  const indicator = element("span", undefined, "task-schedule-pause task-stat");
  indicator.title = t("ui.schedule_paused");
  indicator.setAttribute("role", "img");
  indicator.setAttribute("aria-label", indicator.title);
  indicator.append(icon("debug-pause"));
  return indicator;
}

function scheduleLabel({ time, weekday, everyMinutes, dayOfMonth, month }) {
  if (everyMinutes === 60) return t("ui.every_hour_15c9e542");
  if (everyMinutes !== undefined) return t("ui.interval_e33d1556") + " · " + scheduleInterval(everyMinutes, "long");
  if (month !== undefined) return t("ui.yearly_8b5f6767") + " · " + scheduleMonth(month, dayOfMonth) + " · " + time;
  if (dayOfMonth !== undefined) return t("ui.monthly_276a90cb") + " · " +
    t("ui.day_f258ac8f") + dayOfMonth + " · " + time;
  return (weekday === undefined ? t("ui.daily_18136c90") : scheduleDay(weekday)) + " · " + time;
}

function taskEditor(task) {
  const canSetSchedule = ["draft", "ready", "blocked"].includes(task.status);
  const saved = task.schedule;
  const every = saved?.everyMinutes;
  const today = new Date();
  const mode = !saved ? "none" : every === 60 ? "hourly" : every !== undefined ? (every % 60 === 0 ? "hours" : "minutes") :
    saved.month !== undefined ? "yearly" : saved.dayOfMonth !== undefined ? "monthly" : saved.weekday === undefined ? "daily" : "weekly";
  const editor = form("editor", () => (t("ui.edit_task_9d346400")), [
    { name: "title", label: () => (t("ui.title_6365986f")), required: true, value: task.title },
    { name: "description", label: () => (t("ui.description_b4571c10")), type: "area", value: task.description },
    { name: "criteria", label: () => (t("ui.acceptance_criteria_one_per_line_5b09fa14")), type: "area",
      value: task.criteria.join("\n") },
    { name: "tags", label: () => (t("ui.tags_comma_separated_d9e75f27")), value: task.tags.join(", ") },
    { name: "priority", label: () => (t("ui.priority_b114c9b5")), value: task.priority,
      options: ["low", "normal", "high", "urgent"].map(value => [value, priorityName(value)]) },
    { name: "dueDate", label: () => (t("ui.due_date_d764b025")), type: "date", value: task.dueDate ?? "" },
    ...(canSetSchedule ? [
      { name: "scheduleMode", label: () => (t("ui.schedule_dadf83ce")), value: mode, options: [
        ["none", t("ui.no_schedule_b2eefabd")], ["hourly", t("ui.every_hour_15c9e542")],
        ["minutes", t("ui.every_n_minutes_9203a97e")], ["hours", t("ui.every_n_hours_4561039a")],
        ["daily", t("ui.daily_at_a_set_time_14f74f4e")], ["weekly", t("ui.weekly_at_a_set_time_f22bc85c")],
        ["monthly", t("ui.monthly_276a90cb")], ["yearly", t("ui.yearly_8b5f6767")],
      ] },
      { name: "scheduleInterval", label: () => (t("ui.interval_e33d1556")), type: "number", value: mode === "hours" ? every / 60 : mode === "minutes" ? every : 1 },
      { name: "scheduleTime", label: () => (t("ui.local_time_0e59cd18")), type: "time", value: saved?.time ?? "" },
      { name: "scheduleDay", label: () => (t("ui.day_of_week_29b15d5a")), value: String(saved?.weekday ?? today.getDay()),
        options: [1, 2, 3, 4, 5, 6, 0].map(day => [String(day), scheduleDay(day)]) },
      { name: "scheduleMonth", label: () => (t("ui.month_ac4f9d49")), value: String(saved?.month ?? today.getMonth() + 1),
        options: Array.from({ length: 12 }, (_, index) => [String(index + 1), scheduleMonth(index + 1)]) },
      { name: "scheduleDate", label: () => (t("ui.day_of_month_93059e4b")), type: "number", value: saved?.dayOfMonth ?? today.getDate() },
    ] : []),
    { name: "note", label: () => (t("ui.reason_for_change_148dfb0c")) },
  ], () => (t("ui.save_7eea8139")), async values => {
    const data = {
      title: values.title, description: values.description, criteria: lineList(values.criteria),
      tags: values.tags.split(",").map(tag => tag.trim()).filter(Boolean), priority: values.priority,
      dueDate: values.dueDate || null,
      actor: "user", revision: task.revision, ...(values.note ? { note: values.note } : {}),
    };
    if (canSetSchedule) {
      const { scheduleMode, scheduleTime, scheduleDay, scheduleMonth, scheduleDate, scheduleInterval: interval } = values;
      const schedule = {
        none: null, hourly: { everyMinutes: 60 }, minutes: { everyMinutes: Number(interval) }, hours: { everyMinutes: 60 * Number(interval) },
        daily: { time: scheduleTime }, weekly: { time: scheduleTime, weekday: Number(scheduleDay) },
        monthly: { time: scheduleTime, dayOfMonth: Number(scheduleDate) },
        yearly: { time: scheduleTime, dayOfMonth: Number(scheduleDate), month: Number(scheduleMonth) },
      }[scheduleMode];
      if (schedule?.time !== saved?.time || schedule?.weekday !== saved?.weekday || schedule?.everyMinutes !== saved?.everyMinutes ||
          schedule?.dayOfMonth !== saved?.dayOfMonth || schedule?.month !== saved?.month) {
        data.schedule = schedule;
      }
    }
    const updated = await command("update", task.id, data);
    if (updated) await showTask(updated.id);
  });
  if (!canSetSchedule) return;
  const { scheduleMode, scheduleInterval: interval, scheduleTime: time, scheduleDay: day, scheduleMonth: month, scheduleDate: date } = editor.elements;
  interval.min = "1";
  date.min = "1";
  const showFields = () => {
    const mode = scheduleMode.value;
    interval.parentElement.hidden = interval.disabled = mode !== "minutes" && mode !== "hours";
    time.parentElement.hidden = time.disabled = !["daily", "weekly", "monthly", "yearly"].includes(mode);
    day.parentElement.hidden = day.disabled = mode !== "weekly";
    month.parentElement.hidden = month.disabled = mode !== "yearly";
    date.parentElement.hidden = date.disabled = mode !== "monthly" && mode !== "yearly";
    date.max = mode === "yearly" ? String(new Date(2024, Number(month.value), 0).getDate()) : "31";
    interval.required = !interval.disabled;
    time.required = !time.disabled;
    date.required = !date.disabled;
  };
  scheduleMode.addEventListener("change", showFields);
  month.addEventListener("change", showFields);
  showFields();
}

function taskAgentAssignment(task, role) {
  const assigned = task.agents?.[role] ?? (role === "executor" ? task.execution : undefined) ?? frame.board?.settings[role];
  if (!assigned) return;
  const provider = assigned.provider === "kimi" ? "Kimi" : "Codex";
  const model = assigned.model || t("agents.provider_default");
  const override = task.agents?.[role] ? " · " + t("agents.override") : "";
  return { role, text: t("agents.role." + role) + ": " + provider + " · " + model +
    (assigned.effort ? " · " + assigned.effort : "") + override };
}

function openTaskSheet(task) {
  openSheet("task", task.id + (task.title ? " · " + task.title : ""));
  const runStatus = element("span", undefined, "task-agent-run muted");
  runStatus.id = "task-agent-run";
  renderAgentRunStatus(runStatus, task);
  byId("sheet-title").append(runStatus);
  const lane = lanes.find(([state]) => state === task.status);
  const status = manualBoard() ? manualColumns().find(c => c.id === task.status)?.name ?? task.status : lane ? t(lane[1]) : task.status;
  const metadata = [status, task.priority && priorityName(task.priority), task.updatedAt && shortDate(task.updatedAt)].filter(Boolean);
  if (metadata.length) body.append(element("p", metadata.join(" · "), "muted"));
  if (!manualBoard()) {
    const assignments = element("div", undefined, "task-agent-assignments");
    for (const role of ["manager", "executor", "reviewer"]) {
      const assignment = taskAgentAssignment(task, role);
      if (assignment) assignments.append(element("span", assignment.text, "task-agent-assignment"));
    }
    if (assignments.childNodes.length) body.append(assignments);
  }
}

function stateLabel(done, text, taskId = taskInSheet?.id) {
  const label = element("div", undefined, "task-state-label");
  const state = icon(done ? "check" : "circle");
  state.removeAttribute("aria-hidden");
  state.setAttribute("role", "img");
  bindLocalized(state, "aria-label", () => done ? t("ui.completed_a863c619") : t("ui.pending_f3563d6f"), true);
  label.append(state, chatText(text, { taskId }));
  return label;
}

function syncReviewHeading(heading, task) {
  const kind = reviewCheckId(task) ? "linked" : task.reviewStop.kind;
  if (heading.dataset.kind !== kind) {
    heading.dataset.kind = kind;
    bindLocalized(heading, "textContent", () => t("review_stop." + kind));
  }
}

function taskBriefSections(task) {
  const current = frame.board?.tasks.find(card => card.id === task.id);
  const stop = current?.reviewStop;
  if (stop) {
    const heading = element("h3");
    heading.id = "review-request-heading";
    syncReviewHeading(heading, current);
    const request = element("section", undefined, "sheet-section");
    request.append(
      heading,
      element("p", stop.reason, "review-request"),
    );
    body.append(request);
  }
  taskDescription(task.description, task.id);
  const subtasks = task.subtasks?.map(item => stateLabel(item.done, item.title, task.id));
  section(() => t("ui.subtasks_b409bda5"), subtasks);
  const criteria = task.criteria?.map(criterion => chatText(criterion, { taskId: task.id }));
  section(() => t("ui.acceptance_criteria_7e3779c2"), criteria);
  if (task.writePlan) {
    const target = task.git?.target ?? task.writePlan.target;
    const label = () => t("ui.planned_edits") + (target ? " · " + target : "");
    const entry = file => element("span", [file.id, file.path, file.area].filter(Boolean).join(" · "));
    section(label, task.writePlan.files.map(entry));
    section(() => t("ui.shared_edit_paths"), task.writeWarnings?.map(entry));
  }
}

function reviewAttemptsDetails(id, open) {
  const details = element("details", undefined, "task-details");
  details.id = "task-review-attempts";
  const content = element("div");
  details.append(element("summary", () => t("ui.review_attempts")), content);
  details.addEventListener("toggle", async () => {
    if (!details.open || content.childNodes.length) return;
    const status = element("p", () => t("ui.loading_2ad65fd8"), "muted");
    status.setAttribute("role", "status");
    content.append(status);
    const result = await api.command("metrics", id).catch(error => ({ ok: false, error }));
    if (!details.isConnected) return;
    if (!result.ok) {
      bindLocalized(status, "textContent", () => t("ui.could_not_load_statistics_f6605b49") + boardError(result.error));
      content.append(button(() => t("ui.retry_loading_d44dbc69"), () => {
        content.replaceChildren();
        details.dispatchEvent(new Event("toggle"));
      }, "quiet"));
      return;
    }
    const rounds = result.data.reviews.filter(round => round.reviewerAttempts.length);
    content.replaceChildren();
    if (!rounds.length) {
      content.append(element("p", () => t("ui.no_data_24fdb418"), "muted"));
      return;
    }
    for (const round of rounds) {
      content.append(element("h4", () => t("ui.submission_1577a02d") + " · " + shortDate(round.submittedAt)));
      const list = element("ol");
      for (const attempt of round.reviewerAttempts) {
        const row = element("li");
        row.append(element("span", () => t("ui.review_attempt_duration", {
          duration: (attempt.durationMs / 1000).toLocaleString(localization.locale, { maximumFractionDigits: 3 }),
        })));
        if (attempt.tokens !== null) {
          row.append(element("span", () => " · " + t("ui.review_attempt_tokens", {
            tokens: attempt.tokens.toLocaleString(localization.locale),
          })));
        }
        if (attempt.tokensIncomplete) {
          row.append(element("span", () => " · " + t("ui.partial_accounting_3e4cdf56"), "muted"));
        }
        if (attempt.tokensConflict) {
          row.append(element("span", () => " · " + t("ui.token_usage_conflict"), "muted"));
        }
        if (attempt.tokensAttributionUncertain) {
          row.append(element("span", () => " · " + t("ui.review_attempt_tokens_uncertain"), "muted"));
        }
        list.append(row);
      }
      content.append(list);
    }
  });
  details.open = open;
  return details;
}

async function showBoardTask(board, id) {
  const result = await api.followBoardReference(frame.project, board);
  if (!result.ok) {
    notice(boardError(result.error));
  } else if (frame.project === result.data.project) {
    await showTask(id);
  }
}

function syncTaskLane(task) {
  const cards = frame.board?.tasks;
  const current = cards?.find(card => card.id === task.id);
  if (!current || current.createdAt !== task.createdAt || current.revision >= task.revision ||
      current.status === task.status || !["draft", "ready"].includes(task.status)) {
    return;
  }

  // Details can beat the watch event. Keep history out of the compact board.
  const { status, revision, updatedAt, draftDiscussion, draftConfirmed, awaitingAnswer, questionAudience } = task;
  const latest = {
    ...current, status, revision, updatedAt, draftDiscussion, draftConfirmed, awaitingAnswer, questionAudience,
    historyLength: task.history.length,
  };
  frame.board.tasks = cards.map(card => card === current ? latest : card);
  render();
}

const pendingApprovals = new Set();

async function approveFromSheet(task, control) {
  const project = frame.project;
  const key = project + "\0" + task.id;
  const request = taskSheetRequest;
  const current = () => request === taskSheetRequest && project === frame.project &&
    sheet.open && sheetKind === "task" && taskInSheet === task;
  if (!current() || control.disabled || pendingApprovals.has(key)) return;
  pendingApprovals.add(key);
  control.disabled = true;
  let approved = false;
  try {
    const result = await api.command("approve", task.id, { revision: task.revision }, project);
    if (!current()) return;
    if (!result.ok) {
      notice(boardError(result.error));
      return;
    }
    approved = true;
    notice();
    syncTaskLane(result.data);
    if (current()) await showTask(task.id, false, undefined, true, 3);
  } catch (error) {
    if (current()) notice(error.message);
  } finally {
    pendingApprovals.delete(key);
    if (!approved) control.disabled = false;
  }
}

async function showTask(id, dialogue = false, source, retryStale = true, approvalReads = Infinity) {
  const request = ++taskSheetRequest;
  const project = frame.project;
  const isCurrentRequest = () => request === taskSheetRequest && project === frame.project && sheet.open && sheetKind === "task";
  const activeAtRequest = frame.board?.tasks.find(card => card.id === id);
  const archivedAtRequest = frame.board?.archived?.find(card => card.id === id);
  const refresh = sheet.open && sheetKind === "task" && taskInSheet?.id === id;
  if (!refresh) {
    const card = activeAtRequest ?? archivedAtRequest;
    const preview = card && (!source?.task.createdAt || source.task.createdAt === card.createdAt) ? card : { id };
    taskInSheet = undefined;
    openTaskSheet(preview);
    taskBriefSections(preview);
    body.scrollTop = 0;
  }
  const oldRetry = byId("task-retry-load");
  const close = byId("close-sheet");
  if (oldRetry && document.activeElement === oldRetry) close.focus({ preventScroll: true });
  oldRetry?.remove();
  byId("task-details-load-error")?.remove();
  byId("task-details-loading")?.remove();
  const loading = element("span", () => t("ui.loading_task_details_35f0b01e"), "muted");
  loading.id = "task-details-loading";
  loading.setAttribute("role", "status");
  close.before(loading);

  let result;
  for (let delay = 150; ; delay = Math.min(delay * 2, 2000)) {
    approvalReads--;
    result = await api.command("show", id, undefined, project).catch(error => ({
      ok: false, error: { code: "IO_ERROR", message: error.message ?? String(error) },
    }));
    if (!isCurrentRequest()) return;
    if (result.ok || result.error.code !== "BOARD_BUSY" || !approvalReads) break;
    await new Promise(resolve => setTimeout(resolve, delay));
    if (!isCurrentRequest()) return;
  }
  loading.remove();
  if (source && ((!result.ok && result.error.code === "TASK_NOT_FOUND") ||
      (result.ok && source.task.createdAt && result.data.createdAt !== source.task.createdAt))) {
    sheet.close();
    windowNotice(t("notifications.taskUnavailable", { id }), "AI Taskboard");
    return;
  }
  if (result.ok) {
    const task = result.data;
    const current = frame.board?.tasks.find(card => card.id === id);
    const archived = frame.board?.archived?.find(card => card.id === id);
    const archiveChanged = archived && (
      archived.updatedAt !== archivedAtRequest?.updatedAt ||
      JSON.stringify(archived.tags) !== JSON.stringify(archivedAtRequest?.tags)
    );
    const activeChanged = current && (
      current.createdAt !== task.createdAt || current.revision > task.revision ||
      (current !== activeAtRequest && (current.historyLength ?? current.history?.length) > task.history.length)
    );
    if (activeChanged || archiveChanged || (refresh && task.revision < taskInSheet.revision)) {
      if (retryStale && approvalReads) return showTask(id, dialogue, source, false, approvalReads);
      result = { ok: false, error: { code: "REVISION_CONFLICT", message: "The task changed. Read it again before retrying." } };
    }
  }
  if (!result.ok) {
    const approved = Number.isFinite(approvalReads);
    const error = element("div", () => [
      approved && t("ui.task_approved_b9a6d14e"), boardError(result.error), result.error.code,
    ].filter(Boolean).join(" · "), "notice");
    error.id = "task-details-load-error";
    error.setAttribute("role", "status");
    byId("sheet-notice").after(error);
    const retry = button(() => t("ui.retry_loading_d44dbc69"), () => {
      if (isCurrentRequest()) return showTask(id, dialogue, source, true, approved ? 3 : Infinity);
    }, "quiet");
    retry.id = "task-retry-load";
    close.before(retry);
    return;
  }
  const task = result.data;
  syncTaskLane(task);
  const scroll = refresh ? body.scrollTop : 0;
  const previousMail = refresh ? byId("expert-team-mail") : undefined;
  const focusedMail = previousMail?.firstElementChild === document.activeElement;
  const discussionHandoff = refresh ? byId("task-side").firstElementChild?.discussionHandoff : undefined;
  const previousWork = refresh && taskInSheet.codexThreadId === task.codexThreadId
    ? byId("task-side").firstElementChild?.snapshotWork()
    : undefined;
  const focusedChat = refresh && document.activeElement.id === "task-chat-input" ? document.activeElement : undefined;
  const openDetails = new Set(refresh ? [...body.querySelectorAll(".task-details[open]")].map(details => details.id) : []);
  taskInSheet = task;
  openTaskSheet(task);
  if (task.status === "blocked" && task.blocked) body.append(blockerBanner(task.blocked));
  const waitState = frame.board?.tasks.find(card => card.id === task.id)?.acceptanceWaitUnchanged;
  if (waitState === true && task.acceptanceWait) {
    body.append(acceptanceWaitDetails(task.acceptanceWait, openDetails.has("acceptance-wait-diagnostics")));
  }
  if (showUnconfirmedLaunch(task)) {
    const explanation = element("p", () => t("ui.unconfirmed_executor_launch"), "muted");
    explanation.id = "task-unconfirmed-launch";
    body.append(explanation);
  }
  savedChangesSection(task, task.savedChanges);
  if (!manualBoard()) {
    const { daily } = dailySection(() => daily.isConnected, id);
    daily.open = openDetails.has(daily.id);
    body.append(checkHistory(project, id, openDetails.has("check-history")), daily);
  }
  if (task.tags.length) {
    const tags = element("div", undefined, "task-tags");
    tags.id = "task-sheet-tags";
    tags.append(...tagBadges(task.tags));
    body.append(tags);
  }
  if (task.milestone) {
    const { repository, number, title } = task.milestone;
    body.append(button(() => t("ui.github_milestone_11d33bfa") + " · " + title,
      () => api.openLink("https://github.com/" + repository + "/milestone/" + number), "quiet task-milestone-link"));
  }
  taskBriefSections(task);
  if (task.tokenUsage?.reports.some(report => report.reviewTiming)) {
    body.append(reviewAttemptsDetails(task.id, openDetails.has("task-review-attempts")));
  }
  if (!manualBoard() && !task.expertStage) expertTeamSection(task, previousMail?.open ?? false);
  if (!manualBoard()) {
    if (task.expertStage) body.append(button(task.expertStage.parentId, () => showTask(task.expertStage.parentId), "quiet"));
  }
  if (task.submissionRecovery) {
    const { phase, reason, nextAt } = task.submissionRecovery;
    section(() => t("ui.submission_1577a02d"), [phase, reason, nextAt].filter(Boolean).join(" · "));
  } else if (task.status === "in_progress") {
    section(() => t("ui.submission_1577a02d"), t("ui.result_not_submitted_61369662"));
  }
  section(() => (t("ui.progress_d4dff843")), task.summary);
  section(() => (t("ui.next_step_09895a4d")), task.nextStep);
  if (task.dependencies?.length) {
    const waiting = new Set(task.unfinishedDependencies);
    const names = new Map([...(frame.board?.tasks ?? []), ...(frame.board?.archived ?? [])]
      .map(entry => [entry.id, entry.title]));
    const label = waiting.size ? t("ui.blocked_by_dependencies_07f97df3") :
      t("ui.task_dependencies_496b3742");
    section(label, task.dependencies.map(id => stateLabel(!waiting.has(id),
      id + (names.has(id) ? " · " + names.get(id) : ""))));
  }
  if (task.execution) {
    section(() => (t("ui.execution_settings_aceb50d5")), task.execution.model + " · " +
      (task.execution.effort ?? t("ui.provider_default_69f2d8eb")));
  }
  if (task.schedule) {
    const schedule = [scheduleLabel(task.schedule)];
    if (task.schedule.paused) schedule.push(schedulePauseIndicator());
    if (!task.schedule.paused && task.status === "ready" && !task.unfinishedDependencies?.length) {
      schedule.push(t("ui.next_run_c1b8ce6d") + " · " + shortDate(task.schedule.nextAt));
    }
    section(() => (t("ui.schedule_dadf83ce")), schedule);
  }
  showSubmissionResult(task.result, body, task);
  showTaskArtifacts(task, body, openDetails.has("task-review-files") || openDetails.has("accepted-materials"));
  if (task.git) showTaskGit(task.git, openDetails.has("task-git"));
  if (task.attachments.length) {
    const images = task.attachments.filter(isImageAttachment);
    const previous = selectedCover(task, images)?.file ?? "";
    if (manualBoard() && (images.length > 1 || (images.length === 1 && !previous)) && !frame.board?.archived.some(entry => entry.id === task.id)) {
      const label = element("label", undefined, "task-cover-setting");
      label.append(element("span", () => t("ui.card_cover_43d5cce6")));
      const picker = element("select");
      if (!previous) {
        const none = localizedOption(t("ui.no_cover_9544aee1"), "");
        none.disabled = true;
        picker.append(none);
      }
      picker.append(...images.map(file => localizedOption(file.name, file.file)));
      picker.value = previous;
      picker.addEventListener("change", protect(async () => {
        picker.disabled = true;
        try {
          const updated = await command("attachment-cover", task.id, { file: picker.value, revision: task.revision });
          if (updated && taskInSheet?.id === task.id && sheetKind === "task") await showTask(task.id);
          if (!updated) picker.value = previous;
        } finally {
          picker.disabled = false;
        }
      }));
      label.append(picker);
      body.append(label);
    }
    const chatFiles = new Set(task.history.flatMap(event => event.chat?.files ?? []));
    const cardAttachments = task.attachments.filter(file => !chatFiles.has(file.file));
    const cardImages = cardAttachments.filter(isImageAttachment);
    const downloads = element("div", undefined, "sheet-actions");
    for (const attachment of cardAttachments) {
      const index = cardImages.indexOf(attachment);
      if (index >= 0) {
        const view = button("", () => openImagePreview(task.id, cardImages, index), "quiet");
        view.append(icon("search"));
        controlLabelForIcon(view, () => t("ui.view_7aa05de3") + attachment.name);
        downloads.append(view);
      }
      downloads.append(taskAttachmentButton(task.id, attachment));
    }
    if (downloads.childElementCount) body.append(downloads);
  }
  const actions = element("div", undefined, "sheet-actions");
  const act = async (name, input) => {
    const result = await command(name, task.id, { revision: task.revision, ...input });
    if (result && sheet.open && sheetKind === "task" && taskInSheet?.id === task.id) await showTask(task.id);
  };
  if (task.schedule && !["done", "cancelled"].includes(task.status)) {
    actions.append(button(() => t(task.schedule.paused ? "ui.resume_schedule" : "ui.pause_schedule"),
      () => act("update", { schedulePaused: !task.schedule.paused })));
  }
  if (task.status === "draft") {
    const approval = draftApprovalState(task);
    if (approval === "discussion") {
      const phase = draftDiscussionPhase(task.draftDiscussion);
      const label = task.questionAudience === "manager" ? "task_question.approval_waiting_for_manager" :
        task.questionAudience === "owner" ? "task_question.approval_blocked" :
        phase === "recovering" ? "draft_discussion.recovering_" + task.draftDiscussion.reason :
        phase ? "draft_discussion." + phase : "draft_discussion.confirmation_required";
      body.append(element("p", () => t(label, { reason: task.draftDiscussion?.reason }), "muted"));
      if (task.questionAudience === "manager" && task.draftManagerQuestionText) {
        body.append(element("p", task.draftManagerQuestionText));
      }
      if (task.questionAudience !== "manager") {
        actions.append(button(() => t("task_question.open_dialogue_button"), () => showTask(task.id, true)));
      }
    } else if (approval === "ready") {
      const approve = button(() => t("ui.approve_535c27a7"), () => approveFromSheet(task, approve), "primary");
      approve.id = "task-approve";
      actions.append(approve);
    }
  }
  if (["ready", "in_progress", "blocked", "review", "cancelled"].includes(task.status) ||
      (task.status === "done" && !manualBoard())) {
    actions.append(button(() => t("ui.return_to_draft_ccd17679"), () => act("return-to-draft")));
  }
  if (task.workingDirectory) {
    const directory = element("section", undefined, "sheet-section");
    const location = element("p", () => t("ui.working_directory_b37ab351") + " · ");
    location.append(element("code", task.workingDirectory));
    directory.append(location);
    body.append(directory);
  }
  if (task.status === "review") {
    const reviewLabel = task.result?.noChanges
      ? t("ui.review_result_74026356")
      : t("ui.review_changes_da4882b7");
    actions.append(button(reviewLabel, () => showReview(task), "primary"));
    actions.append(button(() => t("ui.request_changes_d5a65360"), () => noteTask(task, "request-changes")));
  }
  if (task.git?.worktree) actions.append(button(() => t("ui.open_worktree_c2f75966"), async () => {
    const result = await api.openWorktree(task.id);
    if (!result.ok) notice(boardError(result.error));
  }));
  if (!["done", "cancelled"].includes(task.status)) {
    if (manualBoard()) actions.append(button(() => t("ui.edit_c25be9fb"), () => taskEditor(task)));
    else actions.append(button(() => t("ui.cancel_task_e9e056a5"), () => noteTask(task, "cancel"), "danger"));
  }
  if (manualBoard()) {
    const history = task.history.filter(event => event.action === "manual-move");
    if (history.length) {
      const details = element("details", undefined, "task-details");
      details.append(element("summary", "История перемещений"));
      for (const event of history) details.append(element("p", `${shortDate(event.at)} · ${event.text}`));
      body.append(details);
    }
    const label = element("label", "Переместить дело");
    const select = element("select");
    for (const column of manualColumns()) {
      const option = element("option", column.name + (column.terminal ? " (завершение)" : ""));
      option.value = column.id; select.append(option);
    }
    select.value = task.status;
    select.addEventListener("change", protect(() => act("manual-move", { to: select.value })));
    label.append(select); actions.prepend(label);
  }
  const codexAction = codexTaskAction(task);
  if (codexAction) actions.append(codexAction);
  body.append(actions);
  const side = byId("task-side");
  const questionSource = source?.kind === "taskQuestion";
  const sequence = questionSource ? source.questionSequence : undefined;
  replaceTaskSide(taskChat(task, discussionHandoff, previousWork, sequence));
  side.hidden = false;
  if (dialogue) {
    const found = side.firstChild.openDialogue(questionSource);
    if (!found) {
      side.querySelector(".task-dialogue").focus({ preventScroll: true });
      if (questionSource) notice(t("notifications.questionUnavailable"));
    }
  }
  body.scrollTop = scroll;
  if (focusedMail && !dialogue) {
    byId("expert-team-mail")?.firstElementChild.focus({ preventScroll: true });
  }
  if (focusedChat && byId("task-chat-input")) {
    byId("task-chat-input").focus({ preventScroll: true });
    byId("task-chat-input").setSelectionRange(focusedChat.selectionStart, focusedChat.selectionEnd);
  }
}

async function showCheckLog(container, project, id, query, fallback) {
  const log = element("pre");
  container.append(log);
  const load = async () => {
    const result = await api.command("check-log", id, query, project);
    if (!result.ok) {
      log.append(result.error.code + " · " + result.error.message);
      if (fallback && !query.offset) {
        log.append("\n" + fallback.output);
      }
      return;
    }
    const { output, offset, nextOffset, ...info } = result.data;
    if (!offset) {
      const { command, platform, stage, durationMs, outcome, exitCode, reason, ...metadata } = info;
      log.append(command + " · " + platform + "\n");
      const status = [stage, durationMs + " ms", outcome];
      if (exitCode !== null) status.push("exit=" + exitCode);
      if (reason && reason !== outcome && reason !== outcome + " exit=" + exitCode) status.push(reason);
      log.append(status.join(" · ") + "\n");
      for (const [key, value] of Object.entries(metadata)) {
        log.append(key + "=" + (typeof value === "object" ? JSON.stringify(value) : value) + "\n");
      }
      log.append("\n");
    }
    log.append(output);
    if (nextOffset !== undefined) {
      query = { runId: info.runId, offset: nextOffset };
      const more = button(() => t("checks.more"), () => {
        more.remove();
        return load();
      }, "quiet");
      container.append(more);
    }
  };
  await load();
}

function checkHistory(project, id, open) {
  const details = taskDetails("check-history", () => t("checks.title"), () => t("checks.log"), open);
  const content = element("div", undefined, "integration-checks");
  details.append(content);
  details.addEventListener("toggle", async () => {
    content.replaceChildren();
    if (!details.open) {
      return;
    }
    const list = element("div");
    content.append(list);
    const result = await api.command("check-log", id, {}, project);
    if (!result.ok) {
      list.append(result.error.code + " · " + result.error.message);
      return;
    }
    const view = element("div");
    const display = query => {
      const page = element("div");
      view.replaceChildren(page);
      return showCheckLog(page, project, id, query);
    };
    const lastError = button(() => t("checks.lastError"), () => display({ lastError: true }), "quiet");
    if (!result.data.runs.length) {
      list.append(element("p", () => t("server.history_empty")));
      list.append(lastError, view);
      return;
    }
    const select = element("select");
    select.setAttribute("aria-label", t("checks.title"));
    for (const run of result.data.runs) {
      const label = [new Date(run.started).toLocaleString(), run.stage, run.name, run.outcome,
        run.decision, run.runId, run.attempt].filter(Boolean).join(" · ");
      const option = element("option", label);
      option.value = run.runId;
      select.append(option);
    }
    list.append(select, button(() => t("checks.log"), () => display({ runId: select.value }), "quiet"), lastError, view);
  });
  return details;
}

function taskDetails(id, title, hint, open) {
  const details = element("details", undefined, "task-details");
  details.id = id;
  details.open = open;
  const header = element("summary", undefined, "task-details-header");
  const arrow = element("i", undefined, "codicon codicon-chevron-right");
  arrow.setAttribute("aria-hidden", "true");
  header.append(arrow, element("span", title));
  if (hint) header.append(element("span", hint, "task-details-hint"));
  details.append(header);
  return details;
}

function resultCounts(added, removed) {
  const counts = element("span", undefined, "result-counts");
  if (added === null) {
    counts.append(element("span", () => t("result.binary"), "muted"));
  } else {
    counts.append(element("span", "+" + added, "result-added"), element("span", "−" + removed, "result-removed"));
  }
  return counts;
}

function showResultFiles(task, target) {
  if (!task.git || !["review", "done"].includes(task.status)) return;
  const files = task.resultFiles;
  const area = element("section", undefined, "sheet-section task-result-files");
  target.append(area);
  if (!files?.length) {
    area.append(element("p", () => files || task.result?.noChanges
      ? t("ui.submitted_without_git_changes_f0133a15") : t("result.unknown"), "muted"));
    return;
  }
  const error = element("div", undefined, "muted");
  error.setAttribute("role", "status");
  async function open(path) {
    error.textContent = "";
    const result = await api.taskResult(task.id, task.revision, path);
    if (!area.isConnected) return;
    if (!result.ok) {
      error.textContent = (path ? path + " · " : "") + t("ui.could_not_open_the_file_check_its_path_and_acces_fb6cdc80");
      return;
    }
    if (!result.data) return;
    const { content, status } = previewDialog(path ?? t("result.view"));
    releaseLocalizedTree(status);
    content.replaceChildren(path
      ? chatText(result.data.markdown, { taskId: task.status === "review" ? task.id : undefined, source: result.data.source })
      : renderReviewDiff(result.data.diff));
  }
  if (files.length > 1) {
    const summary = element("div", undefined, "result-summary");
    const added = files.reduce((sum, file) => sum + (file.added ?? 0), 0);
    const removed = files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
    summary.append(element("strong", () => t("result.total", { count: files.length })), resultCounts(added, removed));
    area.append(summary);
  }
  const list = element("div");
  function appendFiles(start, end) {
    for (const file of files.slice(start, end)) {
      const row = button(undefined, () => open(file.path), "quiet task-result-file");
      row.disabled = file.status === "D";
      const label = file.status === "D" ? "result.deleted" : file.status === "A" ? "result.created" : "result.modified";
      row.append(element("span", file.path, "result-path"), element("span", () => t(label), "muted"),
        resultCounts(file.added, file.removed));
      list.append(row);
    }
  }
  appendFiles(0, 3);
  const actions = element("div", undefined, "result-actions");
  if (files.length > 3) {
    let expanded = false;
    const toggle = button("", () => {
      expanded = !expanded;
      if (expanded) {
        appendFiles(3);
      } else {
        while (list.childElementCount > 3) {
          releaseLocalizedTree(list.lastElementChild);
          list.lastElementChild.remove();
        }
      }
      update();
    }, "quiet");
    function update() {
      toggle.setAttribute("aria-expanded", String(expanded));
      bindLocalized(toggle, "textContent", () => expanded ? t("result.collapse") : t("result.more", { count: files.length - 3 }));
    }
    update();
    actions.append(toggle);
  }
  actions.append(button(() => t("result.view"), () => open(), "quiet"));
  area.append(list, actions, error);
}

function showAcceptedMaterials(task, target, open) {
  const area = taskDetails("accepted-materials", () => t("materials.accepted"),
    () => activityCount(task.materials.length, "file"), open);
  const content = element("div", undefined, "task-details-content accepted-materials");
  const retention = task.result?.retention;
  if (retention) {
    content.append(element("p", () => t(retention.treeMatches === false ? "materials.different" : "materials.origin")));
    const { files, ...metadata } = retention;
    content.append(element("pre", JSON.stringify(metadata, null, 2)));
  }
  for (const { source, sha256, bytes, available, retained } of task.materials) {
    const row = element("div");
    row.append(element("strong", source), element("small", "SHA-256 " + sha256));
    if (retained) row.append(element("span", bytes + " B"));
    content.append(row);
    if (!available) {
      row.append(element("p", () => t("materials.missing"), "muted"));
      continue;
    }
    if (!retained) row.append(element("span", () => t("materials.temporary")));
    const preview = element("div");
    const request = (format, offset) => command("accepted-artifact", task.id, {
      revision: task.revision, source, sha256, format, offset,
    });
    const view = async (offset = 0) => {
      const result = await request(/\.png$/i.test(source) ? "png" : "text", offset);
      if (!result) return;
      if (result.pngBase64) {
        const image = element("img");
        image.src = "data:image/png;base64," + result.pngBase64;
        image.alt = source;
        preview.replaceChildren(image);
      } else {
        preview.replaceChildren(element("pre", result.text));
        if (result.nextOffset !== undefined) {
          preview.append(button(() => t("materials.more"), () => view(result.nextOffset), "quiet"));
        }
      }
    };
    row.append(button(() => t("ui.view_7aa05de3").trim(), () => view(), "quiet"),
      button(() => t("materials.download"), async () => {
        const result = await request("base64");
        if (!result) return;
        const link = element("a");
        link.download = source.split("/").at(-1);
        link.href = "data:application/octet-stream;base64," + result.base64;
        link.click();
      }, "quiet"), preview);
  }
  area.append(content);
  target.append(area);
}

function showTaskArtifacts(task, target = body, open = false) {
  if (task.materials?.length) showAcceptedMaterials(task, target, open);
  const retention = task.result?.retention;
  const repair = task.acceptanceRepair;
  const picking = task.status === "review" && (!repair || repair.phase === "checking" ||
    (repair.phase === "failed" && retention?.needsConfirmation));
  const artifacts = task.artifacts ?? [];
  if (!artifacts.length && !(picking && retention?.needsConfirmation)) {
    return;
  }
  const count = () => activityCount(artifacts.length, "file");
  const area = taskDetails("task-review-files", () => t("ui.review_materials_92f4029c"), count, open);
  const content = element("div", undefined, "task-details-content");
  const groups = [
    [/\.(?:json|xml|html?|md|txt)$/i, t("ui.reports_and_documents_5658d1c1")],
    [/\.(?:log|out)$/i, t("ui.logs_c537772c")],
    [/\.(?:ps1|sh|bat|cmd|py|mjs|js)$/i, t("ui.scripts_7464d20e")],
    [/\.(?:sha256|sha512|sha1|md5)$/i, t("ui.checksums_7770b10e")],
    [/.*/, t("ui.other_files_27b7b593")],
  ];
  const entries = artifacts.map(artifact => ({ ...artifact, name: artifact.source.split(/[\\/]/).at(-1) }));
  const choices = new Map();
  const byName = Map.groupBy(entries, entry => entry.name);
  const byGroup = Map.groupBy(entries, entry => groups.find(([pattern]) => pattern.test(entry.name)));
  const reveal = t("ui.show_in_folder_b28477b9");
  for (const group of groups) {
    const files = byGroup.get(group);
    if (!files) continue;
    const list = element("ul", undefined, "task-review-files");
    for (const { name, source, sha256 } of files) {
      const link = button("", async () => {
        const result = await api.revealArtifact(task.id, source, sha256);
        if (!result.ok) notice(boardError(result.error));
      }, "quiet task-review-file");
      link.title = source + "\nSHA-256 " + sha256;
      const label = element("span", name, "task-review-file-name");
      const evidence = task.result?.artifactEvidence?.find(entry => entry.source === source && entry.sha256 === sha256);
      if (evidence) label.append(element("small", evidence.output));
      const matching = byName.get(name);
      if (matching.length > 1) {
        const directory = source.slice(0, -name.length);
        const repeatedPath = matching.filter(entry => entry.source === source).length > 1;
        const version = repeatedPath ? sha256.slice(0, 12) : "";
        label.append(element("small", [directory, version].filter(Boolean).join(" · ")));
      }
      link.append(label, element("span", reveal, "task-review-file-action"));
      const row = element("li");
      if (picking) {
        const choice = element("input");
        choice.type = "checkbox";
        choice.checked = Boolean(retention?.files.some(file => file.source === source && file.sha256 === sha256));
        choice.setAttribute("aria-label", source);
        choices.set(source, choice);
        row.className = "material-choice";
        row.append(choice);
      }
      row.append(link);
      list.append(row);
    }
    content.append(element("h3", group[1]), list);
  }
  if (picking) {
    const label = element("label");
    const parameters = element("textarea");
    parameters.value = JSON.stringify(retention?.calculation ?? {}, null, 2);
    parameters.placeholder = '{"parameters": {}, "generation": 1, "configHash": "...", "command": "..."}';
    label.append(element("span", () => t("materials.parameters")), parameters);
    const save = button(() => t("materials.keep"), async () => {
      let calculation;
      try {
        calculation = JSON.parse(parameters.value || "{}");
        if (!calculation || typeof calculation !== "object" || Array.isArray(calculation)) throw new SyntaxError();
      } catch {
        notice(t("materials.invalid"));
        parameters.focus();
        return;
      }
      const sources = [...choices].filter(([, choice]) => choice.checked).map(([source]) => source);
      const updated = await command("retain-artifacts", task.id, { revision: task.revision, sources, calculation });
      if (updated && taskInSheet?.id === task.id) await showTask(task.id);
    });
    content.append(label, save);
  }
  area.append(content);
  target.append(area);
}

function showTaskGit(git, open) {
  const area = taskDetails("task-git", t("ui.git_details_fba72c7b"),
    git.target?.replace(/^refs\/heads\//, ""), open);
  const info = element("dl", undefined, "task-details-content task-git-info");
  const fields = [
    [t("ui.target_branch_ee9809a9"), git.target],
    [t("ui.task_worktree_59613a98"), git.worktree],
    [t("ui.submitted_commit_7227319d"), git.submission?.sha],
    [t("ui.acceptance_commit_6a6295e9"), git.accepted],
  ];
  for (const [label, value] of fields) {
    if (!value) continue;
    const item = element("dd");
    item.append(element("code", value));
    info.append(element("dt", label), item);
  }
  if (!info.childElementCount) return;
  area.append(info);
  body.append(area);
}

function taskAttachmentButton(id, attachment, kind) {
  const download = button(attachment.name + " / " + attachment.bytes + " B", async () => {
    const result = await api.saveAttachment(id, attachment.file, attachment.name);
    if (!result.ok) notice(boardError(result.error));
  }, kind);
  download.prepend(icon(attachment.link ? "link-external" : "cloud-download"));
  return download;
}

function noteTask(task, action) {
  const comment = action === "comment";
  form("note", () => (comment ? t("ui.add_comment_9058117e") : t("ui.reason_927778b8")), [
    { name: "note", label: () => (comment ? t("ui.comment_15031549") : t("ui.reason_927778b8")), type: "area", required: true },
  ], () => (t("ui.save_7eea8139")), async ({ note }) => {
    const saved = await command(action, task.id, {
      revision: task.revision, actor: "user", [comment ? "text" : "reason"]: note,
    });
    if (saved) await showTask(task.id);
  });
}

function savedChangesSection(task, saved, pending = false) {
  if (!saved) return;
  const area = element("section", undefined, "sheet-section");
  area.append(element("h3", () => t("ui.saved_local_changes_3b78b116")));
  if (saved.restored) {
    area.append(element("p", () => t("ui.restored_to_a90084ee") + saved.restored.path));
  } else {
    const restore = async destination => {
      const result = await command("restore-changes", task.id, { revision: task.revision, destination });
      if (result) await showTask(task.id);
    };
    const actions = element("div", undefined, "sheet-actions");
    if (!pending) {
      const target = task.git.target.replace(/^refs\/heads\//, "");
      actions.append(button(() => t("ui.restore_in_15dbe6f3") + target, () => restore("target")));
    }
    actions.append(button(() => t("ui.restore_in_a_separate_worktree_194c39a7"), () => restore("worktree")));
    area.append(actions);
  }
  body.append(area);
}

async function showAcceptedTask(task) {
  await showTask(task.id);
  const messages = [];
  if (task.localChangesWarning) messages.push(boardError(task.localChangesWarning));

  if (messages.length) notice(messages.join("\n"));
}

function acceptanceWaitDetails(wait, open = false) {
  const section = element("div", undefined);
  section.id = "acceptance-local-wait";
  const status = element("p", () => t("ui.acceptance_wait_local_changes"));
  status.setAttribute("role", "status");
  section.append(status);
  if (wait.paths.length) section.append(element("p", wait.paths.join(", "), "muted"));
  section.append(element("p", () => t("ui.acceptance_wait_local_changes_help"), "muted"));
  const details = taskDetails("acceptance-wait-diagnostics", () => t("ui.acceptance_wait_diagnostics"), undefined, open);
  details.append(element("pre", JSON.stringify(wait.error, null, 2), "task-details-content"));
  section.append(details);
  return section;
}

function expertReassessmentStatus(id, revision, missing) {
  const section = element("section", undefined, "sheet-section");
  section.id = "expert-reassessment-status";
  const status = element("p", () => t(missing ? "ui.expert_reassessment_blocked" : "ui.expert_reassessment_waiting"), "muted");
  status.setAttribute("role", "status");
  const help = missing ? "ui.expert_reassessment_blocked_help" : "ui.expert_reassessment_auto_help";
  section.append(status, element("p", () => t(help), "muted"));
  if (missing) section.append(element("p", missing, "muted"));
  if (missing) {
    const retry = button(() => t("ui.retry_expert_reassessment"), async () => {
      retry.disabled = true;
      try {
        const result = await api.retryExpertReassessment(id, revision);
        status.textContent = result.ok ? t("ui.expert_reassessment_queued") : boardError(result.error);
      } finally {
        retry.disabled = false;
      }
    });
    section.append(retry);
  }
  return section;
}

async function showReview(task, messageDraft, acceptanceError) {
  if (task.acceptanceRepair) {
    if (task.acceptanceRepair.phase === "failed" && !task.result) {
      const request = ++taskSheetRequest;
      const project = projectGeneration;
      const reply = await api.command("show", task.id).catch(() => undefined);
      if (request !== taskSheetRequest || project !== projectGeneration || !sheet.open) {
        return;
      }
      if (!reply?.ok || reply.data.revision !== task.revision || reply.data.createdAt !== task.createdAt) {
        await showTask(task.id);
        return;
      }
      task = { ...task, result: reply.data.result, artifacts: reply.data.artifacts };
    }
    taskInSheet = task;
    const editor = form("review", () => t("ui.review_result_29ed25fb"), [], () => t("ui.cancel_4c6dcc32"), async () => {
      const cancelled = await command("accept", task.id, { revision: task.revision, cancelRepair: true });
      if (cancelled) sheet.close();
    });
    const currentCard = frame.board?.tasks.find(entry => entry.id === task.id);
    const card = currentCard?.acceptanceRepair && currentCard.revision >= task.revision ? currentCard : task;
    const status = element("p", acceptanceRepairStatus(card), "muted");
    status.id = "acceptance-repair-status";
    if (card.acceptanceRepair?.phase === "checking" && card.questionAudience) {
      editor.before(button(() => t("task_question.open_dialogue_button"), () => showTask(task.id, true)));
    }
    if (card.expertPlanPending) {
      editor.before(expertReassessmentStatus(task.id, card.revision, card.expertPlanMissing));
    }
    const retry = button(() => t("ui.retry_review"), () => api.retryReview(task.id));
    retry.id = "acceptance-repair-retry";
    retry.hidden = !frame.routingRetries?.[task.id]?.policyRefusal;
    editor.before(status, retry);
    body.append(button(() => t("ui.work_activity_e01957b7"), () => showTask(task.id)));
    if (task.result?.retention?.needsConfirmation && task.acceptanceRepair.phase === "failed") {
      showTaskArtifacts(task, body, true);
      return;
    }
    if (task.acceptanceRepair.phase !== "failed") {
      return;
    }

    status.before(element("h3", () => t("ui.previous_repair")));
    const request = taskSheetRequest;
    const project = projectGeneration;
    const current = () => request === taskSheetRequest && project === projectGeneration &&
      sheet.open && sheetKind === "review" && taskInSheet === task;
    const loading = element("p", () => t("ui.loading_2ad65fd8"), "muted");
    editor.before(loading);
    const result = await api.command("review", task.id).catch(error => ({ ok: false, error }));
    if (!current()) {
      return;
    }
    loading.remove();
    const refresh = button(() => t("ui.check_again_8ea75e16"), () => showReview(task));
    if (!result.ok) {
      editor.before(element("p", boardError(result.error)), refresh);
      return;
    }
    const { revision, target, targetHead, submitted, stale, merge, canRecheckRepair, expertPlanPending } = result.data;
    if (revision !== task.revision) {
      await showTask(task.id);
      return;
    }
    editor.before(element("p", () => t("ui.repair_snapshot", {
      target, head: targetHead, submitted,
    })));
    if (stale || !merge || merge.status === "unchecked") {
      editor.before(element("p", () => stale
        ? t("ui.the_task_worktree_changed_submit_it_again_6605626c")
        : t("ui.repair_unchecked")), refresh);
      return;
    }
    if (merge.status === "conflict") {
      editor.before(element("p", () => t("ui.repair_conflicts")));
      const files = element("ul");
      for (const path of merge.paths) {
        files.append(element("li", path));
      }
      editor.before(files);
    } else {
      editor.before(element("p", () => t("ui.repair_clean")));
    }
    editor.before(refresh);
    if (!canRecheckRepair || expertPlanPending) {
      return;
    }
    const resume = button(() => t("ui.continue_06e52fca"), async () => {
      if (!current() || resume.disabled) {
        return;
      }
      resume.disabled = true;
      const reply = await api.command("accept", task.id, {
        recheckRepair: true, revision, targetHead,
      }).catch(error => ({ ok: false, error }));
      if (!current()) {
        return;
      }
      if (reply.ok) {
        await showReview({ ...task, ...reply.data });
      } else {
        editor.before(element("p", boardError(reply.error)));
      }
    }, "primary");
    editor.before(resume);
    return;
  }
  const generation = projectGeneration;
  let loading;
  if (!sheet.open || sheetKind !== "review" || taskInSheet?.id !== task.id) {
    taskInSheet = undefined;
    openSheet("review", () => t("ui.review_result_29ed25fb"));
    loading = element("p", () => t("ui.loading_2ad65fd8"), "muted");
    loading.setAttribute("role", "status");
    body.append(loading);
    body.scrollTop = 0;
  }
  const request = ++taskSheetRequest;
  const result = await api.command("review", task.id).catch(error => ({ ok: false, error }));
  if (generation !== projectGeneration || request !== taskSheetRequest || !sheet.open) return;
  if (!result.ok) {
    notice(boardError(result.error), [t("ui.reviewing_task_2b6829f2"), task.id, projectName()].join(" · "));
    loading?.replaceWith(button(() => t("ui.retry_loading_d44dbc69"), () => showReview(task, messageDraft, acceptanceError)));
    return;
  }
  notice();
  const review = result.data;
  task = { ...task, revision: review.revision, result: review.result };
  taskInSheet = task;
  const hybrid = review.reviewMode === "reviewer-human";
  const canAccept = !review.expertPlanPending && !review.pendingModeChanged &&
    (!hybrid || review.pending || review.awaitingHumanAcceptance);
  const decision = { revision: review.revision, targetHead: review.targetHead, reviewModeVersion: review.reviewModeVersion };
  const showReviewStatus = editor => {
    const card = frame.board?.tasks.find(entry => entry.id === task.id);
    if (card?.acceptanceWaitUnchanged === true && card.acceptanceWait) {
      editor.before(acceptanceWaitDetails(card.acceptanceWait));
    }
    if (!canAccept) editor.querySelector("button[type=submit]").disabled = true;
    if (review.expertPlanPending) {
      editor.before(expertReassessmentStatus(task.id, review.revision, review.expertPlanMissing));
      return;
    }
    if (!hybrid || review.pendingModeChanged) return;
    editor.before(element("p", () => t(canAccept ? "ui.awaiting_human_acceptance" : "ui.awaiting_reviewer_approval"), "muted"));
  };
  if (review.noChanges) {
    const editor = form("review", () => (t("ui.review_result_29ed25fb")), [], () => (t("ui.accept_e596557e")), async () => {
      const accepted = await command("accept", task.id, decision);
      if (accepted && generation === projectGeneration) await showAcceptedTask(accepted);
    });
    section(() => (t("ui.acceptance_criteria_7e3779c2")), task.criteria);
    showSubmissionResult(review.result);
    showTaskArtifacts(task);
    body.prepend(element("p", () => t("ui.submitted_without_git_changes_f0133a15"), "muted"));
    body.append(editor);
    showReviewStatus(editor);
    if (review.stale) {
      notice(t("ui.the_task_worktree_changed_submit_it_again_6605626c"));
      editor.querySelector("button[type=submit]").disabled = true;
    }
    return;
  }
  const local = review.localChanges;
  const editor = form("review", () => (t("ui.review_changes_07438d12")), [
    { name: "message", label: () => (t("ui.acceptance_commit_message_dea3218b")), type: "area",
      value: messageDraft ?? review.message, required: true },
  ], () => (t("ui.accept_e596557e")), async ({ message }) => {
    const result = await api.command("accept", task.id, {
      ...decision, message,
    });
    if (generation !== projectGeneration) return;
    if (!result.ok && result.error.code === "ACCEPTANCE_CANCELLED") return;
    if (result.ok) {
      if (result.data.status === "review") {
        await showTask(task.id);
      } else await showAcceptedTask(result.data);
    } else {
      if (sheetKind === "review" && taskInSheet?.id === task.id) await showReview(task, message, result.error);
      else notice(boardError(result.error), [t("ui.accepting_task_39473c27"), task.id, projectName()].join(" · "));
    }
  });
  showReviewStatus(editor);
  if (review.pendingModeChanged) {
    editor.before(element("p", () => t("ui.recover_interrupted_acceptance_hint"), "muted"));
    editor.before(button(() => t("ui.recover_interrupted_acceptance"), async () => {
      const recovered = await command("accept", task.id, { revision: review.revision, cancelPending: true });
      if (recovered?.status === "done") await showAcceptedTask(recovered);
      else if (recovered) {
        await showTask(task.id);
        if (recovered.localChangesWarning) notice(boardError(recovered.localChangesWarning));
      }
    }));
  }
  const diff = renderReviewDiff(review.diff);
  const caption = element("p", review.target + " · " + review.mode + " · " + review.submitted.slice(0, 12), "muted");
  body.prepend(caption, diff);
  const submittedResult = document.createDocumentFragment();
  showSubmissionResult(review.result, submittedResult);
  showTaskArtifacts(task, submittedResult);
  editor.before(submittedResult);
  if (local && !review.pending) {
    const overlap = new Set(local.overlaps);
    const changes = element("section", undefined, "sheet-section");
    changes.append(element("h3", () => t("ui.local_changes_in_the_target_worktree_6c472a81")));
    changes.append(element("p", local.path, "muted"));
    const list = element("ul");
    for (const path of local.paths) {
      list.append(element("li", () => path + (overlap.has(path) ? t("ui.also_changed_by_the_task_f67b08b8") : "")));
    }
    changes.append(list);
    changes.append(element("p", () => local.token
      ? t("ui.your_local_changes_will_remain_in_the_worktree_a_3fea9d42")
      : t("ui.the_current_git_state_prevents_automatic_preserv_a9fb58c6")));
    editor.before(changes);
    if (!local.token) editor.querySelector("button[type=submit]").disabled = true;
  }
  savedChangesSection(task, review.savedChanges, review.pending);
  const conflict = review.merge?.status === "conflict" ? { code: "MERGE_CONFLICT", details: { paths: review.merge.paths } } :
    acceptanceError?.code === "MERGE_CONFLICT" && acceptanceError.details?.targetHead === review.targetHead ? acceptanceError : undefined;
  if (conflict) {
    const input = JSON.stringify({ revision: task.revision, resolveConflicts: true });
    const prompt = [
      t("ui.resolve_conflicts_in_task_ff6b0c1e") + task.id + ".",
      t("ui.use_ai_taskboard_c846ccf1") + "start " + task.id + " --stdin " +
        t("ui.with_json_input_e1a266ab") + input + ".",
      t("ui.resolve_the_conflicts_in_the_task_worktree_run_t_20e7434e"),
    ].join("\n");
    body.append(button(() => t("ui.copy_request_for_agent_867df7ad"), async () => {
      await navigator.clipboard.writeText(prompt);
      notice(t("ui.request_copied_6c774d2f"));
    }));
  }
  if (review.stale && !review.pending) {
    notice(t("ui.the_task_worktree_changed_submit_it_again_6605626c"));
    body.querySelector("button[type=submit]").disabled = true;
  } else if (conflict || (acceptanceError && acceptanceError.code !== "EXPERT_PLAN_STALE")) {
    notice(boardError(conflict ?? acceptanceError));
  }
  if (canAccept) body.append(button(() => t("ui.use_an_existing_acceptance_commit_90cb1c90"), () => {
    form("review", () => (t("ui.existing_acceptance_commit_d9e22415")), [
      { name: "commit", label: () => (t("ui.full_commit_sha_79b43d04")), required: true },
    ], () => (t("ui.verify_and_accept_541b58d4")), async ({ commit }) => {
      const accepted = await command("accept", task.id, { ...decision, commit });
      if (accepted) await showAcceptedTask(accepted);
    });
    body.prepend(element("p", review.target, "muted"));
  }));
}

function providerAuthSettings(section, namespace, profileLabel, apiLabel, apply) {
  const modeLabel = element("label", () => t(namespace + ".mode"));
  const mode = element("select");
  mode.append(localizedOption(profileLabel, "profile"), localizedOption(apiLabel, "api"));
  modeLabel.append(mode);
  const keyLabel = element("label", () => t(namespace + ".key"));
  const key = element("input");
  key.type = "password";
  key.autocomplete = "off";
  key.spellcheck = false;
  key.maxLength = 512;
  keyLabel.append(key);
  const feedback = element("p", undefined, "muted");
  feedback.setAttribute("role", "status");
  let applying = false;
  function showKey() {
    keyLabel.hidden = mode.value !== "api";
    if (keyLabel.hidden) key.value = "";
  }
  async function submit() {
    if (applying) return;
    applying = true;
    const credential = mode.value === "api" ? key.value : "";
    key.value = "";
    mode.disabled = key.disabled = true;
    try {
      const result = await apply(mode.value, credential);
      bindLocalized(feedback, "textContent", () => t(namespace + "." + result.outcome));
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      applying = false;
      mode.disabled = key.disabled = false;
    }
  }
  mode.addEventListener("change", () => {
    feedback.textContent = "";
    showKey();
    void submit();
  });
  key.addEventListener("change", () => void submit());
  showKey();
  section.append(modeLabel, keyLabel, feedback);
  return {
    get value() { return mode.value; },
    set value(value) { mode.value = value; showKey(); },
    set disabled(value) { mode.disabled = key.disabled = value; },
  };
}

function codexSettings() {
  const section = element("section", undefined, "provider-panel");
  section.append(element("h3", () => t("ui.codex_model_provider_f3e6e4a2")));
  const sandboxLabel = element("label", () => t("ui.windows_sandbox_cf9271b6"));
  const sandbox = element("select");
  sandbox.append(localizedOption("MXC", "mxc"), localizedOption("Elevated", "elevated"));
  sandboxLabel.append(sandbox);
  sandboxLabel.hidden = true;
  sandbox.addEventListener("change", () => update(() => api.setCodexWindowsSandbox(sandbox.value)));
  section.append(sandboxLabel);
  const auth = providerAuthSettings(section, "codexAuth", () => t("codexAuth.profile"), () => t("codexAuth.api"),
    async (mode, key) => {
      const result = await api.setCodexAuth(mode, key);
      await update(() => result.status ?? api.codexStatus(), false);
      return result;
    });
  body.append(section);

  let savedSandbox;
  async function update(load, syncMode = true) {
    sandbox.disabled = true;
    auth.disabled = true;
    try {
      const result = await load();
      savedSandbox = result.windowsSandbox;
      sandboxLabel.hidden = !savedSandbox;
      if (syncMode || result.authMode === auth.value) auth.value = result.authMode ?? "profile";
    } catch (error) {
      notice(error.message);
    } finally {
      if (savedSandbox) sandbox.value = savedSandbox;
      sandbox.disabled = false;
      auth.disabled = false;
    }
  }

  void update(api.codexStatus);
}

function kimiSettings() {
  const section = element("section", undefined, "provider-panel");
  section.append(element("h3", () => t("ui.kimi_model_provider_87a1c9d2")));
  const auth = providerAuthSettings(section, "kimiAuth", () => t("kimiAuth.profile"), () => t("kimiAuth.api"),
    async (mode, key) => {
      const result = await api.setKimiAuth(mode, key);
      await update(() => result.status ?? api.kimiStatus(), false);
      return result;
    });
  body.append(section);

  async function update(load, syncMode = true) {
    auth.disabled = true;
    try {
      const result = await load();
      if (syncMode || result.authMode === auth.value) auth.value = result.authMode ?? "profile";
    } catch (error) {
      notice(error.message);
    } finally {
      auth.disabled = false;
    }
  }

  void update(api.kimiStatus);
}

function roleModelSettings(role) {
  const section = element("section", undefined, "manager-model-settings");
  section.dataset.role = role;
  section.append(element("h3", () => t("agents.chain." + role)));
  const list = element("div", undefined, "form");
  list.setAttribute("role", "list");
  const fields = element("fieldset", undefined, "form");
  fields.disabled = true;
  const add = button(() => t("agents.add_model"), () => {
    appendEntry({ provider: "codex", model: "gpt-6.2-sol", effort: "medium" });
    save();
  });
  fields.append(list, add);
  section.append(fields);
  body.append(section);
  let dragged;
  let dropRow;
  const catalogs = { codex: [], kimi: [] };
  let saving = false;
  let dirty = false;
  const clearDrop = () => {
    if (dropRow) delete dropRow.dataset.queueDrop;
    dropRow = undefined;
  };
  const entries = () => [...list.querySelectorAll(".manager-model-row")].map(row => ({
    provider: row.querySelector('[name="provider"]').value,
    model: row.querySelector('[name="model"]').value.trim(),
    effort: row.querySelector('[name="effort"]').value,
  }));
  async function save() {
    if (saving) {
      dirty = true;
      return;
    }
    saving = true;
    try {
      await api.setRoleModelChain(role, entries());
    } catch (error) {
      notice(t("agents.save_failed") + " " + error.message);
    } finally {
      saving = false;
      if (dirty) {
        dirty = false;
        await save();
      }
    }
  }
  function move(row, target, after) {
    if (!target || row === target) return;
    if (after) target.after(row);
    else target.before(row);
    row.querySelector(".board-queue-handle").focus();
    save();
  }
  const dropTarget = event => {
    const row = event.target.closest(".manager-model-row");
    if (!dragged || row !== dragged && !list.contains(row) || !row) return;
    const bounds = row.getBoundingClientRect();
    return { row, after: event.clientY >= bounds.top + bounds.height / 2 };
  };
  list.addEventListener("dragover", event => {
    clearDrop();
    const target = dropTarget(event);
    if (!target || target.row === dragged) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    dropRow = target.row;
    dropRow.dataset.queueDrop = target.after ? "after" : "before";
  });
  list.addEventListener("dragleave", event => {
    if (!list.contains(event.relatedTarget)) clearDrop();
  });
  list.addEventListener("drop", event => {
    const target = dropTarget(event);
    clearDrop();
    if (!target) return;
    event.preventDefault();
    move(dragged, target.row, target.after);
  });
  function appendEntry(entry) {
    const row = element("div", undefined, "manager-model-row");
    row.setAttribute("role", "listitem");
    const handle = reorderHandle();
    handle.draggable = true;
    controlLabelForIcon(handle, () => t("agents.reorder"));
    handle.addEventListener("dragstart", event => {
      dragged = row;
      startReorderDrag(event, row, "manager-model");
    });
    handle.addEventListener("dragend", () => {
      dragged = undefined;
      clearDrop();
    });
    bindReorderKeys(handle, after => move(row, after ? row.nextElementSibling : row.previousElementSibling, after));
    const provider = element("select");
    provider.name = "provider";
    provider.setAttribute("aria-label", t("agents.provider"));
    provider.append(localizedOption("Codex", "codex"), localizedOption("Kimi", "kimi"));
    provider.value = entry.provider;
    const model = element("select");
    model.name = "model";
    model.required = true;
    model.setAttribute("aria-label", t("agents.model"));
    const effort = element("select");
    effort.name = "effort";
    effort.setAttribute("aria-label", t("agents.effort"));
    function syncEffort(saved = "") {
      const selected = catalogs[provider.value].find(candidate => candidate.id === model.value);
      const options = [...new Set([...(selected?.efforts ?? []), selected?.effort].filter(Boolean))];
      if (saved && !options.includes(saved)) options.push(saved);
      effort.replaceChildren(...options.map(value => localizedOption(value, value)));
      effort.value = saved || selected?.effort || options[0] || "";
      effort.disabled = !selected || !options.length;
    }
    function syncModel(saved = "") {
      const available = catalogs[provider.value];
      model.replaceChildren(...available.map(candidate => localizedOption(candidate.name, candidate.id)));
      if (saved && !available.some(candidate => candidate.id === saved)) {
        model.append(localizedOption(saved + " · " + t("ui.unavailable_31fb3a55"), saved));
        model.options[model.options.length - 1].disabled = true;
      }
      model.value = available.some(candidate => candidate.id === saved) ? saved : available[0]?.id ?? saved;
      syncEffort(saved === entry.model ? entry.effort : "");
    }
    provider.addEventListener("change", () => {
      syncModel();
      save();
    });
    model.addEventListener("change", () => {
      syncEffort();
      save();
    });
    effort.addEventListener("change", save);
    syncModel(entry.model);
    const remove = button(() => t("agents.remove"), () => {
      if (list.children.length === 1) return;
      const next = row.nextElementSibling ?? row.previousElementSibling;
      row.remove();
      next?.querySelector(".board-queue-handle")?.focus();
      save();
    }, "quiet");
    row.append(handle, provider, model, effort, remove);
    list.append(row);
    return row;
  }
  void Promise.all([
    Promise.resolve().then(() => api.chatModels()).catch(() => ({ ok: false })),
    Promise.resolve().then(() => api.kimiModels(frame.project)).catch(() => ({ ok: false })),
    Promise.resolve().then(() => api.roleModelChain(role)),
  ]).then(([codexResult, kimiResult, chain]) => {
    catalogs.codex = codexResult.ok ? codexResult.data : [];
    catalogs.kimi = kimiResult.ok ? kimiResult.data : [];
    for (const entry of chain) appendEntry(entry);
    fields.disabled = false;
  }).catch(error => notice(error.message));
}

function tagColorInput(value, label) {
  const control = element("span", undefined, "tag-color-input");
  const picker = element("input");
  picker.type = "color";
  picker.setAttribute("aria-label", label);
  const hex = element("input");
  hex.required = true;
  hex.pattern = "#[0-9a-fA-F]{6}";
  hex.spellcheck = false;
  hex.setAttribute("aria-label", label + " (HEX)");
  hex.title = "#RRGGBB";
  const set = color => {
    hex.value = color;
    picker.value = color;
  };
  set(value);
  hex.addEventListener("input", () => {
    if (hex.checkValidity()) picker.value = hex.value;
  });
  picker.addEventListener("change", () => {
    set(picker.value.toUpperCase());
    hex.dispatchEvent(new Event("change"));
  });
  control.append(hex, picker);
  return { control, hex, picker, set };
}

function renderTagMerge(tags) {
  const form = element("form", undefined, "tag-merge");
  const fields = element("fieldset");
  const choice = key => {
    const label = element("label");
    const select = element("select");
    select.required = true;
    select.append(new Option(t("tagMerge.choose"), ""));
    for (const { name } of tags) select.append(new Option(name, name));
    label.append(element("span", () => t(key)), select);
    fields.append(label);
    return select;
  };
  fields.append(element("legend", () => t("tagMerge.title")));
  const source = choice("tagMerge.source");
  const target = choice("tagMerge.target");
  const preview = element("button", () => t("tagMerge.preview"), "button");
  preview.type = "submit";
  fields.append(preview);

  const confirmation = element("div", undefined, "tag-merge-confirmation");
  confirmation.hidden = true;
  const count = element("p");
  count.setAttribute("role", "status");
  const cancel = element("button", () => t("tagMerge.cancel"), "button");
  const confirm = element("button", () => t("tagMerge.confirm"), "button");
  cancel.type = confirm.type = "button";
  confirmation.append(count, cancel, confirm);
  form.append(fields, confirmation);
  let plan;

  const reset = () => {
    plan = undefined;
    confirmation.hidden = true;
    fields.disabled = false;
    preview.focus();
  };
  const validate = () => {
    preview.disabled = !source.value || !target.value || source.value === target.value;
  };
  source.addEventListener("change", validate);
  target.addEventListener("change", validate);
  validate();
  cancel.addEventListener("click", reset);
  confirm.addEventListener("click", protect(async () => {
    if (!plan) return;
    confirm.disabled = cancel.disabled = true;
    try {
      await command("tag-merge", undefined, plan);
    } finally {
      confirm.disabled = cancel.disabled = false;
      if (form.isConnected) reset();
    }
  }));
  const prepare = protect(async () => {
    if (fields.disabled || preview.disabled) return;
    fields.disabled = true;
    const pair = { source: source.value, target: target.value };
    try {
      const result = await command("tag-merge-preview", undefined, pair);
      if (!result || !form.isConnected) return;
      plan = { ...pair, token: result.token };
      count.textContent = t("tagMerge.count", { count: result.count });
      confirmation.hidden = false;
      cancel.focus();
    } finally {
      if (!plan) fields.disabled = false;
    }
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    prepare();
  });
  return form;
}

function renderTagSettings(panel) {
  const focusedTag = panel.contains(document.activeElement) ? document.activeElement.dataset.tag : undefined;
  const add = element("form", undefined, "tag-create");
  const name = element("input");
  name.required = true;
  bindLocalized(name, "placeholder", () => t("ui.tag_name_931e4e21"));
  name.setAttribute("aria-label", name.placeholder);
  const color = tagColorInput("#6747A9", t("ui.new_tag_color_c25b655d"));
  const submit = element("button", () => t("ui.add_tag_19f3b654"), "button");
  submit.type = "submit";
  add.append(name, color.control, submit);
  add.addEventListener("submit", event => {
    event.preventDefault();
    void protect(async () => {
      submit.disabled = true;
      try {
        if (await command("tag-create", undefined, { name: name.value, color: color.hex.value })) name.value = "";
      } finally { submit.disabled = false; }
    })();
  });
  panel.replaceChildren(element("h3", () => t("ui.board_tags_3fd0e833")), add);
  const tags = [...boardTags.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (tags.length > 1) panel.append(renderTagMerge(tags));
  for (const tag of tags) {
    const row = element("div", undefined, "tag-setting");
    const badge = tagBadge(tag.name, tag.color);
    const { control, hex, picker, set } = tagColorInput(tag.color, tag.name);
    hex.dataset.tag = tag.name;
    hex.addEventListener("keydown", event => {
      if (event.key === "Enter" && hex.reportValidity()) hex.blur();
    });
    hex.addEventListener("change", protect(async () => {
      if (!hex.reportValidity()) return;
      hex.disabled = picker.disabled = true;
      try {
        const saved = await command("tag-color", undefined, { name: tag.name, color: hex.value });
        set(saved?.color ?? tag.color);
        if (saved?.color) badge.style.setProperty("--tag-color", saved.color);
      } finally { hex.disabled = picker.disabled = false; }
    }));
    row.append(badge, control);
    panel.append(row);
    if (tag.name === focusedTag) hex.focus();
  }
}

async function expertSettings() {
  const entries = await command("experts");
  if (!entries) return;
  openSheet("experts", () => t("experts.title"));
  const search = element("input", undefined, "expert-search");
  search.type = "search"; search.placeholder = t("experts.search"); search.setAttribute("aria-label", t("experts.search"));
  const list = element("div", undefined, "expert-list");
  const render = () => {
    const query = search.value.toLocaleLowerCase();
    list.replaceChildren(...entries.filter(expert => (expert.name + " " + expert.group + " " + expert.id).toLocaleLowerCase().includes(query))
      .map(expert => button(expert.name + " · " + expert.group + (expert.enabled ? "" : " · " + t("experts.disabled")), async () => {
        const full = await command("expert-get", undefined, { expertId: expert.id });
        if (full) editExpert(full, entries);
      }, "quiet")));
  };
  search.addEventListener("input", render);
  body.append(button(() => t("experts.new"), () => editExpert(undefined, entries)), search, list);
  render(); search.focus();
}

function editExpert(expert, entries) {
  const skills = structuredClone(expert?.skills ?? []);
  const expertId = expert?.id ?? "custom-" + crypto.randomUUID();
  const editor = form("expert-editor", expert?.name ?? (() => t("experts.new")), [
    { name: "name", label: () => t("experts.name"), value: expert?.name, required: true },
    { name: "group", label: () => t("experts.group"), value: expert?.group, required: true },
    { name: "enabled", label: () => t("experts.enabled"), type: "checkbox", value: expert?.enabled ?? true },
    { name: "prompt", label: () => t("experts.prompt"), type: "area", value: expert?.prompt, required: true },
  ], () => t("ui.save_settings_2173b7d7"), async values => {
    if (await command("expert-save", undefined, { ...values, id: expertId, skills,
      ...(expert ? { revision: expert.revision } : {}), requirements: expert?.requirements ?? [], limitations: expert?.limitations ?? "" })) {
      await expertSettings();
    }
  });
  const panel = element("section", undefined, "expert-skills");
  const render = () => {
    panel.replaceChildren(element("h3", () => t("experts.skills")));
    for (const skill of skills) {
      const row = element("div", undefined, "expert-skill");
      const label = element("label", () => t("experts.name"));
      const name = element("input"); name.value = skill.name; name.required = true;
      name.addEventListener("input", () => { skill.name = name.value; }); label.append(name); row.append(label);
      if (skill.library) row.append(button(() => t("experts.view"), async () => {
        const source = expert?.skills.some(s => s.id === skill.id) ? expert : entries.find(e => e.skills.some(s => s.id === skill.id));
        const value = source && await command("expert-skill", undefined, { expertId: source.id, skillId: skill.id });
        if (value && row.isConnected) {
          const preview = element("pre", value.content, "expert-skill-preview"); row.append(preview);
        }
      }, "quiet"));
      else {
        const label = element("label", () => t("experts.skill_content"));
        const content = element("textarea"); content.value = skill.content; content.required = true;
        content.addEventListener("input", () => { skill.content = content.value; }); label.append(content); row.append(label);
      }
      row.append(button(() => t("experts.remove"), () => { skills.splice(skills.indexOf(skill), 1); render(); }, "quiet"));
      panel.append(row);
    }
    panel.append(button(() => t("experts.add_skill"), () => {
      skills.push({ id: "skill-" + crypto.randomUUID(), name: t("experts.add_skill"), content: "" }); render();
    }, "quiet"));
  };
  render();
  const library = [...new Map(entries.flatMap(expert => expert.skills).filter(skill => skill.library).map(skill => [skill.library, skill])).values()];
  const choose = element("select"); choose.setAttribute("aria-label", t("experts.add_library"));
  for (const skill of library) { const option = element("option", skill.name); option.value = skill.id; choose.append(option); }
  const add = button(() => t("experts.add_library"), () => {
    const skill = library.find(skill => skill.id === choose.value);
    if (skill && !skills.some(s => s.id === skill.id)) { skills.push({ ...skill, library: skill.id }); render(); }
  }, "quiet");
  editor.querySelector('button[type="submit"]').before(panel, choose, add);
}

const taskExpertCatalog = new Map();
function expertRoleNames(project) {
  let catalog = taskExpertCatalog.get(project);
  if (!catalog) {
    const version = frame.board?.expertCatalogVersion;
    const names = api.command("experts").then(result => {
      if (!result.ok) throw new Error(boardError(result.error));
      if (taskExpertCatalog.get(project) !== catalog) return;
      return new Map(result.data.map(expert => [expert.id, expert.name]));
    }).catch(() => {
      if (taskExpertCatalog.get(project) === catalog) {
        taskExpertCatalog.delete(project);
      }
    });
    catalog = { names, version };
    taskExpertCatalog.set(project, catalog);
  }
  return catalog.names;
}

function expertAvatar(id, name) {
  const short = { "qa-engineer": "QA", "ux-designer": "UX", "ui-designer": "UI",
    "frontend-developer": "FE", "backend-developer": "BE" };
  const initials = short[id] ?? name.match(/[\p{L}\p{N}]+/gu)?.slice(0, 2).map(word => word[0]).join("").toUpperCase() ?? "?";
  const avatar = element("span", initials, "expert-avatar");
  avatar.style.setProperty("--expert-hue", [...id].reduce((hue, char) => (hue * 31 + char.codePointAt(0)) % 360, 0));
  avatar.setAttribute("aria-hidden", "true");
  return avatar;
}

function expertTeamSection(task, mailOpen) {
  const area = element("section", undefined, "expert-team");
  const project = frame.project;
  area.append(element("h3", () => t("experts.plan_title")));
  if (task.expertPlanReview) {
    area.append(element("p", () => t("experts.plan_reassessment"), "muted"));
    if (task.expertPlanReview.missing) {
      area.append(element("p", task.expertPlanReview.missing, "muted"));
    }
  }
  if (task.approvalRequirements?.length) {
    const reason = element("p", () => t("experts.approval_incomplete") + " " +
      task.approvalRequirements.map(field => t("experts.missing_" + field)).join(", ") + ".", "muted");
    reason.classList.add("expert-approval-requirements");
    area.append(reason);
  }
  const labels = new Map();
  const role = id => {
    const label = element("span", id?.replaceAll("-", " "));
    if (id) {
      if (!labels.has(id)) labels.set(id, []);
      labels.get(id).push(label);
    }
    return label;
  };
  const phases = element("div", undefined, "expert-team-phases");
  for (const phase of ["work", "review"]) {
    const plan = task.expertTeam?.[phase];
    const lead = phase === "work" && plan?.lead === undefined ? task.expertId : plan?.lead;
    const phaseArea = element("section", undefined, "expert-phase");
    const header = element("header", undefined, "expert-phase-header");
    header.append(element("h4", () => t(phase === "work" ? "experts.work_phase" : "experts.review_phase")));
    const assignment = element("div", undefined, "expert-lead");
    if (lead) assignment.append(expertAvatar(lead, lead), role(lead), element("span", () => t("experts.lead"), "muted"));
    else assignment.append(element("span", () => t("experts.no_lead"), "muted"));
    header.append(assignment);
    phaseArea.append(header);
    if (plan?.reason) {
      const reason = chatText(plan.reason, { taskId: task.id });
      reason.classList.add("expert-phase-reason");
      phaseArea.append(reason);
    }
    function appendCommandLimits(scope, key) {
      if (phase !== "work") {
        return;
      }
      for (const limit of task.skillCommandLimits ?? []) {
        if (limit.key !== key) {
          continue;
        }
        const command = scope.skillChecks[limit.skill].command;
        phaseArea.append(element("p", () => {
          const reason = limit.timeoutSeconds === 120 ? t("ui.board_default_cdea75f4") : limit.timeoutReason;
          return [limit.skill, command, t("checks.time") + " " + limit.timeoutSeconds, reason].join(" · ");
        }, "expert-phase-reason"));
      }
    }
    appendCommandLimits(plan);
    for (const stage of plan?.stages ?? []) {
      const state = task.expertStageStatus?.[phase]?.find(item => item.key === stage.key);
      const title = element("div", undefined, "expert-stage-row");
      const copy = element("span", undefined, "expert-stage-copy");
      copy.append(element("strong", stage.title), role(stage.expertId));
      title.append(expertAvatar(stage.expertId, stage.expertId), copy);
      if (state) {
        const status = element("span", () => t("experts.stage_" + state.state), "expert-stage-status");
        status.dataset.state = state.state;
        title.append(status);
      }
      phaseArea.append(title);
      appendCommandLimits(stage, stage.key);
    }
    const legacy = phase === "work" ? task.expertStages ?? [] : [];
    for (const stage of legacy) {
      const child = frame.board?.tasks.find(entry => entry.id === stage.taskId) ?? frame.board?.archived?.find(entry => entry.id === stage.taskId);
      const link = button("", () => showTask(stage.taskId), "quiet");
      link.append(stage.title + " · ", role(child?.expertId ?? stage.expertId));
      if (child) link.append(element("span", () => " · " + t("status." + child.status)));
      phaseArea.append(link);
    }
    if (!plan?.stages.length && !legacy.length) phaseArea.append(element("p", () => t("experts.no_stages"), "muted"));
    phases.append(phaseArea);
  }
  area.append(phases);
  let teamMail;
  if (task.history.some(event => event.expertMessage)) {
    const mail = element("details");
    mail.id = "expert-team-mail";
    mail.open = mailOpen;
    teamMail = expertTeamMail(task);
    mail.append(element("summary", () => t("experts.conversation")), teamMail);
    area.append(mail);
  }
  body.append(area);
  if (labels.size || teamMail?.setRoleNames) {
    area.refreshRoleNames = async () => {
      const names = await expertRoleNames(project);
      if (!names || !area.isConnected || frame.project !== project) return;
      for (const [id, nodes] of labels) {
        for (const label of nodes) {
          label.textContent = names.get(id) ?? id.replaceAll("-", " ");
        }
      }
      teamMail?.setRoleNames?.(names);
    };
    void area.refreshRoleNames();
  }
}

function expertTeamMail(task) {
  const log = element("section", undefined, "task-team-mail");
  if (task.expertStage) {
    log.append(button(task.expertStage.parentId, () => showTask(task.expertStage.parentId), "quiet"));
    return log;
  }
  const list = element("ol", undefined, "expert-conversation");
  const entries = [];
  const address = id => {
    const [phase, key] = id.split(":");
    const stage = task.expertTeam?.[phase]?.stages.find(item => item.key === key);
    if (stage) return { role: stage.expertId, name: stage.title };
    if (id === task.id) return { role: task.expertTeam?.work?.lead ?? task.expertId, name: t("ui.executor_92197b27") };
    if (id === "reviewer") return { role: task.expertTeam?.review?.lead, name: t("ui.reviewer_50c42665") };
    const child = task.expertStages?.find(stage => stage.taskId === id);
    if (child) return { role: child.expertId, name: child.title };
    const labels = { owner: "experts.owner", manager: "experts.manager", team: "experts.all" };
    return { name: Object.hasOwn(labels, id) ? t(labels[id]) : id };
  };
  task.history.forEach((event, index) => {
    if (!event.expertMessage) return;
    const { from, to, replyTo } = event.expertMessage;
    const sender = address(from);
    const recipient = address(to);
    const row = element("li", undefined, "expert-message");
    row.id = "team-message-" + (index + 1);
    const bubble = element("article", undefined, "expert-bubble");
    const header = element("div", undefined, "expert-bubble-header");
    const author = element("strong", sender.name, "expert-author");
    const route = element("small", undefined, "expert-recipient");
    const recipientLabel = element("span", recipient.name);
    route.append(icon("arrow-right"), recipientLabel);
    header.append(author);
    appendChatTime(header, event.at);
    bubble.append(header, route);
    if (replyTo && task.history[replyTo - 1]?.expertMessage) {
      const jump = button(() => t("experts.referenced_message") + " #" + replyTo, () => {
        const previous = list.querySelector("#team-message-" + replyTo);
        previous?.scrollIntoView({ block: "nearest" });
        previous?.focus({ preventScroll: true });
      }, "quiet expert-message-reference");
      bubble.append(jump);
    }
    bubble.append(chatText(event.text ?? "", { taskId: task.id }));
    const avatar = expertAvatar(sender.role ?? from, sender.name);
    row.tabIndex = -1;
    row.append(avatar, bubble);
    list.append(row);
    entries.push({ sender, recipient, author, recipientLabel, avatar });
  });
  if (!entries.length) log.append(element("p", () => t("experts.no_mail"), "muted"));
  else {
    log.append(list);
    log.setRoleNames = names => {
      for (const entry of entries) {
        const { sender, recipient, author, recipientLabel } = entry;
        const name = names.get(sender.role) ?? sender.name;
        if (author.textContent !== name) {
          author.title = sender.name === name ? "" : sender.name;
          author.textContent = name;
          const avatar = expertAvatar(sender.role, name);
          entry.avatar.replaceWith(avatar);
          entry.avatar = avatar;
        }
        const target = names.get(recipient.role);
        recipientLabel.textContent = target && target !== recipient.name ? target + " · " + recipient.name : recipient.name;
      }
    };
  }
  return log;
}

function projectOperations(project) {
  const section = element("details", undefined, "sheet-section");
  section.append(element("summary", () => t("backup.operations")));
  const form = element("div", undefined, "form");
  const select = element("select");
  select.setAttribute("aria-label", t("backup.operations"));
  const target = element("input");
  const targetLabel = element("label", "ID");
  targetLabel.append(target);
  const input = element("textarea");
  input.rows = 5;
  input.spellcheck = false;
  const inputLabel = element("label", "JSON");
  inputLabel.append(input);
  const output = element("pre", undefined, "task-details-content");
  output.setAttribute("role", "status");
  const operations = [
    ["recover-test-data", "", '{"manifest":{}}'],
    ["maintenance", "", "{}"],
    ["messages", "T-0001", '{"afterSequence":0}'],
    ["expert-inbox", "T-0001", '{"afterSequence":0}'],
    ["review-queue", "", "{}"],
    ["milestones", "", "{}"],
    ["doctor", "", '{"repair":false}'],
    ["doctor-stage-journal", "T-0001", '{"phase":"work","file":"","apply":false}'],
    ["cleanup-status", "T-0001", "{}"],
    ["cleanup", "T-0001", "{}"],
    ["comment", "T-0001", '{"revision":1,"text":""}'],
    ["tag-assign", "T-0001", '{"revision":1,"tags":[]}'],
    ["milestone", "T-0001", '{"revision":1,"milestone":{"repository":"","number":1}}'],
    ["expert-plan", "T-0001", '{"revision":1,"phase":"work","lead":"","reason":"","stages":[]}'],
    ["maintain", "", "{}"],
    ["worklog-migrate", "", "{}"],
    ["retry-checks", "T-0001", '{"revision":1,"recovery":"windows-wsl"}'],
    ["build", "T-0001", '{"executable":"","args":["{output}"]}'],
    ["server-import", "team", "{}"],
    ["server-import-chat", "team", '{"source":"","user":"","client":""}'],
    ["server-run", "team", '{"id":"","revision":1,"executable":"","args":[]}'],
    ["server-drain", "team", '{"executable":"","args":[]}'],
  ];
  for (const [action] of operations) {
    const option = element("option", action);
    option.value = action;
    select.append(option);
  }
  let preview;
  const runLabel = () => select.value === "recover-test-data" ? t("backup.checkManifest") : t("ui.continue_06e52fca");
  const run = button(runLabel, () => execute(false));
  const apply = button(() => t("backup.removeTestCards"), () => execute(true), "danger");
  function reset() {
    preview = undefined;
    apply.hidden = true;
    output.textContent = "";
  }
  function choose() {
    reset();
    const [, example, body] = operations[select.selectedIndex];
    target.value = "";
    target.placeholder = example;
    run.textContent = runLabel();
    targetLabel.hidden = !example;
    input.value = body;
    inputLabel.hidden = ["maintenance", "worklog-migrate", "server-import", "review-queue", "milestones", "cleanup-status"].includes(select.value);
  }
  async function execute(commit) {
    const action = select.value;
    const recovery = action === "recover-test-data";
    if (commit && (!recovery || preview !== input.value)) {
      reset();
      return;
    }
    reset();
    const controls = [select, target, input, run, apply];
    for (const control of controls) {
      control.disabled = true;
    }
    try {
      const payload = JSON.parse(input.value);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error("INVALID_INPUT · JSON");
      }
      if (recovery) {
        if (typeof payload.apply !== "boolean" && payload.apply !== undefined) {
          throw new Error("INVALID_INPUT · apply");
        }
        payload.apply = commit;
      }
      output.textContent = t("ui.loading_2ad65fd8");
      const reply = await api.command(action, target.value || undefined, payload, project);
      if (!section.isConnected || frame.project !== project) {
        return;
      }
      output.textContent = JSON.stringify(reply.ok ? reply.data : reply.error, null, 2);
      if (recovery && reply.ok && reply.data.dryRun === true) {
        preview = input.value;
        apply.hidden = false;
      }
    } catch (error) {
      output.textContent = error instanceof SyntaxError ? "INVALID_INPUT · " + error.message : error.message;
    } finally {
      for (const control of controls) {
        control.disabled = false;
      }
    }
  }
  select.onchange = choose;
  input.oninput = reset;
  target.oninput = reset;
  form.append(select, targetLabel, inputLabel, run, output, apply);
  section.append(form);
  choose();
  return section;
}

async function backupSettings() {
  openSheet("backups", () => t("backup.title"));
  const content = element("section", undefined, "form backup-form");
  const project = frame.board?.project;
  const path = element("p", "", "muted");
  const lastSuccess = element("p");
  const error = element("p");
  error.setAttribute("role", "status");
  const automatic = element("input");
  automatic.type = "checkbox";
  const automaticLabel = element("label", undefined, "form-checkbox");
  automaticLabel.append(automatic, element("span", () => t("backup.automatic")));
  const create = button(() => t("backup.create"), () => run(() => api.backupCreate()));
  const list = element("select");
  const label = element("label");
  label.append(element("span", () => t("backup.select")), list);
  const restore = button(() => t("backup.restore"), () => run(async () => {
    if (await api.backupRestore(list.value)) {
      if (content.isConnected) sheet.close();
    }
  }), "primary");
  const date = value => new Date(value).toLocaleString(localization.locale);
  let busy = false;

  function controls(disabled) {
    automatic.disabled = create.disabled = disabled || !project;
    restore.disabled = list.disabled = disabled || !list.value;
  }

  async function refresh() {
    const status = await api.backupStatus();
    if (!content.isConnected) return;
    path.textContent = t("backup.storage", { path: status.root });
    automatic.checked = status.nextAutomatic !== undefined;
    lastSuccess.textContent = status.lastSuccess
      ? t("backup.success", { date: date(status.lastSuccess) })
      : t("backup.noSuccess");
    error.textContent = status.error || "";
    const previous = list.value;
    list.replaceChildren(...status.backups.map(backup => {
      const option = element("option", date(backup.createdAt) + " · " + backup.project);
      option.value = backup.id;
      return option;
    }));
    if (!list.options.length) {
      const empty = element("option", t("backup.empty"));
      empty.value = "";
      list.append(empty);
    }
    if (status.backups.some(backup => backup.id === previous)) list.value = previous;
    controls(busy);
  }

  async function run(action) {
    busy = true;
    controls(true);
    let failure;
    try {
      await action();
    } catch (error) {
      failure = error.message;
    } finally {
      busy = false;
      if (content.isConnected) {
        await refresh();
        if (failure) error.textContent = failure;
      }
    }
  }

  automatic.addEventListener("change", protect(() => run(() => api.backupAutomatic(automatic.checked))));
  content.append(path);
  if (project) content.append(automaticLabel, create, lastSuccess);
  content.append(label, restore, error, element("p", () => t("backup.retention"), "muted"));
  if (project) {
    content.append(projectOperations(project));
  }
  body.append(content);
  controls(true);
  await refresh();
  const timer = setInterval(() => {
    if (!content.isConnected || !sheet.open) clearInterval(timer);
    else if (!busy) void refresh().catch(error => notice(error.message));
  }, 15_000);
}

function settings() {
  // The expert catalogue belongs to the selected board, including its overrides.
  const roles = [
    ["executor", () => t("limits.work")],
    ["reviewer", () => t("limits.review")],
  ];
  const editor = form("settings", () => (t("ui.application_settings_b131bcd2")),
    roles.map(([name, label]) => ({ name, label, type: "number", required: true })),
    () => (t("ui.save_limits_5ec81bed")), async values => {
      const result = await api.taskLimits(Object.fromEntries(Object.entries(values).map(([role, value]) => [role, Number(value)])));
      if (!result.ok) return notice(boardError(result.error));
      if (editor.isConnected) sheet.close();
    });
  editor.id = "agent-limits";
  editor.prepend(element("h3", () => t("limits.title")),
    element("p", () => t("ui.defaults_for_each_board_board_settings_can_overr_e97efc09"), "muted"));
  const inputs = [...editor.querySelectorAll('input[type="number"]')];
  const save = editor.querySelector('button[type="submit"]');
  for (const input of inputs) input.disabled = true;
  save.disabled = true;
  void api.taskLimits().then(result => {
    if (!editor.isConnected) return;
    if (!result.ok) return notice(boardError(result.error));
    for (const [index, [role]] of roles.entries()) {
      inputs[index].value = result.data[role];
      inputs[index].disabled = false;
    }
    save.disabled = false;
  }).catch(error => { if (editor.isConnected) notice(error.message); });
  const quotaPanel = element("section", undefined, "provider-panel");
  quotaPanel.append(element("h3", "Codex"));
  function quotaSwitch(id, label, checked, saveSetting) {
    const row = element("label", () => t(label));
    const input = element("input");
    input.type = "checkbox";
    input.id = id;
    input.checked = Boolean(checked);
    input.addEventListener("change", protect(async () => {
      input.disabled = true;
      try {
        if (!await saveSetting(input.checked)) {
          throw new Error(t("limits.pacing.save_failed"));
        }
      } catch (error) {
        input.checked = !input.checked;
        notice(error.message);
      } finally {
        input.disabled = false;
      }
    }));
    row.append(input);
    quotaPanel.append(row);
  }
  quotaSwitch("codex-quota-plan", "limits.pacing.label", frame.quotaPlan?.enabled,
    value => api.setQuotaPlan("Codex", value));
  quotaSwitch("pause-running-codex", "limits.pacing.pause_running", frame.pauseRunningCodex, api.pauseRunningCodex);
  body.append(quotaPanel);
  budgetSetting(body, "quota-reset-time", "limits.quota.reset_time", api.quotaResetTime, "time");
  budgetSetting(body, "common-codex-budget", "limits.common.setting", api.codexBudget);
  budgetSetting(body, "default-board-codex-budget", "limits.default.setting", api.defaultBoardBudget);
  appearanceSettings();
  body.append(button(() => t("backup.title"), backupSettings));
  codexSettings();
  kimiSettings();
  for (const role of ["manager", "executor", "reviewer"]) roleModelSettings(role);
  if (frame.board) body.append(button(() => t("experts.title"), () => expertSettings()));
}

function budgetSetting(body, id, label, saveLimit, type = "text") {
  const budget = element("form", undefined, "form");
  budget.id = id;
  const budgetLabel = element("label", () => t(label));
  const budgetInput = element("input");
  const schedule = type === "time";
  budgetInput.type = type;
  budgetInput.name = schedule ? "quotaResetTime" : "codexDailyTokens";
  if (schedule) budgetInput.required = true;
  else budgetInput.inputMode = "numeric";
  const budgetSave = element("button", () => schedule ? t("ui.save_settings_2173b7d7") : t("limits.common.save"), "button primary");
  budgetSave.type = "submit";
  budgetInput.disabled = budgetSave.disabled = true;
  budgetLabel.append(budgetInput);
  budget.append(budgetLabel, budgetSave);
  body.append(budget);
  const saveBudget = protect(async () => {
    if (budgetSave.disabled) return;
    budgetSave.disabled = true;
    try {
      const result = await saveLimit(budgetInput.value);
      if (schedule && result === false) return notice(t("limits.board.reset_time_invalid"));
      if (!schedule && !result.ok) return notice(boardError(result.error));
      if (budget.isConnected) sheet.close();
    } finally {
      budgetSave.disabled = false;
    }
  });
  budget.addEventListener("submit", event => {
    event.preventDefault();
    saveBudget();
  });
  void saveLimit().then(result => {
    if (!budget.isConnected) return;
    if (!schedule && !result.ok) return notice(boardError(result.error));
    budgetInput.value = schedule ? result : result.data ?? "";
    budgetInput.disabled = budgetSave.disabled = false;
  }).catch(error => { if (budget.isConnected) notice(error.message); });
}

function reorderHandle() {
  const handle = element("button", undefined, "button quiet board-queue-handle");
  handle.type = "button";
  handle.setAttribute("aria-keyshortcuts", "ArrowUp ArrowDown");
  handle.append(icon("gripper"));
  return handle;
}

function startReorderDrag(event, row, id) {
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", id);
  event.dataTransfer.setDragImage(row, 12, row.offsetHeight / 2);
}

function bindReorderKeys(handle, move) {
  handle.addEventListener("keydown", event => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    move(event.key === "ArrowDown");
  });
}

function appendProjectRules(project, before) {
  const form = element("form", undefined, "form");
  const label = element("legend", () => t("projectRules.label"));
  const fields = element("fieldset", undefined, "form");
  const list = element("div", undefined, "form");
  list.setAttribute("role", "list");
  const help = element("small", () => t("projectRules.help"), "muted");
  const status = element("p", "", "muted");
  status.setAttribute("role", "status");
  const savedLabel = element("label", () => t("projectRules.current"));
  const saved = element("textarea");
  saved.readOnly = true;
  saved.rows = 3;
  savedLabel.append(saved);
  savedLabel.hidden = true;
  const save = element("button", () => t("projectRules.save"), "button primary");
  const add = button(() => t("projectRules.add"), () => {
    const row = appendRule({ text: "", enabled: true });
    row.querySelector("textarea").focus();
  });
  fields.disabled = save.disabled = true;
  fields.append(label, help, list, add);
  form.append(fields, savedLabel, status, save);
  if (before) before.before(form);
  else body.append(form);

  const rows = new Map();
  let dragged;
  let dropRow;
  const clearDrop = () => {
    if (dropRow) delete dropRow.dataset.queueDrop;
    dropRow = undefined;
  };
  const move = (row, target, after) => {
    if (!target || row === target || fields.disabled) return;
    if (after) target.after(row);
    else target.before(row);
    row.querySelector(".board-queue-handle").focus();
  };
  const dropTarget = event => {
    const row = event.target.closest(".board-queued-row");
    if (!dragged || !rows.has(row) || row === dragged || fields.disabled) return;
    const bounds = row.getBoundingClientRect();
    return { row, after: event.clientY >= bounds.top + bounds.height / 2 };
  };
  list.addEventListener("dragover", event => {
    clearDrop();
    const target = dropTarget(event);
    if (!target) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    dropRow = target.row;
    dropRow.dataset.queueDrop = target.after ? "after" : "before";
  });
  list.addEventListener("dragleave", event => {
    if (!list.contains(event.relatedTarget)) clearDrop();
  });
  list.addEventListener("drop", event => {
    const target = dropTarget(event);
    clearDrop();
    if (!target) return;
    event.preventDefault();
    move(dragged, target.row, target.after);
  });

  function appendRule(rule) {
    const row = element("div", undefined, "board-queued-row project-rule-row");
    row.setAttribute("role", "listitem");
    const handle = reorderHandle();
    handle.draggable = true;
    controlLabelForIcon(handle, () => t("projectRules.reorder"));
    handle.addEventListener("dragstart", event => {
      dragged = row;
      startReorderDrag(event, row, "project-rule");
    });
    handle.addEventListener("dragend", () => {
      dragged = undefined;
      clearDrop();
    });
    bindReorderKeys(handle, after => move(row, after ? row.nextElementSibling : row.previousElementSibling, after));
    const input = element("textarea");
    input.rows = 3;
    input.required = true;
    input.value = rule.text;
    bindLocalized(input, "ariaLabel", () => t("projectRules.markdown"));
    const controls = element("div", undefined, "project-rule-controls");
    const enableLabel = element("label", () => t("projectRules.enabled"), "form-checkbox");
    const enabled = element("input");
    enabled.type = "checkbox";
    enabled.checked = rule.enabled;
    enableLabel.prepend(enabled);
    const remove = button(() => t("projectRules.remove"), () => {
      const next = row.nextElementSibling ?? row.previousElementSibling;
      rows.delete(row);
      row.remove();
      (next?.querySelector(".board-queue-handle") ?? add).focus();
    }, "quiet");
    controls.append(enableLabel, remove);
    row.append(handle, input, controls);
    list.append(row);
    rows.set(row, { input, enabled, separator: rule.separator });
    return row;
  }

  const draftRules = () => Array.from(list.children, row => {
    const { input, enabled, separator } = rows.get(row);
    return { text: input.value, enabled: enabled.checked, separator };
  });
  let revision;
  const request = async draft => {
    try {
      const result = await api.projectRules(project, draft);
      if (!form.isConnected) return;
      if (result.ok) {
        revision = result.data.revision;
        if (!draft) {
          list.replaceChildren();
          rows.clear();
          for (const rule of result.data.rules) appendRule(rule);
        }
        savedLabel.hidden = true;
        bindLocalized(status, "textContent", () => draft ? t("projectRules.saved") : "");
        fields.disabled = false;
      } else if (result.error.code === "PROJECT_RULES_CONFLICT") {
        revision = result.error.details.revision;
        saved.value = result.error.details.rules.map(rule =>
          (rule.enabled ? "[✓] " : "[ ] ") + rule.text).join("\n\n");
        savedLabel.hidden = false;
        bindLocalized(status, "textContent", () => t("projectRules.conflict"));
      } else {
        bindLocalized(status, "textContent", () => boardError(result.error));
      }
    } catch (error) {
      bindLocalized(status, "textContent", () => error.message);
    } finally {
      fields.disabled = revision === undefined;
      save.disabled = false;
      bindLocalized(save, "textContent", () => t(revision === undefined ? "projectRules.load" : "projectRules.save"));
    }
  };
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    const draft = revision === undefined ? undefined : { rules: draftRules(), revision };
    fields.disabled = true;
    void request(draft);
  });
  void request();
  return form;
}

const templateCancel = new WeakMap();

async function openProjectChecks(project, trigger, template) {
  const result = await api.projectChecks(project);
  if (template && (frame.project !== project || !result.ok)) {
    throw new Error(result.ok ? "Board changed." : boardError(result.error));
  }
  if (trigger && (!trigger.isConnected || !sheet.open || frame.project !== project)) {
    return;
  }
  if (!result.ok) {
    return notice(boardError(result.error));
  }
  const title = () => t("checks.title") + " · " + projectName();
  function summary(rule) {
    const stages = rule.stages.map(stage => t("checks." + stage)).join(", ");
    const command = [rule.program, ...rule.args].join(" ");
    const label = command === rule.name ? command : rule.name + " · " + command;
    return [label, t("checks." + rule.mode), stages].join(" · ");
  }

  function list({ version, rules }, initial) {
    openSheet("project-checks", title);
    rules.forEach((rule, index) => {
      body.append(button(() => rule.cwd + " · " + summary(rule), () => edit(index), "project-rule"));
    });
    const rust = button("Rust", () => preset("rust", rust));
    const stellar = button("Rust · StellarDown", () => preset("stellar", stellar));
    const taskboard = button("Node.js · AI Taskboard", () => preset("taskboard", taskboard));
    body.append(rust, stellar, taskboard, button(() => t("checks.add"), () => edit(rules.length), "primary"));

    if (initial) {
      return preset(initial, { rust, stellar, taskboard }[initial]);
    }

    async function preset(name, source) {
      const cwd = name === "stellar" ? "src/generator" : ".";
      const request = { version, preset: name, cwd, extra: [], save: false };
      const preview = await api.projectChecks(project, request);
      if (initial && (!source.isConnected || !sheet.open || frame.project !== project || !preview.ok)) {
        throw new Error(preview.ok ? "Board changed." : boardError(preview.error));
      }
      if (!source.isConnected || !sheet.open || frame.project !== project) {
        return;
      }
      if (!preview.ok) {
        return notice(boardError(preview.error));
      }
      const editor = form("project-checks", title, name === "taskboard" ? [] : [
        { name: "cwd", label: () => t("ui.working_directory_b37ab351"), value: cwd, required: true },
        { name: "extra", label: () => t("checks.extra"), type: "area" },
      ], () => t("ui.save_7eea8139"), async values => {
        const extra = (values.extra ?? "").split("\n").filter(Boolean);
        const saved = await api.projectChecks(project, { ...request, cwd: values.cwd ?? cwd, extra, save: true });
        if (!editor.isConnected || !sheet.open || frame.project !== project) {
          return;
        }
        if (!saved.ok) {
          return notice(boardError(saved.error));
        }
        if (saved.data) {
          list(saved.data);
        }
      });
      for (const rule of preview.data.rules) {
        editor.insertBefore(element("div", () => summary(rule)), editor.lastElementChild);
      }
      const cancel = () => list({ version, rules });
      templateCancel.set(editor, cancel);
      editor.append(button(() => t("ui.cancel_4c6dcc32"), cancel));
    }

    function edit(index) {
      const rule = rules[index];
      const stages = rule?.stages ?? ["review"];
      const editor = form("project-checks", title, [
        { name: "name", label: () => t("ui.title_6365986f"), value: rule?.name, required: true },
        {
          name: "mode", label: () => t("ui.mode_45d0aa30"), value: rule?.mode ?? "off",
          options: ["off", "advisory", "required"].map(mode => [mode, () => t("checks." + mode)]),
        },
        ...["review", "merge"].map(stage => ({
          name: stage, label: () => t("checks." + stage), type: "checkbox", value: stages.includes(stage),
        })),
        { name: "reuseReview", label: () => t("checks.reuseReview"), type: "checkbox", value: rule?.reuseReview },
        { name: "cwd", label: () => t("ui.working_directory_b37ab351"), value: rule?.cwd ?? "." },
        { name: "program", label: () => t("checks.program"), value: rule?.program },
        { name: "args", label: () => t("checks.args"), value: JSON.stringify(rule?.args ?? []) },
        { name: "seconds", label: () => t("checks.time"), value: rule?.seconds ?? 300 },
        { name: "patterns", label: () => t("checks.patterns"), type: "area", value: rule?.patterns.join("\n") },
      ], () => t("ui.save_7eea8139"), async values => {
        if (!/^[0-9]+$/.test(values.seconds)) {
          return notice(t("checks.timeError"));
        }
        let args;
        try {
          args = JSON.parse(values.args);
        } catch {
          return notice(t("checks.argsError"));
        }
        await save({
          name: values.name,
          mode: values.mode,
          reuseReview: values.reuseReview,
          stages: ["review", "merge"].filter(stage => values[stage]),
          cwd: values.cwd,
          program: values.program,
          args,
          seconds: Number(values.seconds),
          patterns: values.patterns.split("\n").map(p => p.trim()).filter(Boolean),
        });
      });
      function updateReuse() {
        const { mode, review, merge, reuseReview } = editor.elements;
        reuseReview.disabled = mode.value !== "required" || !review.checked || !merge.checked;
        if (reuseReview.disabled) {
          reuseReview.checked = false;
        }
      }
      editor.addEventListener("change", updateReuse);
      updateReuse();
      const actions = element("div", undefined, "sheet-actions");
      actions.append(editor.lastElementChild, button(() => t("ui.cancel_4c6dcc32"), () => list({ version, rules })));
      if (rule) {
        actions.append(button(() => t("ui.remove_ddae809b"), () => save(null)));
      }
      editor.append(actions);
      editor.elements.namedItem("name").focus();

      async function save(rule) {
        const saved = await api.projectChecks(project, { version, index, rule });
        if (!editor.isConnected || !sheet.open || frame.project !== project) {
          return;
        }
        if (!saved.ok) {
          return notice(boardError(saved.error));
        }
        if (saved.data) {
          list(saved.data);
        }
      }
    }
  }
  return list(result.data, template);
}

function boardSettings() {
  if (!frame.board) return;
  if (manualBoard()) return manualBoardSettings();
  chatCatalog = undefined;
  const current = frame.board.settings;
  const { project, managerAccess = "auto" } = frame;
  const reviewMode = current.reviewMode ?? (current.autoReview === true ? "reviewer" : "human");
  const defaultModel = () => t("ui.codex_default_646ad954");
  const roles = [
    ["manager", t("ui.project_manager_48697fa0")],
    ["executor", t("ui.executor_92197b27")],
    ["reviewer", t("ui.reviewer_50c42665")],
  ];
  const agentFields = roles.map(([role]) => {
    const model = current[role]?.model ?? "";
    const effort = current[role]?.effort ?? "";
    return [
      { name: role + "Provider", label: () => (t("ui.provider_b1139466")), value: current[role]?.provider ?? "codex",
        options: [["codex", "Codex"], ["kimi", "Kimi"]] },
      { name: role + "Model", label: () => (t("ui.model_a909c227")), value: model,
        options: model ? [[model, model]] : [["", defaultModel]] },
      { name: role + "Effort", label: () => (t("ui.reasoning_effort_f0ee1b26")), value: effort,
        options: [[effort, effort ? reasoningName(effort) : defaultModel]] },
    ];
  });
  let models = [];
  let kimiModels = [];
  const editor = form("board-settings", () => (t("ui.board_settings_780b5083") + " · " + projectName()), [
    { name: "name", label: () => (t("ui.board_name_blank_uses_folder_name_1c570f41")), value: current.name },
    { name: "archive", label: () => (t("ui.archive_after_days_blank_disables_8e341281")),
      type: "number", value: current.archiveAfterDays },
    { name: "mode", label: () => (t("ui.acceptance_mode_61f390cc")), value: current.integrationMode,
      options: [["merge", "Merge"], ["squash", "Squash"]] },
    { name: "showCardPreviews", label: () => (t("ui.show_previews_on_board_cards_a3f2af17")),
      type: "checkbox", value: current.showCardPreviews !== false },
    { name: "reviewMode", label: () => (t("ui.who_reviews_tasks_3636b553")),
      value: reviewMode, options: [
        ["human", t("ui.human_56f4a79e")],
        ["manager", t("ui.project_manager_48697fa0")],
        ["reviewer", t("ui.reviewer_50c42665")],
        ["reviewer-human", t("ui.review_then_human")],
      ] },
    ...agentFields.flat(),
    { name: "executorLimit", type: "number", label: () => t("limits.work"), value: current.taskLimits?.executor },
    { name: "reviewerLimit", type: "number", label: () => t("limits.review"), value: current.taskLimits?.reviewer },
    { name: "codexDailyTokens", label: () => t("limits.board.setting"), value: current.codexDailyTokens },
    { name: "managerAccess", label: () => (t("ui.access_mode_on_this_computer_d6a20a28")),
      value: managerAccess, options: [
        ["ask", t("ui.ask_for_approval_cc8bdc3b")],
        ["auto", t("ui.approve_for_me_64ade20f")],
        ["full", t("ui.full_access_47d69a72")],
      ] },
  ], () => (t("ui.save_settings_2173b7d7")), async values => {
    const daily = values.codexDailyTokens;
    if (daily !== "" && (!/^[0-9]+$/.test(daily) || !Number.isSafeInteger(Number(daily)) || Number(daily) < 1)) {
      notice(t("limits.board.invalid"));
      return;
    }
    const codexDailyTokens = daily === "" ? null : Number(daily);
    const agents = {};
    const taskLimits = {};
    for (const [role, title] of roles) {
      if (role !== "manager" && values[role + "Limit"] !== "") taskLimits[role] = Number(values[role + "Limit"]);
      const { [role + "Provider"]: provider, [role + "Model"]: model, [role + "Effort"]: effort } = values;
      if (provider === (current[role]?.provider ?? "codex") && model === (current[role]?.model ?? "") &&
          effort === (current[role]?.effort ?? "")) continue;
      if (provider === "kimi" && !model) {
        notice(title + " · " + t("ui.enter_a_kimi_model_alias_4f2c8d25"));
        return;
      }
      const catalog = provider === "kimi" ? kimiModels : models;
      if (model && !catalog.some(entry => entry.id === model && (entry.effort === effort || entry.efforts.includes(effort)))) {
        notice(title + " · " + t("ui.choose_an_available_model_and_reasoning_effort_a7381192"));
        return;
      }
      agents[role] = model ? { provider, model, effort } : null;
    }
    if (await command("settings", undefined, {
      ...(values.name.trim() !== (current.name ?? "") ? { name: values.name } : {}),
      archiveAfterDays: values.archive === "" ? null : Number(values.archive), integrationMode: values.mode,
      showCardPreviews: values.showCardPreviews,
      ...(values.reviewMode !== reviewMode ? { reviewMode: values.reviewMode } : {}),
      ...(roles.some(([role]) => taskLimits[role] !== current.taskLimits?.[role]) ? { taskLimits } : {}),
      ...(codexDailyTokens !== (current.codexDailyTokens ?? null) ? { codexDailyTokens } : {}),
      ...agents,
    })) {
      if (values.managerAccess !== managerAccess) {
        const result = await api.setManagerAccess(project, values.managerAccess);
        if (!result.ok) return notice(boardError(result.error));
      }
      sheet.close();
    }
  });
  appendProjectRules(project, editor);
  const checks = button(() => t("checks.title"), () => openProjectChecks(project, checks));
  checks.prepend(icon("checklist"));
  body.prepend(checks);
  const [, review, ...selects] = editor.querySelectorAll("select");
  body.append(button(() => t("experts.title"), () => expertSettings()));
  const reviewHint = element("small", undefined, "muted");
  const updateReviewHint = () => {
    bindLocalized(reviewHint, "textContent", () => ({
      human: t("ui.you_decide_whether_to_accept_the_task_or_return__2b0d5a6d"),
      manager: t("ui.the_project_manager_checks_the_submission_and_de_c9044678"),
      reviewer: t("ui.the_reviewer_checks_submissions_the_manager_deci_9b1a5dc9"),
      "reviewer-human": t("ui.review_then_human_hint"),
    }[review.value]));
  };
  review.parentElement.append(reviewHint);
  review.addEventListener("change", updateReviewHint);
  updateReviewHint();
  const limitPhases = ["executor", "reviewer"];
  const limits = limitPhases.map(role => editor.elements.namedItem(role + "Limit"));
  const limitGroup = element("fieldset", undefined, "board-agent-settings");
  limits[0].parentElement.before(limitGroup);
  limitGroup.append(element("legend", () => t("limits.title")), ...limits.map(input => input.parentElement));
  selects[0].parentElement.before(element("p", () => t("ui.an_empty_limit_uses_the_application_default_use__f19c1da9"), "muted"));
  void api.taskLimits().then(result => {
    if (!result.ok || !editor.isConnected) return;
    limitPhases.forEach((role, index) => { limits[index].placeholder = String(result.data[role]); });
  }).catch(() => {});
  const roleControls = roles.map(([role, title], index) => {
    const [provider, model, effort] = selects.slice(index * 3, index * 3 + 3);
    const group = element("fieldset", undefined, "board-agent-settings");
    provider.parentElement.before(group);
    group.append(element("legend", title), provider.parentElement, model.parentElement, effort.parentElement);
    if (role === "manager") group.append(editor.elements.namedItem("managerAccess").parentElement);
    const savedModel = current[role]?.model ?? "";
    const savedEffort = current[role]?.effort ?? "";
    const catalog = () => provider.value === "kimi" ? kimiModels : models;
    const showEfforts = (saved = "") => {
      const selected = catalog().find(entry => entry.id === model.value);
      const options = [...new Set([...(selected?.efforts ?? []), selected?.effort].filter(Boolean))];
      if (saved && !options.includes(saved)) options.push(saved);
      effort.replaceChildren(...(options.length ? options.map(value => localizedOption(reasoningName(value), value)) :
        [localizedOption(defaultModel, "")]));
      effort.disabled = !selected || !options.length;
      effort.value = saved || selected?.effort || options[0] || "";
    };
    model.disabled = effort.disabled = true;
    model.addEventListener("change", () => showEfforts(model.value === savedModel ? savedEffort : ""));
    const syncProvider = () => {
      const available = catalog();
      model.replaceChildren(localizedOption(defaultModel, ""), ...available.map(entry => localizedOption(entry.name, entry.id)));
      if (savedModel && !available.some(entry => entry.id === savedModel)) {
        model.append(localizedOption(savedModel + " · " + t("ui.unavailable_31fb3a55"), savedModel));
      }
      const canUseSaved = savedModel && (available.some(entry => entry.id === savedModel) ||
        provider.value === (current[role]?.provider ?? "codex"));
      model.value = canUseSaved ? savedModel : available[0]?.id ?? savedModel;
      model.hidden = false;
      model.disabled = !available.length && !savedModel;
      showEfforts(model.value === savedModel ? savedEffort : "");
    };
    provider.addEventListener("change", syncProvider);
    return syncProvider;
  });
  const modelStatus = element("p", () => t("ui.loading_codex_models_284f7ca2"), "muted");
  modelStatus.setAttribute("role", "status");
  editor.lastElementChild.before(modelStatus);
  void Promise.all([
    Promise.resolve().then(() => api.chatModels()).catch(error => ({ ok: false, error: { message: error.message } })),
    Promise.resolve().then(() => api.kimiModels(project)).catch(error => ({ ok: false, error: { message: error.message } })),
  ]).then(([codexResult, kimiResult]) => {
    if (!editor.isConnected) return;
    models = codexResult.ok ? codexResult.data : [];
    kimiModels = kimiResult.ok ? kimiResult.data : [];
    roleControls.forEach(refresh => refresh());
    bindLocalized(modelStatus, "textContent", () => !codexResult.ok ? boardError(codexResult.error) :
      !kimiResult.ok ? boardError(kimiResult.error) : !models.length && !kimiModels.length ?
        t("ui.no_codex_models_available_97612bb5") : "");
    modelStatus.hidden = !modelStatus.textContent;
  });
  body.append(button(() => t("ui.check_archives_now_511c7ff2"), () => command("archive")));
  const mergeSettings = byId("merge-wait-template").content.cloneNode(true);
  for (const node of mergeSettings.querySelectorAll("[data-i18n-text]")) {
    node.textContent = t(node.dataset.i18nText);
  }
  body.append(mergeSettings);
  byId("merge-wait-form").addEventListener("submit", event => {
    event.preventDefault();
    void submitMergeWait();
  });
  renderMergeWaits();
  appendTagSettings();
}

function appendTagSettings() {
  const tags = element("section", undefined, "tag-settings");
  tags.id = "tag-settings";
  renderTagSettings(tags);
  body.append(tags);
}

const systemPalette = matchMedia("(prefers-color-scheme: dark)");
let paletteTransition;

function applyTheme(theme) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  const select = byId("theme-select");
  if (select) {
    select.value = theme;
  }
  const palette = theme === "system" ? (systemPalette.matches ? "dark" : "light") : theme;
  if (root.dataset.palette === palette) {
    return;
  }
  const initialized = Boolean(root.dataset.palette);
  const updatePalette = () => {
    const selected = root.dataset.theme;
    root.dataset.palette = selected === "system" ? (systemPalette.matches ? "dark" : "light") : selected;
  };
  paletteTransition?.skipTransition();
  if (!initialized || reducedMotion.matches || !document.startViewTransition) {
    updatePalette();
    return;
  }
  paletteTransition = document.startViewTransition(updatePalette);
  // A rapid theme change can skip a transition before its snapshot is ready.
  paletteTransition.ready.catch(() => {});
}

systemPalette.addEventListener("change", () => applyTheme(frame.theme ?? "system"));
reducedMotion.addEventListener("change", () => {
  if (reducedMotion.matches) {
    paletteTransition?.skipTransition();
  }
});

function windowsLoginSetting(panel) {
  const label = element("label", () => t("settings.windows_login"));
  const checkbox = element("input");
  const status = element("p", () => t("settings.windows_login_failed"), "muted");
  status.setAttribute("role", "status");
  checkbox.id = "windows-login";
  checkbox.type = "checkbox";
  label.hidden = true;
  status.hidden = true;

  async function sync(requested) {
    if (checkbox.disabled) return;
    checkbox.disabled = true;
    try {
      const result = await api.windowsLogin(requested);
      if (!checkbox.isConnected) return;
      label.hidden = result === null;
      checkbox.indeterminate = false;
      checkbox.checked = result?.enabled === true;
      status.hidden = !result?.failed;
    } catch {
      if (!checkbox.isConnected) return;
      checkbox.indeterminate = true;
      status.hidden = false;
    } finally {
      checkbox.disabled = false;
    }
  }

  checkbox.addEventListener("change", () => void sync(checkbox.checked));
  checkbox.addEventListener("refresh-login-state", () => void sync());
  label.append(checkbox);
  panel.append(label, status);
  void sync();
}

window.addEventListener("focus", () => {
  byId("windows-login")?.dispatchEvent(new Event("refresh-login-state"));
});

function appearanceSettings() {
  const panel = element("section", undefined, "appearance-panel");
  panel.append(element("h3", () => t("ui.appearance_0dc18b20")));
  if (api.isWindows) windowsLoginSetting(panel);
  const label = element("label", () => t("ui.theme_9b54a012"));
  const select = element("select");
  select.id = "theme-select";
  select.disabled = true;
  label.append(select);
  panel.append(label);
  const languageLabel = element("label", () => t("settings.language"));
  const languageSelect = element("select");
  languageSelect.id = "language-select";
  languageSelect.append(localizedOption(() => t("settings.system"), "system"), ...Object.entries(localization.names).map(([id, name]) => localizedOption(name, id)));
  languageSelect.value = frame.localization?.preference ?? "system";
  languageSelect.addEventListener("change", protect(async () => {
    const result = await api.setLanguage(languageSelect.value);
    if (!result.ok) { languageSelect.value = frame.localization?.preference ?? "system"; notice(boardError(result.error)); }
  }));
  languageLabel.append(languageSelect);
  panel.append(languageLabel);
  if (api.isWindows) {
    const trayLabel = element("label", () => t("tray.close_to_tray"));
    const trayCheckbox = element("input");
    trayCheckbox.id = "close-to-tray";
    trayCheckbox.type = "checkbox";
    trayCheckbox.checked = Boolean(frame.closeToTray);
    trayCheckbox.addEventListener("change", protect(async () => {
      trayCheckbox.disabled = true;
      try {
        const result = await api.setCloseToTray(trayCheckbox.checked);
        if (!result.ok) notice(boardError(result.error));
      } finally {
        trayCheckbox.checked = Boolean(frame.closeToTray);
        trayCheckbox.disabled = false;
      }
    }));
    trayLabel.append(trayCheckbox);
    panel.append(trayLabel);
  }
  body.prepend(panel);
  api.themes().then(themes => {
    const translated = {
      system: () => t("ui.system_e345d2c2"),
      light: () => t("ui.light_10ab3a96"),
      dark: () => t("ui.dark_43d15be6"),
    };
    select.replaceChildren(...themes.map(([id, label]) => localizedOption(translated[id] ?? label, id)));
    select.value = frame.theme ?? "system";
    select.disabled = false;
  }).catch(error => notice(error.message));
  select.addEventListener("change", protect(async () => {
    select.disabled = true;
    try {
      const result = await api.setTheme(select.value);
      if (!result.ok) {
        select.value = frame.theme;
        notice(boardError(result.error));
      }
    } finally {
      select.disabled = false;
    }
  }));
}

let gitMenuRequest = 0;

async function gitCommand(action, input, project) {
  const result = await api.command("git-" + action, undefined, input);
  if (frame.project !== project) return;
  if (!result.ok) {
    const actions = {
      refs: ["ui.loading_git_branches_00628ca6"],
      create: ["ui.creating_git_branch_d3bc3a06"],
      switch: ["ui.switching_git_branch_3f9946bf"],
      detach: ["ui.checking_out_a_git_revision_346a017d"],
      publish: ["ui.publishing_to_github_608d7660"],
      push: ["ui.pushing_commits_67d32648"],
    };
    const label = actions[action] ?? ["ui.git_operation_fe57178a"];
    notice(boardError(result.error), [t(...label), projectName()].filter(Boolean).join(" · "));
    return;
  }
  notice();
  const summary = result.data?.gitInfo;
  const current = frame.board?.gitInfo;
  if (summary && frame.board && summary.branch === current?.branch && summary.head === current?.head) {
    frame.board.gitInfo = summary;
    renderStatusBar(false);
  }
  return result.data;
}

function updateGitRevision(data) {
  const git = frame.board.gitInfo;
  if (git?.branch !== data.branch || git?.head !== data.head) {
    frame.board.gitInfo = { branch: data.branch, head: data.head, loading: true };
  }
  renderStatusBar(false);
}

function newGitBranch(snapshot, ref, project) {
  const editor = form("git-branch", () => (t("ui.create_new_branch_1d92f466")), [
    { name: "name", label: () => (t("ui.branch_name_3f030859")), required: true },
  ], () => (t("ui.create_and_switch_f330fba5")), async ({ name }) => {
    const data = await gitCommand("create", { head: snapshot.head, branch: snapshot.branch, ref, name }, project);
    if (!data || !editor.isConnected || frame.project !== project) return;
    updateGitRevision(data);
    sheet.close();
  });
  const source = ref ?? (snapshot.head ? snapshot.branch ?? "HEAD" : undefined);
  editor.prepend(element("p", () => source ? t("ui.create_from_1544a833") + source :
    t("ui.name_for_the_first_commit_95390a29"), "muted"));
  editor.querySelector("input").focus();
}

function relativeCommitDate(value, now = Date.now()) {
  const seconds = (new Date(value).getTime() - now) / 1000;
  if (!Number.isFinite(seconds)) return "";
  if (Math.abs(seconds) < 60) return t("ui.just_now_b217cbb7");
  const [unit, size] = [["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60]]
    .find(([, size]) => Math.abs(seconds) >= size);
  return new Intl.RelativeTimeFormat(localization.locale, { numeric: "auto", style: "short" })
    .format(Math.round(seconds / size), unit);
}

async function openGitBranches() {
  const menu = byId("git-branches");
  bindLocalized(menu, "aria-label", () => t("ui.branches_and_tags_c785cf53"), true);
  const project = frame.project;
  const request = ++gitMenuRequest;
  menu.replaceChildren(element("p", () => t("ui.loading_branches_cd662059"), "muted"));
  const data = await gitCommand("refs", undefined, project);
  if (!data || request !== gitMenuRequest || !menu.matches(":popover-open")) return;
  let mode = "switch";
  let busy = false;
  const search = element("input");
  search.type = "search";
  search.hidden = data.refs.length === 0;
  bindLocalized(search, "aria-label", () => t("ui.search_branches_and_tags_7edd67f8"), true);
  const action = (labelKey, symbol, click) => {
    const item = button("", click, "quiet git-menu-action");
    item.append(icon(symbol), element("span", () => t(labelKey)));
    return item;
  };
  const create = action("ui.create_new_branch_f31212fe", "plus", () => {
    if (!busy) newGitBranch(data, undefined, project);
  });
  const from = action("ui.create_new_branch_from_74774417", "plus", () => {
    mode = "create";
    draw();
    search.focus();
  });
  const detach = action("ui.checkout_detached_8477312a", "git-branch", () => {
    mode = "detach";
    draw();
    search.focus();
  });
  const back = action("ui.back_to_branches_44e68db0", "arrow-left", () => {
    mode = "switch";
    draw();
    search.focus();
  });
  const list = element("div", undefined, "git-ref-list");
  const choose = async ref => {
    if (busy) return;
    if (mode === "create") return newGitBranch(data, ref.ref, project);
    busy = true;
    for (const control of menu.querySelectorAll("button, input")) control.disabled = true;
    try {
      const next = await gitCommand(mode, { head: data.head, branch: data.branch, ref: ref.ref }, project);
      if (next && request === gitMenuRequest) {
        updateGitRevision(next);
        if (menu.matches(":popover-open")) menu.hidePopover();
      }
    } finally {
      busy = false;
      for (const control of menu.querySelectorAll("button, input")) control.disabled = false;
    }
  };
  function draw() {
    bindLocalized(search, "placeholder", () => mode === "create" ? t("ui.choose_a_starting_branch_or_tag_f238af64")
      : mode === "detach" ? t("ui.choose_a_branch_or_tag_for_detached_head_f98946d5")
      : t("ui.search_branches_and_tags_8496e76e"));
    create.hidden = mode !== "switch";
    from.hidden = detach.hidden = create.hidden || search.hidden;
    back.hidden = mode === "switch";
    const query = search.value.toLocaleLowerCase();
    const refs = data.refs.filter(ref => [ref.name, ref.sha, ref.author, ref.subject].some(value => value.toLocaleLowerCase().includes(query)));
    list.replaceChildren(...(refs.length ? refs.map(ref => {
      const entry = button("", () => choose(ref), "quiet git-ref");
      const current = !ref.tag && ref.name === data.branch;
      entry.setAttribute("aria-current", String(current));
      const heading = element("span", undefined, "git-ref-heading");
      const name = element("span", ref.name, "git-ref-name");
      const date = element("time", relativeCommitDate(ref.date), "git-ref-date");
      date.dateTime = ref.date;
      date.setAttribute("aria-label", new Date(ref.date).toLocaleString(localization.locale));
      heading.append(icon(ref.tag ? "git-tag" : "git-branch"), name);
      if (current) heading.append(icon("check"));
      heading.append(date);
      const detail = element("span", undefined, "git-ref-detail");
      detail.append(element("span", ref.author, "git-ref-author"), element("span", ref.sha.slice(0, 8), "git-ref-hash"),
        element("span", ref.subject, "git-ref-subject"));
      entry.append(heading, detail);
      return entry;
    }) : [element("p", () => search.hidden ? t("ui.no_branches_or_tags_yet_10aea593") :
      t("ui.no_matching_branches_or_tags_67e760d6"), "muted")]));
  }
  search.addEventListener("input", draw);
  menu.addEventListener("keydown", event => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    const controls = [...menu.querySelectorAll("input, button")].filter(item => !item.hidden && !item.disabled);
    const index = controls.indexOf(document.activeElement);
    event.preventDefault();
    controls.at((index + (event.key === "ArrowDown" ? 1 : -1) + controls.length) % controls.length)?.focus();
  }, { signal: gitMenuKeys.signal });
  menu.replaceChildren(search, create, from, detach, back, list);
  draw();
  (search.hidden ? create : search).focus();
}

let gitMenuKeys = new AbortController();
let publishingGit = false;
const gitPushes = new Map();

async function pushTrackedBranch() {
  const project = frame.project;
  const { branch, head, pushTarget } = frame.board?.gitInfo ?? {};
  if (!project || !branch || !head || !pushTarget || gitPushes.has(project)) return;
  gitPushes.set(project, branch);
  renderStatusBar(false);
  try {
    await gitCommand("push", { branch, head }, project);
  } finally {
    gitPushes.delete(project);
    if (frame.project === project) renderStatusBar(false);
  }
}

async function publishToGitHub() {
  if (publishingGit) return;
  const project = frame.project;
  const snapshot = await gitCommand("refs", undefined, project);
  if (!snapshot) return;
  const editor = form("git-publish", () => (t("ui.publish_to_github_5ba684aa")), [
    { name: "name", label: () => (t("ui.repository_name_or_owner_name_6ab89215")), required: true,
      value: project.split(/[\\/]/).at(-1).replace(/[^A-Za-z0-9_.-]/g, "-") },
    { name: "visibility", label: () => (t("ui.visibility_a6c69e21")), value: "private", options: [
      ["private", t("ui.private_a6676b3c")], ["public", t("ui.public_b76d6d50")],
    ] },
  ], () => (t("ui.publish_21b4ab90")), async ({ name, visibility }) => {
    publishingGit = true;
    byId("status-publish").disabled = true;
    const status = editor.querySelector("p");
    bindLocalized(status, "textContent", () => t("ui.publishing_bab966ea"));
    try {
      const result = await gitCommand("publish", { head: snapshot.head, branch: snapshot.branch, name, visibility }, project);
      if (!result || !editor.isConnected || frame.project !== project) return;
      sheet.close();
      notice(t("ui.published_to_github_2bc4b317") + result.remote);
    } finally {
      publishingGit = false;
      byId("status-publish").disabled = false;
      if (editor.isConnected) bindLocalized(status, "textContent", () => t("ui.publish_branch_6da974a7") + (snapshot.branch ?? "HEAD"));
    }
  });
  editor.prepend(element("p", () => t("ui.publish_branch_6da974a7") + (snapshot.branch ?? "HEAD"), "muted"));
  editor.querySelector("input").focus();
}

let notificationRenderKey;

function openNotificationSource({ source, project, boardUnavailable, question }) {
  const menu = byId("notifications");
  if (menu.matches(":popover-open")) menu.hidePopover();
  if (boardUnavailable) {
    notice(t("notifications.boardUnavailable"));
    return;
  }
  if (project !== frame.project) return;
  if (source.task) {
    void showTask(source.task.id, source.kind === "taskQuestion", source);
    return;
  }
  if (sheet.open) sheet.close();
  if (source.kind === "codexReset") {
    byId("provider-limits").showPopover({ source: byId("status-limits") });
  } else if (source.kind === "boardQuestion") {
    if (archiveView) {
      archiveView = false;
      render();
    }
    byId("board-composer").firstChild?.openNotificationQuestion(question, source.boardQuestionText);
    if (!question && !source.boardQuestionText) notice(t("notifications.questionUnavailable"));
  }
}

function renderNotifications() {
  const menu = byId("notifications");
  const bell = byId("status-notifications");
  const notices = frame.notifications ?? [];
  const label = t("notifications.label");
  const count = bell.querySelector(".count");
  bell.title = label;
  bell.setAttribute("aria-label", notices.length ? label + " · " + notices.length : label);
  count.textContent = notices.length;
  count.hidden = !notices.length;
  menu.setAttribute("aria-label", label);
  const key = JSON.stringify([frame.localization?.locale, notices]);
  if (!menu.matches(":popover-open") || notificationRenderKey === key) return;
  notificationRenderKey = key;

  const previousRows = [...menu.querySelectorAll("button")];
  const focusedIndex = previousRows.indexOf(document.activeElement);
  const focusedId = previousRows[focusedIndex]?.dataset.noticeId;
  const rows = notices.map(notice => {
    const label = t("notifications." + notice.kind);
    const title = notice.task ? notice.task.id + " · " + notice.task.title : notice.board ?? label;
    const detail = notice.task ? notice.board + " · " + label : notice.board ? label : "";
    const row = button("", () => {
      menu.hidePopover();
      return api.openNotification(notice.id);
    }, "quiet notification-entry");
    row.dataset.noticeId = notice.id;
    row.setAttribute("aria-label", t("notifications.openSource") + ". " + [title, detail].filter(Boolean).join(". "));
    row.append(element("strong", title));
    if (detail) row.append(element("span", detail));
    row.append(element("span", t("notifications.openSource")));
    return row;
  });

  if (!rows.length) {
    const empty = element("p", t("notifications.empty"), "muted");
    empty.setAttribute("role", "status");
    menu.replaceChildren(empty);
  } else {
    menu.replaceChildren(...rows);
  }
  if (focusedIndex >= 0) {
    const next = rows.find(row => row.dataset.noticeId === focusedId) ??
      rows[Math.min(focusedIndex, rows.length - 1)] ?? bell;
    next.focus({ preventScroll: true });
  }
}

function renderActiveAgents() {
  const indicator = byId("status-agents");
  const panel = byId("agent-activity");
  indicator.hidden = !frame.board;
  if (indicator.hidden) {
    panel.hidePopover();
    return;
  }
  const { total = 0, details = [] } = frame.activeAgents ?? {};
  const label = t("ui.active_agents_f885023a");
  indicator.querySelector("span").textContent = total;
  indicator.setAttribute("aria-label", label + " · " + total);
  byId("agent-activity-title").textContent = t("agentActivity.title");
  const roles = {
    manager: t("ui.manager_92a95b5c"),
    executor: t("ui.executor_92197b27"),
    reviewer: t("ui.reviewer_50c42665"),
  };
  const boards = byId("agent-activity-boards");
  const focused = boards.querySelector("li:focus");
  let restoreFocus;
  const groups = details.map(board => {
    const group = document.createElement("section");
    const heading = document.createElement("h3");
    heading.textContent = board.detail ? board.name + " (" + board.detail + ")" : board.name;
    const slots = document.createElement("dl");
    for (const role of ["executor", "reviewer", "manager"]) {
      const term = document.createElement("dt");
      term.textContent = roles[role];
      const value = document.createElement("dd");
      if (role === "manager") {
        value.textContent = t(board.managerBusy ? "agentActivity.busy" : "agentActivity.idle");
      } else {
        const { used, limit } = board[role];
        value.textContent = limit ? `${used} / ${limit}` : t("agentActivity.unlimited", { used });
      }
      slots.append(term, value);
    }
    group.append(heading, slots);
    if (board.operations.length) {
      const list = document.createElement("ul");
      for (const operation of board.operations) {
        const item = document.createElement("li");
        const { provider, model } = operation.session ?? {};
        const name = provider === "codex" ? "Codex" : provider === "kimi" ? "Kimi" : provider;
        const caption = document.createElement("span");
        caption.textContent = [roles[operation.role], operation.task, name, model].filter(Boolean).join(" · ");
        item.append(caption);
        if (model) {
          item.tabIndex = 0;
          item.dataset.board = board.path;
          if (focused && focused.dataset.board === board.path && focused.textContent === item.textContent) {
            restoreFocus = item;
          }
        }
        list.append(item);
      }
      group.append(list);
    } else {
      const empty = document.createElement("p");
      empty.textContent = t("agentActivity.empty");
      group.append(empty);
    }
    return group;
  });
  if (boards.children.length === groups.length && groups.every((group, i) => group.isEqualNode(boards.children[i]))) {
    return;
  }
  boards.replaceChildren(...groups);
  if (focused) {
    (restoreFocus ?? panel.querySelector(".agent-activity-scroll")).focus({ preventScroll: true });
  }
}

function renderStatusBar(projectChanged) {
  renderActiveAgents();
  const { branch, head, tracking, remotes, pushTarget, pushError, trackingError, gitError, loading } = frame.board?.gitInfo ?? {};
  const revision = head ? branch ?? head.slice(0, 8) : branch && t("ui.before_the_first_commit_7e00a15b");
  const item = byId("status-branch");
  const branchLabel = head && branch ? t("ui.git_branch_5fc2f4ee") : "Git";
  item.hidden = !revision;
  item.title = revision ? branchLabel + " · " + revision : "";
  item.querySelector("span").textContent = revision ?? "";
  const status = byId("status-tracking");
  status.hidden = !gitError && !loading && (!branch || !head || !remotes?.length);
  const pushingBranch = gitPushes.get(frame.project);
  status.disabled = Boolean(loading || gitError) || pushingBranch !== undefined || !pushTarget;
  const pushing = pushingBranch !== undefined && pushingBranch === branch;
  status.setAttribute("aria-busy", String(Boolean(loading || pushing)));
  if (!status.hidden) {
    const { behind, ahead } = tracking ?? {};
    const message = loading ? t("ui.loading_2ad65fd8") : gitError ? t("ui.git_state_unavailable") : undefined;
    status.querySelector("span").textContent = message ?? (tracking ? behind + "↓ " + ahead + "↑" : "?↓ ?↑");
    bindLocalized(status, "title", () => {
      if (message) return message;
      const reason = pushError ? t("ui.configure_git_upstream") :
        trackingError ? t("ui.git_counts_unavailable") : t("ui.git_upstream_missing");
      if (!tracking || !pushTarget) return reason + (pushTarget ? " · " +
        t("ui.push_branch_destination") + pushTarget.remote + "/" + pushTarget.remoteRef.slice(11) : "");
      return (pushing ? t("ui.pushing_commits_c457ab7e") :
        status.disabled ? t("ui.another_branch_is_being_pushed_4961fd8c") : t("ui.push_remote_branch")) + " · " +
        t("ui.behind_2ead5b5b") + behind + " · " + t("ui.ahead_10871dc0") + ahead;
    });
    status.setAttribute("aria-label", status.title);
  }
  const publish = byId("status-publish");
  publish.hidden = !branch || !head || !remotes || remotes.length > 0 || Boolean(gitError);
  bindLocalized(publish, "title", () => t("ui.publish_to_github_5ba684aa"));
  publish.setAttribute("aria-label", publish.title);
  if (projectChanged) {
    gitMenuRequest++;
    const branches = byId("git-branches");
    if (branches.matches(":popover-open")) branches.hidePopover();
  }
  renderNotifications();
}

let tabsSignature = "";
let draggedProject;

function clearTabDrop() {
  byId("project-tabs").querySelectorAll(".drop-before, .drop-after").forEach(tab => {
    tab.classList.remove("drop-before", "drop-after");
  });
}

function updateProjectTabActivity(container, tab, select = container.querySelector(".project-tab-button")) {
  const activity = tab.activity?.count ? t("ui.active_agents_f885023a") + ": " +
    [["manager", t("ui.manager_92a95b5c")], ["executor", t("ui.executor_92197b27")],
      ["reviewer", t("ui.reviewer_50c42665")]]
      .filter(([role]) => tab.activity.roles?.[role])
      .map(([role, name]) => name + " " + tab.activity.roles[role]).join(", ") : "";
  container.classList.toggle("has-active-agents", Boolean(activity));
  const description = [activity, tab.unread && t("ui.new_manager_messages_2ad2832e")].filter(Boolean).join(". ");
  select.title = [tab.path, description].filter(Boolean).join("\n");
  if (description) select.setAttribute("aria-description", description);
  else select.removeAttribute("aria-description");
}

function renderProjectTabs() {
  const bar = byId("project-tabs");
  const tabs = frame.tabs ?? [];
  const signature = JSON.stringify([tabs.map(({ activity, ...tab }) => tab), frame.project, frame.localization?.locale]);
  if (signature === tabsSignature) {
    for (const tab of tabs) {
      const container = [...bar.children].find(item => item.dataset.project === tab.path);
      if (container) updateProjectTabActivity(container, tab);
    }
    return;
  }
  tabsSignature = signature;
  const focused = bar.contains(document.activeElement) ? document.activeElement : undefined;
  const focusedPath = focused?.closest(".project-tab")?.dataset.project;
  const closeFocused = focused?.classList.contains("project-tab-close");
  bindLocalized(bar, "aria-label", () => t("ui.projects_f40f8e75"), true);
  bar.hidden = !tabs.length;
  bar.replaceChildren(...tabs.map(tab => {
    const container = element("div", undefined, "project-tab");
    container.dataset.project = tab.path;
    container.setAttribute("role", "presentation");
    const select = button("", () => api.selectTab(tab.path), "project-tab-button");
    select.className = "project-tab-button";
    select.draggable = true;
    select.addEventListener("dragstart", event => {
      draggedProject = tab.path;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("application/x-taskboard-tab", tab.path);
    });
    select.addEventListener("dragend", () => {
      draggedProject = undefined;
      clearTabDrop();
    });
    container.addEventListener("dragover", event => {
      if (!draggedProject || draggedProject === tab.path) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      clearTabDrop();
      const rect = container.getBoundingClientRect();
      container.classList.add(event.clientY < rect.top + rect.height / 2 ? "drop-before" : "drop-after");
      const bounds = bar.getBoundingClientRect();
      if (event.clientY < bounds.top + 28) bar.scrollBy(0, -20);
      else if (event.clientY > bounds.bottom - 28) bar.scrollBy(0, 20);
    });
    container.addEventListener("dragleave", event => {
      if (!container.contains(event.relatedTarget)) container.classList.remove("drop-before", "drop-after");
    });
    container.addEventListener("drop", event => {
      if (!draggedProject) return;
      event.preventDefault();
      const project = draggedProject;
      const rect = container.getBoundingClientRect();
      draggedProject = undefined;
      clearTabDrop();
      const after = event.clientY >= rect.top + rect.height / 2;
      protect(() => api.reorderTab(project, tab.path, after))();
    });
    updateProjectTabActivity(container, tab, select);
    select.setAttribute("role", "tab");
    select.setAttribute("aria-selected", String(tab.path === frame.project));
    select.setAttribute("aria-controls", "workspace");
    select.tabIndex = tab.path === frame.project ? 0 : -1;
    select.append(element("span", tab.name, "project-tab-name"));
    if (tab.unread) {
      const dot = element("i", undefined, "icon codicon codicon-circle-filled project-tab-unread");
      dot.setAttribute("aria-hidden", "true");
      select.append(dot);
    }
    if (tab.detail) select.append(element("span", tab.detail, "project-tab-detail"));
    select.addEventListener("keydown", protect(async event => {
      const index = tabs.findIndex(entry => entry.path === tab.path);
      if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        const after = event.key === "ArrowDown";
        const target = tabs[index + (after ? 1 : -1)];
        if (target) await api.reorderTab(tab.path, target.path, after);
        return;
      }
      let next;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (index + 1) % tabs.length;
      else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      else if (event.key === "Delete") {
        event.preventDefault();
        await api.closeTab(tab.path);
        bar.querySelector('[aria-selected="true"]')?.focus();
        return;
      } else return;
      event.preventDefault();
      await api.selectTab(tabs[next].path);
      bar.querySelector('[aria-selected="true"]')?.focus();
    }));
    const close = button("", () => api.closeTab(tab.path), "project-tab-close");
    close.className = "project-tab-close";
    close.append(icon("close"));
    bindLocalized(close, "aria-label", () => t("ui.close_project_b01a370f") + tab.name, true);
    close.title = close.getAttribute("aria-label");
    container.append(select, close);
    return container;
  }));
  if (focused) {
    const container = [...bar.children].find(item => item.dataset.project === focusedPath);
    const target = container?.querySelector(closeFocused ? ".project-tab-close" : ".project-tab-button")
      ?? bar.querySelector('[aria-selected="true"]');
    target?.focus();
  }
  bar.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function update(next) {
  const languageChanged = frame.localization?.locale !== next.localization?.locale;
  const previousProject = frame.project;
  const previousBoard = frame.board;
  const projectChanged = frame.project !== next.project;
  const referenceNamesChanged = JSON.stringify(frame.boardReferenceNames) !== JSON.stringify(next.boardReferenceNames);
  if (projectChanged) byId("board-composer").firstChild?.suspendBoardView?.();
  // Details, activity-only frames and full watch snapshots arrive independently.
  const prior = projectChanged ? boardViews.get(next.project)?.tasks : previousBoard?.tasks;
  let previousTasks;
  if (prior && next.board) {
    if (next.boardUnchanged && !projectChanged) {
      next.board.tasks = prior;
    } else {
      previousTasks = new Map(prior.map(task => [task.id, task]));
      const incoming = next.board.tasks;
      for (const [index, task] of incoming.entries()) {
        const previous = previousTasks.get(task.id);
        if (previous && previous.createdAt === task.createdAt && previous.revision > task.revision) {
          if (next.board.tasks === incoming) {
            next.board.tasks = incoming.slice();
          }
          next.board.tasks[index] = previous;
        }
      }
    }
  }
  let cardLayout;
  if (!projectChanged && frame.board && next.board && !archiveView && !reducedMotion.matches && !document.hidden) {
    previousTasks ??= new Map(prior.map(task => [task.id, task]));
    cardLayout = cardLayoutChanges(frame, next, previousTasks);
    // Read old card positions before status, chat, and board updates change the DOM.
    cardLayout.moves = captureCardMoves(cardLayout.affectedLanes);
  }
  const tagsChanged = JSON.stringify(frame.board?.tags) !== JSON.stringify(next.board?.tags);
  if (projectChanged && byId("auto-mode-panel").matches(":popover-open")) byId("auto-mode-panel").hidePopover();
  if ((projectChanged || frame.localization?.locale !== next.localization?.locale || Boolean(frame.board) !== Boolean(next.board)) &&
      byId("settings-menu").matches(":popover-open")) byId("settings-menu").hidePopover();
  if (next.localization) localization.install(next.localization);
  if (referenceNamesChanged) rememberBoardReferenceNames(next.boardReferenceNames ?? []);
  const quotaChanged = frame.managerQuotaWaiting !== next.managerQuotaWaiting;
  rememberQueuePause(next.project, next.board?.settings.autoQueue);
  frame = next;
  window.renderProviderLimits?.(frame.dailyBudget, frame.project, frame.commonBudget, frame.quotaWait, frame.quotaPlan, frame.kimiQuotaPlan);
  const languageSelect = byId("language-select");
  if (languageSelect) languageSelect.value = next.localization?.preference ?? "system";
  const plan = byId("codex-quota-plan");
  if (plan && !plan.disabled) {
    plan.checked = Boolean(next.quotaPlan?.enabled);
  }
  const pause = byId("pause-running-codex");
  if (pause && !pause.disabled) {
    pause.checked = Boolean(next.pauseRunningCodex);
  }
  const trayCheckbox = byId("close-to-tray");
  if (trayCheckbox) trayCheckbox.checked = Boolean(next.closeToTray);
  if (languageChanged) {
    refreshLocalizedBindings();
    for (const node of document.querySelectorAll("[data-i18n-text]")) node.textContent = t(node.dataset.i18nText);
    for (const attribute of ["aria-label", "title", "placeholder"]) {
      for (const node of document.querySelectorAll("[data-i18n-" + attribute + "]")) node.setAttribute(attribute, t(node.getAttribute("data-i18n-" + attribute)));
    }

  }
  if (byId("app-header").hidden) {
    byId("app-header").classList.toggle("titlebar", api.customTitleBar);
    mountAppMenu();
    byId("app-header").hidden = false;
  }
  if (tagsChanged) boardTags = new Map((next.board?.tags ?? []).map(tag => [tagKey(tag.name), tag]));
  applyTheme(next.theme);
  renderStatusBar(projectChanged);
  renderProjectTabs();
  if (projectChanged) {
    projectGeneration++;
    taskSheetRequest++;
    lanePreferences = switchBoardRendering(previousProject, next.project, previousBoard?.tasks) ?? loadLanePreferences();
    archiveView = false;
    if (sheet.open) sheet.close();
  }
  if (Array.isArray(next.tabs)) {
    const openProjects = new Map(next.tabs.map(tab => [tab.path, tab.expertCatalogVersion]));
    for (const project of queuePauses.keys()) {
      if (!openProjects.has(project) && project !== next.project) {
        queuePauses.delete(project);
      }
    }
    const dialogueBusyByProject = new Map(next.activeAgents?.details?.map(board => [board.path, board.managerBusy]));
    for (const [project, view] of boardViews) {
      const composer = view.composer[0];
      if (!openProjects.has(project)) {
        composer?.dispose?.();
        boardViews.delete(project);
        continue;
      }
      if (project === next.project) continue;
      const busy = dialogueBusyByProject.get(project);
      if (busy === undefined || !composer) continue;
      // A writer in another process may release the dialogue while this tab is hidden.
      composer.updateManagerBusy(busy);
      if (!busy) composer.updateManagerRun(null);
    }
    let refreshExpertNames = false;
    for (const [project, catalog] of taskExpertCatalog) {
      if (!openProjects.has(project) || openProjects.get(project) !== catalog.version) {
        taskExpertCatalog.delete(project);
        if (project === next.project && openProjects.has(project)) refreshExpertNames = true;
      }
    }
    if (refreshExpertNames && sheet.open && sheetKind === "task") {
      void body.querySelector(".expert-team")?.refreshRoleNames?.();
    }
  }
  if (quotaChanged) {
    const waiting = Boolean(frame.managerQuotaWaiting);
    byId("board-composer").firstChild?.updateManagerQuota(waiting);
    for (const view of boardViews.values()) view.composer[0]?.updateManagerQuota(waiting);
  }
  render(cardLayout);
  byId("board-composer").firstChild?.clearTransientReviewNotice?.();
  syncBoardNotice(projectChanged);
  if (projectChanged || referenceNamesChanged) {
    syncBoardReferenceLinks(document, frame.boardReferenceNames ?? []);
  }
  const tagSettings = byId("tag-settings");
  if (tagsChanged && sheet.open && tagSettings) renderTagSettings(tagSettings);
  if (sheetKind === "review" && sheet.open && taskInSheet?.acceptanceRepair) {
    const current = frame.board?.tasks.find(task => task.id === taskInSheet.id);
    const previous = previousBoard?.tasks.find(task => task.id === current?.id);
    if (current && (current.revision !== taskInSheet.revision || current.questionAudience !== previous?.questionAudience ||
        current.expertPlanPending !== previous?.expertPlanPending ||
        (current.acceptanceRepair?.phase === "failed" && !taskInSheet.result?.retention?.needsConfirmation &&
          current.reviewTargetHead !== previous?.reviewTargetHead) ||
        current.expertPlanMissing !== previous?.expertPlanMissing ||
        JSON.stringify(current.acceptanceRepair) !== JSON.stringify(taskInSheet.acceptanceRepair))) {
      if (current.acceptanceRepair) {
        // The compact board omits submission details. A target move alone keeps them valid.
        const sameRevision = current.revision === taskInSheet.revision && current.createdAt === taskInSheet.createdAt;
        if (sameRevision && taskInSheet.result && !current.result) {
          void showReview({ ...current, result: taskInSheet.result, artifacts: taskInSheet.artifacts });
        } else {
          void showReview(current);
        }
      } else {
        void showTask(current.id);
      }
    } else if (current?.acceptanceRepair) {
      const status = byId("acceptance-repair-status");
      const retry = byId("acceptance-repair-retry");
      if (retry) retry.hidden = !frame.routingRetries?.[current.id]?.policyRefusal;
      const label = acceptanceRepairStatus(current);
      if (status && status.textContent !== label) status.textContent = label;
    }
  }
  if (sheetKind === "review" && sheet.open && taskInSheet && !taskInSheet.acceptanceRepair) {
    const current = frame.board?.tasks.find(task => task.id === taskInSheet.id);
    const previous = previousBoard?.tasks.find(task => task.id === current?.id);
    const previousMode = previous?.reviewModeOverride?.mode ?? previousBoard?.settings.reviewMode;
    const currentMode = current?.reviewModeOverride?.mode ?? frame.board?.settings.reviewMode;
    const previousVersion = previous?.reviewModeOverride?.version ?? previousBoard?.settings.reviewModeVersion;
    const currentVersion = current?.reviewModeOverride?.version ?? frame.board?.settings.reviewModeVersion;
    if (current && (previousMode !== currentMode || current.acceptanceWaitUnchanged !== previous?.acceptanceWaitUnchanged ||
        current.expertPlanPending !== previous?.expertPlanPending || current.expertPlanMissing !== previous?.expertPlanMissing ||
        ((current.expertPlanPending || previous?.expertPlanPending) && current.revision !== previous?.revision) ||
        current.acceptanceWait?.fingerprint !== previous?.acceptanceWait?.fingerprint ||
        ((previousMode === "reviewer-human" || currentMode === "reviewer-human") &&
        (current.revision !== previous?.revision || current.reviewApproved !== previous?.reviewApproved ||
         current.reviewTargetHead !== previous?.reviewTargetHead || previousVersion !== currentVersion)))) {
      if (current.status === "review") void showReview({ ...taskInSheet, ...current }, body.querySelector("[name=message]")?.value);
      else void showTask(current.id);
    }
  }
  if (sheetKind === "task" && sheet.open && taskInSheet) {
    byId("task-side").firstElementChild?.syncAgentState?.();
    const runStatus = byId("task-agent-run");
    if (runStatus) renderAgentRunStatus(runStatus, frame.board?.tasks.find(task => task.id === taskInSheet.id) ?? taskInSheet);
    const launch = byId("task-launch");
    if (launch) {
      launch.hidden = frame.runningTasks?.includes(taskInSheet.id) ?? false;
      launch.disabled = launchWaitsForLimit(taskInSheet) || Boolean(taskInSheet.unfinishedDependencies?.length);
    }
    if (tagsChanged) byId("task-sheet-tags")?.replaceChildren(...tagBadges(taskInSheet.tags));
    const task = frame.board?.tasks.find(entry => entry.id === taskInSheet.id);
    const heading = byId("review-request-heading");
    if (heading && task?.reviewStop) {
      syncReviewHeading(heading, task);
    }
    const archived = frame.board?.archived.find(entry => entry.id === taskInSheet.id);
    const cleaned = taskInSheet.cleanupAvailable && frame.board?.cleanedTasks?.includes(taskInSheet.id);
    if (byId("task-details-loading") || byId("task-details-load-error") || byId("task-approve")?.disabled) return;
    if (Boolean(byId("task-unconfirmed-launch")) !== showUnconfirmedLaunch(taskInSheet) ||
        Boolean(byId("acceptance-local-wait")) !== (task?.acceptanceWaitUnchanged === true) ||
        (task?.acceptanceWaitUnchanged === true && task.acceptanceWait?.fingerprint !== taskInSheet.acceptanceWait?.fingerprint) ||
        Boolean(byId("task-stop-waiting")) !== Boolean(frame.waitingTasks?.includes(taskInSheet.id)) ||
        previousBoard?.settings.reviewMode !== frame.board?.settings.reviewMode ||
        JSON.stringify(previousBoard?.settings.manualColumns) !== JSON.stringify(frame.board?.settings.manualColumns) || cleaned || (task && (
        task.revision > taskInSheet.revision ||
        task.reviewStop?.sequence !== previousBoard?.tasks.find(entry => entry.id === task.id)?.reviewStop?.sequence ||
        (task.revision === taskInSheet.revision && (task.historyLength ?? task.history?.length) !== taskInSheet.history.length) ||
        String(task.unfinishedDependencies) !== String(taskInSheet.unfinishedDependencies))) ||
        (archived && !task && (archived.status !== taskInSheet.status ||
          (archived.tags && JSON.stringify(archived.tags) !== JSON.stringify(taskInSheet.tags))))) {
      void protect(() => showTask(taskInSheet.id))();
    }
  }
}

byId("welcome-create").addEventListener("click", protect(createBoard));
byId("git-branches").addEventListener("toggle", protect(event => {
  gitMenuKeys.abort();
  gitMenuKeys = new AbortController();
  if (event.newState === "open") return openGitBranches();
  gitMenuRequest++;
}));
byId("status-publish").addEventListener("click", protect(publishToGitHub));
byId("status-tracking").addEventListener("click", protect(pushTrackedBranch));
let savingAutoMode = false;
const autoModeSwitch = byId("auto-mode-switch");
const autoQueuePauseSwitch = byId("auto-queue-pause-switch");
const savingQueuePauses = new Set();
const queuePauses = new Map();

function rememberQueuePause(project, queue) {
  if (project && queue && queue.revision > (queuePauses.get(project)?.revision ?? -1)) {
    queuePauses.set(project, { revision: queue.revision, paused: queue.paused });
  }
}

const goalHint = byId("iterative-goal-hint");
const goalRule = byId("iterative-goal-rule");
const goalEvents = byId("iterative-goal-events");
const goalLastRun = byId("iterative-goal-last-run");

function renderMergeOptions(settings, waits) {
  const tasks = (frame.board?.tasks ?? []).filter(task =>
    task.status === "in_progress" && task.gitTarget && !waits.some(wait => wait.target === task.gitTarget));
  const select = byId("merge-task");
  const options = tasks.map(task => [task.id, task.gitTarget]);
  const key = JSON.stringify(options);
  if (settings.dataset.snapshot === key) {
    return;
  }
  settings.dataset.snapshot = key;
  settings.hidden = !tasks.length;
  const previous = select.value;
  select.replaceChildren(...options.map(([id, target]) => new Option(id + " · " + target, id)));
  if (previous) {
    select.value = previous;
    if (!select.value) {
      byId("merge-reason").value = "";
    }
  }
}

function renderMergeWaits() {
  const project = frame.project;
  const queue = frame.board?.settings.autoQueue;
  const revision = queue?.revision ?? 0;
  const waits = queue?.mergeWaits ?? [];
  const settings = sheet.open && sheetKind === "board-settings" && byId("merge-wait-settings");
  if (settings) {
    renderMergeOptions(settings, waits);
  }
  const panel = byId("merge-waits");
  const key = JSON.stringify([project, localization.locale, revision, waits]);
  if (panel.dataset.snapshot === key) {
    return;
  }
  panel.dataset.snapshot = key;
  panel.hidden = !waits.length;
  byId("merge-wait-list").replaceChildren(...waits.map(wait => {
    const row = document.createElement("p");
    const end = new Date(wait.expiresAt).toLocaleString(localization.locale);
    row.textContent = t("autoMode.mergeUntil", {
      task: wait.id, branch: wait.target.replace(/^refs\/heads\//, ""), time: end,
    }) + " · " + wait.reason + " ";
    const cancel = document.createElement("button");
    cancel.className = "button quiet";
    cancel.textContent = t("tagMerge.cancel");
    cancel.addEventListener("click", protect(() =>
      command("merge-wait", undefined, { project, revision, resumeMerges: wait.target })));
    row.append(cancel);
    return row;
  }));
}

const submitMergeWait = protect(async () => {
  const revision = frame.board?.settings.autoQueue?.revision ?? 0;
  const reason = byId("merge-reason");
  const deferMerges = {
    id: byId("merge-task").value,
    minutes: Number(byId("merge-minutes").value),
    reason: reason.value,
  };
  if (await command("merge-wait", undefined, { project: frame.project, revision, deferMerges })) {
    reason.value = "";
  }
});

function renderAutoMode() {
  renderMergeWaits();
  const settings = frame.board?.settings;
  const goal = frame.goalIteration;
  const queue = queuePauses.get(frame.project);
  const autoMode = byId("status-auto-mode");
  autoMode.hidden = !frame.board || manualBoard();
  const enabled = settings?.autoMode === true;
  const queuePaused = queue?.paused === true;
  const limitPaused = enabled && boardPausedByLimit();
  const pauseLabel = queuePaused ? t("autoMode.queuePaused") :
    limitPaused ? (frame.quotaWait ? t("autoMode.quota") : quotaPlanPauseLabel() || t("task_chat.waiting_for_limit")) : "";
  autoMode.title = pauseLabel;
  if (pauseLabel) {
    autoMode.setAttribute("aria-description", pauseLabel);
  } else {
    autoMode.removeAttribute("aria-description");
  }
  autoMode.dataset.enabled = String(enabled);
  const glyph = pauseLabel ? "debug-pause" : enabled ? "sync" : "play";
  autoMode.querySelector("i").className = `icon codicon codicon-${glyph}`;
  autoModeSwitch.checked = settings?.autoMode === true;
  autoModeSwitch.disabled = savingAutoMode;
  autoQueuePauseSwitch.checked = queuePaused;
  autoQueuePauseSwitch.disabled = !frame.project || savingQueuePauses.has(frame.project);
  let rule = "";
  let hint;
  const events = [];
  let waitingForEvent = false;
  let lastRun = "";
  const formatDuration = milliseconds => {
    const seconds = milliseconds / 1000;
    const unit = seconds % 3600 === 0 ? "hour" : seconds % 60 === 0 ? "minute" : "second";
    const divisor = { hour: 3600, minute: 60, second: 1 }[unit];
    return new Intl.NumberFormat(localization.locale, { style: "unit", unit, unitDisplay: "long" })
      .format(seconds / divisor);
  };
  const eventLabel = event => {
    const scope = event.scope === "board" ? undefined : event.scope;
    const label = t("autoMode.event." + event.kind);
    return scope ? scope + " — " + label : label;
  };
  const formatTime = value => new Date(value).toLocaleString(localization.locale, {
    ...(new Date(value).toDateString() === new Date().toDateString() ? {} : { dateStyle: "medium" }),
    timeStyle: "medium",
  });
  if (!goal || goal.status === "complete") {
    hint = t("autoMode.goalRequired");
  } else {
    rule = t(goal.enabled ? "autoMode.enabled" : "autoMode.disabled");
    if (goal.intervalMs) {
      rule += " · " + t("autoMode.interval", { duration: formatDuration(goal.intervalMs) });
    } else if (goal.enabled && !goal.rules?.length) {
      rule += " · " + t("autoMode.queue");
    }
    for (const event of goal.rules ?? []) {
      if (event.kind === "reserve") {
        const threshold = event.threshold === "multiplier" ? t("autoMode.eventMultiplier", {
          value: event.value, target: event.value * goal.executorLimit,
        }) : event.value;
        events.push(t("autoMode.eventReserve", { threshold }));
      } else {
        events.push(eventLabel(event) + (event.kind === "idle" ? " " + formatDuration(event.durationMs) : ""));
      }
    }
    if (goal.lastRun?.length) {
      const reasons = goal.lastRun.map(reason => {
        if (reason.kind === "reserve") return t("autoMode.reasonReserve", reason);
        return eventLabel(reason);
      });
      lastRun = t("autoMode.lastRun", { reasons: reasons.join(" · ") });
    }
    const now = Date.now();
    if (goal.status === "paused") {
      hint = t("autoMode.paused");
    } else if (!goal.enabled) {
      hint = t(goal.running ? "autoMode.running" : "autoMode.manual");
    } else if (!settings?.autoMode) {
      hint = t("autoMode.autoOff");
    } else if (frame.quotaWait) {
      hint = t("autoMode.quota");
    } else if (frame.commonBudget?.reason) {
      hint = t("limits.common." + frame.commonBudget.reason);
    } else if (frame.dailyBudget?.reason) {
      hint = t("limits.board." + frame.dailyBudget.reason);
    } else if (quotaPlanPauseLabel()) {
      hint = quotaPlanPauseLabel();
    } else if (goal.status !== "active") {
      hint = t("autoMode.manual");
    } else if (goal.running) {
      hint = t("autoMode.running");
    } else if (goal.retryAt > now) {
      hint = t("autoMode.retry", { time: formatTime(goal.retryAt) });
    } else if (goal.nextAt > now) {
      hint = t(goal.rules?.length ? "autoMode.waitingOrInterval" : "autoMode.next", { time: formatTime(goal.nextAt) });
    } else {
      waitingForEvent = !goal.intervalMs && events.length > 0;
      hint = t(goal.intervalMs ? "autoMode.due" : waitingForEvent ? "autoMode.waitingForEvent" : "autoMode.waitingForWork");
    }
  }
  if (goal?.planningWait) {
    const wait = goal.planningWait;
    hint += " · " + [wait.task, wait.revision, wait.kind, wait.condition, wait.reason].filter(Boolean).join(" · ");
  }
  if (goal?.planningProblem) hint += " · " + goal.planningProblem;
  if (goalRule.textContent !== rule) {
    goalRule.textContent = rule;
  }
  if (JSON.stringify([...goalEvents.children].map(item => item.textContent)) !== JSON.stringify(events)) {
    goalEvents.replaceChildren(...events.map(label => {
      const item = document.createElement("li");
      item.textContent = label;
      return item;
    }));
  }
  goalEvents.hidden = !events.length;
  byId("iterative-goal-triggers").hidden = !events.length || waitingForEvent;
  goalLastRun.hidden = !lastRun;
  if (goalLastRun.textContent !== lastRun) goalLastRun.textContent = lastRun;
  if (goalHint.textContent !== hint) {
    goalHint.textContent = hint;
  }
}

async function saveAutoMode(input) {
  savingAutoMode = true;
  renderAutoMode();
  try {
    await command("settings", undefined, input);
  } finally {
    savingAutoMode = false;
    renderAutoMode();
  }
}

autoModeSwitch.addEventListener("change", protect(() => saveAutoMode({ autoMode: autoModeSwitch.checked })));
autoQueuePauseSwitch.addEventListener("change", protect(async () => {
  const project = frame.project;
  if (!project || savingQueuePauses.has(project)) return;
  const paused = autoQueuePauseSwitch.checked;
  const revision = queuePauses.get(project)?.revision ?? 0;
  savingQueuePauses.add(project);
  renderAutoMode();
  try {
    await command("auto-queue-pause", undefined, { project, revision, paused });
  } finally {
    savingQueuePauses.delete(project);
    renderAutoMode();
  }
}));
byId("app-settings").setAttribute("aria-haspopup", "menu");
byId("app-settings").setAttribute("aria-controls", "settings-menu");
byId("app-settings").setAttribute("aria-expanded", "false");
byId("app-settings").addEventListener("click", () => openSettingsMenu());
byId("app-settings").addEventListener("keydown", event => {
  if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
  event.preventDefault();
  openSettingsMenu(event.key === "ArrowUp");
});
byId("settings-menu").addEventListener("beforetoggle", event => {
  byId("app-settings").setAttribute("aria-expanded", String(event.newState === "open"));
});
byId("settings-menu").addEventListener("toggle", event => {
  if (event.newState === "closed" && (document.activeElement === document.body ||
      event.currentTarget.contains(document.activeElement))) byId("app-settings").focus();
});
byId("settings-menu").addEventListener("keydown", event => {
  const menu = event.currentTarget;
  if (event.key === "Escape" || event.key === "Tab") {
    menu.hidePopover();
    byId("app-settings").focus();
    if (event.key === "Tab") return;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const items = [...menu.querySelectorAll("button:not(:disabled):not([hidden])")];
  const index = items.indexOf(document.activeElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
    : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
  event.preventDefault();
  items[next].focus();
});
window.addEventListener("resize", () => {
  const menu = byId("settings-menu");
  if (menu.matches(":popover-open")) menu.hidePopover();
});
byId("notifications").addEventListener("toggle", event => {
  if (event.newState === "open") renderNotifications();
});
byId("welcome-open").addEventListener("click", protect(() => api.open()));
byId("welcome-server").addEventListener("click", protect(() => api.openServerBoards()));
byId("welcome-restore").addEventListener("click", protect(backupSettings));
function dismissNotice() {
  if (displayedBoardError) dismissedBoardErrors.set(frame.project, displayedBoardError);
  windowNotice();
}
byId("notice-close").addEventListener("click", dismissNotice);
byId("close-sheet").addEventListener("click", () => sheet.close());
byId("lanes").addEventListener("click", () => byId("board-composer").firstChild?.closeChat(), { capture: true });
document.addEventListener("pointerdown", event => {
  for (const menu of document.querySelectorAll(".lane-filter[open]")) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    const menu = document.querySelector(".lane-filter[open]");
    if (menu) { menu.open = false; menu.querySelector("summary").focus(); }
  }
});
sheet.addEventListener("close", () => {
  if (sheet.open) return;
  disposeStatistics?.();
  chatPreviews.disconnect();
  replaceTaskSide();
  if (sheetKind === "task" || sheetKind === "project-checks") {
    releaseLocalizedTree(body);
    body.replaceChildren();
  }
  byId("task-details-loading")?.remove();
  byId("task-details-load-error")?.remove();
  byId("task-retry-load")?.remove();
  taskSheetRequest++;
  sheetKind = "";
  taskInSheet = undefined;
  byId("app-content").inert = false;
  document.querySelector(".status-bar").inert = false;
  if (document.activeElement === document.body || sheet.contains(document.activeElement)) focusBeforeSheet?.focus({ preventScroll: true });
  focusBeforeSheet = undefined;
});
function loadBoardFrames() {
  let pending;
  let board;
  function receive(next) {
    if (!next.boardUnchanged) board = next.board;
    const language = next.localization;
    if ((next.boardUnchanged && !board) || (language && !language.messages && !localization.catalogs[language.locale])) {
      if (language?.messages) localization.install(language);
      pending = next;
      return;
    }
    pending = undefined;
    // Keep the IPC snapshot intact when Git commands update the displayed gitInfo.
    update(board ? { ...next, board: { ...board } } : next);
  }
  api.onDesktopView?.(desktopView);
  api.subscribe(receive);
  return api.bootstrap().then(initial => {
    if (!frame.localization && pending) {
      if (pending.boardUnchanged && pending.project === initial.project) board ??= initial.board;
      if (initial.localization && !pending.localization?.messages && pending.localization?.locale === initial.localization.locale) {
        localization.install(initial.localization);
      }
      receive(pending);
    }
    if (!frame.localization) receive(initial);
  });
}
const initialBoard = loadBoardFrames();
api.onNotificationSource?.(openNotificationSource);
api.onChatUpdate(updateChat);
window.addEventListener("focus", () => {
  const composer = byId("board-composer").firstChild;
  composer?.invalidateHistory?.();
  composer?.syncManagerUnread?.(frame.managerUnread);
});
const syncManagerRead = () => byId("board-composer").firstChild?.syncManagerUnread?.(frame.managerUnread);
document.addEventListener("visibilitychange", () => {
  syncManagerRead();
});
document.addEventListener("close", syncManagerRead, true);
reducedMotion.addEventListener("change", () => {
  if (!reducedMotion.matches) return;
  for (const animation of byId("lanes").getAnimations({ subtree: true })) {
    if (animation.id === "task-card-move" || animation.id === "task-card-enter") animation.cancel();
  }
});
api.onTheme(theme => {
  frame.theme = theme;
  applyTheme(theme);
});
byId("update-release").addEventListener("click", event => {
  event.preventDefault();
  void api.openLink(event.currentTarget.href);
});
function closeUpdateDialog(event) {
  event?.preventDefault();
  updateDialog.close();
}
byId("update-later").addEventListener("click", closeUpdateDialog);
updateDialog.addEventListener("cancel", closeUpdateDialog);
byId("update-cancel").addEventListener("click", async () => {
  try {
    if (await api.discardUpdate(appUpdate.candidate.version)) {
      updateDialog.close();
    } else if (updateDialog.open) {
      byId("update-later").focus();
    }
  } catch (error) {
    notice(error.message);
  }
});
byId("update-action").addEventListener("click", () => {
  const version = appUpdate.candidate.version;
  if (appUpdate.phase === "ready") {
    void api.confirmUpdate(version);
  } else {
    void api.downloadUpdate(version);
  }
});
function receiveAppUpdate(state) {
  appUpdate = state;
  if (frame.localization) renderAppUpdate();
}
api.onUpdateChanged?.(receiveAppUpdate);
initialBoard.then(() => {
  return api.updateState?.().then(state => {
    if (!appUpdate) receiveAppUpdate(state);
  });
}).catch(error => notice(error.message, t("ui.application_startup_a6ae49b2")));

function createBoard() {
  openSheet("board-type", "Создать доску");
  body.append(element("p", "Выберите тип доски. После создания его нельзя изменить.", "muted"));
  const choices = element("div", undefined, "form");
  for (const [type, title, description] of [
    ["agent", "Доска для агентов", "Задачи выполняют агенты. Вы задаёте результат и проверяете работу."],
    ["manual", "Обычная доска", "Дела выполняете вы, а ИИ помогает их создавать и редактировать."],
  ]) {
    const choice = button("", async () => {
      for (const control of choices.querySelectorAll("button")) control.disabled = true;
      try {
        const result = await api.createBoard(type);
        if (result?.ok === false) return notice(boardError(result.error));
        if (sheetKind === "board-type") sheet.close();
      } finally { for (const control of choices.querySelectorAll("button")) control.disabled = false; }
    }, "board-type-choice");
    choice.dataset.boardType = type;
    choice.append(element("strong", title), element("span", description));
    choices.append(choice);
  }
  body.append(choices, button("Отмена", () => sheet.close()));
  choices.querySelector("button").focus();
}

function createManualTask(status) {
  const column = manualColumns().find(c => c.id === status);
  if (!manualBoard() || !column) return;
  const project = frame.project;
  const generation = projectGeneration;
  const editor = form("manual-create", "Создать задачу · " + column.name, [
    { name: "title", label: "Название", required: true },
    { name: "description", label: "Описание", type: "area" },
  ], "Создать задачу", async values => {
    if (project !== frame.project || generation !== projectGeneration) return;
    const created = await command("create", undefined, { title: values.title, description: values.description, initialStatus: status });
    if (created && editor.isConnected && sheetKind === "manual-create") sheet.close();
  });
  editor.querySelector("input").focus();
}

function manualBoardSettings() {
  const { project } = frame;
  let projectRules;
  const previous = structuredClone(manualColumns());
  const columns = structuredClone(previous);
  const moves = {};
  function render() {
    openSheet("board-settings", "Обычная доска · Колонки");
    body.append(element("p", "Вы сами меняете статусы дел. Отметьте колонку завершения. Авторежим недоступен; тип доски изменить нельзя."));
    columns.forEach((column, index) => {
      const row = element("section", undefined, "form");
      const identity = element("div", undefined, "sheet-actions");
      const controls = element("div", undefined, "sheet-actions");
      const name = element("input"); name.value = column.name; name.setAttribute("aria-label", "Название колонки");
      name.style.flex = "1"; name.style.minWidth = "0";
      name.addEventListener("input", () => column.name = name.value);
      const color = element("input"); color.type = "color"; color.value = column.color; color.setAttribute("aria-label", "Цвет колонки");
      color.addEventListener("input", () => column.color = color.value);
      const terminal = element("input"); terminal.type = "checkbox"; terminal.checked = column.terminal;
      terminal.addEventListener("change", () => column.terminal = terminal.checked);
      const end = element("label", "Завершение", "form-checkbox"); end.prepend(terminal);
      identity.append(name, color);
      row.append(identity, end, controls);
      for (const [delta, caption] of [[-1, "Выше"], [1, "Ниже"]]) {
        const move = button(caption, () => { [columns[index], columns[index + delta]] = [columns[index + delta], columns[index]]; render(); });
        move.disabled = !columns[index + delta]; controls.append(move);
      }
      controls.append(button("Удалить", () => {
        if (columns.length === 1) return notice("Нужна хотя бы одна колонка.");
        const targets = columns.filter(c => c.id !== column.id);
        const occupied = frame.board.tasks.some(t => t.status === column.id) || Object.values(moves).includes(column.id);
        if (occupied) {
          form("column-delete", "Куда перенести дела?", [{ name: "target", label: "Оставшаяся колонка", options: [["", "Выберите колонку"], ...targets.map(c => [c.id, c.name])], required: true }], "Перенести и удалить", async value => {
            if (!targets.some(c => c.id === value.target)) return;
            moves[column.id] = value.target;
            for (const key of Object.keys(moves)) if (moves[key] === column.id) moves[key] = value.target;
            columns.splice(index, 1); render();
          });
        } else { columns.splice(index, 1); render(); }
      }));
      body.append(row);
    });
    body.append(button("Добавить колонку", () => { columns.push({ id: "manual:" + crypto.randomUUID(), name: "Новая колонка", color: "#818CF8", terminal: false }); render(); }));
    body.append(button("Сохранить колонки", async () => {
      if (await command("manual-columns", undefined, { previous, columns, moves })) sheet.close();
    }, "primary"));
    if (projectRules) body.append(projectRules);
    else projectRules = appendProjectRules(project);
    appendTagSettings();
  }
  render();
}
