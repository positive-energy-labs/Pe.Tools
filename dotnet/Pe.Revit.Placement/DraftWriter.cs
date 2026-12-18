using Pe.Shared.RevitData.Placement;

namespace Pe.Revit.Placement;

// Draft: placeholders are THE draft medium (mep-sketch's insight) — visible, user-draggable,
// disposable. Commit converts whatever marked placeholders are in the model via
// ConvertDuctPlaceholders (elbows/taps come from the conversion), then places takeoff fittings
// against the trunk and connects the solve's target connectors. Every step is fail-fast: the
// caller's DraftUnit rolls a partial conversion back, so nothing here logs a failure and moves on.
internal static class Draft
{
    public const double Setback = 0.15; // ft left short of an occupied terminal connector (1.8 in)

    // ---------- DRAFT: placeholder ducts per path piece, Marks "<key>#<n>" keep chains ordered ----------
    // Returns exactly the placeholders it made: the members DraftIdentity.Record binds.
    public static List<Duct> Materialize(Document doc, SolveDto s, Action<string> say)
    {
        var made = new List<Duct>();
        foreach (var p in s.Paths)
        {
            int idx = 0;
            XYZ? skippedFrom = null;
            var typeId = p.DuctTypeId.ToElementId();
            var sysId = s.SystemTypeId.ToElementId();
            var lvlId = s.LevelId.ToElementId();
            void Place(XYZ a, XYZ b, string what)
            {
                if (a.DistanceTo(b) < 0.05)
                {
                    skippedFrom ??= a;
                    if (skippedFrom.DistanceTo(b) > 0.05)
                        s.Incomplete = $"Short pieces break continuity at {p.Key} {what}. Adjust the route and re-solve.";
                    return;
                }
                skippedFrom = null;
                try
                {
                    var d = Duct.CreatePlaceholder(doc, sysId, typeId, lvlId, a, b);
                    SetSize(d, p); TK.Tag(d, $"{p.Key}#{idx++}"); made.Add(d);
                }
                catch (Exception ex) { throw new PlacementRefusedException($"draft {what} failed ({p.Key}): {Short(ex)}", ex); }
            }
            if (p.Points3 != null && p.Points3.Count > 1)
                for (int k = 1; k < p.Points3.Count; k++)
                    Place(new XYZ(p.Points3[k - 1][0], p.Points3[k - 1][1], p.Points3[k - 1][2]),
                          new XYZ(p.Points3[k][0], p.Points3[k][1], p.Points3[k][2]), $"seg#{k}");
            else
                for (int k = 1; k < p.Points.Count; k++)
                    Place(new XYZ(p.Points[k - 1][0], p.Points[k - 1][1], p.ZFt),
                          new XYZ(p.Points[k][0], p.Points[k][1], p.ZFt), $"leg#{k}");
            if (p.Riser != null && Math.Abs(p.Riser.Z1 - p.Riser.Z0) > 0.05)
                Place(new XYZ(p.Riser.X, p.Riser.Y, p.Riser.Z0), new XYZ(p.Riser.X, p.Riser.Y, p.Riser.Z1), "riser");
            if (p.Stub != null)
                Place(new XYZ(p.Stub.From[0], p.Stub.From[1], p.Stub.From[2]),
                      new XYZ(p.Stub.To[0], p.Stub.To[1], p.Stub.To[2]), "stub");
            if (idx == 0) s.Incomplete = $"No placeable segment in {p.Key}. Adjust the route and re-solve.";
        }
        doc.Regenerate();
        // Exactly the placeholders made here, each still in the model as a tagged placeholder. Other placeholders,
        // whatever their tag, are not this draft's and are not counted.
        if (made.Count == 0 || made.Select(d => d.Id).Distinct().Count() != made.Count
            || made.Any(d => doc.GetElement(d.Id) is not Duct { IsPlaceholder: true } live
                || live.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString() != TK.Marker))
            throw new PlacementRefusedException("Draft creation did not produce the expected tagged placeholders.");
        say($"DRAFT: {made.Count} placeholder ducts placed (marker {TK.Marker}). They are draggable — commit converts what is in the model.");
        return made;
    }

    // ---------- the live draft: each chain's exact centreline, read from the recorded placeholders ----------
    public static Dictionary<string, double[][]> Live(IEnumerable<Duct> placeholders) => Chains(placeholders).ToDictionary(c => c.Key,
        c => new[] { Xyz(c.Value[0].a) }.Concat(c.Value.Select(x => Xyz(x.b))).ToArray());

