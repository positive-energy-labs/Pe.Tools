using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using DataStorage = Autodesk.Revit.DB.ExtensibleStorage.DataStorage;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.FamilyFoundry.LookupTables;
using Pe.Revit.FamilyFoundry.Operations;
using Pe.Revit.FamilyFoundry.Reconcile;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using System.Globalization;

namespace Pe.Revit.FamilyFoundry.Capture;

/// <summary>
///     Reads a family document BY NAME into the native <see cref="FamilyModel" /> (VERDICTS-R2 §L2). Only a
///     Document goes in: no authored profile, no plan, no metadata. Every section reports its
///     <see cref="FamilyModel.Coverage" />; every fact the schema cannot say lands in
///     <see cref="FamilyModel.Unmodeled" /> with a closed reason. Capture never folds a macro back (§1).
///     Method proofs: r2-revit claims 3 (nested alignments by <c>FamilyInstanceReferenceType</c>),
///     4 (sketch locks via <c>Sketch.GetAllElements</c> + Constraints alignments), 5 (array anchor is not
///     stored); c-revit §4 (visibility both directions), §5 LAW rows.
/// </summary>
public static class FamilyModelCaptureExtensions {
    public static FamilyModel CaptureFamilyModel(this Document document) {
        if (document == null) throw new ArgumentNullException(nameof(document));
        if (!document.IsFamilyDocument) throw new InvalidOperationException("Expected a family document.");
        return new FamilyModelCapturer(document).Run();
    }
}

internal sealed class FamilyModelCapturer {
    private const double Tol = 1e-6;
    private const double FaceTol = 1e-4;
    private const double PeRoomCalculationOffsetFeet = 1.0;

    private readonly Document _d;
    private readonly FamilyManager _fm;
    private readonly List<FamilyModelUnmodeledFact> _un = [];
    private readonly List<RevitDataIssue> _issues = [];
    private readonly Dictionary<ElementId, string> _planeName = [];
    private readonly HashSet<string> _placeholderNames = new(StringComparer.Ordinal);
    private readonly List<ReferencePlane> _refPlanes;
    private readonly List<Level> _levels;
    private readonly List<ModelCurve> _refLines;
    private readonly List<(Dimension Dim, List<Reference> Refs)> _alignments;
    private readonly List<Dimension> _dimensions;
    private readonly Dictionary<ElementId, string> _nestedSlug = [];
    private readonly Dictionary<ElementId, string> _formSlug = [];
    private readonly Dictionary<ElementId, IReadOnlyList<string>> _nestedPlaneNames = [];
    private readonly Dictionary<object, ElementId[]> _elements = [];
    private readonly HashSet<ElementId> _midwayDims = [];
    private FamilyModel? _model;

    internal IReadOnlyList<Element> FindElements(object spec) {
        this._model ??= this.Run();
        var identity = FamilyReconciler.StructuralIdentity(spec);
        var matches = this._elements.Where(entry => entry.Key.GetType() == spec.GetType() &&
            FamilyReconciler.StructuralIdentity(entry.Key) == identity).ToList();
        if (matches.Count != 1)
            throw new InvalidOperationException($"Expected one native {spec.GetType().Name} for '{identity}', found {matches.Count}.");
        return matches[0].Value.Select(id => this._d.GetElement(id) ??
            throw new InvalidOperationException($"Captured element {id} no longer exists.")).ToList();
    }

    public FamilyModelCapturer(Document d) {
        this._d = d;
        this._fm = d.FamilyManager;
        this._refPlanes = Collect<ReferencePlane>().OrderBy(p => p.Id.Value()).ToList();
        this._levels = Collect<Level>().OrderBy(l => l.Id.Value()).ToList();
        this._refLines = FamilyRefs.ReferenceLines(d).ToList();
        var dims = Collect<Dimension>().Where(x => x is not SpotDimension).OrderBy(x => x.Id.Value()).ToList();
        this._alignments = dims.Where(x => x.Category?.Id.Value() == (long)BuiltInCategory.OST_Constraints && x.Name == "Alignment")
            .Select(x => (x, x.References.Cast<Reference>().ToList())).ToList();
        this._dimensions = dims.Where(x => x.Category?.Id.Value() != (long)BuiltInCategory.OST_Constraints).ToList();
    }

    public FamilyModel Run() {
        var placement = (FamilyModelPlacement)Enum.Parse(typeof(FamilyModelPlacement), this._d.OwnerFamily.FamilyPlacementType.ToString());
        var categoryName = this._d.OwnerFamily.FamilyCategory?.Name ?? string.Empty;
        if (!LenientEnumConverter<FamilyCategory>.TryParse(categoryName, out var category)) {
            this.Add(UnmodeledReason.TemplateUnknown, "$.family.category", ("category", categoryName));
            category = FamilyCategory.GenericModels;
        }

        var snapshot = this._d.CaptureFamilySnapshot();
        if (snapshot.Parameters?.IsPartial == true) {
            var errors = snapshot.Parameters.Issues.Where(issue => issue.Severity == Pe.Shared.RevitData.RevitDataIssueSeverity.Error);
            throw new InvalidOperationException("Family parameter capture is partial; refusing unsafe reconciliation. " +
                                                string.Join(" | ", errors.Select(issue => issue.Message)));
        }
        foreach (var issue in snapshot.Parameters?.Issues.Where(issue => issue.Code == "FamilyParameterDescriptionReadFailed") ?? [])
            this.Add(UnmodeledReason.ParameterMetadataUnreadable, $"$.parameters.{issue.ParameterName}.tooltip",
                ("code", issue.Code), ("message", issue.Message));
        var typeNames = this._fm.Types.Cast<FamilyType>().Select(t => t.Name).ToList();
        var projected = FamilyModelParameterProjection.Project(
            (snapshot.Parameters?.Data ?? []).Select(p => p.ToCanonical()), typeNames);
        this._un.AddRange(projected.Unmodeled);

        var (datums, refPlanes) = this.Planes();
        var known = new HashSet<string>(datums.Keys.Concat(refPlanes.Keys).Concat(this._planeName.Values.Where(ConnectorAt.IsMidway)), StringComparer.Ordinal);
        var refLines = this.RefLines(known);
        var forms = this.Forms(known);
        var nested = this.Nested(known);
        var arrays = this.Arrays();
        var connectors = this.Connectors(known, forms);
        var dimensions = this.Dimensions(known);
        if (Collect<DataStorage>().Any())
            this.Add(UnmodeledReason.ThirdPartyStorage, "$", ("dataStorageElements", Collect<DataStorage>().Count().ToString(CultureInfo.InvariantCulture)));

        var model = new FamilyModel {
            Family = new FamilyModelHeader {
                Name = string.IsNullOrWhiteSpace(this._d.OwnerFamily.Name) ? Path.GetFileNameWithoutExtension(this._d.Title) : this._d.OwnerFamily.Name,
                Category = category,
                Template = this.InferTemplate(category, placement),
                Placement = placement
            },
            Parameters = projected.Parameters,
            BuiltIns = projected.BuiltIns,
            Types = projected.Types,
            Datums = datums,
            RefPlanes = refPlanes,
            RefLines = refLines,
            Dimensions = dimensions,
            Forms = forms,
            Nested = nested,
            Arrays = arrays,
            Connectors = connectors,
            Details = this.Details(),
            Settings = this.Settings(),
            LookupTables = this.LookupTables(snapshot),
            RoomCalculationPoint = this.RoomCalculationPoint(placement),
            Unmodeled = this._un,
            CaptureIssues = this._issues
        };
        // What the executable model cannot express leaves the member and becomes a fact of the run.
        model.Unmodeled.AddRange(FamilyModelPrune.RefLinesWithoutTwoPlanes(model));
        var incomplete = this._un.Select(fact => fact.Path.Split('.').ElementAtOrDefault(1))
            .OfType<string>().ToHashSet(StringComparer.Ordinal);
        foreach (var section in FamilyModel.SectionNames)
            model.Coverage[section] = incomplete.Contains(section) ? CoverageState.Partial : CoverageState.Read;
        return model;
    }

    // ───────────────────────────── datums, refPlanes, refLines ─────────────────────────────

