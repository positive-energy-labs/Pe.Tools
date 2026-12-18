using Pe.Shared.RevitData.Ducts;

namespace Lab.Engine;

/// <summary>Raw near measurement around one open end: physics only (distance, facing cosine), no policy.</summary>
public sealed record RawNear(long ElementId, int Connector, double GapIn, double? FacingDot);

public sealed record RuleSet(
    double AutoJoinGapIn, double OpposedCos, double CandidateBoxIn, double FittingCDefault,
    IReadOnlyDictionary<string, double> FittingC, double[] ComponentDropBoundsInWg, double[] FlowBoundsCfm) {
    public static RuleSet Compiled(double? autoJoinGapIn = null) => new(autoJoinGapIn ?? Rules.AutoJoinGapIn, Rules.OpposedCos,
        Rules.CandidateBoxIn, Rules.FittingCDefault, Rules.FittingC, Rules.ComponentDropBoundsInWg, Rules.FlowBoundsCfm);
}

/// <summary>
///     The lab's engineering kernel, line-for-line the same algorithm as ts/kernel.ts: classify each open end's
///     neighbourhood under the rules, walk each side of one fan, price every leg at both flow bounds (Altshul-Tsal
///     friction exactly as ducts-domain loss-physics.ts; fittings C x Pv), and state honest bounds (an end that does not
///     close leaves the upper bound unknown). It is a reduced equivalent of ducts-domain fans/calc (walk.ts + build.ts),
///     cross-checked against the real buildCalc in ts/crosscheck.ts.
/// </summary>
public static class Kernel {
    public sealed class El {
        public required long Id;
        public required string Kind; // equipment|terminal|fitting|accessory|cap|duct|flex
        public string? PartType;
        public string? Family;
        public double LengthFt;
        public double RoughnessFt = 0.0003;
        public string Shape = "other";
        public double? WidthIn, HeightIn, DiameterIn;
        public required List<DuctConnector> Connectors;
        public DuctConnector? Conn(int i) => this.Connectors.FirstOrDefault(c => c.Index == i);
    }

    public static Dictionary<long, El> Elements(IEnumerable<DuctNode> nodes, IEnumerable<DuctSegment> segments) {
        var all = nodes.Select(n => new El {
            Id = n.Id, Kind = Enum(n.Kind), PartType = n.PartType, Family = n.Family, Connectors = n.Connectors.ToList(),
        }).Concat(segments.Select(s => new El {
            Id = s.Id, Kind = s.Kind == DuctSegmentKind.Flex ? "flex" : "duct", LengthFt = s.LengthFt, RoughnessFt = s.Roughness.ValueFt,
            Shape = Enum(s.Shape), WidthIn = s.WidthIn, HeightIn = s.HeightIn, DiameterIn = s.DiameterIn, Connectors = s.Connectors.ToList(),
        }));
        var byId = new Dictionary<long, El>();
        foreach (var e in all) byId.TryAdd(e.Id, e);
        return byId;
    }

    private static string Enum(DuctNodeKind k) => k.ToString().ToLowerInvariant();
    private static string Enum(DuctShape k) => k.ToString().ToLowerInvariant();
    public static string Key(long id, int c) => $"{id}:{c}";

    public sealed record Mate(long ElementId, int Connector, double GapIn);

    /// <summary>The auto-join mate of one open end under the rules: vacant, opposed, within the gap; nearest first.</summary>
    public static Mate? Classify(IReadOnlyList<RawNear>? near, IReadOnlyDictionary<long, El> byId, RuleSet r) =>
        Vacant(near, byId).Where(p => p.FacingDot is { } f && f <= -r.OpposedCos && p.GapIn <= r.AutoJoinGapIn)
            .Select(p => new Mate(p.ElementId, p.Connector, p.GapIn)).FirstOrDefault();

    private static IEnumerable<RawNear> Vacant(IReadOnlyList<RawNear>? near, IReadOnlyDictionary<long, El> byId) =>
        (near ?? []).Where(p => byId.TryGetValue(p.ElementId, out var e) && e.Conn(p.Connector) is { ConnectedTo: null })
            .OrderBy(p => p.GapIn).ThenBy(p => p.ElementId).ThenBy(p => p.Connector);

