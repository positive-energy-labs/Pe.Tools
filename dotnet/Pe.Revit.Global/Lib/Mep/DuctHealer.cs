using System.Globalization;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Structure;
using Pe.Revit.Failures;
using Pe.Revit.Operations;
using Pe.Revit.Rehearsal;
using Pe.Revit.Tasks;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.RevitData.Space;
using Serilog;

namespace Pe.Revit.Global.Lib.Mep;

/// <summary>
///     The Revit half of `ducts.heal` (pressure-drop ledger 2026-10-20; spike `.artifacts/runs/close-ducts-v1/heal/`).
///     Caps a dangling end with its duct type's Caps routing rule (NewFamilyInstance, rotated and sized by hand: there
///     is no cap API), connects coincident ends, and bridges a small same-size gap with a union (two ducts) or by
///     extending the duct (duct to part). Each item runs in a SubTransaction and must pass our own post-check
///     (connected, sizes equal, origins within <see cref="CheckTolIn" />, no system split or merged, and Revit's own
///     calculation of the system no worse: <see cref="DuctSystemHarm" />); Revit's
///     "connected" alone is not proof: it reports a 13.7 in extend as connected. A failing item rolls back alone.
///     Apply commits one transaction per group; preview delegates to the single rehearsal owner
///     (<see cref="RehearsalRunner" />, J1 Stage B), so the failure processing a real commit meets is met in preview
///     too while enforcing the portable legality gate and restoration proof.
/// </summary>
public static class DuctHealer {
    /// <summary>Ends this close are coincident and only ConnectTo. Mirrors HEAL_COINCIDENT_IN (ducts-domain heal.ts).</summary>
    public const double CoincidentIn = 1.0 / 16;

    /// <summary>The widest gap a union or an extend heals: the near-miss auto-join gap, one home (DuctHealth).</summary>
    public const double JoinGapIn = DuctHealth.AutoJoinGapIn;

    /// <summary>The post-check: the most two joined connector origins may differ, and the most an end may sit off its partner's axis.</summary>
    public const double CheckTolIn = 1.0 / 16;

    private const double SizeTolIn = 0.01;
    private const double OpposedCos = 0.999;

    private sealed class Refused(string message, string? how = null) : Exception(message) {
        public string? How { get; } = how;
    }

    private sealed record Done(string How, IReadOnlyList<long> Created, IReadOnlyList<long> Replaced, string Check);

    public static DuctHealResult Heal(
        Document doc,
        DuctHealRequest request,
        bool preview,
        OperationScope? scope = null,
        CancellationToken cancellationToken = default
    ) {
        if (Guard(doc, request) is { } guard) return RefusedPreviewResult(request, guard) with { PreviewOnly = preview };
        if (preview) {
            var execution = Rehearse(doc, request, new RehearsalRunSpec(
                Name: "ducts.heal.preview",
                RecipeKind: RehearsalRecipeKind.DuctHeal,
                RecipeSha256: ComputeRecipeSha(request),
                TrackElementIds: TargetElementIds(request),
                Scope: scope,
                CancellationToken: cancellationToken));
            if (execution.Outcome.State == RehearsalState.Cancelled)
                throw new OperationCanceledException(execution.Outcome.Reason, cancellationToken);
            if (execution.Outcome.State == RehearsalState.Incident)
                throw new InvalidOperationException(execution.Outcome.Reason ?? "Duct heal preview restoration was uncertain.");
            if (execution.Outcome.State == RehearsalState.Refused)
                return RefusedPreviewResult(request, execution.Outcome.Reason ?? "Rehearsal refused by legality gate.");
            return execution.Value!;
        }

        var groups = new List<DuctHealGroupOutcome>();
        foreach (var g in request.Groups) {
            cancellationToken.ThrowIfCancellationRequested();
            groups.Add(Group(doc, g, false, cancellationToken));
        }
        return BuildResult(preview: false, groups);
    }

