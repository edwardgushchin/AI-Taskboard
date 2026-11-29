import { randomUUID } from "node:crypto";
import { taskReviewMode, type BoardSettings, type Task } from "../cli/model.ts";
import { readJson, writeJson } from "../cli/storage.ts";
import type { TaskNotice } from "../cli/task-messages.ts";
import type { ProviderLimits } from "./provider-limits.ts";

type NoticeTask = Pick<Task, "id" | "title" | "createdAt" | "status" | "reviewModeOverride" | "acceptanceRepair"> & {
  ownerNoticeHistory?: TaskNotice[];
  reviewSubmissionSequence?: number;
  reviewApproved?: boolean;
  reviewPending?: boolean;
};

export interface OwnerNotice {
  id: string;
  kind: TaskNotice["kind"] | "acceptance" | "boardQuestion" | "codexReset";
  project?: string;
  board?: string;
  task?: { id: string; title: string };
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

  observeBoard(key: string, project: string, board: string, settings: BoardSettings, tasks: NoticeTask[]) {
    const previous = this.state.boards[key];
    const seen = new Set(previous);
    const added: OwnerNotice[] = [];
    for (const task of tasks) {
      const notices: { kind: TaskNotice["kind"] | "acceptance"; sequence: number }[] = [...(task.ownerNoticeHistory ?? [])];
      const mode = taskReviewMode(task, settings);
      if (task.status === "review" && task.reviewSubmissionSequence && !task.reviewPending &&
          !task.acceptanceRepair && (mode === "human" || mode === "reviewer-human" && task.reviewApproved)) {
        notices.push({ kind: "acceptance", sequence: task.reviewSubmissionSequence });
      }
      for (const { kind, sequence } of notices) {
        const eventKey = JSON.stringify([task.id, task.createdAt, kind, sequence]);
        if (seen.has(eventKey)) continue;
        seen.add(eventKey);
        if (previous) {
          added.push({ id: randomUUID(), kind, project, board, task: { id: task.id, title: task.title } });
        }
      }
    }
    if (!previous || seen.size !== previous.length) {
      this.save({
        ...this.state,
        boards: { ...this.state.boards, [key]: [...seen] },
        unread: [...added.reverse(), ...this.state.unread],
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
    const replaced = count === previous?.count && previousIds && ids && ids.some(id => !previousIds.includes(id));
    const arrived = previous?.account === account && (count > previous.count || replaced);
    const notice = arrived ? { id: randomUUID(), kind: "codexReset" as const } : undefined;
    this.save({
      ...this.state,
      reset: next,
      unread: notice ? [notice, ...this.state.unread] : this.state.unread,
    });
    return notice;
  }

  boardQuestion(id: string, project: string, board: string): OwnerNotice {
    const notice = { id, project, board, kind: "boardQuestion" as const };
    this.save({ ...this.state, unread: [notice, ...this.state.unread] });
    return notice;
  }

  markRead(id: string) {
    const unread = this.state.unread.filter(notice => notice.id !== id);
    if (unread.length === this.state.unread.length) return false;
    this.save({ ...this.state, unread });
    return true;
  }
}
