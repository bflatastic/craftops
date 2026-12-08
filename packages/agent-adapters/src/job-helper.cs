// Holds one Windows job object per agent process. Whatever a process starts after it joined a job belongs to the job,
// also when the process in between has ended, so ending the job ends all of it. Compiled by Windows PowerShell's
// Add-Type, so this is C# 5: no string interpolation, no `?.`, no expression-bodied members, no `out var`.
//
// One request per line on stdin, fields separated by a tab: "add\t<pid>" puts the process in a job of its own,
// "end\t<pid>" ends everything in that job, "ping" is answered with "ok". Every job ends with this process, however
// it ends: the handles close, and a job that loses its last handle ends what is in it.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class JobHelper
{
    [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMITS { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
    [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong ReadOperations, WriteOperations, OtherOperations, ReadTransfer, WriteTransfer, OtherTransfer; }
    [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMITS { public BASIC_LIMITS Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref EXTENDED_LIMITS limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    const int EXTENDED_LIMIT_INFORMATION = 9;
    const uint KILL_ON_JOB_CLOSE = 0x2000;
    const uint PROCESS_TERMINATE = 0x0001, PROCESS_SET_QUOTA = 0x0100;

    static IntPtr Join(int pid)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return IntPtr.Zero;
        EXTENDED_LIMITS limits = new EXTENDED_LIMITS();
        limits.Basic.LimitFlags = KILL_ON_JOB_CLOSE;
        IntPtr process = OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA, false, pid);
        bool joined = process != IntPtr.Zero && SetInformationJobObject(job, EXTENDED_LIMIT_INFORMATION, ref limits, Marshal.SizeOf(typeof(EXTENDED_LIMITS))) && AssignProcessToJobObject(job, process);
        if (process != IntPtr.Zero) CloseHandle(process);
        if (joined) return job;
        CloseHandle(job);
        return IntPtr.Zero;
    }

    public static void Run()
    {
        Dictionary<string, IntPtr> jobs = new Dictionary<string, IntPtr>();
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            string[] fields = line.Split('\t');
            int pid;
            IntPtr job;
            if (fields[0] == "ping")
            {
                Console.Out.WriteLine("ok");
                Console.Out.Flush();
            }
            else if (fields.Length == 2 && fields[0] == "add" && int.TryParse(fields[1], out pid) && !jobs.ContainsKey(fields[1]))
            {
                job = Join(pid);
                if (job != IntPtr.Zero) jobs[fields[1]] = job;
            }
            else if (fields.Length == 2 && fields[0] == "end" && jobs.TryGetValue(fields[1], out job))
            {
                TerminateJobObject(job, 1);
                CloseHandle(job);
                jobs.Remove(fields[1]);
            }
        }
    }
}
