using Autodesk.Revit.DB.ExtensibleStorage;
using Autodesk.Revit.DB.ExternalService;
using Autodesk.Revit.DB.Mechanical;
using Pe.Shared.RevitData.Ducts;
using System.Globalization;
using System.Text;
using DuctShape = Pe.Shared.RevitData.Ducts.DuctShape;

namespace Pe.Revit.Global.Lib.Mep;

/// <summary>
///     The Revit half of `ducts.snapshot`: collects every duct, flex duct, fitting, accessory, terminal and
///     HVAC-connected equipment with its physical HVAC connectors, converts units, and hands the graph to
///     <see cref="DuctNetwork" />. Read-only: opens no transaction.
/// </summary>
public static class DuctSnapshots {
    private static readonly string DefaultTerminalFlow = new DuctParameterSlotOverrides().Resolve().TerminalFlow;
    // Revit's shipped DuctType/FlexDuctType roughness (galvanized steel). On flex it is wrong by ~10x.
    private const double RevitDefaultRoughnessFt = 0.0003;

    // Duct fitting and accessory loss servers (RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM values).
    private static readonly IReadOnlyDictionary<Guid, DuctLossMethod> LossServers = new Dictionary<Guid, DuctLossMethod> {
        [new Guid("76eff5da-2e71-45f7-b940-cc5716328ba0")] = DuctLossMethod.NotDefined,
        [new Guid("8baf7d75-8b9b-46d0-b8ce-3ad1c19e6b19")] = DuctLossMethod.AshraeTable,
        [DuctLossEntities.SpecificCoefficient] = DuctLossMethod.SpecificCoefficient,
        [DuctLossEntities.SpecificLoss] = DuctLossMethod.SpecificLoss,
        [PeLossServer.Id] = DuctLossMethod.PeServer
    };

    // The categories a `from` walk passes through and an open end's candidate box searches. Everything else is the
    // exclusion list (ducts MAP 2026-10-27): centreline helpers (Lines, Generic Models), separate DuctInsulation elements
    // (the duct's own RBS_REFERENCE_INSULATION_THICKNESS is read instead), imports. Connectors never cross into a link and
    // the box collects the host document only, so link elements, loaded or not, never appear.
    private static readonly List<BuiltInCategory> WalkCategories = [
        BuiltInCategory.OST_DuctCurves, BuiltInCategory.OST_FlexDuctCurves, BuiltInCategory.OST_DuctFitting,
        BuiltInCategory.OST_DuctAccessory, BuiltInCategory.OST_DuctTerminal, BuiltInCategory.OST_MechanicalEquipment
    ];

    private const int DefaultMaxHops = 2000;
    // Above this many hits an open end's box is counted, not listed (the Space thread measured that looping elements costs memory).
    private const int CandidateCap = 64;

    /// <summary>Everything one element read needs; one per snapshot.</summary>
    private sealed record Reader(
        Document Doc,
        DuctParameterSlots Slots,
        Dictionary<Guid, Schema?> Schemas,
        bool Network,
        string? LabelParameter,
        IReadOnlyDictionary<long, string> PhaseNames);

    public static DuctSnapshotData Snapshot(Document doc, DuctParameterSlotOverrides? overrides = null, string? labelParameter = null, DuctSnapshotSelector? selector = null, bool metadataOnly = false) =>
        SnapshotCore(doc, overrides, labelParameter, selector, metadataOnly, Peers);

    internal static DuctSnapshotData SnapshotWithPeers(Document doc, DuctSnapshotSelector selector, Func<Connector, IEnumerable<Connector>> peers, Action<MechanicalSystem, string>? beforeSeedRead = null) =>
        SnapshotCore(doc, null, null, selector, false, peers, beforeSeedRead);

