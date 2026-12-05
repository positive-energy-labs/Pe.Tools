using Pe.Shared.Product;
using System.IO;
using System.Windows.Media.Imaging;
using Pe.Shared.RevitData;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.DocumentData.AgentContext;

/// <summary>
///     Exports a graphical view or sheet to a PNG file so agents can visually inspect it. Views export as configured
///     (templates, VG overrides, phase, phase filter, temporary hide/isolate all apply) and are never changed: no
///     transaction opens on any path. A cropped view is cut to exactly its crop, and a focus is cut from the same plain
///     export by its registration, so what the image shows is what the named view shows.
/// </summary>
public static class RevitViewImageExporter {
    // One policy for setting the lens and disclosing category switches on any referenced view.
    // A whole-house Fine 3D view with architectural links hung the UI thread for 10+ minutes (2026-10-01).
    // The Pe default stays boxed at Medium with these categories off; their counts disclose that tradeoff.
    public static IReadOnlyList<(BuiltInCategory Category, HiddenKind Kind)> LensCategories { get; } =
        Array.AsReadOnly(new[] {
            (BuiltInCategory.OST_RvtLinks, HiddenKind.Links),
            (BuiltInCategory.OST_VolumeOfInterest, HiddenKind.ScopeBoxes),
            (BuiltInCategory.OST_Levels, HiddenKind.Levels),
            (BuiltInCategory.OST_Grids, HiddenKind.Grids),
            (BuiltInCategory.OST_CLines, HiddenKind.ReferencePlanes),
            (BuiltInCategory.OST_MEPSpaces, HiddenKind.Spaces),
            (BuiltInCategory.OST_HVAC_Zones, HiddenKind.Zones),
            (BuiltInCategory.OST_Rooms, HiddenKind.Rooms),
            (BuiltInCategory.OST_Areas, HiddenKind.Areas),
        });

    /// <summary>Reports only category switches, with host-document instance counts. Other visibility causes are not evaluated.</summary>
    public static IReadOnlyList<Hidden> ReadHidden(Document document, View view, HiddenWhy why = HiddenWhy.NotEvaluated) =>
        LensCategories.Where(item => view.CanCategoryBeHidden(new ElementId(item.Category))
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
    ///     Focus capture, read-only: the view exports unchanged, wide enough that the focus gets <paramref name="pixelSize" /> across
    ///     (up to the 8000 px cap, past which <see cref="RevitViewImageData.Warning" /> says it is a thumbnail), and the focus is cut out
    ///     in the crop frame (View.Outline x Scale, the frame <see cref="ExportCropped" /> already cuts a crop in). The cut carries its
    ///     own registration. Requested elements the view's own phase, filters or hiding exclude stay excluded and are named in NotDrawn;
    ///     when every one is excluded nothing is exported. Not for sheets or perspective views (no model frame to cut in).
    /// </summary>
    public static RevitViewImageData ExportFocused(
        Document document,
        View view,
        BoundingBoxXYZ modelBox,
        double marginPercent,
        int pixelSize,
        IReadOnlyList<long>? elementIds = null
    ) {
        var notDrawn = ReadNotDrawn(document, view, elementIds);
        if (elementIds is { Count: > 0 } && notDrawn.Count == elementIds.Distinct().Count())
            return Refused(document, view, notDrawn);
        var crop = view.CropBox;
        var outline = view.Outline;
        (double X, double Y) outlineMin = (outline.Min.U, outline.Min.V), outlineMax = (outline.Max.U, outline.Max.V);
        var focus = RevitViewImageRegistration.FocusFrame(FramePoints(crop, modelBox), marginPercent, outlineMin, outlineMax, view.Scale,
            view.CropBoxActive ? (crop.Min.X, crop.Min.Y) : null, view.CropBoxActive ? (crop.Max.X, crop.Max.Y) : null);
        if (focus is not { } frame)
            return Refused(document, view, notDrawn) with { Warning = "The focus lies outside everything this view draws; nothing was exported." };

        var path = ExportToTemp(document, view,
            RevitViewImageRegistration.ExportWidth(pixelSize, outlineMin, outlineMax, view.Scale, frame.Min, frame.Max));
        var (width, height) = PixelSize(path);
        var (rect, refusal) = RevitViewImageRegistration.CropPixels(width, height, outlineMin, outlineMax, view.Scale, frame.Min, frame.Max);
        // An uncut export is still the view as it is; say why it is not the focus rather than stretch a guess.
        if (rect is null)
            return BuildResult(document, view, path, pixelSize, TryModelRect(view), null, (null, refusal)) with {
                NotDrawn = notDrawn,
                Warning = $"Could not register the focus crop ({refusal}); showing the full export."
            };

        var cutPath = CutPng(path, new System.Windows.Int32Rect(rect.Left, rect.Top, rect.Width, rect.Height));
        var cut = RevitViewImageRegistration.PixelFrame(rect, width, height, outlineMin, outlineMax, view.Scale);
        var corners = new[] { (cut.Min.X, cut.Min.Y), (cut.Max.X, cut.Min.Y), (cut.Max.X, cut.Max.Y), (cut.Min.X, cut.Max.Y) }
            .Select(p => crop.Transform.OfPoint(new XYZ(p.Item1, p.Item2, 0))).ToList();
        var modelRect = new RevitViewImageModelRect(corners.Min(p => p.X), corners.Min(p => p.Y), corners.Max(p => p.X), corners.Max(p => p.Y));
        var excluded = notDrawn.Select(item => item.ElementId).ToHashSet();
        return BuildResult(document, view, cutPath, pixelSize, modelRect, null, Register(crop, cutPath, cut.Min, cut.Max)) with {
            NotDrawn = notDrawn,
            Marks = (elementIds ?? []).Distinct().Where(id => !excluded.Contains(id))
                .Select(id => (Id: id, Box: document.GetElement(id.ToElementId())?.get_BoundingBox(view)))
                .Where(item => item.Box is not null)
                .Select(item => (item.Id, Pixels: RevitViewImageRegistration.MarkPixels(FramePoints(crop, item.Box!), cut.Min, cut.Max, rect.Width, rect.Height)))
                .Where(item => item.Pixels is not null)
                .Select(item => new RevitViewImageMark(item.Id, item.Pixels!.Left, item.Pixels.Top, item.Pixels.Width, item.Pixels.Height))
                .ToList()
        };
    }

    /// <summary>A model box's corners in the crop frame (image X right, Y up); the full height counts in a 3D or section view.</summary>
    private static List<(double X, double Y)> FramePoints(BoundingBoxXYZ crop, BoundingBoxXYZ modelBox) {
        var toView = crop.Transform.Inverse;
        return Corners(modelBox).Select(toView.OfPoint).Select(p => (p.X, p.Y)).ToList();
    }

    private static (int Width, int Height) PixelSize(string path) {
        using var stream = File.OpenRead(path);
        var frame = BitmapDecoder.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad).Frames[0];
        return (frame.PixelWidth, frame.PixelHeight);
    }