    // The whole drafted chain of a staged or solved path, in Materialize's piece order.
    public static double[][] Polyline(PathDto p)
    {
        var points = p.Points3 is { Count: > 1 } ? p.Points3.ToList() : p.Points.Select(q => new[] { q[0], q[1], p.ZFt }).ToList();
        if (p.Riser != null && Math.Abs(p.Riser.Z1 - p.Riser.Z0) > 0.05)
            points.AddRange(new[] { new[] { p.Riser.X, p.Riser.Y, p.Riser.Z0 }, new[] { p.Riser.X, p.Riser.Y, p.Riser.Z1 } });
        if (p.Stub != null) points.AddRange(new[] { p.Stub.From, p.Stub.To });
        return points.Where((q, i) => i == 0 || Math.Abs(q[0] - points[i - 1][0]) + Math.Abs(q[1] - points[i - 1][1]) + Math.Abs(q[2] - points[i - 1][2]) > 1e-9).ToArray();
    }

    static double[] Xyz(XYZ p) => new[] { p.X, p.Y, p.Z };

    static Dictionary<string, List<(int idx, Duct ph, XYZ a, XYZ b)>> Chains(IEnumerable<Duct> placeholders)
    {
        var chains = new Dictionary<string, List<(int idx, Duct ph, XYZ a, XYZ b)>>();
        foreach (var ph in placeholders)
        {
            if (ph.Location is not LocationCurve lc || lc.Curve is not Line ln)
                throw new PlacementRefusedException($"Cannot read the live line of placeholder {ph.Id.Value()}.");
            var mark = ph.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString() ?? "";
            var hash = mark.IndexOf('#');
            string key = hash > 0 ? mark.Substring(0, hash) : mark;
            int idx = hash > 0 && int.TryParse(mark.Substring(hash + 1), out var i) ? i : 0;
            if (!chains.TryGetValue(key, out var list)) chains[key] = list = new List<(int, Duct, XYZ, XYZ)>();
            list.Add((idx, ph, ln.GetEndPoint(0), ln.GetEndPoint(1)));
        }
        foreach (var k in chains.Keys.ToList()) chains[k] = chains[k].OrderBy(x => x.idx).ToList();
        return chains;
    }