    /// <summary>
    ///     Runs every <c>ducts.heal</c> group through the single native rehearsal owner (<see cref="RehearsalRunner" />),
    ///     collecting touched system readings and optional region capture inside the Stage B group before rollback.
    /// </summary>
    internal static RehearsalExecution<DuctHealResult> Rehearse(
        Document doc,
        DuctHealRequest request,
        RehearsalRunSpec? spec = null,
        Func<RehearsalStepContext, DuctHealResult, SpaceStagingReceipt?>? captureRegion = null,
        IReadOnlyList<long>? extraSystemIds = null
    ) {
        var effectiveSpec = (spec ?? new RehearsalRunSpec(
            Name: "ducts.heal.preview",
            RecipeKind: RehearsalRecipeKind.DuctHeal,
            RecipeSha256: ComputeRecipeSha(request))) with {
            RecipeKind = RehearsalRecipeKind.DuctHeal,
            TrackElementIds = spec?.TrackElementIds ?? TargetElementIds(request)
        };
        return RehearsalRunner.RunInPlace(
            doc,
            effectiveSpec,
            executeSteps: ctx => {
                var groups = new List<DuctHealGroupOutcome>();
                foreach (var g in request.Groups) {
                    ctx.ThrowIfCancellationRequested();
                    groups.Add(Group(doc, g, preview: true, ctx.CancellationToken));
                }
                return BuildResult(preview: true, groups);
            },
            readAfterCommit: (ctx, result) => {
                ctx.ThrowIfCancellationRequested();
                var systems = CollectSystems(doc, ctx, result, extraSystemIds);
                var region = captureRegion?.Invoke(ctx, result);
                return new RehearsalReadings<DuctHealResult>(result, systems, region);
            });
    }

    internal static string ComputeRecipeSha(DuctHealRequest request) =>
        RehearsalIdentityRules.ComputeRecipeSha256(new RehearsalRunRequest(RehearsalRecipeKind.DuctHeal, DuctHeal: request));

    /// <summary>
    ///     The write guard (<see cref="DuctWriteGuards" />) before any group runs. <see cref="Rehearse" /> is not guarded:
    ///     it always rolls back, and its recipe callers own their own evidence.
    /// </summary>
    internal static string? Guard(Document doc, DuctHealRequest request) =>
        DuctWriteGuards.Refusal(doc, request.Expect, Coverage(doc, request));

    /// <summary>
    ///     What a heal decides from: every element an item names and every element touching one. A cap reads the joined
    ///     ducts' cap rules (<see cref="CapSymbol" />); a join reads both ends' sizes, classes and systems, which each
    ///     element's measured connectors hold.
    /// </summary>
    internal static DuctWriteCoverage Coverage(Document doc, DuctHealRequest request) =>
        DuctSnapshots.TouchCoverage(doc, TargetElementIds(request));