    private static DuctSnapshotData SnapshotCore(Document doc, DuctParameterSlotOverrides? overrides, string? labelParameter, DuctSnapshotSelector? selector, bool metadataOnly, Func<Connector, IEnumerable<Connector>> peers, Action<MechanicalSystem, string>? beforeSeedRead = null) {
        // Request slot overrides win over C# defaults; stored slots are write receipts only.
        var (blob, read, replacement) = DuctApplier.ReadStoreState(doc);
        var (store, storeError) = read;
        var storeState = DuctWriteState.Store(blob.Raw);
        var slots = (overrides ?? new DuctParameterSlotOverrides()).Resolve();
        var clock = Stopwatch.StartNew();
        var readAt = DateTimeOffset.UtcNow;
        List<Element> Of(BuiltInCategory category) => new FilteredElementCollector(doc)
            .OfCategory(category).WhereElementIsNotElementType().ToElements().ToList();

        var levels = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>()
            .OrderBy(l => l.ProjectElevation)
            .Select(l => new DuctLevel(l.Id.Value(), l.Name, R(l.ProjectElevation)))
            .ToList();

        // FOOTGUN (pdrop-w3, 2026-10-04): under network-based calculations Revit 2025's Connector.Flow getter can raise an
        // AccessViolationException on Project A (uncatchable in .NET 8; it killed Revit mid-snapshot). Read it only on the legacy engine.
        var network = NetworkCalculations(doc);
        var phases = doc.Phases.Cast<Phase>().ToList();
        var phaseNames = phases.ToDictionary(ph => ph.Id.Value(), ph => ph.Name);
        var schemas = LossSchemas();
        var reader = new Reader(doc, slots, schemas, network, labelParameter, phaseNames);
        var tolerances = DuctHealth.Tolerances(selector);

        if (selector is { Kind: not (DuctSelectorKind.Document or DuctSelectorKind.Systems) }) {
            // Raw: the same nodes, segments and connectors as the document read, with no groups, roots, flows, systems or
            // layers, and the same model health. The path engine (TS) prices what it needs from these.
            List<DuctNode> rawNodes;
            List<DuctSegment> rawSegments;
            DuctWalk? walk = null;
            List<DuctSystem> rawSystems = [];
            if (selector.Kind == DuctSelectorKind.From) {
                (rawNodes, rawSegments, walk) = Walk(reader, selector, peers);
                // A damper dropped inside a walked duct touches nothing, so the connector walk never reaches it; it is on
                // the path all the same (its drop is priced in series), so it joins the read as walked.
                rawNodes.AddRange(InlineParts(reader, rawNodes.Select(n => n.Id).ToHashSet(), rawSegments, DuctWalkReason.Walked));
            }
            else if (selector.Kind == DuctSelectorKind.Roster) {
                // The whole-document read exceeded the 16 MiB bridge frame on Chadds (2026-10-28); the roster needs units, base
                // equipment, and terminals for each airflow slot's coverage.
                rawNodes = Of(BuiltInCategory.OST_MechanicalEquipment).Where(e => HvacConnectors(e).Any())
                    .Select(e => Node(e, DuctNodeKind.Equipment, slots, schemas, network, labelParameter, metadataOnly))
                    .Concat(Of(BuiltInCategory.OST_DuctTerminal).Select(e => Node(e, DuctNodeKind.Terminal, slots, schemas, network, labelParameter, metadataOnly)))
                    .ToList();
                rawSegments = [];
                rawSystems = AirSystems(doc)
                    .Select(m => new DuctSystem(m.Id.Value(), m.Name, m.SystemType.ToString(), null,
                        Try(() => m.BaseEquipment?.Id.Value()), Try(() => m.BaseEquipmentConnector?.Id), null, [], []))
                    .ToList();
            }
            else (rawNodes, rawSegments) = Selected(reader, selector);
            // A fan list and the sheet's scoped picture need no joint geometry (ducts LEDGER 2026-10-29, roster read):
            // their open ends are listed unmeasured. Only the `from` walk measures its neighbourhoods here.
            var rawIssues = selector.Kind == DuctSelectorKind.From
                ? Health(reader, rawNodes, rawSegments, tolerances, bounded: true)
                : DuctHealth.Assess(rawNodes, rawSegments, tolerances, measure: false);
            // The sheet's slot pickers (terminal flow, fan flow) list every air flow parameter the read's own terminals and
            // units carry, with coverage over them (ducts LEDGER 2026-10-29, protocol slots). Raw reads carry no groups.
            List<Element> RawOf(DuctNodeKind kind) => rawNodes.Where(n => n.Kind == kind)
                .Select(n => doc.GetElement(n.Id.ToElementId())).OfType<Element>().ToList();
            var ungrouped = new Dictionary<long, IReadOnlyList<string>>();
            return new DuctSnapshotData(
                new DuctDocument(doc.Title, readAt, clock.ElapsedMilliseconds, network),
                DuctCoordinateEncoding.NativeDouble,
                levels, [], rawNodes, rawSegments, [], rawIssues, [], rawSystems,
                slots, store, storeError,
                new DuctPhases(phases.Select(ph => ph.Name).ToList(), PhaseViews(doc, phaseNames)),
                AirflowCandidates(RawOf(DuctNodeKind.Terminal), ungrouped),
                AirflowCandidates(RawOf(DuctNodeKind.Equipment), ungrouped),
                Walk: walk,
                Tolerances: tolerances,
                ParameterCohorts: Cohorts(doc, RawOf(DuctNodeKind.Equipment), slots, readAt), StoreReplacement: replacement,
                StoreState: storeState);
        }

        List<DuctSegment> segments;
        var nodes = new List<DuctNode>();
        List<Element> terminalElements, equipment;
        List<DuctSystem> systems;
        DuctReach? reach = null;
        if (selector is { Kind: DuctSelectorKind.Systems }) {
            // The same elements the document read would give these systems' groups, so the analysis below answers them
            // the same; a group no named system touches is never read.
            var (named, members, completeness) = SystemMembers(doc, selector, peers, beforeSeedRead);
            reach = completeness;
            segments = [];
            foreach (var e in members) Build(reader, e, null, nodes, segments);
            // As in the document read, an inline part in a member duct is in the read (its own group until the route splices it).
            nodes.AddRange(InlineParts(reader, nodes.Select(n => n.Id).ToHashSet(), segments, null));
            terminalElements = members.Where(e => CategoryOf(e) == BuiltInCategory.OST_DuctTerminal).ToList();
            equipment = members.Where(e => CategoryOf(e) == BuiltInCategory.OST_MechanicalEquipment).ToList();
            systems = named.Select(m => RevitSystem(m) with { UniqueId = m.UniqueId, State = TargetState(m, schemas) }).ToList();
        } else {
            segments = Of(BuiltInCategory.OST_DuctCurves).Concat(Of(BuiltInCategory.OST_FlexDuctCurves))
                .OfType<MEPCurve>().Select(c => Segment(doc, c, network) with { PhaseCreated = PhaseOf(c, true, phaseNames), PhaseDemolished = PhaseOf(c, false, phaseNames) }).ToList();
            DuctNode Phased(DuctNode n, Element e) => n with { PhaseCreated = PhaseOf(e, true, phaseNames), PhaseDemolished = PhaseOf(e, false, phaseNames) };
            nodes.AddRange(Of(BuiltInCategory.OST_DuctFitting).Select(e => Phased(Node(e, Fitting(e), slots, schemas, network, labelParameter), e)));
            nodes.AddRange(Of(BuiltInCategory.OST_DuctAccessory).Select(e => Phased(Node(e, DuctNodeKind.Accessory, slots, schemas, network, labelParameter), e)));
            terminalElements = Of(BuiltInCategory.OST_DuctTerminal);
            nodes.AddRange(terminalElements.Select(e => Phased(Node(e, DuctNodeKind.Terminal, slots, schemas, network, labelParameter), e)));
            equipment = Of(BuiltInCategory.OST_MechanicalEquipment).Where(e => HvacConnectors(e).Any()).ToList();
            nodes.AddRange(equipment.Select(e => Phased(Node(e, DuctNodeKind.Equipment, slots, schemas, network, labelParameter), e)));
            systems = AirSystems(doc).Select(RevitSystem).ToList();
        }

        var analysis = DuctNetwork.Analyze(nodes, segments);
        // A systems read is bounded: its open ends are measured against the whole document around them.
        var issues = Health(reader, analysis.Nodes, analysis.Segments, tolerances, bounded: selector is { Kind: DuctSelectorKind.Systems });
        var groups = DuctHealth.Index(analysis.Groups, analysis.Nodes, analysis.Segments, issues);
        var groupsOf = analysis.Nodes.Where(n => n.Kind == DuctNodeKind.Terminal && n.GroupId is not null)
            .ToDictionary(n => n.Id, n => (IReadOnlyList<string>)[n.GroupId!]);
        // A unit belongs to every group it roots (one port per group, a supply and a return side).
        var rootedBy = analysis.Groups.SelectMany(g => g.RootIds.Select(id => (id, g.Id)))
            .GroupBy(x => x.id).ToDictionary(x => x.Key, x => (IReadOnlyList<string>)x.Select(y => y.Id).ToList());
        return new DuctSnapshotData(
            new DuctDocument(doc.Title, readAt, clock.ElapsedMilliseconds, network),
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
            ParameterCohorts: Cohorts(doc, equipment, slots, readAt), StoreReplacement: replacement,
            StoreState: storeState);
    }

