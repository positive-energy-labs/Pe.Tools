namespace Pe.Shared.RevitData.Ducts;

public static class DuctNetwork {
    public const string TerminalFlow = "flow";
    public const string ExternalStatic = "externalStatic";
    public const string PressureDrop = "pressureDrop";
    public const double HighVelocityFpm = 2000;

    public const string CenterRadius = "centerRadius";
    public const string ROverD = "rOverD";
    public const string Inlet = "inlet";
    public const string AoOverA1 = "aoOverA1";
    public const string Takeoff = "takeoff";
    public const string MainSegment = "mainSegment";
    public const string MainDiameter = "mainDiameter";
    public const string MainArea = "mainArea";
    public const string AbOverAc = "abOverAc";

    public const string FamilyCoefficient = "familyCoefficient";

    public static readonly HashSet<string> JunctionPartTypes = new(StringComparer.Ordinal) {
        "Tee", "TapAdjustable", "TapPerpendicular", "Wye", "Cross", "LateralTee", "LateralCross", "Pants", "MultiPort"
    };

    public sealed record Analysis(
        IReadOnlyList<DuctNode> Nodes,
        IReadOnlyList<DuctSegment> Segments,
        IReadOnlyList<DuctGroup> Groups,
        IReadOnlyList<DuctFlow> Flows);

    private sealed record Part(long Id, bool Equipment, IReadOnlyList<DuctConnector> Connectors);

    public static Analysis Analyze(IReadOnlyList<DuctNode> nodes, IReadOnlyList<DuctSegment> segments) {
        var parts = nodes.Select(n => new Part(n.Id, n.Kind == DuctNodeKind.Equipment, n.Connectors))
            .Concat(segments.Select(s => new Part(s.Id, false, s.Connectors)))
            .ToDictionary(p => p.Id);
        var nodeById = nodes.ToDictionary(n => n.Id);
        var segById = segments.ToDictionary(s => s.Id);

        var adj = parts.Values.Where(p => !p.Equipment).ToDictionary(p => p.Id, _ => new HashSet<long>());
        var attach = new HashSet<(long element, long equipment, int port)>();
        foreach (var part in parts.Values)
        foreach (var c in part.Connectors) {
            if (DuctPeer.ElementTargetOf(c) is not { } to || !parts.TryGetValue(to.ElementId, out var other) || other.Id == part.Id) continue;
            if (part.Equipment && other.Equipment) continue;
            if (part.Equipment) attach.Add((other.Id, part.Id, c.Index));
            else if (other.Equipment) attach.Add((part.Id, other.Id, to.Connector));
            else {
                adj[part.Id].Add(other.Id);
                adj[other.Id].Add(part.Id);
            }
        }

        var groupOf = new Dictionary<long, string>();
        var members = new List<List<long>>();
        foreach (var start in adj.Keys.OrderBy(k => k)) {
            if (groupOf.ContainsKey(start)) continue;
            var ids = new List<long>();
            var parent = new Dictionary<long, long> { [start] = start };
            var stack = new Stack<long>();
            stack.Push(start);
            var seenEdges = new HashSet<(long, long)>();
            while (stack.Count > 0) {
                var x = stack.Pop();
                if (groupOf.ContainsKey(x)) continue;
                groupOf[x] = "";
                ids.Add(x);
                foreach (var y in adj[x]) {
                    if (!seenEdges.Add((Math.Min(x, y), Math.Max(x, y)))) continue;
                    if (groupOf.ContainsKey(y) || parent.ContainsKey(y)) continue;
                    parent[y] = x;
                    stack.Push(y);
                }
            }
            var id = "g" + ids.Min();
            foreach (var m in ids) groupOf[m] = id;
            members.Add(ids);
        }

        var groups = new List<DuctGroup>();
        var parentOf = new Dictionary<long, long>();
        var flows = new List<DuctFlow>();
        for (var i = 0; i < members.Count; i++) {
            var ids = members[i];
            var gid = groupOf[ids[0]];
            var set = new HashSet<long>(ids);
            var ports = attach.Where(a => set.Contains(a.element)).ToList();
            var roots = ports.Select(a => a.equipment).Distinct().OrderBy(x => x).ToList();
            var edges = ids.Sum(x => adj[x].Count) / 2;
            var loops = edges - ids.Count + 1;
            var classes = new SortedSet<string>(StringComparer.Ordinal);
            var systems = new SortedSet<string>(StringComparer.Ordinal);
            var terminals = 0;
            foreach (var x in ids) {
                nodeById.TryGetValue(x, out var node);
                segById.TryGetValue(x, out var seg);
                var cls = node?.Classification ?? seg?.Classification;
                var sys = node?.SystemName ?? seg?.SystemName;
                if (!string.IsNullOrEmpty(cls)) classes.Add(cls!);
                if (!string.IsNullOrEmpty(sys)) systems.Add(sys!);
                if (node?.Kind == DuctNodeKind.Terminal) terminals++;
            }
            if (ports.Count == 1 && loops == 0) {
                var (groupFlows, parent) = PassOne(ports[0].element, adj, nodeById, segById);
                flows.AddRange(groupFlows);
                foreach (var kv in parent) parentOf[kv.Key] = kv.Value == kv.Key ? ports[0].equipment : kv.Value;
            }
            groups.Add(new DuctGroup(gid, roots, classes.ToList(), systems.ToList(), terminals, ids.Count, loops, []));
        }

        return new Analysis(
            nodes.Select(n => n with {
                GroupId = groupOf.TryGetValue(n.Id, out var g) ? g : null,
                Facts = n.Kind is DuctNodeKind.Fitting or DuctNodeKind.Accessory
                    ? n.Facts.Concat(Geometry(n, parentOf.TryGetValue(n.Id, out var up) ? up : null, segById)).ToList()
                    : n.Facts
            }).ToList(),
            segments.Select(s => s with { GroupId = groupOf.TryGetValue(s.Id, out var g) ? g : null }).ToList(),
            groups.OrderByDescending(g => g.ElementCount).ThenBy(g => g.Id, StringComparer.Ordinal).ToList(),
            flows);
    }

