using System.Diagnostics;
using Autodesk.Revit.DB.ExtensibleStorage;
using Autodesk.Revit.DB.ExternalService;
using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.DocumentData.Parameters;
using Pe.Shared.RevitData.Ducts;
using System.Globalization;
using DuctShape = Pe.Shared.RevitData.Ducts.DuctShape;

namespace Pe.Revit.Ducts;

public static class DuctSnapshots {
    private const double RevitDefaultRoughnessFt = 0.0003;

    private static readonly IReadOnlyDictionary<Guid, DuctLossMethod> LossServers = new Dictionary<Guid, DuctLossMethod> {
        [new Guid("76eff5da-2e71-45f7-b940-cc5716328ba0")] = DuctLossMethod.NotDefined,
        [new Guid("8baf7d75-8b9b-46d0-b8ce-3ad1c19e6b19")] = DuctLossMethod.AshraeTable,
        [DuctLossEntities.SpecificCoefficient] = DuctLossMethod.SpecificCoefficient,
        [DuctLossEntities.SpecificLoss] = DuctLossMethod.SpecificLoss,
        [DuctLossResult.ServerId] = DuctLossMethod.PeServer
    };

    internal static readonly List<BuiltInCategory> WalkCategories = [
        BuiltInCategory.OST_DuctCurves, BuiltInCategory.OST_FlexDuctCurves, BuiltInCategory.OST_DuctFitting,
        BuiltInCategory.OST_DuctAccessory, BuiltInCategory.OST_DuctTerminal, BuiltInCategory.OST_MechanicalEquipment
    ];

    private const int DefaultMaxHops = 2000;
    private const int CandidateCap = 64;

    private sealed record Reader(
        Document Doc,
        DuctParameterSlots Slots,
        Dictionary<Guid, Schema?> Schemas,
        bool Network,
        IReadOnlyDictionary<long, string> PhaseNames);

    public static DuctSnapshotData Snapshot(Document doc, DuctParameterSlotOverrides? overrides = null, DuctSnapshotSelector? selector = null, bool metadataOnly = false) =>
        SnapshotCore(doc, overrides, selector, metadataOnly, null);

    internal static DuctSnapshotData SnapshotWithPeers(Document doc, DuctSnapshotSelector selector, Func<Connector, IEnumerable<Connector>> peers, Action<MechanicalSystem, string>? beforeSeedRead = null) =>
        SnapshotCore(doc, null, selector, false, peers, beforeSeedRead);

    private static DuctSnapshotData SnapshotCore(Document doc, DuctParameterSlotOverrides? overrides, DuctSnapshotSelector? selector, bool metadataOnly, Func<Connector, IEnumerable<Connector>>? peers, Action<MechanicalSystem, string>? beforeSeedRead = null) {
        var (_, read, replacement) = DuctApplier.ReadStoreState(doc);
        var (store, storeError) = read;
        var slots = (overrides ?? new DuctParameterSlotOverrides()).Resolve();
        var clock = Stopwatch.StartNew();
        var readAt = DateTimeOffset.UtcNow;
        List<Element> Of(BuiltInCategory category) => new FilteredElementCollector(doc)
            .OfCategory(category).WhereElementIsNotElementType().ToElements().ToList();

        var levels = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>()
            .OrderBy(l => l.ProjectElevation)
            .Select(l => new DuctLevel(l.Id.Value(), l.Name, R(l.ProjectElevation)))
            .ToList();

        // FOOTGUN: With network calculations enabled, reading Connector.Flow can crash Revit 2025 with an uncatchable access violation.
        var network = NetworkCalculations(doc);
        var phases = doc.Phases.Cast<Phase>().ToList();
        var phaseNames = phases.ToDictionary(ph => ph.Id.Value(), ph => ph.Name);
        var schemas = LossSchemas();
        var reader = new Reader(doc, slots, schemas, network, phaseNames);
        var tolerances = DuctHealth.Tolerances(selector);
        DuctSnapshotData Stamped(DuctSnapshotData data) => data with { Document = data.Document with { ElapsedMs = clock.ElapsedMilliseconds } };

        if (selector is { Kind: not (DuctSelectorKind.Document or DuctSelectorKind.Systems) }) {
            List<DuctNode> rawNodes;
            List<DuctSegment> rawSegments;
            DuctWalk? walk = null;
            List<DuctSystem> rawSystems = [];
            if (selector.Kind == DuctSelectorKind.From) {
                (rawNodes, rawSegments, walk) = Walk(reader, selector, peers);
                rawNodes.AddRange(InlineParts(reader, rawNodes, rawSegments, DuctWalkReason.Walked));
                rawNodes.Sort((a, b) => a.Id.CompareTo(b.Id));
                rawSegments.Sort((a, b) => a.Id.CompareTo(b.Id));
            }
            else if (selector.Kind == DuctSelectorKind.Roster) {
                rawNodes = Of(BuiltInCategory.OST_MechanicalEquipment).Where(e => HvacConnectors(e).Any())
                    .Select(e => Node(e, DuctNodeKind.Equipment, slots, schemas, network, metadataOnly))
                    .Concat(Of(BuiltInCategory.OST_DuctTerminal).Select(e => Node(e, DuctNodeKind.Terminal, slots, schemas, network, metadataOnly)))
                    .ToList();
                rawSegments = [];
                rawSystems = AirSystems(doc)
                    .Select(m => new DuctSystem(m.Id.Value(), m.Name, m.SystemType.ToString(), null,
                        Try(() => m.BaseEquipment?.Id.Value()), Try(() => m.BaseEquipmentConnector?.Id), null, [], []))
                    .ToList();
            }
            else (rawNodes, rawSegments) = Selected(reader, selector);
            var rawIssues = selector.Kind == DuctSelectorKind.From
                ? Health(reader, rawNodes, rawSegments, tolerances, bounded: true)
                : DuctHealth.Assess(rawNodes, rawSegments, tolerances, measure: false);
            List<Element> RawOf(DuctNodeKind kind) => rawNodes.Where(n => n.Kind == kind)
                .Select(n => doc.GetElement(n.Id.ToElementId())).OfType<Element>().ToList();
            var ungrouped = new Dictionary<long, IReadOnlyList<string>>();
            return Stamped(WithWriteTargets(new DuctSnapshotData(
                new DuctDocument(doc.Title, readAt, 0, network),
                DuctCoordinateEncoding.NativeDouble,
                levels, [], rawNodes, rawSegments, [], rawIssues, [], rawSystems,
                slots, store, storeError,
                new DuctPhases(phases.Select(ph => ph.Name).ToList(), PhaseViews(doc, phaseNames)),
                AirflowCandidates(RawOf(DuctNodeKind.Terminal), ungrouped),
                AirflowCandidates(RawOf(DuctNodeKind.Equipment), ungrouped),
                Walk: walk,
                Tolerances: tolerances,
                StoreReplacement: replacement,
                Evidence: Evidence(doc, selector, rawNodes, rawSegments, [], rawIssues)), doc, RawOf(DuctNodeKind.Equipment)));
        }

        List<DuctSegment> segments;
        var nodes = new List<DuctNode>();
        List<Element> terminalElements, equipment;
        List<DuctSystem> systems;
        DuctReach? reach = null;
        if (selector is { Kind: DuctSelectorKind.Systems }) {
            var (named, members, completeness) = SystemMembers(doc, selector, peers, beforeSeedRead);
            reach = completeness;
            segments = [];
            foreach (var e in members) Build(reader, e, null, nodes, segments);
            nodes.AddRange(InlineParts(reader, nodes, segments, null));
            terminalElements = members.Where(e => CategoryOf(e) == BuiltInCategory.OST_DuctTerminal).ToList();
            equipment = members.Where(e => CategoryOf(e) == BuiltInCategory.OST_MechanicalEquipment).ToList();
            systems = named.Select(RevitSystem).ToList();
        } else {
            segments = Of(BuiltInCategory.OST_DuctCurves).Concat(Of(BuiltInCategory.OST_FlexDuctCurves))
                .OfType<MEPCurve>().Select(c => Segment(doc, c, network) with { PhaseCreated = PhaseOf(c, true, phaseNames), PhaseDemolished = PhaseOf(c, false, phaseNames) }).ToList();
            DuctNode Phased(DuctNode n, Element e) => n with { PhaseCreated = PhaseOf(e, true, phaseNames), PhaseDemolished = PhaseOf(e, false, phaseNames) };
            nodes.AddRange(Of(BuiltInCategory.OST_DuctFitting).Select(e => Phased(Node(e, Fitting(e), slots, schemas, network), e)));
            nodes.AddRange(Of(BuiltInCategory.OST_DuctAccessory).Select(e => Phased(Node(e, DuctNodeKind.Accessory, slots, schemas, network), e)));
            terminalElements = Of(BuiltInCategory.OST_DuctTerminal);
            nodes.AddRange(terminalElements.Select(e => Phased(Node(e, DuctNodeKind.Terminal, slots, schemas, network), e)));
            equipment = Of(BuiltInCategory.OST_MechanicalEquipment).Where(e => HvacConnectors(e).Any()).ToList();
            nodes.AddRange(equipment.Select(e => Phased(Node(e, DuctNodeKind.Equipment, slots, schemas, network), e)));
            systems = AirSystems(doc).Select(RevitSystem).ToList();
        }

        var analysis = DuctNetwork.Analyze(nodes, segments);
        var issues = Health(reader, analysis.Nodes, analysis.Segments, tolerances, bounded: selector is { Kind: DuctSelectorKind.Systems });
        var groups = DuctHealth.Index(analysis.Groups, analysis.Nodes, analysis.Segments, issues);
        var groupsOf = analysis.Nodes.Where(n => n.Kind == DuctNodeKind.Terminal && n.GroupId is not null)
            .ToDictionary(n => n.Id, n => (IReadOnlyList<string>)[n.GroupId!]);
        var rootedBy = analysis.Groups.SelectMany(g => g.RootIds.Select(id => (id, g.Id)))
            .GroupBy(x => x.id).ToDictionary(x => x.Key, x => (IReadOnlyList<string>)x.Select(y => y.Id).ToList());
        return Stamped(WithWriteTargets(new DuctSnapshotData(
            new DuctDocument(doc.Title, readAt, 0, network),
            DuctCoordinateEncoding.NativeDouble,
            levels,
            groups,
            analysis.Nodes,
            analysis.Segments,
            analysis.Flows,
            issues,
            Layers(analysis, groups, issues, systems, slots),
            systems,
            slots,
            store,
            storeError,
            new DuctPhases(phases.Select(ph => ph.Name).ToList(), PhaseViews(doc, phaseNames)),
            AirflowCandidates(terminalElements, groupsOf),
            AirflowCandidates(equipment, rootedBy),
            Tolerances: tolerances,
            Reach: reach,
            StoreReplacement: replacement,
            Evidence: Evidence(doc, selector, nodes, segments, systems, issues)), doc, equipment));
    }

