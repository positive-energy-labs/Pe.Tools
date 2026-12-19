using Newtonsoft.Json;
using Newtonsoft.Json.Serialization;
using Pe.Shared.RevitData.Placement;

namespace Pe.Revit.Placement;

// TK = toolkit core: marker, intent resolution, solve DTOs, resolution helpers, diff.
// Combined toolkit (mep-place): intent front door from mep-solve, placeholder draft medium from
// mep-sketch, route-grammar feedback from mep-route. Everything is model feet unless a name says In.
// Config de-hardcoded from the pod: views/level are injected by DuctPlacer, not consts. The solve
// record lives on the draft itself (DraftIdentity), never in a file that can outlive a rollback.
internal static class TK
{
    public const string Marker = "PEA-TK-PLACE";
    // Kept increments: retagged on Keep() and dropped from the draft record, so Solve and Cleanup never see them
    // again and Space reads them as ordinary existing ducts. Both tags are display and filter labels only: the
    // draft record (DraftIdentity) alone says which elements a Placement call may delete, retag or treat as self.
    public const string DoneMarker = "PEA-TK-DONE";

    public static readonly JsonSerializerSettings Json = new JsonSerializerSettings
    {
        Formatting = Formatting.Indented,
        ContractResolver = new CamelCasePropertyNamesContractResolver(),
    };