    private static IEnumerable<DuctFact> Geometry(DuctNode n, long? parent, Dictionary<long, DuctSegment> segments) {
        DuctFact F(string key, double value, string unit, DuctProvenance p = DuctProvenance.Geometry) =>
            new(key, Math.Round(value, 4), null, unit, p);
        var ports = n.Connectors;
        if (Fact(n, CenterRadius) is { } r && ports.FirstOrDefault()?.DiameterIn is { } d && d > 0)
            yield return F(ROverD, r / d, "");
        var inlet = n.PartType == "Transition"
            ? TwoPortFlow(ports, c => c.Direction)?.In
            : parent is { } up ? ports.FirstOrDefault(c => DuctPeer.ElementTargetOf(c)?.ElementId == up) : null;
        if (inlet is not null) {
            yield return F(Inlet, inlet.Index, "", DuctProvenance.Derived);
            if (n.PartType == "Transition" && ports.Count == 2
                && Area(inlet.Shape, inlet.DiameterIn, inlet.WidthIn, inlet.HeightIn) is { } a1 && a1 > 0
                && ports.First(c => c != inlet) is { } outlet
                && Area(outlet.Shape, outlet.DiameterIn, outlet.WidthIn, outlet.HeightIn) is { } ao)
                yield return new DuctFact(AoOverA1, ao / a1, null, "", DuctProvenance.Geometry);
        }
        foreach (var c in ports) {
            if (DuctPeer.ElementTargetOf(c) is not { } to || !segments.TryGetValue(to.ElementId, out var main)) continue;
            if (main.Connectors.FirstOrDefault(m => m.Index == to.Connector)?.Kind != "curve") continue;
            yield return F(Takeoff, 1, "");
            yield return F(MainSegment, main.Id, "");
            if (main.Shape == DuctShape.Round && main.DiameterIn is { } md) yield return F(MainDiameter, md, "in");
            var ac = Area(main.Shape, main.DiameterIn, main.WidthIn, main.HeightIn);
            if (ac is not { } mainArea || mainArea <= 0) yield break;
            yield return F(MainArea, mainArea, "ft2");
            if (Area(ports.FirstOrDefault(o => o != c) ?? c) is { } ab) yield return F(AbOverAc, ab / mainArea, "");
            yield break;
        }
    }

    internal static (T In, T Out)? TwoPortFlow<T>(IReadOnlyList<T> ports, Func<T, string> direction) where T : class {
        if (ports.Count != 2) return null;
        if (direction(ports[0]) == "in" && direction(ports[1]) == "out") return (ports[0], ports[1]);
        if (direction(ports[1]) == "in" && direction(ports[0]) == "out") return (ports[1], ports[0]);
        return null;
    }

    public static double? Area(DuctShape shape, double? diameterIn, double? widthIn, double? heightIn) => shape switch {
        DuctShape.Round when diameterIn is { } d => Math.PI / 4 * d * d / 144,
        DuctShape.Rectangular when widthIn is { } w && heightIn is { } h => w * h / 144,
        DuctShape.Oval when widthIn is { } w && heightIn is { } h =>
            (Math.PI / 4 * Math.Min(w, h) * Math.Min(w, h) + Math.Min(w, h) * Math.Abs(w - h)) / 144,
        _ => null
    };

    private static double? Area(DuctConnector c) => c.AreaFt2 ?? Area(c.Shape, c.DiameterIn, c.WidthIn, c.HeightIn);

    private static (IEnumerable<DuctFlow> Flows, Dictionary<long, long> Parent) PassOne(
        long root,
        Dictionary<long, HashSet<long>> adj,
        Dictionary<long, DuctNode> nodes,
        Dictionary<long, DuctSegment> segments
    ) {
        var order = new List<long>();
        var parent = new Dictionary<long, long> { [root] = root };
        var stack = new Stack<long>();
        stack.Push(root);
        while (stack.Count > 0) {
            var x = stack.Pop();
            order.Add(x);
            foreach (var y in adj[x].Where(y => !parent.ContainsKey(y))) {
                parent[y] = x;
                stack.Push(y);
            }
        }
        var sum = order.ToDictionary(x => x, x => nodes.TryGetValue(x, out var n) && n.Kind == DuctNodeKind.Terminal ? Fact(n, TerminalFlow) ?? 0 : 0);
        for (var i = order.Count - 1; i > 0; i--) sum[parent[order[i]]] += sum[order[i]];
        return (order.Where(segments.ContainsKey).Select(x => new DuctFlow(x, Math.Round(sum[x], 1), DuctProvenance.Derived)).ToList(), parent);
    }

    public static double? Fact(DuctNode node, string key) => node.Facts.FirstOrDefault(f => f.Key == key)?.Value;
}
