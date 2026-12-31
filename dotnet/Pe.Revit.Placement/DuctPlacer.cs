using Pe.Revit.Extensions.ProjDocument;
using Pe.Shared.Product;
using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Space;
using Pe.Revit.DocumentData.AgentContext;

namespace Pe.Revit.Placement;

public sealed class DuctPlacer
{
    readonly Document _doc;
    readonly Level _level;
    readonly ElementId _planViewId;
    readonly ElementId _isoViewId;
    readonly string _imageDir;

    public DuctPlacer(Document doc, string level, long? planViewId = null, long? isoViewId = null, string? imageDir = null)
    {
        _doc = doc ?? throw new ArgumentNullException(nameof(doc));
        if (string.IsNullOrWhiteSpace(level)) throw new ArgumentException("level is required (name or ElementId string).", nameof(level));
        _level = TK.ResolveLevel(doc, level);

        _planViewId = planViewId is { } pv ? pv.ToElementId() : ResolvePlanView(doc, _level);
        _isoViewId = isoViewId is { } iv ? iv.ToElementId() : ResolveIsoView(doc);

        if (string.IsNullOrWhiteSpace(imageDir))
        {
            var title = Sanitize(doc.Title);
            imageDir = Path.Combine(
                ProductRuntimeLayout.Current.State.ResolveModuleStatePath("placement"),
                string.IsNullOrEmpty(title) ? "untitled" : title, "img");
        }
        _imageDir = imageDir!;
    }

