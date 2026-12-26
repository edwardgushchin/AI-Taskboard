import { randomUUID } from "node:crypto";
import type { Task } from "../cli/model.ts";
import { readJson, writeJson } from "../cli/storage.ts";
import type { TaskNotice } from "../cli/task-messages.ts";
import type { ProviderLimits } from "./provider-limits.ts";

type NoticeTask = Pick<Task, "id" | "title" | "createdAt"> & {
  ownerNoticeHistory?: TaskNotice[];
  ownerAcceptanceReady?: true;
  reviewSubmissionSequence?: number;
};

export interface OwnerNotice {
  id: string;
  kind: TaskNotice["kind"] | "acceptance" | "boardQuestion" | "codexReset";
  project?: string;
  board?: string;
  task?: { id: string; title: string; createdAt?: string };
  questionSequence?: number;
  boardQuestionText?: string;
}

interface ResetSnapshot {
  account: string;
  count: number;
  ids?: string[];
}

interface SavedNotices {
  boards: Record<string, string[]>;
  reset?: ResetSnapshot;
  unread: OwnerNotice[];
}

const windowsClickPrefix = "type=click&tag=";

function escapeToastXml(value: string) {
  return value
    .replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function windowsOwnerToast(id: string, title: string, body: string) {
  const launch = escapeToastXml(windowsClickPrefix + id);
  return {
    id,
    title,
    body,
    toastXml: [
      `<toast launch="${launch}">`,
      '  <visual>',
      '    <binding template="ToastGeneric">',
      `      <text>${escapeToastXml(title)}</text>`,
      `      <text>${escapeToastXml(body)}</text>`,
      '    </binding>',
      '  </visual>',
      '</toast>',
    ].join("\n"),
  };
}

export function windowsOwnerNoticeId(activation: { type: string; arguments: string }) {
  if (activation.type !== "click" || !activation.arguments.startsWith(windowsClickPrefix)) {
    return;
  }
  const id = activation.arguments.slice(windowsClickPrefix.length);
  if (id.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
    return id;
  }
}

export function boardIsVisible(windows: Iterable<{
  focused: boolean;
  visible: boolean;
  minimized: boolean;
  project?: string;
  codexBoard: boolean;
}>, project?: string) {
  for (const window of windows) {
    if (window.focused && window.visible && !window.minimized &&
        (project === undefined ? window.codexBoard : window.project === project)) return true;
  }
  return false;
}

export class OwnerNotifications {
  private state: SavedNotices;
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    try {
      this.state = readJson(file) as SavedNotices;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.state = { boards: {}, unread: [] };
    }
  }

  get unread(): readonly OwnerNotice[] {
    return this.state.unread;
  }

  private save(next: SavedNotices) {
    writeJson(this.file, next);
    this.state = next;
  }

  observeBoard(key: string, project: string, board: string, tasks: NoticeTask[]) {
    const previous = this.state.boards[key];
    const seen = new Set(previous);
    const added: OwnerNotice[] = [];
    for (const task of tasks) {
      const notices: { kind: TaskNotice["kind"] | "acceptance"; sequence: number }[] = [...(task.ownerNoticeHistory ?? [])];
      if (task.ownerAcceptanceReady && task.reviewSubmissionSequence) {
        notices.push({ kind: "acceptance", sequence: task.reviewSubmissionSequence });
      }
      for (const { kind, sequence } of notices) {
        const eventKey = JSON.stringify([task.id, task.createdAt, kind, sequence]);
        if (seen.has(eventKey)) continue;
        seen.add(eventKey);
        if (previous) {
          added.push({
            id: randomUUID(),
            kind,
            project,
            board,
            task: { id: task.id, title: task.title, createdAt: task.createdAt },
            ...(kind === "taskQuestion" ? { questionSequence: sequence } : {}),
          });
        }
      }
    }
    const unread = this.state.unread.filter(notice => {
      if (notice.project !== project || notice.kind !== "taskQuestion" || !notice.questionSequence) return true;
      const task = tasks.find(item => item.id === notice.task?.id && item.createdAt === notice.task.createdAt);
      return !task || task.ownerNoticeHistory?.some(event =>
        event.kind === "taskQuestion" && event.sequence === notice.questionSequence);
    });
    if (!previous || seen.size !== previous.length || unread.length !== this.state.unread.length) {
      this.save({
        ...this.state,
        boards: { ...this.state.boards, [key]: [...seen] },
        unread: [...added.reverse(), ...unread],
      });
    }
    return added;
  }

  observeReset(snapshot: ProviderLimits | undefined): OwnerNotice | undefined {
    const account = snapshot?.resetObservationAccount;
    const count = snapshot?.availableResetCount;
    if (!account || count === undefined || snapshot.state === "error" || snapshot.state === "stale") return;
    const ids = snapshot.availableResetIds;
    const next = { account, count, ids };
    const previous = this.state.reset;
    if (JSON.stringify(previous) === JSON.stringify(next)) return;
    const previousIds = previous?.ids;
    const arrived = previous?.account === account && (previousIds && ids
      ? ids.some(id => !previousIds.includes(id))
      : count > previous.count);
    const notice = arrived ? { id: randomUUID(), kind: "codexReset" as const } : undefined;
    this.save({
      ...this.state,
      reset: next,
      unread: notice ? [notice, ...this.state.unread] : this.state.unread,
    });
    return notice;
  }

  boardQuestion(id: string, project: string, board: string, text?: string): OwnerNotice {
    const notice = { id, project, board, kind: "boardQuestion" as const, boardQuestionText: text };
    this.save({ ...this.state, unread: [notice, ...this.state.unread] });
    return notice;
  }

  source(id: string, boardKey?: string): OwnerNotice | undefined {
    const notice = this.state.unread.find(item => item.id === id);
    if (!notice?.task || notice.kind !== "taskQuestion" || notice.questionSequence || !boardKey) return notice;
    // Older records did not link their UUID to a deduplication key. Only a
    // single candidate across the board's history establishes that link.
    const candidates = (this.state.boards[boardKey] ?? []).map(key => JSON.parse(key) as unknown[])
      .filter(event => event[0] === notice.task?.id && event[2] === "taskQuestion");
    const [candidate] = candidates;
    if (candidates.length !== 1 || typeof candidate[1] !== "string" ||
        typeof candidate[3] !== "number" || !Number.isSafeInteger(candidate[3]) || candidate[3] < 1) return notice;
    return { ...notice, task: { ...notice.task, createdAt: candidate[1] }, questionSequence: candidate[3] };
  }

  markRead(id: string) {
    const unread = this.state.unread.filter(notice => notice.id !== id);
    if (unread.length === this.state.unread.length) return false;
    this.save({ ...this.state, unread });
    return true;
  }
}
