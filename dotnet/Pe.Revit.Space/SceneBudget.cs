using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

namespace Pe.Revit.Space;

internal sealed class SceneLimitException(string reason) : Exception(reason) {
    internal string Reason { get; } = reason;
}

/// <summary>Stops further acquisition after a native mesh reveals its triangle count, a slice exhausts its uncached-acquisition budget, or cancellation fires; not a native allocation cap.</summary>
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
    /// <summary>Full-call API hold and context-loop slice accounting (see <see cref="SceneSliceClock" />).</summary>
    internal SceneSliceClock Slice { get; } = new(sliceMaxElements, sliceMaxMilliseconds, Stopwatch.Frequency);
    /// <summary>The same calls, ticks and memory samples split by source; every native call runs inside <see cref="Within" />.</summary>
    internal SceneSourceLedger Sources { get; } = new(PrivateBytes(), Stopwatch.Frequency);

    /// <summary>Opens <paramref name="placement" /> as the source for calls and samples until disposed; scopes never nest.</summary>
    internal SourceScope Within(Placement placement) { this.Sources.Enter(placement); return new(this, Stopwatch.GetTimestamp()); }

    internal readonly struct SourceScope(SceneBudget owner, long start) : IDisposable {
        public void Dispose() => owner.Sources.Exit(Stopwatch.GetTimestamp() - start);
    }

    internal ApiHoldScope BeginApiHold() {
        this.Check();
        this.Slice.BeginHold(Stopwatch.GetTimestamp());
        return new ApiHoldScope(this);
    }

    /// <summary>Marks the start of one element's acquisition; pass it to <see cref="RecordSliceMiss" /> if it missed.</summary>
    internal static long Timestamp() => Stopwatch.GetTimestamp();

    /// <summary>An uncached acquisition begun at <paramref name="startedAt" /> spent the slice clock; warm hits never call this.</summary>
    internal void RecordSliceMiss(long startedAt, bool cachedInSession) =>
        this.Slice.RecordMiss(Stopwatch.GetTimestamp() - startedAt, cachedInSession);

    /// <summary>Checked before each context candidate; the first check of a hold opens the slice clock. A resumable stop
    ///     also requires <paramref name="prefix" /> to be wholly retained in session memory.</summary>
    internal SceneSliceStopKind EvaluateSliceStop(SpaceAcquisitionStore.ReplayPrefix prefix) => this.Slice.Evaluate(prefix.Retained);

    internal readonly struct ApiHoldScope(SceneBudget owner) : IDisposable {
        public void Dispose() => owner.Slice.EndHold(Stopwatch.GetTimestamp());
    }

    internal void Check() => cancellationToken.ThrowIfCancellationRequested();
    internal void Native() { this.Check(); this.NativeCalls++; this.Sources.Call(); }
    internal void Geometry() { this.GeometryCalls++; this.Native(); }

    internal void Mesh(int triangles, int buffered) {
        // Triangulate has already allocated the face when Revit first exposes this count.
        this.NativeTriangles = checked(this.NativeTriangles + triangles);
        if (this.NativeTriangles > 2L * maxTriangles) throw new SceneLimitException("acquisition-budget");
        if ((long)triangles + buffered > maxTriangles) throw new SceneLimitException("element-acquisition-limit");
    }

    internal void Retained(int triangles) => this.PeakRetainedTriangles = Math.Max(this.PeakRetainedTriangles, triangles);

    internal SceneMemory Diagnostics() {
        var end = this.Observe();
        return new SceneMemory(this._start, end, this.PeakPrivateBytes, GC.GetTotalMemory(false));
    }

    /// <summary>Samples private bytes; called once per element read (<see cref="Ingest.Element" />), never per face.</summary>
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