    /// <summary>
    ///     Model health over the read (<see cref="DuctHealth" />). A bounded read (`from`, `systems`) also reads, as
    ///     unreported context, every element whose box meets an open end's candidate box (plus a foot, so a duct body whose
    ///     centerline is within the box plus half its side is found) and every joint partner outside the read. The boxes
    ///     go to Revit as one OR'd collector pass: one query per open end cost ~147 ms each on cloud Chadds (89 ends,
    ///     13.1 s of a 16.4 s roster read, 2026-10-29); the one pass took 0.25 s and found the same context.
    /// </summary>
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
            if (c.ConnectedTo is { } to) {
                if (!have.Contains(to.ElementId)) Reach(r.Doc.GetElement(to.ElementId.ToElementId()));
                continue;
            }
            if (c.Point.Length != 3) continue;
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

    /// <summary>
    ///     The document's unconnected two-port accessories and fittings that <see cref="DuctHealth.Inline" /> finds inside one
    ///     of <paramref name="segments" />, not already in the read (<paramref name="have" />). Every port of the category pass is checked unconnected
    ///     before anything else is read, so only floating parts are built.
    /// </summary>
    private static List<DuctNode> InlineParts(Reader r, HashSet<long> have, IReadOnlyList<DuctSegment> segments, string? reason) {
        var floating = new List<DuctNode>();
        foreach (var e in new FilteredElementCollector(r.Doc)
                     .WherePasses(new ElementMulticategoryFilter([BuiltInCategory.OST_DuctAccessory, BuiltInCategory.OST_DuctFitting]))
                     .WhereElementIsNotElementType()) {
            if (have.Contains(e.Id.Value())) continue;
            var ports = HvacConnectors(e).ToList();
            if (ports.Count != 2 || ports.Any(c => Try(() => (bool?)c.IsConnected) != false)) continue;
            Build(r, e, reason, floating, []);
        }
        return DuctHealth.Inline(floating, segments).Select(x => x.Part).ToList();
    }

    /// <summary>Every supply, return and exhaust MechanicalSystem, by name.</summary>
    private static IEnumerable<MechanicalSystem> AirSystems(Document doc) =>
        new FilteredElementCollector(doc).OfClass(typeof(MechanicalSystem)).Cast<MechanicalSystem>()
            .Where(m => m.SystemType is DuctSystemType.SupplyAir or DuctSystemType.ReturnAir or DuctSystemType.ExhaustAir)
            .OrderBy(m => m.Name, StringComparer.Ordinal);

