using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Structure;
using Pe.Revit.Extensions.FamDocument;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using System.IO;

namespace Pe.Revit.FamilyFoundry.Verify;

public static class FamilyVerification {
    public static FamilyLookData LookFamily(this Document document, FamilyLookRequest request) {
        var output = OutputDirectory(request.OutDir);
        var types = Types(document, request.Types);
        var manager = document.FamilyManager;
        var toggles = (request.Toggles ?? []).Distinct(StringComparer.Ordinal).Select(name => {
            var parameter = manager.get_Parameter(name);
            if (parameter is null || parameter.Definition.GetDataType() != SpecTypeId.Boolean.YesNo || parameter.IsReadOnly || parameter.IsDeterminedByFormula)
                throw Bad("$.toggles", "InvalidToggle", $"'{name}' must be an editable Yes/No family parameter without a formula.");
            return parameter;
        }).ToList();
        var rows = new List<FamilyLookRow>();
        using var group = new TransactionGroup(document, "Look at family (rollback)");
        group.Start();
        try {
            List<(string Key, View View)> views;
            using (var transaction = new Transaction(document, "Geometry views")) {
                transaction.Start();
                views = FamilyViews(document);
                PrepareViews(views);
                transaction.Commit();
            }
            var states = toggles.Count == 0
                ? new List<(FamilyParameter? Parameter, int Value, string Name)> { (null, 0, "default") }
                : toggles.SelectMany(p => new[] { (Parameter: (FamilyParameter?)p, Value: 0, Name: p.Definition.Name + "-off"), (Parameter: (FamilyParameter?)p, Value: 1, Name: p.Definition.Name + "-on") }).ToList();
            foreach (var type in types) foreach (var state in states) {
                using var stateGroup = new TransactionGroup(document, "Type and toggle (rollback)");
                stateGroup.Start();
                try {
                    using (var transaction = new Transaction(document, "Flex family")) {
                        transaction.Start();
                        manager.CurrentType = type;
                        if (state.Parameter is not null) manager.Set(state.Parameter, state.Value);
                        document.Regenerate();
                        transaction.Commit();
                    }
                    var elements = new FilteredElementCollector(document).WhereElementIsNotElementType()
                        .Where(e => e is GenericForm or FamilyInstance or ConnectorElement)
                        .Select(e => new FamilyLookElement(e.Id.Value(), e.GetType().Name, e.Name,
                            e.get_Parameter(BuiltInParameter.IS_VISIBLE_PARAM)?.AsInteger() != 0, Bounds(e.get_BoundingBox(null)),
                            e is ConnectorElement connector ? Describe(connector) : null)).ToList();
                    using (var transaction = new Transaction(document, "Omit connector glyphs from images")) {
                        transaction.Start();
                        document.Delete(new FilteredElementCollector(document).OfClass(typeof(ConnectorElement)).ToElementIds());
                        document.Regenerate();
                        transaction.Commit();
                    }
                    rows.Add(new FamilyLookRow(document.TypeName(type), state.Name, elements, Export(document, output, Safe(document.TypeName(type)) + "__" + Safe(state.Name), views)));
                } finally { stateGroup.RollBack(); }
            }
            return new FamilyLookData(rows);
        } finally { group.RollBack(); }
    }