    private static DuctEvidence Evidence(Document doc, DuctSnapshotSelector? selector, IEnumerable<DuctNode> nodes, IEnumerable<DuctSegment> segments,
        IEnumerable<DuctSystem> systems, IEnumerable<DuctIssue> issues) =>
        DuctWritePreflight.Read(doc, selector?.Kind is null or DuctSelectorKind.Document or DuctSelectorKind.Roster
            ? []
            : nodes.Select(n => n.Id).Concat(segments.Select(x => x.Id)).Concat(systems.Select(x => x.Id))
                .Concat(issues.SelectMany(i => i.Near is { } near
                    ? near.Ports.Select(x => x.ElementId).Concat(near.Faces.Select(x => x.ElementId)).Concat(near.Bodies.Select(x => x.SegmentId))
                    : [])));

    private static IReadOnlyList<DuctIssue> Health(Reader r, IReadOnlyList<DuctNode> nodes, IReadOnlyList<DuctSegment> segments, DuctHealthTolerances tolerances, bool bounded) {
        if (!bounded) return DuctHealth.Assess(nodes, segments, tolerances);
        var have = nodes.Select(n => n.Id).Concat(segments.Select(s => s.Id)).ToHashSet();
        var context = new Dictionary<long, Element>();
        void Reach(Element? e) {
            if (e is not null && Walkable(e) && !have.Contains(e.Id.Value())) context.TryAdd(e.Id.Value(), e);
        }
        var box = new XYZ(1, 1, 1) * (tolerances.CandidateBoxIn / 12 + 1);
        var ends = nodes.Where(n => n.Kind != DuctNodeKind.Cap).SelectMany(n => n.Connectors)
            .Concat(segments.SelectMany(s => s.Connectors)).ToList();
        var boxes = new List<ElementFilter>();
        foreach (var c in ends) {
            if (DuctPeer.ElementTargetOf(c) is { } to) {
                if (!have.Contains(to.ElementId)) Reach(r.Doc.GetElement(to.ElementId.ToElementId()));
                continue;
            }
            if (!DuctPeer.IsVacant(c) || c.Point.Length != 3) continue;
            var origin = new XYZ(c.Point[0], c.Point[1], c.Point[2]);
            boxes.Add(new BoundingBoxIntersectsFilter(new Outline(origin - box, origin + box)));
        }
        if (boxes.Count > 0)
            foreach (var hit in new FilteredElementCollector(r.Doc)
                         .WherePasses(new ElementMulticategoryFilter(WalkCategories))
                         .WhereElementIsNotElementType()
                         .WhereElementIsViewIndependent()
                         .WherePasses(boxes.Count == 1 ? boxes[0] : new LogicalOrFilter(boxes)))
                Reach(hit);
        var contextNodes = new List<DuctNode>();
        var contextSegments = new List<DuctSegment>();
        foreach (var e in context.Values.OrderBy(e => e.Id.Value())) Build(r, e, null, contextNodes, contextSegments);
        return DuctHealth.Assess(nodes, segments, tolerances, contextNodes, contextSegments);
    }

    private static List<DuctNode> InlineParts(Reader r, IReadOnlyList<DuctNode> nodes, IReadOnlyList<DuctSegment> segments, string? reason) {
        var have = nodes.Select(n => n.Id).ToHashSet();
        return DuctHealth.Inline(FloatingParts(r, reason).Where(n => !have.Contains(n.Id)).ToList(), segments).Select(x => x.Part).ToList();
    }

    private static List<DuctNode> FloatingParts(Reader r, string? reason) {
        var floating = new List<DuctNode>();
        foreach (var e in new FilteredElementCollector(r.Doc)
                     .WherePasses(new ElementMulticategoryFilter([BuiltInCategory.OST_DuctAccessory, BuiltInCategory.OST_DuctFitting]))
                     .WhereElementIsNotElementType()) {
            var ports = HvacConnectors(e).ToList();
            if (ports.Count != 2 || ports.Any(c => Try(() => (bool?)c.IsConnected) != false)) continue;
            Build(r, e, reason, floating, []);
        }
        return floating;
    }

    private static IEnumerable<MechanicalSystem> AirSystems(Document doc) =>
        new FilteredElementCollector(doc).OfClass(typeof(MechanicalSystem)).Cast<MechanicalSystem>()
            .Where(m => m.SystemType is DuctSystemType.SupplyAir or DuctSystemType.ReturnAir or DuctSystemType.ExhaustAir)
            .OrderBy(m => m.Name, StringComparer.Ordinal);

