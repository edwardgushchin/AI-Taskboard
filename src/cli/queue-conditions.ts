import { randomUUID } from "node:crypto";
import semver from "semver";
import { reviewDeferredQuestions } from "./draft-owner-answer.ts";
import { githubApi } from "./github-cli.ts";
import { object, record, taskIdPattern, TaskboardError, text } from "./model.ts";
import type { BoardSettings, QueueCondition } from "./model.ts";
import { githubRepository } from "./repository.ts";
import { onBoard, readBoardSettings, type BoardLocation, type BoardStore } from "./storage.ts";
import { readBoardProjectRules } from "./board-agents.ts";

export function releaseDirective(store: BoardStore) {
  const rules = readBoardProjectRules(store.location.root).text;
  const directives = [...rules.matchAll(/(?:^|\.\s+)До приёмки (T-\d{4,}) добавляй каждое новое исправление (\S+) в её зависимости(?=[,.]|$)/gmu)];
  if (directives.length === 1) {
    return { id: directives[0][1], version: directives[0][2] };
  }
}

type Queue = NonNullable<BoardSettings["autoQueue"]>;

export function requireHoldReview(queue: Queue, id: string, legacyBasis?: unknown) {
  const legacy = queue.held.includes(id) && !queue.manual?.includes(id) &&
    !queue.conditions?.some(item => item.id === id);
  if (legacy && legacyBasis === undefined) {
    throw new TaskboardError("INVALID_TRANSITION",
      "Review " + id + " before changing its legacy hold. Verify the original reason and absence of later pauses with waitFor.legacyBasis.");
  }
  if (!legacy && legacyBasis !== undefined) {
    throw new TaskboardError("INVALID_TRANSITION", "Only an unclassified legacy hold can be converted.");
  }
  if (legacy) {
    return text(legacyBasis, "legacyBasis", true);
  }
}

export function heldAfterRelease(queue: Queue, release: string[]) {
  return queue.held.filter(id => !release.includes(id) || queue.conditions?.some(item => item.id === id));
}

function save(store: BoardStore, queue: Queue, condition: QueueCondition, decision: string) {
  const { id, key, publication, reason, project, legacyBasis } = condition;
  const subject = publication ? [publication.repository, publication.tag, publication.task].filter(Boolean).join(" ") : "";
  const message = [project, key, reason, subject, legacyBasis, decision].filter(Boolean).join(" · ");
  const updated = record(store.card(id), "queue-condition", "manager", undefined, message);
  store.save(queue.held.includes(id) ? updated : reviewDeferredQuestions(updated));
  queue.revision++;
  store.index.settings.autoQueue = queue;
  store.saveIndex();
  return queue;
}

function resolveCondition(store: BoardStore, queue: Queue, condition: QueueCondition, basis: string) {
  const next = { ...queue, conditions: queue.conditions?.filter(item => item.key !== condition.key) };
  if (!queue.manual?.includes(condition.id)) {
    next.held = heldAfterRelease(next, [condition.id]);
  }
  return save(store, next, condition, "Условие выполнено. " + basis);
}

function matchesPublication(store: BoardStore, condition: QueueCondition, task: string) {
  if (!taskIdPattern.test(task) || task === condition.id || !store.index.tasks[task]) {
    return false;
  }
  const milestone = store.card(task).milestone;
  const publication = condition.publication;
  return milestone && publication && milestone.repository === publication.repository &&
    milestone.title.replace(/^v/, "") === publication.tag.replace(/^v/, "");
}

