using System.IO.Compression;
using NetTopologySuite.Geometries;
using NetTopologySuite.IO;
using NetTopologySuite.Operation.Union;
using Newtonsoft.Json.Linq;
using Pe.Revit.Partition;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Partition.Tests;

[TestFixture]
public sealed class NativeProposalTests {
    private static readonly GeometryFactory Factory = new();
    private static readonly Resolved Gate = new([], [], [], [], []);
    private static readonly SliceAnswer Empty = new(
        new SpatialEvidence("unit-domain", 0, DateTime.UnixEpoch, SpatialEvidence.HostInternalFt, Gate, [], [], []),
        new Searched(0, 0, 0, 0, 0), [], 0, 0);

    [Test]
    public void Courtyard_proposal_preserves_identity_and_its_walled_courtyard_is_a_room() {
        var proposal = new RoomProposal(RoomProposal.LockedPrefix + "doc|link-instance|room-7", "Courtyard room", "7",
            [Box(2, 2, 18, 18), Box(8, 8, 12, 12)]);
        var answer = Run([Box(0, 0, 20, 20), Box(30, 0, 40, 10)], [proposal]);
        var native = answer.Rooms.Single(r => r.Proposal is not null);
        var reader = new WKTReader();
        var expectedNative = reader.Read("POLYGON ((2 2,18 2,18 18,2 18,2 2),(8 8,12 8,12 12,8 12,8 8))");
        var courtyard = reader.Read("POLYGON ((8 8,12 8,12 12,8 12,8 8))");
        var expectedHeld = reader.Read(
            "MULTIPOLYGON (((0 0,20 0,20 20,0 20,0 0),(2 2,18 2,18 18,2 18,2 2)),((30 0,40 0,40 10,30 10,30 0)))");
        var rest = answer.Rooms.Where(r => r.Proposal is null).ToArray();
        var held = rest.Where(r => r.Disposition == Disposition.Held).ToArray();

        Assert.Multiple(() => {
            Assert.That(native.Proposal, Is.SameAs(proposal));
            Assert.That(native.Disposition, Is.EqualTo(Disposition.Accepted));
            Assert.That(native.Holes, Has.Count.EqualTo(1));
            Assert.That(Polygon(native).SymmetricDifference(expectedNative).Area, Is.Zero);
            // A locked room's edge is a person's wall, so the hole it rings is a room, not an empty enclosure.
            Assert.That(Polygon(rest.Single(r => r.Disposition == Disposition.Accepted)).SymmetricDifference(courtyard).Area, Is.Zero);
            Assert.That(held.Select(r => r.Reason), Is.EquivalentTo(new[] { Reasons.TooNarrow, Reasons.ZoneEdgeOnly }));
            Assert.That(UnaryUnionOp.Union(held.Select(r => (Geometry)Polygon(r)).ToList())
                .SymmetricDifference(expectedHeld).Area, Is.Zero);
            Assert.That(answer.Accounting, Is.EqualTo(new Accounting(500, 256, 244, 0, 0)));
        });
        AssertPartition(answer, expectedNative.Union(courtyard).Union(expectedHeld));
    }

    [Test]
    public void Overlapping_native_proposals_hold_the_contested_area_without_assigning_first_winner() {
        var a = new RoomProposal(RoomProposal.LockedPrefix + "room-a", "A", "1", [Box(2, 2, 12, 12)]);
        var b = new RoomProposal(RoomProposal.LockedPrefix + "room-b", "B", "2", [Box(8, 8, 18, 18)]);
        foreach (var order in new[] { new[] { a, b }, new[] { b, a } }) {
            var answer = Run([Box(0, 0, 20, 20)], order);
            var conflict = answer.Rooms.Single(r => r.Reason == "native-overlap");
            Assert.That(conflict.Disposition, Is.EqualTo(Disposition.Held));
            Assert.That(conflict.AreaSqft, Is.EqualTo(16));
            Assert.That(conflict.Proposal, Is.Null);
            Assert.That(answer.Rooms.Where(r => r.Proposal is not null).Sum(r => r.AreaSqft), Is.EqualTo(168));
            AssertPartition(answer, new WKTReader().Read("POLYGON ((0 0,20 0,20 20,0 20,0 0))"));
        }
    }

    [Test]
    public void Valid_outside_proposal_does_not_change_inside_coverage() {
        var zone = new[] { Box(0, 0, 20, 20) };
        var baseline = Run(zone, []);
        var outside = new RoomProposal(RoomProposal.LockedPrefix + "outside-room", "Outside", "9", [Box(30, 0, 40, 10)]);
        var answer = Run(zone, [outside]);

        Assert.Multiple(() => {
            Assert.That(answer.Rooms, Has.Count.EqualTo(1));
            Assert.That(answer.Rooms[0].Proposal, Is.Null);
            Assert.That(answer.Rooms[0].Disposition, Is.EqualTo(Disposition.Held));
            Assert.That(answer.Rooms[0].Reason, Is.EqualTo(baseline.Rooms[0].Reason));
            Assert.That(answer.Hold, Is.EqualTo(baseline.Hold));
            Assert.That(answer.Accounting, Is.EqualTo(new Accounting(400, 0, 400, 0, 0)));
            Assert.That(Polygon(answer.Rooms[0]).SymmetricDifference(Polygon(baseline.Rooms[0])).Area, Is.Zero);
        });
        AssertPartition(answer, new WKTReader().Read("POLYGON ((0 0,20 0,20 20,0 20,0 0))"));
    }

