using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using Newtonsoft.Json.Serialization;
using NUnit.Framework;
using Pe.Shared.RevitData.Ducts;
using System.Runtime.CompilerServices;

namespace Pe.Shared.Tests.RevitData;

[TestFixture]
public sealed class DuctHealthTests {
    private static readonly DuctHealthTolerances Defaults = DuctHealth.Tolerances(null);

    private static DuctConnector Port(int index, double[] at, long? to = null, int toPort = 0, string? cls = "SupplyAir", double[]? facing = null, double d = 8, DuctPeer? peer = null) =>
        new(index, "end", at, DuctShape.Round, $"{d}\"ø", d, null, null, null, "bidirectional", cls,
            peer ?? (to is { } id ? DuctPeer.Element(id, toPort) : DuctPeer.Vacant), Facing: facing);

    private static DuctNode Node(long id, DuctNodeKind kind, double[] at, IReadOnlyList<DuctConnector> ports, params DuctFact[] facts) =>
        new(id, kind, kind.ToString(), "Fam", "Type", null, null, at, null, "SA 1", "Supply Air", ports, facts, $"u{id}");

    private static DuctSegment Duct(long id, double[] a, double[] b, DuctConnector p0, DuctConnector p1, double d = 8,
        DuctSegmentKind kind = DuctSegmentKind.Duct, DuctRoughness? roughness = null, double? velocity = null) =>
        new(id, kind, DuctCurveKind.Line, "Round", DuctShape.Round, $"{d}\"ø", d, null, null,
            Math.Sqrt(Math.Pow(b[0] - a[0], 2) + Math.Pow(b[1] - a[1], 2) + Math.Pow(b[2] - a[2], 2)),
            [a, b], null, null, "SA 1", "Supply Air", roughness ?? new DuctRoughness(0.0003, DuctProvenance.Geometry),
            new DuctRevitValues(null, velocity, null, null), [p0, p1], $"u{id}");

    private static DuctFact Fact(string key, double value) => new(key, value, null, "", DuctProvenance.DesignerStated);

    [Test]
    public void Two_collinear_ducts_two_inches_apart_are_measured_open_ends_keyed_by_connector() {
        const double gap = 2.0 / 12;
        var left = Duct(10, [0, 0, 0], [5, 0, 0], Port(0, [0, 0, 0]), Port(1, [5, 0, 0]));
        var right = Duct(11, [5 + gap, 0, 0], [10, 0, 0], Port(0, [5 + gap, 0, 0]), Port(1, [10, 0, 0]));

        var issues = DuctHealth.Assess([], [left, right], Defaults);

        Assert.That(issues.Select(i => i.Id), Is.EquivalentTo(new[] {
            "open-end:u10:0", "open-end:u10:1", "open-end:u11:0", "open-end:u11:1"
        }));
        var end = issues.Single(i => i.Id == "open-end:u10:1");
        Assert.Multiple(() => {
            Assert.That(end.ElementId, Is.EqualTo(10));
            Assert.That(end.Connector, Is.EqualTo(1));
            var mate = end.Near!.Ports.Single();
            Assert.That((mate.ElementId, mate.Connector), Is.EqualTo((11L, 0)));
            Assert.That(mate.GapIn, Is.EqualTo(2).Within(1e-9));
            Assert.That(mate.FacingDot, Is.EqualTo(-1).Within(1e-9));
            Assert.That(mate.AxialIn, Is.EqualTo(2).Within(1e-9));
            Assert.That(mate.LateralIn, Is.EqualTo(0).Within(1e-9));
            Assert.That(mate.PartnerVacant, Is.True);
            Assert.That(end.Near.Ports.Select(p => (p.ElementId, p.Connector)), Is.EquivalentTo(new[] { (11L, 0) }));
            Assert.That(end.Near.Bodies.Select(b => b.SegmentId), Is.EqualTo(new[] { 11L }));
        });
    }

    [Test]
    public void A_capped_connector_near_an_open_end_names_its_cap() {
        const double gap = 2.6 / 12;
        var left = Duct(10, [0, 0, 0], [5, 0, 0], Port(0, [0, 0, 0]), Port(1, [5, 0, 0]));
        var right = Duct(11, [5 + gap, 0, 0], [10, 0, 0], Port(0, [5 + gap, 0, 0], to: 12), Port(1, [10, 0, 0]));
        var cap = Node(12, DuctNodeKind.Cap, [5 + gap, 0, 0], [Port(0, [5 + gap, 0, 0], to: 11)]);

        var end = DuctHealth.Assess([cap], [left, right], Defaults).Single(i => i.Id == "open-end:u10:1");

        var capped = end.Near!.Ports.Single(p => p.ElementId == 11 && p.Connector == 0);
        Assert.Multiple(() => {
            Assert.That(capped.CappedBy, Is.EqualTo(12));
            Assert.That(capped.GapIn, Is.EqualTo(2.6).Within(1e-9));
            Assert.That(end.Near.Faces.Single(face => face.ElementId == 11).GapIn,
                Is.EqualTo(1.6).Within(1e-9), "Project A cap 14107111 projects one inch beyond the connector");
            Assert.That(capped.PartnerVacant, Is.False, "an occupied connector is not vacant");
            Assert.That(end.Near.Ports.Where(p => p.ElementId != 11).All(p => p.CappedBy is null), Is.True);
        });
    }