    private (Dictionary<string, FamilyModelDatum>, Dictionary<string, FamilyModelRefPlane>) Planes() {
        var datums = new Dictionary<string, FamilyModelDatum>(StringComparer.Ordinal);
        var planes = new Dictionary<string, FamilyModelRefPlane>(StringComparer.Ordinal);
        foreach (var level in this._levels) {
            this._planeName[level.Id] = level.Name;
            datums[level.Name] = new FamilyModelDatum { Normal = Axis.Z, IsLevel = true };
        }

        var unnamed = 0;
        foreach (var rp in this._refPlanes) {
            var definesOrigin = rp.get_Parameter(BuiltInParameter.DATUM_PLANE_DEFINES_ORIGIN)?.AsInteger() == 1;
            var name = rp.Name;
            if (!definesOrigin && (string.IsNullOrWhiteSpace(name) || name == "Reference Plane")) {
                name = $"plane-{++unnamed}";
                this._placeholderNames.Add(name);
                this.Add(UnmodeledReason.PlaneNotNamed, $"$.refPlanes.{name}", ("revitName", rp.Name ?? ""));
            }
            name = Unique(name, k => datums.ContainsKey(k) || planes.ContainsKey(k));
            this._planeName[rp.Id] = name;
            var axis = ToAxis(rp.Normal);
            if (axis == null) {
                this.Add(UnmodeledReason.PlaneNotAxisAligned, $"$.refPlanes.{name}", ("normal", Fmt(rp.Normal)));
                continue;
            }

            if (definesOrigin) {
                // RULING (kaitpw, 2026-09-06): a datum normal is unsigned. Revit's stored sign for a
                // template plane varies ('Center (Front/Back)' reads MinusY here), and a datum carries no
                // seed for the sign to drive, so the sign is folded away.
                datums[name] = new FamilyModelDatum { Normal = axis.Value.Unsigned() };
                continue;
            }

            planes[name] = new FamilyModelRefPlane {
                Normal = axis.Value,
                At = PortableLength.FromFeet(Math.Round(rp.GetPlane().Origin.DotProduct(rp.Normal), 9) + 0.0),
                IsReference = Strength(rp.get_Parameter(BuiltInParameter.ELEM_REFERENCE_NAME)?.AsInteger()),
                Subcategory = rp.Category?.Parent == null ? null : rp.Category.Name
            };
        }

        // A generated midway plane (FamilyRefs.Midway) is not authored truth: it reads back as the `midway:A|B` entry
        // that made it, and neither it nor the EQ dimension that holds it is emitted. A and B come from that dimension.
        foreach (var rp in this._refPlanes.Where(p => p.Name.StartsWith(ConnectorAt.PlanePrefix, StringComparison.Ordinal))) {
            var eq = this._dimensions.FirstOrDefault(dim => dim.NumberOfSegments == 2 && dim.AreSegmentsEqual &&
                dim.References.Cast<Reference>().Any(r => r.ElementId == rp.Id));
            var ends = eq?.References.Cast<Reference>().Where(r => r.ElementId != rp.Id).Select(this.NameOf).OfType<string>().ToList();
            if (ends is not { Count: 2 } || rp.Name != ConnectorAt.PlaneName(ends[0], ends[1])) continue;
            _ = planes.Remove(this._planeName[rp.Id]);
            this._planeName[rp.Id] = ConnectorAt.Midway(ends[0], ends[1]);
            _ = this._midwayDims.Add(eq!.Id);
        }

        return (datums, planes);
    }

    /// <summary>
    ///     RULING (kaitpw, 2026-09-06): a reference line keys as `line-&lt;n&gt;` in document order.
    ///     Revit gives a reference line no user name. `Element.Name` of a reference line is its line STYLE,
    ///     for example `Reference Lines`. Every reference line in a family therefore reads the same name,
    ///     and a name cannot be the key.
    ///     Capture numbers the reference lines in the order the document returns them, and writes `line-1`,
    ///     `line-2`, and so on. The author writes the same keys. Capture also records each reference line as
    ///     `unmodeled` with reason `PlaneNotNamed`, because the key is a position and not a name.
    ///     This naming scheme is a PLACEHOLDER. A positional key changes when the author adds a reference
    ///     line before an existing one, and the diff then reports every later reference line as changed.
    ///     Replace this scheme when Revit gives a reference line a stable user name, or when the reconciler
    ///     keys a reference line on its own structure.
    /// </summary>
    private Dictionary<string, FamilyModelRefLine> RefLines(ISet<string> known) {
        var result = new Dictionary<string, FamilyModelRefLine>(StringComparer.Ordinal);
        var n = 0;
        foreach (var line in this._refLines) {
            var name = $"line-{++n}";
            this._planeName[line.Id] = name;
            this._placeholderNames.Add(name);
            this.Add(UnmodeledReason.PlaneNotNamed, $"$.refLines.{name}", ("element", "ModelCurve"), ("style", line.Name ?? ""));
            var on = line.SketchPlane?.Name ?? string.Empty;
            var from = this._alignments
                .Where(a => a.Refs.Any(r => r.ElementId == line.Id && StableOf(r).EndsWith("/0", StringComparison.Ordinal)))
                .SelectMany(a => a.Refs.Where(r => r.ElementId != line.Id).Select(r => this.NameOf(r)))
                .OfType<string>().Distinct(StringComparer.Ordinal).ToList();
            var to = this._alignments
                .Where(a => a.Refs.Any(r => r.ElementId == line.Id && StableOf(r).EndsWith("/1", StringComparison.Ordinal)))
                .SelectMany(a => a.Refs.Where(r => r.ElementId != line.Id).Select(r => this.NameOf(r)))
                .OfType<string>().Distinct(StringComparer.Ordinal).ToList();
            var angular = this._dimensions
                .Where(x => x.DimensionShape == DimensionShape.Angular && x.References.Cast<Reference>().Any(r => r.ElementId == line.Id))
                .Select(x => (Label: SafeLabel(x), Other: x.References.Cast<Reference>().Where(r => r.ElementId != line.Id).Select(r => this.NameOf(r)).FirstOrDefault()))
                .FirstOrDefault(x => x.Label != null && x.Other != null);
            var lengthLabel = this._dimensions.Where(x => x.DimensionShape == DimensionShape.Linear &&
                    x.References.Size == 2 && x.References.Cast<Reference>().All(r => r.ElementId == line.Id))
                .Select(SafeLabel).FirstOrDefault(label => label is not null);
            result[name] = new FamilyModelRefLine {
                On = on,
                From = from,
                // An end pinned to two planes has no length of its own.
                To = to.Count == 2 ? to : null,
                Length = to.Count == 2 ? null : lengthLabel is null ? PortableLength.FromFeet(line.GeometryCurve.Length) : PortableLength.Parse($"param:{lengthLabel}"),
                AngleFrom = angular.Other,
                Angle = angular.Label == null ? null : PortableAngle.Parse($"param:{angular.Label}")
            };
            if (!known.Contains(on)) this.Add(UnmodeledReason.PlaneNotNamed, $"$.refLines.{name}.on", ("sketchPlane", on));
        }

        return result;
    }

    // ───────────────────────────── dimensions ─────────────────────────────

    private Dictionary<string, FamilyModelDim> Dimensions(ISet<string> known) {
        var result = new Dictionary<string, FamilyModelDim>(StringComparer.Ordinal);
        var keys = new HashSet<string>(StringComparer.Ordinal);
        var stubCurves = this.LineStubs(known).SelectMany(stub => stub.Sketch.GetAllElements()).ToHashSet();
        foreach (var dim in this._dimensions) {
            if ((dim.Category?.Name ?? "").Contains("Automatic Sketch", StringComparison.Ordinal) || this._midwayDims.Contains(dim.Id)) continue;
            var refs = dim.References.Cast<Reference>().ToList();
            var label = SafeLabel(dim);
            if (refs.Any(r => this._refLines.Any(line => line.Id == r.ElementId)) &&
                (dim.DimensionShape == DimensionShape.Angular || refs.Select(r => r.ElementId).Distinct().Count() == 1)) continue;
            // A dimension inside the stub sketched on a reference line (its EQ about the line, its height, labeled or
            // locked) is built with that line's connector (MakeConnectors), which owns it.
            if (refs.Any(r => stubCurves.Contains(r.ElementId)) && refs.All(r => stubCurves.Contains(r.ElementId) || this._refLines.Any(line => line.Id == r.ElementId))) continue;
            var eq = dim.NumberOfSegments > 1 && dim.AreSegmentsEqual;
            var locked = dim.NumberOfSegments <= 1 && Try(() => dim.IsLocked);
            if (label == null && !eq && !locked) continue; // annotation only; not authored truth

            var names = refs.Select(r => this.NameOf(r)).ToList();
            if (names.Any(x => x == null)) {
                // A labeled radial/diameter dimension on a sketch curve belongs to its form (forms[].profile).
                if (label != null && refs.All(r => this._d.GetElement(r.ElementId) is CurveElement curve && curve is not ModelCurve { IsReferenceLine: true })) continue;
                this.Add(UnmodeledReason.DimensionToFace, "$.dimensions",
                    ("label", label ?? ""), ("references", string.Join(" | ", refs.Select(r => this.Describe(r)))));
                continue;
            }

            var between = names.Select(x => x!).ToList();
            var slug = label != null ? Slug(label) : (eq ? "eq-" : "lock-") + string.Join("-", between.Select(Slug));
            var identity = (label ?? (eq ? "eq" : "lock")) + "|" + string.Join("|", between);
            if (!keys.Add(identity)) {
                this.Add(UnmodeledReason.IdentityNotUnique, $"$.dimensions.{slug}", ("identity", identity));
                continue;
            }

            slug = Unique(slug, result.ContainsKey);
            result[slug] = new FamilyModelDim {
                Between = between,
                Label = label,
                Equality = eq ? true : null,
                Locked = label == null && !eq && locked ? PortableLength.FromFeet(Math.Round(dim.Value ?? 0, 9)) : null,
                View = this.StockViewOf(dim.View, $"$.dimensions.{slug}.view")
            };
            this._elements.Add(result[slug], [dim.Id]);
        }

        return result;
    }

    private StockView? StockViewOf(View? view, string path) {
        if (view == null) return null;
        var stock = view.Name switch {
            "Ref. Level" => (StockView?)StockView.RefLevel,
            "Front" => StockView.Front, "Back" => StockView.Back, "Left" => StockView.Left, "Right" => StockView.Right,
            "Placement Side" => StockView.PlacementSide, "Backside" => StockView.Backside,
            _ => null
        };
        if (stock == null) this.Add(UnmodeledReason.ViewNotStock, path, ("view", view.Name));
        return stock;
    }