    /// <summary>
    ///     The `systems` selector's elements, in id order: each named system's DuctNetwork, Elements and base equipment,
    ///     then grown along physical connectors until closed. Growth passes through ducts, flex, fittings, accessories and
    ///     terminals and stops at equipment (reached, never expanded): DuctNetwork.Analyze cuts equipment out, so the
    ///     result holds every group the systems touch whole, with its roots, exactly as the document read holds it.
    /// </summary>
    private static (List<MechanicalSystem> Systems, List<Element> Members, DuctReach Reach) SystemMembers(Document doc, DuctSnapshotSelector selector, Func<Connector, IEnumerable<Connector>> readPeers, Action<MechanicalSystem, string>? beforeSeedRead) {
        var ids = selector.SystemIds ?? throw new ArgumentException("selector.systemIds is required for kind systems");
        if (ids.Count == 0) throw new ArgumentException("selector.systemIds names no system.");
        var systems = ids.Distinct().Select(id =>
                doc.GetElement(id.ToElementId()) as MechanicalSystem
                ?? throw new ArgumentException($"Element {id} is not a duct system in this document."))
            .OrderBy(m => m.Name, StringComparer.Ordinal).ToList();
        var members = new Dictionary<long, Element>();
        var queue = new Queue<Element>();
        var unreadPeers = new List<DuctRef>();
        void Reach(Element? e) {
            // Equipment with no HVAC port is not in the document read either.
            if (e is null || !Walkable(e) || members.ContainsKey(e.Id.Value())) return;
            var equipment = CategoryOf(e) == BuiltInCategory.OST_MechanicalEquipment;
            if (equipment && !HvacConnectors(e).Any()) return;
            members[e.Id.Value()] = e;
            if (!equipment) queue.Enqueue(e);
        }
        void Seed(MechanicalSystem system, string member, Action read) {
            try { beforeSeedRead?.Invoke(system, member); read(); }
            catch (Exception ex) when (IsRevitFailure(ex)) {
                // A seed has no port: connector -1 identifies lost system-level coverage, never an open end.
                unreadPeers.Add(new DuctRef(system.Id.Value(), -1));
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
                List<Connector> connected;
                try { connected = readPeers(port).ToList(); }
                catch (Exception ex) when (IsRevitFailure(ex)) {
                    unreadPeers.Add(new DuctRef(element.Id.Value(), port.Id));
                    continue;
                }
                foreach (var peer in connected) Reach(peer.Owner);
            }
        }
        return (systems, members.Values.OrderBy(e => e.Id.Value()).ToList(), new DuctReach(unreadPeers));
    }

    private static IReadOnlyList<DuctFanParameterCohort> Cohorts(Document doc, IEnumerable<Element> equipment, DuctParameterSlots slots, DateTimeOffset readAt) =>
        equipment.SelectMany(e => new[] { slots.RequiredEsp, slots.FanFlow }.OfType<string>().Distinct()
            .Select(name => DuctApplier.ParameterCohort(doc, e.Id.Value(), name, readAt.ToString("O"))))
            .OfType<DuctFanParameterCohort>().GroupBy(c => (c.Parameter, c.Owner)).Select(g => g.First()).ToList();

    /// <summary>The `ids` selector: exactly the named walkable elements, in id order, raw.</summary>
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