    [Test]
    public void Candidate_box_bounds_the_search_and_signed_axial_lateral_expose_overlap() {
        var fc4 = Node(6034271, DuctNodeKind.Equipment, [286.4006, 599.0566, -9.4079], [
            Port(3, [286.1649, 599.2923, -9.375], cls: "ReturnAir", facing: [0, 0, -1])
        ]);
        var fr1 = Node(6404729, DuctNodeKind.Equipment, [286.3167, 599.444, -9.6875], [
            Port(4, [286.3167, 599.444, -9.125], cls: "ReturnAir", facing: [0, 0, 1])
        ]);

        var wide = DuctHealth.Assess([fc4, fr1], [], new DuctHealthTolerances(36));
        var mate = wide.Single(i => i.Id == "open-end:u6034271:3").Near!.Ports.Single(p => p.ElementId == 6404729 && p.Connector == 4);
        Assert.Multiple(() => {
            Assert.That(mate.GapIn, Is.EqualTo(3.953742874796216).Within(1e-6));
            Assert.That(mate.FacingDot, Is.EqualTo(-1).Within(1e-9));
            Assert.That(mate.AxialIn, Is.EqualTo(-3.0).Within(1e-9), "negative axial exposes overlap behind inlet");
            Assert.That(mate.LateralIn, Is.EqualTo(2.5752829622).Within(1e-6));
            Assert.That(mate.PartnerVacant, Is.True);
        });

        var tight = DuctHealth.Assess([fc4, fr1], [], new DuctHealthTolerances(3));
        Assert.That(tight.Single(i => i.Id == "open-end:u6034271:3").Near!.Ports, Is.Empty, "3.954 in exceeds a 3 in search box");
    }

    [Test]
    public void Unresolved_and_excluded_peers_are_not_vacant_and_not_open_ends() {
        const double gap = 2.0 / 12;
        var left = Duct(10, [0, 0, 0], [5, 0, 0], Port(0, [0, 0, 0]), Port(1, [5, 0, 0]));
        var unresolved = Duct(11, [5 + gap, 0, 0], [10, 0, 0], Port(0, [5 + gap, 0, 0], peer: DuctPeer.Unresolved), Port(1, [10, 0, 0]));
        var excluded = Duct(12, [5 + gap, 0.25, 0], [10, 0.25, 0], Port(0, [5 + gap, 0.25, 0], peer: DuctPeer.Excluded(999, 0)), Port(1, [10, 0.25, 0]));

        var issues = DuctHealth.Assess([], [left, unresolved, excluded], Defaults);

        Assert.That(issues.Select(i => i.Id), Does.Not.Contain("open-end:u11:0"));
        Assert.That(issues.Select(i => i.Id), Does.Not.Contain("open-end:u12:0"));
        var nearPorts = issues.Single(i => i.Id == "open-end:u10:1").Near!.Ports;
        Assert.Multiple(() => {
            Assert.That(nearPorts.Single(p => p.ElementId == 11 && p.Connector == 0).PartnerVacant, Is.False, "unresolved peer must never claim vacant");
            Assert.That(nearPorts.Single(p => p.ElementId == 12 && p.Connector == 0).PartnerVacant, Is.False, "excluded peer must never claim vacant");
        });
    }