    public string Scout()
    {
        var sb = new StringBuilder();
        void W(string s) => sb.AppendLine(s);

        var lvl = _level;
        double z0 = lvl.ProjectElevation, z1 = lvl.ProjectElevation + 13.0;
        W($"{lvl.Name} elev={z0:F2} band=[{z0:F2},{z1:F2})");

        var terms = new FilteredElementCollector(_doc)
            .OfCategory(BuiltInCategory.OST_DuctTerminal).WhereElementIsNotElementType()
            .Cast<FamilyInstance>()
            .Select(fi => (fi, bb: fi.get_BoundingBox(null)))
            .Where(x => x.bb != null && x.bb.Min.Z >= z0 - 0.5 && x.bb.Min.Z < z1)
            .ToList();
        int free = 0;
        W($"TERMINALS {terms.Count}");
        var withConn = terms.Select(x => (x.fi, c: Draft.TerminalConnector(x.fi))).ToList();
        string Line(FamilyInstance fi, Connector c)
        {
            if (c == null) return $"T {fi.Id.Value()} {fi.Symbol.FamilyName}:{fi.Name} [none]";
            string size = c.Shape == ConnectorProfileType.Round
                ? $"D{c.Radius * 24:F0}in"
                : $"{c.Width * 12:F0}x{c.Height * 12:F0}in";
            return $"T {fi.Id.Value()} {fi.Symbol.FamilyName}:{fi.Name} [{c.DuctSystemType}|{c.Shape}|{size}|o=({c.Origin.X:F1},{c.Origin.Y:F1},{c.Origin.Z:F2})|dZ={c.CoordinateSystem.BasisZ.Z:F1}|conn={c.IsConnected}]";
        }
        foreach (var (fi, c) in withConn.Where(x => x.c == null || !x.c.IsConnected))
        {
            if (c != null) free++;
            W(Line(fi, c));
        }
        var connected = withConn.Where(x => x.c != null && x.c.IsConnected).ToList();
        if (connected.Count <= 30)
            foreach (var (fi, c) in connected) W(Line(fi, c));
        else
            foreach (var g in connected.GroupBy(x => $"{x.fi.Symbol.FamilyName}:{x.fi.Name}"))
            {
                var ids = g.Select(x => x.fi.Id.Value()).ToList();
                W($"Tgrp {g.Key} conn=True n={ids.Count} ids={string.Join(",", ids.Take(40))}{(ids.Count > 40 ? ",..." : "")}");
            }
        W($"TERMINALS unconnected: {free} (occupied terminals get near-connect stubs, by design)");

        var eq = new FilteredElementCollector(_doc)
            .OfCategory(BuiltInCategory.OST_MechanicalEquipment).WhereElementIsNotElementType()
            .Cast<FamilyInstance>()
            .Select(fi => (fi, bb: fi.get_BoundingBox(null)))
            .Where(x => x.bb != null && x.bb.Min.Z >= z0 - 2 && x.bb.Min.Z < z1)
            .ToList();
        W($"EQUIPMENT {eq.Count}");
        foreach (var (fi, bb) in eq)
        {
            var freeConns = (fi.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>() ?? Enumerable.Empty<Connector>())
                .Where(c => (c.ConnectorType == ConnectorType.End || c.ConnectorType == ConnectorType.Curve)
                            && c.Domain == Domain.DomainHvac && !c.IsConnected)
                .Select(c => $"({c.Origin.X:F1},{c.Origin.Y:F1},z={c.Origin.Z:F2})").ToList();
            W($"E {fi.Id.Value()} {fi.Symbol.FamilyName}:{fi.Name} bb=({bb.Min.X:F1},{bb.Min.Y:F1},{bb.Min.Z:F1})..({bb.Max.X:F1},{bb.Max.Y:F1},{bb.Max.Z:F1})"
              + (freeConns.Count > 0 ? $" freeDuctConn: {string.Join(" ", freeConns)}" : ""));
        }

        var ducts = new FilteredElementCollector(_doc)
            .OfCategory(BuiltInCategory.OST_DuctCurves).WhereElementIsNotElementType()
            .Select(d => (d, bb: d.get_BoundingBox(null)))
            .Where(x => x.bb != null && x.bb.Max.Z > z0 && x.bb.Min.Z < z1)
            .ToList();
        double minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
        var zs = new List<double>();
        foreach (var (d, bb) in ducts)
        {
            minX = Math.Min(minX, bb.Min.X); minY = Math.Min(minY, bb.Min.Y);
            maxX = Math.Max(maxX, bb.Max.X); maxY = Math.Max(maxY, bb.Max.Y);
            if (d is MEPCurve mc && mc.Location is LocationCurve lc && lc.Curve is Line ln && Math.Abs(ln.Direction.Z) < 0.1)
                zs.Add(ln.GetEndPoint(0).Z);
        }
        zs.Sort();
        W($"DUCTS in band: {ducts.Count} extentXY=({minX:F0},{minY:F0})..({maxX:F0},{maxY:F0})");
        if (zs.Count > 0)
            W($"DUCT centerline z: min={zs[0]:F2} med={zs[zs.Count / 2]:F2} max={zs[^1]:F2} (rel level: {zs[zs.Count / 2] - z0:F2})");

        if (terms.Count > 0)
        {
            double tMinX = terms.Min(t => t.bb.Min.X), tMinY = terms.Min(t => t.bb.Min.Y);
            double tMaxX = terms.Max(t => t.bb.Max.X), tMaxY = terms.Max(t => t.bb.Max.Y);
            W($"TERMINAL extentXY=({tMinX:F0},{tMinY:F0})..({tMaxX:F0},{tMaxY:F0})");
        }

        if (_planViewId != null)
        {
            var png = RevitViewImageExporter.ExportPng(_doc, _planViewId, _imageDir, $"scout_{Sanitize(_level.Name)}");
            W($"PNG {png}");
        }
        else W("PNG skipped: no floor plan view resolved for this level (pass planViewId to enable).");
        W("NEXT: write your intent JSON and Solve() it; every route is checked by Space against all elements and loaded links.");
        return sb.ToString();
    }

    public string Solve(string intentJson) => SolveDraft(PlacementIntent.Decode(intentJson)).Report;

    public PlacementBuildOutcome ExecuteBuild(PlacementBuildPlan plan) =>
        PlacementBuildExecutor.Execute(this, _doc, _level, plan);