    private static (List<MechanicalSystem> Systems, List<Element> Members, DuctReach Reach) SystemMembers(Document doc, DuctSnapshotSelector selector, Func<Connector, IEnumerable<Connector>>? readPeers, Action<MechanicalSystem, string>? beforeSeedRead) {
        var ids = selector.SystemIds ?? throw new ArgumentException("selector.systemIds is required for kind systems");
        if (ids.Count == 0) throw new ArgumentException("selector.systemIds names no system.");
        var systems = ids.Distinct().Select(id =>
                doc.GetElement(id.ToElementId()) as MechanicalSystem
                ?? throw new ArgumentException($"Element {id} is not a duct system in this document."))
            .OrderBy(m => m.Name, StringComparer.Ordinal).ToList();
        var members = new Dictionary<long, Element>();
        var queue = new Queue<Element>();
        var uncoveredPeers = new List<DuctUncoveredPeer>();
        void Reach(Element? e) {
            if (e is null || !Walkable(e) || members.ContainsKey(e.Id.Value())) return;
            var equipment = CategoryOf(e) == BuiltInCategory.OST_MechanicalEquipment;
            if (equipment && !HvacConnectors(e).Any()) return;
            members[e.Id.Value()] = e;
            if (!equipment) queue.Enqueue(e);
        }
        void Seed(MechanicalSystem system, string member, Action read) {
            try { beforeSeedRead?.Invoke(system, member); read(); }
            catch (Exception ex) when (MepConnectors.IsRevitFailure(ex)) {
                uncoveredPeers.Add(new(new DuctRef(system.Id.Value(), -1), DuctUncoveredPeerReason.ReadFailed));
            }
        }
        foreach (var m in systems) {
            Seed(m, nameof(m.DuctNetwork), () => { foreach (Element e in m.DuctNetwork ?? new ElementSet()) Reach(e); });
            Seed(m, nameof(m.Elements), () => { foreach (Element e in m.Elements ?? new ElementSet()) Reach(e); });
            Seed(m, nameof(m.BaseEquipment), () => Reach(m.BaseEquipment));
        }
        while (queue.Count > 0) {
            var element = queue.Dequeue();
            foreach (var port in HvacConnectors(element)) {
                PeerClassification classified;
                try { classified = ClassifyPeer(port, Walkable, readPeers); }
                catch (Exception ex) when (MepConnectors.IsRevitFailure(ex)) {
                    uncoveredPeers.Add(new(new DuctRef(element.Id.Value(), port.Id), DuctUncoveredPeerReason.ReadFailed));
                    continue;
                }
                switch (classified.Peer.Kind) {
                    case DuctPeerKind.Vacant:
                        break;
                    case DuctPeerKind.Unresolved:
                        uncoveredPeers.Add(new(new DuctRef(element.Id.Value(), port.Id), DuctUncoveredPeerReason.Unresolved));
                        break;
                    case DuctPeerKind.Excluded:
                        uncoveredPeers.Add(new(new DuctRef(element.Id.Value(), port.Id), DuctUncoveredPeerReason.Excluded));
                        break;
                    case DuctPeerKind.Element:
                        foreach (var peer in classified.WalkablePeers) Reach(peer.Owner);
                        break;
                }
            }
        }
        uncoveredPeers.Sort(CompareUncoveredPeer);
        return (systems, members.Values.OrderBy(e => e.Id.Value()).ToList(), new DuctReach(uncoveredPeers));
    }

    private static DuctSnapshotData WithWriteTargets(DuctSnapshotData data, Document doc, IReadOnlyList<Element> equipment) {
        var slots = data.Slots;
        var members = new Dictionary<ElementId, IList<Element>>();
        IList<Element> MembersOf(FamilySymbol type) =>
            members.TryGetValue(type.Id, out var found) ? found : members[type.Id] = ParameterValueApplier.PlacedUnits(type);
        DuctWriteTargetState State(Element e) {
            if (slots.RequiredEsp is null) return DuctWriteTargetState.Unset;
            var parameter = ParameterValueApplier.FindOnUnitOrType(e, slots.RequiredEsp);
            var state = DuctApplier.TargetState(parameter, SpecTypeId.HvacPressure);
            return state == DuctWriteTargetState.Present && parameter!.Element is FamilySymbol type && MembersOf(type).Count > 1
                ? DuctWriteTargetState.SharedType
                : state;
        }
        return data with {
            ParameterCohorts = equipment.SelectMany(e => new[] { slots.RequiredEsp, slots.FanFlow }.OfType<string>().Distinct()
                .Select(name => DuctApplier.ParameterCohort(doc, e.Id.Value(), name, data.Document.ReadAt.ToString("O"), MembersOf)))
                .OfType<DuctFanParameterCohort>().GroupBy(c => (c.Parameter, c.Owner)).Select(g => g.First()).ToList(),
            RequiredEspTargets = equipment.Select(e => new DuctWriteTarget(e.Id.Value(), State(e))).ToList()
        };
    }

    private static (List<DuctNode> Nodes, List<DuctSegment> Segments) Selected(Reader r, DuctSnapshotSelector selector) {
        var nodes = new List<DuctNode>();
        var segments = new List<DuctSegment>();
        foreach (var id in (selector.Ids ?? throw new ArgumentException("selector.ids is required for kind ids")).Distinct().OrderBy(id => id)) {
            var e = r.Doc.GetElement(id.ToElementId()) ?? throw new ArgumentException($"Element {id} does not exist in this document.");
            if (!Walkable(e)) throw new ArgumentException($"Element {id} is {e.Category?.Name ?? e.GetType().Name}, not a duct, flex, fitting, accessory, terminal or mechanical equipment.");
            Build(r, e, null, nodes, segments);
        }
        return (nodes, segments);
    }

