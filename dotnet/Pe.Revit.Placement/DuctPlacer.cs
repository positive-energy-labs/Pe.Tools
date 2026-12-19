using Pe.Shared.Product;
using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Space;
using Pe.Revit.DocumentData.AgentContext;

namespace Pe.Revit.Placement;

/// <summary>
/// Opinionated collision-aware duct-placement facade over the mep-place toolkit.
/// Declare an intent (JSON), Solve() to route + draft draggable placeholder ducts with a
/// route-grammar report, Commit() to convert them into real connected ducts + fittings.
/// The escape hatch is Verbs() for interactive nudging when intent JSON is the wrong tool.
///
/// All report-returning methods return the full text (nothing is written to a console).
/// The draft is the members its solve record names (DraftIdentity); no file and no Comments tag
/// carries solve or ownership authority. Solve, Commit and SolveAndCommitIfClean each own one undo unit, so a
/// failure leaves the exact prior draft whether the script catches it or not.
/// The constructor level is AUTHORITATIVE — a mismatching intent.level warns and is ignored.
/// </summary>
public sealed class DuctPlacer
{
    readonly Document _doc;
    readonly Level _level;
    readonly ElementId _planViewId;   // may be null if none resolvable
    readonly ElementId _isoViewId;    // may be null if none resolvable
    readonly string _imageDir;

    /// <param name="doc">Active Revit document.</param>
    /// <param name="level">Level name or ElementId string (authoritative).</param>
    /// <param name="planViewId">Floor plan view id; auto-resolved from the level when null.</param>
    /// <param name="isoViewId">3D/iso view id; auto-resolved when null.</param>
    /// <param name="imageDir">Default folder for exported images. Defaults to
    /// <c>&lt;product state&gt;\placement\&lt;sanitized doc title&gt;\img</c> (created on export; the one runtime root,
    /// so PE_TOOLS_PRODUCT_HOME moves it).</param>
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

    // ---------- Scout: read-only recon (terminals + connectors, equipment, existing duct band) ----------
    public string Scout()
    {
        var sb = new StringBuilder();
        void W(string s) => sb.AppendLine(s);

        var lvl = _level;
        // ProjectElevation is the internal-origin frame that element geometry lives in.
        // Level.Elevation is offset by the Project Base Point (0 on Snowdon, 348ft on projectA),
        // so banding off it silently finds zero geometry on any project with a survey offset.
        double z0 = lvl.ProjectElevation, z1 = lvl.ProjectElevation + 13.0;
        W($"{lvl.Name} elev={z0:F2} band=[{z0:F2},{z1:F2})");

        // --- Air terminals in the band, with their HVAC connector ---
        var terms = new FilteredElementCollector(_doc)
            .OfCategory(BuiltInCategory.OST_DuctTerminal).WhereElementIsNotElementType()
            .Cast<FamilyInstance>()
            .Select(fi => (fi, bb: fi.get_BoundingBox(null)))
            .Where(x => x.bb != null && x.bb.Min.Z >= z0 - 0.5 && x.bb.Min.Z < z1)
            .ToList();
        int free = 0;
        W($"TERMINALS {terms.Count}");
        // Full lines only where they carry decisions: unconnected terminals are the routable ones.
        // Connected terminals collapse into per-family groups past 30 — ids stay (the solver looks up
        // connectors by id), geometry noise goes.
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

        // --- Mechanical equipment in band ---
        var eq = new FilteredElementCollector(_doc)
            .OfCategory(BuiltInCategory.OST_MechanicalEquipment).WhereElementIsNotElementType()
            .Cast<FamilyInstance>()
            .Select(fi => (fi, bb: fi.get_BoundingBox(null)))
            .Where(x => x.bb != null && x.bb.Min.Z >= z0 - 2 && x.bb.Min.Z < z1)
            .ToList();
        W($"EQUIPMENT {eq.Count}");
        foreach (var (fi, bb) in eq)
        {
            // free duct connectors matter for routing TO equipment: their z is where the run must end,
            // not the bbox and not the trunk band.
            var freeConns = (fi.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>() ?? Enumerable.Empty<Connector>())
                .Where(c => (c.ConnectorType == ConnectorType.End || c.ConnectorType == ConnectorType.Curve)
                            && c.Domain == Domain.DomainHvac && !c.IsConnected)
                .Select(c => $"({c.Origin.X:F1},{c.Origin.Y:F1},z={c.Origin.Z:F2})").ToList();
            W($"E {fi.Id.Value()} {fi.Symbol.FamilyName}:{fi.Name} bb=({bb.Min.X:F1},{bb.Min.Y:F1},{bb.Min.Z:F1})..({bb.Max.X:F1},{bb.Max.Y:F1},{bb.Max.Z:F1})"
              + (freeConns.Count > 0 ? $" freeDuctConn: {string.Join(" ", freeConns)}" : ""));
        }

        // --- Existing ducts in band: count, XY extent, centerline z stats ---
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

        // --- Terminal XY extent (region hint) ---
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

    // ---------- Solve: decode intent STRING once -> route -> draft placeholders -> report + diff ----------
    // Old-draft deletion, routing, drafting and the identity write share one owned unit: a refused
    // solve, caught or escaped, leaves the previous draft intact.
    public string Solve(string intentJson) => SolveDraft(PlacementIntent.Decode(intentJson)).Report;

    /// <summary>
    ///     Single-owner structured execution entrypoint for Placement Solve, Manual/Automatic Convert, and Keep, over a
    ///     plan whose intent <see cref="PreflightBuild" /> decoded once. Enforces live pre-mutation target recheck,
    ///     Settled Decision #1 rollback/keep invariants, FE #3 lookalike preservation, and FE #4 terminal loop-back
    ///     classification over the exact DraftUnit/DraftIdentity/Clearance pipeline.
    /// </summary>
    public PlacementBuildOutcome ExecuteBuild(PlacementBuildPlan plan) =>
        PlacementBuildExecutor.Execute(this, _doc, _level, plan);

    /// <summary>
    ///     Read-only pre-mutation check run before opening an outer Revit transaction: decodes the intent once
    ///     (<paramref name="plan" />), then read-only document, request shape, live target recheck and expected
    ///     generation. Returns a typed <see cref="PlacementBuildState.Refused" /> outcome (and no plan) on failure, or
    ///     null when preflight passes.
    /// </summary>
    public static PlacementBuildOutcome? PreflightBuild(Document doc, PlacementBuildRequest request, out PlacementBuildPlan? plan) =>
        PlacementBuildExecutor.Preflight(doc, request, out plan);

    /// <summary>The current draft's identity (generation and content digest) as it stands, or null without one. A
    /// rehearsal of "convert the current draft" records it; a build citing that rehearsal is pinned to it.</summary>
    public static PlacementDraftIdentity? CurrentDraft(Document doc) => DraftIdentity.Identity(doc);

    /// <summary>
    ///     Captures pre-transaction duct, fitting, placeholder, draft, and terminal state so an outer transaction owner
    ///     can measure exact post-rollback draft retention, residue, and live surviving generation from the document.
    /// </summary>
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
        Say(Cleared(DraftIdentity.Replace(_doc)));   // refuses, deleting nothing, over a converted increment someone edited

        var solved = Engine.Solve(_doc, it, Say);       // throws with named-blocker refusal on trunk fail
        var made = Draft.Materialize(_doc, solved, Say);   // only CLEAR routes are drafted
        Report.EndpointGaps(_doc, solved, Say);         // declared-element endpoints must be physically reached
        foreach (var line in TK.Diff(prev, solved)) Say(line);
        Say(Report.Verdict(solved, false));
        solved.Report = reportLines;
        DraftIdentity.Record(_doc, solved, made);
        return solved;
    }