    private static bool PhaseHidden(PhaseFilter? filter, ElementOnPhaseStatus status) =>
        status is ElementOnPhaseStatus.Future or ElementOnPhaseStatus.Past
        || (status != ElementOnPhaseStatus.None && filter is not null
            && filter.GetPhaseStatusPresentation(status) == PhaseStatusPresentation.DontShow);

    public static RevitViewImageData Refused(Document document, View view, IReadOnlyList<RevitViewImageNotDrawn> reasons) =>
        new(new(RevitAgentContextHandleKind.View, PeDocumentIdentity.KeyOf(document).Value, view.Id.Value(), view.UniqueId, view.Name),
            null, 0, 0, 0, new(LensBasis.UserView, view.Id.Value()), ReadHidden(document, view)) {
            Refused = true, NotDrawn = reasons
        };

    /// <summary>Known exclusions in the view as it is set, not a raster/occlusion certificate.</summary>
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
    ///     Sheeted-schedule capture: export the sheet, then pixel-crop to the schedule instance's outline. The schedule is
    ///     captured as placed: a sheet-filtered schedule shows that sheet's rows (its full rows are data: revit.detail.schedules).
    /// </summary>
    public static RevitViewImageData ExportSheetedSchedule(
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

    private static IEnumerable<XYZ> Corners(BoundingBoxXYZ box) {
        var transform = box.Transform;
        foreach (var x in new[] { box.Min.X, box.Max.X })
        foreach (var y in new[] { box.Min.Y, box.Max.Y })
        foreach (var z in new[] { box.Min.Z, box.Max.Z })
            yield return transform.OfPoint(new XYZ(x, y, z));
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
        return Register(crop, imagePath, (crop.Min.X, crop.Min.Y), (crop.Max.X, crop.Max.Y));
    }

    /// <summary>Registers <paramref name="imagePath" /> as exactly the crop-frame rectangle <paramref name="min" />..<paramref name="max" />.</summary>
    private static (RevitViewImageRegistration?, RevitViewImageRegistrationRefusal?) Register(
        BoundingBoxXYZ crop, string imagePath, (double X, double Y) min, (double X, double Y) max) {
        var transform = crop.Transform;
        var (width, height) = PixelSize(imagePath);
        string sha;
        using (var stream = File.OpenRead(imagePath))
        using (var hash = System.Security.Cryptography.SHA256.Create())
            sha = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
        return RevitViewImageRegistration.FromCrop(width, height, sha, min, max,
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