    private static (List<DuctNode> Nodes, List<DuctSegment> Segments, DuctWalk Walk) Walk(Reader r, DuctSnapshotSelector s, Func<Connector, IEnumerable<Connector>>? readPeers) {
        var clock = Stopwatch.StartNew();
        var startId = s.UnitId ?? throw new ArgumentException("selector.unitId is required for kind from");
        var start = r.Doc.GetElement(startId.ToElementId()) ?? throw new ArgumentException($"Element {startId} does not exist in this document.");
        if (!Walkable(start)) throw new ArgumentException($"Element {startId} is {start.Category?.Name ?? start.GetType().Name}, not a duct, flex, fitting, accessory, terminal or mechanical equipment.");
        var startPorts = HvacConnectors(start).Where(c => s.PortIndex is not { } p || c.Id == p).ToList();
        if (startPorts.Count == 0) throw new ArgumentException($"Element {startId} has no HVAC port{(s.PortIndex is { } p ? $" {p}" : "")}.");
        var maxHops = s.MaxHops ?? DefaultMaxHops;
        var boxFt = DuctHealth.Tolerances(s).CandidateBoxIn / 12;

        var reached = new Dictionary<long, Element> { [startId] = start };
        var candidates = new Dictionary<long, Element>();
        var openEnds = new List<DuctOpenEnd>();
        var uncoveredPeers = new List<DuctUncoveredPeer>();
        var queue = new Queue<(Element Element, IReadOnlyList<Connector> Ports, int Hop)>();
        queue.Enqueue((start, startPorts, 0));
        var hops = 0;
        var truncated = false;
        while (queue.Count > 0) {
            var (e, ports, hop) = queue.Dequeue();
            hops = Math.Max(hops, hop);
            foreach (var port in ports) {
                var classified = Try(() => (PeerClassification?)ClassifyPeer(port, Walkable, readPeers));
                if (classified is null) {
                    truncated = true;
                    uncoveredPeers.Add(new(new DuctRef(e.Id.Value(), port.Id), DuctUncoveredPeerReason.ReadFailed));
                    continue;
                }
                switch (classified.Value.Peer.Kind) {
                    case DuctPeerKind.Vacant:
                        openEnds.Add(OpenEnd(r, port, boxFt, candidates, ref truncated));
                        continue;
                    case DuctPeerKind.Unresolved:
                        uncoveredPeers.Add(new(new DuctRef(e.Id.Value(), port.Id), DuctUncoveredPeerReason.Unresolved));
                        continue;
                    case DuctPeerKind.Excluded:
                        uncoveredPeers.Add(new(new DuctRef(e.Id.Value(), port.Id), DuctUncoveredPeerReason.Excluded));
                        continue;
                }
                foreach (var peer in classified.Value.WalkablePeers) {
                    var owner = peer.Owner;
                    var id = owner.Id.Value();
                    if (reached.ContainsKey(id)) continue;
                    if (hop + 1 > maxHops) {
                        truncated = true;
                        continue;
                    }
                    reached[id] = owner;
                    hops = Math.Max(hops, hop + 1);
                    var ownerPorts = HvacConnectors(owner).ToList();
                    if (PassesThrough(owner, ownerPorts)) queue.Enqueue((owner, ownerPorts, hop + 1));
                }
            }
        }

        var nodes = new List<DuctNode>();
        var segments = new List<DuctSegment>();
        foreach (var e in reached.Values.OrderBy(e => e.Id.Value())) Build(r, e, DuctWalkReason.Walked, nodes, segments);
        foreach (var e in candidates.Values.Where(c => !reached.ContainsKey(c.Id.Value())).OrderBy(e => e.Id.Value())) Build(r, e, DuctWalkReason.OpenEndCandidate, nodes, segments);
        nodes.Sort((a, b) => a.Id.CompareTo(b.Id));
        segments.Sort((a, b) => a.Id.CompareTo(b.Id));
        openEnds.Sort((a, b) => a.ElementId != b.ElementId ? a.ElementId.CompareTo(b.ElementId) : a.Connector.CompareTo(b.Connector));
        uncoveredPeers.Sort(CompareUncoveredPeer);
        return (nodes, segments, new DuctWalk(startId, hops, reached.Count, openEnds.Count, openEnds, truncated, clock.ElapsedMilliseconds, uncoveredPeers));
    }

    private static bool PassesThrough(Element owner, IReadOnlyCollection<Connector> ports) =>
        CategoryOf(owner) switch {
            BuiltInCategory.OST_DuctTerminal => false,
            BuiltInCategory.OST_MechanicalEquipment => ports.Count <= 2,
            _ => true
        };

    internal static bool NetworkCalculations(Document doc) {
#if REVIT2023
        return false;
#else
        return DuctSettings.GetDuctSettings(doc).NetworkBasedCalculations;
#endif
    }

    private static int CompareUncoveredPeer(DuctUncoveredPeer a, DuctUncoveredPeer b) {
        var cmp = a.Ref.ElementId.CompareTo(b.Ref.ElementId);
        if (cmp != 0) return cmp;
        cmp = a.Ref.Connector.CompareTo(b.Ref.Connector);
        return cmp != 0 ? cmp : a.Reason.CompareTo(b.Reason);
    }

    private static DuctOpenEnd OpenEnd(Reader r, Connector port, double boxFt, Dictionary<long, Element> candidates, ref bool truncated) {
        var origin = port.Origin;
        var half = new XYZ(boxFt / 2, boxFt / 2, boxFt / 2);
        FilteredElementCollector Box() => new FilteredElementCollector(r.Doc)
            .WherePasses(new ElementMulticategoryFilter(WalkCategories))
            .WhereElementIsNotElementType()
            .WhereElementIsViewIndependent()
            .WherePasses(new BoundingBoxIntersectsFilter(new Outline(origin - half, origin + half)));
        var ownerId = port.Owner.Id.Value();
        var count = Math.Max(0, Box().GetElementCount() - 1);
        var ids = new List<long>();
        if (count > CandidateCap) {
            truncated = true;
        } else if (count > 0) {
            foreach (var hit in Box().ToElements()) {
                var id = hit.Id.Value();
                if (id == ownerId) continue;
                ids.Add(id);
                candidates.TryAdd(id, hit);
            }
            ids.Sort();
        }
        return new DuctOpenEnd(ownerId, port.Id, P(origin), count, ids);
    }

    internal static BuiltInCategory? CategoryOf(Element e) =>
        e.Category is { } category ? Try(() => (BuiltInCategory?)category.ToBuiltInCategory()) : null;

    internal static bool Walkable(Element e) =>
        !e.ViewSpecific && CategoryOf(e) is { } category && WalkCategories.Contains(category);

    private static void Build(Reader r, Element e, string? reason, List<DuctNode> nodes, List<DuctSegment> segments) {
        var category = CategoryOf(e);
        if (category is BuiltInCategory.OST_DuctCurves or BuiltInCategory.OST_FlexDuctCurves) {
            if (e is MEPCurve curve)
                segments.Add(Segment(r.Doc, curve, r.Network) with {
                    PhaseCreated = PhaseOf(curve, true, r.PhaseNames), PhaseDemolished = PhaseOf(curve, false, r.PhaseNames), Reason = reason
                });
            return;
        }
        var kind = category switch {
            BuiltInCategory.OST_DuctFitting => Fitting(e),
            BuiltInCategory.OST_DuctAccessory => DuctNodeKind.Accessory,
            BuiltInCategory.OST_DuctTerminal => DuctNodeKind.Terminal,
            BuiltInCategory.OST_MechanicalEquipment => DuctNodeKind.Equipment,
            _ => (DuctNodeKind?)null
        };
        if (kind is not { } k) return;
        nodes.Add(Node(e, k, r.Slots, r.Schemas, r.Network) with {
            PhaseCreated = PhaseOf(e, true, r.PhaseNames), PhaseDemolished = PhaseOf(e, false, r.PhaseNames), Reason = reason
        });
    }

    private static IReadOnlyList<DuctAirflowCandidate> AirflowCandidates(IReadOnlyList<Element> terminals, IReadOnlyDictionary<long, IReadOnlyList<string>> groupsOf) {
        var seen = new Dictionary<(string Slot, string Where), (bool Shared, HashSet<long> Have)>();
        foreach (var e in terminals) {
            void Add(string slot, string where, bool shared, bool has) {
                var entry = seen.TryGetValue((slot, where), out var found) ? found : (shared, new HashSet<long>());
                if (has) entry.Item2.Add(e.Id.Value());
                seen[(slot, where)] = entry;
            }
            foreach (var p in AirFlows(e))
                Add(p.Definition.Name, "instance", p.IsShared, Converted(p, UnitTypeId.CubicFeetPerMinute) > 0);
            if ((e as FamilyInstance)?.Symbol is { } symbol)
                foreach (var p in AirFlows(symbol))
                    Add(p.Definition.Name, "type", p.IsShared, Converted(p, UnitTypeId.CubicFeetPerMinute) > 0);
        }
        var byGroup = terminals
            .SelectMany(t => (groupsOf.TryGetValue(t.Id.Value(), out var gs) ? gs : []).Select(g => (Group: g, Element: t)))
            .GroupBy(x => (string?)x.Group, x => x.Element).ToList();
        return seen
            .Select(kv => new DuctAirflowCandidate(kv.Key.Slot, kv.Key.Where, kv.Value.Shared, kv.Value.Have.Count, terminals.Count,
                byGroup.Select(g => new DuctGroupCoverage(g.Key!, g.Count(t => kv.Value.Have.Contains(t.Id.Value())), g.Count()))
                    .Where(c => c.Have > 0).OrderBy(c => c.GroupId, StringComparer.Ordinal).ToList()))
            .OrderByDescending(c => c.Have).ThenBy(c => c.Slot, StringComparer.Ordinal).ThenBy(c => c.Where, StringComparer.Ordinal)
            .ToList();
    }

