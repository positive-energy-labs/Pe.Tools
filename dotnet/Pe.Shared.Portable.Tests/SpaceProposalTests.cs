using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using static Pe.Shared.Portable.Tests.SpaceGeometryTests;

namespace Pe.Shared.Portable.Tests;

/// <summary>Shared J8 world: one observed host box with a floor, a duct across the aisle and a fan outside the question,
/// over real <see cref="SpaceGeometryChunkCodec" /> chunks.</summary>
internal static class ProposalFixture {
    internal static readonly Placement Host = new("host-doc", null);
    internal static readonly DocumentOpenFence Fence = new("inc-1", "open-1", 0);
    internal static readonly DateTime ObservedAt = new(2026, 12, 17, 9, 0, 0, DateTimeKind.Utc);
    internal static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    internal static readonly Aabb Observed = new(0, 0, 0, 60, 30, 12);

    internal static double[] Translate(double x, double y, double z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

    internal static SourceObservation HostObs() => new(Host, "host-doc",
        new(RevisionKind.Observed, 9, "v1", null, Fence, new("host-doc", "local", Fence, 9)), Identity, SceneSourceState.Loaded, "");

    internal static SourceObservation LinkObs(string linkUniqueId, double[] toHost) => new(new("host-doc", linkUniqueId), "link-doc",
        new(RevisionKind.Observed, 5, "lv1", null, Fence, new("link-doc", "link", Fence, 5)), toHost, SceneSourceState.Loaded, "");

    internal static EncodedGeometryChunk Solid(string doc, long id, string uniqueId, Aabb box, string category) {
        var tris = Box(new(box.MinX, box.MinY, box.MinZ), new(box.MaxX, box.MaxY, box.MaxZ));
        var row = new PrimRow(0, id, uniqueId, category, PrimKind.Solid, box, tris.Length);
        return SpaceGeometryChunkCodec.Encode(new ObservationKey(doc, uniqueId, $"ver-{uniqueId}", RepresentationKind.NativeMesh),
            category, [row], tris, GeometryCoordinatePrecision.Float64);
    }

    internal static PlacedElementRef Acquired(long id, string uniqueId, EncodedGeometryChunk chunk, Aabb? hostBox = null) =>
        new(id, uniqueId, chunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, hostBox);

    internal static (SpaceObservationSnapshot Snapshot, Dictionary<string, byte[]> Chunks) Snapshot(
        IReadOnlyList<SourceObservation> observations, IReadOnlyList<PlacedSourceSnapshot> sources, IReadOnlyList<EncodedGeometryChunk> chunks,
        Aabb? observed = null
    ) {
        var kinds = sources.Select(s => s.Kind).Distinct().ToArray();
        var rules = new SpaceCaptureRules(kinds, [], [PrimKind.Solid, PrimKind.Mesh], [], []);
        var distinct = chunks.GroupBy(c => c.Ref.Sha256).Select(g => g.First()).ToArray();
        var snapshot = new SpaceObservationSnapshot(SpaceReplayProtocol.SchemaVersion, "obs-j8-001", ObservedAt,
            SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt, new EvidenceBasis("host-doc", Fence, 9, observations),
            [new SpaceSearch([observed ?? Observed], SpaceDetail.Mesh, rules, [])], [], sources, distinct.Select(c => c.Ref).ToArray());
        return (snapshot, distinct.ToDictionary(c => c.Ref.Sha256, c => c.Bytes));
    }

    internal static readonly EncodedGeometryChunk Floor = Solid("host-doc", 100, "floor-1", new(0, 0, 0, 60, 30, 0.5), "Floors");
    internal static readonly EncodedGeometryChunk Fan = Solid("host-doc", 101, "fan-1", new(45, 20, 4, 47, 22, 6), "Mechanical Equipment");
    internal static readonly EncodedGeometryChunk Duct = Solid("host-doc", 102, "duct-1", new(8, 9, 4, 9, 15, 6), "Ducts");

    internal static (SpaceObservationSnapshot Snapshot, Dictionary<string, byte[]> Chunks) J8World() =>
        Snapshot([HostObs()], [new PlacedSourceSnapshot(0, SourceKind.Host, Host, "host-doc", [
            // Live captures carry host boxes; a moved subject must never be filtered by its stale one.
            Acquired(100, "floor-1", Floor, new(0, 0, 0, 60, 30, 0.5)), Acquired(101, "fan-1", Fan, new(45, 20, 4, 47, 22, 6)),
            Acquired(102, "duct-1", Duct, new(8, 9, 4, 9, 15, 6))
        ])], [Floor, Fan, Duct]);

    internal static SpaceProposalShape RoundRun(string category, double[] start, double[] end, double diameter) =>
        new(category, new SpaceProposalRun(start, end, new SpaceProposalProfile(SpaceProposalProfileKind.Round, DiameterFt: diameter)));

    /// <summary>J8: move the fan into the aisle, lift the duct as a round replacement, add a pipe through the moved fan.</summary>
    internal static readonly SpaceProposals J8 = new([
        new SpaceProposalEdit("move-fan", SpaceProposalEditKind.Move, new SpaceProposalSubject(Host, "fan-1"), Translate(-30, -9, 0)),
        new SpaceProposalEdit("replace-duct", SpaceProposalEditKind.Replace, new SpaceProposalSubject(Host, "duct-1"),
            Shape: RoundRun("Ducts", [8.5, 9, 9.5], [8.5, 15, 9.5], 0.8)),
        new SpaceProposalEdit("add-pipe", SpaceProposalEditKind.Add, Shape: RoundRun("Pipes", [16, 3, 5], [16, 20, 5], 0.5))
    ]);

    internal static Region BoxRegion(double x0, double y0, double z0, double x1, double y1, double z1) => new("box", Box: [x0, y0, z0, x1, y1, z1]);

    internal static SpaceReplayResponse Ask(SpaceReplayQuestion question, SpaceProposals? proposals,
        (SpaceObservationSnapshot Snapshot, Dictionary<string, byte[]> Chunks)? world = null) {
        var (snapshot, chunks) = world ?? J8World();
        return SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot, question, Proposals: proposals), chunks);
    }

    /// <summary>Runs a bounds scene through the engine and returns the metadata header of the PSC1 bytes it staged.</summary>
    internal static JObject Scene(SpaceProposals? proposals, Aabb bounds) {
        var (response, header) = RunScene(proposals, new SceneReplayRequest([], 0, SceneContextRepresentation.Meshes, Bounds: bounds));
        Assert.That(response.Status, Is.EqualTo(SpaceReplayStatus.Answered), response.Gap?.Reason);
        return header!;
    }

    /// <summary>Any scene question over the J8 world: the response, and the PSC1 metadata header when one was staged.</summary>
    internal static (SpaceReplayResponse Response, JObject? Header) RunScene(SpaceProposals? proposals, SceneReplayRequest scene) {
        var (snapshot, chunks) = J8World();
        byte[]? staged = null;
        var response = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene, Scene: scene), Proposals: proposals),
            chunks, null, write => {
                using var buffer = new MemoryStream();
                write(buffer);
                staged = buffer.ToArray();
                return (new SpaceStagedFile(SpaceGeometryChunkCodec.ComputeSha256Hex(staged), staged.LongLength), null);
            });
        if (staged is null) return (response, null);
        Assert.That(BitConverter.ToInt32(staged, 0), Is.EqualTo(0x31435350));
        return (response, JObject.Parse(System.Text.Encoding.UTF8.GetString(staged, 8, BitConverter.ToInt32(staged, 4))));
    }

    internal static SpaceReplayQuestion Sweep(Region region, double[][] polyline, double size, double clearance, FilterRequest? filter = null) =>
        new(SpaceReplayQuestionKind.Sweep, Sweep: new SweepRequest(region, polyline, size, size, clearance, filter));

    /// <summary>Response JSON with timing members removed, so two runs of one question compare byte for byte.</summary>
    internal static string Stable(SpaceReplayResponse response) {
        var token = JToken.FromObject(response, JsonSerializer.Create(SpaceReplayProtocol.CreateJsonSettings()));
        foreach (var timing in token.SelectTokens("$..*").OfType<JValue>()
                     .Where(v => v.Parent is JProperty p && (p.Name == "ms" || p.Name.EndsWith("Ms", StringComparison.Ordinal)))
                     .Select(v => (JProperty)v.Parent!).ToList())
            timing.Remove();
        return token.ToString(Formatting.None);
    }
}

