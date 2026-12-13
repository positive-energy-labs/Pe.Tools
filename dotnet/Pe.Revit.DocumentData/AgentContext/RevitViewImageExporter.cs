using Pe.Shared.Product;
using System.IO;
using System.Windows.Media.Imaging;
using Pe.Revit.Operations;
using Pe.Shared.RevitData;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.DocumentData.AgentContext;

/// <summary>
///     Exports a graphical view or sheet to a PNG file so agents can visually inspect it.
///     Unfocused captures use views as configured — templates, VG overrides, and temporary
///     hide/isolate all apply. Never creates or permanently mutates views.
///     A cropped view exports unmodified and is cut to exactly its crop arithmetically; focus capture
///     sets a temporary crop box (clearing any scope box, annotation crop on), a phase that never moves backward,
///     and a phase filter for requested
///     elements, then restores them (editable doc only).
///     A focused capture of a sheet-filtered schedule lifts the filter the same way. Both temporaries are committed
///     and then undone through the op's <see cref="SessionWrite" /> scope; the unfocused read commits nothing.
/// </summary>
public static class RevitViewImageExporter {
    // One policy for setting the lens and disclosing category switches on any referenced view.
    // The lens view uses a tight section box padded around the target elements (default 4 ft),
    // so Revit draws only the cropped box rather than the whole building. Linked models stay
    // visible by default so architectural/structural/MEP links appear in the cropped lens;
    // pass includeLinks: false to hide OST_RvtLinks explicitly.
    public static IReadOnlyList<(BuiltInCategory Category, HiddenKind Kind)> LensCategories { get; } =
        Array.AsReadOnly(new[] {
            (BuiltInCategory.OST_VolumeOfInterest, HiddenKind.ScopeBoxes),
            (BuiltInCategory.OST_Levels, HiddenKind.Levels),
            (BuiltInCategory.OST_Grids, HiddenKind.Grids),
            (BuiltInCategory.OST_CLines, HiddenKind.ReferencePlanes),
            (BuiltInCategory.OST_MEPSpaces, HiddenKind.Spaces),
            (BuiltInCategory.OST_HVAC_Zones, HiddenKind.Zones),
            (BuiltInCategory.OST_Rooms, HiddenKind.Rooms),
            (BuiltInCategory.OST_Areas, HiddenKind.Areas),
        });

    private static readonly IReadOnlyList<(BuiltInCategory Category, HiddenKind Kind)> DisclosedHiddenCategories =
        Array.AsReadOnly(new[] { (BuiltInCategory.OST_RvtLinks, HiddenKind.Links) }.Concat(LensCategories).ToArray());

    /// <summary>Categories hidden by a Pe lens. Links stay visible by default; pass <c>includeLinks: false</c> to hide them.</summary>
    public static IReadOnlyList<(BuiltInCategory Category, HiddenKind Kind)> LensHiddenCategories(bool includeLinks = true) =>
        includeLinks ? LensCategories : DisclosedHiddenCategories;

    /// <summary>RevitAPI-free lens visibility policy mirror for deterministic tests and offline inspection.</summary>
    public static class Policy {
        public static IReadOnlyList<HiddenKind> DefaultHiddenKinds { get; } = Array.AsReadOnly(new[] {
            HiddenKind.ScopeBoxes,
            HiddenKind.Levels,
            HiddenKind.Grids,
            HiddenKind.ReferencePlanes,
            HiddenKind.Spaces,
            HiddenKind.Zones,
            HiddenKind.Rooms,
            HiddenKind.Areas,
        });

        private static readonly IReadOnlyList<HiddenKind> AllHiddenKinds =
            Array.AsReadOnly(new[] { HiddenKind.Links }.Concat(DefaultHiddenKinds).ToArray());

        public static IReadOnlyList<HiddenKind> HiddenKinds(bool includeLinks = true) =>
            includeLinks ? DefaultHiddenKinds : AllHiddenKinds;
    }