    [Test]
    public void Loop_cores_are_canonical_and_invariant_under_shuffled_input() {
        var ring = new List<DuctSegment> {
            Duct(40, [0, 0, 0], [10, 0, 0], Port(0, [0, 0, 0], 43, 1), Port(1, [10, 0, 0], 41, 0)),
            Duct(41, [10, 0, 0], [10, 10, 0], Port(0, [10, 0, 0], 40, 1), Port(1, [10, 10, 0], 42, 0)),
            Duct(42, [10, 10, 0], [0, 10, 0], Port(0, [10, 10, 0], 41, 1), Port(1, [0, 10, 0], 43, 0)),
            Duct(43, [0, 10, 0], [0, 0, 0], Port(0, [0, 10, 0], 42, 1), Port(1, [0, 0, 0], 40, 0))
        };
        var reversed = ring.AsEnumerable().Reverse()
            .Select(s => s with { Connectors = s.Connectors.AsEnumerable().Reverse().ToList() }).ToList();

        var loopA = DuctHealth.Assess([], ring, Defaults).Single(i => i.Kind == DuctIssueKind.Loop);
        var loopB = DuctHealth.Assess([], reversed, Defaults).Single(i => i.Kind == DuctIssueKind.Loop);

        Assert.Multiple(() => {
            Assert.That(loopA.Id, Is.EqualTo("loop:u40"));
            Assert.That(loopA.ElementId, Is.EqualTo(40));
            Assert.That(loopA.LoopMembers, Is.EqualTo(new long[] { 40, 41, 42, 43 }));
            Assert.That(loopB.Id, Is.EqualTo(loopA.Id));
            Assert.That(loopB.ElementId, Is.EqualTo(loopA.ElementId));
            Assert.That(loopB.LoopMembers, Is.EqualTo(loopA.LoopMembers));
        });
    }

    [Test]
    public void An_unmeasured_read_lists_its_open_ends_without_a_neighbourhood() {
        const double gap = 2.0 / 12;
        var left = Duct(10, [0, 0, 0], [5, 0, 0], Port(0, [0, 0, 0]), Port(1, [5, 0, 0]));
        var right = Duct(11, [5 + gap, 0, 0], [10, 0, 0], Port(0, [5 + gap, 0, 0]), Port(1, [10, 0, 0]));

        var issues = DuctHealth.Assess([], [left, right], Defaults, measure: false);

        Assert.That(issues.Select(i => i.Id), Is.EquivalentTo(new[] { "open-end:u10:0", "open-end:u10:1", "open-end:u11:0", "open-end:u11:1" }));
        Assert.That(issues.All(i => i.Near is null), Is.True);
    }

    [Test]
    public void An_end_pointing_into_a_duct_side_lands_on_it_as_a_tap_face() {
        var main = Duct(20, [0, 0, 0], [10, 0, 0], Port(0, [0, 0, 0], 1), Port(1, [10, 0, 0], 2));
        var side = (8.0 / 2 + 1) / 12;
        var branch = Duct(21, [5, 3, 0], [5, side, 0], Port(0, [5, 3, 0], 3), Port(1, [5, side, 0]));

        var end = DuctHealth.Assess([], [main, branch], Defaults).Single(i => i.Id == "open-end:u21:1");

        var tap = end.Near!.Faces.Single();
        Assert.Multiple(() => {
            Assert.That(tap.Kind, Is.EqualTo("tap"));
            Assert.That(tap.ElementId, Is.EqualTo(20));
            Assert.That(tap.Connector, Is.Null);
            Assert.That(tap.GapIn, Is.EqualTo(1).Within(1e-9));
            Assert.That(tap.AtFt, Is.EqualTo(5).Within(1e-9));
            var body = end.Near.Bodies.Single(b => b.SegmentId == 20);
            Assert.That(body.TapGapIn, Is.EqualTo(1).Within(1e-9));
            Assert.That(body.TapPoint![1], Is.EqualTo(4.0 / 12).Within(1e-9));
        });
    }

    [Test]
    public void Stub_loop_air_type_change_size_roughness_velocity_flow_and_drop_are_element_keyed() {
        var nodes = new List<DuctNode> {
            Node(30, DuctNodeKind.Terminal, [0, 20, 0], [Port(0, [0, 20, 0], 50, 1)]),
            Node(31, DuctNodeKind.Accessory, [0, 30, 0], [Port(0, [0, 30, 0], 51, 1), Port(1, [0, 31, 0], 52, 0, "ReturnAir")]),
            Node(32, DuctNodeKind.Terminal, [9, 9, 9], [Port(0, [9, 9, 9], 53, 1)], Fact(DuctNetwork.TerminalFlow, 100))
        };
        var segments = new List<DuctSegment> {
            Duct(40, [0, 0, 0], [10, 0, 0], Port(0, [0, 0, 0], 43, 1), Port(1, [10, 0, 0], 41, 0)),
            Duct(41, [10, 0, 0], [10, 10, 0], Port(0, [10, 0, 0], 40, 1), Port(1, [10, 10, 0], 42, 0)),
            Duct(42, [10, 10, 0], [0, 10, 0], Port(0, [10, 10, 0], 41, 1), Port(1, [0, 10, 0], 43, 0)),
            Duct(43, [0, 10, 0], [0, 10 - 1.0 / 6, 0], Port(0, [0, 10, 0], 42, 1), Port(1, [0, 0, 0], 40, 0)),
            Duct(50, [0, 21, 0], [0, 20, 0], Port(0, [0, 21, 0], 32, 0), Port(1, [0, 20, 0], 30, 0), kind: DuctSegmentKind.Flex,
                roughness: new DuctRoughness(0.0003, DuctProvenance.RevitDefault)),
            Duct(51, [0, 29, 0], [0, 30, 0], Port(0, [0, 29, 0], 32, 0), Port(1, [0, 30, 0], 31, 0), d: 40, velocity: 2500),
            Duct(52, [0, 31, 0], [0, 32, 0], Port(0, [0, 31, 0], 31, 1, "SupplyAir"), Port(1, [0, 32, 0], 99, 0))
        };

        var ids = DuctHealth.Assess(nodes, segments, Defaults).Select(i => i.Id).ToList();

        Assert.That(ids, Is.SupersetOf(new[] {
            "stub:u43", "no-terminal-flow:u30", "no-component-drop:u31", "default-flex-roughness:u50", "implausible-size:u51",
            "high-velocity:u51", "air-type-change:u31:1", "air-type-change:u52:0"
        }));
        Assert.That(ids.Count(i => i.StartsWith("loop:", StringComparison.Ordinal)), Is.EqualTo(1), "one ring, one closer");
        Assert.That(ids, Has.None.StartWith("no-terminal-flow:u32"));
    }

