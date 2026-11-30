$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class ElectronCheckJob
{
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long TotalUserTime;
        public long TotalKernelTime;
        public long ThisPeriodTotalUserTime;
        public long ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount;
        public uint TotalProcesses;
        public uint ActiveProcesses;
        public uint TotalTerminatedProcesses;
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateJobObjectW", SetLastError = true)]
    private static extern SafeFileHandle CreateJobObject(IntPtr attributes, IntPtr name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        SafeFileHandle job, int informationClass, ref ExtendedLimits limits, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(SafeFileHandle job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(
        SafeFileHandle job, int informationClass, out Accounting information, int size, IntPtr returnLength);

    public static SafeFileHandle Create()
    {
        const int JobObjectExtendedLimitInformation = 9;
        const uint JobObjectLimitKillOnJobClose = 0x2000;
        SafeFileHandle job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        if (job.IsInvalid)
        {
            throw new Win32Exception();
        }
        ExtendedLimits limits = new ExtendedLimits();
        limits.BasicLimitInformation.LimitFlags = JobObjectLimitKillOnJobClose;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)))
        {
            Win32Exception error = new Win32Exception();
            job.Dispose();
            throw error;
        }
        return job;
    }

    public static void Attach(SafeFileHandle job, IntPtr process)
    {
        if (!AssignProcessToJobObject(job, process))
        {
            throw new Win32Exception();
        }
    }

    public static Task WatchWrapper()
    {
        // The wrapper holds the write end. EOF also arrives after TerminateProcess.
        Stream lease = Console.OpenStandardInput();
        return Task.Run(() => lease.ReadByte());
    }

    public static void Stop(SafeFileHandle job)
    {
        const int JobObjectBasicAccountingInformation = 1;
        if (!TerminateJobObject(job, 1))
        {
            throw new Win32Exception();
        }
        Stopwatch wait = Stopwatch.StartNew();
        while (wait.ElapsedMilliseconds < 30000)
        {
            Accounting info;
            if (!QueryInformationJobObject(
                job, JobObjectBasicAccountingInformation, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
            {
                throw new Win32Exception();
            }
            if (info.ActiveProcesses == 0)
            {
                return;
            }
            Thread.Sleep(25);
        }
        throw new TimeoutException("Electron check processes did not exit within 30 seconds.");
    }
}
'@

    $lease = [ElectronCheckJob]::WatchWrapper()
    if ($lease.IsCompleted) { exit 1 }
    $job = [ElectronCheckJob]::Create()
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $env:TASKBOARD_CHECK_NODE
    $start.Arguments = '"' + $env:TASKBOARD_CHECK_LAUNCHER + '" --electron-check-worker'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $worker = [Diagnostics.Process]::Start($start)
    [ElectronCheckJob]::Attach($job, $worker.Handle)
    $attached = $true
    if ($lease.IsCompleted) { exit 1 }
    $worker.StandardInput.WriteLine('start')
    $worker.StandardInput.Close()

    while (-not $worker.WaitForExit(50)) {
        if ($lease.IsCompleted) { exit 1 }
    }
    exit $worker.ExitCode
} finally {
    try {
        if ($attached) { [ElectronCheckJob]::Stop($job) }
    } finally {
        if ($job) { $job.Dispose() }
        if ($worker) {
            if (-not $attached -and -not $worker.HasExited) { $worker.Kill() }
            $worker.WaitForExit()
            $worker.Dispose()
        }
        # Keep the cleanup outside the job. Node also handles read-only Git fixture files.
        & $env:TASKBOARD_CHECK_NODE $env:TASKBOARD_CHECK_LAUNCHER --electron-check-cleanup
        if ($LASTEXITCODE -ne 0) { exit 1 }
    }
}