    // ---------- COMMIT: the recorded placeholders -> connected real ducts + fittings ----------
    // Returns the log and every element this conversion owns: the converted ducts, every fitting conversion emitted
    // and every takeoff placed here. Only these are the route's own; an unrecorded tagged duct is never touched.
    public static (List<string> Log, List<Element> Owned) CommitConvert(Document doc, SolveDto s, IReadOnlyList<Duct> phs)
    {
        var log = new List<string>();

        // Solve owns replacement; DraftIdentity already refused a converted, copied or changed draft.
        // chains from the CURRENT model state (hand-dragged placeholders are honored)
        if (phs.Count == 0)
            throw new PlacementRefusedException("no placeholder draft in the model — call Solve() (or run a verbs session) first", failureKind: PlacementFailureKind.StaleDraft);
        RefuseForeignTerminals(doc, s);
        var chains = Chains(phs);
        log.Add($"COMMIT: {phs.Count} placeholders in {chains.Count} chains [{string.Join(", ", chains.Keys)}]");

        // elbow-connect consecutive pieces (ConvertDuctPlaceholders then emits the elbow fittings)
        int elbowOk = 0;
        foreach (var pair in chains)
        {
            var key = pair.Key;
            var chain = pair.Value;
            for (int i = 0; i + 1 < chain.Count; i++)
            {
                double gap = chain[i].b.DistanceTo(chain[i + 1].a);
                if (gap > 0.05)
                    throw new PlacementRefusedException($"corner gap {key}#{i}->{i + 1}: {gap:F2} ft. Drag back or re-solve.", failureKind: PlacementFailureKind.JointFailure);
                if (!MechanicalUtils.ConnectDuctPlaceholdersAtElbow(doc, chain[i].ph.Id, chain[i + 1].ph.Id))
                    throw new PlacementRefusedException($"elbow-connect {key}#{i}->{i + 1} failed.", failureKind: PlacementFailureKind.JointFailure);
                elbowOk++;
            }
        }
        doc.Regenerate();
        log.Add($"JOINTS: {elbowOk}/{phs.Count - chains.Count} placeholder elbows connected");

        // convert to real ducts + fittings
        var phIds = phs.Select(d => d.Id).ToList();
        var outIds = MechanicalUtils.ConvertDuctPlaceholders(doc, phIds);
        doc.Regenerate();
        var owned = new List<Element>();
        foreach (var id in outIds)
        {
            var e = doc.GetElement(id);
            if (e == null) continue;
            TK.Tag(e);   // conversion re-ids everything; re-stamp (mep-sketch finding)
            owned.Add(e);
        }
        doc.Regenerate();
        int ducts = owned.Count(e => e is Duct { IsPlaceholder: false }), fits = owned.Count - ducts;
        if (ducts == 0 || owned.Any(e => e is Duct { IsPlaceholder: true }) || phIds.Any(id => doc.GetElement(id) != null))
            throw new PlacementRefusedException("Revit did not replace the draft with converted ducts.", failureKind: PlacementFailureKind.JointFailure);
        var own = owned.Select(e => e.Id).ToHashSet();
        IEnumerable<Duct> Mine() => owned.OfType<Duct>();
        log.Add($"CONVERT: in={phIds.Count} out={outIds.Count} (ducts={ducts} fittings={fits})");

        // takeoffs: when the branch chain start sits exactly ON a trunk leg centerline,
        // ConvertDuctPlaceholders emits the tap fitting itself (proven live). Whether it did is read from the
        // connectors (a physical chain from the branch end to a trunk duct), never from fitting positions;
        // NewTakeoffFitting is the fallback for gapped/hand-dragged junction geometry.
        var trunk = TrunkDucts(Mine(), s, chains);
        var reals = Mine()
            .Select(d => (d, ln: (d.Location as LocationCurve)?.Curve as Line))
            .Where(x => x.ln != null)
            .Select(x => (x.d, a: x.ln.GetEndPoint(0), b: x.ln.GetEndPoint(1)))
            .ToList();
        int takeoffs = 0, converted = 0, branchCount = 0;
        foreach (var p in s.Paths.Where(p => p.Kind == "branch"))
        {
            branchCount++;
            if (!chains.TryGetValue(p.Key, out var branch))
                throw new PlacementRefusedException($"takeoff {p.Key}: the branch has no drafted members.", failureKind: PlacementFailureKind.JointFailure);
            var start = branch[0].a;   // the live (possibly dragged) branch start, not the solved point
            if (ChainToTrunk(Mine(), own, branch[^1].b, trunk) is { } tap) { converted++; log.Add($"  takeoff {p.Key}: tap emitted by conversion (fitting {tap.Id.Value()})"); continue; }
            var host = reals.FirstOrDefault(r => DistToSeg(start, r.a, r.b) < 0.1
                && Math.Abs(r.a.Z - r.b.Z) < 0.05
                && !(r.a.DistanceTo(start) < 0.15 || r.b.DistanceTo(start) < 0.15));
            var mine = reals.FirstOrDefault(r => (r.a.DistanceTo(start) < 0.5 || r.b.DistanceTo(start) < 0.5) && r.d != host.d);
            if (host.d == null || mine.d == null || NearestConnector(mine.d, start) is not { } bc)
                throw new PlacementRefusedException($"takeoff {p.Key}: missing trunk or branch connection at ({start.X:F2},{start.Y:F2},{start.Z:F2}).", failureKind: PlacementFailureKind.JointFailure);
            var takeoff = doc.Create.NewTakeoffFitting(bc, host.d);
            TK.Tag(takeoff);
            owned.Add(takeoff);
            own.Add(takeoff.Id);
            takeoffs++;
        }
        doc.Regenerate();
        log.Add($"TAKEOFFS: {converted + takeoffs}/{branchCount} ({converted} taps from conversion, {takeoffs} takeoff fittings)");

        // terminal connections (only when the terminal connector is free)
        foreach (var p in s.Paths.Where(p => p.Kind == "branch" && p.TerminalId != 0))
        {
            var tc = DraftIdentity.Target(doc, p);
            if (p.Occupied) { log.Add($"  connect {p.Key}: terminal already connected -> near-connect (duct ends {Setback * 12:F1} in short)"); continue; }
            if (!p.Connect) { log.Add($"  connect {p.Key}: connect=false (drop ends near terminal)"); continue; }
            if (tc.IsConnected) continue; // conversion may already have made the joint; verified below
            reals = Mine()
                .Select(d => (d, ln: (d.Location as LocationCurve)?.Curve as Line))
                .Where(x => x.ln != null)
                .Select(x => (x.d, a: x.ln.GetEndPoint(0), b: x.ln.GetEndPoint(1)))
                .ToList();
            var end = reals
                .Select(r => (r.d, c: NearestConnector(r.d, tc.Origin)))
                .Where(x => x.c != null && !x.c.IsConnected)
                .OrderBy(x => x.c.Origin.DistanceTo(tc.Origin))
                .FirstOrDefault();
            if (end.c == null || end.c.Origin.DistanceTo(tc.Origin) > 0.5)
                throw new PlacementRefusedException($"connect {p.Key}: no free duct end near the selected connector.", failureKind: PlacementFailureKind.JointFailure);
            end.c.ConnectTo(tc);
            log.Add($"  connect {p.Key}: CONNECTED");
        }
        doc.Regenerate();
        // Joint truth is the connectors after Regenerate, never a failure message processed later
        // at the outer commit: each requested terminal must hold exactly its own duct end, both ways.
        foreach (var path in s.Paths.Where(p => p.Kind == "branch" && p.TerminalId != 0))
        {
            var terminal = DraftIdentity.Target(doc, path);
            var attached = terminal.AllRefs.Cast<Connector>().Any(c => c.Owner is Duct d && own.Contains(d.Id)
                && c.ConnectorType == ConnectorType.End && c.IsConnectedTo(terminal) && terminal.IsConnectedTo(c)
                && c.Origin.DistanceTo(terminal.Origin) < 1e-5);
            if (attached != (path.Connect && !path.Occupied) || terminal.IsConnected != (path.Occupied || path.Connect))
                throw new PlacementRefusedException($"connect {path.Key}: actual terminal connection disagrees with the draft.", failureKind: PlacementFailureKind.JointFailure);
        }
        // Every branch is one physical chain from its end duct through its elbows and its takeoff to a trunk duct.
        foreach (var path in s.Paths.Where(p => p.Kind == "branch"))
            if (ChainToTrunk(Mine(), own, chains[path.Key][^1].b, trunk) == null)
                throw new PlacementRefusedException($"branch {path.Key}: no physical connector chain from its end to the trunk.", failureKind: PlacementFailureKind.JointFailure);
        return (log, owned);
    }