    /// <summary>Reports only category switches, with host-document instance counts. Other visibility causes are not evaluated.</summary>
    public static IReadOnlyList<Hidden> ReadHidden(Document document, View view, HiddenWhy why = HiddenWhy.NotEvaluated) =>
        DisclosedHiddenCategories.Where(item => view.CanCategoryBeHidden(new ElementId(item.Category))
                                     && view.GetCategoryHidden(new ElementId(item.Category)))
            .Select(item => new Hidden(item.Kind,
                new FilteredElementCollector(document).OfCategory(item.Category).WhereElementIsNotElementType().GetElementCount(), why))
            .ToList();

    public static RevitViewImageData Export(Document document, View view, int pixelSize) {
        var producedPath = ExportCropped(document, view, pixelSize, out var refusal);
        return BuildResult(document, view, producedPath, pixelSize, TryModelRect(view), null,
            refusal is { } refused ? (null, refused) : TryRegistration(view, producedPath));
    }

    /// <summary>
    ///     The user's view exports unmodified (user policy: "render exactly one of the views of the user (so u get all their settings)").
    ///     ExportImage fits the view's whole extent, View.Outline (paper) x Scale in the crop box's own frame, not its crop
    ///     (PROVEN[session, project-a 4/4 views + 3 fixtures]: Pool House 84 x 84 ft crop exports 1500 x 2171 px, the outline's aspect).
    ///     So the export is sized for the crop (<see cref="RevitViewImageRegistration.ExportWidth" />) and cut to the crop's pixel rectangle
    ///     inside the outline (<see cref="RevitViewImageRegistration.CropPixels" />); <paramref name="refusal" /> says why it could not be.
    /// </summary>
    private static string ExportCropped(Document document, View view, int pixelSize, out RevitViewImageRegistrationRefusal? refusal) {
        refusal = null;
        if (view is ViewSheet || !view.CropBoxActive)
            return ExportToTemp(document, view, pixelSize);
        var crop = view.CropBox;
        var outline = view.Outline;
        (double X, double Y) outlineMin = (outline.Min.U, outline.Min.V), outlineMax = (outline.Max.U, outline.Max.V);
        (double X, double Y) cropMin = (crop.Min.X, crop.Min.Y), cropMax = (crop.Max.X, crop.Max.Y);
        var path = ExportToTemp(document, view,
            RevitViewImageRegistration.ExportWidth(pixelSize, outlineMin, outlineMax, view.Scale, cropMin, cropMax));
        BitmapFrame frame;
        using (var stream = File.OpenRead(path))
            frame = BitmapDecoder.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad).Frames[0];
        var (rect, refused) = RevitViewImageRegistration.CropPixels(frame.PixelWidth, frame.PixelHeight, outlineMin, outlineMax, view.Scale, cropMin, cropMax);
        refusal = refused;
        return rect is null ? path : CutPng(path, new System.Windows.Int32Rect(rect.Left, rect.Top, rect.Width, rect.Height));
    }

    private static string CutPng(string path, System.Windows.Int32Rect rect) {
        BitmapFrame frame;
        using (var stream = File.OpenRead(path))
            frame = BitmapDecoder.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad).Frames[0];
        var cutPath = Path.Combine(Path.GetDirectoryName(path)!, Path.GetFileNameWithoutExtension(path) + "-crop.png");
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(new CroppedBitmap(frame, rect)));
        using (var output = File.Create(cutPath)) encoder.Save(output);
        File.Delete(path);
        return cutPath;
    }

    /// <summary>
    ///     Focus capture: a temporary crop box around <paramref name="modelBox" />, committed, exported, then undone by a
    ///     second committed transaction. When that undo does not hold the image is still returned, and
    ///     <see cref="RevitViewImageData.Restore" /> names what the view was left with.
    /// </summary>
    public static RevitViewImageData ExportFocused(
        Document document,
        View view,
        BoundingBoxXYZ modelBox,
        double marginPercent,
        int pixelSize,
        SessionWrite scope,
        IReadOnlyList<long>? elementIds = null
    ) {
        if (document.IsReadOnly)
            throw new InvalidOperationException("Focus capture needs an editable document (it sets a temporary crop box).");

        // set → export → restore with committed transactions, NOT a rollback that unwinds itself.
        // What ExportImage renders relative to in-flight transactions was live-proven twice
        // (project-a 2026-07, Old_Template spike 2026-07-30, Revit 2025) and splits by change kind:
        //   - inside an open TransactionGroup: pre-group state, even after inner commits — never usable;
        //   - inside an open plain Transaction + Regenerate: element/annotation mutations and
        //     ScheduleDefinition.IsFilteredBySheet flips DO render (DocumentSandbox.BeginRollback is
        //     viable for those — see the sheeted-schedule path);
        //   - CropBox writes do NOT render until committed — which forces THIS committed dance,
        //     restore transaction and all. Do not "simplify" it back to a rollback sandbox.
        // Perf is not a reason to prefer either shape: a commit regenerates just like an explicit
        // Regenerate, and both regen + rollback are noise next to the export itself (measured
        // 2-6ms + 12-23ms vs ~300ms export on a small model).
        // A scope box assigned to the view LOCKS its crop to the scope-box extent — a CropBox
        // write is silently ignored (verified: crop snaps back). So clear the scope box for the
        // duration, then restore it; a scope box drives graphics-free geometry, so clearing it
        // does not change what the export shows other than the crop we are deliberately setting.
        // Annotation crop ON for the duration makes View.Outline (the extent ExportImage fits) exactly the crop: with it off,
        // far annotations keep the extent wide, the export hits the 8000 px cap and a 10 ft focus in an 800 ft plan came out
        // ~92 px (PROVEN[fresh, ViewImageRegistrationProofTests.Focus_capture_delivers_the_requested_pixels_in_a_wide_plan]: outline
        // 804 ft -> 10 ft). It hides annotations past the crop.
        var annotationCropParam = view.get_Parameter(BuiltInParameter.VIEWER_ANNOTATION_CROP_ACTIVE);
        var originalAnnotationCrop = annotationCropParam is { IsReadOnly: false } ? annotationCropParam.AsInteger() : (int?)null;
        var scopeParam = view.get_Parameter(BuiltInParameter.VIEWER_VOLUME_OF_INTEREST_CROP);
        var originalScopeId = scopeParam is { IsReadOnly: false } ? scopeParam.AsElementId() : ElementId.InvalidElementId;
        var originalCrop = view.CropBox;
        var originalActive = view.CropBoxActive;
        var originalVisible = view.CropBoxVisible;
        var phaseParam = view.get_Parameter(BuiltInParameter.VIEW_PHASE);
        var filterParam = view.get_Parameter(BuiltInParameter.VIEW_PHASE_FILTER);
        var originalPhase = phaseParam?.AsElementId();
        var originalFilter = filterParam?.AsElementId();
        var latestPhase = elementIds is not { Count: > 0 } ? null : RevitViewImageVisibility.LatestPhase(document.Phases.Cast<Phase>().Select(p => p.Id.Value()),
            (elementIds ?? []).Select(id => document.GetElement(id.ToElementId()))
                .Where(e => e is not null).Select(e => e!.CreatedPhaseId.Value()), originalPhase?.Value());
        var phase = latestPhase?.ToElementId();
        var filter = document.GetElement(originalFilter ?? ElementId.InvalidElementId) as PhaseFilter;
        // Choose an existing filter; never edit the shared phase filter and affect other views.
        var captureFilter = phase is null || ShowsNewAndExisting(filter) ? filter
            : new FilteredElementCollector(document).OfClass(typeof(PhaseFilter)).Cast<PhaseFilter>()
                .Where(ShowsNewAndExisting)
                .OrderByDescending(candidate => (elementIds ?? []).Select(id => document.GetElement(id.ToElementId()))
                    .Where(element => element is not null)
                    .Count(element => !PhaseHidden(candidate, element!.GetPhaseStatus(phase))))
                .ThenByDescending(candidate => candidate.GetPhaseStatusPresentation(ElementOnPhaseStatus.Demolished) == PhaseStatusPresentation.DontShow
                    && candidate.GetPhaseStatusPresentation(ElementOnPhaseStatus.Temporary) == PhaseStatusPresentation.DontShow)
                .FirstOrDefault();
        var changePhase = phase is not null && phase != originalPhase && phaseParam is { IsReadOnly: false };
        var changeFilter = phase is not null && captureFilter is not null && captureFilter.Id != originalFilter
                           && filterParam is { IsReadOnly: false };
        var what = ViewTemporary.Crop
                   | (changePhase ? ViewTemporary.Phase : 0)
                   | (changeFilter ? ViewTemporary.PhaseFilter : 0)
                   | (originalScopeId != ElementId.InvalidElementId ? ViewTemporary.ScopeBox : 0)
                   | (originalAnnotationCrop is not null ? ViewTemporary.AnnotationCrop : 0);
        return scope.Temporarily(view, what, "crop",
            set: () => {
                if (changePhase) phaseParam!.Set(phase!);
                if (changeFilter) filterParam!.Set(captureFilter!.Id);
                if (originalScopeId != ElementId.InvalidElementId) scopeParam!.Set(ElementId.InvalidElementId);
                ApplyCrop(view, modelBox, marginPercent);
                if (originalAnnotationCrop is not null) annotationCropParam!.Set(1);
            },
            use: () => {
                var notDrawn = ReadNotDrawn(document, view, elementIds);
                if (elementIds is { Count: > 0 } && notDrawn.Count == elementIds.Distinct().Count())
                    return Refused(document, view, notDrawn) with { Restore = new(true, []) };
                var producedPath = ExportCropped(document, view, pixelSize, out var refusal);
                // Read while the temporary crop is still set: it is the crop the image was exported with.
                var result = BuildResult(document, view, producedPath, pixelSize, TryModelRect(view), null,
                    refusal is { } refused ? (null, refused) : TryRegistration(view, producedPath));
                return result with {
                    Restore = new(true, []),
                    NotDrawn = notDrawn,
                    Marks = refusal is null ? ProjectMarks(document, view,
                        elementIds?.Except(notDrawn.Select(item => item.ElementId)).ToList(), result.Width, result.Height) : []
                };
            },
            undo: () => {
                if (changePhase) phaseParam!.Set(originalPhase!);
                if (changeFilter) filterParam!.Set(originalFilter!);
                view.CropBox = originalCrop;
                view.CropBoxActive = originalActive;
                view.CropBoxVisible = originalVisible;
                if (originalAnnotationCrop is { } annotationCrop) annotationCropParam!.Set(annotationCrop);
                // Re-assigning the scope box re-locks the crop to its extent (the original state).
                if (originalScopeId != ElementId.InvalidElementId) scopeParam!.Set(originalScopeId);
            },
            whenLeft: data => data with { Restore = new(false, what.Codes()) });
    }

    private static bool ShowsNewAndExisting(PhaseFilter? filter) => filter is not null
        && filter.GetPhaseStatusPresentation(ElementOnPhaseStatus.New) != PhaseStatusPresentation.DontShow
        && filter.GetPhaseStatusPresentation(ElementOnPhaseStatus.Existing) != PhaseStatusPresentation.DontShow;

    private static bool PhaseHidden(PhaseFilter? filter, ElementOnPhaseStatus status) =>
        status is ElementOnPhaseStatus.Future or ElementOnPhaseStatus.Past
        || (status != ElementOnPhaseStatus.None && filter is not null
            && filter.GetPhaseStatusPresentation(status) == PhaseStatusPresentation.DontShow);

    public static RevitViewImageData Refused(Document document, View view, IReadOnlyList<RevitViewImageNotDrawn> reasons) =>
        new(new(RevitAgentContextHandleKind.View, PeDocumentIdentity.KeyOf(document).Value, view.Id.Value(), view.UniqueId, view.Name),
            null, 0, 0, 0, new(LensBasis.UserView, view.Id.Value()), ReadHidden(document, view)) {
            Refused = true, NotDrawn = reasons
        };

    /// <summary>Known exclusions, not a raster/occlusion certificate. Read only after the temporary state commits.</summary>
    public static IReadOnlyList<RevitViewImageNotDrawn> ReadNotDrawn(Document document, View view, IReadOnlyList<long>? ids) {
        var phase = view.get_Parameter(BuiltInParameter.VIEW_PHASE)?.AsElementId();
        var filterId = view.get_Parameter(BuiltInParameter.VIEW_PHASE_FILTER)?.AsElementId();
        var filter = document.GetElement(filterId ?? ElementId.InvalidElementId) as PhaseFilter;
        var result = new List<RevitViewImageNotDrawn>();
        foreach (var id in (ids ?? []).Distinct()) {
            var element = document.GetElement(id.ToElementId());
            var status = element is not null && phase is not null && phase != ElementId.InvalidElementId
                ? element.GetPhaseStatus(phase) : ElementOnPhaseStatus.None;
            var phaseHidden = PhaseHidden(filter, status);
            var box = element?.get_BoundingBox(view);
            var reasons = RevitViewImageVisibility.Reasons(element is not null, phaseHidden,
                element?.IsHidden(view) == true,
                element?.Category is { } category && view.CanCategoryBeHidden(category.Id) && view.GetCategoryHidden(category.Id),
                box is not null,
                box is not null && view.CropBoxActive && Outside(box, view.CropBox, false),
                box is not null && view is View3D { IsSectionBoxActive: true } threeD && Outside(box, threeD.GetSectionBox(), true));
            if (reasons.Count > 0) result.Add(new(id, reasons));
        }
        return result;
    }

    private static bool Outside(BoundingBoxXYZ element, BoundingBoxXYZ clip, bool depth) {
        var points = Corners(element).Select(clip.Transform.Inverse.OfPoint).ToList();
        return points.Max(p => p.X) < clip.Min.X || points.Min(p => p.X) > clip.Max.X
            || points.Max(p => p.Y) < clip.Min.Y || points.Min(p => p.Y) > clip.Max.Y
            || (depth && (points.Max(p => p.Z) < clip.Min.Z || points.Min(p => p.Z) > clip.Max.Z));
    }

    /// <summary>
    ///     Sheeted-schedule capture: export the sheet, then pixel-crop to the schedule
    ///     instance's outline. With a <paramref name="scope" /> (the focused capture) a sheet filter is
    ///     temporarily lifted (set → export → restore, like the crop) so the image shows the FULL schedule.
    ///     Without one (the read) the schedule is captured as placed: the one-sheet slice, and no transaction.
    /// </summary>
    public static RevitViewImageData ExportSheetedSchedule(
        Document document,
        ViewSheet sheet,
        ScheduleSheetInstance instance,
        double marginPercent,
        int pixelSize,
        SessionWrite? scope = null
    ) {
        var schedule = (ViewSchedule)document.GetElement(instance.ScheduleId);
        if (scope is null || !schedule.Definition.IsFilteredBySheet)
            return ExportSheetedScheduleCore(document, sheet, instance, marginPercent, pixelSize);

        if (document.IsReadOnly)
            throw new InvalidOperationException(
                "This schedule is filtered by sheet; capturing its full contents needs an editable document (the filter is temporarily lifted during export).");

        // Unlike CropBox, an UNCOMMITTED IsFilteredBySheet flip does render in ExportImage
        // (live-proven 2026-07-30, Revit 2025), so this lift could equally run inside one
        // DocumentSandbox.BeginRollback (auto-unwind, no undo-stack entries, PeSandbox::-prefixed
        // churn the bridge ignores). Perf does not separate the shapes — commits regenerate too,
        // and flip-regen (2-6ms) + rollback (12-23ms) are noise against the ~300ms export.
        // Committed set → export → restore is kept for symmetry with the crop path above, where
        // it is the only shape that works.
        return scope.Temporarily(schedule, ViewTemporary.SheetFilter, "schedule sheet filter",
            set: () => schedule.Definition.IsFilteredBySheet = false,
            // Re-fetch: the instance regrows to full contents once the filter is lifted.
            use: () => ExportSheetedScheduleCore(document, sheet, (ScheduleSheetInstance)document.GetElement(instance.Id),
                marginPercent, pixelSize) with { Restore = new(true, []) },
            undo: () => schedule.Definition.IsFilteredBySheet = true,
            whenLeft: data => data with { Restore = new(false, ViewTemporary.SheetFilter.Codes()) });
    }

    private static RevitViewImageData ExportSheetedScheduleCore(
        Document document,
        ViewSheet sheet,
        ScheduleSheetInstance instance,
        double marginPercent,
        int pixelSize
    ) {
        // ponytail: union of split-schedule segments on this sheet, not per-segment capture.
        // ponytail: an unfiltered instance can grow past the sheet outline; crop clamps to the
        // exported image, so overflow rows clip — temp oversized sheet if that bites in practice.
        var box = instance.get_BoundingBox(sheet)
                  ?? throw new InvalidOperationException($"Schedule instance {instance.Id.Value()} has no bounding box on sheet '{sheet.SheetNumber}'.");
        var outline = sheet.Outline;
        double sheetW = outline.Max.U - outline.Min.U, sheetH = outline.Max.V - outline.Min.V;
        double fracW = (box.Max.X - box.Min.X) / sheetW, fracH = (box.Max.Y - box.Min.Y) / sheetH;

        // Export the sheet large enough that the cropped schedule still has ~pixelSize resolution.
        var sheetPixel = (int)Math.Min(8000, Math.Ceiling(pixelSize / Math.Max(0.01, Math.Max(fracW, fracH))));
        var sheetPath = ExportToTemp(document, sheet, sheetPixel);

        var croppedPath = CropSheetPng(sheetPath, outline, box, marginPercent);
        var schedule = (ViewSchedule)document.GetElement(instance.ScheduleId);
        return BuildResult(document, schedule, croppedPath, pixelSize, null, sheet.SheetNumber, (null, RevitViewImageRegistrationRefusal.NoCrop));
    }

    private static void ApplyCrop(View view, BoundingBoxXYZ modelBox, double marginPercent) {
        var cropBox = view.CropBox;
        var toView = cropBox.Transform.Inverse;
        // The full height contributes to image XY in a 3D lens or section.
        var corners = Corners(modelBox).Select(toView.OfPoint).ToList();
        double minX = corners.Min(p => p.X), maxX = corners.Max(p => p.X);
        double minY = corners.Min(p => p.Y), maxY = corners.Max(p => p.Y);
        var margin = Math.Max(maxX - minX, maxY - minY) * marginPercent / 100.0;
        cropBox.Min = new XYZ(minX - margin, minY - margin, cropBox.Min.Z);
        cropBox.Max = new XYZ(maxX + margin, maxY + margin, cropBox.Max.Z);
        view.CropBox = cropBox;
        view.CropBoxActive = true;
        view.CropBoxVisible = false;
    }

    private static IEnumerable<XYZ> Corners(BoundingBoxXYZ box) {
        var transform = box.Transform;
        foreach (var x in new[] { box.Min.X, box.Max.X })
        foreach (var y in new[] { box.Min.Y, box.Max.Y })
        foreach (var z in new[] { box.Min.Z, box.Max.Z })
            yield return transform.OfPoint(new XYZ(x, y, z));
    }

    private static IReadOnlyList<RevitViewImageMark> ProjectMarks(
        Document document, View view, IReadOnlyList<long>? elementIds, int width, int height
    ) {
        if (elementIds is null || view is View3D { IsPerspective: true }) return [];
        var crop = view.CropBox;
        var toView = crop.Transform.Inverse;
        var spanX = crop.Max.X - crop.Min.X;
        var spanY = crop.Max.Y - crop.Min.Y;
        if (spanX <= 0 || spanY <= 0) return [];
        var marks = new List<RevitViewImageMark>();
        foreach (var id in elementIds.Distinct()) {
            var box = document.GetElement(id.ToElementId())?.get_BoundingBox(view);
            if (box is null) continue;
            var points = Corners(box).Select(toView.OfPoint).ToList();
            var left = (int)Math.Max(0, Math.Floor((points.Min(p => p.X) - crop.Min.X) / spanX * width));
            var right = (int)Math.Min(width, Math.Ceiling((points.Max(p => p.X) - crop.Min.X) / spanX * width));
            var top = (int)Math.Max(0, Math.Floor((crop.Max.Y - points.Max(p => p.Y)) / spanY * height));
            var bottom = (int)Math.Min(height, Math.Ceiling((crop.Max.Y - points.Min(p => p.Y)) / spanY * height));
            if (right > left && bottom > top)
                marks.Add(new(id, left, top, right - left, bottom - top));
        }
        return marks;
    }

    /// <summary>Model-space XY extent of the view's crop box, when crop is active.</summary>
    private static RevitViewImageModelRect? TryModelRect(View view) {
        try {
            if (view is ViewSheet || !view.CropBoxActive) return null;
            var corners = Corners(view.CropBox).ToList();
            return new RevitViewImageModelRect(
                corners.Min(p => p.X),
                corners.Min(p => p.Y),
                corners.Max(p => p.X),
                corners.Max(p => p.Y)
            );
        } catch {
            return null;
        }
    }

    /// <summary>Pixel-to-model registration from the crop box transform, so a rotated crop is placed honestly.</summary>
    private static (RevitViewImageRegistration?, RevitViewImageRegistrationRefusal?) TryRegistration(View view, string imagePath) {
        if (view is ViewSheet || !view.CropBoxActive) return (null, RevitViewImageRegistrationRefusal.NoCrop);
        if (!File.Exists(imagePath)) return (null, RevitViewImageRegistrationRefusal.NoImage);
        var crop = view.CropBox;
        var transform = crop.Transform;
        BitmapFrame frame;
        using (var stream = File.OpenRead(imagePath))
            frame = BitmapDecoder.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad).Frames[0];
        string sha;
        using (var stream = File.OpenRead(imagePath))
        using (var hash = System.Security.Cryptography.SHA256.Create())
            sha = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
        return RevitViewImageRegistration.FromCrop(frame.PixelWidth, frame.PixelHeight, sha,
            (crop.Min.X, crop.Min.Y), (crop.Max.X, crop.Max.Y),
            (transform.Origin.X, transform.Origin.Y), (transform.BasisX.X, transform.BasisX.Y),
            (transform.BasisY.X, transform.BasisY.Y));
    }


    private static string CropSheetPng(string sheetPath, BoundingBoxUV outline, BoundingBoxXYZ box, double marginPercent) {
        BitmapFrame frame;
        using (var stream = File.OpenRead(sheetPath)) {
            frame = BitmapDecoder.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad).Frames[0];
        }

        double sheetW = outline.Max.U - outline.Min.U, sheetH = outline.Max.V - outline.Min.V;
        var margin = Math.Max(box.Max.X - box.Min.X, box.Max.Y - box.Min.Y) * marginPercent / 100.0;
        double PxX(double u) => (u - outline.Min.U) / sheetW * frame.PixelWidth;
        double PxY(double v) => (outline.Max.V - v) / sheetH * frame.PixelHeight; // image Y is flipped
        var left = (int)Math.Max(0, Math.Floor(PxX(box.Min.X - margin)));
        var top = (int)Math.Max(0, Math.Floor(PxY(box.Max.Y + margin)));
        var right = (int)Math.Min(frame.PixelWidth, Math.Ceiling(PxX(box.Max.X + margin)));
        var bottom = (int)Math.Min(frame.PixelHeight, Math.Ceiling(PxY(box.Min.Y - margin)));
        if (right - left < 2 || bottom - top < 2)
            throw new InvalidOperationException("Schedule crop rectangle is degenerate; capture the whole sheet instead.");

        var cropped = new CroppedBitmap(frame, new System.Windows.Int32Rect(left, top, right - left, bottom - top));
        var croppedPath = Path.Combine(
            Path.GetDirectoryName(sheetPath)!,
            Path.GetFileNameWithoutExtension(sheetPath) + "-schedule.png"
        );
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(cropped));
        using (var output = File.Create(croppedPath)) {
            encoder.Save(output);
        }

        File.Delete(sheetPath);
        return croppedPath;
    }

    private static string ExportToTemp(Document document, View view, int pixelSize) {
        var outputDirectory = Path.Combine(ProductRuntimeLayout.Current.ScratchPath, "pe-view-captures");
        var baseName = $"view-{view.Id.Value()}-{Guid.NewGuid():N}";
        return ExportPng(document, view.Id, outputDirectory, baseName, Math.Min(Math.Max(pixelSize, 100), 8000));
    }

    private static RevitViewImageData BuildResult(
        Document document,
        View view,
        string producedPath,
        int requestedPixelSize,
        RevitViewImageModelRect? modelRect,
        string? sheetNumber,
        (RevitViewImageRegistration? Registration, RevitViewImageRegistrationRefusal? Refusal) registration
    ) {
        var kind = view switch {
            ViewSheet => RevitAgentContextHandleKind.Sheet,
            ViewSchedule => RevitAgentContextHandleKind.Schedule,
            _ => RevitAgentContextHandleKind.View
        };
        var handle = new RevitAgentContextHandle(
            kind,
            PeDocumentIdentity.KeyOf(document).Value,
            view.Id.Value(),
            view.UniqueId,
            view.Name
        );
        int? scale = null;
        try {
            if (view is not ViewSheet && view.Scale > 0) scale = view.Scale;
        } catch {
            // some view kinds throw on Scale; leave null
        }

        BitmapFrame frame;
        using (var stream = File.OpenRead(producedPath))
            frame = BitmapDecoder.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad).Frames[0];

        return new RevitViewImageData(
            handle,
            producedPath,
            new FileInfo(producedPath).Length,
            frame.PixelWidth,
            frame.PixelHeight,
            new Lens(LensBasis.UserView, view.Id.Value()),
            ReadHidden(document, view),
            RevitViewImageData.SmallImageWarning(frame.PixelWidth, frame.PixelHeight, requestedPixelSize),
            scale,
            modelRect,
            sheetNumber,
            registration.Registration,
            registration.Refusal
        );
    }

    /// <summary>Exports the given view to a PNG under outputDirectory and returns the actual file path.</summary>
    public static string ExportPng(
        Document document,
        ElementId viewId,
        string outputDirectory,
        string baseName,
        int pixelSize = 2000
    ) {
        Directory.CreateDirectory(outputDirectory);
        var requestedPath = Path.Combine(outputDirectory, baseName + ".png");
        var options = new ImageExportOptions {
            ZoomType = ZoomFitType.FitToPage,
            PixelSize = pixelSize,
            ImageResolution = ImageResolution.DPI_150,
            FitDirection = FitDirectionType.Horizontal,
            ExportRange = ExportRange.SetOfViews,
            HLRandWFViewsFileType = ImageFileType.PNG,
            ShadowViewsFileType = ImageFileType.PNG,
            FilePath = requestedPath
        };
        options.SetViewsAndSheets([viewId]);
        document.ExportImage(options);

        // Revit appends " - <ViewType> - <ViewName>" to the requested name; resolve the real file.
        return Directory.GetFiles(outputDirectory, baseName + "*.png")
            .OrderByDescending(File.GetLastWriteTimeUtc)
            .FirstOrDefault() ?? requestedPath;
    }
}