    // ---------- marker tag (a display label, never used to select elements: ownership is DraftIdentity's record and stamps) ----------
    public static void Tag(Element e, string mark = null)
    {
        var p = e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS);
        if (p != null && !p.IsReadOnly) p.Set(Marker);
        if (mark != null)
        {
            var m = e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK);
            if (m != null && !m.IsReadOnly) m.Set(mark);
        }
    }

    // ---------- intent resolution: the decoded intent (PlacementIntent, the one reader of intent JSON) -> Revit objects ----------
    // `authoritativeLevel` is the DuctPlacer constructor's level; a mismatching intent level warns and is ignored.
    public static Intent ParseIntent(Document doc, PlacementIntentSpec spec, Level authoritativeLevel)
    {
        var it = new Intent { Name = spec.Name, Level = authoritativeLevel };
        it.Warnings.AddRange(spec.Warnings);
        if (spec.Level != null)
        {
            var byName = TryResolveLevel(doc, spec.Level);
            if (byName == null)
                it.Warnings.Add($"intent.level '{spec.Level}' not resolvable — using constructor level '{authoritativeLevel.Name}'");
            else if (byName.Id.Value() != authoritativeLevel.Id.Value())
                it.Warnings.Add($"intent.level '{spec.Level}' ({byName.Name}) differs from constructor level '{authoritativeLevel.Name}' — using the constructor's (authoritative)");
        }
        it.System = ResolveSystem(doc, spec.System);
        it.TrunkType = ResolveDuctType(doc, spec.Trunk.DuctType);
        it.TrunkWFt = spec.Trunk.WidthIn / 12.0; it.TrunkHFt = spec.Trunk.HeightIn / 12.0;
        it.TrunkElevFt = spec.Trunk.ElevationFt;
        (it.FromX, it.FromY, it.FromElementId) = ResolvePoint(doc, spec.Trunk.From, "from");
        (it.ToX, it.ToY, it.ToElementId) = ResolvePoint(doc, spec.Trunk.To, "to");
        it.BranchType = ResolveDuctType(doc, spec.BranchType);
        it.BranchDiaFt = spec.BranchSizeIn / 12.0;
        it.Connect = spec.Connect;
        it.Terminals.AddRange(spec.Terminals);
        it.ClearanceFt = spec.ClearanceIn / 12.0;
        it.MaxBends = spec.MaxBends;
        it.GridFt = spec.GridFt;
        foreach (var box in spec.KeepOut)
        {
            it.KeepOut.Add(new[] { box.MinX, box.MinY, box.MaxX, box.MaxY });
            it.KeepOutNames.Add(box.Name);
        }
        return it;
    }

    static (double, double, long?) ResolvePoint(Document doc, PlacementIntentPoint point, string name)
    {
        if (point.ElementId is not { } idv) return (point.X, point.Y, null);
        var el = doc.GetElement(idv.ToElementId());
        if (el == null) throw new InvalidOperationException($"trunk.{name}.element {idv} not found in model.");
        if (el.Location is LocationPoint lp) return (lp.Point.X, lp.Point.Y, idv);
        var bb = el.get_BoundingBox(null);
        if (bb == null) throw new InvalidOperationException($"trunk.{name}.element {idv} has no location/bbox.");
        return ((bb.Min.X + bb.Max.X) / 2, (bb.Min.Y + bb.Max.Y) / 2, idv);
    }

    public static Level? TryResolveLevel(Document doc, string q)
    {
        if (string.IsNullOrWhiteSpace(q)) return null;
        var levels = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().ToList();
        if (long.TryParse(q, out var id))
        {
            var byId = levels.FirstOrDefault(l => l.Id.Value() == id);
            if (byId != null) return byId;
        }
        return levels.FirstOrDefault(l => string.Equals(l.Name, q, StringComparison.OrdinalIgnoreCase));
    }

    public static Level ResolveLevel(Document doc, string q)
    {
        var hit = TryResolveLevel(doc, q);
        if (hit != null) return hit;
        var levels = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().ToList();
        throw new InvalidOperationException($"level '{q}' not found. Valid: {string.Join(", ", levels.OrderBy(l => l.Elevation).Select(l => l.Name))}");
    }

    public static MechanicalSystemType? TryResolveSystem(Document doc, string q)
    {
        if (string.IsNullOrWhiteSpace(q)) return null;
        var all = new FilteredElementCollector(doc).OfClass(typeof(MechanicalSystemType)).Cast<MechanicalSystemType>().ToList();
        if (long.TryParse(q, out var id))
        {
            var byId = all.FirstOrDefault(s => s.Id.Value() == id);
            if (byId != null) return byId;
        }
        // Exact name wins outright — real projects have both "Exhaust Air" and "ERV Exhaust Air",
        // so contains-matching alone refuses the most common asks.
        var exact = all.FirstOrDefault(s => s.Name.Equals(q, StringComparison.OrdinalIgnoreCase));
        if (exact != null) return exact;
        var hits = all.Where(s => s.Name.Contains(q, StringComparison.OrdinalIgnoreCase)).ToList();
        return hits.Count == 1 ? hits[0] : null;
    }

    public static MechanicalSystemType ResolveSystem(Document doc, string q)
    {
        var hit = TryResolveSystem(doc, q);
        if (hit != null) return hit;
        var all = new FilteredElementCollector(doc).OfClass(typeof(MechanicalSystemType)).Cast<MechanicalSystemType>().ToList();
        var hits = all.Where(s => s.Name.Contains(q, StringComparison.OrdinalIgnoreCase)).ToList();
        throw new InvalidOperationException($"system '{q}' matched {hits.Count} of: {string.Join(", ", all.Select(s => s.Name))}");
    }

    public static DuctType ResolveDuctType(Document doc, string q)
    {
        var all = new FilteredElementCollector(doc).OfClass(typeof(DuctType)).Cast<DuctType>().ToList();
        if (long.TryParse(q, out var id))
        {
            var byId = all.FirstOrDefault(t => t.Id.Value() == id);
            if (byId != null) return byId;
        }
        string Label(DuctType t) => $"{t.FamilyName}: {t.Name}";
        var exact = all.FirstOrDefault(t => Label(t).Equals(q, StringComparison.OrdinalIgnoreCase)
            || t.Name.Equals(q, StringComparison.OrdinalIgnoreCase));
        if (exact != null) return exact;
        var hits = all.Where(t => Label(t).Contains(q, StringComparison.OrdinalIgnoreCase)).ToList();
        if (hits.Count == 1) return hits[0];
        var names = string.Join(" | ", all.Select(Label));
        throw new InvalidOperationException(hits.Count == 0
            ? $"ductType '{q}' matched nothing. Valid: {names}"
            : $"ductType '{q}' ambiguous ({string.Join(" | ", hits.Select(Label))}). Be more specific.");
    }

    // ---------- diff against the solve record bound to the draft being replaced ----------
    public static IEnumerable<string> Diff(SolveDto? prev, SolveDto cur)
    {
        if (prev == null) { yield return "DIFF: first solve, no baseline."; yield break; }
        yield return $"DIFF vs solve of {prev.SolvedAt}:";
        foreach (var p in cur.Paths)
        {
            var o = prev.Paths.FirstOrDefault(x => x.Key == p.Key);
            if (o == null) { yield return $"  {p.Key}: NEW (len {p.LengthFt:F1} ft, {p.Bends} bends)"; continue; }
            var bits = new List<string>();
            if (Math.Abs(p.LengthFt - o.LengthFt) > 0.05) bits.Add($"len {o.LengthFt:F1}->{p.LengthFt:F1} ({p.LengthFt - o.LengthFt:+0.0;-0.0} ft)");
            if (p.Bends != o.Bends) bits.Add($"bends {o.Bends}->{p.Bends}");
            if (Math.Abs(p.ZFt - o.ZFt) > 0.01) bits.Add($"z {o.ZFt:F2}->{p.ZFt:F2} ({p.ZFt - o.ZFt:+0.00;-0.00} ft)");
            if (p.Verdict != o.Verdict) bits.Add($"verdict {o.Verdict}->{p.Verdict}");
            yield return $"  {p.Key}: {(bits.Count == 0 ? "unchanged" : string.Join(", ", bits))}";
        }
        foreach (var o in prev.Paths.Where(o => cur.Paths.All(p => p.Key != o.Key)))
            yield return $"  {o.Key}: REMOVED";
    }
}

