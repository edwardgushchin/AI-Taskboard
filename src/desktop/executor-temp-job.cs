using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

public static class ExecutorTempJob
{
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
        if (!success) {
            throw new Win32Exception();
        }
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
            if (!job.IsInvalid) {
                return "present";
            }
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
        if (ActiveProcesses(job) == 0) {
            return;
        }
        Require(TerminateJobObject(job, 1));
        Stopwatch timer = Stopwatch.StartNew();
        while (ActiveProcesses(job) != 0) {
            if (timer.ElapsedMilliseconds >= 30000) {
                throw new TimeoutException("Executor job did not drain.");
            }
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
            using (var receipt = new FileStream(proof, FileMode.Open, FileAccess.ReadWrite, FileShare.Read)) {
                // Open and hold the specific process object. A reused PID must not become our owner.
                IntPtr ownerHandle = owner.Handle;
                long ownerBirth = owner.StartTime.ToFileTimeUtc();
                long launcherBirth = launcher.StartTime.ToFileTimeUtc();
                if (ownerBirth >= launched || launcherBirth < launched || owner.HasExited) {
                    return 1;
                }
                receipt.Position = 512;
                if (receipt.Length != 1024 || receipt.ReadByte() != 0) {
                    return 1;
                }
                var startup = new StartupInfo {
                    Size = Marshal.SizeOf(typeof(StartupInfo)), Flags = 0x100,
                    Input = GetStdHandle(-10), Output = GetStdHandle(-11), Error = GetStdHandle(-12)
                };
                const int suspended = 0x4;
                const int noWindow = 0x08000000;
                ProcessInfo provider;
                if (!CreateProcess(executable, new StringBuilder(args), IntPtr.Zero, IntPtr.Zero,
                    true, suspended | noWindow, IntPtr.Zero, null, ref startup, out provider)) {
                    int code = Marshal.GetLastWin32Error();
                    string message = new Win32Exception(code).Message;
                    Console.Error.WriteLine("CreateProcess failed (Win32 error {0}): {1}", code, message);
                    string detail = Convert.ToBase64String(Encoding.UTF8.GetBytes(
                        message.Substring(0, Math.Min(message.Length, 56))));
                    string failure = String.Format("{0} {1} {2} {3} {4} 0 0 {5} F P {6} {7}\n",
                        token, ownerPid, ownerBirth, launcher.Id, launcherBirth,
                        DateTime.UtcNow.ToFileTimeUtc(), code, detail);
                    receipt.Position = 512;
                    byte[] bytes = Encoding.UTF8.GetBytes(failure);
                    receipt.Write(bytes, 0, bytes.Length);
                    receipt.Flush(true);
                    return 1;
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
        } catch (Win32Exception error) {
            Console.Error.WriteLine("Taskboard executor job: Win32 error " + error.NativeErrorCode);
            return 1;
        }
    }

    public static int Main()
    {
        try {
            if (Environment.GetEnvironmentVariable("TASKBOARD_EXECUTOR_JOB_PROBE") == "1") {
                string line;
                while ((line = Console.ReadLine()) != null) {
                    if (!Regex.IsMatch(line, "^[0-9a-f-]{36}$")) {
                        continue;
                    }
                    string state = JobState(line);
                    if (state == "gone") {
                        Console.WriteLine(line);
                    }
                    if (state == "present") {
                        Console.WriteLine("present " + line);
                    }
                }
                return 0;
            }

            string temp = Environment.GetEnvironmentVariable("TASKBOARD_RUN_TEMP");
            string pid = Environment.GetEnvironmentVariable("TASKBOARD_RUN_OWNER");
            string time = Environment.GetEnvironmentVariable("TASKBOARD_RUN_LAUNCHED");
            if (!Regex.IsMatch(pid, @"\A[1-9][0-9]{0,9}\z") || !Regex.IsMatch(time, @"\A[0-9]{17,18}\z")) {
                return 1;
            }
            int owner = int.Parse(pid);
            long launched = long.Parse(time);
            string token = Environment.GetEnvironmentVariable("TASKBOARD_RUN_TOKEN");
            string executable = Environment.GetEnvironmentVariable("TASKBOARD_RUN_EXE");
            string command = Environment.GetEnvironmentVariable("TASKBOARD_RUN_COMMAND");
            foreach (string key in Environment.GetEnvironmentVariables().Keys) {
                if (key.StartsWith("TASKBOARD_RUN_", StringComparison.OrdinalIgnoreCase)) {
                    Environment.SetEnvironmentVariable(key, null);
                }
            }
            Environment.SetEnvironmentVariable("TEMP", temp);
            Environment.SetEnvironmentVariable("TMP", temp);
            Environment.SetEnvironmentVariable("TMPDIR", temp);
            return Run(owner, launched, executable, command, temp + ".stop", temp + ".owner", token);
        } catch (Exception error) {
            Console.Error.WriteLine("Taskboard executor job: " + error.GetType().Name);
            return 1;
        }
    }
}