    internal static IReadOnlyList<long> TargetElementIds(DuctHealRequest request) =>
        request.Groups.SelectMany(g => g.Items)
            .SelectMany(i => new[] { i.End, i.Other })
            .Select(key => long.TryParse(key?.Split(':')[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out var id) ? id : (long?)null)
            .OfType<long>()
            .Distinct()
            .ToArray();

    private static DuctHealResult BuildResult(bool preview, List<DuctHealGroupOutcome> groups) {
        var items = groups.SelectMany(g => g.Items).ToList();
        return new DuctHealResult(preview, groups, new DuctHealCounts(
            items.Count(i => i.Outcome == "planned"),
            items.Count(i => i.Outcome == "healed"),
            items.Count(i => i.Outcome == "refused")));
    }

    internal static DuctHealResult RefusedPreviewResult(DuctHealRequest request, string reason) {
        var groups = request.Groups.Select(g => new DuctHealGroupOutcome(
            g.Group,
            "refused",
            reason,
            g.Items.Select(i => Outcome(i, null, "refused", reason, null)).ToList(),
            [],
            [])).ToList();
        return BuildResult(preview: true, groups);
    }

    private static IReadOnlyList<DuctSystem> CollectSystems(
        Document doc,
        RehearsalStepContext ctx,
        DuctHealResult result,
        IReadOnlyList<long>? extraSystemIds
    ) {
        var byId = new Dictionary<long, DuctSystem>();
        void Add(MechanicalSystem? m) {
            if (m is not null && !byId.ContainsKey(m.Id.Value()))
                byId[m.Id.Value()] = DuctSnapshots.RevitSystem(m);
        }
        void AddElement(Element? element) {
            if (element is null) return;
            if (element is MechanicalSystem ms) { Add(ms); return; }
            if (element is MEPCurve curve) Add(Try(() => curve.MEPSystem as MechanicalSystem));
            foreach (var connector in DuctSnapshots.HvacConnectors(element)) {
                Add(SystemOf(connector));
                if (Partner(connector) is { } peer) Add(SystemOf(peer));
            }
        }
        foreach (var sys in result.Groups.SelectMany(g => g.SystemsAfter))
            byId[sys.Id] = sys;
        // Re-read any system present on the target ends before the heal if it still exists post-commit.
        foreach (var sys in result.Groups.SelectMany(g => g.SystemsBefore)) {
            if (!byId.ContainsKey(sys.Id))
                Add(doc.GetElement(sys.Id.ToElementId()) as MechanicalSystem);
        }
        foreach (var id in ctx.CollectTouchedElementIds())
            AddElement(doc.GetElement(id.ToElementId()));
        if (extraSystemIds is not null) {
            foreach (var id in extraSystemIds)
                Add(doc.GetElement(id.ToElementId()) as MechanicalSystem);
        }
        return byId.Values.OrderBy(s => s.Name, StringComparer.Ordinal).ThenBy(s => s.Id).ToList();
    }

    private static DuctHealGroupOutcome Group(Document doc, DuctHealGroup group, bool preview, CancellationToken cancellationToken) {
        var keys = group.Items.SelectMany(i => new[] { i.End, i.Other }).OfType<string>().Distinct().ToList();
        var before = Systems(keys.Select(k => Try(() => Find(doc, k))).OfType<Connector>());
        var outcomes = new List<DuctHealOutcome>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var diagnostics = new List<(bool IsError, string Message)>();
        try {
            using var sandbox = DocumentSandbox.BeginCommit(doc, (preview ? DocumentSandbox.TransactionNamePrefix : "") + $"Pe Heal Ducts ({group.Group})");
            var options = sandbox.Transaction.GetFailureHandlingOptions();
            _ = options.SetFailuresPreprocessor(new DelegatingFailuresPreprocessor(a => PeToolsFailureHandling.RejectErrors(a, diagnostics)));
            _ = options.SetClearAfterRollback(true);
            _ = options.SetForcedModalHandling(false);
            sandbox.Transaction.SetFailureHandlingOptions(options);
            foreach (var item in group.Items) {
                cancellationToken.ThrowIfCancellationRequested();
                outcomes.Add(seen.Add(item.Key)
                    ? Item(doc, item, preview)
                    : Outcome(item, null, "refused", "the request names this key twice", null));
            }
            if (outcomes.All(o => o.Outcome == "refused"))
                return new DuctHealGroupOutcome(group.Group, "empty", "no item passed its checks; nothing was changed", outcomes, before, before);
            sandbox.Complete();
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex) || ex is ArgumentException) {
            Log.Error(ex, "ducts.heal group {Group} failed", group.Group);
            var detail = string.Join("; ", diagnostics.Where(d => d.IsError).Select(d => d.Message));
            var reason = $"the group's transaction failed and rolled back ({ex.Message}{(detail.Length > 0 ? ": " + detail : "")})";
            var rolled = outcomes.Select(o => o.Outcome == "refused" ? o : o with { Outcome = "refused", Reason = reason, Created = [], Replaced = [] }).ToList();
            return new DuctHealGroupOutcome(group.Group, "refused", reason, rolled, before, before);
        }
        var keyElements = keys
            .Select(k => long.TryParse(k.Split(':')[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out var id) ? doc.GetElement(id.ToElementId()) : null)
            .OfType<Element>();
        var createdElements = outcomes.SelectMany(o => o.Created)
            .Select(id => doc.GetElement(id.ToElementId()))
            .OfType<Element>()
            .ToList();
        var partnerElements = createdElements
            .SelectMany(DuctSnapshots.HvacConnectors)
            .Select(Partner)
            .OfType<Connector>()
            .Select(c => c.Owner);
        var touched = keys.Select(k => Try(() => Find(doc, k)))
            .Concat(keyElements.Concat(createdElements).Concat(partnerElements).SelectMany(DuctSnapshots.HvacConnectors))
            .OfType<Connector>();
        return new DuctHealGroupOutcome(group.Group, preview ? "planned" : "healed", null, outcomes, before, Systems(touched));
    }

    private static DuctHealOutcome Item(Document doc, DuctHealItem item, bool preview) {
        // Revit creates in the active view's phase; a fitting in another phase than the run it heals is
        // filtered out of the working phase and the end reads open again (Project A: cap in Future on a New
        // Construction duct). Read before the heal: a union may replace the owner.
        var phase = Try(() => Find(doc, item.End))?.Owner.CreatedPhaseId;
        // Revit's own calculation of the end's system, read again after the item: a heal that cuts the air's way refuses.
        var system = Try(() => Find(doc, item.End).MEPSystem as MechanicalSystem)?.Id;
        var before = system is null ? null : Try(() => doc.GetElement(system) as MechanicalSystem) is { } m ? DuctSnapshots.RevitSystem(m) : null;
        // Per-item SubTransaction inside a committed inner transaction isolates failing items (not a rehearsal method).
        using var sub = new SubTransaction(doc);
        _ = sub.Start();
        try {
            var done = item.Kind switch {
                DuctHealKind.Cap => Cap(doc, item.End),
                DuctHealKind.Join when item.Other is { } other => Join(doc, item.End, other),
                DuctHealKind.Join => throw new Refused("a join names two ends"),
                _ => throw new Refused($"unknown kind {item.Kind}")
            };
            if (phase is not null)
                foreach (var made in done.Created.Select(id => doc.GetElement(id.ToElementId())).OfType<Element>())
                    if (made.CreatedPhaseId != phase) made.CreatedPhaseId = phase;
            if (before is not null) {
                doc.Regenerate();
                var after = Try(() => doc.GetElement(system) as MechanicalSystem) is { } now ? DuctSnapshots.RevitSystem(now) : null;
                if (after is not null && DuctSystemHarm.Of(before, after) is { } harm) throw new Refused(harm, done.How);
            }
            _ = sub.Commit();
            return new DuctHealOutcome(item.Key, Word(item.Kind), done.How, preview ? "planned" : "healed", null, done.Created, done.Replaced, done.Check);
        } catch (Refused r) {
            _ = sub.RollBack();
            return Outcome(item, r.How, "refused", r.Message, null);
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex) || ex is ArgumentException) {
            _ = sub.RollBack();
            return Outcome(item, null, "refused", $"Revit refused: {ex.Message}", null);
        }
    }

