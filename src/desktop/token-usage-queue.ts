import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { readJson, removeFile, writeJson } from "../cli/storage.ts";
import { maxTokenUsageBatch, parseUsageReport } from "../cli/token-usage.ts";
import type { TokenUsageReport } from "../cli/token-usage.ts";
import { callCli } from "./cli.ts";
import type { CliError } from "./cli.ts";
import { recordCodexDailyUsage, type CodexBudgetRole } from "./codex-daily-budget.ts";

type PendingReport = {
  project: string;
  task?: string;
  budgetRole?: CodexBudgetRole;
  budgetDeliveryTime?: number;
  report: TokenUsageReport;
  failure?: CliError;
};

type PendingFile = { attempt: number; single?: boolean };
const retryable = new Set(["CLI_UNAVAILABLE", "GIT_FAILED", "GIT_UNAVAILABLE"]);

function readPending(path: string): PendingReport {
  const entry = readJson(path) as PendingReport;
  if (typeof entry.project !== "string" || (!entry.budgetRole && !/^T-\d+$/.test(entry.task ?? ""))) {
    throw new Error("Invalid pending token usage entry.");
  }
  return { ...entry, report: parseUsageReport(entry.report) };
}

function pendingFailure({ code, message, details }: CliError): CliError {
  if (code === "CLI_UNAVAILABLE") return { code, message, details };
  if (code !== "GIT_FAILED") return { code, message };
  const git = details as { operation?: unknown; code?: unknown; exitCode?: unknown; output?: unknown } | undefined;
  // Git stderr can include paths and values from the repository configuration.
  const configLine = typeof git?.output === "string" ?
    /^fatal: bad config line ([0-9]+) in file /m.exec(git.output)?.[1] : undefined;
  return {
    code,
    message: configLine ? "Invalid Git configuration at line " + configLine + "." : "Git failed while saving token usage.",
    details: {
      operation: git?.operation === "worktree" || git?.operation === "worktree list" ? "worktree list" : undefined,
      exitCode: typeof git?.exitCode === "number" ? git.exitCode : undefined,
      code: typeof git?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(git.code) ? git.code : undefined,
    },
  };
}

export class TokenUsageQueue {
  private readonly directory: string;
  private readonly delays: readonly number[];
  private readonly budgetChanged?: (project: string) => void;
  private readonly budgetProfile?: string;
  private readonly taskUsageSaved?: (project: string, changed: boolean) => void;
  private tail = Promise.resolve();
  private boards = new Map<string, Map<string, Map<string, PendingFile>>>();
  private lastJournalOrder = 0;
  private budgetWrites = new Map<string, PendingReport>();

  constructor(profile: string, delays: readonly number[] = [5_000, 30_000],
    budgetChanged?: (project: string) => void, budgetProfile?: string,
    taskUsageSaved?: (project: string, changed: boolean) => void) {
    this.directory = join(profile, "pending-token-usage");
    this.delays = delays;
    this.budgetChanged = budgetChanged;
    this.budgetProfile = budgetProfile;
    this.taskUsageSaved = taskUsageSaved;
  }

  restore(): void {
    if (!existsSync(this.directory)) return;
    // Legacy UUID journals precede ordered journals and retain their previous replay order.
    const names = readdirSync(this.directory, { withFileTypes: true })
      .filter(item => item.isFile() && item.name.endsWith(".json")).map(item => item.name);
    const ordered = names.filter(name => name.startsWith("t-")).sort();
    for (const name of [...names.filter(name => !name.startsWith("t-")), ...ordered]) {
      const path = join(this.directory, name);
      const order = /^t-(\d{16})-/.exec(name);
      if (order) this.lastJournalOrder = Math.max(this.lastJournalOrder, Number(order[1]));
      try {
        const parsed = readPending(path);
        if (parsed.budgetRole) {
          this.budgetWrites.set(path, parsed);
          this.sendBudget(path, parsed, 0);
        } else {
          this.schedule(parsed.project, parsed.task!, path);
        }
      } catch {
        console.warn("Could not read a pending token usage report (%s).", name);
      }
    }
  }

  async enqueue(project: string, task: string, report: TokenUsageReport): Promise<void> {
    const entry = { project, task, report };
    for (let attempt = 0; ; attempt++) {
      this.lastJournalOrder = Math.max(Date.now() * 1000, this.lastJournalOrder + 1);
      const path = join(this.directory, "t-" + this.lastJournalOrder + "-" + randomUUID() + ".json");
      try {
        mkdirSync(this.directory, { recursive: true });
        writeJson(path, entry);
        this.schedule(project, task, path);
        return;
      } catch (error) {
        console.warn("Could not journal task token usage for %s (%s).",
          task, (error as NodeJS.ErrnoException).code ?? "UNKNOWN");
        const delay = this.delays[attempt];
        if (delay === undefined) throw error;
        await wait(delay, undefined, { ref: false });
      }
    }
  }

  hasPendingBudget(project: string, midnight: number, now: number): boolean {
    return [...this.budgetWrites.values()].some(entry => entry.project === project &&
      entry.report.records.some(record => record.completedAt !== undefined &&
        record.completedAt >= midnight && record.completedAt <= now));
  }