    /// <summary>
    ///     The `from` selector. Breadth-first over Revit connectors: each reached element's HVAC ports name their peers
    ///     through Connector.AllRefs; a peer in a walk category is reached at hop+1 (two-port equipment is a leg; multiport equipment is reached, not expanded);
    ///     an air terminal is reached and not expanded; a port with no physical peer is an open end, and a box of
    ///     CandidateBoxIn around its origin is counted and, under the cap, listed, the unreached hits joining the output as
    ///     `open-end-candidate`. MaxHops caps depth and sets Truncated. Nothing here reads Connector.Flow.
    /// </summary>
    private static (List<DuctNode> Nodes, List<DuctSegment> Segments, DuctWalk Walk) Walk(Reader r, DuctSnapshotSelector s, Func<Connector, IEnumerable<Connector>> readPeers) {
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
        var unreadPeers = new List<DuctRef>();
        var queue = new Queue<(Element Element, IReadOnlyList<Connector> Ports, int Hop)>();
        queue.Enqueue((start, startPorts, 0));
        var hops = 0;
        var truncated = false;
        while (queue.Count > 0) {
            var (e, ports, hop) = queue.Dequeue();
            hops = Math.Max(hops, hop);
            foreach (var port in ports) {
                var peers = Try(() => readPeers(port).ToList());
                if (peers is null) {
                    truncated = true;
                    unreadPeers.Add(new DuctRef(e.Id.Value(), port.Id));
                    continue;
                }
                if (peers.Count == 0) {
                    openEnds.Add(OpenEnd(r, port, boxFt, reached, candidates, ref truncated));
                    continue;
                }
                foreach (var peer in peers) {
                    var owner = peer.Owner;
                    var id = owner.Id.Value();
                    if (reached.ContainsKey(id) || !Walkable(owner)) continue;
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
        foreach (var e in reached.Values) Build(r, e, DuctWalkReason.Walked, nodes, segments);
        foreach (var e in candidates.Values.Where(c => !reached.ContainsKey(c.Id.Value()))) Build(r, e, DuctWalkReason.OpenEndCandidate, nodes, segments);
        return (nodes, segments, new DuctWalk(startId, hops, reached.Count, openEnds.Count, openEnds, truncated, clock.ElapsedMilliseconds, unreadPeers));
    }

    /// <summary>
    ///     The `from` walk's one expansion rule, shared with the write guard's coverage (<see cref="WalkCoverage" />) so the
    ///     two can never reach different elements. An air terminal is an end, whatever else its ports touch. Multiport
    ///     equipment is reached, not expanded: its air-stream pairing is unknown, and passing through all-to-all leaked
    ///     MUAS-1's walk into most of Chadds (W0-A, 1470 elements). Two-port inline gear passes.
    /// </summary>
    private static bool PassesThrough(Element owner, IReadOnlyCollection<Connector> ports) =>
        CategoryOf(owner) switch {
            BuiltInCategory.OST_DuctTerminal => false,
            BuiltInCategory.OST_MechanicalEquipment => ports.Count <= 2,
            _ => true
        };

    /// <summary>
    ///     What a loss write depends on (raze MAP R4): every element the `from` walk reaches from each written element, by
    ///     the walk's own rule (<see cref="PassesThrough" />, every port of a written element expanded, the same hop cap),
    ///     plus the floating inline parts inside the reached ducts, exactly as the walk adds them. A fitting's price reads
    ///     its legs' flows and an ESP reads every path of its walk, so the whole walk is a decision input. A port whose
    ///     peers cannot be read, or a walk past the hop cap, leaves the coverage incomplete, which refuses the write.
    ///     Accepted-join continuations are Work rulings Revit cannot see; the proposal's own reads carry them.
    /// </summary>
    internal static DuctWriteCoverage WalkCoverage(Document doc, IEnumerable<long> written) {
        var reached = new Dictionary<long, Element>();
        var queue = new Queue<(Element Element, int Hop)>();
        var gaps = new SortedSet<string>(StringComparer.Ordinal);
        // A written id that resolves to nothing stays required: the judge refuses it as missing or uncovered.
        var required = new HashSet<long>(written);
        foreach (var id in required)
            if (doc.GetElement(id.ToElementId()) is { } start) {
                reached[id] = start;
                queue.Enqueue((start, 0));
            }
        while (queue.Count > 0) {
            var (e, hop) = queue.Dequeue();
            foreach (var port in HvacConnectors(e)) {
                if (Try(() => Peers(port).ToList()) is not { } peers) {
                    gaps.Add($"element {e.Id.Value()} port {port.Id} could not be read");
                    continue;
                }
                foreach (var owner in peers.Select(peer => peer.Owner).Where(owner => Walkable(owner) && !reached.ContainsKey(owner.Id.Value()))) {
                    if (hop + 1 > DefaultMaxHops) {
                        gaps.Add($"the walk from the written elements passes {DefaultMaxHops} hops");
                        continue;
                    }
                    reached[owner.Id.Value()] = owner;
                    if (PassesThrough(owner, HvacConnectors(owner).ToList())) queue.Enqueue((owner, hop + 1));
                }
            }
        }
        var reader = new Reader(doc, new DuctParameterSlotOverrides().Resolve(), LossSchemas(), NetworkCalculations(doc), null,
            doc.Phases.Cast<Phase>().ToDictionary(ph => ph.Id.Value(), ph => ph.Name));
        var segments = reached.Values.OfType<MEPCurve>()
            .Where(c => CategoryOf(c) is BuiltInCategory.OST_DuctCurves or BuiltInCategory.OST_FlexDuctCurves)
            .Select(c => Segment(doc, c, reader.Network)).ToList();
        required.UnionWith(reached.Keys);
        required.UnionWith(InlineParts(reader, reached.Keys.ToHashSet(), segments, null).Select(n => n.Id));
        return new DuctWriteCoverage(required, gaps.Count > 0 ? string.Join("; ", gaps) : null);
    }

    private static bool NetworkCalculations(Document doc) {
#if REVIT2023
        // Duct network-based calculations were introduced in Revit 2024.
        // https://help.autodesk.com/cloudhelp/2024/ENU/Revit-WhatsNew/files/GUID-DB2E2193-D0FE-46EC-B721-2CE6910DBE96.htm
        return false;
#else
        return DuctSettings.GetDuctSettings(doc).NetworkBasedCalculations;
#endif
    }

    /// <summary>The physical connectors this one touches on other elements (never the system's logical connector).</summary>
    private static IEnumerable<Connector> Peers(Connector c) {
        foreach (Connector other in c.AllRefs)
            if (other.Owner.Id != c.Owner.Id && other.ConnectorType is ConnectorType.End or ConnectorType.Curve)
                yield return other;
    }

    private static DuctOpenEnd OpenEnd(Reader r, Connector port, double boxFt, IReadOnlyDictionary<long, Element> reached, Dictionary<long, Element> candidates, ref bool truncated) {
        var origin = port.Origin;
        var half = new XYZ(boxFt / 2, boxFt / 2, boxFt / 2);
        FilteredElementCollector Box() => new FilteredElementCollector(r.Doc)
            .WherePasses(new ElementMulticategoryFilter(WalkCategories))
            .WhereElementIsNotElementType()
            .WhereElementIsViewIndependent()
            .WherePasses(new BoundingBoxIntersectsFilter(new Outline(origin - half, origin + half)));
        var ownerId = port.Owner.Id.Value();
        // Count first: the owner itself always intersects its own box.
        var count = Math.Max(0, Box().GetElementCount() - 1);
        var ids = new List<long>();
        if (count > CandidateCap) {
            truncated = true;
        } else if (count > 0) {
            foreach (var hit in Box().ToElements()) {
                var id = hit.Id.Value();
                if (id == ownerId || reached.ContainsKey(id)) continue;
                ids.Add(id);
                candidates.TryAdd(id, hit);
            }
            ids.Sort();
        }
        return new DuctOpenEnd(ownerId, port.Id, P(origin), count, ids);
    }

    private static BuiltInCategory? CategoryOf(Element e) =>
        e.Category is { } category ? Try(() => (BuiltInCategory?)category.ToBuiltInCategory()) : null;

    /// <summary>In a walk category and not view-specific (an import or detail item is never a leg).</summary>
    private static bool Walkable(Element e) =>
        !e.ViewSpecific && CategoryOf(e) is { } category && WalkCategories.Contains(category);

    /// <summary>One element as the document read would emit it, stamped with the reason it is in the output.</summary>
    private static void Build(Reader r, Element e, string? reason, List<DuctNode> nodes, List<DuctSegment> segments) {
        var category = CategoryOf(e);
        if (category is BuiltInCategory.OST_DuctCurves or BuiltInCategory.OST_FlexDuctCurves) {
            if (e is MEPCurve curve)
                segments.Add(Segment(r.Doc, curve, r.Network) with {
                    PhaseCreated = PhaseOf(curve, true, r.PhaseNames), PhaseDemolished = PhaseOf(curve, false, r.PhaseNames), Reason = reason,
                    State = TargetState(curve, r.Schemas)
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
        nodes.Add(Node(e, k, r.Slots, r.Schemas, r.Network, r.LabelParameter) with {
            PhaseCreated = PhaseOf(e, true, r.PhaseNames), PhaseDemolished = PhaseOf(e, false, r.PhaseNames), Reason = reason,
            State = TargetState(e, r.Schemas)
        });
    }

    /// <summary>
    ///     Every air flow parameter the elements carry, instance and type (on a terminal the built-in `Flow`, the
    ///     connector's flow, among them), with how many hold a nonzero value in each: the picker for the TerminalFlow slot
    ///     over terminals and the FanFlow slot over equipment (pressure-drop ledger, 2026-10-20 and 2026-10-21). Coverage
    ///     per group counts an element in every group `groupsOf` names (a unit in each group it roots).
    /// </summary>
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

    /// <summary>
    ///     A design airflow from a slot (TerminalFlow on a terminal, FanFlow on a unit) and the slot that supplied it: the
    ///     air flow parameter of that name on the instance (a terminal's built-in `Flow` is the connector's; a family
    ///     parameter of the same name can sit beside it, so the first nonzero wins), else on its type.
    /// </summary>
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

    /// <summary>The element's created (or demolished) phase name; null when it has no phases or none is set.</summary>
    private static string? PhaseOf(Element e, bool created, IReadOnlyDictionary<long, string> names) =>
        Try(() => e.HasPhases() ? (created ? e.CreatedPhaseId : e.DemolishedPhaseId) : null) is { } id
        && names.TryGetValue(id.Value(), out var name)
            ? name
            : null;

    /// <summary>Non-template floor, ceiling, structural plan and 3D views counted by the phase and phase filter they show.</summary>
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
        // Section numbers are sparse: the campaign's system had 16 sections and a critical path through 29 and 30.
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
        // The Specific Loss entity's one field is PressureLoss, a string in Revit internal pressure units (pressure-drop ledger, W3).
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
            // RBS_PRESSURE_DROP is empty on a fitting charged through a stored ASHRAE table; RBS_DUCT_PRESSURE_DROP is the Properties palette value (pressure-drop ledger, 2026-10-05).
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
            // The host's own insulation thickness; the separate DuctInsulation element is on the exclusion list.
            InsulationIn: Inches(curve, BuiltInParameter.RBS_REFERENCE_INSULATION_THICKNESS) is > 0 and var insulation ? insulation : null);
    }

    /// <summary>
    ///     The measured state a duct write's expectation names (<see cref="DuctWriteState" />): the snapshot stamps it on
    ///     every element of a bounded read, and the native guard (<see cref="DuctWriteGuards" />) measures it again here.
    ///     It holds every input a duct write door decides from: geometry and type, a duct type's cap rule (heal), each
    ///     connector's peers and actual system membership (heal, fan assignment), every loss server entity the element
    ///     holds whether or not its server is active (apply overwrites the destination entity), and every parameter value,
    ///     editable and read-only. Revit's computed flows and drops are read-only parameters, so a recalculation stales
    ///     the elements it changes; the host's seal (`write-evidence.ts`) already depends on the same values. Nothing here
    ///     reads Connector.Flow (see the network-calculation footgun above).
    /// </summary>
    internal static string TargetState(Element e, Dictionary<Guid, Schema?> schemas) {
        var place = new StringBuilder($"type={e.GetTypeId().Value()};level={e.LevelId.Value()}");
        switch (e.Location) {
            case LocationPoint lp:
                place.Append(";at=").Append(Coords(P(lp.Point))).Append(";rot=").Append(Raw(Try(() => (double?)lp.Rotation)));
                break;
            case LocationCurve when e is FlexDuct flex:
                place.Append(";points=").Append(string.Join("|", flex.Points.Select(pt => Coords(P(pt)))));
                break;
            case LocationCurve { Curve: { } curve }:
                place.Append(";ends=").Append(Coords(P(curve.GetEndPoint(0)))).Append('|').Append(Coords(P(curve.GetEndPoint(1))));
                break;
            default:
                if (e is not MechanicalSystem) place.Append(";box=").Append(Coords(Where(e)));
                break;
        }
        if (e is FamilyInstance fi) place.Append($";flip={fi.HandFlipped}/{fi.FacingFlipped}/{fi.Mirrored}");
        if (e is MechanicalSystem system)
            place.Append($";base={Try(() => system.BaseEquipment?.Id.Value())}:{Try(() => system.BaseEquipmentConnector?.Id)}");
        // A heal's cap is the first Caps rule of a duct type the end's element is or joins (DuctHealer.CapSymbol).
        if (e is Duct && e.Document.GetElement(e.GetTypeId()) is DuctType ductType)
            place.Append(";caps=").Append(Try(() => {
                var rules = ductType.RoutingPreferenceManager;
                return rules.GetNumberOfRules(RoutingPreferenceRuleGroupType.Caps) > 0
                    ? rules.GetRule(RoutingPreferenceRuleGroupType.Caps, 0).MEPPartId.Value().ToString(CultureInfo.InvariantCulture)
                    : "none";
            }));

        var ports = new StringBuilder();
        foreach (var c in HvacConnectors(e).OrderBy(c => c.Id)) {
            var frame = Try(() => c.CoordinateSystem);
            ports.Append($"{c.Id}:{c.ConnectorType}@{Coords(P(c.Origin))}/{c.Shape}/")
                .Append(c.Shape == ConnectorProfileType.Round ? Raw(R(c.Radius * 24, 4)) : $"{Raw(R(c.Width * 12, 4))}x{Raw(R(c.Height * 12, 4))}")
                .Append('/').Append(frame is null ? "" : $"{Coords(V(frame.BasisZ))}>{Coords(V(frame.BasisX))}")
                .Append('/').Append(Try(() => c.DuctSystemType.ToString()))
                .Append("/sys=").Append(Try(() => c.MEPSystem?.Id.Value()))
                .Append("/to=").Append(string.Join("|", Peers(c).Select(o => $"{o.Owner.Id.Value()}:{o.Id}").OrderBy(k => k, StringComparer.Ordinal)))
                .Append(';');
        }

        var loss = new StringBuilder();
        if (e.get_Parameter(BuiltInParameter.RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM) is { } server)
            loss.Append($"server={server.AsString()}");
        foreach (var (id, schema) in schemas.OrderBy(kv => kv.Key)) {
            var entity = schema is null ? null : Try(() => schema.ReadAccessGranted() && e.GetEntity(schema) is { } found && found.IsValid() ? found : null);
            if (entity is null) continue;
            loss.Append($";{id:D}{{");
            foreach (var field in schema!.ListFields().Where(f => f.ValueType == typeof(string)).OrderBy(f => f.FieldName, StringComparer.Ordinal))
                loss.Append(field.FieldName).Append('=').Append(Try(() => entity.Get<string>(field)) ?? "").Append(';');
            loss.Append('}');
        }
        if (CategoryOf(e) == BuiltInCategory.OST_DuctTerminal && HvacConnectors(e).FirstOrDefault() is { } port)
            loss.Append($";assigned={Raw(Try(() => (double?)port.AssignedPressureDrop))}/{Try(() => port.AssignedDuctLossMethod.ToString())}");

        return DuctWriteState.Compose(place.ToString(), ports.ToString(), loss.ToString(), Values(e, readOnly: false), Values(e, readOnly: true));
    }

    /// <summary>Every parameter with a value of one kind (editable or read-only), instance (`i`) and type (`t`), by id, raw storage value.</summary>
    private static string Values(Element e, bool readOnly) {
        var values = new SortedDictionary<string, string>(StringComparer.Ordinal);
        void Add(string scope, Element? owner) {
            if (owner is null) return;
            foreach (Parameter p in owner.Parameters) {
                if (Try(() => (bool?)(p.HasValue && p.IsReadOnly == readOnly)) is not true) continue;
                var value = Try(() => p.StorageType switch {
                    StorageType.Double => Raw(p.AsDouble()),
                    StorageType.Integer => p.AsInteger().ToString(CultureInfo.InvariantCulture),
                    StorageType.String => p.AsString() ?? "",
                    StorageType.ElementId => p.AsElementId().Value().ToString(CultureInfo.InvariantCulture),
                    _ => null
                });
                if (value is not null) values[$"{scope}{p.Id.Value()}"] = value;
            }
        }
        Add("i", e);
        Add("t", e.Document.GetElement(e.GetTypeId()));
        return string.Join(";", values.Select(kv => $"{kv.Key}={kv.Value}"));
    }

    /// <summary>
    ///     The given elements and every walk-category element physically touching one of their HVAC ports that
    ///     <paramref name="ports" /> selects (all when null): a heal's or a fan assignment's one-hop decision inputs. A port
    ///     whose peers cannot be read leaves the coverage incomplete, which refuses the write.
    /// </summary>
    internal static DuctWriteCoverage TouchCoverage(Document doc, IEnumerable<long> ids, Func<Connector, bool>? ports = null) {
        var required = new HashSet<long>(ids);
        var gaps = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var e in required.ToList().Select(id => doc.GetElement(id.ToElementId())).OfType<Element>())
            foreach (var port in HvacConnectors(e).Where(c => ports?.Invoke(c) ?? true)) {
                if (Try(() => Peers(port).ToList()) is { } peers)
                    required.UnionWith(peers.Select(peer => peer.Owner).Where(Walkable).Select(owner => owner.Id.Value()));
                else gaps.Add($"element {e.Id.Value()} port {port.Id} could not be read");
            }
        return new DuctWriteCoverage(required, gaps.Count > 0 ? string.Join("; ", gaps) : null);
    }

    private static string Coords(double[] xyz) => string.Join(",", xyz.Select(v => Raw(v)));

    private static string Raw(double? value) => value is { } v ? v.ToString("R", CultureInfo.InvariantCulture) : "";

    private static DuctNodeKind Fitting(Element e) =>
        (e as FamilyInstance)?.MEPModel is MechanicalFitting { PartType: PartType.Cap } ? DuctNodeKind.Cap : DuctNodeKind.Fitting;

    private static DuctNode Node(Element e, DuctNodeKind kind, DuctParameterSlots slots, Dictionary<Guid, Schema?> schemas, bool network, string? labelParameter, bool metadataOnly = false) {
        var fi = e as FamilyInstance;
        var facts = new List<DuctFact>();
        string? flowParameter = null;
        switch (kind) {
            case DuctNodeKind.Terminal:
                var (cfm, from) = SlotFlow(e, slots.TerminalFlow);
                flowParameter = from;
                facts.Add(Fact(DuctNetwork.TerminalFlow, cfm, "cfm", DuctProvenance.DesignerStated));
                facts.Add(Fact($"slot:{DefaultTerminalFlow}", slots.TerminalFlow == DefaultTerminalFlow ? cfm : SlotFlow(e, DefaultTerminalFlow).Cfm, "cfm", DuctProvenance.DesignerStated));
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
                // The equipment tag: joins a load-tool system ("System 1 Golf Sim FC-4") to this unit.
                // The firm's tag lives in the shared instance parameter PE_G___TagInstance (Project A: FC-17 on a unit whose Mark
                // and Type Mark are both blank); Mark, then Type Mark, are the fallbacks for other libraries.
                var mark = e.LookupParameter("PE_G___TagInstance") is { HasValue: true, StorageType: StorageType.String } tag ? tag.AsString() : null;
                if (string.IsNullOrEmpty(mark)) mark = Text(e, BuiltInParameter.ALL_MODEL_MARK);
                if (string.IsNullOrEmpty(mark) && fi?.Symbol is { } symbol) mark = Text(symbol, BuiltInParameter.ALL_MODEL_TYPE_MARK);
                if (mark is { Length: > 0 }) facts.Add(new DuctFact("mark", null, mark, "", DuctProvenance.DesignerStated));
                break;
            case DuctNodeKind.Fitting:
                if (DuctFittingGeometry.Angle(e) is { } angle) facts.Add(angle);
                // Revit's elbow families carry "Center Radius" as an instance length; r/D is derived in DuctNetwork.
                if (e.LookupParameter("Center Radius") is { HasValue: true, StorageType: StorageType.Double } radius && radius.AsDouble() > 0)
                    facts.Add(new DuctFact(DuctNetwork.CenterRadius, R(radius.AsDouble() * 12), null, "in", DuctProvenance.Geometry));
                // The family's own coefficient (a lookup-table formula, -1 when its table has no row): what the Pe loss server charges.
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
            Label(e, labelParameter),
            FlowParameter: flowParameter);
    }

    /// <summary>The instance parameter's string value when the request named one and this element carries it; never the type's.</summary>
    private static string? Label(Element e, string? labelParameter) =>
        !string.IsNullOrWhiteSpace(labelParameter)
        && e.LookupParameter(labelParameter) is { HasValue: true } param
        && (param.StorageType == StorageType.String ? param.AsString() : param.AsValueString()) is { Length: > 0 } s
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
                new(ports.Count(c => c.ConnectedTo is not null), ports.Count), DuctProvenance.Geometry),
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
                "DuctHealth.Assess per element and connector: open ends (caps excluded) with their neighbourhood (not on `roster` or `ids` reads), near misses, inline parts (an unconnected two-port part inside a straight duct, joined to the bounded reads), loops, stubs under 3 in, air-type changes at a joint, implausible sizes, default flex roughness, missing terminal flow and component drops, and Revit velocity of 2000 fpm or more",
                new(groups.Count(g => g.IssueIds.Count == 0), groups.Count), DuctProvenance.Derived)
        ];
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
            ConnectedTo(c),
            DuctNetwork.Area(shape, diameter, width, height) is { } area ? R(area, 5) : null,
            frame is null ? null : V(frame.BasisZ),
            frame is not null && shape is DuctShape.Rectangular or DuctShape.Oval ? V(frame.BasisX) : null,
            info?.IsPrimary,
            info?.IsSecondary);
    }

    private static double ReportedConnectorFlow(Connector c) {
        var cfm = UnitUtils.ConvertFromInternalUnits(c.Flow, UnitTypeId.CubicFeetPerMinute);
        var rounded = R(cfm);
        // Heal needs a measured zero. A tiny nonzero flow keeps its sign and magnitude.
        return rounded == 0 ? cfm : rounded;
    }

    private static DuctRef? ConnectedTo(Connector c) {
        if (!c.IsConnected) return null;
        foreach (Connector other in c.AllRefs)
            if (other.Owner.Id != c.Owner.Id && other.ConnectorType is ConnectorType.End or ConnectorType.Curve)
                return new DuctRef(other.Owner.Id.Value(), other.Id);
        return null;
    }

    private static string? Space(FamilyInstance? fi) =>
        Try(() => fi?.Space is { } s ? $"{s.Number} {s.Name}".Trim() : null);

    private static double[] Where(Element e) =>
        e.Location is LocationPoint lp ? P(lp.Point)
        : e.get_BoundingBox(null) is { } box ? P((box.Min + box.Max) / 2)
        : [0, 0, 0];

    // FOOTGUN: project-a states fan static on the type (Panasonic DBF-DEDPV, SunTherm MUA); an instance-only lookup reads none.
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

    /// <summary>For the values Pe writes (slot drop, slot flows): null when absent or empty, 0 when it reads 0 (ADR 0053).</summary>
    private static double? Reading(Parameter? param, ForgeTypeId unit) =>
        param is { HasValue: true, StorageType: StorageType.Double }
            ? R(UnitUtils.ConvertFromInternalUnits(param.AsDouble(), unit), 4)
            : null;

    private static T? Try<T>(Func<T?> read) {
        try {
            return read();
        } catch (Exception ex) when (IsRevitFailure(ex)) {
            return default;
        }
    }

    /// <summary>
    ///     A Revit API refusal. FOOTGUN (W3, R2025): an invalidated wrapper throws
    ///     Autodesk.Revit.Proxy.Exceptions.InvalidObjectExceptionProxy, which is not an Autodesk.Revit.Exceptions type.
    /// </summary>
    internal static bool IsRevitFailure(Exception ex) =>
        ex is Autodesk.Revit.Exceptions.ApplicationException or InvalidOperationException
        || ex.GetType().Namespace?.StartsWith("Autodesk.Revit", StringComparison.Ordinal) == true;

    // Project A at full precision is 13.8 MiB of a 16 MiB bridge frame (BridgeTransportSession.MaxFrameBytes); 1e-4 ft is
    // 0.001 in, far under every proximity tolerance, and equal inputs round equal so joints stay coincident.
    // ponytail: rounding buys ~1.3 MiB; a model much larger than Project A needs the snapshot paged or the frame raised.
    private static double[] P(XYZ p) => [R(p.X, 4), R(p.Y, 4), R(p.Z, 4)];
    private static double[] V(XYZ v) => [R(v.X, 3), R(v.Y, 3), R(v.Z, 3)];
    private static double R(double v, int digits = 3) => Math.Round(v, digits);
}