[TestFixture]
public sealed class SpaceProposalTests {
    private static readonly SpaceReplayQuestion AisleSweep = ProposalFixture.Sweep(
        ProposalFixture.BoxRegion(0, 8, 0, 30, 16, 10), [[2, 12, 5], [28, 12, 5]], 1, 0.1);

    private static readonly SpaceReplayQuestion OldFanClearance = new(SpaceReplayQuestionKind.Clearance,
        Clearance: new SweepClearanceRequest([[40, 21, 5], [52, 21, 5]], 1, 1, 0.1));

    [Test]
    public void MovedFanFromOutsideTheQuestionBlocksTheAisleAndLeavesItsOldPositionClear() {
        // Observed reality: the duct blocks the aisle; the fan sits outside the aisle question, blocking only its own spot.
        var observed = ProposalFixture.Ask(AisleSweep, null);
        Assert.That(observed.Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(observed.Sweep.Obstructions!.Select(o => (o.Handle.UniqueId, o.Handle.Proposal)), Is.EquivalentTo(new[] { ("duct-1", (string?)null) }));
        Assert.That(ProposalFixture.Ask(OldFanClearance, null).Clearance!.Obstructions!.Single().Handle.UniqueId, Is.EqualTo("fan-1"));

        // The alternative: the fan was observed OUTSIDE the aisle box and is found inside it; the replaced duct is no phantom.
        var proposed = ProposalFixture.Ask(AisleSweep, ProposalFixture.J8);
        Assert.That(proposed.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(proposed.Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        var hits = proposed.Sweep.Obstructions!.Select(o => (o.Handle.UniqueId, o.Handle.Proposal)).ToArray();
        Assert.That(hits, Does.Contain(("fan-1", (string?)"move-fan")));
        Assert.That(hits, Does.Contain(("", (string?)"add-pipe")));
        Assert.That(hits.Select(h => h.UniqueId), Does.Not.Contain("duct-1"), "the replaced duct left its old position");
        var fan = proposed.Sweep.Obstructions!.Single(o => o.Handle.Proposal == "move-fan");
        Assert.That(fan.Handle.ElementId, Is.EqualTo(101));
        Assert.That(fan.Subject, Is.EqualTo(new SubjectExclusion("host-doc", ProposalFixture.Host, "fan-1")));
        Assert.That(fan.ClosestPoint![0], Is.InRange(15.0, 17.0));

        // Both positions: the fan's old spot is now clear under complete coverage.
        var oldSpot = ProposalFixture.Ask(OldFanClearance, ProposalFixture.J8);
        Assert.That(oldSpot.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));
        Assert.That(oldSpot.Clearance.Obstructions, Is.Empty);
        Assert.That(oldSpot.Provenance.ProposalsSha256, Is.EqualTo(ProposalFixture.J8.Sha256()));
    }

    [Test]
    public void ReplacedDuctLeavesNoPhantomAndItsReplacementObstructsUnderItsOwnIdentity() {
        var lifted = ProposalFixture.Sweep(ProposalFixture.BoxRegion(0, 8, 8, 30, 16, 11), [[5, 12, 9.5], [12, 12, 9.5]], 0.5, 0);
        Assert.That(ProposalFixture.Ask(lifted, null).Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));

        var proposed = ProposalFixture.Ask(lifted, ProposalFixture.J8).Sweep!;
        Assert.That(proposed.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        var replacement = proposed.Obstructions!.Single();
        Assert.That((replacement.Handle.UniqueId, replacement.Handle.ElementId, replacement.Handle.Category, replacement.Handle.Proposal),
            Is.EqualTo(("duct-1", 102L, "Ducts", (string?)"replace-duct")));
        Assert.That(replacement.Verdict, Is.EqualTo("HIT"));

        // The old duct slot answers clear at its old height: a sweep through x=8.5, z=5 meets nothing but the moved fan's absence.
        var oldSlot = ProposalFixture.Sweep(ProposalFixture.BoxRegion(0, 8, 0, 12, 16, 10), [[2, 12, 5], [12, 12, 5]], 1, 0.1);
        Assert.That(ProposalFixture.Ask(oldSlot, null).Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(ProposalFixture.Ask(oldSlot, ProposalFixture.J8).Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));
    }

    [Test]
    public void ProposalVersusProposalClashIsFoundWhenTheAddedPipeExcludesOnlyItself() {
        var alongPipe = ProposalFixture.Sweep(ProposalFixture.BoxRegion(10, 0, 0, 25, 25, 10), [[16, 3, 5], [16, 20, 5]], 0.5, 0)
            with { ProposalExclusions = ["add-pipe"] };
        var answered = ProposalFixture.Ask(alongPipe, ProposalFixture.J8);
        var clash = answered.Sweep!;
        Assert.That(clash.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(clash.Obstructions!.Select(o => o.Handle.Proposal), Is.EqualTo(new[] { "move-fan" }), "the added pipe runs through the moved fan");
        Assert.That(answered.Provenance.ProposalExclusions, Is.EqualTo(new[] { "add-pipe" }));

        // Exclusions name this request's edits on filtered kinds only.
        var unknown = ProposalFixture.Ask(alongPipe with { ProposalExclusions = ["no-such-edit"] }, ProposalFixture.J8);
        Assert.That((unknown.Gap!.Kind, unknown.Gap.Proposal), Is.EqualTo((SpaceReplayGapKind.UnsupportedQuestion, (string?)"no-such-edit")));
        Assert.That(ProposalFixture.Ask(alongPipe, null).Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.UnsupportedQuestion), "nothing to exclude without proposals");

        // Without the exclusion the pipe meets itself too; observed reality has neither proposal on that line.
        var unfiltered = ProposalFixture.Sweep(ProposalFixture.BoxRegion(10, 0, 0, 25, 25, 10), [[16, 3, 5], [16, 20, 5]], 0.5, 0);
        Assert.That(ProposalFixture.Ask(unfiltered, ProposalFixture.J8).Sweep!.Obstructions!.Select(o => o.Handle.Proposal),
            Is.EquivalentTo(new[] { "move-fan", "add-pipe" }));
        Assert.That(ProposalFixture.Ask(unfiltered, null).Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));

        // Containment inside the tessellated pipe and the moved fan names each proposal; the fan's old interior is empty.
        SpaceReplayResponse Contain(double x, double y, double z) => ProposalFixture.Ask(
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([x, y, z])), ProposalFixture.J8);
        var inPipe = Contain(16, 7, 5).Containment!;
        Assert.That((inPipe.Verdict, inPipe.ContainingHandle!.UniqueId, inPipe.ContainingHandle.ElementId, inPipe.ContainingHandle.Proposal),
            Is.EqualTo((PointContainmentVerdict.Inside, "", 0L, (string?)"add-pipe")));
        Assert.That(Contain(15.3, 11.5, 5).Containment!.ContainingHandle!.Proposal, Is.EqualTo("move-fan"));
        Assert.That(Contain(46, 21, 5).Containment!.Verdict, Is.EqualTo(PointContainmentVerdict.Outside));
    }