    public static FamilyLoadTestData LoadTestFamily(this Document familyDocument, FamilyLoadTestRequest request, Pe.Revit.Operations.ModelWrite scope) {
        var output = OutputDirectory(request.OutDir);
        var (units, scale) = ResolveUnits(familyDocument, request.Units);
        var typeNames = Types(familyDocument, request.Types).Select(familyDocument.TypeName).ToList();
        var app = familyDocument.Application;
        var template = request.Template ?? app.DefaultProjectTemplate;
        if (!string.IsNullOrWhiteSpace(template) && (!IsFullyQualified(template) || !File.Exists(template) || !string.Equals(Path.GetExtension(template), ".rte", StringComparison.OrdinalIgnoreCase)))
            throw Bad("$.template", "InvalidTemplate", "The project template must be an existing absolute .rte path.");
        var sourceNested = NestedDefinitions(familyDocument);
        var failures = new FailureRecorder();
        void OnFailures(object? sender, Autodesk.Revit.DB.Events.FailuresProcessingEventArgs args) => args.SetProcessingResult(failures.PreprocessFailures(args.GetFailuresAccessor()));
        app.FailuresProcessing += OnFailures;
        Document? project = null;
        try {
            project = string.IsNullOrWhiteSpace(template) ? app.NewProjectDocument(UnitSystem.Imperial) : app.NewProjectDocument(template);
            return scope.InDisposable(project, "family.loadTest", () => {
            var existing = new FilteredElementCollector(project).OfClass(typeof(Family)).Cast<Family>().Any(f => f.Name == familyDocument.OwnerFamily.Name);
            var options = new LoadOptions(familyDocument.OwnerFamily.Name);
            var loaded = familyDocument.LoadFamily(project, options);
            if (loaded is null) throw Bad("$", "LoadFailed", "Revit did not load the family into the scratch project.");
            var embedded = LoadedNestedDefinitions(project, loaded, failures);
            var rows = new List<FamilyLoadInstance>();
            List<(string Key, View View)> views;
            var placed = new List<(string Type, ElementId Id)>();
            using (var transaction = new Transaction(project, "Place verification row")) {
                transaction.Start();
                transaction.SetFailureHandlingOptions(transaction.GetFailureHandlingOptions().SetFailuresPreprocessor(failures).SetClearAfterRollback(true));
                var level = new FilteredElementCollector(project).OfClass(typeof(Level)).Cast<Level>().FirstOrDefault(l => l.Name == "Level 1");
                if (level is null) {
                    level = Level.Create(project, 0);
                    level.Name = "Level 1";
                }
                double nextX = 0;
                foreach (var name in typeNames) {
                    var symbol = loaded.GetFamilySymbolIds().Select(id => (FamilySymbol)project.GetElement(id)).Single(s => s.Name == name);
                    try {
                        using var placement = new SubTransaction(project);
                        placement.Start();
                        if (!symbol.IsActive) symbol.Activate();
                        var instance = project.Create.NewFamilyInstance(new XYZ(nextX, 0, level.Elevation), symbol, level, StructuralType.NonStructural);
                        project.Regenerate();
                        var bounds = instance.get_BoundingBox(null);
                        if (bounds is not null) {
                            ElementTransformUtils.MoveElement(project, instance.Id, new XYZ(nextX - bounds.Min.X, 0, 0));
                            nextX += bounds.Max.X - bounds.Min.X + 2;
                        } else nextX += 2;
                        project.Regenerate();
                        placement.Commit();
                        placed.Add((name, instance.Id));
                    } catch (Exception exception) {
                        rows.Add(new FamilyLoadInstance(name, null, null, null, [], exception.Message));
                    }
                }
                views = ProjectViews(project, level);
                PrepareViews(views);
                project.Regenerate();
                if (transaction.Commit() != TransactionStatus.Committed)
                    throw Bad("$", "PlacementRolledBack", "Revit rolled back the scratch placement; failures: " + string.Join("; ", failures.Rows.Select(f => f.Description)));
            }
            foreach (var (type, id) in placed) {
                if (project.GetElement(id) is not FamilyInstance instance) {
                    rows.Add(new FamilyLoadInstance(type, null, null, null, [], "Failure resolution removed this instance."));
                    continue;
                }
                var inverse = instance.GetTransform().Inverse;
                var (extents, bounds, note) = MeasureInstanceSolids(instance, inverse, scale);
                var connectors = instance.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>().Select(c => Describe(c, inverse, scale)).ToList() ?? [];
                rows.Add(new FamilyLoadInstance(type, id.Value(), extents, bounds, connectors, null, note));
            }
            var warnings = project.GetWarnings().Select(w => new RevitWarningRow(w.GetSeverity().ToString(), w.GetDescriptionText(),
                w.GetFailingElements().Select(id => id.Value()).ToList(), w.GetAdditionalElements().Select(id => id.Value()).ToList())).ToList();
            var loadedFamilies = new FilteredElementCollector(project).OfClass(typeof(Family)).Cast<Family>().ToList();
            var nested = sourceNested.Select(pair => new FamilyLoadNested(pair.Key, pair.Value,
                loadedFamilies.Where(f => f.Name == pair.Key).Select(f => f.Id.Value()).ToList(), embedded.GetValueOrDefault(pair.Key))).ToList();
            var duplicates = sourceNested.Where(p => p.Value > 1).Select(p => p.Key)
                .Concat(embedded.Where(p => p.Value > 1).Select(p => p.Key))
                .Concat(loadedFamilies.GroupBy(f => f.Name).Where(g => g.Count() > 1).Select(g => g.Key)).Distinct().ToList();
            return new FamilyLoadTestData(loaded.Name, units, existing, options.Rows, nested, duplicates, rows, warnings, failures.Rows,
                Export(project, output, "loadTest", views));
            });
        } finally {
            try { project?.Close(false); }
            finally { app.FailuresProcessing -= OnFailures; }
        }
    }