export function changeCondition(store: BoardStore, queue: Queue, field: string, value: unknown) {
  const input = object(value);
  const project = store.location.root;
  const conditions = queue.conditions ?? [];
  const allowed = field === "waitFor" ? ["project", "id", "reason", "repository", "tag", "legacyBasis"] :
    ["project", "key", field === "confirm" ? "basis" : "task"];
  if (input.project !== project || Object.keys(input).some(key => !allowed.includes(key))) {
    throw new TaskboardError("INVALID_INPUT", "Check the condition fields and project root.");
  }
  if (field === "waitFor") {
    const id = input.id;
    if (typeof id !== "string" || !taskIdPattern.test(id) ||
        !["draft", "ready", "blocked"].includes(store.card(id).status)) {
      throw new TaskboardError("INVALID_TRANSITION", "Choose a waiting task.");
    }
    const condition: QueueCondition = {
      project, id, source: "manager", key: randomUUID(), reason: text(input.reason, "reason", true),
    };
    if (input.tag !== undefined || input.repository !== undefined) {
      const { repository, tag } = input;
      if (typeof tag !== "string" || !/^v?[0-9][0-9A-Za-z.+-]*$/.test(tag) || !semver.valid(tag) ||
          typeof repository !== "string" || githubRepository(store.location) !== repository) {
        throw new TaskboardError("INVALID_INPUT", "Use the board origin and exact release tag.");
      }
      condition.publication = { repository, tag };
    }
    condition.legacyBasis = requireHoldReview(queue, id, input.legacyBasis);
    const next = { ...queue, held: [...new Set([...queue.held, id])], conditions: [...conditions, condition] };
    return save(store, next, condition, "Ожидание");
  }
  const condition = conditions.find(item => item.project === project && item.key === input.key);
  if (condition && field === "confirm" && !condition.publication) {
    return resolveCondition(store, queue, condition, text(input.basis, "basis", true));
  }
  if (condition?.publication && field === "linkPublication" && typeof input.task === "string" &&
      matchesPublication(store, condition, input.task)) {
    const linked = { ...condition, publication: { ...condition.publication, task: input.task } };
    const next = { ...queue, conditions: conditions.map(item => item === condition ? linked : item) };
    return save(store, next, linked, "Привязана карточка публикации");
  }
  throw new TaskboardError("INVALID_INPUT", "Check the hold key, condition type and publication milestone.");
}

// Perform GitHub I/O outside the board lock. Only the original keys can consume the result.
export async function checkPublications(location: BoardLocation, request = githubApi) {
  const settings = readBoardSettings(location);
  const repository = githubRepository(location);
  const pending = settings.autoQueue?.conditions?.filter(item =>
    item.project === location.root && repository && item.publication?.repository === repository);
  if (!pending?.length || !repository) {
    return;
  }
  const published = new Map<string, string>();
  for (const tag of new Set(pending.map(item => item.publication!.tag))) {
    try {
      const release = object(await request(location.root)("repos/" + repository + "/releases/tags/" + encodeURIComponent(tag)));
      const url = "https://github.com/" + repository + "/releases/tag/" + tag;
      if (release.draft === false && release.tag_name === tag && typeof release.html_url === "string" &&
          release.html_url.toLowerCase() === url.toLowerCase() && typeof release.published_at === "string" &&
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(release.published_at) && Number.isFinite(Date.parse(release.published_at))) {
        published.set(tag, release.html_url + " " + release.published_at);
      }
    } catch {
      // Missing publication or unavailable GitHub. Retry on a later dispatcher pass.
    }
  }
  if (githubRepository(location) !== repository) {
    return;
  }
  return onBoard(location, store => {
    let queue = store.index.settings.autoQueue;
    if (!queue) {
      return;
    }
    const rule = releaseDirective(store);
    for (const snapshot of pending) {
      const current: QueueCondition | undefined = queue.conditions?.find(item => item.key === snapshot.key && item.project === location.root);
      if (!current?.publication) {
        continue;
      }
      const tag = current.publication.tag;
      const basis = published.get(tag);
      let condition: QueueCondition = current;
      if (!current.publication.task && rule && matchesPublication(store, current, rule.id) &&
          rule.version === store.card(rule.id).milestone?.title) {
        condition = { ...current, publication: { ...current.publication, task: rule.id } };
        queue = { ...queue, conditions: queue.conditions?.map(item => item === current ? condition : item) };
        if (!basis) {
          queue = save(store, queue, condition, "Привязана карточка публикации");
        }
      }
      if (basis) {
        queue = resolveCondition(store, queue, condition, basis);
      }
    }
    return queue;
  });
}
