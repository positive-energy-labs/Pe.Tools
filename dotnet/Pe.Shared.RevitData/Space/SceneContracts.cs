using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Space;

/// <summary>Overview acquires no native geometry. Every other choice is detailed and may retain substantial native memory.</summary>
public enum SceneContextRepresentation {
    [EnumMember(Value = "overview")] Overview,
    [EnumMember(Value = "none")] None,
    [EnumMember(Value = "meshes")] Meshes
}
public enum SceneRepresentation {
    [EnumMember(Value = "mesh")] Mesh,
    [EnumMember(Value = "oriented-box")] OrientedBox,
    [EnumMember(Value = "run")] Run
}
public enum SceneRunShape {
    [EnumMember(Value = "round")] Round,
    [EnumMember(Value = "rectangular")] Rectangular,
    [EnumMember(Value = "oval")] Oval
}
public enum SceneBoxFrame {
    [EnumMember(Value = "bounds")] Bounds,
    [EnumMember(Value = "symbol")] Symbol
}
/// <param name="ContextPaddingFt">Reach: context is what lies within this distance of each focus element's own box, never a crop around the whole focus.</param>
public sealed record SceneRequest(
    IReadOnlyList<long>? ElementIds = null,
    double ContextPaddingFt = 15,
    int MaxTriangles = 1500000,
    Aabb? Bounds = null,
    bool FocusOnly = false,
    SceneContextRepresentation ContextRepresentation = SceneContextRepresentation.Overview,
    Region? Region = null,
    int? SliceMaxElements = null,
    double? SliceMaxMilliseconds = null,
    IReadOnlyList<string>? UniqueIds = null,
    IReadOnlyList<SubjectExclusion>? LinkedFocus = null,
    bool YieldOnLimit = false,
    string? Resume = null,
    bool Picture = false
);

/// <summary>Straight physical run in host feet, including host insulation. Curved runs use native meshes.</summary>
public sealed record SceneRun(IReadOnlyList<double> Start, IReadOnlyList<double> End, SceneRunShape Shape,
    double? WidthFt, double? HeightFt, double? DiameterFt, IReadOnlyList<double> CrossSectionXAxis) {
    /// <summary>Facets around a round profile or both semicircles of a flat oval; zero for rectangular.</summary>
    public int RadialSegments => this.Shape == SceneRunShape.Rectangular ? 0 : 32;
    /// <summary>Fraction added to the physical radius so facets contain it. Includes float32 vertex rounding; below 0.484% at 32 facets.</summary>
    public double RadialOverdrawFraction => this.RadialSegments == 0 ? 0
        // A facet's apothem is R*cos(pi/n). Float32 coordinate rounding moves a vertex by at most R*2^-24.
        // Reserve that displacement in the drawn radius, rather than tolerating a physical containment loss.
        : 1 / (Math.Cos(Math.PI / this.RadialSegments) - Math.Pow(2, -24)) - 1;
}
/// <summary>Box in host feet aligned to host bounds or a family symbol. Axes are orthonormal and right-handed; HalfSize is in feet.</summary>
public sealed record SceneOrientedBox(IReadOnlyList<double> Center, IReadOnlyList<double> AxisX,
    IReadOnlyList<double> AxisY, IReadOnlyList<double> AxisZ, IReadOnlyList<double> HalfSize,
    SceneBoxFrame Frame = SceneBoxFrame.Symbol);
public sealed record SceneElement(Handle Handle, int FirstVertex, int VertexCount, Aabb Bounds, bool Focus, long? CategoryId,
    SceneRepresentation Representation, SceneRun? Run, SceneOrientedBox? OrientedBox = null);
public enum SceneSourceState {
    [EnumMember(Value = "loaded")] Loaded,
    [EnumMember(Value = "unloaded")] Unloaded,
    [EnumMember(Value = "unavailable")] Unavailable
}
/// <summary>One source instance: the host, or one placement of a link. A link document placed three times is three sources.</summary>
/// <param name="DocumentKey">Empty when the link is not loaded; Name then names its link type.</param>
/// <param name="Read">What the context read did in this source; null when context was not read or the source is not loaded.</param>
public sealed record SceneSource(Placement Placement, string DocumentKey, long? LinkInstanceId, IReadOnlyList<double> SourceToHost,
    SceneSourceState State, string Name, SceneSourceRead? Read, string? SdkSource = null);
