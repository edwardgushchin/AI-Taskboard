$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-StartupFailure($stage, $code, $reason) {
    $detail = ($reason -replace '[\x00-\x1f\x7f]', ' ').Trim()
    if ($detail.Length -gt 56) { $detail = $detail.Substring(0, 56) }
    if (!$detail) { $detail = 'Unknown startup error' }
    if ($stage -eq 'C') {
        $volume = [IO.Path]::GetPathRoot($compileTemp)
        $label = if ($code -in 39, 112) { 'ENOSPC' } else { 'Compilation failed' }
        $detail = "$label on volume $volume while compiling the Windows executor helper: $detail"
        [Console]::Error.WriteLine($detail)
    } else {
        [Console]::Error.WriteLine("CreateProcess failed (Win32 error ${code}): $detail")
    }
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($detail))
    if ($probe) {
        [Console]::Error.WriteLine("TASKBOARD_EXECUTOR_DIAGNOSTIC $encoded")
        return
    }
    try {
        $ownerProcess = [Diagnostics.Process]::GetProcessById($owner)
        $launcher = [Diagnostics.Process]::GetCurrentProcess()
        try {
            $ownerBirth = $ownerProcess.StartTime.ToFileTimeUtc()
            $launcherBirth = $launcher.StartTime.ToFileTimeUtc()
            if ($ownerBirth -ge $launched -or $launcherBirth -lt $launched) { return }
            $recorded = [DateTime]::UtcNow.ToFileTimeUtc()
            $record = "$token $owner $ownerBirth $PID $launcherBirth 0 0 $recorded F $stage $code $encoded`n"
            $bytes = [Text.Encoding]::UTF8.GetBytes($record)
            if ($bytes.Length -gt 512) { throw 'Executor startup diagnostic exceeds its reserved record' }
            $receipt = [IO.File]::Open("$runTemp.owner", 'Open', 'ReadWrite', 'Read')
            try {
                $receipt.Position = 512
                if ($receipt.Length -ne 1024 -or $receipt.ReadByte() -ne 0) { return }
                $receipt.Position = 512
                $receipt.Write($bytes, 0, $bytes.Length)
                $receipt.Flush($true)
            } finally { $receipt.Dispose() }
        } finally {
            $launcher.Dispose()
            $ownerProcess.Dispose()
        }
    } catch {
        [Console]::Error.WriteLine("Could not record the early executor startup failure: " + $_.Exception.Message)
    }
}