    private static DuctHealOutcome Outcome(DuctHealItem item, string? how, string outcome, string? reason, string? check) =>
        new(item.Key, Word(item.Kind), how, outcome, reason, [], [], check);

    private static string Word(DuctHealKind kind) => kind == DuctHealKind.Cap ? "cap" : "join";

    /// <summary>A dangling end gets its duct type's cap, faced and sized onto it.</summary>
    private static Done Cap(Document doc, string key) {
        var end = Open(doc, key);
        var owner = end.Owner;
        var takes = owner is Duct
                    || (owner is FamilyInstance fi && fi.Category?.ToBuiltInCategory() == BuiltInCategory.OST_DuctFitting
                                                   && (fi.MEPModel as MechanicalFitting)?.PartType != PartType.Cap);
        if (!takes) throw new Refused($"{key} is on a {owner.Category?.Name ?? "part"}; only a duct or a duct fitting end takes a cap", "cap");
        var system = SystemId(end);
        var symbol = CapSymbol(doc, end);
        if (!symbol.IsActive) {
            symbol.Activate();
            doc.Regenerate();
        }
        var cap = doc.Create.NewFamilyInstance(end.Origin, symbol, StructuralType.NonStructural);
        doc.Regenerate();
        var cc = First(cap);
        var want = end.CoordinateSystem.BasisZ.Negate();
        var dot = want.DotProduct(cc.CoordinateSystem.BasisZ);
        if (dot < 0.9999) {
            var axis = cc.CoordinateSystem.BasisZ.CrossProduct(want);
            if (axis.GetLength() < 1e-6) axis = cc.CoordinateSystem.BasisX;
            ElementTransformUtils.RotateElement(doc, cap.Id, Line.CreateUnbound(end.Origin, axis.Normalize()), Math.Acos(Math.Max(-1, Math.Min(1, dot))));
            doc.Regenerate();
            cc = First(cap);
        }
        if (end.Shape == ConnectorProfileType.Rectangular) {
            var bx = cc.CoordinateSystem.BasisX;
            var tx = end.CoordinateSystem.BasisX;
            var ax = end.CoordinateSystem.BasisZ;
            var roll = Math.Atan2(bx.CrossProduct(tx).DotProduct(ax.Negate()), bx.DotProduct(tx));
            if (Math.Abs(roll) > 1e-4) {
                ElementTransformUtils.RotateElement(doc, cap.Id, Line.CreateUnbound(end.Origin, ax), roll);
                doc.Regenerate();
            }
        }
        void Set(string name, double value) {
            if (cap.LookupParameter(name) is { IsReadOnly: false, StorageType: StorageType.Double } p) _ = p.Set(value);
        }
        if (end.Shape == ConnectorProfileType.Round) {
            Set("Duct Radius", end.Radius);
            Set("Duct Diameter", end.Radius * 2);
        } else {
            Set("Width", end.Width);
            Set("Height", end.Height);
            Set("Duct Width", end.Width);
            Set("Duct Height", end.Height);
        }
        doc.Regenerate();
        cc = First(cap);
        cc.ConnectTo(end);
        doc.Regenerate();
        cc = First(cap);
        end = Find(doc, key);
        var problems = new List<string>();
        if (!cc.IsConnectedTo(end)) problems.Add("the cap is not connected to the end");
        problems.AddRange(SizeProblems(Dims(cc), Dims(end), "the cap"));
        var off = Inches(cc.Origin.DistanceTo(end.Origin));
        if (off > CheckTolIn) problems.Add($"the cap sits {off:0.###} in off the end");
        if (system is { } s && SystemId(end) != s) problems.Add("the end left its system");
        if (problems.Count > 0) throw new Refused("post-check failed: " + string.Join("; ", problems), "cap");
        return new Done("cap", [cap.Id.Value()], [], $"cap {Size(Dims(cc))} on {Size(Dims(end))}, {off:0.###} in off, {SystemName(end)}");
    }