/// <param name="Counted">Ids within reach, counted without loading.</param>
/// <param name="Kept">Elements handed to representation.</param>
/// <param name="Excluded">Ids removed before iteration by each quick-filter class. Classes may overlap.</param>
/// <param name="RejectedAfterLoad">Passed every quick filter, then refused by the managed gate: loaded for nothing.</param>
/// <param name="CutByBound">Kept elements left out by a bound or a failed native read: missing native bounds, the triangle or acquisition budget, or a geometry read that threw.</param>
/// <param name="QueryMilliseconds">The reach query; ExcludeMilliseconds the exclusion-class queries; IterateMilliseconds the element loads.</param>
/// <param name="IfcMode">For an IFC link read: <c>ifc-direct</c> when the direct IFC reader passed M1-e, <c>native-fallback</c> when it fell back to Revit, or null for non-IFC sources.</param>
/// <param name="IfcFallbackReason">Named reason direct IFC capture fell back to native Revit geometry; null when direct IFC passed or not applicable.</param>
public sealed record SceneSourceRead(int Counted, int Kept, IReadOnlyDictionary<string, int> Excluded, int RejectedAfterLoad,
    int CutByBound, double Milliseconds, double QueryMilliseconds, double ExcludeMilliseconds, double IterateMilliseconds,
    string? IfcMode = null, string? IfcFallbackReason = null);
public sealed record SceneUnavailableElement(long ElementId, string? UniqueId, string? Category, string Reason);
public sealed record SceneMetadata(string Format, SpatialEvidence Evidence, Aabb Bounds, int Triangles,
    IReadOnlyList<SceneElement> Elements, IReadOnlyList<long> RequestedElementIds, int OmittedElements,
    IReadOnlyList<SceneSource> Sources, string Phase, IReadOnlyList<SceneUnavailableElement> UnavailableElements,
    SceneWork Work, SceneCompleteness Completeness, IReadOnlyList<long> DetachedElementIds, SceneLevels Levels) : IEvidenced<SpatialEvidence> {
    /// <summary>Detailed requests below 5 ft are raised; overview keeps the requested reach.</summary>
    public double RequestedContextPaddingFt { get; init; }
    public double EffectiveContextPaddingFt { get; init; }
}
/// <summary>Named completeness class so the picture and Pea agree on what is exact, approximate, or limited.</summary>
public enum SceneCompletenessClass {
    [EnumMember(Value = "exact")] Exact,
    [EnumMember(Value = "approximate")] Approximate,
    [EnumMember(Value = "limited")] Limited
}
/// <param name="DeferredCandidates">Known unacquired candidates, or null when discovery stopped before the remaining count was known.</param>
/// <param name="ApproximateElements">Elements represented approximately (runs, oriented boxes, or overview bounds) rather than exact native meshes.</param>
/// <param name="Class">Exact when every source and element is exact native geometry, approximate when all elements were read but some use approximate representations, or limited when sources or elements are unread, nested, deferred, partial, or failed.</param>
public sealed record SceneCompleteness(
    bool Complete,
    int? DeferredCandidates,
    int AcquisitionLimitedElements,
    string? LimitReason,
    int ApproximateElements = 0,
    SceneCompletenessClass Class = SceneCompletenessClass.Exact
) {
    public static SceneCompleteness From(
        SpatialEvidence evidence,
        int? deferredCandidates,
        int acquisitionLimitedElements,
        string? limitReason,
        IReadOnlyList<FocusOutcome>? focusOutcomes = null,
        bool exactDetail = true
    ) {
        var approximate = Math.Max(
            evidence.Coverage.Where(g => g.Reason == CoverageReason.Approximate).Sum(g => g.Count),
            evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Approximate));
        var hasNested = evidence.Coverage.Any(g => g.Reason == CoverageReason.Nested);
        var hasHardGap = evidence.Coverage.Any(g => g.Reason != CoverageReason.Approximate);
        var focusIssue = focusOutcomes?.FirstOrDefault(o => o.Kind != FocusOutcomeKind.Drawn);
        var focusLimit = focusIssue?.Kind switch {
            FocusOutcomeKind.Cropped => "focus-cropped",
            FocusOutcomeKind.ConfirmedAbsent => "focus-absent",
            FocusOutcomeKind.Failed => "focus-unavailable",
            FocusOutcomeKind.RemovedByProposal => "focus-removed-by-proposal",
            _ => null
        };
        var effectiveLimit = limitReason ?? focusLimit ?? (hasNested ? "nested" : null);
        var limited = effectiveLimit is not null || hasHardGap || focusIssue is not null;
        var completenessClass = limited
            ? SceneCompletenessClass.Limited
            : approximate > 0 || !exactDetail
                ? SceneCompletenessClass.Approximate
                : SceneCompletenessClass.Exact;
        return new SceneCompleteness(!limited, deferredCandidates, acquisitionLimitedElements, effectiveLimit, approximate, completenessClass);
    }
}
public sealed record SceneMemory(long StartPrivateBytes, long EndPrivateBytes, long PeakPrivateBytes, long ManagedBytes);
public sealed record SceneWork(int BroadCandidates, int ExtractedElements, int ExtractedTriangles, double NativeMilliseconds,
    int PeakRetainedTriangles = 0, int NativeGeometryCalls = 0, SceneMemory? Memory = null,
    int AcquiredTriangles = 0, int ContextGeometryCalls = 0, IReadOnlyDictionary<string, double>? PhaseMilliseconds = null,
    double LongestApiHoldMilliseconds = 0, double CumulativeApiHoldMilliseconds = 0, int SliceCount = 1,
    int BasisValidations = 0, int LedgerTouches = 0, int SessionHits = 0, int RememberedHits = 0,
    IReadOnlyList<SceneSourceWork>? Sources = null);