    // ---- loss physics: ducts-domain loss-physics.ts, verbatim formulas ----
    private const double Rho = 0.075;
    private static (double AreaFt2, double DhIn)? Section(string shape, double? d, double? w, double? h) =>
        shape == "round" && d > 0 ? (Math.PI / 4 * Math.Pow(d.Value / 12, 2), d.Value)
        : shape == "rectangular" && w > 0 && h > 0 ? (w.Value * h.Value / 144, 2 * w.Value * h.Value / (w.Value + h.Value))
        : null;
    private static (double AreaFt2, double DhIn)? Section(DuctConnector c) =>
        Section(c.Shape.ToString().ToLowerInvariant(), c.DiameterIn, c.WidthIn, c.HeightIn);
    private static double Altshul(double dhIn, double eps, double re) {
        var f0 = re > 0 ? 0.11 * Math.Pow(12 * eps / dhIn + 68 / re, 0.25) : 0;
        return f0 >= 0.018 ? f0 : 0.85 * f0 + 0.0028;
    }
    private static double Pv(double fpm) => Rho * Math.Pow(fpm / 1097, 2);
    private static double Friction((double AreaFt2, double DhIn) s, double cfm, double lengthFt, double eps) {
        var fpm = cfm / s.AreaFt2;
        if (!(fpm > 0)) return 0;
        var f = Altshul(s.DhIn, eps, 8.56 * s.DhIn * fpm);
        return s.DhIn > 0 ? 12 * f * lengthFt / s.DhIn * Pv(fpm) : 0;
    }

    public sealed record Leg(string Id, string Kind, long ElementId, double? LengthFt, double? DhIn, double? C, double DpLo, double DpHi, bool Assumed);
    public sealed record End(string Kind, long ElementId, int? Connector);
    public sealed record Blocker(string Id, string Kind, double? GapIn);
    public sealed record AutoJoin(string From, string To, double GapIn);
    public sealed record Proposal(string Kind, string From, string To, double GapIn, double ExtensionFt);
    public sealed record Bounds(double LowInWg, double? HighInWg, bool Complete);
    public sealed record Side(string Name, int Port, List<Leg> Legs, End End, List<Blocker> Blockers, List<AutoJoin> AutoJoins, List<Proposal> Proposals, Bounds Bounds);
    public sealed record Result(double AutoJoinGapIn, List<Side> Sides);

    public static Result Run(IReadOnlyDictionary<long, El> byId, IReadOnlyDictionary<string, IReadOnlyList<RawNear>> near, long unitId, int portIndex, RuleSet r) {
        var unit = byId[unitId];
        var start = unit.Conn(portIndex)!;
        var sides = new List<Side> { Walk("supply", unit, portIndex, byId, near, r) };
        foreach (var c in unit.Connectors.Where(c => c.Index != portIndex && (c.Classification ?? "").Contains("Return")).OrderBy(c => c.Index))
            sides.Add(Walk("return", unit, c.Index, byId, near, r));
        return new Result(r.AutoJoinGapIn, sides);
    }