    [Test]
    public void EveryQuestionKindReadsTheOneEditedWorldAndNamesProposals() {
        var aisle = ProposalFixture.BoxRegion(10, 8, 0, 25, 16, 10);

        var census = ProposalFixture.Ask(new SpaceReplayQuestion(SpaceReplayQuestionKind.Census,
            Census: new CensusRequest([0, 8, 0, 30, 16, 10])), ProposalFixture.J8).Census!;
        Assert.That(census.Buckets.Select(b => (b.Category, b.Proposal)), Is.EquivalentTo(new[] {
            ("Floors", (string?)null), ("Mechanical Equipment", "move-fan"), ("Pipes", "add-pipe"), ("Ducts", "replace-duct")
        }));
        Assert.That(census.Top.Where(t => t.Handle.Proposal is not null).Select(t => t.Handle.Proposal),
            Is.EquivalentTo(new[] { "move-fan", "add-pipe", "replace-duct" }));

        var probe = ProposalFixture.Ask(new SpaceReplayQuestion(SpaceReplayQuestionKind.Probe,
            Probe: new ProbeRequest(aisle, [16.5, 12.5, 2.5], MaxDistanceFt: 2.4)), ProposalFixture.J8).Probe!;
        Assert.That((probe.Ceiling!.Handle.UniqueId, probe.Ceiling.Handle.Proposal, probe.Ceiling.Z), Is.EqualTo(("fan-1", (string?)"move-fan", 4.0)));
        Assert.That(probe.Floor!.Handle.UniqueId, Is.EqualTo("floor-1"));

        var slice = ProposalFixture.Ask(new SpaceReplayQuestion(SpaceReplayQuestionKind.Slice,
            Slice: new SliceRequest(aisle, 4.5, 5.5)), ProposalFixture.J8).Slice!;
        Assert.That(slice.Elements.Select(e => e.Handle.Proposal), Is.EquivalentTo(new[] { "move-fan", "add-pipe" }));

        var corridor = ProposalFixture.Ask(new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor,
            Corridor: new CorridorQueryRequest([40, 16, 1, 55, 26, 10])), ProposalFixture.J8).Corridor!;
        Assert.That(corridor.Obstacles, Is.Empty, "the fan's old position holds no phantom obstacle");