    private static FamilySymbol CapSymbol(Document doc, Connector end) {
        const RoutingPreferenceRuleGroupType caps = RoutingPreferenceRuleGroupType.Caps;
        bool Has(DuctType? t) => t is not null && t.Shape == end.Shape && t.RoutingPreferenceManager.GetNumberOfRules(caps) > 0;
        var own = end.Owner is Duct d ? doc.GetElement(d.GetTypeId()) as DuctType : null;
        // A fitting's end takes the cap of a duct it already joins. The write guard measures exactly these ducts' cap rules
        // (DuctSnapshots.TargetState `caps`, over the end and its neighbours), so a document-wide pick of any duct type
        // would be a decision input no expectation covers (raze MAP R4): with no joined duct carrying one, a person picks.
        var type = Has(own)
            ? own
            : Neighbours(end.Owner).OfType<Duct>().Select(x => doc.GetElement(x.GetTypeId()) as DuctType).FirstOrDefault(Has);
        if (type is null) throw new Refused($"no {end.Shape} duct this end is or joins carries a Caps routing rule; a person picks the cap", "cap");
        return doc.GetElement(type.RoutingPreferenceManager.GetRule(caps, 0).MEPPartId) as FamilySymbol
               ?? throw new Refused($"duct type {type.Name}'s Caps rule names no family type", "cap");
    }