    // ───────────────────────────── forms ─────────────────────────────

    private Dictionary<string, FamilyModelForm> Forms(ISet<string> known) {
        var result = new Dictionary<string, FamilyModelForm>(StringComparer.Ordinal);
        var planeSets = new HashSet<string>(StringComparer.Ordinal);
        var lineStubs = this.LineStubs(known).Select(stub => stub.Id).ToHashSet();
        foreach (var form in Collect<GenericForm>().OrderBy(f => f.Id.Value())) {
            if (form is not Extrusion ext) {
                this.Add(UnmodeledReason.KindNotInVocabulary, "$.forms", ("class", form.GetType().Name), ("name", form.Name ?? ""));
                continue;
            }

            var sketchPlane = ext.Sketch?.SketchPlane?.Name ?? string.Empty;
            if (!known.Contains(sketchPlane)) {
                // The solid sketched on a reference line that carries a connector is that connector's stub (MakeConnectors);
                // the connector entry owns it, so it is no form and no gap.
                if (lineStubs.Contains(ext.Id)) continue;
                this.Add(sketchPlane == "Reference Lines" ? UnmodeledReason.FormSketchPlaneOnReferenceLine : UnmodeledReason.PlaneNotNamed,
                    "$.forms", ("name", ext.Name ?? ""), ("sketchPlane", sketchPlane));
                continue;
            }

            var curves = ext.Sketch!.GetAllElements().Select(this._d.GetElement).OfType<ModelCurve>().ToList();
            var loops = new List<FamilyModelLoop>();
            var lockedTo = new List<string>();
            var ok = true;
            var remaining = curves.ToList();
            foreach (CurveArray loop in ext.Sketch.Profile) {
                var native = new List<CurveElement>();
                foreach (Curve curve in loop) {
                    var mc = remaining.FirstOrDefault(c => FamilyRefs.SameCurve(c.GeometryCurve, curve));
                    if (mc is null) {
                        this.Add(UnmodeledReason.CurveNotLineOrCircle, "$.forms", ("reason", "No matching native sketch curve."));
                        ok = false;
                        break;
                    }
                    native.Add(mc);
                    remaining.Remove(mc);
                }
                if (!ok) break;

                var portable = this.SketchLoop(native, "$.forms");
                if (portable is null) {
                    ok = false;
                    break;
                }
                foreach (var item in portable) {
                    if (item.On is { } on) lockedTo.Add(on); else lockedTo.AddRange(item.Center!);
                }
                loops.Add(new FamilyModelLoop { Curves = portable });
            }

            if (!ok) continue;

            var support = ext.Sketch.SketchPlane.GetPlane();
            var start = this.CapPlane(ext, support, ext.StartOffset);
            var end = this.CapPlane(ext, support, ext.EndOffset);
            if (start is null || end is null) {
                this.Add(UnmodeledReason.PlaneNotNamed, "$.forms", ("sketchPlane", sketchPlane),
                    ("start", start ?? ext.StartOffset.ToString("R", CultureInfo.InvariantCulture)),
                    ("end", end ?? ext.EndOffset.ToString("R", CultureInfo.InvariantCulture)));
                continue;
            }

            var slug = this.FormSlug(ext, lockedTo, result.ContainsKey);
            var identity = string.Join("|", lockedTo.OrderBy(x => x, StringComparer.Ordinal)) + "|" + sketchPlane;
            if (!planeSets.Add(identity)) this.Add(UnmodeledReason.IdentityNotUnique, $"$.forms.{slug}", ("identity", identity));
            var visibility = ext.GetVisibility();
            this._formSlug[ext.Id] = slug;
            result[slug] = new FamilyModelForm {
                Kind = FormKind.Extrusion,
                Void = ext.IsSolid ? null : true,
                Subcategory = ext.Subcategory?.Name,
                Material = this.Material(ext),
                Visible = this.Assoc(ext.get_Parameter(BuiltInParameter.IS_VISIBLE_PARAM)),
                Visibility = new FamilyModelVisibilityViews {
                    PlanRcp = visibility.IsShownInPlanRCPCut, FrontBack = visibility.IsShownInFrontBack, LeftRight = visibility.IsShownInLeftRight,
                    OnlyWhenCut = visibility.IsShownOnlyWhenCut, Coarse = visibility.IsShownInCoarse, Medium = visibility.IsShownInMedium, Fine = visibility.IsShownInFine
                },
                SketchPlane = sketchPlane,
                Profile = loops,
                Start = start,
                End = end
            };
            this._elements.Add(result[slug], [ext.Id]);
        }

        return result;
    }

    private List<FamilyModelSketchCurve>? SketchLoop(IReadOnlyList<CurveElement> elements, string path) {
        if (elements.All(element => element.GeometryCurve is Arc)) {
            var circle = this.SketchCircle(elements, path);
            return circle is null ? null : [circle];
        }
        var curves = elements.Select(element => this.SketchCurve(element, path)).ToList();
        return curves.Any(curve => curve is null) ? null : curves.Select(curve => curve!).ToList();
    }

    private FamilyModelSketchCurve? SketchCircle(IReadOnlyList<CurveElement> elements, string path) {
        var arcs = elements.Select(element => element.GeometryCurve).OfType<Arc>().ToList();
        var ids = elements.Select(element => element.Id).ToHashSet();
        // The two planes the centre is LOCKED to name it; geometry only breaks the tie when the circle carries no locks,
        // because two planes that coincide on the current type would otherwise read back under the wrong name.
        var locks = this._alignments.Where(a => a.Refs.Any(r => ids.Contains(r.ElementId)))
            .SelectMany(a => a.Refs.Where(r => !ids.Contains(r.ElementId)).Select(this.NameOf)).OfType<string>().Distinct(StringComparer.Ordinal).ToList();
        if (arcs.Count == elements.Count && FamilyRefs.IsCompleteCircle(arcs) &&
            (locks.Count == 2 ? locks : this.CrossingPlanesThrough(arcs[0].Center, arcs[0].Normal)) is { } center) {
            var label = this._dimensions.Where(d => d.References.Cast<Reference>().Any(r => ids.Contains(r.ElementId)))
                .Select(SafeLabel).FirstOrDefault(name => name is not null);
            return new FamilyModelSketchCurve {
                Kind = CurveKind.Circle, Center = center,
                Diameter = label is not null ? PortableLength.Parse($"param:{label}") : PortableLength.FromFeet(arcs[0].Radius * 2)
            };
        }
        this.Add(UnmodeledReason.CurveNotLineOrCircle, path,
            ("elements", string.Join(",", elements.Select(element => element.Id))), ("curve", "Incomplete circle"));
        return null;
    }

    private FamilyModelSketchCurve? SketchCurve(CurveElement element, string path) {
        if (element.GeometryCurve is Line && this.LockPlane(element.Id) is { } on)
            return new FamilyModelSketchCurve { Kind = CurveKind.Line, On = on };
        if (element.GeometryCurve is Arc) return this.SketchCircle([element], path);
        this.Add(element.GeometryCurve is Line ? UnmodeledReason.SketchLineUnlocked : UnmodeledReason.CurveNotLineOrCircle,
            path, ("element", element.Id.ToString()), ("curve", element.GeometryCurve.GetType().Name));
        return null;
    }

    private Dictionary<string, FamilyModelDetail> Details() {
        var result = new Dictionary<string, FamilyModelDetail>(StringComparer.Ordinal);
        foreach (var instance in Collect<FamilyInstance>().Where(f => f.Symbol.Family.FamilyPlacementType == FamilyPlacementType.ViewBased)) {
            var view = this.StockViewOf(this._d.GetElement(instance.OwnerViewId) as View, "$.details.view");
            if (view is null) continue;
            var align = this.InstanceAlignments(instance, "$.details.align");
            if (align.Count == 0 && PointOf(instance) is { } location && !location.IsAlmostEqualTo(XYZ.Zero)) {
                this.Add(UnmodeledReason.HingePlaneNotConstructible, "$.details", ("family", instance.Symbol.Family.Name), ("position", Fmt(location)));
                continue;
            }
            var key = Unique(Slug(instance.Symbol.Family.Name), result.ContainsKey);
            result[key] = new FamilyModelDetail {
                View = view.Value, Family = instance.Symbol.Family.Name, Type = instance.Symbol.Name,
                Align = align.Count == 0 ? null : align,
                Visible = this.Assoc(instance.get_Parameter(BuiltInParameter.IS_VISIBLE_PARAM))
            };
            this._elements.Add(result[key], [instance.Id]);
        }
        var pending = Collect<CurveElement>().OfType<SymbolicCurve>().OrderBy(c => c.Id.Value()).ToList();
        while (pending.Count > 0) {
            var first = pending[0];
            pending.RemoveAt(0);
            var loop = new List<SymbolicCurve> { first };
            if (first.GeometryCurve is Line firstLine) {
                var start = firstLine.GetEndPoint(0);
                var end = firstLine.GetEndPoint(1);
                while (!end.IsAlmostEqualTo(start)) {
                    var next = pending.Where(c => c.GeometryCurve is Line line &&
                        (line.GetEndPoint(0).IsAlmostEqualTo(end) || line.GetEndPoint(1).IsAlmostEqualTo(end))).ToList();
                    if (next.Count != 1) break;
                    var curve = next[0];
                    pending.Remove(curve);
                    loop.Add(curve);
                    end = curve.GeometryCurve.GetEndPoint(curve.GeometryCurve.GetEndPoint(0).IsAlmostEqualTo(end) ? 1 : 0);
                }
                if (!end.IsAlmostEqualTo(start)) {
                    this.Add(UnmodeledReason.KindNotInVocabulary, "$.details", ("reason", "Symbolic lines do not form an unambiguous closed loop."));
                    continue;
                }
            } else if (first.GeometryCurve is Arc firstArc) {
                var parts = pending.Where(curve => curve.GeometryCurve is Arc arc && FamilyRefs.SameCircle(firstArc, arc)).ToList();
                loop.AddRange(parts);
                foreach (var part in parts) pending.Remove(part);
            }
            var curves = this.SketchLoop(loop, "$.details");
            if (curves is null) continue;
            var visibility = loop.Select(curve => this.Assoc(curve.get_Parameter(BuiltInParameter.IS_VISIBLE_PARAM))).Distinct().ToList();
            if (visibility.Count != 1) {
                this.Add(UnmodeledReason.KindNotInVocabulary, "$.details", ("reason", "One connected loop has different curve visibility bindings."));
                continue;
            }
            var view = this.StockViewOf(FamilyRefs.ViewFor(this._d, null, first.SketchPlane.GetPlane().Normal), "$.details.view");
            if (view is null) continue;
            var key = Unique("detail", result.ContainsKey);
            result[key] = new FamilyModelDetail {
                View = view.Value, Curves = [new FamilyModelLoop { Curves = curves }], Visible = visibility[0]
            };
            this._elements.Add(result[key], loop.Select(curve => curve.Id).ToArray());
        }
        return result;
    }

