using Autodesk.Revit.UI;
using Pe.Shared.RevitData;

namespace Pe.Revit.Extensions.ProjDocument;

public static class UIDocumentShowExtensions {
    public sealed record ShowTargets(List<ElementId> Resolved, List<long> Missing,
        List<long> IdentityVerified, List<RevitShowElementsIssue> Issues);

    public static ShowTargets ResolveShowTargets(this Document document, IReadOnlyCollection<long> ids,
        IReadOnlyDictionary<long, string>? expectedUniqueIds = null) {
        var resolved = new List<ElementId>();
        var missing = new List<long>();
        var verified = new List<long>();
        var issues = new List<RevitShowElementsIssue>();
        foreach (var id in ids.Distinct()) {
            if (id <= 0 || id > 9007199254740991L) {
                issues.Add(new(id, "ElementIdInvalid", "Element IDs must be positive safe integers."));
                continue;
            }
            var element = document.GetElement(id.ToElementId());
            if (element is null) {
                missing.Add(id);
                continue;
            }
            if (expectedUniqueIds != null && expectedUniqueIds.TryGetValue(id, out var expected)) {
                if (string.IsNullOrWhiteSpace(expected) || !string.Equals(expected, element.UniqueId, StringComparison.Ordinal)) {
                    issues.Add(new(id, "IdentityMismatch", "The element's current UniqueId differs from the displayed observation."));
                    continue;
                }
                verified.Add(id);
            }
            resolved.Add(element.Id);
        }
        return new(resolved, missing, verified, issues);
    }
    // FOOTGUN: Opening a document with Application.OpenDocumentFile leaves it headless. Revit cannot activate its views or selection.
    public static bool IsHeadless(this Document document) =>
        document.IsLinked || new UIDocument(document).GetOpenUIViews().Count == 0;

    public static UIDocument? GetActiveUIDocumentFor(this UIApplication uiApp, Document document) =>
        uiApp.ActiveUIDocument is { } active && active.Document.Equals(document) ? active : null;

    public static BoundingBoxXYZ? UnionBoundingBox(this Document document, IEnumerable<ElementId> ids, View view) {
        var corners = ids
            .Select(document.GetElement)
            .Select(element => element?.get_BoundingBox(null) ?? element?.get_BoundingBox(view))
            .Where(box => box != null)
            .SelectMany(box => new[] {
                    box!.Min, box.Max, new XYZ(box.Min.X, box.Min.Y, box.Max.Z), new XYZ(box.Min.X, box.Max.Y, box.Min.Z),
                    new XYZ(box.Max.X, box.Min.Y, box.Min.Z), new XYZ(box.Min.X, box.Max.Y, box.Max.Z),
                    new XYZ(box.Max.X, box.Min.Y, box.Max.Z), new XYZ(box.Max.X, box.Max.Y, box.Min.Z)
                }
                .Select(box.Transform.OfPoint))
            .ToList();
        if (corners.Count == 0) return null;
        return new BoundingBoxXYZ {
            Min = new XYZ(corners.Min(p => p.X), corners.Min(p => p.Y), corners.Min(p => p.Z)),
            Max = new XYZ(corners.Max(p => p.X), corners.Max(p => p.Y), corners.Max(p => p.Z))
        };
    }

    // FOOTGUN: Revit ShowElements includes distant scope boxes in the zoom extent and can zoom out to the whole site.
    public static BoundingBoxXYZ? SelectAndZoom(this UIDocument uidoc, IReadOnlyCollection<ElementId> ids, View? view = null) {
        if (view != null && uidoc.ActiveView.Id != view.Id)
            uidoc.ActiveView = view;
        var target = uidoc.ActiveView;
        uidoc.Selection.SetElementIds(ids.ToList());

        var box = uidoc.Document.UnionBoundingBox(ids, target);
        if (box == null) return null;
        var pad = Math.Max(2.0, 0.15 * box.Max.DistanceTo(box.Min));
        var margin = new XYZ(pad, pad, pad);
        uidoc.GetOpenUIViews()
            .First(uiView => uiView.ViewId == target.Id)
            .ZoomAndCenterRectangle(box.Min - margin, box.Max + margin);
        return box;
    }

    public sealed record Boxed(View3D? View, bool Created, List<ElementId> BoxedIds, List<ElementId> HiddenIds,
        List<RevitShowElementsIssue> Issues);

    private const double BoxPadFeet = 8.0;

    public static Boxed BoxInThreeD(this UIDocument uidoc, IReadOnlyCollection<ElementId> ids) {
        var document = uidoc.Document;
        var issues = new List<RevitShowElementsIssue>();
        var eligible = ids.Where(id => {
            var element = document.GetElement(id);
            var available = element is not null and not ElementType and not View && !element.ViewSpecific && element.get_BoundingBox(null) != null;
            if (!available) issues.Add(new(id.Value(), "BoxUnavailable", "This target has no model geometry for a 3D selection box."));
            return available;
        }).ToList();
        if (eligible.Count == 0) return new(null, false, [], [], issues);
        var threeDs = new FilteredElementCollector(document).OfClass(typeof(View3D)).Cast<View3D>()
            .Where(v => !v.IsTemplate && !v.IsPerspective)
            .ToList();
        var mine = $"{{3D - {uidoc.Application.Application.Username}}}";
        var view = threeDs.FirstOrDefault(v => v.Name == "{3D}") ?? threeDs.FirstOrDefault(v => v.Name == mine)
            ?? threeDs.FirstOrDefault(v => v.Name == "Pe 3D");
        var created = view is null;
        using (var transaction = new Transaction(document, "Pe: box the 3D view")) {
            transaction.Start();
            view ??= CreateThreeD(document);
            var box = document.UnionBoundingBox(eligible, view)
                ?? throw new InvalidOperationException("Model geometry became unavailable before boxing.");
            var pad = Math.Max(BoxPadFeet, 0.25 * box.Max.DistanceTo(box.Min));
            var margin = new XYZ(pad, pad, pad);
            view.SetSectionBox(new BoundingBoxXYZ { Min = box.Min - margin, Max = box.Max + margin });
            view.IsSectionBoxActive = true;
            if (transaction.Commit() != TransactionStatus.Committed)
                throw new InvalidOperationException("Revit did not commit the selection box view edit.");
        }

        _ = uidoc.SelectAndZoom(eligible, view);
        var visible = new FilteredElementCollector(document, view.Id)
            .WherePasses(new ElementIdSetFilter(eligible.ToHashSet())).ToElementIds().ToHashSet();
        return new Boxed(view, created, eligible, eligible.Where(id => !visible.Contains(id)).ToList(), issues);
    }

    private static View3D CreateThreeD(Document document) {
        var family = new FilteredElementCollector(document).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
            .First(x => x.ViewFamily == ViewFamily.ThreeDimensional);
        var view = View3D.CreateIsometric(document, family.Id);
        view.Name = "Pe 3D";
        return view;
    }
}