    private static Side Walk(string name, El unit, int port, IReadOnlyDictionary<long, El> byId, IReadOnlyDictionary<string, IReadOnlyList<RawNear>> near, RuleSet r) {
        var legs = new List<Leg>();
        var blockers = new List<Blocker>();
        var joins = new List<AutoJoin>();
        var proposals = new List<Proposal>();
        var visited = new HashSet<long> { unit.Id };
        var (el, outIdx) = (unit, port);
        End end;
        while (true) {
            var c = el.Conn(outIdx)!;
            El? next;
            int inIdx;
            if (c.ConnectedTo is { } to) {
                if (!byId.TryGetValue(to.ElementId, out next)) {
                    end = new End("outside-read", el.Id, outIdx);
                    blockers.Add(new Blocker($"open-end:{el.Id}:{outIdx}", "outside-read", null));
                    break;
                }
                inIdx = to.Connector;
            } else {
                near.TryGetValue(Key(el.Id, outIdx), out var around);
                if (Classify(around, byId, r) is { } mate) {
                    joins.Add(new AutoJoin(Key(el.Id, outIdx), Key(mate.ElementId, mate.Connector), mate.GapIn));
                    legs.Add(Gap(el.Id, outIdx, c, mate.GapIn, r));
                    next = byId[mate.ElementId];
                    inIdx = mate.Connector;
                } else {
                    end = new End("open-end", el.Id, outIdx);
                    var best = Vacant(around, byId).FirstOrDefault(p => p.FacingDot is { } f && f <= -r.OpposedCos && p.GapIn <= r.CandidateBoxIn);
                    if (best is not null) {
                        blockers.Add(new Blocker($"inferred-join:{el.Id}:{outIdx}", "inferred-join", best.GapIn));
                        proposals.Add(new Proposal("join", Key(el.Id, outIdx), Key(best.ElementId, best.Connector), best.GapIn, best.GapIn / 12));
                    } else blockers.Add(new Blocker($"open-end:{el.Id}:{outIdx}", "open-end", null));
                    break;
                }
            }
            if (next.Kind == "cap") {
                legs.Add(new Leg($"cap:{next.Id}", "cap", next.Id, null, null, null, 0, 0, false));
                end = new End("cap", next.Id, null);
                break;
            }
            if (!visited.Add(next.Id)) { end = new End("loop", next.Id, inIdx); break; }
            legs.Add(Price(next, inIdx, r));
            var others = next.Connectors.Where(x => x.Index != inIdx).ToList();
            if (others.Count != 1) { end = new End(next.Kind == "equipment" ? "equipment" : "branch", next.Id, null); break; }
            (el, outIdx) = (next, others[0].Index);
        }
        var closed = end.Kind is "cap" or "equipment";
        var bounds = new Bounds(legs.Sum(l => l.DpLo), closed ? legs.Sum(l => l.DpHi) : null, closed && blockers.Count == 0);
        return new Side(name, port, legs, end, blockers, joins, proposals, bounds);
    }

    private static Leg Gap(long id, int idx, DuctConnector c, double gapIn, RuleSet r) {
        var s = Section(c);
        var len = gapIn / 12;
        return new Leg($"gap:{id}:{idx}", "gap", id, len, s?.DhIn, null,
            s is { } a ? Friction(a, r.FlowBoundsCfm[0], len, 0.0003) : 0, s is { } b ? Friction(b, r.FlowBoundsCfm[1], len, 0.0003) : 0, true);
    }

    private static Leg Price(El e, int inIdx, RuleSet r) {
        var (lo, hi) = (r.FlowBoundsCfm[0], r.FlowBoundsCfm[1]);
        if (e.Kind is "duct" or "flex") {
            var s = Section(e.Shape, e.DiameterIn, e.WidthIn, e.HeightIn);
            return new Leg($"duct:{e.Id}", e.Kind, e.Id, e.LengthFt, s?.DhIn, null,
                s is { } a ? Friction(a, lo, e.LengthFt, e.RoughnessFt) : 0, s is { } b ? Friction(b, hi, e.LengthFt, e.RoughnessFt) : 0, false);
        }
        if (e.Kind == "fitting") {
            var s = Section(e.Conn(inIdx)!);
            var k = e.PartType is { } p && r.FittingC.TryGetValue(p, out var v) ? v : r.FittingCDefault;
            return new Leg($"fitting:{e.Id}", "fitting", e.Id, null, s?.DhIn, k,
                s is { } a ? k * Pv(lo / a.AreaFt2) : 0, s is { } b ? k * Pv(hi / b.AreaFt2) : 0, false);
        }
        return new Leg($"component:{e.Id}", "component", e.Id, null, null, null, r.ComponentDropBoundsInWg[0], r.ComponentDropBoundsInWg[1], true);
    }

