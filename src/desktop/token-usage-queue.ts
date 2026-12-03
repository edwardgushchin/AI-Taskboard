import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { readJson, removeFile, writeJson } from "../cli/storage.ts";
import { parseUsageReport } from "../cli/token-usage.ts";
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
  private readonly taskUsageSaved?: (project: string) => void;
  private tail = Promise.resolve();
  private busyBoards = new Map<string, Set<string>>();
  private budgetWrites = new Map<string, PendingReport>();

  constructor(profile: string, delays: readonly number[] = [5_000, 30_000],
    budgetChanged?: (project: string) => void, budgetProfile?: string,
    taskUsageSaved?: (project: string) => void) {
    this.directory = join(profile, "pending-token-usage");
    this.delays = delays;
    this.budgetChanged = budgetChanged;
    this.budgetProfile = budgetProfile;
    this.taskUsageSaved = taskUsageSaved;
  }

  restore(): void {
    if (!existsSync(this.directory)) return;
    for (const name of readdirSync(this.directory, { withFileTypes: true })) {
      if (!name.isFile() || !name.name.endsWith(".json")) continue;
      const path = join(this.directory, name.name);
      try {
        const parsed = readPending(path);
        if (parsed.budgetRole) {
          this.budgetWrites.set(path, parsed);
          this.sendBudget(path, parsed, 0);
        } else {
          void this.send(path, parsed, 0);
        }
      } catch {
        console.warn("Could not read a pending token usage report (%s).", name.name);
      }
    }
  }

  enqueue(project: string, task: string, report: TokenUsageReport): Promise<void> {
    const path = join(this.directory, randomUUID() + ".json");
    return this.stageTask(path, { project, task, report }, 0);
  }

  private async stageTask(path: string, entry: PendingReport, attempt: number): Promise<void> {
    try {
      mkdirSync(this.directory, { recursive: true });
      // Persist before spawning: success with a lost reply can be replayed by ID and sequence.
      writeJson(path, entry);
    } catch (error) {
      console.warn("Could not journal task token usage for %s (%s).",
        entry.task, (error as NodeJS.ErrnoException).code ?? "UNKNOWN");
      const delay = this.delays[attempt];
      if (delay !== undefined) setTimeout(() => void this.stageTask(path, entry, attempt + 1), delay).unref();
      return;
    }
    return this.send(path, entry, 0);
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

  private send(path: string, entry: PendingReport, attempt: number): Promise<void> {
    return this.serialize(async () => {
      const pending = this.busyBoards.get(entry.project);
      if (pending) pending.add(path);
      else if (await this.deliver(path, entry, attempt) === "BOARD_BUSY") {
        const paths = new Set([path]);
        this.busyBoards.set(entry.project, paths);
        void this.retryBusyBoard(entry.project, paths);
      }
    });
  }

  private serialize(operation: () => Promise<void>): Promise<void> {
    this.tail = this.tail.then(operation).catch(error => {
      console.warn("Could not process a pending token usage report (%s).", (error as NodeJS.ErrnoException).code ?? "UNKNOWN");
    });
    return this.tail;
  }

  private async retryBusyBoard(project: string, paths: Set<string>): Promise<void> {
    let busyAttempts = 1;
    while (paths.size) {
      if (busyAttempts) {
        const delay = this.delays[Math.min(busyAttempts, this.delays.length) - 1] ?? 30_000;
        await wait(delay, undefined, { ref: false });
      }
      const path = paths.values().next().value!;
      let stillBusy = false;
      await this.serialize(async () => {
        let entry: PendingReport;
        try {
          entry = readPending(path);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOENT") console.warn("Could not read deferred task token usage (%s).", code ?? "UNKNOWN");
          if (code && ["EBUSY", "EACCES", "EPERM", "EMFILE", "ENFILE", "EIO"].includes(code)) {
            // A locked journal file should not strand the other reports from this board.
            paths.delete(path);
            paths.add(path);
            stillBusy = true;
          }
          return;
        }
        stillBusy = await this.deliver(path, entry, 0) === "BOARD_BUSY";
      });
      if (!stillBusy) paths.delete(path);
      busyAttempts = stillBusy ? busyAttempts + 1 : 0;
    }
    this.busyBoards.delete(project);
  }

  private async deliver(path: string, entry: PendingReport, attempt: number): Promise<string | undefined> {
    const result = await callCli(entry.project, ["token-usage", entry.task!, "--compact"], entry.report, { retryBusy: false });
    if (result.ok) {
      this.removeDelivered(path);
      this.taskUsageSaved?.(entry.project);
      return;
    }
    const failure = pendingFailure(result.error);
    const delay = this.delays[attempt];
    if (delay !== undefined && retryable.has(failure.code)) {
      setTimeout(() => void this.send(path, entry, attempt + 1), delay).unref();
    }
    if (failure.code !== "BOARD_BUSY" || entry.failure?.code !== "BOARD_BUSY") {
      console.warn("Task token usage deferred for %s (%s).", entry.task, failure.code);
      try {
        writeJson(path, { ...entry, failure });
      } catch (error) {
        // The original report is durable even when recording the diagnostic fails.
        console.warn("Could not record token usage failure for %s (%s).", entry.task, (error as NodeJS.ErrnoException).code ?? "UNKNOWN");
      }
    }
    return failure.code;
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