    private List<FamilyModelAlign> InstanceAlignments(FamilyInstance instance, string path) {
        var result = new List<FamilyModelAlign>();
        foreach (var (_, references) in this._alignments.Where(a => a.Refs.Any(r => r.ElementId == instance.Id))) {
            var to = references.Where(r => r.ElementId != instance.Id).Select(this.NameOf).FirstOrDefault(name => name is not null);
            var mine = references.First(r => r.ElementId == instance.Id);
            var name = this.NestedReferenceName(instance, mine);
            if (to is null || name is null) this.Add(UnmodeledReason.DimensionToFace, path, ("reference", StableOf(mine)), ("to", to ?? ""));
            else result.Add(new FamilyModelAlign { Instance = name, To = to });
        }
        return result;
    }

    private string? LockPlane(ElementId curveId) =>
        this._alignments.Where(a => a.Refs.Any(r => r.ElementId == curveId))
            .SelectMany(a => a.Refs.Where(r => r.ElementId != curveId).Select(r => this.NameOf(r)))
            .FirstOrDefault(n => n != null);

    private string? CapPlane(Extrusion extrusion, Plane support, double offset) {
        var aligned = this._alignments
            .Where(alignment => alignment.Refs.Any(reference => reference.ElementId == extrusion.Id &&
                Try(() => extrusion.GetGeometryObjectFromReference(reference)) is PlanarFace face &&
                Math.Abs(Math.Abs(face.FaceNormal.Normalize().DotProduct(support.Normal.Normalize())) - 1) < Tol &&
                Math.Abs((face.Origin - support.Origin).DotProduct(support.Normal.Normalize()) - offset) < FaceTol))
            .SelectMany(alignment => alignment.Refs.Where(reference => reference.ElementId != extrusion.Id).Select(this.NameOf))
            .OfType<string>().Distinct(StringComparer.Ordinal).ToList();
        if (aligned.Count == 1) return aligned[0];
        if (aligned.Count > 1) return null;

        var geometric = this.NamedPlanesThrough(support.Origin + support.Normal * offset,
            plane => Math.Abs(Math.Abs(plane.Normal.DotProduct(support.Normal)) - 1) < Tol);
        if (geometric.Count == 1) return geometric[0];
        // A cap at offset zero lies on its own sketch plane, and Revit measures the offset from that plane. When other
        // named planes coincide with it (the template's origin datum `Reference Plane` sits on `Ref. Level`), the
        // sketch plane is the one the cap follows, so it names the cap rather than making it ambiguous.
        var own = extrusion.Sketch?.SketchPlane?.Name;
        return own != null && geometric.Contains(own) ? own : null;
    }

    /// <summary>
    ///     A form's slug comes from the form, never from a plane name. The common prefix of author-named profile planes
    ///     (`neck (Left)`, `neck (Right)` -> `neck`) is the author's own word for the form and is kept unless it is itself a
    ///     plane name. Otherwise the slug is the form's subcategory, else its kind (`extrusion`, `void`), numbered from 1
    ///     in document order. Capture-invented placeholders (`plane-3`, `line-2`) are positions, not names, so their prefix
    ///     is never a slug: on 2026-10-06 that produced forms `plane` and `plane-1`, the second equal to a ref plane key.
    /// </summary>
    private string FormSlug(Extrusion ext, IReadOnlyList<string> lockedTo, Func<string, bool> formTaken) {
        bool Taken(string key) => formTaken(key) || this._planeName.ContainsValue(key);
        if (!lockedTo.Any(this._placeholderNames.Contains) && SlugFromPlanes(lockedTo) is { } named && !this._planeName.ContainsValue(named))
            return Unique(named, Taken);
        var stem = ext.Subcategory?.Name is { } sub && Slug(sub) is { Length: > 0 } subSlug ? subSlug : ext.IsSolid ? "extrusion" : "void";
        for (var i = 1; ; i++)
            if (!Taken($"{stem}-{i}")) return $"{stem}-{i}";
    }

    private string? Material(Extrusion ext) {
        var p = ext.get_Parameter(BuiltInParameter.MATERIAL_ID_PARAM);
        if (p == null) return null;
        var assoc = this.Assoc(p);
        if (assoc != null) return assoc;
        var id = p.AsElementId();
        return id == null || id == ElementId.InvalidElementId ? null : this._d.GetElement(id)?.Name;
    }

    private static string? SlugFromPlanes(IReadOnlyList<string> planes) {
        if (planes.Count == 0) return null;
        var prefix = planes[0];
        foreach (var p in planes.Skip(1)) {
            var i = 0;
            while (i < prefix.Length && i < p.Length && prefix[i] == p[i]) i++;
            prefix = prefix[..i];
        }

        var slug = Slug(prefix.TrimEnd(' ', '(', '-', '.', '_'));
        return slug.Length == 0 ? null : slug;
    }

    // ───────────────────────────── nested ─────────────────────────────

    private Dictionary<string, FamilyModelNested> Nested(ISet<string> known) {
        var result = new Dictionary<string, FamilyModelNested>(StringComparer.Ordinal);
        var arrays = Collect<LinearArray>().ToList();
        var seeds = arrays.SelectMany(a => a.GetOriginalMemberIds()).SelectMany(this.MemberInstances).Select(i => i.Id).ToHashSet();
        var seedDefinitions = new Dictionary<string, string>(StringComparer.Ordinal);
        var copies = arrays.SelectMany(a => a.GetCopiedMemberIds()).SelectMany(this.MemberInstances).Select(i => i.Id).ToHashSet();
        foreach (var fi in Collect<FamilyInstance>().Where(f => f.Symbol?.Family != null && f.Symbol.Family.FamilyPlacementType is not (FamilyPlacementType.ViewBased or FamilyPlacementType.CurveBasedDetail) && !copies.Contains(f.Id)).OrderBy(f => f.Id.Value())) {
            var family = fi.Symbol.Family.Name;
            var slug = Unique(Slug(family), result.ContainsKey);
            var host = this.HostOf(fi);
            if (host == null) {
                this.Add(UnmodeledReason.HingePlaneNotConstructible, $"$.nested.{slug}", ("family", family), ("type", fi.Symbol.Name),
                    ("host", fi.Host?.GetType().Name ?? "null"));
                continue;
            }

            var align = this.InstanceAlignments(fi, $"$.nested.{slug}.align");

            var associate = new Dictionary<string, string>(StringComparer.Ordinal);
            string? visible = null;
            foreach (var p in fi.Parameters.Cast<Parameter>().Concat(fi.Symbol.Parameters.Cast<Parameter>())) {
                var source = this.Assoc(p);
                if (source == null) continue;
                if ((p.Definition as InternalDefinition)?.BuiltInParameter == BuiltInParameter.IS_VISIBLE_PARAM) visible = source;
                else associate[p.Definition.Name] = source;
            }

            var spec = new FamilyModelNested {
                Family = family,
                Type = fi.Symbol.Name,
                Host = host,
                Align = align.Count == 0 ? null : align,
                Associate = associate.Count == 0 ? null : associate,
                Visible = visible
            };
            // Array seeds are reusable specifications; equal standalone placements remain distinct.
            var definition = Newtonsoft.Json.JsonConvert.SerializeObject(spec, FamilyModelJson.Settings);
            if (seeds.Contains(fi.Id) && seedDefinitions.TryGetValue(definition, out var existing)) {
                this._nestedSlug[fi.Id] = existing;
                this._elements[result[existing]] = this._elements[result[existing]].Append(fi.Id).ToArray();
                continue;
            }
            this._nestedSlug[fi.Id] = slug;
            result[slug] = spec;
            this._elements.Add(spec, [fi.Id]);
            if (seeds.Contains(fi.Id)) seedDefinitions[definition] = slug;
        }

        return result;
    }