    [TestCase(null, 9.0, Disposition.Held, Reasons.NoFloor)]
    [TestCase(0.0, null, Disposition.Held, Reasons.NoCeiling)]
    [TestCase(0.0, 5.0, Disposition.Void, Reasons.LowHeadroom)]
    [TestCase(0.0, 9.0, Disposition.Accepted, null)]
    public void Missing_height_evidence_is_reviewable_and_only_measured_low_headroom_is_void(
        double? floor, double? ceiling, Disposition disposition, string? reason) {
        var proposal = new RoomProposal(RoomProposal.LockedPrefix + "unit-room", "Unit room", "1", [Box(0, 0, 20, 20)]);
        var room = Run(proposal.Loops, [proposal], floor, ceiling).Rooms.Single();
        Assert.That((room.Disposition, room.Reason), Is.EqualTo((disposition, reason)));
        Assert.That(room.Proposal, Is.SameAs(proposal));
    }

    [Test]
    public void The_rails_verb_adopts_every_architect_room_at_the_recorded_blob_area() {
        // Project C (project-c): TakeoffAtlas.Partition adopts architect Rooms. `answer` is the blob solver's recorded
        // answer; heights are faked, adoption is geometry. An architect room comes back at its own area, as a locked one.
        var directory = PrivateFixtures.Dir("project-c/partition/live");
        JToken Load(string name) {
            using var gzip = new GZipStream(File.OpenRead(Path.Combine(directory, name + ".json.gz")), CompressionMode.Decompress);
            return JToken.Parse(new StreamReader(gzip).ReadToEnd());
        }
        var input = Load("partition-input").ToObject<PartitionInput>()!;
        var recorded = Load("answer")["Rooms"]!.Where(r => r["Proposal"]?.Type == JTokenType.Object)
            .GroupBy(r => (string)r["Proposal"]!["SourceKey"]!).ToDictionary(g => g.Key, g => g.Sum(r => (double)r["AreaSqft"]!));
        Assert.That(recorded, Has.Count.EqualTo(10), "the fixture carries ten architect Rooms");
        var answer = Solve.RunRails(input, (_, _) => new ProbeAnswer(input.Knee.Evidence, input.Knee.Searched, null, null, 0, 0));
        var adopted = answer.Rooms.Where(r => r.Proposal != null).GroupBy(r => r.Proposal!.SourceKey)
            .ToDictionary(g => g.Key, g => g.Sum(r => r.AreaSqft));
        Assert.That(adopted.Keys, Is.EquivalentTo(recorded.Keys));
        Assert.Multiple(() => {
            foreach (var (key, sqft) in recorded)
                Assert.That(adopted[key], Is.EqualTo(sqft).Within(0.1), key[^8..]);
        });
    }

    private static PartitionAnswer Run(double[][] zone, IReadOnlyList<RoomProposal> proposals,
        double? floor = 0, double? ceiling = 9) {
        var queries = new List<(double X, double Y)>();
        // Explicit unit-domain evidence: a floor at 0 and ceiling at 9, never a live-capture claim.
        ProbeAnswer Probe(double x, double y) {
            queries.Add((x, y));
            var handle = new Handle("unit-domain", 1, "unit-hit", null, "unit", PrimKind.Solid);
            return new ProbeAnswer(Empty.Evidence, Empty.Searched,
                floor is { } f ? new ProbeHit(handle, 3.5 - f, f) : null,
                ceiling is { } c ? new ProbeHit(handle, c - 3.5, c) : null, 200, 0,
                ProbePurpose.RoomHeights);
        }
        var answer = Solve.RunRails(new PartitionInput(Empty, Empty, zone, 0, Knobs.Default,
            [Gate, Gate, Gate, Gate], "unit-domain", proposals), Probe);
        Assert.That(queries, Is.EqualTo(answer.Rooms.Where(r => r.Disposition != Disposition.Excluded)
            .Select(r => (r.LabelX, r.LabelY)).ToArray()), "probe requests must equal final labels exactly");
        return answer;
    }

    private static void AssertPartition(PartitionAnswer answer, Geometry zone) {
        var parts = answer.Rooms.Select(Polygon).ToArray();
        foreach (var part in parts) {
            Assert.That(part.IsValid, Is.True);
            Assert.That(part.Difference(zone).Area, Is.Zero, "outside spill");
        }
        for (var i = 0; i < parts.Length; i++) {
            Assert.That(parts[i].Area, Is.EqualTo(answer.Rooms[i].AreaSqft));
            for (var j = i + 1; j < parts.Length; j++)
                Assert.That(parts[i].Intersection(parts[j]).Area, Is.Zero, $"overlap {i}/{j}");
        }
        Assert.That(UnaryUnionOp.Union(parts.Cast<Geometry>().ToList()).SymmetricDifference(zone).Area,
            Is.Zero, "all emitted dispositions must exactly cover the zone");
        var a = answer.Accounting;
        Assert.That(a.Accepted + a.Held + a.Void + a.Excluded, Is.EqualTo(zone.Area));
    }

    private static Polygon Polygon(Room room) => Factory.CreatePolygon(Ring(room.Loop),
        (room.Holes ?? []).Select(Ring).ToArray());

    private static LinearRing Ring(double[] xy) {
        var points = Enumerable.Range(0, xy.Length / 2).Select(i => new Coordinate(xy[2 * i], xy[2 * i + 1])).ToList();
        if (!points[0].Equals2D(points[^1])) points.Add(points[0].Copy());
        return Factory.CreateLinearRing(points.ToArray());
    }

    private static double[] Box(double x0, double y0, double x1, double y1) => [x0, y0, x1, y0, x1, y1, x0, y1];
}