    private static IReadOnlyList<FamilyType> Types(Document document, IReadOnlyList<string>? names) {
        if (!document.IsFamilyDocument) throw Bad("$", "FamilyRequired", "Open a family document first.");
        var all = document.FamilyManager.Types.Cast<FamilyType>().OrderBy(t => t.Name, StringComparer.Ordinal).ToList();
        if (all.Count == 0) throw Bad("$.types", "NoTypes", "The family has no type yet. Add one with FamilyManager.NewType, then run this again.");
        if (names is null) return all;
        if (names.Count == 0 || names.Distinct(StringComparer.Ordinal).Count() != names.Count || names.Any(n => all.All(t => document.TypeName(t) != n)))
            throw Bad("$.types", "InvalidTypes", "Pass nonempty, distinct, exact family type names.");
        return names.Select(n => all.Single(t => document.TypeName(t) == n)).ToList();
    }

    private static string OutputDirectory(string path) {
        if (string.IsNullOrWhiteSpace(path) || !IsFullyQualified(path)) throw Bad("$.outDir", "AbsolutePathRequired", "outDir must be an absolute directory.");
        Directory.CreateDirectory(path);
        return path;
    }

    private static List<(string Key, View View)> FamilyViews(Document document) {
        var all = new FilteredElementCollector(document).OfClass(typeof(View)).Cast<View>().Where(v => !v.IsTemplate && v.CanBePrinted).ToList();
        var views = new List<(string Key, View View)>();
        if (all.FirstOrDefault(v => v.ViewType == ViewType.FloorPlan) is { } plan) views.Add(("plan", plan));
        foreach (var (key, direction) in new[] { ("-X", -XYZ.BasisX), ("+X", XYZ.BasisX), ("-Y", -XYZ.BasisY), ("+Y", XYZ.BasisY) })
            if (all.FirstOrDefault(v => v.ViewType == ViewType.Elevation && v.ViewDirection.DotProduct(direction) > 0.9) is { } elevation)
                views.Add((key, elevation));
        views.Add(("3D", Isometric(document)));
        return views;
    }

    private static List<(string Key, View View)> ProjectViews(Document project, Level level) {
        var viewTypes = new FilteredElementCollector(project).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>().ToList();
        var plan = ViewPlan.Create(project, viewTypes.First(t => t.ViewFamily == ViewFamily.FloorPlan).Id, level.Id);
        var marker = ElevationMarker.CreateElevationMarker(project, viewTypes.First(t => t.ViewFamily == ViewFamily.Elevation).Id, new XYZ(0, -20, level.Elevation), 100);
        var elevation = marker.CreateElevation(project, plan.Id, 0);
        project.Regenerate();
        var angle = -Math.PI / 2 - Math.Atan2(elevation.ViewDirection.Y, elevation.ViewDirection.X);
        ElementTransformUtils.RotateElement(project, marker.Id, Line.CreateBound(new XYZ(0, -20, level.Elevation), new XYZ(0, -20, level.Elevation + 1)), angle);
        elevation.get_Parameter(BuiltInParameter.VIEWER_BOUND_FAR_CLIPPING)?.Set(0);
        project.Regenerate();
        return [("plan", plan), ("elevation", elevation), ("3D", Isometric(project))];
    }