    // The converted trunk ducts: every converted duct lying on the live trunk centreline.
    static HashSet<ElementId> TrunkDucts(IEnumerable<Duct> converted, SolveDto s, Dictionary<string, List<(int idx, Duct ph, XYZ a, XYZ b)>> chains)
    {
        var key = s.Paths.Single(p => p.Kind == "trunk").Key;
        var trunk = chains.TryGetValue(key, out var pieces) ? pieces
            : throw new PlacementRefusedException("the trunk has no drafted members.");
        return converted
            .Where(d => (d.Location as LocationCurve)?.Curve is Line ln && trunk.Any(t =>
                DistToSeg(ln.GetEndPoint(0), t.a, t.b) < 1e-4 && DistToSeg(ln.GetEndPoint(1), t.a, t.b) < 1e-4))
            .Select(d => d.Id).ToHashSet();
    }

    /// <summary>The fitting that joins the branch to a trunk duct, walking from the converted duct whose free or
    /// terminal end sits at <paramref name="end" /> through physical connectors proven from both sides; null unless
    /// every hop has exactly one way onward among this conversion's own elements and the walk reaches a trunk duct.</summary>
    static Element? ChainToTrunk(IEnumerable<Duct> converted, HashSet<ElementId> mine, XYZ end, HashSet<ElementId> trunk)
    {
        var current = (Element?)converted
            .Where(d => !trunk.Contains(d.Id) && NearestConnector(d, end) != null)
            .OrderBy(d => NearestConnector(d, end).Origin.DistanceTo(end)).FirstOrDefault();
        ElementId? previous = null;
        for (var hops = 0; current != null && hops < 256; hops++)
        {
            var onward = Physical(current)
                .SelectMany(c => c.AllRefs.Cast<Connector>().Where(r => r.Owner.Id != current.Id
                    && r.ConnectorType is ConnectorType.End or ConnectorType.Curve
                    && mine.Contains(r.Owner.Id) && c.IsConnectedTo(r) && r.IsConnectedTo(c)))
                .Select(r => r.Owner).Where(o => o.Id != previous)
                .GroupBy(o => o.Id).Select(g => g.First()).ToList();
            if (onward.Any(o => trunk.Contains(o.Id)))
                return current is Duct ? null : current;   // the trunk is met through a takeoff or tap fitting
            if (onward.Count != 1) return null;
            previous = current.Id;
            current = onward[0];
        }
        return null;
    }

    internal static IEnumerable<Connector> Physical(Element e) =>
        ((e as MEPCurve)?.ConnectorManager ?? (e as FamilyInstance)?.MEPModel?.ConnectorManager)?.Connectors.Cast<Connector>()
            .Where(c => c.Domain == Domain.DomainHvac && c.ConnectorType is ConnectorType.End or ConnectorType.Curve)
        ?? [];

