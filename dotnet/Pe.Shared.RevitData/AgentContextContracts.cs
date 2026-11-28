using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData;

[JsonConverter(typeof(StringEnumConverter))]
public enum RevitAgentContextHandleKind {
    Document,
    View,
    Sheet,
    Element,
    Schedule,
    Category,
    Family
}

[JsonConverter(typeof(StringEnumConverter))]
public enum RevitAgentContextProvenanceKind {
    ActiveDocument,
    OpenDocument,
    ActiveView,
    CurrentSelection,
    ExplicitReference,
    SheetPlacement,
    BrowserIndex,
    VisibleInActiveView,
    VisibleInReferencedView,
    PrintedContext,
    SearchMatch
}

[JsonConverter(typeof(StringEnumConverter))]
public enum RevitAgentVisibleContextScope {
    ActiveViewVisible,
    ViewReferences
}

[JsonConverter(typeof(StringEnumConverter))]
public enum RevitAgentVisibleProjection {
    Counts,
    Handles,
    Samples
}

[JsonConverter(typeof(StringEnumConverter))]
public enum RevitAgentViewRenderingScope {
    ActiveView,
    ViewReferences
}

public record RevitAgentContextHandle(
    RevitAgentContextHandleKind Kind,
    string DocumentKey,
    long? ElementId,
    string? UniqueId,
    string Label,
    string? CategoryName = null
);

public record RevitAgentContextProvenance(
    RevitAgentContextProvenanceKind Kind,
    string Description
);

public record RevitAgentViewSheetPlacement(
    RevitAgentContextHandle Sheet,
    string SheetNumber,
    string SheetName,
    bool IsActiveSheet
);

public record RevitAgentActiveViewContext(
    RevitAgentContextHandle Handle,
    string ViewType,
    string Title,
    int Scale,
    string? LevelName,
    string? Discipline,
    string? PhaseName,
    string? ViewTemplateName,
    bool IsTemplate,
    bool CanBePrinted,
    bool IsSheet,
    bool IsSchedule,
    List<RevitAgentViewSheetPlacement> SheetPlacements,
    List<RevitAgentContextProvenance> Provenance
);

public record RevitAgentSelectionEntry(
    RevitAgentContextHandle Handle,
    string ClassName,
    string? FamilyName,
    string? TypeName,
    string? Mark,
    string? LevelName,
    List<RevitAgentContextProvenance> Provenance
);

public record RevitAgentSelectionContext(
    int SelectedElementCount,
    int ReturnedElementCount,
    List<RevitAgentSelectionEntry> Entries
);

public record RevitAgentVisibleElementSample(
    RevitAgentContextHandle Handle,
    string ClassName,
    string? FamilyName,
    string? TypeName,
    string? LevelName,
    List<RevitAgentContextProvenance>? Provenance = null,
    List<RevitAgentContextHandle>? VisibleInViews = null
);

public record RevitAgentVisibleElementHandle(
    RevitAgentContextHandle Handle,
    List<RevitAgentContextProvenance>? Provenance = null,
    List<RevitAgentContextHandle>? VisibleInViews = null
);

public record RevitAgentVisibleCategorySummary(
    RevitAgentContextHandle Handle,
    int ElementCount,
    List<RevitAgentVisibleElementSample> SampleElements,
    List<RevitAgentContextProvenance> Provenance,
    int ReturnedElementCount = 0,
    bool IsReturnedElementSetComplete = true,
    List<RevitAgentVisibleElementHandle>? ElementHandles = null
);

public record RevitAgentVisibleViewSummary(
    RevitAgentContextHandle Handle,
    string ViewType,
    string Title,
    int ElementCount,
    List<RevitAgentContextProvenance> Provenance
);

public record RevitAgentBrowserSummary(
    int ViewCount,
    int SheetCount,
    int ScheduleCount,
    int FamilyCount
);

