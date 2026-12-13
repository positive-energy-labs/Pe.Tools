using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

namespace Pe.Revit.Space;

internal sealed class SceneLimitException(string reason) : Exception(reason) {
    internal string Reason { get; } = reason;
}

/// <summary>Stops further acquisition after a native mesh reveals its triangle count; not a native allocation cap.</summary>
internal sealed class SceneBudget {
    internal const int SampleEveryCalls = 4096;
    private static readonly long SampleIntervalTicks = Math.Max(1L, Stopwatch.Frequency / 20); // 50 ms

    private readonly int _maxTriangles;
    private readonly CancellationToken _cancellationToken;
    private readonly long _start;
    private long _lastSampleTimestamp;
    private long _lastPrivateBytes;
    private int _sinceLastSample;

    internal SceneBudget(int maxTriangles, CancellationToken cancellationToken = default) {
        this._maxTriangles = maxTriangles;
        this._cancellationToken = cancellationToken;
        this._start = SamplePrivateBytes();
        this._lastPrivateBytes = this._start;
        this.PeakPrivateBytes = this._start;
        this._lastSampleTimestamp = Stopwatch.GetTimestamp();
        this.MemorySamples = 1;
    }

    internal long PeakPrivateBytes { get; private set; }
    internal int NativeCalls { get; private set; }
    internal int GeometryCalls { get; private set; }
    internal int NativeTriangles { get; private set; }
    internal int PeakRetainedTriangles { get; private set; }
    internal int MemorySamples { get; private set; }

    internal void Check() => this._cancellationToken.ThrowIfCancellationRequested();
    internal void Native() { this.Check(); this.Observe(force: false); this.NativeCalls++; }
    internal void Geometry() { this.GeometryCalls++; this.Native(); }
    internal void AfterNative() { this.Check(); this.Observe(force: false); }

    internal void Mesh(int triangles, int buffered) {
        // Triangulate has already allocated the face when Revit first exposes this count.
        this.NativeTriangles = checked(this.NativeTriangles + triangles);
        if (this.NativeTriangles > 2L * this._maxTriangles) throw new SceneLimitException("acquisition-budget");
        if ((long)triangles + buffered > this._maxTriangles) throw new SceneLimitException("element-acquisition-limit");
    }

    internal void Retained(int triangles) => this.PeakRetainedTriangles = Math.Max(this.PeakRetainedTriangles, triangles);

    internal SceneMemory Diagnostics() {
        var end = this.Observe(force: true);
        return new SceneMemory(this._start, end, this.PeakPrivateBytes, GC.GetTotalMemory(false));
    }

    private long Observe(bool force) {
        if (!force) {
            if (++this._sinceLastSample < SampleEveryCalls
                && Stopwatch.GetTimestamp() - this._lastSampleTimestamp < SampleIntervalTicks)
                return this._lastPrivateBytes;
        }
        this._sinceLastSample = 0;
        this._lastSampleTimestamp = Stopwatch.GetTimestamp();
        var current = SamplePrivateBytes();
        this._lastPrivateBytes = current;
        this.MemorySamples++;
        if (current > this.PeakPrivateBytes) this.PeakPrivateBytes = current;
        return current;
    }

    internal static long SamplePrivateBytes() {
        var counters = new ProcessMemoryCounters { Size = (uint)Marshal.SizeOf<ProcessMemoryCounters>() };
        if (!GetProcessMemoryInfo(new IntPtr(-1), ref counters, counters.Size))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        return checked((long)counters.PrivateUsage.ToUInt64());
    }

    [DllImport("psapi.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetProcessMemoryInfo(IntPtr process, ref ProcessMemoryCounters counters, uint size);

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessMemoryCounters {
        public uint Size, PageFaultCount;
        public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage,
            QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage, PrivateUsage;
    }
}