  enqueueBudget(project: string, role: CodexBudgetRole, report: TokenUsageReport, task?: string, budgetDeliveryTime?: number): void {
    if (!report.records.some(record => record.completedAt !== undefined)) return;
    const path = join(this.directory, randomUUID() + ".json");
    const entry = { project, task, report, budgetRole: role, budgetDeliveryTime };
    this.budgetWrites.set(path, entry);
    this.sendBudget(path, entry, 0);
  }

  private sendBudget(path: string, entry: PendingReport, attempt: number): void {
    try {
      mkdirSync(this.directory, { recursive: true });
      writeJson(path, entry);
      const changed = recordCodexDailyUsage(entry.project, entry.budgetRole!, entry.report, entry.task, this.budgetProfile,
        entry.budgetDeliveryTime);
      this.budgetWrites.delete(path);
      this.removeDelivered(path);
      if (changed || attempt) this.budgetChanged?.(entry.project);
    } catch (error) {
      console.warn("Could not save the board Codex budget (%s).", (error as NodeJS.ErrnoException).code ?? "UNKNOWN");
      if (attempt === 0) this.budgetChanged?.(entry.project);
      const delay = this.delays[attempt];
      if (delay !== undefined) setTimeout(() => this.sendBudget(path, entry, attempt + 1), delay).unref();
    }
  }

  private schedule(project: string, task: string, path: string): void {
    let cards = this.boards.get(project);
    const start = !cards;
    if (!cards) this.boards.set(project, cards = new Map());
    let files = cards.get(task);
    if (!files) cards.set(task, files = new Map());
    if (!files.has(path)) files.set(path, { attempt: 0 });
    if (start) void this.drain(project, cards);
  }

  private async drain(project: string, cards: Map<string, Map<string, PendingFile>>): Promise<void> {
    let busyAttempts = 0;
    while (cards.size) {
      let delay: number | undefined;
      this.tail = this.tail.then(async () => {
        const [task, files] = cards.entries().next().value!;
        const status = await this.deliver(project, task, files);
        if (status === "busy") {
          delay = this.delays[Math.min(busyAttempts++, this.delays.length - 1)] ?? 30_000;
          return;
        }
        busyAttempts = 0;
        delay = status;
        cards.delete(task);
        if (files.size) cards.set(task, files);
      }).catch(error => {
        console.warn("Could not process pending token usage (%s).", (error as NodeJS.ErrnoException).code ?? "UNKNOWN");
        delay = this.delays[0] ?? 30_000;
      });
      await this.tail;
      // Each project queues one bounded CLI call and waits outside the shared queue.
      if (delay !== undefined) await wait(delay, undefined, { ref: false });
    }
    this.boards.delete(project);
  }

  private async deliver(project: string, task: string, files: Map<string, PendingFile>): Promise<"busy" | number | undefined> {
    const batch: { path: string; entry: PendingReport; file: PendingFile }[] = [];
    let readDelay: number | undefined;
    for (const [path, file] of files) {
      if (batch.length && file.single) break;
      try {
        batch.push({ path, file, entry: readPending(path) });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") console.warn("Could not read pending task token usage (%s).", code ?? "UNKNOWN");
        if (code && ["EBUSY", "EACCES", "EPERM", "EMFILE", "ENFILE", "EIO"].includes(code)) {
          readDelay = this.delays[0] ?? 30_000;
          break;
        }
        files.delete(path);
      }
      if (file.single || batch.length === maxTokenUsageBatch) break;
    }
    if (!batch.length) return readDelay;
    const input = batch.length === 1 ? batch[0].entry.report : { reports: batch.map(item => item.entry.report) };
    const result = await callCli<{ usageChanged?: boolean }>(project, ["token-usage", task, "--compact"], input, { retryBusy: false });
    if (result.ok) {
      for (const { path } of batch) {
        files.delete(path);
        this.removeDelivered(path);
      }
      this.taskUsageSaved?.(project, result.data?.usageChanged !== false);
      return readDelay;
    }
    const failure = pendingFailure(result.error);
    if (failure.code === "INVALID_INPUT" && batch.length > 1) {
      for (const { file } of batch) file.single = true;
      return;
    }
    if (failure.code === "BOARD_BUSY") {
      const { path, entry } = batch[0];
      if (entry.failure?.code !== "BOARD_BUSY") this.recordFailure(path, entry, failure);
      return "busy";
    }
    let delay: number | undefined;
    for (const { path, entry, file } of batch) {
      this.recordFailure(path, entry, failure);
      const retry = this.delays[file.attempt++];
      if (retry !== undefined && retryable.has(failure.code)) delay = retry;
      else files.delete(path);
    }
    return delay;
  }

  private recordFailure(path: string, entry: PendingReport, failure: CliError): void {
    console.warn("Task token usage deferred for %s (%s).", entry.task, failure.code);
    try {
      writeJson(path, { ...entry, failure });
    } catch (error) {
      console.warn("Could not record token usage failure for %s (%s).", entry.task, (error as NodeJS.ErrnoException).code ?? "UNKNOWN");
    }
  }

  private removeDelivered(path: string, attempt = 0): void {
    try {
      removeFile(path);
    } catch (error) {
      console.warn("Could not remove a delivered token usage report (%s).", (error as NodeJS.ErrnoException).code ?? "UNKNOWN");
      const delay = this.delays[attempt];
      if (delay !== undefined) setTimeout(() => this.removeDelivered(path, attempt + 1), delay).unref();
    }
  }
}