    private static View3D Isometric(Document document) {
        var type = new FilteredElementCollector(document).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>().First(t => t.ViewFamily == ViewFamily.ThreeDimensional);
        var view = View3D.CreateIsometric(document, type.Id);
        view.SetOrientation(new ViewOrientation3D(new XYZ(-10, -10, 10), new XYZ(1, 1, 2).Normalize(), new XYZ(1, 1, -1).Normalize()));
        view.IsSectionBoxActive = false;
        return view;
    }

    private static void PrepareViews(IEnumerable<(string Key, View View)> views) {
        foreach (var (_, view) in views) {
            view.DetailLevel = ViewDetailLevel.Fine;
            view.DisplayStyle = DisplayStyle.HLR;
            view.CropBoxActive = false;
            view.CropBoxVisible = false;
            foreach (Category category in view.Document.Settings.Categories)
                if (category.CategoryType == CategoryType.Annotation && view.CanCategoryBeHidden(category.Id)) view.SetCategoryHidden(category.Id, true);
            foreach (var category in new[] { BuiltInCategory.OST_Dimensions, BuiltInCategory.OST_CLines, BuiltInCategory.OST_Levels, BuiltInCategory.OST_ReferenceLines, BuiltInCategory.OST_ElevationMarks })
                if (view.CanCategoryBeHidden(category.ToElementId())) view.SetCategoryHidden(category.ToElementId(), true);
        }
    }

    private static List<FamilyVerifyImage> Export(Document document, string directory, string prefix, IEnumerable<(string Key, View View)> views) {
        var images = new List<FamilyVerifyImage>();
        foreach (var (key, view) in views) {
            var temporary = Path.Combine(directory, Guid.NewGuid().ToString("N"));
            var options = new ImageExportOptions { ExportRange = ExportRange.SetOfViews, ZoomType = ZoomFitType.FitToPage,
                PixelSize = 1600, HLRandWFViewsFileType = ImageFileType.PNG, ShadowViewsFileType = ImageFileType.PNG,
                ImageResolution = ImageResolution.DPI_150, FilePath = temporary };
            options.SetViewsAndSheets([view.Id]);
            document.ExportImage(options);
            var exported = Directory.GetFiles(directory, Path.GetFileName(temporary) + "*.png").Single();
            var path = Path.Combine(directory, prefix + "__" + key + ".png");
            if (File.Exists(path)) File.Delete(path);
            File.Move(exported, path);
            images.Add(new FamilyVerifyImage(key, path.Replace('\\', '/')));
        }
        return images;
    }