    private static DuctNode Damper(long id, double[] at, double[]? facing0 = null, double[]? facing1 = null) {
        var half = 0.03 / 12;
        return Node(id, DuctNodeKind.Accessory, at, [
            Port(1, [at[0] + half, at[1], at[2]], facing: facing0 ?? [1, 0, 0]),
            Port(2, [at[0] - half, at[1], at[2]], facing: facing1 ?? [-1, 0, 0])
        ]);
    }

    [Test]
    public void A_damper_inside_a_duct_aligned_with_it_and_unconnected_is_inline_on_it() {
        var host = Duct(1, [0, 0, 0], [10, 0, 0], Port(0, [0, 0, 0]), Port(1, [10, 0, 0], 3, 0));
        var next = Duct(3, [10, 0, 0], [20, 0, 0], Port(0, [10, 0, 0], 1, 1), Port(1, [20, 0, 0]));

        var issues = DuctHealth.Assess([Damper(9, [4, 0, 0])], [host, next], Defaults);

        var inline = issues.Single(i => i.Kind == DuctIssueKind.Inline);
        Assert.Multiple(() => {
            Assert.That(inline.Id, Is.EqualTo("inline:u9"));
            Assert.That(inline.ElementId, Is.EqualTo(9));
            Assert.That(inline.Connector, Is.Null);
            Assert.That(inline.Inline!.SegmentId, Is.EqualTo(1));
            Assert.That(inline.Inline.AtFt, Is.EqualTo(4).Within(1e-4));
            Assert.That(inline.Inline.Ports, Is.EqualTo(new[] { 2, 1 }));
            Assert.That(inline.Note, Does.Contain("lies inside duct 1, 4.00 ft along it"));
            Assert.That(issues.Select(i => i.Id), Is.SupersetOf(new[] { "open-end:u9:1", "open-end:u9:2" }));
        });
        Assert.That(DuctHealth.Assess([Damper(9, [4, 0, 0])], [host, next], Defaults, measure: false)
            .Where(i => i.Kind == DuctIssueKind.Inline), Is.Empty, "an unmeasured read finds no inline part");
    }

    [Test]
    public void A_connected_crossways_outside_or_other_class_part_is_not_inline() {
        DuctSegment Host() => Duct(1, [0, 0, 0], [10, 0, 0], Port(0, [0, 0, 0]), Port(1, [10, 0, 0]));
        static bool Inline(IReadOnlyList<DuctNode> nodes, IReadOnlyList<DuctSegment> segments) =>
            DuctHealth.Assess(nodes, segments, Defaults).Any(i => i.Kind == DuctIssueKind.Inline);

        var joined = Damper(9, [4, 0, 0]);
        joined = joined with { Connectors = [joined.Connectors[0] with { Peer = DuctPeer.Element(2, 0) }, joined.Connectors[1]] };
        var across = Damper(9, [4, 0, 0], [0, 1, 0], [0, -1, 0]);
        var returnAir = Damper(9, [4, 0, 0]);
        returnAir = returnAir with { Connectors = returnAir.Connectors.Select(c => c with { Classification = "ReturnAir" }).ToList() };
        Assert.Multiple(() => {
            Assert.That(Inline([Damper(9, [4, 0, 0])], [Host()]), Is.True);
            Assert.That(Inline([joined], [Host()]), Is.False, "one end connected");
            Assert.That(Inline([across], [Host()]), Is.False, "across the run");
            Assert.That(Inline([Damper(9, [4, 1, 0])], [Host()]), Is.False, "outside the body");
            Assert.That(Inline([returnAir], [Host()]), Is.False, "another air class");
            Assert.That(Inline([Damper(9, [4, 0, 0]), Damper(8, [6, 0, 0])], [Host()]) &&
                DuctHealth.Assess([Damper(9, [4, 0, 0]), Damper(8, [6, 0, 0])], [Host()], Defaults)
                    .Count(i => i.Kind == DuctIssueKind.Inline) == 1, Is.True, "one inline part per duct");
        });
    }

