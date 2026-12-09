using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Pe.Launcher;

// Node waits for the bootstrap pipe, so it cannot start serving before we bind its process tree.
internal sealed class ChildLifetime : IDisposable {
    private readonly SafeFileHandle _job = CreateJobObject(IntPtr.Zero, null);

    internal ChildLifetime() {
        const uint killOnJobClose = 0x2000;
        // Independent descendants include the SDK installer handoff and the user's Edge window.
        // Their lifetime remains theirs. The Tray follows the server's receipt and control pipe.
        const uint silentBreakaway = 0x1000;
        const int extendedLimitInformation = 9;
        var limits = new ExtendedLimitInformation { Basic = new BasicLimitInformation { Flags = killOnJobClose | silentBreakaway } };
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