    private string? HostOf(FamilyInstance fi) {
        if (fi.Host is ModelCurve line && this._planeName.TryGetValue(line.Id, out var lineName)) {
            if (fi.Location is not LocationPoint location) return null;
            if (location.Point.IsAlmostEqualTo(line.GeometryCurve.GetEndPoint(0))) return $"line:{lineName}.start";
            return location.Point.IsAlmostEqualTo(line.GeometryCurve.GetEndPoint(1)) ? $"line:{lineName}.end" : null;
        }
        if (fi.HostFace is { } face && this.NameOf(face) is { } faceName) return faceName;
        if (fi.Host != null && this._planeName.TryGetValue(fi.Host.Id, out var hostName)) return hostName;
        if (fi.LevelId != null && this._planeName.TryGetValue(fi.LevelId, out var level)) return level;
        var sketchPlane = fi.get_Parameter(BuiltInParameter.SKETCH_PLANE_PARAM);
        if (sketchPlane?.StorageType == StorageType.ElementId && this._planeName.TryGetValue(sketchPlane.AsElementId(), out var planeName))
            return planeName;
        var display = sketchPlane?.StorageType == StorageType.String ? sketchPlane.AsString() : null;
        // Native display text can be qualified (e.g. "Reference Plane: Name"); emit only a known plane name.
        var names = this._planeName.Values.Distinct(StringComparer.Ordinal)
            .Where(name => display == name || display?.EndsWith(": " + name, StringComparison.Ordinal) == true).ToArray();
        return names.Length == 1 ? names[0] : null;
    }

    /// <summary>
    ///     r2-revit claim 3: the host-side reference of a nested instance resolves to a
    ///     <see cref="FamilyInstanceReferenceType" /> with no `EditFamily`; the named strengths ARE the nested
    ///     plane's name. Only a Strong/Weak reference needs the nested document opened (read-only) to learn which
    ///     plane carries it.
    /// </summary>
    private string? NestedReferenceName(FamilyInstance fi, Reference mine) {
        var stable = StableOf(mine);
        foreach (FamilyInstanceReferenceType type in Enum.GetValues(typeof(FamilyInstanceReferenceType))) {
            if (type == FamilyInstanceReferenceType.NotAReference) continue;
            IList<Reference> refs;
            try { refs = fi.GetReferences(type); } catch { continue; }
            if (!refs.Any(r => StableOf(r) == stable)) continue;
            return type switch {
                FamilyInstanceReferenceType.CenterLeftRight => "Center (Left/Right)",
                FamilyInstanceReferenceType.CenterFrontBack => "Center (Front/Back)",
                FamilyInstanceReferenceType.CenterElevation => "Center (Elevation)",
                FamilyInstanceReferenceType.StrongReference or FamilyInstanceReferenceType.WeakReference =>
                    this.NestedPlaneNames(fi.Symbol.Family).FirstOrDefault(n => Try(() => StableOf(fi.GetReferenceByName(n)) == stable)) ?? type.ToString(),
                _ => type.ToString()
            };
        }

        return null;
    }

    private IReadOnlyList<string> NestedPlaneNames(Family family) {
        if (this._nestedPlaneNames.TryGetValue(family.Id, out var cached)) return cached;
        var editDiagnostics = new List<(bool IsError, string Message)>();
        try {
            cached = this._d.ReadFamilyCopy(family, nested =>
                new FilteredElementCollector(nested.Document).OfClass(typeof(ReferencePlane)).Cast<ReferencePlane>()
                    .Select(p => p.Name).Where(n => !string.IsNullOrWhiteSpace(n)).Distinct(StringComparer.Ordinal).ToList(),
                editDiagnostics);
        } catch (Exception ex) {
            if (editDiagnostics.Any(diagnostic => diagnostic.IsError))
                throw new InvalidOperationException(
                    $"Native errors prevented read-only capture of nested family '{family.Name}': " +
                    string.Join("; ", editDiagnostics.Where(diagnostic => diagnostic.IsError).Select(diagnostic => diagnostic.Message)), ex);
            this.Add(UnmodeledReason.HingePlaneNotConstructible, "$.nested", ("family", family.Name), ("editFamily", ex.Message));
            cached = [];
        } finally {
            foreach (var warning in editDiagnostics.Where(diagnostic => !diagnostic.IsError))
                this._issues.Add(new RevitDataIssue("FamilyEditWarning", RevitDataIssueSeverity.Warning,
                    $"EditFamily for nested family '{family.Name}': {warning.Message}", FamilyName: family.Name));
        }

        return this._nestedPlaneNames[family.Id] = cached;
    }

    // ───────────────────────────── arrays ─────────────────────────────

    private Dictionary<string, FamilyModelArray> Arrays() {
        var result = new Dictionary<string, FamilyModelArray>(StringComparer.Ordinal);
        foreach (var radial in Collect<RadialArray>())
            this.Add(UnmodeledReason.ArrayRadial, "$.arrays", ("label", radial.Label?.Definition.Name ?? ""));
        foreach (var array in Collect<LinearArray>().OrderBy(a => a.Id.Value())) {
            var label = array.Label?.Definition.Name;
            if (label == null) {
                this.Add(UnmodeledReason.KindNotInVocabulary, "$.arrays", ("reason", "array has no label"), ("id", array.Id.Value().ToString(CultureInfo.InvariantCulture)));
                continue;
            }

            var original = array.GetOriginalMemberIds().SelectMany(this.MemberInstances).ToList();
            if (original.Count != 1 || !this._nestedSlug.TryGetValue(original[0].Id, out var member)) {
                this.Add(UnmodeledReason.ArrayMemberNotNested, "$.arrays", ("label", label), ("originalMembers", original.Count.ToString(CultureInfo.InvariantCulture)));
                continue;
            }

            var origin = PointOf(original[0]);
            var copies = array.GetCopiedMemberIds().SelectMany(this.MemberInstances)
                .Select(i => (Instance: i, Delta: PointOf(i) - origin)).OrderByDescending(x => x.Delta.GetLength()).ToList();
            if (copies.Count == 0 || origin == null) {
                this.Add(UnmodeledReason.ArrayAnchorNotObservable, "$.arrays", ("label", label), ("copiedMembers", "0"));
                continue;
            }

            var far = copies[0];
            var axis = ToAxis(far.Delta);
            if (axis == null) {
                this.Add(UnmodeledReason.PlaneNotAxisAligned, "$.arrays", ("label", label), ("direction", Fmt(far.Delta)));
                continue;
            }

            var spacingPlane = this._alignments.Where(a => a.Refs.Any(r => r.ElementId == far.Instance.Id))
                .SelectMany(a => a.Refs.Where(r => r.ElementId != far.Instance.Id).Select(r => this.NameOf(r))).FirstOrDefault(n => n != null);
            var slug = Unique($"{member}-{(spacingPlane != null ? Slug(spacingPlane) : axis.Value.ToString().ToLowerInvariant())}", result.ContainsKey);
            if (spacingPlane == null)
                this.Add(UnmodeledReason.ArrayAnchorNotObservable, $"$.arrays.{slug}", ("label", label), ("reason", "no alignment on the far copied member; pitch is a measurement"));
            result[slug] = new FamilyModelArray {
                Member = member,
                Direction = axis.Value,
                Label = $"param:{label}",
                MoveTo = spacingPlane != null ? ArrayAnchor.Last : ArrayAnchor.Second,
                SpacingPlane = spacingPlane,
                Spacing = spacingPlane != null ? null : PortableLength.FromFeet(Math.Round(copies[^1].Delta.GetLength(), 9))
            };
            this._elements.Add(result[slug], [array.Id]);
        }

        return result;
    }

    private IEnumerable<FamilyInstance> MemberInstances(ElementId id) => this._d.GetElement(id) switch {
        Group g => g.GetMemberIds().Select(this._d.GetElement).OfType<FamilyInstance>(),
        FamilyInstance fi => [fi],
        _ => []
    };

    // ───────────────────────────── connectors ─────────────────────────────