    [Test]
    public void A_bounded_read_measures_against_context_but_reports_only_its_own_elements() {
        const double gap = 2.0 / 12;
        var left = Duct(10, [0, 0, 0], [5, 0, 0], Port(0, [0, 0, 0]), Port(1, [5, 0, 0]));
        var rightVacant = Duct(11, [5 + gap, 0, 0], [10, 0, 0], Port(0, [5 + gap, 0, 0]), Port(1, [10, 0, 0]));
        var rightOccupied = Duct(12, [5 + gap, 0.25, 0], [10, 0.25, 0], Port(0, [5 + gap, 0.25, 0], to: 99), Port(1, [10, 0.25, 0]));

        var issues = DuctHealth.Assess([], [left], Defaults, contextSegments: [rightVacant, rightOccupied]);

        Assert.That(issues.Select(i => i.Id), Is.EquivalentTo(new[] { "open-end:u10:0", "open-end:u10:1" }));
        var ports = issues.Single(i => i.Id == "open-end:u10:1").Near!.Ports;
        Assert.Multiple(() => {
            var vacant = ports.Single(p => p.ElementId == 11 && p.Connector == 0);
            Assert.That(vacant.PartnerVacant, Is.True);
            Assert.That(vacant.AxialIn, Is.EqualTo(2).Within(1e-9));
            Assert.That(vacant.LateralIn, Is.EqualTo(0).Within(1e-9));
            var occupied = ports.Single(p => p.ElementId == 12 && p.Connector == 0);
            Assert.That(occupied.PartnerVacant, Is.False);
            Assert.That(occupied.LateralIn, Is.EqualTo(3).Within(1e-9));
        });
    }

    [Test]
    public void Groups_index_the_issues_on_their_elements() {
        var a = DuctNetwork.Analyze([], [Duct(10, [0, 0, 0], [5, 0, 0], Port(0, [0, 0, 0]), Port(1, [5, 0, 0]))]);
        var issues = DuctHealth.Assess(a.Nodes, a.Segments, Defaults);
        Assert.That(DuctHealth.Index(a.Groups, a.Nodes, a.Segments, issues).Single().IssueIds,
            Is.EquivalentTo(new[] { "open-end:u10:0", "open-end:u10:1" }));
    }

    private const string Chadds = "C:/Users/kaitp/source/repos/Pe.Tools/.artifacts/tmp/ducts-sheet/chadds-snapshot-raw.json";

    [Test, Explicit("writes the retained Chadds health fixture")]
    public void Write_retained_chadds_health() {
        if (!File.Exists(Chadds)) Assert.Ignore($"{Chadds} is absent");
        var settings = new JsonSerializerSettings {
            ContractResolver = new DefaultContractResolver { NamingStrategy = new CamelCaseNamingStrategy { ProcessDictionaryKeys = false } },
            Converters = [new StringEnumConverter(new CamelCaseNamingStrategy())]
        };
        var serializer = JsonSerializer.Create(settings);
        var root = JObject.Parse(File.ReadAllText(Chadds).TrimStart('\uFEFF'));
        var result = (JObject)root["result"]!;
        var nodes = result["nodes"]!.ToObject<List<DuctNode>>(serializer)!;
        var segments = result["segments"]!.ToObject<List<DuctSegment>>(serializer)!;
        var groups = result["groups"]!.ToObject<List<DuctGroup>>(serializer)!;
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var issues = DuctHealth.Assess(nodes, segments, Defaults);
        TestContext.Progress.WriteLine($"assessed {nodes.Count + segments.Count} elements in {clock.ElapsedMilliseconds} ms: {issues.Count} issues");
        var write = JsonSerializer.Create(new JsonSerializerSettings {
            NullValueHandling = NullValueHandling.Ignore,
            ContractResolver = settings.ContractResolver,
            Converters = [new StringEnumConverter()]
        });
        result["issues"] = JArray.FromObject(issues, write);
        result["groups"] = JArray.FromObject(DuctHealth.Index(groups, nodes, segments, issues), write);
        result["tolerances"] = JObject.FromObject(Defaults, write);
        File.WriteAllText(Path.Combine(Path.GetDirectoryName(Chadds)!, "chadds-snapshot-health.json"), root.ToString(Formatting.None));
    }