try {
    # Compilation uses the host's temporary folder. Only the provider inherits the run folder.
    $runTemp = $env:TASKBOARD_RUN_TEMP
    $compileTemp = [IO.Path]::GetTempPath()
    $probe = $env:TASKBOARD_EXECUTOR_JOB_PROBE -eq '1'
    $owner = [int] $env:TASKBOARD_RUN_OWNER
    $launched = [long] $env:TASKBOARD_RUN_LAUNCHED
    $token = $env:TASKBOARD_RUN_TOKEN
    $compiling = $true
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class ExecutorTempJob
{
    public sealed class ProviderStartException : Win32Exception
    {
        public ProviderStartException(int code) : base(code) {}
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public short ShowWindow, ReservedSize;
        public IntPtr ReservedData, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public int Pid, Tid;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public int PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle OpenJobObject(uint access, bool inherit, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, IntPtr value, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(
        SafeFileHandle job, int kind, out Accounting value, int size, IntPtr returnedSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(SafeFileHandle job, uint exitCode);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(
        string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, int flags, IntPtr environment, string cwd, ref StartupInfo startup, out ProcessInfo process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int id);

    private static void Require(bool success)
    {
        if (!success) throw new Win32Exception();
    }

    private static string JobName(string token)
    {
        return @"Global\AI-Taskboard-Executor-" + token;
    }

    public static string JobState(string token)
    {
        const uint jobObjectQuery = 4;
        const int fileNotFound = 2;
        using (SafeFileHandle job = OpenJobObject(jobObjectQuery, false, JobName(token))) {
            if (!job.IsInvalid) return "present";
            return Marshal.GetLastWin32Error() == fileNotFound ? "gone" : "unverified";
        }
    }

    private static SafeFileHandle CreateJob(string token)
    {
        SafeFileHandle job = CreateJobObject(IntPtr.Zero, JobName(token));
        int errorCode = Marshal.GetLastWin32Error();
        Require(!job.IsInvalid);
        const int alreadyExists = 183;
        if (errorCode == alreadyExists) {
            job.Dispose();
            throw new Win32Exception(errorCode);
        }
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION. The zeroed buffer fits both Windows ABIs.
        const int extendedLimitInformation = 9;
        const int killOnJobClose = 0x2000;
        byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
        BitConverter.GetBytes(killOnJobClose).CopyTo(limits, 16);
        GCHandle pinned = GCHandle.Alloc(limits, GCHandleType.Pinned);
        try {
            Require(SetInformationJobObject(job, extendedLimitInformation, pinned.AddrOfPinnedObject(), limits.Length));
            return job;
        } catch {
            job.Dispose();
            throw;
        } finally {
            pinned.Free();
        }
    }

    private static int ActiveProcesses(SafeFileHandle job)
    {
        Accounting result;
        Require(QueryInformationJobObject(job, 1, out result, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
        return result.ActiveProcesses;
    }

    private static void Drain(SafeFileHandle job)
    {
        if (ActiveProcesses(job) == 0) return;
        Require(TerminateJobObject(job, 1));
        Stopwatch timer = Stopwatch.StartNew();
        while (ActiveProcesses(job) != 0) {
            if (timer.ElapsedMilliseconds >= 30000) throw new TimeoutException("Executor job did not drain.");
            Thread.Sleep(25);
        }
    }

    private static bool StopRequested(string stop)
    {
        using (var signal = new FileStream(stop, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) {
            return signal.ReadByte() == 1;
        }
    }

    private static void Record(FileStream receipt, string identity, char phase)
    {
        string record = String.Format("{0} {1} {2}\n", identity, DateTime.UtcNow.ToFileTimeUtc(), phase);
        byte[] encoded = Encoding.UTF8.GetBytes(record);
        receipt.Position = 512; // The desktop reserves this half before starting the supervisor.
        receipt.Write(encoded, 0, encoded.Length);
        receipt.Flush(true);
    }

    public static int Run(int ownerPid, long launched, string executable, string args, string stop, string proof, string token)
    {
        try {
            using (Process owner = Process.GetProcessById(ownerPid))
            using (Process launcher = Process.GetCurrentProcess())
            using (SafeFileHandle job = CreateJob(token))
            using (var receipt = new FileStream(proof, FileMode.Open, FileAccess.Write, FileShare.Read)) {
                // Open and hold the specific process object. A reused PID must not become our owner.
                IntPtr ownerHandle = owner.Handle;
                long ownerBirth = owner.StartTime.ToFileTimeUtc();
                long launcherBirth = launcher.StartTime.ToFileTimeUtc();
                if (ownerBirth >= launched || launcherBirth < launched || owner.HasExited) return 1;
                var startup = new StartupInfo {
                    Size = Marshal.SizeOf(typeof(StartupInfo)), Flags = 0x100,
                    Input = GetStdHandle(-10), Output = GetStdHandle(-11), Error = GetStdHandle(-12)
                };
                const int suspended = 0x4;
                const int noWindow = 0x08000000;
                ProcessInfo provider;
                if (!CreateProcess(executable, new StringBuilder(args), IntPtr.Zero, IntPtr.Zero,
                    true, suspended | noWindow, IntPtr.Zero, null, ref startup, out provider)) {
                    throw new ProviderStartException(Marshal.GetLastWin32Error());
                }
                using (var process = new SafeFileHandle(provider.Process, true))
                using (var thread = new SafeFileHandle(provider.Thread, true)) {
                    string identity;
                    try {
                        // No user code runs before the process is in the job.
                        Require(AssignProcessToJobObject(job, provider.Process));
                        using (Process child = Process.GetProcessById(provider.Pid)) {
                            identity = String.Format("{0} {1} {2} {3} {4} {5} {6}",
                                token, ownerPid, ownerBirth, launcher.Id, launcherBirth, provider.Pid,
                                child.StartTime.ToFileTimeUtc());
                        }
                        Record(receipt, identity, 'A');
                        Require(ResumeThread(provider.Thread) != uint.MaxValue);
                    } catch {
                        TerminateProcess(provider.Process, 1);
                        throw;
                    }
                    uint exitCode = 1;
                    try {
                        while (!StopRequested(stop) && WaitForSingleObject(ownerHandle, 0) == 258) {
                            uint result = WaitForSingleObject(provider.Process, 100);
                            if (result == 0) {
                                Require(GetExitCodeProcess(provider.Process, out exitCode));
                                break;
                            }
                            Require(result == 258);
                        }
                    } finally {
                        Drain(job);
                    }
                    // Kept beside the sandbox directory so a partial delete or a provider cannot erase it.
                    Record(receipt, identity, 'D');
                    return unchecked((int)exitCode);
                }
            }
        } catch (ProviderStartException) {
            throw;
        } catch (Win32Exception error) {
            Console.Error.WriteLine("Taskboard executor job: Win32 error " + error.NativeErrorCode);
            return 1;
        }
    }
}
'@
    $compiling = $false
    if ($probe) {
        while ($null -ne ($line = [Console]::ReadLine())) {
            if ($line -cmatch '^[0-9a-f-]{36}$') {
                $state = [ExecutorTempJob]::JobState($line)
                if ($state -eq 'gone') { [Console]::WriteLine($line) }
                elseif ($state -eq 'present') { [Console]::WriteLine('present ' + $line) }
            }
        }
        exit 0
    }
    $executable = $env:TASKBOARD_RUN_EXE
    $commandLine = $env:TASKBOARD_RUN_COMMAND
    Get-ChildItem Env:TASKBOARD_RUN_* | ForEach-Object { Remove-Item -LiteralPath ('Env:' + $_.Name) }
    $env:TEMP = $runTemp
    $env:TMP = $runTemp
    $env:TMPDIR = $runTemp
    exit [ExecutorTempJob]::Run($owner, $launched, $executable, $commandLine, "$runTemp.stop", "$runTemp.owner", $token)
} catch {
    $fault = $_.Exception
    $messages = @()
    $code = 0
    for ($cause = $fault; $cause; $cause = $cause.InnerException) {
        if ($cause -is [ComponentModel.Win32Exception]) { $code = $cause.NativeErrorCode }
        if ($cause.HResult -eq -2147024784) { $code = 112 }
        if ($cause.HResult -eq -2147024857) { $code = 39 }
        $messages += $cause.Message
    }
    $reason = $messages[-1]
    if ($compiling) {
        if ($code -notin 39, 112) {
            foreach ($diskError in 112, 39) {
                $diskMessage = [ComponentModel.Win32Exception]::new($diskError).Message
                foreach ($message in $messages) {
                    if ($message.IndexOf($diskMessage, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                        $message -match '\b(?:ENOSPC|not enough (?:free )?space|disk (?:is )?full)\b') {
                        $reason = $message
                        $code = $diskError
                        break
                    }
                }
                if ($code -in 39, 112) { break }
            }
        }
        Write-StartupFailure 'C' $code $reason
    } elseif ($fault.InnerException -is [ExecutorTempJob+ProviderStartException]) {
        Write-StartupFailure 'P' $code $reason
    } else {
        [Console]::Error.WriteLine('Taskboard executor job: ' + $fault.GetType().Name)
    }
    exit 1
}