        var route = new RouteRequest([0, 8, 0.5, 30, 16, 9], new([2, 12, 5], [1, 0, 0], 1), new([28, 12, 5], [-1, 0, 0], 1),
            1, 1, 0.167, 0.25, 1, CheckPolyline: [[2, 12, 5], [28, 12, 5]]);
        var observedRoute = ProposalFixture.Ask(new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: route), null).Route!;
        var observedOption = observedRoute.Advisory.Concat(observedRoute.Certified).Single();
        Assert.That((observedOption.Verdict, observedOption.Obstacle?.SubjectUniqueId, observedOption.ObstacleProposal),
            Is.EqualTo((RouteVerdict.Blocked, (string?)"duct-1", (string?)null)));
        var proposedRoute = ProposalFixture.Ask(new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: route), ProposalFixture.J8).Route!;
        var option = proposedRoute.Advisory.Concat(proposedRoute.Certified).Single();
        Assert.That(option.Verdict, Is.EqualTo(RouteVerdict.Blocked), option.Reason);
        Assert.That(option.ObstacleProposal, Is.AnyOf("move-fan", "add-pipe"));
        Assert.That(option.Obstacle!.SubjectUniqueId, Is.EqualTo(option.ObstacleProposal == "move-fan" ? "fan-1" : ""));
    }

    [Test]
    public void ObliqueProposedSolidsPassTheRoutersExactConvexityProof() {
        // An empty observed room and a straight route along y=5, z=5: each shape sits well away from it, or crosses it.
        var room = ProposalFixture.Snapshot([ProposalFixture.HostObs()],
            [new PlacedSourceSnapshot(0, SourceKind.Host, ProposalFixture.Host, "host-doc", [])], [], new Aabb(0, 0, 0, 40, 30, 12));
        var route = new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: new RouteRequest([0, 0, 0, 40, 30, 12],
            new([2, 5, 5], [1, 0, 0], 1), new([28, 5, 5], [-1, 0, 0], 1), 1, 1, 0.2, 0.5, 1, CheckPolyline: [[2, 5, 5], [28, 5, 5]]));
        RouteOption Ask(SpaceProposalShape shape) {
            var answer = ProposalFixture.Ask(route, new SpaceProposals([new SpaceProposalEdit("shape", SpaceProposalEditKind.Add, Shape: shape)]), room);
            return answer.Route!.Certified.Concat(answer.Route.Advisory).Single();
        }
        SpaceProposalShape Round(double[] start, double[] end) => ProposalFixture.RoundRun("Pipes", start, end, 0.5);
        var (c30, s30) = (Math.Cos(Math.PI / 6), Math.Sin(Math.PI / 6));
        var tilt = 1 / Math.Sqrt(2);

        var away = new Dictionary<string, SpaceProposalShape> {
            ["45-degree round run"] = Round([10, 20, 5], [15, 25, 5]),
            ["round run oblique in all three axes"] = Round([10, 18, 2], [17, 24, 9]),
            ["45-degree rect run"] = new("Ducts", new SpaceProposalRun([10, 20, 5], [15, 25, 5],
                new SpaceProposalProfile(SpaceProposalProfileKind.Rect, WidthFt: 1, HeightFt: 1, Up: [0, 0, 1]))),
            ["box turned on two axes"] = new("Mechanical Equipment", Box: new SpaceProposalBox([15, 20, 5],
                [c30 * tilt, s30 * tilt, tilt], [-s30, c30, 0], [-c30 * tilt, -s30 * tilt, tilt], [1, 1, 1]))
        };
        // The old failure hung on rounding luck, so sweep seeded random directions and sizes too.
        var random = new Random(8785);
        for (var i = 0; i < 48; i++) {
            var (dx, dy, dz) = (random.NextDouble() * 2 - 1, random.NextDouble() * 2 - 1, random.NextDouble() * 2 - 1);
            var length = 1 + random.NextDouble() * 4;
            var norm = Math.Sqrt(dx * dx + dy * dy + dz * dz);
            double[] centre = [20 + random.NextDouble() * 10, 20 + random.NextDouble() * 4, 6];
            away[$"random run {i}"] = ProposalFixture.RoundRun("Pipes",
                [centre[0] - dx / norm * length, centre[1] - dy / norm * length, centre[2] - dz / norm * length],
                [centre[0] + dx / norm * length, centre[1] + dy / norm * length, centre[2] + dz / norm * length], 0.1 + random.NextDouble());
        }
        foreach (var (name, shape) in away) {
            var option = Ask(shape);
            Assert.That(option.Verdict, Is.EqualTo(RouteVerdict.Clear), $"{name}: {option.Reason}");
        }

        // The same proof blocks honestly: a 45-degree pipe across the route is a verified obstacle named by its edit.
        var crossing = Ask(Round([10, 2, 3], [15, 8, 7]));
        Assert.That((crossing.Verdict, crossing.ObstacleProposal), Is.EqualTo((RouteVerdict.Blocked, (string?)"shape")), crossing.Reason);
    }

    [Test]
    public void SceneDrawsTheEditedWorldAndFlagsEveryProposedElement() {
        var aisle = new Aabb(0, 0, 0, 30, 25, 12);
        var observed = ProposalFixture.Scene(null, aisle);
        Assert.That(Members(observed), Is.EquivalentTo(new[] { ("floor-1", (string?)null), ("duct-1", null) }));
        Assert.That(observed.ToString(Formatting.None), Does.Not.Contain("proposal"), "observed PSC1 headers are unchanged");

        var proposed = ProposalFixture.Scene(ProposalFixture.J8, aisle);
        Assert.That(Members(proposed), Is.EquivalentTo(new[] {
            ("floor-1", (string?)null), ("fan-1", "move-fan"), ("duct-1", "replace-duct"), ("", "add-pipe")
        }));
        var fan = (JObject)proposed["elements"]!.Single(e => (string?)e["handle"]!["proposal"] == "move-fan")["bounds"]!;
        Assert.That(((double)fan["minX"]!, (double)fan["minY"]!, (double)fan["maxX"]!, (double)fan["maxY"]!), Is.EqualTo((15.0, 11.0, 17.0, 13.0)));
        var duct = proposed["elements"]!.Single(e => (string?)e["handle"]!["proposal"] == "replace-duct");
        Assert.That((double)duct["bounds"]!["minZ"]!, Is.GreaterThan(9.0), "drawn lifted, not at the old slot");
        Assert.That(proposed["evidence"]!["acquisition"]!.Select(a => (string?)a["subjectUniqueId"]), Does.Not.Contain(""),
            "an added shape is never acquired evidence");
        Assert.That(proposed["evidence"]!["coverage"]!.Select(g => (string?)g["subjectUniqueId"]), Does.Not.Contain(""));

        // The fan's old neighbourhood draws without it.
        Assert.That(Members(ProposalFixture.Scene(ProposalFixture.J8, new Aabb(35, 15, 0, 55, 28, 12))),
            Is.EqualTo(new[] { ("floor-1", (string?)null) }));

        static (string?, string?)[] Members(JObject scene) =>
            scene["elements"]!.Select(e => ((string?)e["handle"]!["uniqueId"], (string?)e["handle"]!["proposal"])).ToArray();
    }

    [Test]
    public void ASceneNeverAnswersWithoutTheProposedGeometryItsBudgetCouldNotDraw() {
        // Every budget from one triangle up to the whole picture: the alternative is drawn whole, or refused by edit id.
        string[] proposed = ["move-fan", "replace-duct", "add-pipe"];
        var aisle = new Aabb(0, 0, 0, 30, 25, 12);
        var whole = ProposalFixture.Scene(ProposalFixture.J8, aisle);
        var total = whole["elements"]!.Sum(e => (int)e["vertexCount"]!) / 3;
        var outcomes = new List<string>();
        for (var budget = 1; budget <= total; budget++) {
            var (response, header) = ProposalFixture.RunScene(ProposalFixture.J8,
                new SceneReplayRequest([], 0, SceneContextRepresentation.Meshes, budget, aisle));
            if (response.Status == SpaceReplayStatus.Gap) {
                Assert.That(response.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted), $"budget {budget}");
                Assert.That(response.Gap.Proposal, Is.AnyOf(proposed), $"budget {budget}");
                Assert.That(response.Gap.Reason, Does.Contain(response.Gap.Proposal));
                outcomes.Add("refused");
                continue;
            }
            Assert.That(header!["elements"]!.Select(e => (string?)e["handle"]!["proposal"]).OfType<string>(), Is.EquivalentTo(proposed),
                $"budget {budget} answered without a proposal");
            foreach (var row in header["evidence"]!["acquisition"]!.Concat(header["evidence"]!["coverage"]!))
                Assert.That((string?)row["subjectUniqueId"], Is.Not.Empty, $"budget {budget}: a proposal disclosed under no subject");
            outcomes.Add((bool)header["completeness"]!["complete"]! ? "whole" : "observed-deferred");
        }
        // Proposals draw before observed context: some budget fits every proposal and defers only the observed floor.
        Assert.That(outcomes.Distinct(), Is.EquivalentTo(new[] { "refused", "observed-deferred", "whole" }));
    }

    [Test]
    public void AFocusSubjectRemovedByAProposalIsNamedAsRemovedNotConfirmedAbsent() {
        var fan = new SubjectExclusion("host-doc", ProposalFixture.Host, "fan-1");
        var removeFan = new SpaceProposals([new SpaceProposalEdit("remove-fan", SpaceProposalEditKind.Remove, new SpaceProposalSubject(ProposalFixture.Host, "fan-1"))]);
        var around = new Aabb(40, 15, 0, 55, 28, 12);
        SceneReplayRequest Focus(Aabb? bounds) => new([fan], 0, SceneContextRepresentation.Meshes, Bounds: bounds);

        var (observed, _) = ProposalFixture.RunScene(null, Focus(around));
        Assert.That(observed.Scene!.Artifact.Scene.Completeness.Complete, Is.True, "observed reality draws the fan");

        var (answered, header) = ProposalFixture.RunScene(removeFan, Focus(around));
        var scene = answered.Scene!.Artifact.Scene;
        Assert.That(scene.Completeness.LimitReason, Is.EqualTo("focus-removed-by-proposal"));
        Assert.That((string?)header!["unavailableElements"]!.Single()["reason"], Does.Contain("remove-fan"));
        Assert.That(header!["elements"]!.Select(e => (string?)e["handle"]!["uniqueId"]), Is.EqualTo(new[] { "floor-1" }));
        Assert.That(header["evidence"]!["coverage"]!.Select(g => (string?)g["subjectUniqueId"]), Does.Not.Contain("fan-1"),
            "nothing was omitted: the alternative has no fan to draw");

        // With nothing else to draw, the refusal names the edit rather than calling the fan confirmed absent.
        var (refused, _) = ProposalFixture.RunScene(removeFan, Focus(null));
        Assert.That((refused.Gap!.Kind, refused.Gap.Proposal), Is.EqualTo((SpaceReplayGapKind.Omitted, (string?)"remove-fan")));
        Assert.That(refused.Gap.Reason, Does.Not.Contain("confirmed absent at this model state"));
    }

    [Test]
    public void WithoutProposalsAnswersAreUnchangedAndSwitchingBackRestoresObservedReality() {
        var first = ProposalFixture.Stable(ProposalFixture.Ask(AisleSweep, null));
        Assert.That(first, Does.Not.Contain("proposal"), "no proposal member or digest leaks into an observed answer");

        // An alternative with no edits answers exactly the observed world, differing only by the echoed digest.
        var empty = new SpaceProposals([]);
        var emptyAnswer = ProposalFixture.Ask(AisleSweep, empty);
        Assert.That(emptyAnswer.Provenance.ProposalsSha256, Is.EqualTo(empty.Sha256()));
        Assert.That(ProposalFixture.Stable(emptyAnswer with { Provenance = emptyAnswer.Provenance with { ProposalsSha256 = null } }), Is.EqualTo(first));

        // The engine is stateless: asking the alternative, then observed reality again, returns the first observed answer.
        Assert.That(ProposalFixture.Stable(ProposalFixture.Ask(AisleSweep, ProposalFixture.J8)), Is.Not.EqualTo(first));
        Assert.That(ProposalFixture.Stable(ProposalFixture.Ask(AisleSweep, null)), Is.EqualTo(first));
    }
}
