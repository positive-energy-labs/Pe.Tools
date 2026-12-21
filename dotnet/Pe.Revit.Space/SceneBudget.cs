using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

namespace Pe.Revit.Space;

internal sealed class SceneLimitException(string reason) : Exception(reason) {
    internal string Reason { get; } = reason;
}

internal sealed class SceneBudget(
    int maxTriangles,
    CancellationToken cancellationToken = default,
    int? sliceMaxElements = null,
    double? sliceMaxMilliseconds = null
) {
    private long _start => this.Sources.StartBytes;

    internal long PeakPrivateBytes { get; private set; }
    internal int NativeCalls { get; private set; }
    internal int GeometryCalls { get; private set; }
    internal int NativeTriangles { get; private set; }
    internal int PeakRetainedTriangles { get; private set; }
    internal SceneSliceClock Slice { get; } = new(sliceMaxElements, sliceMaxMilliseconds, Stopwatch.Frequency);
    internal SceneSourceLedger Sources { get; } = new(PrivateBytes(), Stopwatch.Frequency);

    internal SourceScope Within(Placement placement) { this.Sources.Enter(placement); return new(this, Stopwatch.GetTimestamp()); }

    internal readonly struct SourceScope(SceneBudget owner, long start) : IDisposable {
        public void Dispose() => owner.Sources.Exit(Stopwatch.GetTimestamp() - start);
    }

    internal ApiHoldScope BeginApiHold() {
        this.Check();
        this.Slice.BeginHold(Stopwatch.GetTimestamp());
        return new ApiHoldScope(this);
    }

    internal static long Timestamp() => Stopwatch.GetTimestamp();

    internal void RecordSliceMiss(long startedAt, bool cachedInSession) =>
        this.Slice.RecordMiss(Stopwatch.GetTimestamp() - startedAt, cachedInSession);

    internal SceneSliceStopKind EvaluateSliceStop(SpaceAcquisitionStore.ReplayPrefix prefix) => this.Slice.Evaluate(prefix.Retained);

    internal readonly struct ApiHoldScope(SceneBudget owner) : IDisposable {
        public void Dispose() => owner.Slice.EndHold(Stopwatch.GetTimestamp());
    }

    internal void Check() => cancellationToken.ThrowIfCancellationRequested();
    internal void Native() { this.Check(); this.NativeCalls++; this.Sources.Call(); }
    internal void Geometry() { this.GeometryCalls++; this.Native(); }

    internal void Mesh(int triangles, int buffered) {
        this.NativeTriangles = checked(this.NativeTriangles + triangles);
        if (this.NativeTriangles > 2L * maxTriangles) throw new SceneLimitException("acquisition-budget");
        if ((long)triangles + buffered > maxTriangles) throw new SceneLimitException("element-acquisition-limit");
    }

    internal void Retained(int triangles) => this.PeakRetainedTriangles = Math.Max(this.PeakRetainedTriangles, triangles);

    internal SceneMemory Diagnostics() {
        var end = this.Observe();
        return new SceneMemory(this._start, end, this.PeakPrivateBytes, GC.GetTotalMemory(false));
    }

    internal long Observe() {
        var current = PrivateBytes();
        this.Sources.Sample(current);
        this.PeakPrivateBytes = Math.Max(this._start, Math.Max(this.PeakPrivateBytes, current));
        return current;
    }

    private static long PrivateBytes() {
        var counters = new ProcessMemoryCounters { Size = (uint)Marshal.SizeOf(typeof(ProcessMemoryCounters)) };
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