    public static PlacementBuildOutcome? PreflightBuild(Document doc, PlacementBuildRequest request, out PlacementBuildPlan? plan) =>
        PlacementBuildExecutor.Preflight(doc, request, out plan);

    public PlacementInspection InspectDraft() {
        var (_, placeholders) = DraftIdentity.Require(_doc, _level);
        var identity = DraftIdentity.Identity(_doc) ?? throw new PlacementRefusedException("No placeholder draft remains.");
        return new(_doc.DocumentKeyId(), identity.Generation, identity.Digest,
            placeholders.OrderBy(p => p.UniqueId, StringComparer.Ordinal).Select(p => new DraftMember(p.UniqueId, KeepProof.Geometry(p))).ToList());
    }

    public static PlacementDraftIdentity? CurrentDraft(Document doc) => DraftIdentity.Identity(doc);

    public static Func<(bool DraftRetained, int ResidueCount, string? LiveGeneration)> CapturePostRollbackCheck(
        Document doc,
        PlacementBuildPlan plan)
    {
        var snapshot = PlacementBuildExecutor.CaptureResidueSnapshot(doc, plan);
        return () => PlacementBuildExecutor.MeasurePostRollback(doc, snapshot);
    }

    internal (SolveDto Solve, string Report) SolveDraft(PlacementIntentSpec spec)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var sb = new StringBuilder();
        var R = new List<string>();
        Action<string> Say = s => { sb.AppendLine(s); R.Add(s); };

        var it = TK.ParseIntent(_doc, spec, _level);
        foreach (var w in it.Warnings) Say("WARN " + w);