    // Revit 2025 joins a Supply Air run to a Return Air terminal without throwing (J7 live run), so Commit refuses
    // the mismatch before anything mutates. The drafted system type is the run's classification: a free duct end
    // reads UndefinedSystemType (Connector.DuctSystemType is computed from connections), while a terminal's
    // connector carries its family's classification. Neutral terminals (Global, Fitting, undefined) join any run.
    static void RefuseForeignTerminals(Document doc, SolveDto s)
    {
        var run = (doc.GetElement(s.SystemTypeId.ToElementId()) as MechanicalSystemType)?.SystemClassification
            ?? throw new PlacementRefusedException($"stale system type {s.SystemTypeId}: re-solve.", failureKind: PlacementFailureKind.StaleDraft);
        foreach (var p in s.Paths.Where(p => p.Kind == "branch" && p.TerminalId != 0 && p.Connect && !p.Occupied))
        {
            var terminal = DraftIdentity.Target(doc, p).DuctSystemType;
            if (!IsSystemCompatible(run, terminal))
                throw new PlacementRefusedException(
                    $"connect {p.Key}: incompatible duct system classification (duct {Air(run)} vs terminal {terminal}).",
                    failureKind: PlacementFailureKind.JointFailure);
        }
    }

    internal static bool IsSystemCompatible(MEPSystemClassification run, DuctSystemType terminal) =>
        Air(run) is not { } duct
        || terminal is not (DuctSystemType.SupplyAir or DuctSystemType.ReturnAir or DuctSystemType.ExhaustAir or DuctSystemType.OtherAir)
        || terminal == duct;

    static DuctSystemType? Air(MEPSystemClassification c) => c switch
    {
        MEPSystemClassification.SupplyAir => DuctSystemType.SupplyAir,
        MEPSystemClassification.ReturnAir => DuctSystemType.ReturnAir,
        MEPSystemClassification.ExhaustAir => DuctSystemType.ExhaustAir,
        MEPSystemClassification.OtherAir => DuctSystemType.OtherAir,
        _ => null,
    };

    // Clearance sizes every run from the solve, so a size the draft cannot hold refuses instead of drafting another.
    static void SetSize(Duct d, PathDto p)
    {
        if (p.Shape == "rect")
        {
            Size(d, BuiltInParameter.RBS_CURVE_WIDTH_PARAM, p.WidthIn / 12.0);
            Size(d, BuiltInParameter.RBS_CURVE_HEIGHT_PARAM, p.HeightIn / 12.0);
        }
        else Size(d, BuiltInParameter.RBS_CURVE_DIAMETER_PARAM, p.DiaIn / 12.0);

        static void Size(Duct d, BuiltInParameter size, double ft)
        {
            var param = d.get_Parameter(size);
            if (param == null || param.IsReadOnly || !param.Set(ft))
                throw new PlacementRefusedException($"draft size: {size} is missing or read-only on placeholder {d.Id.Value()}.");
        }
    }

    public static Connector NearestConnector(MEPCurve mc, XYZ pt)
    {
        Connector best = null; double bd = double.MaxValue;
        foreach (Connector c in mc.ConnectorManager.Connectors)
        {
            var d = c.Origin.DistanceTo(pt);
            if (d < bd) { bd = d; best = c; }
        }
        return bd < 0.5 ? best : null;
    }

    public static Connector TerminalConnector(FamilyInstance fi)
    {
        var cm = fi?.MEPModel?.ConnectorManager;
        if (cm == null) return null;
        // Multi-connector equipment (fans: intake + discharge + non-duct stubs) — prefer the FREE
        // HVAC end connector; "first HVAC" used to grab an already-connected intake side.
        Connector free = null, any = null;
        foreach (Connector c in cm.Connectors)
        {
            if (c.Domain != Domain.DomainHvac) continue;
            if (c.ConnectorType != ConnectorType.End && c.ConnectorType != ConnectorType.Curve) continue;
            if (any == null) any = c;
            bool connected; try { connected = c.IsConnected; } catch { connected = true; }
            if (!connected && free == null) free = c;
        }
        return free ?? any;
    }

    static double DistToSeg(XYZ p, XYZ a, XYZ b)
    {
        var ab = b - a; var len = ab.GetLength();
        if (len < 1e-9) return p.DistanceTo(a);
        var t = Math.Max(0, Math.Min(1, (p - a).DotProduct(ab) / (len * len)));
        return p.DistanceTo(a + ab.Multiply(t));
    }

    static string Short(Exception ex) => ex.Message.Length > 140 ? ex.Message.Substring(0, 140) : ex.Message;
}