    // ---------- Commit: convert the marked placeholder draft -> real connected ducts + fittings ----------
    // Converts inside its own unit and verifies every joint from connectors; any refusal or exception
    // rolls the unit back to the exact draft and propagates as PlacementRefusedException.
    public string Commit() => DraftUnit.Run(_doc, "Placement commit", () => ConvertDraftDetailed().Report);

    private string ConvertDraft() => ConvertDraftDetailed().Report;

    internal (SolveDto Solve, List<Element> Owned, string Report) ConvertDraftDetailed()
    {
        var sb = new StringBuilder();
        void W(string s) => sb.AppendLine(s);

        var (s, placeholders) = DraftIdentity.Require(_doc, _level);
        // The exact placeholder content this conversion consumes, read before anything changes (Keep's lineage pin).
        var from = DraftIdentity.Identity(_doc)?.Digest
            ?? throw new PlacementRefusedException("stale draft: the draft's content could not be read before conversion.", failureKind: PlacementFailureKind.StaleDraft);
        W($"COMMIT '{s.IntentName}' (solved {s.SolvedAt}, source={s.Source}): {s.Paths.Count} paths");

        var live = Draft.Live(placeholders);   // the dragged draft as it stands, never the solved points
        var (log, mine) = Draft.CommitConvert(_doc, s, placeholders);
        foreach (var line in log) W(line);

        // Recheck inside this unit, against the obstacle world read after conversion: the live draft centrelines read
        // just before conversion, each to its terminal's connector, and every converted fitting's real bounds. Only
        // this conversion's own members (re-ided by conversion, Trap 8) are self; each branch's mating terminal is an
        // obstacle met only by that branch's final approach. Joints are proven from connectors in CommitConvert.
        W("");
        W("POST-COMMIT CHECK (Space: live draft centrelines to each terminal connector and every converted fitting's bounds against the post-conversion model; this conversion's members are self):");
        var space = Clearance.For(_doc, s, live.Values);
        var self = Clearance.Self(_doc, mine);
        var checks = space.Check(s, live, self);
        Report.Apply(checks, W);
        var open = s.Paths.Where(p => p.Verdict != "CLEAR").Select(p => $"{p.Key} {p.Verdict}").ToList();
        var routeTerminals = Clearance.RouteTerminals(_doc, s);
        var fittingRefusals = space.CheckFittings(mine, self, routeTerminals);   // after Check: it covers what Check verified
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
        // What Keep re-verifies before it releases ownership: the joints just proven, each member's converted
        // geometry, and the live centrelines this check cleared (KeepProof).
        s.Converted = KeepProof.Converted(_doc, mine, live, from);
        DraftIdentity.Record(_doc, s, mine);   // the converted increment keeps its record and owned members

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

    // ---------- Keep: graduate the committed increment out of the draft record ----------
    // After a Commit you intend to keep, call this before the next Solve: the next Solve's clear step
    // deletes the recorded members of the current increment, including committed real ducts and fittings.
    // Its own unit: a refusal (nothing converted, a tag that cannot change) leaves every tag as it was.
    public string Keep() => DraftUnit.Run(_doc, "Placement keep", () => KeepConvertedDetailed().Report);

    // Only a converted increment graduates: a placeholder draft retagged PEA-TK-DONE would be neither a draft
    // (Solve and Cleanup never remove it) nor a real duct. Callers own the unit.
    private string KeepConverted() => KeepConvertedDetailed().Report;

    internal (IReadOnlyList<Element> Kept, PlacementKeepProof Proof, string Report) KeepConvertedDetailed()
    {
        var (kept, proof) = DraftIdentity.KeepMembers(_doc);
        var report = $"KEEP: verified {proof.Members} members, {proof.Joints} joints and {proof.ClearanceChecks} clearance checks against the current model; " +
                     $"retagged {TK.DoneMarker} and released from the draft — safe from future Solve()/Cleanup(); the next solve treats them as existing ducts.";
        return (kept, proof, report);
    }

    // ---------- Cleanup: delete the recorded draft members (+ genuine copies of them) and their emptied systems ----------
    // Never anything outside the draft record and its member stamps, whatever its Comments tag says.
    public int Cleanup() => DraftUnit.Run(_doc, "Placement cleanup", () =>
    {
        // remember systems our curves belong to, then delete
        var sysIds = DraftIdentity.Members(_doc).OfType<MEPCurve>().Select(m => m.MEPSystem?.Id).OfType<ElementId>().Distinct().ToList();
        var (owned, copies) = DraftIdentity.Clear(_doc);
        _doc.Regenerate();

        // Revit may already have removed a system emptied by the delete.
        foreach (var sid in sysIds)
            if (_doc.GetElement(sid) is MechanicalSystem { Elements.IsEmpty: true })
                _doc.Delete(sid);
        _doc.Regenerate();

        // Exactly the ids Clear deleted must be gone; nothing else is counted, whatever its tag.
        int remaining = owned.Concat(copies).Count(id => _doc.GetElement(id) != null);
        if (remaining > 0)
            throw new PlacementRefusedException($"Cleanup left {remaining} draft members — investigate before continuing.");
        return owned.Count + copies.Count;
    });

    static string Cleared((IReadOnlyList<ElementId> Owned, IReadOnlyList<ElementId> Copies) cleared) =>
        $"CLEAR: {cleared.Owned.Count} recorded members of the prior draft removed" +
        (cleared.Copies.Count > 0 ? $", plus {cleared.Copies.Count} copied draft placeholders" : "") +
        " (each solve re-materializes from scratch; nothing outside the draft record is touched)";

    // ---------- solve + commit in one call (the thin-first-commit fast path) ----------
    // Solves the intent (its own unit); when the draft is fully clean it converts and keeps the
    // increment in a second owned unit. Any conversion failure rolls that unit back and reports
    // NOT COMMITTED with the draft retained: zero fittings, no Keep. Refused solves throw like Solve().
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

    // ---------- evidence exports ----------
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

    // ---------- fluent escape hatch ----------
    /// <summary>Open a fluent verbs session (StartAt/Toward/RiseTo/BranchTo/Preview/Commit).
    /// Same marker/report/commit pipeline as Solve(); DuctPlacer.Commit() converts its draft identically.</summary>
    public VerbRoute Verbs(string name = "verbs", string system = "Supply Air",
        string trunkType = "Rectangular Duct: Mitered Elbows / Taps", string branchType = "Round Duct: Taps",
        string size = "12x8", double elevationFt = 9.0, double clearanceIn = 2.0)
    {
        var sys = TK.ResolveSystem(_doc, system);
        var tt = TK.ResolveDuctType(_doc, trunkType);
        var bt = TK.ResolveDuctType(_doc, branchType);
        return new VerbRoute(_doc, _level, sys, tt, bt, name, size, elevationFt, clearanceIn);
    }

    // ---------- helpers ----------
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