    private static IEnumerable<Parameter> AirFlows(Element e) =>
        e.Parameters.Cast<Parameter>().Where(IsAirFlow);

    private static bool IsAirFlow(Parameter p) =>
        p.StorageType == StorageType.Double && Try(() => p.Definition.GetDataType()) is { } spec && spec == SpecTypeId.AirFlow;

    private static (double? Cfm, string? From) SlotFlow(Element e, string slot) {
        Parameter? NamedFlow(Element owner) {
            var candidates = owner.GetParameters(slot).Where(IsAirFlow).ToList();
            return candidates.FirstOrDefault(p => Converted(p, UnitTypeId.CubicFeetPerMinute) is not null)
                ?? candidates.FirstOrDefault();
        }
        var own = slot == "revit:Flow" ? e.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_PARAM) : NamedFlow(e);
        if (Converted(own, UnitTypeId.CubicFeetPerMinute) is { } cfm) return (cfm, slot);
        var typed = slot != "revit:Flow" && (e as FamilyInstance)?.Symbol is { } symbol ? NamedFlow(symbol) : null;
        if (Converted(typed, UnitTypeId.CubicFeetPerMinute) is { } typeCfm) return (typeCfm, slot);
        var present = own ?? typed;
        return present is not null && IsAirFlow(present)
            ? (Reading(present, UnitTypeId.CubicFeetPerMinute), slot) : (null, null);
    }

    private static string? PhaseOf(Element e, bool created, IReadOnlyDictionary<long, string> names) =>
        Try(() => e.HasPhases() ? (created ? e.CreatedPhaseId : e.DemolishedPhaseId) : null) is { } id
        && names.TryGetValue(id.Value(), out var name)
            ? name
            : null;

    private static IReadOnlyList<DuctPhaseViews> PhaseViews(Document doc, IReadOnlyDictionary<long, string> phases) {
        string? PhaseName(View v, BuiltInParameter p) =>
            v.get_Parameter(p)?.AsElementId() is { } id && id != ElementId.InvalidElementId
                ? phases.TryGetValue(id.Value(), out var phase) ? phase : doc.GetElement(id)?.Name
                : null;
        return new FilteredElementCollector(doc).OfClass(typeof(View)).Cast<View>()
            .Where(v => !v.IsTemplate && v.ViewType is ViewType.FloorPlan or ViewType.CeilingPlan or ViewType.EngineeringPlan or ViewType.ThreeD)
            .GroupBy(v => (Phase: PhaseName(v, BuiltInParameter.VIEW_PHASE), Filter: PhaseName(v, BuiltInParameter.VIEW_PHASE_FILTER)))
            .Select(g => new DuctPhaseViews(g.Key.Phase, g.Key.Filter, g.Count()))
            .OrderByDescending(v => v.Count).ThenBy(v => v.Phase, StringComparer.Ordinal).ThenBy(v => v.Filter, StringComparer.Ordinal)
            .ToList();
    }

    internal static DuctSystem RevitSystem(MechanicalSystem m) {
        var critical = Try(() => m.GetCriticalPathSectionNumbers()?.ToList()) ?? [];
        var count = Try(() => (int?)m.SectionsCount) ?? 0;
        var sections = new List<DuctSection>();
        var last = Math.Max(critical.DefaultIfEmpty(0).Max(), count * 4);
        for (var k = 1; k <= last && sections.Count < count; k++)
            if (Try(() => m.GetSectionByNumber(k)) is { } section)
                sections.Add(new DuctSection(
                    k,
                    Try(() => (double?)R(UnitUtils.ConvertFromInternalUnits(section.Flow, UnitTypeId.CubicFeetPerMinute), 1)),
                    Try(() => (double?)R(UnitUtils.ConvertFromInternalUnits(section.TotalPressureLoss, UnitTypeId.InchesOfWater60DegreesFahrenheit), 5)),
                    section.GetElementIds().Select(id => id.Value()).ToList()));
        return new DuctSystem(
            m.Id.Value(),
            m.Name,
            m.SystemType.ToString(),
            Try(() => (bool?)m.IsWellConnected),
            Try(() => m.BaseEquipment?.Id.Value()),
            Try(() => m.BaseEquipmentConnector?.Id),
            Try(() => (double?)R(UnitUtils.ConvertFromInternalUnits(m.PressureLossOfCriticalPath, UnitTypeId.InchesOfWater60DegreesFahrenheit), 5)),
            critical,
            sections);
    }

    internal static Dictionary<Guid, Schema?> LossSchemas() {
        var service = ExternalServiceRegistry.GetService(ExternalServices.BuiltInExternalServices.DuctFittingAndAccessoryPressureDropService);
        return LossServers.Keys.ToDictionary(id => id,
            id => Try(() => (service?.GetServer(id) as IDuctFittingAndAccessoryPressureDropServer)?.GetDataSchema()));
    }

    private static DuctLoss Loss(Element e, Dictionary<Guid, Schema?> schemas) {
        var server = e.get_Parameter(BuiltInParameter.RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM)?.AsString();
        var known = Guid.TryParse(server, out var id) && LossServers.ContainsKey(id);
        var fields = new SortedDictionary<string, string>(StringComparer.Ordinal);
        if (known && schemas[id] is { } schema && schema.ReadAccessGranted() && e.GetEntity(schema) is { } entity && entity.IsValid())
            foreach (var field in schema.ListFields().Where(f => f.ValueType == typeof(string)))
                if (entity.Get<string>(field) is { Length: > 0 } value) fields[field.FieldName] = value;
        double? Number(Func<string, bool> name) =>
            fields.FirstOrDefault(kv => name(kv.Key)).Value is { } text
            && double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var v) ? v : null;
        var method = known ? LossServers[id] : DuctLossMethod.Other;
        var specificLoss = method == DuctLossMethod.SpecificLoss
            && Number(k => k != "Coefficient" && (k.Contains("Loss") || k.Contains("Pressure"))) is { } raw
                ? R(UnitUtils.ConvertFromInternalUnits(raw, UnitTypeId.InchesOfWater60DegreesFahrenheit), 5)
                : (double?)null;
        return new DuctLoss(
            method,
            server is { Length: > 0 } ? server : null,
            fields.TryGetValue("ASHRAETableName", out var table) && table.Length > 0 ? table : null,
            method == DuctLossMethod.SpecificCoefficient ? Number(k => k == "Coefficient") : null,
            specificLoss,
            Converted(e, BuiltInParameter.RBS_DUCT_PRESSURE_DROP, UnitTypeId.InchesOfWater60DegreesFahrenheit),
            fields);
    }

    private static DuctTerminalDrop Terminal(Element e, DuctParameterSlots slots) {
        var c = HvacConnectors(e).FirstOrDefault();
        var method = c is null ? null : Try(() => c.AssignedDuctLossMethod.ToString());
        return new DuctTerminalDrop(
            c is null ? null : Try(() => (double?)R(UnitUtils.ConvertFromInternalUnits(c.AssignedPressureDrop, UnitTypeId.InchesOfWater60DegreesFahrenheit), 5)),
            method,
            method == nameof(DuctLossMethodType.SpecificLoss),
            slots.TerminalDrop is { } name ? Reading(Named(e, name), UnitTypeId.InchesOfWater60DegreesFahrenheit) : null);
    }

    private static DuctSegment Segment(Document doc, MEPCurve curve, bool network) {
        var flex = curve is FlexDuct;
        var type = doc.GetElement(curve.GetTypeId()) as MEPCurveType;
        var roughness = type?.Roughness ?? 0;
        var connectors = HvacConnectors(curve).Select(c => Connector(c, network)).ToList();
        var nativeCurve = (curve.Location as LocationCurve)?.Curve;
        var polyline = curve is FlexDuct fd
            ? fd.Points.Select(P).ToList()
            : nativeCurve is not null
                ? new List<double[]> { P(nativeCurve.GetEndPoint(0)), P(nativeCurve.GetEndPoint(1)) }
                : [];
        return new DuctSegment(
            curve.Id.Value(),
            flex ? DuctSegmentKind.Flex : DuctSegmentKind.Duct,
            flex ? DuctCurveKind.FlexPolyline : nativeCurve switch {
                Line => DuctCurveKind.Line,
                Arc => DuctCurveKind.Arc,
                _ => DuctCurveKind.Other
            },
            type?.Name,
            connectors.FirstOrDefault(c => c.Kind == "end")?.Shape ?? DuctShape.Other,
            Text(curve, BuiltInParameter.RBS_CALCULATED_SIZE) ?? "",
            Inches(curve, BuiltInParameter.RBS_CURVE_DIAMETER_PARAM),
            Inches(curve, BuiltInParameter.RBS_CURVE_WIDTH_PARAM),
            Inches(curve, BuiltInParameter.RBS_CURVE_HEIGHT_PARAM),
            R(nativeCurve?.Length ?? curve.get_Parameter(BuiltInParameter.CURVE_ELEM_LENGTH)?.AsDouble() ?? 0, 4),
            polyline,
            curve.ReferenceLevel?.Id.Value(),
            null,
            Text(curve, BuiltInParameter.RBS_SYSTEM_NAME_PARAM),
            Text(curve, BuiltInParameter.RBS_SYSTEM_CLASSIFICATION_PARAM),
            new DuctRoughness(roughness,
                Math.Abs(roughness - RevitDefaultRoughnessFt) < 1e-9 ? DuctProvenance.RevitDefault : DuctProvenance.DesignerStated),
            new DuctRevitValues(
                Converted(curve, BuiltInParameter.RBS_DUCT_FLOW_PARAM, UnitTypeId.CubicFeetPerMinute),
                Converted(curve, BuiltInParameter.RBS_VELOCITY, UnitTypeId.FeetPerMinute),
                Converted(curve, BuiltInParameter.RBS_FRICTION, UnitTypeId.InchesOfWater60DegreesFahrenheitPer100Feet),
                Converted(curve, BuiltInParameter.RBS_PRESSURE_DROP, UnitTypeId.InchesOfWater60DegreesFahrenheit)),
            connectors, curve.UniqueId,
            InsulationIn: Inches(curve, BuiltInParameter.RBS_REFERENCE_INSULATION_THICKNESS) is > 0 and var insulation ? insulation : null);
    }

    private static DuctNodeKind Fitting(Element e) =>
        (e as FamilyInstance)?.MEPModel is MechanicalFitting { PartType: PartType.Cap } ? DuctNodeKind.Cap : DuctNodeKind.Fitting;

    private static DuctNode Node(Element e, DuctNodeKind kind, DuctParameterSlots slots, Dictionary<Guid, Schema?> schemas, bool network, bool metadataOnly = false) {
        var fi = e as FamilyInstance;
        var facts = new List<DuctFact>();
        string? flowParameter = null;
        var label = Label(e, slots.Label);
        switch (kind) {
            case DuctNodeKind.Terminal:
                var (cfm, from) = SlotFlow(e, slots.TerminalFlow);
                flowParameter = from;
                facts.Add(Fact(DuctNetwork.TerminalFlow, cfm, "cfm", DuctProvenance.DesignerStated));
                foreach (var slot in new[] { "revit:Flow", "Flow" })
                    if (slot != slots.TerminalFlow && SlotFlow(e, slot).Cfm is { } alternative)
                        facts.Add(Fact($"slot:{slot}", alternative, "cfm", DuctProvenance.DesignerStated));
                if (fi?.Symbol.LookupParameter("Pe_Catalog")?.AsString() is { Length: > 0 } catalog)
                    facts.Add(new DuctFact("Pe_Catalog", null, catalog, "", DuctProvenance.DesignerStated));
                if (!metadataOnly && Space(fi) is { } space) facts.Add(new DuctFact("space", null, space, "", DuctProvenance.Geometry));
                break;
            case DuctNodeKind.Accessory:
                facts.Add(Fact(DuctNetwork.PressureDrop, Converted(Named(e, slots.ComponentDrop), UnitTypeId.InchesOfWater60DegreesFahrenheit), "in-wg", DuctProvenance.DesignerStated));
                break;
            case DuctNodeKind.Equipment:
                if (slots.RequiredEsp != null) facts.Add(Fact(DuctNetwork.ExternalStatic, Converted(Named(e, slots.RequiredEsp), UnitTypeId.InchesOfWater60DegreesFahrenheit), "in-wg", DuctProvenance.DesignerStated));
                if (slots.RatedEsp != null) facts.Add(Fact("ratedStatic", Converted(Named(e, slots.RatedEsp), UnitTypeId.InchesOfWater60DegreesFahrenheit), "in-wg", DuctProvenance.DesignerStated));
                var (fanCfm, fanFrom) = SlotFlow(e, slots.FanFlow);
                flowParameter = fanFrom;
                facts.Add(Fact("fanFlow", fanCfm, "cfm", DuctProvenance.DesignerStated));
                if (fanFrom is null && SlotFlow(e, "Air Flow").Cfm is { } airFlow)
                    facts.Add(Fact("slot:Air Flow", airFlow, "cfm", DuctProvenance.DesignerStated));
                var mark = label;
                if (string.IsNullOrEmpty(mark)) mark = Text(e, BuiltInParameter.ALL_MODEL_MARK);
                if (string.IsNullOrEmpty(mark) && fi?.Symbol is { } symbol) mark = Text(symbol, BuiltInParameter.ALL_MODEL_TYPE_MARK);
                if (mark is { Length: > 0 }) facts.Add(new DuctFact("mark", null, mark, "", DuctProvenance.DesignerStated));
                break;
            case DuctNodeKind.Fitting:
                if (DuctFittingGeometry.Angle(e) is { } angle) facts.Add(angle);
                if (e.LookupParameter("Center Radius") is { HasValue: true, StorageType: StorageType.Double } radius && radius.AsDouble() > 0)
                    facts.Add(new DuctFact(DuctNetwork.CenterRadius, R(radius.AsDouble() * 12), null, "in", DuctProvenance.Geometry));
                if (e.LookupParameter(slots.FittingCoefficient) is { HasValue: true, StorageType: StorageType.Double } own)
                    facts.Add(new DuctFact(DuctNetwork.FamilyCoefficient, R(own.AsDouble(), 4), null, "", DuctProvenance.RevitReported));
                break;
        }
        var levelId = e.LevelId != ElementId.InvalidElementId
            ? e.LevelId
            : e.get_Parameter(BuiltInParameter.FAMILY_LEVEL_PARAM)?.AsElementId();
        return new DuctNode(
            e.Id.Value(),
            kind,
            e.Category?.Name ?? "",
            fi?.Symbol?.FamilyName,
            fi?.Symbol?.Name,
            (fi?.MEPModel as MechanicalFitting)?.PartType.ToString(),
            levelId is { } id && id != ElementId.InvalidElementId ? id.Value() : null,
            metadataOnly ? null : Where(e),
            null,
            Text(e, BuiltInParameter.RBS_SYSTEM_NAME_PARAM),
            Text(e, BuiltInParameter.RBS_SYSTEM_CLASSIFICATION_PARAM),
            HvacConnectors(e).Select(c => Connector(c, network, metadataOnly)).ToList(),
            facts.Where(f => f.Value is not null || f.Text is not null).ToList(),
            e.UniqueId,
            kind is DuctNodeKind.Fitting or DuctNodeKind.Accessory ? Loss(e, schemas) : null,
            kind == DuctNodeKind.Terminal ? Terminal(e, slots) : null,
            label,
            FlowParameter: flowParameter);
    }

    internal static string? Label(Element e, string parameter) =>
        e.LookupParameter(parameter) is { HasValue: true } param
        && (param.StorageType == StorageType.String ? param.AsString() : param.AsValueString()) is { } s
        && !string.IsNullOrWhiteSpace(s)
            ? s
            : null;

    private static IReadOnlyList<DuctLayer> Layers(DuctNetwork.Analysis a, IReadOnlyList<DuctGroup> groups, IReadOnlyList<DuctIssue> issues, IReadOnlyList<DuctSystem> systems, DuctParameterSlots slots) {
        var segs = a.Segments;
        var terminals = a.Nodes.Where(n => n.Kind == DuctNodeKind.Terminal).ToList();
        var equipment = a.Nodes.Where(n => n.Kind == DuctNodeKind.Equipment).ToList();
        var accessories = a.Nodes.Where(n => n.Kind == DuctNodeKind.Accessory).ToList();
        var ports = a.Nodes.Where(n => n.Kind != DuctNodeKind.Equipment).SelectMany(n => n.Connectors)
            .Concat(segs.SelectMany(s => s.Connectors)).ToList();
        var elements = a.Nodes.Count + segs.Count;
        var fittings = a.Nodes.Where(n => n.Kind == DuctNodeKind.Fitting).ToList();
        var lossy = a.Nodes.Where(n => n.Loss is not null).ToList();
        return [
            new("topology", "Topology from connector walks",
                "FilteredElementCollector(doc).OfCategory(OST_DuctCurves | OST_FlexDuctCurves | OST_DuctFitting | OST_DuctAccessory | OST_DuctTerminal | OST_MechanicalEquipment).WhereElementIsNotElementType(); each ConnectorManager.Connectors where Domain == DomainHvac and ConnectorType is End or Curve; Connector.AllRefs names the connected owner. Equipment is cut out: its ports become group roots.",
                new(ports.Count(c => !DuctPeer.IsVacant(c)), ports.Count), DuctProvenance.Geometry),
            new("sizes", "Sizes and lengths",
                "Duct and FlexDuct: RBS_CALCULATED_SIZE, RBS_CURVE_DIAMETER_PARAM, RBS_CURVE_WIDTH_PARAM, RBS_CURVE_HEIGHT_PARAM, CURVE_ELEM_LENGTH; LocationCurve end points, FlexDuct.Points",
                new(segs.Count(s => s.DiameterIn is not null || s.WidthIn is not null), segs.Count), DuctProvenance.Geometry),
            new("revit-flow", "Revit flow and velocity",
                "Duct and FlexDuct: RBS_DUCT_FLOW_PARAM (CubicFeetPerMinute), RBS_VELOCITY (FeetPerMinute)",
                new(segs.Count(s => s.Revit.FlowCfm is not null), segs.Count), DuctProvenance.RevitReported),
            new("revit-pressure", "Revit pressure drop and friction",
                "Duct and FlexDuct: RBS_PRESSURE_DROP (InchesOfWater60DegreesFahrenheit), RBS_FRICTION (InchesOfWater60DegreesFahrenheitPer100Feet)",
                new(segs.Count(s => s.Revit.PressureDropInWg is not null), segs.Count), DuctProvenance.RevitReported),
            new("roughness", "Roughness",
                $"MEPCurveType.Roughness of each DuctType and FlexDuctType; {RevitDefaultRoughnessFt} ft is the Revit default",
                new(segs.Count(s => s.Roughness.Provenance != DuctProvenance.RevitDefault), segs.Count), DuctProvenance.RevitDefault),
            new("terminal-flow", "Terminal design flow",
                $"OST_DuctTerminal instances: GetParameters(\"{slots.TerminalFlow}\") of the AirFlow spec, the first nonzero (CubicFeetPerMinute), else on its FamilySymbol",
                new(terminals.Count(t => DuctNetwork.Fact(t, DuctNetwork.TerminalFlow) > 0), terminals.Count), DuctProvenance.DesignerStated),
            new("pass1-flow", "Derived flow (pass 1)",
                "DuctNetwork.PassOne: terminal design flow summed up the tree from the one equipment port of each loop-free group",
                new(a.Flows.Count, segs.Count), DuctProvenance.Derived),
            new("fan-static", "Fan external static",
                $"OST_MechanicalEquipment with HVAC connectors: LookupParameter(\"{slots.RequiredEsp}\") (InchesOfWater60DegreesFahrenheit) on the instance, else on its FamilySymbol; GetParameters(\"{slots.FanFlow}\") of the AirFlow spec, the first nonzero (CubicFeetPerMinute), else on its FamilySymbol",
                new(equipment.Count(e => DuctNetwork.Fact(e, DuctNetwork.ExternalStatic) > 0), equipment.Count), DuctProvenance.DesignerStated),
            new("component-drop", "Component pressure drop",
                $"OST_DuctAccessory instances: LookupParameter(\"{slots.ComponentDrop}\") (InchesOfWater60DegreesFahrenheit) on the instance, else on its FamilySymbol",
                new(accessories.Count(e => DuctNetwork.Fact(e, DuctNetwork.PressureDrop) > 0), accessories.Count), DuctProvenance.DesignerStated),
            new("systems", "Systems and labels",
                "every element: RBS_SYSTEM_NAME_PARAM, RBS_SYSTEM_CLASSIFICATION_PARAM",
                new(a.Nodes.Count(n => n.SystemName is not null) + segs.Count(s => s.SystemName is not null), elements), DuctProvenance.RevitReported),
            new("spaces", "Terminal spaces",
                "OST_DuctTerminal instances: FamilyInstance.Space (Number Name)",
                new(terminals.Count(t => t.Facts.Any(f => f.Key == "space")), terminals.Count), DuctProvenance.Geometry),
            new("fitting-geometry", "Fitting geometry",
                $"OST_DuctFitting: instance-to-symbol Angle parameter (Angle spec, exact origin retained), LookupParameter(\"Center Radius\"), LookupParameter(\"{slots.FittingCoefficient}\") (familyCoefficient); connector sizes; DuctNetwork derives rOverD (round elbows), inlet and aoOverA1 (explicit physical In/Out transitions), takeoff, mainDiameter, mainArea and abOverAc (fittings on a duct's curve connector)",
                new(fittings.Count(n => n.Facts.Any(f => f.Key is DuctNetwork.ROverD or DuctNetwork.AoOverA1 or DuctNetwork.AbOverAc)), fittings.Count), DuctProvenance.Geometry),
            new("loss-method", "Fitting and accessory loss method",
                "RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM; ExternalServiceRegistry DuctFittingAndAccessoryPressureDropService GetServer(id).GetDataSchema(), Element.GetEntity(schema) string fields (ASHRAETableName, Coefficient); RBS_DUCT_PRESSURE_DROP",
                new(lossy.Count(n => n.Loss!.Method is DuctLossMethod.SpecificCoefficient or DuctLossMethod.SpecificLoss), lossy.Count), DuctProvenance.RevitReported),
            new("terminal-drop", "Terminal pressure drop",
                "OST_DuctTerminal first HVAC connector: AssignedPressureDrop (InchesOfWater60DegreesFahrenheit), AssignedDuctLossMethod (writable only under SpecificLoss); "
                + (slots.TerminalDrop is { } td ? $"catalog LookupParameter(\"{td}\") on the instance, else on its FamilySymbol" : "no catalog drop slot named"),
                new(terminals.Count(t => t.TerminalDrop?.AssignedPressureDropInWg > 0 || t.TerminalDrop?.CatalogDropInWg > 0), terminals.Count), DuctProvenance.DesignerStated),
            new("revit-systems", "Revit systems and critical path",
                "FilteredElementCollector(doc).OfClass(MechanicalSystem) where SystemType is SupplyAir, ReturnAir or ExhaustAir: IsWellConnected, BaseEquipment, BaseEquipmentConnector, PressureLossOfCriticalPath, GetCriticalPathSectionNumbers(), GetSectionByNumber(k) Flow, TotalPressureLoss, GetElementIds(); DuctSettings.NetworkBasedCalculations",
                new(systems.Count(s => s.CriticalPath.Count > 0), systems.Count), DuctProvenance.RevitReported),
            new("issues", "Model health",
                "DuctHealth.Assess per element and connector: open ends (caps excluded) with their neighbourhood (not on `roster` or `ids` reads), inline parts (an unconnected two-port part inside a straight duct, joined to the bounded reads), loops, stubs under 3 in, air-type changes at a joint, implausible sizes, default flex roughness, missing terminal flow and component drops, and Revit velocity of 2000 fpm or more",
                new(groups.Count(g => g.IssueIds.Count == 0), groups.Count), DuctProvenance.Derived)
        ];
    }

    private readonly record struct PeerClassification(DuctPeer Peer, IReadOnlyList<Connector> WalkablePeers);

    private static PeerClassification ClassifyPeer(
        Connector connector,
        Func<Element, bool> isWalkable,
        Func<Connector, IEnumerable<Connector>>? readPeers = null
    ) {
        if (readPeers is null && !connector.IsConnected) return new(DuctPeer.Vacant, []);
        var source = readPeers is not null ? readPeers(connector) : MepConnectors.Peers(connector, Domain.DomainHvac);
        var all = source
            .Where(other => other.Owner.Id != connector.Owner.Id &&
                other.ConnectorType is ConnectorType.End or ConnectorType.Curve)
            .OrderBy(other => other.Owner.Id.Value())
            .ThenBy(other => other.Id)
            .ToList();
        if (!connector.IsConnected && all.Count == 0) return new(DuctPeer.Vacant, []);
        if (all.Count == 0) return new(DuctPeer.Unresolved, []);
        var walkable = all.Where(other => isWalkable(other.Owner)).ToList();
        if (walkable.Count > 0)
            return new(DuctPeer.Element(walkable[0].Owner.Id.Value(), walkable[0].Id), walkable);
        return new(DuctPeer.Excluded(all[0].Owner.Id.Value(), all[0].Id), []);
    }

    internal static IEnumerable<Connector> HvacConnectors(Element e) => MepConnectors.Physical(e, Domain.DomainHvac);

    private static DuctConnector Connector(Connector c, bool network, bool metadataOnly = false) {
        var shape = c.Shape switch {
            ConnectorProfileType.Round => DuctShape.Round,
            ConnectorProfileType.Rectangular => DuctShape.Rectangular,
            ConnectorProfileType.Oval => DuctShape.Oval,
            _ => DuctShape.Other
        };
        double? diameter = shape == DuctShape.Round ? R(c.Radius * 24) : null;
        double? width = shape is DuctShape.Rectangular or DuctShape.Oval ? R(c.Width * 12) : null;
        double? height = shape is DuctShape.Rectangular or DuctShape.Oval ? R(c.Height * 12) : null;
        var frame = metadataOnly ? null : Try(() => c.CoordinateSystem);
        var info = c.Owner is FamilyInstance { Category: { } category } && category.ToBuiltInCategory() == BuiltInCategory.OST_DuctFitting
            ? Try(() => c.GetMEPConnectorInfo())
            : null;
        return new DuctConnector(
            c.Id,
            c.ConnectorType == ConnectorType.Curve ? "curve" : "end",
            metadataOnly ? [] : P(c.Origin),
            shape,
            diameter is { } d ? $"{d:0.#}\"ø" : width is { } w && height is { } h ? $"{w:0.#}x{h:0.#}" : "",
            diameter,
            width,
            height,
            network ? null : Try(() => (double?)ReportedConnectorFlow(c)),
            Try(() => c.Direction switch {
                FlowDirectionType.In => "in",
                FlowDirectionType.Out => "out",
                _ => "bidirectional"
            }) ?? "n/a",
            Try(() => c.DuctSystemType.ToString()),
            ClassifyPeer(c, Walkable).Peer,
            DuctNetwork.Area(shape, diameter, width, height) is { } area ? R(area, 5) : null,
            frame is null ? null : V(frame.BasisZ),
            frame is not null && shape is DuctShape.Rectangular or DuctShape.Oval ? V(frame.BasisX) : null,
            info?.IsPrimary,
            info?.IsSecondary);
    }

    private static double ReportedConnectorFlow(Connector c) {
        var cfm = UnitUtils.ConvertFromInternalUnits(c.Flow, UnitTypeId.CubicFeetPerMinute);
        var rounded = R(cfm);
        return rounded == 0 ? cfm : rounded;
    }

    private static string? Space(FamilyInstance? fi) =>
        Try(() => fi?.Space is { } s ? $"{s.Number} {s.Name}".Trim() : null);

    private static double[] Where(Element e) =>
        e.Location is LocationPoint lp ? P(lp.Point)
        : e.get_BoundingBox(null) is { } box ? P((box.Min + box.Max) / 2)
        : [0, 0, 0];

    // FOOTGUN: Revit families can store fan static on the type. An instance-only lookup misses the Panasonic DBF-DEDPV and SunTherm MUA values.
    private static Parameter? Named(Element e, string name) =>
        e.LookupParameter(name) is { HasValue: true } own ? own : (e as FamilyInstance)?.Symbol?.LookupParameter(name);

    private static DuctFact Fact(string key, double? value, string unit, DuctProvenance provenance) =>
        new(key, value, null, unit, provenance);

    private static string? Text(Element e, BuiltInParameter p) =>
        e.get_Parameter(p) is { HasValue: true } param
            ? (param.StorageType == StorageType.String ? param.AsString() : param.AsValueString()) is { Length: > 0 } s ? s : null
            : null;

    private static double? Inches(Element e, BuiltInParameter p) =>
        e.get_Parameter(p) is { HasValue: true, StorageType: StorageType.Double } param ? R(param.AsDouble() * 12) : null;

    private static double? Converted(Element e, BuiltInParameter p, ForgeTypeId unit) => Converted(e.get_Parameter(p), unit);

    private static double? Converted(Parameter? param, ForgeTypeId unit) =>
        Reading(param, unit) is { } value && Math.Abs(value) > 0 ? value : null;

    private static double? Reading(Parameter? param, ForgeTypeId unit) =>
        param is { HasValue: true, StorageType: StorageType.Double }
            ? R(UnitUtils.ConvertFromInternalUnits(param.AsDouble(), unit), 4)
            : null;

    private static T? Try<T>(Func<T?> read) {
        try {
            return read();
        } catch (Exception ex) when (MepConnectors.IsRevitFailure(ex)) {
            return default;
        }
    }

    private static double[] P(XYZ p) => [R(p.X, 4), R(p.Y, 4), R(p.Z, 4)];
    private static double[] V(XYZ v) => [R(v.X, 3), R(v.Y, 3), R(v.Z, 3)];
    private static double R(double v, int digits = 3) => Math.Round(v, digits);
}