/// <param name="Document">The document this summary reads. A headless one (isHeadless) has no active view, selection, or visible categories, so those come back empty.</param>
public record RevitAgentContextSummaryData(
    RevitDocumentSummary Document,
    RevitDocumentSessionContextData Documents,
    RevitAgentActiveViewContext? ActiveView,
    RevitAgentSelectionContext Selection,
    RevitAgentBrowserSummary Browser,
    List<RevitAgentVisibleCategorySummary> VisibleCategories
);

public record RevitAgentContextResolveRequest(
    string ReferenceText,
    int MaxResults = 10,
    List<RevitAgentContextHandleKind>? HandleKinds = null,
    bool RequirePrintedContext = false,
    int? MaxPerHandleKind = null,
    bool Compact = false
);

public record RevitAgentContextCandidate(
    RevitAgentContextHandle Handle,
    string Label,
    double Score,
    List<RevitAgentContextProvenance> Provenance,
    List<RevitAgentContextHandle> RelatedHandles
);

public record RevitAgentContextResolveData(
    string DocumentKey,
    string ReferenceText,
    int CandidateCount,
    List<RevitAgentContextCandidate> Candidates,
    List<RevitDataIssue> Issues
);

// Limits are nullable so an omitted field survives any deserializer as "unset"
// (constructor defaults are lost on some wire paths and 0 would clamp to the
// minimum, silently under-reporting). Collectors substitute the generous
// defaults documented per field; only explicit out-of-range values warn.
public record RevitAgentVisibleContextRequest(
    // default 12
    int? MaxCategories = null,
    List<string>? CategoryNames = null,
    // default 0
    int? MaxSampleElementsPerCategory = null,
    RevitAgentVisibleContextScope Scope = RevitAgentVisibleContextScope.ActiveViewVisible,
    List<long>? ViewIds = null,
    List<string>? ViewUniqueIds = null,
    // default 10
    int? MaxViews = null,
    // default 0
    int? MaxElementHandlesPerCategory = null,
    bool ReturnElementHandlesOnly = false,
    RevitAgentVisibleProjection Projection = RevitAgentVisibleProjection.Counts
);

public record RevitAgentVisibleContextData(
    RevitAgentContextHandle? ActiveView,
    int TotalVisibleElementCount,
    List<RevitAgentVisibleCategorySummary> Categories,
    List<RevitDataIssue> Issues,
    List<RevitAgentVisibleViewSummary>? Views = null
);

// Nullable limits for the same reason as RevitAgentVisibleContextRequest:
// omitted must mean "use the generous default", never "clamp to minimum".
public record RevitAgentViewRenderingStateRequest(
    RevitAgentViewRenderingScope Scope = RevitAgentViewRenderingScope.ActiveView,
    List<long>? ViewIds = null,
    List<string>? ViewUniqueIds = null,
    // default 6
    int? MaxViews = null,
    // default 60
    int? MaxFiltersPerView = null,
    // default 40
    int? MaxHiddenCategoriesPerView = null,
    // default 25
    int? MaxLinksPerView = null,
    // default 40
    int? MaxWorksetsPerView = null
);

public record RevitAgentObservedViewState(
    RevitAgentContextHandle Handle,
    string ViewType,
    string Title,
    int Scale,
    string? LevelName,
    string? Discipline,
    string? DetailLevel,
    string? DisplayStyle,
    string? PhaseName,
    string? PhaseFilterName,
    string? ViewTemplateName,
    bool IsTemplate,
    bool CanBePrinted,
    bool AreGraphicsOverridesAllowed,
    bool? CropBoxActive,
    bool? CropBoxVisible,
    string? ScopeBoxName,
    bool? TemporaryHideIsolateActive,
    bool? PartsVisibilityShowOriginalOnly,
    RevitAgentPlanViewRangeState? PlanViewRange,
    RevitAgentView3DState? View3D,
    int CandidateVisibleElementCount,
    int ViewOwnedElementCount,
    List<RevitAgentViewFilterState> Filters,
    List<RevitAgentHiddenCategoryState> HiddenCategories,
    List<RevitAgentLinkRenderingState> Links,
    List<RevitAgentWorksetVisibilityState> Worksets,
    List<RevitAgentContextProvenance> Provenance
);