    private static string SheetFixtures([CallerFilePath] string source = "") =>
        Path.GetFullPath(Path.Combine(Path.GetDirectoryName(source)!, "..", "..", "..",
            "ts", "products", "ducts", "domain", "src", "fixtures"));

    [Test]
    public void Synthetic_sheet_health() {
        var inputs = Path.Combine(SheetFixtures(), "synthetic-health-inputs.json");
        var output = Path.Combine(SheetFixtures(), "synthetic-health.json");
        Assert.That(File.Exists(inputs), $"missing {inputs}");
        var read = new JsonSerializerSettings {
            ContractResolver = new DefaultContractResolver { NamingStrategy = new CamelCaseNamingStrategy { ProcessDictionaryKeys = false } },
            Converters = [new StringEnumConverter(new CamelCaseNamingStrategy())]
        };
        var serializer = JsonSerializer.Create(read);
        var write = JsonSerializer.Create(new JsonSerializerSettings {
            NullValueHandling = NullValueHandling.Ignore,
            ContractResolver = read.ContractResolver,
            Converters = [new StringEnumConverter()]
        });
        var result = new JObject();
        foreach (var (key, value) in JObject.Parse(File.ReadAllText(inputs))) {
            var graph = (JObject)value!;
            var t = graph["tolerances"] as JObject;
            var tolerances = new DuctHealthTolerances(
                t?["candidateBoxIn"]?.Value<double>() ?? DuctHealth.CandidateBoxIn);
            var issues = DuctHealth.Assess(
                graph["nodes"]!.ToObject<List<DuctNode>>(serializer)!,
                graph["segments"]!.ToObject<List<DuctSegment>>(serializer)!,
                tolerances);
            result[key] = new JObject {
                ["issues"] = JArray.FromObject(issues, write),
                ["tolerances"] = JObject.FromObject(tolerances, write)
            };
        }
        if (Environment.GetEnvironmentVariable("PE_WRITE_FIXTURES") == "1")
            File.WriteAllText(output, result.ToString(Formatting.Indented).Replace("\r\n", "\n") + "\n");
        Assert.That(File.Exists(output), $"missing {output}; run with PE_WRITE_FIXTURES=1");
        Assert.That(JToken.DeepEquals(JToken.Parse(File.ReadAllText(output)), result), Is.True,
            $"{output} drifted from DuctHealth; run with PE_WRITE_FIXTURES=1");
    }

    private static string DomainSrc([CallerFilePath] string source = "") =>
        Path.GetFullPath(Path.Combine(Path.GetDirectoryName(source)!, "..", "..", "..",
            "ts", "products", "ducts", "domain", "src"));

    [Test]
    public void Saved_real_captures_match_duct_health() {
        var read = new JsonSerializerSettings {
            ContractResolver = new DefaultContractResolver { NamingStrategy = new CamelCaseNamingStrategy { ProcessDictionaryKeys = false } },
            Converters = [new StringEnumConverter(new CamelCaseNamingStrategy())]
        };
        var serializer = JsonSerializer.Create(read);
        var write = JsonSerializer.Create(new JsonSerializerSettings {
            NullValueHandling = NullValueHandling.Ignore,
            ContractResolver = read.ContractResolver,
            Converters = [new StringEnumConverter()]
        });
        var files = new[] {
            Path.Combine(DomainSrc(), "fans", "calc", "fixtures", "chadds-fc4-extension.json"),
            Path.Combine(DomainSrc(), "fans", "calc", "fixtures", "muas-real.json"),
            Path.Combine(DomainSrc(), "fans", "calc", "fixtures", "muas-local-20261102.json"),
            Path.Combine(DomainSrc(), "fixtures", "manual-d-20261102.json")
        };
        foreach (var path in files) {
            Assert.That(File.Exists(path), $"missing {path}");
            var root = JObject.Parse(File.ReadAllText(path));
            var target = root["result"] as JObject ?? root;
            var nodes = target["nodes"]!.ToObject<List<DuctNode>>(serializer)!;
            var segments = target["segments"]!.ToObject<List<DuctSegment>>(serializer)!;
            var groups = target["groups"]?.ToObject<List<DuctGroup>>(serializer) ?? [];
            var tolerances = new DuctHealthTolerances(
                target["tolerances"]?["candidateBoxIn"]?.Value<double>() ?? DuctHealth.CandidateBoxIn);
            var issues = DuctHealth.Assess(nodes, segments, tolerances);
            var expectedIssues = JArray.FromObject(issues, write);
            var expectedTolerances = JObject.FromObject(tolerances, write);
            var expectedGroups = groups.Count > 0 ? JArray.FromObject(DuctHealth.Index(groups, nodes, segments, issues), write) : null;
            if (Environment.GetEnvironmentVariable("PE_WRITE_FIXTURES") == "1") {
                target["issues"] = expectedIssues;
                target["tolerances"] = expectedTolerances;
                if (expectedGroups is not null) target["groups"] = expectedGroups;
                var compact = JsonConvert.SerializeObject(root, new JsonSerializerSettings {
                    Formatting = Formatting.None,
                    StringEscapeHandling = StringEscapeHandling.EscapeNonAscii
                });
                File.WriteAllText(path, compact + "\n");
            }
            var saved = JObject.Parse(File.ReadAllText(path));
            var savedTarget = saved["result"] as JObject ?? saved;
            Assert.That(JToken.DeepEquals(savedTarget["issues"], expectedIssues), Is.True,
                $"{path} issues drifted from DuctHealth; run with PE_WRITE_FIXTURES=1");
            Assert.That(JToken.DeepEquals(savedTarget["tolerances"], expectedTolerances), Is.True,
                $"{path} tolerances drifted from DuctHealth; run with PE_WRITE_FIXTURES=1");
            if (expectedGroups is not null)
                Assert.That(JToken.DeepEquals(savedTarget["groups"], expectedGroups), Is.True,
                    $"{path} groups drifted from DuctHealth; run with PE_WRITE_FIXTURES=1");
        }
    }

