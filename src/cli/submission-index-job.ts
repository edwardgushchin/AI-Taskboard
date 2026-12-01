import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isSea } from "node:sea";
import { setTimeout as pause } from "node:timers/promises";
import { directory } from "./storage.ts";

export const jobReadySuffix = ".job-ready";
export const jobExitedSuffix = ".job-exited";
export const submissionJobCommand = "submission-index-job-watcher";
const requestVariable = "TASKBOARD_SUBMISSION_JOB";

export function submissionJobRecord(name: string): string {
  return "taskboard submission job v1: " + name + "\n";
}

const watchJob = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.ComponentModel;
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
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int informationClass,
        out Accounting accounting, int length, IntPtr returnedLength);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    public static void Watch(int worker, string ready, string exited, string record) {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        try {
            const uint ProcessTerminate = 0x0001;
            const uint ProcessSetQuota = 0x0100;
            IntPtr process = OpenProcess(ProcessTerminate | ProcessSetQuota, false, worker);
            if (process == IntPtr.Zero) throw new Win32Exception();
            try {
                if (!AssignProcessToJobObject(job, process)) throw new Win32Exception();
            } finally {
                CloseHandle(process);
            }
            using (var stream = new FileStream(ready, FileMode.CreateNew, FileAccess.Write, FileShare.Read)) {
                byte[] bytes = Encoding.UTF8.GetBytes(record);
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
            Accounting accounting;
            do {
                const int BasicAccountingInformation = 1;
                if (!QueryInformationJobObject(job, BasicAccountingInformation, out accounting,
                    Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) throw new Win32Exception();
                if (accounting.ActiveProcesses != 0) Thread.Sleep(100);
            } while (accounting.ActiveProcesses != 0);
            File.Move(ready, exited);
        } finally {
            CloseHandle(job);
        }
    }
}
'@
$request = ConvertFrom-Json $env:TASKBOARD_SUBMISSION_JOB
[TaskboardSubmissionJob]::Watch($request.worker, $request.ready, $request.exited, $request.record)
`;

export function runSubmissionJobWatcher(project: string): number {
  const name = process.env[requestVariable];
  if (process.platform !== "win32" || !isAbsolute(project) ||
      !name || !/^\.index-[1-9][0-9]{0,9}-[a-f0-9-]{36}$/.test(name)) {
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
        ready: index + jobReadySuffix,
        exited: index + jobExitedSuffix,
        record: submissionJobRecord(name),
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
  const ready = index + jobReadySuffix;
  const record = submissionJobRecord(name);
  const prefix = isSea() ? [] : ["--disable-warning=ExperimentalWarning", process.argv[1]];
  const watcher = spawn(process.execPath, [
    ...prefix, "--project", project, submissionJobCommand,
  ], {
    env: { ...process.env, [requestVariable]: name },
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  let closed = false;
  const exit = new Promise<void>(resolve => watcher.once("close", () => {
    closed = true;
    resolve();
  }));
  watcher.on("error", () => { /* The close event also covers spawn failures. */ });
  const deadline = performance.now() + 15_000;
  while (!closed && performance.now() < deadline) {
    try {
      if (readFileSync(ready, "utf8") === record) {
        watcher.unref();
        return true;
      }
    } catch (error) {
      if (!["ENOENT", "EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        throw error;
      }
    }
    await pause(25);
  }
  watcher.kill();
  await exit;
  return false;
}