// Parsed intent, with resolved Revit objects. All lengths in feet.
internal sealed class Intent
{
    public string Name = "unnamed";
    public Level Level;
    public MechanicalSystemType System;
    public DuctType TrunkType;
    public double TrunkWFt, TrunkHFt;
    public double TrunkElevFt = 9.0;      // centerline above level
    public double FromX, FromY, ToX, ToY;
    public long? FromElementId, ToElementId;   // set when from/to was declared as {"element": id}
    public DuctType BranchType;
    public double BranchDiaFt = 8.0 / 12;
    public List<long> Terminals = new List<long>();
    public bool Connect = true;
    public double ClearanceFt = 2.0 / 12;
    public int MaxBends = 8;
    public double GridFt = 0.5;              // Space search cell
    public List<double[]> KeepOut = new List<double[]>();     // x0,y0,x1,y1
    public List<string> KeepOutNames = new List<string>();
    public List<string> Warnings = new List<string>();
}

// ---------- solve result DTOs (bound to the draft in extensible storage; Commit reads this) ----------
public sealed class SolveDto
{
    public Guid Generation { get; set; }       // one per drafted solve; part of the draft identity
    public string? Incomplete { get; set; }    // set when a requested piece could not be drafted
    public PlacementFailureKind IncompleteFailureKind { get; set; } = PlacementFailureKind.None;
    public string? IncompleteBlocker { get; set; }
    public string SolvedAt { get; set; } = "";
    public string IntentName { get; set; } = "";
    public string Source { get; set; } = "intent";  // intent | verbs
    public long LevelId { get; set; }
    public double LevelElev { get; set; }
    public long SystemTypeId { get; set; }
    public double GridFt { get; set; }
    public double ClearanceIn { get; set; }
    public List<double[]> KeepOut { get; set; } = new List<double[]>();   // x0,y0,x1,y1
    public List<string> KeepOutNames { get; set; } = new List<string>();
    public List<PathDto> Paths { get; set; } = new List<PathDto>();
    public long? FromElementId { get; set; }   // trunk endpoints declared as {"element": id}
    public long? ToElementId { get; set; }
    public List<string> Report { get; set; } = new List<string>();
    public ConvertedDto? Converted { get; set; }   // set when the draft converts; what Keep re-verifies (KeepProof)
}

/// <summary>What a conversion proved, recorded with the converted increment so Keep can prove it still holds.</summary>
public sealed class ConvertedDto
{
    public List<string[]> Joints { get; set; } = new List<string[]>();            // [uniqueIdA, uniqueIdB], ordinal-sorted pairs
    public List<MemberGeometryDto> Geometry { get; set; } = new List<MemberGeometryDto>();
    public List<LivePathDto> Live { get; set; } = new List<LivePathDto>();        // the centrelines the post-commit check cleared
    // The placeholder draft's content digest (DraftIdentity.Identity) read just before conversion: the lineage Keep's
    // content pin checks, so a Keep citing a rehearsal keeps only an increment converted from the rehearsed draft.
    public string? From { get; set; }
}

// Fingerprint: what the record's digest bound for this member at conversion, so a replacing call names what changed.
public sealed class MemberGeometryDto { public string UniqueId { get; set; } = ""; public double[] Points { get; set; } = []; public PlacementDraftMemberFingerprint? Fingerprint { get; set; } }
public sealed class LivePathDto { public string Key { get; set; } = ""; public double[][] Points { get; set; } = []; }

public sealed class PathDto
{
    public string Key { get; set; } = "";      // "trunk" or terminal id
    public string Kind { get; set; } = "";     // trunk | branch
    public long DuctTypeId { get; set; }
    public string Shape { get; set; } = "";    // rect | round
    public double WidthIn { get; set; }
    public double HeightIn { get; set; }
    public double DiaIn { get; set; }
    public double ZFt { get; set; }            // absolute centerline z
    public List<double[]> Points { get; set; } = new List<double[]>(); // XY waypoints
    public List<double[]> Points3 { get; set; } // [x,y,z] centreline polyline (overrides Points for geometry)
    public double LengthFt { get; set; }
    public int Bends { get; set; }
    public string Verdict { get; set; } = "";  // Space verdict: CLEAR | BLOCKED | UNKNOWN
    public string? Reason { get; set; }
    public string? Blocker { get; set; }
    // branch extras
    public long TerminalId { get; set; }
    public int ConnectorId { get; set; }       // the solve's chosen target connector on TerminalId
    public bool Occupied { get; set; }         // that connector was already connected at solve time
    public double[] Conn { get; set; }         // terminal connector origin xyz
    public RiserDto Riser { get; set; }        // null when branch z ~= connector z
    public StubDto Stub { get; set; }          // null when riser lands on connector XY
    public bool Connect { get; set; }
    public string TerminalStatus { get; set; } = "";
}

public sealed class RiserDto { public double X { get; set; } public double Y { get; set; } public double Z0 { get; set; } public double Z1 { get; set; } }
public sealed class StubDto { public double[] From { get; set; } public double[] To { get; set; } }
