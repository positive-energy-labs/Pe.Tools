using System.ComponentModel;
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

public record RevitAgentContextSummaryData(
    [property: Description("The document this summary reads. A headless one (isHeadless) has no active view, selection, or visible categories, so those come back empty.")]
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

public record RevitAgentVisibleContextRequest(
    int? MaxCategories = null,
    List<string>? CategoryNames = null,
    int? MaxSampleElementsPerCategory = null,
    RevitAgentVisibleContextScope Scope = RevitAgentVisibleContextScope.ActiveViewVisible,
    List<long>? ViewIds = null,
    List<string>? ViewUniqueIds = null,
    int? MaxViews = null,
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

public record RevitAgentViewRenderingStateRequest(
    RevitAgentViewRenderingScope Scope = RevitAgentViewRenderingScope.ActiveView,
    List<long>? ViewIds = null,
    List<string>? ViewUniqueIds = null,
    int? MaxViews = null,
    int? MaxFiltersPerView = null,
    int? MaxHiddenCategoriesPerView = null,
    int? MaxLinksPerView = null,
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

[Description(
    "What to capture. Omit entirely to capture the active view. Id/UniqueId accept a view,\n" +
    "sheet, viewport (dereferenced to its view), or schedule (must be placed on a sheet).\n" +
    "Name matches view name, sheet name, sheet number, or schedule name — exact first, then\n" +
    "unique substring. OnSheet (sheet number or name) disambiguates names that appear on\n" +
    "multiple sheets and selects which placement of a schedule to capture.\n            ")]
public record RevitViewImageTarget(
    long? Id = null,
    string? UniqueId = null,
    string? Name = null,
    string? OnSheet = null
);

[Description(
    "Optional crop: exactly one of ElementIds, Selection, or ScopeBox. The view is exported\n" +
    "with a temporary crop around the focus and, for requested elements, the later of their latest creation phase\n" +
    "and the view's phase, with a filter showing New and Existing. Committed view state is restored afterwards. Requires an editable document;\n" +
    "not supported on sheets.\n            ")]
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

[Description(
    "Axis-aligned model-space XY bounds (feet) of the view's crop, when known. Not a pixel mapping on a\n" +
    "                rotated crop; use RevitViewImageRegistration to place pixels.")]
public record RevitViewImageModelRect(
    double MinX,
    double MinY,
    double MaxX,
    double MaxY
);

[Description(
    "Whether a focused capture put the view back. When Held is false the image is still good, and\n" +
    "Left names what the captured view still carries: crop, scopeBox, annotationCrop, sheetFilter, phase, phaseFilter.\n            ")]
public sealed record RevitViewImageRestore(bool Held, IReadOnlyList<string> Left);

[Description("The view used, without inferring who configured a referenced view.")]
public sealed record Lens(LensBasis Basis, long ViewId);

[JsonConverter(typeof(StringEnumConverter))]
public enum LensBasis { UserView, PeDefault }

[Description(
    "Host-document instance count for a category whose visibility switch is off, not a visible/occluded count.\n" +
    "            Does not evaluate filters, phases, worksets, individual hiding, or linked-document contents.")]
public sealed record Hidden(HiddenKind What, int Count, HiddenWhy Why);

[JsonConverter(typeof(StringEnumConverter))]
public enum HiddenKind { Links, ScopeBoxes, Levels, Grids, ReferencePlanes, Spaces, Zones, Rooms, Areas }

[JsonConverter(typeof(StringEnumConverter))]
public enum HiddenWhy { PeDefault, NotEvaluated }

public record RevitViewImageData(
    RevitAgentContextHandle View,
    [property: Description("Exported PNG, or null on refusal. A refusal has zero byte size and dimensions.")]
    string? FilePath,
    long ByteSize,
    [property: Description("Delivered PNG width in pixels, read from the final file (not the export width it was cut from).")]
    int Width,
    int Height,
    Lens Lens,
    IReadOnlyList<Hidden> Hidden,
    [property: Description("Why the image is far smaller than asked, in words; null when it is not.")]
    string? Warning = null,
    int? ViewScale = null,
    RevitViewImageModelRect? ModelRect = null,
    string? SheetNumber = null,
    RevitViewImageRegistration? Registration = null,
    RevitViewImageRegistrationRefusal? RegistrationRefusal = null,
    RevitViewImageRestore? Restore = null
) {
    [Description(
        "Host captures route for exactly the registered PNG (the host keeps every taking), keyed by ImageSha256;\n" +
        "null exactly when Registration is. FilePath stays the host-side record.\n            ")]
    public string? ImageUrl => this.Registration is null ? null : $"/captures/{this.Registration.ImageSha256}.png";

    [Description(
        "Focus elements' bounding boxes in delivered pixels (origin top-left, Y down).\n" +
        "                Clipped to the image; missing geometry and boxes outside the crop are omitted. Bounds do not certify visibility.")]
    public IReadOnlyList<RevitViewImageMark> Marks { get; init; } = [];

    [Description("No PNG was exported because every requested element was excluded. NotDrawn gives the reasons.")]
    public bool Refused { get; init; }

    [Description("Requested elements excluded by phase/filter, hiding, or bounds. Empty does not certify pixels or occlusion.")]
    public IReadOnlyList<RevitViewImageNotDrawn> NotDrawn { get; init; } = [];

    public const int SmallLongSide = 400;

    public static string? SmallImageWarning(int width, int height, int requested) {
        var longSide = Math.Max(width, height);
        return longSide >= SmallLongSide || longSide >= requested * 0.9
            ? null
            : $"only {width}x{height} px delivered of {requested} asked: Revit exports the view's whole extent (capped at 8000 px) and this crop is a small part of it. " +
              "Capture a larger focus, or a view whose annotation crop keeps its extent near its crop.";
    }
}

[Description("Where a set of model points sits against a view's model crop. Outside means it can never draw under that view's image.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum RevitCropCoverage {
    Inside,
    Crossing,
    Outside
}

[Description("Why a view image carries no RevitViewImageRegistration.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum RevitViewImageRegistrationRefusal {
    NoCrop,
    NoImage,
    DegenerateCrop,
    AspectDisagrees,
    CropOutsideImage
}

public sealed record RevitViewImagePixelRect(int Left, int Top, int Width, int Height);

[Description("An element's projected bounding box in the delivered PNG, in pixels from the top-left.")]
public sealed record RevitViewImageMark(long ElementId, int Left, int Top, int Width, int Height);

public sealed record RevitViewImageNotDrawn(long ElementId, IReadOnlyList<RevitViewImageNotDrawnReason> Reasons);

[JsonConverter(typeof(StringEnumConverter))]
public enum RevitViewImageNotDrawnReason {
    ElementMissing, PhaseHidden, ElementHidden, CategoryHidden, NoBoundingBox, OutsideCrop, OutsideSectionBox
}

[Description(
    "Where the PNG sits in the model: model XY (feet) of the image's top-left, top-right and bottom-left pixel\n" +
    "corners, so a rotated crop stays honest. ImageSha256 binds it to exactly this file.\nWhen absent, RegistrationRefusal says why.\n            ")]
public record RevitViewImageRegistration(
    int Width,
    int Height,
    string ImageSha256,
    double[] TopLeft,
    double[] TopRight,
    double[] BottomLeft
) {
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
        // TODO: 2026-12-21 Check image origin before trusting registration with annotations outside the crop. Aspect alone misses shifted extents.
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