public record RevitAgentPlanViewRangeState(
    string? TopLevelName,
    double? TopOffset,
    string? CutLevelName,
    double? CutOffset,
    string? BottomLevelName,
    double? BottomOffset,
    string? ViewDepthLevelName,
    double? ViewDepthOffset
);

public record RevitAgentView3DState(
    bool IsPerspective,
    bool? IsSectionBoxActive,
    bool? IsLocked,
    bool? HasSavedOrientation
);

public record RevitAgentViewFilterState(
    RevitAgentContextHandle Handle,
    bool? IsVisible,
    int? CategoryCount,
    string? ElementFilterType
);

public record RevitAgentHiddenCategoryState(
    RevitAgentContextHandle Handle,
    string? CategoryType
);

public record RevitAgentLinkRenderingState(
    RevitAgentContextHandle Handle,
    bool? IsHiddenInView,
    bool? IsLoaded,
    string? LinkVisibilityType,
    string? LinkedViewName,
    string? ObjectStyles,
    string? ViewFilterType,
    string? ViewRange,
    string? NestedLinks,
    string? PhaseName,
    string? PhaseFilterName,
    string? DetailLevel,
    string? Discipline
);

public record RevitAgentWorksetVisibilityState(
    string Name,
    long Id,
    string Visibility
);

public record RevitAgentViewRenderingStateData(
    RevitAgentContextHandle? ActiveView,
    List<RevitAgentObservedViewState> ObservedState,
    List<string> NotInspected,
    List<string> ApiLimitations,
    List<string> ConfidenceWarnings,
    List<string> LikelyInspectionNextSteps,
    List<RevitDataIssue> Issues
);

/// <summary>
///     What to capture. Omit entirely to capture the active view. Id/UniqueId accept a view,
///     sheet, viewport (dereferenced to its view), or schedule (must be placed on a sheet).
///     Name matches view name, sheet name, sheet number, or schedule name — exact first, then
///     unique substring. OnSheet (sheet number or name) disambiguates names that appear on
///     multiple sheets and selects which placement of a schedule to capture.
/// </summary>
public record RevitViewImageTarget(
    long? Id = null,
    string? UniqueId = null,
    string? Name = null,
    string? OnSheet = null
);

/// <summary>
///     Optional crop: exactly one of ElementIds, Selection, or ScopeBox. The view is exported
///     with a temporary crop around the focus and, for requested elements, the later of their latest creation phase
///     and the view's phase, with a filter showing New and Existing. Committed view state is restored afterwards. Requires an editable document;
///     not supported on sheets.
/// </summary>
public record RevitViewImageFocus(
    List<long>? ElementIds = null,
    bool Selection = false,
    string? ScopeBox = null
);

public record RevitViewImageRequest(
    RevitViewImageTarget? Target = null,
    RevitViewImageFocus? Focus = null,
    double MarginPercent = 8,
    int PixelSize = 1500
);

/// <summary>Axis-aligned model-space XY bounds (feet) of the view's crop, when known. Not a pixel mapping on a
///     rotated crop; use <see cref="RevitViewImageRegistration" /> to place pixels.</summary>
public record RevitViewImageModelRect(
    double MinX,
    double MinY,
    double MaxX,
    double MaxY
);

/// <summary>
///     Whether a focused capture put the view back. When <see cref="Held" /> is false the image is still good, and
///     <see cref="Left" /> names what the captured view still carries: crop, scopeBox, annotationCrop, sheetFilter, phase, phaseFilter.
/// </summary>
public sealed record RevitViewImageRestore(bool Held, IReadOnlyList<string> Left);

/// <summary>The view used, without inferring who configured a referenced view.</summary>
public sealed record Lens(LensBasis Basis, long ViewId);