    [Test]
    public void Renumbering_every_element_keeps_every_issue_id() {
        DuctConnector Move(DuctConnector c, Func<long, long> to) => DuctPeer.ElementTargetOf(c) is { } peer
            ? c with { Peer = DuctPeer.Element(to(peer.ElementId), peer.Connector) } : c;
        IReadOnlyList<string> Ids(IReadOnlyList<DuctNode> nodes, IReadOnlyList<DuctSegment> segments) =>
            DuctHealth.Assess(nodes, segments, Defaults).Select(i => i.Id).ToList();
        void Holds(string name, IReadOnlyList<DuctNode> nodes, IReadOnlyList<DuctSegment> segments) {
            var ids = nodes.Select(n => n.Id).Concat(segments.Select(s => s.Id)).OrderBy(id => id).ToList();
            var map = ids.Zip(ids.AsEnumerable().Reverse()).ToDictionary(p => p.First, p => p.Second);
            long To(long id) => map.TryGetValue(id, out var next) ? next : id;
            var before = Ids(nodes, segments);
            var after = Ids(
                nodes.Select(n => n with { Id = To(n.Id), Connectors = n.Connectors.Select(c => Move(c, To)).ToList() }).ToList(),
                segments.Select(s => s with { Id = To(s.Id), Connectors = s.Connectors.Select(c => Move(c, To)).ToList() }).ToList());
            Assert.That(before, Is.Not.Empty, name);
            Assert.That(after, Is.EqualTo(before), name);
        }

        Holds("a ring", [], [
            Duct(40, [0, 0, 0], [10, 0, 0], Port(0, [0, 0, 0], 43, 1), Port(1, [10, 0, 0], 41, 0)),
            Duct(41, [10, 0, 0], [10, 10, 0], Port(0, [10, 0, 0], 40, 1), Port(1, [10, 10, 0], 42, 0)),
            Duct(42, [10, 10, 0], [0, 10, 0], Port(0, [10, 10, 0], 41, 1), Port(1, [0, 10, 0], 43, 0)),
            Duct(43, [0, 10, 0], [0, 0, 0], Port(0, [0, 10, 0], 42, 1), Port(1, [0, 0, 0], 40, 0))
        ]);
        var serializer = JsonSerializer.Create(new JsonSerializerSettings {
            ContractResolver = new DefaultContractResolver { NamingStrategy = new CamelCaseNamingStrategy { ProcessDictionaryKeys = false } },
            Converters = [new StringEnumConverter(new CamelCaseNamingStrategy())]
        });
        foreach (var path in new[] {
            Path.Combine(DomainSrc(), "fans", "calc", "fixtures", "muas-real.json"),
            Path.Combine(DomainSrc(), "fixtures", "manual-d-20261102.json")
        }) {
            var root = JObject.Parse(File.ReadAllText(path));
            Holds(path, root["nodes"]!.ToObject<List<DuctNode>>(serializer)!, root["segments"]!.ToObject<List<DuctSegment>>(serializer)!);
        }
    }