        var dto = DraftUnit.Run(_doc, "Placement solve", () => SolveDraftCore(it, Say, R));
        Say($"SOLVED in {sw.ElapsedMilliseconds} ms. Draft = placeholder ducts (draggable). Next: ExportPlan() to see it, refine the intent + re-solve, or Commit().");
        return (dto, sb.ToString());
    }

    internal SolveDto SolveDraftCore(Intent it, Action<string> Say, List<string> reportLines)
    {
        var prev = DraftIdentity.Read(_doc);
        Say(Cleared(DraftIdentity.Replace(_doc)));

        var solved = Engine.Solve(_doc, it, Say);
        var made = Draft.Materialize(_doc, solved, Say);
        Report.EndpointGaps(_doc, solved, Say);
        foreach (var line in TK.Diff(prev, solved)) Say(line);
        Say(Report.Verdict(solved, false));
        solved.Report = reportLines;
        DraftIdentity.Record(_doc, solved, made);
        return solved;
    }

    public string Commit() => DraftUnit.Run(_doc, "Placement commit", () => ConvertDraftDetailed().Report);

    private string ConvertDraft() => ConvertDraftDetailed().Report;

    internal (SolveDto Solve, List<Element> Owned, string Report) ConvertDraftDetailed()
    {
        var sb = new StringBuilder();
        void W(string s) => sb.AppendLine(s);

        var (s, placeholders) = DraftIdentity.Require(_doc, _level);
        var from = DraftIdentity.Identity(_doc)?.Digest
            ?? throw new PlacementRefusedException("stale draft: the draft's content could not be read before conversion.", failureKind: PlacementFailureKind.StaleDraft);
        W($"COMMIT '{s.IntentName}' (solved {s.SolvedAt}, source={s.Source}): {s.Paths.Count} paths");

        var live = Draft.Live(placeholders);
        var (log, mine) = Draft.CommitConvert(_doc, s, placeholders);
        foreach (var line in log) W(line);

        W("");
        W("POST-COMMIT CHECK (Space: live draft centrelines to each terminal connector and every converted fitting's bounds against the post-conversion model; this conversion's members are self):");
        var space = Clearance.For(_doc, s, live.Values);
        var self = Clearance.Self(_doc, mine);
        var checks = space.Check(s, live, self);
        Report.Apply(checks, W);
        var open = s.Paths.Where(p => p.Verdict != "CLEAR").Select(p => $"{p.Key} {p.Verdict}").ToList();
        var routeTerminals = Clearance.RouteTerminals(_doc, s);
        var fittingRefusals = space.CheckFittings(mine, self, routeTerminals);
        open.AddRange(fittingRefusals.Select(f => f.Message));
        if (open.Count > 0)
        {
            var (failureKind, blocker) = ClassifyPostCommitFailure(checks, fittingRefusals);
            throw new PlacementRefusedException(
                $"COMMIT REFUSED ({string.Join("; ", open)}): conversion rolled back. Draft retained.\n{sb}",
                failureKind: failureKind,
                blocker: blocker);
        }
        Report.EndpointGaps(_doc, s, W);
        W(Report.Verdict(s, true));
        s.Converted = KeepProof.Converted(_doc, mine, live, from);
        DraftIdentity.Record(_doc, s, mine);

        var byCat = mine.GroupBy(e => e.Category?.Name ?? "?").Select(g => $"{g.Key} {g.Count()}");
        W($"PLACED: {mine.Count} elements [{string.Join(", ", byCat)}]");
        W($"IDS: {string.Join(",", mine.Take(40).Select(e => e.Id.Value()))}{(mine.Count > 40 ? ",..." : "")}");
        W("COMMITTED. Export evidence via ExportPlan()/ExportIso(). To refine: edit the intent, re-run Solve() (replaces this), re-commit. Done with this increment? Call Keep() BEFORE the next Solve — Solve replaces this increment's recorded members until Keep() releases them.");
        return (s, mine, sb.ToString());
    }

    private static (PlacementFailureKind Kind, string? Blocker) ClassifyPostCommitFailure(
        IReadOnlyList<Checked> checks,
        IReadOnlyList<FittingRefusal> fittings)
    {
        var terminalCheck = checks.FirstOrDefault(c => c.Verdict != RouteVerdict.Clear && c.IsTerminalLoop);
        if (terminalCheck != null)
            return (PlacementFailureKind.TerminalLoop, terminalCheck.Blocker ?? terminalCheck.Reason);

        var terminalFitting = fittings.FirstOrDefault(f => f.IsTerminalLoop);
        if (terminalFitting != null)
            return (PlacementFailureKind.TerminalLoop, terminalFitting.Blocker ?? terminalFitting.Message);

        var blockedCheck = checks.FirstOrDefault(c => c.Verdict == RouteVerdict.Blocked);
        if (blockedCheck != null)
            return (PlacementFailureKind.Collision, blockedCheck.Blocker);

        var blockedFitting = fittings.FirstOrDefault(f => f.Verdict == RouteVerdict.Blocked);
        if (blockedFitting != null)
            return (PlacementFailureKind.Collision, blockedFitting.Blocker);

        var unknownCheck = checks.FirstOrDefault(c => c.Verdict != RouteVerdict.Clear);
        if (unknownCheck != null)
            return (PlacementFailureKind.UnresolvedCheck, unknownCheck.Blocker);

        return (PlacementFailureKind.UnresolvedCheck, fittings.FirstOrDefault()?.Blocker);
    }

    public string Keep() => DraftUnit.Run(_doc, "Placement keep", () => KeepConvertedDetailed().Report);

    private string KeepConverted() => KeepConvertedDetailed().Report;

    internal (IReadOnlyList<Element> Kept, PlacementKeepProof Proof, string Report) KeepConvertedDetailed()
    {
        var (kept, proof) = DraftIdentity.KeepMembers(_doc);
        var report = $"KEEP: verified {proof.Members} members, {proof.Joints} joints and {proof.ClearanceChecks} clearance checks against the current model; " +
                     $"retagged {TK.DoneMarker} and released from the draft — safe from future Solve()/Cleanup(); the next solve treats them as existing ducts.";
        return (kept, proof, report);
    }

    public int Cleanup() => DraftUnit.Run(_doc, "Placement cleanup", () =>
    {
        var sysIds = DraftIdentity.Members(_doc).OfType<MEPCurve>().Select(m => m.MEPSystem?.Id).OfType<ElementId>().Distinct().ToList();
        var (owned, copies) = DraftIdentity.Clear(_doc);
        _doc.Regenerate();

        foreach (var sid in sysIds)
            if (_doc.GetElement(sid) is MechanicalSystem { Elements.IsEmpty: true })
                _doc.Delete(sid);
        _doc.Regenerate();

        int remaining = owned.Concat(copies).Count(id => _doc.GetElement(id) != null);
        if (remaining > 0)
            throw new PlacementRefusedException($"Cleanup left {remaining} draft members — investigate before continuing.");
        return owned.Count + copies.Count;
    });

    static string Cleared((IReadOnlyList<ElementId> Owned, IReadOnlyList<ElementId> Copies) cleared) =>
        $"CLEAR: {cleared.Owned.Count} recorded members of the prior draft removed" +
        (cleared.Copies.Count > 0 ? $", plus {cleared.Copies.Count} copied draft placeholders" : "") +
        " (each solve re-materializes from scratch; nothing outside the draft record is touched)";

    public string SolveAndCommitIfClean(string intentJson)
    {
        var (dto, report) = SolveDraft(PlacementIntent.Decode(intentJson));
        var sb = new StringBuilder(report);
        if (dto.Incomplete != null)
        {
            sb.AppendLine($"NOT COMMITTED: {dto.Incomplete} Draft retained.");
            return sb.ToString();
        }
        try
        {
            sb.Append(DraftUnit.Run(_doc, "Placement commit and keep", () => ConvertDraft() + KeepConverted() + Environment.NewLine));
        }
        catch (Exception failure)
        {
            return sb.AppendLine($"NOT COMMITTED: {failure.GetType().FullName}: {failure.Message} Draft retained.").ToString();
        }
        try { sb.AppendLine("PLAN " + ExportPlan()); } catch (Exception ex) { sb.AppendLine("PLAN export skipped: " + ex.Message); }
        return sb.ToString();
    }

    public string ExportPlan(string outDir = null, string baseName = "placement")
    {
        if (_planViewId == null)
            throw new InvalidOperationException("no floor plan view resolved for this level — pass planViewId to the constructor.");
        return RevitViewImageExporter.ExportPng(_doc, _planViewId, outDir ?? _imageDir, baseName, 3500);
    }

    public string ExportIso(string outDir = null, string baseName = "placement")
    {
        if (_isoViewId == null)
            throw new InvalidOperationException("no 3D/iso view resolved — pass isoViewId to the constructor.");
        return RevitViewImageExporter.ExportPng(_doc, _isoViewId, outDir ?? _imageDir, baseName, 3000);
    }

    public VerbRoute Verbs(string size, double elevationFt, string name = "verbs", string system = "Supply Air",
        string trunkType = "Rectangular Duct: Mitered Elbows / Taps", string branchType = "Round Duct: Taps",
        double clearanceIn = 2.0)
    {
        var sys = TK.ResolveSystem(_doc, system);
        var tt = TK.ResolveDuctType(_doc, trunkType);
        var bt = TK.ResolveDuctType(_doc, branchType);
        return new VerbRoute(_doc, _level, sys, tt, bt, name, size, elevationFt, clearanceIn);
    }

    static ElementId ResolvePlanView(Document doc, Level level)
    {
        var v = new FilteredElementCollector(doc).OfClass(typeof(ViewPlan)).Cast<ViewPlan>()
            .Where(p => !p.IsTemplate && p.ViewType == ViewType.FloorPlan)
            .FirstOrDefault(p => p.GenLevel != null && p.GenLevel.Id.Value() == level.Id.Value());
        return v?.Id;
    }

    static ElementId ResolveIsoView(Document doc)
    {
        var v = new FilteredElementCollector(doc).OfClass(typeof(View3D)).Cast<View3D>()
            .FirstOrDefault(x => !x.IsTemplate);
        return v?.Id;
    }

    static string Sanitize(string s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        foreach (var ch in Path.GetInvalidFileNameChars()) s = s.Replace(ch, '_');
        return s.Trim();
    }
}