[JsonConverter(typeof(StringEnumConverter))]
public enum LensBasis { UserView, PeDefault }

/// <summary>Host-document instance count for a category whose visibility switch is off, not a visible/occluded count.
/// Does not evaluate filters, phases, worksets, individual hiding, or linked-document contents.</summary>
public sealed record Hidden(HiddenKind What, int Count, HiddenWhy Why);

[JsonConverter(typeof(StringEnumConverter))]
public enum HiddenKind { Links, ScopeBoxes, Levels, Grids, ReferencePlanes, Spaces, Zones, Rooms, Areas }

[JsonConverter(typeof(StringEnumConverter))]
public enum HiddenWhy { PeDefault, NotEvaluated }

/// <param name="FilePath">Exported PNG, or null on refusal. A refusal has zero byte size and dimensions.</param>
/// <param name="Width">Delivered PNG width in pixels, read from the final file (not the export width it was cut from).</param>
/// <param name="Warning">Why the image is far smaller than asked, in words; null when it is not.</param>
public record RevitViewImageData(
    RevitAgentContextHandle View,
    string? FilePath,
    long ByteSize,
    int Width,
    int Height,
    Lens Lens,
    IReadOnlyList<Hidden> Hidden,
    string? Warning = null,
    int? ViewScale = null,
    RevitViewImageModelRect? ModelRect = null,
    string? SheetNumber = null,
    RevitViewImageRegistration? Registration = null,
    // Why an exported image lacks registration. Refused describes a response with no image.
    RevitViewImageRegistrationRefusal? RegistrationRefusal = null,
    // Null when the capture changed nothing; a focused capture says whether its temporary change was undone.
    RevitViewImageRestore? Restore = null
) {
    /// <summary>
    ///     Host captures route for exactly the registered PNG (the host keeps every taking), keyed by <see cref="RevitViewImageRegistration.ImageSha256" />;
    ///     null exactly when <see cref="Registration" /> is. <see cref="FilePath" /> stays the host-side record.
    /// </summary>
    public string? ImageUrl => this.Registration is null ? null : $"/captures/{this.Registration.ImageSha256}.png";

    /// <summary>Focus elements' bounding boxes in delivered pixels (origin top-left, Y down).
    ///     Clipped to the image; missing geometry and boxes outside the crop are omitted. Bounds do not certify visibility.</summary>
    public IReadOnlyList<RevitViewImageMark> Marks { get; init; } = [];

    /// <summary>No PNG was exported because every requested element was excluded. NotDrawn gives the reasons.</summary>
    public bool Refused { get; init; }

    /// <summary>Requested elements excluded by phase/filter, hiding, or bounds. Empty does not certify pixels or occlusion.</summary>
    public IReadOnlyList<RevitViewImageNotDrawn> NotDrawn { get; init; } = [];

    /// <summary>Below this long side a capture is a thumbnail: say so rather than hand it over as a success.</summary>
    public const int SmallLongSide = 400;

    /// <summary>
    ///     A warning when the delivered long side is under <see cref="SmallLongSide" /> and short of <paramref name="requested" />:
    ///     ExportImage fits the view's whole extent (View.Outline x Scale) into at most 8000 px, so a crop that is a small part of
    ///     that extent comes out small.
    /// </summary>
    public static string? SmallImageWarning(int width, int height, int requested) {
        var longSide = Math.Max(width, height);
        return longSide >= SmallLongSide || longSide >= requested * 0.9
            ? null
            : $"only {width}x{height} px delivered of {requested} asked: Revit exports the view's whole extent (capped at 8000 px) and this crop is a small part of it. " +
              "Capture a larger focus, or a view whose annotation crop keeps its extent near its crop.";
    }
}

/// <summary>Where a set of model points sits against a view's model crop. Outside means it can never draw under that view's image.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum RevitCropCoverage {
    Inside,
    Crossing,
    Outside
}

