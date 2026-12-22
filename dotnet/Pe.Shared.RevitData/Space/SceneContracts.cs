using System.ComponentModel;
using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Space;

[Description("Overview acquires no native geometry. Every other choice is detailed and may retain substantial native memory.")]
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
public sealed record SceneRequest(
    IReadOnlyList<long>? ElementIds = null,
    [property: Description("Reach: context is what lies within this distance of each focus element's own box, never a crop around the whole focus.")]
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

[Description("Straight physical run in host feet, including host insulation. Curved runs use native meshes.")]
public sealed record SceneRun(IReadOnlyList<double> Start, IReadOnlyList<double> End, SceneRunShape Shape,
    double? WidthFt, double? HeightFt, double? DiameterFt, IReadOnlyList<double> CrossSectionXAxis) {
    [Description("Facets around a round profile or both semicircles of a flat oval; zero for rectangular.")]
    public int RadialSegments => this.Shape == SceneRunShape.Rectangular ? 0 : 32;
    [Description("Fraction added to the physical radius so facets contain it. Includes float32 vertex rounding; below 0.484% at 32 facets.")]
    public double RadialOverdrawFraction => this.RadialSegments == 0 ? 0
        : 1 / (Math.Cos(Math.PI / this.RadialSegments) - Math.Pow(2, -24)) - 1;
}
[Description("Box in host feet aligned to host bounds or a family symbol. Axes are orthonormal and right-handed; HalfSize is in feet.")]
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
[Description("One source instance: the host, or one placement of a link. A link document placed three times is three sources.")]
public sealed record SceneSource(Placement Placement,
    [property: Description("Empty when the link is not loaded; Name then names its link type.")]
    string DocumentKey, long? LinkInstanceId, IReadOnlyList<double> SourceToHost,
    SceneSourceState State, string Name,
    [property: Description("What the context read did in this source; null when context was not read or the source is not loaded.")]
    SceneSourceRead? Read, string? SdkSource = null);
public sealed record SceneSourceRead(
    [property: Description("Ids within reach, counted without loading.")]
    int Counted,
    [property: Description("Elements handed to representation.")]
    int Kept,
    [property: Description("Ids removed before iteration by each quick-filter class. Classes may overlap.")]
    IReadOnlyDictionary<string, int> Excluded,
    [property: Description("Passed every quick filter, then refused by the managed gate: loaded for nothing.")]
    int RejectedAfterLoad,
    [property: Description("Kept elements left out by a bound or a failed native read: missing native bounds, the triangle or acquisition budget, or a geometry read that threw.")]
    int CutByBound, double Milliseconds,
    [property: Description("The reach query; ExcludeMilliseconds the exclusion-class queries; IterateMilliseconds the element loads.")]
    double QueryMilliseconds, double ExcludeMilliseconds, double IterateMilliseconds,
    [property: Description("For an IFC link read: ifc-direct when the direct IFC reader passed M1-e, native-fallback when it fell back to Revit, or null for non-IFC sources.")]
    string? IfcMode = null,
    [property: Description("Named reason direct IFC capture fell back to native Revit geometry; null when direct IFC passed or not applicable.")]
    string? IfcFallbackReason = null);
public sealed record SceneUnavailableElement(long ElementId, string? UniqueId, string? Category, string Reason);
public sealed record SceneMetadata(string Format, SpatialEvidence Evidence, Aabb Bounds, int Triangles,
    IReadOnlyList<SceneElement> Elements, IReadOnlyList<long> RequestedElementIds, int OmittedElements,
    IReadOnlyList<SceneSource> Sources, string Phase, IReadOnlyList<SceneUnavailableElement> UnavailableElements,
    SceneWork Work, SceneCompleteness Completeness, IReadOnlyList<long> DetachedElementIds, SceneLevels Levels) : IEvidenced<SpatialEvidence> {
    [Description("Detailed requests below 5 ft are raised; overview keeps the requested reach.")]
    public double RequestedContextPaddingFt { get; init; }
    public double EffectiveContextPaddingFt { get; init; }
}
[Description("Named completeness class so the picture and Pea agree on what is exact, approximate, or limited.")]
public enum SceneCompletenessClass {
    [EnumMember(Value = "exact")] Exact,
    [EnumMember(Value = "approximate")] Approximate,
    [EnumMember(Value = "limited")] Limited
}
public sealed record SceneCompleteness(
    bool Complete,
    [property: Description("Known unacquired candidates, or null when discovery stopped before the remaining count was known.")]
    int? DeferredCandidates,
    int AcquisitionLimitedElements,
    string? LimitReason,
    [property: Description("Elements represented approximately (runs, oriented boxes, or overview bounds) rather than exact native meshes.")]
    int ApproximateElements = 0,
    [property: Description(
        "Exact when every source and element is exact native geometry, approximate when all elements were read but some use approximate " +
        "representations, or limited when sources or elements are unread, nested, deferred, partial, or failed.")]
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
    int BasisValidations = 0, int LedgerTouches = 0, int SessionHits = 0,
    IReadOnlyList<SceneSourceWork>? Sources = null);
[Description(
    "One source's share of a read's geometry work (host model: LinkUniqueId null; each link placement apart).\n" +
    "                Milliseconds span its element reads; memory is the sum of its per-element private-bytes\n" +
    "                sample changes (whatever Revit allocated while that source was read), not a residency figure.")]
public sealed record SceneSourceWork(Placement Placement, double Milliseconds, int NativeCalls, long MemoryBytes);
[Description("Bounded RPC receipt. Full membership, source transforms and unavailable identities live in PSC1.")]
public sealed record SceneReceipt(string Format, string Frame, string HostDocumentKey, long? Revision, DateTime ObservedAt,
    Aabb Bounds, int Triangles, int Elements, int FocusElements, int ContextElements, int RequestedElements,
    int OmittedElements, int UnavailableElements, int Sources, int UnreadSources, int DetachedElements, string Phase,
    SceneWork Work, SceneCompleteness Completeness, SceneLevelReceipt Levels);
[Description("Context inventory per placement, including sources no context read has reached yet.")]
public sealed record SceneReadProgress(Placement Placement, SceneSourceState Availability, int Broad, int VisitedThisRead, int Remaining);
public sealed record SceneArtifact(SceneReceipt Scene, SceneEvidence Evidence) : IEvidenced<SceneEvidence> {
    [Description("Single-use continuation for an unfinished capture. A yield never carries a staging receipt.")]
    public string? Continuation { get; init; }
    public IReadOnlyList<SceneReadProgress>? Progress { get; init; }
    [Description("New geometry bytes staged in this hold, excluding any earlier holds and terminal metadata.")]
    public long StagedChunkBytes { get; init; }
    public string Id => this.Evidence.Artifact.Id;
    public string Url => this.Evidence.Artifact.Url;
    public long Bytes => this.Evidence.Artifact.Bytes;
}