    /// <summary>Two open ends of one size, class and system: connect when coincident, else union two ducts or extend the duct.</summary>
    private static Done Join(Document doc, string keyA, string keyB) {
        var a = Open(doc, keyA);
        var b = Open(doc, keyB);
        if (a.Owner.Id == b.Owner.Id) throw new Refused("both ends are on one element");
        foreach (var c in new[] { a, b })
            if (c.Owner.Category?.ToBuiltInCategory() == BuiltInCategory.OST_MechanicalEquipment)
                throw new Refused($"{c.Owner.Id.Value()} is equipment; a join there splits or merges systems and is a person's");
        if (a.Shape != b.Shape) throw new Refused("the ends differ in shape; a transition is a person's");
        var dims = Dims(a);
        if (SizeProblems(Dims(b), dims, "the ends").Any()) throw new Refused($"the ends differ in size ({Size(dims)} and {Size(Dims(b))}); a transition is a person's");
        if (a.DuctSystemType != b.DuctSystemType) throw new Refused($"the ends are {a.DuctSystemType} and {b.DuctSystemType}; a person joins across classifications");
        var (sa, sb) = (SystemId(a), SystemId(b));
        if (sa is not null && sb is not null && sa != sb) throw new Refused("the ends are on different systems; joining them merges systems and is a person's");
        var system = sa ?? sb;
        var gap = Inches(a.Origin.DistanceTo(b.Origin));
        var (ida, idb) = (a.Owner.Id.Value(), b.Owner.Id.Value());
        string how;
        var created = new List<long>();
        if (gap <= CoincidentIn) {
            how = "connect";
            a.ConnectTo(b);
        } else {
            if (gap > JoinGapIn) throw new Refused($"the ends are {gap:0.##} in apart, past the {JoinGapIn} in heal limit; a person's");
            var za = a.CoordinateSystem.BasisZ;
            var r = b.Origin - a.Origin;
            if (za.DotProduct(b.CoordinateSystem.BasisZ) > -OpposedCos || r.DotProduct(za) <= 0)
                throw new Refused("the ends do not face each other");
            var lateral = Inches((r - za.Multiply(r.DotProduct(za))).GetLength());
            if (lateral > CheckTolIn) throw new Refused($"the ends are {lateral:0.##} in off one axis; a person's");
            if (a.Shape == ConnectorProfileType.Rectangular && Math.Abs(a.CoordinateSystem.BasisX.DotProduct(b.CoordinateSystem.BasisX)) < OpposedCos)
                throw new Refused("the rectangular ends are rolled against each other");
            if (a.Owner is Duct && b.Owner is Duct) {
                how = "union";
                Unpinned(how, a.Owner, b.Owner);
                created.Add(doc.Create.NewUnionFitting(a, b).Id.Value());
            } else if (a.Owner is Duct || b.Owner is Duct) {
                how = "extend";
                var (move, onto, key) = a.Owner is Duct ? (a, b, keyA) : (b, a, keyB);
                Unpinned(how, move.Owner);
                Extend((Duct)move.Owner, move, onto.Origin);
                Find(doc, key).ConnectTo(onto);
            } else {
                throw new Refused($"a {gap:0.##} in gap between two parts has no duct to extend; a person's");
            }
        }
        doc.Regenerate();
        var replaced = new[] { ida, idb }.Where(id => doc.GetElement(id.ToElementId()) is null).ToList();
        // The joint as it now stands: the two connector pairs to check (one for connect and extend, two through a union).
        List<(Connector X, Connector? Y)> pairs = how == "union"
            ? DuctSnapshots.HvacConnectors(doc.GetElement(created[0].ToElementId())).Select(u => (u, Partner(u))).ToList()
            : [(Find(doc, keyA), Find(doc, keyB))];
        var problems = new List<string>();
        foreach (var (x, y) in pairs) {
            if (y is null || !x.IsConnectedTo(y)) {
                problems.Add($"{x.Owner.Id.Value()}:{x.Id} is not connected");
                continue;
            }
            problems.AddRange(SizeProblems(Dims(x), dims, "the joint"));
            problems.AddRange(SizeProblems(Dims(y), dims, "the joint"));
            var off = Inches(x.Origin.DistanceTo(y.Origin));
            if (off > CheckTolIn) problems.Add($"the joint is {off:0.###} in open");
            if (SystemId(x) is var s && s != SystemId(y)) problems.Add("the two sides are on different systems");
            else if (system is { } before && s != before) problems.Add("the joint left its system");
            if (how == "union" && !replaced.Contains(y.Owner.Id.Value()) && y.Owner.Id.Value() is var id && id != ida && id != idb)
                created.Add(id);
        }
        if (problems.Count > 0) throw new Refused("post-check failed: " + string.Join("; ", problems), how);
        return new Done(how, created, replaced, $"{how} {Size(dims)}, {gap:0.###} in gap closed, {SystemName(pairs[0].X)}");
    }

    /// <summary>A heal that moves or replaces an element refuses a pinned one; a cap or a coincident connect moves nothing.</summary>
    private static void Unpinned(string how, params Element[] moved) {
        // Pin is user intent: Naviate's unpin, heal, repin was rejected (counsel 2026-10-22); the person unpins.
        foreach (var e in moved)
            if (e.Pinned) throw new Refused($"{e.Id.Value()} is pinned; unpin it to heal", how);
    }

