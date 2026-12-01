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
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function submissionJobRecord(name: string): string {
  return "taskboard submission job v1: " + name + "\n";
}

function validBootId(value: string): boolean {
  return uuidPattern.test(value) && value !== "00000000-0000-0000-0000-000000000000";
}

export function submissionJobRegistration(contents: string | undefined, name: string): { bootId?: string } | undefined {
  const record = submissionJobRecord(name);
  if (contents === record) {
    return {};
  }
  if (!contents?.startsWith(record)) {
    return;
  }
  const registration = contents.slice(record.length);
  const match = /^pid: [1-9][0-9]{0,9}\n(?:boot: ([a-f0-9-]{36})\n)?$/.exec(registration);
  if (match && match[0] === registration && (match[1] === undefined || validBootId(match[1]))) {
    return { bootId: match[1] };
  }
}

const bootApi = String.raw`
public static class TaskboardWindowsBoot {
    [StructLayout(LayoutKind.Sequential)]
    private struct BootEnvironment {
        public Guid BootIdentifier;
        public int FirmwareType;
        public ulong BootFlags;
    }

    [DllImport("ntdll.dll")]
    private static extern int NtQuerySystemInformation(int informationClass,
        out BootEnvironment environment, int length, out int returnedLength);

    public static string Identifier() {
        const int SystemBootEnvironmentInformation = 90;
        BootEnvironment environment;
        int returnedLength;
        int status = NtQuerySystemInformation(SystemBootEnvironmentInformation, out environment,
            Marshal.SizeOf(typeof(BootEnvironment)), out returnedLength);
        if (status != 0 || returnedLength < 16 || environment.BootIdentifier == Guid.Empty) {
            return null;
        }
        return environment.BootIdentifier.ToString("D");
    }
}
`;

const readBoot = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
${bootApi}
'@
[TaskboardWindowsBoot]::Identifier()
`;

function windowsPowerShellCommand(script: string): [string, string[]] {
  const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return [executable, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ]];
}

export function currentWindowsBootId(): string | undefined {
  if (process.platform !== "win32") {
    return;
  }
  const [executable, args] = windowsPowerShellCommand(readBoot);
  const result = spawnSync(executable, args, { encoding: "utf8", timeout: 30_000, windowsHide: true });
  if (!result.error && result.status === 0) {
    const value = result.stdout.trim();
    if (validBootId(value)) {
      return value;
    }
  }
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

${bootApi}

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
            record += "pid: " + Process.GetCurrentProcess().Id + "\n";
            string bootId = TaskboardWindowsBoot.Identifier();
            if (bootId != null) {
                record += "boot: " + bootId + "\n";
            }
            using (var stream = new FileStream(registration, FileMode.CreateNew, FileAccess.Write, FileShare.Read)) {
                byte[] bytes = Encoding.UTF8.GetBytes(record);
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
  const [executable, args] = windowsPowerShellCommand(watchJob);
  const result = spawnSync(executable, args, {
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
          return submissionJobRegistration(readFileSync(path, "utf8"), name) !== undefined;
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
