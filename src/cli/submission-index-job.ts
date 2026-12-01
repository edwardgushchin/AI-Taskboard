import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isSea } from "node:sea";
import { setTimeout as pause } from "node:timers/promises";
import { directory } from "./storage.ts";

export const jobReadySuffix = ".job-ready";
export const jobGuardSuffix = ".job-guard";
export const jobExitedSuffix = ".job-exited";
export const submissionJobCommand = "submission-index-job-watcher";
const requestVariable = "TASKBOARD_SUBMISSION_JOB";
const roleVariable = "TASKBOARD_SUBMISSION_JOB_ROLE";
const startupTimeoutMs = 60_000;

export function submissionJobRecord(name: string): string {
  return "taskboard submission job v1: " + name + "\n";
}

export function matchesSubmissionJobRecord(contents: string | undefined, name: string): boolean {
  const record = submissionJobRecord(name);
  return contents === record || Boolean(contents?.startsWith(record) &&
    /^pid: [1-9][0-9]{0,9}\n$/.test(contents.slice(record.length)));
}

const watchJob = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class TaskboardSubmissionJob {
    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int informationClass,
        out Accounting accounting, int length, IntPtr returnedLength);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static IntPtr Begin(string name, int worker) {
        IntPtr job = CreateJobObject(IntPtr.Zero, name);
        int error = Marshal.GetLastWin32Error();
        if (job == IntPtr.Zero) {
            throw new Win32Exception(error);
        }
        try {
            const int AlreadyExists = 183;
            if (error == AlreadyExists) {
                throw new Win32Exception(error);
            }
            const uint ProcessTerminate = 0x0001;
            const uint ProcessSetQuota = 0x0100;
            IntPtr process = OpenProcess(ProcessTerminate | ProcessSetQuota, false, worker);
            if (process == IntPtr.Zero) {
                throw new Win32Exception();
            }
            try {
                if (!AssignProcessToJobObject(job, process)) {
                    throw new Win32Exception();
                }
            } finally {
                CloseHandle(process);
            }
            return job;
        } catch {
            CloseHandle(job);
            throw;
        }
    }

    public static void Watch(int worker, string jobName, string ready, string registration,
        string exited, string record, bool guard, int startupTimeoutMs) {
        const uint JobQuery = 0x0004;
        IntPtr job;
        if (guard) {
            // The first observer publishes this file only after assigning the worker.
            var deadline = Stopwatch.StartNew();
            while (!File.Exists(ready) && deadline.ElapsedMilliseconds < startupTimeoutMs) {
                Thread.Sleep(25);
            }
            job = OpenJobObject(JobQuery, false, jobName);
            if (job == IntPtr.Zero) {
                throw new Win32Exception();
            }
        } else {
            job = Begin(jobName, worker);
        }
        try {
            using (var stream = new FileStream(registration, FileMode.CreateNew, FileAccess.Write, FileShare.Read)) {
                byte[] bytes = Encoding.UTF8.GetBytes(record + "pid: " + Process.GetCurrentProcess().Id + "\n");
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
            Accounting accounting;
            do {
                const int BasicAccountingInformation = 1;
                if (!QueryInformationJobObject(job, BasicAccountingInformation, out accounting,
                    Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) {
                    throw new Win32Exception();
                }
                if (accounting.ActiveProcesses != 0) {
                    Thread.Sleep(100);
                }
            } while (accounting.ActiveProcesses != 0);
            try {
                File.Move(registration, exited);
            } catch (IOException) {
                // The other observer may already have published the receipt,
                // and maintenance may already have removed both registrations.
                if (!File.Exists(exited) && File.Exists(registration)) {
                    throw;
                }
            }
        } finally {
            CloseHandle(job);
        }
    }
}
'@
$request = ConvertFrom-Json $env:TASKBOARD_SUBMISSION_JOB
[TaskboardSubmissionJob]::Watch($request.worker, $request.job, $request.ready, $request.registration,
    $request.exited, $request.record, $request.guard, $request.startupTimeoutMs)
`;

export function runSubmissionJobWatcher(project: string): number {
  const name = process.env[requestVariable];
  const role = process.env[roleVariable];
  if (process.platform !== "win32" || !isAbsolute(project) ||
      !name || !/^\.index-[1-9][0-9]{0,9}-[a-f0-9-]{36}$/.test(name) ||
      (role !== "watcher" && role !== "guard")) {
    return 1;
  }
  const board = join(project, ".tasks");
  const pending = join(board, "pending");
  directory(board);
  directory(pending);
  const index = join(pending, name);
  const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(executable, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(watchJob, "utf16le").toString("base64"),
  ], {
    env: {
      ...process.env,
      [requestVariable]: JSON.stringify({
        worker: process.ppid,
        job: "Local\\AI.Taskboard.Submission" + name,
        ready: index + jobReadySuffix,
        registration: index + (role === "guard" ? jobGuardSuffix : jobReadySuffix),
        exited: index + jobExitedSuffix,
        record: submissionJobRecord(name),
        guard: role === "guard",
        startupTimeoutMs,
      }),
    },
    windowsHide: true,
  });
  return result.status ?? 1;
}

// Launch outside the job. A detached Node process can run Windows PowerShell
// with hidden, redirected stdio even when the CLI has no console.
export async function watchSubmissionJob(project: string, index: string, name: string): Promise<boolean> {
  if (process.platform !== "win32") {
    return false;
  }
  const prefix = isSea() ? [] : ["--disable-warning=ExperimentalWarning", process.argv[1]];
  const observers = ["watcher", "guard"].map(role => {
    const child = spawn(process.execPath, [
      ...prefix, "--project", project, submissionJobCommand,
    ], {
      env: { ...process.env, [requestVariable]: name, [roleVariable]: role },
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    const exit = new Promise<void>(resolve => child.once("close", resolve));
    child.on("error", () => { /* The close event also covers spawn failures. */ });
    return { child, exit };
  });
  const registrations = [index + jobReadySuffix, index + jobGuardSuffix];
  const deadline = performance.now() + startupTimeoutMs;
  try {
    while (observers.every(({ child }) => child.pid && child.exitCode === null && child.signalCode === null) &&
        performance.now() < deadline) {
      if (registrations.every(path => {
        try {
          return matchesSubmissionJobRecord(readFileSync(path, "utf8"), name);
        } catch (error) {
          if (!["ENOENT", "EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
            throw error;
          }
          return false;
        }
      })) {
        for (const { child } of observers) {
          child.unref();
        }
        return true;
      }
      await pause(25);
    }
  } catch (error) {
    await stopObservers();
    throw error;
  }
  await stopObservers();
  return false;

  async function stopObservers() {
    for (const { child } of observers) {
      child.kill();
    }
    await Promise.all(observers.map(({ exit }) => exit));
  }
}