    private Dictionary<string, FamilyModelConnector> Connectors(ISet<string> known, IReadOnlyDictionary<string, FamilyModelForm> forms) {
        var result = new Dictionary<string, FamilyModelConnector>(StringComparer.Ordinal);
        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var c in Collect<ConnectorElement>().OrderBy(x => x.Id.Value())) {
            var domain = c.Domain switch {
                Domain.DomainHvac => (ConnectorDomain?)ConnectorDomain.Duct,
                Domain.DomainPiping => ConnectorDomain.Pipe,
                Domain.DomainElectrical => ConnectorDomain.Electrical,
                _ => null
            };
            var system = SystemTypeOf(c.SystemClassification);
            if (domain == null || system == null) {
                this.Add(UnmodeledReason.KindNotInVocabulary, "$.connectors", ("domain", c.Domain.ToString()), ("systemClassification", c.SystemClassification.ToString()));
                continue;
            }

            var normal = c.CoordinateSystem.BasisZ.Normalize();
            // A connector hosted by a nested instance is unmodeled, whatever plane happens to be coplanar with it.
            var nestedHost = this.NestedHostOf(c);
            if (nestedHost != null) {
                this.Add(UnmodeledReason.ConnectorOnNestedFace, "$.connectors", ("domain", domain.ToString()!), ("systemType", system.ToString()!),
                    ("family", nestedHost.Symbol.Family.Name), ("instance", this._nestedSlug[nestedHost.Id]), ("origin", Fmt(c.Origin)));
                continue;
            }

            // Constraints name the planes before geometry does: two planes that coincide on the current type read back under
            // one name otherwise, and the connector never converges. The stub a duct or pipe connector is hosted on names
            // them through its own locks; a plane-hosted connector through its two centre locks and its host plane.
            // A connector on a reference line's end is named by that line before any plane that happens to pass through it.
            // ponytail: read from the line's dependents or from geometry (at the line's far end, facing along it); a
            // plane-hosted connector that coincides with a line end on the current type would read as line-hosted.
            var lineHost = this._refLines.Where(line => line.GeometryCurve is Line g &&
                    (line.GetDependentElements(new ElementClassFilter(typeof(ConnectorElement))).Contains(c.Id) ||
                     (g.GetEndPoint(1).DistanceTo(c.Origin) < Tol && g.Direction.DotProduct(normal) > 1 - Tol)))
                .Select(line => $"line:{this._planeName[line.Id]}.end").FirstOrDefault();
            var onPlanes = lineHost is not null ? [] : this.NamedPlanesThrough(c.Origin, p => Math.Abs(Math.Abs(p.Normal.DotProduct(normal)) - 1) < Tol);
            var stub = forms.Where(f => this._d.GetElement(this._elements[f.Value][0]).GetDependentElements(new ElementClassFilter(typeof(ConnectorElement))).Contains(c.Id))
                .Select(f => f.Value).FirstOrDefault();
            var on = lineHost ?? new[] { stub?.End, stub?.Start }.FirstOrDefault(name => name is not null && onPlanes.Contains(name))
                     ?? onPlanes.FirstOrDefault(name => this._refPlanes.Any(p => this._planeName[p.Id] == name && p.GetDependentElements(new ElementClassFilter(typeof(ConnectorElement))).Contains(c.Id)))
                     ?? onPlanes.FirstOrDefault();
            if (on == null) {
                this.Add(UnmodeledReason.ConnectorFaceNotOnPlane, "$.connectors", ("domain", domain.ToString()!), ("systemType", system.ToString()!),
                    ("origin", Fmt(c.Origin)), ("normal", Fmt(normal)));
                continue;
            }

            var locks = this._alignments.Where(a => a.Refs.Any(r => r.ElementId == c.Id))
                .SelectMany(a => a.Refs.Where(r => r.ElementId != c.Id).Select(this.NameOf)).OfType<string>().Distinct(StringComparer.Ordinal).ToList();
            var at = (lineHost is not null ? new List<string>() : null) ?? (locks.Count == 2 ? locks : null) ?? (stub is null ? null : this.StubCentre(stub))
                     ?? this.CrossingPlanesThrough(c.Origin, normal) ?? this.MidwayAt(c.Origin, normal);
            if (at == null) {
                this.Add(UnmodeledReason.ConnectorCenterNotOnPlanes, "$.connectors", this.CenterFacts(c, domain.Value, system.Value, on, normal));
                continue;
            }

            var slug = Unique($"{domain}-{system}".ToLowerInvariant(), result.ContainsKey);
            var identity = $"{domain}|{on}|{string.Join("|", at.OrderBy(x => x, StringComparer.Ordinal))}";
            if (!keys.Add(identity)) {
                this.Add(UnmodeledReason.IdentityNotUnique, $"$.connectors.{slug}", ("identity", identity));
                continue;
            }

            var sizeParams = new[] { BuiltInParameter.CONNECTOR_DIAMETER, BuiltInParameter.CONNECTOR_RADIUS, BuiltInParameter.CONNECTOR_WIDTH, BuiltInParameter.CONNECTOR_HEIGHT };
            var associate = c.Parameters.Cast<Parameter>()
                .Where(p => !sizeParams.Contains((p.Definition as InternalDefinition)?.BuiltInParameter ?? BuiltInParameter.INVALID))
                .Select(p => (Name: p.Definition.Name, Source: this.Assoc(p)))
                .Where(x => x.Source != null)
                .ToDictionary(x => x.Name, x => x.Source!, StringComparer.Ordinal);
            var isDuct = domain == ConnectorDomain.Duct;
            var isPipe = domain == ConnectorDomain.Pipe;
            var flowDirection = c.get_Parameter(isDuct ? BuiltInParameter.RBS_DUCT_FLOW_DIRECTION_PARAM : BuiltInParameter.RBS_PIPE_FLOW_DIRECTION_PARAM);
            var flowConfiguration = c.get_Parameter(isDuct ? BuiltInParameter.RBS_DUCT_FLOW_CONFIGURATION_PARAM : BuiltInParameter.RBS_PIPE_FLOW_CONFIGURATION_PARAM);
            var loss = c.get_Parameter(isDuct ? BuiltInParameter.RBS_DUCT_FITTING_LOSS_METHOD_PARAM : BuiltInParameter.RBS_PIPE_FITTING_LOSS_METHOD_PARAM);
            var round = c.Shape == ConnectorProfileType.Round;
            result[slug] = new FamilyModelConnector {
                Domain = domain.Value,
                SystemType = system.Value,
                On = on,
                At = at,
                Shape = domain == ConnectorDomain.Electrical ? null : c.Shape switch {
                    ConnectorProfileType.Round => ConnectorShape.Round,
                    ConnectorProfileType.Rectangular => ConnectorShape.Rectangular,
                    ConnectorProfileType.Oval => ConnectorShape.Oval,
                    _ => null
                },
                Diameter = round && (isDuct || isPipe) ? this.RoundSize(c, slug) : null,
                Width = !round && (isDuct || isPipe) ? this.LengthOf(c.get_Parameter(BuiltInParameter.CONNECTOR_WIDTH)) : null,
                Height = !round && (isDuct || isPipe) ? this.LengthOf(c.get_Parameter(BuiltInParameter.CONNECTOR_HEIGHT)) : null,
                FlowDirection = isDuct || isPipe ? EnumOf<FlowDirectionType, FlowDirection>(flowDirection) : null,
                FlowConfiguration = isDuct ? EnumOf<DuctFlowConfigurationType, FlowConfiguration>(flowConfiguration)
                    : isPipe ? EnumOf<PipeFlowConfigurationType, FlowConfiguration>(flowConfiguration) : null,
                LossMethod = isDuct ? EnumOf<DuctLossMethodType, LossMethod>(loss) : isPipe ? EnumOf<PipeLossMethodType, LossMethod>(loss) : null,
                Associate = associate.Count == 0 ? null : associate
            };
            // A line-hosted connector owns the stub sketched on its line, so deleting the entry deletes both.
            var lineStub = lineHost is null ? null : Collect<Extrusion>().FirstOrDefault(e => !this._formSlug.ContainsKey(e.Id) &&
                e.GetDependentElements(new ElementClassFilter(typeof(ConnectorElement))).Contains(c.Id));
            this._elements.Add(result[slug], lineStub is null ? [c.Id] : [c.Id, lineStub.Id]);
        }