    // ---- the proposal diff between two thresholds ----
    public sealed record Diff(double From, double To, List<string> AutoJoinsAdded, List<string> BlockersRemoved, List<string> BlockersAdded,
        List<string> ProposalsRemoved, List<string> ProposalsAdded, List<SideDiff> Sides);
    public sealed record SideDiff(string Name, int Port, string EndFrom, string EndTo, Bounds BoundsFrom, Bounds BoundsTo, int LegsFrom, int LegsTo);

    public static Diff Compare(Result a, Result b) {
        static IEnumerable<string> J(Result x) => x.Sides.SelectMany(s => s.AutoJoins.Select(j => $"{j.From}>{j.To}"));
        static IEnumerable<string> B(Result x) => x.Sides.SelectMany(s => s.Blockers.Select(j => j.Id));
        static IEnumerable<string> P(Result x) => x.Sides.SelectMany(s => s.Proposals.Select(j => $"{j.Kind}:{j.From}>{j.To}"));
        static string E(End e) => $"{e.Kind}:{e.ElementId}{(e.Connector is { } c ? ":" + c : "")}";
        return new Diff(a.AutoJoinGapIn, b.AutoJoinGapIn,
            J(b).Except(J(a)).ToList(), B(a).Except(B(b)).ToList(), B(b).Except(B(a)).ToList(), P(a).Except(P(b)).ToList(), P(b).Except(P(a)).ToList(),
            a.Sides.Zip(b.Sides, (x, y) => new SideDiff(x.Name, x.Port, E(x.End), E(y.End), x.Bounds, y.Bounds, x.Legs.Count, y.Legs.Count)).ToList());
    }

    // ---- the native apply guard ----
    public sealed record GuardVerdict(string Pair, double GapIn, double LateralIn, bool Accepts, List<string> Refusals);

    /// <summary>
    ///     The refusals Pe.Revit.Global DuctHealer.Join (dotnet/Pe.Revit.Global/Lib/Mep/DuctHealer.cs:215-240) applies before it
    ///     joins two open ends, mirrored here because that class takes a Revit Document and cannot load on Linux. Its heal limit
    ///     is the compile-time DuctHealer.JoinGapIn = DuctHealth.AutoJoinGapIn = 3.0 in unless <paramref name="healLimitIn" /> is
    ///     passed: passing it is the single-home fix (the rule travels with the proposal).
    /// </summary>
    public static GuardVerdict Guard(IReadOnlyDictionary<long, El> byId, string fromKey, string toKey, double? healLimitIn = null) {
        var limit = healLimitIn ?? 3.0;
        var (a, ae) = Port(byId, fromKey);
        var (b, be) = Port(byId, toKey);
        var refusals = new List<string>();
        foreach (var e in new[] { ae, be })
            if (e.Kind == "equipment") refusals.Add($"{e.Id} is equipment; a join there splits or merges systems and is a person's");
        var d = new[] { b.Point[0] - a.Point[0], b.Point[1] - a.Point[1], b.Point[2] - a.Point[2] };
        var gap = Math.Sqrt(d.Sum(x => x * x)) * 12;
        if (gap > limit) refusals.Add($"the ends are {gap:0.##} in apart, past the {limit} in heal limit; a person's");
        var za = a.Facing ?? [0, 0, 0];
        var along = d[0] * za[0] + d[1] * za[1] + d[2] * za[2];
        var lateral = Math.Sqrt(Enumerable.Range(0, 3).Sum(i => Math.Pow(d[i] - za[i] * along, 2))) * 12;
        if (lateral > 1.0 / 16) refusals.Add($"the ends are {lateral:0.##} in off one axis; a person's");
        return new GuardVerdict($"{fromKey}|{toKey}", gap, lateral, refusals.Count == 0, refusals);
    }

    private static (DuctConnector, El) Port(IReadOnlyDictionary<long, El> byId, string key) {
        var parts = key.Split(':');
        var e = byId[long.Parse(parts[0])];
        return (e.Conn(int.Parse(parts[1]))!, e);
    }
}
