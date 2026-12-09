using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Pe.Launcher;

// Node blocks on --bootstrap-fd 0 and exits non-zero if the pipe closes without an envelope,
// so it cannot listen before we bind its process tree and write the bootstrap JSON.
internal sealed class ChildLifetime : IDisposable {
    private readonly SafeFileHandle _job = CreateJobObject(IntPtr.Zero, null);

    internal ChildLifetime(bool allowBreakaway = false) {
        // Only explicit CREATE_BREAKAWAY_FROM_JOB launches (SDK installer handoff via Pe.Host.exe --breakaway
        // and Edge via PwaLauncher) leave the job. Provider CLIs, MCP servers, resource-monitor, PTY shells,
        // and Tray remain bound so a hard launcher exit leaves zero stragglers.
        const int extendedLimitInformation = 9;
        var limits = new ExtendedLimitInformation {
            Basic = new BasicLimitInformation { Flags = Launcher.JobLimitFlags(allowBreakaway) }
        };
        if (!_job.IsInvalid && SetInformationJobObject(_job, extendedLimitInformation, ref limits, Marshal.SizeOf(limits))) return;
        var error = new Win32Exception();
        _job.Dispose();
        throw error;
    }

    internal void Bind(Process node) {
        if (AssignProcessToJobObject(_job, node.Handle)) return;
        var error = new Win32Exception();
        if (!node.HasExited) node.Kill();
        throw error;
    }

    public void Dispose() => _job.Dispose();

    [StructLayout(LayoutKind.Sequential)] private struct BasicLimitInformation {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)] private struct ExtendedLimitInformation {
        public BasicLimitInformation Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int type, ref ExtendedLimitInformation limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
}