        return result;
    }

    /// <summary>The solids sketched on a reference line that carry a connector: that connector's stub (MakeConnectors).</summary>
    private IEnumerable<Extrusion> LineStubs(ISet<string> known) => Collect<Extrusion>().Where(ext =>
        ext is { IsSolid: true, Sketch.SketchPlane: { } own } && !known.Contains(own.Name ?? string.Empty) &&
        this._refLines.Any(line => line.SketchPlane is { } host && Coplanar(host.GetPlane(), own.GetPlane())) &&
        ext.GetDependentElements(new ElementClassFilter(typeof(ConnectorElement))).Count > 0);

    private static bool Coplanar(Plane a, Plane b) =>
        Math.Abs(Math.Abs(a.Normal.DotProduct(b.Normal)) - 1) < Tol && Math.Abs(a.Normal.DotProduct(b.Origin - a.Origin)) < Tol;

    /// <summary>
    ///     The two planes a stub is centred on, read from its constraints: a circle's centre planes, or for a four-line
    ///     profile the middle plane of the EQ dimension across each pair of opposite sides. Null when it has neither.
    /// </summary>
    private List<string>? StubCentre(FamilyModelForm stub) {
        if (stub.Profile is not { Count: 1 }) return null;
        var curves = stub.Profile[0].Curves;
        if (curves is [{ Kind: CurveKind.Circle, Center: { Count: 2 } centre }]) return centre;
        if (curves.Count != 4 || curves.Any(curve => curve.On is null)) return null;
        var eq = this._dimensions.Where(dim => dim.NumberOfSegments == 2 && dim.AreSegmentsEqual)
            .Select(dim => dim.References.Cast<Reference>().Select(this.NameOf).ToList()).Where(names => names.All(name => name is not null)).ToList();
        var result = new[] { (curves[0].On!, curves[2].On!), (curves[1].On!, curves[3].On!) }
            .Select(side => eq.Where(names => names.Contains(side.Item1) && names.Contains(side.Item2))
                .Select(names => names.FirstOrDefault(name => name != side.Item1 && name != side.Item2)).FirstOrDefault(name => name is not null))
            .ToList();
        return result.All(name => name is not null) ? result.Select(name => name!).ToList() : null;
    }

    /// <summary>
    ///     What capture can say about a connector whose face lies on <paramref name="on" /> but whose centre no two named
    ///     planes cross. Revit centres a face-hosted connector on the face, typically midway between the face's bounding
    ///     planes. `at` lists the named planes that do cross the centre; `midway` the nearest pair of parallel named planes
    ///     the centre is equidistant from, per in-face direction no named plane crosses. Sizes keep their associations, so
    ///     an author who declares the centre planes loses nothing.
    /// </summary>
    private (string Key, string Value)[] CenterFacts(ConnectorElement c, ConnectorDomain domain, ConnectorSystemType system, string on, XYZ normal) {
        var facts = new List<(string Key, string Value)> { ("domain", domain.ToString()), ("systemType", system.ToString()), ("on", on), ("origin", Fmt(c.Origin)) };
        if (domain != ConnectorDomain.Electrical) facts.Add(("shape", c.Shape.ToString()));
        var at = this.NamedPlanesThrough(c.Origin, p => Math.Abs(p.Normal.DotProduct(normal)) < Tol);
        if (at.Count > 0) facts.Add(("at", string.Join("|", at)));
        var midway = this.InFaceDirections(c.Origin, normal).Select(direction => direction.Midway).OfType<string>().ToList();
        if (midway.Count > 0) facts.Add(("midway", string.Join(", ", midway)));
        if (domain is ConnectorDomain.Duct or ConnectorDomain.Pipe) {
            var sizes = c.Shape == ConnectorProfileType.Round
                ? new[] { ("diameter", BuiltInParameter.CONNECTOR_DIAMETER), ("radius", BuiltInParameter.CONNECTOR_RADIUS) }
                : new[] { ("width", BuiltInParameter.CONNECTOR_WIDTH), ("height", BuiltInParameter.CONNECTOR_HEIGHT) };
            foreach (var (key, bip) in sizes)
                if (this.Length(c.get_Parameter(bip)) is { } size) facts.Add((key, size));
        }
        return facts.ToArray();
    }

    /// <summary>
    ///     `at` for a face-centred connector: per in-face direction, the named plane through the centre (datums first, then
    ///     by name), else the nearest midway pair (<see cref="ConnectorAt" />). Null when a direction has neither.
    /// </summary>
    private List<string>? MidwayAt(XYZ point, XYZ axis) {
        var entries = this.InFaceDirections(point, axis).Select(direction => direction.Through ?? direction.Midway).ToList();
        return entries.Count == 2 && entries.All(entry => entry != null) ? entries.Select(entry => entry!).ToList() : null;
    }

    /// <summary>Per in-face axis direction: the named plane through <paramref name="point" />, else the nearest pair of parallel named planes it lies midway between.</summary>
    private List<(string? Through, string? Midway)> InFaceDirections(XYZ point, XYZ axis) {
        var planes = this.NamedPlanes().Where(p => Math.Abs(p.Normal.DotProduct(axis)) < Tol && ToAxis(p.Normal) != null).ToList();
        double Along(NamedPlane p, XYZ n) => (p.Origin - point).DotProduct(n);
        return planes.GroupBy(p => ToAxis(p.Normal)!.Value.Unsigned()).OrderBy(direction => direction.Key)
            .Select(direction => {
                var through = direction.Where(p => Math.Abs(Along(p, p.Normal)) < FaceTol)
                    .OrderByDescending(p => p.IsDatum).ThenBy(p => p.Name, StringComparer.Ordinal).Select(p => p.Name).FirstOrDefault();
                if (through != null) return (through, (string?)null);
                var n = direction.First().Normal;
                var midway = (from a in direction
                              from b in direction
                              let da = Along(a, n)
                              let db = Along(b, n)
                              where da < -FaceTol && db > FaceTol && Math.Abs(da + db) < FaceTol
                              orderby Math.Round(db, 6), a.Name, b.Name // coincident planes tie; the ordinal name breaks it
                              select ConnectorAt.Midway(a.Name, b.Name)).FirstOrDefault();
                return ((string?)null, midway);
            }).ToList();
    }

    private static ConnectorSystemType? SystemTypeOf(MEPSystemClassification classification) =>
        ConnectorRevitNames.FromRevitName<ConnectorSystemType>(classification.ToString());

    private static TOut? EnumOf<TIn, TOut>(Parameter? p) where TIn : struct, Enum where TOut : struct, Enum =>
        p == null || p.StorageType != StorageType.Integer ? null : ConnectorRevitNames.FromRevitName<TOut>(((TIn)(object)p.AsInteger()).ToString());

    private FamilyInstance? NestedHostOf(ConnectorElement connector) => this._nestedSlug.Keys
        .Select(id => this._d.GetElement(id))
        .OfType<FamilyInstance>()
        .FirstOrDefault(instance => instance.GetDependentElements(null).Contains(connector.Id));

    // ───────────────────────────── settings, lookup tables, room point, template ─────────────────────────────

    private FamilyModelSettings? Settings() {
        var family = this._d.OwnerFamily;
        var alwaysVertical = Bool(family, BuiltInParameter.FAMILY_ALWAYS_VERTICAL);
        var shared = Bool(family, BuiltInParameter.FAMILY_SHARED);
        var cutWithVoids = Bool(family, BuiltInParameter.FAMILY_ALLOW_CUT_WITH_VOIDS);
#if REVIT2026_OR_GREATER
        string? omniClass = null; // Revit 2026 replaced OMNICLASS_CODE with ClassificationEntries; a different shape, not read here.
#else
        var omniClass = family.get_Parameter(BuiltInParameter.OMNICLASS_CODE)?.AsString();
#endif
        var settings = new FamilyModelSettings {
            AlwaysVertical = alwaysVertical,
            Shared = shared == true ? true : null,
            CutWithVoidsWhenLoaded = cutWithVoids == true ? true : null,
            PartType = this.PartType(family),
            OmniClass = string.IsNullOrWhiteSpace(omniClass) ? null : omniClass
        };
        return settings.AlwaysVertical == null && settings.Shared == null && settings.CutWithVoidsWhenLoaded == null &&
               settings.PartType == null && settings.OmniClass == null
            ? null
            : settings;
    }

    private static bool? Bool(Element e, BuiltInParameter bip) {
        var p = e.get_Parameter(bip);
        return p == null || p.StorageType != StorageType.Integer ? null : p.AsInteger() != 0;
    }

    private FamilyPartType? PartType(Family family) {
        var p = family.get_Parameter(BuiltInParameter.FAMILY_CONTENT_PART_TYPE);
        if (p == null || p.StorageType != StorageType.Integer) return null;
        var value = p.AsInteger();
        if (Enum.IsDefined(typeof(PartType), value) && Enum.TryParse<FamilyPartType>(((PartType)value).ToString(), out var portable)) return portable;
        this.Add(UnmodeledReason.PartTypeNotPortable, "$.settings.partType", ("storedValue", value.ToString(CultureInfo.InvariantCulture)));
        return null;
    }

    private Dictionary<string, FamilyModelLookupTable> LookupTables(FamilySnapshot snapshot) {
        var tables = new Dictionary<string, FamilyModelLookupTable>(StringComparer.Ordinal);
        foreach (var table in snapshot.LookupTables?.Data ?? []) {
            var name = table.Schema?.Name?.Trim();
            if (string.IsNullOrWhiteSpace(name)) {
                this.Add(UnmodeledReason.LookupTableUnreadable, "$.lookupTables", ("rows", table.Rows.Count.ToString(CultureInfo.InvariantCulture)), ("reason", "no name"));
                continue;
            }

            try {
                tables[name!] = new FamilyModelLookupTable { Csv = LookupTableCsvCodec.Encode(table) };
            } catch (InvalidOperationException ex) {
                this.Add(UnmodeledReason.LookupTableUnreadable, $"$.lookupTables.{name}", ("reason", ex.Message));
            }
        }

        return tables;
    }

    private FamilyModelRoomCalculationPoint? RoomCalculationPoint(FamilyModelPlacement placement) {
        if (!this._d.OwnerFamily.ShowSpatialElementCalculationPoint) return null;
        var direction = placement == FamilyModelPlacement.OneLevelBasedHosted ? new XYZ(0, -1, 0) : XYZ.BasisZ;
        var single = Collect<SpatialElementCalculationPoint>().ToList();
        var fromTo = Collect<SpatialElementFromToCalculationPoints>().ToList();
        var onAxis = single.Count + fromTo.Count > 0 &&
                     single.All(p => Along(p.Position, direction)) &&
                     fromTo.All(p => Along(p.FromPosition, direction.Negate()) && Along(p.ToPosition, direction));
        if (!onAxis)
            this.Add(UnmodeledReason.RoomPointNotOnAxis, "$.roomCalculationPoint", ("placement", placement.ToString()),
                ("singlePoints", single.Count.ToString(CultureInfo.InvariantCulture)), ("fromToPoints", fromTo.Count.ToString(CultureInfo.InvariantCulture)));
        var offset = single.Select(p => p.Position.GetLength()).Concat(fromTo.Select(p => p.ToPosition.GetLength())).DefaultIfEmpty(PeRoomCalculationOffsetFeet).First();
        return new FamilyModelRoomCalculationPoint {
            Enabled = true,
            Offset = Math.Abs(offset - PeRoomCalculationOffsetFeet) < 1e-9 ? null : PortableLength.FromFeet(Math.Round(offset, 9))
        };
    }

    private static bool Along(XYZ position, XYZ direction) =>
        position.GetLength() > 1e-9 && position.Normalize().IsAlmostEqualTo(direction.Normalize(), Tol);

    private string InferTemplate(FamilyCategory category, FamilyModelPlacement placement) {
        // Revit keeps no .rft path in an .rfa; only proven category+placement conventions name a template.
        var generic = category is FamilyCategory.GenericModels or FamilyCategory.AirTerminals;
        var template = (placement, generic, category) switch {
            (FamilyModelPlacement.OneLevelBased, true, _) => "Generic Model",
            (FamilyModelPlacement.OneLevelBased, _, FamilyCategory.ElectricalEquipment) => "Electrical Equipment",
            (FamilyModelPlacement.ViewBased, _, FamilyCategory.DetailItems) => "Detail Item",
            (FamilyModelPlacement.ViewBased, _, FamilyCategory.GenericAnnotations) => "Generic Annotation",
            (FamilyModelPlacement.WorkPlaneBased, true, _) => "Generic Model face based",
            (FamilyModelPlacement.OneLevelBasedHosted, _, FamilyCategory.PlumbingFixtures) => "Plumbing Fixture wall based",
            (FamilyModelPlacement.OneLevelBasedHosted, _, FamilyCategory.GenericModels) => "Generic Model wall based",
            _ => null
        };
        if (template != null) return template;
        this.Add(UnmodeledReason.TemplateUnknown, "$.family.template", ("category", category.ToString()), ("placement", placement.ToString()));
        return "Unknown";
    }

    // ───────────────────────────── reference and plane helpers ─────────────────────────────

    private string? NameOf(Reference r) => this._planeName.TryGetValue(r.ElementId, out var n) ? n : null;

    private string Describe(Reference r) {
        var e = this._d.GetElement(r.ElementId);
        return $"{e?.GetType().Name}<{e?.Name}> {StableOf(r)}";
    }

    private string StableOf(Reference r) => Try(() => r.ConvertToStableRepresentation(this._d)) ?? string.Empty;

    /// <summary>
    ///     The family parameter driving <paramref name="p" />. A read that throws on an associable parameter is an unmodeled fact,
    ///     not a silent "no association": the caller would fall back to the current type's literal (F-J3-2 candidate).
    /// </summary>
    private string? Assoc(Parameter? p) {
        if (p == null) return null;
        try {
            var source = this._fm.GetAssociatedFamilyParameter(p);
            return source == null ? null : $"param:{source.Definition.Name}";
        } catch (Exception e) {
            if (Try(() => this._fm.CanElementParameterBeAssociated(p)))
                this.Add(UnmodeledReason.AssociationUnreadable, "$", ("element", p.Element?.Id.Value().ToString(CultureInfo.InvariantCulture) ?? "?"),
                    ("parameter", p.Definition?.Name ?? "?"), ("error", e.Message));
            return null;
        }
    }

    private string? Length(Parameter? p) => this.LengthOf(p)?.Text;

    /// <summary>
    ///     A round connector's diameter: its association, else its literal. A connector sized through its Radius slot (Radius = a type
    ///     parameter) has no diameter association, and its literal is the CURRENT type's size, so it changed with
    ///     <c>FamilyManager.CurrentType</c> and a value-only patch left connector residue (F-J3-2, project-a Mechanical Damper). The vocabulary
    ///     names diameter only, so the radius association is recorded as unmodeled rather than as a type-dependent literal.
    ///     Evidence: project-a joint hold 2 read (`Pe.Tools-crusade-journal/.artifacts/proof/domains/F-J3-2-project-a/`): both round connectors have
    ///     CONNECTOR_RADIUS associated to "Duct Radius", DIAMETER unassociated. No test fixture exists: Revit 2025 refuses to CREATE a radius
    ///     association through the API ("This parameter cannot be associated", hold #3), though UI-authored content has one. Proof is session.
    /// </summary>
    private PortableLength? RoundSize(ConnectorElement connector, string slug) {
        var diameter = connector.get_Parameter(BuiltInParameter.CONNECTOR_DIAMETER);
        if (this.Assoc(diameter) is { } driven) return PortableLength.Parse(driven);
        if (this.Assoc(connector.get_Parameter(BuiltInParameter.CONNECTOR_RADIUS)) is { } radius) {
            this.Add(UnmodeledReason.ConnectorSizeByRadius, $"$.connectors.{slug}.diameter", ("radius", radius));
            return null;
        }
        return this.LengthOf(diameter);
    }

    private PortableLength? LengthOf(Parameter? p) {
        if (p == null) return null;
        var assoc = this.Assoc(p);
        if (assoc != null) return PortableLength.Parse(assoc);
        return p.StorageType == StorageType.Double ? PortableLength.FromFeet(Math.Round(p.AsDouble(), 9)) : null;
    }

    private sealed record NamedPlane(string Name, XYZ Origin, XYZ Normal, bool IsDatum);

    private IEnumerable<NamedPlane> NamedPlanes() {
        foreach (var level in this._levels)
            yield return new NamedPlane(this._planeName[level.Id], new XYZ(0, 0, level.ProjectElevation), XYZ.BasisZ, true);
        foreach (var rp in this._refPlanes) {
            if (!this._planeName.TryGetValue(rp.Id, out var name)) continue;
            yield return new NamedPlane(name, rp.GetPlane().Origin, rp.Normal.Normalize(),
                rp.get_Parameter(BuiltInParameter.DATUM_PLANE_DEFINES_ORIGIN)?.AsInteger() == 1);
        }
    }

    /// <summary>Named planes containing <paramref name="point" />, datums first then by name, filtered by <paramref name="where" />.</summary>
    private List<string> NamedPlanesThrough(XYZ point, Func<NamedPlane, bool> where) =>
        this.NamedPlanes().Where(p => Math.Abs((point - p.Origin).DotProduct(p.Normal)) < FaceTol && where(p))
            .OrderByDescending(p => p.IsDatum).ThenBy(p => p.Name, StringComparer.Ordinal).Select(p => p.Name).ToList();

    /// <summary>Two named planes through <paramref name="point" />, both containing <paramref name="axis" />, with crossing normals.</summary>
    private List<string>? CrossingPlanesThrough(XYZ point, XYZ axis) {
        var candidates = this.NamedPlanes().Where(p => Math.Abs(p.Normal.DotProduct(axis)) < Tol && Math.Abs((point - p.Origin).DotProduct(p.Normal)) < FaceTol)
            .OrderByDescending(p => p.IsDatum).ThenBy(p => p.Name, StringComparer.Ordinal).ToList();
        foreach (var a in candidates) {
            var b = candidates.FirstOrDefault(x => Math.Abs(Math.Abs(x.Normal.DotProduct(a.Normal)) - 1) > Tol);
            if (b != null) return [a.Name, b.Name];
        }

        return null;
    }

    private static XYZ? PointOf(FamilyInstance fi) => (fi.Location as LocationPoint)?.Point;

    private static string? SafeLabel(Dimension dim) => Try(() => dim.FamilyLabel)?.Definition.Name;

    private static RefStrength? Strength(int? value) => value switch {
        0 => RefStrength.Left, 1 => RefStrength.CenterLeftRight, 2 => RefStrength.Right, 3 => RefStrength.Front,
        4 => RefStrength.CenterFrontBack, 5 => RefStrength.Back, 6 => RefStrength.Bottom, 7 => RefStrength.CenterElevation,
        8 => RefStrength.Top, 12 => RefStrength.NotAReference, 13 => RefStrength.StrongReference, 14 => RefStrength.WeakReference,
        _ => null
    };

    private static Axis? ToAxis(XYZ v) {
        if (v.GetLength() < Tol) return null;
        var n = v.Normalize();
        if (Math.Abs(Math.Abs(n.X) - 1) < Tol) return n.X > 0 ? Axis.PlusX : Axis.MinusX;
        if (Math.Abs(Math.Abs(n.Y) - 1) < Tol) return n.Y > 0 ? Axis.PlusY : Axis.MinusY;
        if (Math.Abs(Math.Abs(n.Z) - 1) < Tol) return n.Z > 0 ? Axis.PlusZ : Axis.MinusZ;
        return null;
    }

    private IEnumerable<T> Collect<T>() where T : Element => new FilteredElementCollector(this._d).OfClass(typeof(T)).Cast<T>();

    private void Add(UnmodeledReason reason, string path, params (string Key, string Value)[] facts) =>
        this._un.Add(FamilyModelParameterProjection.Fact(reason, path, facts));

    private static string Unique(string slug, Func<string, bool> taken) {
        if (!taken(slug)) return slug;
        for (var i = 2; ; i++)
            if (!taken($"{slug}-{i}")) return $"{slug}-{i}";
    }

    private static string Slug(string value) =>
        string.Join("-", new string(value.Trim().Select(ch => char.IsLetterOrDigit(ch) ? char.ToLowerInvariant(ch) : '-').ToArray())
            .Split(['-'], StringSplitOptions.RemoveEmptyEntries));

    private static string Fmt(XYZ p) => FormattableString.Invariant($"({p.X:0.####},{p.Y:0.####},{p.Z:0.####})");

    private static T? Try<T>(Func<T> f) {
        try { return f(); } catch { return default; }
    }
}