/// <summary>One source's share of a read's geometry work (host model: <c>LinkUniqueId</c> null; each link placement apart).
///     Milliseconds span its element reads and remembered fetches; memory is the sum of its per-element private-bytes
///     sample changes (whatever Revit allocated while that source was read), not a residency figure.</summary>
public sealed record SceneSourceWork(Placement Placement, double Milliseconds, int NativeCalls, long MemoryBytes);
/// <summary>Bounded RPC receipt. Full membership, source transforms and unavailable identities live in PSC1.</summary>
public sealed record SceneReceipt(string Format, string Frame, string HostDocumentKey, long? Revision, DateTime ObservedAt,
    Aabb Bounds, int Triangles, int Elements, int FocusElements, int ContextElements, int RequestedElements,
    int OmittedElements, int UnavailableElements, int Sources, int UnreadSources, int DetachedElements, string Phase,
    SceneWork Work, SceneCompleteness Completeness, SceneLevelReceipt Levels, bool Remembered = false);
/// <summary>Context inventory per placement, including sources no context read has reached yet.</summary>
public sealed record SceneReadProgress(Placement Placement, SceneSourceState Availability, int Broad, int VisitedThisRead, int Remaining,
    string? IfcMode = null, string? IfcFallbackReason = null);
public sealed record SceneArtifact(SceneReceipt Scene, SceneEvidence Evidence) : IEvidenced<SceneEvidence> {
    /// <summary>Single-use continuation for an unfinished capture. A yield never carries a staging receipt.</summary>
    public string? Continuation { get; init; }
    public IReadOnlyList<SceneReadProgress>? Progress { get; init; }
    /// <summary>New geometry bytes staged in this hold, excluding any earlier holds and terminal metadata.</summary>
    public long StagedChunkBytes { get; init; }
    public string Id => this.Evidence.Artifact.Id;
    public string Url => this.Evidence.Artifact.Url;
    public long Bytes => this.Evidence.Artifact.Bytes;
}
