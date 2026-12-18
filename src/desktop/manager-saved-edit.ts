import type { Task } from "../cli/model.ts";

type Edit =
  | { kind: "tags"; id?: string; tags?: string[] }
  | { kind: "pause"; id?: string; unresolved?: string };

export type SavedManagerEdit = Edit & { revisions: Record<string, number>; queueRevision: number };

export function remainingBoardTagEdits(
  revisions: Record<string, number>,
  requestId: string,
  read: (id: string) => Pick<Task, "revision" | "history"> | undefined,
) {
  const eligible: Record<string, number> = {};
  let remaining = 0;
  for (const [id, revision] of Object.entries(revisions)) {
    const task = read(id);
    if (task?.history.some(event => event.action === "update" && event.managerRequestId === requestId)) continue;
    remaining++;
    if (task?.revision === revision) eligible[id] = revision;
  }
  return { remaining, eligible };
}

export function ownerManagerEdit(text: string, cards: Pick<Task, "id" | "title">[], allowPartialTitle = false): Edit | undefined {
  const request = text.trim().replace(/^(?:пожалуйста,?|please) +/iu, "").replace(/[.!]$/u, "");
  const target = (label: string) => {
    const reference = /^#?[tт]-?([0-9]{1,16})$/iu.exec(label);
    if (reference) {
      const number = Number(reference[1]);
      if (!Number.isSafeInteger(number) || number < 1) return;
      return "T-" + String(number).padStart(4, "0");
    }
    const title = label.replace(/^«(.+)»$|^"(.+)"$/u, "$1$2").toLowerCase();
    const exact = cards.filter(task => task.title.toLowerCase() === title);
    const matches = !exact.length && allowPartialTitle && title.length >= 4
      ? cards.filter(task => task.title.toLowerCase().includes(title))
      : exact;
    return matches.length === 1 ? matches[0].id : undefined;
  };
  const tags = /^(?:обнови|исправь|замени|установи) теги (?:карточки )?([^:\r\n]+): *([^\r\n]+)$/iu.exec(request);
  if (tags) {
    const id = target(tags[1].trim());
    const values = tags[2].split(",").map(tag => tag.trim());
    if (id && values.every(value => value && !/[;<>]/u.test(value))) return { kind: "tags", id, tags: values };
    return;
  }
  if (/^(?:нужно )?(?:обнови(?:ть)?|исправь|исправить) ?(?:все |в се |тематические )?теги (?:всей доски|на (?:всей )?доске)$/iu.test(request)) {
    return { kind: "tags" };
  }
  if (/^(?:приостанови|поставь на паузу) (?:автоматическую )?очередь(?: доски)?$/iu.test(request)) {
    return { kind: "pause" };
  }
  const pause = /^(?:приостанови |поставь на паузу )(?:работу (?:над |по )|карточку )?([^;\r\n]+)$/iu.exec(request) ??
    /^поставь (?:работу (?:над |по )|карточку )?([^;\r\n]+) на паузу$/iu.exec(request);
  if (pause) {
    const label = pause[1].trim();
    const id = target(label);
    return id ? { kind: "pause", id } : { kind: "pause", unresolved: label };
  }
}

export function savedEditTool(edit: SavedManagerEdit) {
  return edit.kind === "tags" ? "task_update" : "board_auto_queue";
}

export function allowsSavedEdit(edit: SavedManagerEdit, name: string, args: unknown) {
  if (name !== savedEditTool(edit) || !args || typeof args !== "object" || Array.isArray(args)) return false;
  const fields = args as Record<string, unknown>;
  if (edit.kind === "pause") {
    if (edit.unresolved || fields.revision !== edit.queueRevision) return false;
    if (edit.id) return Object.keys(fields).length === 2 && Array.isArray(fields.hold) &&
      fields.hold.length === 1 && fields.hold[0] === edit.id;
    return Object.keys(fields).length === 2 && fields.paused === true;
  }
  if (typeof fields.id !== "string" || !Object.hasOwn(edit.revisions, fields.id) ||
      (edit.id && fields.id !== edit.id) || fields.revision !== edit.revisions[fields.id] ||
      !Object.keys(fields).every(key => ["id", "revision", "tags", "note"].includes(key)) ||
      !Array.isArray(fields.tags) || !fields.tags.every(tag => typeof tag === "string" && tag.trim())) return false;
  return !edit.tags || JSON.stringify(edit.tags) === JSON.stringify(fields.tags);
}