/// <summary>Why a view image carries no <see cref="RevitViewImageRegistration" />.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum RevitViewImageRegistrationRefusal {
    /// <summary>A sheet, a sheeted schedule, or a view without an active crop: nothing to register against.</summary>
    NoCrop,
    /// <summary>The exported PNG was not found.</summary>
    NoImage,
    /// <summary>The crop or the image has no area.</summary>
    DegenerateCrop,
    /// <summary>The image's aspect disagrees with the crop's, so the PNG is not exactly the crop; refused, not stretched.</summary>
    AspectDisagrees,
    /// <summary>The crop does not lie inside the exported extent (View.Outline x Scale), so the image cannot hold it.</summary>
    CropOutsideImage
}

/// <summary>A pixel rectangle of an exported image; <see cref="Left" />/<see cref="Top" /> from the image's top-left.</summary>
public sealed record RevitViewImagePixelRect(int Left, int Top, int Width, int Height);

/// <summary>An element's projected bounding box in the delivered PNG, in pixels from the top-left.</summary>
public sealed record RevitViewImageMark(long ElementId, int Left, int Top, int Width, int Height);

public sealed record RevitViewImageNotDrawn(long ElementId, IReadOnlyList<RevitViewImageNotDrawnReason> Reasons);

[JsonConverter(typeof(StringEnumConverter))]
public enum RevitViewImageNotDrawnReason {
    ElementMissing, PhaseHidden, ElementHidden, CategoryHidden, NoBoundingBox, OutsideCrop, OutsideSectionBox
}