    [Test]
    public void DuctPeer_rejects_inconsistent_kind_and_target() {
        var settings = new JsonSerializerSettings {
            ContractResolver = new DefaultContractResolver { NamingStrategy = new CamelCaseNamingStrategy { ProcessDictionaryKeys = false } },
            Converters = [new StringEnumConverter(new CamelCaseNamingStrategy())]
        };

        Assert.Throws<ArgumentException>(() => new DuctPeer(DuctPeerKind.Element, null));
        Assert.Throws<ArgumentException>(() => new DuctPeer(DuctPeerKind.Excluded, null));
        Assert.Throws<ArgumentException>(() => new DuctPeer(DuctPeerKind.Vacant, new DuctRef(1, 0)));
        Assert.Throws<ArgumentException>(() => new DuctPeer(DuctPeerKind.Unresolved, new DuctRef(1, 0)));

        Assert.Throws<ArgumentException>(() => JsonConvert.DeserializeObject<DuctPeer>("""{"kind":"element"}""", settings));
        Assert.Throws<ArgumentException>(() => JsonConvert.DeserializeObject<DuctPeer>("""{"kind":"element","target":null}""", settings));
        Assert.Throws<ArgumentException>(() => JsonConvert.DeserializeObject<DuctPeer>("""{"kind":"excluded"}""", settings));
        Assert.Throws<ArgumentException>(() => JsonConvert.DeserializeObject<DuctPeer>("""{"kind":"vacant","target":{"elementId":1,"connector":0}}""", settings));
        Assert.Throws<ArgumentException>(() => JsonConvert.DeserializeObject<DuctPeer>("""{"kind":"unresolved","target":{"elementId":1,"connector":0}}""", settings));

        Assert.That(JsonConvert.DeserializeObject<DuctPeer>("""{"kind":"vacant"}""", settings), Is.EqualTo(DuctPeer.Vacant));
        Assert.That(JsonConvert.DeserializeObject<DuctPeer>("""{"kind":"unresolved"}""", settings), Is.EqualTo(DuctPeer.Unresolved));
        Assert.That(JsonConvert.DeserializeObject<DuctPeer>("""{"kind":"element","target":{"elementId":1,"connector":2}}""", settings), Is.EqualTo(DuctPeer.Element(1, 2)));
        Assert.That(JsonConvert.DeserializeObject<DuctPeer>("""{"kind":"excluded","target":{"elementId":9,"connector":0}}""", settings), Is.EqualTo(DuctPeer.Excluded(9, 0)));
    }

    [Test]
    public void Chadds_fc4_assumed_vacant_control_measures_exact_overlap() {
        var read = new JsonSerializerSettings {
            ContractResolver = new DefaultContractResolver { NamingStrategy = new CamelCaseNamingStrategy { ProcessDictionaryKeys = false } },
            Converters = [new StringEnumConverter(new CamelCaseNamingStrategy())]
        };
        var serializer = JsonSerializer.Create(read);
        var path = Path.Combine(DomainSrc(), "fans", "calc", "fixtures", "chadds-fc4-extension.json");
        var root = JObject.Parse(File.ReadAllText(path));
        var nodes = root["nodes"]!.ToObject<List<DuctNode>>(serializer)!
            .Select(n => n with {
                Connectors = n.Connectors.Select(c => c.Peer.Kind == DuctPeerKind.Unresolved ? c with { Peer = DuctPeer.Vacant } : c).ToList()
            })
            .ToList();
        var segments = root["segments"]!.ToObject<List<DuctSegment>>(serializer)!
            .Select(s => s with {
                Connectors = s.Connectors.Select(c => c.Peer.Kind == DuctPeerKind.Unresolved ? c with { Peer = DuctPeer.Vacant } : c).ToList()
            })
            .ToList();
        var issues = DuctHealth.Assess(nodes, segments, new DuctHealthTolerances(36));
        var openEnd = issues.Single(i => i.Kind == DuctIssueKind.OpenEnd && i is { ElementId: 6034271, Connector: 3 });
        Assert.That(openEnd.Id, Is.EqualTo($"open-end:{nodes.Single(n => n.Id == 6034271).UniqueId}:3"));
        var fr1 = openEnd.Near!.Ports.Single(p => p.ElementId == 6404729 && p.Connector == 4);
        Assert.That(fr1.GapIn, Is.EqualTo(3.953742874796216).Within(1e-6));
        Assert.That(fr1.FacingDot, Is.EqualTo(-1.0).Within(1e-9));
        Assert.That(fr1.AxialIn, Is.EqualTo(-3.0).Within(1e-6));
        Assert.That(fr1.LateralIn, Is.EqualTo(2.575282960883327).Within(1e-6));
        Assert.That(fr1.PartnerVacant, Is.True);
    }
}