    private static string Safe(string name) => string.Concat(name.Select(c => Path.GetInvalidFileNameChars().Contains(c) || c == '~' || c == '.' ? "~" + ((int)c).ToString("X4") : c.ToString()));
    private static Dictionary<string, int> NestedDefinitions(Document document) => new FilteredElementCollector(document).OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>()
        .Select(i => i.Symbol.Family).GroupBy(f => f.Id.Value()).Select(g => g.First()).GroupBy(f => f.Name, StringComparer.Ordinal)
        .ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);
    private static Dictionary<string, int> LoadedNestedDefinitions(Document project, Family loaded, FailureRecorder failures) {
        using var group = new TransactionGroup(project, "Inspect loaded nested definitions (rollback)");
        group.Start();
        try {
            using (var transaction = new Transaction(project, "Separate scratch family identity")) {
                transaction.Start();
                transaction.SetFailureHandlingOptions(transaction.GetFailureHandlingOptions().SetFailuresPreprocessor(failures).SetClearAfterRollback(true));
                loaded.Name = "Verification_" + Guid.NewGuid().ToString("N");
                if (transaction.Commit() != TransactionStatus.Committed) throw Bad("$", "LoadedReadRefused", "Cannot inspect a separate loaded family copy.");
            }
            var (copy, wasOpen) = project.EditFamilyOrFindOpen(loaded);
            if (wasOpen) throw Bad("$", "LoadedReadAliased", "Revit returned a pre-existing family document instead of a scratch copy.");
            try { return NestedDefinitions(copy); }
            finally { copy.Close(false); }
        } finally { group.RollBack(); }
    }
    private static double Round(double value) => Math.Round(value, 4);
    private static (string Label, double Scale) ResolveUnits(Document document, string? requested) {
        if (string.IsNullOrWhiteSpace(requested)) {
            var id = document.GetUnits().GetFormatOptions(SpecTypeId.Length).GetUnitTypeId();
            if (id == UnitTypeId.Millimeters) return ("mm", 304.8);
            if (id == UnitTypeId.Centimeters) return ("cm", 30.48);
            if (id == UnitTypeId.Meters) return ("m", 0.3048);
            if (id == UnitTypeId.Feet) return ("ft", 1.0);
            return ("in", 12.0);
        }
        return requested.Trim().ToLowerInvariant() switch {
            "in" or "inch" or "inches" => ("in", 12.0),
            "ft" or "foot" or "feet" => ("ft", 1.0),
            "mm" or "millimeter" or "millimeters" => ("mm", 304.8),
            "cm" or "centimeter" or "centimeters" => ("cm", 30.48),
            "m" or "meter" or "meters" => ("m", 0.3048),
            _ => throw Bad("$.units", "InvalidUnits", "Supported units: in, ft, mm, cm, m.")
        };
    }
    private static (FamilyVerifyPoint? Extents, FamilyVerifyBounds? Bounds, string? Note) MeasureInstanceSolids(FamilyInstance instance, Transform inverse, double scale) {
        var pts = new List<XYZ>();
        var hasCurved = false;
        void Collect(GeometryElement? geo) {
            if (geo is null) return;
            foreach (var obj in geo) {
                if (obj is GeometryInstance gi) Collect(gi.GetInstanceGeometry());
                else if (obj is Solid { Volume: > 1e-9 } solid)
                    foreach (Face face in solid.Faces) {
                        if (face is not PlanarFace) hasCurved = true;
                        if (face.Triangulate() is { } mesh)
                            foreach (var v in mesh.Vertices) pts.Add(inverse.OfPoint(v));
                    }
            }
        }
        Collect(instance.get_Geometry(new Options { ComputeReferences = false, DetailLevel = ViewDetailLevel.Fine, IncludeNonVisibleObjects = false }));
        if (pts.Count == 0) return (null, null, "No visible 3D solids found; solid extents unmeasured.");
        var min = new XYZ(pts.Min(p => p.X), pts.Min(p => p.Y), pts.Min(p => p.Z));
        var max = new XYZ(pts.Max(p => p.X), pts.Max(p => p.Y), pts.Max(p => p.Z));
        return (Point(max - min, scale), new FamilyVerifyBounds(Point(min, scale), Point(max, scale)),
            hasCurved ? "Curved solid extrema approximated by face triangulation." : null);
    }
    private static FamilyVerifyPoint Point(XYZ p, double scale = 12) => new(Round(p.X * scale), Round(p.Y * scale), Round(p.Z * scale));
    private static FamilyVerifyBounds? Bounds(BoundingBoxXYZ? box) {
        if (box is null) return null;
        var corners = (from x in new[] { box.Min.X, box.Max.X } from y in new[] { box.Min.Y, box.Max.Y } from z in new[] { box.Min.Z, box.Max.Z }
            select box.Transform.OfPoint(new XYZ(x, y, z))).ToList();
        return new FamilyVerifyBounds(Point(new XYZ(corners.Min(p => p.X), corners.Min(p => p.Y), corners.Min(p => p.Z))),
            Point(new XYZ(corners.Max(p => p.X), corners.Max(p => p.Y), corners.Max(p => p.Z))));
    }
    private static FamilyVerifyConnector Describe(ConnectorElement c) {
        var manager = c.Document.FamilyManager;
        var drives = c.Parameters.Cast<Parameter>()
            .Select(p => (Name: p.Definition.Name, Family: manager.GetAssociatedFamilyParameter(p)))
            .Where(x => x.Family is not null)
            .ToDictionary(x => x.Name, x => x.Family!.Definition.Name);
        var direction = c.Domain switch {
            Domain.DomainHvac => c.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_DIRECTION_PARAM),
            Domain.DomainPiping => c.get_Parameter(BuiltInParameter.RBS_PIPE_FLOW_DIRECTION_PARAM),
            _ => null
        };
        return new(c.Domain.ToString(), c.SystemClassification.ToString(), Point(c.Origin), Point(c.CoordinateSystem.BasisZ, 1),
            c.Shape.ToString(), c.Shape == ConnectorProfileType.Round ? Round(c.Radius * 24) : null,
            c.Shape is ConnectorProfileType.Rectangular or ConnectorProfileType.Oval ? Round(c.Width * 12) : null,
            c.Shape is ConnectorProfileType.Rectangular or ConnectorProfileType.Oval ? Round(c.Height * 12) : null,
            direction is null ? null : ((FlowDirectionType)direction.AsInteger()).ToString(), drives);
    }
    private static FamilyVerifyConnector Describe(Connector c, Transform inverse, double scale) => new(c.Domain.ToString(), c.Domain switch {
        Domain.DomainHvac => c.DuctSystemType.ToString(), Domain.DomainPiping => c.PipeSystemType.ToString(), Domain.DomainElectrical => c.ElectricalSystemType.ToString(), _ => "Undefined"
    }, Point(inverse.OfPoint(c.Origin), scale), Point(inverse.OfVector(c.CoordinateSystem.BasisZ).Normalize(), 1), c.Shape.ToString(),
        c.Shape == ConnectorProfileType.Round ? Round(c.Radius * 2 * scale) : null,
        c.Shape is ConnectorProfileType.Rectangular or ConnectorProfileType.Oval ? Round(c.Width * scale) : null,
        c.Shape is ConnectorProfileType.Rectangular or ConnectorProfileType.Oval ? Round(c.Height * scale) : null,
        c.Domain is Domain.DomainHvac or Domain.DomainPiping ? c.Direction.ToString() : null, null);
    private static bool IsFullyQualified(string path) =>
        path.StartsWith(@"\\", StringComparison.Ordinal)
        || (path.Length >= 3 && char.IsLetter(path[0]) && path[1] == ':' && (path[2] == '\\' || path[2] == '/'));

    private static Exception Bad(string path, string code, string message) => BridgeOperationExceptions.BadRequest(message, [BridgeOperationExceptions.Issue(path, code, message, null)]);

    private sealed class LoadOptions(string name) : IFamilyLoadOptions {
        public List<FamilyLoadDecision> Rows { get; } = [];
        public bool OnFamilyFound(bool familyInUse, out bool overwriteParameterValues) {
            overwriteParameterValues = true;
            Rows.Add(new FamilyLoadDecision(name, false, familyInUse, true));
            return true;
        }
        public bool OnSharedFamilyFound(Family sharedFamily, bool familyInUse, out FamilySource source, out bool overwriteParameterValues) {
            source = FamilySource.Family;
            overwriteParameterValues = true;
            Rows.Add(new FamilyLoadDecision(sharedFamily.Name, true, familyInUse, true));
            return true;
        }
    }

    private sealed class FailureRecorder : IFailuresPreprocessor {
        public List<FamilyLoadFailure> Rows { get; } = [];
        public FailureProcessingResult PreprocessFailures(FailuresAccessor accessor) {
            var resolved = false;
            var rollback = false;
            foreach (var failure in accessor.GetFailureMessages()) {
                var severity = failure.GetSeverity();
                var resolution = "Warning retained";
                if (severity != FailureSeverity.Warning) {
                    var current = Enum.GetValues(typeof(FailureResolutionType)).Cast<FailureResolutionType>().FirstOrDefault(type => type != FailureResolutionType.Invalid
                        && failure.HasResolutionOfType(type) && accessor.IsFailureResolutionPermitted(failure, type)
                        && !accessor.GetAttemptedResolutionTypes(failure).Contains(type));
                    if (current != FailureResolutionType.Invalid) {
                        failure.SetCurrentResolutionType(current);
                        accessor.ResolveFailure(failure);
                        resolved = true;
                        resolution = current.ToString();
                    } else {
                        rollback = true;
                        resolution = "Rollback: no permitted resolution";
                    }
                }
                Rows.Add(new FamilyLoadFailure(severity.ToString(), failure.GetDescriptionText(), failure.GetFailingElementIds().Select(id => id.Value()).ToList(),
                    failure.GetAdditionalElementIds().Select(id => id.Value()).ToList(), resolution));
            }
            return rollback ? FailureProcessingResult.ProceedWithRollBack : resolved ? FailureProcessingResult.ProceedWithCommit : FailureProcessingResult.Continue;
        }
    }
}