/// <summary>
///     Where the PNG sits in the model: model XY (feet) of the image's top-left, top-right and bottom-left pixel
///     corners, so a rotated crop stays honest. <see cref="ImageSha256" /> binds it to exactly this file.
///     When absent, <see cref="RevitViewImageData.RegistrationRefusal" /> says why.
/// </summary>
public record RevitViewImageRegistration(
    int Width,
    int Height,
    string ImageSha256,
    double[] TopLeft,
    double[] TopRight,
    double[] BottomLeft
) {
    /// <summary>
    ///     Crop min/max are in the crop box's own frame; origin and bases are its transform projected to model XY.
    ///     The image's X runs along basisX and its up along basisY, so top-left is (min.X, max.Y).
    /// </summary>
    /// <summary>
    ///     Where model XY points sit against a crop, read in the crop's own frame (same inputs as <see cref="FromCrop" />; a crop
    ///     transform's bases are orthonormal, so the frame coordinate is a dot product).
    /// </summary>
    public static RevitCropCoverage Coverage(
        IEnumerable<double[]> points,
        (double X, double Y) min, (double X, double Y) max,
        (double X, double Y) origin, (double X, double Y) basisX, (double X, double Y) basisY
    ) {
        var local = points.Select(p => (X: (p[0] - origin.X) * basisX.X + (p[1] - origin.Y) * basisX.Y,
            Y: (p[0] - origin.X) * basisY.X + (p[1] - origin.Y) * basisY.Y)).ToList();
        if (local.Count == 0) throw new ArgumentException("no points to place against the crop", nameof(points));
        const double tolerance = 1e-6;
        if (local.All(p => p.X >= min.X - tolerance && p.X <= max.X + tolerance && p.Y >= min.Y - tolerance && p.Y <= max.Y + tolerance))
            return RevitCropCoverage.Inside;
        return local.All(p => p.X < min.X) || local.All(p => p.X > max.X) || local.All(p => p.Y < min.Y) || local.All(p => p.Y > max.Y)
            ? RevitCropCoverage.Outside
            : RevitCropCoverage.Crossing;
    }

    /// <summary>
    ///     Where the crop lies in a plain export of its view. ExportImage (FitToPage) covers R = View.Outline (paper, feet) x Scale, which lies in
    ///     the crop box's own frame (PROVEN[session, projectA]: Guest House R == CropBox Min..Max; Lower Level R reaches past the crop). Pixel (u, v)
    ///     is crop-frame (R.minX + u/W * R.w, R.maxY - v/H * R.h). Refuses when the image is not R's aspect (the gate of <see cref="FromCrop" />)
    ///     or the crop does not lie inside R (±2 px).
    /// </summary>
    public static (RevitViewImagePixelRect? Rect, RevitViewImageRegistrationRefusal? Refusal) CropPixels(int width, int height,
        (double X, double Y) outlineMin, (double X, double Y) outlineMax, double scale, (double X, double Y) cropMin, (double X, double Y) cropMax) {
        double minX = outlineMin.X * scale, maxY = outlineMax.Y * scale, w = (outlineMax.X - outlineMin.X) * scale, h = (outlineMax.Y - outlineMin.Y) * scale;
        if (width <= 0 || height <= 0 || w <= 0 || h <= 0 || cropMax.X <= cropMin.X || cropMax.Y <= cropMin.Y)
            return (null, RevitViewImageRegistrationRefusal.DegenerateCrop);
        var expectedHeight = width * h / w;
        if (Math.Abs(height - expectedHeight) > Math.Max(2, expectedHeight * 0.005)) return (null, RevitViewImageRegistrationRefusal.AspectDisagrees);
        double left = (cropMin.X - minX) / w * width, right = (cropMax.X - minX) / w * width;
        double top = (maxY - cropMax.Y) / h * height, bottom = (maxY - cropMin.Y) / h * height;
        if (left < -2 || top < -2 || right > width + 2 || bottom > height + 2) return (null, RevitViewImageRegistrationRefusal.CropOutsideImage);
        int l = Math.Max(0, (int)Math.Round(left)), t = Math.Max(0, (int)Math.Round(top));
        int r = Math.Min(width, (int)Math.Round(right)), b = Math.Min(height, (int)Math.Round(bottom));
        return r - l < 1 || b - t < 1 ? (null, RevitViewImageRegistrationRefusal.DegenerateCrop) : (new RevitViewImagePixelRect(l, t, r - l, b - t), null);
    }

    /// <summary>
    ///     The export width that gives the crop <paramref name="requested" /> pixels across, up to ExportImage's 8000 px cap. The cap binds when the
    ///     crop is under 1/(8000/requested) of the extent; focus capture avoids that by turning annotation crop on, which makes the extent the crop.
    /// </summary>
    public static int ExportWidth(int requested, (double X, double Y) outlineMin, (double X, double Y) outlineMax, double scale,
        (double X, double Y) cropMin, (double X, double Y) cropMax) =>
        (int)Math.Min(8000, Math.Round(requested * Math.Max(1, (outlineMax.X - outlineMin.X) * scale / (cropMax.X - cropMin.X))));

    public static (RevitViewImageRegistration? Registration, RevitViewImageRegistrationRefusal? Refusal) FromCrop(
        int width, int height, string imageSha256,
        (double X, double Y) min, (double X, double Y) max,
        (double X, double Y) origin, (double X, double Y) basisX, (double X, double Y) basisY
    ) {
        double cropW = max.X - min.X, cropH = max.Y - min.Y;
        if (width <= 0 || height <= 0 || cropW <= 0 || cropH <= 0) return (null, RevitViewImageRegistrationRefusal.DegenerateCrop);
        // ponytail: aspect agreement is the only check that the PNG covers exactly this extent; an extent shifted
        // without changing its aspect (e.g. annotations past a crop with annotation crop off) would slip through.
        var expectedHeight = width * cropH / cropW;
        if (Math.Abs(height - expectedHeight) > Math.Max(2, expectedHeight * 0.005))
            return (null, RevitViewImageRegistrationRefusal.AspectDisagrees);
        double[] Model(double x, double y) => [
            origin.X + x * basisX.X + y * basisY.X,
            origin.Y + x * basisX.Y + y * basisY.Y
        ];
        return (new RevitViewImageRegistration(width, height, imageSha256,
            Model(min.X, max.Y), Model(max.X, max.Y), Model(min.X, min.Y)), null);
    }
}