    private static void Extend(Duct duct, Connector end, XYZ onto) {
        if (duct.Location is not LocationCurve { Curve: Line line } location) throw new Refused($"duct {duct.Id.Value()} is not straight", "extend");
        var atStart = end.Origin.DistanceTo(line.GetEndPoint(0)) < end.Origin.DistanceTo(line.GetEndPoint(1));
        var anchor = line.GetEndPoint(atStart ? 1 : 0);
        var dir = (line.GetEndPoint(atStart ? 0 : 1) - anchor).Normalize();
        var to = anchor + dir.Multiply((onto - anchor).DotProduct(dir));
        location.Curve = atStart ? Line.CreateBound(to, anchor) : Line.CreateBound(anchor, to);
        duct.Document.Regenerate();
    }

    private static Connector? Partner(Connector c) =>
        c.IsConnected ? c.AllRefs.Cast<Connector>().FirstOrDefault(r => r.Owner.Id != c.Owner.Id && r.ConnectorType == ConnectorType.End) : null;

    private static IEnumerable<Element> Neighbours(Element e) =>
        DuctSnapshots.HvacConnectors(e).Where(c => c.IsConnected).Select(Partner).OfType<Connector>().Select(c => c.Owner);

    private static Connector Find(Document doc, string key) {
        var parts = key.Split(':');
        if (parts.Length != 2 || !long.TryParse(parts[0], out var id) || !int.TryParse(parts[1], out var index))
            throw new Refused($"'{key}' is not an elementId:connector key");
        var e = doc.GetElement(id.ToElementId()) ?? throw new Refused($"element {id} is not in the document");
        return DuctSnapshots.HvacConnectors(e).FirstOrDefault(c => c.Id == index) ?? throw new Refused($"element {id} has no duct connector {index}");
    }

    private static Connector Open(Document doc, string key) {
        var c = Find(doc, key);
        if (c.ConnectorType != ConnectorType.End) throw new Refused($"{key} is not an end connector");
        if (c.IsConnected) throw new Refused($"{key} is already connected");
        return c;
    }

    private static Connector First(FamilyInstance fi) =>
        DuctSnapshots.HvacConnectors(fi).FirstOrDefault() ?? throw new Refused($"the cap family {fi.Symbol.FamilyName} has no duct connector", "cap");

    private static (ConnectorProfileType Shape, double W, double H) Dims(Connector c) =>
        c.Shape == ConnectorProfileType.Round
            ? (c.Shape, Inches(c.Radius * 2), Inches(c.Radius * 2))
            : (c.Shape, Inches(c.Width), Inches(c.Height));

    private static IEnumerable<string> SizeProblems((ConnectorProfileType Shape, double W, double H) x, (ConnectorProfileType Shape, double W, double H) want, string what) {
        if (x.Shape != want.Shape) yield return $"{what} is {x.Shape}, not {want.Shape}";
        else if (Math.Abs(x.W - want.W) > SizeTolIn || Math.Abs(x.H - want.H) > SizeTolIn) yield return $"{what} is {Size(x)}, not {Size(want)}";
    }

    private static string Size((ConnectorProfileType Shape, double W, double H) d) =>
        d.Shape == ConnectorProfileType.Round ? $"{d.W:0.##} in round" : $"{d.W:0.##}x{d.H:0.##} in";

    private static double Inches(double feet) => feet * 12;

    private static long? SystemId(Connector c) => Try(() => c.MEPSystem?.Id.Value());

    private static string SystemName(Connector c) => Try(() => c.MEPSystem?.Name) is { } n ? $"system {n}" : "no system";

    private static MechanicalSystem? SystemOf(Connector c) =>
        Try(() => c.MEPSystem as MechanicalSystem)
        ?? Try(() => (c.Owner as MEPCurve)?.MEPSystem as MechanicalSystem);

    private static List<DuctSystem> Systems(IEnumerable<Connector> connectors) =>
        connectors.Select(SystemOf).OfType<MechanicalSystem>()
            .GroupBy(m => m.Id.Value()).Select(g => g.First())
            .OrderBy(m => m.Name, StringComparer.Ordinal)
            .Select(DuctSnapshots.RevitSystem)
            .ToList();

    private static T? Try<T>(Func<T?> read) {
        try {
            return read();
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex) || ex is Refused) {
            return default;
        }
    }
}
